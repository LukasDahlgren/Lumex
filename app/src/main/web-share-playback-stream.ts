// Delivery and cleanup for one admitted public playback response. Every exit path (finish,
// client disconnect, seek eviction, release, revocation, expiry, lease loss) destroys the source,
// stops the throttle and closes the admission range. HTTP status and headers stay with the caller.
import { type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PlaybackRange } from "./web-share-playback-admission";
import { throttlePlayback, type PlaybackLimiters } from "./web-share-playback-bandwidth";
import { profileEgressBytes } from "./web-share-profile";

export type DeliveryOutcome = "complete" | "aborted" | "failed";

export interface DeliverPlaybackOptions {
  /** From WebSharePlaybackAdmission.openRange. Closed when delivery ends. */
  range: PlaybackRange;
  /** Opens the source for the already-validated byte range. Receives the range signal. */
  open(signal: AbortSignal): Readable | Promise<Readable>;
  /** Usually the http.ServerResponse, after status and headers are set. */
  destination: Writable;
  limiters: PlaybackLimiters;
  chunkBytes?: number;
  /**
   * Count the bytes read as Drive source bytes (default true). Off for local files and for HLS,
   * whose output is not its source: the HLS input meters itself.
   */
  meterSource?: boolean;
  /** Diagnostics: called once when delivery ends. Limiter waits are only measured when this is set. */
  onDone?(stats: DeliveryStats): void;
}

export interface DeliveryStats {
  outcome: DeliveryOutcome;
  bytes: number;
  /** From the call until the source opened. */
  openMs: number;
  /** From the source opening until the response finished. */
  sendMs: number;
  /** Part of sendMs spent waiting on the bandwidth limiters. */
  limiterMs: number;
}

/**
 * Pipe one source range to the client under the shared limiters. An aborted range also destroys
 * the destination, so revocation and expiry cut open responses instead of letting them finish.
 * "failed" before any byte (source could not open) leaves the destination untouched.
 */
export async function deliverPlaybackRange(opts: DeliverPlaybackOptions): Promise<DeliveryOutcome> {
  if (!opts.onDone) return deliver(opts);
  const startedAt = performance.now();
  let openedAt = 0;
  let bytes = 0;
  let limiterMs = 0;
  const outcome = await deliver(opts, {
    opened: () => { openedAt = performance.now(); },
    delivered: (n) => { bytes += n; profileEgressBytes(n); },
    waited: (ms) => { limiterMs += ms; },
  });
  const end = performance.now();
  opts.onDone({
    outcome, bytes, limiterMs,
    openMs: (openedAt || end) - startedAt,
    sendMs: openedAt ? end - openedAt : 0,
  });
  return outcome;
}

interface DeliveryProbe {
  opened(): void;
  delivered(n: number): void;
  waited(ms: number): void;
}

async function deliver(opts: DeliverPlaybackOptions, probe?: DeliveryProbe): Promise<DeliveryOutcome> {
  const { range, destination } = opts;
  let source: Readable | null = null;
  const onAbort = () => {
    source?.destroy();
    if (!destination.destroyed) destination.destroy();
  };
  range.signal.addEventListener("abort", onAbort, { once: true });
  // A client that disconnects before the source opens must not leave a range open.
  const onClose = () => {
    if (!destination.writableFinished) range.close();
  };
  destination.once("close", onClose);
  try {
    if (range.signal.aborted) {
      onAbort();
      return "aborted";
    }
    try {
      source = await opts.open(range.signal);
      probe?.opened();
    } catch {
      // Nothing was written: the caller may still send an error status.
      return range.signal.aborted ? "aborted" : "failed";
    }
    if (range.signal.aborted || destination.destroyed) {
      source.destroy();
      if (!destination.destroyed) destination.destroy();
      return "aborted";
    }
    const throttled = throttlePlayback(source, {
      limiters: opts.limiters,
      signal: range.signal,
      chunkBytes: opts.chunkBytes,
      onSourceBytes: opts.meterSource === false ? undefined : (n) => range.addSourceBytes(n),
      onDeliveredBytes: probe
        ? (n) => { range.addDeliveredBytes(n); probe.delivered(n); }
        : (n) => range.addDeliveredBytes(n),
      ...(probe ? { onLimiterWaitMs: probe.waited } : {}),
    });
    await pipeline(throttled, destination);
    return "complete";
  } catch {
    source?.destroy();
    if (!destination.destroyed) destination.destroy();
    return range.signal.aborted ? "aborted" : "failed";
  } finally {
    range.signal.removeEventListener("abort", onAbort);
    destination.removeListener("close", onClose);
    range.close();
  }
}

export interface WorkLimiterOptions {
  perKey: number;
  total: number;
}

/**
 * Reject-early concurrency limits for queued work such as probes, seeks or event streams, per
 * session and globally. Nothing waits in a queue: excess callers get null and return 429/503.
 */
export class PlaybackWorkLimiter {
  private readonly active = new Map<string, number>();
  private count = 0;

  constructor(private readonly opts: WorkLimiterOptions) {}

  tryEnter(key: string): (() => void) | null {
    const mine = this.active.get(key) ?? 0;
    if (mine >= this.opts.perKey || this.count >= this.opts.total) return null;
    this.active.set(key, mine + 1);
    this.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count -= 1;
      const left = (this.active.get(key) ?? 1) - 1;
      if (left > 0) this.active.set(key, left);
      else this.active.delete(key);
    };
  }

  /** Run `fn` inside a slot, or return null without running it. */
  async run<T>(key: string, fn: () => Promise<T>): Promise<{ value: T } | null> {
    const leave = this.tryEnter(key);
    if (!leave) return null;
    try {
      return { value: await fn() };
    } finally {
      leave();
    }
  }

  get size(): number {
    return this.count;
  }
}
