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
export const BRIDGE_METHODS = Object.freeze(["getLibrary", "getMovieInfo", "setFavorite", "setWatchlist"]);
const CSRF_HEADER = "x-lumex-csrf";

const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const POSTER_URL_RE = /^\/api\/poster\/[A-Za-z0-9_-]{1,128}$/;
const ART_KINDS = Object.freeze({ backdropUrl: "backdrop", cardBackdropUrl: "card-backdrop", logoUrl: "logo" });

export class BridgeError extends Error {
  constructor(code, status = 0) {
    super(code);
    this.name = "BridgeError";
    this.code = code;
    this.status = status;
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

function isoDate(value) {
  if (typeof value !== "string" || value.length > 40) return "";
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

/**
 * A WebShareMovie in the shape the desktop's display code reads (LibraryFilePayload plus `_parsed`):
 * `path` carries the opaque host id, never a Drive path. Fields the protocol doesn't carry stay unset.
 */
export function toLibraryItem(movie) {
  if (!movie || typeof movie !== "object" || typeof movie.id !== "string" || !MOVIE_ID_RE.test(movie.id)) return null;
  const title = shortString(movie.title, 300) || "Untitled";
  const year = Number.isInteger(movie.year) ? String(movie.year) : "";
  const durationSec = finiteNonNeg(movie.durationSec) ? movie.durationSec : 0;
  const resumeSec = finiteNonNeg(movie.resumeSec) ? movie.resumeSec : 0;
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
    progress: resumeSec > 0 || durationSec > 0
      ? { positionSec: resumeSec, durationSec: durationSec || undefined }
      : null,
    playable: movie.playable === true,
    delivery: movie.delivery === "hls" || movie.delivery === "original" ? movie.delivery : undefined,
    unplayableReason: shortString(movie.unplayableReason, 200),
    overview: shortString(movie.overview, 4000),
    badges: Array.isArray(movie.badges)
      ? movie.badges.filter((b) => typeof b === "string" && b.length <= 24).slice(0, 8)
      : [],
    backdrop: artUrl(movie, "backdropUrl"),
    cardBackdrop: artUrl(movie, "cardBackdropUrl"),
    logo: artUrl(movie, "logoUrl"),
    tagline: shortString(movie.tagline, 200).trim(),
    director,
    genres,
    cast,
    ...(rating !== undefined ? { rating } : {}),
    ...(facets ? { facets } : {}),
  };
}

/** Builds the bridge. `fetch` must be same-origin; the page's CSP (connect-src 'self') enforces it too. */
export function createWebBridge({ fetch: fetchImpl, csrfToken = () => "" } = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("createWebBridge needs fetch");

  async function postJson(path, body) {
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
    if (!response.ok) {
      let code = `http_${response.status}`;
      try { code = (await response.json())?.error || code; } catch { /* keep the status code */ }
      throw new BridgeError(code, response.status);
    }
    return true;
  }

  function toggle(path, movieId, on) {
    if (typeof movieId !== "string" || !MOVIE_ID_RE.test(movieId)) return Promise.reject(new BridgeError("bad_movie_id"));
    return postJson(path, { movieId, on: on === true });
  }

  async function getJson(path) {
    const response = await fetchImpl(path, { method: "GET", credentials: "same-origin", headers: { Accept: "application/json" } });
    if (response.status === 404) return null;
    if (!response.ok) {
      let code = `http_${response.status}`;
      try { code = (await response.json())?.error || code; } catch { /* keep the status code */ }
      throw new BridgeError(code, response.status);
    }
    return response.json();
  }

  const methods = {
    /** Like the desktop's lumex.getLibrary(): { files } plus the host's Continue Watching order. */
    async getLibrary() {
      const data = await getJson("/api/library");
      const files = [];
      const ids = new Set();
      for (const movie of Array.isArray(data?.movies) ? data.movies : []) {
        const item = toLibraryItem(movie);
        if (item && !ids.has(item.id)) {
          ids.add(item.id);
          files.push(item);
        }
      }
      const continueWatching = (Array.isArray(data?.continueWatching) ? data.continueWatching : [])
        .filter((id) => typeof id === "string" && ids.has(id));
      const watchlist = [...new Set((Array.isArray(data?.watchlist) ? data.watchlist : [])
        .filter((id) => typeof id === "string" && ids.has(id)))];
      return { files, continueWatching, watchlist };
    },

    /** WebShareMovieInfo for one movie, or null when the host has none (or doesn't serve the route yet). */
    async getMovieInfo(movieId) {
      if (typeof movieId !== "string" || !MOVIE_ID_RE.test(movieId)) throw new BridgeError("bad_movie_id");
      const info = await getJson(`/api/movie/${movieId}`);
      return info && typeof info === "object" && !Array.isArray(info) ? info : null;
    },

    /** Adds or removes a Favorite on the host (synced to Railway like the desktop's heart). */
    setFavorite(movieId, on) {
      return toggle("/api/favorite", movieId, on);
    },

    /** Adds or removes a Watchlist entry on the host (synced to Railway like the desktop's Watchlist). */
    setWatchlist(movieId, on) {
      return toggle("/api/watchlist", movieId, on);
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
