// Sandboxed FFmpeg worker plumbing for Web Sharing HLS: launch, feed, concurrency and source reads.
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import {
  MAC_WORKER_CPU_PERCENT,
  MAC_WORKER_KERNEL_MEMORY_MIB,
  MAC_WORKER_MEMORY_MIB,
  PROBE_CPU_LIMIT_SEC,
  watchMacWorkerMemory,
} from "./mac-worker-limits";
import { launchNvdecWorker } from "./nvdec";
import { launchRemuxTool } from "./remux-input";
import { LiveGpuTranscode } from "./gpu-live";
import { type GpuStallError } from "./gpu-encode";
import { type WebShareSource } from "./web-share-hls";
import { BlockSlicer } from "./web-share-hls-matroska";

export interface WorkerLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

const SUBTITLE_CPU_LIMIT_SEC = 900;

export class Semaphore {
  private active = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (e: Error) => void; signal?: AbortSignal; onAbort?: () => void }> = [];

  /** `limit` may be a function, for a pool that grows while it is used. */
  constructor(private readonly limit: number | (() => number)) {}

  private get max(): number {
    return typeof this.limit === "number" ? this.limit : this.limit();
  }

  hasAvailable(): boolean {
    return this.active < this.max;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError());
    const release = () => {
      this.active -= 1;
      this.next();
    };
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(once(release));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => resolve(once(release)),
        reject,
        signal,
        onAbort: undefined as undefined | (() => void),
      };
      waiter.onAbort = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(abortError());
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private next(): void {
    while (this.active < this.max && this.waiters.length) {
      const w = this.waiters.shift()!;
      if (w.onAbort) w.signal?.removeEventListener("abort", w.onAbort);
      if (w.signal?.aborted) continue;
      this.active += 1;
      w.resolve();
    }
  }
}

export function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

export function abortError(): Error {
  const e = new Error("Aborted");
  e.name = "AbortError";
  return e;
}

/** Read [start, end] fully into memory (bounded by the caller's range). */
export async function readRange(source: WebShareSource, start: number, end: number, signal?: AbortSignal): Promise<Buffer> {
  if (end < start) return Buffer.alloc(0);
  signal?.throwIfAborted();
  const stream = await source.createStream(start, end, signal);
  // Stopped while the stream was opening: the listener below would never fire.
  if (signal?.aborted) {
    stream.destroy();
    throw abortError();
  }
  const want = end - start + 1;
  const chunks: Buffer[] = [];
  let got = 0;
  let brokeEarly = false;
  const onAbort = () => stream.destroy(abortError());
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (got >= want) {
        brokeEarly = true;
        break;
      }
      const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (got + c.length > want) {
        chunks.push(c.subarray(0, want - got));
        got = want;
        brokeEarly = true;
        break;
      }
      chunks.push(c);
      got += c.length;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (brokeEarly || signal?.aborted || (!stream.readableEnded && !stream.destroyed)) {
      if (!stream.destroyed) stream.destroy();
    }
  }
  signal?.throwIfAborted();
  return Buffer.concat(chunks).subarray(0, want);
}

export function defaultLaunch(bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec = false): WorkerLaunch {
  // Same Seatbelt profile / Windows AppContainer + Job Object as the DLNA and remux workers:
  // no file or network access; the movie arrives on stdin and output leaves on stdout.
  if (kind === "probe") return launchRemuxTool(bin, args, undefined, PROBE_CPU_LIMIT_SEC, MAC_WORKER_KERNEL_MEMORY_MIB.probe);
  if (kind === "subtitle") return launchRemuxTool(bin, args, undefined, SUBTITLE_CPU_LIMIT_SEC);
  // Continuous HLS segment workers run for the duration of playback (like DLNA live transcodes),
  // so omit the per-process CPU-time cap while keeping Seatbelt/AppContainer + RSS/CPU-rate limits.
  // NVDEC segment transcodes need the --nvdec worker (strict worker + registryRead, see nvdec.ts).
  return launchNvdecWorker(bin, args, kind === "segment" && nvdec ? "nvdec" : undefined);
}

export interface Worker {
  proc: ChildProcess;
  stderr(): string;
  exited: Promise<number | null>;
  /** GPU workers: resolves if one stops responding. The set is then already being killed. */
  stalled?: Promise<GpuStallError>;
  kill(): void;
}

export function startWorker(launch: WorkerLaunch, kind: "probe" | "segment" | "subtitle"): Worker {
  let proc: ChildProcess;
  try {
    proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: launch.env,
    });
  } catch (err) {
    launch.cleanup();
    throw err;
  }
  const budget = kind === "probe" ? "probe" : "remux";
  watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB[budget], MAC_WORKER_CPU_PERCENT[budget], {
    cpuLimitSec: kind === "probe" ? PROBE_CPU_LIMIT_SEC : kind === "subtitle" ? SUBTITLE_CPU_LIMIT_SEC : undefined,
  });
  let stderr = "";
  proc.stderr?.on("data", (c: Buffer) => { stderr = (stderr + c.toString("utf8")).slice(-2048); });
  proc.stdin?.on("error", () => { /* EPIPE once FFmpeg has what it needs */ });
  const exited = new Promise<number | null>((resolve) => {
    proc.once("error", () => resolve(-1));
    proc.once("close", (code) => {
      launch.cleanup();
      resolve(code);
    });
  });
  return {
    proc,
    stderr: () => stderr.replace(/pipe:\d/g, "pipe").trim(),
    exited,
    kill: () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill("SIGKILL"); } catch { /* exited */ }
      }
    },
  };
}

/**
 * Write `prefix` then pipe `body` into the worker's stdin with backpressure, optionally through a
 * BlockSlicer that cuts the body down to one segment's blocks.
 */
export function feedWorker(worker: Worker, prefix: Buffer, body: Readable | null, slicer?: BlockSlicer): void {
  const stdin = worker.proc.stdin!;
  stdin.write(prefix);
  if (!body) {
    stdin.end();
    return;
  }
  body.on("error", () => { try { stdin.end(); } catch { /* closed */ } });
  stdin.on("close", () => body.destroy());
  if (!slicer) {
    body.pipe(stdin);
    return;
  }
  slicer.on("error", () => worker.kill());
  body.pipe(slicer).pipe(stdin);
}

export function gpuWorker(transcode: LiveGpuTranscode): Worker {
  transcode.stdin.on("error", () => { /* EPIPE once the source worker has what it needs */ });
  const exited = new Promise<number | null>((resolve) => transcode.once("close", (code: number | null) => resolve(code)));
  return {
    proc: transcode as unknown as ChildProcess,
    stderr: () => transcode.diagnostics(),
    exited,
    stalled: new Promise<GpuStallError>((resolve) => transcode.once("stalled", resolve)),
    kill: () => { transcode.kill(); },
  };
}

/**
 * Work several requests share (a probe, an init segment, a subtitle extraction). Each caller joins
 * with its own signal. Once every caller that joined with a signal has gone, and none joined
 * without one, the work's own signal aborts so its worker and source reads stop.
 */
export class SharedWork<T> {
  readonly promise: Promise<T>;
  private readonly controller = new AbortController();
  private holders = 0;
  private pinned = false;
  private settled = false;

  constructor(run: (signal: AbortSignal) => Promise<T>) {
    this.promise = run(this.controller.signal);
    this.promise.then(() => { this.settled = true; }, () => { this.settled = true; });
  }

  join(signal?: AbortSignal): Promise<T> {
    if (!signal) {
      this.pinned = true;
      return this.promise;
    }
    this.holders += 1;
    const waited = waitWithSignal(this.promise, signal);
    const leave = () => {
      this.holders -= 1;
      if (this.holders === 0 && !this.pinned && !this.settled) this.controller.abort(abortError());
    };
    waited.then(leave, leave);
    return waited;
  }
}

export function waitWithSignal<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}
