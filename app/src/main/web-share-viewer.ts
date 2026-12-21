/**
 * Browser viewer operations (public Web Share, Phase 2): safe catalog projection, movie info
 * projection and the two viewer list writes, behind the viewer policy. HTTP-agnostic: the integration
 * owner routes matched requests here with a validated BrowserSessionContext.
 *
 * The catalog adapter is read-only by construction (WebShareViewerCatalog): no progress writes,
 * track memory, prefetch, owner list, Drive mutation, job or transfer callbacks exist on it.
 */
import type { Readable } from "node:stream";
import {
  WEB_SHARE_PERMISSIONS,
  type BrowserLibrary,
  type BrowserMovie,
  type BrowserMovieInfo,
  type BrowserPermission,
  type BrowserSession,
  type BrowserSessionContext,
} from "../shared/web-share-browser";
import type { WebShareLibrary, WebShareMovieInfo, WebShareSourceVideo } from "../shared/web-share-protocol";
import { MOVIE_ID_RE, sanitizeLibrary, sanitizeMovieInfo } from "./web-share-sanitize";
import { parseViewerListBody, roleCan } from "./web-share-viewer-policy";
import { ViewerListsError, type ViewerListName, type WebShareViewerLists } from "./web-share-viewer-lists";

// ---------- Read-only adapter contract ----------

export interface WebShareViewerMediaSource {
  size: number;
  contentType: string;
  /** A file on this computer: it does not count against the Drive source budget. */
  local?: boolean;
  createStream(start: number, end: number, signal?: AbortSignal): Readable | Promise<Readable>;
}

export interface WebShareViewerImage {
  contentType: string;
  data: Buffer;
}

export interface WebShareViewerStreamCall {
  signal?: AbortSignal;
  /** Opaque per-session key for cancelling stale work. Never a paired device id. */
  client?: string;
  /** Viewer session that owns `client`, for continuing a handed-off pipeline under a new token. */
  owner?: string;
  subtitlePage?: number;
  subtitleFormat?: "vtt" | "pgs";
}

export interface WebShareViewerStreamResult {
  contentType: string;
  body: Buffer | Readable;
}

/** Read-only HLS and subtitle access. No live TS, prewarm or track memory. */
export interface WebShareViewerStreaming {
  movieInfo(movieId: string, call?: WebShareViewerStreamCall): Promise<WebShareMovieInfo | null>;
  hls(movieId: string, subPath: string, query: URLSearchParams, call?: WebShareViewerStreamCall): Promise<WebShareViewerStreamResult | null>;
  subtitle(movieId: string, trackId: string, call?: WebShareViewerStreamCall): Promise<WebShareViewerStreamResult | null>;
}

/**
 * Everything a browser viewer may reach on the host. Each call rechecks current sharing.
 * Deliberately absent: onProgress, readTrackMemory, saveTrackMemory, setFavorite, setWatchlist,
 * prefetch, cancelPrefetch, listTransfers, uploadUrl, cancelTransfer.
 */
export interface WebShareViewerCatalog {
  /** Shared titles with account progress. List membership comes from the profile. */
  library(): Promise<WebShareLibrary>;
  /** Whether the id names a currently shared title (playable or not). */
  isShared(movieId: string): boolean;
  isMoviePlayable(movieId: string): boolean | Promise<boolean>;
  openMedia(movieId: string): Promise<WebShareViewerMediaSource | null>;
  openOriginal(movieId: string): Promise<WebShareViewerMediaSource | null>;
  openPoster(movieId: string): Promise<WebShareViewerImage | null>;
  openArt(movieId: string, kind: string): Promise<WebShareViewerImage | null>;
  readonly streaming: WebShareViewerStreaming;
}

export const WEB_SHARE_VIEWER_CATALOG_KEYS = Object.freeze([
  "library", "isShared", "isMoviePlayable", "openMedia", "openOriginal", "openPoster", "openArt", "streaming",
] as const);

// ---------- Projections ----------

const TEXT_SAFE = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
  return t ? t.slice(0, max) : undefined;
};

/**
 * Build the browser catalog from allowed fields only. When a separate viewer `profile` is passed,
 * Favorites and Watchlist come from that profile; otherwise they come from the synced library.
 */
export function projectBrowserLibrary(
  lib: WebShareLibrary,
  profile?: { favorites: readonly string[]; watchlist: readonly string[] },
): BrowserLibrary {
  const clean = sanitizeLibrary(lib);
  const ids = new Set(clean.movies.map((m) => m.id));
  const favorites = profile ? new Set(profile.favorites.filter((id) => ids.has(id))) : null;
  const watchlist = profile
    ? [...new Set(profile.watchlist.filter((id) => ids.has(id)))]
    : [...new Set((clean.watchlist ?? []).filter((id) => ids.has(id)))];
  const onWatchlist = new Set(watchlist);
  const movies = clean.movies.map((m): BrowserMovie => {
    const out: BrowserMovie = {
      id: m.id,
      title: m.title,
      playable: m.playable,
      favorite: favorites ? favorites.has(m.id) : m.favorite === true,
      inWatchlist: profile ? onWatchlist.has(m.id) : (m.inWatchlist === true || onWatchlist.has(m.id)),
    };
    if (m.resumeSec !== undefined) out.resumeSec = m.resumeSec;
    if (m.watched) out.watched = true;
    if (m.year !== undefined) out.year = m.year;
    if (m.posterUrl !== undefined) out.posterUrl = m.posterUrl;
    if (m.durationSec !== undefined) out.durationSec = m.durationSec;
    if (m.delivery !== undefined) out.delivery = m.delivery;
    if (m.unplayableReason !== undefined) out.unplayableReason = m.unplayableReason;
    if (m.overview !== undefined) out.overview = m.overview;
    if (m.badges !== undefined) out.badges = [...m.badges];
    if (m.backdropUrl !== undefined) out.backdropUrl = m.backdropUrl;
    if (m.backdropUrls !== undefined) out.backdropUrls = [...m.backdropUrls];
    if (m.cardBackdropUrl !== undefined) out.cardBackdropUrl = m.cardBackdropUrl;
    if (m.logoUrl !== undefined) out.logoUrl = m.logoUrl;
    if (m.certification !== undefined) out.certification = m.certification;
    if (m.tagline !== undefined) out.tagline = m.tagline;
    if (m.director !== undefined) out.director = m.director;
    if (m.genres !== undefined) out.genres = [...m.genres];
    if (m.cast !== undefined) out.cast = [...m.cast];
    if (m.rating !== undefined) out.rating = m.rating;
    if (m.originalTitle !== undefined) out.originalTitle = m.originalTitle;
    if (m.writers !== undefined) out.writers = [...m.writers];
    if (m.releaseDate !== undefined) out.releaseDate = m.releaseDate;
    if (m.originalLanguage !== undefined) out.originalLanguage = m.originalLanguage;
    if (m.studios !== undefined) out.studios = [...m.studios];
    if (m.roles !== undefined) out.roles = m.roles.map((r) => (r.character !== undefined ? { name: r.name, character: r.character } : { name: r.name }));
    if (m.addedAt !== undefined) out.addedAt = m.addedAt;
    if (m.episode !== undefined) {
      const e = m.episode;
      out.episode = { show: e.show, showKey: e.showKey, season: e.season, episode: e.episode, ...(e.title !== undefined ? { title: e.title } : {}) };
    }
    return out;
  });
  return {
    movies,
    watchlist,
    continueWatching: clean.continueWatching.filter(id => ids.has(id)),
    ...(clean.homeShelves?.length ? { homeShelves: clean.homeShelves } : {}),
  };
}

function projectSourceVideo(raw: unknown): WebShareSourceVideo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  const codec = TEXT_SAFE(s.codec, 30);
  if (!codec || !/^[a-z0-9_]+$/i.test(codec)) return undefined;
  const out: WebShareSourceVideo = { codec };
  const dim = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 16384;
  if (dim(s.width)) out.width = s.width as number;
  if (dim(s.height)) out.height = s.height as number;
  if (typeof s.frameRate === "number" && Number.isFinite(s.frameRate) && s.frameRate > 0 && s.frameRate <= 1000) out.frameRate = s.frameRate;
  if (typeof s.is10Bit === "boolean") out.is10Bit = s.is10Bit;
  if (s.range === "SDR" || s.range === "PQ" || s.range === "HLG") out.range = s.range;
  return out;
}

/** Movie info for a browser: delivery, tracks, playback and source video. No remembered tracks. */
export function projectBrowserMovieInfo(info: WebShareMovieInfo, movieId: string): BrowserMovieInfo | null {
  const clean = sanitizeMovieInfo(info, movieId);
  if (!clean) return null;
  const sourceVideo = projectSourceVideo(info.sourceVideo);
  return {
    movieId: clean.movieId,
    delivery: clean.delivery,
    audioTracks: clean.audioTracks,
    subtitleTracks: clean.subtitleTracks,
    playback: clean.playback,
    ...(sourceVideo ? { sourceVideo } : {}),
    ...(clean.subtitlePosition !== undefined ? { subtitlePosition: clean.subtitlePosition } : {}),
  };
}

// ---------- Viewer service ----------

export type ViewerErrorCode = "forbidden" | "not_found" | "bad_request" | "unavailable";

export class ViewerApiError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 503, readonly code: ViewerErrorCode) {
    super(code);
  }
}

export interface WebShareViewerServiceOptions {
  catalog: WebShareViewerCatalog;
  /** Optional isolated viewer profile store. When omitted, list flags come from `catalog.library()`. */
  lists?: WebShareViewerLists;
  /** Account-synced favorite writer (used when `lists` is not provided). */
  setFavorite?(movieId: string, on: boolean): boolean | Promise<boolean>;
  /** Account-synced watchlist writer (used when `lists` is not provided). */
  setWatchlist?(movieId: string, on: boolean): boolean | Promise<boolean>;
}

const LIST_FOR: Record<"favorite" | "watchlist", { list: ViewerListName; permission: BrowserPermission }> = {
  favorite: { list: "favorites", permission: "editFavorites" },
  watchlist: { list: "watchlist", permission: "editWatchlist" },
};

/**
 * Viewer JSON operations. Every method takes an already validated session context (see
 * validateViewerSession) and checks the role's capability itself as defence in depth.
 */
export class WebShareViewerService {
  private readonly catalog: WebShareViewerCatalog;
  private readonly lists?: WebShareViewerLists;
  private readonly writeFavorite?: (movieId: string, on: boolean) => boolean | Promise<boolean>;
  private readonly writeWatchlist?: (movieId: string, on: boolean) => boolean | Promise<boolean>;

  constructor(opts: WebShareViewerServiceOptions) {
    this.catalog = opts.catalog;
    this.lists = opts.lists;
    this.writeFavorite = opts.setFavorite;
    this.writeWatchlist = opts.setWatchlist;
  }

  private require(session: BrowserSessionContext, permission: BrowserPermission): void {
    if (session?.role !== "viewer" || !roleCan(session.role, permission)) throw new ViewerApiError(403, "forbidden");
  }

  /** GET /api/session: browser-visible fields only. The CSRF token comes from the gateway. */
  session(session: BrowserSessionContext, csrfToken: string): BrowserSession {
    if (session?.role !== "viewer") throw new ViewerApiError(403, "forbidden");
    return { role: "viewer", permissions: WEB_SHARE_PERMISSIONS.viewer, csrfToken, expiresAtMs: session.expiresAtMs };
  }

  /** GET /api/library: every currently shared title, with synced (or profile) list flags. */
  async library(session: BrowserSessionContext): Promise<BrowserLibrary> {
    this.require(session, "browse");
    const lib = await this.catalog.library();
    if (this.lists) {
      const ids = new Set((Array.isArray(lib?.movies) ? lib.movies : []).map((m) => m?.id));
      const profile = this.lists.read(session.profileId, (id) => ids.has(id));
      return projectBrowserLibrary(lib, profile);
    }
    return projectBrowserLibrary(lib);
  }

  /** GET /api/movie/:id. 404 when the title is not shared or has no playable info. */
  async movieInfo(session: BrowserSessionContext, movieId: string, call: WebShareViewerStreamCall = {}): Promise<BrowserMovieInfo> {
    this.require(session, "browse");
    if (typeof movieId !== "string" || !MOVIE_ID_RE.test(movieId) || !this.catalog.isShared(movieId)) {
      throw new ViewerApiError(404, "not_found");
    }
    const info = await this.catalog.streaming.movieInfo(movieId, { ...call, client: session.sessionId });
    const clean = info && projectBrowserMovieInfo(info, movieId);
    if (!clean) throw new ViewerApiError(404, "not_found");
    return clean;
  }

  /**
   * POST /api/favorite and /api/watchlist: set membership on the synced account store (or the
   * isolated viewer profile when `lists` is configured). Accepts exactly {movieId, on}; rejects
   * titles that are not currently shared.
   */
  async setListMembership(
    session: BrowserSessionContext,
    which: "favorite" | "watchlist",
    body: unknown,
  ): Promise<{ ok: true; movieId: string; on: boolean }> {
    const target = Object.prototype.hasOwnProperty.call(LIST_FOR, which) ? LIST_FOR[which] : null;
    if (!target) throw new ViewerApiError(404, "not_found");
    this.require(session, target.permission);
    const parsed = parseViewerListBody(body);
    if (!parsed) throw new ViewerApiError(400, "bad_request");
    if (!this.catalog.isShared(parsed.movieId)) throw new ViewerApiError(404, "not_found");
    if (this.lists) {
      try {
        this.lists.set(session.profileId, target.list, parsed.movieId, parsed.on);
      } catch (err) {
        if (err instanceof ViewerListsError && err.code === "bad_request") throw new ViewerApiError(400, "bad_request");
        throw new ViewerApiError(503, "unavailable");
      }
      return { ok: true, movieId: parsed.movieId, on: parsed.on };
    }
    const writer = which === "favorite" ? this.writeFavorite : this.writeWatchlist;
    if (!writer) throw new ViewerApiError(503, "unavailable");
    let ok: boolean;
    try {
      ok = await writer(parsed.movieId, parsed.on);
    } catch {
      throw new ViewerApiError(503, "unavailable");
    }
    if (!ok) throw new ViewerApiError(404, "not_found");
    return { ok: true, movieId: parsed.movieId, on: parsed.on };
  }
}
