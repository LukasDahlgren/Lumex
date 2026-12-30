import fs from "node:fs";
import { writeJsonAtomic } from "./json-file";
import { getDiscoverCachePath } from "./config";
import { readSharedTmdb, writeSharedTmdb } from "./shared-cache";
import type { TmdbRecommendationCandidate } from "./recommendations";

export const RECOMMENDATIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TMDB_ID_HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const TMDB_ID_MISS_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const MAX_REC_ENTRIES = 300;
const MAX_ID_ENTRIES = 2000;

const TMDB_POSTER_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w342\/\w[\w.-]*$/;
const TMDB_BACKDROP_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w780\/\w[\w.-]*$/;

interface RecommendationCacheEntry {
  fetchedAt: number;
  items: TmdbRecommendationCandidate[];
}

interface CollectionInfo {
  id: number;
  name: string;
}

interface SimilarCacheEntry {
  fetchedAt: number;
  recommendations: TmdbRecommendationCandidate[];
  similar: TmdbRecommendationCandidate[];
  /**
   * Other parts of the movie's TMDB collection (franchise), empty when it has none.
   * Missing on entries written before franchises were fetched; those refetch once when online.
   */
  collection?: TmdbRecommendationCandidate[];
  /** TMDB collection id and name, or null when checked and the movie belongs to none. */
  collectionInfo?: CollectionInfo | null;
  related?: TmdbRecommendationCandidate[];
}

interface TmdbIdCacheEntry {
  tmdbId: number | null;
  fetchedAt: number;
}

interface DiscoverCacheFile {
  version: number;
  recommendations: Record<string, RecommendationCacheEntry>;
  /** Per-movie "More like this" lists: TMDB recommendations and similar results, kept separately. */
  similar: Record<string, SimilarCacheEntry>;
  tmdbIds: Record<string, TmdbIdCacheEntry>;
}

let loadedFrom = "";
let cache: DiscoverCacheFile = {
  version: 1,
  recommendations: {},
  similar: {},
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
    ...(r.sameDirector === true ? { sameDirector: true } : {}),
    ...(typeof r.affinity === "number" && Number.isFinite(r.affinity) ? { affinity: Math.min(1, Math.max(0, r.affinity)) } : {}),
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

function sanitizeCollectionInfo(value: unknown): CollectionInfo | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const id = typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id > 0 ? r.id : 0;
  const name = typeof r.name === "string" ? r.name.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
  if (!id || !name) return undefined;
  return { id, name };
}

function sanitizeCandidates(value: unknown): TmdbRecommendationCandidate[] {
  return Array.isArray(value)
    ? value.map(sanitizeCandidate).filter((item): item is TmdbRecommendationCandidate => Boolean(item))
    : [];
}

function load(): DiscoverCacheFile {
  const file = getDiscoverCachePath();
  if (loadedFrom === file) return cache;
  loadedFrom = file;
  cache = { version: 1, recommendations: {}, similar: {}, tmdbIds: {} };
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
    if (parsed.similar && typeof parsed.similar === "object") {
      for (const [key, entry] of Object.entries(parsed.similar)) {
        if (!/^\d+$/.test(key) || !entry || typeof entry.fetchedAt !== "number") continue;
        const collectionInfo = sanitizeCollectionInfo(entry.collectionInfo);
        cache.similar[key] = {
          fetchedAt: entry.fetchedAt,
          recommendations: sanitizeCandidates(entry.recommendations),
          similar: sanitizeCandidates(entry.similar),
          ...(Array.isArray(entry.collection) ? { collection: sanitizeCandidates(entry.collection) } : {}),
          ...(collectionInfo !== undefined ? { collectionInfo } : {}),
          ...(Array.isArray(entry.related) ? { related: sanitizeCandidates(entry.related) } : {}),
        };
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

/** The whole file is rewritten on each save, so a burst of new entries waits for one. */
const SAVE_DELAY_MS = 1000;
let saveTimer: NodeJS.Timeout | undefined;

function persist(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(flushDiscoverCache, SAVE_DELAY_MS);
  saveTimer.unref();
}

/** Writes entries still waiting to be saved. Called on quit. */
export function flushDiscoverCache(): void {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const data = load();
  trimRecord(data.recommendations, MAX_REC_ENTRIES);
  trimRecord(data.similar, MAX_REC_ENTRIES);
  trimRecord(data.tmdbIds, MAX_ID_ENTRIES);
  // The in-memory copy serves this session even if the write fails.
  writeJsonAtomic(getDiscoverCachePath(), data, { mode: 0o600, indent: 0 });
}

/** Drops the memory copy, so the next read comes from disk. */
export function resetDiscoverCacheMemory(): void {
  flushDiscoverCache();
  loadedFrom = "";
  cache = { version: 1, recommendations: {}, similar: {}, tmdbIds: {} };
}

/** Share generic TMDB results only. Keep taste profiles, ranking and user feedback out of the bucket. */
export async function restoreDiscoverList(kind: "recommendations" | "similar", tmdbId: number): Promise<void> {
  const raw = await readSharedTmdb(kind + "/" + tmdbId);
  if (!raw || typeof raw !== "object") return;
  const entry = raw as Record<string, unknown>;
  const fetchedAt = entry.fetchedAt;
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt > Date.now()
      || Date.now() - fetchedAt > RECOMMENDATIONS_TTL_MS) return;
  const data = load();
  const id = String(tmdbId);
  if ((data[kind][id]?.fetchedAt ?? 0) >= fetchedAt) return;
  if (kind === "recommendations" && Array.isArray(entry.items)) {
    data.recommendations[id] = { fetchedAt, items: sanitizeCandidates(entry.items) };
  } else if (kind === "similar" && Array.isArray(entry.recommendations) && Array.isArray(entry.similar)) {
    const collectionInfo = sanitizeCollectionInfo(entry.collectionInfo);
    data.similar[id] = {
      fetchedAt,
      recommendations: sanitizeCandidates(entry.recommendations),
      similar: sanitizeCandidates(entry.similar),
      ...(Array.isArray(entry.collection) ? { collection: sanitizeCandidates(entry.collection) } : {}),
      ...(collectionInfo !== undefined ? { collectionInfo } : {}),
      ...(Array.isArray(entry.related) ? { related: sanitizeCandidates(entry.related) } : {}),
    };
  } else return;
  persist();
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
  writeSharedTmdb("recommendations/" + tmdbId, data.recommendations[String(tmdbId)]);
  persist();
}

export function readCachedSimilar(
  tmdbId: number,
  opts?: { allowStale?: boolean },
): {
  recommendations: TmdbRecommendationCandidate[];
  similar: TmdbRecommendationCandidate[];
  collection: TmdbRecommendationCandidate[];
  collectionInfo?: CollectionInfo | null;
  related: TmdbRecommendationCandidate[];
  stale: boolean;
} | null {
  const entry = load().similar[String(tmdbId)];
  if (!entry) return null;
  // Entries from before plot and credit matching count as stale so they refetch once, but still serve offline.
  const stale = Date.now() - entry.fetchedAt > RECOMMENDATIONS_TTL_MS || !entry.collection || !entry.related;
  if (stale && !opts?.allowStale) return null;
  return {
    recommendations: entry.recommendations,
    similar: entry.similar,
    collection: entry.collection || [],
    ...(entry.collectionInfo !== undefined ? { collectionInfo: entry.collectionInfo } : {}),
    related: entry.related || [],
    stale,
  };
}

export function writeCachedSimilar(
  tmdbId: number,
  lists: {
    recommendations: TmdbRecommendationCandidate[];
    similar: TmdbRecommendationCandidate[];
    collection: TmdbRecommendationCandidate[];
    collectionInfo?: CollectionInfo | null;
    related: TmdbRecommendationCandidate[];
  },
): void {
  const data = load();
  const collectionInfo = sanitizeCollectionInfo(lists.collectionInfo);
  data.similar[String(tmdbId)] = {
    fetchedAt: Date.now(),
    recommendations: sanitizeCandidates(lists.recommendations),
    similar: sanitizeCandidates(lists.similar),
    collection: sanitizeCandidates(lists.collection),
    ...(collectionInfo !== undefined ? { collectionInfo } : {}),
    related: sanitizeCandidates(lists.related),
  };
  writeSharedTmdb("similar/" + tmdbId, data.similar[String(tmdbId)]);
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
