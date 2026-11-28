import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  LibraryCacheFile,
  LibraryRawItem,
  MediaMeta,
  MovieOverride,
  PosterCacheEntry,
  SpaceInfo,
} from "../shared/types";
import {
  REMOTE,
  VIDEO_EXTS,
  getLibraryCachePath,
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

let metaCache: Record<string, MediaMeta> = {};
let posterCache: Record<string, PosterCacheEntry> = {};
let overrides: Record<string, MovieOverride> = {};

function writeJsonAtomic(filePath: string, data: unknown): void {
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

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, { encoding: "utf-8" });
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function normalizeLibraryItem(item: unknown): LibraryRawItem | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const rawPath = String(rec.Path ?? rec.path ?? "").replace(/^\/+/, "");
  if (!rawPath) return null;

  const fallbackName = rawPath.includes("/") ? rawPath.slice(rawPath.lastIndexOf("/") + 1) : rawPath;
  const name = String(rec.Name ?? rec.name ?? fallbackName);

  const rawSize = "Size" in rec ? rec.Size : rec.size ?? 0;
  const parsedSize = Number.parseInt(String(rawSize ?? 0), 10);
  const size = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0;

  const modTime = String(rec.ModTime ?? rec.modTime ?? "");
  const mimeType = String(rec.MimeType ?? rec.mimeType ?? "");

  return {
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

  // Migrate from legacy OS cache dir if present (matches gwatch.py)
  const legacyBase =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  const legacyPath = path.join(legacyBase, "gwatch", "media-cache.json");
  const legacyParsed = readJsonFile<Record<string, MediaMeta>>(legacyPath);
  if (legacyParsed && typeof legacyParsed === "object" && !Array.isArray(legacyParsed)) {
    metaCache = legacyParsed;
    saveMetaCache();
  } else {
    metaCache = {};
  }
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
    if (!relPath) continue;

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

export function loadAllCaches(): void {
  // Meta cache MUST load first so loadLibraryCache can seed from it when library-cache.json is missing
  loadMetaCache();
  loadLibraryCache();
  loadPosterCache();
  loadOverrides();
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
  libraryCache = {
    version: 1,
    remote: REMOTE,
    syncedAt,
    seededFromMeta: false,
    space: space !== null ? space : libraryCache.space,
    files: files.map((f) => ({ ...f })),
  };
  saveLibraryCache();
  return getLibrarySnapshot();
}

export function getCachedSpace(): SpaceInfo | null {
  return libraryCache.space ? { ...libraryCache.space } : null;
}

export function setCachedSpace(space: SpaceInfo | null): void {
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

  saveLibraryCache();
  return { ...updated };
}

export function removeLibraryItem(relPath: string): boolean {
  const cleanPath = relPath.replace(/^\/+/, "");
  const before = libraryCache.files.length;
  libraryCache.files = libraryCache.files.filter((f) => f.Path !== cleanPath);
  const removed = libraryCache.files.length !== before;
  if (removed) {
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
    saveLibraryCache();
  }
  return changed;
}

export function getMetaCache(): Record<string, MediaMeta> {
  return { ...metaCache };
}

export function lookupMetaCached(cacheKey: string, relPath: string, size: number): MediaMeta | null {
  const exact = metaCache[cacheKey];
  if (exact !== undefined) {
    return exact;
  }
  if (size > 0) {
    const prefix = `${relPath}|${size}|`;
    for (const [k, v] of Object.entries(metaCache)) {
      if (k.startsWith(prefix) && v && typeof v === "object" && !v.error) {
        return v;
      }
    }
  }
  return null;
}

export function setMetaEntry(cacheKey: string, meta: MediaMeta, persist = true): void {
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
  const next = updater(current);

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
    delete overrides[cleanPath];
    saveOverrides();
  }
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
