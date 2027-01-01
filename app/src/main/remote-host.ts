/**
 * Remote Host client (HTTPS Web Share Gateway): lets one Lumex desktop app connect to another
 * machine running Lumex Browser Web Share (Caddy -> gateway -> host), browse every movie exposed
 * by that host (Drive + host-local files), and direct-play original files through a sandbox-safe
 * loopback HTTP proxy (`127.0.0.1`).
 *
 * Security model:
 * - Only HTTPS gateway origins are accepted (plain HTTP is rejected outside unit tests).
 * - The shared password is never stored; only the gateway's `__Host-lumex_remember` cookie is
 *   persisted, encrypted via Electron `safeStorage` (macOS Keychain / Windows DPAPI).
 * - Auth cookies never leave Electron's main process: the renderer loads artwork and the sandboxed
 *   native player (`mpv`) streams media exclusively from `127.0.0.1` with opaque per-session tokens.
 *
 * Connection model: `link` says whether the host answers. A failed request only asks for a recheck
 * (`noteFailure` -> `probe`); the outcome of a probe or library load is what moves the status, through
 * `applyOutcome`. While the host is away one background loop (`scheduleRetry` -> `attempt`) keeps trying.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { diagnosticLog } from "./diagnostic-log";
import { encodeRemotePath, getDataDir } from "./config";
import { writeJsonAtomicOrThrow } from "./json-file";
import { isLabEnabled, labDisabledError } from "./labs";
import { defaultSecretStore, type SecretStore } from "./secret-store";
import { sameLanguage } from "./movie-playback-settings";
import { PagedSubtitleTrack, parseHostVtt, type SubtitleCue } from "./paged-subtitles";
import { parseQuality } from "./web-share-hls-playlist";
import { MOVIE_ID_RE } from "./web-share-sanitize";
import type { BrowserLibrary, BrowserMovie, BrowserMovieInfo } from "../shared/web-share-browser";
import type {
  CopyUrlRequest,
  EpisodeInfo,
  LibraryCardArt,
  LibraryFacets,
  LibraryFilePayload,
  MediaMeta,
  MovieDescription,
  MovieProgress,
  RemoteHostActionResponse,
  RemoteHostAuto,
  RemoteHostState,
  RemoteHostStatus,
  RemotePlaybackConnection,
} from "../shared/types";

const CONFIG_FILE = "remote-host.json";
const COOKIE_SESSION = "__Host-lumex_session";
const COOKIE_REMEMBER = "__Host-lumex_remember";
const COOKIE_PRELOGIN = "__Host-lumex_prelogin";
const CSRF_HEADER = "x-lumex-csrf";
const REMOTE_PATH_PREFIX = "remote/";
const ART_KIND_RE = /^(?:backdrop(?:-[1-4])?|card-backdrop|logo|cast-(?:\d|1[01]))$/;
const RANGE_RE = /^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/;
const BYTE_RANGE_PARSE_RE = /^bytes=(\d{1,15})-(\d{0,15})$/;
const CONTENT_RANGE_PARSE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;
const LEASE_HEARTBEAT_MS = 15_000;
const PROGRESS_MIN_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 20_000;
const STREAM_HEADER_TIMEOUT_MS = 25_000;
/** What the player may see of the host's answer to a media request. */
const MEDIA_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"] as const;
const HLS_HEADER_TIMEOUT_MS = 60_000;
/** The host's page length for embedded subtitles (SUBTITLE_PAGE_SEC in web-share-hls.ts). */
const SUBTITLE_PAGE_SEC = 30;
const SUBTITLE_PAGE_TIMEOUT_MS = 20_000;
/** A host reads a whole track from its own disk with FFmpeg when the movie has no subtitle index. */
const SUBTITLE_TRACK_TIMEOUT_MS = 120_000;
const UNKNOWN_DURATION_SEC = 6 * 3600;
const QUALITY_CHECK_MS = 15_000; // the gateway gives up on the host after the same time
const LEASE_HEAD_CACHE_BYTES = 1024 * 1024; // 1 MiB in-memory head buffer per active lease
const LEASE_TAIL_CACHE_BYTES = 512 * 1024;  // 512 KiB in-memory tail buffer for MKV Cues / MP4 moov
const HLS_SUBPATH_RE = /^hls\/([A-Za-z0-9._/-]+)$/;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_LOGIN_HTML_BYTES = 256 * 1024;
const MAX_ART_BYTES = 8 * 1024 * 1024;
const MAX_ART_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ART_CACHE_ITEMS = 200;
const LIBRARY_STALE_MS = 30_000;
const STREAM_KEEPALIVE_MS = 10_000; // a host that vanished mid-stream then shows up as a socket error
const RATE_WINDOW_MS = 4_000;
const RATE_IDLE_MS = 2_000; // no bytes for this long means the player's buffer is full, not a slow link
const MAX_UNLOCK_ATTEMPTS = 5;
const MAX_SAVED_HOSTS = 20;

const DEFAULT_TIMINGS = {
  /** Wait before rechecking a failed request, so one hiccup never shows as a lost connection. */
  confirmMs: 750,
  retryMs: [2_000, 4_000, 8_000, 15_000, 30_000] as readonly number[],
  unreachableMs: 30_000,
  /** Idle check while connected; skipped when other traffic succeeded recently. */
  idleCheckMs: 30_000,
  probeTimeoutMs: 8_000,
  /** Shorter when only asking whether a saved host is there. */
  checkTimeoutMs: 4_000,
  /** How long Play waits for a recheck while the host is away. */
  playRecheckMs: 2_500,
  /** Longest wait for the host when leaving or forgetting it. */
  leaveMs: 4_000,
};

/** Result of asking the host whether it is there and still accepts this device. */
type HostOutcome = "ok" | "lost" | "host-off" | "signed-out";

/** The credentials one request carried, so its response can only replace those same values. */
interface SentCookies {
  epoch: number;
  session: string;
  remember: string;
  header: string;
}

interface StoredRemoteHostConfig {
  version: 1;
  enabled: boolean;
  url: string;
  rememberCookieEnc?: string;
  /** Hosts used before, newest first, with the sign-ins that still work there. */
  saved?: Array<{ url: string; rememberCookieEnc?: string; lastConnectedAt?: string }>;
}

/** A host this computer used before and is not connected to now. */
interface SavedHost {
  origin: string;
  hostLabel: string;
  /** The sign-in, encrypted for disk and, when it was needed this run, in plain text. Either can be missing. */
  enc: string;
  cookie: string;
  lastConnectedAt: string | null;
}

export interface RemoteHostOptions {
  dataDir?: () => string;
  secretStore?: SecretStore;
  allowInsecureForTests?: boolean;
  heartbeatMs?: number;
  /** Computer name shown in the host's list of remembered devices. */
  deviceName?: string;
  timings?: Partial<typeof DEFAULT_TIMINGS>;
}

export interface RemotePlayerSubtitle {
  url: string;
  name: string;
  title: string;
  lang?: string;
}

/** A text track inside the movie, for a converted quality, which carries no subtitles. */
export interface RemoteEmbeddedSubtitle {
  url: string;
  /** Unique among the movie's subtitles; identifies the track in mpv's track list. */
  title: string;
  lang?: string;
  forced: boolean;
  /** Position among the movie's subtitle tracks, and among those in the same language. */
  ordinal: number;
  languageOrdinal: number;
}

export interface RemotePlayerStreams {
  url: string;
  filename: string;
  subtitles: RemotePlayerSubtitle[];
  embeddedSubtitles: RemoteEmbeddedSubtitle[];
  /** True when the remote host can transcode this movie over HLS (enables in-player quality menu). */
  canSelectQuality?: boolean;
  /** Resolve the loopback stream URL for a quality ("original" -> direct file; others -> proxied HLS). */
  urlForQuality?: (quality: string, startSec?: number) => string | null;
  /** The quality to start in: the one asked for, or "original" when the host can't convert this movie. */
  startQuality: string;
  /** Whether the host can serve this quality now. On success the host has started converting at `startSec`. */
  checkQuality: (quality: string, startSec?: number, signal?: AbortSignal) => Promise<boolean>;
  onProgress: (positionSec: number, durationSec: number | null, ended: boolean, final: boolean, paused: boolean) => void;
  release: () => void;
  /** Live link to the host for the player's info popup. Cheap; safe to poll once a second. */
  connection?: () => RemotePlaybackConnection;
}

/** Valid in-player remote stream quality: "original", "1080p", "720p", or "<2..100>mbps". */
export function isValidRemoteStreamQuality(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value !== "auto" && parseQuality(value) !== null;
}

interface LoopbackStreamEntry {
  kind: "movie" | "subtitle";
  movieId: string;
  encodedName: string;
  trackId?: string;
  /** Serves an embedded track page by page instead of passing on the host's file. */
  paged?: PagedSubtitleTrack;
  session: ActivePlaybackLease;
  responses: Set<http.ServerResponse>;
}

interface LeaseMediaMeta {
  totalSize: number;
  contentType: string;
  etag?: string;
  lastModified?: string;
}

interface LeaseHeadBuffer {
  chunks: Buffer[];
  receivedBytes: number;
  done: boolean;
  failed: boolean;
  data: Buffer | null;
  waiters: Array<{ needBytes: number; resolve: () => void }>;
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
  mediaMeta: LeaseMediaMeta | null;
  headBuffer: LeaseHeadBuffer | null;
  headWarmPromise: Promise<void> | null;
  tailCache: { start: number; data: Buffer } | null;
  tailWarmPromise: Promise<void> | null;
  warmRequests: Set<http.ClientRequest>;
  /** Recent [time, bytes] received from the host, for the player's info popup. */
  received: Array<[number, number]>;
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

/** Computer name for the host's device list, without the ".local" or domain part. */
function defaultDeviceName(): string {
  try { return os.hostname().split(".", 1)[0]; } catch { return ""; }
}

/** The gateway's own "browser streaming is off" answer, as opposed to a 503 from a proxy in front of it. */
function isLumexUnavailable(res: UpstreamResponse): boolean {
  return res.status === 503 && jsonErrorCode(res) === "unavailable";
}

function jsonErrorCode(res: UpstreamResponse): string {
  try { return String((JSON.parse(res.body.toString("utf8")) as { error?: unknown })?.error || ""); } catch { return ""; }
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

function parseByteRange(rangeHeader: string): { start: number; end: number | null } | null {
  const m = BYTE_RANGE_PARSE_RE.exec(rangeHeader);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : null;
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (end !== null && (!Number.isSafeInteger(end) || end < start)) return null;
  return { start, end };
}

function parseContentRange(header: string | undefined): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const m = CONTENT_RANGE_PARSE_RE.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (start < 0 || end < start || total <= end) return null;
  return { start, end, total };
}

export class RemoteHostManager {
  private readonly getDir: () => string;
  private readonly secrets: SecretStore;
  private readonly allowInsecure: boolean;
  private readonly heartbeatMs: number;
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  // Small requests have their own sockets, so stalled artwork or streams never hold up a connection check.
  private readonly httpsControlAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
  private readonly httpControlAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  private readonly timings: typeof DEFAULT_TIMINGS;
  private readonly deviceName: string;

  private configLoaded = false;
  private enabled = false;
  private origin = "";
  private hostLabel = "";
  private sessionCookie = "";
  private rememberCookie = "";
  private csrfToken = "";
  private needsAuth = false;
  /** Encrypted cookie from disk that could not be decrypted yet. Never overwritten by an empty value. */
  private lockedCookieEnc = "";
  private unlockFailures = 0;
  /** The cookie that is safely on disk, and its encrypted form. */
  private storedCookie = "";
  private storedCookieEnc = "";
  private savedHosts: SavedHost[] = [];
  /** Decided by RemoteHostPicker and only passed on here, so the UI gets one state. */
  private auto: RemoteHostAuto = { enabled: false, order: [], wake: false, canWake: false };

  private link: "connecting" | "connected" | "lost" | "host-off" = "connecting";
  private unreachable = false;
  /** Bumped on sign-in and disconnect; answers to older requests are ignored. */
  private epoch = 0;
  private closed = false;
  private disconnecting = false;
  private lastOkAtMs = 0;
  private lastCheckAtMs = 0;
  private latencyMs: number | null = null;
  private retryCount = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private confirmTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private unreachableTimer: NodeJS.Timeout | null = null;
  private probeInFlight: Promise<HostOutcome> | null = null;
  private attemptInFlight: Promise<HostOutcome> | null = null;
  private stateListeners = new Set<(state: RemoteHostState) => void>();
  private lastStateKey = "";
  private artFailed = false;
  private artRevision = 0;

  private lastSyncedAt: string | null = null;
  private lastFetchedMs = 0;

  private library: BrowserLibrary | null = null;
  private moviesById = new Map<string, BrowserMovie>();
  private movieInfoCache = new Map<string, BrowserMovieInfo>();
  private movieInfoInFlight = new Map<string, Promise<BrowserMovieInfo | null>>();

  private sessionRestoreInFlight: Promise<HostOutcome> | null = null;
  private libraryFetchInFlight: Promise<HostOutcome> | null = null;

  private proxyServer: http.Server | null = null;
  private proxyPort = 0;
  private proxyStartPromise: Promise<number> | null = null;
  private artToken = crypto.randomBytes(18).toString("base64url");
  private streamTokens = new Map<string, LoopbackStreamEntry>();
  private activeLeases = new Set<ActivePlaybackLease>();
  /** Stop messages the host has not answered yet; until then it may count those streams as running. */
  private pendingStops = new Set<Promise<unknown>>();

  private artCache = new Map<string, ArtCacheEntry>();
  private artCacheBytes = 0;

  constructor(opts: RemoteHostOptions = {}) {
    this.getDir = opts.dataDir ?? getDataDir;
    this.secrets = opts.secretStore ?? defaultSecretStore();
    this.allowInsecure = Boolean(opts.allowInsecureForTests);
    this.heartbeatMs = opts.heartbeatMs ?? LEASE_HEARTBEAT_MS;
    this.timings = { ...DEFAULT_TIMINGS, ...opts.timings };
    this.deviceName = [...(opts.deviceName ?? defaultDeviceName()).trim()].slice(0, 64).join("");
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
      if (!raw || typeof raw !== "object") return;
      for (const item of Array.isArray(raw.saved) ? raw.saved.slice(0, MAX_SAVED_HOSTS) : []) {
        const host = normalizeRemoteHostUrl(typeof item?.url === "string" ? item.url : "", this.allowInsecure);
        if (!host.ok || this.savedHosts.some((h) => h.origin === host.origin)) continue;
        this.savedHosts.push({
          origin: host.origin,
          hostLabel: host.hostLabel,
          enc: typeof item.rememberCookieEnc === "string" ? item.rememberCookieEnc : "",
          cookie: "",
          lastConnectedAt: typeof item.lastConnectedAt === "string" && Number.isFinite(Date.parse(item.lastConnectedAt)) ? item.lastConnectedAt : null,
        });
      }
      if (raw.enabled !== true || typeof raw.url !== "string") return;
      const normalized = normalizeRemoteHostUrl(raw.url, this.allowInsecure);
      if (!normalized.ok) return;
      this.enabled = true;
      this.origin = normalized.origin;
      this.hostLabel = normalized.hostLabel;
      this.savedHosts = this.savedHosts.filter((h) => h.origin !== this.origin);
      if (typeof raw.rememberCookieEnc === "string" && raw.rememberCookieEnc) {
        this.lockedCookieEnc = raw.rememberCookieEnc;
        this.unlockStoredCookie();
      } else {
        this.needsAuth = true;
      }
    } catch {
      // Ignore unreadable config file; user can reconnect from Settings.
    }
  }

  /** Decrypt the cookie from disk. The keychain can be locked or not ready yet, so a failure is retried later. */
  private unlockStoredCookie(): void {
    if (!this.lockedCookieEnc) return;
    try {
      const plain = this.secrets.isAvailable() ? this.secrets.decrypt(this.lockedCookieEnc) : "";
      if (!plain) throw new Error("OS credential encryption is unavailable");
      this.rememberCookie = plain;
      this.storedCookie = plain;
      this.storedCookieEnc = this.lockedCookieEnc;
      this.lockedCookieEnc = "";
      this.unlockFailures = 0;
    } catch (err) {
      this.unlockFailures += 1;
      diagnosticLog("app", `[RemoteHost] Could not read the saved sign-in: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Returns "" when the OS cannot encrypt right now. */
  private encryptCookie(cookie: string): string {
    if (!this.secrets.isAvailable()) return "";
    try {
      return this.secrets.encrypt(cookie);
    } catch (err) {
      diagnosticLog("app", `[RemoteHost] Could not encrypt remember cookie: ${err instanceof Error ? err.message : String(err)}`);
      return "";
    }
  }

  private saveConfig(): void {
    const file = this.configPath();
    const active = this.enabled && Boolean(this.origin);
    if (!active) {
      this.storedCookie = "";
      this.storedCookieEnc = "";
    }
    if (!active && !this.savedHosts.length) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
      return;
    }
    let enc = "";
    if (!active) {
      enc = "";
    } else if (!this.rememberCookie) {
      enc = this.lockedCookieEnc;
    } else if (this.rememberCookie === this.storedCookie) {
      enc = this.storedCookieEnc;
    } else {
      enc = this.encryptCookie(this.rememberCookie);
    }
    for (const host of this.savedHosts) {
      if (!host.enc && host.cookie) host.enc = this.encryptCookie(host.cookie);
    }
    const payload: StoredRemoteHostConfig = {
      version: 1,
      enabled: active,
      url: active ? this.origin : "",
      ...(enc ? { rememberCookieEnc: enc } : {}),
      ...(this.savedHosts.length ? {
        saved: this.savedHosts.map((h) => ({
          url: h.origin,
          ...(h.enc ? { rememberCookieEnc: h.enc } : {}),
          ...(h.lastConnectedAt ? { lastConnectedAt: h.lastConnectedAt } : {}),
        })),
      } : {}),
    };
    try {
      writeJsonAtomicOrThrow(file, payload, { mode: 0o600 });
      this.storedCookie = enc ? this.rememberCookie : "";
      this.storedCookieEnc = this.rememberCookie ? enc : "";
    } catch (err) {
      diagnosticLog("app", `[RemoteHost] Failed to save config: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Store a sign-in that could not be saved earlier (keychain locked, disk busy). */
  private saveCookieIfPending(): void {
    if (this.rememberCookie && this.rememberCookie !== this.storedCookie && this.secrets.isAvailable()) this.saveConfig();
  }

  isEnabled(): boolean {
    this.ensureConfigLoaded();
    return this.enabled && Boolean(this.origin);
  }

  private status(): RemoteHostStatus {
    if (!this.enabled) return "off";
    if (this.needsAuth || this.isCookieLocked()) return "signed-out";
    if (this.link === "lost") return this.unreachable ? "unreachable" : "reconnecting";
    return this.link;
  }

  /** A saved sign-in the OS keeps refusing to decrypt; the first failures are treated as "not ready yet". */
  private isCookieLocked(): boolean {
    return Boolean(this.lockedCookieEnc) && !this.sessionCookie && this.unlockFailures >= 3;
  }

  /** The host is known to be away or to refuse this device, so new requests are pointless. */
  private isDown(): boolean {
    const status = this.status();
    return status !== "connected" && status !== "connecting";
  }

  getState(): RemoteHostState {
    this.ensureConfigLoaded();
    const status = this.status();
    return {
      configured: Boolean(this.origin),
      status,
      remembered: Boolean(this.lockedCookieEnc || (this.rememberCookie && this.rememberCookie === this.storedCookie)),
      enabled: this.enabled,
      connected: status === "connected",
      url: this.origin,
      hostLabel: this.hostLabel,
      needsAuth: status === "signed-out",
      ...(status === "signed-out" && this.isCookieLocked() ? { signInLocked: true } : {}),
      movieCount: this.moviesById.size,
      lastSyncedAt: this.lastSyncedAt,
      error: this.isDown() && this.enabled ? this.problemText() : null,
      savedHosts: this.savedHosts.map((h) => ({
        url: h.origin,
        hostLabel: h.hostLabel,
        remembered: Boolean(h.enc || h.cookie),
        lastConnectedAt: h.lastConnectedAt,
      })),
      auto: this.auto,
    };
  }

  setAuto(auto: RemoteHostAuto): void {
    this.auto = auto;
    this.publishState();
  }

  /** True while the host has a stream open for this computer, or has not answered its last stop. */
  isStreaming(): boolean {
    return this.activeLeases.size > 0 || this.pendingStops.size > 0;
  }

  /** Whether Lumex answers at that address. Sends no sign-in and leaves the connection alone. */
  async checkHost(origin: string): Promise<boolean> {
    try {
      const res = await this.requestBuffered("GET", "/login", {
        origin,
        headers: { Accept: "text/html" },
        maxBytes: MAX_LOGIN_HTML_BYTES,
        timeoutMs: this.timings.checkTimeoutMs,
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  /** Called with the new state on every real change. Returns an unsubscribe function. */
  onStateChange(cb: (state: RemoteHostState) => void): () => void {
    this.stateListeners.add(cb);
    return () => { this.stateListeners.delete(cb); };
  }

  private publishState(): void {
    if (this.disconnecting || this.closed) return;
    const state = this.getState();
    const key = JSON.stringify({ ...state, lastSyncedAt: null });
    if (key === this.lastStateKey) return;
    this.lastStateKey = key;
    for (const cb of this.stateListeners) {
      try { cb(state); } catch { /* a listener never breaks the connection */ }
    }
  }

  private problemText(outcome?: HostOutcome): string {
    if (this.isCookieLocked()) return `Lumex can't read the saved sign-in for ${this.hostLabel} on this computer. Sign in again.`;
    if (outcome === "signed-out" || this.needsAuth) return `Sign in again to ${this.hostLabel} in Settings > Remote host.`;
    if ((outcome ?? this.link) === "host-off") return `Lumex isn't running on ${this.hostLabel}, or browser streaming is off.`;
    return `Can't reach ${this.hostLabel}. Lumex keeps trying.`;
  }

  /** The only place that moves the connection status. */
  private applyOutcome(outcome: HostOutcome): void {
    if (this.closed || !this.enabled) return;
    if (outcome === "ok") {
      this.stopTimers();
      this.link = "connected";
      this.unreachable = false;
      this.needsAuth = false;
      this.retryCount = 0;
      this.lastOkAtMs = Date.now();
      if (this.artFailed) {
        // New addresses, so posters that failed while the host was away load again.
        this.artFailed = false;
        this.artRevision += 1;
      }
      this.saveCookieIfPending();
      this.scheduleIdleCheck();
    } else if (outcome === "signed-out") {
      this.stopTimers();
      this.needsAuth = true;
      this.latencyMs = null;
    } else {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = null;
      this.latencyMs = null;
      if (this.link !== outcome) {
        this.link = outcome;
        this.unreachable = false;
        if (this.unreachableTimer) clearTimeout(this.unreachableTimer);
        this.unreachableTimer = null;
        if (outcome === "lost") {
          this.unreachableTimer = setTimeout(() => {
            this.unreachableTimer = null;
            this.unreachable = true;
            this.publishState();
          }, this.timings.unreachableMs);
          this.unreachableTimer.unref();
        }
      }
      this.scheduleRetry();
    }
    this.publishState();
  }

  private stopTimers(): void {
    for (const timer of [this.retryTimer, this.confirmTimer, this.idleTimer, this.unreachableTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.retryTimer = this.confirmTimer = this.idleTimer = this.unreachableTimer = null;
  }

  private scheduleRetry(): void {
    if (this.closed || !this.enabled || this.needsAuth || this.retryTimer) return;
    // Asking the OS again and again could keep raising its keychain prompt.
    if (this.lockedCookieEnc && !this.sessionCookie && this.unlockFailures >= MAX_UNLOCK_ATTEMPTS) return;
    const steps = this.timings.retryMs;
    const delay = steps[Math.min(this.retryCount, steps.length - 1)];
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.attempt();
    }, delay);
    this.retryTimer.unref();
  }

  private scheduleIdleCheck(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.link !== "connected" || this.needsAuth) return;
      this.saveCookieIfPending();
      this.publishState();
      if (Date.now() - this.lastOkAtMs < this.timings.idleCheckMs) {
        this.scheduleIdleCheck();
        return;
      }
      const epoch = this.epoch;
      void this.probe(false).then((outcome) => {
        if (epoch !== this.epoch || this.link !== "connected" || this.needsAuth) return;
        if (outcome !== "ok") this.noteFailure();
        this.scheduleIdleCheck();
      });
    }, this.timings.idleCheckMs);
    this.idleTimer.unref();
  }

  /** Traffic from the host arrived. While it was thought to be away, that is a reason to retry now. */
  private noteOk(): void {
    this.lastOkAtMs = Date.now();
    if ((this.link === "lost" || this.link === "host-off") && !this.needsAuth && !this.attemptInFlight &&
        this.lastOkAtMs - this.lastCheckAtMs > this.timings.retryMs[0]) {
      void this.attempt();
    }
  }

  /** A request or stream failed the way a lost host fails. Confirm with a quick recheck before saying so. */
  private noteFailure(): void {
    if (this.closed || !this.enabled || this.needsAuth || this.link !== "connected") return;
    if (this.confirmTimer || this.probeInFlight || this.attemptInFlight) return;
    // One movie or poster that keeps failing on a healthy host must not cause a stream of rechecks.
    const delay = Math.max(this.timings.confirmMs, this.lastCheckAtMs + this.timings.confirmMs * 4 - Date.now());
    const epoch = this.epoch;
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null;
      void this.probe(true).then((outcome) => {
        if (epoch === this.epoch && outcome !== "ok" && !this.attemptInFlight) this.applyOutcome(outcome);
      });
    }, delay);
    this.confirmTimer.unref();
  }

  private dropIdleSockets(): void {
    for (const agent of [this.httpsAgent, this.httpAgent, this.httpsControlAgent, this.httpControlAgent]) {
      for (const sockets of Object.values(agent.freeSockets)) sockets?.forEach((socket) => socket.destroy());
    }
  }

  /** Ask the host whether it is there, accepts this device, and has Lumex running behind the gateway. */
  private probe(freshSockets: boolean): Promise<HostOutcome> {
    if (this.probeInFlight) return this.probeInFlight;
    const run = (async (): Promise<HostOutcome> => {
      if (freshSockets) this.dropIdleSockets();
      const session = await this.ensureSession();
      if (session !== "ok") return session;
      try {
        // The gateway answers /api/session by itself. It answers /login with 503 when browser streaming is off,
        // and unlike /api/library neither request counts as activity.
        const res = await this.requestBuffered("GET", "/login", {
          headers: { Accept: "text/html" },
          cookies: this.sentCookies(),
          maxBytes: MAX_LOGIN_HTML_BYTES,
          timeoutMs: this.timings.probeTimeoutMs,
          untracked: true,
        });
        if (isLumexUnavailable(res)) return "host-off";
        return res.status >= 500 ? "lost" : "ok";
      } catch {
        return "lost";
      }
    })();
    this.probeInFlight = run;
    return run.finally(() => {
      this.lastCheckAtMs = Date.now();
      if (this.probeInFlight === run) this.probeInFlight = null;
    });
  }

  /** One full try to get back: probe, then reload the library, then settle the status. Never overlaps itself. */
  private attempt(): Promise<HostOutcome> {
    if (this.attemptInFlight) return this.attemptInFlight;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const epoch = this.epoch;
    const run = (async (): Promise<HostOutcome> => {
      let outcome = await this.probe(true);
      if (outcome === "ok" && epoch === this.epoch) outcome = await this.loadLibrary();
      return outcome;
    })();
    const settled = run.catch((): HostOutcome => "lost").then((outcome) => {
      if (this.attemptInFlight === settled) this.attemptInFlight = null;
      if (epoch === this.epoch) this.applyOutcome(outcome);
      return outcome;
    });
    this.attemptInFlight = settled;
    return settled;
  }

  /** The user pressed Retry, or something suggests the host may be back. */
  private retryNow(): Promise<HostOutcome> {
    this.retryCount = 0;
    return this.attempt();
  }

  /** The machine woke from sleep: sockets are stale and the host may have gone or come back. */
  handleWake(): void {
    if (this.closed || !this.enabled || this.needsAuth) return;
    this.dropIdleSockets();
    if (this.link === "connected") {
      this.lastCheckAtMs = 0;
      this.noteFailure();
    } else if (this.link !== "connecting") {
      void this.retryNow();
    }
  }

  private countReceived(lease: ActivePlaybackLease, bytes: number): void {
    const now = Date.now();
    const last = lease.received[lease.received.length - 1];
    if (last && now - last[0] < 250) last[1] += bytes;
    else lease.received.push([now, bytes]);
    while (lease.received.length && now - lease.received[0][0] > RATE_WINDOW_MS) lease.received.shift();
    this.noteOk();
  }

  private playbackConnection(lease: ActivePlaybackLease): RemotePlaybackConnection {
    const now = Date.now();
    const recent = lease.received.filter(([at]) => now - at <= RATE_WINDOW_MS);
    const last = recent[recent.length - 1];
    let bitsPerSecond: number | null = null;
    if (last && now - last[0] <= RATE_IDLE_MS) {
      const bytes = recent.reduce((sum, [, size]) => sum + size, 0);
      bitsPerSecond = Math.round((bytes * 8_000) / Math.max(1_000, now - recent[0][0]));
    }
    return {
      hostLabel: this.hostLabel,
      status: this.status() === "connected" ? "connected" : "reconnecting",
      bitsPerSecond,
      latencyMs: this.latencyMs === null ? null : Math.round(this.latencyMs),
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

  /**
   * Credentials for one request. Only the single-flight session restore and logout send the remember cookie:
   * an older gateway replaces it on use and revokes the device when a replaced one comes back.
   */
  private sentCookies(withRemember = false): SentCookies {
    const session = this.sessionCookie;
    const remember = withRemember ? this.rememberCookie : "";
    const header = [
      session ? `${COOKIE_SESSION}=${session}` : "",
      remember ? `${COOKIE_REMEMBER}=${remember}` : "",
    ].filter(Boolean).join("; ");
    return { epoch: this.epoch, session, remember, header };
  }

  /**
   * Take new cookies from a response. Responses can arrive out of order, so a value is only replaced or
   * cleared while it is still the one that request sent.
   */
  private absorbCookies(headers: http.IncomingHttpHeaders, sent: SentCookies): void {
    if (sent.epoch !== this.epoch) return;
    for (const raw of headers["set-cookie"] || []) {
      const parsed = parseSetCookieHeader(raw);
      if (!parsed) continue;
      if (parsed.name === COOKIE_SESSION) {
        if (parsed.cleared ? this.sessionCookie !== sent.session : this.sessionCookie && this.sessionCookie !== sent.session) continue;
        this.sessionCookie = parsed.cleared ? "" : parsed.value;
        this.csrfToken = "";
      } else if (parsed.name === COOKIE_REMEMBER && !parsed.cleared && sent.remember && this.rememberCookie === sent.remember) {
        // A cleared remember cookie is handled by ensureSession, which knows whether the host really refused it.
        if (parsed.value === this.rememberCookie) continue;
        this.rememberCookie = parsed.value;
        if (this.enabled) this.saveConfig();
      }
    }
  }

  /** Shared handling for every media response from the host. */
  private onStreamHeaders(upReq: http.ClientRequest, upRes: http.IncomingMessage, sent: SentCookies, lease: ActivePlaybackLease): void {
    upReq.setTimeout(0);
    upRes.socket?.setTimeout(0);
    upRes.socket?.setKeepAlive(true, STREAM_KEEPALIVE_MS);
    this.absorbCookies(upRes.headers, sent);
    const status = upRes.statusCode || 502;
    if (status >= 502 && status <= 504) this.noteFailure();
    if (status >= 200 && status < 300) upRes.on("data", (chunk: Buffer) => this.countReceived(lease, chunk.length));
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
      cookies?: SentCookies;
      /** Artwork and subtitles share the media sockets. */
      bulk?: boolean;
      /** The caller judges the result itself, so it says nothing about the connection here. */
      untracked?: boolean;
    } = {},
  ): Promise<UpstreamResponse> {
    const targetOrigin = opts.origin || this.origin;
    if (!targetOrigin) return Promise.reject(new Error("No remote host configured."));
    const parsed = new URL(reqPath, targetOrigin);
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = {
      ...(opts.headers || {}),
      ...(opts.cookies?.header ? { Cookie: opts.cookies.header } : {}),
    };
    if (opts.body !== undefined) {
      headers["Content-Length"] = String(opts.body.length);
    }
    const maxBytes = opts.maxBytes ?? MAX_JSON_BYTES;
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const tracked = Boolean(opts.cookies) && !opts.untracked;
    const agent = opts.bulk
      ? (isHttps ? this.httpsAgent : this.httpAgent)
      : (isHttps ? this.httpsControlAgent : this.httpControlAgent);
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let headerTimer: NodeJS.Timeout | null = null;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (headerTimer) clearTimeout(headerTimer);
        fn();
      };
      const fail = (err: Error) => done(() => {
        if (tracked && opts.cookies?.epoch === this.epoch) this.noteFailure();
        reject(err);
      });
      const req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          method,
          path: parsed.pathname + parsed.search,
          agent,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          if (headerTimer) clearTimeout(headerTimer);
          if (opts.cookies) {
            this.absorbCookies(res.headers, opts.cookies);
            if (opts.cookies.epoch === this.epoch) {
              const status = res.statusCode || 0;
              if (tracked && status >= 502 && status <= 504) this.noteFailure();
              else if (tracked && status >= 200 && status < 300) this.noteOk();
              if (parsed.pathname === "/api/session" || parsed.pathname === "/api/playback") {
                const sample = Date.now() - startedAt;
                this.latencyMs = this.latencyMs === null ? sample : this.latencyMs * 0.7 + sample * 0.3;
              }
            }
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
          res.on("error", fail);
        },
      );
      // Also covers the time spent waiting for a free socket, which the socket timeout does not see.
      headerTimer = setTimeout(() => req.destroy(new Error("Remote host timed out.")), timeoutMs);
      req.on("timeout", () => req.destroy(new Error("Remote host timed out.")));
      req.on("error", fail);
      if (opts.body) req.write(opts.body);
      req.end();
    });
  }

  /**
   * Check the session, restoring it from the remember cookie when needed. Single-flight for every kind of
   * request. Pass the session a refused request carried as `stale` to skip the check when another request
   * already replaced it.
   */
  private ensureSession(stale?: string): Promise<HostOutcome> {
    if (stale !== undefined && this.sessionCookie && this.sessionCookie !== stale) return Promise.resolve("ok");
    if (this.sessionRestoreInFlight) return this.sessionRestoreInFlight;
    const run = this.restoreSession();
    this.sessionRestoreInFlight = run;
    return run.finally(() => {
      if (this.sessionRestoreInFlight === run) this.sessionRestoreInFlight = null;
    });
  }

  private async restoreSession(): Promise<HostOutcome> {
    if (!this.origin) return "signed-out";
    if (!this.rememberCookie) this.unlockStoredCookie();
    const sent = this.sentCookies(true);
    if (!sent.header) {
      if (this.lockedCookieEnc) return "lost";
      this.applyOutcome("signed-out");
      return "signed-out";
    }
    let res: UpstreamResponse;
    try {
      res = await this.requestBuffered("GET", "/api/session", {
        headers: { Accept: "application/json" },
        cookies: sent,
        timeoutMs: this.timings.probeTimeoutMs,
        untracked: true,
      });
    } catch {
      if (sent.epoch === this.epoch) this.noteFailure();
      return "lost";
    }
    if (sent.epoch !== this.epoch) return "lost";
    const data = ((): { authenticated?: boolean; csrfToken?: string } | null => {
      try { return JSON.parse(res.body.toString("utf8")) as { authenticated?: boolean; csrfToken?: string } | null; }
      catch { return null; } // not Lumex
    })();
    // The gateway describes the session and leaves out `authenticated`; a CSRF token means it is live.
    if (res.status === 200 && data?.authenticated !== false && typeof data?.csrfToken === "string" && data.csrfToken) {
      if (!this.sessionCookie) return "lost";
      this.csrfToken = data.csrfToken;
      return "ok";
    }
    if (isLumexUnavailable(res)) return "host-off";

    // Forget the device only when the host itself refused what we sent. A gateway that merely has no room
    // for another session also answers 401, but leaves the remember cookie alone.
    const clearedRemember = (res.headers["set-cookie"] || []).some((raw) => {
      const parsed = parseSetCookieHeader(raw);
      return parsed?.name === COOKIE_REMEMBER && parsed.cleared;
    });
    const refused = (res.status === 200 && data?.authenticated === false) ||
      (res.status === 401 && jsonErrorCode(res) === "unauthenticated" && (!sent.remember || clearedRemember));
    if (!refused) {
      this.noteFailure();
      return "lost";
    }
    this.sessionCookie = "";
    this.csrfToken = "";
    if (!sent.remember && this.lockedCookieEnc) return "lost";
    this.rememberCookie = "";
    this.saveConfig();
    if (!this.disconnecting) this.applyOutcome("signed-out");
    return "signed-out";
  }

  private outcomeError(outcome: HostOutcome): { ok: false; status: number; error: string } {
    const status = outcome === "signed-out" ? 401 : outcome === "host-off" ? 503 : 0;
    return { ok: false, status, error: this.problemText(outcome) };
  }

  /** The parts of GET and POST that are the same once the host answered. */
  private readJson<T>(res: UpstreamResponse): { ok: true; data: T } | { ok: false; status: number; error: string } {
    if (isLumexUnavailable(res)) return { ok: false, status: 503, error: "The remote host can't do that right now. Try again in a moment." };
    if (res.status !== 200) {
      return { ok: false, status: res.status === 503 ? 502 : res.status, error: jsonErrorCode(res) || `Remote host returned HTTP ${res.status}.` };
    }
    try {
      return { ok: true, data: JSON.parse(res.body.toString("utf8")) as T };
    } catch {
      return { ok: false, status: 502, error: "Remote host returned an invalid response." };
    }
  }

  private async apiGetJson<T>(reqPath: string, timeoutMs = REQUEST_TIMEOUT_MS, allowRetry = true): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
    if (!this.sessionCookie) {
      const restored = await this.ensureSession();
      if (restored !== "ok") return this.outcomeError(restored);
    }
    const sent = this.sentCookies();
    let res: UpstreamResponse;
    try {
      res = await this.requestBuffered("GET", reqPath, { headers: { Accept: "application/json" }, cookies: sent, timeoutMs });
    } catch {
      return this.outcomeError("lost");
    }
    if (res.status === 401 && allowRetry) {
      const restored = await this.ensureSession(sent.session);
      return restored === "ok" ? this.apiGetJson<T>(reqPath, timeoutMs, false) : this.outcomeError(restored);
    }
    return this.readJson<T>(res);
  }

  private async apiPostJson<T>(reqPath: string, payload: unknown, timeoutMs = REQUEST_TIMEOUT_MS, allowRetry = true): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
    if (!this.csrfToken || !this.sessionCookie) {
      const restored = await this.ensureSession();
      if (restored !== "ok") return this.outcomeError(restored);
    }
    const sent = this.sentCookies();
    let res: UpstreamResponse;
    try {
      res = await this.requestBuffered("POST", reqPath, {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...this.postHeaders(),
        },
        cookies: sent,
        body: Buffer.from(JSON.stringify(payload), "utf8"),
        timeoutMs,
      });
    } catch {
      return this.outcomeError("lost");
    }
    if ((res.status === 401 || res.status === 403) && allowRetry) {
      // A 403 can be a stale CSRF token on a live session, so that one is always checked.
      const restored = await this.ensureSession(res.status === 401 ? sent.session : undefined);
      return restored === "ok" ? this.apiPostJson<T>(reqPath, payload, timeoutMs, false) : this.outcomeError(restored);
    }
    return this.readJson<T>(res);
  }

  /** What the gateway requires on every state-changing request. */
  private postHeaders(): Record<string, string> {
    return {
      Origin: this.origin,
      "Sec-Fetch-Site": "same-origin",
      ...(this.csrfToken ? { [CSRF_HEADER]: this.csrfToken } : {}),
    };
  }

  /** Sign into an HTTPS Web Share Gateway host and persist its remembered-device cookie. */
  async connect(rawUrl: string, password: string): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    const normalized = normalizeRemoteHostUrl(rawUrl, this.allowInsecure);
    if (!normalized.ok) {
      return { ok: false, state: this.getState(), error: normalized.error };
    }
    if (typeof password !== "string" || !password || password.length > 1024) {
      return { ok: false, state: this.getState(), error: "Enter the host's viewer password." };
    }

    const { origin, hostLabel } = normalized;
    let preloginCookie = "";
    let preloginCsrf = "";
    try {
      const pageRes = await this.requestBuffered("GET", "/login", {
        origin,
        headers: { Accept: "text/html" },
        maxBytes: MAX_LOGIN_HTML_BYTES,
      });
      if (pageRes.status !== 200) {
        return {
          ok: false,
          state: this.getState(),
          error: pageRes.status === 503
            ? "The host is reachable, but browser streaming is currently turned off."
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
        return { ok: false, state: this.getState(), error: "That address did not return a Lumex login page." };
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
    let nextCsrf = "";
    // Signing in again to the same host: show it the old device so it is replaced, not listed twice.
    if (origin === this.origin && !this.rememberCookie) this.unlockStoredCookie();
    const savedHost = this.savedHosts.find((h) => h.origin === origin);
    const oldRemember = origin === this.origin ? this.rememberCookie : savedHost ? this.savedHostCookie(savedHost) : "";
    try {
      const loginBody = Buffer.from(JSON.stringify({ password, rememberDevice: true }), "utf8");
      const loginRes = await this.requestBuffered("POST", "/login", {
        origin,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Origin: origin,
          "Sec-Fetch-Site": "same-origin",
          Cookie: `${COOKIE_PRELOGIN}=${preloginCookie}${oldRemember ? `; ${COOKIE_REMEMBER}=${oldRemember}` : ""}`,
          [CSRF_HEADER]: preloginCsrf,
          "x-lumex-client": "desktop",
          ...(this.deviceName ? { "x-lumex-device-name": encodeURIComponent(this.deviceName) } : {}),
        },
        body: loginBody,
      });
      const parsedBody = (() => {
        try { return JSON.parse(loginRes.body.toString("utf8")) as { ok?: boolean; error?: string; retryAfterSec?: number; session?: { csrfToken?: unknown } }; }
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
            ? "Browser streaming is currently turned off on the host."
            : `Sign-in failed (HTTP ${loginRes.status}).`,
        };
      }
      for (const rawCookie of loginRes.headers["set-cookie"] || []) {
        const parsed = parseSetCookieHeader(rawCookie);
        if (!parsed || parsed.cleared) continue;
        if (parsed.name === COOKIE_SESSION) nextSession = parsed.value;
        if (parsed.name === COOKIE_REMEMBER) nextRemember = parsed.value;
      }
      if (typeof parsedBody.session?.csrfToken === "string") nextCsrf = parsedBody.session.csrfToken;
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

    // Switching hosts keeps the previous one's sign-in; signing in again to the same host replaces it.
    await this.leaveHost(origin !== this.origin);
    this.savedHosts = this.savedHosts.filter((h) => h.origin !== origin);
    this.enabled = true;
    this.origin = origin;
    this.hostLabel = hostLabel;
    this.sessionCookie = nextSession;
    this.rememberCookie = nextRemember;
    this.csrfToken = nextCsrf;
    this.saveConfig();
    this.publishState();

    await this.ensureProxyServer();
    let outcome: HostOutcome = this.csrfToken ? "ok" : await this.ensureSession();
    if (outcome === "ok") outcome = await this.loadLibrary();
    this.applyOutcome(outcome);
    if (outcome !== "ok") {
      return { ok: false, state: this.getState(), error: `Signed in, but the library didn't load. ${this.problemText(outcome)}` };
    }
    return { ok: true, state: this.getState() };
  }

  /** Forget everything learned about the previous connection, including answers still on their way. */
  private resetConnection(): void {
    this.epoch += 1;
    this.stopTimers();
    this.link = "connecting";
    this.unreachable = false;
    this.needsAuth = false;
    this.retryCount = 0;
    this.latencyMs = null;
    this.artFailed = false;
    this.probeInFlight = null;
    this.attemptInFlight = null;
    this.sessionRestoreInFlight = null;
    this.libraryFetchInFlight = null;
  }

  /**
   * Stop using the current host: release its streams and drop everything held in memory for it. `keep` moves
   * it to the saved hosts with its sign-in, so it can be connected again without the password.
   */
  private async leaveHost(keep: boolean): Promise<void> {
    this.stopTimers();
    this.releaseAllLeases();
    if (keep && this.origin && this.sessionRestoreInFlight) {
      // An older gateway may be replacing the remember cookie right now. Saving the old one would lose the sign-in.
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.isDown() ? Math.min(1_500, this.timings.leaveMs) : this.timings.leaveMs);
      });
      await Promise.race([this.sessionRestoreInFlight.catch(() => undefined), limit]);
      clearTimeout(timer);
    }
    if (keep && this.origin) {
      const origin = this.origin;
      this.savedHosts = [{
        origin,
        hostLabel: this.hostLabel,
        enc: this.lockedCookieEnc || (this.rememberCookie && this.rememberCookie === this.storedCookie ? this.storedCookieEnc : ""),
        cookie: this.rememberCookie,
        lastConnectedAt: this.lastOkAtMs ? new Date(this.lastOkAtMs).toISOString() : null,
      }, ...this.savedHosts.filter((h) => h.origin !== origin)].slice(0, MAX_SAVED_HOSTS);
    }
    this.enabled = false;
    this.origin = "";
    this.hostLabel = "";
    this.sessionCookie = "";
    this.rememberCookie = "";
    this.storedCookie = "";
    this.storedCookieEnc = "";
    this.lockedCookieEnc = "";
    this.unlockFailures = 0;
    this.csrfToken = "";
    this.lastOkAtMs = 0;
    this.lastSyncedAt = null;
    this.lastFetchedMs = 0;
    this.library = null;
    this.moviesById.clear();
    this.movieInfoCache.clear();
    this.movieInfoInFlight.clear();
    this.clearArtCache();
    this.resetConnection();
  }

  /** Stop using the host but stay remembered there, so connectSaved() needs no password. */
  async disconnect(): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    this.disconnecting = true;
    try {
      await this.leaveHost(true);
      this.saveConfig();
      this.closeProxyServer();
    } finally {
      this.disconnecting = false;
    }
    this.publishState();
    return { ok: true, state: this.getState() };
  }

  /** Connect to a host used before with the sign-in it still remembers. */
  async connectSaved(rawUrl: string): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    const normalized = normalizeRemoteHostUrl(rawUrl, this.allowInsecure);
    const find = () => this.savedHosts.find((h) => normalized.ok && h.origin === normalized.origin);
    if (!find()) return { ok: false, state: this.getState(), error: "That host is no longer saved." };
    await this.leaveHost(true);
    const host = find();
    if (!host) return { ok: false, state: this.getState(), error: "That host is no longer saved." };
    this.savedHosts = this.savedHosts.filter((h) => h !== host);
    this.enabled = true;
    this.origin = host.origin;
    this.hostLabel = host.hostLabel;
    this.rememberCookie = host.cookie;
    if (host.cookie) {
      this.storedCookie = host.enc ? host.cookie : "";
      this.storedCookieEnc = host.enc;
    } else {
      this.lockedCookieEnc = host.enc;
      this.needsAuth = !host.enc;
    }
    this.saveConfig();
    this.publishState();
    await this.ensureProxyServer();
    const outcome = await this.retryNow();
    return outcome === "ok"
      ? { ok: true, state: this.getState() }
      : { ok: false, state: this.getState(), error: this.problemText(outcome) };
  }

  private savedHostCookie(host: SavedHost): string {
    if (!host.cookie && host.enc && this.secrets.isAvailable()) {
      try { host.cookie = this.secrets.decrypt(host.enc); } catch { /* locked; the caller goes on without it */ }
    }
    return host.cookie;
  }

  /** Remove a saved host here and ask it to forget this computer. */
  async forget(rawUrl: string): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    const normalized = normalizeRemoteHostUrl(rawUrl, this.allowInsecure);
    const host = this.savedHosts.find((h) => normalized.ok && h.origin === normalized.origin);
    if (!host) return { ok: true, state: this.getState() };
    const signedIn = Boolean(host.enc || host.cookie);
    const cookie = this.savedHostCookie(host);
    this.savedHosts = this.savedHosts.filter((h) => h !== host);
    this.saveConfig();
    this.publishState();
    // The remember cookie alone identifies the device, so no session or CSRF token is needed. The gateway
    // refuses a logout that has a body.
    const confirmed = !signedIn || (Boolean(cookie) && await this.requestBuffered("POST", "/logout", {
      origin: host.origin,
      headers: {
        Accept: "application/json",
        "Content-Length": "0",
        Origin: host.origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie: `${COOKIE_REMEMBER}=${cookie}`,
      },
      timeoutMs: this.timings.leaveMs,
    }).then((res) => res.status === 200, () => false));
    return {
      ok: true,
      state: this.getState(),
      ...(confirmed ? {} : { error: `Forgot ${host.hostLabel} here, but it didn't confirm. Revoke this computer in Sharing on the host.` }),
    };
  }

  /** Retry or refresh on the user's request: a full check and library reload, whatever the status is. */
  async testConnection(): Promise<RemoteHostActionResponse> {
    this.ensureConfigLoaded();
    if (!this.enabled || !this.origin) {
      return { ok: false, state: this.getState(), error: "No remote host is connected." };
    }
    await this.ensureProxyServer();
    const outcome = await this.retryNow();
    if (outcome !== "ok") {
      return { ok: false, state: this.getState(), error: this.problemText(outcome) };
    }
    return { ok: true, state: this.getState() };
  }

  /**
   * The library, from memory whenever the host is known to be away so callers never wait for it. The
   * retry loop reloads it and publishes the change when the host is back.
   */
  async refreshLibrary(force = false): Promise<BrowserLibrary | null> {
    this.ensureConfigLoaded();
    if (!this.enabled || !this.origin) return null;
    await this.ensureProxyServer();
    if (this.isDown()) {
      if (force) void this.retryNow();
      return this.library;
    }
    if (!force && this.library && Date.now() - this.lastFetchedMs < LIBRARY_STALE_MS) {
      return this.library;
    }
    const epoch = this.epoch;
    const outcome = await this.loadLibrary();
    // While connected a failed load only asks for a recheck; the first load decides the status itself.
    if (epoch === this.epoch && !this.attemptInFlight && (outcome === "ok" || this.link === "connecting")) this.applyOutcome(outcome);
    return this.library;
  }

  private loadLibrary(): Promise<HostOutcome> {
    if (this.libraryFetchInFlight) return this.libraryFetchInFlight;
    const epoch = this.epoch;
    const run = (async (): Promise<HostOutcome> => {
      const res = await this.apiGetJson<BrowserLibrary>("/api/library", this.timings.probeTimeoutMs);
      if (epoch !== this.epoch) return "lost";
      if (!res.ok) return res.status === 503 ? "host-off" : this.needsAuth ? "signed-out" : "lost";
      const next = res.data;
      const map = new Map<string, BrowserMovie>();
      for (const movie of Array.isArray(next?.movies) ? next.movies : []) {
        if (movie && typeof movie.id === "string" && MOVIE_ID_RE.test(movie.id)) {
          map.set(movie.id, movie);
        }
      }
      this.library = {
        movies: [...map.values()],
        watchlist: Array.isArray(next?.watchlist) ? next.watchlist : [],
        continueWatching: Array.isArray(next?.continueWatching) ? next.continueWatching : [],
      };
      this.moviesById = map;
      this.lastSyncedAt = new Date().toISOString();
      this.lastFetchedMs = Date.now();
      return "ok";
    })();
    this.libraryFetchInFlight = run;
    return run.finally(() => {
      if (this.libraryFetchInFlight === run) this.libraryFetchInFlight = null;
    });
  }

  getCachedMovie(movieId: string): BrowserMovie | null {
    return this.moviesById.get(movieId) ?? null;
  }

  async fetchMovieInfo(movieId: string): Promise<BrowserMovieInfo | null> {
    const cached = this.movieInfoCache.get(movieId);
    if (cached) return cached;
    if (this.isDown()) return null;
    const pending = this.movieInfoInFlight.get(movieId);
    if (pending) return pending;
    const run = (async (): Promise<BrowserMovieInfo | null> => {
      const res = await this.apiGetJson<BrowserMovieInfo>(`/api/movie/${movieId}`);
      if (!res.ok) return null;
      this.movieInfoCache.set(movieId, res.data);
      return res.data;
    })();
    this.movieInfoInFlight.set(movieId, run);
    try {
      return await run;
    } finally {
      if (this.movieInfoInFlight.get(movieId) === run) this.movieInfoInFlight.delete(movieId);
    }
  }

  /** Ask the host to warm the movie source in RAM and (on page open) pre-fetch /api/movie/:id. */
  async prefetchMovie(movieId: string, reason: "page" | "hover" = "page"): Promise<void> {
    if (!this.enabled || !this.origin || this.isDown() || !this.moviesById.has(movieId)) return;
    void this.apiPostJson("/api/prefetch", { movieId, reason }).catch(() => undefined);
    if (reason === "page") {
      void this.fetchMovieInfo(movieId).catch(() => null);
    }
  }

  /** Cancel speculative host-side prefetching for one remote movie. The host accepts no "cancel all". */
  async cancelPrefetch(movieId?: string): Promise<void> {
    if (!this.enabled || !this.origin || this.isDown() || !movieId || !MOVIE_ID_RE.test(movieId)) return;
    void this.apiPostJson("/api/prefetch", { movieId, cancel: true }).catch(() => undefined);
  }

  async setFavorite(movieId: string, on: boolean): Promise<{ ok: boolean; favorite?: boolean; error?: string }> {
    const movie = this.moviesById.get(movieId);
    if (!movie) return { ok: false, error: "Movie is no longer on the remote host." };
    if (this.isDown()) return { ok: false, error: this.problemText() };
    const res = await this.apiPostJson<{ ok?: boolean; on?: boolean }>("/api/favorite", { movieId, on: Boolean(on) });
    if (!res.ok) return { ok: false, error: res.error };
    movie.favorite = Boolean(on);
    return { ok: true, favorite: movie.favorite };
  }

  /** Ask the connected remote host to run a direct-URL transfer to cloud storage. */
  async copyUrl(req: CopyUrlRequest): Promise<{ ok: boolean; jobId?: string; error?: string }> {
    if (!this.enabled || !this.origin) {
      return { ok: false, error: "Not connected to a remote host." };
    }
    if (this.isDown()) {
      return { ok: false, error: this.problemText() };
    }
    const payload: Record<string, unknown> = { url: req.url };
    if (req.filename) payload.filename = req.filename;
    if (req.dest) payload.dest = req.dest;
    if (req.cookie) payload.cookie = req.cookie;
    if (req.folderId) payload.folderId = req.folderId;
    const res = await this.apiPostJson<{ ok?: boolean; jobId?: string; error?: string }>("/api/copy-url", payload);
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        return { ok: false, error: `${this.hostLabel || "The remote host"} needs to be updated to accept remote URL downloads.` };
      }
      return { ok: false, error: res.error };
    }
    if (!res.data?.ok) {
      return { ok: false, error: res.data?.error || "Remote host could not start the transfer." };
    }
    return { ok: true, jobId: res.data.jobId };
  }

  private loopbackPosterUrl(movieId: string): string | null {
    const port = this.getStreamPort();
    if (!port) return null;
    return `http://127.0.0.1:${port}/art/${this.artToken}/poster/${movieId}${this.artSuffix()}`;
  }

  private loopbackArtUrl(movieId: string, kind: string): string | null {
    const port = this.getStreamPort();
    if (!port || !ART_KIND_RE.test(kind)) return null;
    return `http://127.0.0.1:${port}/art/${this.artToken}/art/${movieId}/${kind}${this.artSuffix()}`;
  }

  private artSuffix(): string {
    return this.artRevision ? `?v=${this.artRevision}` : "";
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
      const m = /\/art\/[A-Za-z0-9_-]+\/poster\/([A-Za-z0-9_-]{1,128})(?:\?v=\d+)?$/.exec(posterUrl);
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
    const roles = (movie.roles || []).map((r) => {
      const photoKind = this.artKindFromHostUrl(r.photoUrl);
      const photoUrl = photoKind ? this.loopbackArtUrl(movie.id, photoKind) : null;
      return { name: r.name, character: r.character || "", ...(photoUrl ? { photoUrl } : {}) };
    });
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

  /** Acquire a stream lease on the host and expose loopback URLs for mpv + sidecar subtitles. `quality` is what playback should start in. */
  async createPlayerStreams(
    movieId: string,
    infoOrPromise?: BrowserMovieInfo | Promise<BrowserMovieInfo | null> | null,
    quality = "original",
  ): Promise<{ ok: true; streams: RemotePlayerStreams } | { ok: false; error: string }> {
    const movie = this.moviesById.get(movieId);
    if (!movie) return { ok: false, error: "Movie is no longer on the remote host." };
    if (this.isDown()) {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.timings.playRecheckMs); });
      await Promise.race([this.retryNow(), limit]);
      clearTimeout(timer);
      if (this.isDown()) return { ok: false, error: this.problemText() };
    }
    await this.ensureProxyServer();
    const port = this.getStreamPort();
    if (!port) return { ok: false, error: "Could not start the local playback proxy." };

    // Mint the stream token in parallel with any still-in-flight /api/movie/:id inspection.
    const [tokenRes, info] = await Promise.all([
      this.apiGetJson<{ token?: string; idleTimeoutSec?: number }>(`/api/stream/${movieId}`, this.timings.probeTimeoutMs),
      Promise.resolve(infoOrPromise ?? null).catch(() => null),
    ]);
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
      mediaMeta: null,
      headBuffer: null,
      headWarmPromise: null,
      tailCache: null,
      tailWarmPromise: null,
      warmRequests: new Set(),
      received: [],
    };
    this.activeLeases.add(lease);
    const canSelectQuality = (info?.delivery ?? movie.delivery) === "hls" && info?.conversion?.originalOnly !== true;
    const startQuality = canSelectQuality && isValidRemoteStreamQuality(quality) ? quality : "original";
    // A lower quality is for slow connections: don't spend them on original bytes that won't be played.
    if (startQuality === "original") this.startLeaseWarmup(lease);

    const ext = extensionForContainer(info?.playback.container);
    const filename = safeDownloadFilename(movie.title, movie.year, ext);
    const movieUrl = this.registerLoopbackTarget(lease, "movie", filename);
    const movieToken = [...lease.tokens][0];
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
    // The host answers the master playlist once the conversion runs, and with an error when it is busy or fails.
    const checkQuality = async (quality: string, startSec?: number, signal?: AbortSignal): Promise<boolean> => {
      const url = urlForQuality(quality, startSec);
      if (!url) return false;
      const limit = AbortSignal.any([AbortSignal.timeout(QUALITY_CHECK_MS), ...(signal ? [signal] : [])]);
      try {
        // The host converts one video at a time, so the previous movie has to be stopped there first.
        await Promise.race([Promise.all(this.pendingStops), new Promise((resolve) => limit.addEventListener("abort", resolve, { once: true }))]);
        const res = await fetch(url, { redirect: "error", signal: limit });
        return (await res.text()).startsWith("#EXTM3U") && res.ok;
      } catch {
        return false;
      }
    };

    // The original stream has the movie's embedded subtitles, so only its sidecars (id "scN") are added to it.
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

    const embeddedSubtitles = canSelectQuality ? this.embeddedSubtitles(lease, info ?? null, subtitles.map((sub) => sub.title)) : [];

    const sendLeaseUpdate = (stop: boolean, includeProgress: boolean) => {
      const payload: Record<string, unknown> = { token: lease.remoteToken, stop };
      if (includeProgress && lease.lastPositionSec > 0) {
        payload.positionSec = lease.lastPositionSec;
        payload.durationSec = lease.lastDurationSec && lease.lastDurationSec > 0 ? lease.lastDurationSec : 0;
        payload.status = lease.lastStatus;
      }
      void this.apiPostJson("/api/playback", payload, this.timings.probeTimeoutMs).catch(() => undefined);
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
        embeddedSubtitles,
        canSelectQuality,
        urlForQuality,
        startQuality,
        checkQuality,
        onProgress,
        release,
        connection: () => this.playbackConnection(lease),
      },
    };
  }

  /** The movie's text tracks that the host can send on their own. Nothing is read until the player selects one. */
  private embeddedSubtitles(lease: ActivePlaybackLease, info: BrowserMovieInfo | null, takenTitles: readonly string[]): RemoteEmbeddedSubtitle[] {
    const titles = new Set(takenTitles.map((title) => title.toLowerCase()));
    const embedded = (info?.subtitleTracks ?? []).filter((sub) => sub && /^s\d{1,3}$/.test(sub.id));
    return embedded.flatMap((sub): RemoteEmbeddedSubtitle[] => {
      if (!sub.available || sub.pgsOverlay) return [];
      const label = (sub.label || sub.language || sub.id).slice(0, 120); // The player cuts titles at 160 characters.
      let title = label;
      for (let n = 2; titles.has(title.toLowerCase()); n += 1) title = `${label} (${n})`;
      titles.add(title.toLowerCase());
      const track = new PagedSubtitleTrack({
        durationSec: lease.lastDurationSec && lease.lastDurationSec > 0 ? lease.lastDurationSec : UNKNOWN_DURATION_SEC,
        pageSec: SUBTITLE_PAGE_SEC,
        ...(sub.language ? { language: sub.language } : {}),
        forced: Boolean(sub.forced),
      }, this.subtitlePages(lease, sub.id, sub.pageSeconds === SUBTITLE_PAGE_SEC));
      return [{
        url: this.registerLoopbackTarget(lease, "subtitle", `${sub.id}.mks`, sub.id, track),
        title,
        ...(sub.language ? { lang: sub.language } : {}),
        forced: Boolean(sub.forced),
        ordinal: Number(sub.id.slice(1)),
        languageOrdinal: embedded.filter((other) => sameLanguage(other.language, sub.language)).indexOf(sub),
      }];
    });
  }

  /** Reads one page from the host, or the whole track once when the host does not page it (a movie on its own disk). */
  private subtitlePages(lease: ActivePlaybackLease, trackId: string, paged: boolean): (page: number) => Promise<SubtitleCue[]> {
    const read = async (query: string, timeoutMs: number): Promise<SubtitleCue[]> => {
      if (lease.released) throw new Error("Playback ended");
      const up = await this.requestSubtitle(lease, `${trackId}.vtt${query}`, timeoutMs);
      if (up?.status !== 200) throw new Error("The host did not send the subtitles");
      return parseHostVtt(up.body.toString("utf8"));
    };
    if (paged) return (page) => read(`?page=${page}`, SUBTITLE_PAGE_TIMEOUT_MS);
    let whole: Promise<SubtitleCue[]> | undefined;
    return () => {
      if (!whole) {
        whole = read("", SUBTITLE_TRACK_TIMEOUT_MS);
        whole.catch(() => { whole = undefined; });
      }
      return whole;
    };
  }

  /** `file` is the track and format, such as "s2.vtt?page=4". Renews an expired sign-in or stream once. */
  private async requestSubtitle(lease: ActivePlaybackLease, file: string, timeoutMs?: number, allowRetry = true): Promise<UpstreamResponse> {
    const sent = this.sentCookies();
    const up = await this.requestBuffered("GET", `/s/${lease.remoteToken}/subs/${lease.movieId}/${file}`, {
      cookies: sent, maxBytes: 4 * 1024 * 1024, bulk: true,
      // A slow or unreadable track says nothing about the host.
      ...(timeoutMs !== undefined ? { timeoutMs, untracked: true } : {}),
    });
    if ((up.status === 401 || up.status === 403) && allowRetry) {
      if (up.status === 401) await this.ensureSession(sent.session);
      if (await this.renewRemoteStreamToken(lease)) return this.requestSubtitle(lease, file, timeoutMs, false);
    }
    return up;
  }

  private registerLoopbackTarget(
    session: ActivePlaybackLease,
    kind: "movie" | "subtitle",
    filename: string,
    trackId?: string,
    paged?: PagedSubtitleTrack,
  ): string {
    const token = crypto.randomBytes(18).toString("base64url");
    const encodedName = encodeRemotePath(filename);
    session.tokens.add(token);
    this.streamTokens.set(token, {
      kind,
      movieId: session.movieId,
      encodedName,
      ...(trackId ? { trackId } : {}),
      ...(paged ? { paged } : {}),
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
    for (const warmReq of lease.warmRequests) {
      if (!warmReq.destroyed) warmReq.destroy();
    }
    lease.warmRequests.clear();
    if (lease.headBuffer) {
      lease.headBuffer.failed = true;
      lease.headBuffer.done = true;
      lease.headBuffer.chunks = [];
      lease.headBuffer.data = null;
      const waiters = lease.headBuffer.waiters.splice(0);
      for (const w of waiters) w.resolve();
      lease.headBuffer = null;
    }
    lease.headWarmPromise = null;
    lease.tailCache = null;
    lease.tailWarmPromise = null;
    lease.mediaMeta = null;

    if (this.origin && lease.remoteToken) {
      const payload: Record<string, unknown> = { token: lease.remoteToken, stop: true };
      if (lease.lastPositionSec > 0 && !lease.sentEnded) {
        payload.positionSec = lease.lastPositionSec;
        payload.durationSec = lease.lastDurationSec && lease.lastDurationSec > 0 ? lease.lastDurationSec : 0;
        payload.status = lease.lastStatus;
      }
      const stop: Promise<unknown> = this.apiPostJson("/api/playback", payload, this.timings.probeTimeoutMs)
        .catch(() => undefined).finally(() => this.pendingStops.delete(stop));
      this.pendingStops.add(stop);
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
    if (entry.paged) {
      entry.responses.add(res);
      res.once("close", () => entry.responses.delete(res));
      await entry.paged.serve(req, res);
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
      if (this.isDown()) return null;
      if (!this.sessionCookie && (await this.ensureSession()) !== "ok") return null;
      const sent = this.sentCookies();
      const up = await this.requestBuffered("GET", upstreamPath, { cookies: sent, maxBytes: MAX_ART_BYTES, bulk: true });
      if (up.status === 401 && allowRetry) {
        if ((await this.ensureSession(sent.session)) === "ok") return fetchOnce(false);
      }
      return up;
    };
    const up = await fetchOnce(true).catch(() => null);
    if (!up || up.status !== 200) {
      if (up?.status !== 404) this.artFailed = true;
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
    const up = await this.requestSubtitle(entry.session, `${trackId}.vtt`).catch(() => null);
    if (!up || up.status !== 200) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    const contentType = String(up.headers["content-type"] || "text/vtt; charset=utf-8");
    entry.session.subtitleCache.set(trackId, { contentType, body: up.body });
    res.writeHead(200, { "Content-Type": contentType, "Content-Length": up.body.length });
    res.end(headOnly ? undefined : up.body);
  }

  private startLeaseWarmup(lease: ActivePlaybackLease): void {
    if (lease.released || !this.origin || lease.headWarmPromise) return;
    const head: LeaseHeadBuffer = {
      chunks: [],
      receivedBytes: 0,
      done: false,
      failed: false,
      data: null,
      waiters: [],
    };
    lease.headBuffer = head;

    const wakeWaiters = (all: boolean) => {
      if (!head.waiters.length) return;
      const keep: typeof head.waiters = [];
      for (const w of head.waiters) {
        if (all || head.done || head.receivedBytes >= w.needBytes) w.resolve();
        else keep.push(w);
      }
      head.waiters = keep;
    };

    const failHead = () => {
      head.failed = true;
      head.done = true;
      head.chunks = [];
      wakeWaiters(true);
    };

    lease.headWarmPromise = new Promise((resolve) => {
      const giveUp = () => { failHead(); resolve(); };
      const onError = () => {
        if (!head.done && !lease.released) this.noteFailure();
        if (!head.done) failHead();
        resolve();
      };
      this.requestFromHost(lease, {
        path: `file/${lease.movieId}`,
        headers: { Range: `bytes=0-${LEASE_HEAD_CACHE_BYTES - 1}` },
        what: "head warmup",
        stopped: () => lease.released,
        onRequest: (upReq) => this.trackWarmRequest(lease, upReq),
        onStopped: giveUp,
        onRefused: giveUp,
        onError,
        onResponse: (upRes, status) => {
          if (status !== 206 && status !== 200) {
            upRes.destroy();
            giveUp();
            return;
          }

          let totalSize = 0;
          if (status === 206) {
            const cr = parseContentRange(typeof upRes.headers["content-range"] === "string" ? upRes.headers["content-range"] : undefined);
            if (!cr || cr.start !== 0) {
              upRes.destroy();
              giveUp();
              return;
            }
            totalSize = cr.total;
          } else {
            const cl = Number(upRes.headers["content-length"]);
            if (!Number.isSafeInteger(cl) || cl <= 0) {
              upRes.destroy();
              giveUp();
              return;
            }
            totalSize = cl;
          }

          lease.mediaMeta = {
            totalSize,
            contentType: String(upRes.headers["content-type"] || "application/octet-stream"),
            ...(typeof upRes.headers.etag === "string" ? { etag: upRes.headers.etag } : {}),
            ...(typeof upRes.headers["last-modified"] === "string" ? { lastModified: upRes.headers["last-modified"] } : {}),
          };

          // Kick off tail warmup in parallel so MKV Cues / MP4 moov at EOF are ready in RAM too.
          if (totalSize > LEASE_HEAD_CACHE_BYTES && !lease.tailWarmPromise) {
            this.startTailWarmup(lease, totalSize);
          }

          upRes.on("data", (chunk: Buffer) => {
            if (lease.released) {
              upRes.destroy();
              return;
            }
            const remaining = LEASE_HEAD_CACHE_BYTES - head.receivedBytes;
            if (remaining <= 0) {
              upRes.destroy();
              return;
            }
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            head.chunks.push(slice);
            head.receivedBytes += slice.length;
            wakeWaiters(false);
            if (head.receivedBytes >= LEASE_HEAD_CACHE_BYTES && status === 200) {
              // Server ignored Range and sent 200 OK; stop once we have our bounded head window.
              head.data = Buffer.concat(head.chunks);
              head.chunks = [];
              head.done = true;
              wakeWaiters(true);
              upRes.destroy();
            }
          });
          upRes.on("end", () => {
            if (!head.done) {
              head.data = Buffer.concat(head.chunks);
              head.chunks = [];
              head.done = true;
              wakeWaiters(true);
            }
            resolve();
          });
          upRes.on("close", () => {
            if (!head.done) {
              if (head.receivedBytes > 0 && !lease.released && head.receivedBytes >= Math.min(totalSize, LEASE_HEAD_CACHE_BYTES)) {
                head.data = Buffer.concat(head.chunks);
                head.chunks = [];
                head.done = true;
                wakeWaiters(true);
              } else {
                failHead();
              }
            }
            resolve();
          });
          upRes.on("error", onError);
        },
      });
    });
  }

  /** Lets releasing the lease cancel its warmup requests. */
  private trackWarmRequest(lease: ActivePlaybackLease, upReq: http.ClientRequest): void {
    lease.warmRequests.add(upReq);
    upReq.once("close", () => lease.warmRequests.delete(upReq));
  }

  private startTailWarmup(lease: ActivePlaybackLease, totalSize: number): void {
    if (lease.released || !this.origin || totalSize <= LEASE_HEAD_CACHE_BYTES) return;
    const tailStart = Math.max(0, totalSize - LEASE_TAIL_CACHE_BYTES);
    const tailEnd = totalSize - 1;

    lease.tailWarmPromise = new Promise((resolve) => {
      const done = () => resolve();
      this.requestFromHost(lease, {
        path: `file/${lease.movieId}`,
        headers: { Range: `bytes=${tailStart}-${tailEnd}` },
        what: "tail warmup",
        stopped: () => lease.released,
        onRequest: (upReq) => this.trackWarmRequest(lease, upReq),
        onStopped: done,
        onRefused: done,
        onError: done,
        onResponse: (upRes, status) => {
          if (status !== 206) {
            upRes.destroy();
            resolve();
            return;
          }
          const cr = parseContentRange(typeof upRes.headers["content-range"] === "string" ? upRes.headers["content-range"] : undefined);
          if (!cr || cr.start !== tailStart || cr.end !== tailEnd || cr.total !== totalSize) {
            upRes.destroy();
            resolve();
            return;
          }

          const chunks: Buffer[] = [];
          let received = 0;
          const expected = tailEnd - tailStart + 1;
          upRes.on("data", (chunk: Buffer) => {
            if (lease.released) {
              upRes.destroy();
              return;
            }
            received += chunk.length;
            if (received > expected + 64 * 1024) {
              upRes.destroy();
              return;
            }
            chunks.push(chunk);
          });
          upRes.on("end", () => {
            if (!lease.released && received === expected) {
              lease.tailCache = { start: tailStart, data: Buffer.concat(chunks) };
            }
            resolve();
          });
          upRes.on("error", done);
          upRes.on("close", done);
        },
      });
    });
  }

  private waitForHeadBytes(head: LeaseHeadBuffer, needBytes: number): Promise<void> {
    if (head.done || head.receivedBytes >= needBytes) return Promise.resolve();
    return new Promise((resolve) => {
      head.waiters.push({ needBytes, resolve });
    });
  }

  /**
   * One request for a playing movie, signed in as this device. When the sign-in or the stream token has
   * expired it is renewed and the request sent once more. Exactly one of the callbacks ends the request.
   */
  private requestFromHost(lease: ActivePlaybackLease, options: {
    /** Below the lease's `/s/:token/`. */
    path: string;
    method?: "GET" | "HEAD";
    headers?: Record<string, string>;
    timeoutMs?: number;
    /** Names the request in its timeout error. */
    what: string;
    /** True once nobody wants the answer. */
    stopped: () => boolean;
    /** Each request as it is sent, the repeated one too. */
    onRequest?: (upReq: http.ClientRequest) => void;
    onResponse: (upRes: http.IncomingMessage, status: number, upReq: http.ClientRequest) => void;
    onStopped: () => void;
    /** The host refused and could not be asked to renew. */
    onRefused: (status: number) => void;
    onError: () => void;
  }): void {
    const send = (allowRetry: boolean): void => {
      if (options.stopped() || !this.origin) {
        options.onStopped();
        return;
      }
      const sent = this.sentCookies();
      const url = new URL(`/s/${lease.remoteToken}/${options.path}`, this.origin);
      const isHttps = url.protocol === "https:";
      const upReq = (isHttps ? https : http).request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          method: options.method ?? "GET",
          path: url.pathname + url.search,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers: { Cookie: sent.header, "Accept-Encoding": "identity", ...options.headers },
          timeout: options.timeoutMs ?? STREAM_HEADER_TIMEOUT_MS,
        },
        (upRes) => {
          this.onStreamHeaders(upReq, upRes, sent, lease);
          const status = upRes.statusCode || 502;
          if (options.stopped()) {
            upRes.destroy();
            options.onStopped();
          } else if ((status === 401 || status === 403) && allowRetry) {
            upRes.resume();
            void (async () => {
              if (status === 401) await this.ensureSession(sent.session);
              if (await this.renewRemoteStreamToken(lease)) send(false);
              else options.onRefused(status);
            })();
          } else {
            options.onResponse(upRes, status, upReq);
          }
        },
      );
      options.onRequest?.(upReq);
      upReq.on("timeout", () => upReq.destroy(new Error(`Remote host ${options.what} timed out`)));
      upReq.on("error", options.onError);
      upReq.end();
    };
    send(true);
  }

  /** Ends a request the player gave up on before the host answered. */
  private abortWithPlayer(upReq: http.ClientRequest, res: http.ServerResponse, done: () => void): void {
    const abort = () => {
      if (!upReq.destroyed) upReq.destroy();
      done();
    };
    res.once("close", abort);
    upReq.once("response", () => res.removeListener("close", abort));
  }

  /** Sends the host's answer on to the player. Either side closing ends the other. */
  private pipeToPlayer(upReq: http.ClientRequest, upRes: http.IncomingMessage, res: http.ServerResponse, done: () => void): void {
    res.once("close", () => {
      if (!upRes.destroyed) upRes.destroy();
      if (!upReq.destroyed) upReq.destroy();
    });
    upRes.on("error", () => {
      // Our own aborts follow a closed local response; anything else is the host going away.
      if (!res.destroyed) this.noteFailure();
      if (!res.destroyed) res.destroy();
      done();
    });
    res.once("finish", done);
    res.once("close", done);
    upRes.pipe(res);
  }

  /** The rest of a range whose first bytes came from memory. The headers are sent, so any failure ends the response. */
  private pipeUpstreamContinuation(
    entry: LoopbackStreamEntry,
    startByte: number,
    endByte: number,
    res: http.ServerResponse,
  ): Promise<void> {
    return new Promise((resolve) => {
      const giveUp = () => {
        if (!res.destroyed) res.destroy();
        resolve();
      };
      this.requestFromHost(entry.session, {
        path: `file/${entry.movieId}`,
        headers: { Range: `bytes=${startByte}-${endByte}` },
        what: "media read",
        stopped: () => res.destroyed || entry.session.released,
        onRequest: (upReq) => this.abortWithPlayer(upReq, res, resolve),
        onStopped: giveUp,
        onRefused: giveUp,
        onError: () => {
          if (!res.destroyed) this.noteFailure();
          giveUp();
        },
        onResponse: (upRes, status, upReq) => {
          if (status !== 206) {
            upRes.destroy();
            giveUp();
            return;
          }
          this.pipeToPlayer(upReq, upRes, res, resolve);
        },
      });
    });
  }

  /** Answers the player with the host's own status, headers and body. */
  private proxyFromHost(
    entry: LoopbackStreamEntry,
    method: "GET" | "HEAD",
    res: http.ServerResponse,
    request: { path: string; what: string; headers?: Record<string, string>; timeoutMs?: number; passHeaders: readonly string[] },
  ): Promise<void> {
    return new Promise((resolve) => {
      const answer = (status: number, text?: string) => {
        if (!res.headersSent && !res.destroyed) res.writeHead(status, text ? { "Content-Type": "text/plain" } : undefined).end(text);
      };
      this.requestFromHost(entry.session, {
        ...request,
        method,
        stopped: () => res.destroyed || entry.session.released,
        onRequest: (upReq) => this.abortWithPlayer(upReq, res, resolve),
        onStopped: () => { answer(404); resolve(); },
        onRefused: (status) => { answer(status, "Unauthorized"); resolve(); },
        onError: () => {
          if (!res.destroyed) this.noteFailure();
          if (res.headersSent) res.destroy();
          else answer(502, "Bad Gateway");
          resolve();
        },
        onResponse: (upRes, status, upReq) => {
          const outHeaders: http.OutgoingHttpHeaders = {};
          for (const key of request.passHeaders) {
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
          this.pipeToPlayer(upReq, upRes, res, resolve);
        },
      });
    });
  }

  private async tryServeFromLeaseCache(
    entry: LoopbackStreamEntry,
    method: "GET" | "HEAD",
    rangeHeader: string,
    ifRangeHeader: string,
    res: http.ServerResponse,
  ): Promise<boolean> {
    if (method !== "GET") return false;
    const lease = entry.session;
    const head = lease.headBuffer;
    const parsedRange = rangeHeader ? parseByteRange(rangeHeader) : { start: 0, end: null };
    if (!parsedRange) return false;

    const ifRangeOk = (meta: LeaseMediaMeta): boolean => {
      if (!ifRangeHeader) return true;
      return ifRangeHeader === meta.etag || ifRangeHeader === meta.lastModified;
    };

    const buildHeaders = (meta: LeaseMediaMeta, start: number, end: number, isPartial: boolean): http.OutgoingHttpHeaders => {
      const headers: http.OutgoingHttpHeaders = {
        "content-type": meta.contentType,
        "content-length": end - start + 1,
        "accept-ranges": "bytes",
      };
      if (isPartial) headers["content-range"] = `bytes ${start}-${end}/${meta.totalSize}`;
      if (meta.etag) headers.etag = meta.etag;
      if (meta.lastModified) headers["last-modified"] = meta.lastModified;
      return headers;
    };

    // 1. Head cache hit (assertMediaSource bytes=0-4095, mpv container header, or initial bytes=0- stream)
    if (head && !head.failed && parsedRange.start < LEASE_HEAD_CACHE_BYTES) {
      if (parsedRange.start === 0 && parsedRange.end !== null && parsedRange.end < LEASE_HEAD_CACHE_BYTES) {
        // Bounded small prefix request: resolve as soon as enough bytes have arrived (no waiting for full 1 MiB).
        await this.waitForHeadBytes(head, parsedRange.end + 1);
        const meta = lease.mediaMeta;
        if (!head.failed && meta && ifRangeOk(meta) && head.receivedBytes > 0 && !res.destroyed && !lease.released) {
          const buf = head.data ?? Buffer.concat(head.chunks);
          const reqEnd = Math.min(parsedRange.end, meta.totalSize - 1);
          if (buf.length > reqEnd) {
            const slice = buf.subarray(0, reqEnd + 1);
            res.writeHead(206, buildHeaders(meta, 0, reqEnd, true));
            res.end(slice);
            return true;
          }
        }
      } else if (lease.headWarmPromise) {
        // Wait for the bounded 1 MiB head warmup to finish so we can serve from RAM (+ seamless continuation if needed).
        await lease.headWarmPromise;
        const meta = lease.mediaMeta;
        if (!head.failed && head.data && meta && ifRangeOk(meta) && !res.destroyed && !lease.released) {
          const total = meta.totalSize;
          if (parsedRange.start >= total) return false;
          const reqEnd = parsedRange.end !== null ? Math.min(parsedRange.end, total - 1) : total - 1;
          const isPartial = Boolean(rangeHeader);
          if (parsedRange.start < head.data.length) {
            const cachedEnd = Math.min(reqEnd, head.data.length - 1);
            const slice = head.data.subarray(parsedRange.start, cachedEnd + 1);
            res.writeHead(isPartial ? 206 : 200, buildHeaders(meta, parsedRange.start, reqEnd, isPartial));
            if (cachedEnd >= reqEnd) {
              res.end(slice);
              return true;
            }
            res.write(slice);
            await this.pipeUpstreamContinuation(entry, cachedEnd + 1, reqEnd, res);
            return true;
          }
        }
      }
    }

    // 2. Tail cache hit (MKV Cues / MP4 moov seek near EOF)
    if (lease.tailWarmPromise && lease.mediaMeta) {
      const total = lease.mediaMeta.totalSize;
      const tailFloor = Math.max(0, total - LEASE_TAIL_CACHE_BYTES);
      if (parsedRange.start >= tailFloor && parsedRange.start < total) {
        await lease.tailWarmPromise;
        const meta = lease.mediaMeta;
        const tail = lease.tailCache;
        if (tail && meta && ifRangeOk(meta) && parsedRange.start >= tail.start && !res.destroyed && !lease.released) {
          const reqEnd = parsedRange.end !== null ? Math.min(parsedRange.end, meta.totalSize - 1) : meta.totalSize - 1;
          const offset = parsedRange.start - tail.start;
          const endOffset = reqEnd - tail.start + 1;
          if (offset >= 0 && endOffset <= tail.data.length && reqEnd >= parsedRange.start) {
            const slice = tail.data.subarray(offset, endOffset);
            res.writeHead(206, buildHeaders(meta, parsedRange.start, reqEnd, true));
            res.end(slice);
            return true;
          }
        }
      }
    }

    return false;
  }

  private async proxyMediaRange(entry: LoopbackStreamEntry, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    entry.responses.add(res);
    res.once("close", () => entry.responses.delete(res));

    const method = (req.method || "GET").toUpperCase() === "HEAD" ? "HEAD" : "GET";
    const rawRange = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
    const rangeHeader = rawRange && RANGE_RE.test(rawRange) ? rawRange : "";
    const ifRangeHeader = typeof req.headers["if-range"] === "string" ? req.headers["if-range"].trim() : "";

    if (await this.tryServeFromLeaseCache(entry, method, rangeHeader, ifRangeHeader, res)) {
      return;
    }

    await this.proxyFromHost(entry, method, res, {
      path: `file/${entry.movieId}`,
      what: "media read",
      headers: { ...(rangeHeader ? { Range: rangeHeader } : {}), ...(ifRangeHeader ? { "If-Range": ifRangeHeader } : {}) },
      passHeaders: MEDIA_HEADERS,
    });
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
    await this.proxyFromHost(entry, method, res, {
      path: `hls/${entry.movieId}/${subPath}${search}`,
      what: "HLS read",
      timeoutMs: HLS_HEADER_TIMEOUT_MS,
      passHeaders: [...MEDIA_HEADERS, "cache-control"],
    });
  }

  /** Stops background timers, active leases, and loopback proxy without altering remote-host.json. */
  suspend(): void {
    this.epoch += 1;
    this.stopTimers();
    this.releaseAllLeases();
    this.closeProxyServer();
    this.clearArtCache();
    this.publishState();
  }

  close(): void {
    this.closed = true;
    this.stopTimers();
    this.releaseAllLeases();
    this.closeProxyServer();
    this.clearArtCache();
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
    this.httpsControlAgent.destroy();
    this.httpControlAgent.destroy();
  }
}

const defaultManager = new RemoteHostManager();

function disabledRemoteHostState(): RemoteHostState {
  return {
    configured: false,
    status: "off",
    remembered: false,
    enabled: false,
    connected: false,
    url: "",
    hostLabel: "",
    needsAuth: false,
    movieCount: 0,
    lastSyncedAt: null,
    error: null,
    savedHosts: [],
    auto: { enabled: false, order: [], wake: false, canWake: false },
  };
}

function remoteHostLabDisabledAction(): RemoteHostActionResponse {
  return { ok: false, state: disabledRemoteHostState(), error: labDisabledError("remoteHost") };
}

export const isRemoteHostEnabled = (): boolean =>
  isLabEnabled("remoteHost") && defaultManager.isEnabled();
export const getRemoteHostState = (): RemoteHostState =>
  (isLabEnabled("remoteHost") ? defaultManager.getState() : disabledRemoteHostState());
export const onRemoteHostStateChange = (cb: (state: RemoteHostState) => void): (() => void) =>
  defaultManager.onStateChange(cb);
export const setRemoteHostAuto = (auto: RemoteHostAuto): void => {
  if (!isLabEnabled("remoteHost")) return;
  defaultManager.setAuto(auto);
};
export const checkRemoteHost = (url: string): Promise<boolean> =>
  (isLabEnabled("remoteHost") ? defaultManager.checkHost(url) : Promise.resolve(false));
export const isRemoteHostStreaming = (): boolean =>
  isLabEnabled("remoteHost") && defaultManager.isStreaming();
export const handleRemoteHostWake = (): void => {
  if (!isLabEnabled("remoteHost")) return;
  defaultManager.handleWake();
};
export const connectRemoteHost = (url: string, password: string): Promise<RemoteHostActionResponse> =>
  (isLabEnabled("remoteHost") ? defaultManager.connect(url, password) : Promise.resolve(remoteHostLabDisabledAction()));
export const disconnectRemoteHost = (): Promise<RemoteHostActionResponse> =>
  (isLabEnabled("remoteHost") ? defaultManager.disconnect() : Promise.resolve(remoteHostLabDisabledAction()));
export const connectSavedRemoteHost = (url: string): Promise<RemoteHostActionResponse> =>
  (isLabEnabled("remoteHost") ? defaultManager.connectSaved(url) : Promise.resolve(remoteHostLabDisabledAction()));
export const forgetRemoteHost = (url: string): Promise<RemoteHostActionResponse> =>
  (isLabEnabled("remoteHost") ? defaultManager.forget(url) : Promise.resolve(remoteHostLabDisabledAction()));
export const testRemoteHost = (): Promise<RemoteHostActionResponse> =>
  (isLabEnabled("remoteHost") ? defaultManager.testConnection() : Promise.resolve(remoteHostLabDisabledAction()));
export const getRemoteLibraryFiles = (forceRefresh = false): Promise<LibraryFilePayload[]> =>
  (isLabEnabled("remoteHost") ? defaultManager.buildLibraryFiles(forceRefresh) : Promise.resolve([]));
export const getCachedRemoteMovie = (movieId: string): BrowserMovie | null =>
  (isLabEnabled("remoteHost") ? defaultManager.getCachedMovie(movieId) : null);
export const fetchRemoteMovieInfo = (movieId: string): Promise<BrowserMovieInfo | null> =>
  (isLabEnabled("remoteHost") ? defaultManager.fetchMovieInfo(movieId) : Promise.resolve(null));
export const prefetchRemoteMovie = (movieId: string, reason: "page" | "hover" = "page"): Promise<void> =>
  (isLabEnabled("remoteHost") ? defaultManager.prefetchMovie(movieId, reason) : Promise.resolve());
export const cancelRemoteMoviePrefetch = (movieId?: string): Promise<void> =>
  (isLabEnabled("remoteHost") ? defaultManager.cancelPrefetch(movieId) : Promise.resolve());
export const setRemoteMovieFavorite = (moviePath: string, favorite: boolean): Promise<{ ok: boolean; favorite?: boolean; error?: string }> => {
  if (!isLabEnabled("remoteHost")) return Promise.resolve({ ok: false, error: labDisabledError("remoteHost") });
  const id = parseRemoteMovieId(moviePath);
  if (!id) return Promise.resolve({ ok: false, error: "Invalid remote movie path" });
  return defaultManager.setFavorite(id, favorite);
};
export const copyUrlOnRemoteHost = (req: CopyUrlRequest): Promise<{ ok: boolean; jobId?: string; error?: string }> =>
  (isLabEnabled("remoteHost") ? defaultManager.copyUrl(req) : Promise.resolve({ ok: false, error: labDisabledError("remoteHost") }));
export const getRemoteMovieDescription = (title: string, year: string, posterUrl?: string, moviePath?: string): MovieDescription | null =>
  (isLabEnabled("remoteHost") ? defaultManager.getMovieDescription(title, year, posterUrl, moviePath) : null);
export const getRemoteShowDescription = (show: string): MovieDescription | null =>
  (isLabEnabled("remoteHost") ? defaultManager.getShowDescription(show) : null);
export const createRemotePlayerStreams = (
  movieId: string,
  infoOrPromise?: BrowserMovieInfo | Promise<BrowserMovieInfo | null> | null,
  quality?: string,
): Promise<{ ok: true; streams: RemotePlayerStreams } | { ok: false; error: string }> =>
  (isLabEnabled("remoteHost")
    ? defaultManager.createPlayerStreams(movieId, infoOrPromise, quality)
    : Promise.resolve({ ok: false, error: labDisabledError("remoteHost") }));
export const getRemoteStreamPort = (): number =>
  (isLabEnabled("remoteHost") ? defaultManager.getStreamPort() : 0);
export const isPermittedRemoteStreamUrl = (url: string, kind: "movie" | "subtitle"): boolean =>
  isLabEnabled("remoteHost") && defaultManager.isPermittedStreamUrl(url, kind);
export const suspendRemoteHost = (): void => defaultManager.suspend();
export const closeRemoteHost = (): void => defaultManager.close();
