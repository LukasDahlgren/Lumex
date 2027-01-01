// One continuous HLS playback session: a warm FFmpeg worker cut into segments, with a bounded RAM buffer.
import { PassThrough, Readable } from "node:stream";
import { diagnosticLog } from "./diagnostic-log";
import { type WebShareSource } from "./web-share-hls";
import { HLS_TIMESTAMP_OFFSET_SEC } from "./web-share-hls-ffmpeg-args";
import { type Fmp4Fragment, Fmp4FragmentParser, extractInitSegment } from "./web-share-hls-fmp4";
import { BlockSlicer, type MatroskaLayout } from "./web-share-hls-matroska";
import { type HlsSegment } from "./web-share-hls-playlist";
import { type Worker, type WorkerLaunch, abortError, feedWorker, once, startWorker } from "./web-share-hls-workers";
import { playbackMemoryPlan } from "./playback-memory";
import { allocateProfileSessionId, isWebShareProfiling, profileEvent, type ProfiledSession } from "./web-share-profile";

export const SEGMENT_FIRST_BYTE_TIMEOUT_MS = 45_000;

/** Tolerance (s) when matching a keyframe moof's video PTS to a Matroska Cue boundary. */
const BOUNDARY_TOLERANCE_SEC = 0.005;
/** Requests further than this ahead of the session's active position trigger a seek restart. */
const SESSION_MAX_AHEAD_SEGMENTS = 2;
/** Prebuffer at most this many segments ahead of a claimed prewarm's client (page-open sessions use fewer). */
const SESSION_PREBUFFER_SEGMENTS = 4;
/** Keep at most this many completed segments behind the client while within the RAM cap. */
const SESSION_RETAIN_BEHIND = 1;
/** A released session that requested more segments than this was real playback, not a preload. */
export const HANDOFF_MAX_SEGMENTS = 12;
/**
 * Read-ahead held in RAM past the client's latest request: the desktop player's mpv demuxer cache
 * (playback-memory.ts: 30 s / 192 MiB, or 35 s / 256 MiB from 16 GB). Browsers cap MSE buffers near
 * 150 MB, so the host keeps this read-ahead and the browser fetches finished segments from RAM.
 */
const READ_AHEAD = playbackMemoryPlan();
const SESSION_AHEAD_BUFFER_BYTES = READ_AHEAD.forwardMiB * 1024 * 1024;
const SESSION_AHEAD_SECS = READ_AHEAD.readaheadSecs;
/**
 * Hard in-memory cap per session (no disk cache): the read-ahead plus room for the requested and
 * retained-behind segments, so a high-bitrate read-ahead never evicts a segment the browser may ask
 * for again (that forced a pipeline restart and a ~1.2 s wait).
 */
const SESSION_MAX_BUFFER_BYTES = SESSION_AHEAD_BUFFER_BYTES + 96 * 1024 * 1024;
/**
 * Close an idle continuous session after this long with no active consumer or waiter. Phones fetch a
 * minute or more of a transcode in one burst, then ask for nothing: a 40 s limit closed the pipeline
 * in 41-47 s gaps of steady playback (2026-12-22), and each restart encoded ~35 s of video again.
 * An idle session is held by backpressure and evictable; a viewer who leaves is cancelled by the
 * release or the playback lease, not by this timer.
 */
const SESSION_IDLE_TIMEOUT_MS = 120_000;
/** A second rendition can survive brief ABR oscillation without occupying a worker for a long pause. */
const PARKED_IDLE_TIMEOUT_MS = 8000;

interface SegmentConsumer {
  stream: PassThrough;
  backpressured: boolean;
  onDrain: () => void;
}

interface BufferedSegment {
  index: number;
  chunks: Buffer[];
  bufferedBytes: number;
  producedBytes: number;
  prefixDropped: boolean;
  complete: boolean;
  hasData: boolean;
  consumers: Set<SegmentConsumer>;
  /** Profiling: when its first fragment arrived, and how long FFmpeg was held while producing it. */
  firstAt?: number;
  pausedMs?: number;
}

interface SegmentWaiter {
  index: number;
  resolve: (stream: Readable) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/** Observe stdout before the parser consumes it. Release the bounded prefix immediately on moov. */
export function observeSessionInit(stdout: Readable, onInit: (init: Buffer) => void): void {
  const limit = 4 * 1024 * 1024;
  let prefix = Buffer.alloc(0);
  let length = 0;
  function collect(chunk: Buffer): void {
    const next = Math.min(limit, length + chunk.length);
    if (prefix.length < next) {
      const larger = Buffer.allocUnsafe(Math.min(limit, Math.max(next, prefix.length * 2)));
      prefix.copy(larger, 0, 0, length);
      prefix = larger;
    }
    chunk.copy(prefix, length, 0, next - length);
    length = next;
    const init = extractInitSegment(prefix.subarray(0, length));
    if (init || length === limit) stdout.off("data", collect);
    if (init && init.toString("ascii", 4, 8) === "ftyp") onInit(init);
  }
  stdout.on("data", collect);
}

interface ContinuousSessionDeps {
  onInit?: (init: Buffer) => void;
  client: string;
  movieId: string;
  entryKey: string;
  variant: string;
  capKey: string;
  startIndex: number;
  source: WebShareSource;
  layout: MatroskaLayout;
  args: string[];
  /** The segment args decode with NVDEC, so the worker must be the `--nvdec` sandbox. */
  nvdec: boolean;
  /** Windows NVENC: start the split GPU worker set at this segment instead of `args`. */
  startGpu?: (startSeg: HlsSegment) => Worker;
  ffmpegBin: string;
  launch: (bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec?: boolean) => WorkerLaunch;
  cpuOnly?: boolean;
  acquireSlots: (movieId: string, signal: AbortSignal) => Promise<() => void>;
  onDispose: (session: ContinuousHlsSession, reason?: string) => void;
  /** A GPU worker stopped responding. `exited` settles when its processes are gone. */
  onStalled?: (exited: Promise<unknown>) => void;
  startupRetryMs?: number;
  /**
   * Speculative page-open session: buffer at most this many segments past the start until claimed
   * (keeps unclaimed RAM and Drive reads small). Undefined = a normal playback session.
   */
  prewarmSegments?: number;
  /** Diagnostics: the worker emitted its first fMP4 fragment. */
  onFirstFragment?: () => void;
  /** Diagnostics: a segment finished (only the first few are reported). */
  onSegmentComplete?: (index: number, bytes: number) => void;
}

/** Segments reported through onSegmentComplete per session (diagnostics stay low-volume). */
const REPORTED_SEGMENTS = 2;

/**
 * One continuous HLS playback pipeline: holds a single source stream (from `startIndex` onward)
 * and a single warm sandboxed FFmpeg worker, groups emitted fMP4 fragments into HLS segments by
 * keyframe PTS, buffers a small bounded rolling window in RAM, and applies native backpressure
 * to FFmpeg's stdout when full.
 */
export class ContinuousHlsSession {
  /** Request key; reassigned when a handed-off session is adopted by its owner's next token. */
  client: string;
  /** Set while handed off: only this owner's next token may adopt the session. */
  private handoffOwner: string | null = null;
  readonly movieId: string;
  readonly entryKey: string;
  readonly variant: string;
  readonly capKey: string;
  readonly startIndex: number;
  /** The conversion setting this session was started with (see StreamChoice.cpuOnly). */
  readonly cpuOnly: boolean;

  private readonly abort = new AbortController();
  private readonly segments = new Map<number, BufferedSegment>();
  private readonly waiters = new Set<SegmentWaiter>();
  private readonly activeStreams = new Set<PassThrough>();
  private producingIndex: number;
  private highestRequested: number;
  private currentHasVideo = false;
  private totalBufferedBytes = 0;
  private hasProducedAny = false;
  private hasServedAny = false;
  private workerEnded = false;
  private closed = false;
  private failed = false;
  private error?: Error;
  private releaseSlotsFn: (() => void) | null = null;
  private worker?: Worker;
  private body?: Readable;
  private parser?: Fmp4FragmentParser;
  private slicerFinished = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private prebufferSegments: number;
  private readonly windowScale: number;
  private prewarm: boolean;
  private parked = false;
  private handoffIdleMs = 0;
  private reportedSegments = 0;
  /** Profiling only (`--profile-web-share`): 0 when disabled. */
  readonly profileId: number;
  private lastCompleteAt = 0;
  /** Backpressure time held between segments, credited to the next one. */
  private pendingPausedMs = 0;

  constructor(private readonly deps: ContinuousSessionDeps) {
    this.client = deps.client;
    this.movieId = deps.movieId;
    this.entryKey = deps.entryKey;
    this.variant = deps.variant;
    this.capKey = deps.capKey;
    this.startIndex = deps.startIndex;
    this.cpuOnly = deps.cpuOnly === true;
    this.producingIndex = deps.startIndex;
    this.highestRequested = deps.startIndex;
    this.prewarm = deps.prewarmSegments !== undefined;
    // Approximate 8 s seek tolerance and 16 s lead, without expanding speculative reads or RAM.
    const segments = deps.layout.segments;
    const last = segments[segments.length - 1];
    this.windowScale = last && (last.start + last.duration) / segments.length < 3 ? 2 : 1;
    this.prebufferSegments = deps.prewarmSegments ?? SESSION_PREBUFFER_SEGMENTS * this.windowScale;
    this.profileId = isWebShareProfiling() ? allocateProfileSessionId() : 0;
  }

  /** Live state for the profiler tick. */
  profileSnapshot(): ProfiledSession {
    return {
      id: this.profileId,
      requested: this.highestRequested,
      producing: this.producingIndex,
      bufferedBytes: this.totalBufferedBytes,
      waiters: this.waiters.size,
      activeStreams: this.activeStreams.size,
      paused: Boolean(this.parser?.paused),
      prewarm: this.prewarm,
    };
  }

  /** True while this is an unclaimed speculative (page-open) session. */
  get isPrewarm(): boolean {
    return this.prewarm;
  }

  /** Index of the next segment the worker is producing (diagnostics). */
  get producing(): number {
    return this.producingIndex;
  }

  /** Read-only progress and buffer telemetry for the host Sharing dashboard. */
  getTelemetry(): {
    positionSec?: number;
    durationSec?: number;
    bufferedBytes: number;
    variant: string;
  } {
    const segments = this.deps.layout.segments;
    const seg = segments[this.highestRequested];
    const last = segments[segments.length - 1];
    return {
      ...(seg ? { positionSec: seg.start } : {}),
      ...(last ? { durationSec: last.start + last.duration } : {}),
      bufferedBytes: this.totalBufferedBytes,
      variant: this.variant,
    };
  }

  /** A real playback request took over this prewarmed session: lift the small prebuffer limit. */
  claim(): void {
    if (!this.prewarm) return;
    this.prewarm = false;
    if (this.profileId) profileEvent("session-claim", { sid: this.profileId, producing: this.producingIndex });
    this.prebufferSegments = SESSION_PREBUFFER_SEGMENTS * this.windowScale;
    this.updateBackpressure();
  }

  get holdingSlots(): boolean {
    return this.releaseSlotsFn !== null;
  }

  isIdle(): boolean {
    return this.activeStreams.size === 0 && this.waiters.size === 0;
  }

  get isParked(): boolean { return this.parked; }

  park(): void {
    if (this.parked) return;
    this.parked = true;
    this.clearIdleTimer();
    this.scheduleIdleIfUnused();
  }

  /**
   * The client released its token to hand this pipeline to the same owner's next token (detail-page
   * preload -> Play). Park it so it stops producing and stays evictable, for `idleMs` at most.
   */
  handOff(owner: string, idleMs: number): void {
    if (this.closed || this.failed || this.prewarm) return;
    this.handoffOwner = owner;
    this.handoffIdleMs = idleMs;
    this.parked = true;
    this.clearIdleTimer();
    this.scheduleIdleIfUnused();
  }

  get handedOffBy(): string | null { return this.handoffOwner; }

  /** Segments requested so far: a detail-page preload asks for a handful, real playback for more. */
  get requestedSegments(): number { return this.highestRequested - this.startIndex + 1; }

  /** A new token of the handing-off owner takes the session over. */
  adopt(client: string): void {
    this.client = client;
    this.handoffOwner = null;
    this.handoffIdleMs = 0;
    this.clearIdleTimer();
    this.scheduleIdleIfUnused();
  }

  /** Same pipeline settings, ignoring the request key (for adoption). */
  sameStream(movieId: string, entryKey: string, variant: string, capKey: string): boolean {
    return !this.closed && !this.failed
      && this.movieId === movieId
      && this.entryKey === entryKey
      && this.variant === variant
      && this.capKey === capKey;
  }

  matches(client: string, movieId: string, entryKey: string, variant: string, capKey: string): boolean {
    return !this.closed && !this.failed
      && this.client === client
      && this.movieId === movieId
      && this.entryKey === entryKey
      && this.variant === variant
      && this.capKey === capKey;
  }

  canServe(index: number): boolean {
    if (this.closed || this.failed) return false;
    // Refresh the GPU worker before its forced-IDR list runs out. 2400 boundaries
    // fit even with five-digit timestamps under the 26k Windows argument budget.
    if (this.deps.startGpu && index - this.startIndex >= 2400) return false;
    const existing = this.segments.get(index);
    if (existing) return !existing.prefixDropped;
    if (this.workerEnded) return false;
    return index >= this.startIndex
      && index >= this.producingIndex
      && index <= this.highestRequested + SESSION_MAX_AHEAD_SEGMENTS * this.windowScale;
  }

  start(): void {
    void this.run().catch((err) => {
      if (!this.closed && !this.failed) this.fail(err instanceof Error ? err : new Error(String(err)));
    });
  }

  readSegment(index: number, signal?: AbortSignal): Promise<Readable> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.closed) return Promise.reject(abortError());
    if (this.failed) return Promise.reject(this.error ?? new Error("Segment failed"));

    this.parked = false;
    this.clearIdleTimer();
    if (index > this.highestRequested) this.highestRequested = index;
    this.evictIfNeeded();
    this.updateBackpressure();

    const seg = this.segments.get(index);
    if (seg && seg.hasData && !seg.prefixDropped) {
      if (this.profileId) this.profileRequest(index, seg.complete ? "complete" : "partial", 0);
      return Promise.resolve(this.createConsumerStream(seg));
    }
    if (this.workerEnded) {
      return Promise.reject(new Error("Segment failed"));
    }

    const waitStart = performance.now();
    return new Promise<Readable>((outerResolve, reject) => {
      const resolve = (stream: Readable) => {
        if (this.profileId) {
          const ready = this.segments.get(index);
          this.profileRequest(index, ready?.complete ? "waited-complete" : "waited", performance.now() - waitStart);
        }
        outerResolve(stream);
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
        if (!this.hasServedAny && this.isIdle()) {
          // A native HLS client can cancel and immediately retry the very same segment.
          // readSegment clears this timer. Explicit stop and a real seek still destroy us.
          if (this.deps.startupRetryMs) this.scheduleIdleIfUnused(this.deps.startupRetryMs);
          else this.deps.onDispose(this, "request-aborted");
        } else {
          this.scheduleIdleIfUnused();
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Segment timed out"));
        if (this.isIdle()) this.deps.onDispose(this, "segment-timeout");
      }, SEGMENT_FIRST_BYTE_TIMEOUT_MS);
      timer.unref?.();
      const waiter: SegmentWaiter = { index, resolve, reject, cleanup };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.profileId) profileEvent("session-end", { sid: this.profileId, requested: this.highestRequested, producing: this.producingIndex, failed: this.failed });
    this.clearIdleTimer();
    this.abort.abort();
    const err = abortError();
    for (const w of [...this.waiters]) {
      w.cleanup();
      w.reject(err);
    }
    for (const s of [...this.activeStreams]) {
      s.destroy();
    }
    this.activeStreams.clear();
    this.segments.clear();
    this.totalBufferedBytes = 0;
    this.teardownWorker();
  }

  private async run(): Promise<void> {
    const release = await this.deps.acquireSlots(this.movieId, this.abort.signal);
    if (this.closed || this.abort.signal.aborted) {
      release();
      return;
    }
    this.releaseSlotsFn = release;
    if (this.profileId) {
      profileEvent("session-start", {
        sid: this.profileId, startIndex: this.startIndex, variant: this.variant, cap: this.capKey,
        prewarm: this.prewarm, gpu: Boolean(this.deps.startGpu), segments: this.deps.layout.segments.length,
      });
    }

    const startSeg = this.deps.layout.segments[this.startIndex];
    const lastSeg = this.deps.layout.segments[this.deps.layout.segments.length - 1];
    const streamEnd = Math.max(startSeg.byteStart, Math.min(this.deps.layout.size, lastSeg.byteEnd) - 1);
    const body = await this.deps.source.createStream(startSeg.byteStart, streamEnd, this.abort.signal);
    if (this.closed || this.abort.signal.aborted) {
      body.destroy();
      return;
    }
    this.body = body;
    body.on("error", (err) => {
      if (!this.slicerFinished && !this.closed && !this.failed) {
        this.fail(err instanceof Error ? err : new Error("Source stream failed"));
      }
    });

    const worker = this.deps.startGpu
      ? this.deps.startGpu(startSeg)
      : startWorker(this.deps.launch(this.deps.ffmpegBin, this.deps.args, "segment", this.deps.nvdec), "segment");
    if (this.closed || this.abort.signal.aborted) {
      worker.kill();
      body.destroy();
      return;
    }
    this.worker = worker;

    const parser = new Fmp4FragmentParser({
      onFragment: (frag) => this.onFragment(frag),
      shouldPause: () => this.shouldPause(),
      ...(this.profileId ? { onResumed: (ms: number) => {
        const current = this.segments.get(this.producingIndex);
        if (current && !current.complete) current.pausedMs = (current.pausedMs ?? 0) + ms;
        else this.pendingPausedMs += ms;
      } } : {}),
    });
    this.parser = parser;

    const parserDone = new Promise<void>((resolve, reject) => {
      parser.once("finish", resolve);
      parser.once("error", reject);
    });
    if (this.deps.onInit) observeSessionInit(worker.proc.stdout!, this.deps.onInit);
    worker.proc.stdout!.pipe(parser);

    const slicer = new BlockSlicer({
      videoTracks: this.deps.layout.videoTracks,
      startTicks: startSeg.startTicks,
      endTicks: undefined,
      onEnd: () => {
        this.slicerFinished = true;
        body.destroy();
      },
      onIncomplete: (reason) => diagnosticLog("app", `[WebShare] HLS stream from segment ${this.startIndex}: ${reason}`),
    });
    slicer.on("error", (err) => {
      if (!this.closed && !this.failed) {
        this.fail(err instanceof Error ? err : new Error("Matroska parse failed"));
      }
    });
    feedWorker(worker, this.deps.layout.headerFeed, body, slicer);

    void worker.stalled?.then((err) => {
      if (this.closed || this.failed) return;
      this.deps.onStalled?.(worker.exited);
      this.fail(err);
    });

    // Fail promptly if the worker dies unexpectedly even while stdout is backpressured.
    void worker.exited.then((code) => {
      if (code !== 0 && !this.closed && !this.failed) {
        const stderr = worker.stderr();
        diagnosticLog("app", `[WebShare] HLS segment worker failed (${code}): ${stderr.slice(0, 300)}`);
        this.failWorker(stderr);
      }
    });

    const [, code] = await Promise.all([parserDone, worker.exited]);
    if (this.closed || this.failed) return;
    if (code !== 0) {
      const stderr = worker.stderr();
      diagnosticLog("app", `[WebShare] HLS segment worker failed (${code}): ${stderr.slice(0, 300)}`);
      this.failWorker(stderr);
      return;
    }

    this.workerEnded = true;
    this.releaseSlots();
    this.completeSegment(this.producingIndex);
    // Any remaining waiters are for segments past EOF.
    for (const w of [...this.waiters]) {
      w.cleanup();
      w.reject(new Error("Segment failed"));
    }
    this.scheduleIdleIfUnused();
  }

  private onFragment(frag: Fmp4Fragment): void {
    if (this.closed || this.failed) return;
    if (!this.hasProducedAny) this.deps.onFirstFragment?.();
    this.hasProducedAny = true;
    const segs = this.deps.layout.segments;
    if (
      this.currentHasVideo
      && frag.hasVideo
      && frag.videoIsKey
      && frag.videoPtsSec !== undefined
      && this.producingIndex + 1 < segs.length
    ) {
      const nextTargetPts = HLS_TIMESTAMP_OFFSET_SEC + segs[this.producingIndex + 1].start;
      if (frag.videoPtsSec >= nextTargetPts - BOUNDARY_TOLERANCE_SEC) {
        this.completeSegment(this.producingIndex);
        this.producingIndex += 1;
        this.currentHasVideo = false;
      }
    }

    const idx = this.producingIndex;
    let seg = this.segments.get(idx);
    if (!seg) {
      seg = {
        index: idx,
        chunks: [],
        bufferedBytes: 0,
        producedBytes: 0,
        prefixDropped: false,
        complete: false,
        hasData: false,
        consumers: new Set(),
        ...(this.profileId ? { firstAt: performance.now(), pausedMs: this.pendingPausedMs } : {}),
      };
      this.segments.set(idx, seg);
      this.pendingPausedMs = 0;
    }

    seg.producedBytes += frag.bytes;
    const layoutSeg = segs[idx];
    const limit = Math.ceil((layoutSeg.byteEnd - layoutSeg.byteStart) * 2) + 64 * 1024 * 1024;
    if (seg.producedBytes > limit) {
      diagnosticLog("app", "[WebShare] HLS segment output exceeded its budget");
      this.fail(new Error("Segment failed"));
      return;
    }

    seg.hasData = true;
    if (frag.hasVideo) this.currentHasVideo = true;

    for (const c of seg.consumers) {
      for (const buf of frag.buffers) {
        if (!c.stream.write(buf)) c.backpressured = true;
      }
    }
    if (!seg.prefixDropped) {
      for (const buf of frag.buffers) seg.chunks.push(buf);
      seg.bufferedBytes += frag.bytes;
      this.totalBufferedBytes += frag.bytes;
    }

    this.fulfillWaiters(seg);
    this.evictIfNeeded();
  }

  private completeSegment(index: number): void {
    const seg = this.segments.get(index);
    if (!seg || seg.complete) return;
    seg.complete = true;
    if (this.profileId) this.profileProduced(seg);
    if (seg.hasData && this.reportedSegments < REPORTED_SEGMENTS) {
      this.reportedSegments += 1;
      this.deps.onSegmentComplete?.(index, seg.producedBytes);
    }
    for (const c of seg.consumers) {
      c.stream.off("drain", c.onDrain);
      c.stream.end();
    }
    seg.consumers.clear();
    if (!seg.hasData) {
      for (const w of [...this.waiters]) {
        if (w.index !== index) continue;
        w.cleanup();
        w.reject(new Error("Segment failed"));
      }
    }
    this.evictIfNeeded();
  }

  private fulfillWaiters(seg: BufferedSegment): void {
    if (!seg.hasData || seg.prefixDropped) return;
    for (const w of [...this.waiters]) {
      if (w.index !== seg.index) continue;
      w.cleanup();
      w.resolve(this.createConsumerStream(seg));
    }
  }

  private createConsumerStream(seg: BufferedSegment): PassThrough {
    const stream = new PassThrough({ highWaterMark: 1024 * 1024 });
    this.activeStreams.add(stream);
    this.hasServedAny = true;
    this.clearIdleTimer();
    let consumer: SegmentConsumer | undefined;
    const cleanup = once(() => {
      this.activeStreams.delete(stream);
      if (consumer) {
        seg.consumers.delete(consumer);
        stream.off("drain", consumer.onDrain);
      }
      this.evictIfNeeded();
      this.updateBackpressure();
      this.scheduleIdleIfUnused();
    });
    stream.once("close", cleanup);
    stream.once("end", cleanup);
    if (!seg.complete) {
      const c: SegmentConsumer = {
        stream,
        backpressured: false,
        onDrain: () => {
          c.backpressured = false;
          this.updateBackpressure();
        },
      };
      consumer = c;
      stream.on("drain", c.onDrain);
      seg.consumers.add(c);
    }
    for (const chunk of seg.chunks) {
      if (!stream.write(chunk) && consumer) consumer.backpressured = true;
    }
    if (seg.complete) {
      stream.end();
    }
    this.evictIfNeeded();
    this.updateBackpressure();
    return stream;
  }

  private profileRequest(index: number, state: string, waitMs: number): void {
    const layoutSeg = this.deps.layout.segments[index];
    profileEvent("seg-request", {
      sid: this.profileId, index, state, waitMs,
      durSec: layoutSeg?.duration,
      // Segments the client is ahead of production (negative) or behind it (positive).
      ahead: this.producingIndex - index,
    });
  }

  private profileProduced(seg: BufferedSegment): void {
    const now = performance.now();
    const layoutSeg = this.deps.layout.segments[seg.index];
    const durSec = layoutSeg?.duration ?? 0;
    // From the previous segment's end (or this one's first fragment) to now, minus backpressure holds.
    const startedAt = this.lastCompleteAt && seg.index !== this.startIndex ? this.lastCompleteAt : (seg.firstAt ?? now);
    this.lastCompleteAt = now;
    const ms = now - startedAt;
    const pausedMs = Math.min(ms, seg.pausedMs ?? 0);
    const activeMs = Math.max(1, ms - pausedMs);
    profileEvent("seg-produced", {
      sid: this.profileId, index: seg.index, durSec, mib: seg.producedBytes / 1048576,
      ms, pausedMs, activeMs,
      // Production speed while not held: below 1 means FFmpeg/Drive cannot keep up with playback.
      speedX: durSec > 0 ? (durSec * 1000) / activeMs : undefined,
      outMbps: (seg.producedBytes * 8) / activeMs / 1000,
      requested: this.highestRequested,
      waiters: this.waiters.size,
    });
  }

  private hasWaiterFor(index: number): boolean {
    for (const w of this.waiters) if (w.index === index) return true;
    return false;
  }

  private evictIfNeeded(): void {
    // 1. Always drop completed segments older than the retained behind window. A preload-sized session
    //    keeps its first ones too: a viewer who left the movie page and came back starts there again.
    const minRetain = this.requestedSegments <= HANDOFF_MAX_SEGMENTS
      ? this.startIndex
      : this.highestRequested - SESSION_RETAIN_BEHIND * this.windowScale;
    for (const [idx, seg] of this.segments) {
      if (idx < minRetain && seg.complete && !this.hasWaiterFor(idx)) {
        this.totalBufferedBytes -= seg.bufferedBytes;
        this.segments.delete(idx);
      }
    }
    if (this.totalBufferedBytes < SESSION_MAX_BUFFER_BYTES) return;

    // 2. Under RAM pressure, drop any segment behind highestRequested (including retained-behind).
    for (const [idx, seg] of this.segments) {
      if (this.totalBufferedBytes < SESSION_MAX_BUFFER_BYTES) return;
      if (idx < this.highestRequested && seg.consumers.size === 0 && !this.hasWaiterFor(idx)) {
        this.totalBufferedBytes -= seg.bufferedBytes;
        this.segments.delete(idx);
      }
    }
    if (this.totalBufferedBytes < SESSION_MAX_BUFFER_BYTES) return;

    // 3. If the currently streaming segment alone exceeds the RAM cap, drop already-pushed chunks
    //    so live delivery never deadlocks on the RAM cap (re-requesting it will seek-restart).
    const active = this.segments.get(this.highestRequested);
    if (active && active.bufferedBytes > 0 && !this.hasWaiterFor(active.index)) {
      if (active.consumers.size > 0) {
        this.totalBufferedBytes -= active.bufferedBytes;
        active.chunks = [];
        active.bufferedBytes = 0;
        active.prefixDropped = true;
      } else if (active.complete && this.hasServedAny) {
        this.totalBufferedBytes -= active.bufferedBytes;
        this.segments.delete(active.index);
      }
    }
  }

  private shouldPause(): boolean {
    if (this.closed || this.failed) return false;
    if (this.parked && this.isIdle()) return true;
    const current = this.segments.get(this.producingIndex);
    if (current) {
      for (const c of current.consumers) {
        if (c.backpressured) return true;
      }
    }
    if (this.prewarm && this.producingIndex > this.highestRequested + this.prebufferSegments) {
      return true;
    }
    if (this.producingIndex > this.highestRequested + 1
      && (this.secondsAhead() >= SESSION_AHEAD_SECS || this.bytesAhead() >= SESSION_AHEAD_BUFFER_BYTES)) {
      return true;
    }
    if (this.totalBufferedBytes >= SESSION_MAX_BUFFER_BYTES) {
      this.evictIfNeeded();
      if (this.totalBufferedBytes >= SESSION_MAX_BUFFER_BYTES && this.producingIndex > this.highestRequested) {
        return true;
      }
    }
    return false;
  }

  /** Media seconds produced past the end of the client's latest requested segment. */
  private secondsAhead(): number {
    const segs = this.deps.layout.segments;
    const requested = segs[this.highestRequested];
    const producing = segs[this.producingIndex];
    if (!requested || !producing) return 0;
    return producing.start - (requested.start + requested.duration);
  }

  private bytesAhead(): number {
    let bytes = 0;
    for (const [idx, seg] of this.segments) if (idx > this.highestRequested) bytes += seg.bufferedBytes;
    return bytes;
  }

  private updateBackpressure(): void {
    if (!this.closed && !this.failed) {
      this.parser?.resumeIfNeeded();
    }
  }

  private failWorker(stderr: string): void {
    const err = new Error("Segment failed") as Error & { startupStderr?: string };
    if (!this.hasProducedAny && stderr) err.startupStderr = stderr;
    this.fail(err);
  }

  private fail(err: Error): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.error = err;
    this.clearIdleTimer();
    this.abort.abort();
    for (const w of [...this.waiters]) {
      w.cleanup();
      w.reject(err);
    }
    for (const seg of this.segments.values()) {
      for (const c of seg.consumers) {
        c.stream.off("drain", c.onDrain);
        c.stream.destroy(err);
      }
      seg.consumers.clear();
    }
    this.segments.clear();
    this.totalBufferedBytes = 0;
    this.teardownWorker();
    this.deps.onDispose(this, "worker-or-source-failed");
  }

  private teardownWorker(): void {
    if (this.parser) {
      this.parser.destroy();
      this.parser = undefined;
    }
    if (this.worker) {
      this.worker.kill();
      this.worker = undefined;
    }
    if (this.body) {
      this.body.destroy();
      this.body = undefined;
    }
    this.releaseSlots();
  }

  private releaseSlots(): void {
    if (this.releaseSlotsFn) {
      const fn = this.releaseSlotsFn;
      this.releaseSlotsFn = null;
      fn();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleIfUnused(retryMs?: number): void {
    if (this.closed || this.failed || !this.isIdle() || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.closed && this.isIdle()) this.deps.onDispose(this, retryMs ? "retry-expired" : "idle");
    }, retryMs ?? (this.handoffIdleMs > 0 ? this.handoffIdleMs : this.parked ? PARKED_IDLE_TIMEOUT_MS : SESSION_IDLE_TIMEOUT_MS));
    this.idleTimer.unref?.();
  }
}
