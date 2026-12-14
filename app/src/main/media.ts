import {
  LibraryCardArt,
  LibraryFacets,
  LibraryFilePayload,
  LibraryRawItem,
  LibrarySource,
  MovieDescription,
  PosterCacheEntry,
  PosterSearchResult,
  TmdbMovieResult,
} from "../shared/types";
import { formatEpisodeCode, makeShowKey, resolveEpisode, type EpisodeInfo } from "../shared/episodes";
import { TMDB_API_KEY } from "./config";
import { lookupCloudDescription, saveCloudDescription } from "./cloud-sync";
import {
  ART_VERSION,
  MAX_BACKDROPS,
  MAX_ROLES,
  readCachedDescription,
  sanitizeDescription,
  writeCachedDescription,
} from "./description-cache";
import { peekSavedImdbRating } from "./imdb-ratings";
import {
  getLocalLibraryEntry,
  getOverride,
  getPosterEntry,
  isVideoItem,
  lookupMetaCached,
  setPosterEntry,
} from "./store";
import { AsyncSemaphore } from "./async-semaphore";
import { isProbeInflight } from "./media-probe";

export {
  getPendingProbeCount,
  getPendingProbeKeys,
  isProbeInflight,
  parseFfprobeData,
  runFfprobe,
  scheduleLocalProbe,
  scheduleProbe,
  validateLocalPlaybackStreams,
} from "./media-probe";

const TAG_CUT_RE =
  /(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)/i;

const VIDEO_EXT_STRIP_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;

const posterSem = new AsyncSemaphore(4);
const POSTER_RETRY_TTL_SEC = 12 * 3600;

const posterInflight = new Set<string>();

export interface ParsedTitle {
  title: string;
  year: string;
}

export function parseTitle(filename: string): ParsedTitle {
  let s = (filename || "").replace(VIDEO_EXT_STRIP_RE, "");
  s = s.replace(/[._]/g, " ").replace(/\s+/g, " ").trim();

  let year = "";
  let cutIdx = s.length;

  const parenMatch = /\(\s*((?:19|20)\d{2})\s*\)/.exec(s);
  if (parenMatch && parenMatch.index > 0) {
    year = parenMatch[1];
    cutIdx = Math.min(cutIdx, parenMatch.index);
  } else {
    const yearRe = /\b((?:19\d{2}|20[0-3]\d))\b/g;
    let m: RegExpExecArray | null;
    while ((m = yearRe.exec(s)) !== null) {
      if (m.index > 0) {
        year = m[1];
        cutIdx = Math.min(cutIdx, m.index);
        break;
      }
    }
  }

  const tagMatch = TAG_CUT_RE.exec(s);
  if (tagMatch && tagMatch.index > 0) {
    cutIdx = Math.min(cutIdx, tagMatch.index);
  }

  let title = s.slice(0, cutIdx).replace(/[\s\-–—._(\[{~]+$/, "").trim();
  if (!title) {
    title = s;
  }
  return { title, year };
}

function normTitle(text: string): string {
  return (text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function makePosterKey(title: string, year = ""): string {
  return `${normTitle(title)}|${(year || "").trim()}`;
}

export interface ResolvedDisplay {
  title: string;
  year: string;
  poster: string;
}

/**
 * The file's episode identity: the manual classification when set, else detection.
 * Local files are detected from their real path so their folders count; separators may be / or \\.
 */
export function episodeForPath(relPath: string, localPath?: string): EpisodeInfo | null {
  const clean = (relPath || "").replace(/^\/+/, "");
  const source = localPath || (clean.startsWith("@local/") ? getLocalLibraryEntry(clean)?.localPath : "") || clean;
  return resolveEpisode(source, getOverride(clean)?.media);
}

/** "Show – S01E02 – Episode Title", used for player windows, history and TV sharing. */
export function episodeDisplayTitle(info: EpisodeInfo): string {
  return [info.show, formatEpisodeCode(info), info.episodeTitle].filter(Boolean).join(" – ");
}

export function resolveDisplay(relPath: string, name: string): ResolvedDisplay {
  const episode = episodeForPath(relPath);
  if (episode) {
    const ov = getOverride(relPath);
    const custom = typeof ov?.title === "string" ? ov.title.trim() : "";
    const poster = typeof ov?.poster === "string" ? ov.poster.trim() : "";
    // Episodes carry no movie year: a year here would send movie lookups after the show name.
    return { title: custom || episodeDisplayTitle(episode), year: "", poster };
  }
  const auto = parseTitle(name);
  const ov = getOverride(relPath);
  if (!ov) {
    return { title: auto.title, year: auto.year, poster: "" };
  }
  const title = typeof ov.title === "string" ? ov.title.trim() : "";
  const year = typeof ov.year === "string" ? ov.year.trim() : auto.year;
  const poster = typeof ov.poster === "string" ? ov.poster.trim() : "";
  return {
    title: title || auto.title,
    year,
    poster,
  };
}

function resizeImdbPoster(url: string, width = 360): string {
  if (!url) return "";
  if (url.includes("media-amazon.com/images/")) {
    return url.replace(/\._V1_.*?\.(jpg|jpeg|png)$/i, `._V1_UX${width}_.$1`);
  }
  return url;
}

function scorePosterCandidate(
  queryTitle: string,
  queryYear: string,
  candTitle: string,
  candYear: string,
  qid = "movie"
): number {
  let score = 0;
  const ql = (qid || "").toLowerCase();
  if (ql === "movie" || ql === "tvmovie") {
    score += 55;
  } else if (ql === "video") {
    score += 20;
  } else if (
    ql === "tvseries" ||
    ql === "tvminiseries" ||
    ql === "short" ||
    ql === "videogame" ||
    ql === "podcastseries" ||
    ql === "podcastepisode" ||
    ql === "tvepisode"
  ) {
    score -= 35;
  }

  const nq = normTitle(queryTitle);
  const nc = normTitle(candTitle);
  const nqNoThe = nq.replace(/^the\s+/, "");
  const ncNoThe = nc.replace(/^the\s+/, "");

  if (nq && nc) {
    if (nq === nc || (nqNoThe && nqNoThe === ncNoThe)) {
      score += 50;
    } else if (nc.startsWith(nq) || nq.startsWith(nc)) {
      score += 26;
    } else {
      const qToks = new Set(nq.split(" ").filter(Boolean));
      const cToks = new Set(nc.split(" ").filter(Boolean));
      if (qToks.size > 0) {
        let overlap = 0;
        for (const t of qToks) {
          if (cToks.has(t)) overlap += 1;
        }
        let extra = 0;
        for (const t of cToks) {
          if (!qToks.has(t)) extra += 1;
        }
        score += 28 * (overlap / qToks.size);
        score -= Math.min(18, extra * 4.5);
      }
    }
  }

  const qy = (queryYear || "").trim();
  const cy = (candYear || "").trim();
  if (/^\d+$/.test(qy) && /^\d+$/.test(cy)) {
    const diff = Math.abs(Number.parseInt(qy, 10) - Number.parseInt(cy, 10));
    if (diff === 0) {
      score += 40;
    } else if (diff === 1) {
      score += 18;
    } else if (diff <= 3) {
      score -= 8;
    } else {
      score -= 28;
    }
  } else if (!qy && /^\d+$/.test(cy)) {
    score += 2;
  }

  return score;
}

async function httpGetJson(
  url: string,
  headers?: Record<string, string>,
  timeoutMs = 8000
): Promise<Record<string, unknown>> {
  const resp = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; lumex/1.0)",
      Accept: "application/json",
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status}`) as Error & { status?: number; retryAfterSec?: number };
    err.status = resp.status;
    const retryAfter = Number(resp.headers?.get?.("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterSec = retryAfter;
    throw err;
  }
  return (await resp.json()) as Record<string, unknown>;
}

interface ScoredPosterCandidate {
  posterUrl: string;
  title: string;
  originalTitle?: string;
  year: string;
  source: string;
  score: number;
  imdbId?: string;
  cast?: string[];
}

const TMDB_RESPONSE_TTL_MS = 10 * 60 * 1000;
const tmdbResponses = new Map<string, { expires: number; result: Promise<Record<string, unknown>> }>();

/**
 * The poster match and the movie page search TMDB for the same title, often at the same time.
 * Identical requests share one response for a few minutes; failures are not kept.
 */
export function getTmdbJson(endpoint: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
  if (!TMDB_API_KEY) {
    return Promise.reject(new Error("TMDB API key is not configured"));
  }
  const cacheKey = `${endpoint}?${new URLSearchParams(params)}`;
  const cached = tmdbResponses.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  tmdbResponses.delete(cacheKey);
  while (tmdbResponses.size >= 200) tmdbResponses.delete(tmdbResponses.keys().next().value as string);
  const query = new URLSearchParams(params);
  const headers: Record<string, string> = {};
  if (TMDB_API_KEY.length > 40 && TMDB_API_KEY.includes(".")) {
    headers.Authorization = `Bearer ${TMDB_API_KEY}`;
  } else {
    query.set("api_key", TMDB_API_KEY);
  }
  const result = httpGetJson(`https://api.themoviedb.org/3/${endpoint}?${query}`, headers);
  tmdbResponses.set(cacheKey, { expires: Date.now() + TMDB_RESPONSE_TTL_MS, result });
  result.catch(() => { if (tmdbResponses.get(cacheKey)?.result === result) tmdbResponses.delete(cacheKey); });
  return result;
}

export function clearTmdbResponseCache(): void {
  tmdbResponses.clear();
}

function tmdbRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((entry) => entry && typeof entry === "object") : [];
}

export function normalizeMovieTitle(title: string): string {
  return title.normalize("NFKD").toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function withoutMovieNumber(title: string): string {
  // Only omit the label between a series name and its subtitle.
  return title.replace(/ (?:episode|part|chapter) (?:[1-9]\d?|[ivx]{1,5}) (?=\S)/g, " ");
}

export function bestMovieTitleMatches<T>(
  candidates: T[],
  title: string,
  candidateTitles: (candidate: T) => unknown[],
): T[] {
  const query = normalizeMovieTitle(title);
  if (!query) return [];
  const withoutArticles = (name: string) => name.split(" ").filter((word) => word !== "the").join(" ");
  const shorterQuery = withoutArticles(query);
  const exact: T[] = [];
  const shortened: T[] = [];
  for (const candidate of candidates) {
    const titles = candidateTitles(candidate)
      .filter((name): name is string => typeof name === "string")
      .map(normalizeMovieTitle);
    if (titles.includes(query)) exact.push(candidate);
    else if (shorterQuery && titles.some((name) => {
      const shorterName = withoutArticles(name);
      return shorterName === shorterQuery ||
        withoutMovieNumber(shorterName) === shorterQuery ||
        withoutMovieNumber(shorterQuery) === shorterName;
    })) shortened.push(candidate);
  }
  return exact.length ? exact : shortened;
}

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

const TMDB_IMAGE_PATH_RE = /^\/\w[\w.-]*$/;
const tmdbImagePath = (value: unknown): value is string => typeof value === "string" && TMDB_IMAGE_PATH_RE.test(value);
const tmdbNumber = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
/** TMDB marks textless art with a null (or "xx", no language) iso_639_1. */
const isTextlessImage = (entry: Record<string, unknown>) =>
  entry.iso_639_1 == null || entry.iso_639_1 === "" || entry.iso_639_1 === "xx";

function tmdbImageEntries(movie: Record<string, unknown>, kind: "backdrops" | "logos"): Record<string, unknown>[] {
  const images = movie.images as Record<string, unknown> | undefined;
  return tmdbRecords(images?.[kind]).filter((entry) => tmdbImagePath(entry.file_path));
}

/**
 * The single landscape-card backdrop: the textless image with the most community
 * votes, average rating breaking ties. Count ranks before the average so one 10.0
 * vote cannot outrank widely voted art. TMDB's default backdrop is only a fallback.
 */
function tmdbCardBackdropPath(movie: Record<string, unknown>): string {
  const backdrops = tmdbImageEntries(movie, "backdrops");
  const main = tmdbImagePath(movie.backdrop_path) ? movie.backdrop_path : "";
  const [best] = backdrops.filter(isTextlessImage).sort((a, b) =>
    tmdbNumber(b.vote_count) - tmdbNumber(a.vote_count) ||
    tmdbNumber(b.vote_average) - tmdbNumber(a.vote_average));
  return (best?.file_path as string | undefined) || main || (backdrops[0]?.file_path as string | undefined) || "";
}

/** The transparent title logo: English, then the original language, then language-neutral; PNG before SVG. */
function tmdbLogoUrl(movie: Record<string, unknown>): string {
  const original = typeof movie.original_language === "string" ? movie.original_language : "";
  const languageRank = (entry: Record<string, unknown>) =>
    entry.iso_639_1 === "en" ? 0 : (original && entry.iso_639_1 === original) ? 1 : isTextlessImage(entry) ? 2 : 3;
  const isSvg = (entry: Record<string, unknown>) => /\.svg$/.test(entry.file_path as string);
  const [best] = tmdbImageEntries(movie, "logos")
    .filter((entry) => /\.(?:png|svg)$/.test(entry.file_path as string))
    .sort((a, b) =>
      languageRank(a) - languageRank(b) ||
      Number(isSvg(a)) - Number(isSvg(b)) ||
      tmdbNumber(b.vote_count) - tmdbNumber(a.vote_count) ||
      tmdbNumber(b.vote_average) - tmdbNumber(a.vote_average));
  return best ? `https://image.tmdb.org/t/p/w500${best.file_path}` : "";
}

/**
 * The movie page hero backdrops: textless first, then by community votes, falling
 * back to the default one. The card image is left out so the hero shows different
 * art, unless it is the only backdrop TMDB has.
 */
function tmdbBackdropUrls(movie: Record<string, unknown>, cardPath: string): string[] {
  const images = tmdbImageEntries(movie, "backdrops")
    .sort((a, b) =>
      Number(!isTextlessImage(a)) - Number(!isTextlessImage(b)) ||
      tmdbNumber(b.vote_average) - tmdbNumber(a.vote_average) ||
      tmdbNumber(b.vote_count) - tmdbNumber(a.vote_count));
  let paths = [...new Set(images.map((entry) => entry.file_path as string))];
  if (!paths.length && tmdbImagePath(movie.backdrop_path)) paths.push(movie.backdrop_path);
  const scenic = paths.filter((file) => file !== cardPath);
  if (scenic.length) paths = scenic;
  return paths.slice(0, MAX_BACKDROPS).map((file) => `https://image.tmdb.org/t/p/w1280${file}`);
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
function isCompleteDescription(entry: MovieDescription | null | undefined): boolean {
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
    if (local?.originalTitle && (complete(local) || !TMDB_API_KEY)) return local;
    const shared = sanitizeDescription(await lookupCloudDescription(key));
    if (shared && (complete(shared)
      || (!TMDB_API_KEY && (shared.originalTitle || !local)))) {
      if (persist) writeCachedDescription(key, shared);
      return shared;
    }
    if (!TMDB_API_KEY) return local || shared;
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

async function lookupBestShowPoster(show: string, year: string): Promise<PosterCacheEntry> {
  const ts = Math.floor(Date.now() / 1000);
  // Without a TMDB key there is no TV art source; the entry records the miss so it retries later.
  if (!TMDB_API_KEY) return { posterUrl: null, ts };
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
 */
export async function getShowDescription(show: string, year = ""): Promise<MovieDescription | null> {
  const name = (show || "").trim().slice(0, 200);
  const showYear = /^(?:19|20)\d{2}$/.test(year) ? year : "";
  if (!name) return null;
  const key = showDescriptionKey(makeShowKey(name, showYear));
  const cached = showDescriptions.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  while (showDescriptions.size >= 64) showDescriptions.delete(showDescriptions.keys().next().value as string);
  const result = (async () => {
    const local = readCachedDescription(key);
    if (local && (isCompleteDescription(local) || !TMDB_API_KEY)) return local;
    const shared = sanitizeDescription(await lookupCloudDescription(key));
    if (shared && (isCompleteDescription(shared) || !TMDB_API_KEY)) {
      writeCachedDescription(key, shared);
      return shared;
    }
    if (!TMDB_API_KEY) return local || shared;
    const description = await lookupShowDescription(name, showYear).catch(() => null);
    if (description) {
      writeCachedDescription(key, description);
      void saveCloudDescription(key, description);
    }
    return description || local || shared;
  })().catch(() => null);
  showDescriptions.set(key, { expires: Date.now() + 60 * 60 * 1000, result });
  return result;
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

async function searchTmdbPosters(
  title: string,
  year = "",
  limit = 8
): Promise<ScoredPosterCandidate[]> {
  if (!TMDB_API_KEY || !title) return [];

  const baseParams: Record<string, string> = {
    query: title,
    include_adult: "false",
  };
  if (year && /^\d+$/.test(year)) {
    baseParams.year = year;
  }
  const runQuery = async (params: Record<string, string>): Promise<ScoredPosterCandidate[]> => {
    const data = await getTmdbJson("search/movie", params);
    const items = Array.isArray(data.results) ? data.results : [];
    const out: ScoredPosterCandidate[] = [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const pp = typeof item.poster_path === "string" ? item.poster_path : "";
      if (!pp) continue;
      const candTitle = String(item.title ?? item.original_title ?? "").trim();
      const originalTitle = typeof item.original_title === "string" ? item.original_title.trim() : "";
      const rel = String(item.release_date ?? "");
      const candYear = rel.length >= 4 && /^\d{4}$/.test(rel.slice(0, 4)) ? rel.slice(0, 4) : "";
      out.push({
        posterUrl: `https://image.tmdb.org/t/p/w342${pp}`,
        title: candTitle,
        originalTitle,
        year: candYear,
        source: "TMDB",
        score: scorePosterCandidate(title, year, candTitle, candYear, "movie") + 10,
      });
    }
    return out;
  };

  try {
    let hits = await runQuery(baseParams);
    if (hits.length === 0 && "year" in baseParams) {
      const noYear = { ...baseParams };
      delete noYear.year;
      hits = await runQuery(noYear);
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  } catch {
    return [];
  }
}

async function searchImdbPosters(
  title: string,
  year = "",
  limit = 8
): Promise<ScoredPosterCandidate[]> {
  if (!title) return [];

  const queries: string[] = [];
  const qWithYear = year ? `${title} ${year}`.trim() : title;
  queries.push(qWithYear);
  if (year) {
    queries.push(title);
  }

  const seenIds = new Set<string>();
  const results: ScoredPosterCandidate[] = [];

  for (const q of queries) {
    let data: Record<string, unknown>;
    try {
      const encoded = encodeURIComponent(q);
      data = await httpGetJson(
        `https://v3.sg.media-imdb.com/suggestion/x/${encoded}.json`,
        undefined,
        8000
      );
    } catch {
      continue;
    }

    const items = Array.isArray(data.d) ? data.d : [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const itemId = String(item.id ?? "");
      if (!itemId.startsWith("tt") || seenIds.has(itemId)) continue;
      const imgObj = item.i && typeof item.i === "object" ? (item.i as Record<string, unknown>) : null;
      const img = imgObj && typeof imgObj.imageUrl === "string" ? imgObj.imageUrl : "";
      if (!img) continue;

      seenIds.add(itemId);
      const candTitle = String(item.l ?? "").trim();
      const candYear = String(item.y ?? "").trim();
      const qid = String(item.qid ?? "movie");
      results.push({
        posterUrl: resizeImdbPoster(img, 360),
        title: candTitle,
        year: candYear,
        source: "IMDb",
        imdbId: /^tt\d+$/.test(itemId) && qid === "movie" ? itemId : undefined,
        cast: typeof item.s === "string" ? item.s.split(",").map((name) => name.trim()).filter(Boolean) : [],
        score: scorePosterCandidate(title, year, candTitle, candYear, qid),
      });
    }

    if (results.length > 0 && Math.max(...results.map((r) => r.score)) >= 95) {
      break;
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

async function searchItunesPosters(
  title: string,
  year = "",
  limit = 8
): Promise<ScoredPosterCandidate[]> {
  if (!title) return [];

  let data: Record<string, unknown>;
  try {
    const qs = new URLSearchParams({
      term: title,
      media: "movie",
      entity: "movie",
      limit: String(Math.max(limit, 8)),
    }).toString();
    data = await httpGetJson(`https://itunes.apple.com/search?${qs}`, undefined, 8000);
  } catch {
    return [];
  }

  const items = Array.isArray(data.results) ? data.results : [];
  const results: ScoredPosterCandidate[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const art = String(item.artworkUrl100 ?? "").trim();
    if (!art) continue;
    const posterUrl = art.replace("100x100bb", "400x600bb");
    const candTitle = String(item.trackName ?? "").trim();
    const rel = String(item.releaseDate ?? "");
    const candYear = rel.length >= 4 && /^\d{4}$/.test(rel.slice(0, 4)) ? rel.slice(0, 4) : "";
    results.push({
      posterUrl,
      title: candTitle,
      year: candYear,
      source: "iTunes",
      score: scorePosterCandidate(title, year, candTitle, candYear, "movie"),
    });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

/** A TMDB hit with enough votes or current buzz to count as a movie people have heard of. */
function isWellKnownTmdbMovie(item: Record<string, unknown>): boolean {
  return tmdbNumber(item.vote_count) >= 50 || tmdbNumber(item.popularity) >= 10;
}

function toTmdbMovieResult(item: Record<string, unknown>): TmdbMovieResult {
  const release = typeof item.release_date === "string" ? item.release_date : "";
  const voteAverage = tmdbNumber(item.vote_average);
  return {
    id: tmdbNumber(item.id),
    title: String(item.title ?? item.original_title ?? "").trim(),
    originalTitle: typeof item.original_title === "string" ? item.original_title.trim() : "",
    year: /^\d{4}/.test(release) ? release.slice(0, 4) : "",
    posterUrl: tmdbImagePath(item.poster_path) ? `https://image.tmdb.org/t/p/w342${item.poster_path}` : "",
    ...(voteAverage > 0 ? { voteAverage: Math.round(voteAverage * 10) / 10 } : {}),
    wellKnown: isWellKnownTmdbMovie(item),
  };
}

/**
 * TMDB search only matches whole words and prefixes, so "intertellar" finds nothing. IMDb's suggestion
 * endpoint tolerates typos and ranks by popularity; its movie hits are mapped back to TMDB records.
 */
async function tmdbMoviesFromImdbSuggestions(query: string, year: string, limit: number): Promise<Record<string, unknown>[]> {
  let data: Record<string, unknown>;
  try {
    data = await httpGetJson(`https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(query)}.json`, undefined, 8000);
  } catch {
    return [];
  }
  const imdbIds = tmdbRecords(data.d)
    .filter((item) => item.qid === "movie" && /^tt\d{5,10}$/.test(String(item.id ?? "")))
    .filter((item) => !year || !item.y || Math.abs(Number(item.y) - Number(year)) <= 1)
    .map((item) => String(item.id))
    .slice(0, limit);
  const found = await Promise.all(imdbIds.map(async (imdbId) => {
    try {
      return tmdbRecords((await getTmdbJson(`find/${imdbId}`, { external_source: "imdb_id" })).movie_results)[0];
    } catch {
      return undefined;
    }
  }));
  return found.filter((item): item is Record<string, unknown> => Boolean(item) && item?.adult !== true);
}

/**
 * TMDB movie search for the library search's "Not in your library" row, in TMDB's relevance order.
 * A trailing year narrows it. When TMDB has no well-known hit (usually a typo), IMDb's typo-tolerant
 * suggestions go first. Lesser-known hits are flagged so the row can tuck them away.
 */
export async function searchTmdbMovies(query: string, limit = 20): Promise<TmdbMovieResult[]> {
  if (!TMDB_API_KEY) return [];
  const match = query.trim().match(/^(.*?)[\s(]+((?:19|20)\d{2})\)?$/);
  const title = (match?.[1] || query).trim();
  if (!title) return [];
  let records = match
    ? tmdbRecords((await getTmdbJson("search/movie", { query: title, year: match[2], include_adult: "false" })).results)
    : [];
  // "Blade Runner 2049": a trailing number can be part of the title, so fall back to the whole query.
  let year = match && records.length ? match[2] : "";
  if (!records.length) {
    records = tmdbRecords((await getTmdbJson("search/movie", { query: query.trim(), include_adult: "false" })).results);
  }
  if (!records.some(isWellKnownTmdbMovie)) {
    // Keep the year filter for "intersteller 2014", unless the number belongs to the title.
    if (match && !year) year = match[2];
    let suggested = await tmdbMoviesFromImdbSuggestions(match ? title : query.trim(), year, 8);
    if (!suggested.length && match) suggested = await tmdbMoviesFromImdbSuggestions(query.trim(), "", 8);
    const seen = new Set(suggested.map((item) => tmdbNumber(item.id)));
    records = [...suggested, ...records.filter((item) => !seen.has(tmdbNumber(item.id)))];
  }
  return records.slice(0, limit).map(toTmdbMovieResult).filter((item) => item.id > 0 && item.title);
}

/** The IMDb id (tt…) for a TMDB movie id, or "" when TMDB has none. */
export async function getTmdbImdbId(tmdbId: number): Promise<string> {
  if (!TMDB_API_KEY || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) return "";
  const data = await getTmdbJson(`movie/${tmdbId}/external_ids`, {});
  return typeof data.imdb_id === "string" && /^tt\d{5,10}$/.test(data.imdb_id) ? data.imdb_id : "";
}

export async function searchPosters(
  title: string,
  year = "",
  limit = 12
): Promise<PosterSearchResult[]> {
  const cleanTitle = (title || "").trim();
  const cleanYear = (year || "").trim();
  if (!cleanTitle) return [];

  const [tmdbHits, imdbHits, itunesHits] = await Promise.all([
    TMDB_API_KEY ? searchTmdbPosters(cleanTitle, cleanYear, 8) : Promise.resolve([]),
    searchImdbPosters(cleanTitle, cleanYear, 8),
    searchItunesPosters(cleanTitle, cleanYear, 6),
  ]);

  const combined = [...tmdbHits, ...imdbHits, ...itunesHits];
  combined.sort((a, b) => b.score - a.score);

  const deduped: PosterSearchResult[] = [];
  const seenUrls = new Set<string>();
  for (const item of combined) {
    const u = item.posterUrl;
    if (!u || seenUrls.has(u)) continue;
    seenUrls.add(u);
    deduped.push({
      posterUrl: u,
      url: u,
      title: item.originalTitle || item.title,
      year: item.year,
      source: item.source,
    });
    if (deduped.length >= limit) break;
  }
  return deduped;
}

export async function lookupBestPoster(title: string, year = ""): Promise<PosterCacheEntry> {
  const cleanTitle = (title || "").trim();
  const cleanYear = (year || "").trim();
  const nowSec = Math.floor(Date.now() / 1000);
  if (!cleanTitle) {
    return { posterUrl: null, ts: nowSec };
  }

  let candidates: ScoredPosterCandidate[] = [];
  if (TMDB_API_KEY) {
    candidates = await searchTmdbPosters(cleanTitle, cleanYear, 5);
  }
  if (candidates.length === 0) {
    candidates = await searchImdbPosters(cleanTitle, cleanYear, 5);
  }
  if (candidates.length === 0 || candidates[0].score < 45) {
    const itunesHits = await searchItunesPosters(cleanTitle, cleanYear, 5);
    if (
      itunesHits.length > 0 &&
      (candidates.length === 0 || itunesHits[0].score > candidates[0].score)
    ) {
      candidates = itunesHits;
    }
  }

  if (candidates.length > 0 && candidates[0].score >= 20) {
    const best = candidates[0];
    return {
      posterUrl: best.posterUrl,
      title: best.title,
      year: best.year,
      source: best.source,
      ts: Math.floor(Date.now() / 1000),
    };
  }

  return { posterUrl: null, ts: Math.floor(Date.now() / 1000) };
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
    if (cachedUrl || nowSec - cachedTs < POSTER_RETRY_TTL_SEC) {
      return false;
    }
  }

  if (posterInflight.has(posterKey)) {
    return true;
  }

  posterInflight.add(posterKey);
  void (async () => {
    try {
      const result = await posterSem.run(() => lookup(title, year));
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

function showDescriptionKey(showKey: string): string {
  return JSON.stringify(["tv", showKey]);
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
  const mime = item.MimeType || "";

  const isVideo = isVideoItem(relPath, size, mime);
  const cacheKey = `${relPath}|${size}|${modTime}`;
  const meta = lookupMetaCached(cacheKey, relPath, size);
  const override = getOverride(relPath);
  const archived = Boolean(override?.archived);
  const favorite = Boolean(override?.favorite);
  const probing = isProbeInflight(cacheKey);
  const episode = isVideo ? episodeForPath(relPath, extras?.localPath) : null;
  const moviePoster = resolveMoviePoster(relPath, name, isVideo, episode);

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
      source: extras?.source ?? "drive",
      episode,
      ...(extras?.localPath ? { localPath: extras.localPath } : {}),
      ...(extras?.missingOnDisk ? { missingOnDisk: true } : {}),
    },
    posterPending: moviePoster.posterPending,
  };
}
