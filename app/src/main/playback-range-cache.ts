import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import {
  matroskaAppendedCues,
  matroskaCuesOffset,
  matroskaDolbyVisionProfile,
  matroskaElementTotalSize,
  matroskaIndexLayout,
  matroskaOffsetForTime,
  patchMatroskaIndex,
} from "./matroska";
import { recordDriveThroughputSample } from "./drive-throughput";
import type { MediaCache, SharedStream } from "./shared-cache";
import { tracePlayback } from "./playback-trace";
import { pipeResumable, validRange } from "./playback-resume";

// mpv opens a movie as three cloud range requests in a row: the start of the file, the Matroska
// Cues (seek index) near the end, then either back near the start or to a resume cluster. Each
// round-trip costs ~0.8-1.1 s on Drive, plus ~1 s to fill the startup buffer.
// The proxy keeps the header, the Cues element, and bounded start/resume media windows in memory
// (never written to disk), and supports proactive bounded prefetch before Play is clicked.
export const HEAD_CACHE_BYTES = 4 * 1024 * 1024;
/** Hard cap on a cached Matroska Cues element (typical remux Cues are 50 KiB - 1 MiB). */
export const MAX_CUES_CACHE_BYTES = 8 * 1024 * 1024;
/** Cold open-ended seeks during active play capture up to this much so track-restore re-seeks hit RAM. */
const COLD_SEEK_CACHE_BYTES = 16 * 1024 * 1024;
/** How many media windows one movie cache may keep at once (e.g. prefetched resume + active seek). */
const MAX_WINDOWS = 2;
const PARKED_STREAM_MS = 15_000;
/** Hard timeout on any speculative background prefetch range so nothing can ever fetch forever. */
const PREFETCH_RANGE_TIMEOUT_MS = 30_000;
// Only bound a shared read this tightly when a live player needs its bytes.
const SHARED_INDEX_WAIT_MS = 1500;
const SHARED_WINDOW_WAIT_MS = 3000;
/** Hand a shared window back to the provider when no authenticated record arrives for this long. */
const SHARED_STALL_MS = 4000;
/** Slice size when streaming from RAM so socket backpressure reflects real player reads. */
const CACHE_WRITE_CHUNK_BYTES = 256 * 1024;
/**
 * Initial full-speed burst from a cached media window before pacing the remainder while the
 * continuation opens from Drive. Prevents mpv's demuxer from draining the whole RAM window in
 * ~40 ms and blocking FFmpeg's HTTP read on Drive before track/subtitle restore can run.
 * Resume windows prepend ~5 s of subtitle preroll (~25-35 MiB on a 4K UHD remux) before startSec,
 * so they burst further while still opening the continuation early and leaving a paced tail cushion.
 */
const WINDOW_BURST_BYTES = 20 * 1024 * 1024;
const RESUME_WINDOW_BURST_BYTES = 48 * 1024 * 1024;
const RESUME_TAIL_CUSHION_BYTES = 16 * 1024 * 1024;
/** Pacing interval per 256 KiB slice while waiting on the continuation (~14 MiB/s = 112 Mbps). */
const WINDOW_PACE_MS = 18;
/** How far ahead of a held or filling stream a request may start and still reuse it. */
const MAX_SKIP_BYTES = 1024 * 1024;
/** Stop looking for a SeekHead after this many head bytes. */
const SEEKHEAD_SCAN_BYTES = 256 * 1024;
/** Enough of the end of a streamed upload to hold the SeekHead that names its appended Cues. */
const TAIL_BYTES = 16 * 1024;
const TAIL_TIMEOUT_MS = 15_000;
/** Include extra preroll before startSec so mpv's 4 s subtitle preroll lands inside the RAM window. */
export const RESUME_PREROLL_SEC = 5;
const CUES_ID = 0x1c53bb6b;
/** If trailing bytes after Cues (e.g. Tags/Chapters/SeekHead) fit within this margin, keep them too. */
const CUES_TRAILING_MARGIN_BYTES = 2 * 1024 * 1024;
const FORWARDED_HEADERS = ["content-type", "last-modified", "etag", "accept-ranges", "cache-control", "content-disposition"];

/** An upstream range. `fromDisk` ones begin with bytes of this device's host cache. */
export type RangeResponse = IncomingMessage & { fromDisk?: boolean };

export type OpenUpstreamRange = (
  start: number,
  end?: number,
  /** `urgent`: a viewer waits for these bytes, so an extra request to get them sooner is worth it. */
  options?: { signal?: AbortSignal; timeoutMs?: number; urgent?: boolean },
) => Promise<RangeResponse>;

/** A paused upstream range response, held until a player request reaches its offset. */
interface HeldStream {
  position: number;
  leftover: Buffer;
  response: Promise<IncomingMessage | null>;
  ready?: boolean;
  timer?: NodeJS.Timeout;
  /** Re-parks the response for the next reader when the reader that took it closed first. */
  restore?: (response: IncomingMessage) => void;
}

interface FillHandle {
  response?: IncomingMessage;
  abort?: AbortController;
  ready: Promise<boolean>;
  done: Promise<void>;
  bounded: boolean;
  timer?: NodeJS.Timeout;
}

interface CachedCues {
  start: number;
  maxBytes: number;
  targetBytes: number;
  sized: boolean;
  chunks: Buffer[];
  length: number;
  data?: Buffer;
  complete: boolean;
  fill?: FillHandle;
  continuation?: HeldStream;
}

interface CachedWindow {
  kind: "start" | "resume" | "seek";
  start: number;
  capacity: number;
  data?: Buffer;
  length: number;
  complete: boolean;
  fill?: FillHandle;
  continuation?: HeldStream;
  lastUsedAt: number;
}

export interface PrefetchOptions {
  shared?: MediaCache;
  /** End of the bytes that `open` reads from this device's disk without a gap from a position. */
  diskCoveredTo?: (position: number) => number;
  /** Told how many media bytes the shared cache supplied, as they are put in RAM. */
  onSharedBytes?: (bytes: number) => void;
  /** Expected playback start position in seconds (0 for beginning). */
  startSec: number;
  /** Maximum media window size in bytes (bounded). */
  windowBytes: number;
  /** Cancels speculative background work if the user navigates away. */
  signal?: AbortSignal;
}

/** Adapts a whole-object read (older test doubles) to the streaming shape. */
async function wholeObject(read: Promise<Buffer | undefined>): Promise<SharedStream | undefined> {
  const data = await read;
  if (!data) return;
  return { length: data.length, records: (async function* () { yield data; })() };
}

function destroyHeld(held: HeldStream | undefined): void {
  if (!held) return;
  clearTimeout(held.timer);
  void held.response.then((response) => response?.destroy(), () => {});
}

function destroyFill(fill: FillHandle | undefined): void {
  if (!fill) return;
  clearTimeout(fill.timer);
  fill.abort?.abort();
  fill.response?.destroy();
}

function sliceChunks(chunks: Buffer[], totalLength: number, offset: number, endOffset: number): Buffer {
  const stop = Math.min(totalLength, endOffset);
  if (offset >= stop) return Buffer.alloc(0);
  const want = stop - offset;
  const out = Buffer.allocUnsafe(want);
  let cursor = 0;
  let written = 0;
  for (const chunk of chunks) {
    const chunkEnd = cursor + chunk.length;
    if (chunkEnd > offset && cursor < stop) {
      const srcStart = Math.max(0, offset - cursor);
      const srcEnd = Math.min(chunk.length, stop - cursor);
      written += chunk.copy(out, written, srcStart, srcEnd);
      if (written >= want) break;
    }
    cursor = chunkEnd;
  }
  return out.subarray(0, written);
}

/**
 * In-memory startup cache for one playback target: header, Matroska Cues, and bounded start/resume
 * media windows, plus held continuation streams when playback is active. Memory only.
 */
export class PlaybackRangeCache {
  private size?: number;
  private headers: OutgoingHttpHeaders = {};
  private head?: Buffer;
  private headLength = 0;
  private fill?: FillHandle;
  private continuation?: HeldStream;
  private cuesCache?: CachedCues;
  private cuesChecked = false;
  private windows: CachedWindow[] = [];
  // A fixed-size ring for the latest contiguous provider bytes beyond the startup/seek windows.
  private recent?: { data: Buffer; start: number; end: number };
  private readonly playbackReads = new WeakSet<ServerResponse>();
  private disposed = false;
  private activeReaders = 0;
  private waitingReaders = 0;
  private sharedRead?: {
    start: number;
    end: number;
    abort: AbortController;
    done: Promise<unknown>;
  };
  private prefetchingWindowCount = 0;
  private generation = 0;
  private readonly waiters = new Set<() => void>();
  private readonly matroska: boolean;
  /**
   * Streamed uploads carry their Cues after the last cluster, which the header does not name. Until
   * the header has been checked (and pointed at them), none of the head is served.
   */
  private indexCheck: "pending" | "settled";
  private indexing?: Promise<void>;
  /** The header names no Cues and the file has none appended: seeking reads through the file. */
  private unindexed = false;

  private readonly headCapacity: number;

  constructor(
    private readonly open: OpenUpstreamRange,
    filename: string,
    private readonly onUnindexed?: () => void,
    private readonly onMemoryChange?: () => void,
    headBytes = HEAD_CACHE_BYTES,
  ) {
    this.matroska = /\.(mkv|webm)$/i.test(filename);
    this.indexCheck = this.matroska ? "pending" : "settled";
    this.headCapacity = Math.max(64 * 1024, headBytes);
  }

  /** Approximate total Buffer bytes currently held in memory by this movie cache. */
  memoryBytes(): number {
    let total = (this.head?.length ?? 0) + (this.recent?.data.length ?? 0);
    if (this.cuesCache) {
      total += this.cuesCache.data ? this.cuesCache.data.length : this.cuesCache.length;
    }
    for (const win of this.windows) {
      total += win.data?.length ?? 0;
    }
    return total;
  }

  /** True if header, Cues (when Matroska), and a sufficient media window for `(startSec, windowBytes)` are already in RAM. */
  hasCachedTarget(startSec: number, windowBytes: number): boolean {
    if (this.disposed || !this.headComplete || this.size === undefined || !this.head) return false;
    if (this.matroska) {
      if (this.indexCheck !== "settled") return false;
      const cuesOffset = matroskaCuesOffset(this.head.subarray(0, this.headLength));
      if (cuesOffset !== undefined && cuesOffset >= this.head.length && cuesOffset < this.size) {
        if (!this.cuesCache?.complete) return false;
      }
    }
    const targetWindowBytes = Math.max(0, Math.floor(windowBytes));
    if (targetWindowBytes <= 0) return true;
    const size = this.size;
    let winStart = this.headLength;
    let winCapacity = Math.max(0, targetWindowBytes - this.headLength);
    if (startSec > 0 && this.matroska && this.cuesCache?.data) {
      const lookupSec = Math.max(0, startSec - RESUME_PREROLL_SEC);
      const clusterOffset = matroskaOffsetForTime(this.head.subarray(0, this.headLength), this.cuesCache.data, lookupSec);
      if (clusterOffset === undefined || clusterOffset >= size) return true;
      if (clusterOffset < this.headLength) {
        winStart = this.headLength;
        winCapacity = Math.max(0, targetWindowBytes - (this.headLength - clusterOffset));
      } else {
        winStart = clusterOffset;
        winCapacity = targetWindowBytes;
      }
    } else if (startSec > 0) {
      return true;
    }
    if (winStart >= size || winCapacity <= 0) return true;
    const needed = Math.min(winCapacity, size - winStart);
    return this.hasSufficientWindow(winStart, Math.floor(needed * 0.75), false);
  }

  /** Whether any player HTTP response is currently being served by this cache. */
  get inUse(): boolean {
    return this.activeReaders > 0 || this.waitingReaders > 0;
  }

  /** Drops large media windows (keeping tiny header + Cues) to reclaim RAM. Returns bytes freed. */
  evictMediaWindows(): number {
    if ((!this.windows.length && !this.recent) || this.inUse) return 0;
    const before = this.memoryBytes();
    for (const win of this.windows) {
      destroyFill(win.fill);
      destroyHeld(win.continuation);
      win.fill = undefined;
      win.continuation = undefined;
      win.data = undefined;
      win.length = 0;
    }
    this.windows = [];
    this.recent = undefined;
    this.notify();
    return Math.max(0, before - this.memoryBytes());
  }

  /** Aborts speculative background fills (leaving any live player readers untouched). */
  cancelSpeculativePrefetch(): void {
    if (this.activeReaders > 0) return;
    if (this.fill?.bounded) {
      destroyFill(this.fill);
      this.fill = undefined;
    }
    if (this.cuesCache?.fill?.bounded) {
      destroyFill(this.cuesCache.fill);
      this.cuesCache.fill = undefined;
      if (!this.cuesCache.complete) {
        this.cuesCache = undefined;
        this.cuesChecked = false;
      }
    }
    this.windows = this.windows.filter((win) => {
      if (!win.fill?.bounded) return true;
      destroyFill(win.fill);
      destroyHeld(win.continuation);
      win.fill = undefined;
      win.continuation = undefined;
      // Keep the prefix for the next Play. Don't hold a whole window for a brief visit.
      if (win.data && win.length > 0 && win.length < win.capacity / 2) {
        win.data = Buffer.from(win.data.subarray(0, win.length));
      }
      return win.length > 0;
    });
    this.notify();
  }

  /** Destroys any parked upstream continuations without touching cached RAM buffers or active fills. */
  dropParkedContinuations(): void {
    destroyHeld(this.continuation);
    this.continuation = undefined;
    if (this.cuesCache) {
      destroyHeld(this.cuesCache.continuation);
      this.cuesCache.continuation = undefined;
    }
    for (const win of this.windows) {
      destroyHeld(win.continuation);
      win.continuation = undefined;
    }
  }

  /**
   * Pre-opens the upstream continuation right after a completed start or resume window for a
   * confirmed play so the Drive round trip overlaps mpv's file-load, Cues read, seek and first frame.
   */
  prepareContinuation(startSec: number): boolean {
    if (this.disposed || !this.headComplete || this.size === undefined || !this.head) return false;
    let targetPos = this.headLength;
    if (startSec > 0) {
      if (!this.matroska || !this.cuesCache?.data) return false;
      const lookupSec = Math.max(0, startSec - RESUME_PREROLL_SEC);
      const clusterOffset = matroskaOffsetForTime(this.head.subarray(0, this.headLength), this.cuesCache.data, lookupSec);
      if (clusterOffset === undefined || clusterOffset >= this.size) return false;
      targetPos = clusterOffset < this.headLength ? this.headLength : clusterOffset;
    }
    let win = this.findWindowFor(targetPos);
    if (!win && startSec > 0 && this.matroska && this.cuesCache?.data) {
      const exactOffset = matroskaOffsetForTime(this.head.subarray(0, this.headLength), this.cuesCache.data, startSec);
      if (exactOffset !== undefined && exactOffset < this.size) {
        win = this.findWindowFor(exactOffset < this.headLength ? this.headLength : exactOffset);
      }
    }
    return win ? this.openWindowContinuation(win) : false;
  }

  private openWindowContinuation(win: CachedWindow): boolean {
    if (this.disposed || this.size === undefined) return false;
    if (!win.complete || win.fill || win.continuation || win.start + win.length >= this.size) return false;
    const after = win.start + win.length;
    if (this.recent && after >= this.recent.start && after < this.recent.end) return false;
    this.hold(
      after,
      `the range after the cached ${win.kind} window`,
      (held) => { win.continuation = held; },
      (held) => win.continuation === held,
    );
    return true;
  }

  /**
   * Closes live upstream sockets (fills and parked streams) when rclone stops while idle, keeping
   * already-completed RAM buffers so a later play still starts instantly once rclone restarts.
   */
  detachBackendStreams(): void {
    destroyFill(this.fill);
    this.fill = undefined;
    destroyHeld(this.continuation);
    this.continuation = undefined;
    if (this.cuesCache) {
      destroyFill(this.cuesCache.fill);
      destroyHeld(this.cuesCache.continuation);
      this.cuesCache.fill = undefined;
      this.cuesCache.continuation = undefined;
      if (!this.cuesCache.complete) {
        this.cuesCache = undefined;
        this.cuesChecked = false;
      }
    }
    this.windows = this.windows.filter((win) => {
      destroyFill(win.fill);
      destroyHeld(win.continuation);
      win.fill = undefined;
      win.continuation = undefined;
      return win.length > 0;
    });
    this.notify();
  }

  /** How much of the head may be sent to the player. */
  private get servable(): number {
    return this.indexCheck === "settled" ? this.headLength : 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sharedRead?.abort.abort();
    destroyFill(this.fill);
    this.fill = undefined;
    destroyHeld(this.continuation);
    this.continuation = undefined;
    if (this.cuesCache) {
      destroyFill(this.cuesCache.fill);
      destroyHeld(this.cuesCache.continuation);
      this.cuesCache = undefined;
    }
    for (const win of this.windows) {
      destroyFill(win.fill);
      destroyHeld(win.continuation);
      win.data = undefined;
    }
    this.windows = [];
    this.recent = undefined;
    this.head = undefined;
    this.headLength = 0;
    this.notify();
  }

  /** See matroskaDolbyVisionProfile; `undefined` until the cached header holds the Tracks element. */
  dolbyVisionProfile(): number | null | undefined {
    if (this.disposed || !this.matroska || !this.head || !this.headLength) return undefined;
    return matroskaDolbyVisionProfile(this.head.subarray(0, this.headLength));
  }

  private get headComplete(): boolean {
    return this.head !== undefined && this.headLength === this.head.length;
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  /** Resolves once `ready()` becomes true or the cache is disposed. */
  private waitUntil(ready: () => boolean): Promise<void> {
    if (ready() || this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        if (ready() || this.disposed) {
          this.waiters.delete(wake);
          resolve();
        }
      };
      this.waiters.add(wake);
    });
  }

  /** Resolves once the head can serve byte `position`, or nothing more is arriving. */
  private waitForHead(position: number): Promise<void> {
    return this.waitUntil(() => this.servable > position || (!this.fill && !this.indexing));
  }

  private dropHeldOnClose(clear: () => void, response: IncomingMessage, timer?: NodeJS.Timeout): void {
    response.once("close", () => {
      clear();
      clearTimeout(timer);
    });
  }

  private rememberStream(position: number, chunk: Buffer): void {
    if (!this.recent) {
      this.recent = { data: Buffer.allocUnsafe(Math.min(COLD_SEEK_CACHE_BYTES, this.size!)), start: position, end: position };
      this.onMemoryChange?.();
    }
    const ring = this.recent;
    if (position !== ring.end) ring.start = position; // A seek must never expose bytes across a gap.
    ring.end = position + chunk.length;
    ring.start = Math.max(ring.start, ring.end - ring.data.length);
    const from = Math.max(position, ring.start);
    const offset = from % ring.data.length;
    const copied = chunk.copy(ring.data, offset, from - position);
    if (from + copied < ring.end) chunk.copy(ring.data, 0, from - position + copied);
  }

  /** Sends `position`..`end` of the file from `response`, reopening upstream if the connection drops. */
  private pipe(res: ServerResponse, response: IncomingMessage, leftover: Buffer, skip: number,
    position: number, end: number): void {
    const size = this.size!;
    const generation = this.generation;
    const capture = end === size - 1 && this.playbackReads.has(res) && !this.validatorsMismatch(response);
    pipeResumable({
      res, response, leftover, skip, position, end, total: size,
      onChunk: capture ? (from, chunk) => {
        if (!this.disposed && this.generation === generation) this.rememberStream(from, chunk);
      } : undefined,
      reopen: (from) => this.disposed
        ? Promise.reject(new Error("The playback target changed"))
        : this.open(from, end === size - 1 ? undefined : end),
      onReconnect: (from, attempt, reason) =>
        tracePlayback(`stream cache: reconnecting at byte ${from} (attempt ${attempt}): ${reason}`),
    });
  }

  private hold(position: number, kind: string, assign: (held: HeldStream | undefined) => void, matches: (held: HeldStream) => boolean): HeldStream {
    const held: HeldStream = {
      position,
      leftover: Buffer.alloc(0),
      ready: false,
      response: this.open(position).then((response) => {
        response.on("error", () => {});
        if (validRange(response, position, this.size) === undefined) {
          response.destroy();
          held.ready = true;
          return null;
        }
        held.ready = true;
        this.dropHeldOnClose(() => { if (matches(held)) assign(undefined); }, response, held.timer);
        return response;
      }, () => {
        held.ready = true;
        return null;
      }),
    };
    assign(held);
    held.timer = setTimeout(() => {
      if (matches(held)) assign(undefined);
      destroyHeld(held);
    }, PARKED_STREAM_MS);
    held.timer.unref();
    tracePlayback(`stream cache: requesting ${kind} at byte ${position} ahead of the player`);
    return held;
  }

  private validatorsMismatch(response: IncomingMessage): boolean {
    if (this.size !== undefined) {
      const cr = typeof response.headers["content-range"] === "string" ? response.headers["content-range"] : "";
      const m = /^bytes \d+-\d+\/(\d+)$/.exec(cr);
      if (m && Number(m[1]) !== this.size) return true;
    }
    const prevEtag = typeof this.headers.etag === "string" ? this.headers.etag : undefined;
    const nextEtag = typeof response.headers.etag === "string" ? response.headers.etag : undefined;
    if (prevEtag && nextEtag && prevEtag !== nextEtag) return true;
    const prevLm = typeof this.headers["last-modified"] === "string" ? this.headers["last-modified"] : undefined;
    const nextLm = typeof response.headers["last-modified"] === "string" ? response.headers["last-modified"] : undefined;
    if (prevLm && nextLm && prevLm !== nextLm) return true;
    return false;
  }

  private invalidateOnMismatch(): void {
    if (this.activeReaders > 0) return;
    this.generation += 1;
    destroyFill(this.fill);
    destroyHeld(this.continuation);
    this.fill = undefined;
    this.continuation = undefined;
    this.head = undefined;
    this.headLength = 0;
    this.size = undefined;
    this.headers = {};
    this.indexCheck = this.matroska ? "pending" : "settled";
    this.unindexed = false;
    this.indexing = undefined;
    if (this.cuesCache) {
      destroyFill(this.cuesCache.fill);
      destroyHeld(this.cuesCache.continuation);
      this.cuesCache = undefined;
    }
    this.cuesChecked = false;
    this.evictMediaWindows();
    this.notify();
    this.onMemoryChange?.();
  }

  private parkContinuation(
    response: IncomingMessage,
    position: number,
    leftover: Buffer,
    assign: (held: HeldStream | undefined) => void,
    matches: (held: HeldStream) => boolean,
  ): void {
    const held: HeldStream = {
      position,
      leftover,
      ready: true,
      response: Promise.resolve(response),
    };
    held.timer = setTimeout(() => {
      if (matches(held)) assign(undefined);
      destroyHeld(held);
    }, PARKED_STREAM_MS);
    held.timer.unref();
    assign(held);
    this.dropHeldOnClose(() => { if (matches(held)) assign(undefined); }, response, held.timer);
  }

  /** Starts (or resumes) filling the head from upstream. Resolves false when that fails. */
  private startFill(bounded = false): Promise<boolean> {
    if (this.fill) return this.fill.ready;
    if (this.headComplete) return Promise.resolve(true);
    const start = this.headLength;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const abort = bounded ? new AbortController() : undefined;
    const fill: FillHandle = { ready: Promise.resolve(false), done, bounded, abort };
    this.fill = fill;
    const finish = () => {
      if (this.fill !== fill) { resolveDone(); return; }
      clearTimeout(fill.timer);
      this.fill = undefined;
      this.checkIndex(true);
      this.notify();
      resolveDone();
    };
    const armTimer = () => {
      fill.timer = setTimeout(() => {
        if (this.fill !== fill) return;
        if (this.activeReaders > 0) { armTimer(); return; }
        fill.abort?.abort();
        fill.response?.destroy();
        finish();
      }, PREFETCH_RANGE_TIMEOUT_MS);
      fill.timer.unref();
    };
    if (bounded) armTimer();
    const requestedEnd = bounded ? this.headCapacity - 1 : undefined;
    const openOpts = bounded ? { signal: abort?.signal, timeoutMs: PREFETCH_RANGE_TIMEOUT_MS } : undefined;
    fill.ready = this.open(start, requestedEnd, openOpts).then((response) => {
      response.on("error", () => {});
      const size = validRange(response, start, this.size);
      if (this.disposed || this.fill !== fill || size === undefined || this.validatorsMismatch(response)) {
        response.destroy();
        if (this.validatorsMismatch(response)) this.invalidateOnMismatch();
        finish();
        return false;
      }
      fill.response = response;
      this.size = size;
      if (!start) {
        this.headers = {};
        for (const name of FORWARDED_HEADERS) {
          const value = response.headers[name];
          if (value !== undefined) this.headers[name] = value;
        }
      }
      if (!this.head) {
        this.head = Buffer.allocUnsafe(Math.min(this.headCapacity, size));
        this.onMemoryChange?.();
      }
      const head = this.head;
      const onData = (chunk: Buffer) => {
        if (this.fill !== fill) return;
        const copied = chunk.copy(head, this.headLength, 0, Math.min(chunk.length, head.length - this.headLength));
        this.headLength += copied;
        this.checkIndex(false);
        this.findCues(bounded);
        if (this.headLength < head.length) { this.notify(); return; }
        // The head is full: hold the continuation for live plays, or close cleanly for bounded prefetch.
        response.off("data", onData);
        if (!bounded && this.headLength < size) {
          response.pause();
          destroyHeld(this.continuation);
          this.parkContinuation(
            response,
            this.headLength,
            chunk.subarray(copied),
            (held) => { this.continuation = held; },
            (held) => this.continuation === held,
          );
        } else {
          response.destroy();
        }
        fill.response = undefined;
        finish();
      };
      response.on("data", onData);
      response.once("end", finish);
      response.once("close", finish);
      return true;
    }, () => {
      finish();
      return false;
    });
    return fill.ready;
  }

  /**
   * Checks whether the header lacks an index that a streaming upload appended, and if so reads the
   * end of the file and rewrites the header in memory to name it. `complete` means no more head
   * bytes are coming.
   */
  private checkIndex(complete: boolean): void {
    if (this.indexCheck !== "pending" || this.indexing || !this.head || this.size === undefined) return;
    const layout = matroskaIndexLayout(this.head.subarray(0, this.headLength),
      complete || this.headLength >= Math.min(SEEKHEAD_SCAN_BYTES, this.head.length));
    if (layout === undefined) return;
    if (layout === null) { this.settleIndex(); return; }
    const size = this.size;
    const gen = this.generation;
    const bounded = this.fill?.bounded ?? false;
    this.indexing = this.readTail(size).then((tail) => {
      if (this.disposed || this.generation !== gen || !this.head) return;
      const cues = tail && matroskaAppendedCues(tail.data, tail.start, layout.segmentData);
      if (cues !== undefined && patchMatroskaIndex(this.head, layout, cues, size)) {
        tracePlayback("stream cache: pointed the header at the Cues appended by the streaming upload");
        this.cuesChecked = false;
      } else if (tail) {
        tracePlayback("stream cache: this Matroska file has no seek index");
        this.unindexed = true;
        this.onUnindexed?.();
      } else {
        tracePlayback("stream cache: could not read the end of the file to find its seek index");
      }
    }).finally(() => {
      if (this.generation === gen) this.settleIndex(bounded);
    });
  }

  private settleIndex(bounded = this.fill?.bounded ?? false): void {
    this.indexCheck = "settled";
    this.indexing = undefined;
    // A canceled speculative tail read may finish late. Only its still-live prefetch
    // (or a player) should start another request for the newly discovered Cues.
    if (!bounded || this.activeReaders) this.findCues(bounded);
    this.notify();
  }

  /** The last bytes of the file, or undefined when they cannot be read in time. */
  private async readTail(size: number): Promise<{ data: Buffer; start: number } | undefined> {
    const start = Math.max(0, size - TAIL_BYTES);
    let response: IncomingMessage | undefined;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { response?.destroy(); resolve(undefined); }, TAIL_TIMEOUT_MS);
      timer.unref();
    });
    const read = (async () => {
      try {
        tracePlayback(`stream cache: requesting the end of the file at byte ${start} for its seek index`);
        response = await this.open(start, size - 1);
        response.on("error", () => {});
        if (this.disposed || validRange(response, start, size) === undefined) { response.destroy(); return undefined; }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of response as AsyncIterable<Buffer>) {
          chunks.push(chunk);
          total += chunk.length;
          if (total > size - start) { response.destroy(); return undefined; }
        }
        return total === size - start ? { data: Buffer.concat(chunks), start } : undefined;
      } catch {
        response?.destroy();
        return undefined;
      }
    })();
    try {
      return await Promise.race([read, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Requests and caches a Matroska file's Cues in memory as soon as the SeekHead names them. */
  private findCues(bounded = false): void {
    if (this.cuesChecked || !this.matroska || this.size === undefined || !this.head) return;
    const offset = matroskaCuesOffset(this.head.subarray(0, this.headLength));
    if (offset === undefined) {
      if (this.headLength >= Math.min(SEEKHEAD_SCAN_BYTES, this.head.length)) this.cuesChecked = true;
      return;
    }
    this.cuesChecked = true;
    if (offset < this.head.length || offset >= this.size) return;
    if (this.cuesCache?.start === offset && (this.cuesCache.complete || this.cuesCache.fill)) return;
    this.startCuesFill(offset, bounded);
  }

  private startCuesFill(offset: number, bounded: boolean): Promise<boolean> {
    if (this.size === undefined || offset >= this.size) return Promise.resolve(false);
    if (this.cuesCache && this.cuesCache.start === offset) {
      if (this.cuesCache.complete) return Promise.resolve(true);
      if (this.cuesCache.fill) return this.cuesCache.fill.ready;
    }
    if (this.cuesCache) {
      destroyFill(this.cuesCache.fill);
      destroyHeld(this.cuesCache.continuation);
    }
    const maxBytes = Math.min(MAX_CUES_CACHE_BYTES, this.size - offset);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const abort = bounded ? new AbortController() : undefined;
    const fill: FillHandle = { ready: Promise.resolve(false), done, bounded, abort };
    const cues: CachedCues = {
      start: offset,
      maxBytes,
      targetBytes: maxBytes,
      sized: false,
      chunks: [],
      length: 0,
      complete: false,
      fill,
    };
    this.cuesCache = cues;
    const finish = (complete: boolean) => {
      if (cues.fill !== fill) { resolveDone(); return; }
      clearTimeout(fill.timer);
      cues.fill = undefined;
      if (complete && cues.length > 0) {
        if (!cues.data) {
          cues.data = Buffer.concat(cues.chunks, cues.length);
          cues.chunks = [];
        }
        cues.complete = true;
        this.onMemoryChange?.();
      } else if (!cues.complete && cues.length === 0) {
        if (this.cuesCache === cues) this.cuesCache = undefined;
      }
      this.notify();
      resolveDone();
    };
    const armTimer = () => {
      fill.timer = setTimeout(() => {
        if (cues.fill !== fill) return;
        if (this.activeReaders > 0) { armTimer(); return; }
        fill.abort?.abort();
        fill.response?.destroy();
        finish(false);
      }, PREFETCH_RANGE_TIMEOUT_MS);
      fill.timer.unref();
    };
    if (bounded) armTimer();
    tracePlayback(`stream cache: requesting Matroska index at byte ${offset} ahead of the player`);
    const requestedEnd = bounded ? offset + maxBytes - 1 : undefined;
    const openOpts = bounded ? { signal: abort?.signal, timeoutMs: PREFETCH_RANGE_TIMEOUT_MS } : undefined;
    fill.ready = this.open(offset, requestedEnd, openOpts).then((response) => {
      response.on("error", () => {});
      const size = validRange(response, offset, this.size);
      if (this.disposed || cues.fill !== fill || size === undefined || this.validatorsMismatch(response)) {
        response.destroy();
        if (this.validatorsMismatch(response)) this.invalidateOnMismatch();
        finish(false);
        return false;
      }
      fill.response = response;
      const onData = (chunk: Buffer) => {
        if (cues.fill !== fill) return;
        const remaining = cues.targetBytes - cues.length;
        const take = Math.min(chunk.length, Math.max(0, remaining));
        if (take > 0) {
          cues.chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
          cues.length += take;
        }
        // Shrink target to the exact Matroska Cues element size once its header arrives.
        if (!cues.sized && cues.length >= 12) {
          cues.sized = true;
          const prefix = sliceChunks(cues.chunks, cues.length, 0, Math.min(cues.length, 32));
          const elementSize = matroskaElementTotalSize(prefix, CUES_ID);
          if (elementSize !== undefined && elementSize > 0 && elementSize <= cues.maxBytes) {
            const toEof = size - offset;
            cues.targetBytes = toEof - elementSize <= CUES_TRAILING_MARGIN_BYTES
              ? Math.min(cues.maxBytes, toEof)
              : elementSize;
            if (cues.length > cues.targetBytes) {
              // Trim the excess into leftover for any live continuation.
              cues.data = sliceChunks(cues.chunks, cues.length, 0, cues.targetBytes);
              const trimmedLeftover = Buffer.concat([
                sliceChunks(cues.chunks, cues.length, cues.targetBytes, cues.length),
                chunk.subarray(take),
              ]);
              cues.chunks = [];
              cues.length = cues.targetBytes;
              response.off("data", onData);
              if (!bounded && offset + cues.length < size) {
                response.pause();
                this.parkContinuation(
                  response,
                  offset + cues.length,
                  trimmedLeftover,
                  (held) => { cues.continuation = held; },
                  (held) => cues.continuation === held,
                );
              } else {
                response.destroy();
              }
              fill.response = undefined;
              cues.complete = true;
              this.onMemoryChange?.();
              finish(true);
              return;
            }
          }
        }
        if (cues.length < cues.targetBytes) {
          this.notify();
          return;
        }
        response.off("data", onData);
        if (!bounded && offset + cues.length < size) {
          response.pause();
          this.parkContinuation(
            response,
            offset + cues.length,
            chunk.subarray(take),
            (held) => { cues.continuation = held; },
            (held) => cues.continuation === held,
          );
        } else {
          response.destroy();
        }
        fill.response = undefined;
        finish(true);
      };
      response.on("data", onData);
      response.once("end", () => finish(offset + cues.length >= size || cues.length >= cues.targetBytes));
      response.once("close", () => finish(offset + cues.length >= size || cues.length >= cues.targetBytes));
      return true;
    }, () => {
      finish(false);
      return false;
    });
    return fill.ready;
  }

  private findWindowFor(position: number): CachedWindow | undefined {
    for (const win of this.windows) {
      if (position < win.start) continue;
      if (position < win.start + win.length) return win;
      if (win.fill && position <= win.start + win.length + MAX_SKIP_BYTES && position < win.start + win.capacity) {
        return win;
      }
    }
    return undefined;
  }

  private hasSufficientWindow(start: number, minBytes: number, includeFilling = true): boolean {
    for (const win of this.windows) {
      if (start < win.start || start >= win.start + win.capacity) continue;
      const available = (win.complete ? win.length : win.capacity) - (start - win.start);
      if (available >= minBytes && (win.complete || (includeFilling && win.fill))) return true;
    }
    return false;
  }

  private evictOldestWindowIfFull(): void {
    while (this.windows.length >= MAX_WINDOWS) {
      let victimIndex = -1;
      let oldest = Infinity;
      for (let i = 0; i < this.windows.length; i += 1) {
        if (this.windows[i].lastUsedAt < oldest) {
          oldest = this.windows[i].lastUsedAt;
          victimIndex = i;
        }
      }
      if (victimIndex < 0) break;
      const [victim] = this.windows.splice(victimIndex, 1);
      destroyFill(victim.fill);
      destroyHeld(victim.continuation);
      victim.data = undefined;
      victim.length = 0;
      this.onMemoryChange?.();
    }
  }

  private startWindowFill(kind: CachedWindow["kind"], start: number, capacity: number, bounded: boolean): CachedWindow | undefined {
    if (this.disposed || this.size === undefined || start >= this.size || capacity <= 0) return undefined;
    const clampedCapacity = Math.min(capacity, this.size - start);
    if (clampedCapacity <= 0) return undefined;
    const partial = bounded ? this.windows.find((win) => win.kind === kind && win.start === start &&
      win.capacity === clampedCapacity && !win.fill && !win.complete && win.data && win.length > 0) : undefined;
    if (!partial) this.evictOldestWindowIfFull();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const abort = bounded ? new AbortController() : undefined;
    const fill: FillHandle = { ready: Promise.resolve(false), done, bounded, abort };
    const win: CachedWindow = partial ?? {
      kind, start, capacity: clampedCapacity, length: 0, complete: false, lastUsedAt: Date.now(),
    };
    win.fill = fill;
    if (!partial) this.windows.push(win);
    const previousLength = win.length;
    const from = start + previousLength;
    let firstByteAt = 0;
    let fromDisk = false;
    // A bounded prefetch fill is one unthrottled stream: a free sample of Drive speed. Unbounded
    // fills feed a live player, whose paced reads would understate it. Partial fills count too,
    // so a link too slow to finish the window in time is still measured.
    const sampleThroughput = () => {
      if (bounded && !fromDisk && firstByteAt && win.length > previousLength) {
        recordDriveThroughputSample(win.length - previousLength, performance.now() - firstByteAt);
      }
    };
    const finish = (completed: boolean) => {
      if (win.fill !== fill) { resolveDone(); return; }
      clearTimeout(fill.timer);
      win.fill = undefined;
      if (completed && win.length > 0) {
        win.complete = true;
      } else if (win.length === 0) {
        const idx = this.windows.indexOf(win);
        if (idx >= 0) this.windows.splice(idx, 1);
        win.data = undefined;
        this.onMemoryChange?.();
      }
      this.notify();
      resolveDone();
    };
    const armTimer = () => {
      fill.timer = setTimeout(() => {
        if (win.fill !== fill) return;
        if (this.activeReaders > 0) { armTimer(); return; }
        sampleThroughput();
        fill.abort?.abort();
        fill.response?.destroy();
        finish(false);
      }, PREFETCH_RANGE_TIMEOUT_MS);
      fill.timer.unref();
    };
    if (bounded) armTimer();
    const requestedEnd = bounded ? start + clampedCapacity - 1 : undefined;
    const openOpts = bounded ? { signal: abort?.signal, timeoutMs: PREFETCH_RANGE_TIMEOUT_MS } : { urgent: true };
    tracePlayback(`stream cache: prefetching ${kind} window (${Math.round((clampedCapacity - previousLength) / (1024 * 1024))} MiB) at byte ${from}`);
    fill.ready = this.open(from, requestedEnd, openOpts).then((response) => {
      response.on("error", () => {});
      const size = validRange(response, from, this.size);
      if (this.disposed || win.fill !== fill || size === undefined || this.validatorsMismatch(response)) {
        response.destroy();
        if (this.validatorsMismatch(response)) this.invalidateOnMismatch();
        finish(false);
        return false;
      }
      fill.response = response;
      fromDisk = response.fromDisk === true;
      if (!win.data || win.data.length < clampedCapacity) {
        const expanded = Buffer.allocUnsafe(clampedCapacity);
        win.data?.copy(expanded, 0, 0, previousLength);
        win.data = expanded;
      }
      this.onMemoryChange?.();
      const buf = win.data;
      const onData = (chunk: Buffer) => {
        if (win.fill !== fill) return;
        if (!firstByteAt) firstByteAt = performance.now();
        const copied = chunk.copy(buf, win.length, 0, Math.min(chunk.length, buf.length - win.length));
        win.length += copied;
        if (win.length < buf.length) {
          this.notify();
          return;
        }
        if (!fill.abort?.signal.aborted) sampleThroughput();
        response.off("data", onData);
        if (!bounded && win.start + win.length < size) {
          response.pause();
          destroyHeld(win.continuation);
          this.parkContinuation(
            response,
            win.start + win.length,
            chunk.subarray(copied),
            (held) => { win.continuation = held; },
            (held) => win.continuation === held,
          );
        } else {
          response.destroy();
        }
        fill.response = undefined;
        finish(true);
      };
      response.on("data", onData);
      response.once("end", () => finish(win.length >= buf.length || win.start + win.length >= size));
      response.once("close", () => finish(win.length >= buf.length || win.start + win.length >= size));
      return true;
    }, () => {
      finish(false);
      return false;
    });
    return win;
  }

  /**
   * Fills a bounded window from authenticated shared records as they arrive, so a player can
   * stream its first megabytes immediately. On a stall, tamper or short object the verified
   * prefix stays and the caller continues from the provider at the first missing byte.
   */
  private async fillFromShared(kind: "start" | "resume", start: number, capacity: number,
    opened: SharedStream, abort: AbortController, onBytes?: (bytes: number) => void): Promise<boolean> {
    const partial = this.windows.find((win) => win.kind === kind && win.start === start &&
      win.capacity === capacity && !win.fill && !win.complete && win.data && win.length > 0);
    if (!partial) this.evictOldestWindowIfFull();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const fill: FillHandle = { ready: Promise.resolve(true), done, bounded: true, abort };
    const win: CachedWindow = partial ?? { kind, start, capacity, length: 0, complete: false, lastUsedAt: Date.now() };
    if (!win.data || win.data.length < capacity) {
      const expanded = Buffer.allocUnsafe(capacity);
      win.data?.copy(expanded, 0, 0, win.length);
      win.data = expanded;
    }
    win.fill = fill;
    if (!partial) this.windows.push(win);
    this.onMemoryChange?.();
    this.notify();
    const stall = () => {
      clearTimeout(fill.timer);
      fill.timer = setTimeout(() => {
        tracePlayback(`shared cache: ${kind} window stalled at byte ${start + win.length}, falling back`);
        abort.abort();
      }, SHARED_STALL_MS);
      fill.timer.unref();
    };
    stall();
    let offset = 0;
    let complete = false;
    try {
      for await (const record of opened.records) {
        if (win.fill !== fill || this.disposed || !win.data) break;
        stall();
        // A partial prefix kept from a cancelled visit: skip the bytes already in RAM.
        const from = Math.max(0, win.length - offset);
        const copied = from < record.length
          ? record.copy(win.data, win.length, from, Math.min(record.length, from + capacity - win.length)) : 0;
        offset += record.length;
        win.length += copied;
        if (copied) onBytes?.(copied);
        this.notify();
        if (win.length >= capacity) { complete = true; break; }
      }
    } catch { /* Keep the authenticated prefix. */ }
    clearTimeout(fill.timer);
    if (!complete) abort.abort();
    if (win.fill === fill) {
      win.fill = undefined;
      if (complete) {
        win.complete = true;
      } else if (win.length === 0) {
        const idx = this.windows.indexOf(win);
        if (idx >= 0) this.windows.splice(idx, 1);
        win.data = undefined;
        this.onMemoryChange?.();
      }
      this.notify();
    }
    resolveDone();
    return complete && win.complete;
  }

  // Publish the in-flight lookup before yielding. The prefetcher is the first waiter, so
  // it installs authenticated bytes (or starts a single provider fill) before Play continues.
  private readShared<T>(start: number, maxBytes: number, signal: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<T | undefined>): Promise<T | undefined> {
    const abort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    // A cold key lookup or a stalled client may not observe abort immediately.
    let stop!: () => void;
    const cancelled = new Promise<undefined>(resolve => { stop = () => resolve(undefined); });
    combined.addEventListener("abort", stop, { once: true });
    const pending = read(combined).catch(() => undefined);
    const done = Promise.race([pending, cancelled]).finally(() => {
      combined.removeEventListener("abort", stop);
      if (this.sharedRead?.abort === abort) this.sharedRead = undefined;
    });
    this.sharedRead = { start, end: start + maxBytes, abort, done };
    return done as Promise<T | undefined>;
  }

  private async joinSharedRead(start: number, end?: number): Promise<void> {
    // A small header check only needs the index. A player opening bytes=0- may also
    // need the contiguous start window, while a resume seek should only join its own range.
    for (let step = 0; step < 2; step++) {
      const pending = this.sharedRead;
      if (!pending || this.disposed) return;
      const index = pending.start === 0;
      const matches = index ? start < this.headCapacity :
        (start >= pending.start && start < pending.end) ||
        (pending.start === this.headLength && start < pending.start && (end === undefined || end >= pending.start));
      if (!matches) return;
      const timer = setTimeout(() => {
        tracePlayback(`shared cache: player timed out waiting for ${index ? "index" : "window"}, falling back`);
        pending.abort.abort();
      }, index ? SHARED_INDEX_WAIT_MS : SHARED_WINDOW_WAIT_MS);
      this.waitingReaders++;
      try {
        await pending.done;
      } finally {
        clearTimeout(timer);
        this.waitingReaders--;
      }
      if (!index) return;
    }
  }

  // Persist the settled (possibly patched) header and seek table together. Never persist
  // a partial header, a failed tail lookup, or any of the player's live streams.
  private saveIndex(shared: MediaCache): void {
    if (!this.head || this.size !== shared.size || !this.hasCachedTarget(0, 0)) return;
    if (this.matroska && !this.unindexed && matroskaIndexLayout(this.head, true)) return;
    const metadata = Buffer.from(JSON.stringify({ headers: this.headers, unindexed: this.unindexed }));
    if (metadata.length > 4096) return;
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(metadata.length);
    shared.write("index", 0, Buffer.concat([prefix, metadata, this.head, this.cuesCache?.data ?? Buffer.alloc(0)]));
  }

  private restoreIndex(shared: MediaCache, data: Buffer): boolean {
    if (this.head || this.fill || this.activeReaders || data.length < 4) return false;
    const metaLength = data.readUInt32BE();
    const length = Math.min(shared.size, this.headCapacity);
    const end = 4 + metaLength + length;
    if (metaLength > 4096 || end > data.length || data.length - end > MAX_CUES_CACHE_BYTES) return false;
    let metadata;
    try { metadata = JSON.parse(data.toString("utf8", 4, 4 + metaLength)); } catch { return false; }
    const head = data.subarray(4 + metaLength, end);
    const start = this.matroska ? matroskaCuesOffset(head) : undefined;
    const cues = data.subarray(end);
    if (start !== undefined && start >= length && start < shared.size) {
      if (!cues.length || start + cues.length > shared.size) return false;
      this.cuesCache = { start, maxBytes: cues.length, targetBytes: cues.length, sized: true,
        chunks: [], length: cues.length, data: cues, complete: true };
    } else if (cues.length) return false;
    for (const name of FORWARDED_HEADERS) {
      const value = metadata?.headers?.[name];
      if (typeof value === "string" && !/[^\t\x20-\x7e\x80-\xff]/.test(value)) this.headers[name] = value;
    }
    this.head = head;
    this.headLength = length;
    this.size = shared.size;
    this.unindexed = metadata?.unindexed === true;
    this.cuesChecked = true;
    this.indexCheck = "settled";
    this.onMemoryChange?.();
    this.notify();
    return true;
  }

  /**
   * Proactively fetches the header, Matroska Cues, and a bounded start or resume media window into
   * RAM. Every upstream request is bounded and stops cleanly at `windowBytes` or on `signal` abort.
   */
  async prefetch({ startSec, windowBytes, signal, shared, diskCoveredTo, onSharedBytes }: PrefetchOptions): Promise<boolean> {
    if (this.disposed || signal?.aborted) return false;
    const onAbort = () => this.cancelSpeculativePrefetch();
    signal?.addEventListener("abort", onAbort, { once: true });
    const earlyAbort = new AbortController();
    let early: { start: number; max: number; opened: Promise<SharedStream | undefined> } | undefined;
    let earlyUsed = false;
    try {
      const generation = this.generation;
      let saveIndex = false;
      // From the beginning, the start window sits right after the header whatever the index
      // holds, so look it up alongside the index instead of one round trip later.
      const lookUpStartEarly = (shared: MediaCache) => {
        const earlyStart = Math.min(shared.size, this.headCapacity);
        if (startSec > 0 || windowBytes <= 0 || earlyStart >= shared.size) return;
        const max = Math.min(shared.size - earlyStart, 80 * 1024 ** 2);
        const both = signal ? AbortSignal.any([signal, earlyAbort.signal]) : earlyAbort.signal;
        const opened = shared.stream ? shared.stream("start", earlyStart, max, both)
          : wholeObject(shared.read("start", earlyStart, max, both));
        early = { start: earlyStart, max, opened: opened.catch(() => undefined) };
      };
      // This device's own disk answers sooner than the shared cache. What it held is still
      // published there when missing, for the other devices.
      const onDisk = (start: number, bytes: number) => diskCoveredTo !== undefined && diskCoveredTo(start) - start >= bytes;
      const publish = async (kind: "index" | "start" | "resume", offset: number, write: () => void) => {
        const stored = await shared?.has?.(kind, offset, signal).catch(() => true);
        if (stored === false && !this.disposed && !signal?.aborted && generation === this.generation) write();
      };
      let diskIndex = false;
      if (shared && !this.head && !this.fill && !this.activeReaders && onDisk(0, Math.min(shared.size, this.headCapacity))) {
        diskIndex = true;
      } else if (shared && !this.head && !this.fill && !this.activeReaders) {
        const max = this.headCapacity + MAX_CUES_CACHE_BYTES + 4100;
        const index = this.readShared(0, max, signal, (combined) => shared.read("index", 0, max, combined));
        lookUpStartEarly(shared);
        const data = await index;
        if (this.disposed || signal?.aborted || generation !== this.generation) return false;
        saveIndex = !data || !this.restoreIndex(shared, data);
        // The header and seek index it restored, not the metadata around them.
        if (!saveIndex) onSharedBytes?.(this.headLength + (this.cuesCache?.length ?? 0));
      }
      // 1. Header (bounded up to HEAD_CACHE_BYTES) + index check.
      if (!this.headComplete) {
        const ok = await this.startFill(true);
        if (!ok || this.disposed || signal?.aborted) return false;
        if (this.fill) await this.fill.done;
      }
      if (this.indexing) await this.indexing;
      if (this.disposed || signal?.aborted || this.size === undefined || !this.head || !this.headComplete) return false;

      // 2. Matroska Cues (cached in RAM, trimmed to exact element size).
      if (this.matroska) {
        this.findCues(true);
        if (this.cuesCache?.fill) await this.cuesCache.fill.done;
        if (this.disposed || signal?.aborted) return false;
      }

      if (shared && saveIndex) this.saveIndex(shared);
      const indexPublished = shared && diskIndex ? publish("index", 0, () => this.saveIndex(shared)) : undefined;

      // 3. Bounded start or resume media window.
      const size = this.size;
      const targetWindowBytes = Math.max(0, Math.floor(windowBytes));
      if (targetWindowBytes <= 0) return true;

      let winKind: "start" | "resume" = "start";
      let winStart = this.headLength;
      let winCapacity = Math.max(0, targetWindowBytes - this.headLength);

      if (startSec > 0 && this.matroska && this.cuesCache?.data) {
        const lookupSec = Math.max(0, startSec - RESUME_PREROLL_SEC);
        const clusterOffset = matroskaOffsetForTime(this.head.subarray(0, this.headLength), this.cuesCache.data, lookupSec);
        if (clusterOffset !== undefined && clusterOffset < size) {
          if (clusterOffset < this.headLength) {
            winKind = "start";
            winStart = this.headLength;
            winCapacity = Math.max(0, targetWindowBytes - (this.headLength - clusterOffset));
          } else {
            winKind = "resume";
            winStart = clusterOffset;
            winCapacity = targetWindowBytes;
          }
        } else {
          // Resume requested, but Cues could not resolve an offset: skip guessing a media window.
          return true;
        }
      } else if (startSec > 0) {
        // Non-Matroska or unindexed resume: header is already cached; don't guess a mid-file offset.
        return true;
      }

      if (winStart >= size || winCapacity <= 0) return true;
      const needed = Math.min(winCapacity, size - winStart);
      if (this.hasSufficientWindow(winStart, Math.floor(needed * 0.75))) return true;
      // Avoid racing an already-active player or an open head continuation at the same offset.
      if (this.activeReaders > 0) return true;
      if (this.continuation && winStart >= this.continuation.position && winStart <= this.continuation.position + MAX_SKIP_BYTES) {
        return true;
      }

      let sharedHit = false;
      // A stored window shorter than this one (written by an older build with a smaller window
      // size) is topped up from Drive once and then re-stored at full size, so later hits are whole.
      let sharedShort = false;
      const diskWindow = onDisk(winStart, Math.floor(needed * 0.75));
      if (shared && size === shared.size && !diskWindow) {
        const max = Math.min(size - winStart, 80 * 1024 ** 2);
        const abort = new AbortController();
        // Play only waits for the lookup here; the window then fills record by record.
        const pending = early && winKind === "start" && winStart === early.start && max === early.max ? early : undefined;
        const opened = await this.readShared(winStart, max, signal, (combined) => {
          if (pending) {
            earlyUsed = true;
            const stop = () => earlyAbort.abort();
            combined.addEventListener("abort", stop, { once: true });
            abort.signal.addEventListener("abort", stop, { once: true });
            return pending.opened;
          }
          const both = AbortSignal.any([combined, abort.signal]);
          return shared.stream ? shared.stream(winKind, winStart, max, both) : wholeObject(shared.read(winKind, winStart, max, both));
        });
        const usable = opened && opened.length >= Math.floor(needed * 0.75);
        if (!usable || this.disposed || signal?.aborted || generation !== this.generation ||
            this.hasSufficientWindow(winStart, Math.floor(needed * 0.75)) ||
            (this.activeReaders && this.windows.length >= MAX_WINDOWS)) {
          abort.abort();
          if (this.disposed || signal?.aborted || generation !== this.generation) return false;
          if (usable) return true;
        } else {
          sharedHit = true;
          sharedShort = opened.length < needed;
          if (await this.fillFromShared(winKind, winStart, needed, opened, abort, onSharedBytes)) return true;
          if (this.disposed || signal?.aborted) return false;
        }
      }

      if (this.activeReaders) return true;
      this.prefetchingWindowCount += 1;
      try {
        const win = this.startWindowFill(winKind, winStart, needed, true);
        if (!win?.fill) return false;
        const fill = win.fill;
        const ok = await fill.ready;
        if (!ok || this.disposed || signal?.aborted) return false;
        await fill.done;
        // After an interrupted shared hit, Drive only tops the window up; don't re-upload it.
        // A short stored object is replaced once by the full-size window.
        if ((!sharedHit || sharedShort) && !this.disposed && !signal?.aborted && win.complete && win.data && win.length === needed && shared?.size === size) {
          const { data } = win;
          await indexPublished;
          if (diskWindow) await publish(winKind, winStart, () => shared.write(winKind, winStart, data));
          else shared.write(winKind, winStart, data);
        }
        return !this.disposed && !signal?.aborted && win.complete;
      } finally {
        this.prefetchingWindowCount = Math.max(0, this.prefetchingWindowCount - 1);
      }
    } finally {
      if (!earlyUsed) earlyAbort.abort();
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private takeHeldFrom(position: number, get: () => HeldStream | undefined,
    set: (held: HeldStream | undefined) => void): HeldStream | undefined {
    const held = get();
    if (!held || position < held.position || position > held.position + MAX_SKIP_BYTES) return undefined;
    set(undefined);
    clearTimeout(held.timer);
    // If the reader that took it goes away before using it (a startup seek closes the range
    // while Drive is still answering), the next reader at this offset gets it back.
    held.restore = (response) => {
      if (get() || this.disposed) { response.destroy(); return; }
      this.parkContinuation(response, held.position, held.leftover, set, (h) => get() === h);
    };
    return held;
  }

  /** Puts a taken held stream back for the next reader instead of discarding it. */
  private returnHeld(held: HeldStream, response: IncomingMessage | null): void {
    if (!response) return;
    if (held.restore && !response.destroyed && !response.readableEnded) held.restore(response);
    else response.destroy();
  }

  private writeHeaders(res: ServerResponse, start: number, end: number): void {
    res.writeHead(206, {
      ...this.headers,
      "accept-ranges": "bytes",
      "content-range": `bytes ${start}-${end}/${this.size}`,
      "content-length": String(end - start + 1),
    });
    // The body can wait on the header check; the player should still see the response start.
    res.flushHeaders();
  }

  private async writeAndDrain(res: ServerResponse, chunk: Buffer, moreAfter: boolean): Promise<boolean> {
    if (res.destroyed) return false;
    const flushed = res.write(chunk);
    if (!flushed && moreAfter) {
      await new Promise<void>((resolve) => {
        const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
        res.once("drain", done);
        res.once("close", done);
      });
    }
    return !res.destroyed;
  }

  /** Sends `start`..`end` (inclusive) from upstream, reusing a held stream when one is there. */
  private async sendRemainder(res: ServerResponse, start: number, end: number, openEnded: boolean,
    preferredHeld?: HeldStream): Promise<void> {
    // A previous response may have already streamed the bytes immediately after
    // this cached window. Fall back to the provider at the first missing byte.
    const recent = this.recent;
    if (!preferredHeld && this.playbackReads.has(res) && recent && start >= recent.start && start < recent.end) {
      const stop = Math.min(end + 1, recent.end);
      tracePlayback(`stream cache: serving recent bytes=${start}-${stop - 1} from memory`);
      while (start < stop && start >= recent.start && start < recent.end) {
        const offset = start % recent.data.length;
        const length = Math.min(stop - start, recent.end - start, recent.data.length - offset, CACHE_WRITE_CHUNK_BYTES);
        // A concurrent provider response may wrap the ring before the socket drains.
        const data = Buffer.from(recent.data.subarray(offset, offset + length));
        start += length;
        if (!(await this.writeAndDrain(res, data, start <= end))) return;
        if (this.disposed) { res.destroy(); return; }
      }
      if (start > end) { res.end(); return; }
    }
    const held = openEnded
      ? preferredHeld ?? this.takeHeldFrom(start, () => this.continuation, (held) => { this.continuation = held; })
      : undefined;
    if (held) {
      const response = await held.response;
      if (response && !res.destroyed) {
        const skip = start - held.position;
        tracePlayback(`stream cache: reused the held range at byte ${held.position} for bytes=${start}-`);
        this.pipe(res, response, held.leftover, skip, start, end);
        return;
      }
      if (res.destroyed) { this.returnHeld(held, response); return; }
      response?.destroy();
    }
    if (res.destroyed) return;
    const response = await this.open(start, openEnded ? undefined : end).catch(() => null);
    if (!response || res.destroyed || validRange(response, start, this.size) === undefined) {
      response?.destroy();
      res.destroy();
      return;
    }
    this.pipe(res, response, Buffer.alloc(0), 0, start, end);
  }

  /** Streams bytes from a cached/filling media window starting at `position` up to `end`. */
  private async streamFromWindow(
    res: ServerResponse,
    win: CachedWindow,
    position: number,
    end: number,
    openEnded: boolean,
    allowColdSeek = true,
  ): Promise<number> {
    win.lastUsedAt = Date.now();
    const size = this.size!;
    const windowLimit = win.start + (win.complete ? win.length : win.capacity);
    const stop = Math.min(end + 1, windowLimit);
    const initialPosition = position;
    const remainingFromStart = stop - initialPosition;
    // Open the continuation past a completed window immediately on an open-ended confirmed play
    // (reusing any continuation already opened at Play confirmation or by an earlier read) so the
    // Drive round trip overlaps decode/startup instead of waiting for bytes to drain first.
    if (allowColdSeek && openEnded) this.openWindowContinuation(win);
    // Open-ended plays that will continue past a completed RAM window burst at full RAM speed so
    // startup decode + the 3 s hold buffer fill immediately, then pace the tail at ~14 MiB/s until
    // the Drive continuation responds. Resume windows burst past their 5 s preroll (up to 48 MiB,
    // keeping a 16 MiB tail cushion).
    const willContinue = allowColdSeek && openEnded && win.complete && win.start + win.length < size && remainingFromStart > WINDOW_BURST_BYTES;
    const baseBurst = Math.min(WINDOW_BURST_BYTES, Math.floor(remainingFromStart / 2));
    const burstBytes = !willContinue
      ? Infinity
      : win.kind === "resume"
        ? Math.min(RESUME_WINDOW_BURST_BYTES, Math.max(baseBurst, remainingFromStart - RESUME_TAIL_CUSHION_BYTES))
        : baseBurst;
    while (position < stop) {
      await this.waitUntil(() => win.start + win.length > position || !win.fill);
      if (this.disposed || res.destroyed) return position;
      if (win.start + win.length <= position || !win.data) break;
      const next = Math.min(win.start + win.length, stop, position + CACHE_WRITE_CHUNK_BYTES);
      const slice = win.data.subarray(position - win.start, next - win.start);
      position = next;
      const streamed = position - initialPosition;
      // Also open the continuation as soon as an in-flight window finishes mid-stream.
      if (allowColdSeek && openEnded) this.openWindowContinuation(win);
      if (!(await this.writeAndDrain(res, slice, position <= end))) return position;
      if (willContinue && streamed >= burstBytes && position < stop && win.continuation && !win.continuation.ready) {
        await new Promise<void>((resolve) => {
          const onClose = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { res.off("close", onClose); resolve(); }, WINDOW_PACE_MS);
          timer.unref();
          res.once("close", onClose);
        });
        if (this.disposed || res.destroyed) return position;
      }
    }
    return position;
  }

  /**
   * Serves a single `bytes=start-[end]` GET. Returns false, before sending anything, when the
   * request should go straight to the backend instead.
   */
  async serve(res: ServerResponse, start: number, requestedEnd?: number, allowColdSeek = true): Promise<boolean> {
    if (this.disposed) return false;
    if (allowColdSeek && this.sharedRead) {
      await this.joinSharedRead(start, requestedEnd);
      if (this.disposed || res.destroyed) return false;
    }
    if (allowColdSeek) this.playbackReads.add(res);
    this.activeReaders += 1;
    try {
      return await this.serveInternal(res, start, requestedEnd, allowColdSeek);
    } finally {
      this.activeReaders -= 1;
    }
  }

  private async serveInternal(res: ServerResponse, start: number, requestedEnd?: number, allowColdSeek = true): Promise<boolean> {
    if (this.disposed) return false;
    const openEnded = requestedEnd === undefined;

    // 1. Range inside the cached/filling head.
    const inHead = start < this.headCapacity &&
      (start < this.headLength || start === 0 || (this.fill !== undefined && start <= this.headLength + MAX_SKIP_BYTES));
    if (inHead) {
      // Unconfirmed tokens (probes, copied URLs) may only read already-complete head bytes in RAM,
      // never starting unbounded head or Cues fills.
      if (!allowColdSeek && (!this.headComplete || this.indexCheck !== "settled")) return false;
      // The head outlives a play; report again each time a player opens the file.
      if (start === 0 && this.unindexed && this.indexCheck === "settled") this.onUnindexed?.();
      if (allowColdSeek && start === 0 && openEnded && this.headComplete && !this.cuesCache) {
        // The player opening a cached head without cached Cues: request the Cues straight away.
        this.cuesChecked = false;
        this.findCues(false);
      }
      if (!this.headComplete && !(await this.startFill(false))) return false;
      if (this.disposed || this.size === undefined || !this.head || start >= this.size) return false;
      const size = this.size;
      const end = Math.min(requestedEnd ?? size - 1, size - 1);
      if (end < start) return false;
      this.writeHeaders(res, start, end);
      tracePlayback(`stream cache: serving bytes=${start}-${openEnded ? "" : end} from memory`);
      let position = start;
      let headContinuationOpened = false;
      const stop = Math.min(end + 1, this.head.length);
      while (position < stop) {
        await this.waitForHead(position);
        if (this.disposed || res.destroyed) { res.destroy(); return true; }
        if (this.servable <= position) break; // The fill stopped early; continue from upstream.
        const next = Math.min(this.servable, stop, position + CACHE_WRITE_CHUNK_BYTES);
        const head = this.head;
        if (!head) { res.destroy(); return true; }
        const slice = head.subarray(position, next);
        position = next;
        // Open the stream after the head only once the reader has actually progressed into the
        // second half (and no start/resume window or pending window prefetch covers it).
        if (!headContinuationOpened && allowColdSeek && openEnded && this.headComplete && head.length < size &&
            !this.continuation && !this.fill && !this.sharedRead && this.prefetchingWindowCount === 0 && !this.findWindowFor(head.length) &&
            !(this.recent && head.length >= this.recent.start && head.length < this.recent.end) &&
            !this.windows.some((w) => w.kind === "resume") &&
            position >= Math.floor(head.length / 2)) {
          headContinuationOpened = true;
          this.hold(
            head.length,
            "the range after the cached start",
            (held) => { this.continuation = held; },
            (held) => this.continuation === held,
          );
        }
        if (!(await this.writeAndDrain(res, slice, position <= end))) {
          return true;
        }
      }
      if (res.destroyed) return true;
      if (position > end) { res.end(); return true; }
      // Seamlessly bridge into a prefetched start window if one continues at `position`.
      const nextWin = this.findWindowFor(position);
      if (nextWin) {
        tracePlayback(`stream cache: continuing bytes=${position}- from cached ${nextWin.kind} window`);
        position = await this.streamFromWindow(res, nextWin, position, end, openEnded, allowColdSeek);
        if (res.destroyed) return true;
        if (position > end) { res.end(); return true; }
        const winHeld = openEnded
          ? this.takeHeldFrom(position, () => nextWin.continuation, (held) => { nextWin.continuation = held; })
          : undefined;
        await this.sendRemainder(res, position, end, openEnded, winHeld);
        return true;
      }
      await this.sendRemainder(res, position, end, openEnded);
      return true;
    }

    // 2. Cached or in-flight Matroska Cues.
    if (this.size !== undefined && start < this.size && this.cuesCache) {
      const cues = this.cuesCache;
      const inCues = start >= cues.start && (
        start < cues.start + cues.length ||
        (cues.fill !== undefined && start <= cues.start + cues.length + MAX_SKIP_BYTES && start < cues.start + cues.targetBytes)
      );
      if (inCues) {
        const end = Math.min(requestedEnd ?? this.size - 1, this.size - 1);
        if (end < start) return false;
        this.writeHeaders(res, start, end);
        tracePlayback(`stream cache: serving Matroska index bytes=${start}-${openEnded ? "" : end} from memory`);
        let position = start;
        const stop = Math.min(end + 1, cues.start + (cues.complete ? cues.length : cues.targetBytes));
        while (position < stop) {
          await this.waitUntil(() => cues.start + cues.length > position || !cues.fill);
          if (this.disposed || res.destroyed) { res.destroy(); return true; }
          if (cues.start + cues.length <= position) break;
          const next = Math.min(cues.start + cues.length, stop);
          const relStart = position - cues.start;
          const relEnd = next - cues.start;
          const slice = cues.data
            ? cues.data.subarray(relStart, relEnd)
            : sliceChunks(cues.chunks, cues.length, relStart, relEnd);
          position = next;
          if (!(await this.writeAndDrain(res, slice, position <= end))) return true;
        }
        if (res.destroyed) return true;
        if (position > end) { res.end(); return true; }
        const cuesHeld = openEnded
          ? this.takeHeldFrom(position, () => cues.continuation, (held) => { cues.continuation = held; })
          : undefined;
        await this.sendRemainder(res, position, end, openEnded, cuesHeld);
        return true;
      }
    }

    // 3. Cached or in-flight media window (start, resume, or previous seek).
    if (this.size !== undefined && start < this.size) {
      const win = this.findWindowFor(start);
      if (win) {
        const end = Math.min(requestedEnd ?? this.size - 1, this.size - 1);
        if (end < start) return false;
        this.writeHeaders(res, start, end);
        tracePlayback(`stream cache: serving ${win.kind} window bytes=${start}-${openEnded ? "" : end} from memory`);
        const position = await this.streamFromWindow(res, win, start, end, openEnded, allowColdSeek);
        if (res.destroyed) return true;
        if (position > end) { res.end(); return true; }
        const winHeld = openEnded
          ? this.takeHeldFrom(position, () => win.continuation, (held) => { win.continuation = held; })
          : undefined;
        await this.sendRemainder(res, position, end, openEnded, winHeld);
        return true;
      }
    }

    // A repeat read can land beyond the first 16 MiB of a previous seek or a warm start.
    const recent = this.recent;
    if (allowColdSeek && recent && start >= recent.start && start < recent.end && this.size !== undefined) {
      const end = Math.min(requestedEnd ?? this.size - 1, this.size - 1);
      if (end < start) return false;
      this.writeHeaders(res, start, end);
      await this.sendRemainder(res, start, end, openEnded);
      return true;
    }

    // 4. Held continuation stream (past head, cues, or window).
    if (openEnded && this.size !== undefined && start < this.size) {
      const held = this.takeHeldFrom(start, () => this.continuation, (held) => { this.continuation = held; })
        ?? (this.cuesCache ? this.takeHeldFrom(start, () => this.cuesCache!.continuation, (held) => { this.cuesCache!.continuation = held; }) : undefined)
        ?? this.windows.map((win) => this.takeHeldFrom(start, () => win.continuation, (held) => { win.continuation = held; })).find(Boolean);
      if (held) {
        const response = await held.response;
        if (!response || this.disposed || res.destroyed) {
          if (!this.disposed) this.returnHeld(held, response);
          else response?.destroy();
          return false;
        }
        this.writeHeaders(res, start, this.size - 1);
        tracePlayback(`stream cache: reused the held range at byte ${held.position} for bytes=${start}-`);
        this.pipe(res, response, held.leftover, start - held.position, start, this.size - 1);
        return true;
      }

      // 5. Cold open-ended seek during active play (confirmed playback only): abort any unused
      // in-flight speculative window prefetch so it doesn't compete with the player's live Drive
      // stream, then capture the first 16 MiB so an immediate drop-buffers + re-seek hits RAM.
      if (!allowColdSeek) return false;
      // The player sought outside all cached windows and held continuations: drop any unused
      // parked continuations so they don't hold upstream sockets open for PARKED_STREAM_MS.
      this.dropParkedContinuations();
      let droppedSpeculative = false;
      this.windows = this.windows.filter((win) => {
        if (!win.fill?.bounded) return true;
        destroyFill(win.fill);
        destroyHeld(win.continuation);
        win.fill = undefined;
        win.continuation = undefined;
        win.data = undefined;
        win.length = 0;
        droppedSpeculative = true;
        return false;
      });
      if (droppedSpeculative) {
        this.notify();
        this.onMemoryChange?.();
      }
      const seekWin = this.startWindowFill("seek", start, COLD_SEEK_CACHE_BYTES, false);
      if (seekWin?.fill && await seekWin.fill.ready && !this.disposed && !res.destroyed) {
        const end = this.size - 1;
        this.writeHeaders(res, start, end);
        tracePlayback(`stream cache: caching cold seek bytes=${start}- in memory`);
        const position = await this.streamFromWindow(res, seekWin, start, end, true);
        if (res.destroyed) return true;
        if (position > end) { res.end(); return true; }
        const seekHeld = this.takeHeldFrom(position, () => seekWin.continuation, (held) => { seekWin.continuation = held; });
        await this.sendRemainder(res, position, end, true, seekHeld);
        return true;
      }
    }
    return false;
  }
}
