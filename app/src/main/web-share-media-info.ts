/**
 * Web Sharing pass 2: decide how a movie reaches a browser and describe it for the Playback
 * information panel. Pure functions over ffprobe JSON or the library's cached MediaMeta; no I/O.
 *
 * Delivery:
 *  - "original": MP4/M4V with H.264/HEVC/AV1, served as byte ranges (/media) to app clients only.
 *    Browser pages refuse it, so an untrusted container never reaches a browser.
 *  - "hls": Matroska with H.264/HEVC/AV1, repackaged (video copied) into fMP4 HLS segments.
 *  - not playable: other video codecs or containers (transcoding is out of scope).
 * HDR and Dolby Vision are read from the stream's color fields and side data, never guessed.
 */
import { hdr10MetadataFromProbe, type Hdr10Metadata } from "./hdr10-metadata";
import path from "node:path";
import { MAX_AUDIO_CHANNELS, MAX_VIDEO_FPS, MAX_VIDEO_HEIGHT, MAX_VIDEO_WIDTH } from "./remux-input";
import type {
  WebShareAudioTrack,
  WebShareDelivery,
  WebSharePlaybackInfo,
  WebShareSubtitleTrack,
} from "../shared/web-share-protocol";

// ---------- ffprobe JSON shape (only what we read) ----------

export interface ProbeSideData {
  side_data_type?: string;
  dv_profile?: number;
  dv_level?: number;
  dv_bl_signal_compatibility_id?: number;
  bl_present_flag?: number;
  el_present_flag?: number;
  rpu_present_flag?: number;
}

export interface ProbeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  level?: number;
  width?: number;
  height?: number;
  pix_fmt?: string;
  bits_per_raw_sample?: string | number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string | number;
  bit_rate?: string | number;
  disposition?: { default?: number; forced?: number; attached_pic?: number; hearing_impaired?: number; comment?: number };
  tags?: Record<string, string>;
  side_data_list?: ProbeSideData[];
}

export interface ProbeOutput {
  streams?: ProbeStream[];
  /** First frames (FIRST_FRAME_HDR_PROBE_ARGS): HDR10 side data of the first video frame. */
  frames?: unknown[];
  format?: { format_name?: string; duration?: string | number; bit_rate?: string | number; size?: string | number };
}

// ---------- codec tables ----------

/** Video codecs a mainstream browser can decode from fMP4/MP4 (HEVC: Safari, Edge/Chrome with hardware). */
export const WEB_VIDEO_CODECS = new Set(["h264", "hevc", "av1"]);
/** Audio that is copied into fMP4 unchanged. AC-3/E-AC-3 also get an AAC fallback variant. */
export const COPY_AUDIO_CODECS = new Set(["aac", "ac3", "eac3"]);
/** Audio the browser cannot be expected to decode everywhere; always paired with AAC. */
export const DOLBY_COPY_CODECS = new Set(["ac3", "eac3"]);
/** Lossless sources that can be sent as FLAC (`?sound=flac`); DTS counts only with the MA (lossless) extension. */
const LOSSLESS_AUDIO_CODECS = new Set(["truehd", "mlp", "flac", "alac"]);
/** FLAC carries at most 8 channels. */
export const FLAC_MAX_CHANNELS = 8;

export function isLosslessAudio(s: Pick<ProbeStream, "codec_name" | "profile">): boolean {
  const codec = String(s.codec_name || "").toLowerCase();
  if (LOSSLESS_AUDIO_CODECS.has(codec) || codec.startsWith("pcm_")) return true;
  return codec === "dts" && /\bma\b|master audio/i.test(String(s.profile || ""));
}

/** Text subtitle codecs the bundled FFmpeg can turn into SRT (and we into WebVTT). */
export const TEXT_SUBTITLE_CODECS = new Set(["subrip", "srt", "webvtt", "mov_text", "text"]);
const IMAGE_SUBTITLE_CODECS = new Set(["hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub", "dvb_teletext"]);

const VIDEO_NAMES: Record<string, string> = {
  h264: "H.264", hevc: "HEVC", av1: "AV1", vp9: "VP9", vp8: "VP8", mpeg2video: "MPEG-2", mpeg4: "MPEG-4 Part 2",
  vc1: "VC-1", mpeg1video: "MPEG-1", msmpeg4v3: "MS MPEG-4", wmv3: "WMV 9", theora: "Theora",
};

const AUDIO_NAMES: Record<string, string> = {
  aac: "AAC", ac3: "AC-3", eac3: "E-AC-3", truehd: "TrueHD", mlp: "MLP", dts: "DTS", flac: "FLAC", opus: "Opus",
  vorbis: "Vorbis", mp3: "MP3", mp2: "MP2", alac: "ALAC",
};

/** ISO 639-2 (bibliographic and terminology) to English names for common movie languages. */
const LANGUAGES: Record<string, string> = {
  eng: "English", swe: "Swedish", nor: "Norwegian", nob: "Norwegian", dan: "Danish", fin: "Finnish", isl: "Icelandic",
  ice: "Icelandic", ger: "German", deu: "German", fre: "French", fra: "French", spa: "Spanish", ita: "Italian",
  por: "Portuguese", dut: "Dutch", nld: "Dutch", pol: "Polish", rus: "Russian", ukr: "Ukrainian", cze: "Czech",
  ces: "Czech", slo: "Slovak", slk: "Slovak", hun: "Hungarian", rum: "Romanian", ron: "Romanian", gre: "Greek",
  ell: "Greek", tur: "Turkish", ara: "Arabic", heb: "Hebrew", hin: "Hindi", jpn: "Japanese", kor: "Korean",
  chi: "Chinese", zho: "Chinese", tha: "Thai", vie: "Vietnamese", ind: "Indonesian", may: "Malay", msa: "Malay",
  est: "Estonian", lav: "Latvian", lit: "Lithuanian", bul: "Bulgarian", hrv: "Croatian", srp: "Serbian",
  slv: "Slovenian", cat: "Catalan", baq: "Basque", eus: "Basque", glg: "Galician", per: "Persian", fas: "Persian",
  tam: "Tamil", tel: "Telugu", fil: "Filipino", tgl: "Tagalog", lat: "Latin",
};

const SDR_TRANSFERS = new Set(["bt709", "smpte170m", "bt470bg", "bt470m", "gamma22", "gamma28", "iec61966-2-1", "bt2020-10", "bt2020-12", "smpte240m", "linear"]);

// ---------- small helpers ----------

function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function cleanText(v: unknown, max = 60): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/gu, " ").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : undefined;
}

export function languageName(code: string | undefined): string | undefined {
  const c = (code || "").toLowerCase();
  if (!/^[a-z]{2,3}$/.test(c) || c === "und" || c === "zxx" || c === "mis" || c === "mul") return undefined;
  return LANGUAGES[c];
}

export function channelLabel(channels: number | undefined): string | undefined {
  if (!channels || channels < 1) return undefined;
  if (channels === 1) return "Mono";
  if (channels === 2) return "Stereo";
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  if (channels === 7) return "6.1";
  return `${channels} ch`;
}

function bitDepth(s: ProbeStream): number | undefined {
  const raw = num(s.bits_per_raw_sample);
  if (raw && raw > 0) return raw;
  const m = /p(9|10|12|14|16)(?:le|be)?$/.exec(String(s.pix_fmt || ""));
  if (m) return Number(m[1]);
  return s.pix_fmt ? 8 : undefined;
}

function primaryVideo(streams: ProbeStream[]): ProbeStream | undefined {
  return streams.find((s) => s.codec_type === "video" && (s.disposition?.attached_pic ?? 0) !== 1);
}

/** Container from a file name: "MKV", "MP4", ... */
export function containerLabel(name: string): string {
  const ext = path.extname(name).toLowerCase().replace(/^\./, "");
  return ({ mkv: "MKV", webm: "WebM", mp4: "MP4", m4v: "M4V", mov: "MOV", avi: "AVI", wmv: "WMV", ts: "MPEG-TS", m2ts: "M2TS" } as Record<string, string>)[ext] ?? (ext.toUpperCase() || "Unknown");
}

// ---------- video labels ----------

export function videoCodecLabel(s: ProbeStream | undefined): string {
  if (!s) return "Unknown";
  const codec = String(s.codec_name || "").toLowerCase();
  const name = VIDEO_NAMES[codec] ?? (codec ? codec.toUpperCase() : "Unknown");
  const profile = cleanText(s.profile, 30);
  if (!profile || /^unknown$/i.test(profile)) return name;
  if (codec === "hevc" || codec === "h264" || codec === "av1") return `${name} ${profile}`;
  return name;
}

export interface DolbyVisionInfo {
  profile: number;
  level?: number;
  /** 0 none, 1 HDR10, 2 SDR, 4 HLG, 6 BD HDR10 (profile 7). */
  compatibility?: number;
  enhancementLayer: boolean;
}

export function dolbyVision(s: ProbeStream | undefined): DolbyVisionInfo | undefined {
  for (const sd of s?.side_data_list ?? []) {
    if (!/dovi|dolby vision/i.test(String(sd.side_data_type || ""))) continue;
    const profile = num(sd.dv_profile);
    if (profile === undefined) continue;
    return {
      profile,
      level: num(sd.dv_level),
      compatibility: num(sd.dv_bl_signal_compatibility_id),
      enhancementLayer: sd.el_present_flag === 1,
    };
  }
  return undefined;
}

export type HdrLabel = NonNullable<WebSharePlaybackInfo["hdr"]>;

/** Dynamic range from stream signaling. Unknown stays undefined (10-bit alone is not HDR). */
export function hdrLabel(s: ProbeStream | undefined): HdrLabel | undefined {
  if (!s) return undefined;
  if (dolbyVision(s)) return "Dolby Vision";
  const side = (s.side_data_list ?? []).map((d) => String(d.side_data_type || "")).join(" ");
  if (/hdr10\+|2094-40|dynamic hdr/i.test(side)) return "HDR10+";
  const trc = String(s.color_transfer || "").toLowerCase();
  if (trc === "smpte2084") return "HDR10";
  if (trc === "arib-std-b67") return "HLG";
  if (SDR_TRANSFERS.has(trc)) return "SDR";
  if (bitDepth(s) === 8) return "SDR";
  return undefined;
}

/** How the base layer reaches a browser that ignores Dolby Vision metadata. */
export function dolbyVisionNote(dv: DolbyVisionInfo): { playable: boolean; note: string } {
  const p = dv.compatibility !== undefined ? `${dv.profile}.${dv.compatibility}` : `${dv.profile}`;
  if (dv.profile === 5) {
    return { playable: false, note: "Dolby Vision profile 5 has no HDR10 or SDR base layer" };
  }
  if (dv.profile === 7) return { playable: true, note: `Dolby Vision profile ${p} delivered as its HDR10 base layer` };
  if (dv.profile === 8 && dv.compatibility === 1) return { playable: true, note: `Dolby Vision profile ${p} delivered as its HDR10 base layer` };
  if (dv.profile === 8 && dv.compatibility === 4) return { playable: true, note: `Dolby Vision profile ${p} delivered as its HLG base layer` };
  if (dv.profile === 8 && dv.compatibility === 2) return { playable: true, note: `Dolby Vision profile ${p} delivered as its SDR base layer` };
  if (dv.profile === 9 || dv.profile === 10) return { playable: true, note: `Dolby Vision profile ${p} delivered as its base layer` };
  return { playable: false, note: `Dolby Vision profile ${p} has no verified base layer` };
}

// ---------- audio / subtitle tracks ----------

export interface AudioPlan extends WebShareAudioTrack {
  /** Index among the source's audio streams (FFmpeg `0:a:N`). */
  ordinal: number;
  /** Variants the master playlist offers, best first. */
  variants: Array<"copy" | "aac">;
  /** Channels of the AAC variant. */
  aacChannels: number;
  /** Source is lossless (or Opus), so `?sound=flac` may send it as FLAC (see WebShareAudioTrack.lossless). */
  lossless?: boolean;
}

/** How one audio variant is delivered: copied, converted to AAC, or converted to lossless FLAC. */
export type AudioMode = "copy" | "aac" | "flac";

export interface SubtitlePlan extends WebShareSubtitleTrack {
  ordinal: number;
  codec: string;
  /** Why `available` is false. Host-side only (no contract field yet). */
  unavailableReason?: string;
}

function audioCodecLabel(s: ProbeStream): string {
  const codec = String(s.codec_name || "").toLowerCase();
  const profile = String(s.profile || "");
  if (codec === "dts") {
    if (/ma/i.test(profile)) return "DTS-HD MA";
    if (/hra|hi res/i.test(profile)) return "DTS-HD HRA";
    if (/x\b|dts:x/i.test(profile)) return "DTS:X";
    return "DTS";
  }
  const base = AUDIO_NAMES[codec] ?? (codec.startsWith("pcm_") ? "PCM" : codec.toUpperCase());
  return /atmos/i.test(profile) ? `${base} Atmos` : base;
}

export function buildAudioTracks(streams: ProbeStream[]): AudioPlan[] {
  const out: AudioPlan[] = [];
  let ordinal = 0;
  for (const s of streams) {
    if (s.codec_type !== "audio") continue;
    const index = ordinal++;
    const codec = String(s.codec_name || "").toLowerCase();
    const channels = num(s.channels);
    const lang = cleanText(s.tags?.language, 8)?.toLowerCase();
    const title = cleanText(s.tags?.title, 40);
    const codecLabel = audioCodecLabel(s);
    const variants: Array<"copy" | "aac"> = COPY_AUDIO_CODECS.has(codec)
      ? (DOLBY_COPY_CODECS.has(codec) ? ["copy", "aac"] : ["copy"])
      : ["aac"];
    const aacChannels = channels && channels >= 6 ? 6 : 2;
    const parts = [languageName(lang) ?? (lang && lang !== "und" ? lang.toUpperCase() : undefined) ?? `Track ${index + 1}`];
    const ch = channelLabel(channels);
    if (ch) parts.push(ch);
    parts.push(codecLabel);
    if (title && !parts.some((p) => title.toLowerCase() === p.toLowerCase())) parts.push(title);
    const track: AudioPlan = {
      id: `a${index}`,
      label: parts.join(" · ").slice(0, 120),
      codec: codecLabel,
      delivered: variants[0] === "copy" ? "copy" : `aac`,
      ordinal: index,
      variants,
      aacChannels,
    };
    if (lang && /^[a-z]{2,3}$/.test(lang) && lang !== "und") track.language = lang;
    if (channels) track.channels = channels;
    if (s.disposition?.default === 1) track.default = true;
    // Browsers get no Opus copy, so decoded Opus goes out as FLAC rather than being re-encoded lossily to AAC.
    if (isLosslessAudio(s) || codec === "opus") track.lossless = true;
    out.push(track);
  }
  if (out.length && !out.some((t) => t.default)) out[0].default = true;
  return out;
}

export function buildSubtitleTracks(streams: ProbeStream[], opts: { textAvailable: boolean; unavailableReason?: string }): SubtitlePlan[] {
  const out: SubtitlePlan[] = [];
  let ordinal = 0;
  for (const s of streams) {
    if (s.codec_type !== "subtitle") continue;
    const index = ordinal++;
    const codec = String(s.codec_name || "").toLowerCase();
    const lang = cleanText(s.tags?.language, 8)?.toLowerCase();
    const title = cleanText(s.tags?.title, 40);
    const forced = s.disposition?.forced === 1;
    const text = TEXT_SUBTITLE_CODECS.has(codec);
    const kind = text ? undefined : IMAGE_SUBTITLE_CODECS.has(codec) ? (codec === "hdmv_pgs_subtitle" ? "PGS" : codec === "dvd_subtitle" ? "VobSub" : "image") : codec === "ass" || codec === "ssa" ? "ASS" : codec || "unknown";
    const parts = [languageName(lang) ?? (lang && lang !== "und" ? lang.toUpperCase() : undefined) ?? `Subtitles ${index + 1}`];
    if (forced) parts.push("Forced");
    if (s.disposition?.hearing_impaired === 1) parts.push("SDH");
    if (title && !parts.some((p) => title.toLowerCase() === p.toLowerCase())) parts.push(title);
    if (kind) parts.push(kind);
    const available = text && opts.textAvailable;
    const track: SubtitlePlan = {
      id: `s${index}`,
      label: parts.join(" · ").slice(0, 120),
      available,
      ordinal: index,
      codec,
    };
    if (!available) {
      track.unavailableReason = !text
        ? (kind === "ASS" ? "Styled (ASS) subtitles are not supported in the browser yet" : "Image subtitles (PGS/VobSub) cannot be shown in the browser yet")
        : opts.unavailableReason ?? "Unavailable";
    }
    if (lang && /^[a-z]{2,3}$/.test(lang) && lang !== "und") track.language = lang;
    if (forced) track.forced = true;
    if (s.disposition?.default === 1) track.default = true;
    out.push(track);
  }
  return out;
}

// ---------- delivery decision ----------

export interface WebShareClassification {
  playable: boolean;
  delivery?: WebShareDelivery;
  unplayableReason?: string;
  badges: string[];
}

const HLS_CONTAINERS = new Set([".mkv", ".webm"]);
const ORIGINAL_CONTAINERS = new Set([".mp4", ".m4v"]);

/**
 * Why a stream is outside the limits uploads already enforce (remux-input.ts), or undefined. A copied
 * stream reaches the browser's decoder as it is, so implausible headers are refused before playback.
 */
function streamLimitReason(streams: ProbeStream[], video: ProbeStream): string | undefined {
  if ((num(video.width) ?? 0) > MAX_VIDEO_WIDTH || (num(video.height) ?? 0) > MAX_VIDEO_HEIGHT) return "Video resolution is too large";
  const [a, b] = String(video.avg_frame_rate || "").split("/").map(Number);
  if (b > 0 && a / b > MAX_VIDEO_FPS) return "Video frame rate is too high";
  if (streams.some((s) => s.codec_type === "audio" && (num(s.channels) ?? 0) > MAX_AUDIO_CHANNELS)) return "Audio has too many channels";
  return undefined;
}

/** The subset of the library's cached MediaMeta that classification reads. */
export interface CachedMetaLike {
  vcodec?: string | null;
  videoCodec?: string | null;
  hdr?: string | null;
  resolution?: string | null;
  width?: number | null;
  height?: number | null;
  audio?: string | null;
  audioChannels?: number | null;
  error?: unknown;
}

const META_VCODEC: Record<string, string> = { "h.264": "h264", h264: "h264", avc: "h264", hevc: "hevc", "h.265": "hevc", av1: "av1" };

function decide(ext: string, videoCodec: string | undefined, videoName: string | undefined): Pick<WebShareClassification, "playable" | "delivery" | "unplayableReason"> {
  const container = containerLabel(`x${ext}`);
  if (!HLS_CONTAINERS.has(ext) && !ORIGINAL_CONTAINERS.has(ext)) {
    return { playable: false, unplayableReason: `${container} files cannot be shared to a browser yet` };
  }
  if (videoCodec !== undefined && !WEB_VIDEO_CODECS.has(videoCodec)) {
    return { playable: false, unplayableReason: `Unsupported video codec (${videoName || videoCodec.toUpperCase()})` };
  }
  return { playable: true, delivery: ORIGINAL_CONTAINERS.has(ext) ? "original" : "hls" };
}

export function badgesFor(input: { width?: number; height?: number; hdr?: string; channels?: number; audioLabel?: string }): string[] {
  const badges: string[] = [];
  const w = input.width ?? 0;
  const h = input.height ?? 0;
  if (w >= 3200 || h >= 1800) badges.push("4K");
  else if (w >= 1800 || h >= 1000) badges.push("1080p");
  const hdr = input.hdr || "";
  if (/dolby vision|^dv\b/i.test(hdr)) badges.push("Dolby Vision");
  else if (/hdr10\+/i.test(hdr)) badges.push("HDR10+");
  else if (/hdr10/i.test(hdr)) badges.push("HDR10");
  else if (/hlg/i.test(hdr)) badges.push("HLG");
  const ch = input.channels;
  if (ch === 8) badges.push("7.1");
  else if (ch === 6) badges.push("5.1");
  if (/atmos/i.test(input.audioLabel || "")) badges.push("Atmos");
  return badges;
}

/**
 * Cheap classification for the library listing: file name plus the library's cached probe, if any.
 * Unknown codec in a Matroska file is assumed to be HLS-playable (the full probe on open decides).
 */
export function classifyWebShareMovie(input: { name: string; meta?: CachedMetaLike | null }): WebShareClassification {
  const ext = path.extname(input.name).toLowerCase();
  const meta = input.meta && !input.meta.error ? input.meta : undefined;
  const rawCodec = String(meta?.vcodec ?? meta?.videoCodec ?? "").trim();
  const codec = rawCodec ? META_VCODEC[rawCodec.toLowerCase()] ?? rawCodec.toLowerCase() : undefined;
  const result = decide(ext, codec, rawCodec || undefined);
  let width = meta?.width ?? undefined;
  let height = meta?.height ?? undefined;
  if (!width && !height && meta?.resolution === "4K") width = 3840;
  return {
    ...result,
    badges: badgesFor({ width: width ?? undefined, height: height ?? undefined, hdr: meta?.hdr ?? undefined, channels: meta?.audioChannels ?? undefined, audioLabel: meta?.audio ?? undefined }),
  };
}

// ---------- full movie plan from ffprobe ----------

export interface MoviePlan {
  classification: WebShareClassification;
  container: string;
  durationSec?: number;
  bitrateKbps?: number;
  video?: {
    codec: string;
    label: string;
    width?: number;
    height?: number;
    frameRate?: number;
    /** Exact frame rate as FFmpeg prints it ("24000/1001"), when known. */
    frameRateRational?: string;
    /** Sample aspect ratio (1 = square pixels), when known. */
    sampleAspectRatio?: number;
    /** HDR10 mastering display / content light level of the first frame (GPU transcodes). */
    hdr10?: Hdr10Metadata;
    hdr?: HdrLabel;
    dolbyVision?: DolbyVisionInfo;
    /** Extra explanation for the info panel (Dolby Vision base layer etc.). */
    note?: string;
    videoRange: "SDR" | "PQ" | "HLG" | undefined;
    is10Bit?: boolean;
    pixelFormat?: string;
    colorPrimaries?: string;
    colorTransfer?: string;
    colorSpace?: string;
    colorRange?: string;
  };
  audio: AudioPlan[];
  subtitles: SubtitlePlan[];
}

function frameRateRational(s: ProbeStream): string | undefined {
  for (const raw of [s.avg_frame_rate, s.r_frame_rate]) {
    const m = /^(\d{1,6})\/(\d{1,6})$/.exec(String(raw || ""));
    if (m && Number(m[1]) > 0 && Number(m[2]) > 0 && Number(m[1]) / Number(m[2]) <= 240) return `${m[1]}/${m[2]}`;
  }
  return undefined;
}

function sampleAspectRatio(s: ProbeStream): number | undefined {
  const m = /^(\d{1,6}):(\d{1,6})$/.exec(String(s.sample_aspect_ratio || ""));
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : undefined;
}

function frameRate(s: ProbeStream): number | undefined {
  for (const raw of [s.avg_frame_rate, s.r_frame_rate]) {
    const [a, b] = String(raw || "").split("/").map(Number);
    const v = b ? a / b : a;
    if (Number.isFinite(v) && v > 0 && v <= 240) return Math.round(v * 1000) / 1000;
  }
  return undefined;
}

export function buildMoviePlan(
  probe: ProbeOutput,
  source: { name: string; size?: number; local: boolean },
): MoviePlan {
  const streams = Array.isArray(probe?.streams) ? probe.streams.slice(0, 128) : [];
  const ext = path.extname(source.name).toLowerCase();
  const v = primaryVideo(streams);
  const codec = v ? String(v.codec_name || "").toLowerCase() : undefined;
  const label = videoCodecLabel(v);
  const decided = v
    ? decide(ext, codec, VIDEO_NAMES[codec!] ?? codec)
    : { playable: false, unplayableReason: "No video track found" };
  const durationSec = num(probe?.format?.duration);
  let bitrate = num(probe?.format?.bit_rate);
  if (!bitrate && durationSec && source.size) bitrate = (source.size * 8) / durationSec;

  let video: MoviePlan["video"];
  const classification: WebShareClassification = { ...decided, badges: [] };
  if (v) {
    const limit = streamLimitReason(streams, v);
    if (limit && classification.playable) {
      classification.playable = false;
      delete classification.delivery;
      classification.unplayableReason = limit;
    }
    const dv = dolbyVision(v);
    const hdr = hdrLabel(v);
    let note: string | undefined;
    if (dv) {
      const dvNote = dolbyVisionNote(dv);
      note = dvNote.note;
      if (!dvNote.playable && classification.playable) {
        classification.playable = false;
        delete classification.delivery;
        classification.unplayableReason = dvNote.note;
      }
    }
    const trc = String(v.color_transfer || "").toLowerCase();
    const hdr10 = trc === "smpte2084" ? hdr10MetadataFromProbe(v.side_data_list, probe?.frames) : undefined;
    const videoRange = trc === "smpte2084" ? "PQ" : trc === "arib-std-b67" ? "HLG" : hdr === "SDR" ? "SDR" : undefined;
    const pixFmt = String(v.pix_fmt || "").toLowerCase();
    const bitDepth = num(v.bits_per_raw_sample) ?? (pixFmt.includes("10") || pixFmt.includes("12") ? 10 : 8);
    const cleanColor = (raw: unknown): string | undefined => {
      const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      return s && s !== "unknown" && s !== "unspecified" ? s : undefined;
    };
    video = {
      codec: codec!,
      label,
      width: num(v.width),
      height: num(v.height),
      frameRate: frameRate(v),
      ...(frameRateRational(v) ? { frameRateRational: frameRateRational(v) } : {}),
      ...(sampleAspectRatio(v) !== undefined ? { sampleAspectRatio: sampleAspectRatio(v) } : {}),
      ...(hdr10 ? { hdr10 } : {}),
      hdr,
      ...(dv ? { dolbyVision: dv } : {}),
      ...(note ? { note } : {}),
      videoRange,
      is10Bit: bitDepth >= 10,
      ...(pixFmt ? { pixelFormat: pixFmt } : {}),
      colorPrimaries: cleanColor(v.color_primaries),
      colorTransfer: cleanColor(v.color_transfer),
      colorSpace: cleanColor(v.color_space),
      colorRange: cleanColor(v.color_range),
    };
  }
  const audio = buildAudioTracks(streams);
  // FFmpeg extraction reads the whole file, so only local files get it. Cloud Matroska text tracks
  // whose blocks the seek index lists are read line by line instead (web-share-hls.ts).
  const subtitles = buildSubtitleTracks(streams, {
    textAvailable: source.local,
    unavailableReason: "Cloud movie whose seek index does not list its subtitle lines",
  });
  const def = audio.find((a) => a.default) ?? audio[0];
  classification.badges = badgesFor({
    width: video?.width,
    height: video?.height,
    hdr: video?.hdr,
    channels: def?.channels,
    audioLabel: def?.codec,
  });
  return {
    classification,
    container: containerLabel(source.name),
    ...(durationSec && durationSec > 0 ? { durationSec } : {}),
    ...(bitrate && bitrate > 0 ? { bitrateKbps: Math.round(bitrate / 1000) } : {}),
    ...(video ? { video } : {}),
    audio,
    subtitles,
  };
}

/** The Playback information block for a plan and the selected audio track. */
export function playbackInfoFor(plan: MoviePlan, audioTrackId?: string, opts: { flac?: boolean } = {}): WebSharePlaybackInfo {
  const delivery = plan.classification.delivery;
  const reasons: string[] = [];
  if (delivery === "hls") reasons.push(`${plan.container} repackaged to HLS without re-encoding video`);
  const track = plan.audio.find((a) => a.id === audioTrackId) ?? plan.audio.find((a) => a.default) ?? plan.audio[0];
  if (track && delivery === "hls" && track.lossless && opts.flac) {
    const ch = track.channels ? ` ${channelLabel(Math.min(track.channels, FLAC_MAX_CHANNELS))}` : "";
    reasons.push(`${track.codec} sent as lossless FLAC${ch}${/atmos/i.test(track.codec) ? " (Atmos objects not preserved)" : ""} where the browser supports it, otherwise AAC ${track.aacChannels === 6 ? "5.1" : "stereo"}`);
  } else if (track && track.variants[0] === "aac") {
    const out = track.aacChannels === 6 ? "AAC 5.1" : "AAC stereo";
    const lost = /atmos/i.test(track.codec) ? " (Atmos not preserved)" : "";
    reasons.push(`${track.codec}${track.channels && track.channels > track.aacChannels ? ` ${channelLabel(track.channels)}` : ""} converted to ${out}${lost}`);
  } else if (track && track.variants.includes("aac")) {
    reasons.push(`${track.codec} copied; browsers without ${track.codec} get AAC ${track.aacChannels === 6 ? "5.1" : "stereo"}`);
  }
  if (plan.video?.note) reasons.push(plan.video.note);
  if (!plan.classification.playable && plan.classification.unplayableReason) reasons.push(plan.classification.unplayableReason);
  const info: WebSharePlaybackInfo = {
    mode: delivery === "original" ? "original" : "compatible",
    container: plan.container,
    videoCodec: plan.video?.label ?? "Unknown",
  };
  if (reasons.length) info.reason = reasons.join("; ").slice(0, 300);
  if (plan.video?.width) info.width = plan.video.width;
  if (plan.video?.height) info.height = plan.video.height;
  if (plan.video?.hdr) info.hdr = plan.video.hdr;
  if (plan.bitrateKbps) info.bitrateKbps = plan.bitrateKbps;
  if (plan.video && plan.classification.playable) info.deliveredVideoCodec = plan.video.label;
  return info;
}
