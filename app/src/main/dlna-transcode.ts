import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { diagnosticLog } from "./diagnostic-log";
import { canEncodeRawNvenc } from "./gpu-encode";
import { hdr10MetadataFromProbe, hdrProbeArgs, type Hdr10Metadata } from "./hdr10-metadata";
import { runFfprobe } from "./media";
import { nvdecInputArgs, nvdecPixelFormat, type VideoHwDecode } from "./nvdec";
import { launchRemuxTool, REMUX_FORMATS } from "./remux-input";
import { isLoopbackHttpUrl } from "./sandbox";
import { subtitleBurnInFilterGraph } from "./subtitle-burn";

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
  /** FFprobe `pix_fmt` of the video stream (lower case), when known. */
  pixelFormat?: string;
  is10Bit: boolean;
  width: number;
  height: number;
  isHdr: boolean;
  hasDynamicHdr: boolean;
  hasDolbyVision?: boolean;
  /** Dolby Vision profile from the stream's DOVI configuration record (5, 7, 8, ...). */
  dolbyVisionProfile?: number;
  /** dv_bl_signal_compatibility_id: 0 = none (profile 5), 1/6 = HDR10, 2 = SDR, 4 = HLG. */
  dolbyVisionBaseCompatibility?: number;
  colorPrimaries?: string;
  colorTransfer?: string;
  colorSpace?: string;
  colorRange?: string;
  /** Average frame rate (fps) and its exact FFmpeg rational, when known. */
  frameRate?: number;
  frameRateRational?: string;
  /** Sample aspect ratio (1 = square pixels), when known. */
  sampleAspectRatio?: number;
  /** HDR10 mastering display / content light level from the first video frame. */
  hdr10?: Hdr10Metadata;
  audioCodec: string;
  audioChannels: number;
  /** Subtitle streams in file order (FFmpeg `0:s:N`). */
  subtitles?: DlnaSubtitleStream[];
}

export interface DlnaSubtitleStream {
  ordinal: number;
  codec: string;
  forced: boolean;
  default: boolean;
  language?: string;
  /** Canvas of an image subtitle (PGS/VobSub), when FFprobe reports it. */
  width?: number;
  height?: number;
}

/** Bitmap subtitle codecs that can only reach a TV burned into the picture, with their decoder. */
export const DLNA_IMAGE_SUBTITLE_DECODERS: Readonly<Record<string, string>> = {
  hdmv_pgs_subtitle: "pgssub",
  dvd_subtitle: "dvdsub",
  dvb_subtitle: "dvbsub",
};

/**
 * The image subtitle to burn into a TV stream, or undefined. TVs cannot show PGS/VobSub over DLNA,
 * so when the TV gets no text subtitle (CaptionInfo.sec), the one image track the muxer marked to
 * show (forced first, then default) is drawn into the video.
 */
export function chooseDlnaBurnInSubtitle(probe: DlnaMediaProbe, hasTextCaption: boolean): DlnaSubtitleStream | undefined {
  if (hasTextCaption) return undefined;
  const image = (probe.subtitles ?? []).filter((s) => DLNA_IMAGE_SUBTITLE_DECODERS[s.codec]);
  return image.find((s) => s.forced) ?? image.find((s) => s.default);
}

const burnInSupport = new Map<string, Promise<Set<string>>>();

/**
 * Image subtitle codecs the bundled FFmpeg can burn in (it needs the codec's decoder and the
 * overlay filter). Builds before the subtitle decoders were added report an empty set.
 */
export function dlnaBurnInCodecs(ffmpegBin: string): Promise<Set<string>> {
  let pending = burnInSupport.get(ffmpegBin);
  if (!pending) {
    pending = (async () => {
      try {
        const [decoders, filters] = await Promise.all([
          runEncoderCheck(ffmpegBin, ["-hide_banner", "-decoders"], 5_000),
          runEncoderCheck(ffmpegBin, ["-hide_banner", "-filters"], 5_000),
        ]);
        if (!/^\s*\S+\s+overlay\s/m.test(filters)) return new Set<string>();
        return new Set(Object.entries(DLNA_IMAGE_SUBTITLE_DECODERS)
          .filter(([, decoder]) => new RegExp(`^\\s*S\\S*\\s+${decoder}\\s`, "m").test(decoders))
          .map(([codec]) => codec));
      } catch {
        return new Set<string>();
      }
    })();
    burnInSupport.set(ffmpegBin, pending);
  }
  return pending;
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

export function shouldScaleDlnaVideo(probe: DlnaMediaProbe, maxResolution: number): boolean {
  const maxWidth = Math.round(maxResolution * 16 / 9);
  return maxResolution > 0 && (probe.width > maxWidth || probe.height > maxResolution);
}

/**
 * Why a video that exceeds the TV limits must still be sent untouched, or null when it can be
 * re-encoded. Dolby Vision profiles 7 and 8 and HDR10+ carry an HDR10/HLG/SDR base layer that
 * re-encodes to plain static HDR; profile 5 has no such base layer and would come out discolored.
 */
export function dlnaPassthroughReason(probe: DlnaMediaProbe): string | null {
  if (!probe.hasDolbyVision) return null;
  if (probe.dolbyVisionProfile === undefined) return "Dolby Vision with an unreadable profile";
  if (probe.dolbyVisionProfile === 5 || probe.dolbyVisionBaseCompatibility === 0) {
    return `Dolby Vision profile ${probe.dolbyVisionProfile} has no HDR10 base layer`;
  }
  return null;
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
    // On Windows the first video frames' side data carries HDR10 mastering metadata, which a GPU transcode
    // (raw frames between sandboxes) has to pass to NVENC explicitly.
    const stdout = await runFfprobe(ffprobeBin, upstreamUrl, timeoutMs, opts?.filename || upstreamUrl, hdrProbeArgs());
    if (!stdout) return null;
    const parsed = JSON.parse(stdout || "{}") as {
      format?: { duration?: string; bit_rate?: string; size?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        pix_fmt?: string;
        width?: number;
        height?: number;
        color_primaries?: string;
        color_transfer?: string;
        color_space?: string;
        color_range?: string;
        side_data_list?: Array<{ side_data_type?: string; dv_profile?: number; dv_bl_signal_compatibility_id?: number }>;
        bits_per_raw_sample?: string;
        avg_frame_rate?: string;
        r_frame_rate?: string;
        sample_aspect_ratio?: string;
        bit_rate?: string;
        channels?: number;
        tags?: Record<string, string>;
        disposition?: Record<string, number>;
      }>;
      frames?: unknown[];
    };

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams.find((s) => s.codec_type === "video");
    if (!video) return null;
    const audio = streams.find((s) => s.codec_type === "audio");
    const subtitles: DlnaSubtitleStream[] = streams
      .filter((s) => s.codec_type === "subtitle")
      .slice(0, 128)
      .map((s, ordinal) => {
        const lang = String(s.tags?.language || "").toLowerCase();
        return {
          ordinal,
          codec: String(s.codec_name || "").toLowerCase(),
          forced: s.disposition?.forced === 1,
          default: s.disposition?.default === 1,
          ...(/^[a-z]{2,3}$/.test(lang) && lang !== "und" ? { language: lang } : {}),
          ...(Number(s.width) > 0 && Number(s.height) > 0 ? { width: Number(s.width), height: Number(s.height) } : {}),
        };
      });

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
    const isHdr = video.color_transfer === "smpte2084" || video.color_transfer === "arib-std-b67";
    const hasDynamicHdr = video.side_data_list?.some((data) =>
      /dovi|dolby vision|hdr10\+|dynamic hdr|2094/i.test(data.side_data_type ?? ""),
    ) ?? false;
    const doviRecord = video.side_data_list?.find((data) =>
      /dovi|dolby vision/i.test(data.side_data_type ?? ""),
    );
    const finiteNumber = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const is10Bit =
      isHdr ||
      pixFmt.includes("10") ||
      pixFmt.includes("p010") ||
      String(video.bits_per_raw_sample || "") === "10";

    const rational = [video.avg_frame_rate, video.r_frame_rate]
      .map((raw) => String(raw || ""))
      .find((raw) => {
        const match = /^(\d{1,6})\/(\d{1,6})$/.exec(raw);
        return Boolean(match && Number(match[1]) > 0 && Number(match[2]) > 0 && Number(match[1]) / Number(match[2]) <= 240);
      });
    const [rateNum, rateDen] = rational ? rational.split("/").map(Number) : [0, 1];
    const sar = /^(\d{1,6}):(\d{1,6})$/.exec(String(video.sample_aspect_ratio || ""));
    const hdr10 = isHdr ? hdr10MetadataFromProbe(video.side_data_list, parsed.frames) : undefined;

    return {
      durationSec,
      bitrateMbps: bitrateBps > 0 ? bitrateBps / 1_000_000 : 0,
      videoCodec: String(video.codec_name || "").toLowerCase(),
      pixelFormat: pixFmt || undefined,
      is10Bit,
      isHdr,
      hasDynamicHdr,
      hasDolbyVision: Boolean(doviRecord),
      dolbyVisionProfile: finiteNumber(doviRecord?.dv_profile),
      dolbyVisionBaseCompatibility: finiteNumber(doviRecord?.dv_bl_signal_compatibility_id),
      width: Number(video.width) || 0,
      height: Number(video.height) || 0,
      colorPrimaries: video.color_primaries,
      colorTransfer: video.color_transfer,
      colorSpace: video.color_space,
      colorRange: video.color_range,
      ...(rational ? { frameRate: rateNum / rateDen, frameRateRational: rational } : {}),
      // FFmpeg reports 0:1 for "unknown", which is square pixels.
      ...(sar && Number(sar[1]) > 0 && Number(sar[2]) > 0 ? { sampleAspectRatio: Number(sar[1]) / Number(sar[2]) } : {}),
      ...(hdr10 ? { hdr10 } : {}),
      audioCodec: String(audio?.codec_name || "").toLowerCase(),
      audioChannels: Number(audio?.channels) || 2,
      ...(subtitles.length ? { subtitles } : {}),
    };
  } catch (err) {
    diagnosticLog("app", `[DLNA] ffprobe failed for ${upstreamUrl}: ${(err as Error).message}`);
    return null;
  }
}

async function runEncoderCheck(ffmpegBin: string, args: string[], timeout: number): Promise<string> {
  const launch = launchRemuxTool(ffmpegBin, args);
  try {
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: launch.env,
    });
    return stdout;
  } finally {
    launch.cleanup();
  }
}

async function canRunEncoder(ffmpegBin: string, encoder: DlnaVideoEncoder, tenBit = false): Promise<boolean> {
  // The strict worker cannot load the NVIDIA driver. On Windows NVENC only ever runs in the raw-frame
  // `--encode-raw` worker (see gpu-live.ts), so probe it there with generated pixels.
  if (encoder === "hevc_nvenc" && process.platform === "win32") return canEncodeRawNvenc(ffmpegBin, tenBit);
  const bytesPerSample = tenBit ? 2 : 1;
  const launch = launchRemuxTool(ffmpegBin, [
    "-hide_banner",
    "-nostdin",
    "-loglevel", "error",
    "-protocol_whitelist", "pipe",
    "-format_whitelist", "rawvideo",
    "-f", "rawvideo",
    "-pixel_format", tenBit ? "p010le" : "nv12",
    "-video_size", "256x256",
    "-framerate", "24",
    "-i", "pipe:0",
    "-frames:v", "1",
    "-c:v", encoder,
    ...(tenBit ? ["-profile:v", "main10", "-pix_fmt", "p010le"] : []),
    "-f", "null",
    "pipe:1",
  ]);
  try {
    const proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      env: launch.env,
      signal: AbortSignal.timeout(6_000),
      killSignal: "SIGKILL",
    });
    let failed = false;
    proc.on("error", () => { failed = true; });
    proc.stdin.on("error", () => {});
    const exit = new Promise<number | null>((resolve) => proc.once("close", resolve));
    proc.stdin.end(Buffer.alloc(256 * 256 * 1.5 * bytesPerSample));
    return (await exit) === 0 && !failed;
  } catch {
    return false;
  } finally {
    launch.cleanup();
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
      available = await runEncoderCheck(ffmpegBin, ["-hide_banner", "-encoders"], 5_000);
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

const hdrEncoderCache = new Map<string, Promise<DlnaVideoEncoder>>();

/**
 * Pick the encoder for a DLNA transcode. HDR (10-bit) sources use the hardware encoder only when it
 * can encode Main10; otherwise they fall back to libx265, as does a transcode without a bitrate cap
 * on encoders that have no constant-quality mode here.
 */
export async function selectDlnaTranscodeEncoder(
  ffmpegBin: string,
  probe: DlnaMediaProbe,
  maxBitrateMbps: number,
): Promise<DlnaVideoEncoder> {
  const encoder = await detectDlnaVideoEncoder(ffmpegBin);
  // Without a bitrate cap only encoders with a constant-quality mode here stay in hardware
  // (VideoToolbox `-q:v`, and Windows NVENC `-cq` in the split GPU workers).
  if (maxBitrateMbps <= 0 && encoder !== "hevc_videotoolbox" && !(encoder === "hevc_nvenc" && process.platform === "win32")) return "libx265";
  if (!probe.is10Bit) return encoder;
  if (encoder !== "hevc_videotoolbox" && encoder !== "hevc_nvenc") return "libx265";
  const key = `${ffmpegBin}\0${encoder}`;
  let pending = hdrEncoderCache.get(key);
  if (!pending) {
    pending = canRunEncoder(ffmpegBin, encoder, true).then((ok) => {
      diagnosticLog("app", ok
        ? `[DLNA] Using hardware 10-bit encoder for HDR: ${encoder}`
        : `[DLNA] ${encoder} cannot encode 10-bit; HDR uses libx265`);
      return ok ? encoder : "libx265";
    });
    hdrEncoderCache.set(key, pending);
  }
  return pending;
}

/**
 * Append TV-compatible audio stream arguments (copy when passthrough-safe, else transcode to AC3).
 */
function appendDlnaAudioArgs(args: string[], probe?: DlnaMediaProbe | null): void {
  args.push(...dlnaAudioCodecArgs(probe));
}

/**
 * True when a known audio codec cannot play on TVs (DTS, TrueHD, FLAC, Opus, PCM and similar), so the
 * original file would play silently and the audio has to be converted to AC3. An unknown codec (empty)
 * or a file without audio returns false.
 */
export function dlnaAudioNeedsConversion(audioCodec: string | null | undefined): boolean {
  const codec = String(audioCodec || "").trim().toLowerCase();
  return Boolean(codec) && !TV_PASSTHROUGH_AUDIO_CODECS.has(codec);
}

/** TV-compatible audio codec options: copy when passthrough-safe, else AC3 (5.1 at 640k or stereo). */
export function dlnaAudioCodecArgs(probe?: DlnaMediaProbe | null): string[] {
  if (!probe || (probe.audioCodec && TV_PASSTHROUGH_AUDIO_CODECS.has(probe.audioCodec))) return ["-c:a", "copy"];
  const channels = probe.audioChannels >= 6 ? 6 : 2;
  return ["-c:a", "ac3", "-ac", String(channels), "-b:a", channels >= 6 ? "640k" : "384k"];
}

/** Video rate control for a DLNA transcode (bitrate cap, or constant quality without one). */
export function dlnaRateArgs(maxBitrateMbps: number, encoder: DlnaVideoEncoder, networkOnly = false, pacedCeiling = false): string[] {
  const maxMbps = Math.max(8, Math.min(200, Math.round(maxBitrateMbps)));
  const targetMbps = Math.max(6, Math.round(maxMbps * 0.8));
  if (networkOnly && encoder === "hevc_videotoolbox" && maxBitrateMbps > 0) return ["-b:v", `${targetMbps}M`];
  // When the HTTP response is paced at maxMbps, reserve ~10% of the wire ceiling for audio,
  // MPEG-TS mux overhead, and timer headroom so sustained high-complexity scenes never outrun the pacer.
  const peakMbps = pacedCeiling ? Math.max(targetMbps, Math.floor(maxMbps * 0.9)) : maxMbps;
  return maxBitrateMbps > 0
    ? ["-b:v", `${targetMbps}M`, "-maxrate", `${peakMbps}M`, "-bufsize", `${peakMbps * 2}M`]
    : encoder === "hevc_videotoolbox"
      ? ["-q:v", "65"]
      : encoder === "hevc_nvenc" ? ["-cq", "23", "-b:v", "0"] : ["-crf", "23"];
}

export type DlnaHwDecode = VideoHwDecode | "videotoolbox";

/**
 * Sources VideoToolbox decodes to 4:2:0 surfaces on every supported Mac; others keep software decoding.
 * Full-range and unsupported surfaces stay on the software path.
 */
export function canDecodeDlnaWithVideoToolbox(probe: DlnaMediaProbe): boolean {
  const { videoCodec, pixelFormat, width, height, colorRange } = probe;
  if (!width || !height || width % 2 || height % 2 || width > 4096 || height > 2304) return false;
  if (colorRange === "pc") return false;
  return videoCodec === "hevc"
    ? pixelFormat === "yuv420p" || pixelFormat === "yuv420p10le"
    : videoCodec === "h264" && pixelFormat === "yuv420p";
}

/** Output size matching software `scale=...:force_original_aspect_ratio=decrease:force_divisible_by=2`. */
export function cappedDlnaVideoSize(width: number, height: number, maxResolution: number): { width: number; height: number } {
  const maxWidth = Math.round((maxResolution * 16) / 9);
  const w = Math.min(width, maxWidth);
  const h = Math.min(height, maxResolution);
  const rescaleEven = (a: number, b: number, c: number) => Math.floor((a * b + c) / (2 * c)) * 2;
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  return {
    width: even(Math.min(rescaleEven(h, width, height), w)),
    height: even(Math.min(rescaleEven(w, height, width), h)),
  };
}

/**
 * Live MPEG-TS output. Unlike fragmented MP4 (TVs misread the first ~2 s moof as the whole movie)
 * or chunked Matroska (Samsung TVs reject non-seekable MKVs without Content-Length), MPEG-TS is
 * designed for live chunked HTTP streaming (`DLNA.ORG_OP=10`), uses DIDL-Lite's `duration` for
 * the timeline, and natively carries HEVC 10-bit HDR10 + AC3/EAC3/AAC.
 */
function dlnaMpegTsOutputArgs(outputTsOffsetSec = 0): string[] {
  return [
    ...(Number.isFinite(outputTsOffsetSec) && outputTsOffsetSec > 0
      ? ["-output_ts_offset", outputTsOffsetSec.toFixed(3)]
      : []),
    "-f", "mpegts",
    "pipe:1",
  ];
}

function dlnaPipeInputArgs(startSec: number, inputOptions: string[] = [], videoMap = "0:v:0", audioOrdinal = 0): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel", "warning",
    "-protocol_whitelist", "pipe",
    "-format_whitelist", REMUX_FORMATS,
    ...inputOptions,
    "-i", "pipe:0",
    // The broker streams from byte zero. Output seeking discards the prefix
    // sequentially and stream copy starts video at the next keyframe.
    ...(Number.isFinite(startSec) && startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    "-map", videoMap,
    "-map", `0:a:${audioOrdinal}?`,
    "-sn",
    "-dn",
    "-map_metadata", "-1",
    "-map_chapters", "-1",
  ];
}

/**
 * Build ffmpeg CLI arguments to transcode a high-bitrate video into a TV-friendly live MPEG-TS stream.
 */
export function buildDlnaTranscodeArgs(opts: {
  /** Use only the average VideoToolbox target when the Samsung live response is paced. */
  networkOnly?: boolean;
  maxBitrateMbps: number;
  maxResolution?: number;
  encoder: DlnaVideoEncoder;
  probe: DlnaMediaProbe;
  audioOrdinal?: number;
  startSec?: number;
  /** Output MPEG-TS timestamp offset in seconds (defaults to startSec so TV clocks match seeks). */
  outputTsOffsetSec?: number;
  /** "nvdec" (Windows + hevc_nvenc) or "videotoolbox" (macOS + hevc_videotoolbox) decodes on the GPU. */
  hwDecode?: DlnaHwDecode;
  /** Image subtitle drawn into the picture (chooseDlnaBurnInSubtitle). Forces CPU decoding. */
  burnSubtitle?: DlnaSubtitleStream;
}): string[] {
  const rateArgs = opts.encoder === "hevc_nvenc" && opts.maxBitrateMbps <= 0
    ? ["-crf", "23"]
    : dlnaRateArgs(opts.maxBitrateMbps, opts.encoder, opts.networkOnly);
  const maxResolution = opts.maxResolution ?? 0;
  const scaling = shouldScaleDlnaVideo(opts.probe, maxResolution);
  // VideoToolbox decode keeps 4K HEVC off the CPU (and out of the worker CPU-rate throttle).
  const burn = opts.burnSubtitle && opts.probe.width > 0 && opts.probe.height > 0 ? opts.burnSubtitle : undefined;
  // Subtitle overlay needs frames in memory, so GPU-surface decoding is off while burning in.
  const vtDecode = !burn
    && opts.hwDecode === "videotoolbox"
    && opts.encoder === "hevc_videotoolbox"
    && opts.probe.width > 0
    && opts.probe.height > 0
    ? (scaling ? cappedDlnaVideoSize(opts.probe.width, opts.probe.height, maxResolution) : { width: opts.probe.width, height: opts.probe.height })
    : undefined;
  const nvdec = !burn && opts.hwDecode === "nvdec" && opts.encoder === "hevc_nvenc";
  // For a source-size overlay, ask FFmpeg to copy decoded surfaces into CPU-readable
  // frames. Only the subtitle filter needs software frames. Keep plain playback zero-copy.
  const copyBack = burn && !scaling && opts.hwDecode === "videotoolbox" &&
    opts.encoder === "hevc_videotoolbox" && canDecodeDlnaWithVideoToolbox(opts.probe);
  const inputOptions = vtDecode || copyBack
    ? ["-hwaccel:v:0", "videotoolbox", "-hwaccel_output_format:v:0",
        vtDecode ? "videotoolbox_vld" : opts.probe.is10Bit ? "p010le" : "nv12"]
    : nvdec ? nvdecInputArgs(0)
    : [];
  const args = dlnaPipeInputArgs(opts.startSec ?? 0, inputOptions, burn ? "[lumexv]" : "0:v:0", opts.audioOrdinal);

  let scaleFilter: string | undefined;
  if (scaling && !vtDecode) {
    const maxWidth = Math.round(maxResolution * 16 / 9);
    const range = opts.probe.colorRange;
    const rangeOptions = range === "pc" || range === "tv" ? `:in_range=${range}:out_range=${range}` : "";
    scaleFilter = `scale=w='min(iw,${maxWidth})':h='min(ih,${maxResolution})':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos${rangeOptions}`;
  }
  if (burn) {
    args.push("-filter_complex", subtitleBurnInFilterGraph({ subtitleOrdinal: burn.ordinal, width: opts.probe.width, height: opts.probe.height, after: scaleFilter }));
  } else if (vtDecode) {
    // Frames stay as VideoToolbox surfaces (10-bit sources stay P010), so no -pix_fmt below.
    args.push("-vf", `scale_vt=${vtDecode.width}:${vtDecode.height}`);
  } else if (scaleFilter) {
    args.push("-vf", scaleFilter);
  }
  const colorOptions = [
    ["-color_primaries", opts.probe.colorPrimaries],
    ["-color_trc", opts.probe.colorTransfer],
    ["-colorspace", opts.probe.colorSpace],
    ["-color_range", opts.probe.colorRange],
  ] as const;
  for (const [option, value] of colorOptions) {
    if (value && value !== "unknown" && value !== "unspecified") args.push(option, value);
  }

  if (opts.encoder === "hevc_nvenc") {
    args.push(
      "-c:v", "hevc_nvenc",
      "-preset", "p4",
      "-tune", "hq",
      "-rc", "vbr",
      ...rateArgs,
      "-g", "48",
      ...(opts.probe.is10Bit
        ? ["-profile:v", "main10", "-pix_fmt", "p010le"]
        // NVDEC frames arrive as nv12, which NVENC takes natively (no 4K CPU conversion).
        : ["-profile:v", "main", "-pix_fmt", nvdec ? nvdecPixelFormat(false) : "yuv420p"]),
    );
  } else if (opts.encoder === "hevc_videotoolbox") {
    args.push(
      "-c:v", "hevc_videotoolbox",
      ...rateArgs,
      "-g", "48",
      "-realtime", "1",
      ...(opts.probe.is10Bit ? ["-profile:v", "main10"] : ["-profile:v", "main"]),
      ...(vtDecode ? [] : ["-pix_fmt", opts.probe.is10Bit ? "p010le" : "yuv420p"]),
    );
  } else if (opts.encoder === "hevc_qsv" || opts.encoder === "hevc_amf") {
    args.push(
      "-c:v", opts.encoder,
      ...rateArgs,
      "-g", "48",
    );
  } else {
    args.push(
      "-c:v", "libx265",
      "-preset", "veryfast",
      ...rateArgs,
      "-g", "48",
      // A re-encoded base layer no longer matches the source RPU; send plain HDR10 instead.
      "-dolbyvision", "0",
      ...(opts.probe.is10Bit ? ["-pix_fmt", "yuv420p10le"] : ["-pix_fmt", "yuv420p"]),
    );
  }

  appendDlnaAudioArgs(args, opts.probe);

  args.push(...dlnaMpegTsOutputArgs(opts.outputTsOffsetSec ?? opts.startSec ?? 0));
  return args;
}

/**
 * Build ffmpeg CLI arguments to remux (stream-copy) a video starting at a specific timepoint.
 */
export function buildDlnaRemuxSeekArgs(opts: {
  startSec: number;
  outputTsOffsetSec?: number;
  probe?: DlnaMediaProbe | null;
  audioOrdinal?: number;
}): string[] {
  const args = dlnaPipeInputArgs(opts.startSec, [], "0:v:0", opts.audioOrdinal);
  if (!opts.probe) {
    args.push("-c", "copy");
  } else {
    args.push("-c:v", "copy");
    appendDlnaAudioArgs(args, opts.probe);
  }
  args.push(...dlnaMpegTsOutputArgs(opts.outputTsOffsetSec ?? opts.startSec));
  return args;
}
