// FFmpeg and ffprobe argument builders for Web Sharing HLS segments.
import { type LiveVideoEncoder } from "./live-transcode";
import { nvdecInputArgs, nvdecPixelFormat, type VideoHwDecode } from "./nvdec";
import { REMUX_ALLOCATION_ARGS } from "./remux-input";
import { type LiveGpuVideoPlan } from "./gpu-live";
import { hdrProbeArgs } from "./hdr10-metadata";
import { hdrToSdrFilters, SDR_BT709_COLOR_ARGS, type HdrTransfer } from "./hdr-tonemap";
import { type AudioMode, type AudioPlan, FLAC_MAX_CHANNELS } from "./web-share-media-info";

export const PROBE_PREFIX_BYTES = 8 * 1024 * 1024;

/** Constant offset (s) added to all output timestamps so B-frame decode times stay positive. */
export const HLS_TIMESTAMP_OFFSET_SEC = 10;

export const HLS_INPUT_FORMATS = "matroska,webm";
const PROBE_FORMATS = "matroska,webm,mov";

export interface SegmentTranscodeOptions {
  /** `libx264` only for `?video=h264`; every other value is an HEVC encoder. */
  encoder: LiveVideoEncoder | "libx264";
  /** libx264 only: convert this HDR transfer to BT.709 SDR (hdr-tonemap.ts). */
  toneMap?: HdrTransfer;
  maxBitrateMbps: number;
  maxResolution: number;
  scale: boolean;
  is10Bit: boolean;
  colorPrimaries?: string;
  colorTransfer?: string;
  colorSpace?: string;
  colorRange?: string;
  /** Source size; required for VideoToolbox decoding (scale_vt takes no expressions). */
  width?: number;
  height?: number;
  /**
   * Decode with VideoToolbox and keep frames on the media engine (`videotoolbox_vld` + `scale_vt`),
   * the only hardware-decode form the macOS worker sandbox allows. Unlike plain `-hwaccel`, a
   * rejected stream has no software fallback, so only set this for {@link canDecodeWithVideoToolbox}.
   */
  hardwareDecode?: boolean;
  /**
   * Decode with NVDEC on Windows (`-threads:v:0 1 -hwaccel:v:0 cuda`) when encoding with
   * `hevc_nvenc`; ignored for all other encoders.
   */
  hwDecode?: VideoHwDecode;
  /** Windows NVENC: output geometry for the split GPU worker set (buildSegmentArgs ignores it). */
  gpu?: LiveGpuVideoPlan;
}

/** Sources VideoToolbox decodes to 4:2:0 surfaces on every supported Mac; others keep software decoding. */
export function canDecodeWithVideoToolbox(video: { codec?: string; pixelFormat?: string; width?: number; height?: number; colorRange?: string } | undefined): boolean {
  if (!video) return false;
  const { codec, pixelFormat, width, height, colorRange } = video;
  if (!width || !height || width % 2 || height % 2 || width > 4096 || height > 2304) return false;
  // scale_vt takes no in_range/out_range; full-range sources keep the software scaler.
  if (colorRange === "pc") return false;
  return codec === "hevc" ? pixelFormat === "yuv420p" || pixelFormat === "yuv420p10le"
    : codec === "h264" && pixelFormat === "yuv420p";
}

/** Output size of the software `scale=...:force_original_aspect_ratio=decrease:force_divisible_by=2` cap. */
export function cappedVideoSize(width: number, height: number, maxResolution: number): { width: number; height: number } {
  const maxWidth = Math.round((maxResolution * 16) / 9);
  const w = Math.min(width, maxWidth);
  const h = Math.min(height, maxResolution);
  // FFmpeg's ff_scale_adjust_dimensions: av_rescale (round half up) to the nearest multiple of 2,
  // computed from the pre-clamp w/h, then rounded down to even.
  const rescaleEven = (a: number, b: number, c: number) => Math.floor((a * b + c) / (2 * c)) * 2;
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  return { width: even(Math.min(rescaleEven(h, width, height), w)), height: even(Math.min(rescaleEven(w, height, width), h)) };
}

export interface SegmentArgsInput {
  videoCodec: string;
  audio?: HlsAudioOutput;
  transcode?: SegmentTranscodeOptions;
}

/** One audio track in an HLS variant. `channels` is the source count (FLAC keeps up to 8). */
export interface HlsAudioOutput {
  ordinal: number;
  mode: AudioMode;
  aacChannels: number;
  channels?: number;
}

/**
 * Encoder args for an HLS audio variant, shared by the segment worker and the GPU muxer.
 * FLAC keeps every channel and the source bit depth (24-bit TrueHD/DTS-HD MA stays 24-bit);
 * compression level 1 keeps the encode cheap, since bandwidth on a LAN matters less than CPU.
 */
export function hlsAudioCodecArgs(audio: HlsAudioOutput): string[] {
  if (audio.mode === "copy") return ["-c:a", "copy"];
  if (audio.mode === "flac") {
    const tooMany = typeof audio.channels === "number" && audio.channels > FLAC_MAX_CHANNELS;
    return ["-c:a", "flac", "-compression_level", "1", ...(tooMany ? ["-ac", String(FLAC_MAX_CHANNELS)] : [])];
  }
  const ch = audio.aacChannels >= 6 ? 6 : 2;
  return ["-c:a", "aac", "-ac", String(ch), "-b:a", ch === 6 ? "384k" : "192k"];
}

const FMP4_FLAGS = "frag_keyframe+empty_moov+default_base_moof+frag_discont+delay_moov+write_colr+skip_trailer";

export function buildSegmentArgs(input: SegmentArgsInput): string[] {
  const tc = input.transcode;
  // VideoToolbox decode keeps 4K HEVC off the CPU (and out of the worker CPU-rate throttle).
  // launchRemuxTool grants the decoder service only for this exact `-hwaccel:v:N` + `scale_vt=W:H` form.
  const hwDecode = tc?.encoder === "hevc_videotoolbox" && tc.hardwareDecode === true && tc.width && tc.height
    ? (tc.scale && tc.maxResolution > 0 ? cappedVideoSize(tc.width, tc.height, tc.maxResolution) : { width: tc.width, height: tc.height })
    : undefined;
  const nvdec = usesNvdec(tc);
  const args = [
    "-hide_banner", "-nostdin", "-loglevel", "error",
    ...REMUX_ALLOCATION_ARGS,
    "-protocol_whitelist", "pipe",
    "-format_whitelist", HLS_INPUT_FORMATS,
    "-f", "matroska",
    ...(hwDecode ? ["-hwaccel:v:0", "videotoolbox", "-hwaccel_output_format:v:0", "videotoolbox_vld"]
      : nvdec ? nvdecInputArgs(0)
      : []),
    "-i", "pipe:0",
    "-map", "0:v:0",
  ];
  if (input.audio) args.push("-map", `0:a:${input.audio.ordinal}`);
  if (tc) {
    const h264 = tc.encoder === "libx264";
    if (h264 && tc.toneMap) {
      args.push("-vf", hdrToSdrFilters({
        transfer: tc.toneMap,
        colorRange: tc.colorRange,
        maxResolution: tc.scale ? tc.maxResolution : 0,
      }).join(","));
    } else if (hwDecode) {
      // Frames stay as VideoToolbox surfaces (10-bit sources stay P010), so no -pix_fmt below.
      args.push("-vf", `scale_vt=${hwDecode.width}:${hwDecode.height}`);
    } else if (tc.scale && tc.maxResolution > 0) {
      const maxWidth = Math.round((tc.maxResolution * 16) / 9);
      const rangeOpt = tc.colorRange === "pc" || tc.colorRange === "tv" ? `:in_range=${tc.colorRange}:out_range=${tc.colorRange}` : "";
      args.push(
        "-vf",
        `scale=w='min(iw,${maxWidth})':h='min(ih,${tc.maxResolution})':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear${rangeOpt}`,
      );
    }
    const colorOpts: Array<[string, string | undefined]> = [
      ["-color_primaries", tc.colorPrimaries],
      ["-color_trc", tc.colorTransfer],
      ["-colorspace", tc.colorSpace],
      ["-color_range", tc.colorRange],
    ];
    if (h264 && tc.toneMap) args.push(...SDR_BT709_COLOR_ARGS);
    else {
      for (const [opt, val] of colorOpts) {
        if (val && val !== "unknown" && val !== "unspecified") args.push(opt, val);
      }
    }
    const rateArgs = hlsRateArgs(tc);
    if (h264) {
      // High profile 8-bit 4:2:0 is what every browser decodes (Hi10P is not), so 10-bit sources
      // are reduced to 8 bits here; tone-mapped output is already yuv420p.
      args.push(
        "-c:v", "libx264",
        "-preset", "veryfast",
        ...rateArgs,
        "-g", "48",
        "-profile:v", "high",
        "-pix_fmt", "yuv420p",
      );
    } else if (tc.encoder === "hevc_nvenc") {
      args.push(
        "-c:v", "hevc_nvenc",
        "-preset", "p4",
        "-tune", "hq",
        "-rc", "vbr",
        ...rateArgs,
        "-g", "48",
        ...(tc.is10Bit
          ? ["-profile:v", "main10", "-pix_fmt", "p010le"]
          // NVDEC frames arrive as nv12, which NVENC takes natively (no 4K CPU conversion).
          : ["-profile:v", "main", "-pix_fmt", nvdec ? nvdecPixelFormat(false) : "yuv420p"]),
      );
    } else if (tc.encoder === "hevc_videotoolbox") {
      args.push(
        "-c:v", "hevc_videotoolbox",
        ...rateArgs,
        "-g", "48",
        "-realtime", "1",
        ...(tc.is10Bit ? ["-profile:v", "main10"] : ["-profile:v", "main"]),
        ...(hwDecode ? [] : ["-pix_fmt", tc.is10Bit ? "p010le" : "yuv420p"]),
      );
    } else if (tc.encoder === "hevc_qsv" || tc.encoder === "hevc_amf") {
      args.push("-c:v", tc.encoder, ...rateArgs, "-g", "48");
    } else {
      args.push(
        "-c:v", "libx265",
        "-preset", "veryfast",
        ...rateArgs,
        "-g", "48",
        ...(tc.is10Bit ? ["-pix_fmt", "yuv420p10le"] : ["-pix_fmt", "yuv420p"]),
      );
    }
    // hvc1 (parameter sets in the sample entry) is what Safari requires for HEVC in MP4.
    args.push("-tag:v", h264 ? "avc1" : "hvc1");
  } else {
    args.push("-c:v", "copy");
    // hvc1 (parameter sets in the sample entry) is what Safari requires for HEVC in MP4.
    if (input.videoCodec === "hevc") args.push("-tag:v", "hvc1");
  }
  if (input.audio) args.push(...hlsAudioCodecArgs(input.audio));
  args.push(
    "-sn", "-dn",
    "-map_metadata", "-1",
    "-map_chapters", "-1",
    "-copyts",
    ...hlsFmp4OutputArgs(),
  );
  return args;
}

export function buildProbeArgs(): string[] {
  return [
    "-v", "error", ...REMUX_ALLOCATION_ARGS,
    "-protocol_whitelist", "pipe",
    "-max_streams", "128",
    "-format_whitelist", PROBE_FORMATS,
    "-probesize", String(PROBE_PREFIX_BYTES),
    "-analyzeduration", "3000000",
    "-show_streams", "-show_format",
    // Windows: HDR10 mastering metadata of the first frames, which GPU transcodes pass to NVENC explicitly.
    ...hdrProbeArgs(),
    "-of", "json",
    "-i", "pipe:0",
  ];
}

export function audioCodecString(track: AudioPlan, mode: AudioMode, profile?: string): string {
  if (mode === "aac") return "mp4a.40.2";
  // The MP4 sample entry name, as Apple's HLS spec and hls.js expect for FLAC.
  if (mode === "flac") return "fLaC";
  const c = track.codec;
  if (/^E-AC-3/.test(c)) return "ec-3";
  if (/^AC-3/.test(c)) return "ac-3";
  if (/he-aacv2/i.test(profile || "")) return "mp4a.40.29";
  if (/he-aac/i.test(profile || "")) return "mp4a.40.5";
  return "mp4a.40.2";
}

/** Matches buildSegmentArgs: NVDEC input args are added only for `hevc_nvenc` + `hwDecode: "nvdec"`. */
export function usesNvdec(tc: SegmentTranscodeOptions | undefined): boolean {
  return tc?.encoder === "hevc_nvenc" && tc.hwDecode === "nvdec";
}

/** Rate control shared by the single-process and GPU segment transcodes. */
export function hlsRateArgs(tc: SegmentTranscodeOptions): string[] {
  const maxMbps = tc.maxBitrateMbps > 0 ? Math.max(4, Math.min(200, Math.round(tc.maxBitrateMbps))) : 0;
  const targetMbps = maxMbps > 0 ? Math.max(3, Math.round(maxMbps * 0.8)) : 0;
  return maxMbps > 0
    ? ["-b:v", `${targetMbps}M`, "-maxrate", `${maxMbps}M`, "-bufsize", `${maxMbps * 2}M`]
    : tc.encoder === "hevc_videotoolbox"
      ? ["-q:v", "65"]
      : tc.encoder === "hevc_nvenc"
        ? ["-cq", "23", "-b:v", "0"]
        : ["-crf", "23"];
}

/** fMP4 output options shared by the single-process segment worker and the GPU strict muxer. */
export function hlsFmp4OutputArgs(): string[] {
  return [
    "-avoid_negative_ts", "disabled",
    "-output_ts_offset", String(HLS_TIMESTAMP_OFFSET_SEC),
    "-video_track_timescale", "90000",
    "-use_editlist", "0",
    "-movflags", FMP4_FLAGS,
    // ~1 s fragments even with long GOPs, so the first bytes of a segment leave quickly
    // (hls.js gives up on a segment after 10 s without a first byte).
    "-frag_duration", "1000000",
    "-f", "mp4",
    "pipe:1",
  ];
}
