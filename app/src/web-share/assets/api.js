/**
 * Shared client API, SSE manager, and UI helpers for Lumex Web Sharing.
 * Strictly follows app/src/shared/web-share-protocol.ts.
 */

export const CSRF_HEADER = "x-lumex-csrf";
export const PAIRING_CODE_LENGTH = 6;
export const DEVICE_NAME_MAX_LENGTH = 40;
export const LOGIN_NOTICE_KEY = "lumex_web_share_login_notice";

const SVG_NS = "http://www.w3.org/2000/svg";

let cachedSession = null;
let csrfToken = null;
let unpairedHandler = null;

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
    (session.role === "viewer" || session.role === "admin") &&
    Array.isArray(session.permissions)
  );
}

export function isAuthenticatedSession(session) {
  if (!session || typeof session !== "object") return false;
  if (isBrowserSession(session)) {
    return typeof session.csrfToken === "string" && session.csrfToken.length > 0;
  }
  return session.paired === true;
}

/**
 * Derive effective frontend capabilities from either a BrowserSession (viewer / future admin)
 * or a legacy paired WebShareSession (player / remote).
 *
 * Legacy `canUpload` grants are ignored: transfer capabilities require an explicit administrator
 * browser session, which cannot be obtained in production v1.
 */
export function getSessionCapabilities(session) {
  if (!isAuthenticatedSession(session)) {
    return Object.freeze({
      authenticated: false,
      isBrowser: false,
      isViewer: false,
      isAdmin: false,
      canBrowse: false,
      canPlay: false,
      canEditFavorites: false,
      canEditWatchlist: false,
      canViewTransfers: false,
      canUpload: false,
      canCancelTransfer: false,
      useEvents: false,
      reportState: false,
      usePrefetch: false,
      persistTrackChoices: false,
      rememberTracks: false,
      allowHistory: false,
      allowRemoteControls: false,
      authRedirectUrl: "/",
    });
  }

  if (isBrowserSession(session)) {
    const perms = new Set(session.permissions.filter((p) => typeof p === "string"));
    const isAdmin = session.role === "admin";
    const isViewer = session.role === "viewer";
    return Object.freeze({
      authenticated: true,
      isBrowser: true,
      isViewer,
      isAdmin,
      canBrowse: perms.has("browse"),
      canPlay: perms.has("play"),
      canEditFavorites: perms.has("editFavorites"),
      canEditWatchlist: perms.has("editWatchlist"),
      canViewTransfers: isAdmin && perms.has("viewTransfers"),
      canUpload: isAdmin && perms.has("upload"),
      canCancelTransfer: isAdmin && perms.has("cancelTransfer"),
      useEvents: false,
      reportState: false,
      usePrefetch: false,
      persistTrackChoices: false,
      // Web Share is for the owner: a browser shares the desktop's per-movie track memory.
      rememberTracks: perms.has("play"),
      allowHistory: perms.has("browse"),
      allowRemoteControls: false,
      authRedirectUrl: "/login",
    });
  }

  const isPlayer = session.role === "player";
  const isRemote = session.role === "remote";
  // Gateway mode leaves paired phones as remote-only controllers without list or history access.
  const remoteOnly = session.remoteOnly === true;
  const editable = session.guest !== true && !remoteOnly;
  return Object.freeze({
    authenticated: true,
    isBrowser: false,
    isViewer: false,
    isAdmin: false,
    canBrowse: true,
    canPlay: isPlayer,
    canEditFavorites: editable,
    canEditWatchlist: editable,
    canViewTransfers: false,
    canUpload: false,
    canCancelTransfer: false,
    useEvents: true,
    reportState: isPlayer,
    usePrefetch: isPlayer,
    persistTrackChoices: isPlayer,
    rememberTracks: isPlayer && session.guest !== true && !remoteOnly,
    allowHistory: !remoteOnly,
    allowRemoteControls: isRemote,
    authRedirectUrl: "/",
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

  if (status === 401 || code === "unauthenticated" || code === "unpaired") {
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

export function onUnpaired(fn) {
  unpairedHandler = typeof fn === "function" ? fn : null;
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
  if (unpairedHandler) {
    unpairedHandler(err);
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
  const { method = "GET", body, skipUnpairedRedirect = false, signal } = options;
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
    const err = new ApiError(401, (data && data.error) || "unpaired", data, retryAfterSec);
    if (!skipUnpairedRedirect) {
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
  const session = await apiFetch("/api/session", { skipUnpairedRedirect: true });
  setCachedSession(session);
  return session;
}

export async function pairDevice({ code, role, deviceName, guest }) {
  const payload = {
    code: String(code || "").trim(),
    role,
    deviceName: String(deviceName || "").trim().slice(0, DEVICE_NAME_MAX_LENGTH),
    guest: Boolean(guest),
  };

  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (csrfToken) {
    headers[CSRF_HEADER] = csrfToken;
  }

  const response = await fetch("/api/pair", {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: JSON.stringify(payload),
  });

  const data = await parseJsonSafe(response);

  if (data && data.ok === true && data.session) {
    setCachedSession(data.session);
    return data;
  }

  if (data && data.ok === false && data.error) {
    return data;
  }

  if (response.status === 429) {
    return { ok: false, error: "rate_limited" };
  }
  if (data && typeof data.error === "string") {
    return { ok: false, error: data.error };
  }
  return { ok: false, error: "bad_request" };
}

/** Redeem a screen's "Connect a phone" invite (POST /api/connect). Pairs this browser as a Remote if needed. */
export async function connectWithInvite({ invite, deviceName }) {
  const headers = { Accept: "application/json", "Content-Type": "application/json" };
  if (csrfToken) headers[CSRF_HEADER] = csrfToken;
  const response = await fetch("/api/connect", {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: JSON.stringify({
      invite: String(invite || ""),
      deviceName: String(deviceName || "").trim().slice(0, DEVICE_NAME_MAX_LENGTH),
    }),
  });
  const data = await parseJsonSafe(response);
  if (data && data.ok === true && data.session) {
    setCachedSession(data.session);
    return data;
  }
  if (data && data.ok === false && data.error) return data;
  if (response.status === 429) return { ok: false, error: "rate_limited" };
  return { ok: false, error: "bad_request" };
}

/** Player screens: get a one-use QR invite for a phone, or cancel the live one. */
export async function requestScreenInvite({ cancel = false } = {}) {
  return apiFetch("/api/invite", { method: "POST", body: cancel ? { cancel: true } : {} });
}

/**
 * Read and remove a pairing secret from the URL fragment (`#pair=<code>` or `#connect=<invite>`).
 * The fragment is never sent to the host; stripping it right away keeps the secret out of history,
 * bookmarks and anything shared from the address bar.
 */
export function takeLinkSecret() {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const pair = params.get("pair");
  const connect = params.get("connect");
  if (pair === null && connect === null) return null;
  try {
    history.replaceState(history.state, "", window.location.pathname + window.location.search);
  } catch {
    window.location.hash = "";
  }
  if (connect && /^[A-Za-z0-9_-]{43}$/.test(connect)) return { kind: "connect", invite: connect };
  const code = String(pair || "").replace(/\D/g, "");
  if (code.length === PAIRING_CODE_LENGTH) return { kind: "pair", code };
  return { kind: "invalid" };
}

/** Draw a host-supplied QR ({ size, path }) as an inline SVG: dark modules on a white card. */
export function createQrSvg(qr, label) {
  const svg = document.createElementNS(SVG_NS, "svg");
  const size = Number(qr && qr.size) || 0;
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "qr-code");
  svg.setAttribute("role", "img");
  svg.setAttribute("shape-rendering", "crispEdges");
  if (label) svg.setAttribute("aria-label", label);
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(size));
  bg.setAttribute("height", String(size));
  bg.setAttribute("fill", "#fff");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", String((qr && qr.path) || ""));
  path.setAttribute("fill", "#000");
  svg.append(bg, path);
  return svg;
}

export async function unpairDevice() {
  try {
    await apiFetch("/api/unpair", { method: "POST", body: {}, skipUnpairedRedirect: true });
  } finally {
    clearSessionState();
    clearMovieInfoCache();
  }
}

export async function logoutSession() {
  try {
    await apiFetch("/logout", { method: "POST", skipUnpairedRedirect: true });
  } finally {
    clearSessionState();
    clearMovieInfoCache();
  }
}

/** Movies the host only has as an original file (MP4/M4V) are never opened in a browser. */
export const ORIGINAL_ONLY_REASON =
  "MP4 files must be cleaned before they play in a browser. On the host, upload the file if it is local, then choose Clean movie.";

/** Desktop and TV apps play original files, so the host lists them as playable; a browser must not. */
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

export async function getScreens() {
  return apiFetch("/api/screens");
}

export async function sendCommand(command) {
  return apiFetch("/api/command", {
    method: "POST",
    body: command,
  });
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

export async function postPlayerState(state) {
  return apiFetch("/api/state", {
    method: "POST",
    body: state,
  });
}

/**
 * Subscribe to GET /api/events (SSE) with exponential backoff reconnect.
 * Handles `state`, `command`, `screens`, and `revoked` events.
 */
export function connectEvents(handlers = {}) {
  let source = null;
  let closed = false;
  let reconnectTimer = null;
  let retryDelayMs = 1000;
  const MAX_DELAY_MS = 15000;

  function clearTimer() {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSource() {
    if (source) {
      source.close();
      source = null;
    }
  }

  function safeParse(event) {
    try {
      return event.data ? JSON.parse(event.data) : {};
    } catch {
      return null;
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer !== null) return;
    const jitter = Math.round(Math.random() * 400);
    const delay = retryDelayMs + jitter;
    retryDelayMs = Math.min(MAX_DELAY_MS, retryDelayMs * 2);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      verifyAndReconnect();
    }, delay);
  }

  async function verifyAndReconnect() {
    if (closed) return;
    try {
      const session = await getSession();
      if (closed) return;
      if (!session || !session.paired) {
        closed = true;
        closeSource();
        clearSessionState();
        if (handlers.onRevoked) {
          handlers.onRevoked();
        } else {
          handleUnauthorized();
        }
        return;
      }
      openSource();
    } catch {
      if (!closed) {
        scheduleReconnect();
      }
    }
  }

  function openSource() {
    if (closed) return;
    closeSource();
    clearTimer();

    const es = new EventSource("/api/events");
    source = es;

    es.onopen = () => {
      retryDelayMs = 1000;
      if (handlers.onConnectionChange) {
        handlers.onConnectionChange(true);
      }
    };

    es.addEventListener("state", (event) => {
      const data = safeParse(event);
      if (data && handlers.onState) {
        handlers.onState(data);
      }
    });

    es.addEventListener("command", (event) => {
      const data = safeParse(event);
      if (data && handlers.onCommand) {
        handlers.onCommand(data);
      }
    });

    es.addEventListener("phoneConnected", (event) => {
      const data = safeParse(event);
      if (data && handlers.onPhoneConnected) {
        handlers.onPhoneConnected(data);
      }
    });

    es.addEventListener("screens", (event) => {
      const data = safeParse(event);
      if (Array.isArray(data) && handlers.onScreens) {
        handlers.onScreens(data);
      }
    });

    es.addEventListener("transfers", (event) => {
      const data = safeParse(event);
      if (Array.isArray(data) && handlers.onTransfers) {
        handlers.onTransfers(data);
      }
    });

    es.addEventListener("library", (event) => {
      const data = safeParse(event);
      if (handlers.onLibrary) {
        handlers.onLibrary(data || {});
      }
    });

    es.addEventListener("revoked", () => {
      closed = true;
      clearTimer();
      closeSource();
      clearSessionState();
      if (handlers.onConnectionChange) {
        handlers.onConnectionChange(false);
      }
      if (handlers.onRevoked) {
        handlers.onRevoked();
      } else {
        handleUnauthorized();
      }
    });

    es.onerror = () => {
      if (closed) return;
      closeSource();
      if (handlers.onConnectionChange) {
        handlers.onConnectionChange(false);
      }
      scheduleReconnect();
    };
  }

  function onWake() {
    if (closed) return;
    if (!source || source.readyState === EventSource.CLOSED) {
      retryDelayMs = 1000;
      clearTimer();
      verifyAndReconnect();
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === "visible") {
      onWake();
    }
  }

  window.addEventListener("online", onWake);
  document.addEventListener("visibilitychange", onVisibilityChange);

  openSource();

  return {
    close() {
      closed = true;
      clearTimer();
      closeSource();
      window.removeEventListener("online", onWake);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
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

export function formatDurationHuman(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  const mins = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

/** Validate host-relative image URL so we never load external or unsafe schemes. */
export function safeHostUrl(url) {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "";
  return trimmed;
}

export function defaultDeviceName(role) {
  const ua = navigator.userAgent || "";
  if (role === "remote") {
    if (/iPhone/i.test(ua)) return "iPhone";
    if (/iPad/i.test(ua)) return "iPad";
    if (/Android/i.test(ua)) return "Android phone";
    return "Phone remote";
  }
  // Phone UAs also say "Mac OS X" (iPhone) or "Linux" (Android), so check them first.
  if (/iPhone/i.test(ua)) return "iPhone";
  // iPadOS reports a desktop Mac user agent; touch support tells them apart.
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/AppleTV|SmartTV|TV/i.test(ua)) return "Living Room TV";
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "Android phone" : "Android tablet";
  if (/Macintosh|Mac OS X/i.test(ua)) return "MacBook";
  if (/Windows/i.test(ua)) return "Windows PC";
  return "Web player";
}

export function createSvgIcon(elements, options = {}) {
  const { viewBox = "0 0 24 24", className = "icon", width, height } = options;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  if (width) svg.setAttribute("width", String(width));
  if (height) svg.setAttribute("height", String(height));

  for (const spec of elements) {
    const el = document.createElementNS(SVG_NS, spec.tag);
    for (const [k, v] of Object.entries(spec.attrs || {})) {
      el.setAttribute(k, String(v));
    }
    svg.appendChild(el);
  }
  return svg;
}

export function createFilmIcon() {
  return createSvgIcon([
    { tag: "rect", attrs: { x: 2, y: 3, width: 20, height: 18, rx: 2.5 } },
    { tag: "path", attrs: { d: "M7 3v18M17 3v18M2 9h5M2 15h5M17 9h5M17 15h5" } },
  ], { width: 24, height: 24 });
}

export function createCheckIcon() {
  return createSvgIcon([
    { tag: "path", attrs: { d: "m5 12 5 5L20 7" } },
  ]);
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

export function describePairError(code) {
  switch (code) {
    case "invalid_code":
      return "Incorrect pairing code. Check the 6-digit code shown on the host.";
    case "invite_used":
      return "That QR code was already used or has expired. Show a new one on the screen.";
    case "expired":
      return "That pairing code has expired. Generate a fresh code in Lumex.";
    case "rate_limited":
      return "Too many failed attempts. Wait a moment or generate a new code on the host.";
    case "bad_request":
      return "Enter a 6-digit code and a device name.";
    default:
      return "Could not pair with the host. Check your connection and try again.";
  }
}
