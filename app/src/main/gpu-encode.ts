import { DOWNLOAD_PROGRESS_ARGS, watchDownloadProgress, type ConversionListener } from "./download-progress";
import type { DownloadQuality, TransferJob } from "../shared/types";
import { canDecodeDownloadInHardware, downloadAudioLanguages, downloadDimensions, downloadFilter } from "./download-quality";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FileHandle } from "node:fs/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { prepareWindowsMediaSandbox } from "./windows-media-sandbox";
import { launchRemuxTool, PROBE_PREFIX_BYTES, REMUX_ALLOCATION_ARGS, REMUX_FORMATS, type ValidatedRemuxStreams } from "./remux-input";
import { inspectVideoStream, ENCODED_HEADER_TIMEOUT_MS } from "./media-safety";
import { pumpStreamWithRamBuffer } from "./url-pipe";
import { REMUX_STALL_MS } from "./remux-resources";

const nvencChecks = new Map<string, Promise<boolean>>();
let gpuTail: Promise<void> = Promise.resolve();

export class GpuEncodeError extends Error {}

function isBrokenPipe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPIPE" || code === "EOF" || code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE";
}

/** FFmpeg input threads for the strict decoder only ("0" selects automatically). */
export const DECODER_THREADS = "0";
export type DownloadDecoder = NonNullable<TransferJob["downloadDecoder"]>;

function launchRawEncoder(bin: string, args: string[]) {
  const launch = prepareWindowsMediaSandbox(bin, args);
  return { ...launch, args: ["--encode-raw", ...launch.args] };
}

export function gpuVideoGeometry(streams: ValidatedRemuxStreams, quality?: DownloadQuality) {
  const v = streams.video[0];
  if (!v || !v.width || !v.height || !v.frameRate || !streams.duration) return null;
  if (v.sampleAspectRatio !== undefined && v.sampleAspectRatio !== 1) return null;
  const { width, height } = downloadDimensions(v.width, v.height, quality);
  if (width < 256 || height < 128 || width > 4096 || height > 4096 || v.frameRate > 60 || v.frameRate <= 0) return null;
  const frameBytes = width * height * (v.is10Bit ? 3 : 1.5);
  return { width, height, fps: v.frameRate, pixelFormat: v.is10Bit ? "p010le" : "nv12", frameBytes };
}

/** Both the trial and real decode use the capability-free remux sandbox.
 * hwdownload requires GPU frames, so FFmpeg cannot silently pass a CPU decode as NVDEC. */
export function windowsVideoDecodeArgs(streams: ValidatedRemuxStreams, quality: DownloadQuality | undefined,
  local: boolean, nvdec: boolean): string[] {
  const geometry = gpuVideoGeometry(streams, quality);
  if (!geometry) throw new GpuEncodeError("Unsupported decoder geometry.");
  const { width, height, fps, pixelFormat } = geometry;
  const video = streams.video[0];
  if (nvdec && (local || !quality || !canDecodeDownloadInHardware(video))) {
    throw new GpuEncodeError("Unsupported hardware download input.");
  }
  const filter = quality ? downloadFilter(video.width!, video.height!, quality) : `pad=${width}:${height}`;
  const download = nvdec ? `hwdownload,format=${pixelFormat},` : "";
  return ["-nostdin", "-v", "error", "-xerror", ...REMUX_ALLOCATION_ARGS, "-max_streams", "128",
    "-threads", nvdec ? "1" : DECODER_THREADS, "-protocol_whitelist", local ? "fd,pipe" : "pipe",
    "-format_whitelist", REMUX_FORMATS,
    ...(nvdec ? [`-hwaccel:v:${video.ordinal}`, "cuda", `-hwaccel_output_format:v:${video.ordinal}`, "cuda"] : []),
    "-i", local ? "fd:" : "pipe:0", "-map", `0:v:${video.ordinal}`, "-an", "-sn",
    "-filter_threads", filter.startsWith("scale=") ? "3" : "1", "-vf",
    `${download}fps=${fps}:start_time=0,${filter}`, "-pix_fmt", pixelFormat, "-threads:v", "1", "-f", "rawvideo"];
}

/** Reuse the bounded probe bytes before consuming the replay stream. Discard all
 * output; only one complete frame and a successful sandbox exit count as support. */
export async function tryNvdec(bin: string, prefix: Buffer, streams: ValidatedRemuxStreams,
  quality: DownloadQuality, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const geometry = gpuVideoGeometry(streams, quality);
  if (!geometry || !prefix.length || prefix.length > PROBE_PREFIX_BYTES || !canDecodeDownloadInHardware(streams.video[0])) return false;
  const args = [...windowsVideoDecodeArgs(streams, quality, false, true),
    "-frames:v", "1", "-abort_on", "empty_output", "pipe:1"];
  const launch = launchRemuxTool(bin, args);
  try {
    const trial = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "ignore"], env: launch.env, windowsHide: true, signal: trial, killSignal: "SIGKILL",
    });
    let bytes = 0;
    let failed = false;
    const exited = new Promise<number | null>(resolve => proc.once("close", resolve));
    proc.on("error", () => { failed = true; });
    proc.stdout.on("error", () => { failed = true; });
    proc.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > geometry.frameBytes && !failed) {
        failed = true;
        proc.kill("SIGKILL");
      }
    });
    proc.stdin.on("error", () => {}); // The decoder may close stdin after the first frame.
    proc.stdin.end(prefix);
    const code = await exited;
    signal.throwIfAborted();
    return !trial.aborted && !failed && code === 0 && bytes === geometry.frameBytes;
  } finally { launch.cleanup(); }
}

/** Probe only generated pixels in the raw-only GPU worker; never hand it a movie. */
export function canEncodeRawNvenc(bin: string): Promise<boolean> {
  const known = nvencChecks.get(bin);
  if (known) return known;
  const checking = (async () => {
    const launch = launchRawEncoder(bin, ["-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "nv12",
      "-video_size", "256x256", "-framerate", "24", "-i", "pipe:0", "-frames:v", "1", "-c:v", "hevc_nvenc",
      "-surfaces", "8", "-rc-lookahead", "0", "-bf", "0", "-f", "null", "pipe:1"]);
    try {
      const proc = spawn(launch.command, launch.args, { stdio: ["pipe", "ignore", "ignore"], env: launch.env,
        windowsHide: true, signal: AbortSignal.timeout(8000), killSignal: "SIGKILL" });
      let failed = false;
      proc.on("error", () => { failed = true; });
      proc.stdin.on("error", () => {});
      const exit = new Promise<number | null>(resolve => proc.once("close", resolve));
      proc.stdin.end(Buffer.alloc(256 * 256 * 1.5));
      return await exit === 0 && !failed;
    } finally { launch.cleanup(); }
  })().catch(() => false);
  nvencChecks.set(bin, checking);
  return checking;
}

/** Validate complete fixed-size frames in the parent before the GPU worker sees them. */
export function rawFrameGate(frameBytes: number, maxFrames: number): Transform {
  if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0 || frameBytes > 4096 * 4096 * 3 ||
      !Number.isSafeInteger(maxFrames) || maxFrames <= 0) throw new Error("Invalid raw video bounds.");
  let frame = Buffer.allocUnsafe(frameBytes);
  let filled = 0;
  let count = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      let offset = 0;
      while (offset < chunk.length) {
        const n = Math.min(frameBytes - filled, chunk.length - offset);
        chunk.copy(frame, filled, offset, offset + n);
        filled += n;
        offset += n;
        if (filled === frameBytes) {
          if (++count > maxFrames) { callback(new Error("Decoded video exceeded its frame limit.")); return; }
          this.push(frame);
          frame = Buffer.allocUnsafe(frameBytes);
          filled = 0;
        }
      }
      callback();
    },
    flush(callback) {
      callback(filled || !count ? new Error("Decoded video ended with an incomplete or empty frame stream.") : undefined);
    },
  });
}

export async function encodeWithGpu(opts: {
  bin: string; streams: ValidatedRemuxStreams; local?: FileHandle;
  quality?: DownloadQuality;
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

async function runGpuPipeline(opts: Parameters<typeof encodeWithGpu>[0]): Promise<number> {
  const geometry = gpuVideoGeometry(opts.streams, opts.quality);
  if (!geometry) throw new GpuEncodeError("Video dimensions or frame rate are not supported by the GPU broker.");
  const { width, height, fps, pixelFormat, frameBytes } = geometry;
  const { streams } = opts;
  const sidecar = streams.audio.length + streams.subtitles.length > 0;
  const guard = new AbortController();
  const signal = AbortSignal.any([opts.signal, guard.signal]);
  const launches: ReturnType<typeof launchRemuxTool>[] = [];
  const children: ChildProcess[] = [];
  let failure: unknown;
  let outputBytes = 0;
  const progress = { decoded: 0, encoded: 0, sidecar: 0, muxed: 0 };
  const countBytes = (stage: keyof typeof progress, bufferBytes = 64 * 1024) => new Transform({
    readableHighWaterMark: bufferBytes,
    transform(chunk: Buffer, _encoding, callback) {
      progress[stage] += chunk.length;
      callback(null, chunk);
    },
  });
  let lastOutput = performance.now();
  // Set when the GPU worker exits with its own non-zero code (not one we killed).
  let encoderCrashed = false;
  const fail =(error: unknown) => { if (!failure && !opts.signal.aborted) failure = error; guard.abort(error); };
  const start = (role: string, args: string[], extraPipe = false, gpu = false, local = false) => {
    const report = role === "Strict muxer" ? opts.onConversion : undefined;
    if (report) args.unshift(...DOWNLOAD_PROGRESS_ARGS);
    const launch = gpu ? launchRawEncoder(opts.bin, args) : launchRemuxTool(opts.bin, args);
    if (extraPipe) launch.args[0] = "--remux-pipe";
    launches.push(launch);
    const proc = spawn(launch.command, launch.args, {
      stdio: extraPipe ? [local ? opts.local!.fd : "pipe", "pipe", "pipe", "pipe"] : [local ? opts.local!.fd : "pipe", "pipe", "pipe"],
      env: launch.env, windowsHide: true, signal, killSignal: "SIGKILL",
    });
    children.push(proc);
    if (report && proc.stderr) watchDownloadProgress(proc.stderr, streams.duration!, report);
    else proc.stderr?.resume();
    proc.on("error", error => fail(error));
    proc.once("exit", (code, exitSignal) => {
      if (gpu && code !== null && code !== 0 && exitSignal === null) encoderCrashed = true;
      if (code !== 0 && !signal.aborted) fail(role === "GPU encoder" ? new GpuEncodeError(`${role} failed.`) : new Error(`${role} failed.`));
    });
    const exited = new Promise<void>(resolve => proc.once("close", code => {
      if (code !== 0 && !signal.aborted) fail(role === "GPU encoder" ? new GpuEncodeError(`${role} failed.`) : new Error(`${role} failed.`));
      resolve();
    }));
    return { proc, exited };
  };
  const color: string[] = [];
  const frameColor: string[] = [];
  const v = streams.video[0];
  for (const [option, value] of [["-color_primaries", v.colorPrimaries], ["-color_trc", v.colorTransfer],
    ["-colorspace", v.colorSpace], ["-color_range", v.colorRange]]) {
    if (value && value !== "unknown" && value !== "unspecified" && /^[a-z0-9_-]+$/i.test(value)) {
      color.push(option!, value);
      frameColor.push(`${option === "-color_range" ? "range" : option!.slice(1)}=${value}`);
    }
  }
  const languages = streams.subtitles.flatMap((s, i) => s.language ? [`-metadata:s:s:${i}`, `language=${s.language}`] : []);
  if (opts.quality) languages.push(...downloadAudioLanguages(streams));
  const maxFrames = Math.ceil((streams.duration! + 5) * fps);
  const sideCommon = ["-nostdin", "-v", "error", "-xerror", ...REMUX_ALLOCATION_ARGS, "-max_streams", "128", "-threads", "2"];
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    // The movie container and compressed audio/video are parsed ONLY in LPAC.
    let decoderType: DownloadDecoder = "cpu";
    if (opts.quality && opts.probePrefix && !opts.local && canDecodeDownloadInHardware(v)) {
      decoderType = await tryNvdec(opts.bin, opts.probePrefix, streams, opts.quality, signal) ? "nvdec" : "cpu-fallback";
    }
    signal.throwIfAborted();
    if (opts.quality) opts.onDownloadDecoder?.(decoderType);
    const decoderArgs = [...windowsVideoDecodeArgs(streams, opts.quality, Boolean(opts.local), decoderType === "nvdec"), "pipe:1"];
    if (sidecar) decoderArgs.push(...streams.audio.flatMap(a => ["-map", `0:a:${a.ordinal}`]),
      ...streams.subtitles.flatMap(s => ["-map", `0:s:${s.ordinal}`]),
      "-c:a", "aac", "-b:a", streams.audio.some(a => (a.channels ?? 2) >= 6) ? "512k" : "192k", "-c:s", "srt",
      "-map_metadata", "-1", "-map_chapters", "-1", ...languages,
      "-max_interleave_delta", "100000",
      "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:3");
    const decoder = start("Strict decoder", decoderArgs, sidecar, false, Boolean(opts.local));
    // This worker receives fixed-size validated raw pixels, not source containers, audio or subtitles.
    const encoder = start("GPU encoder", [...sideCommon, "-protocol_whitelist", "pipe", "-format_whitelist", "rawvideo",
      "-f", "rawvideo", "-pixel_format", pixelFormat, "-video_size", `${width}x${height}`, "-framerate", String(fps), "-i", "pipe:0",
      "-map", "0:v:0", "-c:v", "hevc_nvenc", "-preset", opts.quality?.prioritizeSpeed ? "p2" : "p4", "-tune", "hq", "-rc", "vbr",
      ...(opts.quality ? ["-b:v", `${opts.quality.videoKbps}k`] : ["-cq", "22", "-b:v", "0"]),
      ...(frameColor.length ? ["-vf", `setparams=${frameColor.join(":")}`, "-filter_threads", "1"] : []),
      "-surfaces", "8", "-rc-lookahead", "0", "-bf", "0", "-profile:v", v.is10Bit ? "main10" : "main", "-pix_fmt", pixelFormat,
      ...color, "-map_metadata", "-1", "-metadata", `DURATION=${streams.duration!.toFixed(9)}`,
      "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:1"], false, true);
    // Both inputs are our own no-B-frame HEVC / AAC / SRT outputs. Keep PTS,
    // but let the final container derive DTS: FFmpeg's cross-input scheduler
    // otherwise chokes video while waiting for the first packet of sparse tracks.
    const inputArgs = ["-fflags", "+igndts+nofillin", "-probesize", "32768", "-analyzeduration", "1", "-fpsprobesize", "0", "-protocol_whitelist", "pipe", "-format_whitelist", "matroska"];
    const muxer = start("Strict muxer", [...sideCommon, ...inputArgs, "-i", "pipe:0",
      ...(sidecar ? [...inputArgs, "-i", "pipe:3"] : []), "-map", "0:v:0",
      ...(sidecar ? [...streams.audio.flatMap((_a, i) => ["-map", `1:a:${i}`]), ...streams.subtitles.flatMap((_s, i) => ["-map", `1:s:${i}`])] : []),
      "-c", "copy", "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", ...languages,
      "-metadata", `DURATION=${streams.duration!.toFixed(9)}`, "-max_interleave_delta", "100000", "-cluster_time_limit", "1000", "-flush_packets", "1",
      "-f", "matroska", "pipe:1"], sidecar);
    const protect = async (operation: Promise<unknown>) => { try { await operation; } catch (error) { fail(error); throw error; } };
    const muxOutput = countBytes("muxed");
    const operations: Promise<unknown>[] = [decoder.exited, encoder.exited, muxer.exited,
      protect(pipeline(muxer.proc.stdout!, muxOutput, { signal })),
      protect(pipeline(decoder.proc.stdout!, countBytes("decoded"), rawFrameGate(frameBytes, maxFrames), encoder.proc.stdin!, { signal })),
      // Allow the decoder to reach a delayed first audio/subtitle packet while
      // the muxer is still opening that input. Never buffer the whole movie.
      protect(pipeline(encoder.proc.stdout!, countBytes("encoded", 16 * 1024 * 1024), muxer.proc.stdin!, { signal }))];
    if (sidecar) operations.push(protect(pipeline(decoder.proc.stdio[3] as Readable, countBytes("sidecar"), muxer.proc.stdio[3] as Writable, { signal })));
    if (opts.body) operations.push(protect(opts.inputBytes
      ? pumpStreamWithRamBuffer(opts.body, decoder.proc.stdin!, opts.inputBytes, { ...opts.sourceOptions, signal })
      : pipeline(Readable.fromWeb(opts.body as NodeReadableStream<Uint8Array>), decoder.proc.stdin!, { signal })));
    timer = setInterval(() => {
      if (opts.sourceOptions?.waitWhilePaused?.()) lastOutput = performance.now();
      else if (performance.now() - lastOutput >= REMUX_STALL_MS) fail(new Error("GPU cleaning output stalled for three minutes."));
    }, 1000);
    timer.unref();
    operations.push(protect((async () => {
      const checked = await inspectVideoStream(Readable.toWeb(muxOutput) as ReadableStream<Uint8Array>, "clean.mkv", signal,
        { timeoutMs: ENCODED_HEADER_TIMEOUT_MS, stage: "GPU Deep Clean output" });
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
        if (!drained) throw new Error("Streaming upload did not consume the complete GPU output.");
      } finally { if (!bounded.locked) await bounded.cancel().catch(() => {}); }
    })()));
    await Promise.allSettled(operations);
    opts.signal.throwIfAborted();
    if (failure instanceof Error && failure.message === "GPU Deep Clean output header check timed out.") {
      throw new Error(`${failure.message} Pipeline bytes: decoded=${progress.decoded}, encoded=${progress.encoded}, audio/subtitles=${progress.sidecar}, muxed=${progress.muxed}.`);
    }
    // A dead encoder usually surfaces first as a write error on its stdin
    // (EPIPE, or EOF on Windows), which wins the race to fail(). Report the cause.
    if (failure && encoderCrashed && !(failure instanceof GpuEncodeError) && isBrokenPipe(failure)) {
      throw new GpuEncodeError("GPU encoder failed.", { cause: failure });
    }
    if (failure) throw failure;
    if (!outputBytes) throw new Error("GPU cleaning produced no movie.");
    return outputBytes;
  } finally {
    clearInterval(timer);
    guard.abort();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const launch of launches) launch.cleanup();
  }
}
