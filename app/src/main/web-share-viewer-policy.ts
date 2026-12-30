/**
 * Viewer policy for browser sessions (public Web Share, Phase 2). Pure: no store, Electron or
 * network access, so the same checks can run on every transport and in tests.
 *
 * - Route allowlist: exact method + path + query keys, matching gateway/README.md
 *   ("Browser routes"). Everything else is denied before any handler runs.
 * - Session context: the gateway-to-host BrowserSessionContext, validated and failing closed.
 * - Capabilities: WEB_SHARE_PERMISSIONS by role. "viewer" is the only role.
 */
import { MOVIE_COPY_KINDS, type CopyUrlRequest, type MovieCopyKind } from "../shared/types";
import {
  WEB_SHARE_PERMISSIONS,
  WEB_SHARE_PROFILE_ID,
  type BrowserPermission,
  type BrowserRole,
  type BrowserSessionContext,
} from "../shared/web-share-browser";

// ---------- Capabilities ----------

/** True when `role` holds `permission`. Unknown roles hold nothing. */
export function roleCan(role: BrowserRole, permission: BrowserPermission): boolean {
  const granted = Object.prototype.hasOwnProperty.call(WEB_SHARE_PERMISSIONS, role)
    ? (WEB_SHARE_PERMISSIONS[role] as readonly BrowserPermission[])
    : [];
  return granted.includes(permission);
}

// ---------- Session context ----------

const SESSION_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SESSION_KEYS = new Set(["sessionId", "profileId", "role", "expiresAtMs"]);
/** Profiles a session may name in v1. Personal profiles can extend this later. */
const KNOWN_PROFILES = new Set<string>([WEB_SHARE_PROFILE_ID]);

/**
 * Validate the gateway's session context for one request. Returns a fresh frozen copy, or null for
 * anything unexpected: extra keys, a non-viewer role, an unknown profile, a malformed id, or an
 * expiry at or before `nowMs`. Never build this from browser JSON.
 */
export function validateViewerSession(raw: unknown, nowMs: number): BrowserSessionContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== SESSION_KEYS.size || !keys.every((k) => SESSION_KEYS.has(k))) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== "string" || !SESSION_ID_RE.test(r.sessionId)) return null;
  if (typeof r.profileId !== "string" || !KNOWN_PROFILES.has(r.profileId)) return null;
  if (r.role !== "viewer") return null;
  if (typeof r.expiresAtMs !== "number" || !Number.isSafeInteger(r.expiresAtMs)) return null;
  if (!Number.isFinite(nowMs) || r.expiresAtMs <= nowMs) return null;
  return Object.freeze({ sessionId: r.sessionId, profileId: r.profileId, role: "viewer", expiresAtMs: r.expiresAtMs });
}

// ---------- Routes ----------

export type ViewerRouteKind =
  | "page" | "asset" | "session" | "library" | "movie" | "poster" | "art"
  | "lease" | "favorite" | "watchlist" | "tracks" | "prefetch" | "copyUrl" | "stream" | "media" | "file" | "hls" | "subs" | "download";

export interface ViewerRoute {
  kind: ViewerRouteKind;
  method: "GET" | "HEAD" | "POST";
  /** Permission the session must hold; null for the shell, its assets and the session itself. */
  permission: BrowserPermission | null;
  /** Normalized path (no query). */
  path: string;
  query: ReadonlyMap<string, string>;
  movieId?: string;
  streamToken?: string;
  /** Page file for kind "page". */
  page?: "app" | "player";
  /** Path below /assets/ for kind "asset". */
  asset?: string;
  artKind?: string;
  /** Smaller copy to save, for kind "download". */
  copy?: MovieCopyKind;
  /** Path below /hls/:movieId/ for kind "hls". */
  hlsPath?: string;
  trackId?: string;
  subtitleFormat?: "vtt" | "pgs";
  /** POST routes carry a JSON body; every other route must not. */
  body: "json" | "none";
}

export type ViewerRouteDecision =
  | { ok: true; route: ViewerRoute }
  | { ok: false; status: 400 | 404; error: "bad_request" | "not_found" };

/**
 * Exact paths below /assets/ that the viewer shell (app.html and player.html) loads, directly or
 * through module imports and stylesheets. The remote-control page and its assets are not included.
 * tests/web-share-viewer.cjs fails when the pages' asset graph drifts from this list.
 */
export const VIEWER_STATIC_ASSETS: readonly string[] = Object.freeze([
  "api.js",
  "append-slicer.js",
  "app-ui/ambient.js",
  "app-ui/app.css",
  "app-ui/app.js",
  "app-ui/bridge.js",
  "app-ui/prefetch.js",
  "app-ui/view.js",
  "audio-format.js",
  "detail-preload.js",
  "playback-buffer.js",
  "fonts/Inter.ttf",
  "hls-choice.js",
  "hls-loader.js",
  "icons/apple-touch-icon-180.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "keep-awake.js",
  "manifest.webmanifest",
  "playback-info.js",
  "player.css",
  "player.js",
  "segment-prefetch.js",
  "renderer/format-logos/dolby-vision.png",
  "renderer/format-logos/hdr.svg",
  "renderer/icon.png",
  "stream-stats.js",
  "subtitle-appearance.css",
  "subtitle-appearance.js",
  "tokens.css",
  "vendor/hls.min.js",
  "video-format.js",
]);
/** Private copy, so a caller cannot widen the default allowlist at runtime. */
const DEFAULT_STATIC_ASSETS: ReadonlySet<string> = new Set(VIEWER_STATIC_ASSETS);

export interface ViewerRoutePolicyOptions {
  /** Exact asset paths below /assets/. Defaults to VIEWER_STATIC_ASSETS; nothing else is served. */
  staticAssets?: ReadonlySet<string>;
}

const MAX_URL_LENGTH = 2048;
const MOVIE_ID = "[A-Za-z0-9_-]{1,128}";
const MOVIE_ID_RE = new RegExp(`^${MOVIE_ID}$`);
const STREAM_TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
/** Only unreserved characters: no percent-encoding, backslashes or other ambiguous forms. */
const SAFE_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;
const SAFE_QUERY_PART_RE = /^[A-Za-z0-9._~-]*$/;
const ART_KIND_RE = /^(?:backdrop(?:-[1-4])?|card-backdrop|logo|cast-(?:\d|1[01]))$/;
const HLS_PATH_RE = /^(?:master\.m3u8|(?:a\d{1,2}-(?:copy|aac|flac)|noaudio)\/(?:index\.m3u8|init\.mp4|\d{1,6}\.m4s))$/;
/** WebVTT text subtitles and paged PGS bitmap overlays. */
const SUBS_RE = new RegExp(`^/subs/(${MOVIE_ID})/([A-Za-z0-9_-]{1,32})\\.(vtt|pgs)$`);
const ASSET_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){0,3}$/;
const ASSET_EXTENSIONS = new Set([
  ".js", ".mjs", ".css", ".json", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico",
  ".woff", ".woff2", ".ttf", ".otf", ".webmanifest",
]);

type QueryRule = (value: string) => boolean;
const QUALITY = new Set(["auto", "original", "1080p", "720p"]);
const CUSTOM_QUALITY_RE = /^([1-9]\d{0,2})mbps$/;
function isValidQuality(v: string): boolean {
  if (QUALITY.has(v)) return true;
  const m = CUSTOM_QUALITY_RE.exec(v);
  if (!m) return false;
  const mbps = Number(m[1]);
  return mbps >= 2 && mbps <= 100;
}
const VIDEO = new Set(["auto", "h264"]);
const SOUND = new Set(["auto", "flac"]);
const HLS_CHOICE_RULES: Record<string, QueryRule> = {
  quality: isValidQuality,
  video: (v) => VIDEO.has(v),
  sound: (v) => SOUND.has(v),
};
const HLS_MASTER_RULES: Record<string, QueryRule> = {
  ...HLS_CHOICE_RULES,
  start: (v) => /^\d{1,5}(?:\.\d{1,3})?$/.test(v) && Number(v) <= 86400,
  aacOnly: (v) => v === "1",
  videoReason: (v) => /^(canplaytype|capabilities|codec|hdr|error)$/.test(v),
  audio: (v) => /^[A-Za-z0-9_-]{1,32}$/.test(v),
};
const PLAYER_PAGE_RULES: Record<string, QueryRule> = {
  movieId: (v) => MOVIE_ID_RE.test(v),
  startSec: (v) => /^\d{1,5}$/.test(v),
  standby: (v) => v === "1",
};
const SUBS_RULES: Record<string, QueryRule> = {
  page: (v) => /^\d{1,5}$/.test(v),
};
const NO_QUERY: Record<string, QueryRule> = {};

const deny = (): ViewerRouteDecision => ({ ok: false, status: 404, error: "not_found" });
const bad = (): ViewerRouteDecision => ({ ok: false, status: 400, error: "bad_request" });

/** Split and validate a query string. Duplicate, unknown or encoded keys and values are rejected. */
function parseQuery(raw: string | null, rules: Record<string, QueryRule>): Map<string, string> | null {
  const out = new Map<string, string>();
  if (raw === null) return out;
  if (!raw) return null; // a bare "?" is ambiguous
  for (const part of raw.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (!SAFE_QUERY_PART_RE.test(key) || !SAFE_QUERY_PART_RE.test(value)) return null;
    if (out.has(key) || !Object.prototype.hasOwnProperty.call(rules, key) || !rules[key](value)) return null;
    out.set(key, value);
  }
  return out;
}

/**
 * Match one browser request against the viewer allowlist. `rawUrl` is the request target exactly as
 * received (path plus optional query). Malformed or ambiguous targets answer 400; anything not on
 * the allowlist, including a known path with the wrong method, answers 404 without naming why.
 */
export function matchViewerRoute(method: string, rawUrl: string, opts: ViewerRoutePolicyOptions = {}): ViewerRouteDecision {
  if (method !== "GET" && method !== "HEAD" && method !== "POST") return deny();
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > MAX_URL_LENGTH) return bad();
  if (rawUrl.includes("#")) return bad();
  const q = rawUrl.indexOf("?");
  const path = q < 0 ? rawUrl : rawUrl.slice(0, q);
  const rawQuery = q < 0 ? null : rawUrl.slice(q + 1);
  if (!SAFE_PATH_RE.test(path)) return bad();
  if (path !== "/") {
    if (path.endsWith("/")) return bad();
    for (const seg of path.slice(1).split("/")) {
      if (!seg || seg === "." || seg === "..") return bad();
    }
  }

  const route = (
    kind: ViewerRouteKind,
    permission: BrowserPermission | null,
    rules: Record<string, QueryRule>,
    extra: Partial<ViewerRoute> = {},
  ): ViewerRouteDecision => {
    const query = parseQuery(rawQuery, rules);
    if (!query) return bad();
    return {
      ok: true,
      route: { kind, method: method as ViewerRoute["method"], permission, path, query, body: method === "POST" ? "json" : "none", ...extra },
    };
  };

  // Tokenized media: GET/HEAD for original bytes, GET only for HLS and subtitles.
  const tokenMatch = /^\/s\/([^/]+)(\/.+)$/.exec(path);
  if (tokenMatch) {
    const [, streamToken, rest] = tokenMatch;
    if (!STREAM_TOKEN_RE.test(streamToken)) return deny();
    const media = /^\/(media|file)\/([^/]+)$/.exec(rest);
    if (media) {
      if (method === "POST" || !MOVIE_ID_RE.test(media[2])) return deny();
      return route(media[1] as "media" | "file", "play", NO_QUERY, { streamToken, movieId: media[2] });
    }
    if (method !== "GET") return deny();
    const hls = /^\/hls\/([^/]+)\/(.+)$/.exec(rest);
    if (hls) {
      if (!MOVIE_ID_RE.test(hls[1]) || !HLS_PATH_RE.test(hls[2])) return deny();
      const rules = hls[2] === "master.m3u8" ? HLS_MASTER_RULES : HLS_CHOICE_RULES;
      return route("hls", "play", rules, { streamToken, movieId: hls[1], hlsPath: hls[2] });
    }
    const subs = SUBS_RE.exec(rest);
    if (subs) {
      const subtitleFormat = subs[3] === "pgs" ? "pgs" : "vtt";
      return route("subs", "play", SUBS_RULES, { streamToken, movieId: subs[1], trackId: subs[2], subtitleFormat });
    }
    return deny(); // /live, unscoped aliases and anything else
  }

  if (method === "POST") {
    if (path === "/api/playback") return route("lease", "play", NO_QUERY);
    if (path === "/api/favorite") return route("favorite", "editFavorites", NO_QUERY);
    if (path === "/api/tracks") return route("tracks", "play", NO_QUERY);
    if (path === "/api/prefetch") return route("prefetch", "play", NO_QUERY);
    if (path === "/api/copy-url") return route("copyUrl", "play", NO_QUERY);
    if (path === "/api/watchlist") return route("watchlist", "editWatchlist", NO_QUERY);
    return deny();
  }
  // Smaller copies, for saving on a phone. No stream token: a download outlives a playback lease.
  const download = /^\/api\/download\/([^/]+)\/([^/]+)$/.exec(path);
  if (download) {
    const copy = MOVIE_COPY_KINDS.find((kind) => kind === download[2]);
    return copy && MOVIE_ID_RE.test(download[1]) ? route("download", "play", NO_QUERY, { movieId: download[1], copy }) : deny();
  }
  if (method === "HEAD") return deny(); // HEAD exists only for original media bytes and downloads

  if (path === "/") return route("page", null, NO_QUERY, { page: "app" });
  if (path === "/player") return route("page", null, PLAYER_PAGE_RULES, { page: "player" });
  if (path.startsWith("/assets/")) {
    const asset = path.slice("/assets/".length);
    if (!ASSET_RE.test(asset)) return deny();
    const dot = asset.lastIndexOf(".");
    const ext = dot > 0 ? asset.slice(dot).toLowerCase() : "";
    if (!ASSET_EXTENSIONS.has(ext)) return deny();
    if (!(opts.staticAssets ?? DEFAULT_STATIC_ASSETS).has(asset)) return deny();
    return route("asset", null, NO_QUERY, { asset });
  }
  if (path === "/api/session") return route("session", null, NO_QUERY);
  if (path === "/api/library") return route("library", "browse", NO_QUERY);
  const api = /^\/api\/(movie|poster|stream)\/([^/]+)$/.exec(path);
  if (api) {
    if (!MOVIE_ID_RE.test(api[2])) return deny();
    const kind = api[1] as "movie" | "poster" | "stream";
    return route(kind, kind === "stream" ? "play" : "browse", NO_QUERY, { movieId: api[2] });
  }
  const art = /^\/api\/art\/([^/]+)\/([^/]+)$/.exec(path);
  if (art) {
    if (!MOVIE_ID_RE.test(art[1]) || !ART_KIND_RE.test(art[2])) return deny();
    return route("art", "browse", NO_QUERY, { movieId: art[1], artKind: art[2] });
  }
  return deny();
}

// ---------- Request shape ----------

export type HeaderBag = Record<string, string | string[] | undefined>;

/** Largest JSON body a viewer route accepts ({"movieId": <128 chars>, "on": false} fits easily). */
export const VIEWER_MAX_BODY_BYTES = 1024;
/** Largest JSON body for POST /api/copy-url (signed download URLs and optional cookies). */
export const VIEWER_COPY_URL_MAX_BODY_BYTES = 16 * 1024;

/**
 * Check headers against the matched route: no body on GET/HEAD, a bounded application/json body on
 * POST, no chunked or conflicting framing, and Range only as one byte range on original media and downloads.
 */
export function checkViewerRequestShape(route: ViewerRoute, headers: HeaderBag): { ok: true } | { ok: false; status: 400 | 413 | 415 } {
  const one = (name: string): string | undefined | null => {
    const v = headers[name];
    if (Array.isArray(v)) return null; // duplicated header: ambiguous
    return v;
  };
  const te = one("transfer-encoding");
  const cl = one("content-length");
  if (te === null || cl === null) return { ok: false, status: 400 };
  if (te !== undefined) return { ok: false, status: 400 };
  if (cl !== undefined && !/^\d{1,9}$/.test(cl)) return { ok: false, status: 400 };
  const length = cl === undefined ? 0 : Number(cl);
  if (route.body === "none") {
    if (length !== 0) return { ok: false, status: 400 };
  } else {
    const ct = one("content-type");
    if (ct === null) return { ok: false, status: 400 };
    if (String(ct ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return { ok: false, status: 415 };
    if (cl === undefined || length === 0) return { ok: false, status: 400 };
    const maxBody = route.kind === "copyUrl" ? VIEWER_COPY_URL_MAX_BODY_BYTES : VIEWER_MAX_BODY_BYTES;
    if (length > maxBody) return { ok: false, status: 413 };
  }
  const range = one("range");
  if (range === null) return { ok: false, status: 400 };
  if (range !== undefined) {
    if (route.kind !== "media" && route.kind !== "file" && route.kind !== "download") return { ok: false, status: 400 };
    if (!/^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range.trim())) return { ok: false, status: 400 };
  }
  return { ok: true };
}

const TRACK_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** Exactly {movieId, audioTrackId} or {movieId, subtitleTrackId} (null = subtitles off). */
export function parseViewerTrackBody(body: unknown): { movieId: string; audioTrackId?: string; subtitleTrackId?: string | null } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  const b = body as Record<string, unknown>;
  if (keys.length !== 2 || typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId)) return null;
  if (keys.includes("audioTrackId")) {
    return typeof b.audioTrackId === "string" && TRACK_ID_RE.test(b.audioTrackId) ? { movieId: b.movieId, audioTrackId: b.audioTrackId } : null;
  }
  if (keys.includes("subtitleTrackId")) {
    const id = b.subtitleTrackId;
    return id === null || (typeof id === "string" && TRACK_ID_RE.test(id)) ? { movieId: b.movieId, subtitleTrackId: id } : null;
  }
  return null;
}

/** Exactly {movieId, reason} to start a preload, or {movieId, cancel: true} to drop it. */
export function parseViewerPrefetchBody(body: unknown): { movieId: string; reason?: "page" | "hover" } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (Object.keys(b).length !== 2 || typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId)) return null;
  if (b.cancel === true) return { movieId: b.movieId };
  return b.reason === "page" || b.reason === "hover" ? { movieId: b.movieId, reason: b.reason } : null;
}

/** `{movieId, on}` exactly, with a well-formed id and a boolean. Anything else is null. */
export function parseViewerListBody(body: unknown): { movieId: string; on: boolean } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes("movieId") || !keys.includes("on")) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId) || typeof b.on !== "boolean") return null;
  return { movieId: b.movieId, on: b.on };
}

const COPY_URL_BODY_KEYS = new Set(["url", "filename", "dest", "cookie", "deepClean", "copies", "folderId"]);
const COPY_KIND_SET = new Set<string>(MOVIE_COPY_KINDS);

/** Validated POST /api/copy-url body from another Lumex desktop app. */
export function parseViewerCopyUrlBody(body: unknown): CopyUrlRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  for (const key of Object.keys(b)) {
    if (!COPY_URL_BODY_KEYS.has(key)) return null;
  }
  if (typeof b.url !== "string") return null;
  const url = b.url.trim();
  if (!/^https?:\/\//i.test(url) || url.length > 8192 || /[\0\r\n]/.test(url)) return null;
  const out: CopyUrlRequest = { url };
  if (b.filename !== undefined) {
    if (typeof b.filename !== "string" || b.filename.length > 512 || /[\0/\\]/.test(b.filename)) return null;
    const filename = b.filename.trim();
    if (filename === "." || filename === "..") return null;
    if (filename) out.filename = filename;
  }
  if (b.dest !== undefined) {
    if (typeof b.dest !== "string" || b.dest.length > 512 || b.dest.includes("\0")) return null;
    const dest = b.dest.trim();
    if (dest) out.dest = dest;
  }
  if (b.cookie !== undefined) {
    if (typeof b.cookie !== "string" || b.cookie.length > 4096 || /[\0\r\n]/.test(b.cookie)) return null;
    const cookie = b.cookie.trim();
    if (cookie) out.cookie = cookie;
  }
  if (b.deepClean !== undefined) {
    if (typeof b.deepClean !== "boolean") return null;
    out.deepClean = b.deepClean;
  }
  if (b.copies !== undefined) {
    if (!Array.isArray(b.copies) || b.copies.length > COPY_KIND_SET.size) return null;
    const seen = new Set<MovieCopyKind>();
    for (const kind of b.copies) {
      if (typeof kind !== "string" || !COPY_KIND_SET.has(kind) || seen.has(kind as MovieCopyKind)) return null;
      seen.add(kind as MovieCopyKind);
    }
    if (seen.size) out.copies = [...seen];
  }
  if (b.folderId !== undefined) {
    if (typeof b.folderId !== "string" || b.folderId.length > 128 || b.folderId.includes("\0")) return null;
    const folderId = b.folderId.trim();
    if (folderId) out.folderId = folderId;
  }
  return out;
}
