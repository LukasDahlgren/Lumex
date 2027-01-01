import { subtitleBurnInFilterGraph } from "./subtitle-burn";
import { DOWNLOAD_PROGRESS_ARGS, watchDownloadProgress, type ConversionListener } from "./download-progress";
import type { DownloadQuality, TransferJob } from "../shared/types";
import {
  canDecodeDownloadInHardware, downloadAudioArgs, DOWNLOAD_AUDIO_OUTPUT, downloadDimensions, downloadFilter,
} from "./download-quality";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FileHandle } from "node:fs/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { prepareWindowsMediaSandbox } from "./windows-media-sandbox";
import { launchNvdecTool, launchRemuxTool, PROBE_PREFIX_BYTES, REMUX_ALLOCATION_ARGS, REMUX_FORMATS, type ValidatedRemuxStreams } from "./remux-input";
import { inspectVideoStream, ENCODED_HEADER_TIMEOUT_MS } from "./media-safety";
import { buildTrackRemuxArgs } from "./track-policy";
import { pumpStreamWithRamBuffer } from "./url-pipe";
import { REMUX_STALL_MS } from "./remux-resources";
import { diagnosticLog } from "./diagnostic-log";

const nvencChecks = new Map<string, Promise<boolean>>();
let gpuTail: Promise<void> = Promise.resolve();

export class GpuEncodeError extends Error {}

/** A GPU worker had input and room for output, but produced nothing (seen as an NVIDIA driver stall). */
export class GpuStallError extends Error {
  constructor(readonly role: string) { super(`${role} stopped responding.`); }
}

/** One GPU worker as the stall watch sees it. */
export interface GpuStage {
  role: string;
  /** Input is waiting that the worker has not read, or its input has ended. */
  hasInput(): boolean;
  /** The next stage has not taken what this worker already produced (a paused viewer). */
  outputBlocked(): boolean;
  /** Bytes produced so far. */
  produced(): number;
  exited(): boolean;
}

const GPU_STALL_TICK_MS = 1000;
/** Before the first output: opening CUDA, and up to ~10 s of scale_cuda compilation after a driver update. */
const GPU_STALL_START_TICKS = 20;
const GPU_STALL_TICKS = 8;

/**
 * Report a GPU worker that stopped producing although it could. A slow source (no input waiting) and
 * a paused viewer (output blocked) never count. Counts ticks, not clock time, so sleep does not either.
 */
export function watchGpuStages(stages: readonly GpuStage[], onStall: (role: string) => void): () => void {
  const seen = stages.map(() => ({ bytes: 0, ticks: 0 }));
  const timer = setInterval(() => {
    for (const [i, stage] of stages.entries()) {
      const state = seen[i];
      const bytes = stage.produced();
      if (stage.exited() || bytes !== state.bytes || !stage.hasInput() || stage.outputBlocked()) {
        state.bytes = bytes;
        state.ticks = 0;
      } else if (++state.ticks >= (bytes ? GPU_STALL_TICKS : GPU_STALL_START_TICKS)) {
        clearInterval(timer);
        onStall(stage.role);
        return;
      }
    }
  }, GPU_STALL_TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function isBrokenPipe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPIPE" || code === "EOF" || code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE";
}

/** FFmpeg input threads for the strict decoder only ("0" selects automatically). */
const DECODER_THREADS = "0";
export type DownloadDecoder = NonNullable<TransferJob["downloadDecoder"]>;

function launchRawEncoder(bin: string, args: string[]) {
  // Raw frames only. A worker that also decodes the movie (zero-copy) uses launchNvdecTool, which has ACG.
  const launch = prepareWindowsMediaSandbox(bin, args);
  return { ...launch, args: ["--encode-raw", ...launch.args] };
}

/** Output geometry of a GPU pipeline. `rate` is the FFmpeg frame rate ("24" or "24000/1001"). */
export interface GpuGeometry {
  width: number;
  height: number;
  fps: number;
  rate: string;
  pixelFormat: "p010le" | "nv12";
  frameBytes: number;
}

/** Sizes the raw-frame broker and the NVENC worker accept. */
export function gpuGeometryFor(width: number, height: number, fps: number, is10Bit: boolean, rate: string): GpuGeometry | null {
  if (!Number.isFinite(fps) || width < 256 || height < 128 || width > 4096 || height > 4096 || width % 2 || height % 2 ||
      fps > 60 || fps <= 0 || !/^\d{1,6}(?:\/\d{1,6})?$/.test(rate)) return null;
  const frameBytes = width * height * (is10Bit ? 3 : 1.5);
  return { width, height, fps, rate, pixelFormat: is10Bit ? "p010le" : "nv12", frameBytes };
}

/** An exact rate for FFmpeg. 23.976 and 29.97 fps are really 24000/1001 and 30000/1001. */
function rationalFrameRate(fps: number): string {
  const whole = Math.round(fps * 1.001);
  if (Math.abs(fps - whole / 1.001) < 0.0005) return `${whole * 1000}/1001`;
  return Number.isInteger(fps) ? String(fps) : `${Math.round(fps * 1000)}/1000`;
}

export function gpuVideoGeometry(streams: ValidatedRemuxStreams, quality: DownloadQuality) {
  const v = streams.video[0];
  if (!v || !v.width || !v.height || !v.frameRate || !streams.duration) return null;
  if (v.sampleAspectRatio !== undefined && v.sampleAspectRatio !== 1) return null;
  const { width, height } = downloadDimensions(v.width, v.height, quality);
  return gpuGeometryFor(width, height, v.frameRate, v.is10Bit, rationalFrameRate(v.frameRate));
}

function assertNvdecInput(streams: ValidatedRemuxStreams, local: boolean) {
  if (local || !streams.video[0] || !canDecodeDownloadInHardware(streams.video[0])) {
    throw new GpuEncodeError("Unsupported hardware download input.");
  }
}

/** Where the strict source worker reads the movie from and how its timestamps are kept. */
export interface StrictSourceOptions {
  /** Container formats the strict worker may open. */
  formats: string;
  /** Extra input options placed directly before `-i` (e.g. `-f matroska`). */
  inputArgs?: string[];
  /** Read from an inherited file descriptor instead of a pipe. */
  local?: boolean;
  /** Keep source timestamps (Web Sharing HLS); otherwise FFmpeg rebases them to zero. */
  copyts?: boolean;
  /** Live sharing transcodes: tolerate recoverable stream errors instead of `-xerror`. */
  live?: boolean;
}

/** Raw-frame decoder arguments (output follows). CPU decoding reads the movie in the strict remux
 * worker. NVDEC (`--nvdec` worker, see launchNvdecTool) reads only the video-only Matroska that the
 * strict demuxer (videoDemuxArgs) writes, so the movie's container, audio and subtitles are never
 * parsed in the CUDA worker. hwdownload requires GPU frames, so FFmpeg cannot silently pass a CPU
 * decode as NVDEC. The fps filter starts the frame grid at `startSec` (trimming earlier frames and
 * repeating the first one into a gap), so raw frame N is at `startSec + N / fps`. */
export function rawDecodeArgs(o: StrictSourceOptions & {
  geometry: GpuGeometry; filter: string; nvdec: boolean; videoOrdinal: number; startSec?: number;
  /** Image subtitle drawn into the frames (CPU decoding only; the NVDEC worker sees video alone). */
  burnSubtitle?: { ordinal: number; width: number; height: number };
}): string[] {
  const { rate, pixelFormat } = o.geometry;
  const download = o.nvdec ? `hwdownload,format=${pixelFormat},` : "";
  const start = Number((o.startSec ?? 0).toFixed(6));
  const chain = `${download}fps=${rate}:start_time=${start}${o.filter ? `,${o.filter}` : ""}`;
  const burn = o.burnSubtitle && !o.nvdec ? o.burnSubtitle : undefined;
  const filters = burn
    ? ["-filter_complex", subtitleBurnInFilterGraph({ videoOrdinal: o.videoOrdinal, subtitleOrdinal: burn.ordinal, width: burn.width, height: burn.height, after: chain }), "-map", "[lumexv]"]
    : ["-vf", chain];
  return ["-nostdin", "-v", "error", ...(o.live ? [] : ["-xerror"]), ...REMUX_ALLOCATION_ARGS,
    "-max_streams", o.nvdec ? "1" : "128", "-threads", o.nvdec ? "1" : DECODER_THREADS,
    // The NVDEC worker keeps the strict demuxer's timeline, so its fps grid lines up with the sidecar.
    ...(o.copyts ? ["-copyts"] : []),
    "-protocol_whitelist", o.local ? "fd,pipe" : "pipe", "-format_whitelist", o.nvdec ? "matroska" : o.formats,
    ...(o.nvdec ? ["-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda"] : o.inputArgs ?? []),
    "-i", o.local ? "fd:" : "pipe:0", ...(burn ? [] : ["-map", o.nvdec ? "0:v:0" : `0:v:${o.videoOrdinal}`]), "-an", "-sn",
    "-filter_threads", o.filter.startsWith("scale=") ? "3" : "1", ...filters, "-pix_fmt", pixelFormat, "-threads:v", "1",
    // The fps filter already produced a constant-rate sequence; do not let the CLI drop or repeat frames.
    ...(o.live ? ["-fps_mode:v", "passthrough"] : []), "-f", "rawvideo"];
}

/** Strict remux-worker demuxer in front of the NVDEC worker: it parses the movie and copies only
 * the primary video stream into Matroska (output follows). Audio/subtitle sidecars are added by
 * the caller, so their decoding also stays in the strict worker. */
export function videoDemuxArgs(o: StrictSourceOptions & { videoOrdinal: number }): string[] {
  return ["-nostdin", "-v", "error", ...(o.live ? [] : ["-xerror"]), ...REMUX_ALLOCATION_ARGS, "-max_streams", "128", "-threads", "1",
    ...(o.copyts ? ["-copyts"] : []),
    "-protocol_whitelist", "pipe", "-format_whitelist", o.formats, ...(o.inputArgs ?? []), "-i", "pipe:0",
    "-map", `0:v:${o.videoOrdinal}`, "-an", "-sn", "-c:v", "copy", "-map_metadata", "-1", "-map_chapters", "-1",
    "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska"];
}

/** Custom download raw-frame decoder (see rawDecodeArgs). */
export function windowsVideoDecodeArgs(streams: ValidatedRemuxStreams, quality: DownloadQuality,
  local: boolean, nvdec: boolean): string[] {
  const geometry = gpuVideoGeometry(streams, quality);
  if (!geometry) throw new GpuEncodeError("Unsupported decoder geometry.");
  const video = streams.video[0];
  if (nvdec) assertNvdecInput(streams, local);
  const filter = downloadFilter(video.width!, video.height!, quality);
  return rawDecodeArgs({ formats: REMUX_FORMATS, local, geometry, filter, nvdec, videoOrdinal: video.ordinal });
}

/** Custom download strict demuxer for the NVDEC worker (see videoDemuxArgs). */
export function windowsVideoDemuxArgs(streams: ValidatedRemuxStreams): string[] {
  assertNvdecInput(streams, false);
  return videoDemuxArgs({ formats: REMUX_FORMATS, videoOrdinal: streams.video[0].ordinal });
}

/** Reuse the bounded probe bytes before consuming the replay stream, through the same strict
 * demuxer and `--nvdec` worker as the real decode. Discard all output; only one complete frame and
 * a successful NVDEC worker exit count as support. */
export async function tryNvdec(bin: string, prefix: Buffer, streams: ValidatedRemuxStreams,
  quality: DownloadQuality, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const geometry = gpuVideoGeometry(streams, quality);
  if (!geometry || !prefix.length || prefix.length > PROBE_PREFIX_BYTES || !canDecodeDownloadInHardware(streams.video[0])) return false;
  const demuxLaunch = launchRemuxTool(bin, [...windowsVideoDemuxArgs(streams), "pipe:1"]);
  let launch: ReturnType<typeof launchNvdecTool> | undefined;
  const trial = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const options = { stdio: ["pipe", "pipe", "ignore"] as ["pipe", "pipe", "ignore"], windowsHide: true, signal: trial,
    killSignal: "SIGKILL" as const };
  let demux: ChildProcess | undefined;
  try {
    launch = launchNvdecTool(bin, [...windowsVideoDecodeArgs(streams, quality, false, true),
      "-frames:v", "1", "-abort_on", "empty_output", "pipe:1"]);
    demux = spawn(demuxLaunch.command, demuxLaunch.args, { ...options, env: demuxLaunch.env });
    const proc = spawn(launch.command, launch.args, { ...options, env: launch.env });
    let bytes = 0;
    let failed = false;
    const exited = new Promise<number | null>(resolve => proc.once("close", resolve));
    demux.on("error", () => { failed = true; });
    proc.on("error", () => { failed = true; });
    proc.stdout!.on("error", () => { failed = true; });
    proc.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > geometry.frameBytes && !failed) {
        failed = true;
        proc.kill("SIGKILL");
      }
    });
    // Either worker may close its input once it has what it needs.
    demux.stdin!.on("error", () => {});
    demux.stdout!.on("error", () => {});
    proc.stdin!.on("error", () => {});
    demux.stdout!.pipe(proc.stdin!);
    demux.stdin!.end(prefix);
    const code = await exited;
    signal.throwIfAborted();
    return !trial.aborted && !failed && code === 0 && bytes === geometry.frameBytes;
  } finally {
    if (demux && demux.exitCode === null && demux.signalCode === null) demux.kill("SIGKILL");
    demuxLaunch.cleanup();
    launch?.cleanup();
  }
}

/** Probe only generated pixels in the raw-only GPU worker; never hand it a movie. `tenBit` checks
 * Main10 (p010le) encoding, which HDR sharing needs. Cached per binary and bit depth. */
export function canEncodeRawNvenc(bin: string, tenBit = false, encoder: "hevc_nvenc" | "h264_nvenc" = "hevc_nvenc"): Promise<boolean> {
  const key = encoder === "h264_nvenc" ? bin + "\0avc" : tenBit ? `${bin}\0main10` : bin;
  const known = nvencChecks.get(key);
  if (known) return known;
  const checking = (async () => {
    const launch = launchRawEncoder(bin, ["-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", tenBit ? "p010le" : "nv12",
      "-video_size", "256x256", "-framerate", "24", "-i", "pipe:0", "-frames:v", "1", "-c:v", encoder,
      "-surfaces", "8", "-rc-lookahead", "0", "-bf", "0", ...(tenBit ? ["-profile:v", "main10", "-pix_fmt", "p010le"] : []),
      "-f", "null", "pipe:1"]);
    try {
      const proc = spawn(launch.command, launch.args, { stdio: ["pipe", "ignore", "ignore"], env: launch.env,
        windowsHide: true, signal: AbortSignal.timeout(8000), killSignal: "SIGKILL" });
      let failed = false;
      proc.on("error", () => { failed = true; });
      proc.stdin.on("error", () => {});
      const exit = new Promise<number | null>(resolve => proc.once("close", resolve));
      proc.stdin.end(Buffer.alloc(256 * 256 * 1.5 * (tenBit ? 2 : 1)));
      return await exit === 0 && !failed;
    } finally { launch.cleanup(); }
  })().catch(() => false);
  nvencChecks.set(key, checking);
  return checking;
}

/**
 * Validate complete fixed-size frames from `src` and write them to `dst` using two reusable
 * frame buffers (avoiding 600 MB/s of 25 MB VirtualAlloc/page-fault churn at 4K 10-bit on Windows).
 * Never forwards a partial trailing frame; rejects on incomplete/empty stream or frame limit.
 */
export async function pipeValidatedRawFrames(
  src: Readable,
  dst: Writable,
  frameBytes: number,
  maxFrames: number,
  signal: AbortSignal,
  onBytes?: (n: number) => void,
): Promise<void> {
  if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0 || frameBytes > 4096 * 4096 * 3 ||
      !Number.isSafeInteger(maxFrames) || maxFrames <= 0) throw new Error("Invalid raw video bounds.");
  const slots = [Buffer.allocUnsafe(frameBytes), Buffer.allocUnsafe(frameBytes)];
  let cur = 0;
  let filled = 0;
  let count = 0;
  let writePending: Promise<void> | null = null;
  let dstError: Error | null = null;

  const onDstError = (err: Error) => { dstError = err; };
  dst.on("error", onDstError);

  const onAbort = () => {
    src.destroy(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    dst.destroy();
  };
  if (signal.aborted) {
    dst.removeListener("error", onDstError);
    throw signal.reason ?? new Error("Aborted");
  }
  signal.addEventListener("abort", onAbort, { once: true });

  const writeSlot = (buf: Buffer): Promise<void> => new Promise<void>((resolve, reject) => {
    if (dstError) { reject(dstError); return; }
    if (dst.destroyed) { reject(new Error("Raw frame destination closed.")); return; }
    dst.write(buf, (err) => (err ? reject(err) : resolve()));
  });

  try {
    for await (const raw of src) {
      if (dstError) throw dstError;
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      onBytes?.(chunk.length);
      let offset = 0;
      while (offset < chunk.length) {
        const n = Math.min(frameBytes - filled, chunk.length - offset);
        chunk.copy(slots[cur], filled, offset, offset + n);
        filled += n;
        offset += n;
        if (filled === frameBytes) {
          if (++count > maxFrames) throw new Error("Decoded video exceeded its frame limit.");
          if (writePending) await writePending;
          if (dstError) throw dstError;
          writePending = writeSlot(slots[cur]);
          writePending.catch(() => {});
          cur ^= 1;
          filled = 0;
        }
      }
    }
    if (writePending) await writePending;
    if (dstError) throw dstError;
    if (filled || !count) throw new Error("Decoded video ended with an incomplete or empty frame stream.");
    await new Promise<void>((resolve, reject) => {
      if (dstError) { reject(dstError); return; }
      dst.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    dst.removeListener("error", onDstError);
  }
}

/** Worker roles of a GPU pipeline. Only "GPU encoder" loads NVENC; in zero-copy mode it also decodes, in the `--nvdec` sandbox. */
export type GpuRole = "Strict decoder" | "Strict demuxer" | "NVDEC decoder" | "GPU encoder" | "Strict muxer";
export type GpuDecoder = "cpu" | "nvdec";

/**
 * One GPU transcode, shared by custom downloads and live TV/Web Sharing. Arguments are built by
 * the caller; this only starts and connects the sandboxed workers:
 *
 *   source (strict --remux) ─pipe:1─▶ [NVDEC (--nvdec)] ─raw─▶ pipeValidatedRawFrames ─▶ NVENC (--encode-raw) ─▶ muxer (strict --remux)
 *          └──────────────── pipe:3 audio/subtitle sidecar (Matroska) ─────────────────────────────────▶ muxer pipe:3
 *
 * The movie container, audio and subtitles are parsed only by the strict source worker. With NVDEC
 * it copies just the video stream (`sourceArgs` from videoDemuxArgs) for the `--nvdec` worker;
 * otherwise it decodes on the CPU itself (rawDecodeArgs). The parent validates every raw frame
 * before the NVENC worker sees it. With `zeroCopyGpu` one `--nvdec` worker decodes and encodes.
 */
export interface GpuPipelineSpec {
  bin: string;
  signal: AbortSignal;
  decoder: GpuDecoder;
  /** Strict source worker arguments, ending with its video output on pipe:1. */
  sourceArgs: string[];
  /** Extra source outputs written as Matroska to pipe:3 (audio/subtitle sidecar for the muxer). */
  sidecarArgs?: string[];
  /** NVDEC worker arguments (raw frames on pipe:1); required when `decoder` is "nvdec" and not `zeroCopyGpu`. */
  nvdecArgs?: string[];
  /**
   * Combined zero-copy NVDEC+NVENC inside a single `--nvdec` worker (`encoderArgs` reads the strict
   * demuxer's video-only Matroska on pipe:0 and writes encoded HEVC Matroska on pipe:1, keeping
   * frames on the GPU with zero raw frames in Node).
   */
  zeroCopyGpu?: boolean;
  /** Raw-frame (or zero-copy) NVENC worker arguments (encoded video on pipe:1). */
  encoderArgs: string[];
  /** Strict muxer arguments: encoded video on pipe:0, sidecar on pipe:3, output on pipe:1. */
  muxerArgs: string[];
  frameBytes: number;
  maxFrames: number;
  /** Source movie as an inherited read-only descriptor instead of the source worker's stdin. */
  local?: FileHandle;
  /** Report the GPU encoder's progress (downloads). */
  report?: { listener: ConversionListener; duration: number };
  /** Bytes buffered between the encoder and the muxer (lets the source reach a late sidecar packet). */
  encodedBufferBytes?: number;
  /** Live transcodes: called once when a GPU worker stalls. The pipeline has then failed and its workers are being killed. */
  onStall?: (error: GpuStallError) => void;
}

export interface GpuPipeline {
  /** The source worker's stdin (absent for a local descriptor). */
  input?: Writable;
  /** Muxed output. */
  output: Readable;
  /** Aborted when the pipeline fails or is stopped. */
  signal: AbortSignal;
  /** Every internal process and pipe; add the caller's own with `protect`. */
  operations: Promise<unknown>[];
  protect(operation: Promise<unknown>): Promise<void>;
  fail(error: unknown): void;
  failure(): unknown;
  /** The GPU worker exited with its own non-zero code (not one we killed). */
  encoderCrashed(): boolean;
  /** The first worker that exited with its own non-zero code. */
  crashed(): GpuRole | undefined;
  progress: { demuxed: number; decoded: number; encoded: number; sidecar: number; muxed: number };
  /** Last 2 KiB of a worker's diagnostics. */
  stderr(role: GpuRole): string;
  /** A worker's exit code: undefined while running or when not started. */
  exitCode(role: GpuRole): number | null | undefined;
  /** Kill every worker that is still running and remove their sandbox profiles. */
  dispose(): void;
}

export function startGpuPipeline(spec: GpuPipelineSpec): GpuPipeline {
  const guard = new AbortController();
  const signal = AbortSignal.any([spec.signal, guard.signal]);
  const launches: ReturnType<typeof launchRemuxTool>[] = [];
  const children: ChildProcess[] = [];
  const tails = new Map<GpuRole, string>();
  const codes = new Map<GpuRole, number | null>();
  const progress = { demuxed: 0, decoded: 0, encoded: 0, sidecar: 0, muxed: 0 };
  const operations: Promise<unknown>[] = [];
  let failure: unknown;
  let encoderCrashed = false;
  let crashed: GpuRole | undefined;
  let disposed = false;
  let stopWatch: (() => void) | undefined;
  const fail = (error: unknown) => { if (!failure && !spec.signal.aborted) failure = error; guard.abort(error); };
  const protect = async (operation: Promise<unknown>) => { try { await operation; } catch (error) { fail(error); throw error; } };
  const countBytes = (stage: keyof typeof progress, bufferBytes = 64 * 1024) => new Transform({
    readableHighWaterMark: bufferBytes,
    transform(chunk: Buffer, _encoding, callback) {
      progress[stage] += chunk.length;
      callback(null, chunk);
    },
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopWatch?.();
    guard.abort();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const launch of launches) launch.cleanup();
  };
  const start = (role: GpuRole, args: string[], extraPipe = false, mode: "strict" | "nvdec" | "gpu" = "strict", local = false) => {
    const gpu = role === "GPU encoder";
    const report = gpu ? spec.report : undefined;
    if (report) args.unshift(...DOWNLOAD_PROGRESS_ARGS);
    const launch = mode === "gpu" ? launchRawEncoder(spec.bin, args) : mode === "nvdec" ? launchNvdecTool(spec.bin, args)
      : launchRemuxTool(spec.bin, args);
    if (extraPipe) launch.args[0] = "--remux-pipe";
    launches.push(launch);
    const proc = spawn(launch.command, launch.args, {
      stdio: extraPipe ? [local ? spec.local!.fd : "pipe", "pipe", "pipe", "pipe"] : [local ? spec.local!.fd : "pipe", "pipe", "pipe"],
      env: launch.env, windowsHide: true, signal, killSignal: "SIGKILL",
    });
    children.push(proc);
    if (report && proc.stderr) watchDownloadProgress(proc.stderr, report.duration, report.listener);
    proc.stderr?.on("data", (chunk: Buffer) => { tails.set(role, ((tails.get(role) ?? "") + chunk.toString("utf8")).slice(-2048)); });
    proc.on("error", error => fail(error));
    const failed = () => gpu ? new GpuEncodeError(`${role} failed.`) : new Error(`${role} failed.`);
    proc.once("exit", (code, exitSignal) => {
      if (code !== null && code !== 0 && exitSignal === null) {
        crashed ??= role;
        if (gpu) encoderCrashed = true;
      }
      if (code !== 0 && !signal.aborted) fail(failed());
    });
    const exited = new Promise<void>(resolve => proc.once("close", code => {
      codes.set(role, code);
      if (code !== 0 && !signal.aborted) fail(failed());
      resolve();
    }));
    return { proc, exited };
  };
  const sidecar = Boolean(spec.sidecarArgs?.length);
  const nvdec = spec.decoder === "nvdec";
  const zeroCopy = nvdec && Boolean(spec.zeroCopyGpu);
  if (nvdec && !zeroCopy && !spec.nvdecArgs) throw new Error("NVDEC decoder arguments are missing.");
  const muxOutput = countBytes("muxed");
  try {
    const source = start(nvdec ? "Strict demuxer" : "Strict decoder", [...spec.sourceArgs, ...(spec.sidecarArgs ?? [])],
      sidecar, "strict", Boolean(spec.local));
    const decoder = nvdec && !zeroCopy ? start("NVDEC decoder", [...spec.nvdecArgs!], false, "nvdec") : source;
    // In zero-copy live mode this worker receives only the strict demuxer's video-only Matroska;
    // otherwise it receives fixed-size validated raw pixels, never source containers/audio/subtitles.
    // It decodes movie data in zero-copy mode, so it then runs in the `--nvdec` sandbox (ACG, strict CET).
    const encoder = start("GPU encoder", [...spec.encoderArgs], false, zeroCopy ? "nvdec" : "gpu");
    const muxer = start("Strict muxer", [...spec.muxerArgs], sidecar);
    operations.push(source.exited, encoder.exited, muxer.exited,
      protect(pipeline(muxer.proc.stdout!, muxOutput, { signal })),
      // Allow the source to reach a delayed first audio/subtitle packet while
      // the muxer is still opening that input. Never buffer the whole movie.
      protect(pipeline(encoder.proc.stdout!, countBytes("encoded", spec.encodedBufferBytes ?? 16 * 1024 * 1024), muxer.proc.stdin!, { signal })));
    if (zeroCopy) {
      operations.push(
        protect(pipeline(source.proc.stdout!, countBytes("demuxed", 4 * 1024 * 1024), encoder.proc.stdin!, { signal })));
    } else {
      operations.push(
        protect(pipeValidatedRawFrames(decoder.proc.stdout!, encoder.proc.stdin!, spec.frameBytes, spec.maxFrames, signal, n => { progress.decoded += n; })));
      // Compressed video only, so a small buffer lets the demuxer reach a delayed sidecar packet.
      if (nvdec) operations.push(decoder.exited,
        protect(pipeline(source.proc.stdout!, countBytes("demuxed", 4 * 1024 * 1024), decoder.proc.stdin!, { signal })));
    }
    const { onStall } = spec;
    if (onStall) {
      const stage = (role: GpuRole, proc: ChildProcess, next: ChildProcess, produced: () => number): GpuStage => ({
        role, produced,
        hasInput: () => proc.stdin!.writableLength > 0 || proc.stdin!.writableEnded,
        outputBlocked: () => next.stdin!.writableLength > 0,
        exited: () => proc.exitCode !== null || proc.signalCode !== null,
      });
      stopWatch = watchGpuStages([
        ...(!nvdec || zeroCopy ? [] : [stage("NVDEC decoder", decoder.proc, encoder.proc, () => progress.decoded)]),
        stage("GPU encoder", encoder.proc, muxer.proc, () => progress.encoded),
      ], (role) => {
        if (signal.aborted) return;
        const error = new GpuStallError(role);
        diagnosticLog("app", `[GPU] ${error.message} Pipeline bytes: demuxed=${progress.demuxed}, decoded=${progress.decoded}, encoded=${progress.encoded}, audio=${progress.sidecar}, muxed=${progress.muxed}`);
        fail(error);
        onStall(error);
      });
      signal.addEventListener("abort", stopWatch, { once: true });
    }
    if (sidecar) operations.push(protect(pipeline(source.proc.stdio[3] as Readable, countBytes("sidecar"), muxer.proc.stdio[3] as Writable, { signal })));
    return {
      input: spec.local ? undefined : source.proc.stdin!,
      output: muxOutput,
      signal,
      operations,
      protect,
      fail,
      failure: () => failure,
      encoderCrashed: () => encoderCrashed,
      crashed: () => crashed,
      progress,
      stderr: role => (tails.get(role) ?? "").replace(/pipe:\d/g, "pipe").trim(),
      exitCode: role => codes.get(role),
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function encodeWithGpu(opts: {
  bin: string; streams: ValidatedRemuxStreams; local?: FileHandle;
  originalLanguage?: string;
  quality: DownloadQuality;
  probePrefix?: Buffer;
  onDownloadDecoder?: (decoder: DownloadDecoder) => void;
  onConversion?: ConversionListener;
  body?: ReadableStream<Uint8Array>; inputBytes?: number;
  outputLimit: number; signal: AbortSignal;
  sourceOptions?: Pick<NonNullable<Parameters<typeof pumpStreamWithRamBuffer>[3]>, "waitWhilePaused" | "onSample">;
  consume: (body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<void>;
}): Promise<number> {
  const previous = gpuTail;
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  gpuTail = previous.then(() => turn);
  try {
    await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(opts.signal.reason);
      opts.signal.addEventListener("abort", aborted, { once: true });
      previous.then(() => { opts.signal.removeEventListener("abort", aborted); resolve(); });
      if (opts.signal.aborted) aborted();
    });
    opts.signal.throwIfAborted();
    return await runGpuPipeline(opts);
  } finally { release(); }
}

/** HDR colour tags for the NVENC worker: `setparams` frame properties plus matching VUI options. */
export function gpuColorArgs(v: { colorPrimaries?: string; colorTransfer?: string; colorSpace?: string; colorRange?: string }) {
  const color: string[] = [];
  const frameColor: string[] = [];
  for (const [option, value] of [["-color_primaries", v.colorPrimaries], ["-color_trc", v.colorTransfer],
    ["-colorspace", v.colorSpace], ["-color_range", v.colorRange]] as const) {
    if (value && value !== "unknown" && value !== "unspecified" && /^[a-z0-9_-]+$/i.test(value)) {
      color.push(option, value);
      frameColor.push(`${option === "-color_range" ? "range" : option.slice(1)}=${value}`);
    }
  }
  return { color, filter: frameColor.length ? ["-vf", `setparams=${frameColor.join(":")}`, "-filter_threads", "1"] : [] };
}

async function runGpuPipeline(opts: Parameters<typeof encodeWithGpu>[0]): Promise<number> {
  const geometry = gpuVideoGeometry(opts.streams, opts.quality);
  if (!geometry) throw new GpuEncodeError("Video dimensions or frame rate are not supported by the GPU broker.");
  const { width, height, fps, rate, pixelFormat, frameBytes } = geometry;
  const { streams } = opts;
  const sidecar = streams.audio.length + streams.subtitles.length > 0;
  const v = streams.video[0];
  const { color, filter: colorFilter } = gpuColorArgs(v);
  const { mapArgs, metadataArgs } = buildTrackRemuxArgs({
    ...streams, originalLanguage: opts.originalLanguage, audioOutput: DOWNLOAD_AUDIO_OUTPUT,
  });
  const maxFrames = Math.ceil((streams.duration! + 5) * fps);
  const sideCommon = ["-nostdin", "-v", "error", "-xerror", ...REMUX_ALLOCATION_ARGS, "-max_streams", "128", "-threads", "2"];
  let lastOutput = performance.now();
  let outputBytes = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let gpu: GpuPipeline | undefined;
  try {
    // The movie's container, audio and subtitles are parsed only in the strict capability-free worker.
    let decoderType: DownloadDecoder = "cpu";
    if (opts.probePrefix && !opts.local && canDecodeDownloadInHardware(v)) {
      decoderType = await tryNvdec(opts.bin, opts.probePrefix, streams, opts.quality, opts.signal) ? "nvdec" : "cpu-fallback";
    }
    opts.signal.throwIfAborted();
    opts.onDownloadDecoder?.(decoderType);
    const nvdec = decoderType === "nvdec";
    // Both inputs are our own no-B-frame HEVC / AAC / SRT outputs. Keep PTS,
    // but let the final container derive DTS: FFmpeg's cross-input scheduler
    // otherwise chokes video while waiting for the first packet of sparse tracks.
    const inputArgs = ["-fflags", "+igndts+nofillin", "-probesize", "32768", "-analyzeduration", "1", "-fpsprobesize", "0", "-protocol_whitelist", "pipe", "-format_whitelist", "matroska"];
    gpu = startGpuPipeline({
      bin: opts.bin, signal: opts.signal, local: opts.local, frameBytes, maxFrames,
      decoder: nvdec ? "nvdec" : "cpu",
      report: opts.onConversion ? { listener: opts.onConversion, duration: streams.duration! } : undefined,
      // With NVDEC the strict worker demuxes (video copy on pipe:1) and the --nvdec worker decodes.
      sourceArgs: nvdec ? [...windowsVideoDemuxArgs(streams), "pipe:1"]
        : [...windowsVideoDecodeArgs(streams, opts.quality, Boolean(opts.local), false), "pipe:1"],
      nvdecArgs: nvdec ? [...windowsVideoDecodeArgs(streams, opts.quality, false, true), "pipe:1"] : undefined,
      sidecarArgs: sidecar ? [...mapArgs,
        ...downloadAudioArgs(streams), "-c:s", "srt",
        "-map_metadata", "-1", "-map_chapters", "-1", ...metadataArgs,
        "-max_interleave_delta", "100000",
        "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:3"] : undefined,
      encoderArgs: [...sideCommon, "-protocol_whitelist", "pipe", "-format_whitelist", "rawvideo",
        "-f", "rawvideo", "-pixel_format", pixelFormat, "-video_size", `${width}x${height}`, "-framerate", rate, "-i", "pipe:0",
        "-map", "0:v:0", "-c:v", "hevc_nvenc", "-preset", opts.quality.prioritizeSpeed ? "p2" : "p4", "-tune", "hq", "-rc", "vbr",
        "-b:v", `${opts.quality.videoKbps}k`,
        ...colorFilter,
        "-surfaces", "8", "-rc-lookahead", "0", "-bf", "0", "-profile:v", v.is10Bit ? "main10" : "main", "-pix_fmt", pixelFormat,
        ...color, "-map_metadata", "-1", "-metadata", `DURATION=${streams.duration!.toFixed(9)}`,
        "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:1"],
      muxerArgs: [...sideCommon, ...inputArgs, "-i", "pipe:0",
        ...(sidecar ? [...inputArgs, "-i", "pipe:3"] : []), "-map", "0:v:0",
        ...(sidecar ? [...streams.audio.flatMap((_a, i) => ["-map", `1:a:${i}`]), ...streams.subtitles.flatMap((_s, i) => ["-map", `1:s:${i}`])] : []),
        "-c", "copy", "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", ...metadataArgs,
        "-metadata", `DURATION=${streams.duration!.toFixed(9)}`, "-max_interleave_delta", "100000",
        "-cluster_time_limit", "1000", "-flush_packets", "1", "-f", "matroska", "pipe:1"],
    });
    const { protect, operations, signal } = gpu;
    if (opts.body) operations.push(protect(opts.inputBytes
      ? pumpStreamWithRamBuffer(opts.body, gpu.input!, opts.inputBytes, { ...opts.sourceOptions, signal })
      : pipeline(Readable.fromWeb(opts.body as NodeReadableStream<Uint8Array>), gpu.input!, { signal })));
    const fail = gpu.fail;
    timer = setInterval(() => {
      if (opts.sourceOptions?.waitWhilePaused?.()) lastOutput = performance.now();
      else if (performance.now() - lastOutput >= REMUX_STALL_MS) fail(new Error("GPU conversion output stalled for three minutes."));
    }, 1000);
    timer.unref();
    const muxOutput = gpu.output;
    operations.push(protect((async () => {
      const checked = await inspectVideoStream(Readable.toWeb(muxOutput) as ReadableStream<Uint8Array>, "clean.mkv", signal,
        { timeoutMs: ENCODED_HEADER_TIMEOUT_MS, stage: "GPU conversion output" });
      let drained = false;
      const bounded = checked.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          outputBytes += chunk.byteLength;
          if (outputBytes >= opts.outputLimit) throw new Error("Remux output reached its size limit.");
          lastOutput = performance.now();
          controller.enqueue(chunk);
        }, flush() { drained = true; },
      }), { signal });
      try {
        await opts.consume(bounded, signal);
        if (!drained) throw new Error("The download did not consume the complete GPU output.");
      } finally { if (!bounded.locked) await bounded.cancel().catch(() => {}); }
    })()));
    await Promise.allSettled(operations);
    opts.signal.throwIfAborted();
    const failure = gpu.failure();
    const { progress } = gpu;
    const crashed = gpu.crashed();
    if (failure && crashed) diagnosticLog("app", `[GPU] ${crashed} exited with code ${gpu.exitCode(crashed)}: ${gpu.stderr(crashed).slice(-600)}`);
    if (failure instanceof Error && failure.message === "GPU conversion output header check timed out.") {
      throw new Error(`${failure.message} Pipeline bytes: demuxed=${progress.demuxed}, decoded=${progress.decoded}, encoded=${progress.encoded}, audio/subtitles=${progress.sidecar}, muxed=${progress.muxed}.`);
    }
    // A dead encoder usually surfaces first as a write error on its stdin
    // (EPIPE, or EOF on Windows), which wins the race to fail(). Report the cause.
    if (failure && gpu.encoderCrashed() && !(failure instanceof GpuEncodeError) && isBrokenPipe(failure)) {
      throw new GpuEncodeError("GPU encoder failed.", { cause: failure });
    }
    if (failure && crashed && isBrokenPipe(failure)) {
      throw new Error("The video converter stopped unexpectedly. Try again.", { cause: failure });
    }
    if (failure) throw failure;
    if (!outputBytes) throw new Error("GPU conversion produced no movie.");
    return outputBytes;
  } finally {
    clearInterval(timer);
    gpu?.dispose();
  }
}
