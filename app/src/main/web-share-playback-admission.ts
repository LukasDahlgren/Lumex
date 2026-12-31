// Host-side playback admission for public Web Share browser sessions.
// One logical playback holds one stream slot (and optionally the transcode slot). Seeks, ranges,
// HLS segments, subtitles and quality changes reuse its playbackId. An open response holds the
// lease (a paused or buffered-ahead player may not pull bytes for minutes). Once the last response
// closes, the lease runs out after playbackLeaseMs unless a request or heartbeat renews it, so
// gateway loss (which closes its loopback sockets) frees slots without an explicit stop.
// No HTTP here: integration maps results to responses and passes `signal` into media work.
import { randomUUID } from "node:crypto";
import { ConversionSlots, type ConversionLease } from "./conversion-slots";
import {
  WEB_SHARE_BROWSER_DEFAULTS,
  type BrowserPlaybackAdmission,
  type BrowserSessionContext,
  type WebShareBrowserConfig,
} from "../shared/web-share-browser";

export type PlaybackEndReason = "released" | "revoked" | "expired" | "lease" | "closed";

export interface PlaybackEndEvent {
  sessionId: string;
  playbackId: string;
  movieId: string;
  transcode: boolean;
  reason: PlaybackEndReason;
}

export interface PlaybackMeters {
  requests: number;
  /** Bytes read from Drive. Local files are not counted: they draw on no budget. */
  sourceBytes: number;
  deliveredBytes: number;
}

export interface PlaybackAdmissionStats {
  streams: number;
  transcodes: number;
  openRanges: number;
  sessions: number;
  rejectedBusy: number;
  rejectedRanges: number;
  totals: PlaybackMeters;
}

export interface PlaybackDeliveryMeta {
  delivery?: "direct" | "remux" | "transcode";
  quality?: string;
  videoCodec?: string;
  audioFormat?: string;
  positionSec?: number;
  durationSec?: number;
  status?: "playing" | "paused" | "ended";
}

export interface PlaybackSnapshotItem {
  playbackId: string;
  sessionId: string;
  movieId: string;
  startedAt: number;
  lastActivityAt: number;
  transcode: boolean;
  /** True once a player has taken this playback; until then it is only preloading. */
  playerStarted: boolean;
  delivery: "direct" | "remux" | "transcode";
  quality?: string;
  videoCodec?: string;
  audioFormat?: string;
  positionSec?: number;
  durationSec?: number;
  status?: "playing" | "paused" | "ended";
  openRanges: number;
  requests: number;
  deliveredBytes: number;
  sourceBytes: number;
  bitsPerSecond: number;
}

export interface PlaybackAdmissionSnapshot {
  playbacks: PlaybackSnapshotItem[];
  limits: { maxStreams: number; maxTranscodes: number };
  stats: PlaybackAdmissionStats;
  totals: PlaybackMeters & { bitsPerSecond: number; sourceBitsPerSecond: number };
}

type TimerHandle = { unref?(): unknown } | number;

export interface PlaybackAdmissionOptions {
  config?: Partial<Pick<WebShareBrowserConfig, "maxStreams" | "maxTranscodes" | "playbackLeaseMs" | "absoluteTimeoutMs">>;
  /** Conversion slots shared with the rest of the computer. Default: `maxTranscodes` slots of its own. */
  conversions?: ConversionSlots;
  /** Open byte ranges per playback. A new range past this evicts the oldest (a seek supersedes it). */
  maxRangesPerPlayback?: number;
  /** Open byte ranges across all browser playbacks. A new range past this is rejected. */
  maxRangesTotal?: number;
  /** Revoked session IDs remembered so a request in flight cannot re-acquire. */
  maxRevokedSessions?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (timer: TimerHandle) => void;
  newId?: () => string;
}

export type PlaybackDenial = "unauthenticated" | "forbidden" | "bad_request";

export type AdmissionResult =
  | { ok: true; playbackId: string }
  | { ok: false; error: "busy"; retryAfterSec: number }
  | { ok: false; error: PlaybackDenial };

export type RenewResult =
  | { ok: true; playbackId: string; movieId: string; transcode: boolean; signal: AbortSignal }
  | { ok: false; error: "not_found" | PlaybackDenial };

export type RangeResult =
  | { ok: true; range: PlaybackRange }
  | { ok: false; error: "busy"; retryAfterSec: number }
  | { ok: false; error: "not_found" | PlaybackDenial };

export type TranscodeResult =
  | { ok: true }
  | { ok: false; error: "busy"; retryAfterSec: number }
  | { ok: false; error: "not_found" | PlaybackDenial };

/** Thrown by the contract-shaped `acquire()` for denials the shared contract cannot express. */
export class PlaybackAdmissionError extends Error {
  constructor(readonly code: PlaybackDenial) {
    super(`Playback denied: ${code}`);
    this.name = "PlaybackAdmissionError";
  }
}

/** One open byte range or segment response. `close()` is idempotent and must run on every path. */
export interface PlaybackRange {
  readonly playbackId: string;
  /** Aborted when this range is superseded or its playback ends (release, revoke, expiry, lease). */
  readonly signal: AbortSignal;
  /** Bytes read from Drive for this range. */
  addSourceBytes(n: number): void;
  /** Bytes handed to the client (meters and lease). */
  addDeliveredBytes(n: number): void;
  close(): void;
}

interface RangeRecord extends PlaybackRange {
  readonly abort: AbortController;
}

interface PlaybackRecord {
  readonly playbackId: string;
  readonly sessionId: string;
  readonly movieId: string;
  readonly startedAt: number;
  lastActivityAt: number;
  transcode: boolean;
  /** Held exactly while `transcode` is true. */
  conversion: ConversionLease | null;
  /** Only a client that says so is a preload: older ones never do, and may play for 15 s before they report. */
  purpose: "unknown" | "preload" | "play";
  playerStarted: boolean;
  delivery: "direct" | "remux" | "transcode";
  quality?: string;
  videoCodec?: string;
  audioFormat?: string;
  positionSec?: number;
  durationSec?: number;
  status?: "playing" | "paused" | "ended";
  readonly abort: AbortController;
  leaseExpiresAt: number;
  leaseTimer: TimerHandle | null;
  readonly ranges: RangeRecord[];
  readonly meters: PlaybackMeters;
  readonly deliveredBuckets: Array<[number, number]>;
}

interface SessionRecord {
  expiresAtMs: number;
  expiryTimer: TimerHandle | null;
  readonly playbacks: Set<string>;
}

const MOVIE_ID_MAX = 200;
const ID_MAX = 200;
/** Timers above this overflow Node's 32-bit delay and fire immediately. */
const MAX_TIMER_MS = 2_147_000_000;
const RATE_WINDOW_MS = 5_000;
const RATE_BUCKET_MS = 40;

function addRateBucket(buckets: Array<[number, number]>, now: number, bytes: number): void {
  const bucket = now - (now % RATE_BUCKET_MS);
  const tail = buckets[buckets.length - 1];
  if (tail && tail[0] === bucket) tail[1] += bytes;
  else buckets.push([bucket, bytes]);
  pruneRateBuckets(buckets, now);
}

function pruneRateBuckets(buckets: Array<[number, number]>, now: number): void {
  const cutoff = now - RATE_WINDOW_MS;
  while (buckets.length && buckets[0][0] + RATE_BUCKET_MS <= cutoff) buckets.shift();
}

function rateBps(buckets: Array<[number, number]>, now: number): number {
  pruneRateBuckets(buckets, now);
  let bytes = 0;
  for (let i = 0; i < buckets.length; i += 1) bytes += buckets[i][1];
  return Math.round((bytes * 8 * 1000) / RATE_WINDOW_MS);
}

function validId(value: unknown, max = ID_MAX): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function abortReason(reason: string): Error {
  const err = new Error(`Playback ${reason}`);
  err.name = "AbortError";
  return err;
}

export class WebSharePlaybackAdmission implements BrowserPlaybackAdmission {
  private streamLimit: number;
  private readonly conversions: ConversionSlots;
  readonly leaseMs: number;
  private readonly revokedTtlMs: number;
  private readonly maxRangesPerPlayback: number;
  private maxRangesTotal: number;
  private readonly fixedRangesTotal: boolean;
  private readonly maxRevoked: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (timer: TimerHandle) => void;
  private readonly newId: () => string;

  private readonly playbacks = new Map<string, PlaybackRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  /** sessionId -> forget-after time. Insertion order is revocation order (oldest pruned first). */
  private readonly revoked = new Map<string, number>();
  private readonly listeners = new Set<(event: PlaybackEndEvent) => void>();
  private readonly conversionTakenListeners = new Set<(playbackId: string) => void>();
  private transcodes = 0;
  private openRanges = 0;
  private rejectedBusy = 0;
  private rejectedRanges = 0;
  private readonly totals: PlaybackMeters = { requests: 0, sourceBytes: 0, deliveredBytes: 0 };
  private readonly totalDeliveredBuckets: Array<[number, number]> = [];
  private readonly totalSourceBuckets: Array<[number, number]> = [];
  private closed = false;

  constructor(opts: PlaybackAdmissionOptions = {}) {
    const config = opts.config ?? {};
    this.streamLimit = nonNegativeInt(config.maxStreams, WEB_SHARE_BROWSER_DEFAULTS.maxStreams);
    const maxTranscodes = nonNegativeInt(config.maxTranscodes, WEB_SHARE_BROWSER_DEFAULTS.maxTranscodes);
    this.conversions = opts.conversions ?? new ConversionSlots(() => maxTranscodes);
    this.leaseMs = positiveInt(config.playbackLeaseMs, WEB_SHARE_BROWSER_DEFAULTS.playbackLeaseMs);
    this.revokedTtlMs = positiveInt(config.absoluteTimeoutMs, WEB_SHARE_BROWSER_DEFAULTS.absoluteTimeoutMs);
    this.maxRangesPerPlayback = positiveInt(opts.maxRangesPerPlayback, 3);
    this.fixedRangesTotal = opts.maxRangesTotal !== undefined;
    this.maxRangesTotal = positiveInt(opts.maxRangesTotal, Math.max(1, this.maxStreams) * 4);
    this.maxRevoked = positiveInt(opts.maxRevokedSessions, 4096);
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
    this.newId = opts.newId ?? randomUUID;
  }

  get maxStreams(): number { return this.streamLimit; }

  get maxTranscodes(): number { return Math.min(this.streamLimit, this.conversions.clientLimit("browser")); }

  /** For playbacks that start from now on. Lowering it ends nothing, and running ones keep their byte ranges. */
  setMaxStreams(maxStreams: number): void {
    this.streamLimit = nonNegativeInt(maxStreams, this.streamLimit);
    if (!this.fixedRangesTotal) this.maxRangesTotal = Math.max(this.maxRangesTotal, this.streamLimit * 4);
  }

  // ----- shared contract -----

  /** Contract shape: busy resolves; auth denials reject with PlaybackAdmissionError. */
  acquire(session: BrowserSessionContext, movieId: string, transcode: boolean): Promise<
    | { ok: true; playbackId: string }
    | { ok: false; error: "busy"; retryAfterSec: number }
  > {
    const result = this.tryAcquire(session, movieId, transcode);
    if (!result.ok && result.error !== "busy") return Promise.reject(new PlaybackAdmissionError(result.error));
    return Promise.resolve(result);
  }

  release(sessionId: string, playbackId: string): void {
    const playback = this.playbacks.get(playbackId);
    if (!playback || playback.sessionId !== sessionId) return;
    this.endPlayback(playback, "released");
  }

  revokeSession(sessionId: string): void {
    if (!validId(sessionId)) return;
    this.rememberRevoked(sessionId);
    this.endSession(sessionId, "revoked");
  }

  // ----- host extensions -----

  /**
   * Synchronous check-and-reserve: no await between the capacity check and the reservation, so
   * concurrent requests cannot both take the last slot. Each call is a new logical playback.
   */
  tryAcquire(session: BrowserSessionContext, movieId: string, transcode: boolean): AdmissionResult {
    const denial = this.checkSession(session);
    if (denial) return { ok: false, error: denial };
    if (!validId(movieId, MOVIE_ID_MAX) || typeof transcode !== "boolean") return { ok: false, error: "bad_request" };
    let playbackId = this.newId();
    while (this.playbacks.has(playbackId)) playbackId = this.newId();
    const room = this.playbacks.size < this.maxStreams;
    const conversion = room && transcode ? this.takeConversion(playbackId, session.sessionId, true) : null;
    if (!room || (transcode && !conversion)) {
      this.rejectedBusy += 1;
      return { ok: false, error: "busy", retryAfterSec: this.retryAfterSec() };
    }
    const now = this.now();
    const playback: PlaybackRecord = {
      playbackId,
      sessionId: session.sessionId,
      movieId,
      startedAt: now,
      lastActivityAt: now,
      transcode,
      conversion,
      purpose: "unknown",
      playerStarted: false,
      delivery: transcode ? "transcode" : "direct",
      abort: new AbortController(),
      leaseExpiresAt: now + this.leaseMs,
      leaseTimer: null,
      ranges: [],
      meters: { requests: 0, sourceBytes: 0, deliveredBytes: 0 },
      deliveredBuckets: [],
    };
    this.playbacks.set(playbackId, playback);
    if (transcode) this.transcodes += 1;
    this.trackSession(session).playbacks.add(playbackId);
    this.armLease(playback);
    return { ok: true, playbackId };
  }

  /**
   * Call on every playback request (playlist, segment, subtitle, heartbeat). Validates ownership,
   * extends the lease and the session expiry, and returns the playback's lifetime signal.
   */
  renew(session: BrowserSessionContext, playbackId: string, movieId?: string): RenewResult {
    const found = this.owned(session, playbackId, movieId);
    if (!found.ok) return found;
    const playback = found.playback;
    const now = this.now();
    playback.meters.requests += 1;
    this.totals.requests += 1;
    playback.lastActivityAt = now;
    playback.leaseExpiresAt = now + this.leaseMs;
    return { ok: true, playbackId, movieId: playback.movieId, transcode: playback.transcode, signal: playback.abort.signal };
  }

  /**
   * Switch a playback between original and transcoded delivery (quality change). Upgrading needs
   * a free transcode slot; when none is free the playback keeps its stream slot and mode.
   * `retrying`: the caller may try again, and calls recordBusy() if it gives up.
   */
  setTranscode(session: BrowserSessionContext, playbackId: string, transcode: boolean, retrying = false): TranscodeResult {
    if (typeof transcode !== "boolean") return { ok: false, error: "bad_request" };
    const found = this.owned(session, playbackId);
    if (!found.ok) return found;
    const playback = found.playback;
    if (playback.transcode === transcode) return { ok: true };
    const conversion = transcode ? this.takeConversion(playbackId, playback.sessionId, playback.purpose !== "preload") : null;
    if (transcode && !conversion) {
      if (!retrying) this.recordBusy();
      return { ok: false, error: "busy", retryAfterSec: this.retryAfterSec() };
    }
    playback.conversion?.release();
    playback.conversion = conversion;
    playback.transcode = transcode;
    if (transcode) playback.delivery = "transcode";
    else if (playback.delivery === "transcode") playback.delivery = "remux";
    this.transcodes += transcode ? 1 : -1;
    const now = this.now();
    playback.lastActivityAt = now;
    playback.leaseExpiresAt = now + this.leaseMs;
    return { ok: true };
  }

  /**
   * Admit one byte-range (or segment) response on an existing playback. Does not take a stream
   * slot. HEAD requests must not call this. Close the returned range when the response ends.
   */
  openRange(session: BrowserSessionContext, playbackId: string, movieId?: string): RangeResult {
    const found = this.owned(session, playbackId, movieId);
    if (!found.ok) return found;
    const playback = found.playback;
    while (playback.ranges.length >= this.maxRangesPerPlayback) {
      playback.ranges[0].abort.abort(abortReason("range superseded"));
      playback.ranges[0].close();
    }
    if (this.openRanges >= this.maxRangesTotal) {
      this.rejectedRanges += 1;
      return { ok: false, error: "busy", retryAfterSec: 1 };
    }
    playback.meters.requests += 1;
    this.totals.requests += 1;
    playback.leaseExpiresAt = this.now() + this.leaseMs;

    const abort = new AbortController();
    const onPlaybackEnd = () => abort.abort(playback.abort.signal.reason);
    playback.abort.signal.addEventListener("abort", onPlaybackEnd, { once: true });
    let open = true;
    const range: RangeRecord = {
      playbackId,
      abort,
      signal: abort.signal,
      addSourceBytes: (n) => {
        if (!(n > 0)) return;
        const now = this.now();
        playback.meters.sourceBytes += n;
        this.totals.sourceBytes += n;
        addRateBucket(this.totalSourceBuckets, now, n);
      },
      addDeliveredBytes: (n) => {
        if (!(n > 0)) return;
        const now = this.now();
        playback.meters.deliveredBytes += n;
        this.totals.deliveredBytes += n;
        playback.lastActivityAt = now;
        addRateBucket(playback.deliveredBuckets, now, n);
        addRateBucket(this.totalDeliveredBuckets, now, n);
        if (open && !abort.signal.aborted) playback.leaseExpiresAt = now + this.leaseMs;
      },
      close: () => {
        if (!open) return;
        open = false;
        playback.abort.signal.removeEventListener("abort", onPlaybackEnd);
        if (!abort.signal.aborted) abort.abort(abortReason("range closed"));
        const i = playback.ranges.indexOf(range);
        if (i >= 0) playback.ranges.splice(i, 1);
        this.openRanges -= 1;
        // The disconnect countdown starts when the last response closes.
        playback.leaseExpiresAt = Math.max(playback.leaseExpiresAt, this.now() + this.leaseMs);
      },
    };
    playback.ranges.push(range);
    this.openRanges += 1;
    return { ok: true, range };
  }

  /** Called after a playback ends for any reason, e.g. to cancel its HLS workers. */
  onPlaybackEnd(listener: (event: PlaybackEndEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Meters for one playback owned by the session, or null. */
  meters(sessionId: string, playbackId: string): PlaybackMeters | null {
    const playback = this.playbacks.get(playbackId);
    return playback && playback.sessionId === sessionId ? { ...playback.meters } : null;
  }

  /** Record delivery/codec/quality metadata for an admitted playback (host dashboard telemetry). */
  recordDelivery(playbackId: string, meta: PlaybackDeliveryMeta): void {
    const playback = this.playbacks.get(playbackId);
    if (!playback) return;
    if (meta.delivery) playback.delivery = playback.transcode ? "transcode" : meta.delivery;
    if (meta.quality !== undefined) playback.quality = meta.quality;
    if (meta.videoCodec !== undefined) playback.videoCodec = meta.videoCodec;
    if (meta.audioFormat !== undefined) playback.audioFormat = meta.audioFormat;
    if (meta.positionSec !== undefined && Number.isFinite(meta.positionSec)) playback.positionSec = meta.positionSec;
    if (meta.durationSec !== undefined && Number.isFinite(meta.durationSec)) playback.durationSec = meta.durationSec;
    if (meta.status !== undefined) playback.status = meta.status;
    playback.lastActivityAt = this.now();
  }

  recordBusy(): void { this.rejectedBusy += 1; }

  /** A player is using this playback, so it is no longer just a preload. Never reverts. */
  markPlayerStarted(playbackId: string): void {
    const playback = this.playbacks.get(playbackId);
    if (!playback) return;
    playback.playerStarted = true;
    this.claim(playbackId);
  }

  /** A movie page says it only preloads: real playback may take this playback's conversion slot. */
  markPreload(playbackId: string): void {
    const playback = this.playbacks.get(playbackId);
    if (playback?.purpose === "unknown") playback.purpose = "preload";
  }

  /** Real playback, also when it continues a preload's token. Never reverts. */
  claim(playbackId: string): void {
    const playback = this.playbacks.get(playbackId);
    if (!playback) return;
    playback.purpose = "play";
    playback.conversion?.setFirm();
  }

  /** No conversion slot for this playback now, but one is only reserved for a TV that may be seeking. */
  isConversionSettling(playbackId: string): boolean {
    return this.playbacks.get(playbackId)?.purpose === "play" && this.conversions.isSettling("browser");
  }

  /** Called when real playback elsewhere took a preload's conversion slot, so its encoder must stop. */
  onConversionTaken(listener: (playbackId: string) => void): () => void {
    this.conversionTakenListeners.add(listener);
    return () => this.conversionTakenListeners.delete(listener);
  }

  /** Stop one active playback by id (host dashboard Stop action). */
  stopPlayback(playbackId: string): boolean {
    if (!validId(playbackId)) return false;
    const playback = this.playbacks.get(playbackId);
    if (!playback) return false;
    this.endPlayback(playback, "released");
    return true;
  }

  /**
   * Drive bytes read by shared HLS inputs. FFmpeg's input is not tied to one response, so these
   * count toward the totals only.
   */
  addSourceBytes(n: number): void {
    if (Number.isFinite(n) && n > 0) {
      this.totals.sourceBytes += n;
      addRateBucket(this.totalSourceBuckets, this.now(), n);
    }
  }

  stats(): PlaybackAdmissionStats {
    return {
      streams: this.playbacks.size,
      transcodes: this.transcodes,
      openRanges: this.openRanges,
      sessions: this.sessions.size,
      rejectedBusy: this.rejectedBusy,
      rejectedRanges: this.rejectedRanges,
      totals: { ...this.totals },
    };
  }

  /** Read-only snapshot of active browser playbacks, limits, and live throughput for the Sharing dashboard. */
  snapshot(): PlaybackAdmissionSnapshot {
    const now = this.now();
    const playbacks: PlaybackSnapshotItem[] = [];
    for (const p of this.playbacks.values()) {
      playbacks.push({
        playbackId: p.playbackId,
        sessionId: p.sessionId,
        movieId: p.movieId,
        startedAt: p.startedAt,
        lastActivityAt: p.lastActivityAt,
        transcode: p.transcode,
        playerStarted: p.playerStarted,
        delivery: p.transcode ? "transcode" : p.delivery,
        ...(p.quality ? { quality: p.quality } : {}),
        ...(p.videoCodec ? { videoCodec: p.videoCodec } : {}),
        ...(p.audioFormat ? { audioFormat: p.audioFormat } : {}),
        ...(p.positionSec !== undefined ? { positionSec: p.positionSec } : {}),
        ...(p.durationSec !== undefined ? { durationSec: p.durationSec } : {}),
        ...(p.status ? { status: p.status } : {}),
        openRanges: p.ranges.length,
        requests: p.meters.requests,
        deliveredBytes: p.meters.deliveredBytes,
        sourceBytes: p.meters.sourceBytes,
        bitsPerSecond: rateBps(p.deliveredBuckets, now),
      });
    }
    playbacks.sort((a, b) => a.startedAt - b.startedAt || a.playbackId.localeCompare(b.playbackId));
    return {
      playbacks,
      limits: { maxStreams: this.maxStreams, maxTranscodes: this.maxTranscodes },
      stats: this.stats(),
      totals: {
        ...this.totals,
        bitsPerSecond: rateBps(this.totalDeliveredBuckets, now),
        sourceBitsPerSecond: rateBps(this.totalSourceBuckets, now),
      },
    };
  }

  /** End every playback (sharing stopped or public access disabled). Later acquires are denied. */
  close(): void {
    this.closed = true;
    for (const sessionId of [...this.sessions.keys()]) this.endSession(sessionId, "closed");
  }

  // ----- internals -----

  /** A preload's slot stays spare. Either kind may take over the same viewer's parked preload. */
  private takeConversion(playbackId: string, sessionId: string, firm: boolean): ConversionLease | null {
    return this.conversions.acquire({ firm, client: "browser", takesOver: sessionId, onTaken: () => this.loseConversion(playbackId) });
  }

  /** The preload keeps its stream slot, so a Play that continues it can ask for a conversion again. */
  private loseConversion(playbackId: string): void {
    const playback = this.playbacks.get(playbackId);
    if (!playback?.transcode) return;
    playback.transcode = false;
    playback.conversion = null;
    playback.delivery = "remux";
    this.transcodes -= 1;
    for (const range of [...playback.ranges]) {
      range.abort.abort(abortReason("conversion taken"));
      range.close();
    }
    for (const listener of [...this.conversionTakenListeners]) listener(playbackId);
  }

  private checkSession(session: BrowserSessionContext): PlaybackDenial | null {
    if (this.closed) return "forbidden";
    if (!session || typeof session !== "object" || !validId(session.sessionId)) return "unauthenticated";
    if (session.role !== "viewer") return "forbidden";
    if (this.isRevoked(session.sessionId)) return "forbidden";
    const expires = session.expiresAtMs;
    if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= this.now()) return "unauthenticated";
    return null;
  }

  private owned(session: BrowserSessionContext, playbackId: string, movieId?: string):
    | { ok: true; playback: PlaybackRecord }
    | { ok: false; error: "not_found" | PlaybackDenial } {
    const denial = this.checkSession(session);
    if (denial) return { ok: false, error: denial };
    if (!validId(playbackId)) return { ok: false, error: "not_found" };
    const playback = this.playbacks.get(playbackId);
    if (!playback || playback.sessionId !== session.sessionId) return { ok: false, error: "not_found" };
    if (movieId !== undefined && playback.movieId !== movieId) return { ok: false, error: "not_found" };
    this.trackSession(session);
    return { ok: true, playback };
  }

  /** Record the gateway's latest expiry and (re)arm a timer that ends the session's playbacks. */
  private trackSession(session: BrowserSessionContext): SessionRecord {
    let record = this.sessions.get(session.sessionId);
    if (!record) {
      record = { expiresAtMs: session.expiresAtMs, expiryTimer: null, playbacks: new Set() };
      this.sessions.set(session.sessionId, record);
    } else if (record.expiresAtMs === session.expiresAtMs && record.expiryTimer !== null) {
      return record;
    }
    record.expiresAtMs = session.expiresAtMs;
    if (record.expiryTimer !== null) this.clearTimer(record.expiryTimer);
    const sessionId = session.sessionId;
    const fire = () => {
      const current = this.sessions.get(sessionId);
      if (current !== record) return;
      const remaining = record!.expiresAtMs - this.now();
      if (remaining > 0) {
        record!.expiryTimer = this.setTimer(fire, Math.min(remaining, MAX_TIMER_MS));
        return;
      }
      record!.expiryTimer = null;
      this.endSession(sessionId, "expired");
    };
    record.expiryTimer = this.setTimer(fire, Math.min(Math.max(0, record.expiresAtMs - this.now()), MAX_TIMER_MS));
    return record;
  }

  private armLease(playback: PlaybackRecord): void {
    const fire = () => {
      playback.leaseTimer = null;
      if (this.playbacks.get(playback.playbackId) !== playback) return;
      const remaining = playback.leaseExpiresAt - this.now();
      if (remaining > 0 || playback.ranges.length > 0) {
        // An open response is a live connection, not gateway loss. Session expiry still applies.
        playback.leaseTimer = this.setTimer(fire, remaining > 0 ? remaining : this.leaseMs);
        return;
      }
      this.endPlayback(playback, "lease");
    };
    playback.leaseTimer = this.setTimer(fire, this.leaseMs);
  }

  private endSession(sessionId: string, reason: PlaybackEndReason): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    this.sessions.delete(sessionId);
    if (record.expiryTimer !== null) this.clearTimer(record.expiryTimer);
    record.expiryTimer = null;
    for (const playbackId of [...record.playbacks]) {
      const playback = this.playbacks.get(playbackId);
      if (playback) this.endPlayback(playback, reason);
    }
  }

  /** Free the slots first, then abort work, then notify. Safe to call once per playback. */
  private endPlayback(playback: PlaybackRecord, reason: PlaybackEndReason): void {
    if (this.playbacks.get(playback.playbackId) !== playback) return;
    this.playbacks.delete(playback.playbackId);
    if (playback.transcode) this.transcodes -= 1;
    playback.conversion?.release();
    playback.conversion = null;
    if (playback.leaseTimer !== null) this.clearTimer(playback.leaseTimer);
    playback.leaseTimer = null;
    const session = this.sessions.get(playback.sessionId);
    if (session) {
      session.playbacks.delete(playback.playbackId);
      if (!session.playbacks.size) {
        this.sessions.delete(playback.sessionId);
        if (session.expiryTimer !== null) this.clearTimer(session.expiryTimer);
        session.expiryTimer = null;
      }
    }
    playback.abort.abort(abortReason(reason));
    for (const range of [...playback.ranges]) range.close();
    const event: PlaybackEndEvent = {
      sessionId: playback.sessionId,
      playbackId: playback.playbackId,
      movieId: playback.movieId,
      transcode: playback.transcode,
      reason,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A cleanup hook must not keep a slot or block other hooks.
      }
    }
  }

  private rememberRevoked(sessionId: string): void {
    const now = this.now();
    this.revoked.delete(sessionId);
    this.revoked.set(sessionId, now + this.revokedTtlMs);
    for (const [id, until] of this.revoked) {
      if (this.revoked.size <= this.maxRevoked && until > now) break;
      this.revoked.delete(id);
    }
  }

  private isRevoked(sessionId: string): boolean {
    const until = this.revoked.get(sessionId);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.revoked.delete(sessionId);
    return false;
  }

  /** Soonest a slot can free on its own: the nearest lease deadline, at least one second. */
  private retryAfterSec(): number {
    const now = this.now();
    let soonest = this.leaseMs;
    for (const playback of this.playbacks.values()) soonest = Math.min(soonest, playback.leaseExpiresAt - now);
    return Math.max(1, Math.ceil(soonest / 1000));
  }
}
