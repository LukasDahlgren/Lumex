import { attachCudaJitCache } from "./cuda-jit-cache";
import {
  watchMacWorkerMemory,
  MAC_WORKER_MEMORY_MIB,
  MAC_WORKER_CPU_PERCENT,
  MAC_WORKER_KERNEL_MEMORY_MIB,
  PROBE_CPU_LIMIT_SEC,
} from "./mac-worker-limits";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { buildFfprobeSandboxProfile, createSanitizedEnv, wrapMacSandbox } from "./sandbox";
import { subtitleBurnInFilterGraph } from "./subtitle-burn";
import { MAX_KEPT_SUBTITLES, normalizeLanguageCode, toMkvLanguageTag, type PolicyStreams, type RemuxTrack } from "./track-policy";
import { prepareWindowsMediaSandbox } from "./windows-media-sandbox";

export const REMUX_FORMATS = "matroska,webm,mov,avi,asf,mpegts";
export const PROBE_PREFIX_BYTES = 4 * 1024 * 1024;
// Up to 128 streams, each with a title and flags.
const MAX_PROBE_OUTPUT = 1024 * 1024;
const MAX_TRACK_TITLE = 200;
const TEXT_CODECS = new Set(["subrip", "webvtt", "mov_text"]);
export const ALLOWED_VIDEO_CODECS = new Set([
  "h264", "hevc", "av1", "vp9", "vp8", "mpeg2video", "mpeg4", "vc1",
]);
export const ALLOWED_AUDIO_CODECS = new Set([
  "aac", "ac3", "eac3", "dts", "truehd", "mlp", "flac", "opus", "vorbis",
  "mp3", "mp2", "alac",
  "pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be", "pcm_s32le", "pcm_s32be",
  "pcm_f32le", "pcm_u8",
]);
export const MAX_TOTAL_STREAMS = 128;
export const MAX_VIDEO_STREAMS = 4;
export const MAX_AUDIO_STREAMS = 24;
/** Counted after the track policy has chosen languages; see filterTracksForRemux. */
export const MAX_SUBTITLE_STREAMS = MAX_KEPT_SUBTITLES;
export const MIN_VIDEO_DIMENSION = 16;
export const MAX_VIDEO_WIDTH = 8192;
export const MAX_VIDEO_HEIGHT = 4320;
export const MAX_VIDEO_FPS = 240;
export const MAX_AUDIO_CHANNELS = 16;
export const REMUX_ALLOCATION_ARGS = ["-max_alloc", String(128 * 1024 * 1024)];

export interface RawProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  sample_aspect_ratio?: string;
  pix_fmt?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
  channels?: number;
  profile?: string;
  disposition?: Partial<Record<"attached_pic" | "default" | "forced" | "comment" | "hearing_impaired" | "visual_impaired" | "original" | "dub", number>>;
  tags?: { language?: string; title?: string };
  side_data_list?: Array<{ dv_profile?: number; dv_bl_signal_compatibility_id?: number }>;
}

interface MediaTrack {
  ordinal: number;
}

interface VideoTrack extends MediaTrack {
  is10Bit: boolean;
  codec?: string;
  pixelFormat?: string;
  width?: number;
  height?: number;
  frameRate?: number;
  sampleAspectRatio?: number;
  colorPrimaries?: string;
  colorTransfer?: string;
  colorSpace?: string;
  colorRange?: string;
  /** Dolby Vision profile 5: without its metadata, which encoding drops, the picture is green and purple. */
  dolbyVisionOnly?: boolean;
}

interface AudioTrack extends RemuxTrack {
  channels?: number;
}

/** `language` is the ISO 639-2/B code. `title` is untrusted text that only helps classify the track. */
export interface ValidatedRemuxStreams extends PolicyStreams<AudioTrack> {
  duration?: number;
  video: VideoTrack[];
}

/** The language, title and raised flags of an audio or subtitle stream. */
function trackDescription(item: RawProbeStream): Omit<RemuxTrack, "ordinal" | "channels"> {
  const code = normalizeLanguageCode(item.tags?.language);
  const title = typeof item.tags?.title === "string"
    ? item.tags.title.slice(0, MAX_TRACK_TITLE).replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
  const flags = item.disposition ?? {};
  return {
    ...(code ? { language: toMkvLanguageTag(code) } : {}),
    ...(title ? { title } : {}),
    ...(flags.default === 1 ? { default: true } : {}),
    ...(flags.forced === 1 ? { forced: true } : {}),
    ...(flags.comment === 1 ? { commentary: true } : {}),
    ...(flags.hearing_impaired === 1 ? { hearingImpaired: true } : {}),
    ...(flags.visual_impaired === 1 ? { visualImpaired: true } : {}),
    ...(flags.original === 1 ? { original: true } : {}),
    ...(flags.dub === 1 ? { dub: true } : {}),
  };
}

/** Match only the source-size overlay emitted by buildLiveTranscodeArgs. */
function isVideoToolboxOverlay(args: string[]): boolean {
  const value = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : "";
  const format = value("-hwaccel_output_format:v:0");
  if (value("-hwaccel:v:0") !== "videotoolbox" || (format !== "nv12" && format !== "p010le") ||
      value("-c:v") !== "hevc_videotoolbox" || value("-i") !== "pipe:0" ||
      value("-map") !== "[lumexv]" || args.at(-1) !== "pipe:1") return false;
  const graph = value("-filter_complex");
  const match = /^\[0:s:(\d{1,3})\]scale=w=(\d{1,4}):h=(\d{1,4}):/.exec(graph);
  if (!match) return false;
  const [, ordinal, w, h] = match.map(Number);
  return ordinal <= 127 && w > 0 && w <= 4096 && h > 0 && h <= 2304 &&
    graph === subtitleBurnInFilterGraph({ subtitleOrdinal: ordinal, width: w, height: h });
}

/** Reuse the read-only, network-isolated remux profile for both FFmpeg tools. */
/**
 * `cpuLimitSec` defaults to 1800 s only for bounded remuxes (`outputLimit` set):
 * DLNA live transcodes run as long as the movie and must not get a CPU-time cap.
 */
export function launchRemuxTool(
  bin: string,
  args: string[],
  outputLimit?: number,
  cpuLimitSec?: number,
  memoryMiB: number = MAC_WORKER_KERNEL_MEMORY_MIB.remux,
  /** The worker also gets the caller's fourth stdio pipe, as pipe:3. */
  extraPipe = false,
) {
  if (process.platform === "win32") {
    const sandbox = prepareWindowsMediaSandbox(bin, args);
    return { ...sandbox, args: [extraPipe ? "--remux-pipe" : "--remux", ...sandbox.args] };
  }
  const wrapped = wrapMacSandbox(bin, args, buildFfprobeSandboxProfile({
    ffprobeBin: bin,
    allowVideoDecoding: args.some((arg, i) => /^-hwaccel:v:\d+$/.test(arg) && args[i + 1] === "videotoolbox") &&
      (args.some((arg, i) => arg === "-vf" && /^scale_vt=\d+:\d+$/.test(args[i + 1])) || isVideoToolboxOverlay(args)),
    allowVideoEncoding: args.some((arg, i) => arg === "-c:v" && args[i + 1] === "hevc_videotoolbox"),
  }), {
    memoryMiB,
    cpuSeconds: cpuLimitSec ?? (outputLimit === undefined ? undefined : 1800),
    fileSizeBytes: outputLimit,
  });
  return {
    ...wrapped,
    env: createSanitizedEnv(),
    cleanup() {},
  };
}

/**
 * Windows NVDEC worker: the strict remux sandbox plus only the LPAC `registryRead` capability, which
 * nvcuda.dll needs to find the NVIDIA driver. It keeps ACG, the Job Object limits, no network, no
 * child processes, stdio-only media and strict CET mode, but runs with non-strict CFG, no non-CET binary blocking and no win32k lockdown
 * because the driver needs them (see media-sandbox.cpp). Use it only for FFmpeg
 * runs that decode with `-hwaccel cuda`; CUDA never loads anywhere else. Other platforms have no
 * NVDEC and get the regular remux worker.
 */
export function launchNvdecTool(bin: string, args: string[]) {
  if (process.platform !== "win32") return launchRemuxTool(bin, args);
  const sandbox = attachCudaJitCache(prepareWindowsMediaSandbox(bin, args), bin);
  return { ...sandbox, args: ["--nvdec", ...sandbox.args] };
}

/** Keep a bounded prefix for probing and replay every byte from the same response. */
export async function bufferRemuxPrefix(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const prefix = Buffer.alloc(PROBE_PREFIX_BYTES);
  let length = 0;
  let remainder: Uint8Array | undefined;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (length < prefix.length) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const consumed = Math.min(value.length, prefix.length - length);
      prefix.set(value.subarray(0, consumed), length);
      length += consumed;
      if (consumed < value.length) remainder = value.subarray(consumed);
    }
    signal.throwIfAborted();
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    reader.releaseLock();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }

  const bytes = prefix.subarray(0, length);
  let pendingPrefix = length ? bytes : undefined;
  const replay = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pendingPrefix) {
        controller.enqueue(pendingPrefix);
        pendingPrefix = undefined;
        return;
      }
      if (remainder) {
        controller.enqueue(remainder);
        remainder = undefined;
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
  return { bytes, replay };
}

/** A second open gives ffprobe an independent seek position. Match the already opened source. */
export async function openRemuxProbeFile(localPath: string, source: FileHandle): Promise<FileHandle> {
  const probe = await open(localPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const [original, reopened] = await Promise.all([source.stat({ bigint: true }), probe.stat({ bigint: true })]);
    if (!reopened.isFile() || original.ino === 0n ||
        original.dev !== reopened.dev || original.ino !== reopened.ino ||
        original.size !== reopened.size || original.mtimeNs !== reopened.mtimeNs ||
        original.ctimeNs !== reopened.ctimeNs) {
      throw new Error("The selected video changed before stream inspection.");
    }
    return probe;
  } catch (error) {
    await probe.close();
    throw error;
  }
}

function parseFrameRate(rate: string | undefined): number | undefined {
  if (!rate) return undefined;
  const parts = rate.split("/");
  if (parts.length === 1) {
    const value = Number(parts[0]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den === 0 || num === 0) return undefined;
    const value = num / den;
    return Number.isFinite(value) && value > 0 ? value : NaN;
  }
  return NaN;
}

/** Validate probed streams against mainstream codec and sanity limits before remuxing. */
export function validateRemuxStreams(rawStreams: unknown): ValidatedRemuxStreams {
  if (!Array.isArray(rawStreams)) throw new Error("FFprobe did not return a stream list.");
  if (rawStreams.length > MAX_TOTAL_STREAMS) throw new Error("Video blocked: too many streams.");

  const video: VideoTrack[] = [];
  const audio: AudioTrack[] = [];
  const subtitles: RemuxTrack[] = [];
  const pgsSubtitles: RemuxTrack[] = [];
  const assSubtitles: RemuxTrack[] = [];
  let videoOrdinal = 0;
  let audioOrdinal = 0;
  let subtitleOrdinal = 0;

  for (const item of rawStreams as RawProbeStream[]) {
    if (!item || typeof item !== "object") continue;
    const codec = typeof item.codec_name === "string" ? item.codec_name.toLowerCase() : "";

    if (item.codec_type === "video") {
      const ordinal = videoOrdinal++;
      if (item.disposition?.attached_pic === 1) continue;
      if (!ALLOWED_VIDEO_CODECS.has(codec)) {
        throw new Error(`Video blocked: unsupported video codec "${codec || "unknown"}".`);
      }
      const { width, height } = item;
      if (!Number.isInteger(width) || !Number.isInteger(height) ||
          width! < MIN_VIDEO_DIMENSION || width! > MAX_VIDEO_WIDTH ||
          height! < MIN_VIDEO_DIMENSION || height! > MAX_VIDEO_HEIGHT) {
        throw new Error("Video blocked: unsupported video dimensions.");
      }
      const fps = parseFrameRate(item.avg_frame_rate);
      if (fps !== undefined && (!Number.isFinite(fps) || fps > MAX_VIDEO_FPS)) {
        throw new Error("Video blocked: unsupported video frame rate.");
      }
      const pixFmt = String(item.pix_fmt || "").toLowerCase();
      const isHdr = item.color_transfer === "smpte2084" || item.color_transfer === "arib-std-b67";
      const is10Bit = isHdr || pixFmt.includes("10") || pixFmt.includes("p010");
      video.push({
        ordinal,
        is10Bit,
        codec,
        pixelFormat: pixFmt,
        width,
        height,
        frameRate: fps,
        sampleAspectRatio: item.sample_aspect_ratio ? parseFrameRate(item.sample_aspect_ratio.replace(":", "/")) : undefined,
        colorPrimaries: item.color_primaries,
        colorTransfer: item.color_transfer,
        colorSpace: item.color_space,
        colorRange: item.color_range,
        ...(Array.isArray(item.side_data_list) && item.side_data_list.some((data) =>
          data?.dv_profile === 5 || data?.dv_bl_signal_compatibility_id === 0) ? { dolbyVisionOnly: true } : {}),
      });
      if (video.length > MAX_VIDEO_STREAMS) {
        throw new Error("Video blocked: too many video tracks.");
      }
    } else if (item.codec_type === "audio") {
      const ordinal = audioOrdinal++;
      if (!ALLOWED_AUDIO_CODECS.has(codec)) {
        throw new Error(`Video blocked: unsupported audio codec "${codec || "unknown"}".`);
      }
      if (item.channels !== undefined &&
          (!Number.isInteger(item.channels) || item.channels < 1 || item.channels > MAX_AUDIO_CHANNELS)) {
        throw new Error("Video blocked: unsupported audio channel layout.");
      }
      const profile = typeof item.profile === "string" ? item.profile.slice(0, 80) : "";
      audio.push({ ordinal, channels: item.channels, codec, ...(profile ? { profile } : {}), ...trackDescription(item) });
      if (audio.length > MAX_AUDIO_STREAMS) {
        throw new Error("Video blocked: too many audio tracks.");
      }
    } else if (item.codec_type === "subtitle") {
      const ordinal = subtitleOrdinal++;
      // Text and PGS are remuxed, ASS is not. Every track is listed, so the limit applies after languages are chosen.
      const track = { ordinal, ...trackDescription(item) };
      if (TEXT_CODECS.has(codec)) subtitles.push({ language: undefined, ...track });
      else if (codec === "hdmv_pgs_subtitle") pgsSubtitles.push({ ...track, codec });
      else if (codec === "ass" || codec === "ssa") assSubtitles.push({ ...track, codec });
    }
  }

  if (video.length === 0) {
    throw new Error("Video blocked: no supported video track found.");
  }
  return {
    video, audio, subtitles,
    ...(pgsSubtitles.length ? { pgsSubtitles } : {}), ...(assSubtitles.length ? { assSubtitles } : {}),
  };
}

export async function probeRemuxStreams(
  ffprobe: string,
  input: FileHandle | Buffer,
  signal: AbortSignal,
): Promise<ValidatedRemuxStreams> {
  const buffered = Buffer.isBuffer(input);
  const args = [
    "-v", "error", ...REMUX_ALLOCATION_ARGS, "-protocol_whitelist", buffered ? "pipe" : "fd",
    "-max_streams", String(MAX_TOTAL_STREAMS),
    "-format_whitelist", REMUX_FORMATS, "-probesize", String(PROBE_PREFIX_BYTES),
    "-analyzeduration", "2000000",
    "-show_entries", "format=duration:stream=codec_type,codec_name,profile,width,height,avg_frame_rate,sample_aspect_ratio,pix_fmt,color_primaries,color_transfer,color_space,color_range,channels:stream_disposition=attached_pic,default,forced,comment,hearing_impaired,visual_impaired,original,dub:stream_tags=language,title:stream_side_data=dv_profile,dv_bl_signal_compatibility_id",
    "-of", "json",
    "-i", buffered ? "pipe:0" : "fd:",
  ];
  signal.throwIfAborted();
  const launch = launchRemuxTool(ffprobe, args, undefined, PROBE_CPU_LIMIT_SEC, MAC_WORKER_KERNEL_MEMORY_MIB.probe);
  try {
    const proc = spawn(launch.command, launch.args, {
      stdio: [buffered ? "pipe" : input.fd, "pipe", "ignore"],
      env: launch.env,
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });
    watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.probe, MAC_WORKER_CPU_PERCENT.probe, { cpuLimitSec: PROBE_CPU_LIMIT_SEC });
    const chunks: Buffer[] = [];
    let length = 0;
    let failed = false;
    proc.on("error", () => { failed = true; });
    const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
    proc.stdout!.on("data", (chunk: Buffer) => {
      if (failed) return;
      length += chunk.length;
      if (length > MAX_PROBE_OUTPUT) {
        failed = true;
        proc.kill("SIGKILL");
      } else {
        chunks.push(chunk);
      }
    });
    if (buffered) {
      // ffprobe can finish once it has enough headers and close stdin early.
      proc.stdin!.on("error", () => {});
      proc.stdin!.end(input);
    }
    const code = await exited;
    signal.throwIfAborted();
    if (failed || code !== 0) throw new Error("Could not inspect the video's media streams.");
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { streams?: unknown; format?: { duration?: string } };
    const streams = validateRemuxStreams(result.streams);
    const duration = Number(result.format?.duration);
    if (Number.isFinite(duration) && duration > 0 && duration <= 365 * 24 * 3600) streams.duration = duration;
    return streams;
  } finally {
    launch.cleanup();
  }
}
