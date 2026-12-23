/**
 * Connects the Web Sharing server (web-share.ts) to the real library, Drive streams, posters,
 * TV Sharing share restrictions, header safety checks, progress, and mDNS (`lumex.local`).
 */
import crypto from "node:crypto";
import { listenViewer } from "./web-share-viewer-server";
import { createPlaybackLimiters, PLAYBACK_CHUNK_BYTES, throttlePlayback } from "./web-share-playback-bandwidth";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { BrowserViewerActivity, BrowserViewerStream, DlnaSettings, LibraryFacets, MediaMeta, MovieCopyKind, MovieProgress, TransferJob } from "../shared/types";
import { WEB_SHARE_BROWSER_DEFAULTS } from "../shared/web-share-browser";
import {
  PAIR_LINK_PARAM,
  type WebShareHomeShelf,
  type WebShareLibrary,
  type WebShareMovie,
  type WebShareMovieProgressUpdate,
  type WebShareState,
  type WebShareTransfer,
  type WebShareUploadUrlRequest,
} from "../shared/web-share-protocol";
import { qrSvgFor } from "./qr-code";
import { recordPlayback, savePlaybackProgress, getPreferences, getProgress, notifyCloudChange, type CloudChange } from "./cloud-sync";
import { getResumePoint } from "./resume-position";
import { getDataDir } from "./config";
import { getMovieCopies, MOVIE_COPY_LABELS } from "./movie-copies";
import { readMoviePlaybackSettings, saveMoviePlaybackSettings, type TrackChoice } from "./movie-playback-settings";
import { readCachedDescription } from "./description-cache";
import { diagnosticLog } from "./diagnostic-log";
import { sanitizeMediaRelPath } from "./media-path";
import {
  cachedMovieFacets,
  episodeForPath,
  makePosterKey,
  movieDescriptionKey,
  moviePosterIdentity,
  resolveDisplay,
  showPosterKey,
} from "./media";
import {
  cancelSpeculativeMoviePrefetch,
  cancelTvEpisodePrefetch,
  noteMoviePlayed,
  isOnBattery,
  requestMoviePrefetch,
  scheduleContinueWatchingPrefetch,
} from "./playback-prefetch";
import { allowPlaybackPrefetch, ensureStreamServer, isPlaybackBackedOff, openPlaybackRangeStream } from "./rclone";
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
  writeJsonAtomic,
} from "./store";
import { fetchPublicHttpsBuffer } from "./url-pipe";
import { addToWatchlist, getWatchlistItems, removeFromWatchlist } from "./watchlist-store";
import {
  broadcastWebShareLibraryChanged,
  broadcastWebShareProgress,
  configureWebShareTrust,
  getWebShareState,
  normalizeCustomDomain,
  notifyWebShareTransfersChanged,
  startWebShare,
  type WebShareMediaSource,
  type WebSharePoster,
  type WebShareProgressMeta,
} from "./web-share";
import { cancelJob, enqueueCopyUrlJob, getMergedJobs, onJobsChanged } from "./jobs";
import { classifyForListing, WebShareHls, type WebShareSidecarSubtitle, type WebShareSource } from "./web-share-hls";
import {
  getWebShareArtCacheDir,
  isWebShareArtKind,
  openCachedArt,
  resetArtWarmAttempts,
  resolveRichMovieMeta,
  warmArtDiskCache,
} from "./web-share-tmdb";
import { isRfc1918Ipv4, startWebShareMdns, type WebShareMdnsHandle } from "./web-share-mdns";
import { lanAddressFromUrls, syncCloudflareARecord } from "./web-share-dns";
import type { WebShareTrustData, WebShareTrustStore } from "./web-share-pairing";
import { WebShareViewerLists, type ViewerListsData } from "./web-share-viewer-lists";
import type { WebShareViewerCatalog, WebShareViewerDownload, WebShareViewerStreaming } from "./web-share-viewer";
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
  inFlightHeaderChecks,
  readPlaybackPrefix,
  readPlaybackText,
  verifiedHeaders,
  verifyLocalVideoHeader,
  verifyStreamVideoHeader,
} from "./web-share-host-media";
import {
  MAX_POSTER_BYTES,
  findCachedPosterFile,
  getWebSharePosterCacheDir,
  posterFileStem,
  readCachedPosterFile,
  sniffPosterImageType,
} from "./web-share-host-posters";

export {
  MAX_POSTER_BYTES,
  findCachedPosterFile,
  getWebSharePosterCacheDir,
  posterFileStem,
  readCachedPosterFile,
  sniffPosterImageType,
} from "./web-share-host-posters";

export {
  verifyLocalVideoHeader,
  verifyStreamVideoHeader,
} from "./web-share-host-media";

const PLAYABLE_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/x-m4v" };
/** Containers the TV app's native player opens as they are (served at /s/:token/file/). */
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
  "cleanedOnly" | "deepCleanedOnly" | "selectedOnly" | "selectedPaths"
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
 * Apply TV Sharing's share restrictions (`selectedOnly` + `selectedPaths`, `cleanedOnly`,
 * `deepCleanedOnly`) so Web Sharing exposes the exact same allowed movie set.
 */
export function applyShareRestrictions(
  entries: Iterable<SharedEntry>,
  settings: ShareRestrictionSettings,
  sanitizedDrivePaths: Iterable<string>,
): SharedEntry[] {
  let list = Array.from(entries);
  const selectedOnly = settings.selectedOnly === true;
  const deepCleanedOnly = settings.deepCleanedOnly === true;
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

  if (cleanedOnly || deepCleanedOnly) {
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
  return `${settings.cleanedOnly === true ? 1 : 0}|${settings.deepCleanedOnly === true ? 1 : 0}|${settings.selectedOnly === true ? 1 : 0}|${selected}`;
}

export function invalidateSharedEntriesCache(): void {
  cachedSharedEntries = null;
}

function isEntryStillAllowed(entry: SharedEntry, dlna: ShareRestrictionSettings): boolean {
  if (entry.localPath) {
    if (dlna.cleanedOnly === true || dlna.deepCleanedOnly === true) return false;
    const current = getLocalLibraryEntry(entry.relPath);
    return current !== null && current.localPath === entry.localPath;
  }
  if (getOverride(entry.relPath)?.archived) return false;
  if (dlna.cleanedOnly === true || dlna.deepCleanedOnly === true) {
    return sanitizeMediaRelPath(entry.relPath) !== null &&
      isSanitizedDriveEntry(entry.relPath, entry.size, entry.modTime ?? "", dlna.deepCleanedOnly === true);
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

  const sanitized = dlna.cleanedOnly || dlna.deepCleanedOnly
    ? getSanitizedDrivePaths(dlna.deepCleanedOnly === true)
    : [];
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
    ...(tmdbId !== undefined ? { tmdbId } : {}),
  };
}

const attemptedPosterUrls = new Set<string>();

/**
 * Lumex's existing `poster-cache.json` stores remote HTTPS URLs rather than image bytes on disk.
 * Warm missing posters once in the background when Web Sharing starts (never per HTTP request)
 * into Lumex's own disk cache directory using the SSRF-hardened `fetchPublicHttpsBuffer`.
 */
function warmPosterDiskCache(entries: Iterable<SharedEntry>, cacheDir: string, alive: () => boolean): void {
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
  if (queue.length === 0) return;

  void (async () => {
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

async function openPoster(movieId: string): Promise<WebSharePoster | null> {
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

function buildContinueWatchingIds(entries: Map<string, SharedEntry>): string[] {
  const recent: Array<{ id: string; at: string }> = [];
  for (const [id, entry] of entries) {
    const progress = getProgress(entry.relPath);
    if (!progress) continue;
    const durationSec = durationForEntry(entry, progress.durationSec);
    if (resumeSecForEntry(entry, progress, durationSec) > 0) {
      recent.push({ id, at: progress.lastPlayedAt || "" });
    }
  }
  recent.sort((a, b) => b.at.localeCompare(a.at));
  return recent.slice(0, 20).map((r) => r.id);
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

function classifySharedEntry(movieId: string, entry: SharedEntry, cachedMedia: MediaMeta | null | undefined, hls = activeHls) {
  const fileName = entry.localPath ? path.basename(entry.localPath) : entry.title;
  return classifyForListing(hls, movieId, fileName, cachedMedia ?? undefined);
}

export function isSharedMoviePlayable(movieId: string, hls = activeHls): boolean {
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
  const requiresSanitized = settings.cleanedOnly === true || settings.deepCleanedOnly === true;
  const sanitizedPaths = requiresSanitized &&
    isSanitizedDriveEntry(entry.relPath, entry.size, entry.modTime ?? "", settings.deepCleanedOnly === true)
    ? [entry.relPath] : [];
  return applyShareRestrictions([entry], settings, sanitizedPaths).length > 0 &&
    classifySharedEntry(movieId, entry, cachedMedia, hls).playable;
}

async function buildLibrary(hls = activeHls): Promise<WebShareLibrary> {
  const movies: WebShareMovie[] = [];
  const recent: Array<{ id: string; at: string }> = [];
  const cacheDir = getWebSharePosterCacheDir();
  const entries = sharedEntries(true);
  const watchlist = [...new Set(watchlistMatches(entries).map((m) => m.movieId))];
  const onWatchlist = new Set(watchlist);
  const shelfItems: ShelfItem[] = [];
  const favorites: string[] = [];

  for (const [id, entry] of entries) {
    const progress = getProgress(entry.relPath);
    const meta = resolveMovieMetadata(entry);
    const hasPoster = meta.remotePosterUrl !== null && findCachedPosterFile(cacheDir, meta.remotePosterUrl) !== null;
    const cachedMedia = lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`);
    const cls = classifySharedEntry(id, entry, cachedMedia, hls);
    const durationSec = durationForEntry(entry, progress?.durationSec);
    const resumePoint = resumeSecForEntry(entry, progress, durationSec);
    const resume = resumePoint > 0 ? resumePoint : undefined;
    const { remoteArtUrls: _remoteArtUrls, ...richMeta } = resolveRichMovieMeta(entry, id);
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

/**
 * Browser viewers (`history = true`) share the desktop account's synced progress, favorites,
 * watchlist, and Home shelves. Remote-only controllers (`history = false`) receive metadata only.
 */
async function buildViewerCatalog(hls: WebShareHls | null, history = false): Promise<WebShareLibrary> {
  if (history) return buildLibrary(hls);
  const movies: WebShareMovie[] = [];
  const cacheDir = getWebSharePosterCacheDir();
  const entries = sharedEntries(true);
  for (const [id, entry] of entries) {
    const meta = resolveMovieMetadata(entry);
    const hasPoster = meta.remotePosterUrl !== null && findCachedPosterFile(cacheDir, meta.remotePosterUrl) !== null;
    const cachedMedia = lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`);
    const cls = classifySharedEntry(id, entry, cachedMedia, hls);
    const progress = history ? getProgress(entry.relPath) : null;
    const durationSec = durationForEntry(entry, progress?.durationSec);
    const resumeSec = resumeSecForEntry(entry, progress, durationSec);
    const { remoteArtUrls: _remoteArtUrls, favorite: _ownerFavorite, ...richMeta } = resolveRichMovieMeta(entry, id);
    const episode = episodeForPath(entry.relPath, entry.localPath);
    movies.push({
      id,
      ...(resumeSec ? { resumeSec } : {}),
      ...(progress?.watched ? { watched: true } : {}),
      title: meta.title,
      ...(meta.year !== undefined ? { year: meta.year } : {}),
      ...(hasPoster ? { posterUrl: `/api/poster/${id}` } : {}),
      ...(meta.overview ? { overview: meta.overview } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      playable: cls.playable,
      ...(cls.playable && cls.delivery ? { delivery: cls.delivery } : {}),
      ...(!cls.playable && cls.unplayableReason ? { unplayableReason: cls.unplayableReason } : {}),
      ...(cls.badges?.length ? { badges: cls.badges } : {}),
      ...richMeta,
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
  }
  movies.sort((a, b) => a.title.localeCompare(b.title));
  return { movies, continueWatching: history ? buildContinueWatchingIds(entries) : [] };
}

async function openArt(movieId: string, kind: string): Promise<WebSharePoster | null> {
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

function openMedia(movieId: string): Promise<WebShareMediaSource | null> {
  return openSharedFile(movieId, playableType);
}

async function openOriginal(movieId: string): Promise<WebShareMediaSource | null> {
  // Over the TV Sharing cap, the TV must take the capped HLS stream; a 404 makes its player fall back to it.
  if (activeHls && await activeHls.overQualityCap(movieId).catch(() => false)) return null;
  return openSharedFile(movieId, originalType);
}

const originalType = (entry: SharedEntry) => ORIGINAL_TYPES[path.extname(entry.localPath || entry.relPath).toLowerCase()] ?? null;

function openViewerOriginal(movieId: string): Promise<WebShareMediaSource | null> {
  return openSharedFile(movieId, originalType);
}

async function openSharedFile(
  movieId: string,
  typeFor: (entry: SharedEntry) => string | null,
): Promise<WebShareMediaSource | null> {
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
          // Browsers and the TV app start on the whole second of the library's resume point.
          resumeSec: Math.floor(getResumePoint(getProgress(entry.relPath))),
          async open(start, end, signal) {
            const serve = await ensureStreamServer("", 300);
            if (!serve.ok) throw new Error("Stream server unavailable");
            return openPlaybackRangeStream(entry.relPath, start, end - 1, { size: entry.size, signal, readOnlyCache: true });
          },
        }));
    },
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

/** Read-only HLS and subtitles over the running sharing session's media pipeline. */
const viewerStreaming: WebShareViewerStreaming = Object.freeze({
  async movieInfo(movieId, call) {
    const hls = activeHls;
    if (!hls || !sharedEntry(movieId)) return null;
    const info = await hls.movieInfo(movieId, { signal: call?.signal, client: call?.client });
    const subtitlePosition = readSubtitlePosition(movieId);
    return info && subtitlePosition !== undefined ? { ...info, subtitlePosition } : info;
  },
  async hls(movieId, subPath, query, call) {
    const hls = activeHls;
    return hls && sharedEntry(movieId)
      ? hls.hls(movieId, subPath, query, { signal: call?.signal, client: call?.client, ...(call?.owner ? { owner: call.owner } : {}) })
      : null;
  },
  async subtitle(movieId, trackId, call) {
    const hls = activeHls;
    return hls && sharedEntry(movieId)
      ? hls.subtitle(movieId, trackId, {
        signal: call?.signal,
        client: call?.client,
        ...(call?.subtitleFormat ? { subtitleFormat: call.subtitleFormat } : {}),
        ...(call?.subtitlePage !== undefined ? { subtitlePage: call.subtitlePage } : {}),
      })
      : null;
  },
} satisfies WebShareViewerStreaming);

/**
 * The only host surface a browser viewer may reach: shared-title lookup, read-only media and
 * streaming. No progress writes, track memory, prefetch, owner lists, Drive mutation, job or
 * transfer callback is reachable from it. Viewer lists live in createWebShareViewerLists().
 */
/** Finished smaller copies of a shared movie. Files on this computer have none. */
function cloudCopies(movieId: string) {
  const entry = sharedEntry(movieId);
  return entry && !entry.localPath ? getMovieCopies(entry.relPath) : [];
}

async function openCopy(movieId: string, kind: MovieCopyKind): Promise<WebShareViewerDownload | null> {
  const relPath = sharedEntry(movieId)?.relPath;
  const copy = cloudCopies(movieId).find((entry) => entry.kind === kind);
  if (!relPath || !copy) return null;
  const { size } = copy;
  return {
    size,
    contentType: "video/mp4",
    filename: `${path.posix.parse(relPath).name} (${MOVIE_COPY_LABELS[kind]}).mp4`,
    version: `${kind}|${size}|${copy.modTime}`,
    async createStream(start, end, signal) {
      const serve = await ensureStreamServer("", 300);
      if (!serve.ok) throw new Error(serve.error || "Stream server unavailable");
      return openPlaybackRangeStream(copy.path, start, end, { size, signal, readOnlyCache: true });
    },
  };
}

export function createWebShareViewerCatalog(streaming: WebShareViewerStreaming = viewerStreaming): WebShareViewerCatalog {
  return Object.freeze({
    library: () => buildViewerCatalog(streaming instanceof WebShareHls ? streaming : null, true),
    isShared: (movieId: string) => typeof movieId === "string" && sharedEntry(movieId) !== undefined,
    isMoviePlayable: (id: string) => isSharedMoviePlayable(id, streaming instanceof WebShareHls ? streaming : null),
    openMedia,
    openOriginal: openViewerOriginal,
    openPoster,
    openArt,
    copies: (movieId: string) => cloudCopies(movieId).map(({ kind, size }) => ({ kind, size })),
    openCopy,
    streaming,
  });
}

/** Viewer Favorites and Watchlist file. Separate from the owner's synced lists and the trust store. */
export function getWebShareViewerListsPath(): string {
  return path.join(getDataDir(), "web-share-viewer-lists.json");
}

/** Atomic owner-only write that reports failure, so a viewer never sees an unsaved change as saved. */
function writeViewerListsFile(file: string, data: ViewerListsData): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

/** Persistent viewer lists backed by their own JSON file under the data directory. */
export function createWebShareViewerLists(): WebShareViewerLists {
  const file = getWebShareViewerListsPath();
  return new WebShareViewerLists({
    store: {
      load: () => readJsonFile<unknown>(file),
      save: (data: ViewerListsData) => writeViewerListsFile(file, data),
    },
  });
}

interface ActiveBrowserViewer {
  close(): void;
  getActivity(): BrowserViewerActivity;
  stopPlayback(playbackId: string): boolean;
}

let viewer: ActiveBrowserViewer | undefined;
let viewerChange = Promise.resolve();
/** Bumped on every disable so an enable still in flight closes what it opened. */
let viewerEpoch = 0;

function viewerKeyFile(): string {
  return process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE || (process.platform === "win32"
    ? path.join(process.env.ProgramData || "C:\\ProgramData", "Lumex", "web-share", "shared-auth", "backend-service-key.txt") : "");
}

export function isWebShareViewerEnabled(): boolean {
  return !!viewer;
}

function configuredPublicViewerUrl(): string | undefined {
  const domain = getConfiguredCustomDomain();
  return domain ? `https://${domain}/` : undefined;
}

/** Read-only snapshot of live Browser access streams, throughput, and slot usage for the Sharing dashboard. */
export function getWebShareViewerActivity(): BrowserViewerActivity {
  const publicUrl = configuredPublicViewerUrl();
  if (!viewer) {
    return {
      enabled: false,
      ...(publicUrl ? { publicUrl } : {}),
      streams: [],
      limits: {
        maxStreams: WEB_SHARE_BROWSER_DEFAULTS.maxStreams,
        maxTranscodes: WEB_SHARE_BROWSER_DEFAULTS.maxTranscodes,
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

/** Closes the browser viewer and its HLS workers immediately. Safe on synchronous quit paths. */
export function closeWebShareViewerNow(): void {
  viewerEpoch += 1;
  const active = viewer;
  viewer = undefined;
  active?.close();
}

// Session-only opt-in. The gateway and native pairing service have independent lifecycles.
export function setWebShareViewerEnabled(enabled: boolean): Promise<void> {
  if (!enabled) {
    closeWebShareViewerNow();
    return viewerChange;
  }
  const epoch = viewerEpoch;
  const change = viewerChange.then(async () => {
    if (viewer || epoch !== viewerEpoch) return;
    const keyFile = viewerKeyFile();
    if (!keyFile) throw new Error("Configure the local Web Share gateway service key first.");
    const key = (await fs.promises.readFile(keyFile, "utf8")).replace(/^\uFEFF/, "").trim();
    const limiters = createPlaybackLimiters({ sourceMbps: WEB_SHARE_BROWSER_DEFAULTS.sourceMbps });
    // Set once the listener exists: HLS input bytes count toward its Drive totals.
    let recordSourceBytes = (_n: number) => {};
    const hls = new WebShareHls({
      // One worker per stream plus two spare, so a track or quality switch can keep its old worker
      // while the new one starts. Everyone may watch the same movie, so the per-movie cap matches.
      // Probes and init segments get their own pool so another viewer browsing never evicts a stream.
      maxConcurrentWorkers: WEB_SHARE_BROWSER_DEFAULTS.maxStreams + 2,
      maxWorkersPerMovie: WEB_SHARE_BROWSER_DEFAULTS.maxStreams + 2,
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
      const listener = await listenViewer({
        key, limiters, pagesDir: path.join(__dirname, "..", "web-share"),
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
        cancelClient: id => hls.cancelClient(id),
        handOffClient: (id, owner) => hls.handOffClient(id, owner),
      });
      recordSourceBytes = listener.recordSourceBytes;
      const instance: ActiveBrowserViewer = {
        close() { listener.close(); hls.close(); },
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
      if (epoch !== viewerEpoch) {
        instance.close();
        return;
      }
      viewer = instance;
      startHostCacheFilling();
      // Browser access can run without Start Sharing, so warm artwork for this lifecycle too.
      const alive = () => viewer === instance;
      const entries = Array.from(sharedEntries().values());
      warmPosterDiskCache(entries, getWebSharePosterCacheDir(), alive);
      void warmArtDiskCache(entries, getWebShareArtCacheDir(), alive);
    } catch (error) {
      hls.close();
      throw error;
    }
  });
  viewerChange = change.catch(() => {});
  return change;
}

// ---------- Progress ----------

const progressSessions = new Map<string, string>();

function onProgress(
  movieId: string,
  positionSec: number,
  durationSec: number | undefined,
  meta?: WebShareProgressMeta,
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

/**
 * Push live resume-position updates to connected Web Sharing players (such as the Tizen TV app)
 * whenever watch progress changes on this desktop or arrives from another device via cloud sync.
 */
export function notifyWebShareCloudChange(change: CloudChange): void {
  if (!change?.progress || !getWebShareState().running) return;
  const relPaths = Object.keys(change.progress);
  if (!relPaths.length) return;
  const entries = sharedEntries();
  const byRelPath = new Map<string, { id: string; entry: SharedEntry }>();
  for (const [id, entry] of entries) byRelPath.set(entry.relPath, { id, entry });
  const updates: WebShareMovieProgressUpdate[] = [];
  for (const relPath of relPaths) {
    const match = byRelPath.get(relPath);
    if (!match) continue;
    const progress = change.progress[relPath];
    const durationSec = durationForEntry(match.entry, progress?.durationSec);
    const resumeSec = resumeSecForEntry(match.entry, progress ?? null, durationSec);
    updates.push({
      movieId: match.id,
      resumeSec,
      ...(durationSec !== undefined ? { durationSec } : {}),
      watched: Boolean(progress?.watched),
    });
  }
  if (!updates.length) return;
  broadcastWebShareProgress({
    updates,
    continueWatching: buildContinueWatchingIds(entries),
  });
}

function readTrackMemory(movieId: string): { audio?: TrackChoice; subtitle?: TrackChoice } | null {
  const entry = sharedEntry(movieId);
  if (!entry) return null;
  const saved = readMoviePlaybackSettings(entry.relPath);
  return saved.audio || saved.subtitle ? { audio: saved.audio, subtitle: saved.subtitle } : null;
}

function readSubtitlePosition(movieId: string): number | undefined {
  const entry = sharedEntry(movieId);
  return entry ? readMoviePlaybackSettings(entry.relPath).subPos : undefined;
}

function saveTrackMemory(movieId: string, patch: { audio?: TrackChoice; subtitle?: TrackChoice }): boolean {
  const entry = sharedEntry(movieId);
  if (!entry) return false;
  saveMoviePlaybackSettings(entry.relPath, patch);
  return true;
}

// ---------- mDNS URL decoration & lifecycle ----------

/** Extract the bound LAN IPv4 address and port from a running `WebShareState`. */
export function extractBoundEndpoint(state: WebShareState): { address: string; port: number } | null {
  if (!state.running) return null;
  for (const rawUrl of state.urls) {
    try {
      const parsed = new URL(rawUrl);
      const address = parsed.hostname;
      if (!isRfc1918Ipv4(address)) continue;
      const port = state.port ?? (parsed.port ? Number(parsed.port) : 80);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { address, port };
      }
    } catch {
      // Skip malformed URLs.
    }
  }
  return null;
}

/** Prepend `http://<hostName>:<port>/` in front of the IP URL when sharing is running and mDNS is active. */
export function withMdnsUrl(state: WebShareState, hostName: string | null | undefined): WebShareState {
  if (!state.running || !hostName) return withPairingLink(state);
  const port = state.port ?? extractBoundEndpoint(state)?.port;
  if (!port) return withPairingLink(state);
  const mdnsUrl = port === 80 ? `http://${hostName}/` : `http://${hostName}:${port}/`;
  return withPairingLink({
    ...state,
    urls: [mdnsUrl, ...state.urls.filter((u) => u !== mdnsUrl)],
  });
}

/**
 * Add the one-scan pairing link and its QR drawing for the desktop pairing card. The link uses the
 * first (friendliest) address, normally `lumex.local`, so the phone's saved bookmark keeps working
 * when the host's IP changes. The code rides in the URL fragment, which browsers never send to the host.
 */
export function withPairingLink(state: WebShareState): WebShareState {
  const { pairingLink: _link, pairingQr: _qr, ...rest } = state;
  if (!state.running || !state.pairingCode || !state.urls[0]) return rest;
  let base: URL;
  try {
    base = new URL(state.urls[0]);
  } catch {
    return rest;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return rest;
  base.hash = `${PAIR_LINK_PARAM}=${encodeURIComponent(state.pairingCode)}`;
  const link = base.toString();
  try {
    return { ...rest, pairingLink: link, pairingQr: qrSvgFor(link) };
  } catch {
    return { ...rest, pairingLink: link };
  }
}

let activeMdns: WebShareMdnsHandle | null = null;
let activeHls: WebShareHls | null = null;
let unsubJobsChanged: (() => void) | null = null;
const seenJobStatuses = new Map<string, TransferJob["status"]>();
let hostGeneration = 0;

const VIDEO_EXT_RE = /\.(?:mkv|mp4|m4v|webm|mov|avi|wmv|ts|m2ts)$/i;
const ACTIVE_JOB_STATUSES = new Set<TransferJob["status"]>(["queued", "running", "paused"]);

function sanitizeHostTransferLog(job: TransferJob): string | undefined {
  if (job.kind === "download" && job.status === "done") return "Download complete";
  const raw = typeof job.log === "string" ? job.log : "";
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = lines.length ? lines[lines.length - 1] : "";
  const cleaned = last
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\b(?:https?|file):\/\/\S+/gi, "")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "")
    .replace(/(?:^|\s)\/(?:[^\s/]+\/)+[^\s"']*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned) return cleaned.slice(0, 160);
  switch (job.status) {
    case "queued": return "Waiting in queue…";
    case "running": return "Transferring…";
    case "paused": return "Paused";
    case "done": return "Complete";
    case "error": return "Transfer failed";
    case "cancelled": return "Stopped";
    default: return undefined;
  }
}

/** Convert an internal TransferJob into a secret-free WebShareTransfer for authorized browsers. */
export function sanitizeTransferJob(job: TransferJob): WebShareTransfer {
  const rawName = (job.filename || job.stats?.name || "").trim();
  const baseName = rawName ? path.posix.basename(rawName.replace(/\\/g, "/")) : "";
  const filename = baseName || (job.kind === "copyurl" ? "Movie upload" : "Transfer");
  const title = filename.replace(VIDEO_EXT_RE, "") || filename;

  const bytes = typeof job.stats?.bytes === "number" && Number.isFinite(job.stats.bytes) && job.stats.bytes >= 0
    ? Math.floor(job.stats.bytes)
    : undefined;
  const totalCandidate = typeof job.stats?.totalBytes === "number" && Number.isFinite(job.stats.totalBytes) && job.stats.totalBytes > 0
    ? job.stats.totalBytes
    : typeof job.sourceBytes === "number" && Number.isFinite(job.sourceBytes) && job.sourceBytes > 0
      ? job.sourceBytes
      : undefined;
  const totalBytes = totalCandidate !== undefined ? Math.floor(totalCandidate) : undefined;

  let pct: number | undefined;
  if (typeof job.stats?.percentage === "number" && Number.isFinite(job.stats.percentage)) {
    pct = Math.round(Math.max(0, Math.min(100, job.stats.percentage)) * 10) / 10;
  } else if (typeof job.stats?.percent === "number" && Number.isFinite(job.stats.percent)) {
    pct = Math.round(Math.max(0, Math.min(100, job.stats.percent)) * 10) / 10;
  } else if (typeof job.conversion?.fraction === "number" && Number.isFinite(job.conversion.fraction)) {
    pct = Math.round(Math.max(0, Math.min(1, job.conversion.fraction)) * 1000) / 10;
  } else if (bytes !== undefined && totalBytes !== undefined && totalBytes > 0) {
    pct = Math.round(Math.min(100, (bytes / totalBytes) * 100) * 10) / 10;
  } else if (job.status === "done") {
    pct = 100;
  }

  const speedCandidate = typeof job.stats?.speed === "number" && Number.isFinite(job.stats.speed) && job.stats.speed >= 0
    ? job.stats.speed
    : typeof job.sourceStats?.speed === "number" && Number.isFinite(job.sourceStats.speed) && job.sourceStats.speed >= 0
      ? job.sourceStats.speed
      : undefined;
  const speed = speedCandidate !== undefined ? Math.round(speedCandidate) : undefined;

  const etaCandidate = typeof job.stats?.eta === "number" && Number.isFinite(job.stats.eta) && job.stats.eta >= 0
    ? Math.round(job.stats.eta)
    : typeof job.conversion?.eta === "number" && Number.isFinite(job.conversion.eta) && job.conversion.eta >= 0
      ? Math.round(job.conversion.eta)
      : null;

  const exact = typeof job.stats?.exact === "boolean"
    ? job.stats.exact
    : job.stats?.etaEstimated === true
      ? false
      : undefined;

  const log = sanitizeHostTransferLog(job);
  const remote = job.remote === true;
  const deviceName = remote && typeof job.deviceName === "string" && job.deviceName.trim()
    ? job.deviceName.trim().slice(0, 80)
    : undefined;

  return {
    id: job.id,
    title,
    filename,
    kind: typeof job.kind === "string" && job.kind ? job.kind : "copyurl",
    status: job.status,
    ...(pct !== undefined ? { pct } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(speed !== undefined ? { speed } : {}),
    eta: etaCandidate,
    ...(exact !== undefined ? { exact } : {}),
    ...(log ? { stage: log, log } : {}),
    ...(remote ? { remote: true } : {}),
    ...(deviceName ? { deviceName } : {}),
    canCancel: !remote && !job.external && !job.queueId && ACTIVE_JOB_STATUSES.has(job.status),
  };
}

async function listTransfers(): Promise<WebShareTransfer[]> {
  const merged = await getMergedJobs();
  const entries = Object.values(merged).filter((job) => !job.queueId);
  entries.sort((a, b) => {
    const aActive = ACTIVE_JOB_STATUSES.has(a.status) ? 0 : 1;
    const bActive = ACTIVE_JOB_STATUSES.has(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aTime = a.updatedAt ?? (a.startedAt ? a.startedAt * 1000 : 0);
    const bTime = b.updatedAt ?? (b.startedAt ? b.startedAt * 1000 : 0);
    return bTime - aTime || a.id.localeCompare(b.id);
  });
  return entries.slice(0, 50).map(sanitizeTransferJob);
}

function uploadUrl(req: WebShareUploadUrlRequest): string {
  return enqueueCopyUrlJob({
    url: req.url,
    ...(req.filename ? { filename: req.filename } : {}),
    ...(req.deepClean ? { deepClean: true } : {}),
  });
}

async function cancelTransfer(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const merged = await getMergedJobs();
  const job = merged[jobId];
  if (!job) return { ok: false, error: "not_found" };
  if (job.remote || job.external || job.queueId) return { ok: false, error: "forbidden" };
  const result = await cancelJob(jobId);
  return { ok: Boolean(result.ok), ...(result.error ? { error: result.error } : {}) };
}

async function handleHostJobsChanged(generation: number): Promise<void> {
  if (generation !== hostGeneration) return;
  try {
    const merged = await getMergedJobs();
    if (generation !== hostGeneration) return;
    let completed = false;
    const currentIds = new Set<string>();
    for (const [id, job] of Object.entries(merged)) {
      if (job.queueId) continue;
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
      broadcastWebShareLibraryChanged();
    }
  } catch {
    // Best-effort job inspection.
  }
  if (generation === hostGeneration) {
    notifyWebShareTransfersChanged();
  }
}

/** Decorate a WebShareState with the active mDNS URL (`lumex.local`) if mDNS is running. */
export function withActiveMdnsUrl(state: WebShareState): WebShareState {
  return withMdnsUrl(state, activeMdns?.hostName);
}

/** Current Web Sharing state including the active `lumex.local` URL when running. */
export function getWebShareHostState(): WebShareState {
  return withActiveMdnsUrl(getWebShareState());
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

function clearSessionCaches(): void {
  unsubJobsChanged?.();
  unsubJobsChanged = null;
  seenJobStatuses.clear();
  progressSessions.clear();
  movieRelPaths.clear();
  movieIdCache.clear();
  cachedSharedEntries = null;
  verifiedHeaders.clear();
  inFlightHeaderChecks.clear();
  attemptedPosterUrls.clear();
  resetArtWarmAttempts();
  const hls = activeHls;
  activeHls = null;
  try {
    hls?.close();
  } catch {
    // Best-effort cleanup.
  }
}

export async function stopWebShareHostMdns(): Promise<void> {
  const handle = activeMdns;
  activeMdns = null;
  if (handle) {
    await handle.stop().catch(() => undefined);
  }
}

// ---------- Trust store & entry points ----------

const trustStore: WebShareTrustStore = {
  load: () => readJsonFile<WebShareTrustData>(path.join(getDataDir(), "web-share-trust.json")),
  save: (data) => writeJsonAtomic(path.join(getDataDir(), "web-share-trust.json"), data),
};

/** Call once at startup so the settings UI can list and revoke devices while sharing is off. */
export function initWebShareTrust(): void {
  configureWebShareTrust(trustStore);
}

/** Also holds `hostCacheGb` (web-share-host-cache-service.ts). */
interface WebShareHostSettings {
  customDomain?: string;
  /** Cloudflare API token file (Zone.DNS edit). When set, sharing points the domain's A record here. */
  cloudflareTokenFile?: string;
}

function readHostSettings(): WebShareHostSettings | null {
  return readJsonFile<WebShareHostSettings>(path.join(getDataDir(), "web-share-settings.json"));
}

export function getConfiguredCustomDomain(): string | undefined {
  const fromEnv = normalizeCustomDomain(process.env.LUMEX_WEB_SHARE_DOMAIN);
  if (fromEnv) return fromEnv;
  return normalizeCustomDomain(readHostSettings()?.customDomain);
}

function getCloudflareTokenFile(): string | undefined {
  const file = readHostSettings()?.cloudflareTokenFile;
  return typeof file === "string" && file.trim() ? file.trim() : undefined;
}

// Last address the A record was confirmed to point at during this sharing session.
let dnsSyncedAddress: string | null = null;
let dnsSyncInFlight: string | null = null;

function syncDomainToLan(domain: string, tokenFile: string, urls: readonly string[], generation: number): void {
  const address = lanAddressFromUrls(urls);
  if (!address || address === dnsSyncedAddress || address === dnsSyncInFlight) return;
  dnsSyncInFlight = address;
  void syncCloudflareARecord({ domain, address, tokenFile }).then((result) => {
    if (dnsSyncInFlight === address) dnsSyncInFlight = null;
    if (generation !== hostGeneration) return;
    if (result.status === "updated" || result.status === "unchanged") dnsSyncedAddress = address;
    const detail =
      result.status === "updated"
        ? `${result.previous} -> ${result.address}`
        : result.status === "unchanged"
          ? `already ${result.address}`
          : result.reason;
    diagnosticLog("app", `[WebShare DNS] ${domain}: ${result.status} (${detail})`);
  });
}

export async function startWebShareHost(
  onState: (s: WebShareState) => void,
): Promise<WebShareState> {
  const generation = ++hostGeneration;
  await stopWebShareHostMdns();
  clearSessionCaches();

  const gatewayConfigured = !!process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE || fs.existsSync(viewerKeyFile());
  const customDomain = gatewayConfigured ? undefined : getConfiguredCustomDomain();
  const dnsTokenFile = customDomain ? getCloudflareTokenFile() : undefined;
  // Re-check on every start: another machine may have taken the record since.
  dnsSyncedAddress = null;

  const wrappedOnState = (state: WebShareState): void => {
    if (!state.running) {
      if (generation === hostGeneration) hostGeneration += 1;
      clearSessionCaches();
      void stopWebShareHostMdns();
      onState(state);
      return;
    }
    if (customDomain && dnsTokenFile && generation === hostGeneration) {
      syncDomainToLan(customDomain, dnsTokenFile, state.urls, generation);
    }
    onState(withMdnsUrl(state, activeMdns?.hostName));
  };

  const hls = new WebShareHls({
    openSource: (id) => openHlsSource(id),
    listSidecarSubtitles,
    getQualityCap: () => {
      const dlna = getDlnaSettings();
      return {
        maxBitrateMbps: dlna.maxBitrateMbps,
        maxResolution: dlna.maxResolution,
      };
    },
  });
  activeHls = hls;
  startHostCacheFilling();

  const state = await startWebShare({
    browserGatewayEnabled: () => true,
    remoteLibrary: () => buildViewerCatalog(hls),
    pagesDir: path.join(__dirname, "..", "web-share"),
    trustStore,
    library: buildLibrary,
    isMoviePlayable: isSharedMoviePlayable,
    openMedia,
    openOriginal,
    openPoster,
    openArt,
    streaming: hls,
    ...(customDomain
      ? { bindAddress: "127.0.0.1", customDomain, trustLoopbackProxy: true, lanAddress: "auto" as const }
      : {}),
    onProgress,
    readTrackMemory,
    readSubtitlePosition,
    saveTrackMemory,
    setFavorite,
    setWatchlist,
    listTransfers,
    uploadUrl,
    cancelTransfer,
    prefetch(movieId, reason, live, client, hlsPrewarm) {
      const entry = sharedEntry(movieId);
      if (reason === "episode") {
        return entry ? Boolean(entry.localPath) || requestMoviePrefetch(entry.relPath, "tv-episode") : false;
      }
      if (!entry) return;
      if (!entry.localPath) requestMoviePrefetch(entry.relPath, reason);
      // On Windows, prewarming a capped live transcode spawns 4 AppContainer workers (and copies
      // ffmpeg.exe for each), so keep Drive prefetch on Home hover but only prewarm live workers
      // once the movie detail page is opened.
      if (live && activeHls && !(process.platform === "win32" && reason === "hover")) {
        activeHls.prewarmLive(movieId, live, client);
      }
      // Browser player: warm the HLS index and init, and for transcoded movies the pipeline at the
      // resume point. prewarmHls ignores "hover" on every platform.
      if (hlsPrewarm && activeHls) activeHls.prewarmHls(movieId, hlsPrewarm, client, reason);
    },
    cancelPrefetch(movieId, client, reason) {
      if (reason === "episode") {
        const entry = movieId === undefined ? undefined : sharedEntry(movieId);
        if (entry && !entry.localPath) cancelTvEpisodePrefetch(entry.relPath);
        return;
      }
      activeHls?.cancelPrewarmLive(movieId, client);
      activeHls?.cancelPrewarmHls(movieId, client);
      if (movieId !== undefined) {
        const entry = sharedEntry(movieId);
        if (entry && !entry.localPath) cancelSpeculativeMoviePrefetch(entry.relPath);
        return;
      }
      cancelSpeculativeMoviePrefetch();
    },
    onState: wrappedOnState,
  });

  if (!state.running || generation !== hostGeneration) {
    return state;
  }

  // Seed already-finished jobs so only newly completed transfers emit a library refresh.
  void getMergedJobs().then((merged) => {
    if (generation !== hostGeneration) return;
    for (const [id, job] of Object.entries(merged)) {
      if (!job.queueId) seenJobStatuses.set(id, job.status);
    }
  }).catch(() => undefined);
  unsubJobsChanged = onJobsChanged(() => {
    void handleHostJobsChanged(generation);
  });

  // Warm missing poster and TMDB art bytes into Lumex's own disk caches in the background (never per HTTP request).
  const currentEntries = Array.from(sharedEntries().values());
  const hostAlive = () => generation === hostGeneration;
  warmPosterDiskCache(currentEntries, getWebSharePosterCacheDir(), hostAlive);
  void warmArtDiskCache(currentEntries, getWebShareArtCacheDir(), hostAlive);

  // Custom-domain mode: no mDNS. It would put lumex.local ahead of the HTTPS domain (and the pairing
  // link), and the LAN listener can move between addresses while sharing runs.
  if (customDomain) return state;

  const bound = extractBoundEndpoint(state);
  if (!bound) return state;

  let mdns: WebShareMdnsHandle | null = null;
  try {
    mdns = await startWebShareMdns({ address: bound.address, port: bound.port });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnosticLog("app", `[WebShare mDNS] Failed to start: ${msg}`);
    return state;
  }

  if (!mdns) return state;

  const latest = getWebShareState();
  if (generation !== hostGeneration || !latest.running) {
    await mdns.stop().catch(() => undefined);
    return latest;
  }

  activeMdns = mdns;
  const enriched = withMdnsUrl(latest, mdns.hostName);
  try {
    onState(enriched);
  } catch {
    // Renderer push failures are not fatal.
  }
  return enriched;
}
