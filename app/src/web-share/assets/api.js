/**
 * Shared client API and UI helpers for Lumex Web Sharing.
 * Strictly follows app/src/shared/web-share-browser.ts.
 */

export const CSRF_HEADER = "x-lumex-csrf";
export const LOGIN_NOTICE_KEY = "lumex_web_share_login_notice";

let cachedSession = null;
let csrfToken = null;
let unauthorizedHandler = null;

export class ApiError extends Error {
  constructor(status, code, body, retryAfterSec = 0) {
    super(code || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code || "request_failed";
    this.body = body;
    this.retryAfterSec = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.ceil(retryAfterSec) : 0;
  }
}

export function setLoginNotice(code) {
  if (code !== "expired" && code !== "signed_out") return;
  try {
    sessionStorage.setItem(LOGIN_NOTICE_KEY, code);
  } catch {
    // Ignore when sessionStorage is unavailable.
  }
}

export function isBrowserSession(session) {
  return Boolean(
    session &&
    typeof session === "object" &&
    session.role === "viewer" &&
    Array.isArray(session.permissions)
  );
}

export function isAuthenticatedSession(session) {
  return isBrowserSession(session) && typeof session.csrfToken === "string" && session.csrfToken.length > 0;
}

/** Derive effective frontend capabilities from a BrowserSession (viewer). */
export function getSessionCapabilities(session) {
  const authenticated = isAuthenticatedSession(session);
  const perms = new Set(authenticated ? session.permissions.filter((p) => typeof p === "string") : []);
  return Object.freeze({
    authenticated,
    canBrowse: perms.has("browse"),
    canPlay: perms.has("play"),
    canEditFavorites: perms.has("editFavorites"),
    canEditWatchlist: perms.has("editWatchlist"),
    // Web Share is for the owner: a browser shares the desktop's per-movie track memory.
    rememberTracks: perms.has("play"),
    allowHistory: perms.has("browse"),
  });
}

function formatRetryWait(seconds) {
  const sec = Math.max(1, Math.ceil(Number(seconds) || 0));
  if (sec < 60) return `${sec} ${sec === 1 ? "second" : "seconds"}`;
  const mins = Math.ceil(sec / 60);
  return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
}

export function classifyPlaybackError(err, fallbackTitle = "Playback error", fallbackMessage = "Could not play this video stream.") {
  const status = Number(err && err.status) || 0;
  const body = err && err.body && typeof err.body === "object" ? err.body : null;
  const code = String((body && body.error) || (err && err.code) || "");
  const retryAfterSec = Math.max(
    0,
    Math.ceil(Number((err && err.retryAfterSec) || (body && body.retryAfterSec) || 0)) || 0
  );

  if (status === 401 || code === "unauthenticated") {
    return {
      kind: "expired",
      title: "Session expired",
      message: "Your session has expired. Sign in again to continue.",
      retryAfterSec: 0,
    };
  }
  if (code === "busy") {
    return {
      kind: "busy",
      title: "All playback slots are busy",
      message: retryAfterSec > 0
        ? `Too many streams are playing right now. Try again in ${formatRetryWait(retryAfterSec)}.`
        : "Too many streams are playing right now. Try again in a moment.",
      retryAfterSec,
    };
  }
  if (code === "rate_limited" || status === 429) {
    return {
      kind: "rate_limited",
      title: "Too many requests",
      message: retryAfterSec > 0
        ? `Please wait ${formatRetryWait(retryAfterSec)} and try again.`
        : "Please wait a moment and try again.",
      retryAfterSec,
    };
  }
  if (code === "cannot_convert" || status === 409) {
    return {
      kind: "cannot_convert",
      title: "This browser can't play this movie",
      message: "The computer sharing it can't convert it. Try Safari, a device that plays HEVC, or the Lumex app.",
      retryAfterSec: 0,
    };
  }
  if (code === "unavailable" || status === 503) {
    return {
      kind: "unavailable",
      title: "Lumex is unavailable",
      message: "Lumex is currently offline or restarting on the host. Try again in a moment.",
      retryAfterSec,
    };
  }
  if (code === "not_found" || status === 404) {
    return {
      kind: "not_found",
      title: "Movie unavailable",
      message: "This movie is no longer available in the shared library.",
      retryAfterSec: 0,
    };
  }
  if (code === "forbidden" || status === 403) {
    return {
      kind: "forbidden",
      title: "Playback unavailable",
      message: "You don't have permission to play this movie right now.",
      retryAfterSec: 0,
    };
  }
  return {
    kind: "error",
    title: fallbackTitle,
    message: fallbackMessage,
    retryAfterSec: 0,
  };
}

export function onUnauthorized(fn) {
  unauthorizedHandler = typeof fn === "function" ? fn : null;
}

export function getCachedSession() {
  return cachedSession;
}

export function setCachedSession(session) {
  cachedSession = session || null;
  csrfToken = isAuthenticatedSession(session) && typeof session.csrfToken === "string" && session.csrfToken
    ? session.csrfToken
    : null;
}

export function clearSessionState() {
  cachedSession = null;
  csrfToken = null;
}

function handleUnauthorized(err) {
  clearSessionState();
  if (unauthorizedHandler) {
    unauthorizedHandler(err);
  }
}

function readRetryAfterSec(data, response) {
  const fromBody = Number(data && data.retryAfterSec);
  if (Number.isFinite(fromBody) && fromBody > 0) return Math.ceil(fromBody);
  const header = response && response.headers && typeof response.headers.get === "function"
    ? response.headers.get("retry-after")
    : null;
  if (header) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed);
  }
  return 0;
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function apiFetch(path, options = {}) {
  const { method = "GET", body, skipLoginRedirect = false, signal } = options;
  const upperMethod = method.toUpperCase();
  const headers = {
    Accept: "application/json",
  };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  if (upperMethod !== "GET" && upperMethod !== "HEAD" && csrfToken) {
    headers[CSRF_HEADER] = csrfToken;
  }

  const response = await fetch(path, {
    method: upperMethod,
    credentials: "same-origin",
    keepalive: options.keepalive === true,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });

  const data = await parseJsonSafe(response);
  const retryAfterSec = readRetryAfterSec(data, response);

  if (response.status === 403 && !options.retried && isBrowserSession(cachedSession) &&
      upperMethod === "POST" && ["/api/favorite", "/api/watchlist", "/api/playback", "/api/tracks", "/logout"].includes(path)) {
    const fresh = await getSession();
    if (isBrowserSession(fresh) && fresh.csrfToken !== headers[CSRF_HEADER]) {
      return apiFetch(path, { ...options, retried: true });
    }
  }
  if (response.status === 401) {
    const err = new ApiError(401, (data && data.error) || "unauthenticated", data, retryAfterSec);
    if (!skipLoginRedirect) {
      handleUnauthorized(err);
    }
    throw err;
  }

  if (!response.ok) {
    throw new ApiError(response.status, (data && data.error) || "request_failed", data, retryAfterSec);
  }

  return data;
}

export async function getSession() {
  const session = await apiFetch("/api/session", { skipLoginRedirect: true });
  setCachedSession(session);
  return session;
}

export async function logoutSession() {
  try {
    await apiFetch("/logout", { method: "POST", skipLoginRedirect: true });
  } finally {
    clearSessionState();
    clearMovieInfoCache();
  }
}

/** Movies the host only has as an original file (MP4/M4V) are never opened in a browser. */
export const ORIGINAL_ONLY_REASON =
  "MP4 files must be cleaned before they play in a browser. On the host, upload the file if it is local, then choose Clean movie.";

/** The host lists original files as playable; a browser must not open them. */
export function forBrowser(movie) {
  return movie && movie.playable === true && movie.delivery === "original"
    ? { ...movie, playable: false, unplayableReason: ORIGINAL_ONLY_REASON }
    : movie;
}

export async function getLibrary() {
  const library = await apiFetch("/api/library");
  return library && Array.isArray(library.movies) ? { ...library, movies: library.movies.map(forBrowser) } : library;
}

/** Pass 2: tracks + playback info for one movie. Cached per page load; the host may probe on first call. */
const movieInfoCache = new Map();
export function clearMovieInfoCache() {
  movieInfoCache.clear();
}
export function getMovieInfo(movieId) {
  const key = String(movieId);
  if (!movieInfoCache.has(key)) {
    const request = apiFetch(`/api/movie/${encodeURIComponent(key)}`).catch((err) => {
      movieInfoCache.delete(key);
      throw err;
    });
    movieInfoCache.set(key, request);
  }
  return movieInfoCache.get(key);
}

/**
 * A short-lived token for streaming one movie to this player. Never cached: media, HLS and subtitle
 * URLs carry it as /s/:token/..., and a new one is fetched for every source attach.
 */
export async function getStreamToken(movieId) {
  return apiFetch(`/api/stream/${encodeURIComponent(String(movieId))}`);
}

/**
 * Remember an audio ({ audioTrackId }) or subtitle ({ subtitleTrackId }, null = off) choice for this
 * movie on every Lumex player. The cached movie info is refreshed so a replay in this page uses it.
 */
export async function saveTrackChoice(movieId, choice) {
  const key = String(movieId);
  // keepalive: a pick made just before the tab closes still lands.
  const result = await apiFetch("/api/tracks", { method: "POST", body: { movieId: key, ...choice }, keepalive: true });
  movieInfoCache.delete(key);
  return result;
}

/**
 * Keyboard navigation styling per design.md:
 * never draw focus rings; reuse hover state when navigating by keyboard.
 */
export function setupKeyboardNav() {
  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab" || event.key.startsWith("Arrow") || event.key === "Enter" || event.key === " ") {
      document.body.classList.add("keyboard-nav");
    }
  });
  document.addEventListener("pointerdown", () => {
    document.body.classList.remove("keyboard-nav");
  });
}

export function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, "0");
}

/**
 * Format seconds as H:MM:SS (or M:SS when under an hour unless forceHours is true).
 */
export function formatClock(seconds, forceHours = false) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return forceHours ? "0:00:00" : "0:00";
  }
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (forceHours || h > 0) {
    return `${h}:${pad2(m)}:${pad2(s)}`;
  }
  return `${m}:${pad2(s)}`;
}

export function setRangeFill(input) {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const val = Number(input.value) || 0;
  const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
  input.style.setProperty("--fill", `${pct}%`);
}

let toastTimer = null;
export function showToast(message, kind = "") {
  let region = document.getElementById("toastRegion");
  if (!region) {
    region = document.createElement("div");
    region.id = "toastRegion";
    region.className = "toast-region";
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    document.body.appendChild(region);
  }
  region.replaceChildren();
  const toast = document.createElement("div");
  toast.className = kind ? `toast is-${kind}` : "toast";
  toast.textContent = message;
  region.appendChild(toast);

  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    region.replaceChildren();
  }, 3200);
}
