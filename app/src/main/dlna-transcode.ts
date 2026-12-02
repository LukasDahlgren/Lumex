import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { diagnosticLog } from "./diagnostic-log";
import { runFfprobe } from "./media";
import { createSanitizedEnv, isLoopbackHttpUrl } from "./sandbox";

const execFileAsync = promisify(execFile);

export type DlnaVideoEncoder =
  | "hevc_nvenc"
  | "hevc_qsv"
  | "hevc_amf"
  | "hevc_videotoolbox"
  | "libx265";

export interface DlnaMediaProbe {
  durationSec: number;
  bitrateMbps: number;
  videoCodec: string;
  is10Bit: boolean;
  audioCodec: string;
  audioChannels: number;
}

const HARDWARE_ENCODER_PRIORITY: DlnaVideoEncoder[] = [
  "hevc_nvenc",
  "hevc_qsv",
  "hevc_amf",
  "hevc_videotoolbox",
];

const TV_PASSTHROUGH_AUDIO_CODECS = new Set([
  "ac3",
  "eac3",
  "aac",
  "mp3",
  "dts",
]);

const encoderCache = new Map<string, DlnaVideoEncoder>();
const encoderInFlight = new Map<string, Promise<DlnaVideoEncoder>>();

/**
 * Parse a DLNA `TimeSeekRange.dlna.org` header (e.g. `npt=123.4-` or `npt=00:02:03.5-`) into start seconds.
 */
export function parseDlnaTimeSeekSeconds(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== "string") return 0;
  const match = value.match(/npt\s*=\s*([^-\s;,]+)/i);
  if (!match) return 0;
  const token = match[1].trim();
  if (!token || token === "0") return 0;

  if (/^\d+(?:\.\d+)?$/.test(token)) {
    const secs = Number(token);
    return Number.isFinite(secs) && secs > 0 ? secs : 0;
  }

  const hms = token.match(/^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
  if (hms) {
    const secs = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return Number.isFinite(secs) && secs > 0 ? secs : 0;
  }
  return 0;
}

/**
 * Return true when the probed file's bitrate exceeds the configured DLNA bitrate cap (with 5% tolerance).
 */
export function shouldTranscodeForBitrate(
  probe: DlnaMediaProbe | null,
  maxBitrateMbps: number,
): boolean {
  if (!probe || maxBitrateMbps <= 0) return false;
  if (!Number.isFinite(probe.bitrateMbps) || probe.bitrateMbps <= 0) return false;
  return probe.bitrateMbps > maxBitrateMbps * 1.05;
}

function ffmpegSanitizedEnv(ffmpegBin: string): NodeJS.ProcessEnv {
  const binDir = path.isAbsolute(ffmpegBin) ? path.dirname(ffmpegBin) : undefined;
  return createSanitizedEnv(binDir ? { extraPathDirs: [binDir] } : {});
}

function assertLoopbackUpstreamUrl(upstreamUrl: string): void {
  if (!isLoopbackHttpUrl(upstreamUrl)) {
    throw new Error("DLNA media upstream URL must be a loopback HTTP URL.");
  }
}

/**
 * Probe an upstream loopback media URL with sandboxed `ffprobe` (via stdin pipe)
 * to inspect bitrate, bit depth, and audio codec.
 */
export async function probeDlnaMedia(
  ffprobeBin: string,
  upstreamUrl: string,
  timeoutMs = 15_000,
  opts?: { filename?: string; fileSizeBytes?: number },
): Promise<DlnaMediaProbe | null> {
  if (!isLoopbackHttpUrl(upstreamUrl)) {
    diagnosticLog("app", "[DLNA] Rejected non-loopback ffprobe URL");
    return null;
  }
  try {
    const stdout = await runFfprobe(ffprobeBin, upstreamUrl, timeoutMs, opts?.filename || upstreamUrl);
    if (!stdout) return null;
    const parsed = JSON.parse(stdout || "{}") as {
      format?: { duration?: string; bit_rate?: string; size?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        pix_fmt?: string;
        bits_per_raw_sample?: string;
        bit_rate?: string;
        channels?: number;
        tags?: Record<string, string>;
      }>;
    };

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams.find((s) => s.codec_type === "video");
    if (!video) return null;
    const audio = streams.find((s) => s.codec_type === "audio");

    const durationSec = Math.max(0, Number(parsed.format?.duration) || 0);
    let bitrateBps = Number(parsed.format?.bit_rate) || 0;
    if (bitrateBps <= 0) {
      const streamSum = streams.reduce((acc, s) => {
        const direct = Number(s.bit_rate) || 0;
        if (direct > 0) return acc + direct;
        const tagBps = Number(s.tags?.BPS ?? s.tags?.["BPS-eng"]) || 0;
        return acc + (tagBps > 0 ? tagBps : 0);
      }, 0);
      const knownSize = Math.max(Number(parsed.format?.size) || 0, opts?.fileSizeBytes || 0);
      if (durationSec > 0 && knownSize > 0) {
        bitrateBps = (knownSize * 8) / durationSec;
      } else if (streamSum > 0) {
        bitrateBps = streamSum;
      }
    }

    const pixFmt = String(video.pix_fmt || "").toLowerCase();
    const is10Bit =
      pixFmt.includes("10") ||
      pixFmt.includes("p010") ||
      String(video.bits_per_raw_sample || "") === "10";

    return {
      durationSec,
      bitrateMbps: bitrateBps > 0 ? bitrateBps / 1_000_000 : 0,
      videoCodec: String(video.codec_name || "").toLowerCase(),
      is10Bit,
      audioCodec: String(audio?.codec_name || "").toLowerCase(),
      audioChannels: Number(audio?.channels) || 2,
    };
  } catch (err) {
    diagnosticLog("app", `[DLNA] ffprobe failed for ${upstreamUrl}: ${(err as Error).message}`);
    return null;
  }
}

async function canRunEncoder(ffmpegBin: string, encoder: DlnaVideoEncoder): Promise<boolean> {
  try {
    await execFileAsync(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel", "error",
        "-f", "lavfi",
        "-i", "color=c=black:s=256x256:d=0.1",
        "-frames:v", "1",
        "-c:v", encoder,
        "-f", "null",
        "-",
      ],
      {
        timeout: 6_000,
        windowsHide: true,
        env: ffmpegSanitizedEnv(ffmpegBin),
      },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect the fastest working HEVC encoder on this host (preferring NVENC/QSV/AMF/VideoToolbox).
 */
export async function detectDlnaVideoEncoder(ffmpegBin: string): Promise<DlnaVideoEncoder> {
  const cached = encoderCache.get(ffmpegBin);
  if (cached) return cached;
  const pending = encoderInFlight.get(ffmpegBin);
  if (pending) return pending;

  const task = (async (): Promise<DlnaVideoEncoder> => {
    let available = "";
    try {
      const { stdout } = await execFileAsync(ffmpegBin, ["-hide_banner", "-encoders"], {
        timeout: 5_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: ffmpegSanitizedEnv(ffmpegBin),
      });
      available = stdout || "";
    } catch {
      encoderCache.set(ffmpegBin, "libx265");
      return "libx265";
    }

    for (const candidate of HARDWARE_ENCODER_PRIORITY) {
      if (!available.includes(candidate)) continue;
      if (await canRunEncoder(ffmpegBin, candidate)) {
        encoderCache.set(ffmpegBin, candidate);
        diagnosticLog("app", `[DLNA] Using hardware video encoder: ${candidate}`);
        return candidate;
      }
    }

    encoderCache.set(ffmpegBin, "libx265");
    diagnosticLog("app", "[DLNA] Using software video encoder: libx265");
    return "libx265";
  })();

  encoderInFlight.set(ffmpegBin, task);
  try {
    return await task;
  } finally {
    encoderInFlight.delete(ffmpegBin);
  }
}

/**
 * Append TV-compatible audio stream arguments (copy when passthrough-safe, else transcode to AC3).
 */
function appendDlnaAudioArgs(args: string[], probe?: DlnaMediaProbe | null): void {
  if (!probe) {
    args.push("-c:a", "copy");
    return;
  }
  if (probe.audioCodec && TV_PASSTHROUGH_AUDIO_CODECS.has(probe.audioCodec)) {
    args.push("-c:a", "copy");
    return;
  }
  const channels = probe.audioChannels >= 6 ? 6 : 2;
  const audioBitrate = channels >= 6 ? "640k" : "384k";
  args.push("-c:a", "ac3", "-ac", String(channels), "-b:a", audioBitrate);
}

const DLNA_FMP4_OUTPUT_ARGS = [
  "-strict", "unofficial",
  "-f", "mp4",
  "-movflags", "frag_keyframe+empty_moov+default_base_moof+delay_moov",
  "pipe:1",
];

/**
 * Build ffmpeg CLI arguments to transcode a high-bitrate video into a TV-friendly fragmented MP4 stream.
 */
export function buildDlnaTranscodeArgs(opts: {
  upstreamUrl: string;
  maxBitrateMbps: number;
  encoder: DlnaVideoEncoder;
  probe: DlnaMediaProbe;
  startSec?: number;
}): string[] {
  assertLoopbackUpstreamUrl(opts.upstreamUrl);
  const maxMbps = Math.max(8, Math.min(200, Math.round(opts.maxBitrateMbps)));
  const targetMbps = Math.max(6, Math.round(maxMbps * 0.8));
  const bufMbps = maxMbps * 2;
  const startSec = opts.startSec && opts.startSec > 0 ? opts.startSec : 0;

  const args: string[] = [
    "-hide_banner",
    "-nostdin",
    "-loglevel", "warning",
    "-protocol_whitelist", "http,tcp,pipe",
    ...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    "-i", opts.upstreamUrl,
    "-map", "0:v:0",
    "-map", "0:a:0?",
    "-sn",
    "-dn",
    "-map_metadata", "-1",
    "-map_chapters", "-1",
  ];

  if (opts.encoder === "hevc_nvenc") {
    args.push(
      "-c:v", "hevc_nvenc",
      "-preset", "p4",
      "-tune", "hq",
      "-rc", "vbr",
      "-b:v", `${targetMbps}M`,
      "-maxrate", `${maxMbps}M`,
      "-bufsize", `${bufMbps}M`,
      "-g", "48",
      ...(opts.probe.is10Bit
        ? ["-profile:v", "main10", "-pix_fmt", "p010le"]
        : ["-profile:v", "main", "-pix_fmt", "yuv420p"]),
    );
  } else if (opts.encoder === "hevc_qsv" || opts.encoder === "hevc_amf" || opts.encoder === "hevc_videotoolbox") {
    args.push(
      "-c:v", opts.encoder,
      "-b:v", `${targetMbps}M`,
      "-maxrate", `${maxMbps}M`,
      "-bufsize", `${bufMbps}M`,
      "-g", "48",
    );
  } else {
    args.push(
      "-c:v", "libx265",
      "-preset", "veryfast",
      "-b:v", `${targetMbps}M`,
      "-maxrate", `${maxMbps}M`,
      "-bufsize", `${bufMbps}M`,
      "-g", "48",
      ...(opts.probe.is10Bit ? ["-pix_fmt", "yuv420p10le"] : ["-pix_fmt", "yuv420p"]),
    );
  }

  appendDlnaAudioArgs(args, opts.probe);

  args.push(...DLNA_FMP4_OUTPUT_ARGS);
  return args;
}

/**
 * Build ffmpeg CLI arguments to remux (stream-copy) a video starting at a specific timepoint.
 */
export function buildDlnaRemuxSeekArgs(opts: {
  upstreamUrl: string;
  startSec: number;
  probe?: DlnaMediaProbe | null;
}): string[] {
  assertLoopbackUpstreamUrl(opts.upstreamUrl);
  const startSec = opts.startSec > 0 ? opts.startSec : 0;
  const args: string[] = [
    "-hide_banner",
    "-nostdin",
    "-loglevel", "warning",
    "-protocol_whitelist", "http,tcp,pipe",
    ...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    "-i", opts.upstreamUrl,
    "-map", "0:v:0",
    "-map", "0:a:0?",
    "-sn",
    "-dn",
    "-map_metadata", "-1",
    "-map_chapters", "-1",
  ];
  if (!opts.probe) {
    args.push("-c", "copy");
  } else {
    args.push("-c:v", "copy");
    appendDlnaAudioArgs(args, opts.probe);
  }
  args.push(...DLNA_FMP4_OUTPUT_ARGS);
  return args;
}
