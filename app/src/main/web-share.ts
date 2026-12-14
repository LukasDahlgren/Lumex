/**
 * Web Sharing host server (pass 1): serves the pairing/library/player/remote pages, the JSON API,
 * Server-Sent Events and byte-range media to paired browsers on the private LAN.
 * Contract: src/shared/web-share-protocol.ts. Trust logic: ./web-share-pairing.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  WEB_SHARE_COOKIE,
  WEB_SHARE_CSRF_HEADER,
  WEB_SHARE_DEFAULT_PORT,
  CONNECT_LINK_PARAM,
  type ConnectResponse,
  type PairResponse,
  type ScreenInviteResponse,
  type WebShareCommand,
  type WebShareLibrary,
  type WebShareMovie,
  type WebShareMovieInfo,
  type WebSharePlaybackStatus,
  type WebSharePlayerState,
  type WebShareRole,
  type WebShareScreen,
  type WebShareSession,
  type WebShareState,
} from "../shared/web-share-protocol";
import { selectPrivateLanAddress } from "./dlna";
import { normalizeClientIp } from "./dlna-proxy";
import { qrSvgFor } from "./qr-code";
import { sharingActivity, type SharingStreamHandle } from "./sharing-activity";
import {
  WebSharePairing,
  type AuthenticatedDevice,
  type WebSharePairingOptions,
  type WebShareTrustStore,
} from "./web-share-pairing";

// ---------- Integration interfaces ----------

/** One playable source. `createStream` reads the inclusive byte range [start, end]. */
export interface WebShareMediaSource {
  size: number;
  /** Pass 1 serves only video/mp4 and video/x-m4v. */
  contentType: string;
  createStream(start: number, end: number): Readable | Promise<Readable>;
}

export interface WebSharePoster {
  contentType: string;
  data: Buffer;
}

export interface WebShareDependencies {
  /** The approved share. Called per request; only whitelisted WebShareMovie fields reach the browser. */
  library(): Promise<WebShareLibrary>;
  /**
   * Resolve an opaque movie id to a source. Called on every /media request, so the integrator can
   * recheck that the movie is still shared. Return null when it is not (404).
   */
  openMedia(movieId: string): Promise<WebShareMediaSource | null>;
  /** Optional: serves GET /api/poster/:movieId (any paired role). */
  openPoster?(movieId: string): Promise<WebSharePoster | null>;
  /** Optional: serves GET /api/art/:movieId/:kind (backdrop | card-backdrop | logo, any paired role). */
  openArt?(movieId: string, kind: string): Promise<WebSharePoster | null>;
  /** Continue Watching, from the receiver's playback clock. Throttled by the host. */
  onProgress?(movieId: string, positionSec: number, durationSec: number | undefined): void;
  /** Optional: POST /api/favorite. Resolve false when the movie is not shared. Absent = 404. */
  setFavorite?(movieId: string, on: boolean): Promise<boolean>;
  /** Optional: POST /api/watchlist. Resolve false when the movie is not shared. Absent = 404. */
  setWatchlist?(movieId: string, on: boolean): Promise<boolean>;
}

/** One generated HLS/WebVTT response. web-share.ts only accepts the content types below. */
export interface WebShareStreamResult {
  contentType: string;
  body: Buffer | Readable;
}

export interface WebShareStreamCall {
  /** Aborted when the browser abandons the request. */
  signal?: AbortSignal;
  /** The requesting device id, so a newer seek can cancel that device's stale work. */
  client?: string;
}

/**
 * Pass 2 media side (movie info, on-demand HLS, WebVTT), implemented by web-share-hls.ts so this
 * server stays free of FFmpeg details. Every call must recheck that the movie is still shared
 * (return null when it is not). `subPath` and `trackId` are already syntax-checked here.
 */
export interface WebShareStreaming {
  movieInfo(movieId: string, call?: WebShareStreamCall): Promise<WebShareMovieInfo | null>;
  hls(movieId: string, subPath: string, query: URLSearchParams, call?: WebShareStreamCall): Promise<WebShareStreamResult | null>;
  subtitle(movieId: string, trackId: string, call?: WebShareStreamCall): Promise<WebShareStreamResult | null>;
  close?(): void;
}

export interface WebShareStartOptions extends WebShareDependencies {
  /** Pass 2: GET /api/movie/:id, /hls/:id/..., /subs/:id/:track.vtt. Absent = those routes 404. */
  streaming?: WebShareStreaming;
  /** Directory with app.html, player.html, remote.html and assets/ (dist/web-share). */
  pagesDir: string;
  /** Persistence for trusted devices. Used when the pairing manager is first created. */
  trustStore?: WebShareTrustStore;
  /** Name shown on pages. Defaults to "Lumex" so the OS hostname is not disclosed. */
  hostName?: string;
  /** Defaults to WEB_SHARE_DEFAULT_PORT. 0 picks a free port (tests). */
  port?: number;
  /** Optional custom HTTPS hostname (e.g. "lumex.lukasdahlgren.com") served via a local TLS proxy. */
  customDomain?: string;
  /** Trust X-Forwarded-For and X-Forwarded-Proto from a loopback reverse proxy (e.g. Caddy). */
  trustLoopbackProxy?: boolean;
  /** Defaults to selectPrivateLanAddress(). Tests pass 127.0.0.1. */
  bindAddress?: string;
  onState?(state: WebShareState): void;
  now?: () => number;
  heartbeatMs?: number;
  /** Poll interval for LAN address changes; false disables. Default 5 s when bindAddress is not injected. */
  watchNetworkMs?: number | false;
  /** Extra pairing options (limits, clock, host id) when the pairing manager is first created. */
  pairingOptions?: Omit<WebSharePairingOptions, "store">;
  /** Inject a pairing manager (tests, or an integrator that owns its lifecycle). */
  pairing?: WebSharePairing;
}

// ---------- Constants ----------

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);
const MAX_BODY_BYTES = 16 * 1024;
/** An HLS player that has not fetched a segment for this long is no longer counted as streaming. */
const HLS_ACTIVITY_IDLE_MS = 20_000;
const MAX_URL_LENGTH = 2048;
const MAX_STATIC_FILE_BYTES = 32 * 1024 * 1024;
const MAX_STREAMS_PER_DEVICE = 4;
const MAX_STREAMS_TOTAL = 128;
const DEFAULT_HEARTBEAT_MS = 20_000;
const DEFAULT_NETWORK_WATCH_MS = 5_000;
const PROGRESS_INTERVAL_MS = 10_000;
const TRUSTED_COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MEDIA_CONTENT_TYPES = new Set(["video/mp4", "video/x-m4v"]);
const STREAM_CONTENT_TYPES = new Set(["application/vnd.apple.mpegurl", "video/mp4", "text/vtt; charset=utf-8"]);
const TRACK_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** Host-generated paths below /hls/:movieId/: one optional directory and a playlist/init/segment file. */
const HLS_SUBPATH_RE = /^(?:[a-z0-9-]{1,16}\/)?[a-z0-9-]{1,16}\.(?:m3u8|mp4|m4s)$/;
const SUBS_PATH_RE = /^\/subs\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,32})\.vtt$/;
/** Media, HLS and subtitle URLs carry a per-stream token as their first path segment: /s/:token/... */
const STREAM_TOKEN_PATH_RE = /^\/s\/([A-Za-z0-9_-]{32})(\/(?:media|hls|subs)\/.*)$/;
/** A stream token nobody has used for this long expires, unless the player page that asked for it is still connected. */
export const STREAM_TOKEN_IDLE_MS = 10 * 60_000;
/** Hard cap on a stream token's life, connected or not. */
export const STREAM_TOKEN_MAX_AGE_MS = 12 * 60 * 60_000;
const MAX_STREAM_TOKENS_PER_DEVICE = 8;
const DELIVERIES = new Set(["original", "hls"]);
const HDR_LABELS = new Set(["SDR", "HDR10", "HDR10+", "HLG", "Dolby Vision"]);
const PLAYBACK_MODES = new Set(["original", "compatible", "transcoded"]);
const POSTER_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const STATUSES = new Set<WebSharePlaybackStatus>(["idle", "ready", "loading", "playing", "paused", "buffering", "ended", "error"]);

export const WEB_SHARE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  // hls.js starts its transmux Web Worker from a blob: URL; MSE playback itself is media-src blob:.
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  // The home page opens /player in a frame (see WEB_SHARE_PLAYER_CSP).
  "frame-src 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** /player may be framed by the home page only, so pressing Play there can go fullscreen and start audibly in one click. */
const WEB_SHARE_PLAYER_CSP = WEB_SHARE_CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'");

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".webmanifest": "application/manifest+json",
};

const PAGES: Record<string, { file: string; role?: WebShareRole; pairedOnly?: boolean; sameOriginFrame?: boolean }> = {
  "/": { file: "app.html" },
  "/app": { file: "app.html", pairedOnly: true },
  "/player": { file: "player.html", role: "player", sameOriginFrame: true },
  "/remote": { file: "remote.html", role: "remote" },
};

// ---------- Pure helpers (exported for tests) ----------

/** Only RFC 1918 IPv4 and 127.0.0.1 (incl. IPv4-mapped IPv6) may connect. */
export function isAllowedClient(remoteAddress: string | undefined): boolean {
  return normalizeClientIp(remoteAddress) !== null;
}

/** Validate and normalize an optional custom HTTPS domain (e.g. "lumex.lukasdahlgren.com"). */
export function normalizeCustomDomain(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!cleaned || cleaned.length > 253) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

/**
 * DNS-rebinding defence: the Host header must name this server by its bound IP, localhost, a
 * single-label `*.local` mDNS name (with the actual port, implicit only for port 80), or the
 * configured custom HTTPS domain (implicit port, 443, or the actual port).
 */
export function isAllowedHost(
  hostHeader: string | undefined,
  bindAddress: string,
  port: number,
  customDomain?: string,
): boolean {
  if (typeof hostHeader !== "string" || !hostHeader || hostHeader.length > 255) return false;
  const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostHeader.trim().toLowerCase());
  if (!m) return false;
  const name = m[1];
  const explicitPort = m[2] !== undefined ? Number(m[2]) : undefined;
  const allowedDomain = normalizeCustomDomain(customDomain);
  if (allowedDomain && name === allowedDomain) {
    return explicitPort === undefined || explicitPort === 443 || explicitPort === port;
  }
  const hostPort = explicitPort ?? 80;
  if (hostPort !== port) return false;
  if (name === bindAddress || name === "localhost") return true;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(name);
}

export type ByteRange =
  | { type: "full" }
  | { type: "partial"; start: number; end: number }
  | { type: "unsatisfiable" };

/**
 * Parse a single `bytes=` Range. Syntactically invalid, non-byte or multi-range headers are ignored
 * (full 200 response) as RFC 9110 allows; unsatisfiable ranges yield 416.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange {
  if (typeof header !== "string" || !header) return { type: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return { type: "full" };
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { type: "full" };
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0 || size <= 0) return { type: "unsatisfiable" };
    return { type: "partial", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= size) return { type: "unsatisfiable" };
  let end = size - 1;
  if (endStr) {
    const requested = Number(endStr);
    if (Number.isSafeInteger(requested)) {
      if (requested < start) return { type: "full" };
      end = Math.min(requested, size - 1);
    }
  }
  return { type: "partial", start, end };
}

/** Resolve a URL sub-path under root, rejecting traversal, dotfiles, encoded separators and NULs. */
export function resolveStaticPath(root: string, rawSubPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return null;
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) return null;
  }
  const full = path.resolve(root, ...segments);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return full;
}

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !out.has(k)) out.set(k, v);
  }
  return out;
}

function finiteNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function parseCommand(body: unknown): WebShareCommand | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const screenId = b.screenId;
  if (typeof screenId !== "string" || !DEVICE_ID_RE.test(screenId)) return null;
  switch (b.type) {
    case "play": {
      if (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId)) return null;
      if (b.startSec !== undefined && !finiteNonNeg(b.startSec)) return null;
      return { type: "play", screenId, movieId: b.movieId, ...(b.startSec !== undefined ? { startSec: b.startSec as number } : {}) };
    }
    case "pause":
    case "resume":
    case "stop":
      return { type: b.type, screenId };
    case "seek":
      if (!finiteNonNeg(b.positionSec)) return null;
      return { type: "seek", screenId, positionSec: b.positionSec };
    case "volume": {
      if (!finiteNonNeg(b.level) || (b.level as number) > 1) return null;
      if (b.muted !== undefined && typeof b.muted !== "boolean") return null;
      return { type: "volume", screenId, level: b.level as number, ...(b.muted !== undefined ? { muted: b.muted } : {}) };
    }
    case "audio":
      if (typeof b.trackId !== "string" || !TRACK_ID_RE.test(b.trackId)) return null;
      return { type: "audio", screenId, trackId: b.trackId };
    case "subtitle":
      if (b.trackId !== null && (typeof b.trackId !== "string" || !TRACK_ID_RE.test(b.trackId))) return null;
      return { type: "subtitle", screenId, trackId: b.trackId as string | null };
    case "subtitleStyle": {
      const inRange = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
      if (b.size === undefined && b.brightness === undefined) return null;
      if (b.size !== undefined && !inRange(b.size, 0.5, 2)) return null;
      if (b.brightness !== undefined && !inRange(b.brightness, 0.2, 1)) return null;
      return {
        type: "subtitleStyle",
        screenId,
        ...(b.size !== undefined ? { size: b.size as number } : {}),
        ...(b.brightness !== undefined ? { brightness: b.brightness as number } : {}),
      };
    }
    default:
      return null;
  }
}

/** Validate a player report. screenId is always overwritten by the host. */
export function parsePlayerState(body: unknown, screenId: string): WebSharePlayerState | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.sessionSeq !== "number" || !Number.isSafeInteger(b.sessionSeq) || b.sessionSeq < 0) return null;
  if (typeof b.status !== "string" || !STATUSES.has(b.status as WebSharePlaybackStatus)) return null;
  if (!finiteNonNeg(b.positionSec)) return null;
  if (!finiteNonNeg(b.volume) || (b.volume as number) > 1) return null;
  if (typeof b.muted !== "boolean") return null;
  if (b.movieId !== undefined && (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId))) return null;
  if (b.durationSec !== undefined && !finiteNonNeg(b.durationSec)) return null;
  if (b.needsGesture !== undefined && typeof b.needsGesture !== "boolean") return null;
  if (b.error !== undefined && typeof b.error !== "string") return null;
  if (b.audioTrackId !== undefined && (typeof b.audioTrackId !== "string" || !TRACK_ID_RE.test(b.audioTrackId))) return null;
  if (b.subtitleTrackId !== undefined && b.subtitleTrackId !== null &&
      (typeof b.subtitleTrackId !== "string" || !TRACK_ID_RE.test(b.subtitleTrackId))) return null;
  const state: WebSharePlayerState = {
    screenId,
    sessionSeq: b.sessionSeq,
    status: b.status as WebSharePlaybackStatus,
    positionSec: b.positionSec,
    volume: b.volume as number,
    muted: b.muted,
  };
  if (b.movieId !== undefined) state.movieId = b.movieId as string;
  if (b.durationSec !== undefined) state.durationSec = b.durationSec as number;
  if (b.needsGesture !== undefined) state.needsGesture = b.needsGesture as boolean;
  if (typeof b.error === "string") state.error = b.error.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
  if (b.audioTrackId !== undefined) state.audioTrackId = b.audioTrackId as string;
  if (b.subtitleTrackId !== undefined) state.subtitleTrackId = b.subtitleTrackId as string | null;
  return state;
}

/** Copy only contract fields so integrator mistakes cannot leak Drive paths or internal URLs. */
export function sanitizeLibrary(lib: WebShareLibrary): WebShareLibrary {
  const movies: WebShareMovie[] = [];
  const ids = new Set<string>();
  for (const m of Array.isArray(lib?.movies) ? lib.movies : []) {
    if (!m || typeof m.id !== "string" || !MOVIE_ID_RE.test(m.id) || ids.has(m.id)) continue;
    ids.add(m.id);
    const out: WebShareMovie = {
      id: m.id,
      title: typeof m.title === "string" ? m.title.slice(0, 300) : "",
      playable: m.playable === true,
    };
    if (typeof m.year === "number" && Number.isInteger(m.year)) out.year = m.year;
    if (finiteNonNeg(m.durationSec)) out.durationSec = m.durationSec;
    if (finiteNonNeg(m.resumeSec)) out.resumeSec = m.resumeSec;
    if (typeof m.posterUrl === "string" && /^\/api\/poster\/[A-Za-z0-9_-]{1,128}$/.test(m.posterUrl)) {
      out.posterUrl = m.posterUrl;
    }
    if (out.playable && typeof m.delivery === "string" && DELIVERIES.has(m.delivery)) out.delivery = m.delivery;
    const reason = cleanLabel(m.unplayableReason, 200);
    if (!out.playable && reason) out.unplayableReason = reason;
    const overview = cleanLabel(m.overview, 2000);
    if (overview) out.overview = overview;
    if (Array.isArray(m.badges)) {
      const badges = m.badges.map((x) => cleanLabel(x, 20)).filter((x): x is string => Boolean(x)).slice(0, 8);
      if (badges.length) out.badges = badges;
    }
    const artRe = /^\/api\/art\/[A-Za-z0-9_-]{1,128}\/(?:backdrop|card-backdrop|logo)$/;
    if (typeof m.backdropUrl === "string" && artRe.test(m.backdropUrl)) out.backdropUrl = m.backdropUrl;
    if (typeof m.cardBackdropUrl === "string" && artRe.test(m.cardBackdropUrl)) out.cardBackdropUrl = m.cardBackdropUrl;
    if (typeof m.logoUrl === "string" && artRe.test(m.logoUrl)) out.logoUrl = m.logoUrl;
    const tagline = cleanLabel(m.tagline, 300);
    if (tagline) out.tagline = tagline;
    const director = cleanLabel(m.director, 120);
    if (director) out.director = director;
    if (Array.isArray(m.genres)) {
      const genres = m.genres.map((x) => cleanLabel(x, 40)).filter((x): x is string => Boolean(x)).slice(0, 12);
      if (genres.length) out.genres = genres;
    }
    if (Array.isArray(m.cast)) {
      const cast = m.cast.map((x) => cleanLabel(x, 80)).filter((x): x is string => Boolean(x)).slice(0, 10);
      if (cast.length) out.cast = cast;
    }
    if (typeof m.rating === "number" && Number.isFinite(m.rating) && m.rating > 0 && m.rating <= 10) {
      out.rating = Math.round(m.rating * 10) / 10;
    }
    if (m.favorite === true) out.favorite = true;
    if (m.inWatchlist === true) out.inWatchlist = true;
    if (typeof m.addedAt === "string" && m.addedAt.length <= 40 && !Number.isNaN(Date.parse(m.addedAt))) {
      out.addedAt = m.addedAt;
    }
    movies.push(out);
  }
  const continueWatching = (Array.isArray(lib?.continueWatching) ? lib.continueWatching : [])
    .filter((id): id is string => typeof id === "string" && ids.has(id));
  const watchlist = [...new Set((Array.isArray(lib?.watchlist) ? lib.watchlist : [])
    .filter((id): id is string => typeof id === "string" && ids.has(id)))];
  return { movies, continueWatching, watchlist };
}

function cleanLabel(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
  return t ? t.slice(0, max) : undefined;
}

function sanitizeTracks<T extends { id: string; label: string; language?: string; default?: boolean }>(
  tracks: unknown,
  extra: (t: Record<string, unknown>) => Record<string, unknown> | null,
): T[] {
  const out: T[] = [];
  const ids = new Set<string>();
  for (const raw of Array.isArray(tracks) ? tracks.slice(0, 64) : []) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || !TRACK_ID_RE.test(t.id) || ids.has(t.id)) continue;
    const more = extra(t);
    if (!more) continue;
    ids.add(t.id);
    const track: Record<string, unknown> = { id: t.id, label: cleanLabel(t.label, 120) ?? t.id, ...more };
    if (typeof t.language === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(t.language)) track.language = t.language;
    if (t.default === true) track.default = true;
    out.push(track as T);
  }
  return out;
}

/** Copy only contract fields of a movie info, like sanitizeLibrary. */
export function sanitizeMovieInfo(info: WebShareMovieInfo, movieId: string): WebShareMovieInfo | null {
  if (!info || typeof info !== "object" || !DELIVERIES.has(info.delivery)) return null;
  const p = (info.playback ?? {}) as unknown as Record<string, unknown>;
  const playback: WebShareMovieInfo["playback"] = {
    mode: PLAYBACK_MODES.has(p.mode as string) ? p.mode as WebShareMovieInfo["playback"]["mode"] : "compatible",
    container: cleanLabel(p.container, 20) ?? "Unknown",
    videoCodec: cleanLabel(p.videoCodec, 60) ?? "Unknown",
  };
  const reason = cleanLabel(p.reason, 300);
  if (reason) playback.reason = reason;
  for (const k of ["width", "height", "bitrateKbps"] as const) {
    if (typeof p[k] === "number" && Number.isFinite(p[k]) && (p[k] as number) > 0) playback[k] = Math.round(p[k] as number);
  }
  if (typeof p.hdr === "string" && HDR_LABELS.has(p.hdr)) playback.hdr = p.hdr as WebShareMovieInfo["playback"]["hdr"];
  const delivered = cleanLabel(p.deliveredVideoCodec, 60);
  if (delivered) playback.deliveredVideoCodec = delivered;
  return {
    movieId,
    delivery: info.delivery,
    audioTracks: sanitizeTracks(info.audioTracks, (t) => {
      const codec = cleanLabel(t.codec, 30);
      const deliveredAs = cleanLabel(t.delivered, 20);
      if (!codec || !deliveredAs) return null;
      const extra: Record<string, unknown> = { codec, delivered: deliveredAs };
      if (typeof t.channels === "number" && Number.isInteger(t.channels) && t.channels > 0 && t.channels <= 32) extra.channels = t.channels;
      return extra;
    }),
    subtitleTracks: sanitizeTracks(info.subtitleTracks, (t) => ({
      available: t.available === true,
      ...(t.forced === true ? { forced: true } : {}),
    })),
    playback,
  };
}

// ---------- Server ----------

export interface WebShareDeviceActivity {
  deviceId: string;
  name: string;
  role: WebShareRole;
  online: boolean;
  state?: WebSharePlayerState;
  playback?: WebShareMovieInfo["playback"] & { movieId: string };
}

interface SseClient {
  res: http.ServerResponse;
  deviceId: string;
  role: WebShareRole;
}

interface StreamToken {
  deviceId: string;
  movieId: string;
  issuedAt: number;
  lastUsedAt: number;
}

interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  ip: string;
  secure: boolean;
  pathname: string;
  search: URLSearchParams;
  credential?: string;
  /** Per-stream token from an /s/:token/... URL (media, HLS and subtitle requests only). */
  streamToken?: string;
  device: AuthenticatedDevice | null;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super(String(status));
  }
}

class WebShareServer {
  readonly server: http.Server;
  readonly customDomain?: string;
  port = 0;
  private readonly pagesRoot: string;
  private readonly sse = new Map<string, Set<SseClient>>();
  private readonly mediaStreams = new Map<string, Set<Readable>>();
  private readonly latestState = new Map<string, WebSharePlayerState>();
  private readonly servedMovies = new Map<string, Set<string>>();
  private readonly progressMark = new Map<string, { movieId: string; at: number; status: string }>();
  /** Last movie-info answer per device: how its current movie is delivered (for the host dashboard). */
  private readonly playbackInfo = new Map<string, { movieId: string; playback: WebShareMovieInfo["playback"] }>();
  /**
   * HLS arrives as many short segment requests; keep one dashboard stream per device open while
   * segments keep coming so it does not flicker between requests.
   */
  private readonly hlsActivity = new Map<string, { movieId: string; handle: SharingStreamHandle; timer: NodeJS.Timeout | null }>();
  /** Per-stream tokens issued in this sharing session; they die with the server. */
  private readonly streamTokens = new Map<string, StreamToken>();
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly unsubscribe: Array<() => void> = [];
  private closed = false;

  constructor(
    private readonly opts: WebShareStartOptions,
    readonly bindAddress: string,
    private readonly pairing: WebSharePairing,
    private readonly now: () => number,
  ) {
    this.customDomain = normalizeCustomDomain(opts.customDomain);
    this.pagesRoot = safeRealpath(path.resolve(opts.pagesDir));
    this.server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
      void this.handle(req, res);
    });
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 30_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.maxHeadersCount = 64;
    this.server.maxConnections = 256;
    this.unsubscribe.push(pairing.onRevoke((id) => this.onDeviceRevoked(id)));
  }

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once("error", onError);
      this.server.listen({ port, host: this.bindAddress, exclusive: true }, () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        this.port = addr && typeof addr === "object" ? addr.port : port;
        const interval = this.opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
        this.heartbeat = setInterval(() => this.sendHeartbeat(), interval);
        this.heartbeat.unref?.();
        resolve(this.port);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const u of this.unsubscribe.splice(0)) u();
    for (const set of this.sse.values()) for (const c of set) endQuietly(c.res);
    this.sse.clear();
    for (const set of this.mediaStreams.values()) for (const s of set) s.destroy();
    this.mediaStreams.clear();
    try { this.opts.streaming?.close?.(); } catch { /* best effort */ }
    this.latestState.clear();
    this.servedMovies.clear();
    this.progressMark.clear();
    this.playbackInfo.clear();
    for (const a of this.hlsActivity.values()) if (a.timer) clearTimeout(a.timer);
    this.hlsActivity.clear();
    this.streamTokens.clear();
    sharingActivity.clearSource("web");
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  onlinePlayerIds(): Set<string> {
    const ids = new Set<string>();
    for (const [id, set] of this.sse) {
      for (const c of set) if (c.role === "player") { ids.add(id); break; }
    }
    return ids;
  }

  screens(): WebShareScreen[] {
    const online = this.onlinePlayerIds();
    return this.pairing
      .listDevices()
      .filter((d) => d.role === "player")
      .map((d) => ({ deviceId: d.deviceId, name: d.name, online: online.has(d.deviceId) }));
  }

  // ----- request entry -----

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    setSecurityHeaders(res);
    try {
      const rawIp = normalizeClientIp(req.socket.remoteAddress);
      if (!rawIp) {
        res.shouldKeepAlive = false;
        return sendJson(res, 403, { error: "forbidden" });
      }
      let ip = rawIp;
      let secure = false;
      if (this.opts.trustLoopbackProxy && rawIp === "127.0.0.1") {
        const xff = req.headers["x-forwarded-for"];
        const xffStr = Array.isArray(xff) ? xff[xff.length - 1] : xff;
        if (typeof xffStr === "string" && xffStr.trim()) {
          const parts = xffStr.split(",").map((s) => s.trim()).filter(Boolean);
          const forwardedIp = parts.length ? normalizeClientIp(parts[parts.length - 1]) : null;
          if (!forwardedIp) {
            res.shouldKeepAlive = false;
            return sendJson(res, 403, { error: "forbidden" });
          }
          ip = forwardedIp;
        }
        const proto = req.headers["x-forwarded-proto"];
        const protoStr = Array.isArray(proto) ? proto[0] : proto;
        secure = typeof protoStr === "string" && protoStr.trim().toLowerCase() === "https";
      }
      if (!isAllowedHost(req.headers.host, this.bindAddress, this.port, this.customDomain)) {
        return sendJson(res, 421, { error: "misdirected" });
      }
      const method = req.method || "";
      if (!ALLOWED_METHODS.has(method)) {
        res.setHeader("Allow", "GET, HEAD, POST");
        return sendJson(res, 405, { error: "method_not_allowed" });
      }
      const rawUrl = req.url || "";
      if (rawUrl.length > MAX_URL_LENGTH || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
        return sendJson(res, 400, { error: "bad_request" });
      }
      const url = new URL(rawUrl, "http://web-share.invalid");
      let pathname = url.pathname;
      let streamToken: string | undefined;
      const tokenMatch = STREAM_TOKEN_PATH_RE.exec(pathname);
      if (tokenMatch) {
        streamToken = tokenMatch[1];
        pathname = tokenMatch[2];
      }
      let credential = parseCookies(req.headers.cookie).get(WEB_SHARE_COOKIE);
      let rotated: string | undefined;
      const device = credential
        ? this.pairing.authenticate(credential, ip, (next) => { rotated = next; })
        : null;
      if (device && rotated) {
        // The device's secret was replaced for this sharing session; the browser stores the new one.
        res.setHeader("Set-Cookie", buildCookie(rotated, device.guest, secure));
        credential = rotated;
      }
      const ctx: RequestContext = {
        req,
        res,
        ip,
        secure,
        pathname,
        search: url.searchParams,
        credential,
        ...(streamToken ? { streamToken } : {}),
        device,
      };
      if (ctx.device) {
        const ua = req.headers["user-agent"];
        sharingActivity.touch("web", ctx.device.deviceId, { ip, ...(typeof ua === "string" ? { userAgent: ua } : {}) });
      }
      if (method === "POST") return await this.handlePost(ctx);
      return await this.handleGet(ctx, method === "HEAD");
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, err.body);
      if (!res.headersSent) return sendJson(res, 500, { error: "internal" });
      res.destroy();
    }
  }

  // ----- GET / HEAD -----

  private async handleGet(ctx: RequestContext, head: boolean): Promise<void> {
    const { pathname, res } = ctx;
    const page = PAGES[pathname];
    if (page) {
      if (page.sameOriginFrame) {
        res.setHeader("Content-Security-Policy", WEB_SHARE_PLAYER_CSP);
        res.setHeader("X-Frame-Options", "SAMEORIGIN");
      }
      if (page.role) {
        if (!ctx.device) return redirect(res, `/?role=${page.role}`);
        if (ctx.device.role !== page.role) return sendJson(res, 403, { error: "forbidden" });
      } else if (page.pairedOnly) {
        if (!ctx.device) return redirect(res, "/");
      } else if (ctx.device) {
        // "/" is the home page for everyone; unpaired browsers pair in a popup on it and load no library data.
        // Remotes have their own page; a Player stays here and opens /player only for a movie.
        if (ctx.device.role === "remote" && ctx.search.get("role") === "remote") return redirect(res, "/remote");
      }
      return this.serveStatic(res, page.file, head, true);
    }
    if (pathname.startsWith("/assets/")) {
      return this.serveStatic(res, `assets/${pathname.slice("/assets/".length)}`, head, false);
    }
    if (pathname.startsWith("/media/")) {
      return this.serveMedia(ctx, pathname.slice("/media/".length), head);
    }
    if (pathname.startsWith("/hls/") || pathname.startsWith("/subs/")) {
      if (head) {
        res.setHeader("Allow", "GET");
        return sendJson(res, 405, { error: "method_not_allowed" });
      }
      return this.serveStream(ctx);
    }
    if (head) {
      res.setHeader("Allow", "GET, POST");
      return sendJson(res, 405, { error: "method_not_allowed" });
    }
    switch (pathname) {
      case "/api/session":
        return this.sendSession(ctx);
      case "/api/library": {
        this.requireDevice(ctx);
        const lib = sanitizeLibrary(await this.opts.library());
        return sendJson(res, 200, lib);
      }
      case "/api/screens":
        this.requireDevice(ctx);
        return sendJson(res, 200, this.screens());
      case "/api/events":
        return this.openEvents(ctx);
      default:
        if (pathname.startsWith("/api/poster/")) return this.servePoster(ctx, pathname.slice("/api/poster/".length));
        if (pathname.startsWith("/api/art/")) return this.serveArt(ctx, pathname.slice("/api/art/".length));
        if (pathname.startsWith("/api/movie/")) return this.serveMovieInfo(ctx, pathname.slice("/api/movie/".length));
        if (pathname.startsWith("/api/stream/")) return this.issueStreamToken(ctx, pathname.slice("/api/stream/".length));
        return sendJson(res, 404, { error: "not_found" });
    }
  }

  private requireDevice(ctx: RequestContext, role?: WebShareRole): AuthenticatedDevice {
    if (!ctx.device) throw new HttpError(401, { error: "unpaired" });
    if (role && ctx.device.role !== role) throw new HttpError(403, { error: "forbidden" });
    return ctx.device;
  }

  private sendSession(ctx: RequestContext): void {
    const hostName = this.opts.hostName || "Lumex";
    let session: WebShareSession;
    if (ctx.device) {
      session = {
        paired: true,
        role: ctx.device.role,
        deviceId: ctx.device.deviceId,
        deviceName: ctx.device.name,
        csrfToken: this.pairing.csrfTokenFor(ctx.credential) ?? undefined,
        hostName,
        ...(ctx.device.guest ? { guest: true } : {}),
      };
    } else {
      if (ctx.credential !== undefined) ctx.res.setHeader("Set-Cookie", clearCookie(ctx.secure));
      session = { paired: false, hostName };
    }
    sendJson(ctx.res, 200, session);
  }

  private async serveStatic(res: http.ServerResponse, subPath: string, head: boolean, isPage: boolean): Promise<void> {
    const full = resolveStaticPath(this.pagesRoot, subPath);
    const type = full ? STATIC_TYPES[path.extname(full).toLowerCase()] : undefined;
    if (!full || !type) return sendJson(res, 404, { error: "not_found" });
    let real: string;
    let stat: fs.Stats;
    try {
      real = await fs.promises.realpath(full);
      const rel = path.relative(this.pagesRoot, real);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return sendJson(res, 404, { error: "not_found" });
      stat = await fs.promises.stat(real);
    } catch {
      return sendJson(res, 404, { error: "not_found" });
    }
    if (!stat.isFile() || stat.size > MAX_STATIC_FILE_BYTES) return sendJson(res, 404, { error: "not_found" });
    res.statusCode = 200;
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", stat.size);
    res.setHeader("Cache-Control", isPage ? "no-store" : "no-cache");
    if (head) return void res.end();
    const stream = fs.createReadStream(real);
    res.on("close", () => stream.destroy());
    await pipeline(stream, res).catch(() => undefined);
  }

  private async servePoster(ctx: RequestContext, movieId: string): Promise<void> {
    this.requireDevice(ctx);
    if (!MOVIE_ID_RE.test(movieId) || !this.opts.openPoster) return sendJson(ctx.res, 404, { error: "not_found" });
    const poster = await this.opts.openPoster(movieId);
    if (!poster || !POSTER_CONTENT_TYPES.has(poster.contentType) || !Buffer.isBuffer(poster.data)) {
      return sendJson(ctx.res, 404, { error: "not_found" });
    }
    ctx.res.statusCode = 200;
    ctx.res.setHeader("Content-Type", poster.contentType);
    ctx.res.setHeader("Content-Length", poster.data.length);
    ctx.res.setHeader("Cache-Control", "private, max-age=3600");
    ctx.res.end(poster.data);
  }

  private async serveArt(ctx: RequestContext, rest: string): Promise<void> {
    this.requireDevice(ctx);
    const slash = rest.indexOf("/");
    const movieId = slash > 0 ? rest.slice(0, slash) : "";
    const kind = slash > 0 ? rest.slice(slash + 1) : "";
    if (
      !MOVIE_ID_RE.test(movieId) ||
      (kind !== "backdrop" && kind !== "card-backdrop" && kind !== "logo") ||
      !this.opts.openArt
    ) {
      return sendJson(ctx.res, 404, { error: "not_found" });
    }
    const art = await this.opts.openArt(movieId, kind);
    if (!art || !POSTER_CONTENT_TYPES.has(art.contentType) || !Buffer.isBuffer(art.data)) {
      return sendJson(ctx.res, 404, { error: "not_found" });
    }
    ctx.res.statusCode = 200;
    ctx.res.setHeader("Content-Type", art.contentType);
    ctx.res.setHeader("Content-Length", art.data.length);
    ctx.res.setHeader("Cache-Control", "private, max-age=3600");
    ctx.res.end(art.data);
  }

  private async serveMedia(ctx: RequestContext, movieId: string, head: boolean): Promise<void> {
    const device = this.requireDevice(ctx, "player");
    const { res, req } = ctx;
    if (!MOVIE_ID_RE.test(movieId)) return sendJson(res, 404, { error: "not_found" });
    this.requireStreamToken(ctx, device, movieId);
    // Access is rechecked on every request: the integrator decides whether the movie is still shared.
    const source = await this.opts.openMedia(movieId);
    if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    if (!source) return sendJson(res, 404, { error: "not_found" });
    const contentType = String(source.contentType || "").toLowerCase();
    if (!MEDIA_CONTENT_TYPES.has(contentType)) return sendJson(res, 415, { error: "unsupported_media" });
    const size = source.size;
    if (!Number.isSafeInteger(size) || size < 0) return sendJson(res, 500, { error: "internal" });

    const range = parseByteRange(req.headers.range, size);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", contentType);
    if (range.type === "unsatisfiable") {
      res.statusCode = 416;
      res.setHeader("Content-Range", `bytes */${size}`);
      res.setHeader("Content-Length", 0);
      return void res.end();
    }
    let start = 0;
    let end = size - 1;
    if (range.type === "partial") {
      start = range.start;
      end = range.end;
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    } else {
      res.statusCode = 200;
    }
    const length = size === 0 ? 0 : end - start + 1;
    res.setHeader("Content-Length", length);
    let served = this.servedMovies.get(device.deviceId);
    if (!served) this.servedMovies.set(device.deviceId, (served = new Set()));
    served.add(movieId);
    if (head || length === 0) return void res.end();

    const stream = await source.createStream(start, end);
    if (this.closed || !this.pairing.getDevice(device.deviceId)) {
      stream.destroy();
      res.destroy();
      return;
    }
    let set = this.mediaStreams.get(device.deviceId);
    if (!set) this.mediaStreams.set(device.deviceId, (set = new Set()));
    set.add(stream);
    const activity = sharingActivity.startStream({
      source: "web",
      clientKey: device.deviceId,
      ip: ctx.ip,
      movieId,
      delivery: "direct",
    });
    stream.on("data", (chunk: Buffer) => activity.addBytes(chunk.length));
    res.on("close", () => {
      stream.destroy();
      set!.delete(stream);
      activity.end();
    });
    await pipeline(stream, res).catch(() => undefined);
  }

  /** Bytes for one HLS request, attributed to the device's lingering dashboard stream. */
  private hlsBytes(ctx: RequestContext, deviceId: string, movieId: string): (n: number) => void {
    let entry = this.hlsActivity.get(deviceId);
    if (entry && entry.movieId !== movieId) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.handle.end();
      this.hlsActivity.delete(deviceId);
      entry = undefined;
    }
    if (!entry) {
      const mode = this.playbackInfo.get(deviceId);
      const delivery = mode?.movieId === movieId && mode.playback.mode === "transcoded"
        ? "transcode"
        : mode?.movieId === movieId && mode.playback.mode === "original" ? "direct" : "remux";
      const handle = sharingActivity.startStream({ source: "web", clientKey: deviceId, ip: ctx.ip, movieId, delivery });
      entry = { movieId, handle, timer: null };
      this.hlsActivity.set(deviceId, entry);
    }
    const current = entry;
    if (current.timer) clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      current.handle.end();
      if (this.hlsActivity.get(deviceId) === current) this.hlsActivity.delete(deviceId);
    }, HLS_ACTIVITY_IDLE_MS);
    current.timer.unref?.();
    return (n) => current.handle.addBytes(n);
  }

  /** Per paired device: live connection, latest player report and delivery, for the host dashboard. */
  deviceActivity(): WebShareDeviceActivity[] {
    const out: WebShareDeviceActivity[] = [];
    for (const d of this.pairing.listDevices()) {
      const state = this.latestState.get(d.deviceId);
      const info = this.playbackInfo.get(d.deviceId);
      out.push({
        deviceId: d.deviceId,
        name: d.name,
        role: d.role,
        online: Boolean(this.sse.get(d.deviceId)?.size),
        ...(state ? { state } : {}),
        ...(info ? { playback: { movieId: info.movieId, ...info.playback } } : {}),
      });
    }
    return out;
  }

  // ----- Stream tokens -----

  /**
   * GET /api/stream/:movieId (player role): a short-lived token for this device and movie. Media,
   * HLS and subtitle URLs carry it as /s/:token/..., so a copied URL works only for the device that
   * asked, only for that movie, and only during this sharing session.
   */
  private async issueStreamToken(ctx: RequestContext, movieId: string): Promise<void> {
    const device = this.requireDevice(ctx, "player");
    if (!MOVIE_ID_RE.test(movieId)) return sendJson(ctx.res, 404, { error: "not_found" });
    const lib = sanitizeLibrary(await this.opts.library());
    const movie = lib.movies.find((m) => m.id === movieId);
    if (!movie || !movie.playable) return sendJson(ctx.res, 404, { error: "not_found" });
    if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    this.pruneStreamTokens();
    const mine = [...this.streamTokens].filter(([, t]) => t.deviceId === device.deviceId);
    mine.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    while (mine.length >= MAX_STREAM_TOKENS_PER_DEVICE) this.streamTokens.delete(mine.shift()![0]);
    const token = crypto.randomBytes(24).toString("base64url");
    const now = this.now();
    this.streamTokens.set(token, { deviceId: device.deviceId, movieId, issuedAt: now, lastUsedAt: now });
    ctx.res.setHeader("Cache-Control", "no-store");
    return sendJson(ctx.res, 200, { token, idleTimeoutSec: Math.round(STREAM_TOKEN_IDLE_MS / 1000) });
  }

  private streamTokenAlive(t: StreamToken, now: number, online: Set<string>): boolean {
    if (now - t.issuedAt >= STREAM_TOKEN_MAX_AGE_MS) return false;
    return now - t.lastUsedAt < STREAM_TOKEN_IDLE_MS || online.has(t.deviceId);
  }

  private pruneStreamTokens(): void {
    const now = this.now();
    const online = this.onlinePlayerIds();
    for (const [key, t] of this.streamTokens) {
      if (!this.streamTokenAlive(t, now, online)) this.streamTokens.delete(key);
    }
  }

  /** Throws 403 unless the request carries a live stream token issued to this device for this movie. */
  private requireStreamToken(ctx: RequestContext, device: AuthenticatedDevice, movieId: string): void {
    const t = ctx.streamToken ? this.streamTokens.get(ctx.streamToken) : undefined;
    const now = this.now();
    if (!t || t.deviceId !== device.deviceId || t.movieId !== movieId) {
      throw new HttpError(403, { error: "stream_token" });
    }
    if (!this.streamTokenAlive(t, now, this.onlinePlayerIds())) {
      this.streamTokens.delete(ctx.streamToken!);
      throw new HttpError(403, { error: "stream_token" });
    }
    t.lastUsedAt = now;
  }

  // ----- Pass 2: movie info, HLS, subtitles -----

  /** Abort signal that fires when the browser goes away before the response finished. */
  private requestSignal(ctx: RequestContext): AbortSignal {
    const abort = new AbortController();
    ctx.res.on("close", () => { if (!ctx.res.writableFinished) abort.abort(); });
    return abort.signal;
  }

  private async serveMovieInfo(ctx: RequestContext, movieId: string): Promise<void> {
    const device = this.requireDevice(ctx);
    if (!MOVIE_ID_RE.test(movieId) || !this.opts.streaming) return sendJson(ctx.res, 404, { error: "not_found" });
    let info: WebShareMovieInfo | null;
    try {
      info = await this.opts.streaming.movieInfo(movieId, { signal: this.requestSignal(ctx), client: device.deviceId });
    } catch (err) {
      return this.streamFailure(ctx, err);
    }
    if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    const clean = info && sanitizeMovieInfo(info, movieId);
    if (!clean) return sendJson(ctx.res, 404, { error: "not_found" });
    this.playbackInfo.set(device.deviceId, { movieId, playback: clean.playback });
    return sendJson(ctx.res, 200, clean);
  }

  private async serveStream(ctx: RequestContext): Promise<void> {
    const device = this.requireDevice(ctx, "player");
    const { res, pathname } = ctx;
    const streaming = this.opts.streaming;
    let movieId: string;
    let run: (call: WebShareStreamCall) => Promise<WebShareStreamResult | null>;
    if (pathname.startsWith("/hls/")) {
      const rest = pathname.slice("/hls/".length);
      const slash = rest.indexOf("/");
      movieId = slash > 0 ? rest.slice(0, slash) : "";
      const subPath = slash > 0 ? rest.slice(slash + 1) : "";
      if (!MOVIE_ID_RE.test(movieId) || !HLS_SUBPATH_RE.test(subPath) || !streaming) return sendJson(res, 404, { error: "not_found" });
      run = (call) => streaming.hls(movieId, subPath, ctx.search, call);
    } else {
      const m = SUBS_PATH_RE.exec(pathname);
      if (!m || !streaming) return sendJson(res, 404, { error: "not_found" });
      movieId = m[1];
      const trackId = m[2];
      run = (call) => streaming.subtitle(movieId, trackId, call);
    }
    this.requireStreamToken(ctx, device, movieId);
    const signal = this.requestSignal(ctx);
    let result: WebShareStreamResult | null;
    try {
      // The streaming side rechecks that the movie is still shared on every call.
      result = await run({ signal, client: device.deviceId });
    } catch (err) {
      return this.streamFailure(ctx, err);
    }
    if (this.closed || !this.pairing.getDevice(device.deviceId) || signal.aborted) {
      if (result && !Buffer.isBuffer(result.body)) result.body.destroy();
      if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
      return void res.destroy();
    }
    if (!result) return sendJson(res, 404, { error: "not_found" });
    if (!STREAM_CONTENT_TYPES.has(result.contentType)) {
      if (!Buffer.isBuffer(result.body)) result.body.destroy();
      return sendJson(res, 500, { error: "internal" });
    }
    let served = this.servedMovies.get(device.deviceId);
    if (!served) this.servedMovies.set(device.deviceId, (served = new Set()));
    served.add(movieId);
    res.statusCode = 200;
    res.setHeader("Content-Type", result.contentType);
    res.setHeader("Cache-Control", "no-store");
    const countBytes = pathname.startsWith("/hls/") ? this.hlsBytes(ctx, device.deviceId, movieId) : null;
    if (Buffer.isBuffer(result.body)) {
      res.setHeader("Content-Length", result.body.length);
      countBytes?.(result.body.length);
      return void res.end(result.body);
    }
    const stream = result.body;
    if (countBytes) stream.on("data", (chunk: Buffer) => countBytes(chunk.length));
    let set = this.mediaStreams.get(device.deviceId);
    if (!set) this.mediaStreams.set(device.deviceId, (set = new Set()));
    set.add(stream);
    res.on("close", () => {
      stream.destroy();
      set!.delete(stream);
    });
    await pipeline(stream, res).catch(() => undefined);
  }

  private streamFailure(ctx: RequestContext, err: unknown): void {
    if ((err as Error)?.name === "AbortError" || ctx.res.destroyed) return void ctx.res.destroy();
    if (err instanceof HttpError) return sendJson(ctx.res, err.status, err.body);
    // Never echo internal messages (paths, URLs) to the browser.
    return sendJson(ctx.res, 502, { error: "unavailable" });
  }

  // ----- SSE -----

  private openEvents(ctx: RequestContext): void {
    const device = this.requireDevice(ctx);
    const { res, req } = ctx;
    let total = 0;
    for (const set of this.sse.values()) total += set.size;
    if (total >= MAX_STREAMS_TOTAL) return sendJson(res, 503, { error: "busy" });

    let set = this.sse.get(device.deviceId);
    if (!set) this.sse.set(device.deviceId, (set = new Set()));
    while (set.size >= MAX_STREAMS_PER_DEVICE) {
      const oldest = set.values().next().value as SseClient;
      set.delete(oldest);
      endQuietly(oldest.res);
    }
    const wasOnline = this.onlinePlayerIds();
    if (device.role === "player" && !wasOnline.has(device.deviceId)) {
      // A reloaded player page restarts its sessionSeq at 0; reset the stale-report baseline so its
      // new reports are not dropped. EventSource auto-reconnects keep counting up, so this is safe.
      this.latestState.delete(device.deviceId);
      this.progressMark.delete(device.deviceId);
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.flushHeaders();
    res.write("retry: 3000\n\n");
    const client: SseClient = { res, deviceId: device.deviceId, role: device.role };
    set.add(client);
    res.on("close", () => {
      const s = this.sse.get(client.deviceId);
      if (!s) return;
      const before = this.onlinePlayerIds();
      s.delete(client);
      if (!s.size) this.sse.delete(client.deviceId);
      if (before.size !== this.onlinePlayerIds().size) this.broadcastScreens();
    });

    if (client.role === "player" && !wasOnline.has(client.deviceId)) {
      this.broadcastScreens();
    } else {
      writeEvent(res, "screens", this.screens());
    }
    if (client.role === "remote") {
      for (const st of this.latestState.values()) writeEvent(res, "state", st);
    }
  }

  private sendHeartbeat(): void {
    for (const set of this.sse.values()) {
      for (const c of set) {
        if (!c.res.writableEnded) c.res.write(": ping\n\n");
      }
    }
  }

  broadcastScreens(): void {
    const screens = this.screens();
    for (const set of this.sse.values()) for (const c of set) writeEvent(c.res, "screens", screens);
  }

  private broadcastToRole(role: WebShareRole, event: string, data: unknown): void {
    for (const set of this.sse.values()) for (const c of set) if (c.role === role) writeEvent(c.res, event, data);
  }

  private onDeviceRevoked(deviceId: string): void {
    const set = this.sse.get(deviceId);
    if (set) {
      for (const c of set) {
        writeEvent(c.res, "revoked", {});
        endQuietly(c.res);
      }
      this.sse.delete(deviceId);
    }
    for (const s of this.mediaStreams.get(deviceId) ?? []) s.destroy();
    this.mediaStreams.delete(deviceId);
    this.latestState.delete(deviceId);
    this.servedMovies.delete(deviceId);
    this.progressMark.delete(deviceId);
    for (const [key, t] of this.streamTokens) if (t.deviceId === deviceId) this.streamTokens.delete(key);
    if (!this.closed) this.broadcastScreens();
  }

  // ----- POST -----

  private async handlePost(ctx: RequestContext): Promise<void> {
    const { req, res, pathname } = ctx;
    const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return sendJson(res, 415, { error: "unsupported_media_type" });
    // Cross-site defence in depth (SameSite=Strict + custom header already force a failed preflight).
    const origin = req.headers.origin;
    const expectedOrigin = `${ctx.secure ? "https" : "http"}://${String(req.headers.host).toLowerCase()}`;
    if (origin !== undefined && origin !== expectedOrigin) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const csrfHeader = req.headers[WEB_SHARE_CSRF_HEADER];
    const csrf = typeof csrfHeader === "string" ? csrfHeader : undefined;

    if (pathname === "/api/pair") {
      // Pre-session: no CSRF token exists yet. The required application/json Content-Type forces a
      // CORS preflight (never answered: OPTIONS is 405), and Origin/Sec-Fetch-Site are checked above.
      const body = await readJsonBody(req);
      return this.handlePair(ctx, body);
    }
    if (pathname === "/api/connect") {
      // Also pre-session (the phone may not be paired yet). The invite token is the secret, and the
      // same Content-Type, Origin and Sec-Fetch-Site checks as /api/pair apply.
      const body = await readJsonBody(req);
      return this.handleConnect(ctx, body);
    }
    if (!["/api/unpair", "/api/command", "/api/state", "/api/favorite", "/api/watchlist", "/api/invite"].includes(pathname)) {
      return sendJson(res, 404, { error: "not_found" });
    }
    const device = this.requireDevice(ctx);
    if (!this.pairing.verifyCsrf(ctx.credential, csrf)) return sendJson(res, 403, { error: "forbidden" });
    const body = await readJsonBody(req);
    switch (pathname) {
      case "/api/unpair":
        this.pairing.revoke(device.deviceId);
        res.setHeader("Set-Cookie", clearCookie(ctx.secure));
        return sendJson(res, 200, { ok: true });
      case "/api/command":
        return this.handleCommand(ctx, device, body);
      case "/api/favorite":
      case "/api/watchlist":
        return this.handleListToggle(ctx, device, body);
      case "/api/invite":
        return this.handleInvite(ctx, device, body);
      default:
        return this.handleState(ctx, device, body);
    }
  }

  /** Favorites and Watchlist belong to the host's owner (Railway-synced), so guests can only read them. */
  private async handleListToggle(ctx: RequestContext, device: AuthenticatedDevice, body: unknown): Promise<void> {
    const isFavorite = ctx.pathname === "/api/favorite";
    const apply = isFavorite ? this.opts.setFavorite : this.opts.setWatchlist;
    if (!apply) return sendJson(ctx.res, 404, { error: "not_found" });
    if (device.guest) return sendJson(ctx.res, 403, { ok: false, error: "guest" });
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    if (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId) || typeof b.on !== "boolean") {
      return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    }
    const found = await apply.call(this.opts, b.movieId, b.on);
    if (!found) return sendJson(ctx.res, 404, { ok: false, error: "not_found" });
    return sendJson(ctx.res, 200, { ok: true, movieId: b.movieId, on: b.on });
  }

  private handlePair(ctx: RequestContext, body: unknown): void {
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const result = this.pairing.pair(
      { code: b.code, role: b.role, deviceName: b.deviceName, guest: b.guest },
      ctx.ip,
      ctx.credential,
    );
    if (!result.ok) {
      const status = result.error === "rate_limited" ? 429 : result.error === "bad_request" ? 400 : 403;
      if (result.error === "rate_limited") ctx.res.setHeader("Retry-After", "60");
      const out: PairResponse = { ok: false, error: result.error };
      return sendJson(ctx.res, status, out);
    }
    ctx.res.setHeader("Set-Cookie", buildCookie(result.credential, result.device.guest, ctx.secure));
    const out: PairResponse = {
      ok: true,
      session: {
        paired: true,
        role: result.device.role,
        deviceId: result.device.deviceId,
        deviceName: result.device.name,
        csrfToken: this.pairing.csrfTokenFor(result.credential) ?? undefined,
        hostName: this.opts.hostName || "Lumex",
      },
    };
    sendJson(ctx.res, 200, out);
  }

  /** A player screen asks for a one-use "Connect a phone" QR (or cancels its live one). */
  private handleInvite(ctx: RequestContext, device: AuthenticatedDevice, body: unknown): void {
    if (device.role !== "player") {
      const out: ScreenInviteResponse = { ok: false, error: "forbidden" };
      return sendJson(ctx.res, 403, out);
    }
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    if (b.cancel === true) {
      this.pairing.cancelScreenInvite(device.deviceId);
      const out: ScreenInviteResponse = { ok: true, cancelled: true };
      return sendJson(ctx.res, 200, out);
    }
    const invite = this.pairing.issueScreenInvite(device.deviceId);
    if (!invite) {
      const out: ScreenInviteResponse = { ok: false, error: "forbidden" };
      return sendJson(ctx.res, 403, out);
    }
    // Same origin the screen is using (Host was validated by isAllowedHost), so the phone lands on
    // the address this household already uses, e.g. lumex.local.
    const origin = `${ctx.secure ? "https" : "http"}://${String(ctx.req.headers.host).toLowerCase()}`;
    const url = `${origin}/#${CONNECT_LINK_PARAM}=${invite.token}`;
    let qr;
    try {
      qr = qrSvgFor(url);
    } catch {
      this.pairing.cancelScreenInvite(device.deviceId);
      const out: ScreenInviteResponse = { ok: false, error: "bad_request" };
      return sendJson(ctx.res, 400, out);
    }
    ctx.res.setHeader("Cache-Control", "no-store");
    const out: ScreenInviteResponse = { ok: true, url, expiresAt: new Date(invite.expiresAt).toISOString(), qr };
    sendJson(ctx.res, 200, out);
  }

  /** A phone scanned a screen's QR: pair it as a Remote (unless it already is one) and name the screen. */
  private handleConnect(ctx: RequestContext, body: unknown): void {
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const result = this.pairing.redeemScreenInvite(
      { invite: b.invite, deviceName: b.deviceName },
      ctx.ip,
      ctx.device,
      ctx.credential,
    );
    if (!result.ok) {
      const status = result.error === "rate_limited" ? 429 : result.error === "bad_request" ? 400 : 403;
      if (result.error === "rate_limited") ctx.res.setHeader("Retry-After", "60");
      const out: ConnectResponse = { ok: false, error: result.error };
      return sendJson(ctx.res, status, out);
    }
    const credential = result.credential ?? ctx.credential;
    if (result.credential) {
      ctx.res.setHeader("Set-Cookie", buildCookie(result.credential, result.device.guest, ctx.secure));
    }
    for (const c of this.sse.get(result.screenId) ?? []) {
      if (c.role === "player") writeEvent(c.res, "phoneConnected", { name: result.device.name });
    }
    const out: ConnectResponse = {
      ok: true,
      screenId: result.screenId,
      session: {
        paired: true,
        role: result.device.role,
        deviceId: result.device.deviceId,
        deviceName: result.device.name,
        csrfToken: this.pairing.csrfTokenFor(credential) ?? undefined,
        hostName: this.opts.hostName || "Lumex",
        ...(result.device.guest ? { guest: true } : {}),
      },
    };
    sendJson(ctx.res, 200, out);
  }

  private async handleCommand(ctx: RequestContext, device: AuthenticatedDevice, body: unknown): Promise<void> {
    const cmd = parseCommand(body);
    if (!cmd) return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    if (device.role === "player") {
      if (cmd.screenId !== device.deviceId) return sendJson(ctx.res, 403, { error: "forbidden" });
    } else if (this.pairing.getDevice(cmd.screenId)?.role !== "player") {
      return sendJson(ctx.res, 403, { error: "forbidden" });
    }
    if (cmd.type === "play") {
      const lib = sanitizeLibrary(await this.opts.library());
      const movie = lib.movies.find((m) => m.id === cmd.movieId);
      if (!movie || !movie.playable) return sendJson(ctx.res, 404, { ok: false, error: "not_found" });
      if (!this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    }
    const targets = this.sse.get(cmd.screenId);
    const players = targets ? Array.from(targets).filter((c) => c.role === "player") : [];
    if (!players.length) return sendJson(ctx.res, 409, { ok: false, error: "offline" });
    for (const c of players) writeEvent(c.res, "command", cmd);
    sendJson(ctx.res, 200, { ok: true });
  }

  private handleState(ctx: RequestContext, device: AuthenticatedDevice, body: unknown): void {
    if (device.role !== "player") return sendJson(ctx.res, 403, { error: "forbidden" });
    const state = parsePlayerState(body, device.deviceId);
    if (!state) return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    const prev = this.latestState.get(device.deviceId);
    if (prev && state.sessionSeq < prev.sessionSeq) return sendJson(ctx.res, 200, { ok: true }); // stale
    this.latestState.set(device.deviceId, state);
    this.broadcastToRole("remote", "state", state);
    this.maybeReportProgress(device.deviceId, state);
    sendJson(ctx.res, 200, { ok: true });
  }

  private maybeReportProgress(screenId: string, state: WebSharePlayerState): void {
    const onProgress = this.opts.onProgress;
    if (!onProgress || !state.movieId) return;
    if (!this.servedMovies.get(screenId)?.has(state.movieId)) return; // only movies actually streamed to it
    if (!["playing", "paused", "ended"].includes(state.status) || state.positionSec <= 0) return;
    const mark = this.progressMark.get(screenId);
    const now = this.now();
    if (mark && mark.movieId === state.movieId && mark.status === state.status && now - mark.at < PROGRESS_INTERVAL_MS) {
      return;
    }
    this.progressMark.set(screenId, { movieId: state.movieId, at: now, status: state.status });
    try {
      onProgress(state.movieId, state.positionSec, state.durationSec);
    } catch {
      // Progress persistence errors must not break the player.
    }
  }
}

// ---------- HTTP helpers ----------

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader("Content-Security-Policy", WEB_SHARE_CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", data.length);
  res.end(data);
}

function redirect(res: http.ServerResponse, location: string): void {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", 0);
  res.end();
}

function writeEvent(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function endQuietly(res: http.ServerResponse): void {
  try {
    if (!res.writableEnded) res.end();
  } catch {
    res.destroy();
  }
}

function buildCookie(credential: string, guest: boolean, secure = false): string {
  const parts = [`${WEB_SHARE_COOKIE}=${credential}`, "Path=/", "HttpOnly", "SameSite=Strict"];
  if (secure) parts.push("Secure");
  if (!guest) parts.push(`Max-Age=${TRUSTED_COOKIE_MAX_AGE_S}`);
  return parts.join("; ");
}

function clearCookie(secure = false): string {
  return `${WEB_SHARE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}; Max-Age=0`;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      reject(new HttpError(413, { error: "payload_too_large" }));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        done = true;
        req.resume();
        reject(new HttpError(413, { error: "payload_too_large" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, { error: "bad_request" }));
      }
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      reject(new HttpError(400, { error: "bad_request" }));
    });
  });
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// ---------- Module singleton (main process) ----------

let pairing: WebSharePairing | null = null;
let active: WebShareServer | null = null;
let stateCallback: ((s: WebShareState) => void) | null = null;
let lastError: string | undefined;
let networkTimer: NodeJS.Timeout | null = null;
let codeTimer: NodeJS.Timeout | null = null;
let pairingUnsub: (() => void) | null = null;
let startGeneration = 0;

/**
 * Create (or return) the pairing manager so trusted devices can be listed and revoked while sharing
 * is stopped. Safe to call repeatedly; only the first call's options apply.
 */
export function configureWebShareTrust(store?: WebShareTrustStore, options: Omit<WebSharePairingOptions, "store"> = {}): WebSharePairing {
  if (!pairing) setPairing(new WebSharePairing({ ...options, store }));
  return pairing!;
}

function setPairing(next: WebSharePairing): void {
  if (pairing === next) return;
  pairingUnsub?.();
  pairing = next;
  pairingUnsub = next.onChanged(() => {
    scheduleCodeExpiry();
    emitState();
  });
}

function buildState(): WebShareState {
  const code = active ? pairing?.getActiveCode() : null;
  const port = active?.port;
  const host = active?.bindAddress;
  const urls = !active
    ? []
    : active.customDomain
      ? [`https://${active.customDomain}/`]
      : host
        ? [port === 80 ? `http://${host}/` : `http://${host}:${port}/`]
        : [];
  return {
    running: Boolean(active),
    ...(active ? { port } : {}),
    urls,
    ...(code ? { pairingCode: code.code, pairingCodeExpiresAt: new Date(code.expiresAt).toISOString() } : {}),
    devices: pairing ? pairing.listDevices() : [],
    ...(lastError ? { error: lastError } : {}),
  };
}

function emitState(): WebShareState {
  const s = buildState();
  try { stateCallback?.(s); } catch { /* renderer push failures are not fatal */ }
  return s;
}

function scheduleCodeExpiry(): void {
  if (codeTimer) clearTimeout(codeTimer);
  codeTimer = null;
  const remaining = active ? pairing?.codeRemainingMs() ?? null : null;
  if (remaining === null) return;
  codeTimer = setTimeout(() => {
    codeTimer = null;
    emitState();
  }, Math.min(remaining, 2 ** 31 - 1) + 50);
  codeTimer.unref?.();
}

export function getWebShareState(): WebShareState {
  return buildState();
}

/** Start (or restart) Web Sharing. Resolves with the resulting state; errors are reported in state.error. */
export async function startWebShare(opts: WebShareStartOptions): Promise<WebShareState> {
  if (active) await stopWebShare({ silent: true });
  const generation = ++startGeneration;
  stateCallback = opts.onState ?? stateCallback;
  lastError = undefined;
  if (opts.pairing) setPairing(opts.pairing);
  else configureWebShareTrust(opts.trustStore, { ...opts.pairingOptions, now: opts.pairingOptions?.now ?? opts.now });

  const bindAddress = opts.bindAddress ?? selectPrivateLanAddress();
  if (!bindAddress) {
    lastError = "No private LAN address found. Connect to a home network (Wi-Fi or Ethernet) and try again.";
    return emitState();
  }
  if (!fs.existsSync(path.join(opts.pagesDir, "app.html"))) {
    lastError = "Web Sharing pages are missing from this build.";
    return emitState();
  }
  const srv = new WebShareServer(opts, bindAddress, pairing!, opts.now ?? Date.now);
  try {
    await srv.listen(opts.port ?? WEB_SHARE_DEFAULT_PORT);
  } catch (err) {
    await srv.close().catch(() => undefined);
    const code = (err as NodeJS.ErrnoException)?.code;
    lastError = code === "EADDRINUSE"
      ? `Port ${opts.port ?? WEB_SHARE_DEFAULT_PORT} is already in use.`
      : code === "EADDRNOTAVAIL"
        ? "The network address changed while starting. Try again."
        : "Web Sharing could not start.";
    return emitState();
  }
  if (generation !== startGeneration) {
    await srv.close();
    return buildState();
  }
  active = srv;
  // Trusted browsers get a fresh secret the first time they connect in this session.
  pairing!.beginSession();
  pairing!.issueCode();

  const watchMs = opts.watchNetworkMs ?? (opts.bindAddress ? false : DEFAULT_NETWORK_WATCH_MS);
  if (watchMs) {
    networkTimer = setInterval(() => {
      if (active && selectPrivateLanAddress() !== active.bindAddress) void handleWebShareNetworkChange();
    }, watchMs);
    networkTimer.unref?.();
  }
  return emitState();
}

/**
 * Stop sharing: close the server and every connection, end SSE and media streams, drop guests and
 * clear the pairing code. Trusted devices survive.
 */
export async function stopWebShare(options: { error?: string; silent?: boolean } = {}): Promise<WebShareState> {
  startGeneration++;
  if (networkTimer) clearInterval(networkTimer);
  networkTimer = null;
  if (codeTimer) clearTimeout(codeTimer);
  codeTimer = null;
  const srv = active;
  active = null;
  if (srv) await srv.close();
  pairing?.clearCode();
  pairing?.dropGuests();
  lastError = options.error;
  return options.silent ? buildState() : emitState();
}

/**
 * Integration hook: call when the host's network changes (or let the built-in watcher do it).
 * Stops sharing like a normal stop; with revokeTrusted, also forgets every saved device.
 */
export async function handleWebShareNetworkChange(options: { revokeTrusted?: boolean } = {}): Promise<WebShareState> {
  const wasRunning = Boolean(active);
  await stopWebShare({ silent: true, error: wasRunning ? "Sharing stopped because the network changed." : undefined });
  if (options.revokeTrusted) pairing?.revokeAll();
  return emitState();
}

/** Replace the pairing code (desktop "New code" button). No-op while stopped. */
export function newWebSharePairingCode(): WebShareState {
  if (active && pairing) pairing.issueCode();
  return buildState();
}

/** Revoke one device; closes its event streams and media immediately. Works while stopped. */
export function revokeWebShareDevice(deviceId: string): WebShareState {
  pairing?.revoke(deviceId);
  return buildState();
}

/** Live per-device activity for the host Sharing dashboard (empty while stopped). */
export function getWebShareDeviceActivity(): WebShareDeviceActivity[] {
  return active ? active.deviceActivity() : [];
}

export function setWebShareStateListener(cb: ((s: WebShareState) => void) | null): void {
  stateCallback = cb;
}
