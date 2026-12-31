// Poster and movie search across TMDB, IMDb suggestions and iTunes, with candidate scoring.
import { PosterCacheEntry, PosterSearchResult, TmdbMovieResult, TmdbShowResult } from "../shared/types";
import { makeShowKey } from "../shared/episodes";
import { getTmdbApiKey } from "./config";
import { normTitle } from "./media-title";
import { getTmdbJson, httpGetJson, tmdbImagePath, tmdbNumber, tmdbRecords } from "./tmdb-client";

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

export interface ScoredPosterCandidate {
  posterUrl: string;
  title: string;
  originalTitle?: string;
  year: string;
  source: string;
  score: number;
  imdbId?: string;
  cast?: string[];
}

async function searchTmdbPosters(
  title: string,
  year = "",
  limit = 8
): Promise<ScoredPosterCandidate[]> {
  if (!getTmdbApiKey() || !title) return [];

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

export async function searchImdbPosters(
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
  if (!getTmdbApiKey()) return [];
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

/** TMDB TV search for the same row. A trailing year narrows it when that finds something. */
export async function searchTmdbShows(query: string, limit = 20): Promise<TmdbShowResult[]> {
  if (!getTmdbApiKey() || !query.trim()) return [];
  const search = async (name: string, year = "") => tmdbRecords((await getTmdbJson("search/tv", {
    query: name, include_adult: "false", ...(year ? { first_air_date_year: year } : {}),
  })).results);
  const match = query.trim().match(/^(.*?\S)[\s(]+((?:19|20)\d{2})\)?$/);
  let records = match ? await search(match[1], match[2]) : [];
  if (!records.length) records = await search(query.trim());
  return records.slice(0, limit).map((item): TmdbShowResult => {
    const result = toTmdbMovieResult({ ...item, title: item.name, original_title: item.original_name, release_date: item.first_air_date });
    return { ...result, kind: "show", showKey: makeShowKey(result.title, result.year) };
  }).filter((item) => item.id > 0 && item.title);
}

/** The IMDb id (tt…) for a TMDB movie id, or "" when TMDB has none. */
export async function getTmdbImdbId(tmdbId: number): Promise<string> {
  if (!getTmdbApiKey() || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) return "";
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
    getTmdbApiKey() ? searchTmdbPosters(cleanTitle, cleanYear, 8) : Promise.resolve([]),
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
  if (getTmdbApiKey()) {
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
