// Sanitizing and merge rules for shared library state pulled from the sync server.
import * as path from "path";
import { isSharedPath, queueSync } from "./sync-events";
import { sanitizeMediaClassification } from "../shared/episodes";
import { sanitizeSkipMarkers } from "./skip-markers";
import { MediaMeta, MovieOverride, PosterCacheEntry } from "../shared/types";
import { getOverridesPath } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";

const FORBIDDEN_STATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeHttpPosterUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function sanitizeSharedOverrides(raw: unknown): Record<string, MovieOverride> {
  const out: Record<string, MovieOverride> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_STATE_KEYS.has(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const clean: MovieOverride = {};
    if (typeof item.title === "string") clean.title = item.title;
    if (typeof item.year === "string") clean.year = item.year;
    if (isSafeHttpPosterUrl(item.poster)) clean.poster = item.poster.trim();
    if (typeof item.archived === "boolean") clean.archived = item.archived;
    if (typeof item.favorite === "boolean") clean.favorite = item.favorite;
    const media = sanitizeMediaClassification(item.media);
    if (media) clean.media = media;
    const markers = sanitizeSkipMarkers(item.markers);
    if (markers) clean.markers = markers;
    if (Object.keys(clean).length > 0) out[key] = clean;
  }
  return out;
}

export function sanitizeSharedMeta(raw: unknown): Record<string, MediaMeta> {
  const out: Record<string, MediaMeta> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_STATE_KEYS.has(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const entry: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (!FORBIDDEN_STATE_KEYS.has(k)) entry[k] = v;
    }
    out[key] = entry as MediaMeta;
  }
  return out;
}

export function sanitizeSharedPosters(raw: unknown): Record<string, PosterCacheEntry> {
  const out: Record<string, PosterCacheEntry> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_STATE_KEYS.has(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const posterUrl = isSafeHttpPosterUrl(item.posterUrl) ? item.posterUrl.trim() : null;
    const url = isSafeHttpPosterUrl(item.url) ? item.url.trim() : undefined;
    const entry: PosterCacheEntry = { posterUrl };
    if (url) entry.url = url;
    if (typeof item.title === "string") entry.title = item.title;
    if (typeof item.year === "string") entry.year = item.year;
    if (typeof item.source === "string") entry.source = item.source;
    if (typeof item.ts === "number" && Number.isFinite(item.ts)) entry.ts = item.ts;
    out[key] = entry;
  }
  return out;
}

function isMediaMetaPopulated(meta: MediaMeta | undefined): meta is MediaMeta {
  return Boolean(meta && !meta.error && !(meta.sanitized && Object.keys(meta).length === 1));
}

export function mergeSharedMetaEntry(localMeta: MediaMeta | undefined, remoteMeta: MediaMeta): MediaMeta {
  if (!localMeta) return remoteMeta;
  // Never let a remote error or sanitized-only/older snapshot overwrite a valid local probe.
  if (remoteMeta.error && !localMeta.error) return localMeta;
  if (isMediaMetaPopulated(localMeta)) {
    const remoteIsSanitizedOnly = Boolean(remoteMeta.sanitized && Object.keys(remoteMeta).length === 1);
    if (remoteIsSanitizedOnly) {
      return { ...localMeta, sanitized: remoteMeta.sanitized };
    }
    if (!remoteMeta.error) {
      const localProbedAt = typeof localMeta.probedAt === "number" ? localMeta.probedAt : 0;
      const remoteProbedAt = typeof remoteMeta.probedAt === "number" ? remoteMeta.probedAt : 0;
      if (localProbedAt >= remoteProbedAt) {
        return remoteMeta.sanitized && !localMeta.sanitized
          ? { ...localMeta, sanitized: remoteMeta.sanitized }
          : localMeta;
      }
    }
  }
  return localMeta.sanitized && !remoteMeta.sanitized
    ? { ...remoteMeta, sanitized: localMeta.sanitized }
    : remoteMeta;
}

/** Server capabilities reported with a sync exchange. */
export interface SharedStateFeatures {
  /** The server stores and returns the override `media` classification. */
  overrideMedia?: boolean;
  /** False for a sync server that does not store skip markers yet; this device then keeps its own markers. */
  overrideMarkers?: boolean;
}

const overrideMediaSyncPath = () => path.join(path.dirname(getOverridesPath()), "override-media-sync.json");

function overrideMediaUploaded(): boolean {
  return readJsonFile<{ uploaded?: boolean }>(overrideMediaSyncPath())?.uploaded === true;
}

/**
 * Keeps classifications that the server could not have stored.
 * - Old server (no capability): every local `media` on a shared path is kept, since its
 *   snapshot never carries one and would otherwise erase them.
 * - First exchange with a capable server: local values the server has no value for are
 *   kept and uploaded once. After that, the server's snapshot is authoritative, so a value
 *   another device cleared stays cleared.
 */
export function mergeOverrideMedia(
  remote: Record<string, MovieOverride>,
  features: SharedStateFeatures,
  localOverrides: Record<string, MovieOverride>,
): Record<string, MovieOverride> {
  const capable = features.overrideMedia === true;
  if (capable && overrideMediaUploaded()) return remote;
  const merged = { ...remote };
  for (const [key, local] of Object.entries(localOverrides)) {
    if (!isSharedPath(key) || !local.media || merged[key]?.media) continue;
    merged[key] = { ...merged[key], media: local.media };
    if (capable) queueSync("/api/overrides", { path: key, media: local.media });
  }
  if (capable) writeJsonAtomic(overrideMediaSyncPath(), { uploaded: true });
  else if (overrideMediaUploaded()) writeJsonAtomic(overrideMediaSyncPath(), { uploaded: false });
  return merged;
}
