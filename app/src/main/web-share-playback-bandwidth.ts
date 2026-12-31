// Aggregate bandwidth limits for public Web Share playback. One shared bucket caps public egress
// across every browser playback (500 Mbps by default); an optional second bucket caps source
// (Drive) reads. Throttling never forces a transcode. Reads are pull-based: the source is not
// read ahead of the bucket, so a slow or paused client holds at most a few chunks in memory.
import { Readable } from "node:stream";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { WEB_SHARE_BROWSER_DEFAULTS } from "../shared/web-share-browser";

export const PLAYBACK_CHUNK_BYTES = 256 * 1024;
const MIN_BURST_BYTES = 64 * 1024;

export interface RateLimiterOptions {
  bytesPerSecond: number;
  /** Bytes that may pass without waiting after an idle period. Default: 250 ms at full rate. */
  burstBytes?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function mbpsToBytesPerSecond(mbps: number): number {
  return Math.floor((mbps * 1_000_000) / 8);
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Shared rate limiter (generic cell rate algorithm). Each `take` reserves its bytes in call order,
 * so concurrent streams interleave fairly at chunk granularity. Any size works; large requests just
 * wait longer. An aborted wait returns its reservation.
 */
export class AggregateRateLimiter {
  private rate = 0;
  private burstMs = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Theoretical time at which all reserved bytes have passed at the configured rate. */
  private tat = 0;
  private reserved = 0;

  constructor(opts: RateLimiterOptions) {
    this.setRate(opts.bytesPerSecond, opts.burstBytes);
    this.now = opts.now ?? (() => performance.now());
    this.sleep = opts.sleep ?? ((ms, signal) => sleepTimer(ms, undefined, { signal }));
  }

  get bytesPerSecond(): number {
    return this.rate;
  }

  /** Applies to the next chunk of every stream. Chunks already waiting keep the time they reserved. */
  setRate(bytesPerSecond: number, burstBytes = Math.max(MIN_BURST_BYTES, bytesPerSecond / 4)): void {
    if (!(bytesPerSecond > 0) || !Number.isFinite(bytesPerSecond)) throw new RangeError("bytesPerSecond must be positive");
    this.rate = bytesPerSecond;
    this.burstMs = (Math.max(0, burstBytes) * 1000) / bytesPerSecond;
  }

  /** Bytes reserved since creation (diagnostics and tests). */
  get reservedBytes(): number {
    return this.reserved;
  }

  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    if (!(bytes > 0)) return;
    if (signal?.aborted) throw abortError(signal);
    const now = this.now();
    const cost = (bytes * 1000) / this.rate;
    this.tat = Math.max(this.tat, now) + cost;
    this.reserved += bytes;
    const wait = this.tat - now - this.burstMs;
    if (wait <= 0) return;
    try {
      await this.sleep(wait, signal);
    } catch (err) {
      // Never sent: hand the time back so the cap is not under-used after cancellations.
      this.tat = Math.max(this.now(), this.tat - cost);
      this.reserved -= bytes;
      throw signal?.aborted ? abortError(signal) : err;
    }
  }
}

export interface PlaybackLimiters {
  /** Public egress across all browser playbacks. Omit only for source-only throttling (HLS input). */
  egress?: AggregateRateLimiter;
  /** Optional separate source read budget (Drive). Required before cloud sources are public. */
  source?: AggregateRateLimiter;
}

export function createPlaybackLimiters(opts: { aggregateMbps?: number; sourceMbps?: number } = {}): PlaybackLimiters {
  const egressMbps = opts.aggregateMbps ?? WEB_SHARE_BROWSER_DEFAULTS.aggregateMbps;
  return {
    egress: new AggregateRateLimiter({ bytesPerSecond: mbpsToBytesPerSecond(egressMbps) }),
    source: opts.sourceMbps ? new AggregateRateLimiter({ bytesPerSecond: mbpsToBytesPerSecond(opts.sourceMbps) }) : undefined,
  };
}

export interface ThrottleOptions {
  limiters: PlaybackLimiters;
  signal?: AbortSignal;
  chunkBytes?: number;
  onSourceBytes?(n: number): void;
  onDeliveredBytes?(n: number): void;
  /** Diagnostics: time spent waiting on the limiters. Only measured when set. */
  onLimiterWaitMs?(ms: number): void;
}

/**
 * Wrap a source so bytes leave no faster than the shared limiters allow. With only `source` set it
 * meters reads of an HLS input (WebShareSource.createStream) against the Drive budget. The source is read only
 * when the consumer asks for more, one chunk at a time. Destroying the result (or aborting
 * `signal`) cancels any wait and destroys the source.
 */
export function throttlePlayback(source: Readable, opts: ThrottleOptions): Readable {
  // Keep the old 64 KiB floor on slow links, then scale up to a quarter second of data.
  const rate = opts.limiters.egress?.bytesPerSecond ?? Infinity;
  const defaultChunk = Math.min(PLAYBACK_CHUNK_BYTES, Math.max(MIN_BURST_BYTES, rate / 4));
  const chunkBytes = Math.max(1024, Math.floor(opts.chunkBytes ?? defaultChunk));
  const stop = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
  // Take the source's chunks one by one from "data" events, pausing it once a chunk is queued.
  // (Readable.read() and its async iterator join every buffered chunk into a new buffer, which
  // copied every streamed byte once more.)
  const queue: Buffer[] = [];
  let queued = 0;
  let sourceEnded = false;
  let sourceError: Error | null = null;
  let wake: (() => void) | null = null;
  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  source.on("data", (chunk: Buffer | string) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (!buf.length) return;
    queue.push(buf);
    queued += buf.length;
    if (queued >= chunkBytes) source.pause();
    notify();
  });
  source.once("end", () => { sourceEnded = true; notify(); });
  source.on("error", (err) => { sourceError ??= err; notify(); });
  source.once("close", () => {
    if (!sourceEnded) sourceError ??= Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
    notify();
  });
  source.pause();
  async function nextChunk(): Promise<Buffer | null> {
    while (!queue.length) {
      if (sourceError) throw sourceError;
      if (sourceEnded) return null;
      await new Promise<void>((resolve) => {
        wake = resolve;
        source.resume();
      });
    }
    const buf = queue.shift()!;
    queued -= buf.length;
    return buf;
  }
  let pending: Buffer | null = null;
  let pumping = false;

  const onAbort = () => out.destroy(abortError(opts.signal));
  const out: Readable = new Readable({
    highWaterMark: chunkBytes,
    read() {
      if (!pumping) void pump();
    },
    destroy(err, callback) {
      stop.abort();
      opts.signal?.removeEventListener("abort", onAbort);
      pending = null;
      queue.length = 0;
      notify();
      if (!source.destroyed) source.destroy();
      callback(err);
    },
  });
  if (opts.signal?.aborted) queueMicrotask(onAbort);
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  async function pump(): Promise<void> {
    pumping = true;
    try {
      while (!out.destroyed) {
        if (!pending) {
          const raw = await nextChunk();
          if (out.destroyed) return;
          if (!raw) {
            out.push(null);
            return;
          }
          opts.onSourceBytes?.(raw.length);
          if (opts.onLimiterWaitMs && opts.limiters.source) {
            const waitStart = performance.now();
            await opts.limiters.source.take(raw.length, signal);
            opts.onLimiterWaitMs(performance.now() - waitStart);
          } else if (opts.limiters.source) {
            await opts.limiters.source.take(raw.length, signal);
          }
          pending = raw;
        }
        const piece: Buffer = pending.length > chunkBytes ? pending.subarray(0, chunkBytes) : pending;
        if (opts.onLimiterWaitMs && opts.limiters.egress) {
          const waitStart = performance.now();
          await opts.limiters.egress.take(piece.length, signal);
          opts.onLimiterWaitMs(performance.now() - waitStart);
        } else if (opts.limiters.egress) {
          await opts.limiters.egress.take(piece.length, signal);
        }
        if (out.destroyed) return;
        pending = piece.length < pending.length ? pending.subarray(piece.length) : null;
        opts.onDeliveredBytes?.(piece.length);
        if (!out.push(piece)) return;
      }
    } catch (err) {
      if (!out.destroyed) out.destroy(err as Error);
    } finally {
      pumping = false;
    }
  }

  return out;
}
