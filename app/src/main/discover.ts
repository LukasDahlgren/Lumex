import { enrichSimilar, relatedRequests, type RelatedRequest } from "./movie-affinity";
import { TMDB_API_KEY, utcNowIso } from "./config";
import { getProgress } from "./cloud-sync";
import { readCachedDescription } from "./description-cache";
import {
  readCachedRecommendations,
  readCachedSimilar,
  restoreDiscoverList,
  readCachedTmdbId,
  writeCachedRecommendations,
  writeCachedSimilar,
  writeCachedTmdbId,
} from "./discover-cache";
import {
  bestMovieTitleMatches,
  getTmdbJson,
  makePosterKey,
  movieDescriptionKey,
  moviePosterIdentity,
  resolveDisplay,
} from "./media";
import {
  buildTasteProfile,
  matchWatchlistWithLibrary,
  rankSimilarMovies,
  rankWeightedLibraryCandidates,
  scoreRecommendations,
  scoreSingleSeedRecommendations,
  type CachedCandidateMetadata,
  type LibraryMovieSignalInput,
  type OwnedMovieIdentity,
  type TmdbRecommendationCandidate,
} from "./recommendations";
import {
  getLibrarySnapshot,
  getLocalLibraryItemsWithStatus,
  getOverride,
  getPosterEntry,
  isVideoItem,
  lookupMetaCached,
} from "./store";
import {
  addToWatchlist,
  getDiscoverFeedback,
  getDiscoverSettings,
  getWatchlistItems,
} from "./watchlist-store";
import type {
  DiscoverResponse,
  DiscoverSuggestion,
  WatchlistAddRequest,
  WatchlistEntryView,
  WatchlistResponse,
} from "../shared/types";

const TMDB_CONCURRENCY = 4;
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const TMDB_IMAGE_PATH_RE = /^\/\w[\w.-]*$/;

class AsyncSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const tmdbSem = new AsyncSemaphore(TMDB_CONCURRENCY);

function tmdbRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    : [];
}

function isRateLimitError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 429 || (err instanceof Error && /\b429\b/.test(err.message));
}

function parseTmdbRecommendation(raw: Record<string, unknown>): TmdbRecommendationCandidate | null {
  const id = typeof raw.id === "number" && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : 0;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id || !title) return null;
  if (raw.adult === true) return null;
  // Restrict strictly to movies (ignore TV results if TMDB ever returns mixed media_type).
  if (typeof raw.media_type === "string" && raw.media_type !== "movie") return null;

  const originalTitle = typeof raw.original_title === "string" && raw.original_title.trim()
    ? raw.original_title.trim()
    : title;
  const release = typeof raw.release_date === "string" ? raw.release_date : "";
  const year = /^\d{4}/.test(release) ? release.slice(0, 4) : "";
  const posterPath = typeof raw.poster_path === "string" && TMDB_IMAGE_PATH_RE.test(raw.poster_path)
    ? raw.poster_path
    : "";
  const backdropPath = typeof raw.backdrop_path === "string" && TMDB_IMAGE_PATH_RE.test(raw.backdrop_path)
    ? raw.backdrop_path
    : "";
  const voteAverage = typeof raw.vote_average === "number" && Number.isFinite(raw.vote_average)
    ? raw.vote_average
    : 0;
  const voteCount = typeof raw.vote_count === "number" && Number.isFinite(raw.vote_count)
    ? Math.max(0, Math.trunc(raw.vote_count))
    : 0;
  const popularity = typeof raw.popularity === "number" && Number.isFinite(raw.popularity)
    ? Math.max(0, raw.popularity)
    : 0;
  const genreIds = Array.isArray(raw.genre_ids)
    ? raw.genre_ids.filter((g): g is number => typeof g === "number" && Number.isSafeInteger(g) && g > 0)
    : [];

  return {
    id,
    title,
    originalTitle,
    year,
    posterUrl: posterPath ? `https://image.tmdb.org/t/p/w342${posterPath}` : "",
    backdropUrl: backdropPath ? `https://image.tmdb.org/t/p/w780${backdropPath}` : "",
    overview: typeof raw.overview === "string" ? raw.overview.trim() : "",
    voteAverage,
    voteCount,
    genreIds,
    popularity,
    mediaType: "movie",
  };
}

function buildLibrarySignals(): {
  signals: LibraryMovieSignalInput[];
  owned: OwnedMovieIdentity[];
  posterByPath: Map<string, string>;
} {
  const driveFiles = getLibrarySnapshot().files;
  const localFiles = getLocalLibraryItemsWithStatus();

  const rawEntries: Array<{ path: string; name: string; size: number; modTime: string; mimeType: string }> = [
    ...driveFiles.map((f) => ({ path: f.Path, name: f.Name, size: f.Size, modTime: f.ModTime, mimeType: f.MimeType })),
    ...localFiles.map((f) => ({ path: f.path, name: f.name, size: f.size, modTime: f.modTime, mimeType: f.mimeType })),
  ];

  const signals: LibraryMovieSignalInput[] = [];
  const owned: OwnedMovieIdentity[] = [];
  const posterByPath = new Map<string, string>();

  for (const item of rawEntries) {
    if (!isVideoItem(item.path, item.size, item.mimeType)) continue;
    const { title, year, poster: ovPoster } = resolveDisplay(item.path, item.name);
    const posterKey = makePosterKey(title, year);
    const posterEntry = getPosterEntry(posterKey);
    const posterUrl = ovPoster || posterEntry?.posterUrl || posterEntry?.url || "";
    posterByPath.set(item.path, posterUrl);

    const posterIdentity = moviePosterIdentity(posterUrl);
    const descKey = movieDescriptionKey(title, year, posterIdentity);
    const cachedDesc = readCachedDescription(descKey);
    const idCacheKey = `${posterKey}|${posterIdentity}`;
    const cachedId = readCachedTmdbId(idCacheKey, { allowStale: true });
    const tmdbId = cachedDesc?.tmdbId ?? (cachedId.hit ? cachedId.tmdbId : null);

    const ov = getOverride(item.path);
    const cacheKey = `${item.path}|${item.size}|${item.modTime}`;
    const meta = lookupMetaCached(cacheKey, item.path, item.size);
    const progress = getProgress(item.path);

    const originalTitle = cachedDesc?.originalTitle || "";

    signals.push({
      path: item.path,
      title,
      originalTitle,
      year,
      tmdbId,
      favorite: Boolean(ov?.favorite),
      archived: Boolean(ov?.archived),
      progress,
      durationSec: meta?.duration ?? cachedDesc?.runtime ?? null,
      genres: cachedDesc?.genres,
      directors: cachedDesc?.details?.directors,
      cast: cachedDesc?.cast,
    });

    owned.push({
      path: item.path,
      tmdbId,
      title,
      originalTitle,
      year,
    });
  }

  return { signals, owned, posterByPath };
}

/**
 * Resolves a single library movie's TMDB ID via TMDB search/movie and persists the mapping on disk.
 * Never called unless the user opted into Discover or explicitly added a library movie to Watchlist.
 */
async function resolveTmdbIdForMovie(
  title: string,
  year: string,
  posterUrl: string,
  state?: { offline: boolean; rateLimited: boolean },
): Promise<number | null> {
  const posterKey = makePosterKey(title, year);
  const posterIdentity = moviePosterIdentity(posterUrl);
  const descKey = movieDescriptionKey(title, year, posterIdentity);
  const fromDesc = readCachedDescription(descKey)?.tmdbId;
  if (typeof fromDesc === "number" && fromDesc > 0) return fromDesc;

  const idCacheKey = `${posterKey}|${posterIdentity}`;
  const fresh = readCachedTmdbId(idCacheKey);
  if (fresh.hit) return fresh.tmdbId;

  if (!TMDB_API_KEY || state?.rateLimited) {
    const stale = readCachedTmdbId(idCacheKey, { allowStale: true });
    return stale.hit ? stale.tmdbId : null;
  }

  try {
    const search = await tmdbSem.run(() =>
      getTmdbJson("search/movie", {
        query: title,
        include_adult: "false",
        ...(year && /^\d{4}$/.test(year) ? { year } : {}),
      }),
    );
    const inReleaseYear = (entry: Record<string, unknown>) =>
      !year || String(entry.release_date || "").slice(0, 4) === year;
    const candidates = tmdbRecords(search.results).filter((entry) =>
      Number.isSafeInteger(entry.id) && (entry.id as number) > 0 && inReleaseYear(entry),
    );
    const matches = bestMovieTitleMatches(candidates, title, (entry) => [entry.title, entry.original_title]);
    let match = matches.length === 1 ? matches[0] : undefined;
    if (!match && posterIdentity) {
      const eligible = matches.length ? matches : candidates;
      const byPoster = eligible.filter((entry) => entry.poster_path === `/${posterIdentity}`);
      if (byPoster.length === 1) match = byPoster[0];
    }
    if (!match && matches.length > 1) {
      // Tie-break multiple same-title hits in the same year by vote count.
      const sorted = [...matches].sort((a, b) => Number(b.vote_count || 0) - Number(a.vote_count || 0));
      match = sorted[0];
    }
    const tmdbId = match && Number.isSafeInteger(match.id) ? (match.id as number) : null;
    writeCachedTmdbId(idCacheKey, tmdbId);
    return tmdbId;
  } catch (err) {
    if (state) {
      if (isRateLimitError(err)) state.rateLimited = true;
      else state.offline = true;
    }
    const stale = readCachedTmdbId(idCacheKey, { allowStale: true });
    return stale.hit ? stale.tmdbId : null;
  }
}

async function fetchRecommendationsForSeed(
  tmdbId: number,
  refresh: boolean,
  state: { offline: boolean; rateLimited: boolean; fetchedLive: boolean },
): Promise<TmdbRecommendationCandidate[]> {
  const maxAgeMs = refresh ? REFRESH_COOLDOWN_MS : undefined;
  const fresh = readCachedRecommendations(tmdbId, { maxAgeMs });
  if (fresh) return fresh.items;
  if (!refresh) {
    await restoreDiscoverList("recommendations", tmdbId);
    const restored = readCachedRecommendations(tmdbId);
    if (restored) return restored.items;
  }

  if (!TMDB_API_KEY || state.rateLimited) {
    return readCachedRecommendations(tmdbId, { allowStale: true })?.items || [];
  }

  try {
    const data = await tmdbSem.run(() =>
      getTmdbJson(`movie/${tmdbId}/recommendations`, { language: "en-US", page: "1" }),
    );
    state.fetchedLive = true;
    const items = tmdbRecords(data.results)
      .map(parseTmdbRecommendation)
      .filter((item): item is TmdbRecommendationCandidate => Boolean(item));
    writeCachedRecommendations(tmdbId, items);
    return items;
  } catch (err) {
    if (isRateLimitError(err)) state.rateLimited = true;
    else state.offline = true;
    return readCachedRecommendations(tmdbId, { allowStale: true })?.items || [];
  }
}

function collectCachedCandidateMetadata(candidates: Iterable<TmdbRecommendationCandidate>): Map<number, CachedCandidateMetadata> {
  const out = new Map<number, CachedCandidateMetadata>();
  for (const cand of candidates) {
    if (out.has(cand.id)) continue;
    const posterIdentity = moviePosterIdentity(cand.posterUrl);
    const desc = readCachedDescription(movieDescriptionKey(cand.title, cand.year, posterIdentity)) ||
      readCachedDescription(movieDescriptionKey(cand.title, cand.year, ""));
    if (!desc) continue;
    out.set(cand.id, {
      genres: desc.genres,
      directors: desc.details?.directors,
      cast: desc.cast,
    });
  }
  return out;
}

/**
 * Computes personalized Discover suggestions for movies NOT in the user's library.
 * Strictly opt-in: returns empty with zero network traffic when Discover is disabled.
 */
export async function getDiscoverSuggestions(opts?: { refresh?: boolean; limit?: number }): Promise<DiscoverResponse> {
  const settings = getDiscoverSettings();
  const hasTmdbKey = Boolean(TMDB_API_KEY);

  if (!settings.enabled) {
    return {
      enabled: false,
      hasTmdbKey,
      suggestions: [],
      seedsUsed: 0,
      fromCache: true,
      offline: false,
      rateLimited: false,
      updatedAt: null,
    };
  }

  const refresh = opts?.refresh === true;
  const feedback = getDiscoverFeedback();
  const { signals, owned, posterByPath } = buildLibrarySignals();

  const fetchState = { offline: false, rateLimited: false, fetchedLive: false };

  // Privacy: only resolve missing TMDB IDs for the top weighted candidate movies (never unwatched/neutral items).
  const weightedCandidates = rankWeightedLibraryCandidates(signals);
  await Promise.all(
    weightedCandidates
      .filter(({ movie }) => !movie.tmdbId)
      .map(async ({ movie }) => {
        const resolvedId = await resolveTmdbIdForMovie(
          movie.title,
          movie.year,
          posterByPath.get(movie.path) || "",
          fetchState,
        );
        if (resolvedId) {
          movie.tmdbId = resolvedId;
          const ownedEntry = owned.find((o) => o.path === movie.path);
          if (ownedEntry) ownedEntry.tmdbId = resolvedId;
        }
      }),
  );

  const profile = buildTasteProfile(signals, feedback);
  const allSeeds = [...profile.positiveSeeds, ...profile.negativeSeeds];

  const candidatesBySeed = new Map<number, TmdbRecommendationCandidate[]>();
  const allCandidatePool: TmdbRecommendationCandidate[] = [];

  await Promise.all(
    allSeeds.map(async (seed) => {
      const items = await fetchRecommendationsForSeed(seed.tmdbId, refresh, fetchState);
      candidatesBySeed.set(seed.tmdbId, items);
      for (const item of items) allCandidatePool.push(item);
    }),
  );

  const candidateMeta = collectCachedCandidateMetadata(allCandidatePool);
  const rawSuggestions = scoreRecommendations({
    profile,
    candidatesBySeed,
    libraryMovies: owned,
    feedback,
    candidateMetadata: candidateMeta,
    limit: opts?.limit,
  });

  const watchlistTmdbIds = new Set(
    getWatchlistItems()
      .map((item) => item.tmdbId)
      .filter((id): id is number => typeof id === "number" && id > 0),
  );

  const suggestions: DiscoverSuggestion[] = rawSuggestions.map((s) => ({
    ...s,
    inWatchlist: watchlistTmdbIds.has(s.tmdbId),
  }));

  const error = !hasTmdbKey && suggestions.length === 0
    ? "No TMDB API key is configured. Set TMDB_API_KEY to fetch Discover recommendations."
    : undefined;

  return {
    enabled: true,
    hasTmdbKey,
    suggestions,
    seedsUsed: profile.positiveSeeds.length,
    fromCache: !fetchState.fetchedLive,
    offline: fetchState.offline,
    rateLimited: fetchState.rateLimited,
    updatedAt: utcNowIso(),
    ...(error ? { error } : {}),
  };
}

/**
 * Integration point for the "smarter home shelves" module:
 * returns up to `limit` Discover suggestions using the cached profile/recommendations without forcing a refresh.
 */
export async function getDiscoverShelfSuggestions(limit = 12): Promise<DiscoverSuggestion[]> {
  const response = await getDiscoverSuggestions({ refresh: false, limit });
  return response.enabled ? response.suggestions : [];
}

/**
 * Integration point for the end-of-movie credits suggestions panel:
 * returns movie recommendations seeded by the movie that just finished playing, filtered against
 * owned, dismissed, and seen movies, respecting Discover opt-in.
 */
export async function getCreditsSuggestionsForMovie(relPath: string, limit = 6): Promise<DiscoverSuggestion[]> {
  const settings = getDiscoverSettings();
  if (!settings.enabled) return [];

  const { signals, owned, posterByPath } = buildLibrarySignals();
  const target = signals.find((m) => m.path === relPath);
  if (!target) return [];

  const fetchState = { offline: false, rateLimited: false, fetchedLive: false };
  const tmdbId = target.tmdbId || await resolveTmdbIdForMovie(
    target.title,
    target.year,
    posterByPath.get(target.path) || "",
    fetchState,
  );
  if (!tmdbId) return [];

  const candidates = await fetchRecommendationsForSeed(tmdbId, false, fetchState);
  const feedback = getDiscoverFeedback();
  const profile = buildTasteProfile(signals, feedback);
  const watchlistTmdbIds = new Set(
    getWatchlistItems()
      .map((item) => item.tmdbId)
      .filter((id): id is number => typeof id === "number" && id > 0),
  );

  return scoreSingleSeedRecommendations({
    seed: { tmdbId, title: target.title, year: target.year },
    candidates,
    libraryMovies: owned,
    feedback,
    profile,
    limit,
  }).map((s) => ({
    ...s,
    inWatchlist: watchlistTmdbIds.has(s.tmdbId),
  }));
}

/** Other parts of a TMDB collection (franchise), or [] when the movie belongs to none. */
async function fetchCollectionParts(belongsToCollection: unknown): Promise<TmdbRecommendationCandidate[]> {
  const collectionId = (belongsToCollection as { id?: unknown } | null | undefined)?.id;
  if (typeof collectionId !== "number" || !Number.isSafeInteger(collectionId) || collectionId <= 0) return [];
  const collection = await tmdbSem.run(() => getTmdbJson(`collection/${collectionId}`, { language: "en-US" }));
  return tmdbRecords(collection.parts)
    .map(parseTmdbRecommendation)
    .filter((item): item is TmdbRecommendationCandidate => Boolean(item));
}

/**
 * Cache public movie relationships for a week. Only TMDB movie, person, genre and keyword IDs
 * are used for lookups. Library matching and feedback stay local and independent of Discover.
 */
export async function getSimilarMovies(tmdbId: number, limit?: number): Promise<DiscoverSuggestion[]> {
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return [];
  let lists = readCachedSimilar(tmdbId);
  if (!lists) {
    await restoreDiscoverList("similar", tmdbId);
    lists = readCachedSimilar(tmdbId);
  }
  if (!lists && TMDB_API_KEY) {
    try {
      const data = await tmdbSem.run(() =>
        getTmdbJson(`movie/${tmdbId}`, { language: "en-US", append_to_response: "recommendations,similar,credits,keywords" }),
      );
      const parse = (value: unknown) => tmdbRecords(value)
        .map(parseTmdbRecommendation)
        .filter((item): item is TmdbRecommendationCandidate => Boolean(item));
      const recPage = data.recommendations as { results?: unknown; total_pages?: unknown } | undefined;
      const recommendations = parse(recPage?.results);
      // The extra requests are best-effort; when one fails, show what we have and skip caching so it retries.
      let complete = true;
      const extra = await Promise.all([
        typeof recPage?.total_pages === "number" && recPage.total_pages > 1
          ? tmdbSem.run(() => getTmdbJson(`movie/${tmdbId}/recommendations`, { language: "en-US", page: "2" }))
            .then((page2) => parse(page2.results))
            .catch(() => { complete = false; return []; })
          : Promise.resolve([]),
        fetchCollectionParts(data.belongs_to_collection).catch(() => { complete = false; return []; }),
        Promise.all(relatedRequests(data).map(async (request): Promise<[RelatedRequest, Record<string, unknown>]> => {
          try {
            const response = await tmdbSem.run(() => getTmdbJson(request.endpoint, { language: "en-US", ...request.params }));
            return [request, response];
          } catch {
            complete = false;
            return [request, {}];
          }
        })),
      ]);
      recommendations.push(...extra[0]);
      const similar = parse((data.similar as { results?: unknown } | undefined)?.results);
      const fetched = {
        recommendations,
        similar,
        related: enrichSimilar(data, [...similar, ...recommendations], extra[2], parseTmdbRecommendation),
        collection: extra[1],
      };
      if (complete) writeCachedSimilar(tmdbId, fetched);
      lists = { ...fetched, stale: false };
    } catch {
      lists = readCachedSimilar(tmdbId, { allowStale: true });
    }
  }
  if (!lists) lists = readCachedSimilar(tmdbId, { allowStale: true });
  if (!lists) return [];

  const { owned } = buildLibrarySignals();
  const watchlistTmdbIds = new Set(
    getWatchlistItems()
      .map((item) => item.tmdbId)
      .filter((id): id is number => typeof id === "number" && id > 0),
  );
  return rankSimilarMovies({
    seedTmdbId: tmdbId,
    recommendations: lists.recommendations,
    similar: lists.similar,
    collection: lists.collection,
    related: lists.related,
    libraryMovies: owned,
    feedback: getDiscoverFeedback(),
    ...(limit ? { limit } : {}),
  }).map((s) => ({ ...s, inWatchlist: watchlistTmdbIds.has(s.tmdbId) }));
}

/**
 * Returns the Watchlist enriched with live library matching ("In your library" + matched path).
 */
export function getWatchlistWithStatus(): WatchlistResponse {
  const { owned } = buildLibrarySignals();
  const matched = matchWatchlistWithLibrary(getWatchlistItems(), owned);
  return {
    ok: true,
    items: matched,
    hasTmdbKey: Boolean(TMDB_API_KEY),
  };
}

/**
 * Adds a movie to the Watchlist (from Discover, TMDB search, or a library item).
 * When added from a library item without a TMDB ID, resolves TMDB ID on-demand if a TMDB key is configured;
 * otherwise still succeeds with a library/local watchlist entry so Watchlist works without TMDB.
 */
export async function addToWatchlistResolved(
  req: WatchlistAddRequest,
): Promise<WatchlistResponse & { item?: WatchlistEntryView }> {
  let tmdbId = typeof req.tmdbId === "number" && Number.isSafeInteger(req.tmdbId) && req.tmdbId > 0
    ? req.tmdbId
    : null;
  let posterUrl = req.posterUrl || "";
  let title = req.title;
  let originalTitle = req.originalTitle;
  let year = req.year || "";

  if (!tmdbId && req.libraryPath) {
    const cleanPath = req.libraryPath.trim().replace(/^\/+/, "");
    const { signals, posterByPath } = buildLibrarySignals();
    const libMovie = signals.find((m) => m.path === cleanPath);
    if (libMovie) {
      title = title || libMovie.title;
      originalTitle = originalTitle || libMovie.originalTitle;
      year = year || libMovie.year;
      posterUrl = posterUrl || posterByPath.get(cleanPath) || "";
      tmdbId = libMovie.tmdbId || await resolveTmdbIdForMovie(title, year, posterUrl);
    }
  }

  const saved = addToWatchlist({
    ...req,
    tmdbId,
    title,
    originalTitle,
    year,
    posterUrl,
  });
  const response = getWatchlistWithStatus();
  const item = response.items.find((entry) => entry.id === saved.id);
  return { ...response, ...(item ? { item } : {}) };
}
