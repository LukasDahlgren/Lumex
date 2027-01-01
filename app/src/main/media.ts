import {
  LibraryCardArt,
  LibraryFacets,
  LibraryFilePayload,
  LibraryRawItem,
  LibrarySource,
  MovieDescription,
  PosterCacheEntry,
} from "../shared/types";
import { type EpisodeInfo } from "../shared/episodes";
import { readCachedDescription } from "./description-cache";
import { peekSavedImdbRating } from "./imdb-ratings";
import { findSidecarSubtitles } from "./sidecar-subtitles";
import { getLibrarySnapshot, getOverride, getPosterEntry, isVideoItem, lookupMetaCached, setPosterEntry } from "./store";
import { AsyncSemaphore } from "./async-semaphore";
import { isProbeInflight } from "./media-probe";
import {
  getMovieDescription,
  getShowDescription,
  isCompleteDescription,
  lookupBestShowPoster,
  movieDescriptionKey,
  moviePosterIdentity,
  showDescriptionKey,
} from "./media-descriptions";
import { episodeForPath, makePosterKey, resolveDisplay } from "./media-title";
import { lookupBestPoster } from "./poster-search";

export {
  episodeForPath,
  makePosterKey,
  resolveDisplay,
} from "./media-title";

export {
  bestMovieTitleMatches,
  getTmdbJson,
} from "./tmdb-client";

export {
  getTmdbImdbId,
  searchPosters,
  searchTmdbMovies,
  searchTmdbShows,
} from "./poster-search";

export {
  findOriginalLanguage,
  getMovieDescription,
  getPlaybackAudioLanguage,
  getShowDescription,
  getShowEpisodes,
  movieDescriptionKey,
  moviePosterIdentity,
} from "./media-descriptions";

export {
  getPendingProbeCount,
  getPendingProbeKeys,
  parseFfprobeData,
  runFfprobe,
  scheduleLocalProbe,
  scheduleProbe,
  validateLocalPlaybackStreams,
} from "./media-probe";

const posterSem = new AsyncSemaphore(4);
const POSTER_RETRY_TTL_SEC = 12 * 3600;

const posterInflight = new Map<string, Promise<void>>();
let missesOutdatedAt = 0;

/** Looks up posters again that were not found up to this time (seconds), when there was no TMDB key. */
export function retryPosterMisses(until: number): void {
  missesOutdatedAt = until;
}

export function schedulePoster(
  posterKey: string,
  title: string,
  year: string,
  lookup: (title: string, year: string) => Promise<PosterCacheEntry> = lookupBestPoster,
): boolean {
  const keyTitle = posterKey.split("|", 1)[0];
  if (!title || !keyTitle) return false;

  const nowSec = Date.now() / 1000;
  const cached = getPosterEntry(posterKey);
  if (cached !== undefined) {
    const cachedUrl = cached.posterUrl || cached.url;
    const cachedTs = Number(cached.ts ?? 0);
    if (cachedUrl || (cachedTs > missesOutdatedAt && nowSec - cachedTs < POSTER_RETRY_TTL_SEC)) {
      return false;
    }
  }

  if (posterInflight.has(posterKey)) {
    return true;
  }

  const outdatedAt = missesOutdatedAt;
  const run = (async () => {
    try {
      const result = await posterSem.run(() => lookup(title, year));
      // The TMDB key changed during this lookup: let the miss be retried.
      if (!result.posterUrl && outdatedAt !== missesOutdatedAt) result.ts = 0;
      setPosterEntry(posterKey, result, true);
    } catch {
      setPosterEntry(
        posterKey,
        { posterUrl: null, ts: Math.floor(Date.now() / 1000) },
        false
      );
    } finally {
      posterInflight.delete(posterKey);
    }
  })();
  posterInflight.set(posterKey, run);

  return true;
}

export interface ResolveMoviePosterResult {
  posterKey: string;
  poster: string | null;
  posterPending: boolean;
  originalTitle?: string;
  searchText?: string;
  cardArt?: LibraryCardArt;
  facets?: LibraryFacets;
  /** From the cached description only (no lookups); Up Next ranks suggestions with them. */
  genres?: string[];
  directors?: string[];
}

function buildLibraryFacets(description: MovieDescription | null | undefined): LibraryFacets | undefined {
  if (!description) return undefined;
  const genres = (description.genres || []).filter((g) => typeof g === "string" && g).slice(0, 8);
  const directors = (description.details?.directors || []).filter((d) => typeof d === "string" && d).slice(0, 4);
  const runtimeMin = Number.isFinite(description.runtime) && description.runtime > 0 ? Math.round(description.runtime) : 0;
  const rating = peekSavedImdbRating(description.imdbId);
  if (!genres.length && !directors.length && !runtimeMin && rating === null) return undefined;
  return { genres, directors, runtimeMin, ...(rating !== null ? { imdbRating: rating } : {}) };
}

function buildDescriptionSearchText(description: MovieDescription | null | undefined): string | undefined {
  if (!description) return undefined;
  const parts: string[] = [];
  if (description.overview) parts.push(description.overview);
  if (description.genres?.length) parts.push(...description.genres);
  if (description.cast?.length) parts.push(...description.cast);
  if (description.imdbId) parts.push(description.imdbId);
  const d = description.details;
  if (d) {
    if (d.directors?.length) parts.push(...d.directors);
    if (d.writers?.length) parts.push(...d.writers);
    if (d.roles?.length) {
      for (const role of d.roles) {
        if (role.name) parts.push(role.name);
        if (role.character) parts.push(role.character);
      }
    }
    if (d.studios?.length) parts.push(...d.studios);
    if (d.originalLanguage) parts.push(d.originalLanguage);
    if (d.swedishCertification) parts.push(d.swedishCertification);
    if (d.releaseDate) parts.push(d.releaseDate);
  }
  const text = parts.join(" ").trim();
  return text ? text.toLowerCase() : undefined;
}

/** Show art is looked up once per show, never per episode file, and under its own key space. */
export function showPosterKey(info: Pick<EpisodeInfo, "showKey">): string {
  return `tv:${info.showKey}`;
}

function resolveEpisodePoster(relPath: string, isVideo: boolean, episode: EpisodeInfo): ResolveMoviePosterResult {
  const ov = getOverride(relPath);
  const ovPoster = typeof ov?.poster === "string" ? ov.poster.trim() : "";
  const posterKey = showPosterKey(episode);
  const cached = getPosterEntry(posterKey);
  const poster = ovPoster || (isVideo ? cached?.posterUrl || cached?.url : null) || null;
  const posterPending = isVideo && !poster && schedulePoster(posterKey, episode.show, episode.showYear, lookupBestShowPoster);
  const description = isVideo ? readCachedDescription(showDescriptionKey(episode.showKey)) : null;
  const searchText = [episode.show, episode.episodeTitle, buildDescriptionSearchText(description)].filter(Boolean).join(" ").toLowerCase();
  const cardArt = description && isCompleteDescription(description) && !posterPending
    ? { title: episode.show, year: "", poster: poster || "", backdrop: description.cardBackdropUrl || "", logo: description.logoUrl || "" }
    : undefined;
  return { posterKey, poster, posterPending, searchText, ...(cardArt ? { cardArt } : {}) };
}

export function resolveMoviePoster(
  relPath: string,
  name: string,
  isVideo: boolean,
  episode: EpisodeInfo | null = episodeForPath(relPath),
): ResolveMoviePosterResult {
  if (episode) return resolveEpisodePoster(relPath, isVideo, episode);
  const { title, year, poster: ovPoster } = resolveDisplay(relPath, name);
  const posterKey = makePosterKey(title, year);
  const cached = getPosterEntry(posterKey);
  const poster = ovPoster || (isVideo ? cached?.posterUrl || cached?.url : null) || null;
  const posterPending = isVideo && !poster && schedulePoster(posterKey, title, year);
  const posterIdentity = moviePosterIdentity(poster);
  const cachedDescription = isVideo
    ? readCachedDescription(movieDescriptionKey(title, year, posterIdentity))
    : null;
  const originalTitle = cachedDescription?.originalTitle;
  const searchText = buildDescriptionSearchText(cachedDescription);
  const facets = buildLibraryFacets(cachedDescription);
  // Home cards show this art on first paint instead of asking for each description over IPC.
  // It is the entry getMovieDescription would return from disk for the same request.
  const releaseYear = /^\d{4}$/.test(year) ? year : "";
  const artDescription = !isVideo || posterPending ? null
    : releaseYear === year ? cachedDescription
    : readCachedDescription(movieDescriptionKey(title, releaseYear, posterIdentity));
  const cardArt = artDescription && isCompleteDescription(artDescription)
    ? { title, year: releaseYear, poster: poster || "", backdrop: artDescription.cardBackdropUrl || "", logo: artDescription.logoUrl || "" }
    : undefined;
  const genres = cachedDescription?.genres?.length ? cachedDescription.genres.slice(0, 8) : undefined;
  const directors = cachedDescription?.details?.directors?.length ? cachedDescription.details.directors.slice(0, 4) : undefined;
  return {
    posterKey, poster, posterPending, originalTitle, searchText,
    ...(cardArt ? { cardArt } : {}),
    ...(facets ? { facets } : {}),
    ...(genres ? { genres } : {}),
    ...(directors ? { directors } : {}),
  };
}

/** The Home shelf facts resolveMoviePoster would return for a movie, without scheduling poster lookups. */
export function cachedMovieFacets(relPath: string, name: string): LibraryFacets | undefined {
  const { title, year, poster: ovPoster } = resolveDisplay(relPath, name);
  const cached = getPosterEntry(makePosterKey(title, year));
  const poster = ovPoster || cached?.posterUrl || cached?.url || null;
  return buildLibraryFacets(readCachedDescription(movieDescriptionKey(title, year, moviePosterIdentity(poster))));
}

/**
 * Looks up and saves the poster address and description a new movie or episode is missing. The movie page
 * does this when it opens; a computer that only shares its library may never open one.
 */
export async function fetchMissingMetadata(relPath: string, name: string, localPath?: string): Promise<void> {
  const episode = episodeForPath(relPath, localPath);
  const { posterKey, posterPending } = resolveMoviePoster(relPath, name, true, episode);
  if (posterPending) await posterInflight.get(posterKey);
  if (episode) {
    await getShowDescription(episode.show, episode.showYear);
    return;
  }
  // The poster's address is part of the description's cache key, so it has to be known first.
  const { title, year, poster } = resolveDisplay(relPath, name);
  if (title) await getMovieDescription(title, year, poster || undefined);
}

export function getPendingPosterCount(): number {
  return posterInflight.size;
}

export interface BuiltLibraryFilePayload {
  file: LibraryFilePayload;
  posterPending: boolean;
}

export interface BuildPayloadExtras {
  source?: LibrarySource;
  localPath?: string;
  missingOnDisk?: boolean;
}

export function buildLibraryFilePayload(
  item: LibraryRawItem,
  extras?: BuildPayloadExtras
): BuiltLibraryFilePayload {
  const relPath = item.Path || "";
  const name = item.Name || (relPath.includes("/") ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath);
  const size = Math.max(0, Math.trunc(Number(item.Size || 0)));
  const modTime = item.ModTime || "";

  const isVideo = isVideoItem(relPath);
  const cacheKey = `${relPath}|${size}|${modTime}`;
  const meta = lookupMetaCached(cacheKey, relPath, size);
  const override = getOverride(relPath);
  const archived = Boolean(override?.archived);
  const favorite = Boolean(override?.favorite);
  const probing = isProbeInflight(cacheKey);
  const episode = isVideo ? episodeForPath(relPath, extras?.localPath) : null;
  const moviePoster = resolveMoviePoster(relPath, name, isVideo, episode);
  const source = extras?.source ?? "drive";
  const sidecars = isVideo && source === "drive"
    ? findSidecarSubtitles(relPath, getLibrarySnapshot().files).map(({ name: sidecarName, title, lang, forced, hearingImpaired }) => ({
      name: sidecarName,
      title,
      ...(lang ? { lang } : {}),
      ...(forced ? { forced } : {}),
      ...(hearingImpaired ? { hearingImpaired } : {}),
    }))
    : [];

  return {
    file: {
      path: relPath,
      name,
      size,
      modTime,
      isVideo,
      cacheKey,
      meta,
      override,
      archived,
      favorite,
      probing,
      ...moviePoster,
      source,
      episode,
      ...(sidecars.length ? { sidecars } : {}),
      ...(extras?.localPath ? { localPath: extras.localPath } : {}),
      ...(extras?.missingOnDisk ? { missingOnDisk: true } : {}),
    },
    posterPending: moviePoster.posterPending,
  };
}
