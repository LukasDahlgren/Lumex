/**
 * Web Sharing pass 2: on-demand HLS ("compatible" mode) for Matroska movies.
 *
 * The media playlist comes from the file's Matroska Cues: segment boundaries are video keyframes,
 * merged to about 4-6 s. Each active playback session keeps one continuous source stream and one
 * warm sandboxed FFmpeg worker (feeding the Matroska header plus continuous clusters from the
 * starting segment onward via BlockSlicer), parses FFmpeg's fragmented MP4 output (moof+mdat)
 * into exact HLS segments by video keyframe PTS, and keeps a small bounded in-memory rolling buffer
 * with natural stream backpressure (no disk cache). Seeks outside the rolling window, variant/cap
 * changes, or inactivity tear down the session and start fresh cleanly.
 * Timestamps are kept (`-copyts`) so independently started sessions line up; a constant offset
 * keeps the first B-frame decode times positive. The init segment is the same for every segment of
 * an audio variant (`-use_editlist 0`), so it is made once and cached.
 *
 * The bundled FFmpeg has no HLS or WebVTT muxer: playlists are written here, and subtitles go out
 * as SRT and are converted (web-share-subs.ts). Nothing here leaks Drive paths or URLs: playlists
 * name only host-generated relative paths.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough, Readable, Transform, Writable, type TransformCallback } from "node:stream";
import type {
  WebShareMovieInfo,
  WebShareQuality,
  WebShareVideoFormat,
} from "../shared/web-share-protocol";
import { findFfmpeg, findFfprobe } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { detectDlnaVideoEncoder, type DlnaVideoEncoder } from "./dlna-transcode";
import {
  MAC_WORKER_CPU_PERCENT,
  MAC_WORKER_KERNEL_MEMORY_MIB,
  MAC_WORKER_MEMORY_MIB,
  PROBE_CPU_LIMIT_SEC,
  watchMacWorkerMemory,
} from "./mac-worker-limits";
import { matroskaAppendedCues, matroskaCuesOffset, matroskaIndexLayout, matroskaSegmentInfo } from "./matroska";
import { HEADER_BYTES, assertVideoHeader } from "./media-safety";
import {
  isNvdecStartupError,
  launchNvdecWorker,
  nvdecInputArgs,
  nvdecPixelFormat,
  reportNvdecStartupFailure,
  selectNvdecDecode,
  type NvdecSource,
  type VideoHwDecode,
} from "./nvdec";
import { launchRemuxTool, REMUX_ALLOCATION_ARGS } from "./remux-input";
import { LiveGpuTranscode, liveGpuVideoPlan, prewarmLiveGpu, liveMuxerArgs, liveNvencArgs, type LiveGpuVideoPlan, type LiveVideoSource } from "./gpu-live";
import { hdrProbeArgs } from "./hdr10-metadata";
import { detectToneMapSupport, hdrToSdrFilters, hdrTransferOf, SDR_BT709_COLOR_ARGS, type HdrTransfer } from "./hdr-tonemap";
import type { WebShareStreaming, WebShareStreamResult } from "./web-share";
import {
  buildMoviePlan,
  classifyWebShareMovie,
  playbackInfoFor,
  type AudioPlan,
  type MoviePlan,
  type ProbeOutput,
  type WebShareClassification,
} from "./web-share-media-info";
import { buildSubtitleArgs, MAX_SUBTITLE_BYTES, SubtitleCache, srtToVtt } from "./web-share-subs";
import { extractMatroskaSubtitle, indexedTextOrdinals, readMatroskaSubtitleIndex, type MatroskaSubtitleIndex } from "./matroska-subtitles";

// ---------- Integration types ----------

/** Byte access to one shared movie. `createStream` reads the inclusive range [start, end]. */
export interface WebShareSource {
  size: number;
  /** File name with extension; used for container detection only, never sent to a browser. */
  name: string;
  /** Local file (cheap to read whole, e.g. for subtitle extraction) rather than a Drive stream. */
  local: boolean;
  /** Changes when the file changes (e.g. `${size}|${modTime}`); invalidates cached probes and indexes. */
  version?: string;
  createStream(start: number, end: number): Readable | Promise<Readable>;
}

export interface WorkerLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

export interface WebShareQualityCap {
  maxBitrateMbps?: number;
  maxResolution?: 0 | 720 | 1080;
}

/** A text subtitle file next to the movie (e.g. `Movie.en.srt` in the same Drive folder). */
export interface WebShareSidecarSubtitle {
  /** `sc0`..`sc99`; stable for the movie while the folder is unchanged. */
  id: string;
  label: string;
  language?: string;
  forced?: boolean;
  /** SRT text; converted to WebVTT and cached in memory on first request. */
  readText: () => Promise<string>;
}

export interface WebShareHlsOptions {
  /** Resolve a movie id to its bytes. Called on every request: return null once it is no longer shared. */
  openSource(movieId: string): Promise<WebShareSource | null>;
  ffmpegPath?: string | null;
  ffprobePath?: string | null;
  /** Override how workers start (tests). Defaults to the media sandbox (launchRemuxTool, or the
   * `--nvdec` worker when `nvdec` is set for an NVDEC segment transcode). */
  launch?(bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec?: boolean): WorkerLaunch;
  /** Optional quality cap (reused from TV Sharing's maxBitrateMbps / maxResolution settings). */
  getQualityCap?(): WebShareQualityCap;
  /** Optional sidecar `.srt` files for a movie (works for local and cloud/Drive movies). */
  listSidecarSubtitles?(movieId: string): Promise<WebShareSidecarSubtitle[]>;
  /** Override encoder detection (tests). Defaults to detectDlnaVideoEncoder. */
  detectEncoder?(ffmpegBin: string): Promise<DlnaVideoEncoder>;
  /** Override the tone-mapping filter check for `?video=h264` (tests). Defaults to detectToneMapSupport. */
  detectToneMap?(ffmpegBin: string): Promise<boolean>;
  /**
   * Run `hevc_nvenc` transcodes in the split GPU worker set (strict demux/decode, `--nvdec`,
   * raw-frame `--encode-raw`, strict mux; see gpu-live.ts). Defaults to Windows without a `launch`
   * override: the strict worker cannot load the NVIDIA driver there.
   */
  gpuWorkers?: boolean;
  /** Override NVDEC decode selection (tests). Defaults to selectNvdecDecode. */
  selectNvdec?(ffmpegBin: string, encoder: DlnaVideoEncoder, source: NvdecSource): Promise<VideoHwDecode | undefined>;
  maxConcurrentWorkers?: number;
  maxWorkersPerMovie?: number;
}

// ---------- Constants ----------

const PROBE_PREFIX_BYTES = 8 * 1024 * 1024;
const HEAD_BYTES = 1024 * 1024;
const MAX_LEVEL1_HOPS = 24;
const MAX_HEADER_ELEMENT_BYTES = 8 * 1024 * 1024;
const MAX_CUES_BYTES = 16 * 1024 * 1024;
const TAIL_BYTES = 16 * 1024;
const MAX_PROBE_OUTPUT = 2 * 1024 * 1024;
const INIT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_INIT_BYTES = 4 * 1024 * 1024;
const MIN_SEGMENT_SEC = 4;
const MAX_SEGMENT_SEC_WARN = 20;
const MERGE_TAIL_SEC = 1;
/** How far past the next boundary cluster a segment may read to reach the next keyframe block. */
const BOUNDARY_SLACK_BYTES = 16 * 1024 * 1024;
/** Largest single Matroska block (one frame) the slicer buffers. */
const MAX_BLOCK_BYTES = 64 * 1024 * 1024;
/** Constant offset (s) added to all output timestamps so B-frame decode times stay positive. */
export const HLS_TIMESTAMP_OFFSET_SEC = 10;
const SEGMENT_FIRST_BYTE_TIMEOUT_MS = 45_000;
const SUBTITLE_TIMEOUT_MS = 10 * 60_000;
const SUBTITLE_CPU_LIMIT_SEC = 900;
const MOVIE_CACHE_ENTRIES = 8;
const DEFAULT_MAX_WORKERS = 4;
const DEFAULT_MAX_WORKERS_PER_MOVIE = 2;
/** Maximum single top-level MP4 box size buffered by the continuous fMP4 fragment parser. */
const MAX_MP4_BOX_BYTES = 128 * 1024 * 1024;
/** Tolerance (s) when matching a keyframe moof's video PTS to a Matroska Cue boundary. */
const BOUNDARY_TOLERANCE_SEC = 0.005;
/** Requests further than this ahead of the session's active position trigger a seek restart. */
const SESSION_MAX_AHEAD_SEGMENTS = 2;
/** Prebuffer at most this many segments ahead of the client before applying backpressure. */
const SESSION_PREBUFFER_SEGMENTS = 4;
/** Keep at most this many completed segments behind the client while within the RAM cap. */
const SESSION_RETAIN_BEHIND = 1;
/** Hard in-memory rolling buffer cap per continuous playback session (no disk cache). */
const SESSION_MAX_BUFFER_BYTES = 160 * 1024 * 1024;
/** Close an idle continuous session after this long with no active consumer or waiter. */
const SESSION_IDLE_TIMEOUT_MS = 40_000;
const HLS_INPUT_FORMATS = "matroska,webm";
const PROBE_FORMATS = "matroska,webm,mov";

/** Host-generated HLS paths below /hls/:movieId/. */
const HLS_PATH_RE = /^(?:master\.m3u8|(a(\d{1,2})-(copy|aac)|noaudio)\/(index\.m3u8|init\.mp4|(\d{1,6})\.m4s))$/;
const TRACK_ID_RE = /^([as]|sc)(\d{1,2})$/;
const SIDECAR_ID_RE = /^sc\d{1,2}$/;
const MAX_SIDECAR_TRACKS = 32;
/** Raw SRT accepted from a sidecar before conversion (WebVTT output is capped at MAX_SUBTITLE_BYTES). */
const MAX_SIDECAR_SRT_CHARS = 8 * 1024 * 1024;
/** Browser-selected quality presets (`?quality=`); "auto" follows the host's TV Sharing cap. */
const QUALITY_PRESETS: Record<"1080p" | "720p", { maxResolution: 720 | 1080; maxBitrateMbps: number }> = {
  "1080p": { maxResolution: 1080, maxBitrateMbps: 15 },
  "720p": { maxResolution: 720, maxBitrateMbps: 8 },
};
/**
 * `?video=h264` (browsers without HEVC, or HDR sources on SDR displays): software libx264, 8-bit
 * SDR, at most 1080p and this bitrate unless the quality choice asks for less. libx264 is in both
 * bundled FFmpeg builds; no H.264 hardware encoder is (NVENC and VideoToolbox are HEVC-only there).
 */
const H264_MAX_RESOLUTION = 1080;
const H264_MAX_BITRATE_MBPS = 12;
const LAYOUT_REASONS = /^(Unknown duration|No seek index \(Cues\)|Seek index has too few entries|Keyframes do not start clusters \(clean the movie to fix\)|Unsupported Matroska layout|Seek index too large|Matroska header too large)$/;

// ---------- EBML helpers ----------

interface Element { id: number; offset: number; data: number; size?: number; end?: number }

function vint(buf: Buffer, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined {
  if (offset >= buf.length) return undefined;
  const first = buf[offset];
  if (!first) return undefined;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) { mask >>= 1; length += 1; }
  if (length > 8 || offset + length > buf.length) return undefined;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buf[offset + i];
    allOnes &&= buf[offset + i] === 0xff;
  }
  const unknown = !keepMarker && allOnes;
  if (!unknown && !Number.isSafeInteger(value)) return undefined;
  return { value, length, unknown };
}

/** Element header at `offset` within `buf`, whose first byte is at absolute file position `base`. */
function elementAt(buf: Buffer, offset: number, base = 0): Element | undefined {
  const id = vint(buf, offset, true);
  if (!id || id.length > 4) return undefined;
  const size = vint(buf, offset + id.length, false);
  if (!size) return undefined;
  const data = base + offset + id.length + size.length;
  return size.unknown
    ? { id: id.value, offset: base + offset, data }
    : { id: id.value, offset: base + offset, data, size: size.value, end: data + size.value };
}

function uintBE(buf: Buffer, start: number, end: number): number | undefined {
  if (end <= start || end - start > 8 || end > buf.length) return undefined;
  let v = 0;
  for (let i = start; i < end; i += 1) v = v * 256 + buf[i];
  return Number.isSafeInteger(v) ? v : undefined;
}

function* childElements(buf: Buffer, start: number, end: number): Generator<Element> {
  for (let o = start; o < end;) {
    const el = elementAt(buf, o);
    if (!el || el.end === undefined || el.end > end) return;
    yield el;
    o = el.end;
  }
}

const EBML_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const SEEKHEAD_ID = 0x114d9b74;
const INFO_ID = 0x1549a966;
const TRACKS_ID = 0x1654ae6b;
const CUES_ID = 0x1c53bb6b;
const CLUSTER_ID = 0x1f43b675;

export interface CuePoint {
  /** Seconds. */
  time: number;
  /** CueTime in Segment ticks (TimestampScale units); equals the keyframe block's timestamp. */
  ticks: number;
  track?: number;
  /** Cluster position relative to the Segment data. */
  clusterPosition: number;
  /** Keyframe block offset inside its cluster's data, when the muxer wrote it. */
  relativePosition?: number;
}

/** Every CuePoint of a Cues element (header included). */
export function parseMatroskaCues(cues: Buffer, timestampScale: number): CuePoint[] {
  const head = elementAt(cues, 0);
  if (!head || head.id !== CUES_ID) return [];
  const end = head.end === undefined ? cues.length : Math.min(head.end, cues.length);
  const out: CuePoint[] = [];
  for (const point of childElements(cues, head.data, end)) {
    if (point.id !== 0xbb) continue;
    let time: number | undefined;
    const positions: Array<{ track?: number; cluster?: number; rel?: number }> = [];
    for (const field of childElements(cues, point.data, point.end!)) {
      if (field.id === 0xb3) time = uintBE(cues, field.data, field.end!);
      else if (field.id === 0xb7) {
        const p: { track?: number; cluster?: number; rel?: number } = {};
        for (const sub of childElements(cues, field.data, field.end!)) {
          if (sub.id === 0xf7) p.track = uintBE(cues, sub.data, sub.end!);
          else if (sub.id === 0xf1) p.cluster = uintBE(cues, sub.data, sub.end!);
          else if (sub.id === 0xf0) p.rel = uintBE(cues, sub.data, sub.end!);
        }
        positions.push(p);
      }
    }
    if (time === undefined) continue;
    for (const p of positions) {
      if (p.cluster === undefined) continue;
      out.push({
        time: (time * timestampScale) / 1e9,
        ticks: time,
        ...(p.track !== undefined ? { track: p.track } : {}),
        clusterPosition: p.cluster,
        ...(p.rel !== undefined ? { relativePosition: p.rel } : {}),
      });
    }
    if (out.length > 2_000_000) break;
  }
  return out;
}

// ---------- Segment plan ----------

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
 * Segments at cluster-aligned video keyframes, each at least `minSegmentSec` long (except where the
 * keyframe interval is longer). A short tail is merged into the previous segment.
 */
export function buildSegmentPlan(input: SegmentPlanInput): HlsSegment[] {
  const min = input.minSegmentSec ?? MIN_SEGMENT_SEC;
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
    if (p.time - boundaries[boundaries.length - 1].time >= min) boundaries.push(p);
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

// ---------- MP4 helpers ----------

interface Box { type: string; start: number; data: number; end: number }

function* mp4Boxes(buf: Buffer, start: number, end: number): Generator<Box> {
  for (let o = start; o + 8 <= end;) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString("latin1", o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) return;
      const big = buf.readBigUInt64BE(o + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return;
      size = Number(big);
      header = 16;
    } else if (size === 0) size = end - o;
    if (size < header || o + size > end) return;
    yield { type, start: o, data: o + header, end: o + size };
    o += size;
  }
}

function findBox(buf: Buffer, pathTypes: string[], start = 0, end = buf.length): Box | undefined {
  for (const box of mp4Boxes(buf, start, end)) {
    if (box.type !== pathTypes[0]) continue;
    if (pathTypes.length === 1) return box;
    return findBox(buf, pathTypes.slice(1), box.data, box.end);
  }
  return undefined;
}

/** RFC 6381 video codec string (avc1/hvc1/av01) from an fMP4 init segment. */
export function videoCodecString(init: Buffer): string | undefined {
  const moov = findBox(init, ["moov"]);
  if (!moov) return undefined;
  for (const trak of mp4Boxes(init, moov.data, moov.end)) {
    if (trak.type !== "trak") continue;
    const stsd = findBox(init, ["mdia", "minf", "stbl", "stsd"], trak.data, trak.end);
    if (!stsd || stsd.data + 8 > stsd.end) continue;
    for (const entry of mp4Boxes(init, stsd.data + 8, stsd.end)) {
      const childStart = entry.data + 78; // VisualSampleEntry fields
      if (!["avc1", "avc3", "hvc1", "hev1", "av01"].includes(entry.type) || childStart > entry.end) continue;
      for (const cfg of mp4Boxes(init, childStart, entry.end)) {
        const b = init.subarray(cfg.data, cfg.end);
        if (cfg.type === "avcC" && b.length >= 4) {
          return `${entry.type}.${[b[1], b[2], b[3]].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
        }
        if (cfg.type === "hvcC" && b.length >= 13) {
          const space = ["", "A", "B", "C"][b[1] >> 6];
          const tier = (b[1] >> 5) & 1 ? "H" : "L";
          const profile = b[1] & 0x1f;
          let compat = b.readUInt32BE(2);
          let reversed = 0;
          for (let i = 0; i < 32; i += 1) { reversed = (reversed << 1) | (compat & 1); compat >>>= 1; }
          const constraints = Array.from(b.subarray(6, 12));
          while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
          const parts = [entry.type, `${space}${profile}`, (reversed >>> 0).toString(16).toUpperCase(), `${tier}${b[12]}`];
          for (const c of constraints) parts.push(c.toString(16).toUpperCase());
          return parts.join(".");
        }
        if (cfg.type === "av1C" && b.length >= 4) {
          const profile = b[1] >> 5;
          const level = b[1] & 0x1f;
          const tier = b[2] >> 7 ? "H" : "M";
          const depth = (b[2] >> 6) & 1 ? ((b[2] >> 5) & 1 ? 12 : 10) : 8;
          return `av01.${profile}.${String(level).padStart(2, "0")}${tier}.${String(depth).padStart(2, "0")}`;
        }
      }
    }
  }
  return undefined;
}

/** Returns ftyp+moov once both are complete in `buf`; undefined while more output is needed. */
export function extractInitSegment(buf: Buffer): Buffer | undefined {
  let end = 0;
  let sawMoov = false;
  for (const box of mp4Boxes(buf, 0, buf.length)) {
    if (box.type === "moof" || box.type === "mdat") break;
    end = box.end;
    if (box.type === "moov") { sawMoov = true; break; }
  }
  return sawMoov ? Buffer.from(buf.subarray(0, end)) : undefined;
}

/**
 * Streams a fragmented MP4 through, dropping everything except media fragments (moof/mdat), so
 * each HLS segment is just fragments and the separate init segment carries ftyp/moov.
 */
export class FragmentFilter extends Transform {
  private header: Buffer = Buffer.alloc(0);
  private remaining = 0;
  private passing = false;

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let data = chunk;
    try {
      while (data.length) {
        if (this.remaining > 0) {
          const n = Math.min(this.remaining, data.length);
          if (this.passing) this.push(data.subarray(0, n));
          this.remaining -= n;
          data = data.subarray(n);
          continue;
        }
        this.header = this.header.length ? Buffer.concat([this.header, data]) : data;
        data = Buffer.alloc(0);
        if (this.header.length < 8) break;
        let size = this.header.readUInt32BE(0);
        let hdr = 8;
        if (size === 1) {
          if (this.header.length < 16) break;
          const big = this.header.readBigUInt64BE(8);
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("MP4 box too large");
          size = Number(big);
          hdr = 16;
        }
        if (size < hdr) throw new Error("Invalid MP4 box");
        const type = this.header.toString("latin1", 4, 8);
        this.passing = type === "moof" || type === "mdat" || type === "styp" || type === "prft";
        if (this.passing) this.push(Buffer.from(this.header.subarray(0, hdr)));
        this.remaining = size - hdr;
        data = this.header.subarray(hdr);
        this.header = Buffer.alloc(0);
      }
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  _flush(cb: TransformCallback): void {
    cb(this.remaining > 0 || this.header.length ? new Error("Truncated MP4 output") : null);
  }
}

interface VideoTrackMeta {
  trackId: number;
  timescale: number;
  defaultSampleFlags: number;
}

/** Extract the video track id, timescale and trex default sample flags from an fMP4 moov box. */
function parseMoovVideoMeta(moov: Buffer): VideoTrackMeta | undefined {
  const root = findBox(moov, ["moov"]);
  if (!root) return undefined;
  const trexFlags = new Map<number, number>();
  const mvex = findBox(moov, ["mvex"], root.data, root.end);
  if (mvex) {
    for (const box of mp4Boxes(moov, mvex.data, mvex.end)) {
      if (box.type !== "trex" || box.data + 24 > box.end) continue;
      trexFlags.set(moov.readUInt32BE(box.data + 4), moov.readUInt32BE(box.data + 20));
    }
  }
  for (const trak of mp4Boxes(moov, root.data, root.end)) {
    if (trak.type !== "trak") continue;
    const hdlr = findBox(moov, ["mdia", "hdlr"], trak.data, trak.end);
    if (!hdlr || hdlr.data + 12 > hdlr.end) continue;
    if (moov.toString("latin1", hdlr.data + 8, hdlr.data + 12) !== "vide") continue;
    const tkhd = findBox(moov, ["tkhd"], trak.data, trak.end);
    const mdhd = findBox(moov, ["mdia", "mdhd"], trak.data, trak.end);
    if (!tkhd || !mdhd || tkhd.data + 1 > tkhd.end || mdhd.data + 1 > mdhd.end) continue;
    const tkhdIdOff = tkhd.data + (moov[tkhd.data] === 1 ? 20 : 12);
    const mdhdTsOff = mdhd.data + (moov[mdhd.data] === 1 ? 20 : 12);
    if (tkhdIdOff + 4 > tkhd.end || mdhdTsOff + 4 > mdhd.end) continue;
    const trackId = moov.readUInt32BE(tkhdIdOff);
    const timescale = moov.readUInt32BE(mdhdTsOff);
    if (timescale <= 0) continue;
    return { trackId, timescale, defaultSampleFlags: trexFlags.get(trackId) ?? 0 };
  }
  return undefined;
}

interface ParsedMoof {
  hasVideo: boolean;
  videoIsKey: boolean;
  videoPtsSec?: number;
}

/** Read the first video sample's keyframe flag and presentation timestamp (tfdt + cto) from a moof. */
function parseMoofVideoInfo(moof: Buffer, meta: VideoTrackMeta | undefined): ParsedMoof {
  if (!meta) return { hasVideo: false, videoIsKey: false };
  const root = findBox(moof, ["moof"]);
  if (!root) return { hasVideo: false, videoIsKey: false };
  for (const traf of mp4Boxes(moof, root.data, root.end)) {
    if (traf.type !== "traf") continue;
    let trackId: number | undefined;
    let tfhdDefaultFlags: number | undefined;
    let tfdt: number | undefined;
    let sampleCount = 0;
    let firstSampleFlags: number | undefined;
    let firstSampleCto = 0;
    for (const child of mp4Boxes(moof, traf.data, traf.end)) {
      if (child.type === "tfhd" && child.data + 8 <= child.end) {
        const flags = moof.readUInt32BE(child.data) & 0xffffff;
        trackId = moof.readUInt32BE(child.data + 4);
        let p = child.data + 8;
        if (flags & 0x000001) p += 8;
        if (flags & 0x000002) p += 4;
        if (flags & 0x000008) p += 4;
        if (flags & 0x000010) p += 4;
        if ((flags & 0x000020) && p + 4 <= child.end) tfhdDefaultFlags = moof.readUInt32BE(p);
      } else if (child.type === "tfdt" && child.data + 8 <= child.end) {
        const ver = moof[child.data];
        if (ver === 1 && child.data + 12 <= child.end) {
          const big = moof.readBigUInt64BE(child.data + 4);
          if (big <= BigInt(Number.MAX_SAFE_INTEGER)) tfdt = Number(big);
        } else if (ver === 0) {
          tfdt = moof.readUInt32BE(child.data + 4);
        }
      } else if (child.type === "trun" && sampleCount === 0 && child.data + 8 <= child.end) {
        const ver = moof[child.data];
        const flags = moof.readUInt32BE(child.data) & 0xffffff;
        const count = moof.readUInt32BE(child.data + 4);
        if (count === 0) continue;
        sampleCount = count;
        let p = child.data + 8;
        if (flags & 0x000001) p += 4;
        if ((flags & 0x000004) && p + 4 <= child.end) {
          firstSampleFlags = moof.readUInt32BE(p);
          p += 4;
        }
        if (flags & 0x000100) p += 4;
        if (flags & 0x000200) p += 4;
        if ((flags & 0x000400) && p + 4 <= child.end) {
          if (firstSampleFlags === undefined) firstSampleFlags = moof.readUInt32BE(p);
          p += 4;
        }
        if ((flags & 0x000800) && p + 4 <= child.end) {
          firstSampleCto = ver === 1 ? moof.readInt32BE(p) : moof.readUInt32BE(p);
        }
      }
    }
    if (trackId !== meta.trackId || sampleCount === 0 || tfdt === undefined) continue;
    const effectiveFlags = firstSampleFlags ?? tfhdDefaultFlags ?? meta.defaultSampleFlags;
    return {
      hasVideo: true,
      videoIsKey: (effectiveFlags & 0x00010000) === 0,
      videoPtsSec: (tfdt + firstSampleCto) / meta.timescale,
    };
  }
  return { hasVideo: false, videoIsKey: false };
}

interface Fmp4Fragment {
  buffers: Buffer[];
  bytes: number;
  hasVideo: boolean;
  videoIsKey: boolean;
  videoPtsSec?: number;
}

interface Fmp4FragmentParserOptions {
  onFragment(frag: Fmp4Fragment): void;
  shouldPause(): boolean;
}

/**
 * Writable sink for a continuous FFmpeg fMP4 stdout stream. Extracts track metadata from moov,
 * drops non-fragment boxes (ftyp/moov/mfra), emits complete (moof + mdat) pairs with video
 * keyframe/PTS metadata, and withholds write callbacks to apply native backpressure when the
 * session's rolling RAM buffer is full.
 */
class Fmp4FragmentParser extends Writable {
  private header: Buffer = Buffer.alloc(0);
  private boxType = "";
  private boxRemaining = 0;
  private capture = false;
  private boxChunks: Buffer[] = [];
  private videoMeta?: VideoTrackMeta;
  private pendingMoof?: { buf: Buffer; info: ParsedMoof };
  private pausedCb: ((err?: Error | null) => void) | null = null;

  constructor(private readonly opts: Fmp4FragmentParserOptions) {
    super({ highWaterMark: 256 * 1024 });
  }

  resumeIfNeeded(): void {
    if (this.pausedCb && !this.destroyed && !this.opts.shouldPause()) {
      const cb = this.pausedCb;
      this.pausedCb = null;
      cb();
    }
  }

  _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    let data = chunk;
    try {
      while (data.length) {
        if (this.boxRemaining > 0) {
          const n = Math.min(this.boxRemaining, data.length);
          if (this.capture) {
            this.boxChunks.push(n === data.length ? data : Buffer.from(data.subarray(0, n)));
          }
          this.boxRemaining -= n;
          data = data.subarray(n);
          if (this.boxRemaining === 0) this.finishBox();
          continue;
        }
        this.header = this.header.length ? Buffer.concat([this.header, data]) : data;
        data = Buffer.alloc(0);
        if (this.header.length < 8) {
          this.header = Buffer.from(this.header);
          break;
        }
        let size = this.header.readUInt32BE(0);
        let hdr = 8;
        if (size === 1) {
          if (this.header.length < 16) {
            this.header = Buffer.from(this.header);
            break;
          }
          const big = this.header.readBigUInt64BE(8);
          if (big > BigInt(MAX_MP4_BOX_BYTES)) throw new Error("MP4 box too large");
          size = Number(big);
          hdr = 16;
        }
        if (size < hdr) throw new Error("Invalid MP4 box");
        if (size > MAX_MP4_BOX_BYTES) throw new Error("MP4 box too large");
        this.boxType = this.header.toString("latin1", 4, 8);
        this.capture = this.boxType === "moov" || this.boxType === "moof" || this.boxType === "mdat";
        this.boxChunks = this.capture ? [Buffer.from(this.header.subarray(0, hdr))] : [];
        this.boxRemaining = size - hdr;
        data = this.header.subarray(hdr);
        this.header = Buffer.alloc(0);
        if (this.boxRemaining === 0) this.finishBox();
      }
      if (this.destroyed) return;
      if (this.opts.shouldPause()) {
        this.pausedCb = cb;
      } else {
        cb();
      }
    } catch (err) {
      cb(err as Error);
    }
  }

  _final(cb: (err?: Error | null) => void): void {
    if (this.boxRemaining > 0 || this.header.length > 0) {
      cb(new Error("Truncated MP4 output"));
      return;
    }
    if (this.pendingMoof) {
      const m = this.pendingMoof;
      this.pendingMoof = undefined;
      this.opts.onFragment({ buffers: [m.buf], bytes: m.buf.length, ...m.info });
    }
    cb();
  }

  _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.header = Buffer.alloc(0);
    this.boxChunks = [];
    this.pendingMoof = undefined;
    if (this.pausedCb) {
      const pending = this.pausedCb;
      this.pausedCb = null;
      pending();
    }
    cb(err);
  }

  private finishBox(): void {
    const type = this.boxType;
    const chunks = this.boxChunks;
    this.boxChunks = [];
    this.capture = false;
    if (type !== "moov" && type !== "moof" && type !== "mdat") return;
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    if (type === "moov") {
      this.videoMeta = parseMoovVideoMeta(buf);
      return;
    }
    if (type === "moof") {
      if (this.pendingMoof) {
        const prev = this.pendingMoof;
        this.pendingMoof = undefined;
        this.opts.onFragment({ buffers: [prev.buf], bytes: prev.buf.length, ...prev.info });
      }
      this.pendingMoof = { buf, info: parseMoofVideoInfo(buf, this.videoMeta) };
      return;
    }
    // type === "mdat"
    if (this.pendingMoof) {
      const m = this.pendingMoof;
      this.pendingMoof = undefined;
      this.opts.onFragment({
        buffers: [m.buf, buf],
        bytes: m.buf.length + buf.length,
        ...m.info,
      });
    }
  }
}

// ---------- FFmpeg arguments ----------

export interface SegmentTranscodeOptions {
  /** `libx264` only for `?video=h264`; every other value is an HEVC encoder. */
  encoder: DlnaVideoEncoder | "libx264";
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
  audio?: { ordinal: number; mode: "copy" | "aac"; aacChannels: number };
  transcode?: SegmentTranscodeOptions;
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
  if (input.audio) {
    if (input.audio.mode === "copy") args.push("-c:a", "copy");
    else {
      const ch = input.audio.aacChannels >= 6 ? 6 : 2;
      args.push("-c:a", "aac", "-ac", String(ch), "-b:a", ch === 6 ? "384k" : "192k");
    }
  }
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

/** Parse a host-generated path below /hls/:movieId/. */
export type HlsRequest =
  | { kind: "master" }
  | { kind: "playlist" | "init"; variant: VariantKey }
  | { kind: "segment"; variant: VariantKey; index: number };

export type VariantKey = { audioOrdinal: number; mode: "copy" | "aac" } | { audioOrdinal: null; mode: "none" };

export function parseHlsPath(subPath: string): HlsRequest | null {
  const m = HLS_PATH_RE.exec(subPath);
  if (!m) return null;
  if (subPath === "master.m3u8") return { kind: "master" };
  const variant: VariantKey = m[1] === "noaudio"
    ? { audioOrdinal: null, mode: "none" }
    : { audioOrdinal: Number(m[2]), mode: m[3] as "copy" | "aac" };
  if (m[4] === "index.m3u8") return { kind: "playlist", variant };
  if (m[4] === "init.mp4") return { kind: "init", variant };
  const index = Number(m[5]);
  if (!Number.isSafeInteger(index)) return null;
  return { kind: "segment", variant, index };
}

function variantName(v: VariantKey): string {
  return v.mode === "none" ? "noaudio" : `a${v.audioOrdinal}-${v.mode}`;
}

function audioCodecString(track: AudioPlan, mode: "copy" | "aac", profile?: string): string {
  if (mode === "aac") return "mp4a.40.2";
  const c = track.codec;
  if (/^E-AC-3/.test(c)) return "ec-3";
  if (/^AC-3/.test(c)) return "ac-3";
  if (/he-aacv2/i.test(profile || "")) return "mp4a.40.29";
  if (/he-aac/i.test(profile || "")) return "mp4a.40.5";
  return "mp4a.40.2";
}

// ---------- Worker plumbing ----------

class Semaphore {
  private active = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (e: Error) => void; signal?: AbortSignal; onAbort?: () => void }> = [];

  constructor(private readonly max: number) {}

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

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

function abortError(): Error {
  const e = new Error("Aborted");
  e.name = "AbortError";
  return e;
}

/** Read [start, end] fully into memory (bounded by the caller's range). */
async function readRange(source: WebShareSource, start: number, end: number, signal?: AbortSignal): Promise<Buffer> {
  if (end < start) return Buffer.alloc(0);
  signal?.throwIfAborted();
  const stream = await source.createStream(start, end);
  const want = end - start + 1;
  const chunks: Buffer[] = [];
  let got = 0;
  const onAbort = () => stream.destroy(abortError());
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(got + c.length > want ? c.subarray(0, want - got) : c);
      got += c.length;
      if (got >= want) break;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stream.destroy();
  }
  signal?.throwIfAborted();
  return Buffer.concat(chunks).subarray(0, want);
}

function defaultLaunch(bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec = false): WorkerLaunch {
  // Same Seatbelt profile / Windows AppContainer + Job Object as the DLNA and remux workers:
  // no file or network access; the movie arrives on stdin and output leaves on stdout.
  if (kind === "probe") return launchRemuxTool(bin, args, undefined, PROBE_CPU_LIMIT_SEC, MAC_WORKER_KERNEL_MEMORY_MIB.probe);
  if (kind === "subtitle") return launchRemuxTool(bin, args, undefined, SUBTITLE_CPU_LIMIT_SEC);
  // Continuous HLS segment workers run for the duration of playback (like DLNA live transcodes),
  // so omit the per-process CPU-time cap while keeping Seatbelt/AppContainer + RSS/CPU-rate limits.
  // NVDEC segment transcodes need the --nvdec worker (strict worker + registryRead, see nvdec.ts).
  return launchNvdecWorker(bin, args, kind === "segment" && nvdec ? "nvdec" : undefined);
}

interface Worker {
  proc: ChildProcess;
  stderr(): string;
  exited: Promise<number | null>;
  kill(): void;
}

function startWorker(launch: WorkerLaunch, kind: "probe" | "segment" | "subtitle"): Worker {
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
  watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB[budget], MAC_WORKER_CPU_PERCENT[budget]);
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
function feedWorker(worker: Worker, prefix: Buffer, body: Readable | null, slicer?: BlockSlicer): void {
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

// ---------- Per-movie state ----------

interface MatroskaLayout {
  headerFeed: Buffer;
  segments: HlsSegment[];
  videoTracks: Set<number>;
  size: number;
}

interface MovieEntry {
  key: string;
  plan: Promise<MoviePlan>;
  profile: Map<number, string>;
  layout?: Promise<MatroskaLayout>;
  inits: Map<string, Promise<Buffer>>;
  videoCodecStrings: Map<string, Promise<string | undefined>>;
  /** Hardware decode (VideoToolbox or NVDEC) rejected this movie once; transcode with software decoding from now on. */
  softwareDecode?: boolean;
  /** Matroska subtitle tracks and their indexed blocks (null: not Matroska or unreadable). */
  subIndex?: Promise<MatroskaSubtitleIndex | null>;
}

interface SegmentConsumer {
  stream: PassThrough;
  backpressured: boolean;
  onDrain: () => void;
}

interface BufferedSegment {
  index: number;
  chunks: Buffer[];
  bufferedBytes: number;
  producedBytes: number;
  prefixDropped: boolean;
  complete: boolean;
  hasData: boolean;
  consumers: Set<SegmentConsumer>;
}

interface SegmentWaiter {
  index: number;
  resolve: (stream: Readable) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface ContinuousSessionDeps {
  client: string;
  movieId: string;
  entryKey: string;
  variant: string;
  capKey: string;
  startIndex: number;
  source: WebShareSource;
  layout: MatroskaLayout;
  args: string[];
  /** The segment args decode with NVDEC, so the worker must be the `--nvdec` sandbox. */
  nvdec: boolean;
  /** Windows NVENC: start the split GPU worker set at this segment instead of `args`. */
  startGpu?: (startSeg: HlsSegment) => Worker;
  ffmpegBin: string;
  launch: (bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec?: boolean) => WorkerLaunch;
  acquireSlots: (movieId: string, signal: AbortSignal) => Promise<() => void>;
  onDispose: (session: ContinuousHlsSession) => void;
}

/**
 * One continuous HLS playback pipeline: holds a single source stream (from `startIndex` onward)
 * and a single warm sandboxed FFmpeg worker, groups emitted fMP4 fragments into HLS segments by
 * keyframe PTS, buffers a small bounded rolling window in RAM, and applies native backpressure
 * to FFmpeg's stdout when full.
 */
class ContinuousHlsSession {
  readonly client: string;
  readonly movieId: string;
  readonly entryKey: string;
  readonly variant: string;
  readonly capKey: string;
  readonly startIndex: number;

  private readonly abort = new AbortController();
  private readonly segments = new Map<number, BufferedSegment>();
  private readonly waiters = new Set<SegmentWaiter>();
  private readonly activeStreams = new Set<PassThrough>();
  private producingIndex: number;
  private highestRequested: number;
  private currentHasVideo = false;
  private totalBufferedBytes = 0;
  private hasProducedAny = false;
  private hasServedAny = false;
  private workerEnded = false;
  private closed = false;
  private failed = false;
  private error?: Error;
  private releaseSlotsFn: (() => void) | null = null;
  private worker?: Worker;
  private body?: Readable;
  private parser?: Fmp4FragmentParser;
  private slicerFinished = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: ContinuousSessionDeps) {
    this.client = deps.client;
    this.movieId = deps.movieId;
    this.entryKey = deps.entryKey;
    this.variant = deps.variant;
    this.capKey = deps.capKey;
    this.startIndex = deps.startIndex;
    this.producingIndex = deps.startIndex;
    this.highestRequested = deps.startIndex;
  }

  get holdingSlots(): boolean {
    return this.releaseSlotsFn !== null;
  }

  isIdle(): boolean {
    return this.activeStreams.size === 0 && this.waiters.size === 0;
  }

  matches(client: string, movieId: string, entryKey: string, variant: string, capKey: string): boolean {
    return !this.closed && !this.failed
      && this.client === client
      && this.movieId === movieId
      && this.entryKey === entryKey
      && this.variant === variant
      && this.capKey === capKey;
  }

  canServe(index: number): boolean {
    if (this.closed || this.failed) return false;
    const existing = this.segments.get(index);
    if (existing) return !existing.prefixDropped;
    if (this.workerEnded) return false;
    return index >= this.startIndex
      && index >= this.producingIndex
      && index <= this.highestRequested + SESSION_MAX_AHEAD_SEGMENTS;
  }

  start(): void {
    void this.run().catch((err) => {
      if (!this.closed && !this.failed) this.fail(err instanceof Error ? err : new Error(String(err)));
    });
  }

  readSegment(index: number, signal?: AbortSignal): Promise<Readable> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.closed) return Promise.reject(abortError());
    if (this.failed) return Promise.reject(this.error ?? new Error("Segment failed"));

    this.clearIdleTimer();
    if (index > this.highestRequested) this.highestRequested = index;
    this.evictIfNeeded();
    this.updateBackpressure();

    const seg = this.segments.get(index);
    if (seg && seg.hasData && !seg.prefixDropped) {
      return Promise.resolve(this.createConsumerStream(seg));
    }
    if (this.workerEnded) {
      return Promise.reject(new Error("Segment failed"));
    }

    return new Promise<Readable>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
        if (!this.hasServedAny && this.isIdle()) {
          this.deps.onDispose(this);
        } else {
          this.scheduleIdleIfUnused();
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Segment timed out"));
        if (this.isIdle()) this.deps.onDispose(this);
      }, SEGMENT_FIRST_BYTE_TIMEOUT_MS);
      timer.unref?.();
      const waiter: SegmentWaiter = { index, resolve, reject, cleanup };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.abort.abort();
    const err = abortError();
    for (const w of [...this.waiters]) {
      w.cleanup();
      w.reject(err);
    }
    for (const s of [...this.activeStreams]) {
      s.destroy();
    }
    this.activeStreams.clear();
    this.segments.clear();
    this.totalBufferedBytes = 0;
    this.teardownWorker();
  }

  private async run(): Promise<void> {
    const release = await this.deps.acquireSlots(this.movieId, this.abort.signal);
    if (this.closed || this.abort.signal.aborted) {
      release();
      return;
    }
    this.releaseSlotsFn = release;

    const startSeg = this.deps.layout.segments[this.startIndex];
    const lastSeg = this.deps.layout.segments[this.deps.layout.segments.length - 1];
    const streamEnd = Math.max(startSeg.byteStart, Math.min(this.deps.layout.size, lastSeg.byteEnd) - 1);
    const body = await this.deps.source.createStream(startSeg.byteStart, streamEnd);
    if (this.closed || this.abort.signal.aborted) {
      body.destroy();
      return;
    }
    this.body = body;
    body.on("error", (err) => {
      if (!this.slicerFinished && !this.closed && !this.failed) {
        this.fail(err instanceof Error ? err : new Error("Source stream failed"));
      }
    });

    const worker = this.deps.startGpu
      ? this.deps.startGpu(startSeg)
      : startWorker(this.deps.launch(this.deps.ffmpegBin, this.deps.args, "segment", this.deps.nvdec), "segment");
    if (this.closed || this.abort.signal.aborted) {
      worker.kill();
      body.destroy();
      return;
    }
    this.worker = worker;

    const parser = new Fmp4FragmentParser({
      onFragment: (frag) => this.onFragment(frag),
      shouldPause: () => this.shouldPause(),
    });
    this.parser = parser;

    const parserDone = new Promise<void>((resolve, reject) => {
      parser.once("finish", resolve);
      parser.once("error", reject);
    });
    worker.proc.stdout!.pipe(parser);

    const slicer = new BlockSlicer({
      videoTracks: this.deps.layout.videoTracks,
      startTicks: startSeg.startTicks,
      endTicks: undefined,
      onEnd: () => {
        this.slicerFinished = true;
        body.destroy();
      },
      onIncomplete: (reason) => diagnosticLog("app", `[WebShare] HLS stream from segment ${this.startIndex}: ${reason}`),
    });
    slicer.on("error", (err) => {
      if (!this.closed && !this.failed) {
        this.fail(err instanceof Error ? err : new Error("Matroska parse failed"));
      }
    });
    feedWorker(worker, this.deps.layout.headerFeed, body, slicer);

    // Fail promptly if the worker dies unexpectedly even while stdout is backpressured.
    void worker.exited.then((code) => {
      if (code !== 0 && !this.closed && !this.failed) {
        const stderr = worker.stderr();
        diagnosticLog("app", `[WebShare] HLS segment worker failed (${code}): ${stderr.slice(0, 300)}`);
        this.failWorker(stderr);
      }
    });

    const [, code] = await Promise.all([parserDone, worker.exited]);
    if (this.closed || this.failed) return;
    if (code !== 0) {
      const stderr = worker.stderr();
      diagnosticLog("app", `[WebShare] HLS segment worker failed (${code}): ${stderr.slice(0, 300)}`);
      this.failWorker(stderr);
      return;
    }

    this.workerEnded = true;
    this.releaseSlots();
    this.completeSegment(this.producingIndex);
    // Any remaining waiters are for segments past EOF.
    for (const w of [...this.waiters]) {
      w.cleanup();
      w.reject(new Error("Segment failed"));
    }
    this.scheduleIdleIfUnused();
  }

  private onFragment(frag: Fmp4Fragment): void {
    if (this.closed || this.failed) return;
    this.hasProducedAny = true;
    const segs = this.deps.layout.segments;
    if (
      this.currentHasVideo
      && frag.hasVideo
      && frag.videoIsKey
      && frag.videoPtsSec !== undefined
      && this.producingIndex + 1 < segs.length
    ) {
      const nextTargetPts = HLS_TIMESTAMP_OFFSET_SEC + segs[this.producingIndex + 1].start;
      if (frag.videoPtsSec >= nextTargetPts - BOUNDARY_TOLERANCE_SEC) {
        this.completeSegment(this.producingIndex);
        this.producingIndex += 1;
        this.currentHasVideo = false;
      }
    }

    const idx = this.producingIndex;
    let seg = this.segments.get(idx);
    if (!seg) {
      seg = {
        index: idx,
        chunks: [],
        bufferedBytes: 0,
        producedBytes: 0,
        prefixDropped: false,
        complete: false,
        hasData: false,
        consumers: new Set(),
      };
      this.segments.set(idx, seg);
    }

    seg.producedBytes += frag.bytes;
    const layoutSeg = segs[idx];
    const limit = Math.ceil((layoutSeg.byteEnd - layoutSeg.byteStart) * 2) + 64 * 1024 * 1024;
    if (seg.producedBytes > limit) {
      diagnosticLog("app", "[WebShare] HLS segment output exceeded its budget");
      this.fail(new Error("Segment failed"));
      return;
    }

    seg.hasData = true;
    if (frag.hasVideo) this.currentHasVideo = true;

    for (const c of seg.consumers) {
      for (const buf of frag.buffers) {
        if (!c.stream.write(buf)) c.backpressured = true;
      }
    }
    if (!seg.prefixDropped) {
      for (const buf of frag.buffers) seg.chunks.push(buf);
      seg.bufferedBytes += frag.bytes;
      this.totalBufferedBytes += frag.bytes;
    }

    this.fulfillWaiters(seg);
    this.evictIfNeeded();
  }

  private completeSegment(index: number): void {
    const seg = this.segments.get(index);
    if (!seg || seg.complete) return;
    seg.complete = true;
    for (const c of seg.consumers) {
      c.stream.off("drain", c.onDrain);
      c.stream.end();
    }
    seg.consumers.clear();
    if (!seg.hasData) {
      for (const w of [...this.waiters]) {
        if (w.index !== index) continue;
        w.cleanup();
        w.reject(new Error("Segment failed"));
      }
    }
    this.evictIfNeeded();
  }

  private fulfillWaiters(seg: BufferedSegment): void {
    if (!seg.hasData || seg.prefixDropped) return;
    for (const w of [...this.waiters]) {
      if (w.index !== seg.index) continue;
      w.cleanup();
      w.resolve(this.createConsumerStream(seg));
    }
  }

  private createConsumerStream(seg: BufferedSegment): PassThrough {
    const stream = new PassThrough({ highWaterMark: 1024 * 1024 });
    this.activeStreams.add(stream);
    this.hasServedAny = true;
    this.clearIdleTimer();
    let consumer: SegmentConsumer | undefined;
    const cleanup = once(() => {
      this.activeStreams.delete(stream);
      if (consumer) {
        seg.consumers.delete(consumer);
        stream.off("drain", consumer.onDrain);
      }
      this.evictIfNeeded();
      this.updateBackpressure();
      this.scheduleIdleIfUnused();
    });
    stream.once("close", cleanup);
    stream.once("end", cleanup);
    if (!seg.complete) {
      const c: SegmentConsumer = {
        stream,
        backpressured: false,
        onDrain: () => {
          c.backpressured = false;
          this.updateBackpressure();
        },
      };
      consumer = c;
      stream.on("drain", c.onDrain);
      seg.consumers.add(c);
    }
    for (const chunk of seg.chunks) {
      if (!stream.write(chunk) && consumer) consumer.backpressured = true;
    }
    if (seg.complete) {
      stream.end();
    }
    this.evictIfNeeded();
    this.updateBackpressure();
    return stream;
  }

  private hasWaiterFor(index: number): boolean {
    for (const w of this.waiters) if (w.index === index) return true;
    return false;
  }

  private evictIfNeeded(): void {
    // 1. Always drop completed segments older than the retained behind window.
    const minRetain = this.highestRequested - SESSION_RETAIN_BEHIND;
    for (const [idx, seg] of this.segments) {
      if (idx < minRetain && seg.complete && !this.hasWaiterFor(idx)) {
        this.totalBufferedBytes -= seg.bufferedBytes;
        this.segments.delete(idx);
      }
    }
    if (this.totalBufferedBytes < SESSION_MAX_BUFFER_BYTES) return;

    // 2. Under RAM pressure, drop any segment behind highestRequested (including retained-behind).
    for (const [idx, seg] of this.segments) {
      if (this.totalBufferedBytes < SESSION_MAX_BUFFER_BYTES) return;
      if (idx < this.highestRequested && seg.consumers.size === 0 && !this.hasWaiterFor(idx)) {
        this.totalBufferedBytes -= seg.bufferedBytes;
        this.segments.delete(idx);
      }
    }
    if (this.totalBufferedBytes < SESSION_MAX_BUFFER_BYTES) return;

    // 3. If the currently streaming segment alone exceeds the RAM cap, drop already-pushed chunks
    //    so live delivery never deadlocks on the RAM cap (re-requesting it will seek-restart).
    const active = this.segments.get(this.highestRequested);
    if (active && active.bufferedBytes > 0 && !this.hasWaiterFor(active.index)) {
      if (active.consumers.size > 0) {
        this.totalBufferedBytes -= active.bufferedBytes;
        active.chunks = [];
        active.bufferedBytes = 0;
        active.prefixDropped = true;
      } else if (active.complete && this.hasServedAny) {
        this.totalBufferedBytes -= active.bufferedBytes;
        this.segments.delete(active.index);
      }
    }
  }

  private shouldPause(): boolean {
    if (this.closed || this.failed) return false;
    const current = this.segments.get(this.producingIndex);
    if (current) {
      for (const c of current.consumers) {
        if (c.backpressured) return true;
      }
    }
    if (this.producingIndex > this.highestRequested + SESSION_PREBUFFER_SEGMENTS) {
      return true;
    }
    if (this.totalBufferedBytes >= SESSION_MAX_BUFFER_BYTES) {
      this.evictIfNeeded();
      if (this.totalBufferedBytes >= SESSION_MAX_BUFFER_BYTES && this.producingIndex > this.highestRequested) {
        return true;
      }
    }
    return false;
  }

  private updateBackpressure(): void {
    if (!this.closed && !this.failed) {
      this.parser?.resumeIfNeeded();
    }
  }

  private failWorker(stderr: string): void {
    const err = new Error("Segment failed") as Error & { startupStderr?: string };
    if (!this.hasProducedAny && stderr) err.startupStderr = stderr;
    this.fail(err);
  }

  private fail(err: Error): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.error = err;
    this.clearIdleTimer();
    this.abort.abort();
    for (const w of [...this.waiters]) {
      w.cleanup();
      w.reject(err);
    }
    for (const seg of this.segments.values()) {
      for (const c of seg.consumers) {
        c.stream.off("drain", c.onDrain);
        c.stream.destroy(err);
      }
      seg.consumers.clear();
    }
    this.segments.clear();
    this.totalBufferedBytes = 0;
    this.teardownWorker();
    this.deps.onDispose(this);
  }

  private teardownWorker(): void {
    if (this.parser) {
      this.parser.destroy();
      this.parser = undefined;
    }
    if (this.worker) {
      this.worker.kill();
      this.worker = undefined;
    }
    if (this.body) {
      this.body.destroy();
      this.body = undefined;
    }
    this.releaseSlots();
  }

  private releaseSlots(): void {
    if (this.releaseSlotsFn) {
      const fn = this.releaseSlotsFn;
      this.releaseSlotsFn = null;
      fn();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleIfUnused(): void {
    if (this.closed || this.failed || !this.isIdle() || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.closed && this.isIdle()) this.deps.onDispose(this);
    }, SESSION_IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }
}

export interface HlsCallOptions {
  signal?: AbortSignal;
  /** Who asked (device id); used to cancel that client's stale work after a seek. */
  client?: string;
}

/**
 * The media side of Web Sharing: movie info, HLS playlists/segments and WebVTT subtitles.
 * web-share.ts calls it through the WebShareStreaming interface and stays free of FFmpeg details.
 */
export class WebShareHls implements WebShareStreaming {
  private readonly movies = new Map<string, MovieEntry>();
  private readonly global: Semaphore;
  private readonly perMovie = new Map<string, Semaphore>();
  private readonly sessions = new Set<ContinuousHlsSession>();
  private readonly subs = new SubtitleCache();
  private readonly subJobs = new Map<string, Promise<string>>();
  private readonly classifications = new Map<string, WebShareClassification>();

  constructor(private readonly opts: WebShareHlsOptions) {
    this.global = new Semaphore(opts.maxConcurrentWorkers ?? DEFAULT_MAX_WORKERS);
    if (!opts.detectEncoder && this.gpuWorkers()) prewarmLiveGpu(opts.ffmpegPath ?? findFfmpeg());
  }

  /** Cancel all work and drop caches (sharing stopped). The instance stays usable. */
  close(): void {
    for (const s of [...this.sessions]) this.dropSession(s);
    this.movies.clear();
    this.subs.clear();
    this.subJobs.clear();
  }

  /** Classification from a completed probe, for the library listing (undefined until probed). */
  cachedClassification(movieId: string): WebShareClassification | undefined {
    return this.classifications.get(movieId);
  }

  // ----- public API used by web-share.ts -----

  async movieInfo(movieId: string, call: HlsCallOptions = {}): Promise<WebShareMovieInfo | null> {
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    const entry = this.entry(movieId, source);
    const plan = await entry.plan;
    const sidecars = await this.sidecars(movieId);
    const readable = await this.readableSubtitleOrdinals(entry, source, plan, call.signal);
    call.signal?.throwIfAborted();
    const delivery = plan.classification.delivery ?? (plan.container === "MP4" || plan.container === "M4V" ? "original" : "hls");
    const info: WebShareMovieInfo = {
      movieId,
      delivery,
      audioTracks: plan.audio.map(({ id, label, language, default: def, codec, channels, delivered }) => ({
        id, label, codec, delivered,
        ...(language ? { language } : {}),
        ...(def ? { default: true } : {}),
        ...(channels ? { channels } : {}),
      })),
      subtitleTracks: [
        ...plan.subtitles.map(({ id, label, language, default: def, forced, available, ordinal }) => ({
          id, label, available: available || readable.has(ordinal),
          ...(language ? { language } : {}),
          ...(def ? { default: true } : {}),
          ...(forced ? { forced: true } : {}),
        })),
        // Sidecar files are plain text, so they are available even when the movie streams from Drive.
        ...sidecars.map(({ id, label, language, forced }) => ({
          id, label, available: true,
          ...(language ? { language } : {}),
          ...(forced ? { forced: true } : {}),
        })),
      ],
      playback: playbackInfoFor(plan),
    };
    if (plan.video && delivery === "hls") {
      const v = plan.video;
      info.sourceVideo = {
        codec: v.codec,
        ...(v.width ? { width: v.width } : {}),
        ...(v.height ? { height: v.height } : {}),
        ...(v.frameRate ? { frameRate: v.frameRate } : {}),
        ...(v.is10Bit ? { is10Bit: true } : {}),
        ...(v.videoRange ? { range: v.videoRange } : {}),
      };
    }
    if (plan.classification.playable && delivery === "hls") {
      const cap = this.activeCapDecision(plan, "auto");
      if (cap) {
        const parts: string[] = [];
        if (cap.scale && cap.maxResolution > 0) parts.push(`${cap.maxResolution}p`);
        if (cap.maxBitrateMbps > 0) parts.push(`${Math.round(cap.maxBitrateMbps)} Mbps`);
        info.playback.mode = "transcoded";
        info.playback.deliveredVideoCodec = "HEVC";
        info.playback.reason = `Capped to ${parts.join(" · ")} (TV Sharing limit)`;
      }
      try {
        await this.layout(entry, source, plan, call.signal, movieId);
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        const message = (err as Error).message;
        info.playback.reason = `Cannot stream: ${LAYOUT_REASONS.test(message) ? message : "the movie's index could not be read"}`;
      }
    }
    return info;
  }

  async hls(movieId: string, subPath: string, query: URLSearchParams, call: HlsCallOptions = {}): Promise<WebShareStreamResult | null> {
    const req = parseHlsPath(subPath);
    if (!req) return null;
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    const entry = this.entry(movieId, source);
    const plan = await entry.plan;
    if (!plan.classification.playable || plan.classification.delivery !== "hls") return null;
    const quality = parseQuality(query.get("quality"));
    const video = parseVideoFormat(query.get("video"));
    if (!quality || !video) return null;
    const choice: StreamChoice = { quality, video };

    if (req.kind === "master") {
      const audioParam = query.get("audio");
      let track: AudioPlan | undefined;
      if (audioParam !== null && audioParam !== "") {
        track = plan.audio.find((a) => a.id === audioParam);
        if (!track) return null;
      } else {
        track = plan.audio.find((a) => a.default) ?? plan.audio[0];
      }
      const master = await this.masterPlaylist(entry, source, plan, track, choice, call.signal, movieId);
      return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from(master, "utf8") };
    }

    const variant = req.variant;
    if (variant.mode !== "none") {
      const track = plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
      if (!track || !track.variants.includes(variant.mode)) return null;
    } else if (plan.audio.length) {
      return null;
    }
    const layout = await this.layout(entry, source, plan, call.signal, movieId);
    if (req.kind === "playlist") {
      return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from(buildMediaPlaylist(layout.segments, streamQuery(choice)), "utf8") };
    }
    if (req.kind === "init") {
      const init = await this.init(entry, source, plan, layout, variant, choice, call.signal);
      return { contentType: "video/mp4", body: init };
    }
    if (req.kind !== "segment") return null;
    const segment = layout.segments[req.index];
    if (!segment) return null;
    const body = await this.segment(movieId, entry, source, plan, layout, variant, segment, choice, call);
    return { contentType: "video/mp4", body };
  }

  async subtitle(movieId: string, trackId: string, call: HlsCallOptions = {}): Promise<WebShareStreamResult | null> {
    const m = TRACK_ID_RE.exec(trackId);
    if (!m || m[1] === "a") return null;
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    if (m[1] === "sc") return this.sidecarSubtitle(movieId, source, trackId, call);
    const entry = this.entry(movieId, source);
    const plan = await entry.plan;
    const track = plan.subtitles.find((s) => s.id === trackId);
    if (!track) return null;
    const index = await this.subtitleIndex(entry, source, call.signal);
    const indexed = index ? indexedTextOrdinals(index).has(track.ordinal) : false;
    if (!track.available && !indexed) return null;
    const key = `${entry.key}\u0000${track.ordinal}`;
    let vtt = this.subs.get(key);
    if (vtt === undefined) {
      let job = this.subJobs.get(key);
      if (!job) {
        // Indexed Matroska blocks are a few small reads; otherwise FFmpeg reads the whole (local) file.
        job = (indexed && index
          ? extractMatroskaSubtitle((start, end, signal) => readRange(source, start, end, signal), index, track.ordinal)
            .then((srt) => srtToVtt(srt))
            .catch((err) => {
              if (!track.available) throw err;
              diagnosticLog("app", `[WebShare] Indexed subtitle read failed (${(err as Error).message}); extracting with FFmpeg`);
              return this.extractSubtitle(source, track.ordinal);
            })
          : this.extractSubtitle(source, track.ordinal)).finally(() => this.subJobs.delete(key));
        this.subJobs.set(key, job);
      }
      vtt = await waitWithSignal(job, call.signal);
      this.subs.set(key, vtt);
    }
    return { contentType: "text/vtt; charset=utf-8", body: Buffer.from(vtt, "utf8") };
  }

  private async sidecarSubtitle(movieId: string, source: WebShareSource, trackId: string, call: HlsCallOptions): Promise<WebShareStreamResult | null> {
    const track = (await this.sidecars(movieId)).find((t) => t.id === trackId);
    call.signal?.throwIfAborted();
    if (!track) return null;
    // Same prefix as the movie entry key, so a changed movie drops its cached sidecars too.
    const key = `${entryKeyFor(movieId, source)}\u0000${trackId}\u0000${track.label}`;
    let vtt = this.subs.get(key);
    if (vtt === undefined) {
      let job = this.subJobs.get(key);
      if (!job) {
        job = readSidecarVtt(track).finally(() => this.subJobs.delete(key));
        this.subJobs.set(key, job);
      }
      vtt = await waitWithSignal(job, call.signal);
      this.subs.set(key, vtt);
    }
    return { contentType: "text/vtt; charset=utf-8", body: Buffer.from(vtt, "utf8") };
  }

  /** The host's sidecar list, validated; a failing hook only hides sidecars. */
  private async sidecars(movieId: string): Promise<WebShareSidecarSubtitle[]> {
    const list = this.opts.listSidecarSubtitles;
    if (!list) return [];
    let raw: unknown;
    try {
      raw = await list(movieId);
    } catch (err) {
      diagnosticLog("app", `[WebShare] Sidecar subtitles unavailable: ${(err as Error).message}`);
      return [];
    }
    const out: WebShareSidecarSubtitle[] = [];
    const ids = new Set<string>();
    for (const t of Array.isArray(raw) ? raw : []) {
      if (out.length >= MAX_SIDECAR_TRACKS) break;
      if (!t || typeof t !== "object") continue;
      const { id, label, language, forced, readText } = t as WebShareSidecarSubtitle;
      if (typeof id !== "string" || !SIDECAR_ID_RE.test(id) || ids.has(id)) continue;
      if (typeof label !== "string" || !label.trim() || typeof readText !== "function") continue;
      ids.add(id);
      out.push({
        id,
        label: label.trim(),
        ...(typeof language === "string" && language ? { language } : {}),
        ...(forced === true ? { forced: true } : {}),
        readText,
      });
    }
    return out;
  }

  // ----- caches -----

  private entry(movieId: string, source: WebShareSource): MovieEntry {
    const key = entryKeyFor(movieId, source);
    const existing = this.movies.get(movieId);
    if (existing && existing.key === key) {
      this.movies.delete(movieId);
      this.movies.set(movieId, existing);
      return existing;
    }
    if (existing) this.subs.deletePrefix(`${existing.key}\u0000`);
    const profile = new Map<number, string>();
    const plan = this.probe(source, profile).then((p) => {
      this.remember(movieId, p.classification);
      return p;
    });
    const entry: MovieEntry = { key, plan, profile, inits: new Map(), videoCodecStrings: new Map() };
    // A failed probe should not stick forever.
    plan.catch(() => { if (this.movies.get(movieId) === entry) this.movies.delete(movieId); });
    this.movies.set(movieId, entry);
    while (this.movies.size > MOVIE_CACHE_ENTRIES) {
      const oldest = this.movies.keys().next().value as string;
      this.movies.delete(oldest);
    }
    return entry;
  }

  private remember(movieId: string, c: WebShareClassification): void {
    this.classifications.delete(movieId);
    this.classifications.set(movieId, c);
    if (this.classifications.size > 5000) this.classifications.delete(this.classifications.keys().next().value as string);
  }

  /** The Matroska subtitle index of a movie, read once per movie version; null when it has none. */
  private subtitleIndex(entry: MovieEntry, source: WebShareSource, signal?: AbortSignal): Promise<MatroskaSubtitleIndex | null> {
    if (!/\.(mkv|webm)$/i.test(source.name)) return Promise.resolve(null);
    if (!entry.subIndex) {
      entry.subIndex = readMatroskaSubtitleIndex((start, end) => readRange(source, start, end), source.size).catch((err) => {
        diagnosticLog("app", `[WebShare] Subtitle index unavailable: ${(err as Error).message}`);
        return null;
      });
    }
    return waitWithSignal(entry.subIndex, signal);
  }

  /** Embedded subtitle ordinals that can be read without the whole file (indexed Matroska text). */
  private async readableSubtitleOrdinals(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, signal?: AbortSignal): Promise<Set<number>> {
    if (!plan.subtitles.some((s) => !s.available)) return new Set();
    const index = await this.subtitleIndex(entry, source, signal);
    return index ? indexedTextOrdinals(index) : new Set();
  }

  private ffmpeg(): string {
    const bin = this.opts.ffmpegPath ?? findFfmpeg();
    if (!bin) throw new Error("FFmpeg is not available");
    return bin;
  }

  private launch(bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec = false): WorkerLaunch {
    return (this.opts.launch ?? defaultLaunch)(bin, args, kind, nvdec);
  }

  private async probe(source: WebShareSource, profiles: Map<number, string>): Promise<MoviePlan> {
    try {
      return await this.runProbe(source, profiles);
    } catch (err) {
      // MP4 with its index (moov) at the end cannot be probed from a prefix; it still plays as Original.
      if (/\.(mp4|m4v)$/i.test(source.name) && !/blocked/i.test((err as Error).message)) {
        const plan = buildMoviePlan({ streams: [] }, { name: source.name, size: source.size, local: source.local });
        return { ...plan, classification: { playable: true, delivery: "original", badges: [] } };
      }
      throw err;
    }
  }

  private async runProbe(source: WebShareSource, profiles: Map<number, string>): Promise<MoviePlan> {
    const bin = this.opts.ffprobePath ?? findFfprobe();
    if (!bin) throw new Error("FFprobe is not available");
    const prefix = await readRange(source, 0, Math.min(source.size, PROBE_PREFIX_BYTES) - 1);
    // The same passive header gate as playback, before any parser sees the bytes.
    assertVideoHeader(prefix.subarray(0, HEADER_BYTES), source.name);
    const release = await this.acquireGlobal();
    try {
      const worker = startWorker(this.launch(bin, buildProbeArgs(), "probe"), "probe");
      const chunks: Buffer[] = [];
      let length = 0;
      worker.proc.stdout!.on("data", (c: Buffer) => {
        length += c.length;
        if (length > MAX_PROBE_OUTPUT) worker.kill();
        else chunks.push(c);
      });
      const timer = setTimeout(() => worker.kill(), 30_000);
      feedWorker(worker, prefix, null);
      const code = await worker.exited;
      clearTimeout(timer);
      if (code !== 0 || length > MAX_PROBE_OUTPUT) throw new Error("Could not inspect the movie's streams");
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ProbeOutput;
      let ordinal = 0;
      for (const s of parsed.streams ?? []) {
        if (s.codec_type === "audio") {
          if (typeof s.profile === "string") profiles.set(ordinal, s.profile);
          ordinal += 1;
        }
      }
      return buildMoviePlan(parsed, { name: source.name, size: source.size, local: source.local });
    } finally {
      release();
    }
  }

  private layout(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, signal?: AbortSignal, movieId?: string): Promise<MatroskaLayout> {
    if (!entry.layout) {
      entry.layout = readMatroskaLayout(source, plan.durationSec);
      entry.layout.catch((err) => {
        const message = (err as Error).message;
        diagnosticLog("app", `[WebShare] HLS index failed: ${message}`);
        entry.layout = undefined;
        // Messages from readMatroskaLayout are fixed strings (no paths), safe to show as a reason.
        if (movieId && LAYOUT_REASONS.test(message)) {
          this.remember(movieId, { ...plan.classification, playable: false, delivery: undefined, unplayableReason: message });
        }
      });
    }
    return waitWithSignal(entry.layout, signal);
  }

  /** Decide whether the active TV Sharing quality cap requires transcoding this movie. */
  private activeCapDecision(plan: MoviePlan, quality: WebShareQuality): { maxBitrateMbps: number; maxResolution: number; scale: boolean; capKey: string } | null {
    if (quality === "original") return null;
    const raw: WebShareQualityCap | undefined = quality === "auto" ? this.opts.getQualityCap?.() : QUALITY_PRESETS[quality];
    if (!raw) return null;
    const maxBitrateMbps = typeof raw.maxBitrateMbps === "number" && Number.isFinite(raw.maxBitrateMbps) && raw.maxBitrateMbps > 0
      ? raw.maxBitrateMbps
      : 0;
    const maxResolution = raw.maxResolution === 720 || raw.maxResolution === 1080 ? raw.maxResolution : 0;
    const scale = maxResolution > 0 && typeof plan.video?.height === "number" && plan.video.height > maxResolution;
    const overBitrate = maxBitrateMbps > 0 && typeof plan.bitrateKbps === "number" && plan.bitrateKbps > maxBitrateMbps * 1000 * 1.05;
    if (!scale && !overBitrate) return null;
    return { maxBitrateMbps, maxResolution, scale, capKey: `tc-${Math.round(maxBitrateMbps)}-${scale ? maxResolution : 0}` };
  }

  private async resolveTranscode(
    entry: MovieEntry,
    plan: MoviePlan,
    choice: StreamChoice,
  ): Promise<{ options: SegmentTranscodeOptions; capKey: string; nvdecSource?: NvdecSource } | null> {
    const decision = this.activeCapDecision(plan, choice.quality);
    if (choice.video === "h264") return this.resolveH264(plan, decision);
    if (!decision) return null;
    const ffmpegBin = this.ffmpeg();
    const detect = this.opts.detectEncoder ?? detectDlnaVideoEncoder;
    let encoder = await detect(ffmpegBin);
    let gpu: LiveGpuVideoPlan | undefined;
    if (encoder === "hevc_nvenc" && this.gpuWorkers()) {
      // NVENC runs only on validated raw frames; unsupported geometry uses the software encoder.
      gpu = (plan.video && liveGpuVideoPlan(liveVideoFromPlan(plan.video), decision.scale ? decision.maxResolution : 0, "fast_bilinear")) || undefined;
      if (!gpu) encoder = "libx265";
    }
    const hardwareDecode = encoder === "hevc_videotoolbox" && !entry.softwareDecode && canDecodeWithVideoToolbox(plan.video);
    const nvdecSource = encoder === "hevc_nvenc" && !entry.softwareDecode ? nvdecSourceFor(plan) : undefined;
    const selectNvdec = this.opts.selectNvdec ?? selectNvdecDecode;
    const hwDecode = nvdecSource ? await selectNvdec(ffmpegBin, encoder, nvdecSource) : undefined;
    const decodeTag = (hardwareDecode ? "-vtdec" : hwDecode === "nvdec" ? "-nvdec" : "") + (gpu ? "-gpu" : "");
    return {
      capKey: `${decision.capKey}-${encoder}${decodeTag}`,
      ...(hwDecode === "nvdec" && nvdecSource ? { nvdecSource } : {}),
      options: {
        encoder,
        maxBitrateMbps: decision.maxBitrateMbps,
        maxResolution: decision.maxResolution,
        scale: decision.scale,
        is10Bit: plan.video?.is10Bit === true,
        colorPrimaries: plan.video?.colorPrimaries,
        colorTransfer: plan.video?.colorTransfer,
        colorSpace: plan.video?.colorSpace,
        colorRange: plan.video?.colorRange,
        ...(hardwareDecode ? { width: plan.video!.width, height: plan.video!.height, hardwareDecode } : {}),
        ...(hwDecode ? { hwDecode } : {}),
        ...(gpu ? { gpu } : {}),
      },
    };
  }

  /**
   * `?video=h264`: always a libx264 transcode, capped at 1080p / H264_MAX_BITRATE_MBPS (or the quality
   * choice when lower), tone-mapped to SDR when the source is HDR and FFmpeg has the filters.
   */
  private async resolveH264(
    plan: MoviePlan,
    decision: { maxBitrateMbps: number; maxResolution: number } | null,
  ): Promise<{ options: SegmentTranscodeOptions; capKey: string }> {
    const maxResolution = decision && decision.maxResolution > 0 ? Math.min(decision.maxResolution, H264_MAX_RESOLUTION) : H264_MAX_RESOLUTION;
    const maxBitrateMbps = decision && decision.maxBitrateMbps > 0 ? Math.min(decision.maxBitrateMbps, H264_MAX_BITRATE_MBPS) : H264_MAX_BITRATE_MBPS;
    const scale = typeof plan.video?.height === "number" && plan.video.height > maxResolution;
    const transfer = hdrTransferOf(plan.video);
    const detect = this.opts.detectToneMap ?? detectToneMapSupport;
    const toneMap = transfer && await detect(this.ffmpeg()) ? transfer : undefined;
    return {
      capKey: `h264-${Math.round(maxBitrateMbps)}-${scale ? maxResolution : 0}${toneMap ? `-sdr${toneMap}` : ""}`,
      options: {
        encoder: "libx264",
        maxBitrateMbps,
        maxResolution,
        scale,
        is10Bit: plan.video?.is10Bit === true,
        colorPrimaries: plan.video?.colorPrimaries,
        colorTransfer: plan.video?.colorTransfer,
        colorSpace: plan.video?.colorSpace,
        colorRange: plan.video?.colorRange,
        ...(toneMap ? { toneMap } : {}),
      },
    };
  }

  private gpuWorkers(): boolean {
    return this.opts.gpuWorkers ?? (process.platform === "win32" && !this.opts.launch);
  }

  /** Windows NVENC: one split GPU transcode from `startSeg` (see gpu-live.ts). */
  private startGpuWorker(plan: MoviePlan, variant: VariantKey, transcode: SegmentTranscodeOptions, startSeg: HlsSegment): Worker {
    const track = variant.mode === "none" ? undefined : plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
    const gpu = transcode.gpu;
    if (!gpu || !plan.video) throw new Error("GPU transcode without a GPU plan");
    return gpuWorker(startHlsGpuTranscode({
      bin: this.ffmpeg(),
      video: liveVideoFromPlan(plan.video),
      transcode: { ...transcode, gpu },
      audio: track && variant.mode !== "none" ? { ordinal: track.ordinal, mode: variant.mode, aacChannels: track.aacChannels } : undefined,
      startSec: startSeg.start,
      durationSec: plan.durationSec,
    }));
  }

  private async masterPlaylist(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, track: AudioPlan | undefined, choice: StreamChoice, signal?: AbortSignal, movieId?: string): Promise<string> {
    const layout = await this.layout(entry, source, plan, signal, movieId);
    const tc = await this.resolveTranscode(entry, plan, choice);
    const capKey = tc?.capKey ?? "copy";
    const first: VariantKey = track ? { audioOrdinal: track.ordinal, mode: track.variants[0] } : { audioOrdinal: null, mode: "none" };
    let codecJob = entry.videoCodecStrings.get(capKey);
    if (!codecJob) {
      codecJob = this.init(entry, source, plan, layout, first, choice).then(videoCodecString);
      entry.videoCodecStrings.set(capKey, codecJob);
      codecJob.catch(() => { entry.videoCodecStrings.delete(capKey); });
    }
    const video = await waitWithSignal(codecJob, signal);
    if (!video) throw new Error("Unknown video codec configuration");
    const avg = tc && tc.options.maxBitrateMbps > 0
      ? Math.round(tc.options.maxBitrateMbps * 800_000)
      : plan.bitrateKbps ? plan.bitrateKbps * 1000 : 20_000_000;
    let outWidth = plan.video?.width;
    let outHeight = plan.video?.height;
    if (tc?.options.scale && tc.options.maxResolution > 0 && outWidth && outHeight && outHeight > tc.options.maxResolution) {
      const ratio = tc.options.maxResolution / outHeight;
      outHeight = tc.options.maxResolution;
      outWidth = Math.max(2, Math.round((outWidth * ratio) / 2) * 2);
    }
    const variants: MasterVariant[] = [];
    const modes: Array<"copy" | "aac" | "none"> = track ? track.variants : ["none"];
    for (const mode of modes) {
      const key: VariantKey = mode === "none" ? { audioOrdinal: null, mode } : { audioOrdinal: track!.ordinal, mode };
      const codecs = track && mode !== "none"
        ? `${video},${audioCodecString(track, mode, entry.profile.get(track.ordinal))}`
        : video;
      variants.push({
        path: `${variantName(key)}/index.m3u8${streamQuery(choice)}`,
        codecs,
        bandwidth: avg * 1.5,
        averageBandwidth: avg,
        width: outWidth,
        height: outHeight,
        frameRate: plan.video?.frameRate,
        videoRange: tc?.options.toneMap ? "SDR" : plan.video?.videoRange,
      });
    }
    return buildMasterPlaylist(variants);
  }

  private semaphoreFor(movieId: string): Semaphore {
    let s = this.perMovie.get(movieId);
    if (!s) this.perMovie.set(movieId, (s = new Semaphore(this.opts.maxWorkersPerMovie ?? DEFAULT_MAX_WORKERS_PER_MOVIE)));
    return s;
  }

  private async init(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, choice: StreamChoice, signal?: AbortSignal): Promise<Buffer> {
    const tc = await this.resolveTranscode(entry, plan, choice);
    const cacheKey = `${variantName(variant)}|${tc?.capKey ?? "copy"}`;
    let job = entry.inits.get(cacheKey);
    if (!job) {
      job = this.makeInit(source, plan, layout, variant, tc?.options).catch((err) => {
        if (tc?.options.hardwareDecode) {
          // The init doubles as the VideoToolbox trial: the vld path has no software fallback,
          // so a rejected stream (unsupported profile, older Mac) switches this movie to software decode.
          diagnosticLog("app", `[WebShare] VideoToolbox decode failed; using software decode: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
          entry.softwareDecode = true;
          return this.init(entry, source, plan, layout, variant, choice);
        }
        const stderr = (err as { stderr?: string } | null)?.stderr ?? (err instanceof Error ? err.message : String(err));
        if (tc?.options.hwDecode === "nvdec" && tc.nvdecSource && isNvdecStartupError(stderr)) {
          reportNvdecStartupFailure(this.ffmpeg(), tc.nvdecSource);
          entry.softwareDecode = true;
          return this.init(entry, source, plan, layout, variant, choice);
        }
        throw err;
      });
      entry.inits.set(cacheKey, job);
      job.catch(() => entry.inits.delete(cacheKey));
    }
    return waitWithSignal(job, signal);
  }

  private dropSession(session: ContinuousHlsSession): void {
    this.sessions.delete(session);
    session.destroy();
  }

  private evictIdleSession(movieId?: string): boolean {
    for (const session of this.sessions) {
      if (movieId !== undefined && session.movieId !== movieId) continue;
      if (session.holdingSlots && session.isIdle()) {
        this.dropSession(session);
        return true;
      }
    }
    return false;
  }

  private acquireGlobal(signal?: AbortSignal): Promise<() => void> {
    while (!this.global.hasAvailable()) {
      if (!this.evictIdleSession()) break;
    }
    return this.global.acquire(signal);
  }

  private async acquireSessionSlots(movieId: string, signal: AbortSignal): Promise<() => void> {
    const movieSem = this.semaphoreFor(movieId);
    while (!movieSem.hasAvailable()) {
      if (!this.evictIdleSession(movieId)) break;
    }
    const releaseMovie = await movieSem.acquire(signal);
    try {
      const releaseGlobal = await this.acquireGlobal(signal);
      return once(() => {
        releaseGlobal();
        releaseMovie();
      });
    } catch (err) {
      releaseMovie();
      throw err;
    }
  }

  private async makeInit(source: WebShareSource, plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, transcode?: SegmentTranscodeOptions): Promise<Buffer> {
    const seg = layout.segments[0];
    const end = Math.min(seg.byteEnd, seg.byteStart + INIT_INPUT_BYTES) - 1;
    const release = await this.acquireGlobal();
    const abort = new AbortController();
    try {
      const body = await source.createStream(seg.byteStart, end);
      const worker = transcode?.gpu
        ? this.startGpuWorker(plan, variant, transcode, seg)
        : startWorker(this.launch(this.ffmpeg(), this.segmentArgs(plan, variant, transcode), "segment",
          usesNvdec(transcode)), "segment");
      const timer = setTimeout(() => abort.abort(), SEGMENT_FIRST_BYTE_TIMEOUT_MS);
      abort.signal.addEventListener("abort", () => { worker.kill(); body.destroy(); }, { once: true });
      let out = Buffer.alloc(0);
      let init: Buffer | undefined;
      worker.proc.stdout!.on("data", (c: Buffer) => {
        if (init) return;
        out = Buffer.concat([out, c]);
        init = extractInitSegment(out);
        if (init || out.length > MAX_INIT_BYTES) worker.kill();
      });
      feedWorker(worker, layout.headerFeed, body, new BlockSlicer({ videoTracks: layout.videoTracks, endTicks: layout.segments[1]?.startTicks, onEnd: () => body.destroy() }));
      await worker.exited;
      clearTimeout(timer);
      if (!init) {
        const stderr = worker.stderr();
        const err = new Error(`Could not prepare the stream${stderr ? `: ${stderr.slice(0, 200)}` : ""}`) as Error & { stderr?: string };
        if (stderr) err.stderr = stderr;
        throw err;
      }
      return init;
    } finally {
      abort.abort();
      release();
    }
  }

  private segmentArgs(plan: MoviePlan, variant: VariantKey, transcode?: SegmentTranscodeOptions): string[] {
    const track = variant.mode === "none" ? undefined : plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
    return buildSegmentArgs({
      videoCodec: plan.video?.codec ?? "",
      ...(track && variant.mode !== "none" ? { audio: { ordinal: track.ordinal, mode: variant.mode, aacChannels: track.aacChannels } } : {}),
      ...(transcode ? { transcode } : {}),
    });
  }

  private async segment(
    movieId: string,
    entry: MovieEntry,
    source: WebShareSource,
    plan: MoviePlan,
    layout: MatroskaLayout,
    variant: VariantKey,
    seg: HlsSegment,
    choice: StreamChoice,
    call: HlsCallOptions,
  ): Promise<Readable> {
    call.signal?.throwIfAborted();
    const entryKey = entry.key;
    const tc = await this.resolveTranscode(entry, plan, choice);
    call.signal?.throwIfAborted();
    const capKey = tc?.capKey ?? "copy";
    const vName = variantName(variant);
    const client = call.client ?? "";

    let session: ContinuousHlsSession | undefined;
    for (const existing of [...this.sessions]) {
      if (existing.matches(client, movieId, entryKey, vName, capKey) && existing.canServe(seg.index)) {
        session = existing;
        // Refresh LRU order.
        this.sessions.delete(existing);
        this.sessions.add(existing);
        continue;
      }
      if (client !== "" && existing.client === client) {
        // Seek, movie change, variant change, or quality-cap change for this client.
        this.dropSession(existing);
      } else if (client === "" && existing.matches("", movieId, entryKey, vName, capKey)) {
        // Anonymous request sought outside its previous continuous session's window.
        this.dropSession(existing);
      }
    }

    if (!session) {
      const ffmpegBin = this.ffmpeg();
      const args = this.segmentArgs(plan, variant, tc?.options);
      session = new ContinuousHlsSession({
        client,
        movieId,
        entryKey,
        variant: vName,
        capKey,
        startIndex: seg.index,
        source,
        layout,
        args,
        nvdec: usesNvdec(tc?.options),
        ...(tc?.options.gpu ? { startGpu: (startSeg: HlsSegment) => this.startGpuWorker(plan, variant, tc.options, startSeg) } : {}),
        ffmpegBin,
        launch: (bin, a, kind, nvdec) => this.launch(bin, a, kind, nvdec),
        acquireSlots: (mId, signal) => this.acquireSessionSlots(mId, signal),
        onDispose: (s) => this.dropSession(s),
      });
      this.sessions.add(session);
      session.start();
    }

    try {
      return await session.readSegment(seg.index, call.signal);
    } catch (err) {
      const stderr = (err as { startupStderr?: string } | null)?.startupStderr;
      if (tc?.options.hwDecode === "nvdec" && tc.nvdecSource && stderr && isNvdecStartupError(stderr)) {
        reportNvdecStartupFailure(this.ffmpeg(), tc.nvdecSource);
        entry.softwareDecode = true;
        return this.segment(movieId, entry, source, plan, layout, variant, seg, choice, call);
      }
      throw err;
    }
  }

  private async extractSubtitle(source: WebShareSource, ordinal: number): Promise<string> {
    const release = await this.acquireGlobal();
    const abort = new AbortController();
    try {
      const body = await source.createStream(0, source.size - 1);
      const worker = startWorker(this.launch(this.ffmpeg(), buildSubtitleArgs(ordinal, "matroska,webm,mov"), "subtitle"), "subtitle");
      abort.signal.addEventListener("abort", () => { worker.kill(); body.destroy(); }, { once: true });
      const timer = setTimeout(() => abort.abort(), SUBTITLE_TIMEOUT_MS);
      const chunks: Buffer[] = [];
      let length = 0;
      worker.proc.stdout!.on("data", (c: Buffer) => {
        length += c.length;
        if (length > MAX_SUBTITLE_BYTES) abort.abort();
        else chunks.push(c);
      });
      feedWorker(worker, Buffer.alloc(0), body);
      const code = await worker.exited;
      clearTimeout(timer);
      if (code !== 0 || abort.signal.aborted) throw new Error("Could not extract subtitles");
      return srtToVtt(Buffer.concat(chunks).toString("utf8"));
    } finally {
      abort.abort();
      release();
    }
  }
}

/** Matches buildSegmentArgs: NVDEC input args are added only for `hevc_nvenc` + `hwDecode: "nvdec"`. */
function usesNvdec(tc: SegmentTranscodeOptions | undefined): boolean {
  return tc?.encoder === "hevc_nvenc" && tc.hwDecode === "nvdec";
}

function liveVideoFromPlan(v: NonNullable<MoviePlan["video"]>): LiveVideoSource {
  return {
    width: v.width,
    height: v.height,
    is10Bit: v.is10Bit === true,
    frameRate: v.frameRate,
    frameRateRational: v.frameRateRational,
    sampleAspectRatio: v.sampleAspectRatio,
    colorPrimaries: v.colorPrimaries,
    colorTransfer: v.colorTransfer,
    colorSpace: v.colorSpace,
    colorRange: v.colorRange,
    hdr10: v.hdr10,
  };
}

/** Rate control shared by the single-process and GPU segment transcodes. */
function hlsRateArgs(tc: SegmentTranscodeOptions): string[] {
  const maxMbps = tc.maxBitrateMbps > 0 ? Math.max(4, Math.min(200, Math.round(tc.maxBitrateMbps))) : 0;
  const targetMbps = maxMbps > 0 ? Math.max(3, Math.round(maxMbps * 0.8)) : 0;
  return maxMbps > 0
    ? ["-b:v", `${targetMbps}M`, "-maxrate", `${maxMbps}M`, "-bufsize", `${maxMbps * 2}M`]
    : tc.encoder === "hevc_videotoolbox"
      ? ["-q:v", "65"]
      : ["-crf", "23"];
}

/** fMP4 output options shared by the single-process segment worker and the GPU strict muxer. */
function hlsFmp4OutputArgs(): string[] {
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

/**
 * Windows Web Sharing GPU transcode from one segment on: the same output as buildSegmentArgs
 * (HEVC `hvc1` + one audio track in fMP4, source timestamps + HLS_TIMESTAMP_OFFSET_SEC), split
 * across the GPU worker set. The strict worker keeps source timestamps (`-copyts`), the decoder's
 * frame grid starts at the segment's keyframe and the muxer places the NVENC output there.
 */
export function startHlsGpuTranscode(o: {
  bin: string;
  video: LiveVideoSource;
  transcode: SegmentTranscodeOptions & { gpu: LiveGpuVideoPlan };
  audio?: { ordinal: number; mode: "copy" | "aac"; aacChannels: number };
  startSec: number;
  durationSec?: number;
}): LiveGpuTranscode {
  const { transcode: tc } = o;
  const channels = o.audio && o.audio.aacChannels >= 6 ? 6 : 2;
  const startSec = Number.isFinite(o.startSec) && o.startSec > 0 ? o.startSec : 0;
  const rate = tc.maxBitrateMbps > 0 ? hlsRateArgs(tc) : ["-cq", "23", "-b:v", "0"];
  return new LiveGpuTranscode({
    bin: o.bin,
    decoder: tc.hwDecode === "nvdec" ? "nvdec" : "cpu",
    source: { formats: HLS_INPUT_FORMATS, inputArgs: ["-f", "matroska"], copyts: true },
    videoOrdinal: 0,
    video: tc.gpu,
    startSec,
    audio: o.audio ? {
      ordinal: o.audio.ordinal,
      codecArgs: o.audio.mode === "copy" ? ["-c:a", "copy"] : ["-c:a", "aac", "-ac", String(channels), "-b:a", channels === 6 ? "384k" : "192k"],
    } : undefined,
    encoderArgs: liveNvencArgs(o.video, tc.gpu.geometry, rate),
    // hvc1 (parameter sets in the sample entry) is what Safari requires for HEVC in MP4.
    muxerArgs: liveMuxerArgs(Boolean(o.audio), startSec, ["-tag:v", "hvc1", ...hlsFmp4OutputArgs()]),
    durationSec: o.durationSec,
  });
}

function gpuWorker(transcode: LiveGpuTranscode): Worker {
  transcode.stdin.on("error", () => { /* EPIPE once the source worker has what it needs */ });
  const exited = new Promise<number | null>((resolve) => transcode.once("close", (code: number | null) => resolve(code)));
  return {
    proc: transcode as unknown as ChildProcess,
    stderr: () => transcode.diagnostics(),
    exited,
    kill: () => { transcode.kill(); },
  };
}

function nvdecSourceFor(plan: MoviePlan): NvdecSource | undefined {
  const v = plan.video;
  if (!v || !v.codec || !v.width || !v.height) return undefined;
  return {
    codec: v.codec,
    is10Bit: v.is10Bit === true,
    pixelFormat: v.pixelFormat,
    width: v.width,
    height: v.height,
  };
}

function entryKeyFor(movieId: string, source: WebShareSource): string {
  return `${movieId}|${source.version ?? ""}|${source.size}|${source.name}`;
}

/** `?quality=` value; missing or empty means "auto". Unknown values are rejected (null). */
export function parseQuality(value: string | null): WebShareQuality | null {
  if (value === null || value === "" || value === "auto") return "auto";
  return value === "original" || value === "1080p" || value === "720p" ? value : null;
}

/** Quality and video format the browser asked for in the master URL. */
export interface StreamChoice {
  quality: WebShareQuality;
  video: WebShareVideoFormat;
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

async function readSidecarVtt(track: WebShareSidecarSubtitle): Promise<string> {
  let text: unknown;
  try {
    text = await track.readText();
  } catch {
    throw new Error("Could not read subtitles");
  }
  if (typeof text !== "string" || text.length > MAX_SIDECAR_SRT_CHARS) throw new Error("Could not read subtitles");
  const vtt = srtToVtt(text);
  if (Buffer.byteLength(vtt, "utf8") > MAX_SUBTITLE_BYTES) throw new Error("Subtitles are too large");
  return vtt;
}

function waitWithSignal<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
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

// ---------- Matroska index loading ----------

/**
 * Reads what on-demand HLS needs from a Matroska file with a few bounded range reads: the EBML
 * header, Info and Tracks (fed to every segment worker in front of its clusters, with the Segment
 * size set to unknown), the first Cluster offset, and the Cues, wherever they are: named by the
 * SeekHead (possibly via a second SeekHead), before the first cluster, or appended by Lumex's
 * streaming upload (see matroska-index.ts).
 */
export async function readMatroskaLayout(source: WebShareSource, durationSec: number | undefined): Promise<MatroskaLayout> {
  const size = source.size;
  const head = await readRange(source, 0, Math.min(size, HEAD_BYTES) - 1);
  const ebml = elementAt(head, 0);
  if (!ebml || ebml.id !== EBML_ID || ebml.end === undefined) throw new Error("Not a Matroska file");
  const segment = elementAt(head, ebml.end);
  if (!segment || segment.id !== SEGMENT_ID) throw new Error("No Matroska segment");
  const segmentData = segment.data;

  const at = async (offset: number, length: number): Promise<{ buf: Buffer; base: number }> => {
    if (offset + length <= head.length) return { buf: head, base: 0 };
    return { buf: await readRange(source, offset, Math.min(size, offset + length) - 1), base: offset };
  };

  let info: Buffer | undefined;
  let tracks: Buffer | undefined;
  let firstCluster: number | undefined;
  let cuesOffset = matroskaCuesOffset(head);
  const seekHeads: number[] = [];
  let offset = segmentData;
  for (let hop = 0; hop < MAX_LEVEL1_HOPS && offset < size; hop += 1) {
    const { buf, base } = await at(offset, 16);
    const el = elementAt(buf, offset - base, base);
    if (!el) throw new Error("Unreadable Matroska header");
    if (el.id === CLUSTER_ID) { firstCluster = el.offset; break; }
    if (el.end === undefined) throw new Error("Unsupported Matroska layout");
    const total = el.end - el.offset;
    if (el.id === INFO_ID || el.id === TRACKS_ID || el.id === SEEKHEAD_ID || (el.id === CUES_ID && cuesOffset === undefined)) {
      if (el.id === CUES_ID) cuesOffset = el.offset;
      else {
        if (total > MAX_HEADER_ELEMENT_BYTES) throw new Error("Matroska header too large");
        const whole = await at(el.offset, total);
        const bytes = Buffer.from(whole.buf.subarray(el.offset - whole.base, el.end - whole.base));
        if (el.id === INFO_ID) info = bytes;
        else if (el.id === TRACKS_ID) tracks = bytes;
        else seekHeads.push(...seekPositions(bytes, segmentData, SEEKHEAD_ID).filter((p) => p !== el.offset));
        if (el.id === SEEKHEAD_ID && cuesOffset === undefined) cuesOffset = seekPositions(bytes, segmentData, CUES_ID)[0];
      }
    }
    offset = el.end;
  }
  if (!info || !tracks || firstCluster === undefined) throw new Error("Incomplete Matroska header");

  // A SeekHead may point at a second SeekHead (mkvmerge) that names the Cues.
  for (const pos of seekHeads.slice(0, 2)) {
    if (cuesOffset !== undefined || pos <= 0 || pos >= size) break;
    const { buf, base } = await at(pos, 64 * 1024);
    const el = elementAt(buf, pos - base, base);
    if (el?.id === SEEKHEAD_ID && el.end !== undefined && el.end - base <= buf.length) {
      cuesOffset = seekPositions(buf.subarray(pos - base, el.end - base), segmentData, CUES_ID)[0];
    }
  }
  // Lumex streaming uploads append Cues after the last cluster and name them in a trailing SeekHead.
  if (cuesOffset === undefined) {
    const layout = matroskaIndexLayout(head, true);
    if (layout) {
      const tailStart = Math.max(0, size - TAIL_BYTES);
      const tail = await readRange(source, tailStart, size - 1);
      const rel = matroskaAppendedCues(tail, tailStart, layout.segmentData);
      if (rel !== undefined) cuesOffset = segmentData + rel;
    }
  }
  if (cuesOffset === undefined || cuesOffset >= size) throw new Error("No seek index (Cues)");

  const cuesHead = await readRange(source, cuesOffset, Math.min(size, cuesOffset + 16) - 1);
  const cuesEl = elementAt(cuesHead, 0, cuesOffset);
  if (!cuesEl || cuesEl.id !== CUES_ID || cuesEl.end === undefined) throw new Error("Invalid seek index");
  if (cuesEl.end - cuesEl.offset > MAX_CUES_BYTES || cuesEl.end > size) throw new Error("Seek index too large");
  const cuesBytes = await readRange(source, cuesOffset, cuesEl.end - 1);

  // Segment header with unknown size: workers only see the header and their own clusters.
  const segmentHeader = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const headerFeed = Buffer.concat([head.subarray(0, ebml.end), segmentHeader, info, tracks]);
  const segInfo = matroskaSegmentInfo(headerFeed);
  if (!segInfo) throw new Error("Unreadable Matroska tracks");
  const cues = parseMatroskaCues(cuesBytes, segInfo.timestampScale);
  const duration = durationSec ?? infoDuration(info, segInfo.timestampScale);
  if (!duration) throw new Error("Unknown duration");
  const mediaEnd = cuesOffset > firstCluster ? cuesOffset : size;
  const segments = buildSegmentPlan({
    cues,
    segmentData,
    videoTracks: segInfo.videoTracks,
    firstCluster,
    mediaEnd,
    durationSec: duration,
  });
  if (segments.length < 2 && duration > MAX_SEGMENT_SEC_WARN) throw new Error("Seek index has too few entries");
  const longest = Math.max(...segments.map((s) => s.duration));
  if (longest > MAX_SEGMENT_SEC_WARN) diagnosticLog("app", `[WebShare] HLS segment of ${longest.toFixed(1)} s (sparse keyframes or unaligned cues)`);
  return { headerFeed, segments, videoTracks: segInfo.videoTracks, size };
}

const CLUSTER_UNKNOWN_SIZE = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

export interface BlockSlicerOptions {
  videoTracks: Set<number>;
  /** Keep blocks from the video keyframe block with this timestamp on; undefined = from the start. */
  startTicks?: number;
  /** Stop before the video keyframe block with this timestamp; undefined = until the media ends. */
  endTicks?: number;
  /** Called once the slice is complete, so the caller can stop reading the source. */
  onEnd(): void;
  onIncomplete?(reason: string): void;
}

/**
 * Cuts a run of whole Matroska Clusters down to one HLS segment: exactly the blocks from the
 * segment's keyframe block up to (not including) the next segment's keyframe block, in file order.
 * Adjacent segments therefore partition the packets exactly, also when a keyframe sits in the middle
 * of a cluster (FFmpeg's piped output, used by Lumex uploads, does that; so can mkvmerge). Clusters
 * are re-emitted with unknown size and only their Timestamp and blocks (CRC-32, Void, Position and
 * PrevSize are dropped). Reading stops at the first level-1 element that is not a Cluster, so the
 * Void filler, Cues and Tags after the media are never streamed.
 */
export class BlockSlicer extends Transform {
  private pending: Buffer = Buffer.alloc(0);
  private clusterLeft = -1;
  private clusterTs?: number;
  private clusterOpen = false;
  private keeping: boolean;
  private skipped = 0;
  private finished = false;

  constructor(private readonly opts: BlockSlicerOptions) {
    super();
    this.keeping = opts.startTicks === undefined;
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (this.finished) return cb();
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    try {
      this.parse();
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  _flush(cb: TransformCallback): void {
    if (!this.finished && this.opts.endTicks !== undefined) this.opts.onIncomplete?.("source ended before the next keyframe");
    if (!this.finished && !this.keeping) this.opts.onIncomplete?.("segment keyframe not found");
    this.finished = true;
    cb();
  }

  private parse(): void {
    while (!this.finished) {
      const el = elementAt(this.pending, 0);
      if (!el) {
        if (this.pending.length >= 16) throw new Error("Invalid Matroska element");
        return;
      }
      const headerLength = el.data - el.offset;
      if (this.clusterLeft <= 0) {
        // Level 1: only Clusters belong to the media.
        if (el.id !== CLUSTER_ID) return this.finish();
        if (el.size === undefined) throw new Error("Unknown-size clusters are not supported");
        this.consume(headerLength);
        this.clusterLeft = el.size;
        this.clusterTs = undefined;
        this.clusterOpen = false;
        continue;
      }
      if (el.size === undefined || el.size > MAX_BLOCK_BYTES || headerLength + el.size > this.clusterLeft) {
        throw new Error("Invalid Matroska cluster");
      }
      const total = headerLength + el.size;
      if (this.pending.length < total) return;
      const bytes = this.pending.subarray(0, total);
      const body = bytes.subarray(headerLength);
      if (el.id === 0xe7) {
        this.clusterTs = uintBE(body, 0, body.length) ?? 0;
      } else if (el.id === 0xa3 || el.id === 0xa0) {
        const block = this.blockInfo(el.id, body);
        if (block && block.key && this.opts.videoTracks.has(block.track) && this.clusterTs !== undefined) {
          const ticks = this.clusterTs + block.relative;
          if (!this.keeping && ticks === this.opts.startTicks) this.keeping = true;
          else if (this.keeping && ticks === this.opts.endTicks) return this.finish();
        }
        if (this.keeping) {
          if (!this.clusterOpen) {
            this.clusterOpen = true;
            this.push(Buffer.concat([CLUSTER_UNKNOWN_SIZE, Buffer.from([0xe7, 0x88]), u64(this.clusterTs ?? 0)]));
          }
          this.push(Buffer.from(bytes));
        } else if ((this.skipped += total) > BOUNDARY_SLACK_BYTES * 4) {
          throw new Error("Segment keyframe not found");
        }
      }
      this.consume(total);
    }
  }

  private blockInfo(id: number, body: Buffer): { track: number; relative: number; key: boolean } | undefined {
    let block = body;
    let key: boolean | undefined;
    if (id === 0xa0) {
      let found: Buffer | undefined;
      let reference = false;
      for (const child of childElements(body, 0, body.length)) {
        if (child.id === 0xa1) found = body.subarray(child.data, child.end);
        if (child.id === 0xfb) reference = true;
      }
      if (!found) return undefined;
      block = found;
      key = !reference;
    }
    const track = vint(block, 0, false);
    if (!track || block.length < track.length + 3) return undefined;
    const relative = block.readInt16BE(track.length);
    if (key === undefined) key = (block[track.length + 2] & 0x80) !== 0;
    return { track: track.value, relative, key };
  }

  private consume(n: number): void {
    this.pending = this.pending.subarray(n);
    if (this.clusterLeft > 0) this.clusterLeft -= n;
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.pending = Buffer.alloc(0);
    this.push(null);
    this.opts.onEnd();
  }
}

function u64(v: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(v))));
  return b;
}

function seekPositions(seekHead: Buffer, segmentData: number, wantedId: number): number[] {
  const head = elementAt(seekHead, 0);
  if (!head || head.end === undefined) return [];
  const out: number[] = [];
  for (const seek of childElements(seekHead, head.data, Math.min(head.end, seekHead.length))) {
    if (seek.id !== 0x4dbb) continue;
    let id: number | undefined;
    let pos: number | undefined;
    for (const f of childElements(seekHead, seek.data, seek.end!)) {
      if (f.id === 0x53ab) id = uintBE(seekHead, f.data, f.end!);
      if (f.id === 0x53ac) pos = uintBE(seekHead, f.data, f.end!);
    }
    if (id === wantedId && pos !== undefined && Number.isSafeInteger(segmentData + pos)) out.push(segmentData + pos);
  }
  return out;
}

function infoDuration(info: Buffer, timestampScale: number): number | undefined {
  const head = elementAt(info, 0);
  if (!head || head.end === undefined) return undefined;
  for (const f of childElements(info, head.data, Math.min(head.end, info.length))) {
    if (f.id !== 0x4489) continue;
    const len = f.end! - f.data;
    const v = len === 4 ? info.readFloatBE(f.data) : len === 8 ? info.readDoubleBE(f.data) : NaN;
    const sec = (v * timestampScale) / 1e9;
    return Number.isFinite(sec) && sec > 0 ? sec : undefined;
  }
  return undefined;
}

/** Library listing helper: cached probe result when available, else name + cached MediaMeta. */
export function classifyForListing(hls: WebShareHls | null, movieId: string, name: string, meta?: Parameters<typeof classifyWebShareMovie>[0]["meta"]): WebShareClassification {
  return hls?.cachedClassification(movieId) ?? classifyWebShareMovie({ name, meta });
}

export function isValidHlsSubPath(subPath: string): boolean {
  return HLS_PATH_RE.test(subPath);
}

export function isValidTrackId(trackId: string): boolean {
  return TRACK_ID_RE.test(trackId);
}
