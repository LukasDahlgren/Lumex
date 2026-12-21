/**
 * Narrow stand-in for the desktop's `window.lumex` on the Web Sharing site.
 *
 * The desktop renderer talks to the main process through ~110 IPC methods (Drive deletion,
 * cleaning, downloads, settings…). None of those may be reachable from the LAN, so this bridge
 * implements only the browse calls plus the Favorites / Watchlist toggles, over the paired-device
 * JSON API (src/shared/web-share-protocol.ts). The host applies those toggles through the desktop's
 * own Railway-synced stores. Every other name resolves to a function that rejects (or, for `on*`
 * subscriptions, a no-op) without touching the network.
 *
 * No imports: the glue injects `fetch` and the CSRF token getter, so Node tests can load this module directly.
 */

/** The only methods the bridge implements. Keep in sync with tests/web-share-app-ui.cjs. */
export const BRIDGE_METHODS = Object.freeze([
  "getLibrary",
  "getMovieInfo",
  "setFavorite",
  "setWatchlist",
  "getTransfers",
  "uploadUrl",
  "cancelTransfer",
]);
const CSRF_HEADER = "x-lumex-csrf";

const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const JOB_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const POSTER_URL_RE = /^\/api\/poster\/[A-Za-z0-9_-]{1,128}$/;
const TRANSFER_STATUSES = new Set(["queued", "running", "paused", "done", "error", "cancelled"]);
const MAX_UPLOAD_URL_LENGTH = 4096;
const MAX_UPLOAD_FILENAME_LENGTH = 255;
const ART_KINDS = Object.freeze({ backdropUrl: "backdrop", cardBackdropUrl: "card-backdrop", logoUrl: "logo" });

export class BridgeError extends Error {
  constructor(code, status = 0, retryAfterSec = 0) {
    super(code);
    this.name = "BridgeError";
    this.code = code;
    this.status = status;
    this.retryAfterSec = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.ceil(retryAfterSec) : 0;
  }
}

function finiteNonNeg(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function shortString(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** Host-relative art URL for exactly this movie and kind (/api/art/:id/:kind), or "". */
function artUrl(movie, field) {
  const url = movie[field];
  return typeof url === "string" && url === `/api/art/${movie.id}/${ART_KINDS[field]}` ? url : "";
}

function names(value, max, maxLen = 80) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim().slice(0, maxLen);
    if (name && !out.includes(name)) out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

/** Billed cast as { name, character, photo } ("" when unknown), up to twelve. */
function roles(movie) {
  if (!Array.isArray(movie.roles)) return [];
  const photoRe = new RegExp(`^/api/art/${movie.id}/cast-(?:\\d|1[01])$`);
  const out = [];
  for (const entry of movie.roles) {
    if (!entry || typeof entry !== "object") continue;
    const name = shortString(entry.name, 80).trim();
    if (!name || out.some((r) => r.name === name)) continue;
    out.push({
      name,
      character: shortString(entry.character, 80).trim(),
      photo: typeof entry.photoUrl === "string" && photoRe.test(entry.photoUrl) ? entry.photoUrl : "",
    });
    if (out.length >= 12) break;
  }
  return out;
}

function isoDate(value) {
  if (typeof value !== "string" || value.length > 40) return "";
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

/**
 * A WebShareMovie in the shape the desktop's display code reads (LibraryFilePayload plus `_parsed`):
 * `path` carries the opaque host id, never a Drive path. Fields the protocol doesn't carry stay unset.
 */
export function toLibraryItem(movie, { allowHistory = true } = {}) {
  if (!movie || typeof movie !== "object" || typeof movie.id !== "string" || !MOVIE_ID_RE.test(movie.id)) return null;
  const title = shortString(movie.title, 300) || "Untitled";
  const year = Number.isInteger(movie.year) ? String(movie.year) : "";
  const durationSec = finiteNonNeg(movie.durationSec) ? movie.durationSec : 0;
  const resumeSec = allowHistory && finiteNonNeg(movie.resumeSec) ? movie.resumeSec : 0;
  const genres = names(movie.genres, 8);
  const cast = names(movie.cast, 5);
  const director = shortString(movie.director, 160).trim();
  const rating = typeof movie.rating === "number" && Number.isFinite(movie.rating) && movie.rating >= 0 && movie.rating <= 10
    ? movie.rating : undefined;
  const addedAt = isoDate(movie.addedAt);
  // home-shelves.js reads these offline facts (genres, directors, runtime, IMDb rating).
  const facets = genres.length || director || rating !== undefined
    ? {
      genres,
      directors: director ? director.split(/,\s*/).filter(Boolean).slice(0, 4) : [],
      runtimeMin: durationSec > 0 ? Math.round(durationSec / 60) : 0,
      ...(rating !== undefined ? { imdbRating: rating } : {}),
    }
    : undefined;
  return {
    id: movie.id,
    path: movie.id,
    name: title,
    kind: "movie",
    isVideo: true,
    archived: false,
    favorite: movie.favorite === true,
    inWatchlist: movie.inWatchlist === true,
    // The desktop's "New in your library" / "Forgotten" shelves key on the file date.
    ...(addedAt ? { modTime: addedAt, addedAt } : {}),
    _parsed: { title, year },
    poster: typeof movie.posterUrl === "string" && POSTER_URL_RE.test(movie.posterUrl) ? movie.posterUrl : "",
    meta: durationSec > 0 ? { duration: durationSec } : null,
    progress: allowHistory && (resumeSec > 0 || durationSec > 0)
      ? { positionSec: resumeSec, durationSec: durationSec || undefined }
      : null,
    playable: movie.playable === true,
    delivery: movie.delivery === "hls" || movie.delivery === "original" ? movie.delivery : undefined,
    unplayableReason: shortString(movie.unplayableReason, 200),
    overview: shortString(movie.overview, 4000),
    badges: Array.isArray(movie.badges)
      ? movie.badges.filter((b) => typeof b === "string" && b.length <= 24).slice(0, 8)
      : [],
    watched: allowHistory && movie.watched === true,
    backdrop: artUrl(movie, "backdropUrl"),
    backdrops: Array.isArray(movie.backdropUrls) ? movie.backdropUrls.filter(url =>
      ["backdrop", "backdrop-1", "backdrop-2", "backdrop-3", "backdrop-4"]
        .some(kind => url === `/api/art/${movie.id}/${kind}`)) : [],
    cardBackdrop: artUrl(movie, "cardBackdropUrl"),
    logo: artUrl(movie, "logoUrl"),
    tagline: shortString(movie.tagline, 200).trim(),
    director,
    genres,
    cast,
    // Movie page "About the movie", from the host's cached TMDB description.
    certification: shortString(movie.certification, 16).trim(),
    originalTitle: shortString(movie.originalTitle, 200).trim(),
    writers: names(movie.writers, 4),
    studios: names(movie.studios, 4),
    releaseDate: typeof movie.releaseDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(movie.releaseDate) ? movie.releaseDate : "",
    originalLanguage: typeof movie.originalLanguage === "string" && /^[a-z]{2,3}$/.test(movie.originalLanguage) ? movie.originalLanguage : "",
    roles: roles(movie),
    ...(rating !== undefined ? { rating } : {}),
    ...(facets ? { facets } : {}),
  };
}

export function toTransferItem(transfer) {
  if (!transfer || typeof transfer !== "object" || Array.isArray(transfer)) return null;
  if (typeof transfer.id !== "string" || !JOB_ID_RE.test(transfer.id)) return null;
  if (typeof transfer.status !== "string" || !TRANSFER_STATUSES.has(transfer.status)) return null;
  const filename = shortString(transfer.filename, MAX_UPLOAD_FILENAME_LENGTH).trim() || "Transfer";
  const title = shortString(transfer.title, 300).trim() || filename;
  const kind = shortString(transfer.kind, 32).trim() || "copyurl";
  const remote = transfer.remote === true;
  const out = {
    id: transfer.id,
    title,
    filename,
    kind,
    status: transfer.status,
    canCancel: transfer.canCancel === true && !remote,
  };
  if (finiteNonNeg(transfer.pct)) out.pct = Math.min(100, transfer.pct);
  if (finiteNonNeg(transfer.bytes)) out.bytes = Math.floor(transfer.bytes);
  if (finiteNonNeg(transfer.totalBytes) && transfer.totalBytes > 0) out.totalBytes = Math.floor(transfer.totalBytes);
  if (finiteNonNeg(transfer.speed)) out.speed = transfer.speed;
  if (transfer.eta === null) out.eta = null;
  else if (finiteNonNeg(transfer.eta)) out.eta = transfer.eta;
  if (typeof transfer.exact === "boolean") out.exact = transfer.exact;
  const stage = shortString(transfer.stage, 120).trim();
  if (stage) out.stage = stage;
  const log = shortString(transfer.log, 160).trim();
  if (log) out.log = log;
  if (remote) out.remote = true;
  const deviceName = shortString(transfer.deviceName, 80).trim();
  if (deviceName) out.deviceName = deviceName;
  return out;
}

/** Builds the bridge. `fetch` must be same-origin; the page's CSP (connect-src 'self') enforces it too. */
export function createWebBridge({ fetch: fetchImpl, csrfToken = () => "", refreshCsrf = null, capabilities = null } = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("createWebBridge needs fetch");

  function currentCaps() {
    if (typeof capabilities === "function") return capabilities();
    return capabilities;
  }

  function requireCap(flag) {
    const caps = currentCaps();
    if (caps && caps[flag] !== true) {
      throw new BridgeError("forbidden", 403);
    }
  }

  function historyAllowed() {
    const caps = currentCaps();
    return caps ? caps.allowHistory === true : true;
  }

  async function readError(response) {
    let code = `http_${response.status}`;
    let retryAfterSec = 0;
    try {
      const data = await response.json();
      if (data && typeof data.error === "string" && data.error) code = data.error;
      const fromBody = Number(data && data.retryAfterSec);
      if (Number.isFinite(fromBody) && fromBody > 0) retryAfterSec = Math.ceil(fromBody);
    } catch { /* keep the status code */ }
    if (!retryAfterSec && response.headers && typeof response.headers.get === "function") {
      const header = Number(response.headers.get("retry-after"));
      if (Number.isFinite(header) && header > 0) retryAfterSec = Math.ceil(header);
    }
    return new BridgeError(code, response.status, retryAfterSec);
  }

  async function postJson(path, body, retried = false) {
    const token = csrfToken();
    const response = await fetchImpl(path, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(typeof token === "string" && token ? { [CSRF_HEADER]: token } : {}),
      },
      body: JSON.stringify(body),
    });
    // A restored browser session may have rotated its CSRF token: refresh it once and retry.
    if (response.status === 403 && !retried && refreshCsrf) {
      const fresh = await refreshCsrf().catch(() => "");
      if (typeof fresh === "string" && fresh && fresh !== token) return postJson(path, body, true);
    }
    if (!response.ok) {
      throw await readError(response);
    }
    try { return await response.json(); } catch { return { ok: true }; }
  }

  function toggle(path, movieId, on, capFlag) {
    try {
      requireCap(capFlag);
    } catch (err) {
      return Promise.reject(err);
    }
    if (typeof movieId !== "string" || !MOVIE_ID_RE.test(movieId)) return Promise.reject(new BridgeError("bad_movie_id"));
    return postJson(path, { movieId, on: on === true }).then(() => true);
  }

  async function getJson(path) {
    const response = await fetchImpl(path, { method: "GET", credentials: "same-origin", headers: { Accept: "application/json" } });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw await readError(response);
    }
    return response.json();
  }

  const methods = {
    /** Like the desktop's lumex.getLibrary(): { files } plus the host's Continue Watching order. */
    async getLibrary() {
      requireCap("canBrowse");
      const data = await getJson("/api/library");
      const allowHistory = historyAllowed();
      const files = [];
      const ids = new Set();
      for (const movie of Array.isArray(data?.movies) ? data.movies : []) {
        const item = toLibraryItem(movie, { allowHistory });
        if (item && !ids.has(item.id)) {
          ids.add(item.id);
          files.push(item);
        }
      }
      const continueWatching = allowHistory
        ? (Array.isArray(data?.continueWatching) ? data.continueWatching : [])
          .filter((id) => typeof id === "string" && ids.has(id))
        : [];
      const watchlist = [...new Set((Array.isArray(data?.watchlist) ? data.watchlist : [])
        .filter((id) => typeof id === "string" && ids.has(id)))];
      // The desktop's generated Home shelves (paired devices only; browser viewers never get them).
      const homeShelves = [];
      for (const shelf of Array.isArray(data?.homeShelves) ? data.homeShelves : []) {
        if (!shelf || typeof shelf !== "object" || homeShelves.length >= 12) continue;
        const id = typeof shelf.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(shelf.id) ? shelf.id : "";
        const title = shortString(shelf.title, 80).trim();
        const movieIds = [...new Set((Array.isArray(shelf.movieIds) ? shelf.movieIds : [])
          .filter((movieId) => typeof movieId === "string" && ids.has(movieId)))].slice(0, 40);
        if (id && title && movieIds.length) homeShelves.push({ id, title, movieIds });
      }
      return { files, continueWatching, watchlist, homeShelves };
    },

    /** WebShareMovieInfo for one movie, or null when the host has none (or doesn't serve the route yet). */
    async getMovieInfo(movieId) {
      requireCap("canBrowse");
      if (typeof movieId !== "string" || !MOVIE_ID_RE.test(movieId)) throw new BridgeError("bad_movie_id");
      const info = await getJson(`/api/movie/${movieId}`);
      if (!info || typeof info !== "object" || Array.isArray(info)) return null;
      if (!historyAllowed() && "remembered" in info) {
        const { remembered: _ignored, ...rest } = info;
        return rest;
      }
      return info;
    },

    /** Adds or removes a Favorite on the host (shared viewer profile or synced host list). */
    setFavorite(movieId, on) {
      return toggle("/api/favorite", movieId, on, "canEditFavorites");
    },

    /** Adds or removes a Watchlist entry on the host (shared viewer profile or synced host list). */
    setWatchlist(movieId, on) {
      return toggle("/api/watchlist", movieId, on, "canEditWatchlist");
    },

    /** Active & recent sanitized transfers from the host (reserved for future admin access). */
    async getTransfers() {
      requireCap("canViewTransfers");
      const data = await getJson("/api/transfers");
      const list = Array.isArray(data?.transfers) ? data.transfers : [];
      const out = [];
      const seen = new Set();
      for (const raw of list) {
        const item = toTransferItem(raw);
        if (item && !seen.has(item.id)) {
          seen.add(item.id);
          out.push(item);
        }
      }
      return out;
    },

    /** Starts a direct-URL movie upload on the host (reserved for future admin access). */
    async uploadUrl(req) {
      requireCap("canUpload");
      if (!req || typeof req !== "object" || Array.isArray(req)) throw new BridgeError("bad_request");
      if (typeof req.url !== "string" || /[\u0000-\u001f\u007f]/.test(req.url)) throw new BridgeError("invalid_url");
      const url = req.url.trim();
      if (!url || url.length > MAX_UPLOAD_URL_LENGTH || !/^https?:\/\//i.test(url)) throw new BridgeError("invalid_url");
      let parsed;
      try { parsed = new URL(url); } catch { throw new BridgeError("invalid_url"); }
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) throw new BridgeError("invalid_url");

      const payload = { url };
      if (req.filename !== undefined) {
        if (typeof req.filename !== "string" || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(req.filename)) {
          throw new BridgeError("invalid_filename");
        }
        const filename = req.filename.trim();
        if (filename) {
          if (
            filename.length > MAX_UPLOAD_FILENAME_LENGTH ||
            filename.includes("/") ||
            filename.includes("\\") ||
            filename.includes("..") ||
            filename.includes(":") ||
            filename.startsWith(".")
          ) {
            throw new BridgeError("invalid_filename");
          }
          payload.filename = filename;
        }
      }
      if (req.deepClean === true) payload.deepClean = true;
      const res = await postJson("/api/transfers/url", payload);
      return { ok: true, jobId: typeof res?.jobId === "string" ? res.jobId : "" };
    },

    /** Cancels a host-owned active transfer (reserved for future admin access). */
    async cancelTransfer(jobId) {
      requireCap("canCancelTransfer");
      if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId.trim())) throw new BridgeError("bad_job_id");
      const res = await postJson("/api/transfers/cancel", { jobId: jobId.trim() });
      return { ok: res?.ok !== false };
    },
  };

  const target = Object.freeze(Object.fromEntries(BRIDGE_METHODS.map((name) => [name, methods[name]])));
  const unavailable = new Map();

  return new Proxy(target, {
    get(obj, name) {
      if (typeof name !== "string") return undefined;
      if (Object.prototype.hasOwnProperty.call(obj, name)) return obj[name];
      // Not a thenable, not serializable: awaiting or JSON-encoding the bridge must not call into it.
      if (name === "then" || name === "toJSON" || name === "constructor") return undefined;
      if (!unavailable.has(name)) {
        unavailable.set(name, /^on[A-Z]/.test(name)
          ? () => () => {}
          : () => Promise.reject(new BridgeError("unavailable_on_web")));
      }
      return unavailable.get(name);
    },
    set() { return false; },
    defineProperty() { return false; },
    deleteProperty() { return false; },
  });
}
