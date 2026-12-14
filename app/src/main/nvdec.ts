import { spawn } from "node:child_process";
import { diagnosticLog } from "./diagnostic-log";
import { canDecodeDownloadInHardware } from "./download-quality";
import { launchNvdecTool, launchRemuxTool, REMUX_ALLOCATION_ARGS } from "./remux-input";

/**
 * NVDEC hardware decoding for live transcodes (TV Sharing, Web Sharing HLS) that encode with
 * `hevc_nvenc`.
 *
 * Sandbox: the strict capability-free `--remux` worker cannot load nvcuda.dll, so NVDEC decodes in
 * the `--nvdec` worker (launchNvdecTool): the same Job Object limits, ACG, no network, no child
 * processes and stdio-only media, plus only the LPAC `registryRead` capability, with non-strict CFG,
 * no non-CET binary blocking and no win32k lockdown (the driver needs them). On Windows, live
 * transcodes use the split GPU worker set (gpu-live.ts), so that worker only reads the one-stream
 * video Matroska a strict worker writes. The trial below decodes in the same `--nvdec` worker.
 */

export interface NvdecSource {
  /** FFprobe codec name of the primary video stream. */
  codec: string;
  is10Bit: boolean;
  /** FFprobe `pix_fmt`; a missing value means CPU decoding. */
  pixelFormat?: string;
  width: number;
  height: number;
}

export type VideoHwDecode = "nvdec";

const TRIAL_SIZE = 256;
const TRIAL_TIMEOUT_MS = 10_000;
const MAX_TRIAL_CLIP_BYTES = 1024 * 1024;
const trials = new Map<string, Promise<boolean>>();

/** Pure eligibility rules (no platform or driver check): NVENC encoder and an NVDEC-capable 4:2:0 stream in this build. */
export function isNvdecCandidate(encoder: string, source: NvdecSource): boolean {
  return encoder === "hevc_nvenc" && canDecodeDownloadInHardware({
    ordinal: 0,
    codec: source.codec,
    is10Bit: source.is10Bit,
    pixelFormat: source.pixelFormat,
    width: source.width,
    height: source.height,
  });
}

/**
 * Input options (place directly before `-i`). Frames are decoded on the GPU and FFmpeg copies them
 * to system memory as nv12 / p010le. Without `-hwaccel_output_format cuda` there is no `hwdownload`
 * step, so if the driver rejects a stream FFmpeg falls back to software decoding instead of breaking
 * a stream that is already playing. One decoder thread avoids extra NVDEC surfaces per frame thread.
 */
export function nvdecInputArgs(videoOrdinal = 0): string[] {
  return [`-threads:v:${videoOrdinal}`, "1", `-hwaccel:v:${videoOrdinal}`, "cuda"];
}

/** Pixel format of the frames that `nvdecInputArgs` delivers to filters and the encoder. */
export function nvdecPixelFormat(is10Bit: boolean): "p010le" | "nv12" {
  return is10Bit ? "p010le" : "nv12";
}

function trialClipArgs(source: NvdecSource): string[] {
  const pixelFormat = source.is10Bit ? "yuv420p10le" : "yuv420p";
  return [
    "-hide_banner", "-nostdin", "-v", "error", ...REMUX_ALLOCATION_ARGS,
    "-protocol_whitelist", "pipe", "-format_whitelist", "rawvideo",
    "-f", "rawvideo", "-pixel_format", pixelFormat, "-video_size", `${TRIAL_SIZE}x${TRIAL_SIZE}`, "-framerate", "24",
    "-i", "pipe:0", "-frames:v", "1",
    ...(source.codec === "hevc"
      ? ["-c:v", "libx265", "-x265-params", "log-level=error:pools=none:frame-threads=1"]
      : ["-c:v", "libx264", "-threads", "1"]),
    "-pix_fmt", pixelFormat, "-f", "matroska", "pipe:1",
  ];
}

/** Trial decode only: `hwdownload` requires CUDA frames, so a silent CPU fallback cannot pass. */
export function nvdecTrialArgs(is10Bit: boolean): string[] {
  const pixelFormat = nvdecPixelFormat(is10Bit);
  return [
    "-hide_banner", "-nostdin", "-v", "error", "-xerror", ...REMUX_ALLOCATION_ARGS,
    "-protocol_whitelist", "pipe", "-format_whitelist", "matroska",
    "-threads:v:0", "1", "-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda",
    "-i", "pipe:0", "-map", "0:v:0", "-an", "-sn",
    "-vf", `hwdownload,format=${pixelFormat}`, "-pix_fmt", pixelFormat,
    "-frames:v", "1", "-abort_on", "empty_output", "-f", "rawvideo", "pipe:1",
  ];
}

function trialKey(bin: string, source: NvdecSource): string {
  return `${bin}\0${source.codec}\0${source.is10Bit ? 10 : 8}`;
}

/** Start a single-process transcode in the worker its decoder needs: `--nvdec` only for NVDEC, else strict
 * `--remux`. Windows sharing selects NVDEC only together with the split GPU worker set (gpu-live.ts). */
export function launchNvdecWorker(bin: string, args: string[], hwDecode: string | undefined) {
  return hwDecode === "nvdec" ? launchNvdecTool(bin, args) : launchRemuxTool(bin, args);
}

/** Run one worker with `input` on stdin; resolve its stdout, or null on any failure. */
async function runWorker(bin: string, args: string[], input: Buffer, maxBytes: number, nvdec: boolean): Promise<Buffer | null> {
  const launch = launchNvdecWorker(bin, args, nvdec ? "nvdec" : undefined);
  try {
    const proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "ignore"], env: launch.env, windowsHide: true,
      signal: AbortSignal.timeout(TRIAL_TIMEOUT_MS), killSignal: "SIGKILL",
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    const exited = new Promise<number | null>(resolve => proc.once("close", resolve));
    proc.on("error", () => { failed = true; });
    proc.stdout!.on("error", () => { failed = true; });
    proc.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        if (!failed) proc.kill("SIGKILL");
        failed = true;
      } else {
        chunks.push(chunk);
      }
    });
    proc.stdin!.on("error", () => {}); // The worker may close stdin once it has enough input.
    proc.stdin!.end(input);
    const code = await exited;
    return !failed && code === 0 ? Buffer.concat(chunks) : null;
  } finally {
    launch.cleanup();
  }
}

/**
 * Prove NVDEC works for this codec and bit depth in the `--nvdec` worker before any stream starts:
 * encode one synthetic 256x256 frame on the CPU in the strict worker, then decode it with NVDEC in
 * the same `--nvdec` worker the live transcode will use, and require exactly one
 * downloaded frame. Cached per FFmpeg binary, codec and bit depth (failures included).
 */
export function canDecodeWithNvdec(bin: string, source: NvdecSource): Promise<boolean> {
  const key = trialKey(bin, source);
  const known = trials.get(key);
  if (known) return known;
  const label = `${source.codec} ${source.is10Bit ? "10-bit" : "8-bit"}`;
  const checking = (async () => {
    const frameBytes = TRIAL_SIZE * TRIAL_SIZE * 1.5 * (source.is10Bit ? 2 : 1);
    const clip = await runWorker(bin, trialClipArgs(source), Buffer.alloc(frameBytes), MAX_TRIAL_CLIP_BYTES, false);
    if (!clip?.length) return false;
    const frame = await runWorker(bin, nvdecTrialArgs(source.is10Bit), clip, frameBytes, true);
    return frame?.length === frameBytes;
  })().catch(() => false).then(ok => {
    diagnosticLog("app", ok
      ? `[NVDEC] Hardware decoding available for ${label}`
      : `[NVDEC] Hardware decoding unavailable for ${label}; using CPU decoding`);
    return ok;
  });
  trials.set(key, checking);
  return checking;
}

/**
 * Decide the decoder for a live NVENC transcode before it starts. Returns "nvdec" only on Windows
 * with `hevc_nvenc`, an eligible source and a successful cached trial; otherwise undefined (CPU).
 */
export async function selectNvdecDecode(
  bin: string,
  encoder: string,
  source: NvdecSource,
  platform: NodeJS.Platform = process.platform,
): Promise<VideoHwDecode | undefined> {
  if (platform !== "win32" || !isNvdecCandidate(encoder, source)) return undefined;
  return await canDecodeWithNvdec(bin, source) ? "nvdec" : undefined;
}

/** FFmpeg stderr from a failed live transcode that points at the CUDA device or NVDEC hwaccel. */
export function isNvdecStartupError(stderr: string): boolean {
  return /cuda|nvdec|cuvid|hwaccel|hardware device|device creation/i.test(stderr);
}

/**
 * A live NVDEC transcode exited with an error before sending any bytes (for example the CUDA device
 * could not be created: FFmpeg treats that as fatal). Use CPU decoding for this codec and bit depth
 * for the rest of the session so the TV's retry plays.
 */
export function reportNvdecStartupFailure(bin: string, source: NvdecSource): void {
  trials.set(trialKey(bin, source), Promise.resolve(false));
  diagnosticLog("app", `[NVDEC] Live transcode failed to start with hardware decoding; using CPU decoding for ${source.codec} ${source.is10Bit ? "10-bit" : "8-bit"}`);
}

/** Tests only. */
export function resetNvdecTrialsForTests(): void {
  trials.clear();
}
