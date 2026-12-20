/**
 * Remote Host client (HTTPS Web Share Gateway): lets one Lumex desktop app connect to another
 * machine running Lumex Browser Web Share (Caddy -> gateway -> host), browse every movie exposed
 * by that host (Drive + host-local files), and direct-play original files through a sandbox-safe
 * loopback HTTP proxy (`127.0.0.1`).
 *
 * Security model:
 * - Only HTTPS gateway origins are accepted (plain HTTP is rejected outside unit tests).
 * - The shared password is never stored; only the gateway's rotating `__Host-lumex_remember`
 *   cookie is persisted, encrypted via Electron `safeStorage` (macOS Keychain / Windows DPAPI).
 * - Auth cookies never leave Electron's main process: the renderer loads artwork and the sandboxed
 *   native player (`mpv`) streams media exclusively from `127.0.0.1` with opaque per-session tokens.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { diagnosticLog } from "./diagnostic-log";
import { encodeRemotePath, getDataDir } from "./config";
import type { BrowserLibrary, BrowserMovie, BrowserMovieInfo } from "../shared/web-share-browser";
import type {
  EpisodeInfo,
  LibraryCardArt,
  LibraryFacets,
  LibraryFilePayload,
  MediaMeta,
  MovieDescription,
  MovieProgress,
  RemoteHostActionResponse,
  RemoteHostState,
} from "../shared/types";

const CONFIG_FILE = "remote-host.json";
const COOKIE_SESSION = "__Host-lumex_session";
const COOKIE_REMEMBER = "__Host-lumex_remember";
const COOKIE_PRELOGIN = "__Host-lumex_prelogin";
const CSRF_HEADER = "x-lumex-csrf";
const REMOTE_PATH_PREFIX = "remote/";
const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ART_KIND_RE = /^(?:backdrop(?:-[1-4])?|card-backdrop|logo)$/;
const RANGE_RE = /^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/;
const LEASE_HEARTBEAT_MS = 15_000;
const PROGRESS_MIN_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 20_000;
const STREAM_HEADER_TIMEOUT_MS = 25_000;
const HLS_HEADER_TIMEOUT_MS = 60_000;
const CUSTOM_BITRATE_RE = /^([1-9]\d{0,2})mbps$/;
const HLS_SUBPATH_RE = /^hls\/([A-Za-z0-9._/-]+)$/;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_LOGIN_HTML_BYTES = 256 * 1024;
const MAX_ART_BYTES = 8 * 1024 * 1024;
const MAX_ART_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ART_CACHE_ITEMS = 200;
const LIBRARY_STALE_MS = 30_000;

interface StoredRemoteHostConfig {
  version: 1;
  enabled: boolean;
  url: string;
  rememberCookieEnc?: string;
}

export interface RemoteHostSecretStore {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(encoded: string): string;
}

export interface RemoteHostOptions {
  dataDir?: () => string;
  secretStore?: RemoteHostSecretStore;
  allowInsecureForTests?: boolean;
  heartbeatMs?: number;
}

export interface RemotePlayerSubtitle {
  url: string;
  name: string;
  title: string;
  lang?: string;
}

export interface RemotePlayerStreams {
  url: string;
  filename: string;
  subtitles: RemotePlayerSubtitle[];
  /** True when the remote host can transcode this movie over HLS (enables in-player quality menu). */
  canSelectQuality?: boolean;
  /** Resolve the loopback stream URL for a quality ("original" -> direct file; others -> proxied HLS). */
  urlForQuality?: (quality: string, startSec?: number) => string | null;
  onProgress: (positionSec: number, durationSec: number | null, ended: boolean, final: boolean, paused: boolean) => void;
  release: () => void;
}

/** Valid in-player remote stream quality: "original", "1080p", "720p", or "<2..100>mbps". */
export function isValidRemoteStreamQuality(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value === "original" || value === "1080p" || value === "720p") return true;
  const m = CUSTOM_BITRATE_RE.exec(value);
  if (!m) return false;
  const mbps = Number(m[1]);
  return Number.isInteger(mbps) && mbps >= 2 && mbps <= 100;
}

interface LoopbackStreamEntry {
  kind: "movie" | "subtitle";
  movieId: string;
  encodedName: string;
  trackId?: string;
  session: ActivePlaybackLease;
  responses: Set<http.ServerResponse>;
}

interface ActivePlaybackLease {
  movieId: string;
  remoteToken: string;
  tokens: Set<string>;
  released: boolean;
  heartbeatTimer: NodeJS.Timeout | null;
  lastPositionSec: number;
  lastDurationSec: number | undefined;
  lastStatus: "playing" | "paused" | "ended";
  lastSentAt: number;
  sentEnded: boolean;
  renewingToken: Promise<string | null> | null;
  subtitleCache: Map<string, { contentType: string; body: Buffer }>;
}

interface ArtCacheEntry {
  contentType: string;
  data: Buffer;
}

interface UpstreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function defaultSecretStore(): RemoteHostSecretStore {
  const loadSafeStorage = () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require("electron") as {
        safeStorage?: {
          isEncryptionAvailable?: () => boolean;
          encryptString?: (s: string) => Buffer;
          decryptString?: (b: Buffer) => string;
        };
      };
      return electron?.safeStorage ?? null;
    } catch {
      return null;
    }
  };
  return {
    isAvailable() {
      const ss = loadSafeStorage();
      return Boolean(ss?.isEncryptionAvailable?.());
    },
    encrypt(plain: string) {
      const ss = loadSafeStorage();
      if (!ss?.isEncryptionAvailable?.() || !ss.encryptString) {
        throw new Error("OS credential encryption is unavailable");
      }
      return ss.encryptString(plain).toString("base64");
    },
    decrypt(encoded: string) {
      const ss = loadSafeStorage();
      if (!ss?.isEncryptionAvailable?.() || !ss.decryptString) {
        throw new Error("OS credential encryption is unavailable");
      }
      return ss.decryptString(Buffer.from(encoded, "base64"));
    },
  };
}

export function normalizeRemoteHostUrl(raw: string, allowInsecure = false): { ok: true; origin: string; hostLabel: string } | { ok: false; error: string } {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.length > 512 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: "Enter a valid HTTPS host address (for example, https://lumex.example.com)." };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, error: "Enter a valid HTTPS host address." };
  }
  const allowedScheme = allowInsecure ? (parsed.protocol === "https:" || parsed.protocol === "http:") : parsed.protocol === "https:";
  if (!allowedScheme) {
    return { ok: false, error: "Remote host connections require HTTPS." };
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: "Enter only the host origin (no username, query, or path)." };
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    return { ok: false, error: "Enter only the host origin without a path." };
  }
  const origin = parsed.origin.toLowerCase();
  const hostLabel = parsed.host.toLowerCase();
  return { ok: true, origin, hostLabel };
}

export function remoteMoviePath(movieId: string): string {
  return `${REMOTE_PATH_PREFIX}${movieId}`;
}

export function isRemoteMoviePath(relPath: string | null | undefined): boolean {
  return parseRemoteMovieId(relPath) !== null;
}

export function parseRemoteMovieId(relPath: string | null | undefined): string | null {
  if (typeof relPath !== "string" || !relPath.startsWith(REMOTE_PATH_PREFIX)) return null;
  const id = relPath.slice(REMOTE_PATH_PREFIX.length);
  return MOVIE_ID_RE.test(id) ? id : null;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&#(\d+);|&#x([0-9a-f]+);|&(quot|apos|amp|lt|gt);/gi, (match, dec, hex, named) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    switch (String(named).toLowerCase()) {
      case "quot": return '"';
      case "apos": return "'";
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      default: return match;
    }
  });
}

/** Extract the hidden csrfToken input value from the gateway's GET /login page. */
export function extractLoginCsrfToken(html: string): string | null {
  const inputs = html.match(/<input\b[^>]*>/gi) || [];
  for (const tag of inputs) {
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "").trim();
    if (name !== "csrfToken") continue;
    const valueMatch = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const raw = (valueMatch?.[1] ?? valueMatch?.[2] ?? valueMatch?.[3] ?? "").trim();
    const token = decodeHtmlEntities(raw);
    if (token && token !== "__LUMEX_CSRF_TOKEN__" && /^[A-Za-z0-9._-]{16,256}$/.test(token)) {
      return token;
    }
  }
  return null;
}

function parseSetCookieHeader(raw: string): { name: string; value: string; cleared: boolean } | null {
  const parts = raw.split(";").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return null;
  const eq = parts[0].indexOf("=");
  if (eq <= 0) return null;
  const name = parts[0].slice(0, eq).trim();
  const value = parts[0].slice(eq + 1).trim();
  let cleared = value === "";
  for (let i = 1; i < parts.length; i += 1) {
    const attr = parts[i];
    const m = /^max-age\s*=\s*(-?\d+)$/i.exec(attr);
    if (m && Number(m[1]) <= 0) cleared = true;
  }
  return { name, value, cleared };
}

function parseBadgesToMeta(movie: BrowserMovie, info?: BrowserMovieInfo): MediaMeta | null {
  const badges = Array.isArray(movie.badges) ? movie.badges : [];
  let resolution: string | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let hdr: string | null = null;
  let audioChannels: number | null = null;
  let audio: string | null = null;
  let vcodec: string | null = null;
  let bitrate: number | null = null;
  let audioTracks: number | undefined;
  let subtitleTracks: number | undefined;

  for (const badge of badges) {
    if (badge === "4K") {
      resolution = "4K";
      width = 3840;
      height = 2160;
    } else if (badge === "1080p") {
      resolution = "1080p";
      width = 1920;
      height = 1080;
    } else if (badge === "720p") {
      resolution = "720p";
      width = 1280;
      height = 720;
    } else if (/^Dolby Vision$/i.test(badge)) {
      hdr = "Dolby Vision";
    } else if (/^HDR10\+$/i.test(badge)) {
      hdr = "HDR10+";
    } else if (/^HDR10$/i.test(badge)) {
      hdr = "HDR10";
    } else if (/^HLG$/i.test(badge)) {
      hdr = "HLG";
    } else if (badge === "7.1") {
      audioChannels = 8;
    } else if (badge === "5.1") {
      audioChannels = 6;
    } else if (/^Atmos$/i.test(badge)) {
      audio = "Dolby Atmos";
    }
  }

  if (info) {
    if (info.playback.width) width = info.playback.width;
    if (info.playback.height) height = info.playback.height;
    if (width && width >= 3200) resolution = "4K";
    else if (width && width >= 1800) resolution = "1080p";
    else if (width && width >= 1200) resolution = "720p";
    if (info.playback.hdr) hdr = info.playback.hdr;
    if (info.playback.videoCodec) vcodec = info.playback.videoCodec;
    if (info.playback.bitrateKbps && info.playback.bitrateKbps > 0) bitrate = info.playback.bitrateKbps * 1000;
    if (Array.isArray(info.audioTracks) && info.audioTracks.length) {
      audioTracks = info.audioTracks.length;
      const def = info.audioTracks.find((t) => t.default) || info.audioTracks[0];
      if (def?.channels) audioChannels = def.channels;
      if (def?.codec) audio = def.codec;
    }
    if (Array.isArray(info.subtitleTracks)) {
      subtitleTracks = info.subtitleTracks.length;
    }
  }

  const duration = typeof movie.durationSec === "number" && movie.durationSec > 0 ? movie.durationSec : null;
  if (!resolution && !hdr && !audioChannels && !audio && !vcodec && !duration && !bitrate) {
    return null;
  }
  return {
    width,
    height,
    resolution,
    hdr,
    vcodec,
    videoCodec: vcodec,
    audio,
    audioChannels,
    ...(audioTracks !== undefined ? { audioTracks } : {}),
    ...(subtitleTracks !== undefined ? { subtitleTracks } : {}),
    duration,
    bitrate,
  };
}

function extensionForContainer(container?: string, contentType?: string): string {
  const c = String(container || "").trim().toUpperCase();
  if (c === "MP4") return ".mp4";
  if (c === "M4V") return ".m4v";
  if (c === "MOV") return ".mov";
  if (c === "WEBM") return ".webm";
  if (c === "MPEG-TS" || c === "TS") return ".ts";
  if (c === "M2TS") return ".m2ts";
  if (c === "AVI") return ".avi";
  if (c === "WMV") return ".wmv";
  if (c === "MKV") return ".mkv";
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mp4")) return ".mp4";
  if (ct.includes("m4v")) return ".m4v";
  if (ct.includes("quicktime")) return ".mov";
  if (ct.includes("webm")) return ".webm";
  if (ct.includes("mp2t")) return ".ts";
  if (ct.includes("msvideo")) return ".avi";
  if (ct.includes("ms-wmv")) return ".wmv";
  return ".mkv";
}

function safeDownloadFilename(title: string, year: number | undefined, ext: string): string {
  const cleanTitle = String(title || "Movie")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "Movie";
  return `${cleanTitle}${year ? ` (${year})` : ""}${ext}`;
}

function isAllowedLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!port || typeof hostHeader !== "string") return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export class RemoteHostManager {
  private readonly getDir: () => string;
  private readonly secrets: RemoteHostSecretStore;
  private readonly allowInsecure: boolean;
  private readonly heartbeatMs: number;
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

  private configLoaded = false;
  private enabled = false;
  private origin = "";
  private hostLabel = "";
  private sessionCookie = "";
  private rememberCookie = "";
  private csrfToken = "";
  private authenticated = false;
  private needsAuth = false;
  private lastError: string | null = null;
  private lastSyncedAt: string | null = null;
  private lastFetchedMs = 0;

  private library: BrowserLibrary | null = null;
  private moviesById = new Map<string, BrowserMovie>();
  private movieInfoCache = new Map<string, BrowserMovieInfo>();

  private sessionRestoreInFlight: Promise<boolean> | null = null;
  private libraryFetchInFlight: Promise<BrowserLibrary | null> | null = null;

  private proxyServer: http.Server | null = null;
  private proxyPort = 0;
  private proxyStartPromise: Promise<number> | null = null;
  private artToken = crypto.randomBytes(18).toString("base64url");
  private streamTokens = new Map<string, LoopbackStreamEntry>();
  private activeLeases = new Set<ActivePlaybackLease>();

  private artCache = new Map<string, ArtCacheEntry>();
  private artCacheBytes = 0;

  constructor(opts: RemoteHostOptions = {}) {
    this.getDir = opts.dataDir ?? getDataDir;
    this.secrets = opts.secretStore ?? defaultSecretStore();
    this.allowInsecure = Boolean(opts.allowInsecureForTests);
    this.heartbeatMs = opts.heartbeatMs ?? LEASE_HEARTBEAT_MS;
  }

  private configPath(): string {
    return path.join(this.getDir(), CONFIG_FILE);
  }

  private ensureConfigLoaded(): void {
    if (this.configLoaded) return;
    this.configLoaded = true;
    try {
      const file = this.configPath();
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<StoredRemoteHostConfig>;
      if (!raw || typeof raw !== "object" || raw.enabled !== true || typeof raw.url !== "string") return;
      const normalized = normalizeRemoteHostUrl(raw.url, this.allowInsecure);
      if (!normalized.ok) return;
      this.enabled = true;
      this.origin = normalized.origin;
      this.hostLabel = normalized.hostLabel;
      if (typeof raw.rememberCookieEnc === "string" && raw.rememberCookieEnc) {
        try {
          this.rememberCookie = this.secrets.decrypt(raw.rememberCookieEnc);
        } catch {
          this.rememberCookie = "";
          this.needsAuth = true;
        }
      } else {
        this.needsAuth = true;
      }
    } catch {
      // Ignore unreadable config file; user can reconnect from Settings.
    }
  }

  private saveConfig(): void {
    const file = this.configPath();
    if (!this.enabled || !this.origin) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
      return;
    }
    const payload: StoredRemoteHostConfig = {
      version: 1,
      enabled: true,
      url: this.origin,
    };
    if (this.rememberCookie && this.secrets.isAvailable()) {
      try {
        payload.rememberCookieEnc = this.secrets.encrypt(this.rememberCookie);
      } catch (err) {
        diagnosticLog("app", `[RemoteHost] Could not encrypt remember cookie: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      diagnosticLog("app", `[RemoteHost] Failed to save config: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  isEnabled(): boolean {
    this.ensureConfigLoaded();
    return this.enabled && Boolean(this.origin);
  }

  getState(): RemoteHostState {
    this.ensureConfigLoaded();
    return {
      configured: Boolean(this.origin),
      enabled: this.enabled,
      connected: this.enabled && this.authenticated && !this.needsAuth,
      url: this.origin,
      hostLabel: this.hostLabel,
      needsAuth: this.enabled && this.needsAuth,
      movieCount: this.moviesById.size,
      lastSyncedAt: this.lastSyncedAt,
      error: this.lastError,
    };
  }

  getStreamPort(): number {
    return this.proxyServer?.listening ? this.proxyPort : 0;
  }

  isPermittedStreamUrl(url: string, kind: "movie" | "subtitle"): boolean {
    const port = this.getStreamPort();
    if (!port) return false;
    const cleanUrl = url.split("?", 1)[0];
    const prefix = `http://127.0.0.1:${port}/stream/`;
    if (!cleanUrl.startsWith(prefix)) return false;
    const sep = cleanUrl.indexOf("/", prefix.length);
    if (sep < 0) return false;
    const token = cleanUrl.slice(prefix.length, sep);
    const rest = cleanUrl.slice(sep + 1);
    const entry = this.streamTokens.get(token);
    if (!entry || entry.session.released || entry.kind !== kind) return false;
    if (entry.encodedName === rest) return true;
    if (kind === "movie" && HLS_SUBPATH_RE.test(rest) && !rest.includes("..")) return true;
    return false;
  }

  private cookieHeader(extra?: Record<string, string>): string {
    const parts: string[] = [];
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (v) parts.push(`${k}=${v}`);
      }
    } else {
      if (this.sessionCookie) parts.push(`${COOKIE_SESSION}=${this.sessionCookie}`);
      if (this.rememberCookie) parts.push(`${COOKIE_REMEMBER}=${this.rememberCookie}`);
    }
    return parts.join("; ");
  }

  private absorbCookies(headers: http.IncomingHttpHeaders): void {
    const setCookies = headers["set-cookie"];
    if (!setCookies || !setCookies.length) return;
    let rememberChanged = false;
    for (const raw of setCookies) {
      const parsed = parseSetCookieHeader(raw);
      if (!parsed) continue;
      if (parsed.name === COOKIE_SESSION) {
        this.sessionCookie = parsed.cleared ? "" : parsed.value;
      } else if (parsed.name === COOKIE_REMEMBER) {
        const next = parsed.cleared ? "" : parsed.value;
        if (next !== this.rememberCookie) {
          this.rememberCookie = next;
          rememberChanged = true;
        }
      }
    }
    if (rememberChanged && this.enabled) {
      this.saveConfig();
    }
  }

  private requestBuffered(
    method: "GET" | "POST" | "HEAD",
    reqPath: string,
    opts: {
      origin?: string;
      headers?: Record<string, string>;
      body?: Buffer;
      maxBytes?: number;
      timeoutMs?: number;
      absorbCookies?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<UpstreamResponse> {
    const targetOrigin = opts.origin || this.origin;
    if (!targetOrigin) return Promise.reject(new Error("No remote host configured."));
    const parsed = new URL(reqPath, targetOrigin);
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = {
      ...(opts.headers || {}),
    };
    if (opts.body !== undefined) {
      headers["Content-Length"] = String(opts.body.length);
    }
    const maxBytes = opts.maxBytes ?? MAX_JSON_BYTES;
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          method,
          path: parsed.pathname + parsed.search,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          if (opts.absorbCookies !== false) {
            this.absorbCookies(res.headers);
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy(new Error("Remote host response was too large."));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            done(() => resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }));
          });
          res.on("error", (err) => done(() => reject(err)));
        },
      );
      if (opts.signal) {
        if (opts.signal.aborted) {
          req.destroy(new Error("Request aborted"));
          return;
        }
        const onAbort = () => req.destroy(new Error("Request aborted"));
        opts.signal.addEventListener("abort", onAbort, { once: true });
        req.once("close", () => opts.signal?.removeEventListener("abort", onAbort));
      }
      req.on("timeout", () => req.destroy(new Error("Remote host timed out.")));
      req.on("error", (err) => done(() => reject(err)));
      if (opts.body) req.write(opts.body);
      req.end();
    });
  }

  private async ensureSession(): Promise<boolean> {
    if (this.sessionRestoreInFlight) return this.sessionRestoreInFlight;
    const run = (async (): Promise<boolean> => {
      if (!this.origin) return false;
      if (!this.sessionCookie && !this.rememberCookie) {
        this.authenticated = false;
        this.needsAuth = true;
        return false;
      }
      try {
        const res = await this.requestBuffered("GET", "/api/session", {
          headers: {
            Accept: "application/json",
            Cookie: this.cookieHeader(),
          },
        });
        if (res.status !== 200) {
          this.authenticated = false;
          this.needsAuth = res.status === 401 || res.status === 403;
          this.lastError = res.status === 503
            ? "Host is online, but Browser Access is currently turned off."
            : `Remote host returned HTTP ${res.status}.`;
          return false;
        }
        const data = JSON.parse(res.body.toString("utf8")) as { authenticated?: boolean; csrfToken?: string };
        if (data.authenticated === true) {
          this.authenticated = true;
          this.needsAuth = false;
          this.lastError = null;
          if (typeof data.csrfToken === "string" && data.csrfToken) {
            this.csrfToken = data.csrfToken;
          }
          return true;
        }
        this.authenticated = false;
        this.csrfToken = "";
        this.needsAuth = true;
        this.lastError = "Your remote host session expired. Sign in again.";
        return false;
      } catch (err) {
        this.authenticated = false;
        this.lastError = `Could not reach ${this.hostLabel}: ${err instanceof Error ? err.message : String(err)}`;
        return false;
      }
    })();
    this.sessionRestoreInFlight = run;
    try {
      return await run;
    } finally {
      if (this.sessionRestoreInFlight === run) this.sessionRestoreInFlight = null;
    }
  }

  private async apiGetJson<T>(reqPath: string, allowRetry = true): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
    if (!this.sessionCookie && !this.rememberCookie) {
      this.needsAuth = true;
      this.authenticated = false;
      return { ok: false, status: 401, error: "Sign in to the remote host first." };
    }
    if (!this.sessionCookie && this.rememberCookie) {
      const restored = await this.ensureSession();
      if (!restored) {
        return { ok: false, status: 401, error: this.lastError || "Could not restore remote host session." };
      }
    }
    let res: UpstreamResponse;
    try {
      res = await this.requestBuffered("GET", reqPath, {
        headers: {
          Accept: "application/json",
          Cookie: this.cookieHeader(),
        },
      });
    } catch (err) {
      const message = `Could not reach ${this.hostLabel}: ${err instanceof Error ? err.message : String(err)}`;
      this.lastError = message;
      return { ok: false, status: 0, error: message };
    }
    if (res.status === 401 && allowRetry && this.rememberCookie) {
      const restored = await this.ensureSession();
      if (restored) return this.apiGetJson<T>(reqPath, false);
      return { ok: false, status: 401, error: this.lastError || "Your remote host session expired. Sign in again." };
    }
    if (res.status === 401) {
      this.authenticated = false;
      this.needsAuth = true;
      this.lastError = "Your remote host session expired. Sign in again.";
      return { ok: false, status: 401, error: this.lastError };
    }
    if (res.status === 503) {
      this.lastError = "Browser Access is currently turned off on the remote host.";
      return { ok: false, status: 503, error: this.lastError };
    }
    if (res.status !== 200) {
      let code = "";
      try { code = String((JSON.parse(res.body.toString("utf8")) as { error?: unknown })?.error || ""); } catch { /* ignore */ }
      return { ok: false, status: res.status, error: code || `Remote host returned HTTP ${res.status}.` };
    }
    try {
      this.authenticated = true;
      this.needsAuth = false;
      this.lastError = null;
      return { ok: true, data: JSON.parse(res.body.toString("utf8")) as T };
    } catch {
      return { ok: false, status: 502, error: "Remote host returned an invalid response." };
    }
  }

  private async apiPostJson<T>(reqPath: string, payload: unknown, allowRetry = true): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
    if (!this.csrfToken || !this.sessionCookie) {
      const restored = await this.ensureSession();
      if (!restored || !this.csrfToken) {
        return { ok: false, status: 401, error: this.lastError || "Sign in to the remote host first." };
      }
    }
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    let res: UpstreamResponse;
    try {
      res = await this.requestBuffered("POST", reqPath, {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Origin: this.origin,
          "Sec-Fetch-Site": "same-origin",
          Cookie: this.cookieHeader(),
          [CSRF_HEADER]: this.csrfToken,
        },
        body,
      });
    } catch (err) {
      return { ok: false, status: 0, error: `Could not reach ${this.hostLabel}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if ((res.status === 401 || res.status === 403) && allowRetry) {
      const restored = await this.ensureSession();
      if (restored && this.csrfToken) return this.apiPostJson<T>(reqPath, payload, false);
    }
    if (res.status === 401) {
      this.authenticated = false;
      this.needsAuth = true;
      this.lastError = "Your remote host session expired. Sign in again.";
      return { ok: false, status: 401, error: this.lastError };
    }
    if (res.status !== 200) {
      let code = "";
      try { code = String((JSON.parse(res.body.toString("utf8")) as { error?: unknown })?.error || ""); } catch { /* ignore */ }
      return { ok: false, status: res.status, error: code || `Remote host returned HTTP ${res.status}.` };
    }
    try {
      return { ok: true, data: JSON.parse(res.body.toString("utf8")) as T };
    } catch {
      return { ok: false, status: 502, error: "Remote host returned an invalid response." };
    }
  }

  /** Sign into an HTTPS Web Share Gateway host and persist its remembered-device cookie. */
  async connect(rawUrl: string, password: string): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    const normalized = normalizeRemoteHostUrl(rawUrl, this.allowInsecure);
    if (!normalized.ok) {
      return { ok: false, state: this.getState(), error: normalized.error };
    }
    if (typeof password !== "string" || !password || password.length > 1024) {
      return { ok: false, state: this.getState(), error: "Enter the host's Browser Access password." };
    }

    const { origin, hostLabel } = normalized;
    let preloginCookie = "";
    let preloginCsrf = "";
    try {
      const pageRes = await this.requestBuffered("GET", "/login", {
        origin,
        headers: { Accept: "text/html" },
        maxBytes: MAX_LOGIN_HTML_BYTES,
        absorbCookies: false,
      });
      if (pageRes.status !== 200) {
        return {
          ok: false,
          state: this.getState(),
          error: pageRes.status === 503
            ? "The host is reachable, but Browser Access is currently turned off."
            : `Host login page returned HTTP ${pageRes.status}.`,
        };
      }
      for (const rawCookie of pageRes.headers["set-cookie"] || []) {
        const parsed = parseSetCookieHeader(rawCookie);
        if (parsed && parsed.name === COOKIE_PRELOGIN && !parsed.cleared) {
          preloginCookie = parsed.value;
        }
      }
      preloginCsrf = extractLoginCsrfToken(pageRes.body.toString("utf8")) || "";
      if (!preloginCookie || !preloginCsrf) {
        return { ok: false, state: this.getState(), error: "That address did not return a Lumex Web Share login page." };
      }
    } catch (err) {
      return {
        ok: false,
        state: this.getState(),
        error: `Could not reach ${hostLabel}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let nextSession = "";
    let nextRemember = "";
    try {
      const loginBody = Buffer.from(JSON.stringify({ password, rememberDevice: true }), "utf8");
      const loginRes = await this.requestBuffered("POST", "/login", {
        origin,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Origin: origin,
          "Sec-Fetch-Site": "same-origin",
          Cookie: `${COOKIE_PRELOGIN}=${preloginCookie}`,
          [CSRF_HEADER]: preloginCsrf,
        },
        body: loginBody,
        absorbCookies: false,
      });
      const parsedBody = (() => {
        try { return JSON.parse(loginRes.body.toString("utf8")) as { ok?: boolean; error?: string; retryAfterSec?: number }; }
        catch { return null; }
      })();
      if (loginRes.status !== 200 || !parsedBody?.ok) {
        const code = parsedBody?.error;
        if (code === "invalid_credentials") {
          return { ok: false, state: this.getState(), error: "Incorrect password." };
        }
        if (code === "rate_limited") {
          const wait = parsedBody?.retryAfterSec || 60;
          return { ok: false, state: this.getState(), error: `Too many sign-in attempts. Try again in ${wait} seconds.` };
        }
        return {
          ok: false,
          state: this.getState(),
          error: code === "unavailable"
            ? "Browser Access is currently turned off on the host."
            : `Sign-in failed (HTTP ${loginRes.status}).`,
        };
      }
      for (const rawCookie of loginRes.headers["set-cookie"] || []) {
        const parsed = parseSetCookieHeader(rawCookie);
        if (!parsed || parsed.cleared) continue;
        if (parsed.name === COOKIE_SESSION) nextSession = parsed.value;
        if (parsed.name === COOKIE_REMEMBER) nextRemember = parsed.value;
      }
      if (!nextSession) {
        return { ok: false, state: this.getState(), error: "Host did not issue a session cookie." };
      }
    } catch (err) {
      return {
        ok: false,
        state: this.getState(),
        error: `Could not sign in to ${hostLabel}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Switching hosts? Cleanly release any previous remote streams and caches first.
    this.releaseAllLeases();
    this.clearArtCache();
    this.movieInfoCache.clear();
    this.library = null;
    this.moviesById.clear();

    this.enabled = true;
    this.origin = origin;
    this.hostLabel = hostLabel;
    this.sessionCookie = nextSession;
    this.rememberCookie = nextRemember;
    this.csrfToken = "";
    this.authenticated = true;
    this.needsAuth = false;
    this.lastError = null;
    this.saveConfig();

    await this.ensureSession();
    await this.ensureProxyServer();
    const lib = await this.refreshLibrary(true);
    if (!lib) {
      return {
        ok: false,
        state: this.getState(),
        error: this.lastError || "Signed in, but could not load the host's library (check that Browser Access is turned on).",
      };
    }
    return { ok: true, state: this.getState() };
  }

  async disconnect(): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    const hadSession = Boolean(this.origin && (this.sessionCookie || this.rememberCookie));
    this.releaseAllLeases();
    if (hadSession) {
      // Best-effort remote logout so the host revokes our remembered device immediately.
      try {
        await this.apiPostJson("/logout", {}, false);
      } catch { /* ignore network errors during disconnect */ }
    }
    this.enabled = false;
    this.origin = "";
    this.hostLabel = "";
    this.sessionCookie = "";
    this.rememberCookie = "";
    this.csrfToken = "";
    this.authenticated = false;
    this.needsAuth = false;
    this.lastError = null;
    this.lastSyncedAt = null;
    this.lastFetchedMs = 0;
    this.library = null;
    this.moviesById.clear();
    this.movieInfoCache.clear();
    this.clearArtCache();
    this.saveConfig();
    this.closeProxyServer();
    return { ok: true, state: this.getState() };
  }

  async testConnection(): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    if (!this.enabled || !this.origin) {
      return { ok: false, state: this.getState(), error: "No remote host is connected." };
    }
    const ok = await this.ensureSession();
    if (!ok) {
      return { ok: false, state: this.getState(), error: this.lastError || "Could not connect to the remote host." };
    }
    const lib = await this.refreshLibrary(true);
    if (!lib) {
      return { ok: false, state: this.getState(), error: this.lastError || "Could not load the host's library." };
    }
    return { ok: true, state: this.getState() };
  }

  async refreshLibrary(force = false): Promise<BrowserLibrary | null> {
    this.ensureConfigLoaded();
    if (!this.enabled || !this.origin) return null;
    if (!force && this.library && Date.now() - this.lastFetchedMs < LIBRARY_STALE_MS) {
      return this.library;
    }
    if (this.libraryFetchInFlight) return this.libraryFetchInFlight;

    const run = (async (): Promise<BrowserLibrary | null> => {
      await this.ensureProxyServer();
      const res = await this.apiGetJson<BrowserLibrary>("/api/library");
      if (!res.ok) {
        return this.library;
      }
      const next = res.data;
      const map = new Map<string, BrowserMovie>();
      for (const movie of Array.isArray(next.movies) ? next.movies : []) {
        if (movie && typeof movie.id === "string" && MOVIE_ID_RE.test(movie.id)) {
          map.set(movie.id, movie);
        }
      }
      this.library = {
        movies: [...map.values()],
        watchlist: Array.isArray(next.watchlist) ? next.watchlist : [],
        continueWatching: Array.isArray(next.continueWatching) ? next.continueWatching : [],
      };
      this.moviesById = map;
      this.lastSyncedAt = new Date().toISOString();
      this.lastFetchedMs = Date.now();
      return this.library;
    })();
    this.libraryFetchInFlight = run;
    try {
      return await run;
    } finally {
      if (this.libraryFetchInFlight === run) this.libraryFetchInFlight = null;
    }
  }

  getCachedMovie(movieId: string): BrowserMovie | null {
    return this.moviesById.get(movieId) ?? null;
  }

  async fetchMovieInfo(movieId: string): Promise<BrowserMovieInfo | null> {
    const cached = this.movieInfoCache.get(movieId);
    if (cached) return cached;
    const res = await this.apiGetJson<BrowserMovieInfo>(`/api/movie/${movieId}`);
    if (!res.ok) return null;
    this.movieInfoCache.set(movieId, res.data);
    return res.data;
  }

  async setFavorite(movieId: string, on: boolean): Promise<{ ok: boolean; favorite?: boolean; error?: string }> {
    const movie = this.moviesById.get(movieId);
    if (!movie) return { ok: false, error: "Movie is no longer on the remote host." };
    const res = await this.apiPostJson<{ ok?: boolean; on?: boolean }>("/api/favorite", { movieId, on: Boolean(on) });
    if (!res.ok) return { ok: false, error: res.error };
    movie.favorite = Boolean(on);
    return { ok: true, favorite: movie.favorite };
  }

  private loopbackPosterUrl(movieId: string): string | null {
    const port = this.getStreamPort();
    if (!port) return null;
    return `http://127.0.0.1:${port}/art/${this.artToken}/poster/${movieId}`;
  }

  private loopbackArtUrl(movieId: string, kind: string): string | null {
    const port = this.getStreamPort();
    if (!port || !ART_KIND_RE.test(kind)) return null;
    return `http://127.0.0.1:${port}/art/${this.artToken}/art/${movieId}/${kind}`;
  }

  private artKindFromHostUrl(url: string | undefined): string | null {
    if (typeof url !== "string") return null;
    const match = /^\/api\/art\/[A-Za-z0-9_-]{1,128}\/([a-z0-9-]+)$/.exec(url);
    return match && ART_KIND_RE.test(match[1]) ? match[1] : null;
  }

  /** Map every movie exposed by the remote host (Drive + host-local files) into desktop LibraryFilePayloads. */
  async buildLibraryFiles(forceRefresh = false): Promise<LibraryFilePayload[]> {
    const lib = await this.refreshLibrary(forceRefresh);
    if (!lib) return [];
    const continueRank = new Map<string, number>();
    lib.continueWatching.forEach((id, idx) => continueRank.set(id, idx));
    const baseMs = Date.now();

    return lib.movies.map((m): LibraryFilePayload => {
      const info = this.movieInfoCache.get(m.id);
      const ext = extensionForContainer(info?.playback.container);
      const name = safeDownloadFilename(m.title, m.year, ext);
      const yearStr = m.year !== undefined ? String(m.year) : "";
      const poster = m.posterUrl ? this.loopbackPosterUrl(m.id) : null;
      const cardBackdropKind = this.artKindFromHostUrl(m.cardBackdropUrl) || this.artKindFromHostUrl(m.backdropUrl);
      const logoKind = this.artKindFromHostUrl(m.logoUrl);
      const backdrop = cardBackdropKind ? (this.loopbackArtUrl(m.id, cardBackdropKind) || "") : "";
      const logo = logoKind ? (this.loopbackArtUrl(m.id, logoKind) || "") : "";
      const cardArt: LibraryCardArt | undefined = (backdrop || logo)
        ? { title: m.title, year: yearStr, poster: poster || "", backdrop, logo }
        : undefined;

      const meta = parseBadgesToMeta(m, info);
      const cwIdx = continueRank.get(m.id);
      const resumeSec = typeof m.resumeSec === "number" && m.resumeSec > 0 ? m.resumeSec : 0;
      const watched = Boolean(m.watched);
      let progress: MovieProgress | null = null;
      if (resumeSec > 0 || watched) {
        progress = {
          positionSec: resumeSec,
          durationSec: m.durationSec ?? null,
          watched,
          playCount: 1,
          lastPlayedAt: cwIdx !== undefined
            ? new Date(baseMs - cwIdx * 60_000).toISOString()
            : (m.addedAt || new Date(baseMs - 86_400_000).toISOString()),
          device: this.hostLabel,
        };
      }

      const episode: EpisodeInfo | null = m.episode
        ? (() => {
          const pipe = m.episode.showKey.indexOf("|");
          const showKey = pipe >= 0 ? m.episode.showKey.slice(0, pipe) : m.episode.showKey;
          const showYear = pipe >= 0 ? m.episode.showKey.slice(pipe + 1) : "";
          return {
            show: m.episode.show,
            showKey,
            showYear,
            season: m.episode.season,
            episode: m.episode.episode,
            ...(m.episode.title ? { episodeTitle: m.episode.title } : {}),
            source: "auto" as const,
          };
        })()
        : null;

      const directors = m.director ? m.director.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const genres = Array.isArray(m.genres) ? m.genres : [];
      const runtimeMin = m.durationSec && m.durationSec > 0 ? Math.round(m.durationSec / 60) : 0;
      const facets: LibraryFacets | undefined = (genres.length || directors.length || runtimeMin > 0 || typeof m.rating === "number")
        ? {
          genres,
          directors,
          runtimeMin,
          ...(typeof m.rating === "number" ? { imdbRating: m.rating } : {}),
        }
        : undefined;

      const searchParts = [
        m.overview,
        m.originalTitle,
        ...genres,
        ...directors,
        ...(m.writers || []),
        ...(m.cast || []),
        ...(m.roles || []).flatMap((r) => [r.name, r.character || ""]),
        ...(m.studios || []),
        ...(m.badges || []),
        m.certification,
      ].filter(Boolean);

      return {
        path: remoteMoviePath(m.id),
        name,
        size: 0,
        modTime: m.addedAt || "",
        isVideo: true,
        cacheKey: `remote:${m.id}`,
        meta,
        override: {
          title: m.title,
          ...(yearStr ? { year: yearStr } : {}),
          ...(m.favorite ? { favorite: true } : {}),
        },
        archived: false,
        favorite: Boolean(m.favorite),
        probing: false,
        posterKey: `remote:${m.id}`,
        poster,
        posterPending: false,
        ...(m.originalTitle ? { originalTitle: m.originalTitle } : {}),
        ...(searchParts.length ? { searchText: searchParts.join(" ").toLowerCase() } : {}),
        ...(cardArt ? { cardArt } : {}),
        ...(facets ? { facets } : {}),
        ...(genres.length ? { genres } : {}),
        ...(directors.length ? { directors } : {}),
        source: "remote",
        episode,
        progress,
      };
    });
  }

  /** Build a MovieDescription from the remote host's cached catalog metadata (works without a local TMDB key). */
  getMovieDescription(title: string, year: string, posterUrl?: string, moviePath?: string): MovieDescription | null {
    if (!this.isEnabled() || !this.moviesById.size) return null;
    let movie: BrowserMovie | undefined;
    const byPathId = parseRemoteMovieId(moviePath);
    if (byPathId) movie = this.moviesById.get(byPathId);
    if (!movie && posterUrl) {
      const m = /\/art\/[A-Za-z0-9_-]+\/poster\/([A-Za-z0-9_-]{1,128})$/.exec(posterUrl);
      if (m) movie = this.moviesById.get(m[1]);
    }
    if (!movie) {
      const normTitle = title.trim().toLowerCase();
      for (const candidate of this.moviesById.values()) {
        if (candidate.episode) continue;
        if (candidate.title.trim().toLowerCase() !== normTitle) continue;
        if (year && candidate.year && String(candidate.year) !== year) continue;
        movie = candidate;
        break;
      }
    }
    if (!movie) return null;
    return this.descriptionFromBrowserMovie(movie);
  }

  getShowDescription(show: string): MovieDescription | null {
    if (!this.isEnabled() || !this.moviesById.size) return null;
    const normShow = show.trim().toLowerCase();
    for (const candidate of this.moviesById.values()) {
      if (!candidate.episode) continue;
      if (candidate.episode.show.trim().toLowerCase() === normShow) {
        return this.descriptionFromBrowserMovie(candidate);
      }
    }
    return null;
  }

  private descriptionFromBrowserMovie(movie: BrowserMovie): MovieDescription | null {
    const backdropKinds: string[] = [];
    for (const raw of [...(movie.backdropUrls || []), movie.backdropUrl]) {
      const kind = this.artKindFromHostUrl(raw);
      if (kind && !backdropKinds.includes(kind)) backdropKinds.push(kind);
    }
    const backdropUrls = backdropKinds
      .map((kind) => this.loopbackArtUrl(movie.id, kind))
      .filter((u): u is string => Boolean(u));
    const cardKind = this.artKindFromHostUrl(movie.cardBackdropUrl);
    const logoKind = this.artKindFromHostUrl(movie.logoUrl);
    const directors = movie.director ? movie.director.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const roles = (movie.roles || []).map((r) => ({ name: r.name, character: r.character || "" }));
    const hasEditorial = Boolean(
      directors.length || movie.writers?.length || roles.length || movie.releaseDate ||
      movie.certification || movie.studios?.length || movie.originalLanguage,
    );
    if (!movie.overview && !backdropUrls.length && !hasEditorial && !(movie.genres?.length)) {
      return null;
    }
    return {
      source: "TMDB",
      ...(movie.originalTitle ? { originalTitle: movie.originalTitle } : {}),
      backdropUrl: backdropUrls[0] || "",
      backdropUrls,
      ...(cardKind ? { cardBackdropUrl: this.loopbackArtUrl(movie.id, cardKind) || "" } : {}),
      ...(logoKind ? { logoUrl: this.loopbackArtUrl(movie.id, logoKind) || "" } : {}),
      overview: movie.overview || "",
      year: movie.year !== undefined ? String(movie.year) : "",
      runtime: movie.durationSec && movie.durationSec > 0 ? Math.round(movie.durationSec / 60) : 0,
      genres: movie.genres ? [...movie.genres] : [],
      cast: movie.cast ? [...movie.cast] : [],
      ...(hasEditorial ? {
        details: {
          directors,
          writers: movie.writers ? [...movie.writers] : [],
          roles,
          releaseDate: movie.releaseDate || "",
          swedishCertification: movie.certification || "",
          studios: movie.studios ? [...movie.studios] : [],
          originalLanguage: movie.originalLanguage || "",
        },
      } : {}),
    };
  }

  /** Acquire a stream lease on the host and expose loopback URLs for mpv + sidecar subtitles. */
  async createPlayerStreams(
    movieId: string,
    info?: BrowserMovieInfo | null,
  ): Promise<{ ok: true; streams: RemotePlayerStreams } | { ok: false; error: string }> {
    const movie = this.moviesById.get(movieId);
    if (!movie) return { ok: false, error: "Movie is no longer on the remote host." };
    await this.ensureProxyServer();
    const port = this.getStreamPort();
    if (!port) return { ok: false, error: "Could not start the local playback proxy." };

    const tokenRes = await this.apiGetJson<{ token?: string; idleTimeoutSec?: number }>(`/api/stream/${movieId}`);
    if (!tokenRes.ok || !tokenRes.data?.token) {
      return {
        ok: false,
        error: !tokenRes.ok
          ? (tokenRes.status === 429
            ? "The remote host is busy streaming to other devices. Try again in a moment."
            : tokenRes.status === 404
              ? "This movie is not available for streaming on the remote host."
              : tokenRes.error)
          : "The remote host did not issue a stream token.",
      };
    }

    const lease: ActivePlaybackLease = {
      movieId,
      remoteToken: tokenRes.data.token,
      tokens: new Set(),
      released: false,
      heartbeatTimer: null,
      lastPositionSec: 0,
      lastDurationSec: movie.durationSec,
      lastStatus: "playing",
      lastSentAt: 0,
      sentEnded: false,
      renewingToken: null,
      subtitleCache: new Map(),
    };
    this.activeLeases.add(lease);

    const ext = extensionForContainer(info?.playback.container);
    const filename = safeDownloadFilename(movie.title, movie.year, ext);
    const movieUrl = this.registerLoopbackTarget(lease, "movie", filename);
    const movieToken = [...lease.tokens][0];
    const canSelectQuality = (info?.delivery ?? movie.delivery) === "hls";
    const urlForQuality = (quality: string, startSec?: number): string | null => {
      if (lease.released || !isValidRemoteStreamQuality(quality)) return null;
      if (quality === "original") return movieUrl;
      if (!canSelectQuality || !movieToken || !this.proxyPort) return null;
      const params = new URLSearchParams();
      params.set("quality", quality);
      if (typeof startSec === "number" && Number.isFinite(startSec) && startSec > 0) {
        params.set("start", Math.min(86400, startSec).toFixed(3));
      }
      return `http://127.0.0.1:${this.proxyPort}/stream/${movieToken}/hls/master.m3u8?${params.toString()}`;
    };

    // Embedded MKV/MP4 subtitles play directly from the original stream; only register external sidecar subs (id "scN").
    const subtitles: RemotePlayerSubtitle[] = [];
    for (const sub of info?.subtitleTracks || []) {
      if (!sub || !sub.available || !/^sc\d+$/.test(sub.id)) continue;
      const subFile = `${sub.id}.vtt`;
      const subUrl = this.registerLoopbackTarget(lease, "subtitle", subFile, sub.id);
      subtitles.push({
        url: subUrl,
        name: subFile,
        title: sub.label || sub.language || subFile,
        ...(sub.language ? { lang: sub.language } : {}),
      });
    }

    const sendLeaseUpdate = (stop: boolean, includeProgress: boolean) => {
      const payload: Record<string, unknown> = { token: lease.remoteToken, stop };
      if (includeProgress && lease.lastPositionSec > 0) {
        payload.positionSec = lease.lastPositionSec;
        payload.durationSec = lease.lastDurationSec && lease.lastDurationSec > 0 ? lease.lastDurationSec : 0;
        payload.status = lease.lastStatus;
      }
      void this.apiPostJson("/api/playback", payload).catch(() => undefined);
    };

    const intervalMs = Math.max(5_000, Math.min(this.heartbeatMs, Math.floor(((tokenRes.data.idleTimeoutSec || 30) * 1000) / 2)));
    lease.heartbeatTimer = setInterval(() => {
      if (lease.released) return;
      sendLeaseUpdate(false, lease.lastPositionSec > 0);
    }, intervalMs);
    lease.heartbeatTimer.unref();

    const onProgress = (positionSec: number, durationSec: number | null, ended: boolean, final: boolean, paused: boolean) => {
      if (lease.released) return;
      const pos = Number.isFinite(positionSec) && positionSec > 0 ? positionSec : 0;
      const dur = typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
        ? durationSec
        : lease.lastDurationSec;
      const status: "playing" | "paused" | "ended" = ended ? "ended" : paused ? "paused" : "playing";
      lease.lastPositionSec = pos;
      lease.lastDurationSec = dur;
      lease.lastStatus = status;

      // Keep local view of remote movie progress fresh right away.
      const cached = this.moviesById.get(movieId);
      if (cached) {
        if (ended) {
          cached.watched = true;
          delete cached.resumeSec;
        } else if (pos > 0) {
          cached.resumeSec = pos;
        }
        if (dur && dur > 0) cached.durationSec = dur;
      }

      if (ended && lease.sentEnded) return;
      const now = Date.now();
      if (!final && !ended && now - lease.lastSentAt < PROGRESS_MIN_INTERVAL_MS) return;
      lease.lastSentAt = now;
      if (ended) lease.sentEnded = true;
      sendLeaseUpdate(false, pos > 0);
    };

    const release = () => {
      this.releaseLease(lease);
    };

    return {
      ok: true,
      streams: {
        url: movieUrl,
        filename,
        subtitles,
        canSelectQuality,
        urlForQuality,
        onProgress,
        release,
      },
    };
  }

  private registerLoopbackTarget(
    session: ActivePlaybackLease,
    kind: "movie" | "subtitle",
    filename: string,
    trackId?: string,
  ): string {
    const token = crypto.randomBytes(18).toString("base64url");
    const encodedName = encodeRemotePath(filename);
    session.tokens.add(token);
    this.streamTokens.set(token, {
      kind,
      movieId: session.movieId,
      encodedName,
      ...(trackId ? { trackId } : {}),
      session,
      responses: new Set(),
    });
    return `http://127.0.0.1:${this.proxyPort}/stream/${token}/${encodedName}`;
  }

  private releaseLease(lease: ActivePlaybackLease): void {
    if (lease.released) return;
    lease.released = true;
    if (lease.heartbeatTimer) {
      clearInterval(lease.heartbeatTimer);
      lease.heartbeatTimer = null;
    }
    this.activeLeases.delete(lease);
    for (const token of lease.tokens) {
      const entry = this.streamTokens.get(token);
      this.streamTokens.delete(token);
      entry?.responses.forEach((res) => res.destroy());
    }
    lease.tokens.clear();
    lease.subtitleCache.clear();

    if (this.origin && lease.remoteToken) {
      const payload: Record<string, unknown> = { token: lease.remoteToken, stop: true };
      if (lease.lastPositionSec > 0 && !lease.sentEnded) {
        payload.positionSec = lease.lastPositionSec;
        payload.durationSec = lease.lastDurationSec && lease.lastDurationSec > 0 ? lease.lastDurationSec : 0;
        payload.status = lease.lastStatus;
      }
      void this.apiPostJson("/api/playback", payload).catch(() => undefined);
    }
  }

  private releaseAllLeases(): void {
    for (const lease of [...this.activeLeases]) {
      this.releaseLease(lease);
    }
  }

  private async renewRemoteStreamToken(lease: ActivePlaybackLease): Promise<string | null> {
    if (lease.released) return null;
    if (lease.renewingToken) return lease.renewingToken;
    const run = (async (): Promise<string | null> => {
      const res = await this.apiGetJson<{ token?: string }>(`/api/stream/${lease.movieId}`);
      if (!res.ok || !res.data?.token || lease.released) return null;
      lease.remoteToken = res.data.token;
      return lease.remoteToken;
    })();
    lease.renewingToken = run;
    try {
      return await run;
    } finally {
      if (lease.renewingToken === run) lease.renewingToken = null;
    }
  }

  private clearArtCache(): void {
    this.artCache.clear();
    this.artCacheBytes = 0;
  }

  private cacheArt(key: string, entry: ArtCacheEntry): void {
    if (entry.data.length > MAX_ART_BYTES) return;
    const prev = this.artCache.get(key);
    if (prev) {
      this.artCacheBytes -= prev.data.length;
      this.artCache.delete(key);
    }
    while (this.artCache.size >= MAX_ART_CACHE_ITEMS || this.artCacheBytes + entry.data.length > MAX_ART_CACHE_BYTES) {
      const oldest = this.artCache.keys().next().value;
      if (!oldest) break;
      const old = this.artCache.get(oldest);
      this.artCache.delete(oldest);
      if (old) this.artCacheBytes -= old.data.length;
    }
    this.artCache.set(key, entry);
    this.artCacheBytes += entry.data.length;
  }

  private async ensureProxyServer(): Promise<number> {
    if (this.proxyServer?.listening && this.proxyPort > 0) return this.proxyPort;
    if (this.proxyStartPromise) return this.proxyStartPromise;
    this.artToken = crypto.randomBytes(18).toString("base64url");
    this.proxyStartPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleLoopbackRequest(req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain" }).end("Bad Gateway");
          } else if (!res.destroyed) {
            res.destroy();
          }
        });
      });
      server.once("error", (err) => {
        this.proxyStartPromise = null;
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        this.proxyServer = server;
        this.proxyPort = addr.port;
        this.proxyStartPromise = null;
        resolve(addr.port);
      });
    });
    return this.proxyStartPromise;
  }

  private closeProxyServer(): void {
    const server = this.proxyServer;
    this.proxyServer = null;
    this.proxyPort = 0;
    if (server) {
      try { server.close(); server.closeAllConnections?.(); } catch { /* ignore */ }
    }
  }

  private async handleLoopbackRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const boundPort = req.socket?.localPort || this.proxyPort;
    if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
      return;
    }
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" }).end("Method Not Allowed");
      return;
    }
    const rawPath = (req.url || "/").split("?", 1)[0];

    // 1. Artwork routes (/art/<artToken>/poster/<id> or /art/<artToken>/art/<id>/<kind>)
    const posterMatch = /^\/art\/([A-Za-z0-9_-]+)\/poster\/([A-Za-z0-9_-]{1,128})$/.exec(rawPath);
    if (posterMatch) {
      if (posterMatch[1] !== this.artToken) {
        res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
        return;
      }
      await this.proxyArtwork(`poster:${posterMatch[2]}`, `/api/poster/${posterMatch[2]}`, method === "HEAD", res);
      return;
    }
    const artMatch = /^\/art\/([A-Za-z0-9_-]+)\/art\/([A-Za-z0-9_-]{1,128})\/([a-z0-9-]+)$/.exec(rawPath);
    if (artMatch) {
      if (artMatch[1] !== this.artToken || !ART_KIND_RE.test(artMatch[3])) {
        res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
        return;
      }
      await this.proxyArtwork(`art:${artMatch[2]}:${artMatch[3]}`, `/api/art/${artMatch[2]}/${artMatch[3]}`, method === "HEAD", res);
      return;
    }

    // 2. Playback HLS routes (/stream/<token>/hls/<subPath>)
    const hlsMatch = /^\/stream\/([A-Za-z0-9_-]+)\/hls\/([A-Za-z0-9._/-]+)$/.exec(rawPath);
    if (hlsMatch) {
      const entry = this.streamTokens.get(hlsMatch[1]);
      const subPath = hlsMatch[2];
      if (!entry || entry.session.released || entry.kind !== "movie" || subPath.includes("..") || subPath.startsWith("/")) {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
        return;
      }
      const qIdx = (req.url || "").indexOf("?");
      const search = qIdx >= 0 ? (req.url || "").slice(qIdx) : "";
      await this.proxyHls(entry, subPath, search, req, res);
      return;
    }

    // 3. Playback media & subtitle routes (/stream/<token>/<encodedName>)
    const streamMatch = /^\/stream\/([A-Za-z0-9_-]+)\/([^/]+)$/.exec(rawPath);
    if (!streamMatch) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    const entry = this.streamTokens.get(streamMatch[1]);
    if (!entry || entry.session.released || streamMatch[2] !== entry.encodedName) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    if (entry.kind === "subtitle") {
      await this.proxySubtitle(entry, method === "HEAD", res);
      return;
    }
    await this.proxyMediaRange(entry, req, res);
  }

  private async proxyArtwork(cacheKey: string, upstreamPath: string, headOnly: boolean, res: http.ServerResponse): Promise<void> {
    const cached = this.artCache.get(cacheKey);
    if (cached) {
      // Refresh LRU position
      this.artCache.delete(cacheKey);
      this.artCache.set(cacheKey, cached);
      res.writeHead(200, {
        "Content-Type": cached.contentType,
        "Content-Length": cached.data.length,
        "Cache-Control": "private, max-age=300",
      });
      res.end(headOnly ? undefined : cached.data);
      return;
    }
    const fetchOnce = async (allowRetry: boolean): Promise<UpstreamResponse | null> => {
      if (!this.sessionCookie && this.rememberCookie) await this.ensureSession();
      const up = await this.requestBuffered("GET", upstreamPath, {
        headers: { Cookie: this.cookieHeader() },
        maxBytes: MAX_ART_BYTES,
      });
      if (up.status === 401 && allowRetry && this.rememberCookie) {
        if (await this.ensureSession()) return fetchOnce(false);
      }
      return up;
    };
    const up = await fetchOnce(true).catch(() => null);
    if (!up || up.status !== 200) {
      res.writeHead(up?.status === 404 ? 404 : 502, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    const contentType = String(up.headers["content-type"] || "image/jpeg");
    this.cacheArt(cacheKey, { contentType, data: up.body });
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": up.body.length,
      "Cache-Control": "private, max-age=300",
    });
    res.end(headOnly ? undefined : up.body);
  }

  private async proxySubtitle(entry: LoopbackStreamEntry, headOnly: boolean, res: http.ServerResponse): Promise<void> {
    const trackId = entry.trackId;
    if (!trackId) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    const cached = entry.session.subtitleCache.get(trackId);
    if (cached) {
      res.writeHead(200, { "Content-Type": cached.contentType, "Content-Length": cached.body.length });
      res.end(headOnly ? undefined : cached.body);
      return;
    }
    const fetchSub = async (allowRetry: boolean): Promise<UpstreamResponse | null> => {
      const upPath = `/s/${entry.session.remoteToken}/subs/${entry.movieId}/${trackId}.vtt`;
      const up = await this.requestBuffered("GET", upPath, {
        headers: { Cookie: this.cookieHeader() },
        maxBytes: 4 * 1024 * 1024,
      });
      if ((up.status === 401 || up.status === 403) && allowRetry) {
        if (up.status === 401) await this.ensureSession();
        const renewed = await this.renewRemoteStreamToken(entry.session);
        if (renewed) return fetchSub(false);
      }
      return up;
    };
    const up = await fetchSub(true).catch(() => null);
    if (!up || up.status !== 200) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    const contentType = String(up.headers["content-type"] || "text/vtt; charset=utf-8");
    entry.session.subtitleCache.set(trackId, { contentType, body: up.body });
    res.writeHead(200, { "Content-Type": contentType, "Content-Length": up.body.length });
    res.end(headOnly ? undefined : up.body);
  }

  private async proxyMediaRange(entry: LoopbackStreamEntry, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    entry.responses.add(res);
    res.once("close", () => entry.responses.delete(res));

    const method = (req.method || "GET").toUpperCase() === "HEAD" ? "HEAD" : "GET";
    const rawRange = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
    const rangeHeader = rawRange && RANGE_RE.test(rawRange) ? rawRange : "";
    const ifRangeHeader = typeof req.headers["if-range"] === "string" ? req.headers["if-range"].trim() : "";

    const openUpstream = (allowRetry: boolean): Promise<void> => new Promise((resolve) => {
      if (res.destroyed || entry.session.released || !this.origin) {
        if (!res.headersSent && !res.destroyed) res.writeHead(404).end();
        resolve();
        return;
      }
      const upPath = `/s/${entry.session.remoteToken}/file/${entry.movieId}`;
      const parsed = new URL(upPath, this.origin);
      const isHttps = parsed.protocol === "https:";
      const mod = isHttps ? https : http;
      const headers: Record<string, string> = {
        Cookie: this.cookieHeader(),
        "Accept-Encoding": "identity",
      };
      if (rangeHeader) headers.Range = rangeHeader;
      if (ifRangeHeader) headers["If-Range"] = ifRangeHeader;

      const upReq = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          method,
          path: parsed.pathname,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers,
          timeout: STREAM_HEADER_TIMEOUT_MS,
        },
        (upRes) => {
          upReq.setTimeout(0);
          upRes.socket?.setTimeout(0);
          this.absorbCookies(upRes.headers);

          const status = upRes.statusCode || 502;
          if ((status === 401 || status === 403) && allowRetry && !res.destroyed && !entry.session.released) {
            upRes.resume();
            void (async () => {
              if (status === 401) await this.ensureSession();
              const renewed = await this.renewRemoteStreamToken(entry.session);
              if (renewed) {
                await openUpstream(false);
              } else if (!res.headersSent && !res.destroyed) {
                res.writeHead(status, { "Content-Type": "text/plain" }).end("Unauthorized");
              }
              resolve();
            })();
            return;
          }

          if (res.destroyed || entry.session.released) {
            upRes.destroy();
            resolve();
            return;
          }

          const outHeaders: http.OutgoingHttpHeaders = {};
          for (const key of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
            const val = upRes.headers[key];
            if (val !== undefined) outHeaders[key] = val;
          }
          res.writeHead(status, outHeaders);
          if (method === "HEAD") {
            upRes.resume();
            res.end();
            resolve();
            return;
          }
          const abortUpstream = () => {
            if (!upRes.destroyed) upRes.destroy();
            if (!upReq.destroyed) upReq.destroy();
          };
          res.once("close", abortUpstream);
          upRes.on("error", () => {
            if (!res.destroyed) res.destroy();
            resolve();
          });
          res.once("finish", () => resolve());
          res.once("close", () => resolve());
          upRes.pipe(res);
        },
      );

      const abortBeforeHeaders = () => {
        if (!upReq.destroyed) upReq.destroy();
        resolve();
      };
      res.once("close", abortBeforeHeaders);
      upReq.once("response", () => res.removeListener("close", abortBeforeHeaders));
      upReq.on("timeout", () => upReq.destroy(new Error("Remote host media read timed out")));
      upReq.on("error", () => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { "Content-Type": "text/plain" }).end("Bad Gateway");
        } else if (!res.destroyed) {
          res.destroy();
        }
        resolve();
      });
      upReq.end();
    });

    await openUpstream(true);
  }

  private async proxyHls(
    entry: LoopbackStreamEntry,
    subPath: string,
    search: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    entry.responses.add(res);
    res.once("close", () => entry.responses.delete(res));

    const method = (req.method || "GET").toUpperCase() === "HEAD" ? "HEAD" : "GET";
    const openUpstream = (allowRetry: boolean): Promise<void> => new Promise((resolve) => {
      if (res.destroyed || entry.session.released || !this.origin) {
        if (!res.headersSent && !res.destroyed) res.writeHead(404).end();
        resolve();
        return;
      }
      const upPath = `/s/${entry.session.remoteToken}/hls/${entry.movieId}/${subPath}${search}`;
      const parsed = new URL(upPath, this.origin);
      const isHttps = parsed.protocol === "https:";
      const mod = isHttps ? https : http;
      const headers: Record<string, string> = {
        Cookie: this.cookieHeader(),
        "Accept-Encoding": "identity",
      };

      const upReq = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          method,
          path: parsed.pathname + parsed.search,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers,
          timeout: HLS_HEADER_TIMEOUT_MS,
        },
        (upRes) => {
          upReq.setTimeout(0);
          upRes.socket?.setTimeout(0);
          this.absorbCookies(upRes.headers);

          const status = upRes.statusCode || 502;
          if ((status === 401 || status === 403) && allowRetry && !res.destroyed && !entry.session.released) {
            upRes.resume();
            void (async () => {
              if (status === 401) await this.ensureSession();
              const renewed = await this.renewRemoteStreamToken(entry.session);
              if (renewed) {
                await openUpstream(false);
              } else if (!res.headersSent && !res.destroyed) {
                res.writeHead(status, { "Content-Type": "text/plain" }).end("Unauthorized");
              }
              resolve();
            })();
            return;
          }

          if (res.destroyed || entry.session.released) {
            upRes.destroy();
            resolve();
            return;
          }

          const outHeaders: http.OutgoingHttpHeaders = {};
          for (const key of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"]) {
            const val = upRes.headers[key];
            if (val !== undefined) outHeaders[key] = val;
          }
          res.writeHead(status, outHeaders);
          if (method === "HEAD") {
            upRes.resume();
            res.end();
            resolve();
            return;
          }
          const abortUpstream = () => {
            if (!upRes.destroyed) upRes.destroy();
            if (!upReq.destroyed) upReq.destroy();
          };
          res.once("close", abortUpstream);
          upRes.on("error", () => {
            if (!res.destroyed) res.destroy();
            resolve();
          });
          res.once("finish", () => resolve());
          res.once("close", () => resolve());
          upRes.pipe(res);
        },
      );

      const abortBeforeHeaders = () => {
        if (!upReq.destroyed) upReq.destroy();
        resolve();
      };
      res.once("close", abortBeforeHeaders);
      upReq.once("response", () => res.removeListener("close", abortBeforeHeaders));
      upReq.on("timeout", () => upReq.destroy(new Error("Remote host HLS read timed out")));
      upReq.on("error", () => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { "Content-Type": "text/plain" }).end("Bad Gateway");
        } else if (!res.destroyed) {
          res.destroy();
        }
        resolve();
      });
      upReq.end();
    });

    await openUpstream(true);
  }

  close(): void {
    this.releaseAllLeases();
    this.closeProxyServer();
    this.clearArtCache();
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
  }
}

const defaultManager = new RemoteHostManager();

export const isRemoteHostEnabled = (): boolean => defaultManager.isEnabled();
export const getRemoteHostState = (): RemoteHostState => defaultManager.getState();
export const connectRemoteHost = (url: string, password: string): Promise<RemoteHostActionResponse> =>
  defaultManager.connect(url, password);
export const disconnectRemoteHost = (): Promise<RemoteHostActionResponse> => defaultManager.disconnect();
export const testRemoteHost = (): Promise<RemoteHostActionResponse> => defaultManager.testConnection();
export const getRemoteLibraryFiles = (forceRefresh = false): Promise<LibraryFilePayload[]> =>
  defaultManager.buildLibraryFiles(forceRefresh);
export const getCachedRemoteMovie = (movieId: string): BrowserMovie | null =>
  defaultManager.getCachedMovie(movieId);
export const fetchRemoteMovieInfo = (movieId: string): Promise<BrowserMovieInfo | null> =>
  defaultManager.fetchMovieInfo(movieId);
export const setRemoteMovieFavorite = (moviePath: string, favorite: boolean): Promise<{ ok: boolean; favorite?: boolean; error?: string }> => {
  const id = parseRemoteMovieId(moviePath);
  if (!id) return Promise.resolve({ ok: false, error: "Invalid remote movie path" });
  return defaultManager.setFavorite(id, favorite);
};
export const getRemoteMovieDescription = (title: string, year: string, posterUrl?: string, moviePath?: string): MovieDescription | null =>
  defaultManager.getMovieDescription(title, year, posterUrl, moviePath);
export const getRemoteShowDescription = (show: string): MovieDescription | null =>
  defaultManager.getShowDescription(show);
export const createRemotePlayerStreams = (
  movieId: string,
  info?: BrowserMovieInfo | null,
): Promise<{ ok: true; streams: RemotePlayerStreams } | { ok: false; error: string }> =>
  defaultManager.createPlayerStreams(movieId, info);
export const getRemoteStreamPort = (): number => defaultManager.getStreamPort();
export const isPermittedRemoteStreamUrl = (url: string, kind: "movie" | "subtitle"): boolean =>
  defaultManager.isPermittedStreamUrl(url, kind);
export const closeRemoteHost = (): void => defaultManager.close();
