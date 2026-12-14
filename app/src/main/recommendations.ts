import type {
  DiscoverFeedbackState,
  DiscoverSeedReason,
  DiscoverSuggestion,
  MovieProgress,
  WatchlistEntryView,
  WatchlistItem,
} from "../shared/types";

/**
 * All taste-profile thresholds, weights, quality floors, and ranking caps live here.
 * Keep this module pure (no I/O, network, or Electron imports) so it can be unit-tested
 * headlessly and reused by home shelves and the end-of-movie credits panel.
 */
export const RECOMMENDATION_CONFIG = {
  // Taste profile seed weights
  WEIGHT_FAVORITE: 3.0,
  WEIGHT_REWATCHED: 2.5,
  WEIGHT_COMPLETED: 1.5,
  WEIGHT_SEEN_LIKED: 2.2,
  WEIGHT_SEEN_NEUTRAL: 0.0,
  WEIGHT_RECENCY_MAX_BOOST: 0.6,
  RECENCY_HALF_LIFE_DAYS: 45,
  WEIGHT_ABANDONED_EARLY: -1.5,
  WEIGHT_ARCHIVED: -1.2,
  WEIGHT_DISMISSED: -1.8,

  // Playback classification thresholds
  COMPLETED_RATIO_THRESHOLD: 0.9,
  ABANDONED_RATIO_THRESHOLD: 0.2,
  MIN_STARTED_SEC: 60,
  REWATCH_MIN_PLAY_COUNT: 2,

  // Seed & result budgets
  MAX_POSITIVE_SEEDS: 20,
  MAX_NEGATIVE_SEEDS: 10,
  MAX_SUGGESTIONS: 40,
  MAX_EXPLANATION_SEEDS: 3,

  // Candidate quality floor
  MIN_VOTE_AVERAGE: 6.5,
  MIN_VOTE_COUNT: 150,

  // Light metadata affinity re-ranking caps (kept small so seed convergence dominates)
  GENRE_OVERLAP_MAX_BOOST: 0.6,
  DIRECTOR_OVERLAP_MAX_BOOST: 0.5,
  CAST_OVERLAP_MAX_BOOST: 0.35,

  // Negative seed penalty scaling
  NEGATIVE_SEED_PENALTY_SCALE: 0.75,
} as const;

/** Standard TMDB movie genre id -> display name map (movies only). */
export const TMDB_MOVIE_GENRES: Readonly<Record<number, string>> = {
  28: "Action",
  12: "Adventure",
  16: "Animation",
  35: "Comedy",
  80: "Crime",
  99: "Documentary",
  18: "Drama",
  10751: "Family",
  14: "Fantasy",
  36: "History",
  27: "Horror",
  10402: "Music",
  9648: "Mystery",
  10749: "Romance",
  878: "Science Fiction",
  10770: "TV Movie",
  53: "Thriller",
  10752: "War",
  37: "Western",
};

export interface LibraryMovieSignalInput {
  path: string;
  title: string;
  originalTitle?: string;
  year: string;
  tmdbId?: number | null;
  favorite?: boolean;
  archived?: boolean;
  progress?: MovieProgress | null;
  durationSec?: number | null;
  genres?: string[];
  directors?: string[];
  cast?: string[];
}

export interface TasteSeed {
  tmdbId: number;
  title: string;
  year: string;
  weight: number;
  source: "library" | "seen" | "dismissed";
  lastActivityMs: number;
  favorite?: boolean;
  rewatched?: boolean;
  completed?: boolean;
  abandoned?: boolean;
  archived?: boolean;
  genres?: string[];
  directors?: string[];
  cast?: string[];
}

export interface TasteProfile {
  /** Positively weighted seeds, sorted by weight descending, capped at MAX_POSITIVE_SEEDS. */
  positiveSeeds: TasteSeed[];
  /** Negatively weighted seeds, sorted by weight ascending (most negative first), capped at MAX_NEGATIVE_SEEDS. */
  negativeSeeds: TasteSeed[];
  /** Normalized positive affinity maps (0..1) built from cached library metadata. */
  genreAffinity: Record<string, number>;
  directorAffinity: Record<string, number>;
  castAffinity: Record<string, number>;
}

export interface TmdbRecommendationCandidate {
  /** Seed-specific plot, genre and credit match for Similar Movies. */
  affinity?: number;
  sameDirector?: boolean;
  id: number;
  title: string;
  originalTitle: string;
  year: string;
  posterUrl: string;
  backdropUrl: string;
  overview: string;
  voteAverage: number;
  voteCount: number;
  genreIds: number[];
  popularity: number;
  mediaType?: string;
  adult?: boolean;
}

export interface CachedCandidateMetadata {
  genres?: string[];
  directors?: string[];
  cast?: string[];
}

export interface OwnedMovieIdentity {
  path: string;
  tmdbId?: number | null;
  title: string;
  originalTitle?: string;
  year: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeComparableTitle(title: string | null | undefined): string {
  return String(title || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizeCompactTitle(title: string | null | undefined): string {
  return normalizeComparableTitle(title).replace(/\s+/g, "");
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso || typeof iso !== "string") return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function recencyBoost(lastActivityMs: number, nowMs: number): number {
  if (!lastActivityMs || lastActivityMs > nowMs + DAY_MS) return 0;
  const ageDays = Math.max(0, (nowMs - lastActivityMs) / DAY_MS);
  return RECOMMENDATION_CONFIG.WEIGHT_RECENCY_MAX_BOOST *
    Math.pow(0.5, ageDays / RECOMMENDATION_CONFIG.RECENCY_HALF_LIFE_DAYS);
}

/**
 * Computes the taste weight for a single library movie from its playback/organization signals.
 * Never-started movies return 0 (neutral).
 */
export function computeLibraryMovieWeight(
  movie: LibraryMovieSignalInput,
  nowMs = Date.now(),
): {
  weight: number;
  completed: boolean;
  rewatched: boolean;
  abandoned: boolean;
  lastActivityMs: number;
} {
  const progress = movie.progress;
  const positionSec = typeof progress?.positionSec === "number" && Number.isFinite(progress.positionSec)
    ? Math.max(0, progress.positionSec)
    : 0;
  const rawDuration = progress?.durationSec ?? movie.durationSec ?? null;
  const durationSec = typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
    ? rawDuration
    : null;
  const playCount = typeof progress?.playCount === "number" && Number.isFinite(progress.playCount)
    ? Math.max(0, Math.trunc(progress.playCount))
    : 0;
  const ratio = durationSec ? Math.min(1, positionSec / durationSec) : null;
  const lastActivityMs = parseTimestampMs(progress?.lastPlayedAt);

  const favorite = Boolean(movie.favorite);
  const archived = Boolean(movie.archived);
  const completed = Boolean(
    progress?.watched || (ratio !== null && ratio >= RECOMMENDATION_CONFIG.COMPLETED_RATIO_THRESHOLD),
  );
  const started = positionSec >= RECOMMENDATION_CONFIG.MIN_STARTED_SEC;
  const abandoned = Boolean(
    !completed &&
    !favorite &&
    started &&
    ratio !== null &&
    ratio < RECOMMENDATION_CONFIG.ABANDONED_RATIO_THRESHOLD,
  );
  const rewatched = Boolean(
    completed && playCount >= RECOMMENDATION_CONFIG.REWATCH_MIN_PLAY_COUNT,
  );

  let weight = 0;
  if (favorite) weight += RECOMMENDATION_CONFIG.WEIGHT_FAVORITE;
  if (completed) weight += RECOMMENDATION_CONFIG.WEIGHT_COMPLETED;
  if (rewatched) weight += RECOMMENDATION_CONFIG.WEIGHT_REWATCHED;
  if (abandoned) weight += RECOMMENDATION_CONFIG.WEIGHT_ABANDONED_EARLY;
  if (archived && !favorite) weight += RECOMMENDATION_CONFIG.WEIGHT_ARCHIVED;

  if (weight > 0 && lastActivityMs > 0) {
    weight += recencyBoost(lastActivityMs, nowMs);
  }

  return {
    weight: Math.round(weight * 1000) / 1000,
    completed,
    rewatched,
    abandoned,
    lastActivityMs,
  };
}

function normalizeAffinityMap(raw: Map<string, number>): Record<string, number> {
  let maxPositive = 0;
  for (const val of raw.values()) {
    if (val > maxPositive) maxPositive = val;
  }
  if (maxPositive <= 0) return {};
  const out: Record<string, number> = {};
  for (const [key, val] of raw.entries()) {
    if (val > 0) out[key] = Math.round((val / maxPositive) * 1000) / 1000;
  }
  return out;
}

function accumulateTerms(target: Map<string, number>, terms: string[] | undefined, weight: number): void {
  if (!terms || !terms.length || weight === 0) return;
  const seen = new Set<string>();
  for (const raw of terms) {
    const key = raw.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    target.set(key, (target.get(key) || 0) + weight);
  }
}

/**
 * Selects library movies that have non-zero taste weights (useful for resolving missing TMDB IDs
 * only for candidate seeds rather than sending the user's entire unwatched library to TMDB).
 */
export function rankWeightedLibraryCandidates(
  libraryMovies: LibraryMovieSignalInput[],
  nowMs = Date.now(),
): Array<{ movie: LibraryMovieSignalInput; weight: number; lastActivityMs: number }> {
  const positives: Array<{ movie: LibraryMovieSignalInput; weight: number; lastActivityMs: number }> = [];
  const negatives: Array<{ movie: LibraryMovieSignalInput; weight: number; lastActivityMs: number }> = [];

  for (const movie of libraryMovies) {
    const signal = computeLibraryMovieWeight(movie, nowMs);
    if (signal.weight > 0) {
      positives.push({ movie, weight: signal.weight, lastActivityMs: signal.lastActivityMs });
    } else if (signal.weight < 0) {
      negatives.push({ movie, weight: signal.weight, lastActivityMs: signal.lastActivityMs });
    }
  }

  positives.sort((a, b) => b.weight - a.weight || b.lastActivityMs - a.lastActivityMs || a.movie.path.localeCompare(b.movie.path));
  negatives.sort((a, b) => a.weight - b.weight || b.lastActivityMs - a.lastActivityMs || a.movie.path.localeCompare(b.movie.path));

  return [
    ...positives.slice(0, RECOMMENDATION_CONFIG.MAX_POSITIVE_SEEDS),
    ...negatives.slice(0, RECOMMENDATION_CONFIG.MAX_NEGATIVE_SEEDS),
  ];
}

/**
 * Builds the user's taste profile from library movies (that have TMDB IDs) and external feedback
 * ("Seen it + liked it" and "Not interested" dismissals).
 */
export function buildTasteProfile(
  libraryMovies: LibraryMovieSignalInput[],
  feedback: DiscoverFeedbackState = { dismissed: {}, seen: {} },
  nowMs = Date.now(),
): TasteProfile {
  const seedByTmdbId = new Map<number, TasteSeed>();
  const genreTotals = new Map<string, number>();
  const directorTotals = new Map<string, number>();
  const castTotals = new Map<string, number>();

  for (const movie of libraryMovies) {
    const signal = computeLibraryMovieWeight(movie, nowMs);
    if (signal.weight !== 0) {
      accumulateTerms(genreTotals, movie.genres, signal.weight);
      accumulateTerms(directorTotals, movie.directors, signal.weight);
      accumulateTerms(castTotals, movie.cast?.slice(0, 5), signal.weight);
    }

    const tmdbId = movie.tmdbId;
    if (!Number.isSafeInteger(tmdbId) || (tmdbId as number) <= 0 || signal.weight === 0) continue;

    const existing = seedByTmdbId.get(tmdbId as number);
    // If multiple files in the library represent the same film, keep the strongest absolute signal.
    if (!existing || Math.abs(signal.weight) > Math.abs(existing.weight)) {
      seedByTmdbId.set(tmdbId as number, {
        tmdbId: tmdbId as number,
        title: movie.title,
        year: movie.year,
        weight: signal.weight,
        source: "library",
        lastActivityMs: signal.lastActivityMs,
        favorite: Boolean(movie.favorite),
        rewatched: signal.rewatched,
        completed: signal.completed,
        abandoned: signal.abandoned,
        archived: Boolean(movie.archived),
        genres: movie.genres,
        directors: movie.directors,
        cast: movie.cast,
      });
    }
  }

  for (const entry of Object.values(feedback.seen || {})) {
    if (!entry || !Number.isSafeInteger(entry.tmdbId) || entry.tmdbId <= 0) continue;
    if (!entry.liked) continue; // Neutral seen-elsewhere excludes the film without acting as a positive seed.
    if (seedByTmdbId.has(entry.tmdbId)) continue; // Library signals take precedence when owned.
    const activityMs = parseTimestampMs(entry.updatedAt);
    const weight = Math.round((RECOMMENDATION_CONFIG.WEIGHT_SEEN_LIKED + recencyBoost(activityMs, nowMs)) * 1000) / 1000;
    seedByTmdbId.set(entry.tmdbId, {
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      weight,
      source: "seen",
      lastActivityMs: activityMs,
    });
  }

  for (const entry of Object.values(feedback.dismissed || {})) {
    if (!entry || !Number.isSafeInteger(entry.tmdbId) || entry.tmdbId <= 0) continue;
    if (seedByTmdbId.has(entry.tmdbId)) continue;
    seedByTmdbId.set(entry.tmdbId, {
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      weight: RECOMMENDATION_CONFIG.WEIGHT_DISMISSED,
      source: "dismissed",
      lastActivityMs: parseTimestampMs(entry.updatedAt),
    });
  }

  const allSeeds = Array.from(seedByTmdbId.values());
  const positiveSeeds = allSeeds
    .filter((seed) => seed.weight > 0)
    .sort((a, b) => b.weight - a.weight || b.lastActivityMs - a.lastActivityMs || a.tmdbId - b.tmdbId)
    .slice(0, RECOMMENDATION_CONFIG.MAX_POSITIVE_SEEDS);

  const negativeSeeds = allSeeds
    .filter((seed) => seed.weight < 0)
    .sort((a, b) => a.weight - b.weight || b.lastActivityMs - a.lastActivityMs || a.tmdbId - b.tmdbId)
    .slice(0, RECOMMENDATION_CONFIG.MAX_NEGATIVE_SEEDS);

  return {
    positiveSeeds,
    negativeSeeds,
    genreAffinity: normalizeAffinityMap(genreTotals),
    directorAffinity: normalizeAffinityMap(directorTotals),
    castAffinity: normalizeAffinityMap(castTotals),
  };
}

/**
 * Checks whether a TMDB movie is already in the user's library.
 * Matches by TMDB ID first, falling back to normalized title/originalTitle + release year (±1 year).
 */
export function findMatchingLibraryMovie(
  target: { tmdbId?: number | null; title?: string; originalTitle?: string; year?: string; libraryPath?: string | null },
  libraryMovies: OwnedMovieIdentity[],
): OwnedMovieIdentity | null {
  if (target.libraryPath) {
    const direct = libraryMovies.find((movie) => movie.path === target.libraryPath);
    if (direct) return direct;
  }

  if (Number.isSafeInteger(target.tmdbId) && (target.tmdbId as number) > 0) {
    const byId = libraryMovies.find((movie) => movie.tmdbId === target.tmdbId);
    if (byId) return byId;
  }

  const targetKeys = new Set(
    [normalizeCompactTitle(target.title), normalizeCompactTitle(target.originalTitle)].filter(Boolean),
  );
  if (!targetKeys.size) return null;

  const targetYear = /^\d{4}$/.test(String(target.year || "")) ? Number(target.year) : 0;

  for (const movie of libraryMovies) {
    const movieKeys = [
      normalizeCompactTitle(movie.title),
      normalizeCompactTitle(movie.originalTitle),
    ].filter(Boolean);
    if (!movieKeys.some((key) => targetKeys.has(key))) continue;
    const ownedYear = /^\d{4}$/.test(String(movie.year || "")) ? Number(movie.year) : 0;
    if (!targetYear || !ownedYear || Math.abs(ownedYear - targetYear) <= 1) {
      return movie;
    }
  }
  return null;
}

function genreNamesFromIds(genreIds: number[]): string[] {
  const names: string[] = [];
  for (const id of genreIds) {
    const name = TMDB_MOVIE_GENRES[id];
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function computeOverlapBoost(terms: string[], affinity: Record<string, number>, maxBoost: number): number {
  if (!terms.length || maxBoost <= 0) return 0;
  let sum = 0;
  let count = 0;
  const seen = new Set<string>();
  for (const term of terms) {
    const key = term.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const val = affinity[key];
    if (typeof val === "number" && val > 0) {
      sum += val;
      count += 1;
    }
  }
  if (!count) return 0;
  const average = sum / Math.max(terms.length, 1);
  return Math.min(maxBoost, average * maxBoost);
}

export function formatSeedExplanation(seedReasons: DiscoverSeedReason[]): string {
  const titles = seedReasons.map((s) => s.title).filter(Boolean);
  if (titles.length === 0) return "";
  if (titles.length === 1) return `Because you watched ${titles[0]}`;
  if (titles.length === 2) return `Because you watched ${titles[0]} and ${titles[1]}`;
  return `Because you watched ${titles[0]}, ${titles[1]}, and ${titles[2]}`;
}

export interface ScoreRecommendationsOptions {
  profile: TasteProfile;
  /** Map from seed TMDB ID -> list of TMDB /movie/{id}/recommendations candidates. */
  candidatesBySeed: ReadonlyMap<number, TmdbRecommendationCandidate[]> | Record<number, TmdbRecommendationCandidate[]>;
  libraryMovies: OwnedMovieIdentity[];
  feedback?: DiscoverFeedbackState;
  /** Optional cached description details (genres/directors/cast) keyed by candidate TMDB ID. */
  candidateMetadata?: ReadonlyMap<number, CachedCandidateMetadata> | Record<number, CachedCandidateMetadata>;
  limit?: number;
}

function getFromMapOrRecord<T>(
  source: ReadonlyMap<number, T> | Record<number, T> | undefined,
  key: number,
): T | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return (source as Record<number, T>)[key];
}

/**
 * Pure recommendation scorer:
 * - Sums weights of positive seeds recommending each candidate (convergence wins).
 * - Penalizes candidates recommended by negative seeds (abandoned, archived, dismissed).
 * - Lightly re-ranks using genre / director / cast overlap with the taste profile when cached.
 * - Enforces the quality floor (voteAverage >= 6.5 and voteCount >= 150) and movies-only filter.
 * - Excludes owned library movies (by TMDB ID or title+year), dismissed movies, and seen movies.
 * - Attaches top contributing seed reasons and human-readable explanations.
 */
export function scoreRecommendations(options: ScoreRecommendationsOptions): DiscoverSuggestion[] {
  const {
    profile,
    candidatesBySeed,
    libraryMovies,
    feedback = { dismissed: {}, seen: {} },
    candidateMetadata,
    limit = RECOMMENDATION_CONFIG.MAX_SUGGESTIONS,
  } = options;

  const excludedIds = new Set<number>();
  for (const entry of Object.values(feedback.dismissed || {})) {
    if (Number.isSafeInteger(entry?.tmdbId)) excludedIds.add(entry.tmdbId);
  }
  for (const entry of Object.values(feedback.seen || {})) {
    if (Number.isSafeInteger(entry?.tmdbId)) excludedIds.add(entry.tmdbId);
  }

  interface CandidateAccum {
    candidate: TmdbRecommendationCandidate;
    positiveScore: number;
    negativePenalty: number;
    positiveReasons: Map<number, DiscoverSeedReason>;
  }

  const accums = new Map<number, CandidateAccum>();

  const isEligibleMovie = (candidate: TmdbRecommendationCandidate): boolean => {
    if (!candidate || !Number.isSafeInteger(candidate.id) || candidate.id <= 0) return false;
    if (candidate.adult === true) return false;
    if (candidate.mediaType && candidate.mediaType !== "movie") return false;
    if (candidate.voteAverage < RECOMMENDATION_CONFIG.MIN_VOTE_AVERAGE) return false;
    if (candidate.voteCount < RECOMMENDATION_CONFIG.MIN_VOTE_COUNT) return false;
    if (excludedIds.has(candidate.id)) return false;
    if (findMatchingLibraryMovie({
      tmdbId: candidate.id,
      title: candidate.title,
      originalTitle: candidate.originalTitle,
      year: candidate.year,
    }, libraryMovies)) {
      return false;
    }
    return true;
  };

  for (const seed of profile.positiveSeeds) {
    const recs = getFromMapOrRecord(candidatesBySeed, seed.tmdbId) || [];
    const seenForSeed = new Set<number>();
    for (const candidate of recs) {
      if (!isEligibleMovie(candidate) || seenForSeed.has(candidate.id)) continue;
      seenForSeed.add(candidate.id);
      let entry = accums.get(candidate.id);
      if (!entry) {
        entry = {
          candidate,
          positiveScore: 0,
          negativePenalty: 0,
          positiveReasons: new Map(),
        };
        accums.set(candidate.id, entry);
      }
      entry.positiveScore += seed.weight;
      entry.positiveReasons.set(seed.tmdbId, {
        tmdbId: seed.tmdbId,
        title: seed.title,
        year: seed.year,
        weight: seed.weight,
        source: seed.source === "seen" ? "seen" : "library",
      });
    }
  }

  for (const negSeed of profile.negativeSeeds) {
    const recs = getFromMapOrRecord(candidatesBySeed, negSeed.tmdbId) || [];
    const seenForSeed = new Set<number>();
    for (const candidate of recs) {
      if (!candidate || !Number.isSafeInteger(candidate.id) || seenForSeed.has(candidate.id)) continue;
      seenForSeed.add(candidate.id);
      const entry = accums.get(candidate.id);
      if (!entry) continue;
      // negSeed.weight is negative; add scaled negative weight as penalty.
      entry.negativePenalty += Math.abs(negSeed.weight) * RECOMMENDATION_CONFIG.NEGATIVE_SEED_PENALTY_SCALE;
    }
  }

  const suggestions: DiscoverSuggestion[] = [];
  for (const entry of accums.values()) {
    const { candidate } = entry;
    const baseScore = entry.positiveScore - entry.negativePenalty;
    if (baseScore <= 0) continue;

    const cachedMeta = getFromMapOrRecord(candidateMetadata, candidate.id);
    const genres = cachedMeta?.genres?.length
      ? cachedMeta.genres
      : genreNamesFromIds(candidate.genreIds || []);
    const genreBoost = computeOverlapBoost(genres, profile.genreAffinity, RECOMMENDATION_CONFIG.GENRE_OVERLAP_MAX_BOOST);
    const directorBoost = computeOverlapBoost(
      cachedMeta?.directors || [],
      profile.directorAffinity,
      RECOMMENDATION_CONFIG.DIRECTOR_OVERLAP_MAX_BOOST,
    );
    const castBoost = computeOverlapBoost(
      cachedMeta?.cast || [],
      profile.castAffinity,
      RECOMMENDATION_CONFIG.CAST_OVERLAP_MAX_BOOST,
    );

    const finalScore = Math.round((baseScore + genreBoost + directorBoost + castBoost) * 1000) / 1000;
    const seedReasons = Array.from(entry.positiveReasons.values())
      .sort((a, b) => b.weight - a.weight || a.tmdbId - b.tmdbId)
      .slice(0, RECOMMENDATION_CONFIG.MAX_EXPLANATION_SEEDS);

    suggestions.push({
      tmdbId: candidate.id,
      title: candidate.title,
      originalTitle: candidate.originalTitle,
      year: candidate.year,
      posterUrl: candidate.posterUrl,
      backdropUrl: candidate.backdropUrl,
      overview: candidate.overview,
      voteAverage: Math.round(candidate.voteAverage * 10) / 10,
      voteCount: candidate.voteCount,
      genreIds: candidate.genreIds || [],
      genres,
      score: finalScore,
      seedReasons,
      explanation: formatSeedExplanation(seedReasons),
    });
  }

  suggestions.sort((a, b) =>
    b.score - a.score ||
    b.seedReasons.length - a.seedReasons.length ||
    b.voteAverage - a.voteAverage ||
    b.voteCount - a.voteCount ||
    a.tmdbId - b.tmdbId,
  );

  return suggestions.slice(0, Math.max(0, limit));
}

/**
 * Integration helper for the end-of-movie credits suggestions panel:
 * ranks TMDB recommendations for a single seed movie, optionally boosted by the user's taste profile,
 * while applying the same quality floor and library/dismissed/seen exclusions.
 */
export function scoreSingleSeedRecommendations(options: {
  seed: { tmdbId: number; title: string; year: string };
  candidates: TmdbRecommendationCandidate[];
  libraryMovies: OwnedMovieIdentity[];
  feedback?: DiscoverFeedbackState;
  profile?: TasteProfile;
  limit?: number;
}): DiscoverSuggestion[] {
  const singleProfile: TasteProfile = {
    positiveSeeds: [{
      tmdbId: options.seed.tmdbId,
      title: options.seed.title,
      year: options.seed.year,
      weight: RECOMMENDATION_CONFIG.WEIGHT_COMPLETED,
      source: "library",
      lastActivityMs: 0,
    }],
    negativeSeeds: options.profile?.negativeSeeds || [],
    genreAffinity: options.profile?.genreAffinity || {},
    directorAffinity: options.profile?.directorAffinity || {},
    castAffinity: options.profile?.castAffinity || {},
  };
  return scoreRecommendations({
    profile: singleProfile,
    candidatesBySeed: new Map([[options.seed.tmdbId, options.candidates]]),
    libraryMovies: options.libraryMovies,
    feedback: options.feedback,
    limit: options.limit ?? 8,
  });
}

export const SIMILAR_CONFIG = {
  /** TMDB recommendations (co-watched) are the stronger signal; similar (genre/keyword overlap) is noisier. */
  RECOMMENDATIONS_WEIGHT: 1.0,
  SIMILAR_WEIGHT: 0.6,
  /** Rank decay inside each TMDB list: rank 0 counts fully, rank 19 about a quarter. */
  RANK_DECAY: 0.15,
  MIN_VOTE_AVERAGE: 6.0,
  MIN_VOTE_COUNT: 100,
  /** Strong matches (in both lists, or near the top of recommendations) get a lower quality floor. */
  STRONG_REC_RANK: 5,
  STRONG_MIN_VOTE_AVERAGE: 5.0,
  STRONG_MIN_VOTE_COUNT: 30,
  /** Bayesian prior: ratings from few votes are pulled towards PRIOR_RATING. */
  PRIOR_VOTES: 400,
  PRIOR_RATING: 6.4,
  /** Cap on non-franchise picks; franchise parts come first and have their own cap. */
  MAX_RESULTS: 12,
  MAX_FRANCHISE: 10,
} as const;

/** IMDb-style weighted rating, so a 7.9 from 150 votes does not beat a 7.6 from 20,000. */
export function weightedRating(voteAverage: number, voteCount: number): number {
  const v = Math.max(0, voteCount);
  const m = SIMILAR_CONFIG.PRIOR_VOTES;
  return (v / (v + m)) * voteAverage + (m / (v + m)) * SIMILAR_CONFIG.PRIOR_RATING;
}

function similarSuggestion(
  candidate: TmdbRecommendationCandidate,
  score: number,
  owned: OwnedMovieIdentity | null,
  franchise: boolean,
): DiscoverSuggestion {
  return {
    tmdbId: candidate.id,
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    posterUrl: candidate.posterUrl,
    backdropUrl: candidate.backdropUrl,
    overview: candidate.overview,
    voteAverage: Math.round(candidate.voteAverage * 10) / 10,
    voteCount: candidate.voteCount,
    genreIds: candidate.genreIds || [],
    genres: genreNamesFromIds(candidate.genreIds || []),
    score: Math.round(score * 1000) / 1000,
    seedReasons: [],
    explanation: "",
    ...(owned ? { inLibrary: true, libraryPath: owned.path } : {}),
    ...(franchise ? { franchise: true } : {}),
  };
}

/**
 * Ranks "More like this" for one movie page.
 * Other parts of the movie's collection (sequels, prequels) come first in release order, with no rating floor.
 * Blend list rank with story and credit matches. Ownership and watch history are labels only.
 */
export function rankSimilarMovies(options: {
  seedTmdbId: number;
  recommendations: TmdbRecommendationCandidate[];
  similar: TmdbRecommendationCandidate[];
  related?: TmdbRecommendationCandidate[];
  /** Parts of the seed's TMDB collection (may include the seed itself). */
  collection?: TmdbRecommendationCandidate[];
  libraryMovies: OwnedMovieIdentity[];
  feedback?: DiscoverFeedbackState;
  /** Release years after this are unreleased (defaults to the current year). */
  currentYear?: number;
  limit?: number;
}): DiscoverSuggestion[] {
  const {
    seedTmdbId,
    libraryMovies,
    feedback = { dismissed: {}, seen: {} },
    currentYear = new Date().getUTCFullYear(),
    limit = SIMILAR_CONFIG.MAX_RESULTS,
  } = options;

  const excluded = new Set<number>([seedTmdbId]);
  for (const entry of Object.values(feedback.dismissed || {})) if (Number.isSafeInteger(entry?.tmdbId)) excluded.add(entry.tmdbId);


  const usable = (candidate: TmdbRecommendationCandidate) =>
    Boolean(candidate) && Number.isSafeInteger(candidate.id) && !excluded.has(candidate.id)
    && candidate.adult !== true && (!candidate.mediaType || candidate.mediaType === "movie")
    && /^\d{4}$/.test(candidate.year) && Number(candidate.year) <= currentYear;
  const ownedMatch = (candidate: TmdbRecommendationCandidate) => findMatchingLibraryMovie({
    tmdbId: candidate.id,
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
  }, libraryMovies);

  const franchise: DiscoverSuggestion[] = [];
  const franchiseIds = new Set<number>();
  const collection = [...(options.collection || [])]
    .filter(usable)
    .sort((a, b) => Number(a.year) - Number(b.year) || a.id - b.id);
  for (const candidate of collection) {
    if (franchiseIds.has(candidate.id) || franchise.length >= SIMILAR_CONFIG.MAX_FRANCHISE) continue;
    franchiseIds.add(candidate.id);
    franchise.push(similarSuggestion(candidate, 0, ownedMatch(candidate), true));
  }

  const relevance = new Map<number, {
    candidate: TmdbRecommendationCandidate;
    score: number;
    lists: number;
    bestRecRank: number;
  }>();
  const addList = (list: TmdbRecommendationCandidate[], weight: number, isRecommendations: boolean) => {
    const seen = new Set<number>();
    list.forEach((candidate, rank) => {
      if (!candidate || !Number.isSafeInteger(candidate.id) || seen.has(candidate.id)) return;
      seen.add(candidate.id);
      const entry = relevance.get(candidate.id) || { candidate, score: 0, lists: 0, bestRecRank: Infinity };
      entry.score += weight / (1 + SIMILAR_CONFIG.RANK_DECAY * rank);
      entry.lists += 1;
      if (isRecommendations) entry.bestRecRank = Math.min(entry.bestRecRank, rank);
      relevance.set(candidate.id, entry);
    });
  };
  addList(options.recommendations || [], SIMILAR_CONFIG.RECOMMENDATIONS_WEIGHT, true);
  addList(options.similar || [], SIMILAR_CONFIG.SIMILAR_WEIGHT, false);

  addList(options.related || [], 0, false);
  const ranked: DiscoverSuggestion[] = [];
  for (const { candidate, score, lists, bestRecRank } of relevance.values()) {
    if (franchiseIds.has(candidate.id) || !usable(candidate)) continue;
    const strong = lists > 1 || bestRecRank < SIMILAR_CONFIG.STRONG_REC_RANK;
    const minAverage = strong ? SIMILAR_CONFIG.STRONG_MIN_VOTE_AVERAGE : SIMILAR_CONFIG.MIN_VOTE_AVERAGE;
    const minCount = strong ? SIMILAR_CONFIG.STRONG_MIN_VOTE_COUNT : SIMILAR_CONFIG.MIN_VOTE_COUNT;
    if (candidate.voteAverage < minAverage || candidate.voteCount < minCount) continue;
    const owned = ownedMatch(candidate);

    // A small quality bonus breaks close matches without letting blockbusters dominate.
    const quality = Math.min(1, Math.max(0, (weightedRating(candidate.voteAverage, candidate.voteCount) - 5) / 3));
    const relevanceScore = 0.22 * score + (candidate.affinity ?? 0);
    ranked.push(similarSuggestion(candidate, relevanceScore * (0.60 + 0.40 * quality) + 0.09 * quality, owned, false));
  }

  ranked.sort((a, b) => b.score - a.score || b.voteCount - a.voteCount || a.tmdbId - b.tmdbId);
  // Gradually make room for other filmmakers and avoid alternate cuts crowding the row.
  const picks: DiscoverSuggestion[] = [];
  const titles = new Set<string>();
  let directorPicks = 0;
  while (ranked.length && picks.length < limit) {
    let best = -Infinity;
    let index = 0;
    for (const [i, item] of ranked.entries()) {
      const sameDirector = relevance.get(item.tmdbId)?.candidate.sameDirector;
      const score = item.score - (sameDirector ? Math.min(0.18, Math.max(0, directorPicks - 1) * 0.08) : 0);
      if (score > best) { best = score; index = i; }
    }
    const [item] = ranked.splice(index, 1);
    const title = item.title.toLowerCase();
    if (titles.has(title)) continue;
    titles.add(title);
    if (relevance.get(item.tmdbId)?.candidate.sameDirector) directorPicks++;
    picks.push(item);
  }
  return [...franchise, ...picks];
}

/**
 * Matches watchlist items against the current library (by path, TMDB ID, or normalized title+year).
 * Safe to run after every library sync or local library change.
 */
export function matchWatchlistWithLibrary(
  items: WatchlistItem[],
  libraryMovies: OwnedMovieIdentity[],
): WatchlistEntryView[] {
  return items.map((item) => {
    const match = findMatchingLibraryMovie({
      libraryPath: item.libraryPath,
      tmdbId: item.tmdbId,
      title: item.title,
      originalTitle: item.originalTitle,
      year: item.year,
    }, libraryMovies);
    return {
      ...item,
      inLibrary: Boolean(match),
      matchedLibraryPath: match?.path ?? null,
    };
  });
}
