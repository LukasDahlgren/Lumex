import fs from "node:fs";
import path from "node:path";
import { getDiscoverCachePath } from "./config";
import type { WatchProviderItem, WatchProvidersResult } from "../shared/types";
import type { TmdbRecommendationCandidate } from "./recommendations";

export const RECOMMENDATIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const WATCH_PROVIDERS_TTL_MS = 3 * 24 * 60 * 60 * 1000;
export const TMDB_ID_HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const TMDB_ID_MISS_TTL_MS = 3 * 24 * 60 * 60 * 1000;
export const JUSTWATCH_ATTRIBUTION = "Streaming availability powered by JustWatch";

const MAX_REC_ENTRIES = 300;
const MAX_PROVIDER_ENTRIES = 500;
const MAX_ID_ENTRIES = 2000;

const TMDB_POSTER_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w342\/\w[\w.-]*$/;
const TMDB_BACKDROP_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w780\/\w[\w.-]*$/;
const TMDB_PROVIDER_LOGO_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w92\/\w[\w.-]*$/;
const TMDB_WATCH_LINK_RE = /^https:\/\/www\.themoviedb\.org\/movie\/\d+[^\s"'<>]*$/;

interface RecommendationCacheEntry {
  fetchedAt: number;
  items: TmdbRecommendationCandidate[];
}

interface ProviderCacheEntry {
  fetchedAt: number;
  data: WatchProvidersResult;
}

interface TmdbIdCacheEntry {
  tmdbId: number | null;
  fetchedAt: number;
}

interface DiscoverCacheFile {
  version: number;
  recommendations: Record<string, RecommendationCacheEntry>;
  providers: Record<string, ProviderCacheEntry>;
  tmdbIds: Record<string, TmdbIdCacheEntry>;
}

let loadedFrom = "";
let cache: DiscoverCacheFile = {
  version: 1,
  recommendations: {},
  providers: {},
  tmdbIds: {},
};

function sanitizeCandidate(raw: unknown): TmdbRecommendationCandidate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id > 0 ? r.id : 0;
  const title = typeof r.title === "string" ? r.title.trim().slice(0, 240) : "";
  if (!id || !title) return null;
  const originalTitle = typeof r.originalTitle === "string" ? r.originalTitle.trim().slice(0, 240) : title;
  const year = typeof r.year === "string" && /^\d{4}$/.test(r.year) ? r.year : "";
  const posterUrl = typeof r.posterUrl === "string" && TMDB_POSTER_RE.test(r.posterUrl) ? r.posterUrl : "";
  const backdropUrl = typeof r.backdropUrl === "string" && TMDB_BACKDROP_RE.test(r.backdropUrl) ? r.backdropUrl : "";
  const overview = typeof r.overview === "string" ? r.overview.trim().slice(0, 1200) : "";
  const voteAverage = typeof r.voteAverage === "number" && Number.isFinite(r.voteAverage) ? Math.max(0, Math.min(10, r.voteAverage)) : 0;
  const voteCount = typeof r.voteCount === "number" && Number.isFinite(r.voteCount) ? Math.max(0, Math.trunc(r.voteCount)) : 0;
  const popularity = typeof r.popularity === "number" && Number.isFinite(r.popularity) ? Math.max(0, r.popularity) : 0;
  const genreIds = Array.isArray(r.genreIds)
    ? r.genreIds.filter((g): g is number => typeof g === "number" && Number.isSafeInteger(g) && g > 0).slice(0, 12)
    : [];
  const mediaType = typeof r.mediaType === "string" ? r.mediaType : "movie";
  if (mediaType !== "movie") return null;
  if (r.adult === true) return null;
  return {
    id,
    title,
    originalTitle,
    year,
    posterUrl,
    backdropUrl,
    overview,
    voteAverage,
    voteCount,
    genreIds,
    popularity,
    mediaType: "movie",
  };
}

function sanitizeProviderItem(raw: unknown): WatchProviderItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const providerId = typeof r.providerId === "number" && Number.isSafeInteger(r.providerId) && r.providerId > 0 ? r.providerId : 0;
  const name = typeof r.name === "string" ? r.name.trim().slice(0, 120) : "";
  if (!providerId || !name) return null;
  const logoUrl = typeof r.logoUrl === "string" && TMDB_PROVIDER_LOGO_RE.test(r.logoUrl) ? r.logoUrl : "";
  return { providerId, name, logoUrl };
}

export function sanitizeWatchProviders(raw: unknown): WatchProvidersResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const tmdbId = typeof r.tmdbId === "number" && Number.isSafeInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : 0;
  const region = typeof r.region === "string" && /^[A-Z]{2}$/.test(r.region) ? r.region : "";
  if (!tmdbId || !region) return null;
  const link = typeof r.link === "string" && TMDB_WATCH_LINK_RE.test(r.link) ? r.link : "";
  const cleanList = (list: unknown): WatchProviderItem[] => {
    if (!Array.isArray(list)) return [];
    const seen = new Set<number>();
    const out: WatchProviderItem[] = [];
    for (const item of list) {
      const clean = sanitizeProviderItem(item);
      if (!clean || seen.has(clean.providerId)) continue;
      seen.add(clean.providerId);
      out.push(clean);
      if (out.length >= 20) break;
    }
    return out;
  };
  const fetchedAt = typeof r.fetchedAt === "number" && Number.isFinite(r.fetchedAt) ? r.fetchedAt : Date.now();
  return {
    tmdbId,
    region,
    link,
    flatrate: cleanList(r.flatrate),
    free: cleanList(r.free),
    rent: cleanList(r.rent),
    buy: cleanList(r.buy),
    attribution: JUSTWATCH_ATTRIBUTION,
    fetchedAt,
  };
}

function load(): DiscoverCacheFile {
  const file = getDiscoverCachePath();
  if (loadedFrom === file) return cache;
  loadedFrom = file;
  cache = { version: 1, recommendations: {}, providers: {}, tmdbIds: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DiscoverCacheFile> | null;
    if (!parsed || typeof parsed !== "object") return cache;
    if (parsed.recommendations && typeof parsed.recommendations === "object") {
      for (const [key, entry] of Object.entries(parsed.recommendations)) {
        if (!/^\d+$/.test(key) || !entry || typeof entry.fetchedAt !== "number" || !Array.isArray(entry.items)) continue;
        const items = entry.items.map(sanitizeCandidate).filter((item): item is TmdbRecommendationCandidate => Boolean(item));
        cache.recommendations[key] = { fetchedAt: entry.fetchedAt, items };
      }
    }
    if (parsed.providers && typeof parsed.providers === "object") {
      for (const [key, entry] of Object.entries(parsed.providers)) {
        if (!/^\d+:[A-Z]{2}$/.test(key) || !entry || typeof entry.fetchedAt !== "number") continue;
        const data = sanitizeWatchProviders(entry.data);
        if (data) cache.providers[key] = { fetchedAt: entry.fetchedAt, data };
      }
    }
    if (parsed.tmdbIds && typeof parsed.tmdbIds === "object") {
      for (const [key, entry] of Object.entries(parsed.tmdbIds)) {
        if (!key || !entry || typeof entry.fetchedAt !== "number") continue;
        const id = entry.tmdbId === null
          ? null
          : (typeof entry.tmdbId === "number" && Number.isSafeInteger(entry.tmdbId) && entry.tmdbId > 0 ? entry.tmdbId : undefined);
        if (id !== undefined) cache.tmdbIds[key] = { tmdbId: id, fetchedAt: entry.fetchedAt };
      }
    }
  } catch { /* A missing or damaged cache only means refetching when online. */ }
  return cache;
}

function trimRecord<T extends { fetchedAt: number }>(record: Record<string, T>, maxEntries: number): void {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return;
  keys.sort((a, b) => record[a].fetchedAt - record[b].fetchedAt);
  for (let i = 0; i < keys.length - maxEntries; i += 1) {
    delete record[keys[i]];
  }
}

function persist(): void {
  const data = load();
  trimRecord(data.recommendations, MAX_REC_ENTRIES);
  trimRecord(data.providers, MAX_PROVIDER_ENTRIES);
  trimRecord(data.tmdbIds, MAX_ID_ENTRIES);
  const file = getDiscoverCachePath();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* In-memory copy still serves this session. */ }
  finally {
    try { fs.unlinkSync(tmp); } catch { /* Already renamed. */ }
  }
}

export function resetDiscoverCacheMemory(): void {
  loadedFrom = "";
  cache = { version: 1, recommendations: {}, providers: {}, tmdbIds: {} };
}

export function readCachedRecommendations(
  tmdbId: number,
  opts?: { allowStale?: boolean; maxAgeMs?: number },
): { items: TmdbRecommendationCandidate[]; fetchedAt: number; stale: boolean } | null {
  const entry = load().recommendations[String(tmdbId)];
  if (!entry) return null;
  const maxAge = opts?.maxAgeMs ?? RECOMMENDATIONS_TTL_MS;
  const stale = Date.now() - entry.fetchedAt > maxAge;
  if (stale && !opts?.allowStale) return null;
  return { items: entry.items, fetchedAt: entry.fetchedAt, stale };
}

export function writeCachedRecommendations(tmdbId: number, items: TmdbRecommendationCandidate[]): void {
  const clean = items.map(sanitizeCandidate).filter((item): item is TmdbRecommendationCandidate => Boolean(item));
  const data = load();
  data.recommendations[String(tmdbId)] = { fetchedAt: Date.now(), items: clean };
  persist();
}

export function readCachedWatchProviders(
  tmdbId: number,
  region: string,
  opts?: { allowStale?: boolean },
): { data: WatchProvidersResult; fetchedAt: number; stale: boolean } | null {
  const entry = load().providers[`${tmdbId}:${region}`];
  if (!entry) return null;
  const stale = Date.now() - entry.fetchedAt > WATCH_PROVIDERS_TTL_MS;
  if (stale && !opts?.allowStale) return null;
  return { data: entry.data, fetchedAt: entry.fetchedAt, stale };
}

export function writeCachedWatchProviders(result: WatchProvidersResult): void {
  const clean = sanitizeWatchProviders(result);
  if (!clean) return;
  const data = load();
  data.providers[`${clean.tmdbId}:${clean.region}`] = { fetchedAt: Date.now(), data: clean };
  persist();
}

export function readCachedTmdbId(
  key: string,
  opts?: { allowStale?: boolean },
): { hit: true; tmdbId: number | null; stale: boolean } | { hit: false } {
  const entry = load().tmdbIds[key];
  if (!entry) return { hit: false };
  const ttl = entry.tmdbId === null ? TMDB_ID_MISS_TTL_MS : TMDB_ID_HIT_TTL_MS;
  const stale = Date.now() - entry.fetchedAt > ttl;
  if (stale && !opts?.allowStale) return { hit: false };
  return { hit: true, tmdbId: entry.tmdbId, stale };
}

export function writeCachedTmdbId(key: string, tmdbId: number | null): void {
  const data = load();
  data.tmdbIds[key] = { tmdbId, fetchedAt: Date.now() };
  persist();
}
