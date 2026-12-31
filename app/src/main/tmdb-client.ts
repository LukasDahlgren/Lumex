// TMDB HTTP client with a short shared response cache, title matching and TMDB art ranking.
import { getTmdbApiKey } from "./config";
import { MAX_BACKDROPS } from "./description-cache";

export async function httpGetJson(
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

const TMDB_RESPONSE_TTL_MS = 10 * 60 * 1000;
const tmdbResponses = new Map<string, { expires: number; result: Promise<Record<string, unknown>> }>();

/** Signs a request with a v3 API key (query parameter) or a v4 read token (header). */
export function tmdbRequest(key: string, endpoint: string, params: Record<string, string> = {}): { url: string; headers: Record<string, string> } {
  const query = new URLSearchParams(params);
  const headers: Record<string, string> = {};
  if (key.length > 40 && key.includes(".")) headers.Authorization = `Bearer ${key}`;
  else query.set("api_key", key);
  return { url: `https://api.themoviedb.org/3/${endpoint}?${query}`, headers };
}

/**
 * The poster match and the movie page search TMDB for the same title, often at the same time.
 * Identical requests share one response for a few minutes; failures are not kept.
 */
export function getTmdbJson(endpoint: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const key = getTmdbApiKey();
  if (!key) {
    return Promise.reject(new Error("TMDB API key is not configured"));
  }
  const cacheKey = `${endpoint}?${new URLSearchParams(params)}`;
  const cached = tmdbResponses.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  tmdbResponses.delete(cacheKey);
  while (tmdbResponses.size >= 200) tmdbResponses.delete(tmdbResponses.keys().next().value as string);
  const { url, headers } = tmdbRequest(key, endpoint, params);
  const result = httpGetJson(url, headers);
  tmdbResponses.set(cacheKey, { expires: Date.now() + TMDB_RESPONSE_TTL_MS, result });
  result.catch(() => { if (tmdbResponses.get(cacheKey)?.result === result) tmdbResponses.delete(cacheKey); });
  return result;
}

export function clearTmdbResponseCache(): void {
  tmdbResponses.clear();
}

export function tmdbRecords(value: unknown): Record<string, unknown>[] {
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

const TMDB_IMAGE_PATH_RE = /^\/\w[\w.-]*$/;
export const tmdbImagePath = (value: unknown): value is string => typeof value === "string" && TMDB_IMAGE_PATH_RE.test(value);
export const tmdbNumber = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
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
export function tmdbCardBackdropPath(movie: Record<string, unknown>): string {
  const backdrops = tmdbImageEntries(movie, "backdrops");
  const main = tmdbImagePath(movie.backdrop_path) ? movie.backdrop_path : "";
  const [best] = backdrops.filter(isTextlessImage).sort((a, b) =>
    tmdbNumber(b.vote_count) - tmdbNumber(a.vote_count) ||
    tmdbNumber(b.vote_average) - tmdbNumber(a.vote_average));
  return (best?.file_path as string | undefined) || main || (backdrops[0]?.file_path as string | undefined) || "";
}

/** The transparent title logo: English, then the original language, then language-neutral; PNG before SVG. */
export function tmdbLogoUrl(movie: Record<string, unknown>): string {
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
export function tmdbBackdropUrls(movie: Record<string, unknown>, cardPath: string): string[] {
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
