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
 * The bundled FFmpeg has no HLS or WebVTT muxer: playlists are written here (web-share-hls-playlist.ts), and
 * subtitles go out as SRT and are converted (web-share-subs.ts). Nothing here leaks Drive paths or URLs: playlists
 * name only host-generated relative paths.
 *
 * This file holds the WebShareHls service. Its parts live in web-share-hls-matroska.ts (EBML, Cues, BlockSlicer),
 * web-share-hls-fmp4.ts (fMP4 parsing), web-share-hls-ffmpeg-args.ts, web-share-hls-workers.ts (sandboxed workers) and
 * web-share-hls-session.ts (one continuous playback session); this module re-exports their public API.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { WebShareMovieInfo, WebShareQuality } from "../shared/web-share-protocol";
import { findFfmpeg, findFfprobe, isDevPlayback } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { codecNameFromLabel } from "./web-share-track-memory";
import { DLNA_IMAGE_SUBTITLE_DECODERS, liveBurnInCodecs, buildLiveRemuxSeekArgs, buildLiveTranscodeArgs, detectLiveVideoEncoder, type LiveMediaProbe, type LiveVideoEncoder } from "./live-transcode";
import { HEADER_BYTES, assertVideoHeader } from "./media-safety";
import {
  isNvdecStartupError,
  reportNvdecStartupFailure,
  selectNvdecDecode,
  type NvdecSource,
  type VideoHwDecode,
} from "./nvdec";
import { REMUX_ALLOCATION_ARGS } from "./remux-input";
import {
  LiveGpuTranscode,
  startDlnaGpuTranscode,
  liveGpuVideoPlan,
  liveCudaScale,
  prewarmLiveGpu,
  liveMuxerArgs,
  liveNvencArgs,
  liveZeroCopyNvencArgs,
  type LiveGpuTranscodeOptions,
  type LiveGpuVideoPlan,
  type LiveVideoSource,
} from "./gpu-live";
import { canEncodeRawNvenc } from "./gpu-encode";
import { detectToneMapSupport, hdrTransferOf, hdrToSdrFilters } from "./hdr-tonemap";
import { detectFlacSupport } from "./flac-support";
import type { HlsPrewarmParams, WebShareStreaming, WebShareStreamCall, WebShareStreamResult } from "./web-share";
import {
  buildMoviePlan,
  classifyWebShareMovie,
  playbackInfoFor,
  type AudioPlan,
  type MoviePlan,
  type ProbeOutput,
  type WebShareClassification,
} from "./web-share-media-info";
import { buildSubtitleArgs, MAX_SUBTITLE_BYTES, SubtitleCache, srtToVtt, subtitleToVtt } from "./web-share-subs";
import {
  MatroskaSubtitleBlockCache,
  extractMatroskaPgsSubtitle,
  extractMatroskaSubtitle,
  indexedPgsOrdinals,
  indexedTextOrdinals,
  readMatroskaSubtitleIndex,
  type MatroskaSubtitleIndex,
} from "./matroska-subtitles";
import {
  HLS_INPUT_FORMATS,
  PROBE_PREFIX_BYTES,
  type SegmentTranscodeOptions,
  audioCodecString,
  buildProbeArgs,
  buildSegmentArgs,
  canDecodeWithVideoToolbox,
  hlsAudioCodecArgs,
  hlsFmp4OutputArgs,
  hlsRateArgs,
  usesNvdec,
  type HlsAudioOutput,
} from "./web-share-hls-ffmpeg-args";
import { extractInitSegment, videoCodecString } from "./web-share-hls-fmp4";
import { BlockSlicer, type MatroskaLayout, readMatroskaLayout } from "./web-share-hls-matroska";
import {
  type HlsSegment,
  type MasterVariant,
  type StreamChoice,
  TRACK_ID_RE,
  type VariantKey,
  buildMasterPlaylist,
  buildMediaPlaylist,
  parseAudioFormat,
  parseCustomBitrateMbps,
  parseHlsPath,
  parseQuality,
  parseVideoFormat,
  streamQuery,
  variantName,
} from "./web-share-hls-playlist";
import { ContinuousHlsSession, HANDOFF_MAX_SEGMENTS, SEGMENT_FIRST_BYTE_TIMEOUT_MS } from "./web-share-hls-session";
import { HlsSourceCache } from "./web-share-hls-source-cache";
import { toolBuildIdentity } from "./web-share-hls-tool-id";
import { isWebShareProfiling, profileEvent, registerProfileSessions } from "./web-share-profile";
import {
  Semaphore,
  SharedWork,
  type Worker,
  type WorkerLaunch,
  abortError,
  defaultLaunch,
  feedWorker,
  gpuWorker,
  once,
  readRange,
  startWorker,
  waitWithSignal,
} from "./web-share-hls-workers";

export {
  BlockSlicer,
  type BlockSlicerOptions,
  type CuePoint,
  parseMatroskaCues,
  readMatroskaLayout,
} from "./web-share-hls-matroska";

export {
  type HlsRequest,
  type HlsSegment,
  type MasterVariant,
  type SegmentPlanInput,
  type StreamChoice,
  type VariantKey,
  buildMasterPlaylist,
  buildMediaPlaylist,
  buildSegmentPlan,
  isValidHlsSubPath,
  isValidTrackId,
  parseAudioFormat,
  parseCustomBitrateMbps,
  parseHlsPath,
  parseQuality,
  parseVideoFormat,
  streamQuery,
  targetDuration,
} from "./web-share-hls-playlist";

export {
  FragmentFilter,
  extractInitSegment,
  videoCodecString,
} from "./web-share-hls-fmp4";

export {
  HLS_TIMESTAMP_OFFSET_SEC,
  type SegmentArgsInput,
  type SegmentTranscodeOptions,
  buildProbeArgs,
  buildSegmentArgs,
  canDecodeWithVideoToolbox,
  cappedVideoSize,
} from "./web-share-hls-ffmpeg-args";

export {
  type WorkerLaunch,
} from "./web-share-hls-workers";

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
  createStream(start: number, end: number, signal?: AbortSignal): Readable | Promise<Readable>;
  /** Small results computed from this movie version, kept between runs. Names must cover every input. */
  derived?: {
    read(name: string): Promise<Buffer | undefined>;
    /** The same from the network. It can be slower than computing the result, so never wait for it alone. */
    readShared?(name: string, signal?: AbortSignal): Promise<Buffer | undefined>;
    write(name: string, data: Buffer): void;
  };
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
  /** Override encoder detection (tests). Defaults to detectLiveVideoEncoder. */
  detectEncoder?(ffmpegBin: string): Promise<LiveVideoEncoder>;
  /** Override the tone-mapping filter check for `?video=h264` (tests). Defaults to detectToneMapSupport. */
  detectToneMap?(ffmpegBin: string): Promise<boolean>;
  /** Override the FLAC encoder check for `?sound=flac` (tests). Defaults to detectFlacSupport. */
  detectFlac?(ffmpegBin: string): Promise<boolean>;
  /** Override NVDEC decode selection (tests). Defaults to selectNvdecDecode. */
  selectNvdec?(ffmpegBin: string, encoder: LiveVideoEncoder, source: NvdecSource): Promise<VideoHwDecode | undefined>;
  maxConcurrentWorkers?: number;
  maxWorkersPerMovie?: number;
  /**
   * Separate limit for short probe, init and subtitle workers. When set they never evict an idle
   * playback session, so browsing cannot interrupt another viewer's stream. Default: share the
   * playback worker pool.
   */
  maxShortWorkers?: number;
  /** Override how long an unclaimed browser HLS prewarm lives (tests). Defaults to the TV prewarm TTL. */
  prewarmTtlMs?: number;
}

// ---------- Constants ----------

type InspectionRead = (start: number, end: number, signal?: AbortSignal) => Promise<Buffer>;
const MAX_INSPECTION_RANGE_BYTES = 25 * 1024 * 1024;

const MAX_PROBE_OUTPUT = 2 * 1024 * 1024;
const INIT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_INIT_BYTES = 4 * 1024 * 1024;

const SUBTITLE_TIMEOUT_MS = 10 * 60_000;
/** Length of one paged subtitle request for a remote Matroska track (the TV app reads it from movie info). */
const SUBTITLE_PAGE_SEC = 30;
/** Pages the host extracts ahead of a requested one (after the foreground page settles). */
const SUBTITLE_PAGES_AHEAD = 1;
/** Global cap on concurrent subtitle range reads across all foreground and lookahead subtitle jobs. */
const SUBTITLE_READ_CONCURRENCY = 4;

const MOVIE_CACHE_ENTRIES = 8;
const DEFAULT_MAX_WORKERS = 4;
const DEFAULT_MAX_WORKERS_PER_MOVIE = 2;
/** Pre-warmed live MPEG-TS head buffer (~2-4 s of capped HEVC); backpressure pauses FFmpeg once full. */
const PREWARM_LIVE_BUFFER_BYTES = 4 * 1024 * 1024;
/** Abandon an unclaimed pre-warmed live worker after this long so idle movie pages never leak FFmpeg. */
const PREWARM_LIVE_TTL_MS = 25_000;
/** How long a detail-page preload's handed-off pipeline waits for the same viewer's Play. */
export const HANDOFF_IDLE_MS = 60_000;
export { HANDOFF_MAX_SEGMENTS };
/** An unclaimed browser HLS prewarm buffers its start segment plus this many more, then backpressures. */
const PREWARM_HLS_SEGMENTS = 1;
/** Prewarmed browser HLS pipelines across all clients (each client also keeps at most one). */
const MAX_HLS_PREWARMS = 2;
/** Clients whose first master -> init -> segment timing is still being traced. */
const MAX_WEB_TIMINGS = 16;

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
 * `?video=h264` (browsers without HEVC, or 1080p/720p of HDR on SDR displays): 8-bit
 * SDR, at most 1080p and this bitrate unless the quality choice asks for less. libx264 is in both
 * bundled FFmpeg builds. Windows can also encode validated raw frames with NVENC.
 */
const H264_MAX_RESOLUTION = 1080;
const H264_MAX_BITRATE_MBPS = 12;
const LAYOUT_REASONS = /^(Unknown duration|No seek index \(Cues\)|Seek index has too few entries|Keyframes do not start clusters \(clean the movie to fix\)|Unsupported Matroska layout|Seek index too large|Matroska header too large)$/;

// ---------- Per-movie state ----------

interface MovieEntry {
  key: string;
  sourcePlayhead?: number;
  /** The probe, shared by every request for this movie version. */
  plan: SharedWork<MoviePlan>;
  profile: Map<number, string>;
  layout?: Promise<MatroskaLayout>;
  inits: Map<string, Promise<Buffer>>;
  /** Init segments still being made, so a request that leaves can cancel one nobody else needs. */
  initJobs: Map<string, SharedWork<Buffer>>;
  pendingInits: Map<string, Promise<void>>;
  videoCodecStrings: Map<string, Promise<string | undefined>>;
  /** Hardware decode (VideoToolbox or NVDEC) rejected this movie once; transcode with software decoding from now on. */
  softwareDecode?: boolean;
  softwareAvc?: boolean;
  retryAvcOnCpu?: boolean;
  /** Matroska subtitle tracks and their indexed blocks (null: not Matroska or unreadable). */
  subIndex?: Promise<MatroskaSubtitleIndex | null>;
  /** Bounded per-movie LRU of raw Matroska subtitle blocks shared across adjacent page windows. */
  subBlockCache: MatroskaSubtitleBlockCache;
  /** Set when the entry is evicted or WebShareHls is closed so pending lookahead stops cleanly. */
  closed?: boolean;
}

interface SubtitlePriority {
  priority: 0 | 1;
}

interface SubtitleJob {
  promise: Promise<string>;
  priority: SubtitlePriority;
  /** Embedded extraction that stops once every requester has left. Sidecar reads have none. */
  work?: SharedWork<string>;
}

interface SubtitleLookaheadState {
  running: boolean;
  activePage: number | null;
  pending: { page: number; run: () => Promise<string> } | null;
}

/**
 * How long a pipeline outlives a cancelled first segment request. Browsers (Safari above all) often
 * cancel and at once retry the same segment while starting; the retry then joins the running worker
 * instead of paying for a new one and another source open. It stays evictable and a seek ends it.
 */
const STARTUP_RETRY_MS = 1500;

/**
 * Concurrency limiter that always dequeues foreground (priority 0) waiters ahead of background
 * lookahead (priority 1) waiters, observing live priority promotions on in-flight jobs.
 */
class PrioritySemaphore {
  private active = 0;
  private readonly waiters: Array<{
    holder: SubtitlePriority;
    resolve: () => void;
    reject: (e: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(private readonly max: number) {}

  acquire(holder: SubtitlePriority, signal?: AbortSignal): Promise<() => void> {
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
        holder,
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
      let idx = this.waiters.findIndex((w) => w.holder.priority === 0);
      if (idx < 0) idx = 0;
      const [w] = this.waiters.splice(idx, 1);
      if (w.onAbort) w.signal?.removeEventListener("abort", w.onAbort);
      if (w.signal?.aborted) continue;
      this.active += 1;
      w.resolve();
    }
  }
}

export type HlsCallOptions = WebShareStreamCall;

export interface LivePrewarmParams {
  start?: number;
  audio?: string;
  subtitle?: string;
}

/** A browser movie page's speculative HLS warm-up (see WebShareHls.prewarmHls). */
interface PrewarmedHls {
  client: string;
  movieId: string;
  /** The request parameters, so a repeated identical prefetch only refreshes the TTL. */
  signature: string;
  startedAt: number;
  abort: AbortController;
  ttl: NodeJS.Timeout;
  /** Resolves once the session exists or it is known there will be none (never rejects). */
  ready: Promise<void>;
  session?: ContinuousHlsSession;
  /** Logged once when the player reads an earlier segment (Safari before its resume seek). */
  earlyLogged?: boolean;
}

/** First-playback timing for one client: master -> init -> first segment (diagnostics only). */
interface WebTiming {
  movieId: string;
  masterAt: number;
  initLogged: boolean;
  variant?: string;
  segmentLogged?: boolean;
  earlyLogged?: boolean;
}

interface PrewarmedLive {
  maxMbps?: number;
  movieId: string;
  audio: string;
  subtitle: string;
  start: number;
  snappedStart?: number;
  client?: string;
  abort: AbortController;
  output?: PassThrough;
  ready: Promise<{ output: PassThrough; startSec: number; paced: boolean } | null>;
  ttl: NodeJS.Timeout;
  taken: boolean;
}

// AVPlay can lose sound while the picture continues. Avoid offering Dolby passthrough
// alongside AAC at the same bandwidth. Keep native AAC copied and the cached plan intact.
function hlsAudioTrack(track: AudioPlan, call: HlsCallOptions): AudioPlan {
  return call.preferAac && track.variants.includes("aac") && track.variants.includes("copy")
    ? { ...track, variants: ["aac"], delivered: "aac" }
    : track;
}

/**
 * The media side of Web Sharing: movie info, HLS playlists/segments and WebVTT subtitles.
 * web-share.ts calls it through the WebShareStreaming interface and stays free of FFmpeg details.
 */
export class WebShareHls implements WebShareStreaming {
  private readonly movies = new Map<string, MovieEntry>();
  private readonly global: Semaphore;
  private readonly short: Semaphore | null;
  private readonly perMovie = new Map<string, Semaphore>();
  private readonly liveStreams = new Set<PassThrough>();
  private readonly activeClientLive = new Map<string, AbortController>();
  private prewarmedLive: PrewarmedLive | null = null;
  private readonly prewarmedHls = new Map<string, PrewarmedHls>();
  private readonly webTimings = new Map<string, WebTiming>();
  private readonly sessions = new Set<ContinuousHlsSession>();
  private readonly sourceCache = new HlsSourceCache();
  private readonly subs = new SubtitleCache();
  private readonly subJobs = new Map<string, SubtitleJob>();
  private readonly subReads = new PrioritySemaphore(SUBTITLE_READ_CONCURRENCY);
  private readonly subLookahead = new Map<string, SubtitleLookaheadState>();
  private readonly classifications = new Map<string, WebShareClassification>();

  constructor(private readonly opts: WebShareHlsOptions) {
    this.global = new Semaphore(opts.maxConcurrentWorkers ?? DEFAULT_MAX_WORKERS);
    this.short = opts.maxShortWorkers ? new Semaphore(opts.maxShortWorkers) : null;
    if (!opts.detectEncoder && this.gpuWorkers()) {
      const bin = opts.ffmpegPath ?? findFfmpeg();
      prewarmLiveGpu(bin);
      // Checked once per run: do it now instead of during the first Play.
      if (bin) void Promise.allSettled([canEncodeRawNvenc(bin, false, "h264_nvenc"), detectToneMapSupport(bin), detectFlacSupport(bin)]);
    }
    // Read once per run, so the first start does not wait for it.
    for (const bin of [opts.ffprobePath ?? findFfprobe(), opts.ffmpegPath ?? findFfmpeg()]) if (bin) void toolBuildIdentity(bin);
    if (isWebShareProfiling()) registerProfileSessions(() => [...this.sessions].map((s) => s.profileSnapshot()));
  }

  /** Cancel all work and drop caches (sharing stopped). The instance stays usable. */
  close(): void {
    this.cancelPrewarmLive();
    for (const pw of [...this.prewarmedHls.values()]) this.discardHlsPrewarm(pw, "closed");
    this.webTimings.clear();
    for (const abort of [...this.activeClientLive.values()]) abort.abort();
    this.activeClientLive.clear();
    for (const stream of this.liveStreams) stream.destroy();
    for (const s of [...this.sessions]) this.dropSession(s);
    for (const entry of this.movies.values()) {
      entry.closed = true;
      this.sourceCache.forget(entry);
      entry.subBlockCache.clear();
    }
    this.movies.clear();
    this.subs.clear();
    this.subJobs.clear();
    this.subLookahead.clear();
  }

  private cancelClientLive(client: string): void {
    const prev = this.activeClientLive.get(client);
    if (!prev) return;
    this.activeClientLive.delete(client);
    prev.abort();
  }

  /** Classification from a completed probe, for the library listing (undefined until probed). */
  cachedClassification(movieId: string): WebShareClassification | undefined {
    return this.classifications.get(movieId);
  }

  // ----- public API used by web-share.ts -----

  /** True when the TV Sharing cap applies to this movie's HLS stream, so its original file must not be served. */
  async overQualityCap(movieId: string): Promise<boolean> {
    const source = await this.opts.openSource(movieId);
    if (!source) return false;
    const plan = await this.entry(movieId, source).plan.join();
    const delivery = plan.classification.delivery ?? (plan.container === "MP4" || plan.container === "M4V" ? "original" : "hls");
    return plan.classification.playable && delivery === "hls" && this.activeCapDecision(plan, "auto") !== null;
  }

  async movieInfo(movieId: string, call: HlsCallOptions = {}): Promise<WebShareMovieInfo | null> {
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    if (source.local || !/\.(mkv|webm)$/i.test(source.name)) return this.inspectMovie(movieId, source, call);

    // Share complete ranges only within this inspection. The cached plan and indexes
    // retain their parsed results, without retaining the raw probe and Cues buffers.
    const ranges: { start: number; end: number; bytes: Buffer }[] = [];
    let remaining = MAX_INSPECTION_RANGE_BYTES;
    const read: InspectionRead = async (start, end, signal) => {
      const hit = ranges.find((range) => range.start <= start && range.end >= end);
      if (hit) return hit.bytes.subarray(start - hit.start, end - hit.start + 1);
      const bytes = await readRange(source, start, end, signal);
      if (bytes.length > 0 && bytes.length === end - start + 1 && bytes.length <= remaining) {
        ranges.push({ start, end, bytes });
        remaining -= bytes.length;
      }
      return bytes;
    };
    try {
      return await this.inspectMovie(movieId, source, call, read);
    } finally {
      remaining = 0;
      ranges.length = 0;
    }
  }

  private async inspectMovie(movieId: string, source: WebShareSource, call: HlsCallOptions, read?: InspectionRead): Promise<WebShareMovieInfo> {
    const entry = this.entry(movieId, source, read);
    const plan = await entry.plan.join(call.signal);
    const sidecars = await this.sidecars(movieId);
    const { text: readable, pgs: readablePgs } = await this.readableSubtitleOrdinals(entry, source, plan, call.signal, read);
    call.signal?.throwIfAborted();
    const delivery = plan.classification.delivery ?? (plan.container === "MP4" || plan.container === "M4V" ? "original" : "hls");
    const flac = delivery === "hls" && plan.audio.some((a) => a.lossless) && await this.flacSupported();
    const audio = delivery === "hls" && call.preferAac ? plan.audio.map(track => hlsAudioTrack(track, call)) : plan.audio;
    const burnable = delivery === "hls" && plan.video?.width && plan.video.height && this.activeCapDecision(plan, "auto")
      && plan.subtitles.some(t => DLNA_IMAGE_SUBTITLE_DECODERS[t.codec])
      ? await liveBurnInCodecs(this.ffmpeg()) : undefined;
    const info: WebShareMovieInfo = {
      movieId,
      delivery,
      audioTracks: audio.map(({ id, label, language, default: def, codec, channels, delivered, lossless }) => ({
        id, label, codec, delivered,
        ...(language ? { language } : {}),
        ...(def ? { default: true } : {}),
        ...(channels ? { channels } : {}),
        ...(lossless && flac ? { lossless: true } : {}),
      })),
      subtitleTracks: [
        ...plan.subtitles.map(({ id, label, language, default: def, forced, available, ordinal, codec }) => {
          const isPgsOverlay = readablePgs.has(ordinal);
          const isPagedText = !source.local && readable.has(ordinal);
          return {
            id, label, available: available || readable.has(ordinal),
            ...(isPgsOverlay ? { pgsOverlay: true } : {}),
            ...(burnable?.has(codec) ? { burnIn: true } : {}),
            ...(isPgsOverlay || isPagedText ? { pageSeconds: SUBTITLE_PAGE_SEC } : {}),
            ...(language ? { language } : {}),
            ...(def ? { default: true } : {}),
            ...(forced ? { forced: true } : {}),
          };
        }),
        // Sidecar files are plain text, so they are available even when the movie streams from Drive.
        ...sidecars.map(({ id, label, language, forced }) => ({
          id, label, available: true,
          ...(language ? { language } : {}),
          ...(forced ? { forced: true } : {}),
        })),
      ],
      playback: playbackInfoFor({ ...plan, audio }, undefined, { flac }),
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
        if (cap.overBitrate && cap.configuredBitrateMbps > 0) parts.push(`${Math.round(cap.configuredBitrateMbps)} Mbps`);
        info.playback.mode = "transcoded";
        info.playback.deliveredVideoCodec = "HEVC";
        if (parts.length) info.playback.reason = `Capped to ${parts.join(" · ")}`;
        else delete info.playback.reason;
        info.playback.capped = {
          maxBitrateMbps: Math.round(cap.configuredBitrateMbps),
          ...(cap.scale && cap.maxResolution > 0 ? { maxResolution: cap.maxResolution } : {}),
        };
      }
      try {
        await this.layout(entry, source, plan, call.signal, movieId, read);
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        const message = (err as Error).message;
        info.playback.reason = `Cannot stream: ${LAYOUT_REASONS.test(message) ? message : "the movie's index could not be read"}`;
      }
    }
    return info;
  }

  /** Cancel a speculative pre-warmed live MPEG-TS worker (e.g. when leaving the TV movie page). */
  cancelPrewarmLive(movieId?: string, client?: string): void {
    const pw = this.prewarmedLive;
    if (!pw || pw.taken) return;
    if (movieId !== undefined && pw.movieId !== movieId) return;
    if (client !== undefined && pw.client && pw.client !== client) return;
    clearTimeout(pw.ttl);
    this.prewarmedLive = null;
    pw.abort.abort();
    if (pw.output && !pw.output.destroyed) pw.output.destroy();
  }

  /**
   * Speculatively start the capped MPEG-TS worker for a TV movie page so Play immediately bursts
   * already-encoded bytes from RAM instead of waiting for FFmpeg + first-GOP hardware encoding.
   */
  prewarmLive(movieId: string, params: LivePrewarmParams, client?: string): void {
    if (this.liveStreams.size > 0 || this.activeClientLive.size > 0 || [...this.sessions].some((s) => !s.isPrewarm)) return;
    const start = typeof params.start === "number" && Number.isFinite(params.start) && params.start >= 0 && params.start <= 86400
      ? params.start
      : 0;
    const audio = typeof params.audio === "string" ? params.audio : "";
    const subtitle = typeof params.subtitle === "string" ? params.subtitle : "";
    const maxMbps = this.opts.getQualityCap?.().maxBitrateMbps;
    const existing = this.prewarmedLive;
    const existingMatchesStart = existing
      ? Math.abs(existing.start - start) <= 0.5 ||
        (existing.snappedStart !== undefined && Math.abs(existing.snappedStart - start) <= 0.5)
      : false;
    if (
      existing &&
      !existing.taken &&
      existing.maxMbps === maxMbps &&
      existing.movieId === movieId &&
      existing.audio === audio &&
      existing.subtitle === subtitle &&
      existingMatchesStart &&
      (!existing.output || (!existing.output.destroyed && !existing.output.writableEnded))
    ) {
      clearTimeout(existing.ttl);
      existing.ttl = setTimeout(() => {
        if (this.prewarmedLive === existing) this.cancelPrewarmLive();
      }, PREWARM_LIVE_TTL_MS);
      existing.ttl.unref?.();
      return;
    }
    this.cancelPrewarmLive();

    const abort = new AbortController();
    const pw: PrewarmedLive = {
      maxMbps,
      movieId,
      audio,
      subtitle,
      start,
      client,
      abort,
      taken: false,
      ready: Promise.resolve(null),
      ttl: setTimeout(() => {
        if (this.prewarmedLive === pw) this.cancelPrewarmLive();
      }, PREWARM_LIVE_TTL_MS),
    };
    pw.ttl.unref?.();
    this.prewarmedLive = pw;

    const query = new URLSearchParams();
    query.set("start", start.toFixed(3));
    if (audio) query.set("audio", audio);
    if (subtitle) query.set("subtitle", subtitle);

    pw.ready = this.spawnLiveStream(movieId, query, { signal: abort.signal, client }, {
      highWaterMark: PREWARM_LIVE_BUFFER_BYTES,
      trackAsActive: false,
      onStartSec: (startSec) => { pw.snappedStart = startSec; },
    })
      .then((spawned) => {
        if (!spawned || abort.signal.aborted) {
          if (spawned) spawned.output.destroy();
          if (this.prewarmedLive === pw) {
            clearTimeout(pw.ttl);
            this.prewarmedLive = null;
          }
          return null;
        }
        pw.output = spawned.output;
        pw.snappedStart = spawned.startSec;
        if (pw.taken) return spawned;
        spawned.output.once("close", () => {
          if (this.prewarmedLive === pw && !pw.taken) {
            clearTimeout(pw.ttl);
            this.prewarmedLive = null;
          }
        });
        return spawned;
      })
      .catch(() => {
        if (this.prewarmedLive === pw) {
          clearTimeout(pw.ttl);
          this.prewarmedLive = null;
        }
        return null;
      });
  }

  /**
   * Browser movie page (`POST /api/prefetch { reason: "page", hls }`): warm what Play will need.
   * Always the probe, Matroska index, init segment and codec string (cheap: what the master
   * playlist needs). When the movie is transcoded (quality cap or `?video=h264`), also start the
   * continuous HLS pipeline at the segment holding `start`, buffering at most
   * 1 + PREWARM_HLS_SEGMENTS segments. A matching segment request claims it; anything else, the TTL
   * or a cancel discards it. Never on hover: each pipeline is a full FFmpeg (4 sandboxed workers
   * for Windows NVENC).
   */
  prewarmHls(movieId: string, params: HlsPrewarmParams, client: string | undefined, reason: "page" | "hover" = "page"): void {
    if (reason === "page" && client) this.startHlsPrewarm(movieId, params, client, false);
  }

  /**
   * `fromMaster`: the player asked for a transcoded master playlist and will read the segment at
   * `start` next. The playlist needs the init segment, so start that pipeline now and take the init
   * from it, rather than run one encoder for the init and then a second one for the segment. This
   * also covers a quality switch, where the client still has a pipeline for the previous quality.
   */
  private startHlsPrewarm(movieId: string, params: HlsPrewarmParams, client: string, fromMaster: boolean): PrewarmedHls | undefined {
    const start = typeof params.start === "number" && Number.isFinite(params.start) && params.start >= 0 && params.start <= 86400
      ? params.start
      : 0;
    const quality = parseQuality(params.quality ?? null);
    const video = parseVideoFormat(params.video ?? null);
    const sound = parseAudioFormat(params.sound ?? null);
    const audio = typeof params.audio === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(params.audio) ? params.audio : "";
    if (!quality || !video || !sound) return;
    const signature = JSON.stringify([movieId, start, audio, quality, video, sound, params.preferAac === true]);
    const existing = this.prewarmedHls.get(client);
    if (existing && existing.signature === signature && (!existing.session || existing.session.isPrewarm)) {
      this.armHlsPrewarmTtl(existing);
      return existing;
    }
    if (existing) this.discardHlsPrewarm(existing, "replaced");
    // This client is (or just was) playing the movie: its session serves Play, idle ones expire on their own.
    const playing = [...this.sessions].some((s) => s.client === client && !s.isPrewarm && s.movieId === movieId);
    if ((playing && !fromMaster) || this.activeClientLive.has(client)) {
      webHlsLog(`prewarm-skip movie=${movieId} reason=playing`);
      return;
    }
    while (this.prewarmedHls.size >= MAX_HLS_PREWARMS) {
      const oldest = this.prewarmedHls.values().next().value as PrewarmedHls;
      this.discardHlsPrewarm(oldest, "evicted");
    }
    const abort = new AbortController();
    const pw: PrewarmedHls = {
      client,
      movieId,
      signature,
      startedAt: performance.now(),
      abort,
      ttl: undefined as unknown as NodeJS.Timeout,
      ready: Promise.resolve(),
    };
    this.prewarmedHls.set(client, pw);
    this.armHlsPrewarmTtl(pw);
    webHlsLog(`prewarm-start movie=${movieId} start=${start.toFixed(1)}s quality=${quality} video=${video}${fromMaster ? " via=master" : ""}`);
    let markReady!: () => void;
    pw.ready = new Promise<void>((resolve) => { markReady = resolve; });
    void this.runHlsPrewarm(pw, start, audio, { quality, video, sound }, params.preferAac === true, markReady, fromMaster)
      .catch((err) => {
        if (this.prewarmedHls.get(client) !== pw) return;
        const name = (err as Error | null)?.name;
        this.discardHlsPrewarm(pw, name === "AbortError" ? "aborted" : "failed", name === "AbortError" ? undefined : (err as Error)?.message);
      })
      .finally(markReady);
    return pw;
  }

  /** `POST /api/prefetch { cancel: true }`: drop this client's unclaimed HLS prewarm (optionally only for movieId). */
  cancelPrewarmHls(movieId?: string, client?: string): void {
    for (const pw of [...this.prewarmedHls.values()]) {
      if (movieId !== undefined && pw.movieId !== movieId) continue;
      if (client !== undefined && pw.client !== client) continue;
      this.discardHlsPrewarm(pw, "cancel");
    }
  }

  /**
   * Stop all work started for one client (public playbacks use their playbackId): live streams,
   * HLS prewarms and continuous sessions. For release and revocation, so FFmpeg does not outlive
   * the playback until the idle timeout.
   */
  /**
   * The client's token was released. A short continuous session (at most HANDOFF_MAX_SEGMENTS
   * requested, as a detail-page preload does before Play) is parked for HANDOFF_IDLE_MS instead of
   * dropped, so the same owner's next token continues the same FFmpeg run: no cold start, and no
   * audio gap where two runs' segments meet. Parked sessions stop producing and are the first
   * evicted when a worker slot is needed. Longer sessions (real playback that stopped) are dropped.
   */
  handOffClient(client: string, owner: string): void {
    if (!client || !owner) return this.cancelClient(client);
    this.cancelClientLive(client);
    this.cancelPrewarmHls(undefined, client);
    if (this.prewarmedLive?.client === client) this.cancelPrewarmLive(undefined, client);
    for (const session of [...this.sessions]) {
      if (session.client !== client) continue;
      if (session.isPrewarm || session.requestedSegments > HANDOFF_MAX_SEGMENTS) this.dropSession(session, "cancel");
      else session.handOff(owner, HANDOFF_IDLE_MS);
    }
  }

  cancelClient(client: string): void {
    if (!client) return;
    this.cancelClientLive(client);
    this.cancelPrewarmHls(undefined, client);
    if (this.prewarmedLive?.client === client) this.cancelPrewarmLive(undefined, client);
    for (const session of [...this.sessions]) if (session.client === client) this.dropSession(session, "cancel");
  }

  /** Read-only telemetry for one active HLS playback client (used by the host Sharing dashboard). */
  getClientTelemetry(client: string): {
    positionSec?: number;
    durationSec?: number;
    bufferedBytes: number;
    variant: string;
    segmentIndex: number;
    totalSegments: number;
  } | null {
    if (!client) return null;
    for (const session of [...this.sessions].reverse()) {
      if (session.client !== client || session.isPrewarm) continue;
      const t = session.getTelemetry();
      return {
        ...(t.positionSec !== undefined ? { positionSec: t.positionSec } : {}),
        ...(t.durationSec !== undefined ? { durationSec: t.durationSec } : {}),
        bufferedBytes: t.bufferedBytes,
        variant: t.variant,
        segmentIndex: t.segmentIndex,
        totalSegments: t.totalSegments,
      };
    }
    return null;
  }

  private armHlsPrewarmTtl(pw: PrewarmedHls): void {
    if (pw.ttl) clearTimeout(pw.ttl);
    pw.ttl = setTimeout(() => {
      if (this.prewarmedHls.get(pw.client) === pw) this.discardHlsPrewarm(pw, "ttl");
    }, this.opts.prewarmTtlMs ?? PREWARM_LIVE_TTL_MS);
    pw.ttl.unref?.();
  }

  private async runHlsPrewarm(
    pw: PrewarmedHls,
    start: number,
    audio: string,
    choice: StreamChoice,
    preferAac: boolean,
    markReady: () => void,
    fromMaster = false,
  ): Promise<void> {
    const signal = pw.abort.signal;
    const { movieId, client } = pw;
    const source = await this.opts.openSource(movieId);
    signal.throwIfAborted();
    if (!source) return this.discardHlsPrewarm(pw, "not-shared");
    const entry = this.entry(movieId, source);
    const plan = await entry.plan.join(signal);
    if (!plan.classification.playable || plan.classification.delivery !== "hls") {
      return this.discardHlsPrewarm(pw, "not-hls", undefined, true);
    }
    const found = audio ? plan.audio.find((a) => a.id === audio) : plan.audio.find((a) => a.default) ?? plan.audio[0];
    if (audio && !found) return this.discardHlsPrewarm(pw, "audio");
    const track = found && hlsAudioTrack(found, { preferAac });
    const layout = await this.layout(entry, source, plan, signal, movieId);
    const tc = await this.resolveTranscode(entry, plan, choice);
    signal.throwIfAborted();
    if (!tc) {
      // Stream copy: segments cost little to start, so warming the master is the whole job.
      markReady();
      await this.masterPlaylist(entry, source, plan, track, choice, signal, movieId);
      if (this.prewarmedHls.get(client) === pw) {
        webHlsLog(`prewarm-ready movie=${movieId} mode=copy ms=${Math.round(performance.now() - pw.startedAt)}`);
        this.discardHlsPrewarm(pw, "done", undefined, true);
      }
      return;
    }
    const modes = await this.variantModes(track, choice);
    const variant = firstVariant(track, modes);
    const seg = layout.segments.reduce((prev, next) => next.start <= start ? next : prev);
    // With its init stored, the master need not wait for this pipeline's own.
    const initKey = `${variantName(variant)}|${tc.capKey}`;
    if (!entry.inits.has(initKey) && !entry.pendingInits.has(initKey)) {
      const init = await this.storedInit(source, await this.storedInitName(source, plan, layout, variant, tc.options));
      if (init && !entry.inits.has(initKey)) entry.inits.set(initKey, Promise.resolve(init));
    }
    signal.throwIfAborted();
    if (this.prewarmedHls.get(client) !== pw) return;
    if (fromMaster) {
      const own = [...this.sessions].filter((s) => s.client === client && !s.isPrewarm);
      const entryKey = entry.key;
      if (own.some((s) => s.matches(client, movieId, entryKey, variantName(variant), tc.capKey) && s.canServe(seg.index))) {
        return this.discardHlsPrewarm(pw, "playing", undefined, true); // A reload: the running pipeline serves it.
      }
      // The player has left its previous quality or movie. A transcode always stops first: a scaled
      // GPU worker started beside another one hung for 15-40 s in a third of the switches measured on
      // an RTX 3070 (2026-12-22). A stream copy gives way only if slots are short.
      for (const session of own) {
        if (session.capKey === "copy" && this.global.hasAvailable() && this.semaphoreFor(movieId).hasAvailable()) continue;
        this.dropSession(session, "quality");
      }
    }
    // Never queue a speculative pipeline ahead of real playback.
    if (!this.global.hasAvailable() || !this.semaphoreFor(movieId).hasAvailable()) {
      return this.discardHlsPrewarm(pw, "busy");
    }
    pw.session = this.createSession({ client, movieId, entry, source, plan, layout, variant, tc, startIndex: seg.index, prewarm: true });
    markReady();
    webHlsLog(`prewarm-pipeline movie=${movieId} index=${seg.index} segStart=${seg.start.toFixed(1)}s ms=${Math.round(performance.now() - pw.startedAt)}`);
  }

  /** Remove a prewarm record and stop its pipeline unless a real request already claimed it. */
  private discardHlsPrewarm(pw: PrewarmedHls, reason: string, detail?: string, quiet = false): void {
    if (this.prewarmedHls.get(pw.client) === pw) this.prewarmedHls.delete(pw.client);
    clearTimeout(pw.ttl);
    pw.abort.abort();
    const session = pw.session;
    if (session?.isPrewarm) {
      this.sessions.delete(session);
      session.destroy();
    }
    if (!quiet) {
      webHlsLog(`prewarm-discard movie=${pw.movieId} reason=${reason} ageMs=${Math.round(performance.now() - pw.startedAt)}${session ? ` index=${session.startIndex} producing=${session.producing}` : ""}${detail ? ` detail=${detail.slice(0, 160).replace(/\s+/g, " ")}` : ""}`);
    }
  }

  /** A real segment request takes over the prewarmed session; returns the prewarm's age in ms. */
  private claimHlsPrewarm(session: ContinuousHlsSession, index: number): number | undefined {
    let age: number | undefined;
    for (const pw of this.prewarmedHls.values()) {
      if (pw.session !== session) continue;
      age = Math.round(performance.now() - pw.startedAt);
      this.prewarmedHls.delete(pw.client);
      clearTimeout(pw.ttl);
      break;
    }
    const producing = session.producing;
    session.claim();
    webHlsLog(`prewarm-claim movie=${session.movieId} index=${index} prewarmIndex=${session.startIndex} producing=${producing}${age !== undefined ? ` ageMs=${age}` : ""}`);
    return age;
  }

  private notePrewarmEarlyRequest(session: ContinuousHlsSession, index: number): void {
    for (const pw of this.prewarmedHls.values()) {
      if (pw.session !== session || pw.earlyLogged) continue;
      pw.earlyLogged = true;
      webHlsLog(`prewarm-keep movie=${session.movieId} requested=${index} prewarmIndex=${session.startIndex} (early segment before resume seek)`);
    }
  }

  /** One continuous HLS pipeline (sandboxed FFmpeg, or the split NVENC worker set on Windows). */
  private createSession(o: {
    client: string;
    movieId: string;
    entry: MovieEntry;
    source: WebShareSource;
    plan: MoviePlan;
    layout: MatroskaLayout;
    variant: VariantKey;
    tc: { options: SegmentTranscodeOptions; capKey: string } | null;
    startIndex: number;
    prewarm?: boolean;
  }): ContinuousHlsSession {
    const { plan, variant, tc } = o;
    const createdAt = performance.now();
    const kind = o.prewarm ? "prewarm" : "session";
    const opts = tc?.options;
    const decode = opts?.hwDecode === "nvdec" ? "nvdec" : opts?.hardwareDecode ? "vt" : opts ? "cpu" : "copy";
    webHlsLog(`pipeline-start kind=${kind} movie=${o.movieId} index=${o.startIndex} variant=${variantName(variant)} encoder=${opts?.encoder ?? "copy"}${opts?.gpu ? "/gpu" : ""} decode=${decode} zeroCopy=${Boolean(opts?.gpu && hlsGpuZeroCopy({ ...opts, gpu: opts.gpu }, this.ffmpeg()))}`);
    // Join the prewarm's own moov. Never hold a real master indefinitely if a speculative
    // worker is evicted or fails before stdout opens. The normal init path handles decode retries.
    const initKey = `${variantName(variant)}|${tc?.capKey ?? "copy"}`;
    const { inits, pendingInits } = o.entry;
    let finishInit: (() => void) | undefined;
    if (o.prewarm && !inits.has(initKey) && !pendingInits.has(initKey)) {
      let resolve!: () => void;
      const pending = new Promise<void>(done => { resolve = done; });
      pendingInits.set(initKey, pending);
      const timer = setTimeout(() => finishInit?.(), SEGMENT_FIRST_BYTE_TIMEOUT_MS);
      timer.unref();
      finishInit = () => {
        clearTimeout(timer);
        if (pendingInits.get(initKey) === pending) pendingInits.delete(initKey);
        resolve();
      };
      this.prewarmedHls.get(o.client)?.abort.signal.addEventListener("abort", finishInit, { once: true });
    }
    const session: ContinuousHlsSession = new ContinuousHlsSession({
      client: o.client,
      movieId: o.movieId,
      entryKey: o.entry.key,
      variant: variantName(variant),
      capKey: tc?.capKey ?? "copy",
      startIndex: o.startIndex,
      startupRetryMs: o.client ? STARTUP_RETRY_MS : undefined,
      source: {
        ...o.source,
        createStream: (start, end, signal) => this.sourceCache.open(o.entry, o.source, start, end, signal),
      },
      layout: o.layout,
      args: this.segmentArgs(plan, variant, tc?.options),
      nvdec: usesNvdec(tc?.options),
      ...(tc?.options.gpu ? { startGpu: (startSeg: HlsSegment) => this.startGpuWorker(plan, o.layout, variant, tc.options, startSeg) } : {}),
      ffmpegBin: this.ffmpeg(),
      launch: (bin, a, k, nvdec) => this.launch(bin, a, k, nvdec),
      acquireSlots: (mId, signal) => this.acquireSessionSlots(mId, signal),
      onInit: inits.has(initKey) ? undefined : (init) => {
        if (!inits.has(initKey)) {
          inits.set(initKey, Promise.resolve(init));
          if (o.source.derived && extractInitSegment(init)?.length === init.length) {
            void this.storedInitName(o.source, plan, o.layout, variant, tc?.options)
              .then((name) => { if (name) o.source.derived!.write(name, init); }, () => {});
          }
        }
        finishInit?.();
      },
      onDispose: (s, reason) => {
        finishInit?.();
        this.dropSession(s, s.isPrewarm ? "failed" : reason);
      },
      ...(o.prewarm ? { prewarmSegments: PREWARM_HLS_SEGMENTS } : {}),
      onFirstFragment: () => {
        webHlsLog(`${kind}-first-fragment movie=${o.movieId} index=${o.startIndex} ms=${Math.round(performance.now() - createdAt)}`);
      },
      onSegmentComplete: (index, bytes) => {
        webHlsLog(`${session.isPrewarm ? "prewarm" : kind}-segment-ready movie=${o.movieId} index=${index} bytes=${bytes} ms=${Math.round(performance.now() - createdAt)}`);
      },
    });
    this.sessions.add(session);
    session.start();
    return session;
  }

  private traceMaster(client: string, movieId: string, requestedAt: number): void {
    const now = performance.now();
    const pw = client ? this.prewarmedHls.get(client) : undefined;
    const prewarm = pw && pw.movieId === movieId ? (pw.session ? "session" : "pending") : "none";
    webHlsLog(`master movie=${movieId} ms=${Math.round(now - requestedAt)} prewarm=${prewarm}`);
    this.webTimings.delete(client);
    this.webTimings.set(client, { movieId, masterAt: requestedAt, initLogged: false });
    while (this.webTimings.size > MAX_WEB_TIMINGS) this.webTimings.delete(this.webTimings.keys().next().value as string);
  }

  private traceInit(client: string, movieId: string, variant: VariantKey, requestedAt: number): void {
    const t = this.webTimings.get(client);
    if (!t || t.movieId !== movieId || t.initLogged) return;
    t.initLogged = true;
    const now = performance.now();
    webHlsLog(`init movie=${movieId} variant=${variantName(variant)} ms=${Math.round(now - requestedAt)} sinceMasterMs=${Math.round(now - t.masterAt)}`);
  }

  private traceSegment(client: string, movieId: string, index: number, requestedAt: number, served: SegmentServed): void {
    const t = this.webTimings.get(client);
    if (!t || t.movieId !== movieId) return;
    const now = performance.now();
    if (served.keptPrewarm) {
      // Safari's early segment before its resume seek: report it, but keep timing for the resume segment.
      if (!t.earlyLogged) {
        t.earlyLogged = true;
        webHlsLog(`early-segment movie=${movieId} index=${index} waitMs=${Math.round(now - requestedAt)} sinceMasterMs=${Math.round(now - t.masterAt)}`);
      }
      return;
    }
    if (t.segmentLogged) return;
    t.segmentLogged = true;
    webHlsLog(`first-segment movie=${movieId} index=${index} via=${served.via} waitMs=${Math.round(now - requestedAt)} sinceMasterMs=${Math.round(now - t.masterAt)}${served.adopted ? " adopted=1" : ""}${served.prewarmAgeMs !== undefined ? ` prewarmAgeMs=${served.prewarmAgeMs}` : ""}`);
  }

  /** One chunked MPEG-TS response for AVPlay. Reuse the DLNA encoder and the Web Sharing source. */
  async live(movieId: string, query: URLSearchParams, head: boolean, call: HlsCallOptions): Promise<WebShareStreamResult | null> {
    const start = Number(query.get("start") ?? 0);
    if (!Number.isFinite(start) || start < 0 || start > 86400) return null;
    const contentType = "video/mpeg";
    if (head) {
      const source = await this.opts.openSource(movieId);
      if (!source) return null;
      const entry = this.entry(movieId, source);
      const plan = await entry.plan.join(call.signal);
      const v = plan.video;
      if (!v || !plan.classification.playable || plan.classification.delivery !== "hls" ||
          (plan.durationSec && start >= plan.durationSec)) return null;
      const id = query.get("audio");
      const track = id ? plan.audio.find(a => a.id === id) : plan.audio.find(a => a.default) ?? plan.audio[0];
      if (id && !track) return null;
      const subId = query.get("subtitle");
      const sub = subId ? plan.subtitles.find(t => t.id === subId) : undefined;
      if (subId && (!this.activeCapDecision(plan, "auto") || !sub || !v.width || !v.height || !(await liveBurnInCodecs(this.ffmpeg())).has(sub.codec))) return null;
      let actualStart = start;
      if (start > 0 && !this.activeCapDecision(plan, "auto")) {
        const layout = await this.layout(entry, source, plan, call.signal, movieId);
        const seg = layout.segments.reduce((prev, next) => next.start <= start ? next : prev);
        actualStart = seg?.start ?? 0;
      }
      return { contentType, body: Buffer.alloc(0), headers: { "X-Lumex-Start-Sec": actualStart.toFixed(3) } };
    }

    const client = call.client;
    if (client) this.cancelClientLive(client);
    const liveAbort = new AbortController();
    if (client) this.activeClientLive.set(client, liveAbort);
    const onCallerAbort = () => liveAbort.abort();
    if (call.signal) {
      if (call.signal.aborted) liveAbort.abort();
      else call.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const releaseClientLive = once(() => {
      call.signal?.removeEventListener("abort", onCallerAbort);
      if (client && this.activeClientLive.get(client) === liveAbort) {
        this.activeClientLive.delete(client);
      }
    });
    const liveSignal = liveAbort.signal;

    try {
      if (liveSignal.aborted) throw abortError();
      const audio = query.get("audio") ?? "";
      const subtitle = query.get("subtitle") ?? "";
      const liveMaxMbps = this.opts.getQualityCap?.().maxBitrateMbps;
      const pw = this.prewarmedLive;
      const pwMatchesStart = pw
        ? Math.abs(pw.start - start) <= 0.5 ||
          (pw.snappedStart !== undefined && Math.abs(pw.snappedStart - start) <= 0.5)
        : false;
      if (
        pw &&
        !pw.taken &&
        pw.maxMbps === liveMaxMbps &&
        pw.movieId === movieId &&
        pw.audio === audio &&
        pw.subtitle === subtitle &&
        pwMatchesStart
      ) {
        pw.taken = true;
        clearTimeout(pw.ttl);
        this.prewarmedLive = null;
        const abortPrewarm = () => pw.abort.abort();
        liveSignal.addEventListener("abort", abortPrewarm, { once: true });
        let spawned: { output: PassThrough; startSec: number; paced: boolean } | null;
        try {
          spawned = await pw.ready;
        } finally {
          liveSignal.removeEventListener("abort", abortPrewarm);
        }
        if (liveSignal.aborted) {
          if (spawned && !spawned.output.destroyed) spawned.output.destroy();
          throw abortError();
        }
        if (spawned && !spawned.output.destroyed && !spawned.output.writableEnded) {
          const { output, startSec, paced } = spawned;
          if (isDevPlayback()) {
            diagnosticLog("app", `${new Date().toISOString()} [TV live] claim-prewarm movie=${movieId} start=${startSec.toFixed(1)}s bufferedBytes=${output.readableLength}`);
          }
          for (const session of [...this.sessions]) if (client && session.client === client) this.dropSession(session, "live");
          this.liveStreams.add(output);
          const stop = () => output.destroy();
          liveSignal.addEventListener("abort", stop, { once: true });
          output.once("close", () => {
            liveSignal.removeEventListener("abort", stop);
            this.liveStreams.delete(output);
            releaseClientLive();
          });
          return { contentType, ...(paced ? { liveMaxMbps } : {}), body: output, headers: { "X-Lumex-Start-Sec": startSec.toFixed(3) } };
        }
        if (spawned && !spawned.output.destroyed) spawned.output.destroy();
      } else if (pw && !pw.taken) {
        this.cancelPrewarmLive();
      }

      const spawned = await this.spawnLiveStream(movieId, query, { ...call, signal: liveSignal }, { trackAsActive: true });
      if (!spawned) {
        releaseClientLive();
        return null;
      }
      spawned.output.once("close", releaseClientLive);
      return { contentType, ...(spawned.paced ? { liveMaxMbps } : {}), body: spawned.output, headers: { "X-Lumex-Start-Sec": spawned.startSec.toFixed(3) } };
    } catch (err) {
      releaseClientLive();
      throw err;
    }
  }

  private async spawnLiveStream(
    movieId: string,
    query: URLSearchParams,
    call: HlsCallOptions,
    streamOpts: { highWaterMark?: number; trackAsActive: boolean; onStartSec?: (startSec: number) => void },
  ): Promise<{ output: PassThrough; startSec: number; paced: boolean } | null> {
    const start = Number(query.get("start") ?? 0);
    if (!Number.isFinite(start) || start < 0 || start > 86400) return null;
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    const entry = this.entry(movieId, source);
    const plan = await entry.plan.join(call.signal);
    const v = plan.video;
    if (!v || !plan.classification.playable || plan.classification.delivery !== "hls" ||
        (plan.durationSec && start >= plan.durationSec)) return null;
    const id = query.get("audio");
    const track = id ? plan.audio.find(a => a.id === id) : plan.audio.find(a => a.default) ?? plan.audio[0];
    if (id && !track) return null;
    const subId = query.get("subtitle");
    const sub = subId ? plan.subtitles.find(t => t.id === subId) : undefined;
    const tc = await this.resolveTranscode(entry, plan, { quality: "auto", video: "auto" });
    if (tc?.options.encoder === "libx264") return null;
    if (subId && (!tc || !sub || !v.width || !v.height || !(await liveBurnInCodecs(this.ffmpeg())).has(sub.codec))) return null;
    const burnSubtitle = sub ? { ordinal: sub.ordinal, codec: sub.codec, forced: !!sub.forced, default: !!sub.default,
      width: v.width!, height: v.height! } : undefined;
    const probe: LiveMediaProbe = {
      ...v, videoCodec: v.codec, width: v.width ?? 0, height: v.height ?? 0, is10Bit: !!v.is10Bit,
      isHdr: !!v.hdr, hasDynamicHdr: !!v.dolbyVision, durationSec: plan.durationSec ?? 0,
      bitrateMbps: (plan.bitrateKbps ?? 0) / 1000,
      audioCodec: track ? codecNameFromLabel(track.codec) || "unknown" : "", audioChannels: track?.channels ?? 2,
    };
    // From zero, pipe the original bytes straight through. On resume, start at the preceding
    // indexed keyframe. When stream-copying video (!tc), start cleanly at seg.start with no
    // mid-GOP -ss; when transcoding (tc), discard only the short remainder before start.
    const layout = start > 0 ? await this.layout(entry, source, plan, call.signal, movieId) : undefined;
    const seg = layout?.segments.reduce((prev, next) => next.start <= start ? next : prev);
    const actualStart = !tc && start > 0 && seg ? seg.start : start;
    streamOpts.onStartSec?.(actualStart);
    const options = { probe, burnSubtitle, audioOrdinal: track?.ordinal, maxBitrateMbps: tc?.options.maxBitrateMbps ?? 0,
      startSec: start - (seg?.start ?? 0), outputTsOffsetSec: 0 };
    const signal = call.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    if (streamOpts.trackAsActive) {
      for (const session of [...this.sessions]) if (call.client && session.client === call.client) this.dropSession(session, "live");
    }
    const release = await this.acquireSessionSlots(movieId, signal);
    let activeInput: Readable | undefined;
    let activeWorker: Worker | undefined;
    let output: PassThrough | undefined;
    try {
      signal.throwIfAborted();
      const bin = this.ffmpeg();
      const out = new PassThrough({ highWaterMark: streamOpts.highWaterMark || 256 * 1024 });
      output = out;
      if (streamOpts.trackAsActive) this.liveStreams.add(out);
      const stop = () => out.destroy();
      const timer = setTimeout(stop, SEGMENT_FIRST_BYTE_TIMEOUT_MS);
      const devLog = isDevPlayback();
      const startedAt = performance.now();
      let retriedCpu = false;

      out.once("close", () => {
        clearTimeout(timer);
        this.liveStreams.delete(out);
        signal.removeEventListener("abort", stop);
        if (devLog) {
          const stderr = activeWorker?.stderr().slice(-240).replace(/\s+/g, " ") ?? "";
          diagnosticLog("app", `${new Date().toISOString()} [TV live] close movie=${movieId} elapsedMs=${Math.round(performance.now() - startedAt)} bufferedBytes=${out.readableLength} aborted=${signal.aborted}${stderr ? ` stderr=${stderr}` : ""}`);
        }
        activeInput?.destroy();
        activeWorker?.kill();
      });
      signal.addEventListener("abort", stop, { once: true });
      out.on("error", () => {}); // Can fail before the HTTP pipeline attaches.

      const startAttempt = async (allowNvdec: boolean): Promise<void> => {
        signal.throwIfAborted();
        const attemptInput = await source.createStream(seg?.byteStart ?? 0, source.size - 1);
        if (signal.aborted || out.destroyed) {
          attemptInput.destroy();
          release();
          return;
        }
        activeInput = attemptInput;
        let attemptWorker: Worker;
        if (!tc) {
          // Under the quality cap and no burn-in: stream-copy the original video and convert only incompatible audio (e.g. TrueHD/DTS -> AC-3).
          // BlockSlicer already starts cleanly on the IDR keyframe seg.start, so pass startSec: 0 (no mid-GOP -ss).
          const args = buildLiveRemuxSeekArgs({
            startSec: 0,
            outputTsOffsetSec: 0,
            probe,
            audioOrdinal: track?.ordinal,
          });
          attemptWorker = startWorker(this.launch(bin, [...REMUX_ALLOCATION_ARGS, ...args], "segment"), "segment");
        } else {
          const { gpu, hwDecode, hardwareDecode, maxResolution, encoder } = tc.options;
          if (encoder === "libx264" || encoder === "h264_nvenc") throw new Error("Unsupported live encoder");
          const useNvdec = allowNvdec && !burnSubtitle && hwDecode === "nvdec";
          if (gpu) {
            const decoder = useNvdec ? "nvdec" : "cpu";
            attemptWorker = gpuWorker(startDlnaGpuTranscode({ ...options, bin, video: gpu, decoder, pacedCeiling: true }));
          } else {
            // The live HTTP response paces the entire TS stream. A second peak limit
            // makes VideoToolbox undershoot its average target on macOS.
            const networkOnly = process.platform === "darwin" && encoder === "hevc_videotoolbox" && options.maxBitrateMbps > 0;
            const args = buildLiveTranscodeArgs({
              ...options, networkOnly, encoder, maxResolution, hwDecode: hardwareDecode ? "videotoolbox" : useNvdec ? "nvdec" : undefined,
            });
            attemptWorker = startWorker(this.launch(bin, [...REMUX_ALLOCATION_ARGS, ...args], "segment", useNvdec && usesNvdec(tc.options)), "segment");
          }
        }
        activeWorker = attemptWorker;
        if (devLog) {
          const mode = !tc ? "copy" : `${tc.options.encoder}/${allowNvdec && !burnSubtitle && tc.options.hwDecode === "nvdec" ? "nvdec" : tc.options.hardwareDecode ? "vt" : "cpu"}`;
          diagnosticLog("app", `${new Date().toISOString()} [TV live] start movie=${movieId} mode=${mode} start=${actualStart.toFixed(1)}s prewarm=${!streamOpts.trackAsActive}`);
        }
        let gotData = false;
        const stdout = attemptWorker.proc.stdout!;
        stdout.once("data", () => {
          gotData = true;
          clearTimeout(timer);
          if (devLog) {
            diagnosticLog("app", `${new Date().toISOString()} [TV live] first-byte movie=${movieId} elapsedMs=${Math.round(performance.now() - startedAt)}`);
          }
        });
        const canFallbackNvdec = allowNvdec && !retriedCpu && !burnSubtitle && tc?.options.hwDecode === "nvdec" && Boolean(tc.nvdecSource);
        stdout.on("error", () => {
          if (!gotData && canFallbackNvdec) return;
          stop();
        });
        stdout.pipe(out, { end: false });
        const slicer = layout && seg ? new BlockSlicer({ videoTracks: layout.videoTracks, startTicks: seg.startTicks,
          onEnd: () => attemptInput.destroy() }) : undefined;
        attemptInput.once("error", () => {
          if (activeInput === attemptInput) stop();
        });
        feedWorker(attemptWorker, layout?.headerFeed ?? Buffer.alloc(0), attemptInput, slicer);
        attemptWorker.exited.then(code => {
          stdout.unpipe(out);
          if (devLog && code !== 0 && !signal.aborted && !out.destroyed) {
            const detail = attemptWorker.stderr().slice(-300);
            diagnosticLog("app", `${new Date().toISOString()} [TV live] worker-exit movie=${movieId} code=${code} gotData=${gotData} elapsedMs=${Math.round(performance.now() - startedAt)}${detail ? ` stderr=${detail}` : ""}`);
          }
          if (code === 0) {
            release();
            out.end();
            return;
          }
          if (!gotData && canFallbackNvdec && !signal.aborted && !out.destroyed && isNvdecStartupError(attemptWorker.stderr())) {
            retriedCpu = true;
            attemptInput.destroy();
            reportNvdecStartupFailure(bin, tc!.nvdecSource!);
            entry.softwareDecode = true;
            void startAttempt(false).catch(() => {
              release();
              out.destroy(new Error("TV stream stopped"));
            });
            return;
          }
          release();
          out.destroy(new Error("TV stream stopped"));
        });
      };

      await startAttempt(true);
      return { output: out, startSec: actualStart, paced: Boolean(tc) };
    } catch (err) {
      output?.destroy();
      activeInput?.destroy();
      activeWorker?.kill();
      release();
      throw err;
    }
  }

  async hls(movieId: string, subPath: string, query: URLSearchParams, call: HlsCallOptions = {}): Promise<WebShareStreamResult | null> {
    const req = parseHlsPath(subPath);
    if (!req) return null;
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    const entry = this.entry(movieId, source);
    const plan = await entry.plan.join(call.signal);
    if (!plan.classification.playable || plan.classification.delivery !== "hls") return null;
    const quality = parseQuality(query.get("quality"));
    const video = parseVideoFormat(query.get("video"));
    const sound = parseAudioFormat(query.get("sound"));
    if (!quality || !video || !sound) return null;
    const choice: StreamChoice = { quality, video, sound };

    if (req.kind === "master") {
      const reason = query.get("videoReason");
      // Changing encoders requires a new initialization segment and codec configuration.
      if (video === "h264" && entry.retryAvcOnCpu) {
        entry.softwareAvc = true;
        entry.retryAvcOnCpu = false;
        webHlsLog(`avc-fallback movie=${movieId} reason=nvenc-worker`);
      }
      if (video === "h264" && reason && /^(canplaytype|capabilities|codec|hdr|error)$/.test(reason)) {
        webHlsLog(`video-fallback movie=${movieId} reason=${reason}`);
      }
      const rawStart = query.get("start");
      if (rawStart !== null && (!/^\d+(?:\.\d+)?$/.test(rawStart) || Number(rawStart) > 86400 || query.getAll("start").length !== 1)) return null;
      const audioParam = query.get("audio");
      let track: AudioPlan | undefined;
      if (audioParam !== null && audioParam !== "") {
        track = plan.audio.find((a) => a.id === audioParam);
        if (!track) return null;
      } else {
        track = plan.audio.find((a) => a.default) ?? plan.audio[0];
      }
      const requestedAt = performance.now();
      const preferAac = call.preferAac || query.get("aacOnly") === "1";
      const tc = call.client && rawStart !== null ? await this.resolveTranscode(entry, plan, choice) : null;
      if (call.client && tc) {
        const start = Number(rawStart);
        // Play during the movie page's own warm-up: let it settle, then keep it if it fits.
        const page = this.prewarmedHls.get(call.client);
        if (page?.movieId === movieId) await waitWithSignal(page.ready, call.signal);
        const layout = await this.layout(entry, source, plan, call.signal, movieId);
        const seg = layout.segments.reduce((prev, next) => next.start <= start ? next : prev);
        const audio = track && hlsAudioTrack(track, { preferAac });
        const vName = variantName(firstVariant(audio, await this.variantModes(audio, choice)));
        const warm = page?.session;
        if (!warm?.isPrewarm || !warm.matches(call.client, movieId, entry.key, vName, tc.capKey) || !warm.canServe(seg.index)) {
          const early = this.startHlsPrewarm(movieId, { start, audio: audioParam ?? "", quality, video, sound, preferAac }, call.client, true);
          // Once the pipeline exists, the playlist waits for its init instead of starting an encoder.
          if (early) await waitWithSignal(early.ready, call.signal);
        }
      }
      const master = await this.masterPlaylist(entry, source, plan, track && hlsAudioTrack(track, { preferAac }), choice, call.signal, movieId, rawStart === null ? undefined : Number(rawStart), !call.preferAac);
      this.traceMaster(call.client ?? "", movieId, requestedAt);
      return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from(master, "utf8") };
    }

    const variant = req.variant;
    if (variant.mode === "flac") {
      const track = plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
      if (!track || !track.lossless || !(await this.flacSupported())) return null;
    } else if (variant.mode !== "none") {
      const track = plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
      if (!track || !track.variants.includes(variant.mode)) return null;
    } else if (plan.audio.length) {
      return null;
    }
    const layout = await this.layout(entry, source, plan, call.signal, movieId);
    const timing = this.webTimings.get(call.client ?? "");
    const requested = `${variantName(variant)}/${quality}/${video}`;
    if (timing?.movieId === movieId && timing.variant !== requested) {
      webHlsLog(`variant-${timing.variant ? "switch" : "first"} movie=${movieId} variant=${requested} previous=${timing.variant ?? "none"} kind=${req.kind}`);
      timing.variant = requested;
    }
    if (req.kind === "playlist") {
      return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from(buildMediaPlaylist(layout.segments, streamQuery(choice)), "utf8") };
    }
    if (req.kind === "init") {
      const requestedAt = performance.now();
      const init = await this.init(entry, source, plan, layout, variant, choice, call.signal);
      this.traceInit(call.client ?? "", movieId, variant, requestedAt);
      return { contentType: "video/mp4", body: init };
    }
    if (req.kind !== "segment") return null;
    const segment = layout.segments[req.index];
    if (!segment) return null;
    const requestedAt = performance.now();
    const served: SegmentServed = { via: "new" };
    const body = await this.segment(movieId, entry, source, plan, layout, variant, segment, choice, call, served);
    this.traceSegment(call.client ?? "", movieId, segment.index, requestedAt, served);
    return { contentType: "video/mp4", body };
  }

  async subtitle(movieId: string, trackId: string, call: HlsCallOptions = {}): Promise<WebShareStreamResult | null> {
    const m = TRACK_ID_RE.exec(trackId);
    if (!m || m[1] === "a") return null;
    const source = await this.opts.openSource(movieId);
    if (!source) return null;
    if (m[1] === "sc") return this.sidecarSubtitle(movieId, source, trackId, call);
    const entry = this.entry(movieId, source);
    const plan = await entry.plan.join(call.signal);
    const track = plan.subtitles.find((s) => s.id === trackId);
    if (!track) return null;
    const index = await this.subtitleIndex(entry, source, call.signal);
    if (call.subtitleFormat === "pgs") {
      if (!index || !indexedPgsOrdinals(index).has(track.ordinal) || call.subtitlePage === undefined) return null;
      const requestedPage = call.subtitlePage;
      const trackKey = `${entry.key}\u0000pgs\u0000${track.ordinal}`;
      const pageKey = (p: number) => `${trackKey}\u0000${p}`;
      const pageJob = (p: number, initialPriority: 0 | 1): Promise<string> => {
        const window = { start: p * SUBTITLE_PAGE_SEC, end: (p + 1) * SUBTITLE_PAGE_SEC };
        const key = pageKey(p);
        const cached = this.subs.get(key);
        if (cached !== undefined) return Promise.resolve(cached);
        let job = this.subJobs.get(key);
        if (job) {
          if (initialPriority === 0) job.priority.priority = 0;
          return job.promise;
        }
        const priority: SubtitlePriority = { priority: initialPriority };
        const read = this.subtitleRangeReader(source, priority);
        const promise = extractMatroskaPgsSubtitle(read, index, track.ordinal, window, undefined, entry.subBlockCache)
          .then((pageData) => {
            const json = JSON.stringify(pageData);
            this.subs.set(key, json);
            return json;
          })
          .finally(() => this.subJobs.delete(key));
        job = { promise, priority };
        this.subJobs.set(key, job);
        return promise;
      };
      const triggerLookahead = () => {
        if (entry.closed) return;
        for (let ahead = 1; ahead <= SUBTITLE_PAGES_AHEAD; ahead += 1) {
          const nextPage = requestedPage + ahead;
          this.scheduleSubtitleLookahead(entry, trackKey, nextPage, () => pageJob(nextPage, 1));
        }
      };
      const cached = this.subs.get(pageKey(requestedPage));
      if (cached !== undefined) {
        triggerLookahead();
        return { contentType: "application/json; charset=utf-8", body: Buffer.from(cached, "utf8") };
      }
      const job = pageJob(requestedPage, 0);
      job.then(triggerLookahead, () => {});
      const json = await waitWithSignal(job, call.signal);
      return { contentType: "application/json; charset=utf-8", body: Buffer.from(json, "utf8") };
    }
    const indexed = index ? indexedTextOrdinals(index).has(track.ordinal) : false;
    if (!track.available && !indexed) return null;
    const page = indexed && !source.local ? call.subtitlePage : undefined;
    const trackKey = `${entry.key}\u0000${track.ordinal}`;
    const pageKey = (p: number | undefined) => `${trackKey}\u0000${p ?? "full"}`;
    // The requester joins with its signal; lookahead joins without one and keeps the job running.
    const pageJob = (p: number | undefined, initialPriority: 0 | 1, signal?: AbortSignal): Promise<string> => {
      const window = p === undefined ? undefined : { start: p * SUBTITLE_PAGE_SEC, end: (p + 1) * SUBTITLE_PAGE_SEC };
      const key = pageKey(p);
      const cached = this.subs.get(key);
      if (cached !== undefined) return Promise.resolve(cached);
      let job = this.subJobs.get(key);
      if (job) {
        if (initialPriority === 0) job.priority.priority = 0;
        return job.work ? job.work.join(signal) : waitWithSignal(job.promise, signal);
      }
      const priority: SubtitlePriority = { priority: initialPriority };
      const read = this.subtitleRangeReader(source, priority);
      // Indexed Matroska blocks are a few small reads; otherwise FFmpeg reads the whole (local) file.
      const work = new SharedWork((workSignal) => (indexed && index
        ? extractMatroskaSubtitle(read, index, track.ordinal, undefined, window, entry.subBlockCache)
          .then((srt) => srtToVtt(srt))
          .catch((err) => {
            if (!track.available || workSignal.aborted) throw err;
            diagnosticLog("app", `[WebShare] Indexed subtitle read failed (${(err as Error).message}); extracting with FFmpeg`);
            return this.extractSubtitle(source, track.ordinal, workSignal);
          })
        : this.extractSubtitle(source, track.ordinal, workSignal))
        .then((vtt) => { this.subs.set(key, vtt); return vtt; })
        .finally(() => { if (this.subJobs.get(key)?.work === work) this.subJobs.delete(key); }));
      work.promise.catch(() => {});
      job = { promise: work.promise, priority, work };
      this.subJobs.set(key, job);
      return work.join(signal);
    };
    const triggerLookahead = () => {
      if (page === undefined || entry.closed) return;
      for (let ahead = 1; ahead <= SUBTITLE_PAGES_AHEAD; ahead += 1) {
        const nextPage = page + ahead;
        this.scheduleSubtitleLookahead(entry, trackKey, nextPage, () => pageJob(nextPage, 1));
      }
    };
    const cached = this.subs.get(pageKey(page));
    if (cached !== undefined) {
      triggerLookahead();
      return { contentType: "text/vtt; charset=utf-8", body: Buffer.from(cached, "utf8") };
    }
    const job = pageJob(page, 0, call.signal);
    if (page !== undefined) job.then(triggerLookahead, () => {});
    const vtt = await job;
    return { contentType: "text/vtt; charset=utf-8", body: Buffer.from(vtt, "utf8") };
  }

  private subtitleRangeReader(source: WebShareSource, holder: SubtitlePriority): (start: number, end: number, signal?: AbortSignal) => Promise<Buffer> {
    return async (start, end, signal) => {
      const release = await this.subReads.acquire(holder, signal);
      try {
        return await readRange(source, start, end, signal);
      } finally {
        release();
      }
    };
  }

  private scheduleSubtitleLookahead(
    entry: MovieEntry,
    trackKey: string,
    page: number,
    run: () => Promise<string>,
  ): void {
    if (entry.closed) return;
    let state = this.subLookahead.get(trackKey);
    if (!state) {
      state = { running: false, activePage: null, pending: null };
      this.subLookahead.set(trackKey, state);
    }
    if (state.running && state.activePage === page && !state.pending) return;
    state.pending = { page, run };
    if (state.running) return;
    state.running = true;
    void (async () => {
      try {
        while (state.pending && !entry.closed) {
          const next = state.pending;
          state.pending = null;
          state.activePage = next.page;
          try {
            await next.run();
          } catch {
            // Lookahead is best-effort; foreground requests surface errors directly.
          }
        }
      } finally {
        state.activePage = null;
        state.running = false;
        if (!state.pending && this.subLookahead.get(trackKey) === state) {
          this.subLookahead.delete(trackKey);
        }
      }
    })();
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
        const promise = readSidecarVtt(track).finally(() => this.subJobs.delete(key));
        job = { promise, priority: { priority: 0 } };
        this.subJobs.set(key, job);
      }
      vtt = await waitWithSignal(job.promise, call.signal);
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

  private evictMovieEntry(entry: MovieEntry): void {
    entry.closed = true;
    this.sourceCache.forget(entry);
    entry.subBlockCache.clear();
    const prefix = `${entry.key}\u0000`;
    this.subs.deletePrefix(prefix);
    for (const k of this.subLookahead.keys()) {
      if (k.startsWith(prefix)) this.subLookahead.delete(k);
    }
  }

  private entry(movieId: string, source: WebShareSource, read?: InspectionRead): MovieEntry {
    const key = entryKeyFor(movieId, source);
    const existing = this.movies.get(movieId);
    if (existing && existing.key === key) {
      this.movies.delete(movieId);
      this.movies.set(movieId, existing);
      return existing;
    }
    if (existing) this.evictMovieEntry(existing);
    const profile = new Map<number, string>();
    const plan = new SharedWork((signal) => this.probe(source, profile, read, signal).then((p) => {
      this.remember(movieId, p.classification);
      return p;
    }));
    const entry: MovieEntry = {
      key,
      plan,
      profile,
      inits: new Map(),
      initJobs: new Map(),
      pendingInits: new Map(),
      videoCodecStrings: new Map(),
      subBlockCache: new MatroskaSubtitleBlockCache(),
    };
    // A failed or abandoned probe should not stick forever.
    plan.promise.catch(() => {
      if (this.movies.get(movieId) === entry) {
        this.movies.delete(movieId);
        this.evictMovieEntry(entry);
      }
    });
    this.movies.set(movieId, entry);
    while (this.movies.size > MOVIE_CACHE_ENTRIES) {
      const oldestId = this.movies.keys().next().value as string;
      const oldest = this.movies.get(oldestId)!;
      this.movies.delete(oldestId);
      this.evictMovieEntry(oldest);
    }
    return entry;
  }

  private remember(movieId: string, c: WebShareClassification): void {
    this.classifications.delete(movieId);
    this.classifications.set(movieId, c);
    if (this.classifications.size > 5000) this.classifications.delete(this.classifications.keys().next().value as string);
  }

  /** The Matroska subtitle index of a movie, read once per movie version; null when it has none. */
  private subtitleIndex(entry: MovieEntry, source: WebShareSource, signal?: AbortSignal, read?: InspectionRead): Promise<MatroskaSubtitleIndex | null> {
    if (!/\.(mkv|webm)$/i.test(source.name)) return Promise.resolve(null);
    if (!entry.subIndex) {
      entry.subIndex = readMatroskaSubtitleIndex(read ?? ((start, end) => readRange(source, start, end)), source.size).catch((err) => {
        diagnosticLog("app", `[WebShare] Subtitle index unavailable: ${(err as Error).message}`);
        return null;
      });
    }
    return waitWithSignal(entry.subIndex, signal);
  }

  /** Embedded subtitle ordinals that can be read without the whole file (indexed Matroska text & PGS). */
  private async readableSubtitleOrdinals(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, signal?: AbortSignal, read?: InspectionRead): Promise<{ text: Set<number>; pgs: Set<number> }> {
    if (!plan.subtitles.some((s) => !s.available)) return { text: new Set(), pgs: new Set() };
    const index = await this.subtitleIndex(entry, source, signal, read);
    return index
      ? { text: indexedTextOrdinals(index), pgs: indexedPgsOrdinals(index) }
      : { text: new Set(), pgs: new Set() };
  }

  private ffmpeg(): string {
    const bin = this.opts.ffmpegPath ?? findFfmpeg();
    if (!bin) throw new Error("FFmpeg is not available");
    return bin;
  }

  /** Whether lossless tracks can be sent as FLAC (`?sound=flac`): FFmpeg needs the flac encoder. */
  private async flacSupported(): Promise<boolean> {
    try {
      return await (this.opts.detectFlac ?? detectFlacSupport)(this.ffmpeg());
    } catch {
      return false;
    }
  }

  private launch(bin: string, args: string[], kind: "probe" | "segment" | "subtitle", nvdec = false): WorkerLaunch {
    return (this.opts.launch ?? defaultLaunch)(bin, args, kind, nvdec);
  }

  private async probe(source: WebShareSource, profiles: Map<number, string>, read?: InspectionRead, signal?: AbortSignal): Promise<MoviePlan> {
    try {
      return await this.runProbe(source, profiles, read, signal);
    } catch (err) {
      // An abandoned probe is not a result: never cache a fallback plan for it.
      if (signal?.aborted) throw err;
      // MP4 with its index (moov) at the end cannot be probed from a prefix; it still plays as Original.
      if (/\.(mp4|m4v)$/i.test(source.name) && !/blocked/i.test((err as Error).message)) {
        const plan = buildMoviePlan({ streams: [] }, { name: source.name, size: source.size, local: source.local });
        return { ...plan, classification: { playable: true, delivery: "original", badges: [] } };
      }
      throw err;
    }
  }

  private async runProbe(source: WebShareSource, profiles: Map<number, string>, read?: InspectionRead, signal?: AbortSignal): Promise<MoviePlan> {
    const bin = this.opts.ffprobePath ?? findFfprobe();
    if (!bin) throw new Error("FFprobe is not available");
    const tool = source.derived && await toolBuildIdentity(bin);
    // An unknown FFprobe build stores and reuses nothing.
    const storedName = tool && `probe|${tool}|${buildProbeArgs().join(" ")}`;
    const stored = storedName && await source.derived!.read(storedName);
    signal?.throwIfAborted();
    if (stored) return this.planFromProbe(JSON.parse(stored.toString("utf8")) as ProbeOutput, source, profiles);
    const shared = storedName
      ? source.derived!.readShared?.(storedName, signal).then(usableProbe).catch(() => undefined)
      : undefined;
    // Without a usable shared result the header is checked here, and the index readers use the same bytes.
    const prefixEnd = Math.min(source.size, PROBE_PREFIX_BYTES) - 1;
    const stopPrefix = new AbortController();
    const prefixSignal = signal ? AbortSignal.any([signal, stopPrefix.signal]) : stopPrefix.signal;
    const reading = read ? read(0, prefixEnd, prefixSignal) : readRange(source, 0, prefixEnd, prefixSignal);
    // A usable shared result ends the wait, like a stored one: the source's header was checked
    // when it was opened (driveMovieReady). Its prefix read is stopped, not left downloading.
    let early: ProbeOutput | undefined;
    if (shared) {
      const prefixDone = reading.then(() => undefined);
      early = await Promise.race([prefixDone, shared.then((hit) => hit ?? prefixDone)]);
    }
    if (early) {
      stopPrefix.abort();
      reading.catch(() => {});
      signal?.throwIfAborted();
      return this.planFromProbe(early, source, profiles);
    }
    const prefix = await reading;
    signal?.throwIfAborted();
    // The same passive header gate as playback, before any parser sees the bytes.
    assertVideoHeader(prefix.subarray(0, HEADER_BYTES), source.name);
    const parsed = await sharedOrMade(shared, async (makeSignal) => {
      const output = await this.probePrefix(bin, prefix, makeSignal);
      const made = JSON.parse(output.toString("utf8")) as ProbeOutput;
      if (storedName) source.derived!.write(storedName, output);
      return made;
    }, signal);
    signal?.throwIfAborted();
    return this.planFromProbe(parsed, source, profiles);
  }

  private async probePrefix(bin: string, prefix: Buffer, signal?: AbortSignal): Promise<Buffer> {
    const release = await this.acquireShort(signal);
    let stop = () => {};
    try {
      signal?.throwIfAborted();
      const worker = startWorker(this.launch(bin, buildProbeArgs(), "probe"), "probe");
      stop = () => worker.kill();
      signal?.addEventListener("abort", stop, { once: true });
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
      signal?.throwIfAborted();
      if (code !== 0 || length > MAX_PROBE_OUTPUT) throw new Error("Could not inspect the movie's streams");
      return Buffer.concat(chunks);
    } finally {
      signal?.removeEventListener("abort", stop);
      release();
    }
  }

  private planFromProbe(parsed: ProbeOutput, source: WebShareSource, profiles: Map<number, string>): MoviePlan {
    let ordinal = 0;
    for (const s of parsed.streams ?? []) {
      if (s.codec_type === "audio") {
        if (typeof s.profile === "string") profiles.set(ordinal, s.profile);
        ordinal += 1;
      }
    }
    return buildMoviePlan(parsed, { name: source.name, size: source.size, local: source.local });
  }

  /**
   * Name of a stored init segment: everything that decides its bytes, down to the FFmpeg build, the
   * exact worker arguments and, for NVENC, the driver that writes the parameter sets. Undefined when
   * it is not stored; VideoToolbox decoding also uses making the init as its trial.
   */
  private async storedInitName(source: WebShareSource, plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, tc?: SegmentTranscodeOptions): Promise<string | undefined> {
    if (!source.derived || tc?.hardwareDecode) return undefined;
    const bin = this.ffmpeg();
    const tool = await toolBuildIdentity(bin);
    if (!tool) return undefined;
    const inputs = tc?.gpu
      ? [hlsGpuTranscodeOptions(this.gpuTranscode(plan, layout, variant, tc, layout.segments[0])), nvencDriverIdentity()]
      : this.segmentArgs(plan, variant, tc);
    const hash = createHash("sha256").update(JSON.stringify([inputs, tool])).digest("hex");
    return `init|${variantName(variant)}|${hash}`;
  }

  private async storedInit(source: WebShareSource, name: string | undefined): Promise<Buffer | undefined> {
    return wholeInit(name ? await source.derived?.read(name) : undefined);
  }

  private layout(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, signal?: AbortSignal, movieId?: string, read?: InspectionRead): Promise<MatroskaLayout> {
    if (!entry.layout) {
      const startedAt = performance.now();
      entry.layout = readMatroskaLayout(source, plan.durationSec, read);
      entry.layout.then((layout) => {
        webHlsLog(`index-ready${movieId ? ` movie=${movieId}` : ""} ms=${Math.round(performance.now() - startedAt)} segments=${layout.segments.length} local=${source.local}`);
      }, () => {});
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

  /** Decide whether the active quality cap requires transcoding this movie's video stream. */
  private activeCapDecision(
    plan: MoviePlan,
    quality: WebShareQuality,
  ): { maxBitrateMbps: number; configuredBitrateMbps: number; overBitrate: boolean; maxResolution: number; scale: boolean; capKey: string } | null {
    if (quality === "original") return null;
    const customMbps = parseCustomBitrateMbps(quality);
    const raw: WebShareQualityCap | undefined = quality === "auto"
      ? this.opts.getQualityCap?.()
      : customMbps !== null
        ? { maxBitrateMbps: customMbps, maxResolution: 0 }
        : QUALITY_PRESETS[quality as "1080p" | "720p"];
    if (!raw) return null;
    const configuredBitrateMbps = typeof raw.maxBitrateMbps === "number" && Number.isFinite(raw.maxBitrateMbps) && raw.maxBitrateMbps > 0
      ? raw.maxBitrateMbps
      : 0;
    const maxResolution = raw.maxResolution === 720 || raw.maxResolution === 1080 ? raw.maxResolution : 0;
    const scale = maxResolution > 0 && typeof plan.video?.height === "number" && plan.video.height > maxResolution;
    const overBitrate = configuredBitrateMbps > 0 && typeof plan.bitrateKbps === "number" && plan.bitrateKbps > configuredBitrateMbps * 1000;
    if (!scale && !overBitrate) return null;
    return {
      maxBitrateMbps: configuredBitrateMbps,
      configuredBitrateMbps,
      overBitrate,
      maxResolution,
      scale,
      capKey: `tc-${Math.round(configuredBitrateMbps)}-${scale ? maxResolution : 0}`,
    };
  }

  private async resolveTranscode(
    entry: MovieEntry,
    plan: MoviePlan,
    choice: StreamChoice,
  ): Promise<{ options: SegmentTranscodeOptions; capKey: string; nvdecSource?: NvdecSource } | null> {
    const decision = this.activeCapDecision(plan, choice.quality);
    if (choice.video === "h264") return this.resolveH264(entry, plan, decision);
    if (!decision) return null;
    const ffmpegBin = this.ffmpeg();
    const detect = this.opts.detectEncoder ?? detectLiveVideoEncoder;
    let encoder = await detect(ffmpegBin);
    // Without a bitrate cap only encoders with a constant-quality mode here stay in hardware.
    if (decision.maxBitrateMbps <= 0 && encoder !== "hevc_videotoolbox" && encoder !== "hevc_nvenc") {
      encoder = "libx265";
    }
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
   * `?video=h264`: 8-bit AVC, capped at 1080p / H264_MAX_BITRATE_MBPS (or the quality
   * choice when lower), tone-mapped to SDR when the source is HDR and FFmpeg has the filters.
   */
  private async resolveH264(
    entry: MovieEntry,
    plan: MoviePlan,
    decision: { maxBitrateMbps: number; maxResolution: number } | null,
  ): Promise<{ options: SegmentTranscodeOptions; capKey: string }> {
    const maxResolution = decision && decision.maxResolution > 0 ? Math.min(decision.maxResolution, H264_MAX_RESOLUTION) : H264_MAX_RESOLUTION;
    const maxBitrateMbps = decision && decision.maxBitrateMbps > 0 ? Math.min(decision.maxBitrateMbps, H264_MAX_BITRATE_MBPS) : H264_MAX_BITRATE_MBPS;
    const scale = typeof plan.video?.height === "number" && plan.video.height > maxResolution;
    const transfer = hdrTransferOf(plan.video);
    const detect = this.opts.detectToneMap ?? detectToneMapSupport;
    const toneMap = transfer && await detect(this.ffmpeg()) ? transfer : undefined;
    // Scale and tone-map in the strict decoder before sending raw NV12 to NVENC.
    const gpu = !entry.softwareAvc && this.gpuWorkers() && plan.video
      && await canEncodeRawNvenc(this.ffmpeg(), false, "h264_nvenc")
      ? liveGpuVideoPlan({ ...liveVideoFromPlan(plan.video), is10Bit: false }, maxResolution, "fast_bilinear")
      : null;
    if (gpu && toneMap) {
      gpu.filter = hdrToSdrFilters({ transfer: toneMap, colorRange: plan.video?.colorRange, maxResolution }).join(",");
    }
    return {
      capKey: `${gpu ? "nvenc-" : ""}h264-${Math.round(maxBitrateMbps)}-${scale ? maxResolution : 0}${toneMap ? `-sdr${toneMap}` : ""}`,
      options: {
        encoder: gpu ? "h264_nvenc" : "libx264",
        ...(gpu ? { gpu } : {}),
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
    return process.platform === "win32" && !this.opts.launch;
  }

  /** Windows NVENC: one split GPU transcode from `startSeg` (see gpu-live.ts). */
  private startGpuWorker(plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, transcode: SegmentTranscodeOptions, startSeg: HlsSegment): Worker {
    return gpuWorker(startHlsGpuTranscode(this.gpuTranscode(plan, layout, variant, transcode, startSeg)));
  }

  private gpuTranscode(plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, transcode: SegmentTranscodeOptions, startSeg: HlsSegment): Parameters<typeof hlsGpuTranscodeOptions>[0] {
    const track = variant.mode === "none" ? undefined : plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
    const gpu = transcode.gpu;
    if (!gpu || !plan.video) throw new Error("GPU transcode without a GPU plan");
    return {
      bin: this.ffmpeg(),
      video: liveVideoFromPlan(plan.video),
      transcode: { ...transcode, gpu },
      audio: track && variant.mode !== "none" ? { ordinal: track.ordinal, mode: variant.mode, aacChannels: track.aacChannels, ...(track.channels ? { channels: track.channels } : {}) } : undefined,
      startSec: startSeg.start,
      durationSec: plan.durationSec,
      boundaries: layout.segments.map((s) => s.start),
    };
  }

  private async masterPlaylist(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, track: AudioPlan | undefined, choice: StreamChoice, signal?: AbortSignal, movieId?: string, start?: number, adaptive = true): Promise<string> {
    const layout = await this.layout(entry, source, plan, signal, movieId);
    const tc = await this.resolveTranscode(entry, plan, choice);
    const capKey = tc?.capKey ?? "copy";
    const modes = await this.variantModes(track, choice);
    const first = firstVariant(track, modes);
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
    // All rungs address the same cached Matroska segment plan. Only advertise a lower rung
    // when Auto copies the source, so no host cap is exceeded and no extra encoder is probed.
    if (adaptive && !tc && choice.quality === "auto" && (plan.bitrateKbps ?? 0) > 25_000) {
      const avc = video.startsWith("avc1");
      const lower: StreamChoice = { ...choice, quality: "1080p", video: avc ? "h264" : "auto" };
      const height = outHeight && Math.min(1080, outHeight);
      const width = height && outWidth && outHeight ? Math.max(2, Math.round(outWidth * height / outHeight / 2) * 2) : outWidth;
      // Declare decoder requirements for the capped encode without running a trial worker.
      // High AVC or Main/Main10 HEVC, allowing 1080p60 and wider cinema aspect ratios.
      const large = (width ?? 1920) * (height ?? 1080) > 2_097_152 || (plan.video?.frameRate ?? 30) > 60;
      const profile = plan.video?.is10Bit ? "2.4" : "1.6";
      const codec = avc ? (large ? "avc1.640033" : "avc1.64002a")
        : `hvc1.${profile}.L${large ? 153 : 123}.B0`;
      variants.push({
        ...variants[0], path: `${variantName(first)}/index.m3u8${streamQuery(lower)}`,
        codecs: codec + variants[0].codecs.slice(video.length),
        bandwidth: avc ? 15_000_000 : 18_000_000, averageBandwidth: avc ? 10_000_000 : 12_000_000, width, height,
      });
    }
    const master = buildMasterPlaylist(variants);
    return start === undefined ? master : master.replace("#EXTM3U\n", `#EXTM3U\n#EXT-X-START:TIME-OFFSET=${start.toFixed(3)},PRECISE=YES\n`);
  }

  /** The master playlist's audio variants, in listed order. */
  private async variantModes(track: AudioPlan | undefined, choice: StreamChoice): Promise<Array<VariantKey["mode"]>> {
    // `?sound=flac` lists only the FLAC variant: the player asked because it can decode FLAC, and a
    // single variant keeps hls.js and Safari from picking the AAC one. A decode failure makes the
    // player ask again without it.
    const flac = Boolean(track?.lossless) && choice.sound === "flac" && await this.flacSupported();
    return !track ? ["none"] : flac ? ["flac"] : track.variants.slice(0, 1);
  }

  private semaphoreFor(movieId: string): Semaphore {
    let s = this.perMovie.get(movieId);
    if (!s) this.perMovie.set(movieId, (s = new Semaphore(this.opts.maxWorkersPerMovie ?? DEFAULT_MAX_WORKERS_PER_MOVIE)));
    return s;
  }

  private async init(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, choice: StreamChoice, signal?: AbortSignal): Promise<Buffer> {
    const tc = await this.resolveTranscode(entry, plan, choice);
    const cacheKey = `${variantName(variant)}|${tc?.capKey ?? "copy"}`;
    const pending = entry.pendingInits.get(cacheKey);
    if (pending) await waitWithSignal(pending, signal);
    const running = entry.initJobs.get(cacheKey);
    if (running) return running.join(signal);
    const done = entry.inits.get(cacheKey);
    if (done) return waitWithSignal(done, signal);
    const work = new SharedWork((workSignal) => this.makeInit(entry, source, plan, layout, variant, tc?.options, workSignal).catch((err) => {
        // Cancelled because every requester left: not a decode failure.
        if (workSignal.aborted) throw err;
        if (tc?.options.encoder === "h264_nvenc") {
          entry.softwareAvc = true;
          webHlsLog("avc-fallback reason=nvenc-init");
          return this.init(entry, source, plan, layout, variant, choice, workSignal);
        }
        if (tc?.options.hardwareDecode) {
          // The init doubles as the VideoToolbox trial: the vld path has no software fallback,
          // so a rejected stream (unsupported profile, older Mac) switches this movie to software decode.
          diagnosticLog("app", `[WebShare] VideoToolbox decode failed; using software decode: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
          entry.softwareDecode = true;
          return this.init(entry, source, plan, layout, variant, choice, workSignal);
        }
        const stderr = (err as { stderr?: string } | null)?.stderr ?? (err instanceof Error ? err.message : String(err));
        if (tc?.options.hwDecode === "nvdec" && tc.nvdecSource && isNvdecStartupError(stderr)) {
          reportNvdecStartupFailure(this.ffmpeg(), tc.nvdecSource);
          entry.softwareDecode = true;
          return this.init(entry, source, plan, layout, variant, choice, workSignal);
        }
        throw err;
      }));
    entry.initJobs.set(cacheKey, work);
    entry.inits.set(cacheKey, work.promise);
    work.promise.catch(() => {
      if (entry.inits.get(cacheKey) === work.promise) entry.inits.delete(cacheKey);
    }).finally(() => {
      if (entry.initJobs.get(cacheKey) === work) entry.initJobs.delete(cacheKey);
    });
    return work.join(signal);
  }

  private dropSession(session: ContinuousHlsSession, reason = "dropped"): void {
    webHlsLog(`pipeline-stop movie=${session.movieId} index=${session.startIndex} variant=${session.variant} producing=${session.producing} reason=${reason}`);
    this.sessions.delete(session);
    if (session.profileId) profileEvent("session-drop", { sid: session.profileId, reason: reason.slice(0, 40) });
    if (session.isPrewarm) {
      for (const pw of this.prewarmedHls.values()) {
        if (pw.session === session) {
          this.discardHlsPrewarm(pw, reason);
          return;
        }
      }
    }
    session.destroy();
  }

  private evictIdleSession(movieId?: string): boolean {
    // Unclaimed page-open prewarms give way first.
    for (const session of this.sessions) {
      if (movieId !== undefined && session.movieId !== movieId) continue;
      if (session.isPrewarm && session.holdingSlots) {
        this.dropSession(session, "evicted");
        return true;
      }
    }
    // A viewer between requests should keep their current worker ahead of a spare rendition.
    let victim: ContinuousHlsSession | undefined;
    for (const session of this.sessions) {
      if (movieId !== undefined && session.movieId !== movieId) continue;
      if (!session.holdingSlots || !session.isIdle()) continue;
      victim ??= session;
      if (session.isParked) {
        victim = session;
        break;
      }
    }
    if (!victim) return false;
    this.dropSession(victim);
    return true;
  }

  private acquireGlobal(signal?: AbortSignal): Promise<() => void> {
    while (!this.global.hasAvailable()) {
      if (!this.evictIdleSession()) break;
    }
    return this.global.acquire(signal);
  }

  /** Probe, init and subtitle work: its own pool when configured, else the shared playback pool. */
  private acquireShort(signal?: AbortSignal): Promise<() => void> {
    return this.short ? this.short.acquire(signal) : this.acquireGlobal(signal);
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

  private async makeInit(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, transcode?: SegmentTranscodeOptions, signal?: AbortSignal): Promise<Buffer> {
    const storedName = await this.storedInitName(source, plan, layout, variant, transcode);
    const stored = await this.storedInit(source, storedName);
    if (stored) return stored;
    signal?.throwIfAborted();
    const shared = storedName ? source.derived!.readShared?.(storedName, signal).then(wholeInit, () => undefined) : undefined;
    return sharedOrMade(shared, (makeSignal) => this.runInit(entry, source, plan, layout, variant, storedName, transcode, makeSignal), signal);
  }

  private async runInit(entry: MovieEntry, source: WebShareSource, plan: MoviePlan, layout: MatroskaLayout, variant: VariantKey, storedName: string | undefined, transcode?: SegmentTranscodeOptions, signal?: AbortSignal): Promise<Buffer> {
    const seg = layout.segments[0];
    const end = Math.min(seg.byteEnd, seg.byteStart + INIT_INPUT_BYTES) - 1;
    const release = await this.acquireShort(signal);
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      const body = await this.sourceCache.open(entry, source, seg.byteStart, end, abort.signal);
      if (abort.signal.aborted) {
        body.destroy();
        throw abortError();
      }
      const worker = transcode?.gpu
        ? this.startGpuWorker(plan, layout, variant, transcode, seg)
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
      signal?.throwIfAborted();
      if (!init) {
        const stderr = worker.stderr();
        const err = new Error(`Could not prepare the stream${stderr ? `: ${stderr.slice(0, 200)}` : ""}`) as Error & { stderr?: string };
        if (stderr) err.stderr = stderr;
        throw err;
      }
      if (storedName) source.derived!.write(storedName, init);
      return init;
    } finally {
      signal?.removeEventListener("abort", cancel);
      abort.abort();
      release();
    }
  }

  private segmentArgs(plan: MoviePlan, variant: VariantKey, transcode?: SegmentTranscodeOptions): string[] {
    const track = variant.mode === "none" ? undefined : plan.audio.find((a) => a.ordinal === variant.audioOrdinal);
    return buildSegmentArgs({
      videoCodec: plan.video?.codec ?? "",
      ...(track && variant.mode !== "none" ? { audio: { ordinal: track.ordinal, mode: variant.mode, aacChannels: track.aacChannels, ...(track.channels ? { channels: track.channels } : {}) } } : {}),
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
    served: SegmentServed = { via: "new" },
  ): Promise<Readable> {
    call.signal?.throwIfAborted();
    const entryKey = entry.key;
    const tc = await this.resolveTranscode(entry, plan, choice);
    call.signal?.throwIfAborted();
    const capKey = tc?.capKey ?? "copy";
    const vName = variantName(variant);
    const client = call.client ?? "";
    if (client) this.cancelClientLive(client);

    const pending = client ? this.prewarmedHls.get(client) : undefined;
    if (pending && pending.movieId !== movieId) {
      this.discardHlsPrewarm(pending, "other-movie");
    } else if (pending && !pending.session) {
      // Play arrived while the page-open prewarm is still reading the index: wait for its pipeline
      // instead of starting a second one.
      await waitWithSignal(pending.ready, call.signal);
    }

    const recent = [...this.sessions].reverse();
    // The same viewer's detail-page preload handed its pipeline off: continue it under this token.
    if (client && call.owner) {
      const handed = recent.find((s) => s.handedOffBy === call.owner && s.sameStream(movieId, entryKey, vName, capKey) && s.canServe(seg.index));
      if (handed) {
        handed.adopt(client);
        served.adopted = true;
      }
    }
    const matches = (existing: ContinuousHlsSession) =>
      existing.matches(client, movieId, entryKey, vName, capKey) && existing.canServe(seg.index);
    // Prefer a matching prewarm, then the most recently used compatible pipeline.
    let session = recent.find((s) => s.isPrewarm && matches(s)) ?? recent.find(matches);
    const roomForSwitch = session || (this.global.hasAvailable() && this.semaphoreFor(movieId).hasAvailable());
    let keptAlternate = false;
    for (const existing of recent) {
      if (existing === session) continue;
      if (client !== "" && existing.client === client) {
        if (existing.isPrewarm && existing.matches(client, movieId, entryKey, vName, capKey) && seg.index < existing.startIndex) {
          // Safari can read an early segment before it seeks to the resume point: keep the prewarm for that seek.
          this.notePrewarmEarlyRequest(existing, seg.index);
          served.keptPrewarm = true;
          continue;
        }
        if (roomForSwitch && !keptAlternate && !existing.isPrewarm && existing.entryKey === entryKey
          && existing.capKey === "copy" // Never two transcodes for one viewer (see runHlsPrewarm).
          && (existing.variant !== vName || existing.capKey !== capKey) && existing.canServe(seg.index)) {
          // A player can alternate between nearby rendition requests during ABR. Keep one
          // previous worker when slots permit, and let its outstanding responses drain.
          existing.park();
          keptAlternate = true;
          continue;
        }
        // Seek, movie change, variant change, or quality-cap change for this client.
        this.dropSession(existing, existing.isPrewarm
          ? prewarmMismatch(existing, movieId, entryKey, vName, capKey, seg.index)
          : existing.movieId !== movieId || existing.entryKey !== entryKey ? "other-movie"
          : existing.variant !== vName ? "variant"
          : existing.capKey !== capKey ? "quality"
          : `seek-to-${seg.index}`);
      } else if (client === "" && existing.matches("", movieId, entryKey, vName, capKey)) {
        // Anonymous request sought outside its previous continuous session's window.
        this.dropSession(existing);
      }
    }

    if (session?.isPrewarm) {
      served.via = "prewarm";
      served.prewarmAgeMs = this.claimHlsPrewarm(session, seg.index);
      for (const other of [...this.sessions]) {
        if (other !== session && other.client === client && client !== "") this.dropSession(other);
      }
    } else if (session) {
      served.via = "reuse";
    }

    if (!session) {
      session = this.createSession({ client, movieId, entry, source, plan, layout, variant, tc, startIndex: seg.index });
    } else {
      this.sessions.delete(session);
      this.sessions.add(session);
    }

    try {
      entry.sourcePlayhead = seg.byteStart;
      return await session.readSegment(seg.index, call.signal);
    } catch (err) {
      const stderr = (err as { startupStderr?: string } | null)?.startupStderr;
      if (tc?.options.encoder === "h264_nvenc" && stderr?.includes("GPU encoder:") && !call.signal?.aborted) {
        entry.retryAvcOnCpu = true;
      }
      if (capKey.includes("h264-")) {
        const reason = call.signal?.aborted ? "request-aborted" : stderr ? "worker" :
          err instanceof Error && err.message === "Segment timed out" ? "timeout" : "stream-ended";
        webHlsLog(`avc-request-ended movie=${movieId} index=${seg.index} reason=${reason}`);
      }
      if (tc?.options.hwDecode === "nvdec" && tc.nvdecSource && stderr && isNvdecStartupError(stderr)) {
        reportNvdecStartupFailure(this.ffmpeg(), tc.nvdecSource);
        entry.softwareDecode = true;
        return this.segment(movieId, entry, source, plan, layout, variant, seg, choice, call, served);
      }
      throw err;
    }
  }

  private async extractSubtitle(source: WebShareSource, ordinal: number, signal?: AbortSignal): Promise<string> {
    const release = await this.acquireShort(signal);
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      const body = await source.createStream(0, source.size - 1);
      if (abort.signal.aborted) {
        body.destroy();
        throw abortError();
      }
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
      signal?.throwIfAborted();
      if (code !== 0 || abort.signal.aborted) throw new Error("Could not extract subtitles");
      return srtToVtt(Buffer.concat(chunks).toString("utf8"));
    } finally {
      signal?.removeEventListener("abort", cancel);
      abort.abort();
      release();
    }
  }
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

/**
 * Windows Web Sharing GPU transcode from one segment on: the same output as buildSegmentArgs
 * (HEVC `hvc1` + one audio track in fMP4, source timestamps + HLS_TIMESTAMP_OFFSET_SEC), split
 * across the GPU worker set. The strict worker keeps source timestamps (`-copyts`), the decoder's
 * frame grid starts at the segment's keyframe and the muxer places the NVENC output there.
 */
/** Forced IDR frames cover this many upcoming segment boundaries; later ones fall back to `-g` (cut at the next keyframe). */
const HLS_FORCED_KEYFRAME_SEGMENTS = 3000;
/** Force each IDR slightly before the boundary's millisecond timestamp so its own frame (not the next) is chosen. */
const HLS_KEYFRAME_EPSILON_SEC = 0.004;

/** Windows NVENC HLS: NVDEC decode with no filter or supported CUDA scaling runs as zero-copy CUDA -> NVENC in one GPU worker. */
export function hlsGpuZeroCopy(tc: SegmentTranscodeOptions & { gpu: LiveGpuVideoPlan }, bin?: string): boolean {
  return tc.hwDecode === "nvdec" && (!tc.gpu.filter || Boolean(bin && liveCudaScale(bin, tc.gpu)));
}

/**
 * Worker set for one Windows NVENC HLS session (see startHlsGpuTranscode). Pure, so tests can check it.
 * Zero-copy when eligible (hlsGpuZeroCopy): the strict demuxer's video-only Matroska goes straight
 * to the GPU worker and only compressed video crosses processes. Otherwise raw frames from the
 * NVDEC worker or the strict CPU decoder are validated in Node and piped to NVENC.
 * Both put video at 0 = `startSec` (the segment keyframe) and the muxer offsets it back by startSec;
 * both force IDR frames at the next segment boundaries (`boundaries`: absolute source seconds).
 */
export function hlsGpuTranscodeOptions(o: {
  bin: string;
  video: LiveVideoSource;
  transcode: SegmentTranscodeOptions & { gpu: LiveGpuVideoPlan };
  audio?: HlsAudioOutput;
  startSec: number;
  durationSec?: number;
  boundaries?: readonly number[];
}): LiveGpuTranscodeOptions {
  const { transcode: tc } = o;
  const startSec = Number.isFinite(o.startSec) && o.startSec > 0 ? o.startSec : 0;
  const rate = tc.maxBitrateMbps > 0 ? hlsRateArgs(tc) : ["-cq", "23", "-b:v", "0"];
  const keyframeTimes = (o.boundaries ?? [])
    .filter((t) => t > startSec)
    .slice(0, HLS_FORCED_KEYFRAME_SEGMENTS)
    .map((t) => t - startSec - HLS_KEYFRAME_EPSILON_SEC);
  const avc = tc.encoder === "h264_nvenc";
  const video = avc && tc.toneMap
    ? { ...o.video, is10Bit: false, hdr10: undefined, colorPrimaries: "bt709", colorTransfer: "bt709", colorSpace: "bt709", colorRange: "tv" }
    : o.video;
  const zeroCopy = !avc && hlsGpuZeroCopy(tc, o.bin);
  return {
    bin: o.bin,
    decoder: tc.hwDecode === "nvdec" ? "nvdec" : "cpu",
    zeroCopyGpu: zeroCopy,
    source: { formats: HLS_INPUT_FORMATS, inputArgs: ["-f", "matroska"], copyts: true },
    videoOrdinal: 0,
    video: tc.gpu,
    startSec,
    audio: o.audio ? {
      ordinal: o.audio.ordinal,
      codecArgs: hlsAudioCodecArgs(o.audio),
    } : undefined,
    encoderArgs: zeroCopy
      ? liveZeroCopyNvencArgs(o.video, rate, startSec, { copyts: true, keyframeTimes }, tc.gpu)
      : liveNvencArgs(video, tc.gpu.geometry, rate, keyframeTimes, avc),
    // hvc1 (parameter sets in the sample entry) is what Safari requires for HEVC in MP4.
    muxerArgs: liveMuxerArgs(Boolean(o.audio), startSec, ["-tag:v", avc ? "avc1" : "hvc1", ...hlsFmp4OutputArgs()]),
    durationSec: o.durationSec,
  };
}

export function startHlsGpuTranscode(o: Parameters<typeof hlsGpuTranscodeOptions>[0]): LiveGpuTranscode {
  return new LiveGpuTranscode(hlsGpuTranscodeOptions(o));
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

/** An init segment that is complete, with nothing after it. */
function wholeInit(data: Buffer | undefined): Buffer | undefined {
  return data && extractInitSegment(data)?.length === data.length ? data : undefined;
}

/** What `make` returns, or the shared result when it arrives first. `make` is then stopped through its signal. */
async function sharedOrMade<T>(
  shared: Promise<T | undefined> | undefined, make: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  if (!shared) return make(signal);
  // It may have arrived already: then nothing needs to start.
  const ready = await Promise.race([shared, Promise.resolve(undefined)]);
  if (ready !== undefined) return ready;
  const abort = new AbortController();
  const made = make(signal ? AbortSignal.any([signal, abort.signal]) : abort.signal);
  const first = await Promise.race([shared, made]);
  if (first === undefined) return made;
  made.catch(() => {});
  abort.abort();
  return first;
}

/** A usable shared ffprobe output: a JSON object. */
function usableProbe(data: Buffer | undefined): ProbeOutput | undefined {
  if (!data) return undefined;
  const parsed: unknown = JSON.parse(data.toString("utf8"));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as ProbeOutput : undefined;
}

/** Changes when the file is replaced (size or date); for a per-machine driver file. */
function fileIdentity(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${Math.round(stat.mtimeMs)}`;
  } catch {
    return "none";
  }
}

function nvencDriverIdentity(): string {
  return fileIdentity(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "nvEncodeAPI64.dll"));
}

/** How a segment request was served (diagnostics). */
interface SegmentServed {
  via: "prewarm" | "new" | "reuse";
  prewarmAgeMs?: number;
  /** Served beside a kept prewarm (an early segment before the resume seek). */
  keptPrewarm?: boolean;
  /** Continued a pipeline handed off by the same viewer's released token (detail preload -> Play). */
  adopted?: boolean;
}

/** Timestamped `[Web HLS]` line in the app diagnostic log (browser HLS start-up timing; low volume). */
function webHlsLog(message: string): void {
  diagnosticLog("app", `${new Date().toISOString()} [Web HLS] ${message}`);
}

/** The variant the master playlist lists first (the one players start with). */
function firstVariant(track: AudioPlan | undefined, modes: Array<VariantKey["mode"]>): VariantKey {
  const mode = modes[0];
  return track && mode !== "none" ? { audioOrdinal: track.ordinal, mode } : { audioOrdinal: null, mode: "none" };
}

/** Why a real segment request could not use this client's prewarmed session. */
function prewarmMismatch(session: ContinuousHlsSession, movieId: string, entryKey: string, variant: string, capKey: string, index: number): string {
  if (session.movieId !== movieId || session.entryKey !== entryKey) return "movie";
  if (session.variant !== variant) return `variant(${variant}!=${session.variant})`;
  if (session.capKey !== capKey) return "cap";
  return `index(${index}!=${session.startIndex})`;
}

function entryKeyFor(movieId: string, source: WebShareSource): string {
  return `${movieId}|${source.version ?? ""}|${source.size}|${source.name}`;
}

async function readSidecarVtt(track: WebShareSidecarSubtitle): Promise<string> {
  let text: unknown;
  try {
    text = await track.readText();
  } catch {
    throw new Error("Could not read subtitles");
  }
  if (typeof text !== "string" || text.length > MAX_SIDECAR_SRT_CHARS) throw new Error("Could not read subtitles");
  const vtt = subtitleToVtt(text);
  if (Buffer.byteLength(vtt, "utf8") > MAX_SUBTITLE_BYTES) throw new Error("Subtitles are too large");
  return vtt;
}

/** Library listing helper: cached probe result when available, else name + cached MediaMeta. */
export function classifyForListing(hls: WebShareHls | null, movieId: string, name: string, meta?: Parameters<typeof classifyWebShareMovie>[0]["meta"]): WebShareClassification {
  return hls?.cachedClassification(movieId) ?? classifyWebShareMovie({ name, meta });
}
