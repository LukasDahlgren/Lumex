// Movie and show descriptions (overview, art, cast) from disk, the sync server, TMDB and IMDb.
import { MovieDescription, PosterCacheEntry, ShowEpisodeGuide, ShowGuideEpisode } from "../shared/types";
import { makeShowKey } from "../shared/episodes";
import { getTmdbApiKey } from "./config";
import { lookupCloudDescription, saveCloudDescription } from "./cloud-sync";
import { ART_VERSION, MAX_ROLES, readCachedDescription, sanitizeDescription, writeCachedDescription } from "./description-cache";
import { rememberEpisodeTitles } from "./episode-titles";
import { getPosterEntry } from "./store";
import { episodeForPath, makePosterKey, resolveDisplay } from "./media-title";
import { type ScoredPosterCandidate, searchImdbPosters } from "./poster-search";
import {
  bestMovieTitleMatches,
  clearTmdbResponseCache,
  getTmdbJson,
  tmdbBackdropUrls,
  tmdbCardBackdropPath,
  tmdbImagePath,
  tmdbLogoUrl,
  tmdbNumber,
  tmdbRecords,
} from "./tmdb-client";

export function moviePosterIdentity(value: string | null | undefined): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "";
    if (url.hostname === "image.tmdb.org") {
      return url.pathname.match(/^\/t\/p\/[^/]+\/(\w[\w.-]*)$/)?.[1] || "";
    }
    if (url.hostname === "m.media-amazon.com" || url.hostname === "ia.media-imdb.com") {
      const filename = url.pathname.match(/^\/images\/M\/(MV5B[^/.]+)(?:\._V1.*?)?\.(?:jpg|jpeg|png)$/i)?.[1];
      return filename ? `IMDb:${filename}` : "";
    }
  } catch { /* Invalid artwork URLs cannot identify a title. */ }
  return "";
}

export function movieDescriptionKey(title: string, year: string, posterIdentity: string): string {
  return JSON.stringify([title, year, posterIdentity]);
}

async function lookupMovieDescription(
  title: string,
  year: string,
  posterIdentity: string,
  findImdbMatch: () => Promise<ScoredPosterCandidate | undefined>,
): Promise<MovieDescription | null> {
  const search = await getTmdbJson("search/movie", {
    query: title,
    include_adult: "false",
    ...(year ? { year } : {}),
  });
  const inReleaseYear = (entry: Record<string, unknown>) =>
    !year || String(entry.release_date || "").slice(0, 4) === year;
  const candidates = tmdbRecords(search.results).filter((entry) =>
    Number.isSafeInteger(entry.id) &&
    inReleaseYear(entry)
  );
  const matches = bestMovieTitleMatches(candidates, title, (entry) => [entry.title, entry.original_title]);
  let match = matches[0];
  if (matches.length !== 1) {
    const eligible = matches.length ? matches : candidates;
    let confirmed = posterIdentity ? eligible.filter((entry) => entry.poster_path === `/${posterIdentity}`) : [];
    if (confirmed.length !== 1) {
      const imdb = await findImdbMatch();
      if (!imdb?.imdbId) return null;
      const found = await getTmdbJson(`find/${imdb.imdbId}`, { external_source: "imdb_id" });
      confirmed = tmdbRecords(found.movie_results).filter((entry) =>
        Number.isSafeInteger(entry.id) && inReleaseYear(entry) &&
        (!matches.length || matches.some((candidate) => candidate.id === entry.id))
      );
    }
    if (confirmed.length !== 1) return null;
    match = confirmed[0];
  }

  const movie = await getTmdbJson(`movie/${match.id}`, {
    append_to_response: "credits,images,release_dates",
    // Textless art first suits the hero; English art fills the remaining slots.
    include_image_language: "null,en",
  });
  const names = (value: unknown) => tmdbRecords(value)
    .map((entry) => entry.name)
    .filter((name): name is string => typeof name === "string" && Boolean(name));
  const cardBackdropPath = tmdbCardBackdropPath(movie);
  const backdropUrls = tmdbBackdropUrls(movie, cardBackdropPath);
  const credits = movie.credits as { cast?: unknown; crew?: unknown } | undefined;
  const crew = tmdbRecords(credits?.crew);
  const releases = tmdbRecords((movie.release_dates as { results?: unknown } | undefined)?.results);
  const swedishReleases = tmdbRecords(releases.find((entry) => entry.iso_3166_1 === "SE")?.release_dates);
  const certified = swedishReleases.filter((entry) => typeof entry.certification === "string" && entry.certification.trim());
  const swedishCertification = certified.find((entry) => entry.type === 3)?.certification
    ?? certified.find((entry) => entry.type === 2)?.certification ?? certified[0]?.certification;
  return sanitizeDescription({
    source: "TMDB",
    tmdbId: Number(match.id),
    originalTitle: [movie.original_title, match.original_title]
      .find((value) => typeof value === "string" && value.trim()),
    backdropUrl: backdropUrls[0] || "",
    backdropUrls,
    // "" records that TMDB has no such art, so the cache does not refetch it.
    cardBackdropUrl: cardBackdropPath ? `https://image.tmdb.org/t/p/w780${cardBackdropPath}` : "",
    artVersion: ART_VERSION,
    logoUrl: tmdbLogoUrl(movie),
    overview: typeof movie.overview === "string" ? movie.overview : "",
    year: typeof movie.release_date === "string" ? movie.release_date.slice(0, 4) : "",
    runtime: typeof movie.runtime === "number" && movie.runtime > 0 ? movie.runtime * 60 : 0,
    genres: names(movie.genres),
    cast: names(credits?.cast),
    imdbId: movie.imdb_id || null,
    details: {
      directors: names(crew.filter((entry) => entry.job === "Director")),
      writers: names(crew.filter((entry) => ["Writer", "Screenplay", "Story", "Teleplay"].includes(String(entry.job)))),
      roles: tmdbRecords(credits?.cast).slice(0, MAX_ROLES).map(({ name, character, profile_path }) => ({
        name, character, ...(tmdbImagePath(profile_path) ? { photoUrl: `https://image.tmdb.org/t/p/w185${profile_path}` } : {}),
      })),
      releaseDate: movie.release_date,
      swedishCertification,
      studios: names(movie.production_companies),
      originalLanguage: movie.original_language,
    },
  });
}

const movieDescriptions = new Map<string, { expires: number; result: Promise<MovieDescription | null> }>();

async function lookupImdbMatch(
  title: string, year: string, posterIdentity: string,
): Promise<ScoredPosterCandidate | undefined> {
  const candidates = await searchImdbPosters(title, year);
  const movies = candidates.filter((entry) => entry.imdbId && (!year || entry.year === year));
  const matches = bestMovieTitleMatches(movies, title, (entry) => [entry.title]);
  if (matches.length === 1) return matches[0];
  if (!posterIdentity) return undefined;
  const eligible = matches.length ? matches : movies;
  const posterMatches = eligible.filter((entry) => moviePosterIdentity(entry.posterUrl) === posterIdentity);
  return posterMatches.length === 1 ? posterMatches[0] : undefined;
}

function imdbDescription(match: ScoredPosterCandidate | undefined): MovieDescription | null {
  if (!match?.imdbId) return null;
  return {
    source: "IMDb",
    backdropUrl: "",
    backdropUrls: [],
    overview: "",
    year: match.year,
    runtime: 0,
    genres: [],
    cast: match.cast || [],
    imdbId: match.imdbId,
    imdbUrl: `https://www.imdb.com/title/${match.imdbId}/`,
  };
}

function resolveMoviePosterIdentity(title: string, year: string, posterUrl?: string): string {
  const poster = getPosterEntry(makePosterKey(title, year));
  return moviePosterIdentity(posterUrl || poster?.posterUrl || poster?.url);
}

/** Entries cached under older art-ranking rules are refreshed once from TMDB. */
export function isCompleteDescription(entry: MovieDescription | null | undefined): boolean {
  return Boolean(entry?.originalTitle && entry.details &&
    entry.imdbId !== undefined && entry.cardBackdropUrl !== undefined && entry.artVersion === ART_VERSION);
}

/**
 * persist=false is for movies the user only browses (search results they don't own): the description is
 * read from the disk and shared caches when present but never written to either, and is kept in memory only.
 */
export async function getMovieDescription(
  title: string,
  year: string,
  posterUrl?: string,
  persist = true,
): Promise<MovieDescription | null> {
  const posterIdentity = resolveMoviePosterIdentity(title, year, posterUrl);
  const key = movieDescriptionKey(title, year, posterIdentity);
  // Separate memory slots, so adding a browsed movie later still fetches and saves it properly.
  const memoryKey = persist ? key : `${key}#browse`;
  const cached = movieDescriptions.get(memoryKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (movieDescriptions.size >= 128 && !cached) {
    const oldest = movieDescriptions.keys().next().value;
    if (oldest !== undefined) movieDescriptions.delete(oldest);
  }
  let imdbMatch: Promise<ScoredPosterCandidate | undefined> | undefined;
  const findImdbMatch = () => imdbMatch ??= lookupImdbMatch(title, year, posterIdentity);
  const fetchTmdb = async (): Promise<MovieDescription | null> => {
    // Disk first, then Railway (which also serves devices without a TMDB key), then TMDB.
    const local = readCachedDescription(key);
    // Movie entries cached before tmdbId was stored refetch once; "More like this" and Discover need the ID.
    const complete = (entry: MovieDescription | null | undefined) => isCompleteDescription(entry) && Boolean(entry?.tmdbId);
    if (local?.originalTitle && (complete(local) || !getTmdbApiKey())) return local;
    const shared = sanitizeDescription(await lookupCloudDescription(key));
    if (shared && (complete(shared)
      || (!getTmdbApiKey() && (shared.originalTitle || !local)))) {
      if (persist) writeCachedDescription(key, shared);
      return shared;
    }
    if (!getTmdbApiKey()) return local || shared;
    const description = await lookupMovieDescription(title, year, posterIdentity, findImdbMatch).catch(() => null);
    if (description && persist) {
      writeCachedDescription(key, description);
      void saveCloudDescription(key, description);
    }
    return description || local || shared;
  };
  const tmdb = fetchTmdb().catch(() => null);
  const result = tmdb.then(async (description) => {
    if (!description) return imdbDescription(await findImdbMatch());
    if (description.imdbId !== undefined) return description;
    const match = await findImdbMatch().catch(() => undefined);
    return match?.imdbId ? { ...description, imdbId: match.imdbId } : description;
  }).catch(() => {
    if (movieDescriptions.get(memoryKey)?.result === result) movieDescriptions.delete(memoryKey);
    return null;
  });
  movieDescriptions.set(memoryKey, { expires: Date.now() + 60 * 60 * 1000, result });
  return result;
}

/** The best TMDB TV match for a show name; exact titles first, then the most voted. */
async function findTmdbShow(show: string, year: string): Promise<Record<string, unknown> | null> {
  const lookup = async (name: string) => {
    const search = async (withYear: boolean) => tmdbRecords((await getTmdbJson("search/tv", {
      query: name, include_adult: "false", ...(withYear && year ? { first_air_date_year: year } : {}),
    })).results).filter((entry) => Number.isSafeInteger(entry.id));
    let candidates = await search(true);
    if (!candidates.length && year) candidates = await search(false);
    return bestMovieTitleMatches(candidates, name, (entry) => [entry.name, entry.original_name]);
  };
  let matches = await lookup(show);
  // Release names add a country to tell remakes apart ("The.Office.US"); TMDB titles leave it out.
  const withoutCountry = show.replace(/\s+\(?(?:US|UK|AU|CA|NZ)\)?$/i, "");
  if (!matches.length && withoutCountry !== show && withoutCountry) matches = await lookup(withoutCountry);
  if (!matches.length) return null;
  const country = /(US|UK|AU|CA|NZ)\)?$/i.exec(show)?.[1]?.toUpperCase().replace("UK", "GB");
  return [...matches].sort((a, b) =>
    Number(Array.isArray(b.origin_country) && b.origin_country.includes(country))
      - Number(Array.isArray(a.origin_country) && a.origin_country.includes(country))
    || tmdbNumber(b.vote_count) - tmdbNumber(a.vote_count))[0];
}

export async function lookupBestShowPoster(show: string, year: string): Promise<PosterCacheEntry> {
  const ts = Math.floor(Date.now() / 1000);
  // Without a TMDB key there is no TV art source; the entry records the miss so it retries later.
  if (!getTmdbApiKey()) return { posterUrl: null, ts };
  const match = await findTmdbShow(show, year);
  if (!match || !tmdbImagePath(match.poster_path)) return { posterUrl: null, ts };
  return {
    posterUrl: `https://image.tmdb.org/t/p/w342${match.poster_path}`,
    title: typeof match.name === "string" ? match.name : show,
    year: String(match.first_air_date || "").slice(0, 4),
    source: "TMDB",
    ts,
  };
}

async function lookupShowDescription(show: string, year: string): Promise<MovieDescription | null> {
  const match = await findTmdbShow(show, year);
  if (!match) return null;
  const tv = await getTmdbJson(`tv/${match.id}`, {
    append_to_response: "credits,images,external_ids,content_ratings",
    include_image_language: "null,en",
  });
  const names = (value: unknown) => tmdbRecords(value)
    .map((entry) => entry.name)
    .filter((name): name is string => typeof name === "string" && Boolean(name));
  const cardBackdropPath = tmdbCardBackdropPath(tv);
  const backdropUrls = tmdbBackdropUrls(tv, cardBackdropPath);
  const credits = tv.credits as { cast?: unknown } | undefined;
  const runtimes = Array.isArray(tv.episode_run_time) ? tv.episode_run_time.filter((n) => typeof n === "number" && n > 0) : [];
  const ratings = tmdbRecords((tv.content_ratings as { results?: unknown } | undefined)?.results);
  const externalIds = tv.external_ids as { imdb_id?: unknown } | undefined;
  const firstAired = typeof tv.first_air_date === "string" ? tv.first_air_date : "";
  return sanitizeDescription({
    source: "TMDB",
    originalTitle: [tv.original_name, tv.name].find((value) => typeof value === "string" && value.trim()),
    backdropUrl: backdropUrls[0] || "",
    backdropUrls,
    cardBackdropUrl: cardBackdropPath ? `https://image.tmdb.org/t/p/w780${cardBackdropPath}` : "",
    artVersion: ART_VERSION,
    logoUrl: tmdbLogoUrl(tv),
    overview: typeof tv.overview === "string" ? tv.overview : "",
    year: firstAired.slice(0, 4),
    runtime: runtimes.length ? runtimes[0] * 60 : 0,
    genres: names(tv.genres),
    cast: names(credits?.cast),
    imdbId: externalIds?.imdb_id || null,
    details: {
      // Show creators fill the director slot on the show page.
      directors: names(tv.created_by),
      writers: [],
      roles: tmdbRecords(credits?.cast).slice(0, MAX_ROLES).map(({ name, character, profile_path }) => ({
        name, character, ...(tmdbImagePath(profile_path) ? { photoUrl: `https://image.tmdb.org/t/p/w185${profile_path}` } : {}),
      })),
      releaseDate: firstAired,
      swedishCertification: ratings.find((entry) => entry.iso_3166_1 === "SE")?.rating,
      studios: names(tv.networks),
      originalLanguage: tv.original_language,
    },
  });
}

const showDescriptions = new Map<string, { expires: number; result: Promise<MovieDescription | null> }>();

/**
 * Show-level TMDB TV description (overview, art, cast). Cached on disk and shared through Railway
 * under a ["tv", showKey] key, which never collides with the [title, year, poster] movie keys.
 * persist=false is for shows the user only browses; see getMovieDescription.
 */
export async function getShowDescription(show: string, year = "", persist = true): Promise<MovieDescription | null> {
  const name = (show || "").trim().slice(0, 200);
  const showYear = /^(?:19|20)\d{2}$/.test(year) ? year : "";
  if (!name) return null;
  const key = showDescriptionKey(makeShowKey(name, showYear));
  const memoryKey = persist ? key : `${key}#browse`;
  const cached = showDescriptions.get(memoryKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  while (showDescriptions.size >= 64) showDescriptions.delete(showDescriptions.keys().next().value as string);
  const result = (async () => {
    const local = readCachedDescription(key);
    if (local && (isCompleteDescription(local) || !getTmdbApiKey())) return local;
    const shared = sanitizeDescription(await lookupCloudDescription(key));
    if (shared && (isCompleteDescription(shared) || !getTmdbApiKey())) {
      if (persist) writeCachedDescription(key, shared);
      return shared;
    }
    if (!getTmdbApiKey()) return local || shared;
    const description = await lookupShowDescription(name, showYear).catch(() => null);
    if (description && persist) {
      writeCachedDescription(key, description);
      void saveCloudDescription(key, description);
    }
    return description || local || shared;
  })().catch(() => null);
  showDescriptions.set(memoryKey, { expires: Date.now() + 60 * 60 * 1000, result });
  return result;
}

/** Forgets answers kept in memory, including misses from before a TMDB key was set. */
export function clearTmdbLookups(): void {
  clearTmdbResponseCache();
  movieDescriptions.clear();
  showDescriptions.clear();
}

/** TMDB accepts up to 20 appended requests; season payloads are large, so ask for fewer at a time. */
const SEASONS_PER_REQUEST = 10;

/**
 * Every regular season's episodes from TMDB, so the show page can list the ones the library lacks.
 * Specials are left out: TMDB files trailers and featurettes there. Responses are only kept in the
 * short TMDB response cache (titles are remembered on disk), and null means the page lists just the files it has.
 */
export async function getShowEpisodes(show: string, year = "", persist = true): Promise<ShowEpisodeGuide | null> {
  if (!getTmdbApiKey() || !show.trim()) return null;
  try {
    const match = await findTmdbShow(show.trim(), year);
    if (!match) return null;
    const seasons = tmdbRecords((await getTmdbJson(`tv/${match.id}`)).seasons)
      .map((entry) => entry.season_number)
      .filter((season): season is number => Number.isSafeInteger(season) && (season as number) > 0);
    const chunks: number[][] = [];
    for (let i = 0; i < seasons.length; i += SEASONS_PER_REQUEST) chunks.push(seasons.slice(i, i + SEASONS_PER_REQUEST));
    const responses = await Promise.all(chunks.map((chunk) => getTmdbJson(`tv/${match.id}`, {
      append_to_response: chunk.map((season) => `season/${season}`).join(","),
    })));
    const episodes: ShowGuideEpisode[] = [];
    chunks.forEach((chunk, i) => {
      for (const season of chunk) {
        const details = responses[i][`season/${season}`] as { episodes?: unknown } | undefined;
        for (const entry of tmdbRecords(details?.episodes)) {
          if (!Number.isSafeInteger(entry.episode_number) || (entry.episode_number as number) < 0) continue;
          episodes.push({
            season,
            episode: entry.episode_number as number,
            title: typeof entry.name === "string" ? entry.name.trim().slice(0, 200) : "",
            airDate: typeof entry.air_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.air_date) ? entry.air_date : "",
            runtime: Math.max(0, tmdbNumber(entry.runtime)) * 60,
            overview: typeof entry.overview === "string" ? entry.overview.trim().slice(0, 1000) : "",
            stillUrl: tmdbImagePath(entry.still_path) ? `https://image.tmdb.org/t/p/w500${entry.still_path}` : "",
          });
        }
      }
    });
    if (!episodes.length) return null;
    if (persist) rememberEpisodeTitles(makeShowKey(show.trim(), year), { episodes });
    return { episodes };
  } catch {
    return null;
  }
}

/** Audio language for a play: the show's original language for episodes, the movie's otherwise. */
export async function getPlaybackAudioLanguage(relPath: string, title: string, year: string, posterUrl?: string): Promise<string> {
  const episode = episodeForPath(relPath);
  if (!episode) return getMovieAudioLanguage(title, year, posterUrl);
  const key = showDescriptionKey(episode.showKey);
  const cached = readCachedDescription(key)?.details?.originalLanguage;
  if (cached) return cached;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const description = await Promise.race([
      getShowDescription(episode.show, episode.showYear),
      new Promise<null>((resolve) => { timeout = setTimeout(resolve, 750, null); }),
    ]);
    return description?.details?.originalLanguage || "en";
  } finally {
    clearTimeout(timeout);
  }
}

export async function getMovieAudioLanguage(title: string, year: string, posterUrl?: string): Promise<string> {
  const key = movieDescriptionKey(title, year, resolveMoviePosterIdentity(title, year, posterUrl));
  const cached = readCachedDescription(key)?.details?.originalLanguage;
  if (cached) return cached;

  // Reuse the movie page's lookup and allow playback to start if metadata is slow.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const description = await Promise.race([
      getMovieDescription(title, year, posterUrl),
      new Promise<null>((resolve) => { timeout = setTimeout(resolve, 750, null); }),
    ]);
    return description?.details?.originalLanguage || readCachedDescription(key)?.details?.originalLanguage || "en";
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The original language of a movie or episode, for deciding which tracks to keep. Unlike the playback
 * lookups it never guesses: an unmatched title, no network or a slow answer is undefined.
 */
export async function findOriginalLanguage(relPath: string, timeoutMs = 5000): Promise<string | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const episode = episodeForPath(relPath);
    const { title, year, poster } = resolveDisplay(relPath, relPath.slice(relPath.lastIndexOf("/") + 1));
    const description = await Promise.race([
      episode ? getShowDescription(episode.show, episode.showYear) : getMovieDescription(title, year, poster || undefined),
      new Promise<null>((resolve) => { timeout = setTimeout(resolve, timeoutMs, null); }),
    ]);
    return description?.details?.originalLanguage || undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export function showDescriptionKey(showKey: string): string {
  return JSON.stringify(["tv", showKey]);
}
