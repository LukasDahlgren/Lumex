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
import { paceTvStream } from "./tv-stream-rate";
import {
  WEB_SHARE_COOKIE,
  WEB_SHARE_CSRF_HEADER,
  WEB_SHARE_DEFAULT_PORT,
  CONNECT_LINK_PARAM,
  type ConnectResponse,
  type PairResponse,
  type ScreenInviteResponse,
  type WebShareLibrary,
  type WebShareMovieInfo,
  type WebSharePlayerState,
  type WebShareProgressUpdate,
  type WebShareRole,
  type WebShareScreen,
  type WebShareSession,
  type WebShareState,
  type WebShareTransfer,
  type WebShareTransferStatus,
  type WebShareUploadUrlRequest,
  type WebShareUploadUrlResponse,
} from "../shared/web-share-protocol";
import { isRfc1918Ipv4, normalizeClientIp, selectPrivateLanAddress } from "./lan-network";
import { qrSvgFor } from "./qr-code";
import { sharingActivity, type SharingStreamHandle } from "./sharing-activity";
import {
  WebSharePairing,
  type AuthenticatedDevice,
  type WebSharePairingOptions,
  type WebShareTrustStore,
} from "./web-share-pairing";
import {
  HttpError,
  WEB_SHARE_CSP,
  buildCookie,
  clearCookie,
  endQuietly,
  isAllowedHost,
  normalizeCustomDomain,
  normalizeWebShareClientIp,
  parseByteRange,
  parseCookies,
  readJsonBody,
  redirect,
  resolveStaticPath,
  safeRealpath,
  sendJson,
  setSecurityHeaders,
  writeEvent,
} from "./web-share-http";
import type { TrackChoice } from "./movie-playback-settings";
import { describeWebTrack, resolveWebTrack } from "./web-share-track-memory";
import { MOVIE_ID_RE, parseCommand, parsePlayerState, sanitizeLibrary, sanitizeMovieInfo } from "./web-share-sanitize";

export {
  type ByteRange,
  WEB_SHARE_CSP,
  isAllowedClient,
  isAllowedHost,
  isTailnetIpv4,
  normalizeCustomDomain,
  normalizeWebShareClientIp,
  parseByteRange,
  resolveStaticPath,
} from "./web-share-http";

export {
  parseCommand,
  parsePlayerState,
  sanitizeLibrary,
  sanitizeMovieInfo,
} from "./web-share-sanitize";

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

export interface WebShareProgressMeta {
  screenId: string;
  sessionSeq: number;
  status: WebSharePlayerState["status"];
  /** True on pause or end, so the host can flush the resume point to cloud sync immediately. */
  final: boolean;
}

export interface WebShareDependencies {
  /** The approved share. Called per request; only whitelisted WebShareMovie fields reach the browser. */
  library(): Promise<WebShareLibrary>;
  /** Check current share membership and listing playability for one movie. */
  isMoviePlayable?(movieId: string): boolean | Promise<boolean>;
  /**
   * Resolve an opaque movie id to a source. Called on every /media request, so the integrator can
   * recheck that the movie is still shared. Return null when it is not (404).
   */
  openMedia(movieId: string): Promise<WebShareMediaSource | null>;
  /**
   * Optional: the untouched source file in any video container (MKV included) for app clients that
   * decode it natively, such as the Samsung TV app. Served at /s/:token/file/:movieId. Absent = 404.
   */
  openOriginal?(movieId: string): Promise<WebShareMediaSource | null>;
  /** Optional: serves GET /api/poster/:movieId (any paired role). */
  openPoster?(movieId: string): Promise<WebSharePoster | null>;
  /** Optional: serves GET /api/art/:movieId/:kind (backdrop | card-backdrop | logo, any paired role). */
  openArt?(movieId: string, kind: string): Promise<WebSharePoster | null>;
  /** Continue Watching, from the receiver's playback clock. Throttled by the host while playing. */
  onProgress?(
    movieId: string,
    positionSec: number,
    durationSec: number | undefined,
    meta?: WebShareProgressMeta,
  ): void;
  /** Optional: the desktop player's per-movie track memory (WebShareMovieInfo.remembered, POST /api/tracks). */
  readTrackMemory?(movieId: string): { audio?: TrackChoice; subtitle?: TrackChoice } | null;
  /** Resolve false when the movie is not shared. */
  saveTrackMemory?(movieId: string, patch: { audio?: TrackChoice; subtitle?: TrackChoice }): boolean;
  /** Optional: POST /api/favorite. Resolve false when the movie is not shared. Absent = 404. */
  setFavorite?(movieId: string, on: boolean): Promise<boolean>;
  /** Optional: POST /api/watchlist. Resolve false when the movie is not shared. Absent = 404. */
  setWatchlist?(movieId: string, on: boolean): Promise<boolean>;
  /**
   * Optional: POST /api/prefetch. Starts speculative playback prefetch, plus an optional live TS
   * prewarm (`live`, TV app) or browser HLS prewarm (`hls`, page only). Absent = 404.
   */
  prefetch?(
    movieId: string,
    reason: "page" | "hover" | "episode",
    live?: { start?: number; audio?: string; subtitle?: string },
    client?: string,
    hls?: HlsPrewarmParams,
  ): void | boolean | Promise<boolean>;
  /** Optional: POST /api/prefetch { cancel: true }. Cancels speculative prefetch. */
  cancelPrefetch?(movieId?: string, client?: string, reason?: "episode"): void;
  /** Optional: GET /api/transfers + SSE "transfers" events (authorized devices with canUpload only). */
  listTransfers?(): Promise<WebShareTransfer[]>;
  /** Optional: POST /api/transfers/url (authorized devices with canUpload only). */
  uploadUrl?(req: WebShareUploadUrlRequest): string | Promise<string>;
  /** Optional: POST /api/transfers/cancel (authorized devices with canUpload only, host jobs only). */
  cancelTransfer?(jobId: string): Promise<{ ok: boolean; error?: string }>;
}

/** One generated HLS/WebVTT response. web-share.ts only accepts the content types below. */
export interface WebShareStreamResult {
  contentType: string;
  body: Buffer | Readable;
  headers?: Record<string, string>;
  liveMaxMbps?: number;
}

/**
 * `POST /api/prefetch { hls: {...} }`: the master-URL choices the browser player will use on Play,
 * so the host can warm the same HLS variant at the resume point. Every field is optional.
 */
export interface HlsPrewarmParams {
  /** Resume position in seconds (0..86400); the player's hls.js startPosition / currentTime. */
  start?: number;
  /** `?audio=` track id; omitted = the default track. */
  audio?: string;
  /** `?quality=`; omitted = "auto". */
  quality?: "auto" | "original" | "1080p" | "720p";
  /** `?video=`; omitted = "auto". */
  video?: "auto" | "h264";
  /** `?sound=`; omitted = "auto". */
  sound?: "auto" | "flac";
  /** Set by the host from the request (app clients prefer a single AAC rendition), never by the body. */
  preferAac?: boolean;
}

export interface WebShareStreamCall {
  /** Native app playback (AVPlay) prefers a single AAC rendition for HLS. */
  preferAac?: boolean;
  subtitlePage?: number;
  subtitleFormat?: "vtt" | "pgs";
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
  live?(movieId: string, query: URLSearchParams, head: boolean, call: WebShareStreamCall): Promise<WebShareStreamResult | null>;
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
  /**
   * With customDomain: also listen directly on a private LAN IPv4 (same port, same handler) so LAN
   * devices such as the TV app can connect without the TLS proxy. "auto" uses selectPrivateLanAddress()
   * and follows LAN address changes without touching the loopback listener (a function does the same
   * with an injected selector, for tests). Absent = loopback only. Never 0.0.0.0: only an RFC 1918
   * address is accepted.
   */
  lanAddress?: string | "auto" | (() => string | null);
  onState?(state: WebShareState): void;
  now?: () => number;
  heartbeatMs?: number;
  /** Active transfer SSE poll interval while jobs are active and authorized clients are connected (default 1500ms). */
  transfersPollMs?: number;
  /** Poll interval for LAN address changes; false disables. Default 5 s when bindAddress is not injected or the LAN address is followed. */
  watchNetworkMs?: number | false;
  /** Extra pairing options (limits, clock, host id) when the pairing manager is first created. */
  pairingOptions?: Omit<WebSharePairingOptions, "store">;
  /** Inject a pairing manager (tests, or an integrator that owns its lifecycle). */
  pairing?: WebSharePairing;
}

// ---------- Constants ----------

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "OPTIONS"]);

/**
 * App clients (the Samsung TV app) run from their own origin and cannot use the HttpOnly cookie, so
 * they send the device credential as `Authorization: Bearer <credential>`. A bearer credential is
 * never ambient, so those requests skip the cookie-only CSRF checks. A rotated credential comes back
 * in this response header.
 */
export const WEB_SHARE_CREDENTIAL_HEADER = "x-lumex-credential";
const CORS_ALLOWED_HEADERS = "authorization, content-type";
const CORS_MAX_AGE_S = 600;

/** An HLS player that has not fetched a segment for this long is no longer counted as streaming. */
const HLS_ACTIVITY_IDLE_MS = 20_000;
const MAX_URL_LENGTH = 2048;
const MAX_STATIC_FILE_BYTES = 32 * 1024 * 1024;
const MAX_STREAMS_PER_DEVICE = 4;
const MAX_STREAMS_TOTAL = 128;
const DEFAULT_HEARTBEAT_MS = 20_000;
const DEFAULT_TRANSFERS_POLL_MS = 1_500;
const DEFAULT_NETWORK_WATCH_MS = 5_000;
const PROGRESS_INTERVAL_MS = 10_000;
const MAX_UPLOAD_URL_LENGTH = 4096;
const MAX_UPLOAD_FILENAME_LENGTH = 255;
const TRANSFER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const UPLOAD_VIDEO_EXTS = new Set([".mkv", ".webm", ".mp4", ".mov", ".m4v", ".avi", ".wmv", ".ts", ".m2ts"]);
const TRANSFER_STATUSES = new Set<WebShareTransferStatus>(["queued", "running", "paused", "done", "error", "cancelled"]);
const ACTIVE_TRANSFER_STATUSES = new Set<WebShareTransferStatus>(["queued", "running", "paused"]);

const MEDIA_CONTENT_TYPES = new Set(["video/mp4", "video/x-m4v"]);
/** /file/: original sources for app clients with a native decoder. */
const ORIGINAL_CONTENT_TYPES = new Set([
  "video/mp4",
  "video/x-m4v",
  "video/x-matroska",
  "video/webm",
  "video/quicktime",
  "video/mp2t",
  "video/x-msvideo",
]);
const STREAM_CONTENT_TYPES = new Set([
  "video/mpeg",
  "application/vnd.apple.mpegurl",
  "video/mp4",
  "text/vtt; charset=utf-8",
  "application/json; charset=utf-8",
]);

/** Host-generated paths below /hls/:movieId/: one optional directory and a playlist/init/segment file. */
const HLS_SUBPATH_RE = /^(?:[a-z0-9-]{1,16}\/)?[a-z0-9-]{1,16}\.(?:m3u8|mp4|m4s)$/;
const SUBS_PATH_RE = /^\/subs\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,32})\.(vtt|pgs)$/;
/** Media, HLS and subtitle URLs carry a per-stream token as their first path segment: /s/:token/... */
const STREAM_TOKEN_PATH_RE = /^\/s\/([A-Za-z0-9_-]{32})(\/(?:media|file|live|hls|subs)\/.*)$/;
/** Poster and art URLs an app client's <img> can load without a header: /i/:imageToken/(poster|art)/... */
const IMAGE_TOKEN_PATH_RE = /^\/i\/([A-Za-z0-9_-]{32})\/(poster|art)\/(.*)$/;
/** Image token URLs are stable for a device's whole sharing session, so the TV's disk cache can keep them. */
const IMAGE_TOKEN_CACHE_CONTROL = "private, max-age=86400";
/** A stream token nobody has used for this long expires, unless the player page that asked for it is still connected. */
export const STREAM_TOKEN_IDLE_MS = 10 * 60_000;
/** Hard cap on a stream token's life, connected or not. */
export const STREAM_TOKEN_MAX_AGE_MS = 12 * 60 * 60_000;
const MAX_STREAM_TOKENS_PER_DEVICE = 8;

const POSTER_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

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

const PAGES: Record<string, { file: string; role?: WebShareRole; sameOriginFrame?: boolean }> = {
  "/": { file: "app.html" },
  "/player": { file: "player.html", role: "player", sameOriginFrame: true },
  "/remote": { file: "remote.html", role: "remote" },
};

// ---------- Pure helpers (exported for tests) ----------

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
  /**
   * Issued to a bearer (app) client. Its player (e.g. the TV's native AVPlay) fetches media without
   * the credential, so the token alone names the device. It is still bound to that device, movie
   * and sharing session, and dies when the device is revoked.
   */
  standalone?: boolean;
}

interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  ip: string;
  secure: boolean;
  pathname: string;
  search: URLSearchParams;
  credential?: string;
  /** The credential came from an Authorization header (app client), not the cookie. */
  bearer?: boolean;
  /** Per-stream token from an /s/:token/... URL (media, HLS and subtitle requests only). */
  streamToken?: string;
  device: AuthenticatedDevice | null;
}

function listenOn(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server.listening) {
      server.closeAllConnections?.();
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

class WebShareServer {
  readonly server: http.Server;
  readonly customDomain?: string;
  port = 0;
  /** Extra direct-LAN listener (customDomain mode only). Shares every map below with `server`. */
  private lanServer: http.Server | null = null;
  lanAddress: string | null = null;
  private readonly pagesRoot: string;
  private readonly sse = new Map<string, Set<SseClient>>();
  private readonly mediaStreams = new Map<string, Set<Readable>>();
  private readonly latestState = new Map<string, WebSharePlayerState>();
  private readonly servedMovies = new Map<string, Set<string>>();
  private readonly progressMark = new Map<string, { movieId: string; sessionSeq: number; at: number; status: string; positionSec: number }>();
  /** Last movie-info answer per device: how its current movie is delivered (for the host dashboard). */
  private readonly playbackInfo = new Map<string, { movieId: string; playback: WebShareMovieInfo["playback"] }>();
  /**
   * HLS arrives as many short segment requests; keep one dashboard stream per device open while
   * segments keep coming so it does not flicker between requests.
   */
  private readonly hlsActivity = new Map<string, { movieId: string; handle: SharingStreamHandle; timer: NodeJS.Timeout | null }>();
  /** Per-stream tokens issued in this sharing session; they die with the server. */
  private readonly streamTokens = new Map<string, StreamToken>();
  /** Per-device image token (see imageTokenFor), both ways. Memory only: gone when sharing stops. */
  private readonly imageTokens = new Map<string, string>();
  private readonly imageTokenDevices = new Map<string, string>();
  private heartbeat: NodeJS.Timeout | null = null;
  private transfersTimer: NodeJS.Timeout | null = null;
  private transfersInFlight = false;
  private transfersQueued = false;
  private hasActiveTransfers = false;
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
    this.server = this.createHttpServer();
    this.unsubscribe.push(pairing.onRevoke((id) => this.onDeviceRevoked(id)));
  }

  private createHttpServer(): http.Server {
    const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
      void this.handle(req, res);
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    server.maxHeadersCount = 64;
    server.maxConnections = 256;
    return server;
  }

  listen(port: number): Promise<number> {
    return listenOn(this.server, this.bindAddress, port).then((bound) => {
      this.port = bound;
      const interval = this.opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
      this.heartbeat = setInterval(() => this.sendHeartbeat(), interval);
      this.heartbeat.unref?.();
      return bound;
    });
  }

  /**
   * Move the direct-LAN listener to `address` (null closes it). Only the LAN listener and its
   * connections are touched; the loopback listener keeps serving the proxy. Listen failures leave
   * no LAN listener (sharing continues over the custom domain) and are retried by the watcher.
   */
  async setLanAddress(address: string | null): Promise<void> {
    const next = address && isRfc1918Ipv4(address) && address !== this.bindAddress ? address : null;
    if (this.closed || (next === this.lanAddress && (next === null || this.lanServer))) return;
    const old = this.lanServer;
    this.lanServer = null;
    this.lanAddress = null;
    if (old) await closeServer(old);
    if (!next || this.closed || !this.port) return;
    const srv = this.createHttpServer();
    try {
      await listenOn(srv, next, this.port);
    } catch {
      await closeServer(srv);
      return;
    }
    if (this.closed) {
      await closeServer(srv);
      return;
    }
    this.lanServer = srv;
    this.lanAddress = next;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.transfersTimer) clearInterval(this.transfersTimer);
    this.transfersTimer = null;
    this.hasActiveTransfers = false;
    this.transfersQueued = false;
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
    this.imageTokens.clear();
    this.imageTokenDevices.clear();
    sharingActivity.clearSource("web");
    const lan = this.lanServer;
    this.lanServer = null;
    this.lanAddress = null;
    await Promise.all([closeServer(this.server), lan ? closeServer(lan) : Promise.resolve()]);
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
      const rawIp = normalizeWebShareClientIp(req.socket.remoteAddress);
      if (!rawIp) {
        res.shouldKeepAlive = false;
        return sendJson(res, 403, { error: "forbidden" });
      }
      let ip = rawIp;
      let secure = false;
      // Proxy headers count only when the peer is loopback AND the socket arrived on the loopback
      // listener; direct LAN connections can never claim another IP or HTTPS.
      if (
        this.opts.trustLoopbackProxy
        && rawIp === "127.0.0.1"
        && normalizeClientIp(req.socket.localAddress) === "127.0.0.1"
      ) {
        const xff = req.headers["x-forwarded-for"];
        const xffStr = Array.isArray(xff) ? xff[xff.length - 1] : xff;
        if (typeof xffStr === "string" && xffStr.trim()) {
          const parts = xffStr.split(",").map((s) => s.trim()).filter(Boolean);
          const forwardedIp = parts.length ? normalizeWebShareClientIp(parts[parts.length - 1]) : null;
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
      const hostAddresses = this.lanAddress ? [this.bindAddress, this.lanAddress] : this.bindAddress;
      if (!isAllowedHost(req.headers.host, hostAddresses, this.port, this.customDomain)) {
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
      let bearer = false;
      if (credential === undefined) {
        const auth = req.headers.authorization;
        const m = typeof auth === "string" ? /^Bearer ([A-Za-z0-9._-]{1,256})$/.exec(auth.trim()) : null;
        if (m) {
          credential = m[1];
          bearer = true;
        }
      }
      if (this.applyCors(req, res, pathname, secure)) {
        if (method === "OPTIONS") return this.answerPreflight(res);
      } else if (method === "OPTIONS") {
        res.setHeader("Allow", "GET, HEAD, POST");
        return sendJson(res, 405, { error: "method_not_allowed" });
      }
      let rotated: string | undefined;
      const device = credential
        ? this.pairing.authenticate(credential, ip, (next) => { rotated = next; })
        : null;
      if (device && rotated) {
        // The device's secret was replaced for this sharing session; the client stores the new one.
        if (bearer) res.setHeader(WEB_SHARE_CREDENTIAL_HEADER, rotated);
        else res.setHeader("Set-Cookie", buildCookie(rotated, device.guest, secure));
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
        ...(bearer ? { bearer: true } : {}),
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

  // ----- CORS for app clients -----

  /**
   * Cross-origin API calls come only from app clients (the TV app's own origin, often "null"). They
   * may read responses, but never with cookies (no Allow-Credentials), so a web page elsewhere gains
   * nothing it could not do without a browser. Returns true when the request is such a call.
   */
  private applyCors(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, secure: boolean): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !origin || origin.length > 255) return false;
    if (!pathname.startsWith("/api/") && !/^\/(?:media|file|live|hls|subs|i)\//.test(pathname)) return false;
    const sameOrigin = `${secure ? "https" : "http"}://${String(req.headers.host).toLowerCase()}`;
    if (origin === sameOrigin) return false;
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Expose-Headers", `${WEB_SHARE_CREDENTIAL_HEADER}, X-Lumex-Start-Sec`);
    res.setHeader("Vary", "Origin");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    return true;
  }

  private answerPreflight(res: http.ServerResponse): void {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST");
    res.setHeader("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS);
    res.setHeader("Access-Control-Max-Age", String(CORS_MAX_AGE_S));
    res.setHeader("Content-Length", 0);
    res.end();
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
    if (pathname.startsWith("/file/")) {
      return this.serveMedia(ctx, pathname.slice("/file/".length), head, true);
    }
    if (pathname.startsWith("/live/")) return this.serveStream(ctx);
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
    if (pathname.startsWith("/i/")) return this.serveTokenImage(ctx);
    switch (pathname) {
      case "/api/session":
        return this.sendSession(ctx);
      case "/api/library": {
        this.requireDevice(ctx);
        const lib = sanitizeLibrary(await this.opts.library());
        return sendJson(res, 200, lib);
      }
      case "/api/stream-rate": {
        const device = this.requireDevice(ctx, "player");
        const client = sharingActivity.snapshot().find(c => c.source === "web" && c.key === device.deviceId);
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, { bitsPerSecond: client?.bitsPerSecond ?? 0 });
      }
      case "/api/screens":
        this.requireDevice(ctx);
        return sendJson(res, 200, this.screens());
      case "/api/transfers":
        return this.handleGetTransfers(ctx);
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

  private requireUploadDevice(ctx: RequestContext): AuthenticatedDevice {
    const device = this.requireDevice(ctx);
    if (device.guest || !device.canUpload) throw new HttpError(403, { error: "forbidden" });
    return device;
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
        canUpload: ctx.device.canUpload === true && !ctx.device.guest,
        ...this.imageTokenField(ctx.device.deviceId),
      };
    } else {
      if (ctx.credential !== undefined && !ctx.bearer) ctx.res.setHeader("Set-Cookie", clearCookie(ctx.secure));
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

  /**
   * The device's image token, minted on first use and reused afterwards so the URLs it signs (and the
   * TV's HTTP cache entries for them) stay stable for the whole sharing session.
   */
  private imageTokenFor(deviceId: string): string | null {
    if (this.closed || !this.pairing.getDevice(deviceId)) return null;
    let token = this.imageTokens.get(deviceId);
    if (!token) {
      token = crypto.randomBytes(24).toString("base64url");
      this.imageTokens.set(deviceId, token);
      this.imageTokenDevices.set(token, deviceId);
    }
    return token;
  }

  private imageTokenField(deviceId: string): { imageToken?: string } {
    const imageToken = this.imageTokenFor(deviceId);
    return imageToken ? { imageToken } : {};
  }

  private dropImageToken(deviceId: string): void {
    const token = this.imageTokens.get(deviceId);
    if (token) this.imageTokenDevices.delete(token);
    this.imageTokens.delete(deviceId);
  }

  /**
   * GET /i/:imageToken/poster/:movieId and /i/:imageToken/art/:movieId/:kind. An <img> sends no
   * Authorization header, so the token in the path names the device; it is rechecked against pairing
   * on every request and dies with the device or the sharing session.
   */
  private async serveTokenImage(ctx: RequestContext): Promise<void> {
    const m = IMAGE_TOKEN_PATH_RE.exec(ctx.pathname);
    if (!m) return sendJson(ctx.res, 404, { error: "not_found" });
    const deviceId = this.imageTokenDevices.get(m[1]);
    const entry = deviceId && !this.closed ? this.pairing.getDevice(deviceId) : null;
    if (!entry) {
      if (deviceId) this.dropImageToken(deviceId);
      throw new HttpError(401, { error: "unpaired" });
    }
    // The TV app's <img> loads it from the app's own origin; the secret token in the URL is the guard.
    ctx.res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    const imageCtx: RequestContext = {
      ...ctx,
      device: {
        deviceId: entry.deviceId,
        name: entry.name,
        role: entry.role,
        guest: entry.guest,
        canUpload: false,
      },
    };
    if (m[2] === "poster") return this.servePoster(imageCtx, m[3], IMAGE_TOKEN_CACHE_CONTROL);
    return this.serveArt(imageCtx, m[3], IMAGE_TOKEN_CACHE_CONTROL);
  }

  private async servePoster(ctx: RequestContext, movieId: string, cacheControl = "private, max-age=3600"): Promise<void> {
    this.requireDevice(ctx);
    if (!MOVIE_ID_RE.test(movieId) || !this.opts.openPoster) return sendJson(ctx.res, 404, { error: "not_found" });
    const poster = await this.opts.openPoster(movieId);
    if (!poster || !POSTER_CONTENT_TYPES.has(poster.contentType) || !Buffer.isBuffer(poster.data)) {
      return sendJson(ctx.res, 404, { error: "not_found" });
    }
    ctx.res.statusCode = 200;
    ctx.res.setHeader("Content-Type", poster.contentType);
    ctx.res.setHeader("Content-Length", poster.data.length);
    ctx.res.setHeader("Cache-Control", cacheControl);
    ctx.res.end(poster.data);
  }

  private async serveArt(ctx: RequestContext, rest: string, cacheControl = "private, max-age=3600"): Promise<void> {
    this.requireDevice(ctx);
    const slash = rest.indexOf("/");
    const movieId = slash > 0 ? rest.slice(0, slash) : "";
    const kind = slash > 0 ? rest.slice(slash + 1) : "";
    if (
      !MOVIE_ID_RE.test(movieId) ||
      !/^(?:backdrop(?:-[1-4])?|card-backdrop|logo)$/.test(kind) ||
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
    ctx.res.setHeader("Cache-Control", cacheControl);
    ctx.res.end(art.data);
  }

  private async serveMedia(ctx: RequestContext, movieId: string, head: boolean, original = false): Promise<void> {
    const device = this.streamDevice(ctx);
    const { res, req } = ctx;
    if (!MOVIE_ID_RE.test(movieId)) return sendJson(res, 404, { error: "not_found" });
    this.requireStreamToken(ctx, device, movieId);
    // Access is rechecked on every request: the integrator decides whether the movie is still shared.
    const open = original ? this.opts.openOriginal : this.opts.openMedia;
    if (!open) return sendJson(res, 404, { error: "not_found" });
    const source = await open.call(this.opts, movieId);
    if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    if (!source) return sendJson(res, 404, { error: "not_found" });
    const contentType = String(source.contentType || "").toLowerCase();
    if (!(original ? ORIGINAL_CONTENT_TYPES : MEDIA_CONTENT_TYPES).has(contentType)) {
      return sendJson(res, 415, { error: "unsupported_media" });
    }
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

  private startPlaybackActivity(ctx: RequestContext, deviceId: string, movieId: string): SharingStreamHandle {
    const mode = this.playbackInfo.get(deviceId);
    const delivery = mode?.movieId === movieId && mode.playback.mode === "transcoded"
      ? "transcode"
      : mode?.movieId === movieId && mode.playback.mode === "original" ? "direct" : "remux";
    return sharingActivity.startStream({ source: "web", clientKey: deviceId, ip: ctx.ip, movieId, delivery });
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
      const handle = this.startPlaybackActivity(ctx, deviceId, movieId);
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

  private async isMoviePlayable(movieId: string): Promise<boolean> {
    if (this.opts.isMoviePlayable) return (await this.opts.isMoviePlayable(movieId)) === true;
    const library = sanitizeLibrary(await this.opts.library());
    return library.movies.find((movie) => movie.id === movieId)?.playable === true;
  }

  /**
   * GET /api/stream/:movieId (player role): a short-lived token for this device and movie. Media,
   * HLS and subtitle URLs carry it as /s/:token/..., so a copied URL works only for the device that
   * asked, only for that movie, and only during this sharing session.
   */
  private async issueStreamToken(ctx: RequestContext, movieId: string): Promise<void> {
    const device = this.requireDevice(ctx, "player");
    if (!MOVIE_ID_RE.test(movieId)) return sendJson(ctx.res, 404, { error: "not_found" });
    if (!(await this.isMoviePlayable(movieId))) return sendJson(ctx.res, 404, { error: "not_found" });
    if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    this.pruneStreamTokens();
    const mine = [...this.streamTokens].filter(([, t]) => t.deviceId === device.deviceId);
    mine.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    while (mine.length >= MAX_STREAM_TOKENS_PER_DEVICE) this.streamTokens.delete(mine.shift()![0]);
    const token = crypto.randomBytes(24).toString("base64url");
    const now = this.now();
    this.streamTokens.set(token, {
      deviceId: device.deviceId,
      movieId,
      issuedAt: now,
      lastUsedAt: now,
      ...(ctx.bearer ? { standalone: true } : {}),
    });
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

  /**
   * The player device behind a media, HLS or subtitle request: the authenticated device, or for a
   * request with no credential at all, the device a standalone (app client) stream token was issued to.
   */
  private streamDevice(ctx: RequestContext): AuthenticatedDevice {
    if (ctx.device || ctx.credential !== undefined) return this.requireDevice(ctx, "player");
    const t = ctx.streamToken ? this.streamTokens.get(ctx.streamToken) : undefined;
    const entry = t?.standalone ? this.pairing.getDevice(t.deviceId) : null;
    if (!entry) throw new HttpError(401, { error: "unpaired" });
    if (entry.role !== "player") throw new HttpError(403, { error: "forbidden" });
    // The app's own <video> loads it from the app's origin; the secret token in the URL is the guard.
    ctx.res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    return { deviceId: entry.deviceId, name: entry.name, role: entry.role, guest: entry.guest, canUpload: false };
  }

  /** Throws 403 unless the request carries a live stream token issued to this device for this movie. */
  private requireStreamToken(ctx: RequestContext, device: AuthenticatedDevice, movieId: string): StreamToken {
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
    return t;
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
      info = await this.opts.streaming.movieInfo(movieId, { signal: this.requestSignal(ctx), client: device.deviceId, preferAac: ctx.bearer });
    } catch (err) {
      return this.streamFailure(ctx, err);
    }
    if (this.closed || !this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    const clean = info && sanitizeMovieInfo(info, movieId);
    if (!clean) return sendJson(ctx.res, 404, { error: "not_found" });
    const memory = this.opts.readTrackMemory?.(movieId);
    if (memory) {
      const audioTrackId = resolveWebTrack(clean.audioTracks, "audio", memory.audio);
      const subtitleTrackId = resolveWebTrack(clean.subtitleTracks, "sub", memory.subtitle);
      const remembered: NonNullable<WebShareMovieInfo["remembered"]> = {};
      if (typeof audioTrackId === "string") remembered.audioTrackId = audioTrackId;
      if (subtitleTrackId !== undefined) remembered.subtitleTrackId = subtitleTrackId;
      if (Object.keys(remembered).length) clean.remembered = remembered;
    }
    this.playbackInfo.set(device.deviceId, { movieId, playback: clean.playback });
    return sendJson(ctx.res, 200, clean);
  }

  private async serveStream(ctx: RequestContext): Promise<void> {
    const device = this.streamDevice(ctx);
    const { res, pathname } = ctx;
    const streaming = this.opts.streaming;
    let movieId: string;
    let run: (call: WebShareStreamCall) => Promise<WebShareStreamResult | null>;
    const live = pathname.startsWith("/live/");
    if (live) {
      movieId = pathname.slice("/live/".length, -3);
      if (!pathname.endsWith(".ts") || !MOVIE_ID_RE.test(movieId) || !streaming?.live) return sendJson(res, 404, { error: "not_found" });
      run = (call) => streaming.live!(movieId, ctx.search, ctx.req.method === "HEAD", call);
    } else if (pathname.startsWith("/hls/")) {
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
      const subtitleFormat = m[3] as "vtt" | "pgs";
      const page = ctx.search.get("page");
      if (page !== null && !/^\d{1,4}$/.test(page)) return sendJson(res, 400, { error: "bad_request" });
      if (subtitleFormat === "pgs" && page === null) return sendJson(res, 400, { error: "bad_request" });
      run = (call) => streaming.subtitle(movieId, trackId, {
        ...call,
        subtitleFormat,
        ...(page === null ? {} : { subtitlePage: Number(page) }),
      });
    }
    const token = this.requireStreamToken(ctx, device, movieId);
    if (live && !token.standalone) throw new HttpError(403, { error: "forbidden" });
    const signal = this.requestSignal(ctx);
    let result: WebShareStreamResult | null;
    try {
      // The streaming side rechecks that the movie is still shared on every call.
      result = await run({ signal, client: device.deviceId, preferAac: token.standalone });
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
    if (live) {
      res.setHeader("Accept-Ranges", "none");
      if (result.headers) {
        for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);
      }
      if (ctx.req.method === "HEAD") return void res.end();
    }
    // A live TS response can last the whole movie. Only HLS uses an idle timer between requests.
    const liveActivity = live ? this.startPlaybackActivity(ctx, device.deviceId, movieId) : null;
    if (liveActivity) res.once("close", () => liveActivity.end());
    const countBytes = liveActivity?.addBytes ??
      (pathname.startsWith("/hls/") ? this.hlsBytes(ctx, device.deviceId, movieId) : null);
    if (Buffer.isBuffer(result.body)) {
      res.setHeader("Content-Length", result.body.length);
      countBytes?.(result.body.length);
      return void res.end(result.body);
    }
    const stream = result.body;
    const limit = live ? result.liveMaxMbps : undefined;
    const paced = limit !== undefined && Number.isFinite(limit) && limit > 0;
    if (!paced && countBytes) stream.on("data", (chunk: Buffer) => countBytes(chunk.length));
    let set = this.mediaStreams.get(device.deviceId);
    if (!set) this.mediaStreams.set(device.deviceId, (set = new Set()));
    set.add(stream);
    res.on("close", () => {
      stream.destroy();
      set!.delete(stream);
    });
    if (paced) {
      await pipeline(stream, async function* (source: Readable) {
        for await (const part of paceTvStream(source, limit, signal)) {
          countBytes?.(part.length);
          yield part;
        }
      }, res).catch(() => undefined);
    } else {
      await pipeline(stream, res).catch(() => undefined);
    }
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
      this.syncTransfersTimer();
    });

    if (client.role === "player" && !wasOnline.has(client.deviceId)) {
      this.broadcastScreens();
    } else {
      writeEvent(res, "screens", this.screens());
    }
    if (client.role === "remote") {
      for (const st of this.latestState.values()) writeEvent(res, "state", st);
    }
    if (this.opts.listTransfers && this.canDeviceUpload(client.deviceId)) {
      void this.pushTransfersToClient(client);
    }
  }

  private canDeviceUpload(deviceId: string): boolean {
    const dev = this.pairing.getDevice(deviceId);
    return Boolean(dev && !dev.guest && dev.canUpload === true);
  }

  private authorizedTransferClients(): SseClient[] {
    const out: SseClient[] = [];
    for (const [deviceId, set] of this.sse) {
      if (!this.canDeviceUpload(deviceId)) continue;
      for (const c of set) out.push(c);
    }
    return out;
  }

  private syncTransfersTimer(): void {
    const shouldPoll = Boolean(
      !this.closed &&
      this.opts.listTransfers &&
      this.hasActiveTransfers &&
      this.authorizedTransferClients().length > 0,
    );
    if (shouldPoll && !this.transfersTimer) {
      const interval = Math.max(20, this.opts.transfersPollMs ?? DEFAULT_TRANSFERS_POLL_MS);
      this.transfersTimer = setInterval(() => {
        void this.broadcastTransfers();
      }, interval);
      this.transfersTimer.unref?.();
    } else if (!shouldPoll && this.transfersTimer) {
      clearInterval(this.transfersTimer);
      this.transfersTimer = null;
    }
  }

  private async pushTransfersToClient(client: SseClient): Promise<void> {
    if (this.closed || !this.opts.listTransfers || !this.canDeviceUpload(client.deviceId)) return;
    try {
      const list = sanitizeTransfers(await this.opts.listTransfers());
      if (this.closed || client.res.writableEnded || !this.canDeviceUpload(client.deviceId)) return;
      writeEvent(client.res, "transfers", list);
      this.hasActiveTransfers = list.some((t) => ACTIVE_TRANSFER_STATUSES.has(t.status));
      this.syncTransfersTimer();
    } catch {
      // Best-effort snapshot; next poll or change event retries.
    }
  }

  async broadcastTransfers(): Promise<void> {
    if (this.closed || !this.opts.listTransfers) return;
    if (this.transfersInFlight) {
      this.transfersQueued = true;
      return;
    }
    const clients = this.authorizedTransferClients();
    if (!clients.length) {
      this.hasActiveTransfers = false;
      this.syncTransfersTimer();
      return;
    }
    this.transfersInFlight = true;
    try {
      const list = sanitizeTransfers(await this.opts.listTransfers());
      if (this.closed) return;
      this.hasActiveTransfers = list.some((t) => ACTIVE_TRANSFER_STATUSES.has(t.status));
      for (const c of this.authorizedTransferClients()) {
        writeEvent(c.res, "transfers", list);
      }
      this.syncTransfersTimer();
    } catch {
      // Best-effort push.
    } finally {
      this.transfersInFlight = false;
      if (this.transfersQueued && !this.closed) {
        this.transfersQueued = false;
        void this.broadcastTransfers();
      }
    }
  }

  broadcastLibrary(): void {
    if (this.closed) return;
    for (const set of this.sse.values()) {
      for (const c of set) writeEvent(c.res, "library", {});
    }
  }

  onDeviceUploadChanged(deviceId: string): void {
    if (this.closed) return;
    if (this.canDeviceUpload(deviceId)) {
      const clients = this.sse.get(deviceId);
      if (clients && this.opts.listTransfers) {
        for (const c of clients) void this.pushTransfersToClient(c);
      }
    }
    this.syncTransfersTimer();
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
    this.dropImageToken(deviceId);
    this.syncTransfersTimer();
    if (!this.closed) this.broadcastScreens();
  }

  // ----- POST -----

  private async handlePost(ctx: RequestContext): Promise<void> {
    const { req, res, pathname } = ctx;
    const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return sendJson(res, 415, { error: "unsupported_media_type" });
    // App clients send the credential as a header (never ambient), or pair asking for it in the body
    // instead of a cookie; neither can be forged into a browser's cookie session, so they skip the
    // cross-site checks below.
    const appClient = ctx.bearer === true;
    // Cross-site defence in depth (SameSite=Strict + custom header already force a failed preflight).
    const origin = req.headers.origin;
    const expectedOrigin = `${ctx.secure ? "https" : "http"}://${String(req.headers.host).toLowerCase()}`;
    if (!appClient && origin !== undefined && origin !== expectedOrigin) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (!appClient && fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const csrfHeader = req.headers[WEB_SHARE_CSRF_HEADER];
    const csrf = typeof csrfHeader === "string" ? csrfHeader : undefined;

    if (pathname === "/api/pair") {
      // Pre-session: no CSRF token exists yet. For browsers, the required application/json
      // Content-Type forces a CORS preflight that a cross-origin page cannot pass the Origin check
      // above with. An unpaired app client sends "Authorization: Bearer new" and gets its credential
      // in the body instead of a cookie.
      const body = await readJsonBody(req);
      return this.handlePair(ctx, body, appClient);
    }
    if (pathname === "/api/connect") {
      // Also pre-session (the phone may not be paired yet). The invite token is the secret, and the
      // same Content-Type, Origin and Sec-Fetch-Site checks as /api/pair apply.
      if (appClient) return sendJson(res, 403, { error: "forbidden" });
      const body = await readJsonBody(req);
      return this.handleConnect(ctx, body);
    }
    if (![
      "/api/unpair",
      "/api/command",
      "/api/state",
      "/api/favorite",
      "/api/watchlist",
      "/api/invite",
      "/api/tracks",
      "/api/prefetch",
      "/api/transfers/url",
      "/api/transfers/cancel",
    ].includes(pathname)) {
      return sendJson(res, 404, { error: "not_found" });
    }
    const device = this.requireDevice(ctx);
    if (!ctx.bearer && !this.pairing.verifyCsrf(ctx.credential, csrf)) return sendJson(res, 403, { error: "forbidden" });
    const body = await readJsonBody(req);
    switch (pathname) {
      case "/api/unpair":
        this.pairing.revoke(device.deviceId);
        if (!ctx.bearer) res.setHeader("Set-Cookie", clearCookie(ctx.secure));
        return sendJson(res, 200, { ok: true });
      case "/api/command":
        return this.handleCommand(ctx, device, body);
      case "/api/favorite":
      case "/api/watchlist":
        return this.handleListToggle(ctx, device, body);
      case "/api/invite":
        return this.handleInvite(ctx, device, body);
      case "/api/tracks":
        return this.handleTracks(ctx, device, body);
      case "/api/prefetch":
        return this.handlePrefetch(ctx, device, body);
      case "/api/transfers/url":
        return this.handleUploadUrl(ctx, body);
      case "/api/transfers/cancel":
        return this.handleCancelTransfer(ctx, body);
      default:
        return this.handleState(ctx, device, body);
    }
  }

  private async handleGetTransfers(ctx: RequestContext): Promise<void> {
    this.requireUploadDevice(ctx);
    if (!this.opts.listTransfers) return sendJson(ctx.res, 404, { error: "not_found" });
    const transfers = sanitizeTransfers(await this.opts.listTransfers());
    ctx.res.setHeader("Cache-Control", "no-store");
    return sendJson(ctx.res, 200, { transfers });
  }

  private async handleUploadUrl(ctx: RequestContext, body: unknown): Promise<void> {
    this.requireUploadDevice(ctx);
    if (!this.opts.uploadUrl) return sendJson(ctx.res, 404, { error: "not_found" });
    const parsed = parseUploadUrlRequest(body);
    if (!parsed.ok) {
      const out: WebShareUploadUrlResponse = { ok: false, error: parsed.error };
      return sendJson(ctx.res, 400, out);
    }
    try {
      const jobId = await this.opts.uploadUrl(parsed.req);
      if (typeof jobId !== "string" || !TRANSFER_ID_RE.test(jobId)) {
        return sendJson(ctx.res, 500, { ok: false, error: "upload_failed" });
      }
      void this.broadcastTransfers();
      const out: WebShareUploadUrlResponse = { ok: true, jobId };
      return sendJson(ctx.res, 200, out);
    } catch (err) {
      if (err instanceof HttpError) return sendJson(ctx.res, err.status, err.body);
      return sendJson(ctx.res, 400, { ok: false, error: "upload_failed" });
    }
  }

  private async handleCancelTransfer(ctx: RequestContext, body: unknown): Promise<void> {
    this.requireUploadDevice(ctx);
    if (!this.opts.cancelTransfer) return sendJson(ctx.res, 404, { error: "not_found" });
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
    const jobId = typeof b?.jobId === "string" ? b.jobId.trim() : "";
    if (!jobId || !TRANSFER_ID_RE.test(jobId)) {
      return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    }
    const result = await this.opts.cancelTransfer(jobId);
    if (!result?.ok) {
      const errCode = typeof result?.error === "string" ? result.error : "cancel_failed";
      const status = errCode === "forbidden" ? 403 : errCode === "not_found" ? 404 : 400;
      const safeError = errCode === "forbidden" || errCode === "not_found"
        ? errCode
        : stripSecretsFromTransferText(errCode, 160) || "cancel_failed";
      return sendJson(ctx.res, status, { ok: false, error: safeError });
    }
    void this.broadcastTransfers();
    return sendJson(ctx.res, 200, { ok: true });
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

  /** A player picked an audio or subtitle track: remember it for this movie on every Lumex player. */
  private async handleTracks(ctx: RequestContext, device: AuthenticatedDevice, body: unknown): Promise<void> {
    const save = this.opts.saveTrackMemory;
    if (!save || !this.opts.streaming) return sendJson(ctx.res, 404, { error: "not_found" });
    if (device.role !== "player") return sendJson(ctx.res, 403, { error: "forbidden" });
    if (device.guest) return sendJson(ctx.res, 403, { ok: false, error: "guest" });
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const idOk = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(v);
    if (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId)) return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    if (b.audioTrackId !== undefined && !idOk(b.audioTrackId)) return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    if (b.subtitleTrackId !== undefined && b.subtitleTrackId !== null && !idOk(b.subtitleTrackId)) {
      return sendJson(ctx.res, 400, { ok: false, error: "bad_request" });
    }
    let info: WebShareMovieInfo | null;
    try {
      info = await this.opts.streaming.movieInfo(b.movieId, { signal: this.requestSignal(ctx), client: device.deviceId });
    } catch (err) {
      return this.streamFailure(ctx, err);
    }
    const clean = info && sanitizeMovieInfo(info, b.movieId);
    if (!clean) return sendJson(ctx.res, 404, { ok: false, error: "not_found" });
    const patch: { audio?: TrackChoice; subtitle?: TrackChoice } = {};
    if (typeof b.audioTrackId === "string") {
      const audio = describeWebTrack(clean.audioTracks, "audio", b.audioTrackId);
      if (audio) patch.audio = audio;
    }
    if (b.subtitleTrackId !== undefined) {
      const subtitle = describeWebTrack(clean.subtitleTracks, "sub", b.subtitleTrackId as string | null);
      if (subtitle) patch.subtitle = subtitle;
    }
    if (Object.keys(patch).length && !save.call(this.opts, b.movieId, patch)) {
      return sendJson(ctx.res, 404, { ok: false, error: "not_found" });
    }
    return sendJson(ctx.res, 200, { ok: true });
  }

  private handlePair(ctx: RequestContext, body: unknown, appClient = false): void {
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const result = this.pairing.pair(
      { code: b.code, role: b.role, deviceName: b.deviceName, guest: b.guest },
      ctx.ip,
      // An app client re-pairing replaces its own old entry, as a browser's cookie does.
      ctx.device ? ctx.credential : appClient ? undefined : ctx.credential,
    );
    if (!result.ok) {
      const status = result.error === "rate_limited" ? 429 : result.error === "bad_request" ? 400 : 403;
      if (result.error === "rate_limited") ctx.res.setHeader("Retry-After", "60");
      const out: PairResponse = { ok: false, error: result.error };
      return sendJson(ctx.res, status, out);
    }
    if (!appClient) ctx.res.setHeader("Set-Cookie", buildCookie(result.credential, result.device.guest, ctx.secure));
    const out: PairResponse = {
      ok: true,
      ...(appClient ? { credential: result.credential } : {}),
      session: {
        paired: true,
        role: result.device.role,
        deviceId: result.device.deviceId,
        deviceName: result.device.name,
        csrfToken: this.pairing.csrfTokenFor(result.credential) ?? undefined,
        hostName: this.opts.hostName || "Lumex",
        ...(result.device.guest ? { guest: true } : {}),
        canUpload: result.device.canUpload === true && !result.device.guest,
        ...this.imageTokenField(result.device.deviceId),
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
        canUpload: result.device.canUpload === true && !result.device.guest,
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
      if (!(await this.isMoviePlayable(cmd.movieId))) return sendJson(ctx.res, 404, { ok: false, error: "not_found" });
      if (!this.pairing.getDevice(device.deviceId)) throw new HttpError(401, { error: "unpaired" });
    }
    const targets = this.sse.get(cmd.screenId);
    const players = targets ? Array.from(targets).filter((c) => c.role === "player") : [];
    if (!players.length) return sendJson(ctx.res, 409, { ok: false, error: "offline" });
    for (const c of players) writeEvent(c.res, "command", cmd);
    sendJson(ctx.res, 200, { ok: true });
  }

  private async handlePrefetch(ctx: RequestContext, device: AuthenticatedDevice, body: unknown): Promise<void> {
    if (!this.opts.prefetch && !this.opts.cancelPrefetch) return sendJson(ctx.res, 404, { error: "not_found" });
    if (device.role !== "player") return sendJson(ctx.res, 403, { error: "forbidden" });
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    if (b.cancel === true) {
      if (b.movieId !== undefined && (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId))) {
        return sendJson(ctx.res, 400, { error: "invalid_request" });
      }
      if (b.reason === "episode") {
        if (typeof b.movieId !== "string") return sendJson(ctx.res, 400, { error: "invalid_request" });
        this.opts.cancelPrefetch?.(b.movieId, device.deviceId, "episode");
      } else {
        this.opts.cancelPrefetch?.(typeof b.movieId === "string" ? b.movieId : undefined, device.deviceId);
      }
      return sendJson(ctx.res, 200, { ok: true });
    }
    if (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId)) {
      return sendJson(ctx.res, 400, { error: "invalid_request" });
    }
    const reason = b.reason === undefined ? "page" : b.reason;
    if (reason !== "page" && reason !== "hover" && reason !== "episode") {
      return sendJson(ctx.res, 400, { error: "invalid_request" });
    }
    if (reason === "episode" && (b.live !== undefined || b.hls !== undefined)) {
      return sendJson(ctx.res, 400, { error: "invalid_request" });
    }
    let live: { start?: number; audio?: string; subtitle?: string } | undefined;
    if (b.live !== undefined) {
      if (!b.live || typeof b.live !== "object" || Array.isArray(b.live)) {
        return sendJson(ctx.res, 400, { error: "invalid_request" });
      }
      const l = b.live as Record<string, unknown>;
      const idOk = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(v);
      if (l.start !== undefined && (typeof l.start !== "number" || !Number.isFinite(l.start) || l.start < 0 || l.start > 86400)) {
        return sendJson(ctx.res, 400, { error: "invalid_request" });
      }
      if (l.audio !== undefined && l.audio !== null && !idOk(l.audio)) {
        return sendJson(ctx.res, 400, { error: "invalid_request" });
      }
      if (l.subtitle !== undefined && l.subtitle !== null && !idOk(l.subtitle)) {
        return sendJson(ctx.res, 400, { error: "invalid_request" });
      }
      live = {
        ...(typeof l.start === "number" ? { start: l.start } : {}),
        ...(typeof l.audio === "string" ? { audio: l.audio } : {}),
        ...(typeof l.subtitle === "string" ? { subtitle: l.subtitle } : {}),
      };
    }
    let hls: HlsPrewarmParams | undefined;
    if (b.hls !== undefined) {
      const parsed = parseHlsPrewarm(b.hls);
      if (!parsed) return sendJson(ctx.res, 400, { error: "invalid_request" });
      hls = { ...parsed, ...(ctx.bearer || (b.hls as Record<string, unknown>).aacOnly === true ? { preferAac: true } : {}) };
    }
    const started = this.opts.prefetch?.(b.movieId, reason, live, device.deviceId, hls);
    if (reason === "episode") {
      const ready = (await started) === true;
      return sendJson(ctx.res, 200, { ok: true, ready });
    }
    return sendJson(ctx.res, 200, { ok: true });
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

  broadcastProgress(update: WebShareProgressUpdate): void {
    if (this.closed) return;
    this.broadcastToRole("player", "progress", update);
  }

  private maybeReportProgress(screenId: string, state: WebSharePlayerState): void {
    const onProgress = this.opts.onProgress;
    if (!onProgress || !state.movieId) return;
    if (!this.servedMovies.get(screenId)?.has(state.movieId)) return; // only movies actually streamed to it
    if (!["playing", "paused", "ended"].includes(state.status)) return;
    if (state.status !== "ended" && state.positionSec <= 0) return;
    const mark = this.progressMark.get(screenId);
    const now = this.now();
    const sameStream = Boolean(mark && mark.movieId === state.movieId && mark.sessionSeq === state.sessionSeq && mark.status === state.status);
    if (sameStream && state.status === "playing" && now - mark!.at < PROGRESS_INTERVAL_MS) {
      return;
    }
    if (sameStream && state.status !== "playing" && Math.abs(mark!.positionSec - state.positionSec) < 0.5) {
      return;
    }
    this.progressMark.set(screenId, {
      movieId: state.movieId,
      sessionSeq: state.sessionSeq,
      at: now,
      status: state.status,
      positionSec: state.positionSec,
    });
    try {
      onProgress(state.movieId, state.positionSec, state.durationSec, {
        screenId,
        sessionSeq: state.sessionSeq,
        status: state.status,
        final: state.status !== "playing",
      });
    } catch {
      // Progress persistence errors must not break the player.
    }
  }
}

// ---------- HTTP helpers ----------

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
  const httpUrl = (h: string) => (port === 80 ? `http://${h}/` : `http://${h}:${port}/`);
  // Custom domain first (browsers); the direct LAN address second so it can be typed on a TV.
  const urls = !active
    ? []
    : active.customDomain
      ? [`https://${active.customDomain}/`, ...(active.lanAddress ? [httpUrl(active.lanAddress)] : [])]
      : host
        ? [httpUrl(host)]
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
  const lanOpt = opts.lanAddress;
  const selectLan = lanOpt === "auto" ? selectPrivateLanAddress : typeof lanOpt === "function" ? lanOpt : null;
  if (srv.customDomain && lanOpt) {
    await srv.setLanAddress(selectLan ? selectLan() : (lanOpt as string));
    if (generation !== startGeneration) {
      await srv.close();
      return buildState();
    }
  }
  active = srv;
  // Trusted browsers get a fresh secret the first time they connect in this session.
  pairing!.beginSession();
  pairing!.issueCode();

  const followLan = srv.customDomain && selectLan ? selectLan : null;
  const watchMs = opts.watchNetworkMs ?? (opts.bindAddress && !followLan ? false : DEFAULT_NETWORK_WATCH_MS);
  if (watchMs) {
    let rebinding = false;
    networkTimer = setInterval(() => {
      if (!active) return;
      if (followLan) {
        // Custom-domain mode: move only the LAN listener; the proxy path stays up.
        const current = followLan();
        if (rebinding || current === active.lanAddress) return;
        rebinding = true;
        const server = active;
        const before = server.lanAddress;
        void server.setLanAddress(current).finally(() => {
          rebinding = false;
          if (active === server && server.lanAddress !== before) emitState();
        });
        return;
      }
      if (selectPrivateLanAddress() !== active.bindAddress) void handleWebShareNetworkChange();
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
 * Stops sharing like a normal stop; saved devices stay trusted.
 */
export async function handleWebShareNetworkChange(): Promise<WebShareState> {
  const wasRunning = Boolean(active);
  await stopWebShare({ silent: true, error: wasRunning ? "Sharing stopped because the network changed." : undefined });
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

/** Toggle URL upload + live transfer permission for a trusted device (guests are always denied). */
export function setWebShareDeviceUpload(deviceId: string, canUpload: boolean): WebShareState {
  if (pairing?.setDeviceCanUpload(deviceId, canUpload)) {
    active?.onDeviceUploadChanged(deviceId);
  }
  return buildState();
}

/** Push updated transfer snapshots to authorized Web Sharing SSE clients. No-op while stopped. */
export function notifyWebShareTransfersChanged(): void {
  void active?.broadcastTransfers();
}

/** Notify connected Web Sharing browsers that the library changed (e.g. a new movie finished uploading). */
export function broadcastWebShareLibraryChanged(): void {
  active?.broadcastLibrary();
}

/** Live per-device activity for the host Sharing dashboard (empty while stopped). */
export function getWebShareDeviceActivity(): WebShareDeviceActivity[] {
  return active ? active.deviceActivity() : [];
}

export function setWebShareStateListener(cb: ((s: WebShareState) => void) | null): void {
  stateCallback = cb;
}

/** Push live watch-progress updates to all connected player screens (e.g. Tizen TV). No-op while stopped. */
export function broadcastWebShareProgress(update: WebShareProgressUpdate): void {
  active?.broadcastProgress(update);
}

/** Validate `POST /api/prefetch`'s optional `hls` object; null = reject the request. */
function parseHlsPrewarm(value: unknown): Omit<HlsPrewarmParams, "preferAac"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const h = value as Record<string, unknown>;
  const out: Omit<HlsPrewarmParams, "preferAac"> = {};
  if (h.start !== undefined) {
    if (typeof h.start !== "number" || !Number.isFinite(h.start) || h.start < 0 || h.start > 86400) return null;
    out.start = h.start;
  }
  if (h.audio !== undefined && h.audio !== null) {
    if (typeof h.audio !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(h.audio)) return null;
    out.audio = h.audio;
  }
  if (h.quality !== undefined) {
    if (h.quality !== "auto" && h.quality !== "original" && h.quality !== "1080p" && h.quality !== "720p") return null;
    out.quality = h.quality;
  }
  if (h.video !== undefined) {
    if (h.video !== "auto" && h.video !== "h264") return null;
    out.video = h.video;
  }
  if (h.sound !== undefined) {
    if (h.sound !== "auto" && h.sound !== "flac") return null;
    out.sound = h.sound;
  }
  return out;
}

function stripSecretsFromTransferText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\b(?:https?|file):\/\/\S+/gi, "")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "")
    .replace(/(?:^|\s)\/(?:[^\s/]+\/)+[^\s"']*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
}

/** Copy only safe contract fields of WebShareTransfer entries so URLs, cookies, and local paths can never leak. */
export function sanitizeTransfers(list: unknown): WebShareTransfer[] {
  const out: WebShareTransfer[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(list) ? list.slice(0, 100) : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || !TRANSFER_ID_RE.test(t.id) || seen.has(t.id)) continue;
    if (typeof t.status !== "string" || !TRANSFER_STATUSES.has(t.status as WebShareTransferStatus)) continue;
    seen.add(t.id);
    const rawFile = typeof t.filename === "string" ? path.posix.basename(t.filename.replace(/\\/g, "/")) : "";
    const filename = stripSecretsFromTransferText(rawFile, MAX_UPLOAD_FILENAME_LENGTH) || "Transfer";
    const rawTitle = typeof t.title === "string" ? path.posix.basename(t.title.replace(/\\/g, "/")) : "";
    const title = stripSecretsFromTransferText(rawTitle, 300) || filename;
    const kind = typeof t.kind === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(t.kind) ? t.kind : "copyurl";
    const remote = t.remote === true;
    const item: WebShareTransfer = {
      id: t.id,
      title,
      filename,
      kind,
      status: t.status as WebShareTransferStatus,
      canCancel: t.canCancel === true && !remote,
    };
    if (typeof t.pct === "number" && Number.isFinite(t.pct) && t.pct >= 0) {
      item.pct = Math.round(Math.min(100, t.pct) * 10) / 10;
    }
    if (typeof t.bytes === "number" && Number.isFinite(t.bytes) && t.bytes >= 0) {
      item.bytes = Math.floor(t.bytes);
    }
    if (typeof t.totalBytes === "number" && Number.isFinite(t.totalBytes) && t.totalBytes > 0) {
      item.totalBytes = Math.floor(t.totalBytes);
    }
    if (typeof t.speed === "number" && Number.isFinite(t.speed) && t.speed >= 0) {
      item.speed = Math.round(t.speed);
    }
    if (t.eta === null) {
      item.eta = null;
    } else if (typeof t.eta === "number" && Number.isFinite(t.eta) && t.eta >= 0) {
      item.eta = Math.round(t.eta);
    }
    if (typeof t.exact === "boolean") item.exact = t.exact;
    const stage = stripSecretsFromTransferText(t.stage, 120);
    if (stage) item.stage = stage;
    const log = stripSecretsFromTransferText(t.log, 160);
    if (log) item.log = log;
    if (remote) item.remote = true;
    const deviceName = stripSecretsFromTransferText(t.deviceName, 80);
    if (deviceName) item.deviceName = deviceName;
    out.push(item);
  }
  return out;
}

/** Validate POST /api/transfers/url body. */
export function parseUploadUrlRequest(
  body: unknown,
): { ok: true; req: WebShareUploadUrlRequest } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_request" };
  }
  const b = body as Record<string, unknown>;
  if (typeof b.url !== "string") return { ok: false, error: "invalid_url" };
  if (/[\u0000-\u001f\u007f]/.test(b.url)) return { ok: false, error: "invalid_url" };
  const url = b.url.trim();
  if (!url || url.length > MAX_UPLOAD_URL_LENGTH || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: "invalid_url" };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if ((parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") || !parsedUrl.hostname) {
    return { ok: false, error: "invalid_url" };
  }

  let filename: string | undefined;
  if (b.filename !== undefined) {
    if (typeof b.filename !== "string") return { ok: false, error: "invalid_filename" };
    if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(b.filename)) {
      return { ok: false, error: "invalid_filename" };
    }
    const trimmed = b.filename.trim();
    if (trimmed) {
      if (
        trimmed.length > MAX_UPLOAD_FILENAME_LENGTH ||
        trimmed.includes("/") ||
        trimmed.includes("\\") ||
        trimmed.includes("..") ||
        trimmed.includes(":") ||
        trimmed.startsWith(".")
      ) {
        return { ok: false, error: "invalid_filename" };
      }
      const ext = path.posix.extname(trimmed).toLowerCase();
      const stem = trimmed.slice(0, trimmed.length - ext.length).trim();
      if (!UPLOAD_VIDEO_EXTS.has(ext) || !stem) {
        return { ok: false, error: "invalid_filename" };
      }
      filename = trimmed;
    }
  }

  if (b.deepClean !== undefined && typeof b.deepClean !== "boolean") {
    return { ok: false, error: "bad_request" };
  }

  return {
    ok: true,
    req: {
      url,
      ...(filename ? { filename } : {}),
      ...(b.deepClean === true ? { deepClean: true } : {}),
    },
  };
}
