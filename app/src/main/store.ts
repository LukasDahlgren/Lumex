import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { isSharedPath, queueSync, queueSyncBatch, type QueuedEdit } from "./sync-events";
import { sameMediaClassification, sanitizeMediaClassification, type MediaClassification } from "../shared/episodes";
import { sanitizeSkipMarkers } from "./skip-markers";
import { usesOwnRemoteData } from "./cloud-remote-name";
import { loadFolders, removeFolderMovie, removeFolderMovies, renameFolderMovie } from "./folders";
import { loadWatchlistState } from "./watchlist-store";
import {
  LibraryCacheFile,
  LibraryRawItem,
  LocalLibraryFile,
  LocalLibraryItem,
  MediaMeta,
  MovieOverride,
  PosterCacheEntry,
  SkipMarkers,
  SpaceInfo,
} from "../shared/types";
import {
  REMOTE,
  VIDEO_EXTS,
  getLibraryCachePath,
  getLocalLibraryPath,
  getMetaCachePath,
  getOverridesPath,
  getPosterCachePath,
  utcNowIso,
} from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import * as dlnaSettings from "./store-dlna-settings";
import {
  type SharedStateFeatures,
  mergeOverrideMedia,
  mergeSharedMetaEntry,
  sanitizeSharedMeta,
  sanitizeSharedOverrides,
  sanitizeSharedPosters,
} from "./store-shared-state";

// Plain exports rather than re-exports, so tests can still stub them on this module.
export const getDlnaSettings = dlnaSettings.getDlnaSettings;
export const loadDlnaSettings = dlnaSettings.loadDlnaSettings;
export const updateDlnaSettings = dlnaSettings.updateDlnaSettings;

export {
  readJsonFile,
  writeJsonAtomic,
} from "./json-file";

let libraryCache: LibraryCacheFile = {
  version: 1,
  remote: REMOTE,
  syncedAt: null,
  seededFromMeta: false,
  space: null,
  files: [],
};

let localLibrary: LocalLibraryFile = {
  version: 1,
  files: [],
};

let metaCache: Record<string, MediaMeta> = {};
let posterCache: Record<string, PosterCacheEntry> = {};
let overrides: Record<string, MovieOverride> = {};

/** Upload and clean-swap working files. A clean backup can be the only copy of a movie mid-swap. */
const LUMEX_TEMP_FILE = /(?:^|\/)(?:\.lumex-ingest-[0-9a-f-]{36}\.partial|\.lumex-copy-[0-9a-f-]{36}\.stage\.mp4|\.lumex-clean-[0-9a-f-]{36}\.(?:stage\.mkv|backup))$/i;

/** Smaller copies that an older version kept next to a movie. They are not movies of their own. */
const OLD_MOVIE_COPY = /(?:^|\/)\.lumex-copy-(?:1080p|4k)-[^/]+\.mp4$/;

export function isLumexTempPath(relPath: string): boolean {
  return LUMEX_TEMP_FILE.test(relPath);
}

export function normalizeLibraryItem(item: unknown): LibraryRawItem | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const rawPath = String(rec.Path ?? rec.path ?? "").replace(/^\/+/, "");
  if (!rawPath || isLumexTempPath(rawPath) || OLD_MOVIE_COPY.test(rawPath)) return null;

  const fallbackName = rawPath.includes("/") ? rawPath.slice(rawPath.lastIndexOf("/") + 1) : rawPath;
  const name = String(rec.Name ?? rec.name ?? fallbackName);

  const rawSize = "Size" in rec ? rec.Size : rec.size ?? 0;
  const parsedSize = Number.parseInt(String(rawSize ?? 0), 10);
  const size = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0;

  const modTime = String(rec.ModTime ?? rec.modTime ?? "");
  const mimeType = String(rec.MimeType ?? rec.mimeType ?? "");

  return {
    ...(typeof rec.ID === "string" && rec.ID ? { ID: rec.ID } : {}),
    Path: rawPath,
    Name: name,
    Size: size,
    ModTime: modTime,
    MimeType: mimeType,
  };
}

/** Only the extension counts: a large `Movie.mkv.scr` must not be listed as a movie. */
export function isVideoItem(relPath: string): boolean {
  return VIDEO_EXTS.has(path.extname(relPath).toLowerCase());
}

function saveLibraryCache(): void {
  writeJsonAtomic(getLibraryCachePath(), libraryCache);
}

function saveLocalLibrary(): void {
  writeJsonAtomic(getLocalLibraryPath(), localLibrary);
}

function saveMetaCache(): void {
  writeJsonAtomic(getMetaCachePath(), metaCache);
}

function savePosterCache(): void {
  writeJsonAtomic(getPosterCachePath(), posterCache);
}

function saveOverrides(): void {
  writeJsonAtomic(getOverridesPath(), overrides);
}

function loadMetaCache(): void {
  const cachePath = getMetaCachePath();
  const parsed = readJsonFile<Record<string, MediaMeta>>(cachePath);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    metaCache = parsed;
    return;
  }
  metaCache = {};
}

function loadLibraryCache(): void {
  const cachePath = getLibraryCachePath();
  const raw = readJsonFile<Record<string, unknown>>(cachePath);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rawFiles = Array.isArray(raw.files) ? raw.files : [];
    const files: LibraryRawItem[] = [];
    for (const item of rawFiles) {
      const norm = normalizeLibraryItem(item);
      if (norm) files.push(norm);
    }
    const space =
      raw.space && typeof raw.space === "object" && !Array.isArray(raw.space)
        ? (raw.space as SpaceInfo)
        : null;
    libraryCache = {
      version: 1,
      remote: String(raw.remote || REMOTE),
      syncedAt: typeof raw.syncedAt === "string" ? raw.syncedAt : null,
      seededFromMeta: Boolean(raw.seededFromMeta),
      space,
      files,
    };
    return;
  }

  // Zero-read bootstrap: seed initial library cache from existing media-cache.json keys
  const seededByPath = new Map<string, LibraryRawItem>();
  // The details cache is shared, so for a newly picked remote it would bring back the old remote's library.
  for (const key of usesOwnRemoteData() ? [] : Object.keys(metaCache)) {
    const lastPipe = key.lastIndexOf("|");
    if (lastPipe <= 0) continue;
    const secondLastPipe = key.lastIndexOf("|", lastPipe - 1);
    if (secondLastPipe <= 0) continue;

    const relPath = key.slice(0, secondLastPipe);
    const sizeStr = key.slice(secondLastPipe + 1, lastPipe);
    const modTime = key.slice(lastPipe + 1);
    if (!relPath || relPath.startsWith("@local/")) continue;

    const parsedSize = Number.parseInt(sizeStr, 10);
    const size = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0;
    const prev = seededByPath.get(relPath);
    if (!prev || modTime > prev.ModTime) {
      const name = relPath.includes("/") ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath;
      seededByPath.set(relPath, {
        Path: relPath,
        Name: name,
        Size: size,
        ModTime: modTime,
        MimeType: "",
      });
    }
  }

  if (seededByPath.size > 0) {
    const sorted = Array.from(seededByPath.values()).sort((a, b) =>
      a.Path.toLowerCase().localeCompare(b.Path.toLowerCase())
    );
    libraryCache = {
      version: 1,
      remote: REMOTE,
      syncedAt: null,
      seededFromMeta: true,
      space: null,
      files: sorted,
    };
    saveLibraryCache();
  } else {
    libraryCache = {
      version: 1,
      remote: REMOTE,
      syncedAt: null,
      seededFromMeta: false,
      space: null,
      files: [],
    };
  }
}

function loadPosterCache(): void {
  const parsed = readJsonFile<Record<string, PosterCacheEntry>>(getPosterCachePath());
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    posterCache = parsed;
  } else {
    posterCache = {};
  }
}

function loadOverrides(): void {
  const parsed = readJsonFile<Record<string, MovieOverride>>(getOverridesPath());
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    overrides = parsed;
  } else {
    overrides = {};
  }
}

function canonicalDiskKey(localPath: string): string {
  const resolved = path.resolve(localPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function makeLocalVirtualPath(localPath: string): string {
  const resolved = path.resolve(localPath);
  const name = path.basename(resolved);
  const hash = crypto.createHash("sha1").update(canonicalDiskKey(resolved)).digest("hex").slice(0, 10);
  return `@local/${hash}/${name}`;
}

function inferVideoMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".mkv": "video/x-matroska",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".webm": "video/webm",
    ".ts": "video/mp2t",
    ".m2ts": "video/mp2t",
    ".wmv": "video/x-ms-wmv",
  };
  return map[ext] || "";
}

function loadLocalLibrary(): void {
  const raw = readJsonFile<Record<string, unknown>>(getLocalLibraryPath());
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    localLibrary = { version: 1, files: [] };
    return;
  }
  const rawFiles = Array.isArray(raw.files) ? raw.files : [];
  const files: LocalLibraryItem[] = [];
  const seen = new Set<string>();
  for (const item of rawFiles) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawLocal = typeof rec.localPath === "string" ? rec.localPath.trim() : "";
    if (!rawLocal) continue;
    const resolvedLocal = path.resolve(rawLocal);
    const key = canonicalDiskKey(resolvedLocal);
    if (seen.has(key)) continue;
    seen.add(key);

    const name = typeof rec.name === "string" && rec.name.trim()
      ? rec.name.trim()
      : path.basename(resolvedLocal);
    const virtualPath =
      typeof rec.path === "string" && rec.path.trim()
        ? rec.path.replace(/^\/+/, "")
        : makeLocalVirtualPath(resolvedLocal);
    const parsedSize = Number.parseInt(String(rec.size ?? 0), 10);
    const size = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0;
    const modTime = typeof rec.modTime === "string" ? rec.modTime : "";
    const mimeType = typeof rec.mimeType === "string" ? rec.mimeType : inferVideoMime(resolvedLocal);
    const addedAt = typeof rec.addedAt === "string" && rec.addedAt ? rec.addedAt : utcNowIso();

    files.push({
      path: virtualPath,
      localPath: resolvedLocal,
      name,
      size,
      modTime,
      mimeType,
      addedAt,
    });
  }
  localLibrary = { version: 1, files };
}

export function loadAllCaches(): void {
  loadFolders();
  loadWatchlistState();
  // Meta cache MUST load first so loadLibraryCache can seed from it when library-cache.json is missing
  loadMetaCache();
  loadLibraryCache();
  loadLocalLibrary();
  loadPosterCache();
  loadOverrides();
  loadDlnaSettings();
}

export function getLibrarySnapshot(): LibraryCacheFile {
  return {
    version: libraryCache.version,
    remote: libraryCache.remote || REMOTE,
    syncedAt: libraryCache.syncedAt,
    seededFromMeta: Boolean(libraryCache.seededFromMeta),
    space: libraryCache.space ? { ...libraryCache.space } : null,
    files: libraryCache.files.map((f) => ({ ...f })),
  };
}

export function getDriveLibraryEntry(relPath: string): LibraryRawItem | null {
  const item = libraryCache.files.find((file) => file.Path === relPath);
  return item ? { ...item } : null;
}

export function setLibrarySnapshot(
  files: LibraryRawItem[],
  space: SpaceInfo | null,
  syncedAt: string | null
): LibraryCacheFile {
  const nextPaths = new Set(files.map((item) => item.Path));
  const removed = libraryCache.files.filter((old) => !nextPaths.has(old.Path)).map((item) => item.Path);
  libraryCache = {
    version: 1,
    remote: REMOTE,
    syncedAt,
    seededFromMeta: false,
    space: space !== null ? space : libraryCache.space,
    files: files.map((f) => ({ ...f })),
  };
  queueSync("/api/library/reconcile", { ...libraryCache, removed });
  removeFolderMovies(removed);
  saveLibraryCache();
  return getLibrarySnapshot();
}

export function getCachedSpace(): SpaceInfo | null {
  return libraryCache.space ? { ...libraryCache.space } : null;
}

export function setCachedSpace(space: SpaceInfo | null): void {
  queueSync("/api/library/space", { space });
  libraryCache.space = space ? { ...space } : null;
  saveLibraryCache();
}

export interface UpsertLibraryItemOptions {
  size?: number | null;
  modTime?: string | null;
  mimeType?: string | null;
}

export function upsertLibraryItem(
  relPath: string,
  opts?: UpsertLibraryItemOptions
): LibraryRawItem {
  const cleanPath = relPath.replace(/^\/+/, "");
  const name = cleanPath.includes("/") ? cleanPath.slice(cleanPath.lastIndexOf("/") + 1) : cleanPath;

  const existing = libraryCache.files.find((f) => f.Path === cleanPath);
  const before = existing ? JSON.stringify(existing) : null;
  let updated: LibraryRawItem;

  if (existing) {
    existing.Name = name;
    if (opts?.size !== undefined && opts.size !== null) {
      existing.Size = Math.max(0, Math.trunc(opts.size));
    }
    if (opts?.modTime !== undefined && opts.modTime !== null) {
      existing.ModTime = String(opts.modTime);
    }
    if (opts?.mimeType !== undefined && opts.mimeType !== null) {
      existing.MimeType = String(opts.mimeType);
    }
    updated = { ...existing };
  } else {
    updated = {
      Path: cleanPath,
      Name: name,
      Size: Math.max(0, Math.trunc(opts?.size ?? 0)),
      ModTime: String(opts?.modTime || utcNowIso()),
      MimeType: String(opts?.mimeType || ""),
    };
    libraryCache.files.push(updated);
  }

  // Playing an unchanged file must not invalidate the shared catalogue.
  if (before === JSON.stringify(updated)) return { ...updated };
  queueSync("/api/library/upsert", { ...updated });
  saveLibraryCache();
  return { ...updated };
}

export function removeLibraryItem(relPath: string): boolean {
  const cleanPath = relPath.replace(/^\/+/, "");
  const before = libraryCache.files.length;
  libraryCache.files = libraryCache.files.filter((f) => f.Path !== cleanPath);
  const removed = libraryCache.files.length !== before;
  if (removed) {
    queueSync("/api/library/remove", { path: cleanPath });
    removeFolderMovie(cleanPath);
    saveLibraryCache();
  }
  return removed;
}

export function renameLibraryItem(oldPath: string, newPath: string): boolean {
  const cleanOld = oldPath.replace(/^\/+/, "");
  const cleanNew = newPath.replace(/^\/+/, "");
  const newName = cleanNew.includes("/") ? cleanNew.slice(cleanNew.lastIndexOf("/") + 1) : cleanNew;

  let changed = false;
  for (const item of libraryCache.files) {
    if (item.Path === cleanOld) {
      item.Path = cleanNew;
      item.Name = newName;
      changed = true;
      break;
    }
  }
  if (changed) {
    queueSync("/api/movies/rename", { oldPath: cleanOld, newPath: cleanNew });
    renameFolderMovie(cleanOld, cleanNew);
    saveLibraryCache();
  }
  return changed;
}

export function getMetaCache(): Record<string, MediaMeta> {
  return { ...metaCache };
}

export function lookupMetaCached(cacheKey: string, _relPath = "", _size = 0): MediaMeta | null {
  const exact = metaCache[cacheKey];
  if (!exact) return null;
  if (exact.sanitized && Object.keys(exact).length === 1) return null;
  if (exact.error) {
    // Retry only when the movie is requested again. Successful results never expire.
    const retryMs = exact.error === "cloud-unavailable" ? 60_000 : 60 * 60_000;
    if (!exact.probedAt || Date.now() - exact.probedAt >= retryMs) return null;
  }
  // Size alone cannot identify an unchanged file: replacements can have the same size.
  return exact;
}

export function setMetaEntry(cacheKey: string, meta: MediaMeta, persist = true, sync = true): void {
  const previous = metaCache[cacheKey];
  if (meta.sanitized && Object.keys(meta).length === 1 && previous && !previous.error) {
    meta = { ...previous, ...meta };
  } else if (previous?.sanitized && !meta.sanitized) {
    meta = { ...meta, sanitized: previous.sanitized };
  }
  const relPath = cacheKey.split("|").slice(0, -2).join("|");
  if (sync && isSharedPath(relPath) && !meta.error) queueSync("/api/meta", { path: relPath, cacheKey, meta });
  metaCache[cacheKey] = meta;
  if (persist) {
    saveMetaCache();
  }
}

export function migrateMetaCachePath(oldPath: string, newPath: string): void {
  const prefix = `${oldPath.replace(/^\/+/, "")}|`;
  const cleanNew = newPath.replace(/^\/+/, "");
  let changed = false;
  for (const key of Object.keys(metaCache)) {
    if (key.startsWith(prefix)) {
      const newKey = `${cleanNew}|${key.slice(prefix.length)}`;
      metaCache[newKey] = metaCache[key];
      delete metaCache[key];
      changed = true;
    }
  }
  if (changed) {
    saveMetaCache();
  }
}

export function removeMetaCachePath(relPath: string): void {
  const prefix = `${relPath.replace(/^\/+/, "")}|`;
  let changed = false;
  for (const key of Object.keys(metaCache)) {
    if (key.startsWith(prefix)) {
      delete metaCache[key];
      changed = true;
    }
  }
  if (changed) {
    saveMetaCache();
  }
}

export function getPosterCache(): Record<string, PosterCacheEntry> {
  return { ...posterCache };
}

export function getPosterEntry(key: string): PosterCacheEntry | undefined {
  return posterCache[key];
}

export function setPosterEntry(key: string, entry: PosterCacheEntry, persist = true): void {
  if (persist) queueSync("/api/posters", { posterKey: key, entry });
  posterCache[key] = entry;
  if (persist) {
    savePosterCache();
  }
}

export function getOverride(relPath: string): MovieOverride | null {
  const cleanPath = relPath.replace(/^\/+/, "");
  const ov = overrides[cleanPath];
  return ov ? { ...ov } : null;
}

type OverrideUpdater = (current: MovieOverride) => MovieOverride | null | undefined;

/** The result of an edit and the fields to sync, without changing anything yet. */
function planOverride(cleanPath: string, saved: MovieOverride | undefined, updater: OverrideUpdater) {
  const before: MovieOverride = { ...saved };
  const next = updater({ ...before });
  const patch: Record<string, unknown> = { path: cleanPath };
  for (const key of ["title", "year", "poster", "archived", "favorite"] as const) {
    if (before[key] !== next?.[key]) patch[key] = next?.[key] ?? (key === "archived" || key === "favorite" ? false : null);
  }
  if (next?.media !== undefined) {
    const media = sanitizeMediaClassification(next.media);
    if (media) next.media = media; else delete next.media;
  }
  if (!sameMediaClassification(before.media, next?.media)) patch.media = next?.media ?? null;
  if (JSON.stringify(before.markers ?? null) !== JSON.stringify(next?.markers ?? null)) patch.markers = next?.markers ?? null;
  return {
    next: next && typeof next === "object" && Object.keys(next).length > 0 ? { ...next } : undefined,
    patch: Object.keys(patch).length > 1 ? patch : undefined,
  };
}

export function updateOverride(relPath: string, updater: OverrideUpdater): MovieOverride | null {
  const cleanPath = relPath.replace(/^\/+/, "");
  const { next, patch } = planOverride(cleanPath, overrides[cleanPath], updater);
  if (patch) queueSync("/api/overrides", patch);
  if (next) overrides[cleanPath] = next;
  else delete overrides[cleanPath];
  saveOverrides();
  return overrides[cleanPath] ? { ...overrides[cleanPath] } : null;
}

export function renameOverridePath(oldPath: string, newPath: string): void {
  const cleanOld = oldPath.replace(/^\/+/, "");
  const cleanNew = newPath.replace(/^\/+/, "");
  if (cleanOld in overrides) {
    overrides[cleanNew] = overrides[cleanOld];
    delete overrides[cleanOld];
    saveOverrides();
  }
}

export function removeOverridePath(relPath: string): void {
  const cleanPath = relPath.replace(/^\/+/, "");
  if (cleanPath in overrides) {
    queueSync("/api/overrides", { path: cleanPath, override: null });
    delete overrides[cleanPath];
    saveOverrides();
  }
}

/** Cloud sections replace shared caches, preserving this device's local files. */
export function getSharedState(): Record<string, unknown> {
  return {
    library: getLibrarySnapshot(),
    overrides: Object.fromEntries(Object.entries(overrides).filter(([key]) => isSharedPath(key))),
    meta: Object.fromEntries(Object.entries(metaCache).filter(([key, meta]) => isSharedPath(key.split("|")[0]) && !meta.error)),
    posters: getPosterCache(),
  };
}

const sortObjectKeys = (_key: string, value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : value;

/** Returns whether any library, override, metadata, or poster data changed. */
export function applySharedState(state: Record<string, unknown>, features: SharedStateFeatures = {}): boolean {
  const remote = state.library as LibraryCacheFile;
  const hasLibrary = Boolean(remote && Array.isArray(remote.files));
  // Only domains present in this exchange are diffed: a progress-only update must not
  // serialize the whole library, metadata and poster caches.
  const touched = [hasLibrary, Boolean(state.overrides), Boolean(state.meta), Boolean(state.posters)];
  if (!touched.some(Boolean)) return false;
  // Overrides and posters are keyed maps the server may return in any order; a new order is not a change.
  const keyed = [false, true, false, true];
  const snapshot = (value: unknown, i: number) =>
    touched[i] ? JSON.stringify(value, keyed[i] ? sortObjectKeys : undefined) : "";
  const before = [libraryCache, overrides, metaCache, posterCache].map(snapshot);
  if (remote && Array.isArray(remote.files)) libraryCache = {
    ...remote, version: 1, remote: REMOTE,
    files: remote.files.map(normalizeLibraryItem).filter((item): item is LibraryRawItem => Boolean(item && isSharedPath(item.Path))),
  };
  if (state.overrides) {
    const mergedRemote = mergeOverrideMedia(sanitizeSharedOverrides(state.overrides), features, overrides);
    if (features.overrideMarkers === false) {
      for (const [key, local] of Object.entries(overrides)) {
        if (!isSharedPath(key) || !local.markers) continue;
        mergedRemote[key] = { ...mergedRemote[key], markers: local.markers };
      }
    }
    overrides = { ...Object.fromEntries(Object.entries(overrides).filter(([key]) => !isSharedPath(key))), ...mergedRemote };
  }
  if (state.meta) {
    const libraryKeys = new Set(libraryCache.files.map((item) => `${item.Path}|${item.Size}|${item.ModTime}`));
    const merged: Record<string, MediaMeta> = {};
    for (const [key, value] of Object.entries(metaCache)) {
      const relPath = key.split("|").slice(0, -2).join("|");
      // Preserve device-local cooldowns and a targeted result arriving during an older
      // snapshot request. A removed/replaced library file must not retain its result.
      if (!isSharedPath(relPath) || libraryKeys.has(key)) {
        merged[key] = value;
      }
    }
    for (const [key, remoteMeta] of Object.entries(sanitizeSharedMeta(state.meta))) {
      merged[key] = mergeSharedMetaEntry(merged[key], remoteMeta);
    }
    metaCache = merged;
  }
  if (state.posters) posterCache = sanitizeSharedPosters(state.posters);
  const after = [libraryCache, overrides, metaCache, posterCache];
  let changed = false;
  [saveLibraryCache, saveOverrides, saveMetaCache, savePosterCache].forEach((save, i) => {
    if (touched[i] && before[i] !== snapshot(after[i], i)) { save(); changed = true; }
  });
  return changed;
}

/** Sets (or with null clears) a file's manual movie/episode classification. */
export function setMediaClassifications(entries: { path: string; media: MediaClassification | null }[]): void {
  // Queue the whole edit before changing anything here, so it is applied in full or not at all.
  const staged = new Map<string, MovieOverride | undefined>();
  const edits: QueuedEdit[] = [];
  for (const { path: relPath, media } of entries) {
    const cleanPath = relPath.replace(/^\/+/, "");
    const clean = media === null ? null : sanitizeMediaClassification(media);
    if (media !== null && !clean) throw new Error("Invalid classification.");
    const saved = staged.has(cleanPath) ? staged.get(cleanPath) : overrides[cleanPath];
    const { next, patch } = planOverride(cleanPath, saved, (ov) => {
      if (clean) ov.media = clean;
      else delete ov.media;
      return ov;
    });
    staged.set(cleanPath, next);
    if (patch) edits.push({ endpoint: "/api/overrides", payload: patch });
  }
  queueSyncBatch(edits);
  for (const [cleanPath, next] of staged) {
    if (next) overrides[cleanPath] = next;
    else delete overrides[cleanPath];
  }
  saveOverrides();
}

/** Saves (or with null clears) the viewer's intro/credits markers for a movie; they sync with its override. */
export function setMovieMarkers(relPath: string, markers: SkipMarkers | null): MovieOverride | null {
  const clean = sanitizeSkipMarkers(markers);
  return updateOverride(relPath, (ov) => {
    const next = { ...ov };
    if (clean) next.markers = clean;
    else delete next.markers;
    return next;
  });
}

export function setMovieArchived(relPath: string, archived: boolean): MovieOverride | null {
  return updateOverride(relPath, (ov) => {
    if (archived) {
      ov.archived = true;
    } else {
      delete ov.archived;
    }
    return ov;
  });
}

export function setMovieFavorite(relPath: string, favorite: boolean): MovieOverride | null {
  return updateOverride(relPath, (ov) => {
    if (favorite) {
      ov.favorite = true;
    } else {
      delete ov.favorite;
    }
    return ov;
  });
}

export interface LocalLibraryItemWithStatus extends LocalLibraryItem {
  missingOnDisk: boolean;
}

export function getLocalLibraryEntry(virtualPath: string): LocalLibraryItem | null {
  const clean = virtualPath.replace(/^\/+/, "");
  const hit = localLibrary.files.find((f) => f.path === clean);
  return hit ? { ...hit } : null;
}

export function getLocalLibraryItemsWithStatus(): LocalLibraryItemWithStatus[] {
  let dirty = false;
  const out: LocalLibraryItemWithStatus[] = [];

  for (const item of localLibrary.files) {
    let missingOnDisk = false;
    try {
      const st = fs.statSync(item.localPath);
      if (st.isFile()) {
        const nextSize = Math.max(0, Math.trunc(st.size));
        const nextMod = st.mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
        if (item.size !== nextSize || item.modTime !== nextMod) {
          item.size = nextSize;
          item.modTime = nextMod;
          dirty = true;
        }
      } else {
        missingOnDisk = true;
      }
    } catch {
      missingOnDisk = true;
    }
    out.push({ ...item, missingOnDisk });
  }

  if (dirty) {
    saveLocalLibrary();
  }
  return out;
}

export interface LocalLibraryUpsert {
  item: LocalLibraryItem;
  created: boolean;
}

export function upsertLocalLibraryItem(diskPath: string): LocalLibraryUpsert | null {
  return upsertLocalLibraryItems([diskPath])[0] ?? null;
}

/** Adds or refreshes local files with one save for the whole batch. Paths that are not files are skipped. */
export function upsertLocalLibraryItems(diskPaths: string[]): LocalLibraryUpsert[] {
  const byKey = new Map<string, LocalLibraryItem>();
  for (const file of localLibrary.files) {
    const key = canonicalDiskKey(file.localPath);
    if (!byKey.has(key)) byKey.set(key, file);
  }
  const results: LocalLibraryUpsert[] = [];
  for (const diskPath of diskPaths) {
    const resolved = path.resolve(String(diskPath || "").trim());
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    const name = path.basename(resolved);
    const size = Math.max(0, Math.trunc(st.size));
    const modTime = st.mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
    const mimeType = inferVideoMime(resolved);
    const key = canonicalDiskKey(resolved);

    const existing = byKey.get(key);
    if (existing) {
      existing.localPath = resolved;
      existing.name = name;
      existing.size = size;
      existing.modTime = modTime;
      existing.mimeType = mimeType || existing.mimeType;
      results.push({ item: { ...existing }, created: false });
      continue;
    }

    const entry: LocalLibraryItem = {
      path: makeLocalVirtualPath(resolved),
      localPath: resolved,
      name,
      size,
      modTime,
      mimeType,
      addedAt: utcNowIso(),
    };
    localLibrary.files.push(entry);
    byKey.set(key, entry);
    results.push({ item: { ...entry }, created: true });
  }
  if (results.length > 0) saveLocalLibrary();
  return results;
}

export function removeLocalLibraryItem(virtualPath: string): boolean {
  const clean = virtualPath.replace(/^\/+/, "");
  const before = localLibrary.files.length;
  localLibrary.files = localLibrary.files.filter((f) => f.path !== clean);
  const removed = localLibrary.files.length !== before;
  if (removed) {
    removeFolderMovie(clean);
    saveLocalLibrary();
  }
  return removed;
}

export function renameLocalLibraryItem(
  oldVirtualPath: string,
  newDiskPath: string
): LocalLibraryItem | null {
  const cleanOld = oldVirtualPath.replace(/^\/+/, "");
  const existing = localLibrary.files.find((f) => f.path === cleanOld);
  if (!existing) return null;

  const resolved = path.resolve(newDiskPath);
  const newName = path.basename(resolved);
  const newVirtualPath = makeLocalVirtualPath(resolved);

  existing.path = newVirtualPath;
  existing.localPath = resolved;
  existing.name = newName;
  existing.mimeType = inferVideoMime(resolved) || existing.mimeType;
  try {
    const st = fs.statSync(resolved);
    if (st.isFile()) {
      existing.size = Math.max(0, Math.trunc(st.size));
      existing.modTime = st.mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
    }
  } catch {
    // Keep existing stat metadata if stat fails
  }

  renameFolderMovie(cleanOld, newVirtualPath);
  saveLocalLibrary();
  return { ...existing };
}

/** Check the raw sanitization marker for this exact Drive file version. */
export function isSanitizedDriveEntry(
  relPath: string,
  size: number,
  modTime: string,
): boolean {
  if (!relPath || relPath.startsWith("@local/")) return false;
  const marker = metaCache[`${relPath}|${size}|${modTime}`]?.sanitized;
  return typeof marker?.cleanedAt === "string";
}

/** Return Drive movie relative paths whose current MediaMeta is marked sanitized. */
export function getSanitizedDrivePaths(): string[] {
  const out: string[] = [];
  for (const item of libraryCache.files) {
    if (isSanitizedDriveEntry(item.Path, item.Size, item.ModTime)) {
      out.push(item.Path);
    }
  }
  return out;
}
