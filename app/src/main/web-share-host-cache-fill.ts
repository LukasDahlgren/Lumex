/**
 * Fills the Web Share host cache in the background: seek indexes and resume windows first, then
 * movie openings while there is room. One movie at a time, rate limited, and only while nobody is
 * watching. When playback stops it runs again within seconds, so the new resume point is stored
 * before the next Play.
 */
import type { Readable } from "node:stream";
import { diagnosticLog } from "./diagnostic-log";
import { readMatroskaSubtitleIndex } from "./matroska-subtitles";
import { AUTO_SHARING_MBPS, hostCacheFillMbps } from "./performance-defaults";
import { RESUME_PREROLL_SEC } from "./playback-range-cache";
import { RESUME_REWIND_SEC } from "./resume-position";
import type { HostCache } from "./web-share-host-cache";
import { PROBE_PREFIX_BYTES } from "./web-share-hls-ffmpeg-args";
import { type MatroskaLayout, readMatroskaLayout } from "./web-share-hls-matroska";
import { AggregateRateLimiter, mbpsToBytesPerSecond } from "./web-share-playback-bandwidth";

export const HOST_CACHE_WINDOW_BYTES = 64 * 1024 * 1024;
/** What the init segment reads from the first cluster on (INIT_INPUT_BYTES in web-share-hls.ts). */
const INIT_BYTES = 8 * 1024 * 1024;
const TICK_MS = 60_000;
/** How often to look whether playback stopped. */
const UNBLOCK_MS = 5000;
/**
 * How far before the saved point the desktop player starts reading: it rewinds, then opens its window
 * RESUME_PREROLL_SEC (playback-range-cache.ts) earlier. One more second because resumeSec is rounded down.
 */
const PLAYER_PREROLL_SEC = RESUME_REWIND_SEC + RESUME_PREROLL_SEC + 1;
/** The desktop player reads on to the end of the file when the Cues stop this close to it (CUES_TRAILING_MARGIN_BYTES). */
const TAIL_BYTES = 2 * 1024 * 1024;
/** A movie whose fill failed is left alone this long. */
const RETRY_MS = 30 * 60 * 1000;

export interface HostCacheMovie {
  version: string;
  name: string;
  size: number;
  /** Saved position in seconds; 0 when Play starts from the beginning. */
  resumeSec: number;
  /** Reads [start, end) from Drive. */
  open(start: number, end: number, signal: AbortSignal): Promise<Readable>;
}

export interface HostCacheFillDeps {
  /** Movies in the order their openings should be stored. Empty while nothing is shared. */
  movies(): HostCacheMovie[];
  /** True while playback, a Drive refusal or battery power should hold filling back. */
  blocked(): boolean;
  limiter?: AggregateRateLimiter;
  /** Fill rates, read again for every chunk. A resume point is wanted soon after playback stops, so it may load faster. */
  fillMbps?(): { opening: number; resume: number };
}

class Interrupted extends Error {}

export class HostCacheFiller {
  private timer: NodeJS.Timeout | null = null;
  private unblock: NodeJS.Timeout | null = null;
  private wasBlocked = false;
  private running: Promise<void> | null = null;
  private readonly abort = new AbortController();
  private readonly retryAt = new Map<string, number>();
  /** Where each resume point starts in its file, so an unchanged one costs nothing per pass. */
  private readonly resumes = new Map<string, { sec: number; from: number; byteStart: number }>();
  private readonly limiter: AggregateRateLimiter;
  private readonly resumeLimiter: AggregateRateLimiter;
  private readonly progress = { ready: 0, total: 0 };

  constructor(private readonly cache: HostCache, private readonly deps: HostCacheFillDeps) {
    this.limiter = deps.limiter ?? new AggregateRateLimiter({ bytesPerSecond: mbpsToBytesPerSecond(this.fillMbps().opening) });
    this.resumeLimiter = deps.limiter ?? new AggregateRateLimiter({ bytesPerSecond: mbpsToBytesPerSecond(this.fillMbps().resume) });
  }

  private fillMbps(): { opening: number; resume: number } {
    return this.deps.fillMbps?.() ?? hostCacheFillMbps(AUTO_SHARING_MBPS);
  }

  /** Follow a changed sharing cap, also in the middle of a movie. */
  private updateRates(): void {
    if (this.deps.limiter) return;
    const { opening, resume } = this.fillMbps();
    this.limiter.setRate(mbpsToBytesPerSecond(opening));
    this.resumeLimiter.setRate(mbpsToBytesPerSecond(resume));
  }

  get filling(): boolean { return this.running !== null; }
  /** Movies whose index and opening are stored, out of those the cache is meant to hold. */
  get status(): { ready: number; total: number } { return { ...this.progress }; }

  start(): void {
    if (this.timer || this.abort.signal.aborted) return;
    this.timer = setInterval(() => void this.run(), TICK_MS);
    this.timer.unref();
    this.unblock = setInterval(() => this.runAfterPlayback(), UNBLOCK_MS);
    this.unblock.unref();
    void this.run();
  }

  /** Fills as soon as playback has stopped instead of at the next tick. */
  runAfterPlayback(): void {
    const blocked = this.deps.blocked();
    if (this.wasBlocked && !blocked) void this.run();
    this.wasBlocked = blocked;
  }

  /** Stops for good and resolves once no write is left. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.unblock) clearInterval(this.unblock);
    this.timer = null;
    this.unblock = null;
    this.abort.abort();
    await this.running;
  }

  run(): Promise<void> {
    this.running ??= this.pass().catch((err) => {
      if (!(err instanceof Interrupted)) diagnosticLog("app", `[Host cache] fill failed: ${(err as Error).message}`);
    }).finally(() => { this.running = null; });
    return this.running;
  }

  private async pass(): Promise<void> {
    const movies = this.deps.movies();
    if (!movies.length) return;
    const resuming = movies.filter((m) => m.resumeSec > 0);
    const keep = new Set([
      ...movies.map((m) => `meta:${m.version}`),
      ...movies.map((m) => `start:${m.version}`),
      ...resuming.map((m) => `resume:${m.version}`),
    ]);
    await this.cache.trim(keep);
    const count = () => {
      this.progress.total = movies.length;
      this.progress.ready = movies.filter((m) => this.cache.has("meta", m.version) && this.hasStart(m)).length;
    };
    count();
    const each = async (list: HostCacheMovie[], work: (m: HostCacheMovie) => Promise<boolean>) => {
      for (const movie of list) {
        this.check();
        if ((this.retryAt.get(movie.version) ?? 0) > Date.now()) continue;
        try {
          if (!(await work(movie))) return;
        } catch (err) {
          if (err instanceof Interrupted || this.abort.signal.aborted) throw new Interrupted();
          // Never name the movie here: the log is shared for support.
          diagnosticLog("app", `[Host cache] skipped a movie: ${(err as Error).message}`);
          this.retryAt.set(movie.version, Date.now() + RETRY_MS);
        }
        count();
      }
    };
    await each(resuming, async (m) => await this.fillMeta(m, keep) && await this.fillTail(m, keep) && await this.fillResume(m, keep));
    await each(movies, async (m) => await this.fillMeta(m, keep) && await this.fillTail(m, keep));
    await each(movies, (m) => this.fillStart(m, keep));
  }

  /** The prefix is written last, so its presence means the whole index is there. */
  private async fillMeta(movie: HostCacheMovie, keep: ReadonlySet<string>): Promise<boolean> {
    if (this.cache.coveredTo(movie.version, 0) > 0) return true;
    const ranges: Array<{ start: number; data: Buffer }> = [];
    let failure: unknown;
    const read = async (start: number, last: number): Promise<Buffer> => {
      const hit = ranges.find((r) => r.start <= start && last < r.start + r.data.length);
      if (hit) return hit.data.subarray(start - hit.start, last + 1 - hit.start);
      try {
        const data = await this.download(movie, start, last + 1);
        ranges.push({ start, data });
        return data;
      } catch (err) {
        failure ??= err;
        throw err;
      }
    };
    const prefixEnd = Math.min(movie.size, PROBE_PREFIX_BYTES);
    await read(0, prefixEnd - 1);
    if (isMatroska(movie)) {
      // A file with no usable index still gets its prefix, so it is not read again on every pass.
      const layout = await readMatroskaLayout(source(movie), undefined, read).catch(() => null);
      if (failure) throw failure;
      await readMatroskaSubtitleIndex(read, movie.size).catch(() => null);
      if (failure) throw failure;
      const first = layout?.segments[0];
      const initEnd = first ? Math.min(first.byteEnd, first.byteStart + INIT_BYTES) : 0;
      if (initEnd > prefixEnd) await read(prefixEnd, initEnd - 1);
      if (layout) this.noteResume(movie, layout);
    }
    for (const range of mergeRanges(ranges).reverse()) {
      if (!(await this.cache.write(movie.version, "meta", range.start, range.data.length, () => once(range.data), keep))) {
        await this.cache.removeKind(movie.version, "meta");
        return false;
      }
    }
    return true;
  }

  /** The few bytes between the Cues and the end of the file. Without them the desktop player waits for Drive. */
  private async fillTail(movie: HostCacheMovie, keep: ReadonlySet<string>): Promise<boolean> {
    const from = this.cache.lastEnd(movie.version);
    if (!isMatroska(movie) || from === 0 || from >= movie.size || movie.size - from > TAIL_BYTES) return true;
    const data = await this.download(movie, from, movie.size);
    return this.cache.write(movie.version, "meta", from, data.length, () => once(data), keep);
  }

  private async fillResume(movie: HostCacheMovie, keep: ReadonlySet<string>): Promise<boolean> {
    if (!isMatroska(movie)) return true;
    if (this.resumes.get(movie.version)?.sec !== movie.resumeSec) {
      const read = async (start: number, last: number) => {
        const parts: Buffer[] = [];
        for await (const chunk of this.cache.read(movie.version, start, last + 1)) parts.push(chunk);
        const data = Buffer.concat(parts);
        return data.length === last + 1 - start ? data : this.download(movie, start, last + 1);
      };
      this.noteResume(movie, await readMatroskaLayout(source(movie), undefined, read));
    }
    const { from, byteStart } = this.resumes.get(movie.version)!;
    const length = Math.min(HOST_CACHE_WINDOW_BYTES, movie.size - byteStart);
    // A resume point that moved a little is still served by most of the old window.
    if (this.cache.coveredTo(movie.version, from) - byteStart >= length / 2) return true;
    const stored = await this.fillWindow(movie, "resume", from, byteStart + length - from, keep);
    if (stored) await this.cache.removeKind(movie.version, "resume", from);
    return stored;
  }

  private async fillStart(movie: HostCacheMovie, keep: ReadonlySet<string>): Promise<boolean> {
    if (this.hasStart(movie)) return true;
    const from = this.cache.coveredTo(movie.version, 0);
    // No index yet (its fill failed): the opening alone would not start any sooner.
    if (from === 0) return true;
    return this.fillWindow(movie, "start", from, Math.min(HOST_CACHE_WINDOW_BYTES, movie.size - from), keep);
  }

  private hasStart(movie: HostCacheMovie): boolean {
    return this.cache.has("start", movie.version) || this.cache.coveredTo(movie.version, 0) >= movie.size;
  }

  private noteResume(movie: HostCacheMovie, layout: MatroskaLayout): void {
    const startOf = (sec: number) => layout.segments.reduce((prev, next) => (next.start <= sec ? next : prev)).byteStart;
    this.resumes.set(movie.version, {
      sec: movie.resumeSec,
      from: startOf(movie.resumeSec - PLAYER_PREROLL_SEC),
      // The segment a browser asks for first when it starts at this position (see WebShareHls.prewarmHls).
      byteStart: startOf(movie.resumeSec),
    });
  }

  private fillWindow(
    movie: HostCacheMovie, kind: "start" | "resume", start: number, length: number, keep: ReadonlySet<string>,
  ): Promise<boolean> {
    return this.cache.write(movie.version, kind, start, length, 
      () => this.stream(movie, start, start + length, kind === "resume" ? this.resumeLimiter : this.limiter), keep);
  }

  private async download(movie: HostCacheMovie, start: number, end: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let got = 0;
    for await (const chunk of this.stream(movie, start, end)) {
      parts.push(chunk);
      got += chunk.length;
      if (got >= end - start) break;
    }
    if (got < end - start) throw new Error("Drive read ended early");
    return Buffer.concat(parts, got).subarray(0, end - start);
  }

  /** Drive bytes at the fill rate. Playback that starts meanwhile interrupts it. */
  private async *stream(movie: HostCacheMovie, start: number, end: number, limiter = this.limiter): AsyncGenerator<Buffer> {
    this.check();
    const body = await movie.open(start, end, this.abort.signal);
    // A stalled Drive read would otherwise not notice that somebody pressed Play.
    const watch = setInterval(() => { if (this.deps.blocked()) body.destroy(new Interrupted()); }, 1000);
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        this.updateRates();
        await limiter.take(chunk.length, this.abort.signal);
        yield chunk;
      }
    } finally {
      clearInterval(watch);
      body.destroy();
    }
  }

  private check(): void {
    if (this.abort.signal.aborted || this.deps.blocked()) throw new Interrupted();
  }
}

function isMatroska(movie: HostCacheMovie): boolean {
  return /\.(mkv|webm)$/i.test(movie.name);
}

/** The index parsers only take the size from their source when they are given a reader. */
function source(movie: HostCacheMovie) {
  return {
    size: movie.size, name: movie.name, local: false, version: "",
    createStream: (): never => { throw new Error("Unexpected source read"); },
  };
}

async function* once(data: Buffer): AsyncGenerator<Buffer> { yield data; }

/** Overlapping and adjacent ranges joined, in file order. */
export function mergeRanges(ranges: Array<{ start: number; data: Buffer }>): Array<{ start: number; data: Buffer }> {
  const out: Array<{ start: number; data: Buffer }> = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    const lastEnd = last ? last.start + last.data.length : -1;
    if (!last || range.start > lastEnd) out.push({ ...range });
    else if (range.start + range.data.length > lastEnd) {
      last.data = Buffer.concat([last.data, range.data.subarray(lastEnd - range.start)]);
    }
  }
  return out;
}
