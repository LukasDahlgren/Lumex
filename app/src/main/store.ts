import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { isSharedPath, queueSync } from "./sync-events";
import { sameMediaClassification, sanitizeMediaClassification, type MediaClassification } from "../shared/episodes";
import { sanitizeSkipMarkers } from "./skip-markers";
import { loadFolders, removeFolderMovie, removeFolderMovies, renameFolderMovie } from "./folders";
import { loadWatchlistState } from "./watchlist-store";
import { normalizeMac } from "./lan-mac";
import {
  DlnaAllowedDevice,
  DlnaBlockedDevice,
  DlnaSettings,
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
  getDlnaSettingsPath,
  getLibraryCachePath,
  getLocalLibraryPath,
  getMetaCachePath,
  getOverridesPath,
  getPosterCachePath,
  utcNowIso,
} from "./config";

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

const DEFAULT_DLNA_SETTINGS: DlnaSettings = {
  name: "Lumex",
  requireApproval: true,
  cleanedOnly: false,
  deepCleanedOnly: false,
  selectedOnly: false,
  selectedPaths: [],
  idleTimeoutMinutes: 30,
  maxBitrateMbps: 0,
  startAtSeconds: 0,
  resumeFromProgress: false,
  burnImageSubtitles: true,
  allowedIps: [],
  blockedIps: [],
};

let dlnaSettings: DlnaSettings = {
  ...DEFAULT_DLNA_SETTINGS,
  allowedIps: [],
  blockedIps: [],
};
let dlnaSettingsLoaded = false;

export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const serialized = JSON.stringify(data, null, 2);
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf-8" });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error
    }
  }
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, { encoding: "utf-8" });
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Upload and clean-swap working files. A clean backup can be the only copy of a movie mid-swap. */
const LUMEX_TEMP_FILE = /(?:^|\/)(?:\.lumex-ingest-[0-9a-f-]{36}\.partial|\.lumex-clean-[0-9a-f-]{36}\.(?:stage\.mkv|backup))$/i;

export function isLumexTempPath(relPath: string): boolean {
  return LUMEX_TEMP_FILE.test(relPath);
}

export function normalizeLibraryItem(item: unknown): LibraryRawItem | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const rawPath = String(rec.Path ?? rec.path ?? "").replace(/^\/+/, "");
  if (!rawPath || isLumexTempPath(rawPath)) return null;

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

export function isVideoItem(relPath: string, size: number, mime: string): boolean {
  const ext = path.extname(relPath).toLowerCase();
  const mimeLower = (mime || "").toLowerCase();
  return (
    VIDEO_EXTS.has(ext) ||
    mimeLower.startsWith("video/") ||
    (size >= 50 * 1024 * 1024 && (mimeLower === "" || mimeLower === "application/octet-stream"))
  );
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
  for (const key of Object.keys(metaCache)) {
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

export function updateOverride(
  relPath: string,
  updater: (current: MovieOverride) => MovieOverride | null | undefined
): MovieOverride | null {
  const cleanPath = relPath.replace(/^\/+/, "");
  const current: MovieOverride = overrides[cleanPath] ? { ...overrides[cleanPath] } : {};
  const before = { ...current };
  const next = updater(current);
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
  if (Object.keys(patch).length > 1) queueSync("/api/overrides", patch);

  if (next && typeof next === "object" && Object.keys(next).length > 0) {
    overrides[cleanPath] = { ...next };
  } else {
    delete overrides[cleanPath];
  }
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

function sanitizeSharedOverrides(raw: unknown): Record<string, MovieOverride> {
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

function sanitizeSharedMeta(raw: unknown): Record<string, MediaMeta> {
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

function sanitizeSharedPosters(raw: unknown): Record<string, PosterCacheEntry> {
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

function mergeSharedMetaEntry(localMeta: MediaMeta | undefined, remoteMeta: MediaMeta): MediaMeta {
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
function mergeOverrideMedia(remote: Record<string, MovieOverride>, features: SharedStateFeatures): Record<string, MovieOverride> {
  const capable = features.overrideMedia === true;
  if (capable && overrideMediaUploaded()) return remote;
  const merged = { ...remote };
  for (const [key, local] of Object.entries(overrides)) {
    if (!isSharedPath(key) || !local.media || merged[key]?.media) continue;
    merged[key] = { ...merged[key], media: local.media };
    if (capable) queueSync("/api/overrides", { path: key, media: local.media });
  }
  if (capable) writeJsonAtomic(overrideMediaSyncPath(), { uploaded: true });
  else if (overrideMediaUploaded()) writeJsonAtomic(overrideMediaSyncPath(), { uploaded: false });
  return merged;
}

/** Returns whether any library, override, metadata, or poster data changed. */
export function applySharedState(state: Record<string, unknown>, features: SharedStateFeatures = {}): boolean {
  const remote = state.library as LibraryCacheFile;
  const hasLibrary = Boolean(remote && Array.isArray(remote.files));
  // Only domains present in this exchange are diffed: a progress-only update must not
  // serialize the whole library, metadata and poster caches.
  const touched = [hasLibrary, Boolean(state.overrides), Boolean(state.meta), Boolean(state.posters)];
  if (!touched.some(Boolean)) return false;
  const snapshot = (value: unknown, i: number) => touched[i] ? JSON.stringify(value) : "";
  const before = [libraryCache, overrides, metaCache, posterCache].map(snapshot);
  if (remote && Array.isArray(remote.files)) libraryCache = {
    ...remote, version: 1, remote: REMOTE,
    files: remote.files.map(normalizeLibraryItem).filter((item): item is LibraryRawItem => Boolean(item && isSharedPath(item.Path))),
  };
  if (state.overrides) {
    const mergedRemote = mergeOverrideMedia(sanitizeSharedOverrides(state.overrides), features);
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
export function setMediaClassification(relPath: string, media: MediaClassification | null): MovieOverride | null {
  const clean = media === null ? null : sanitizeMediaClassification(media);
  if (media !== null && !clean) throw new Error("Invalid classification.");
  return updateOverride(relPath, (ov) => {
    if (clean) ov.media = clean;
    else delete ov.media;
    return ov;
  });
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

export function upsertLocalLibraryItem(
  diskPath: string
): { item: LocalLibraryItem; created: boolean } | null {
  const resolved = path.resolve(String(diskPath || "").trim());
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const name = path.basename(resolved);
  const size = Math.max(0, Math.trunc(st.size));
  const modTime = st.mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
  const mimeType = inferVideoMime(resolved);
  const targetKey = canonicalDiskKey(resolved);

  const existing = localLibrary.files.find((f) => canonicalDiskKey(f.localPath) === targetKey);
  if (existing) {
    existing.localPath = resolved;
    existing.name = name;
    existing.size = size;
    existing.modTime = modTime;
    existing.mimeType = mimeType || existing.mimeType;
    saveLocalLibrary();
    return { item: { ...existing }, created: false };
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
  saveLocalLibrary();
  return { item: { ...entry }, created: true };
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

function isValidLanIpString(ip: unknown): ip is string {
  if (typeof ip !== "string") return false;
  const trimmed = ip.trim();
  const parts = trimmed.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

function sanitizeDlnaName(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_DLNA_SETTINGS.name;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(trimmed)) {
    return DEFAULT_DLNA_SETTINGS.name;
  }
  return trimmed;
}

function sanitizeIdleTimeoutMinutes(raw: unknown): number {
  const n = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return DEFAULT_DLNA_SETTINGS.idleTimeoutMinutes;
  if (n <= 0) return 0;
  return Math.max(5, Math.min(240, n));
}

function sanitizeDlnaMaxResolution(raw: unknown): 0 | 720 | 1080 {
  return raw === 720 || raw === 1080 ? raw : 0;
}

function sanitizeMaxBitrateMbps(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_DLNA_SETTINGS.maxBitrateMbps ?? 0;
  const n = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return DEFAULT_DLNA_SETTINGS.maxBitrateMbps ?? 0;
  if (n <= 0) return 0;
  return Math.max(8, Math.min(200, n));
}

function sanitizeStartAtSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(86_400, Math.round(n * 1000) / 1000);
}

function sanitizeSelectedPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.includes("\0")) continue;
    const segs = clean.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || s.startsWith("."))) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function sanitizeAllowedDevices(raw: unknown): DlnaAllowedDevice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DlnaAllowedDevice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isValidLanIpString(rec.ip)) continue;
    const ip = rec.ip.trim();
    if (seen.has(ip)) continue;
    seen.add(ip);
    const entry: DlnaAllowedDevice = {
      ip,
      addedAt: typeof rec.addedAt === "string" && rec.addedAt ? rec.addedAt : utcNowIso(),
    };
    const mac = normalizeMac(rec.mac);
    if (mac) entry.mac = mac;
    if (typeof rec.label === "string" && rec.label.trim()) {
      entry.label = rec.label.trim().slice(0, 64);
    }
    if (typeof rec.userAgent === "string" && rec.userAgent.trim()) {
      entry.userAgent = rec.userAgent.trim().slice(0, 200);
    }
    out.push(entry);
  }
  return out;
}

function sanitizeBlockedDevices(raw: unknown): DlnaBlockedDevice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DlnaBlockedDevice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isValidLanIpString(rec.ip)) continue;
    const ip = rec.ip.trim();
    if (seen.has(ip)) continue;
    seen.add(ip);
    const entry: DlnaBlockedDevice = {
      ip,
      blockedAt: typeof rec.blockedAt === "string" && rec.blockedAt ? rec.blockedAt : utcNowIso(),
    };
    const mac = normalizeMac(rec.mac);
    if (mac) entry.mac = mac;
    if (typeof rec.label === "string" && rec.label.trim()) {
      entry.label = rec.label.trim().slice(0, 64);
    }
    if (typeof rec.userAgent === "string" && rec.userAgent.trim()) {
      entry.userAgent = rec.userAgent.trim().slice(0, 200);
    }
    out.push(entry);
  }
  return out;
}

function saveDlnaSettings(): void {
  const filePath = getDlnaSettingsPath();
  writeJsonAtomic(filePath, dlnaSettings);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort permission hardening
    }
  }
}

export function loadDlnaSettings(): void {
  const raw = readJsonFile<Record<string, unknown>>(getDlnaSettingsPath());
  dlnaSettingsLoaded = true;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    dlnaSettings = {
      ...DEFAULT_DLNA_SETTINGS,
      allowedIps: [],
      blockedIps: [],
    };
    return;
  }
  dlnaSettings = {
    name: sanitizeDlnaName(raw.name),
    requireApproval: typeof raw.requireApproval === "boolean" ? raw.requireApproval : DEFAULT_DLNA_SETTINGS.requireApproval,
    cleanedOnly: typeof raw.cleanedOnly === "boolean" ? raw.cleanedOnly : DEFAULT_DLNA_SETTINGS.cleanedOnly,
    deepCleanedOnly: typeof raw.deepCleanedOnly === "boolean" ? raw.deepCleanedOnly : DEFAULT_DLNA_SETTINGS.deepCleanedOnly,
    selectedOnly: typeof raw.selectedOnly === "boolean" ? raw.selectedOnly : DEFAULT_DLNA_SETTINGS.selectedOnly,
    selectedPaths: sanitizeSelectedPaths(raw.selectedPaths),
    idleTimeoutMinutes: sanitizeIdleTimeoutMinutes(raw.idleTimeoutMinutes),
    maxBitrateMbps: sanitizeMaxBitrateMbps(raw.maxBitrateMbps),
    maxResolution: sanitizeDlnaMaxResolution(raw.maxResolution),
    startAtSeconds: sanitizeStartAtSeconds(raw.startAtSeconds),
    resumeFromProgress: typeof raw.resumeFromProgress === "boolean" ? raw.resumeFromProgress : DEFAULT_DLNA_SETTINGS.resumeFromProgress,
    burnImageSubtitles: typeof raw.burnImageSubtitles === "boolean" ? raw.burnImageSubtitles : DEFAULT_DLNA_SETTINGS.burnImageSubtitles,
    allowedIps: sanitizeAllowedDevices(raw.allowedIps),
    blockedIps: sanitizeBlockedDevices(raw.blockedIps),
  };
}

export function getDlnaSettings(): DlnaSettings {
  if (!dlnaSettingsLoaded) loadDlnaSettings();
  return {
    ...dlnaSettings,
    selectedPaths: [...(dlnaSettings.selectedPaths ?? [])],
    allowedIps: dlnaSettings.allowedIps.map((d) => ({ ...d })),
    blockedIps: dlnaSettings.blockedIps.map((d) => ({ ...d })),
  };
}

export function updateDlnaSettings(patch: Partial<DlnaSettings>): DlnaSettings {
  if (!dlnaSettingsLoaded) loadDlnaSettings();
  if (patch && typeof patch === "object") {
    if ("name" in patch && patch.name !== undefined) {
      dlnaSettings.name = sanitizeDlnaName(patch.name);
    }
    if ("requireApproval" in patch && typeof patch.requireApproval === "boolean") {
      dlnaSettings.requireApproval = patch.requireApproval;
    }
    if ("deepCleanedOnly" in patch && typeof patch.deepCleanedOnly === "boolean") {
      dlnaSettings.deepCleanedOnly = patch.deepCleanedOnly;
    }
    if ("cleanedOnly" in patch && typeof patch.cleanedOnly === "boolean") {
      dlnaSettings.cleanedOnly = patch.cleanedOnly;
    }
    if ("selectedOnly" in patch && typeof patch.selectedOnly === "boolean") {
      dlnaSettings.selectedOnly = patch.selectedOnly;
    }
    if ("selectedPaths" in patch && patch.selectedPaths !== undefined) {
      dlnaSettings.selectedPaths = sanitizeSelectedPaths(patch.selectedPaths);
    }
    if ("idleTimeoutMinutes" in patch && patch.idleTimeoutMinutes !== undefined) {
      dlnaSettings.idleTimeoutMinutes = sanitizeIdleTimeoutMinutes(patch.idleTimeoutMinutes);
    }
    if ("maxResolution" in patch && patch.maxResolution !== undefined) {
      dlnaSettings.maxResolution = sanitizeDlnaMaxResolution(patch.maxResolution);
    }
    if ("maxBitrateMbps" in patch && patch.maxBitrateMbps !== undefined) {
      dlnaSettings.maxBitrateMbps = sanitizeMaxBitrateMbps(patch.maxBitrateMbps);
    }
    if ("startAtSeconds" in patch && patch.startAtSeconds !== undefined) {
      dlnaSettings.startAtSeconds = sanitizeStartAtSeconds(patch.startAtSeconds);
    }
    if ("resumeFromProgress" in patch && typeof patch.resumeFromProgress === "boolean") {
      dlnaSettings.resumeFromProgress = patch.resumeFromProgress;
    }
    if ("burnImageSubtitles" in patch && typeof patch.burnImageSubtitles === "boolean") {
      dlnaSettings.burnImageSubtitles = patch.burnImageSubtitles;
    }
    if ("allowedIps" in patch && patch.allowedIps !== undefined) {
      dlnaSettings.allowedIps = sanitizeAllowedDevices(patch.allowedIps);
    }
    if ("blockedIps" in patch && patch.blockedIps !== undefined) {
      dlnaSettings.blockedIps = sanitizeBlockedDevices(patch.blockedIps);
    }
  }
  saveDlnaSettings();
  return getDlnaSettings();
}

/** Return Drive movie relative paths whose current MediaMeta is marked sanitized. */
export function getSanitizedDrivePaths(deepCleanedOnly = false): string[] {
  const out: string[] = [];
  for (const item of libraryCache.files) {
    if (!item.Path || item.Path.startsWith("@local/")) continue;
    const cacheKey = `${item.Path}|${item.Size}|${item.ModTime}`;
    const meta = metaCache[cacheKey];
    if (meta?.sanitized && typeof meta.sanitized.cleanedAt === "string" && (!deepCleanedOnly || meta.sanitized.mode === "reencode")) {
      out.push(item.Path);
    }
  }
  return out;
}
