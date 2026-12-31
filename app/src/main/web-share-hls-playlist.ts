// HLS segment plans, playlists and the host-generated paths and query options that address them.
import type { WebShareAudioFormat, WebShareQuality, WebShareVideoFormat } from "../shared/web-share-protocol";
import { type CuePoint } from "./web-share-hls-matroska";

// Use the original container rate, independent of variant, audio track and encoder.
export function segmentTargetSec(bytes: number, durationSec: number): number {
  return bytes * 8 > 30_000_000 * durationSec ? 2 : 4;
}
export const MAX_SEGMENT_SEC_WARN = 20;
const MERGE_TAIL_SEC = 1;

/** Host-generated HLS paths below /hls/:movieId/. */
const HLS_PATH_RE = /^(?:master\.m3u8|(a(\d{1,2})-(copy|aac|flac)|noaudio)\/(index\.m3u8|init\.mp4|(\d{1,6})\.m4s))$/;
export const TRACK_ID_RE = /^([as]|sc)(\d{1,2})$/;

export interface HlsSegment {
  index: number;
  /** Timestamp (ticks) of the keyframe block that starts the segment; undefined for the first. */
  startTicks?: number;
  /** Playlist start time, seconds. */
  start: number;
  duration: number;
  /** Absolute byte range [byteStart, byteEnd) of whole clusters. */
  byteStart: number;
  byteEnd: number;
}

export interface SegmentPlanInput {
  cues: CuePoint[];
  segmentData: number;
  videoTracks?: Set<number>;
  firstCluster: number;
  /** Absolute offset where the media (clusters) ends. */
  mediaEnd: number;
  durationSec: number;
  minSegmentSec?: number;
}

/**
 * Cut at the first cluster-aligned video keyframe at the target. Allow 50 ms of rounding
 * for two-second GOPs so a 1.99 s boundary doesn't turn into a four-second download.
 * A short tail is merged into the previous segment.
 */
export function buildSegmentPlan(input: SegmentPlanInput): HlsSegment[] {
  const min = input.minSegmentSec ?? segmentTargetSec(input.mediaEnd - input.firstCluster, input.durationSec);
  const video = input.videoTracks && input.videoTracks.size ? input.videoTracks : undefined;
  const hasVideoCues = video ? input.cues.some((c) => c.track !== undefined && video.has(c.track)) : false;
  const usable = input.cues
    .filter((c) => !hasVideoCues || (c.track !== undefined && video!.has(c.track)))
    .map((c) => ({ time: c.time, ticks: c.ticks, pos: input.segmentData + c.clusterPosition }))
    .filter((c) => Number.isFinite(c.time) && c.time >= 0 && c.pos >= input.firstCluster && c.pos < input.mediaEnd)
    .sort((a, b) => a.time - b.time || a.pos - b.pos);
  // Keyframe positions must grow with time; drop duplicates and out-of-order entries.
  const points: Array<{ time: number; ticks?: number; pos: number }> = [];
  for (const c of usable) {
    const last = points[points.length - 1];
    if (last && (c.pos <= last.pos || c.time <= last.time)) continue;
    points.push(c);
  }
  if (!(input.durationSec > 0)) throw new Error("Unknown duration");
  const boundaries: Array<{ time: number; ticks?: number; pos: number }> = [{ time: 0, pos: input.firstCluster }];
  for (const p of points) {
    if (p.time >= input.durationSec) break;
    if (p.pos <= boundaries[boundaries.length - 1].pos) continue;
    if (p.time - boundaries[boundaries.length - 1].time >= min - (min === 2 ? 0.05 : 0)) boundaries.push(p);
  }
  if (boundaries.length > 1 && input.durationSec - boundaries[boundaries.length - 1].time < MERGE_TAIL_SEC) boundaries.pop();
  const segments: HlsSegment[] = boundaries.map((b, i) => {
    const next = boundaries[i + 1];
    const endTime = next ? next.time : input.durationSec;
    return {
      index: i,
      ...(i > 0 && b.ticks !== undefined ? { startTicks: b.ticks } : {}),
      start: b.time,
      duration: Math.max(0.001, endTime - b.time),
      byteStart: b.pos,
      byteEnd: next ? next.pos : input.mediaEnd,
    };
  });
  return segments;
}

function fmt(n: number): string {
  return (Math.round(n * 1000) / 1000).toFixed(3);
}

export function targetDuration(segments: HlsSegment[]): number {
  return Math.max(1, Math.ceil(Math.max(...segments.map((s) => s.duration)) - 0.0005));
}

/** `query` (e.g. "?quality=720p") is appended to init and segment URIs so they keep the master's choice. */
export function buildMediaPlaylist(segments: HlsSegment[], query = ""): string {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${targetDuration(segments)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-MAP:URI="init.mp4${query}"`,
  ];
  for (const s of segments) lines.push(`#EXTINF:${fmt(s.duration)},`, `${s.index}.m4s${query}`);
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

export interface MasterVariant {
  path: string; // e.g. "a1-copy/index.m3u8"
  codecs: string;
  bandwidth: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  videoRange?: "SDR" | "PQ" | "HLG";
}

export function buildMasterPlaylist(variants: MasterVariant[]): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const v of variants) {
    const attrs = [`BANDWIDTH=${Math.max(1, Math.round(v.bandwidth))}`];
    if (v.averageBandwidth) attrs.push(`AVERAGE-BANDWIDTH=${Math.round(v.averageBandwidth)}`);
    attrs.push(`CODECS="${v.codecs}"`);
    if (v.width && v.height) attrs.push(`RESOLUTION=${v.width}x${v.height}`);
    if (v.frameRate) attrs.push(`FRAME-RATE=${v.frameRate.toFixed(3)}`);
    if (v.videoRange) attrs.push(`VIDEO-RANGE=${v.videoRange}`);
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, v.path);
  }
  lines.push("");
  return lines.join("\n");
}

/** Parse a host-generated path below /hls/:movieId/. */
export type HlsRequest =
  | { kind: "master" }
  | { kind: "playlist" | "init"; variant: VariantKey }
  | { kind: "segment"; variant: VariantKey; index: number };

export type VariantKey = { audioOrdinal: number; mode: "copy" | "aac" | "flac" } | { audioOrdinal: null; mode: "none" };

export function parseHlsPath(subPath: string): HlsRequest | null {
  const m = HLS_PATH_RE.exec(subPath);
  if (!m) return null;
  if (subPath === "master.m3u8") return { kind: "master" };
  const variant: VariantKey = m[1] === "noaudio"
    ? { audioOrdinal: null, mode: "none" }
    : { audioOrdinal: Number(m[2]), mode: m[3] as "copy" | "aac" | "flac" };
  if (m[4] === "index.m3u8") return { kind: "playlist", variant };
  if (m[4] === "init.mp4") return { kind: "init", variant };
  const index = Number(m[5]);
  if (!Number.isSafeInteger(index)) return null;
  return { kind: "segment", variant, index };
}

export function variantName(v: VariantKey): string {
  return v.mode === "none" ? "noaudio" : `a${v.audioOrdinal}-${v.mode}`;
}

export const CUSTOM_BITRATE_MIN_MBPS = 2;
export const CUSTOM_BITRATE_MAX_MBPS = 100;
const CUSTOM_BITRATE_RE = /^([1-9]\d{0,2})mbps$/;

/** Parse a custom `?quality=<N>mbps` ceiling (integer 2..100 Mbps), or null if not one. */
export function parseCustomBitrateMbps(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const m = CUSTOM_BITRATE_RE.exec(value);
  if (!m) return null;
  const mbps = Number(m[1]);
  return Number.isInteger(mbps) && mbps >= CUSTOM_BITRATE_MIN_MBPS && mbps <= CUSTOM_BITRATE_MAX_MBPS ? mbps : null;
}

/** `?quality=` value; missing or empty means "auto". Unknown values are rejected (null). */
export function parseQuality(value: string | null): WebShareQuality | null {
  if (value === null || value === "" || value === "auto") return "auto";
  if (value === "original" || value === "1080p" || value === "720p") return value;
  return parseCustomBitrateMbps(value) !== null ? value as WebShareQuality : null;
}

/** Quality, video and audio format the browser asked for in the master URL. */
export interface StreamChoice {
  quality: WebShareQuality;
  video: WebShareVideoFormat;
  /** Only read by the master playlist: the variant path (`aN-flac`) carries it from there on. */
  sound?: WebShareAudioFormat;
  /** Convert on the CPU. Fixed when the client loads a master playlist, never part of a URL. */
  cpuOnly?: boolean;
}

/** `?sound=` value; missing or empty means "auto". Unknown values are rejected (null). */
export function parseAudioFormat(value: string | null): WebShareAudioFormat | null {
  if (value === null || value === "" || value === "auto") return "auto";
  return value === "flac" ? "flac" : null;
}

/** `?video=` value; missing or empty means "auto" (the source codec). Unknown values are rejected (null). */
export function parseVideoFormat(value: string | null): WebShareVideoFormat | null {
  if (value === null || value === "" || value === "auto") return "auto";
  return value === "h264" ? "h264" : null;
}

/** Query suffix that carries a non-default quality and video format into variant, init and segment URIs. */
export function streamQuery(choice: StreamChoice): string {
  const params: string[] = [];
  if (choice.quality !== "auto") params.push(`quality=${choice.quality}`);
  if (choice.video !== "auto") params.push(`video=${choice.video}`);
  return params.length ? `?${params.join("&")}` : "";
}

export function isValidHlsSubPath(subPath: string): boolean {
  return HLS_PATH_RE.test(subPath);
}

export function isValidTrackId(trackId: string): boolean {
  return TRACK_ID_RE.test(trackId);
}
