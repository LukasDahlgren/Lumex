/**
 * Connects the browser viewer server (web-share-viewer-server.ts) to the real library, Drive streams,
 * posters, TVs (DLNA) share restrictions, header safety checks and progress.
 */
import crypto from "node:crypto";
import { createViewer, type ViewerChannel } from "./web-share-viewer-server";
import { createPlaybackLimiters, mbpsToBytesPerSecond, PLAYBACK_CHUNK_BYTES, throttlePlayback } from "./web-share-playback-bandwidth";
import type { PerformanceLimits } from "../shared/performance-settings";
import { hostCacheFillMbps, sourceMbpsFor } from "./performance-defaults";
import { conversionSlots, currentPerformanceLimits, detectConversionHardware, onPerformanceLimitsChanged } from "./performance-limits";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { BrowserViewerActivity, BrowserViewerStream, CopyUrlRequest, DlnaSettings, LibraryFacets, MediaMeta, MovieProgress, TransferJob } from "../shared/types";
import type { WebShareHomeShelf, WebShareLibrary, WebShareMovie } from "../shared/web-share-protocol";
import { recordPlayback, savePlaybackProgress, getPreferences, getProgress, notifyCloudChange } from "./cloud-sync";
import { getResumePoint } from "./resume-position";
import { getDataDir } from "./config";
import { readMoviePlaybackSettings, saveMoviePlaybackSettings, type TrackChoice } from "./movie-playback-settings";
import { readCachedDescription } from "./description-cache";
import { diagnosticLog } from "./diagnostic-log";
import type { TrackMemory } from "./web-share-track-memory";
import { sanitizeMediaRelPath } from "./media-path";
import {
  cachedMovieFacets,
  episodeForPath,
  fetchMissingMetadata,
  makePosterKey,
  movieDescriptionKey,
  moviePosterIdentity,
  resolveDisplay,
  showPosterKey,
} from "./media";
import {
  cancelSpeculativeMoviePrefetch,
  noteMoviePlayed,
  isOnBattery,
  requestMoviePrefetch,
  scheduleContinueWatchingPrefetch,
} from "./playback-prefetch";
import { allowPlaybackPrefetch, ensureStreamServer, isPlaybackBackedOff, openPlaybackRangeStream } from "./rclone";
import { createSharedArtworkFiller } from "./web-share-artwork";
import { matchWatchlistWithLibrary, type OwnedMovieIdentity } from "./recommendations";
import { findSidecarSubtitles, MAX_SIDECAR_SUBTITLE_BYTES, SIDECAR_SUBTITLE_EXTS } from "./sidecar-subtitles";
import {
  getDlnaSettings,
  getLibrarySnapshot,
  getDriveLibraryEntry,
  getLocalLibraryEntry,
  getLocalLibraryItemsWithStatus,
  getOverride,
  getPosterEntry,
  getSanitizedDrivePaths,
  isSanitizedDriveEntry,
  isVideoItem,
  lookupMetaCached,
  readJsonFile,
  setMovieFavorite,
} from "./store";
import { fetchPublicHttpsBuffer } from "./url-pipe";
import { addToWatchlist, getWatchlistItems, removeFromWatchlist } from "./watchlist-store";
import { isLabEnabled } from "./labs";
import { enqueueCopyUrlJob, getMergedJobs, onJobsChanged } from "./jobs";
import { isValidFilename, sanitizeOptionalFolderId, sanitizeOptionalSubdir } from "./ipc/shared";
import { classifyForListing, WebShareHls, type WebShareSidecarSubtitle, type WebShareSource } from "./web-share-hls";
import {
  getWebShareArtCacheDir,
  isWebShareArtKind,
  openCachedArt,
  resetArtWarmAttempts,
  resolveRichMovieMeta,
  warmArtDiskCache,
} from "./web-share-tmdb";
import { normalizeCustomDomain } from "./web-share-http";
import type { WebShareViewerCatalog, WebShareViewerImage, WebShareViewerMediaSource } from "./web-share-viewer";
import { profileSourceBytes } from "./web-share-profile";
import { hasActivePlayers } from "./player";
import { sharingActivity } from "./sharing-activity";
import { openCachedRange } from "./web-share-host-cache";
import type { HostCacheMovie } from "./web-share-host-cache-fill";
import { activeHostCache, startHostCache } from "./web-share-host-cache-service";
import { HEADER_BYTES } from "./media-safety";
import { sharedDerived } from "./shared-cache";
import {
  ensureVerifiedHeader,
  readPlaybackPrefix,
  readPlaybackText,
  verifyLocalVideoHeader,
  verifyStreamVideoHeader,
} from "./web-share-host-media";
import {
  MAX_POSTER_BYTES,
  findCachedPosterFile,
  getWebSharePosterCacheDir,
  listCacheFiles,
  posterFileStem,
  readCachedPosterFile,
  sniffPosterImageType,
} from "./web-share-host-posters";

const PLAYABLE_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/x-m4v" };
/** Containers served as they are to another Lumex computer (/s/:token/file/). */
const ORIGINAL_TYPES: Record<string, string> = {
  ...PLAYABLE_TYPES,
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
};
const MAX_OVERVIEW_CHARS = 2000;
const POSTER_WARM_CONCURRENCY = 4;
const POSTER_WARM_MAX_PER_SESSION = 200;
const POSTER_WARM_TIMEOUT_MS = 6_000;

export interface SharedEntry {
  relPath: string;
  title: string;
  size: number;
  modTime?: string;
  localPath?: string;
}

export type ShareRestrictionSettings = Pick<
  DlnaSettings,
  "cleanedOnly" | "selectedOnly" | "selectedPaths"
>;

const MAX_MOVIE_ID_CACHE = 20_000;
const movieIdCache = new Map<string, string>();

export function movieIdFor(relPath: string): string {
  const cached = movieIdCache.get(relPath);
  if (cached !== undefined) return cached;
  if (movieIdCache.size >= MAX_MOVIE_ID_CACHE) movieIdCache.clear();
  const id = crypto.createHash("sha256").update(relPath).digest("base64url").slice(0, 22);
  movieIdCache.set(relPath, id);
  return id;
}

function parseReleaseYear(raw: string | number | null | undefined): number | undefined {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 1800 && raw < 3000 ? raw : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^\d{4}$/.test(trimmed)) return undefined;
  const year = Number(trimmed);
  return Number.isInteger(year) && year > 1800 && year < 3000 ? year : undefined;
}

/**
 * Apply the TVs (DLNA) share restrictions (`selectedOnly` + `selectedPaths`, `cleanedOnly`)
 * so Web Sharing exposes the exact same allowed movie set.
 */
export function applyShareRestrictions(
  entries: Iterable<SharedEntry>,
  settings: ShareRestrictionSettings,
  sanitizedDrivePaths: Iterable<string>,
): SharedEntry[] {
  let list = Array.from(entries);
  const selectedOnly = settings.selectedOnly === true;
  const cleanedOnly = settings.cleanedOnly === true;

  if (selectedOnly) {
    const allowedSelected = new Set<string>();
    for (const rawPath of Array.isArray(settings.selectedPaths) ? settings.selectedPaths : []) {
      const clean = sanitizeMediaRelPath(rawPath);
      if (clean) allowedSelected.add(clean);
    }
    list = list.filter((entry) => {
      const clean = sanitizeMediaRelPath(entry.relPath);
      return clean !== null && allowedSelected.has(clean);
    });
  }

  if (cleanedOnly) {
    const cleaned = new Set<string>();
    for (const drivePath of sanitizedDrivePaths) {
      const clean = sanitizeMediaRelPath(drivePath);
      if (clean) cleaned.add(clean);
    }
    list = list.filter((entry) => {
      if (entry.localPath) return false;
      const clean = sanitizeMediaRelPath(entry.relPath);
      return clean !== null && cleaned.has(clean);
    });
  }

  return list;
}

const SHARED_ENTRIES_CACHE_TTL_MS = 30_000;
const SHARED_ENTRIES_MISS_COOLDOWN_MS = 2_000;

let cachedSharedEntries: {
  at: number;
  dlnaKey: string;
  entries: Map<string, SharedEntry>;
} | null = null;

function dlnaRestrictionsKey(settings: ShareRestrictionSettings): string {
  const selected = settings.selectedOnly === true && Array.isArray(settings.selectedPaths)
    ? settings.selectedPaths.join("\0")
    : "";
  return `${settings.cleanedOnly === true ? 1 : 0}|${settings.selectedOnly === true ? 1 : 0}|${selected}`;
}

export function invalidateSharedEntriesCache(): void {
  cachedSharedEntries = null;
}

function isEntryStillAllowed(entry: SharedEntry, dlna: ShareRestrictionSettings): boolean {
  if (entry.localPath) {
    if (dlna.cleanedOnly === true) return false;
    const current = getLocalLibraryEntry(entry.relPath);
    return current !== null && current.localPath === entry.localPath;
  }
  if (getOverride(entry.relPath)?.archived) return false;
  if (dlna.cleanedOnly === true) {
    return sanitizeMediaRelPath(entry.relPath) !== null &&
      isSanitizedDriveEntry(entry.relPath, entry.size, entry.modTime ?? "");
  }
  return true;
}

/**
 * Cached view of currently shared movies, keyed by share-restriction settings with a short TTL.
 * Single-movie lookups via `sharedEntry()` additionally verify archive/local/sanitized state so
 * unsharing, archiving, and restriction edits take effect immediately.
 */
function sharedEntries(forceRefresh = false): Map<string, SharedEntry> {
  const dlna = getDlnaSettings();
  const dlnaKey = dlnaRestrictionsKey(dlna);
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedSharedEntries &&
    cachedSharedEntries.dlnaKey === dlnaKey &&
    now - cachedSharedEntries.at < SHARED_ENTRIES_CACHE_TTL_MS
  ) {
    return cachedSharedEntries.entries;
  }

  const candidates: SharedEntry[] = [];
  for (const file of getLibrarySnapshot().files) {
    if (!isVideoItem(file.Path) || getOverride(file.Path)?.archived) continue;
    candidates.push({ relPath: file.Path, title: file.Name, size: file.Size, modTime: file.ModTime || "" });
  }
  for (const item of getLocalLibraryItemsWithStatus()) {
    if (!isVideoItem(item.path)) continue;
    candidates.push({
      relPath: item.path,
      title: item.name,
      size: item.size,
      modTime: item.modTime || "",
      localPath: item.localPath,
    });
  }

  const sanitized = dlna.cleanedOnly ? getSanitizedDrivePaths() : [];
  const allowed = applyShareRestrictions(candidates, dlna, sanitized);

  const out = new Map<string, SharedEntry>();
  for (const entry of allowed) {
    out.set(movieIdFor(entry.relPath), entry);
  }
  cachedSharedEntries = { at: now, dlnaKey, entries: out };
  return out;
}

function sharedEntry(movieId: string): SharedEntry | undefined {
  const dlna = getDlnaSettings();
  const entries = sharedEntries();
  const hit = entries.get(movieId);
  if (hit) {
    if (isEntryStillAllowed(hit, dlna)) return hit;
    return sharedEntries(true).get(movieId);
  }
  if (cachedSharedEntries && Date.now() - cachedSharedEntries.at >= SHARED_ENTRIES_MISS_COOLDOWN_MS) {
    return sharedEntries(true).get(movieId);
  }
  return undefined;
}

function playableType(entry: SharedEntry): string | null {
  return PLAYABLE_TYPES[path.extname(entry.localPath || entry.relPath).toLowerCase()] ?? null;
}

// ---------- Poster disk cache (Lumex-owned directory, realpath containment, no per-request internet fetch) ----------

interface ResolvedMovieMetadata {
  title: string;
  year?: number;
  overview?: string;
  remotePosterUrl: string | null;
  /** Whether a TMDB description is saved on this computer. */
  described: boolean;
  /** Movies only (never a TV show id for an episode). */
  tmdbId?: number;
}

function resolveMovieMetadata(entry: SharedEntry): ResolvedMovieMetadata {
  const episode = episodeForPath(entry.relPath, entry.localPath);
  const display = resolveDisplay(entry.relPath, entry.title);
  const posterKey = episode ? showPosterKey(episode) : makePosterKey(display.title, display.year);
  const posterEntry = getPosterEntry(posterKey);
  const remotePosterUrl = (display.poster || posterEntry?.posterUrl || posterEntry?.url || "").trim() || null;

  let desc = null;
  if (episode) {
    desc = readCachedDescription(JSON.stringify(["tv", episode.showKey]));
  } else {
    const posterIdentity = moviePosterIdentity(remotePosterUrl);
    desc =
      readCachedDescription(movieDescriptionKey(display.title, display.year, posterIdentity)) ||
      (posterIdentity ? readCachedDescription(movieDescriptionKey(display.title, display.year, "")) : null);
  }

  const year = episode
    ? undefined
    : parseReleaseYear(display.year) ??
      parseReleaseYear(desc?.year) ??
      parseReleaseYear(posterEntry?.matchedYear) ??
      parseReleaseYear(posterEntry?.year);

  const rawOverview = typeof desc?.overview === "string" ? desc.overview.trim() : "";
  const overview = rawOverview ? rawOverview.slice(0, MAX_OVERVIEW_CHARS) : undefined;

  const tmdbId = !episode && Number.isSafeInteger(desc?.tmdbId) && (desc?.tmdbId as number) > 0 ? desc?.tmdbId : undefined;

  return {
    title: display.title || entry.title.replace(/\.[^.]+$/, ""),
    ...(year !== undefined ? { year } : {}),
    ...(overview ? { overview } : {}),
    remotePosterUrl,
    described: desc !== null,
    ...(tmdbId !== undefined ? { tmdbId } : {}),
  };
}

const attemptedPosterUrls = new Set<string>();

/**
 * Lumex's existing `poster-cache.json` stores remote HTTPS URLs rather than image bytes on disk.
 * Warm missing posters in the background when sharing starts or a movie is added (never per HTTP request)
 * into Lumex's own disk cache directory using the SSRF-hardened `fetchPublicHttpsBuffer`.
 */
function warmPosterDiskCache(entries: Iterable<SharedEntry>, cacheDir: string, alive: () => boolean): Promise<void> {
  const queue: string[] = [];
  for (const entry of entries) {
    if (queue.length >= POSTER_WARM_MAX_PER_SESSION) break;
    const { remotePosterUrl } = resolveMovieMetadata(entry);
    if (!remotePosterUrl || !/^https:\/\//i.test(remotePosterUrl)) continue;
    if (attemptedPosterUrls.has(remotePosterUrl)) continue;
    if (findCachedPosterFile(cacheDir, remotePosterUrl)) {
      attemptedPosterUrls.add(remotePosterUrl);
      continue;
    }
    attemptedPosterUrls.add(remotePosterUrl);
    queue.push(remotePosterUrl);
  }
  if (queue.length === 0) return Promise.resolve();

  return (async () => {
    try {
      await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    } catch {
      return;
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        if (!alive()) return;
        const url = queue[cursor++];
        try {
          const res = await fetchPublicHttpsBuffer(url, {
            maxBytes: MAX_POSTER_BYTES,
            timeoutMs: POSTER_WARM_TIMEOUT_MS,
            headers: { Accept: "image/jpeg,image/png,image/webp;q=0.9" },
          });
          if (!alive()) return;
          if (!res.ok || res.data.length === 0 || res.data.length > MAX_POSTER_BYTES) continue;
          const detected = sniffPosterImageType(res.data);
          if (!detected) continue;
          const target = path.join(cacheDir, `${posterFileStem(url)}.${detected.ext}`);
          const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
          try {
            await fs.promises.writeFile(tmp, res.data, { mode: 0o600 });
            await fs.promises.rename(tmp, target);
          } finally {
            await fs.promises.unlink(tmp).catch(() => undefined);
          }
        } catch {
          // Best-effort offline/network resilience; missing posters fall back cleanly in UI.
        }
      }
    };

    const workers = Array.from({ length: Math.min(POSTER_WARM_CONCURRENCY, queue.length) }, () => worker());
    await Promise.all(workers);
  })();
}

const fillSharedArtwork = createSharedArtworkFiller<SharedEntry>({
  isActive: isSharingActive,
  entries: () => Array.from(sharedEntries().values()),
  needsLookup(entry) {
    const { remotePosterUrl, described } = resolveMovieMetadata(entry);
    return !remotePosterUrl || !described;
  },
  lookup: (entry) => fetchMissingMetadata(entry.relPath, entry.title, entry.localPath),
  downloadArt: (entries) => warmArtDiskCache(entries, getWebShareArtCacheDir(), isSharingActive),
  downloadPosters: (entries) => warmPosterDiskCache(entries, getWebSharePosterCacheDir(), isSharingActive),
});

async function openPoster(movieId: string): Promise<WebShareViewerImage | null> {
  const entry = sharedEntry(movieId);
  if (!entry) return null;
  const { remotePosterUrl } = resolveMovieMetadata(entry);
  if (!remotePosterUrl) return null;
  const cacheDir = getWebSharePosterCacheDir();
  const fileName = findCachedPosterFile(cacheDir, remotePosterUrl);
  if (!fileName) return null;
  return readCachedPosterFile(cacheDir, fileName, MAX_POSTER_BYTES);
}

// ---------- Library ----------

function ownedIdentity(entry: SharedEntry, meta: ResolvedMovieMetadata): OwnedMovieIdentity {
  return {
    path: entry.relPath,
    tmdbId: meta.tmdbId ?? null,
    title: meta.title,
    year: meta.year !== undefined ? String(meta.year) : "",
  };
}

/** Watchlist items matched to shared movies (by TMDB id, path or title+year), in Watchlist order. */
function watchlistMatches(entries: Map<string, SharedEntry>): Array<{ itemId: string; movieId: string }> {
  const idByPath = new Map<string, string>();
  const identities: OwnedMovieIdentity[] = [];
  for (const [id, entry] of entries) {
    idByPath.set(entry.relPath, id);
    identities.push(ownedIdentity(entry, resolveMovieMetadata(entry)));
  }
  const out: Array<{ itemId: string; movieId: string }> = [];
  for (const view of matchWatchlistWithLibrary(getWatchlistItems(), identities)) {
    const movieId = view.matchedLibraryPath ? idByPath.get(view.matchedLibraryPath) : undefined;
    if (movieId) out.push({ itemId: view.id, movieId });
  }
  return out;
}

async function setFavorite(movieId: string, on: boolean): Promise<boolean> {
  const entry = sharedEntry(movieId);
  if (!entry) return false;
  // Same path as the desktop's lumex:setMovieFavorite: the override syncs to Railway.
  setMovieFavorite(entry.relPath, on);
  scheduleContinueWatchingPrefetch();
  notifyCloudChange({ reload: true });
  return true;
}

async function setWatchlist(movieId: string, on: boolean): Promise<boolean> {
  const entries = sharedEntries();
  const entry = sharedEntry(movieId);
  if (!entry) return false;
  if (on) {
    const meta = resolveMovieMetadata(entry);
    // The desktop's watchlist store syncs TMDB/Drive-keyed items to Railway.
    addToWatchlist({
      tmdbId: meta.tmdbId ?? null,
      libraryPath: entry.relPath,
      title: meta.title,
      year: meta.year !== undefined ? String(meta.year) : "",
      ...(meta.remotePosterUrl && /^https:\/\//i.test(meta.remotePosterUrl) ? { posterUrl: meta.remotePosterUrl } : {}),
    });
  } else {
    for (const match of watchlistMatches(entries)) {
      if (match.movieId === movieId) removeFromWatchlist(match.itemId);
    }
  }
  notifyCloudChange({ reload: false, watchlistChanged: true });
  return true;
}

function durationForEntry(entry: SharedEntry, progressDuration: number | null | undefined): number | undefined {
  if (typeof progressDuration === "number" && Number.isFinite(progressDuration) && progressDuration > 0) return progressDuration;
  const cachedMedia = lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`);
  return cachedMedia?.duration && cachedMedia.duration > 0 ? cachedMedia.duration : undefined;
}

function resumeSecForEntry(entry: SharedEntry, progress: ReturnType<typeof getProgress>, durationSec: number | undefined): number {
  if (!progress) return 0;
  return getResumePoint({ ...progress, ...(durationSec !== undefined ? { durationSec } : {}) });
}

/** The item fields home-shelves.js reads (a LibraryFilePayload subset); `path` carries the movie id. */
interface ShelfItem {
  path: string;
  name: string;
  kind: "movie";
  isVideo: true;
  favorite: boolean;
  modTime: string;
  _parsed: { title: string; year: string };
  meta: Pick<MediaMeta, "resolution" | "hdr"> & { duration?: number } | null;
  progress: MovieProgress | null;
  facets?: LibraryFacets;
}

interface HomeShelvesModule {
  buildHomeShelves(items: ShelfItem[], options: { now: number; settings?: unknown; exclude: string[] }): Array<{ id: string; title: string; items: ShelfItem[] }>;
}

let homeShelvesModule: HomeShelvesModule | null | undefined;

/** The desktop's shelf logic, shipped with the renderer (dist/renderer/home-shelves.js). */
function loadHomeShelves(): HomeShelvesModule | null {
  if (homeShelvesModule !== undefined) return homeShelvesModule;
  try {
    homeShelvesModule = require(path.join(__dirname, "..", "renderer", "home-shelves.js")) as HomeShelvesModule;
  } catch (err) {
    diagnosticLog("app", `[WebShare] Home shelves unavailable: ${(err as Error)?.message}`);
    homeShelvesModule = null;
  }
  return homeShelvesModule;
}

/**
 * The desktop Home's generated shelves over the shared movies only, in the owner's shelf order.
 * Like the desktop, they skip Continue Watching and Favorites (passed in `exclude`).
 */
function buildSharedHomeShelves(items: ShelfItem[], exclude: string[]): WebShareHomeShelf[] {
  const mod = loadHomeShelves();
  if (!mod || !items.length) return [];
  try {
    return mod.buildHomeShelves(items, { now: Date.now(), settings: getPreferences().homeShelves, exclude })
      .map((s) => ({ id: s.id, title: s.title, movieIds: s.items.map((m) => m.path) }));
  } catch (err) {
    diagnosticLog("app", `[WebShare] Home shelves failed: ${(err as Error)?.message}`);
    return [];
  }
}

function classifySharedEntry(movieId: string, entry: SharedEntry, cachedMedia: MediaMeta | null | undefined, hls: WebShareHls | null) {
  const fileName = entry.localPath ? path.basename(entry.localPath) : entry.title;
  return classifyForListing(hls, movieId, fileName, cachedMedia ?? undefined);
}

export function isSharedMoviePlayable(movieId: string, hls: WebShareHls | null): boolean {
  const candidate = sharedEntry(movieId);
  if (!candidate) return false;

  let entry: SharedEntry;
  if (candidate.localPath) {
    const current = getLocalLibraryEntry(candidate.relPath);
    if (!current || !isVideoItem(current.path)) return false;
    entry = { relPath: current.path, title: current.name, size: current.size, modTime: current.modTime, localPath: current.localPath };
  } else {
    const current = getDriveLibraryEntry(candidate.relPath);
    if (!current || getOverride(current.Path)?.archived || !isVideoItem(current.Path)) return false;
    entry = { relPath: current.Path, title: current.Name, size: current.Size, modTime: current.ModTime };
  }

  const settings = getDlnaSettings();
  const cachedMedia = lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`);
  const requiresSanitized = settings.cleanedOnly === true;
  const sanitizedPaths = requiresSanitized &&
    isSanitizedDriveEntry(entry.relPath, entry.size, entry.modTime ?? "")
    ? [entry.relPath] : [];
  return applyShareRestrictions([entry], settings, sanitizedPaths).length > 0 &&
    classifySharedEntry(movieId, entry, cachedMedia, hls).playable;
}

/** Browser viewers share the desktop account's synced progress, favorites, watchlist, and Home shelves. */
async function buildLibrary(hls: WebShareHls): Promise<WebShareLibrary> {
  const movies: WebShareMovie[] = [];
  const recent: Array<{ id: string; at: string }> = [];
  const cacheDir = getWebSharePosterCacheDir();
  const posterFiles = listCacheFiles(cacheDir);
  const artDir = getWebShareArtCacheDir();
  const artFiles = listCacheFiles(artDir);
  const entries = sharedEntries(true);
  const watchlist = [...new Set(watchlistMatches(entries).map((m) => m.movieId))];
  const onWatchlist = new Set(watchlist);
  const shelfItems: ShelfItem[] = [];
  const favorites: string[] = [];

  for (const [id, entry] of entries) {
    const progress = getProgress(entry.relPath);
    const meta = resolveMovieMetadata(entry);
    const hasPoster = meta.remotePosterUrl !== null && findCachedPosterFile(cacheDir, meta.remotePosterUrl, posterFiles) !== null;
    const cachedMedia = lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`);
    const cls = classifySharedEntry(id, entry, cachedMedia, hls);
    const durationSec = durationForEntry(entry, progress?.durationSec);
    const resumePoint = resumeSecForEntry(entry, progress, durationSec);
    const resume = resumePoint > 0 ? resumePoint : undefined;
    const { remoteArtUrls: _remoteArtUrls, ...richMeta } = resolveRichMovieMeta(entry, id, artDir, artFiles);
    const episode = episodeForPath(entry.relPath, entry.localPath);

    movies.push({
      id,
      title: meta.title,
      ...(meta.year !== undefined ? { year: meta.year } : {}),
      ...(hasPoster ? { posterUrl: `/api/poster/${id}` } : {}),
      ...(meta.overview ? { overview: meta.overview } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(resume !== undefined ? { resumeSec: resume } : {}),
      playable: cls.playable,
      ...(cls.playable && cls.delivery ? { delivery: cls.delivery } : {}),
      ...(!cls.playable && cls.unplayableReason ? { unplayableReason: cls.unplayableReason } : {}),
      ...(cls.badges?.length ? { badges: cls.badges } : {}),
      ...richMeta,
      ...(onWatchlist.has(id) ? { inWatchlist: true } : {}),
      ...(progress?.watched ? { watched: true } : {}),
      ...(episode
        ? {
          episode: {
            show: episode.show,
            showKey: episode.showYear ? `${episode.showKey}|${episode.showYear}` : episode.showKey,
            season: episode.season,
            episode: episode.episode,
            ...(episode.episodeTitle ? { title: episode.episodeTitle } : {}),
          },
        }
        : {}),
    });
    if (resume !== undefined) recent.push({ id, at: progress?.lastPlayedAt || "" });
    if (!episode) {
      const favorite = richMeta.favorite === true;
      if (favorite) favorites.push(id);
      const facets = cachedMovieFacets(entry.relPath, entry.title);
      shelfItems.push({
        path: id,
        name: meta.title,
        kind: "movie",
        isVideo: true,
        favorite,
        modTime: entry.modTime || "",
        _parsed: { title: meta.title, year: meta.year !== undefined ? String(meta.year) : "" },
        meta: cachedMedia || durationSec
          ? { resolution: cachedMedia?.resolution ?? null, hdr: cachedMedia?.hdr ?? null, ...(durationSec ? { duration: durationSec } : {}) }
          : null,
        progress: progress ?? null,
        ...(facets ? { facets } : {}),
      });
    }
  }
  movies.sort((a, b) => a.title.localeCompare(b.title));
  recent.sort((a, b) => b.at.localeCompare(a.at));
  const continueWatching = recent.slice(0, 20).map((r) => r.id);
  const homeShelves = buildSharedHomeShelves(shelfItems, [...continueWatching, ...favorites]);
  return { movies, continueWatching, watchlist, ...(homeShelves.length ? { homeShelves } : {}) };
}

async function openArt(movieId: string, kind: string): Promise<WebShareViewerImage | null> {
  if (!isWebShareArtKind(kind)) return null;
  const entry = sharedEntry(movieId);
  if (!entry) return null;
  return openCachedArt(movieId, kind, entry);
}

async function listSidecarSubtitles(movieId: string): Promise<WebShareSidecarSubtitle[]> {
  const entry = sharedEntry(movieId);
  if (!entry) return [];
  if (entry.localPath) {
    const dir = path.dirname(entry.localPath);
    const base = path.basename(entry.localPath);
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const files = dirents
      .filter((d) => d.isFile() && SIDECAR_SUBTITLE_EXTS.has(path.extname(d.name).toLowerCase()))
      .map((d) => ({ Path: d.name }));
    const matched = findSidecarSubtitles(base, files);
    return matched.map((sub, i) => ({
      id: `sc${i}`,
      label: sub.title,
      ...(sub.lang ? { language: sub.lang } : {}),
      ...(sub.forced ? { forced: true } : {}),
      readText: async () => {
        const full = path.join(dir, sub.relPath);
        const stat = await fs.promises.stat(full);
        if (!stat.isFile() || stat.size > MAX_SIDECAR_SUBTITLE_BYTES) {
          throw new Error("Subtitle unavailable");
        }
        return fs.promises.readFile(full, "utf8");
      },
    }));
  }

  const subFiles = getLibrarySnapshot().files.filter((f) => SIDECAR_SUBTITLE_EXTS.has(path.extname(f.Path).toLowerCase()));
  const matched = findSidecarSubtitles(entry.relPath, subFiles);
  return matched.map((sub, i) => ({
    id: `sc${i}`,
    label: sub.title,
    ...(sub.lang ? { language: sub.lang } : {}),
    ...(sub.forced ? { forced: true } : {}),
    readText: async () => {
      const serve = await ensureStreamServer("", 300);
      if (!serve.ok) throw new Error("Stream server unavailable");
      return readPlaybackText(sub.relPath, MAX_SIDECAR_SUBTITLE_BYTES);
    },
  }));
}

// ---------- Media streaming + header safety check ----------

function openMedia(movieId: string): Promise<WebShareViewerMediaSource | null> {
  return openSharedFile(movieId, playableType);
}

const originalType = (entry: SharedEntry) => ORIGINAL_TYPES[path.extname(entry.localPath || entry.relPath).toLowerCase()] ?? null;

function openOriginal(movieId: string): Promise<WebShareViewerMediaSource | null> {
  return openSharedFile(movieId, originalType);
}

async function openSharedFile(
  movieId: string,
  typeFor: (entry: SharedEntry) => string | null,
): Promise<WebShareViewerMediaSource | null> {
  const entry = sharedEntry(movieId);
  const contentType = entry && typeFor(entry);
  if (!entry || !contentType) return null;

  if (entry.localPath) {
    const stat = await fs.promises.stat(entry.localPath).catch(() => null);
    if (!stat?.isFile()) return null;
    const localPath = entry.localPath;
    const sizedEntry: SharedEntry = { ...entry, size: stat.size, modTime: String(stat.mtimeMs) };
    const safe = await ensureVerifiedHeader(movieId, sizedEntry, () =>
      verifyLocalVideoHeader(localPath, path.basename(localPath)),
    ).catch(() => false);
    if (!safe) return null;
    return { size: stat.size, contentType, local: true, createStream: (start, end) =>
      fs.createReadStream(localPath, { start, end, highWaterMark: PLAYBACK_CHUNK_BYTES }) };
  }

  if (!(entry.size > 0)) return null;
  const { relPath, size } = entry;
  if (!(await driveMovieReady(movieId, entry))) return null;

  return {
    size,
    contentType,
    createStream: (start, end, signal) => openThroughHostCache(entry, start, end, signal, (from, to, upstreamSignal) => {
      allowPlaybackPrefetch(relPath);
      return openPlaybackRangeStream(relPath, from, to, { size, signal: upstreamSignal });
    }),
  };
}

/** Starts the Drive backend and checks the movie's header. A cached header needs no wait for either. */
async function driveMovieReady(movieId: string, entry: SharedEntry): Promise<boolean> {
  const { relPath, size } = entry;
  const header = await cachedHeader(entry);
  // Empty path: keep the shared server alive without registering a long-lived token per request.
  const serving = ensureStreamServer("", 300);
  if (header) serving.catch(() => {});
  else {
    const serve = await serving;
    if (!serve.ok) throw new Error(serve.error || "Stream server unavailable");
  }
  return ensureVerifiedHeader(movieId, entry, () =>
    verifyStreamVideoHeader(async () => header ?? readPlaybackPrefix(relPath, size), path.posix.basename(relPath)),
  ).catch(() => false);
}

/** The movie's key in the host cache; undefined when the cache is off or cannot tell versions apart. */
function hostCacheVersion(entry: SharedEntry): string | undefined {
  return entry.modTime ? activeHostCache()?.versionOf(entry.relPath, entry.size, entry.modTime) : undefined;
}

/** Where the HLS pipeline keeps a Drive movie's inspection and init segments between runs: on disk, in the shared cache, or both. */
function derivedResults(entry: SharedEntry): Pick<WebShareSource, "derived"> {
  const cache = activeHostCache();
  const version = hostCacheVersion(entry);
  const shared = sharedDerived(entry);
  const disk = cache && version ? {
    read: (name: string) => cache.readDerived(version, name).catch(() => undefined),
    write: (name: string, data: Buffer) => { void cache.writeDerived(version, name, data).catch(() => {}); },
  } : undefined;
  if (!disk && !shared) return {};
  return {
    derived: {
      read: async (name) => disk?.read(name),
      ...(shared ? {
        readShared: async (name: string, signal?: AbortSignal) => {
          const data = await shared.read(name, signal);
          if (data) disk?.write(name, data);
          return data;
        },
      } : {}),
      write: (name, data) => {
        disk?.write(name, data);
        shared?.write(name, data);
      },
    },
  };
}

async function cachedHeader(entry: SharedEntry): Promise<Buffer | undefined> {
  const cache = activeHostCache();
  const version = hostCacheVersion(entry);
  if (!cache || !version) return undefined;
  const length = Math.min(HEADER_BYTES, entry.size);
  const parts: Buffer[] = [];
  for await (const chunk of cache.read(version, 0, length)) parts.push(chunk);
  const header = Buffer.concat(parts);
  return header.length === length ? header : undefined;
}

type DriveRangeOpener = (start: number, end: number | undefined, signal?: AbortSignal) => Readable | Promise<Readable>;

/** A Drive range that begins with whatever the host cache holds of it. `end` is inclusive. */
function openThroughHostCache(
  entry: SharedEntry, start: number, end: number | undefined, signal: AbortSignal | undefined, openDrive: DriveRangeOpener,
): Readable | Promise<Readable> {
  const cache = activeHostCache();
  const version = hostCacheVersion(entry);
  // driveMovieReady does not wait for the backend when the header was cached, so every Drive read does.
  const openWhenReady = async (from: number, to: number | undefined, upstreamSignal?: AbortSignal) => {
    const serve = await ensureStreamServer("", 300);
    if (!serve.ok) throw new Error(serve.error || "Stream server unavailable");
    upstreamSignal?.throwIfAborted();
    return openDrive(from, to, upstreamSignal);
  };
  const cached = cache && version
    ? openCachedRange(cache, version, start, end === undefined ? entry.size : end + 1,
      (from, to, upstreamSignal) => openWhenReady(from, end === undefined ? undefined : to - 1, upstreamSignal), signal)
    : null;
  return cached ?? openWhenReady(start, end, signal);
}

/**
 * Fill the host cache: favorites' openings first, then the newest movies. It runs with sharing off
 * too, because this computer's own player reads the cache and moves the resume points. Sharing
 * restrictions still apply, so nothing unshared is stored.
 */
export function startHostCacheFilling(): void {
  startHostCache({
    movies() {
      const cache = activeHostCache();
      if (!cache) return [];
      return [...sharedEntries().values()]
        .filter((entry) => !entry.localPath && entry.size > 0 && entry.modTime)
        .map((entry) => ({ entry, favorite: getOverride(entry.relPath)?.favorite === true }))
        .sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.entry.modTime!.localeCompare(a.entry.modTime!))
        .map(({ entry }): HostCacheMovie => ({
          version: cache.versionOf(entry.relPath, entry.size, entry.modTime!),
          name: path.posix.basename(entry.relPath),
          size: entry.size,
          // Browsers start on the whole second of the library's resume point.
          resumeSec: Math.floor(getResumePoint(getProgress(entry.relPath))),
          async open(start, end, signal) {
            const serve = await ensureStreamServer("", 300);
            if (!serve.ok) throw new Error("Stream server unavailable");
            return openPlaybackRangeStream(entry.relPath, start, end - 1, { size: entry.size, signal, readOnlyCache: true });
          },
        }));
    },
    fillMbps: () => hostCacheFillMbps(currentPerformanceLimits().sharingMbps),
    blocked: () => isOnBattery() || isPlaybackBackedOff() || hasActivePlayers()
      || sharingActivity.hasActiveStreams() || (viewer?.getActivity().streams.length ?? 0) > 0,
  });
}

/** `meter` wraps Drive reads only: bytes from the host cache use no source bandwidth. */
export async function openHlsSource(
  movieId: string, meter: (stream: Readable, signal?: AbortSignal) => Readable = (stream) => stream,
): Promise<WebShareSource | null> {
  const entry = sharedEntry(movieId);
  if (!entry) return null;

  if (entry.localPath) {
    const stat = await fs.promises.stat(entry.localPath).catch(() => null);
    if (!stat?.isFile()) return null;
    const localPath = entry.localPath;
    const name = path.basename(localPath);
    const sizedEntry: SharedEntry = { ...entry, size: stat.size, modTime: String(stat.mtimeMs) };
    const safe = await ensureVerifiedHeader(movieId, sizedEntry, () =>
      verifyLocalVideoHeader(localPath, name),
    ).catch(() => false);
    if (!safe) return null;
    return {
      size: stat.size,
      name,
      local: true,
      version: `${stat.size}|${stat.mtimeMs}`,
      // 1 MiB reads: fewer, larger chunks through the slicer and into FFmpeg's stdin.
      createStream: (start, end) => fs.createReadStream(localPath, { start, end, highWaterMark: 1024 * 1024 }),
    };
  }

  if (!(entry.size > 0)) return null;
  const { relPath, size } = entry;
  if (!(await driveMovieReady(movieId, entry))) return null;

  return {
    size,
    name: path.posix.basename(relPath),
    local: false,
    version: `${size}|${entry.modTime ?? ""}`,
    ...derivedResults(entry),
    createStream: (first, last, abort) => openThroughHostCache(entry, first, last, abort, async (start, end, signal) => {
      const bounded = end !== undefined && end < size - 1;
      const options = signal ? { size, signal } : { size };
      if (bounded) {
        return meter(await openPlaybackRangeStream(relPath, start, end, { ...options, readOnlyCache: true }), signal);
      }
      allowPlaybackPrefetch(relPath);
      return meter(await openPlaybackRangeStream(relPath, start, undefined, options), signal);
    }),
  };
}

// ---------- Browser viewer adapter ----------

/** Preload for another Lumex computer. The usual Drive allowance and playback checks apply. */
function prefetchViewerMovie(movieId: string, reason?: "page" | "hover"): void {
  const entry = sharedEntry(movieId);
  if (!entry || entry.localPath) return;
  if (reason) requestMoviePrefetch(entry.relPath, reason);
  else cancelSpeculativeMoviePrefetch(entry.relPath);
}

/** Queue a direct-URL transfer requested by another Lumex desktop app over Remote Host. */
function enqueueViewerCopyUrl(req: CopyUrlRequest): { ok: true; jobId: string } | { ok: false; error: string } {
  const url = typeof req.url === "string" ? req.url.trim() : "";
  if ((!url.startsWith("http://") && !url.startsWith("https://")) || url.includes("\0")) {
    return { ok: false, error: "URL must start with http:// or https://" };
  }
  const filename = typeof req.filename === "string" ? req.filename.trim() : "";
  if (filename && !isValidFilename(filename)) {
    return { ok: false, error: "Invalid filename" };
  }
  const dest = sanitizeOptionalSubdir(req.dest);
  if (dest === null) {
    return { ok: false, error: "Invalid destination folder" };
  }
  const cookie = typeof req.cookie === "string" ? req.cookie.trim() : "";
  // Drop an unknown folderId gracefully in case the sidebar folder hasn't synced yet.
  const folderId = sanitizeOptionalFolderId(req.folderId) ?? "";
  const jobId = enqueueCopyUrlJob({
    url,
    filename,
    dest,
    cookie,
    folderId,
  });
  return { ok: true, jobId };
}

export function createWebShareViewerCatalog(streaming: WebShareHls): WebShareViewerCatalog {
  return Object.freeze({
    library: () => buildLibrary(streaming),
    isShared: (movieId: string) => typeof movieId === "string" && sharedEntry(movieId) !== undefined,
    isMoviePlayable: (id: string) => isSharedMoviePlayable(id, streaming),
    openMedia,
    openOriginal,
    openPoster,
    openArt,
    streaming,
  });
}

interface ActiveBrowserViewer {
  openChannel(options: { key: string; port?: number }): Promise<ViewerChannel>;
  close(): void;
  getActivity(): BrowserViewerActivity;
  stopPlayback(playbackId: string): boolean;
}

/** Runs while either way in is open: the owner's domain (through the gateway) or the home network. */
let viewer: ActiveBrowserViewer | undefined;
let viewerChange = Promise.resolve();
interface ViewerSlot {
  open?: ViewerChannel;
  /** Bumped on every close so an open still in flight closes what it opened. */
  epoch: number;
}
const domainSlot: ViewerSlot = { epoch: 0 };
const homeSlot: ViewerSlot = { epoch: 0 };
/** An open in flight needs the viewer, although no slot is open yet. */
let openingSlot = false;

function viewerKeyFile(): string {
  return process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE || (process.platform === "win32"
    ? path.join(process.env.ProgramData || "C:\\ProgramData", "Lumex", "web-share", "shared-auth", "backend-service-key.txt") : "");
}

/** The gateway's key is on this computer, so the owner has set up their own domain here. */
export function isDomainSharingSetUp(): boolean {
  const keyFile = viewerKeyFile();
  return Boolean(keyFile) && fs.existsSync(keyFile);
}

/** True while browsers can watch through the owner's domain. The home network is separate (home-share.ts). */
export function isWebShareViewerEnabled(): boolean {
  return Boolean(domainSlot.open);
}

function configuredPublicViewerUrl(): string | undefined {
  const domain = getConfiguredCustomDomain();
  return domain ? `https://${domain}/` : undefined;
}

/** Read-only snapshot of live browser streams, throughput, and slot usage for the Sharing dashboard. */
export function getWebShareViewerActivity(): BrowserViewerActivity {
  const publicUrl = configuredPublicViewerUrl();
  if (!viewer) {
    const { browserStreams, browserConversions } = currentPerformanceLimits();
    return {
      enabled: false,
      ...(publicUrl ? { publicUrl } : {}),
      streams: [],
      limits: {
        maxStreams: browserStreams,
        maxTranscodes: browserConversions,
      },
      totals: {
        activeStreams: 0,
        activeTranscodes: 0,
        openRanges: 0,
        bitsPerSecond: 0,
        sourceBitsPerSecond: 0,
        bytesSent: 0,
        sourceBytes: 0,
        requests: 0,
        rejectedBusy: 0,
      },
    };
  }
  const snap = viewer.getActivity();
  return publicUrl && !snap.publicUrl ? { ...snap, publicUrl } : snap;
}

/** Stop one active browser stream by playbackId (aborts open responses and cancels its FFmpeg worker). */
export function stopWebShareViewerPlayback(playbackId: string): boolean {
  return viewer ? viewer.stopPlayback(playbackId) : false;
}

function closeSlot(slot: ViewerSlot): void {
  slot.epoch += 1;
  slot.open?.close();
  slot.open = undefined;
  closeIdleViewer();
}

function closeIdleViewer(): void {
  if (openingSlot || domainSlot.open || homeSlot.open) return;
  const idle = viewer;
  viewer = undefined;
  idle?.close();
  endSharingWatch();
}

/** Closes every way in, the viewer and its HLS workers immediately. Safe on synchronous quit paths. */
export function closeWebShareViewerNow(): void {
  closeSlot(homeSlot);
  closeSlot(domainSlot);
}

function openSlot(slot: ViewerSlot, options: () => Promise<{ key: string; port?: number }>): Promise<void> {
  const epoch = slot.epoch;
  const change = viewerChange.then(async () => {
    if (slot.open || epoch !== slot.epoch) return;
    const channelOptions = await options();
    if (epoch !== slot.epoch) return;
    openingSlot = true;
    try {
      viewer ??= startViewer();
      const channel = await viewer.openChannel(channelOptions);
      if (epoch !== slot.epoch) return channel.close();
      slot.open = channel;
      startHostCacheFilling();
      watchSharedLibrary();
    } finally {
      openingSlot = false;
      closeIdleViewer();
    }
  });
  viewerChange = change.catch(() => {});
  return change;
}

/** Session-only opt-in for the owner's domain. The gateway has its own lifecycle. */
export function setWebShareViewerEnabled(enabled: boolean): Promise<void> {
  if (!enabled) {
    closeSlot(domainSlot);
    return viewerChange;
  }
  return openSlot(domainSlot, async () => {
    const keyFile = viewerKeyFile();
    if (!keyFile) throw new Error("Configure the login gateway's service key first.");
    return { key: (await fs.promises.readFile(keyFile, "utf8")).replace(/^\uFEFF/, "").trim() };
  });
}

export interface HomeViewerChannel extends ViewerChannel {
  key: string;
}

/** The way in for the home network's own server: a free loopback port and a key that never leaves memory. */
export async function openHomeViewerChannel(): Promise<HomeViewerChannel> {
  closeSlot(homeSlot);
  const key = crypto.randomBytes(32).toString("base64url");
  await openSlot(homeSlot, async () => ({ key, port: 0 }));
  const channel = homeSlot.open;
  if (!channel) throw new Error("Browser streaming was turned off.");
  return {
    ...channel,
    key,
    close() { if (homeSlot.open === channel) closeSlot(homeSlot); },
  };
}

function startViewer(): ActiveBrowserViewer {
  void detectConversionHardware();
  const { sharingMbps, browserStreams } = currentPerformanceLimits();
  const limiters = createPlaybackLimiters({ aggregateMbps: sharingMbps, sourceMbps: sourceMbpsFor(sharingMbps) });
  // Only grows: with a lowered stream limit, streams that already play still need room to seek.
  let workers = browserStreams + 2;
  // Set once the listener exists: HLS input bytes count toward its Drive totals.
  let recordSourceBytes = (_n: number) => {};
  const hls = new WebShareHls({
    // One worker per stream plus two spare, so a track or quality switch can keep its old worker
    // while the new one starts. Everyone may watch the same movie, so the per-movie cap matches.
    // Probes and init segments get their own pool so another viewer browsing never evicts a stream.
    maxConcurrentWorkers: () => workers,
    maxWorkersPerMovie: () => workers,
    conversions: { slots: conversionSlots, countedBy: "admission" },
    maxShortWorkers: 2, listSidecarSubtitles,
    async openSource(id) {
      // Viewer reads use the same RAM read-ahead as desktop and TV playback: Web Share is for the
      // owner only, and a single sequential Drive read is too slow for high-bitrate 4K remuxes.
      // Read-ahead bytes bypass the source limiter and meters, which count only this stream.
      return openHlsSource(id, (stream, signal) => throttlePlayback(stream, {
        limiters: { source: limiters.source },
        signal,
        onSourceBytes: (n) => { recordSourceBytes(n); profileSourceBytes(n); },
      }));
    },
  });
  try {
    const listener = createViewer({
      limiters, pagesDir: path.join(__dirname, "..", "web-share"),
      maxStreams: browserStreams, conversions: conversionSlots,
      onViewerPlayed(id) {
        const entry = sharedEntry(id);
        if (entry) noteMoviePlayed(entry.relPath);
      },
      onViewerProgress(id, token, position, duration, status, stop) {
        const screenId = "browser-" + token;
        onProgress(id, position, duration, { screenId, sessionSeq: 0, status, final: stop || status !== "playing" });
      },
      onViewerEnd(id, token) { progressSessions.delete(`browser-${token}:0:${id}`); },
      catalog: createWebShareViewerCatalog(hls),
      setFavorite,
      setWatchlist,
      readTrackMemory,
      saveTrackMemory,
      prefetchMovie: prefetchViewerMovie,
      copyUrl: enqueueViewerCopyUrl,
      cancelClient: id => hls.cancelClient(id),
      handOffClient: (id, owner) => hls.handOffClient(id, owner),
    });
    recordSourceBytes = listener.recordSourceBytes;
    const follow = (next: PerformanceLimits) => {
      workers = Math.max(workers, next.browserStreams + 2);
      listener.setMaxStreams(next.browserStreams);
      limiters.egress?.setRate(mbpsToBytesPerSecond(next.sharingMbps));
      limiters.source?.setRate(mbpsToBytesPerSecond(sourceMbpsFor(next.sharingMbps)));
    };
    const stopFollowing = onPerformanceLimitsChanged(follow);
    follow(currentPerformanceLimits()); // A change made while the listener was starting.
    return {
      openChannel: (options) => listener.openChannel(options),
      close() { stopFollowing(); listener.close(); hls.close(); },
      stopPlayback: (playbackId: string) => listener.stopPlayback(playbackId),
      getActivity(): BrowserViewerActivity {
        const snap = listener.snapshot();
        const publicUrl = configuredPublicViewerUrl();
        const streams: BrowserViewerStream[] = snap.playbacks.map((p) => {
          const entry = sharedEntry(p.movieId);
          const relPath = entry?.relPath ?? resolveWebShareMovieRelPath(p.movieId);
          const meta = entry ? resolveMovieMetadata(entry) : undefined;
          const cachedMedia = entry ? lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`) : null;
          const hlsTelemetry = hls.getClientTelemetry(p.playbackId);
          const positionSec = p.positionSec ?? hlsTelemetry?.positionSec;
          const durationSec = p.durationSec ?? hlsTelemetry?.durationSec ?? (cachedMedia?.duration && cachedMedia.duration > 0 ? cachedMedia.duration : undefined);
          const videoCodec = p.videoCodec ?? (p.delivery !== "transcode" ? cachedMedia?.vcodec ?? undefined : undefined);
          const resolution = p.quality === "720p" || p.quality === "1080p"
            ? p.quality
            : (cachedMedia?.resolution ?? undefined);
          return {
            playbackId: p.playbackId,
            sessionId: p.sessionId,
            movieId: p.movieId,
            ...(relPath ? { relPath } : {}),
            ...(meta?.title ? { title: meta.title } : {}),
            ...(p.playerStarted ? {} : { preloading: true }),
            delivery: p.delivery,
            ...(p.quality ? { quality: p.quality } : {}),
            ...(videoCodec ? { videoCodec } : {}),
            ...(p.audioFormat ? { audioFormat: p.audioFormat } : {}),
            ...(resolution ? { resolution } : {}),
            startedAt: p.startedAt,
            lastActivityAt: p.lastActivityAt,
            openRanges: p.openRanges,
            requests: p.requests,
            bytesSent: p.deliveredBytes,
            sourceBytes: p.sourceBytes,
            bitsPerSecond: p.bitsPerSecond,
            ...(positionSec !== undefined ? { positionSec } : {}),
            ...(durationSec !== undefined ? { durationSec } : {}),
            ...(p.status ? { status: p.status } : {}),
            ...(hlsTelemetry ? { bufferedBytes: hlsTelemetry.bufferedBytes } : {}),
          };
        });
        return {
          enabled: true,
          ...(publicUrl ? { publicUrl } : {}),
          streams,
          limits: snap.limits,
          totals: {
            activeStreams: snap.stats.streams,
            activeTranscodes: snap.stats.transcodes,
            openRanges: snap.stats.openRanges,
            bitsPerSecond: snap.totals.bitsPerSecond,
            sourceBitsPerSecond: snap.totals.sourceBitsPerSecond,
            bytesSent: snap.totals.deliveredBytes,
            sourceBytes: snap.totals.sourceBytes,
            requests: snap.totals.requests,
            rejectedBusy: snap.stats.rejectedBusy,
          },
        };
      },
    };
  } catch (error) {
    hls.close();
    throw error;
  }
}

// ---------- Progress ----------

interface PlaybackProgressMeta {
  screenId: string;
  sessionSeq: number;
  status: "playing" | "paused" | "ended";
  /** True on pause or end, so the resume point is flushed to cloud sync immediately. */
  final: boolean;
}

const progressSessions = new Map<string, string>();

function onProgress(
  movieId: string,
  positionSec: number,
  durationSec: number | undefined,
  meta?: PlaybackProgressMeta,
): void {
  const entry = sharedEntry(movieId);
  if (!entry) return;
  const sessionKey = meta ? `${meta.screenId}:${meta.sessionSeq}:${movieId}` : movieId;
  let sessionId = progressSessions.get(sessionKey);
  if (!sessionId) {
    if (meta) {
      const prefix = `${meta.screenId}:`;
      for (const key of progressSessions.keys()) {
        if (key.startsWith(prefix)) progressSessions.delete(key);
      }
    }
    sessionId = recordPlayback(entry.relPath, resolveMovieMetadata(entry).title, positionSec);
    progressSessions.set(sessionKey, sessionId);
  }
  const ended = meta?.status === "ended";
  const final = Boolean(meta?.final);
  savePlaybackProgress(entry.relPath, sessionId, positionSec, durationSec ?? null, ended, final);
  if (ended) progressSessions.delete(sessionKey);
}

function readTrackMemory(movieId: string): TrackMemory | null {
  const entry = sharedEntry(movieId);
  if (!entry) return null;
  const saved = readMoviePlaybackSettings(entry.relPath);
  return saved.audio || saved.subtitle || saved.trackNames
    ? { audio: saved.audio, subtitle: saved.subtitle, names: saved.trackNames } : null;
}

function saveTrackMemory(movieId: string, patch: { audio?: TrackChoice; subtitle?: TrackChoice }): boolean {
  const entry = sharedEntry(movieId);
  if (!entry) return false;
  saveMoviePlaybackSettings(entry.relPath, patch);
  return true;
}

// ---------- Shared library watch ----------

let unsubJobsChanged: (() => void) | null = null;
const seenJobStatuses = new Map<string, TransferJob["status"]>();

/** True while browser streaming through the owner's domain runs. */
function isSharingActive(): boolean {
  return Boolean(viewer);
}

/** Fill in missing artwork now and whenever a transfer finishes, until sharing stops. */
function watchSharedLibrary(): void {
  void fillSharedArtwork();
  if (unsubJobsChanged) return;
  const unsubscribe = onJobsChanged(() => { void handleSharedJobsChanged(unsubscribe); });
  unsubJobsChanged = unsubscribe;
  // Seed already-finished jobs so only newly completed transfers emit a library refresh.
  void getMergedJobs().then((merged) => {
    if (unsubJobsChanged !== unsubscribe) return;
    for (const [id, job] of Object.entries(merged)) {
      seenJobStatuses.set(id, job.status);
    }
  }).catch(() => undefined);
}

function endSharingWatch(): void {
  if (isSharingActive()) return;
  unsubJobsChanged?.();
  unsubJobsChanged = null;
  seenJobStatuses.clear();
  attemptedPosterUrls.clear();
  resetArtWarmAttempts();
}

async function handleSharedJobsChanged(subscription: () => void): Promise<void> {
  if (unsubJobsChanged !== subscription) return;
  try {
    const merged = await getMergedJobs();
    if (unsubJobsChanged !== subscription) return;
    let completed = false;
    const currentIds = new Set<string>();
    for (const [id, job] of Object.entries(merged)) {
      currentIds.add(id);
      const prev = seenJobStatuses.get(id);
      if (job.status === "done" && prev !== "done") {
        completed = true;
      }
      seenJobStatuses.set(id, job.status);
    }
    for (const id of seenJobStatuses.keys()) {
      if (!currentIds.has(id)) seenJobStatuses.delete(id);
    }
    if (completed) {
      invalidateSharedEntriesCache();
      movieRelPaths.clear();
      void fillSharedArtwork();
    }
  } catch {
    // Best-effort job inspection.
  }
}

/** movieId -> library path for the Sharing dashboard; refilled from the library only on a miss. */
const movieRelPaths = new Map<string, string | null>();

export function resolveWebShareMovieRelPath(movieId: string): string | undefined {
  if (!movieRelPaths.has(movieId)) {
    for (const [id, entry] of sharedEntries()) movieRelPaths.set(id, entry.relPath);
    if (!movieRelPaths.has(movieId)) movieRelPaths.set(movieId, null);
  }
  return movieRelPaths.get(movieId) ?? undefined;
}

// ---------- Host settings ----------

/** Also holds `hostCacheGb` (web-share-host-cache-service.ts). */
interface WebShareHostSettings {
  /** Browser streaming hostname, only for showing its public link. */
  customDomain?: string;
  /** Cloudflare API token file (Zone DNS edit). When set, Lumex moves the web address with the access mode. */
  cloudflareTokenFile?: string;
}

function readHostSettings(): WebShareHostSettings | null {
  return readJsonFile<WebShareHostSettings>(path.join(getDataDir(), "web-share-settings.json"));
}

export function getConfiguredCustomDomain(): string | undefined {
  if (!isLabEnabled("publicGateway")) return undefined;
  const fromEnv = normalizeCustomDomain(process.env.LUMEX_WEB_SHARE_DOMAIN);
  if (fromEnv) return fromEnv;
  return normalizeCustomDomain(readHostSettings()?.customDomain);
}

export function getCloudflareTokenFile(): string | undefined {
  if (!isLabEnabled("publicGateway")) return undefined;
  const file = readHostSettings()?.cloudflareTokenFile;
  return typeof file === "string" && file.trim() ? file.trim() : undefined;
}
