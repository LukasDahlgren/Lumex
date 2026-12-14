/**
 * Connects the Web Sharing server (web-share.ts) to the real library, Drive streams, posters,
 * TV Sharing share restrictions, header safety checks, progress, and mDNS (`lumex.local`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Readable } from "node:stream";
import type { DlnaSettings } from "../shared/types";
import { PAIR_LINK_PARAM, type WebShareLibrary, type WebShareMovie, type WebShareState } from "../shared/web-share-protocol";
import { qrSvgFor } from "./qr-code";
import { recordPlayback, savePlaybackProgress, getProgress, notifyCloudChange } from "./cloud-sync";
import { getDataDir } from "./config";
import { readCachedDescription } from "./description-cache";
import { diagnosticLog } from "./diagnostic-log";
import { sanitizeMediaRelPath } from "./dlna-proxy";
import {
  episodeForPath,
  makePosterKey,
  movieDescriptionKey,
  moviePosterIdentity,
  resolveDisplay,
  showPosterKey,
} from "./media";
import { assertVideoHeader, HEADER_BYTES } from "./media-safety";
import { scheduleContinueWatchingPrefetch } from "./playback-prefetch";
import { createPlayerStreams, ensureStreamServer } from "./rclone";
import { matchWatchlistWithLibrary, type OwnedMovieIdentity } from "./recommendations";
import { findSidecarSubtitles, MAX_SIDECAR_SUBTITLE_BYTES } from "./sidecar-subtitles";
import {
  getDlnaSettings,
  getLibrarySnapshot,
  getLocalLibraryItemsWithStatus,
  getOverride,
  getPosterEntry,
  getSanitizedDrivePaths,
  isVideoItem,
  lookupMetaCached,
  readJsonFile,
  setMovieFavorite,
  writeJsonAtomic,
} from "./store";
import { fetchPublicHttpsBuffer } from "./url-pipe";
import { addToWatchlist, getWatchlistItems, removeFromWatchlist } from "./watchlist-store";
import {
  configureWebShareTrust,
  getWebShareState,
  normalizeCustomDomain,
  startWebShare,
  type WebShareMediaSource,
  type WebSharePoster,
} from "./web-share";
import { classifyForListing, WebShareHls, type WebShareSidecarSubtitle, type WebShareSource } from "./web-share-hls";
import {
  getWebShareArtCacheDir,
  isWebShareArtKind,
  openCachedArt,
  resetArtWarmAttempts,
  resolveRichMovieMeta,
  warmArtDiskCache,
} from "./web-share-tmdb";
import {
  isRfc1918Ipv4,
  startWebShareMdns,
  type WebShareMdnsHandle,
  type WebShareMdnsOptions,
} from "./web-share-mdns";
import type { WebShareTrustData, WebShareTrustStore } from "./web-share-pairing";

const PLAYABLE_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/x-m4v" };
const CONTINUE_MIN_SEC = 60;
export const MAX_POSTER_BYTES = 4 * 1024 * 1024;
const MAX_OVERVIEW_CHARS = 2000;
const POSTER_WARM_CONCURRENCY = 4;
const POSTER_WARM_MAX_PER_SESSION = 200;
const POSTER_WARM_TIMEOUT_MS = 6_000;
const HEADER_CHECK_TIMEOUT_MS = 15_000;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const POSTER_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const POSTER_CACHE_EXTS = ["jpg", "png", "webp"] as const;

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

function movieIdFor(relPath: string): string {
  return crypto.createHash("sha256").update(relPath).digest("base64url").slice(0, 22);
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

/** Rebuilt on every request so removals, renames, and share-restriction edits take effect immediately. */
function sharedEntries(): Map<string, SharedEntry> {
  const candidates: SharedEntry[] = [];
  for (const file of getLibrarySnapshot().files) {
    if (!isVideoItem(file.Path, file.Size, file.MimeType) || getOverride(file.Path)?.archived) continue;
    candidates.push({ relPath: file.Path, title: file.Name, size: file.Size, modTime: file.ModTime || "" });
  }
  for (const item of getLocalLibraryItemsWithStatus()) {
    if (!isVideoItem(item.path, item.size, item.mimeType)) continue;
    candidates.push({
      relPath: item.path,
      title: item.name,
      size: item.size,
      modTime: item.modTime || "",
      localPath: item.localPath,
    });
  }

  const dlna = getDlnaSettings();
  const sanitized = dlna.cleanedOnly || dlna.deepCleanedOnly
    ? getSanitizedDrivePaths(dlna.deepCleanedOnly === true)
    : [];
  const allowed = applyShareRestrictions(candidates, dlna, sanitized);

  const out = new Map<string, SharedEntry>();
  for (const entry of allowed) {
    out.set(movieIdFor(entry.relPath), entry);
  }
  return out;
}

function playableType(entry: SharedEntry): string | null {
  return PLAYABLE_TYPES[path.extname(entry.localPath || entry.relPath).toLowerCase()] ?? null;
}

// ---------- Poster disk cache (Lumex-owned directory, realpath containment, no per-request internet fetch) ----------

export function getWebSharePosterCacheDir(): string {
  return path.join(getDataDir(), "web-share-posters");
}

export function posterFileStem(posterUrl: string): string {
  return crypto.createHash("sha256").update(posterUrl.trim()).digest("hex");
}

export function sniffPosterImageType(
  data: Buffer,
): { contentType: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } | null {
  if (!Buffer.isBuffer(data) || data.length < 3) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { contentType: "image/jpeg", ext: "jpg" };
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) {
    return { contentType: "image/png", ext: "png" };
  }
  if (
    data.length >= 12 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { contentType: "image/webp", ext: "webp" };
  }
  return null;
}

function isSafePosterFileName(fileName: string): boolean {
  if (typeof fileName !== "string" || !fileName || fileName.length > 200) return false;
  if (
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes(":") ||
    fileName.includes("\0") ||
    fileName.startsWith(".") ||
    fileName === ".."
  ) {
    return false;
  }
  return POSTER_EXTS.has(path.extname(fileName).toLowerCase());
}

/**
 * Read a cached poster image strictly from `cacheDir`, enforcing single-segment filenames,
 * realpath containment (rejecting symlinks escaping `cacheDir`), size cap, and JPEG/PNG/WebP magic bytes.
 */
export async function readCachedPosterFile(
  cacheDir: string,
  fileName: string,
  maxBytes = MAX_POSTER_BYTES,
): Promise<WebSharePoster | null> {
  if (!isSafePosterFileName(fileName)) return null;
  const cap = Math.max(1, maxBytes);
  let cacheRoot: string;
  let targetReal: string;
  let stat: fs.Stats;
  try {
    cacheRoot = await fs.promises.realpath(cacheDir);
    const candidate = path.resolve(cacheRoot, fileName);
    const preRel = path.relative(cacheRoot, candidate);
    if (!preRel || preRel.startsWith("..") || path.isAbsolute(preRel)) return null;
    targetReal = await fs.promises.realpath(candidate);
    const rel = path.relative(cacheRoot, targetReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    stat = await fs.promises.stat(targetReal);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > cap) return null;

  let data: Buffer;
  try {
    data = await fs.promises.readFile(targetReal);
  } catch {
    return null;
  }
  if (data.length <= 0 || data.length > cap) return null;

  const detected = sniffPosterImageType(data);
  if (!detected) return null;
  return { contentType: detected.contentType, data };
}

/** Locate an already-cached poster file in `cacheDir` for `posterUrl`, without touching the network. */
export function findCachedPosterFile(cacheDir: string, posterUrl: string | null | undefined): string | null {
  if (!posterUrl || typeof posterUrl !== "string") return null;
  const trimmed = posterUrl.trim();
  if (!trimmed) return null;
  const stem = posterFileStem(trimmed);
  for (const ext of POSTER_CACHE_EXTS) {
    const fileName = `${stem}.${ext}`;
    try {
      if (fs.existsSync(path.join(cacheDir, fileName))) return fileName;
    } catch {
      // Ignore unreadable directory.
    }
  }
  return null;
}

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
function warmPosterDiskCache(entries: Iterable<SharedEntry>, cacheDir: string, generation: number): void {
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
        if (generation !== hostGeneration) return;
        const url = queue[cursor++];
        try {
          const res = await fetchPublicHttpsBuffer(url, {
            maxBytes: MAX_POSTER_BYTES,
            timeoutMs: POSTER_WARM_TIMEOUT_MS,
            headers: { Accept: "image/jpeg,image/png,image/webp;q=0.9" },
          });
          if (generation !== hostGeneration) return;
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
  const entry = sharedEntries().get(movieId);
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
  const entry = sharedEntries().get(movieId);
  if (!entry) return false;
  // Same path as the desktop's lumex:setMovieFavorite: the override syncs to Railway.
  setMovieFavorite(entry.relPath, on);
  scheduleContinueWatchingPrefetch();
  notifyCloudChange({ reload: true });
  return true;
}

async function setWatchlist(movieId: string, on: boolean): Promise<boolean> {
  const entries = sharedEntries();
  const entry = entries.get(movieId);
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

async function buildLibrary(): Promise<WebShareLibrary> {
  const movies: WebShareMovie[] = [];
  const recent: Array<{ id: string; at: string }> = [];
  const cacheDir = getWebSharePosterCacheDir();
  const entries = sharedEntries();
  const watchlist = [...new Set(watchlistMatches(entries).map((m) => m.movieId))];
  const onWatchlist = new Set(watchlist);

  for (const [id, entry] of entries) {
    const progress = getProgress(entry.relPath);
    const resume = progress && !progress.watched && progress.positionSec >= CONTINUE_MIN_SEC
      ? progress.positionSec
      : undefined;
    const meta = resolveMovieMetadata(entry);
    const hasPoster = meta.remotePosterUrl !== null && findCachedPosterFile(cacheDir, meta.remotePosterUrl) !== null;
    const cachedMedia = lookupMetaCached(`${entry.relPath}|${entry.size}|${entry.modTime ?? ""}`);
    const fileName = entry.localPath ? path.basename(entry.localPath) : entry.title;
    const cls = classifyForListing(activeHls, id, fileName, cachedMedia ?? undefined);
    const durationSec = progress?.durationSec ?? (cachedMedia?.duration && cachedMedia.duration > 0 ? cachedMedia.duration : undefined);
    const { remoteArtUrls: _remoteArtUrls, ...richMeta } = resolveRichMovieMeta(entry, id);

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
    });
    if (resume !== undefined) recent.push({ id, at: progress?.lastPlayedAt || "" });
  }
  movies.sort((a, b) => a.title.localeCompare(b.title));
  recent.sort((a, b) => b.at.localeCompare(a.at));
  return { movies, continueWatching: recent.slice(0, 20).map((r) => r.id), watchlist };
}

async function openArt(movieId: string, kind: string): Promise<WebSharePoster | null> {
  if (!isWebShareArtKind(kind)) return null;
  const entry = sharedEntries().get(movieId);
  if (!entry) return null;
  return openCachedArt(movieId, kind, entry);
}

function readLoopbackText(url: string, maxBytes: number, release: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      release();
      fn();
    };
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(() => reject(new Error(`Subtitle fetch returned ${res.statusCode}`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(() => reject(new Error("Subtitle exceeds size limit")));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => finish(() => resolve(Buffer.concat(chunks, total).toString("utf8"))));
      res.on("error", (err) => finish(() => reject(err)));
    });
    timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error("Subtitle fetch timed out")));
    }, HEADER_CHECK_TIMEOUT_MS);
    timer.unref?.();
    req.once("error", (err) => finish(() => reject(err)));
  });
}

async function listSidecarSubtitles(movieId: string): Promise<WebShareSidecarSubtitle[]> {
  const entry = sharedEntries().get(movieId);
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
      .filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".srt"))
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

  const srtFiles = getLibrarySnapshot().files.filter((f) => f.Path.toLowerCase().endsWith(".srt"));
  const matched = findSidecarSubtitles(entry.relPath, srtFiles);
  return matched.map((sub, i) => ({
    id: `sc${i}`,
    label: sub.title,
    ...(sub.lang ? { language: sub.lang } : {}),
    ...(sub.forced ? { forced: true } : {}),
    readText: async () => {
      const serve = await ensureStreamServer("", 300);
      if (!serve.ok) throw new Error("Stream server unavailable");
      const streams = createPlayerStreams();
      const url = streams.register(sub.relPath, "subtitle");
      if (!url) {
        streams.release();
        throw new Error("Stream server unavailable");
      }
      return readLoopbackText(url, MAX_SIDECAR_SUBTITLE_BYTES, () => streams.release());
    },
  }));
}

// ---------- Media streaming + header safety check ----------

const verifiedHeaders = new Map<string, boolean>();
const inFlightHeaderChecks = new Map<string, Promise<boolean>>();

function headerCacheKey(movieId: string, entry: SharedEntry): string {
  return `${movieId}|${entry.size}|${entry.localPath ?? entry.relPath}`;
}

/** Validate the first `HEADER_BYTES` of a local video file via `assertVideoHeader`. */
export async function verifyLocalVideoHeader(localPath: string, filename: string): Promise<boolean> {
  const fh = await fs.promises.open(localPath, "r");
  try {
    const buf = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEADER_BYTES, 0);
    try {
      assertVideoHeader(buf.subarray(0, bytesRead), filename);
      return true;
    } catch {
      return false;
    }
  } finally {
    await fh.close();
  }
}

/** Validate the first `HEADER_BYTES` from a stream reader via `assertVideoHeader`. */
export async function verifyStreamVideoHeader(
  readPrefix: () => Promise<Buffer>,
  filename: string,
): Promise<boolean> {
  const prefix = await readPrefix();
  try {
    assertVideoHeader(prefix, filename);
    return true;
  } catch {
    return false;
  }
}

function readLoopbackPrefix(url: string, size: number, release: () => void): Promise<Buffer> {
  const limit = Math.min(HEADER_BYTES, size);
  const end = Math.max(0, limit - 1);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      release();
      fn();
    };
    const req = http.get(url, { headers: { Range: `bytes=0-${end}` } }, (res) => {
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        finish(() => reject(new Error(`Stream header check returned ${res.statusCode}`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        const need = limit - total;
        if (need <= 0) return;
        chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
        total += Math.min(chunk.length, need);
        if (total >= limit) {
          res.destroy();
          finish(() => resolve(Buffer.concat(chunks, total)));
        }
      });
      res.on("end", () => finish(() => resolve(Buffer.concat(chunks, total))));
      res.on("error", (err) => finish(() => reject(err)));
      res.on("close", () => {
        if (!settled) finish(() => resolve(Buffer.concat(chunks, total)));
      });
    });
    timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error("Stream header check timed out")));
    }, HEADER_CHECK_TIMEOUT_MS);
    timer.unref?.();
    req.once("error", (err) => finish(() => reject(err)));
  });
}

async function ensureVerifiedHeader(
  movieId: string,
  entry: SharedEntry,
  check: () => Promise<boolean>,
): Promise<boolean> {
  const key = headerCacheKey(movieId, entry);
  const cached = verifiedHeaders.get(key);
  if (cached !== undefined) return cached;

  const existing = inFlightHeaderChecks.get(key);
  if (existing) return existing;

  const run = (async () => {
    const ok = await check();
    verifiedHeaders.set(key, ok);
    if (!ok) {
      diagnosticLog("app", `[WebShare] Blocked unsafe video header for ${entry.relPath}`);
    }
    return ok;
  })();
  inFlightHeaderChecks.set(key, run);
  try {
    return await run;
  } finally {
    inFlightHeaderChecks.delete(key);
  }
}

function readLoopbackRange(url: string, start: number, end: number, size: number, release: () => void): Promise<Readable> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Range: `bytes=${start}-${end}` } }, (res) => {
      if (res.statusCode !== 206 && !(res.statusCode === 200 && start === 0 && end === size - 1)) {
        res.resume();
        release();
        reject(new Error(`Stream returned ${res.statusCode}`));
        return;
      }
      res.once("close", release);
      resolve(res);
    });
    req.once("error", (err) => {
      release();
      reject(err);
    });
  });
}

async function openMedia(movieId: string): Promise<WebShareMediaSource | null> {
  const entry = sharedEntries().get(movieId);
  const contentType = entry && playableType(entry);
  if (!entry || !contentType) return null;

  if (entry.localPath) {
    const stat = await fs.promises.stat(entry.localPath).catch(() => null);
    if (!stat?.isFile()) return null;
    const localPath = entry.localPath;
    const sizedEntry: SharedEntry = { ...entry, size: stat.size };
    const safe = await ensureVerifiedHeader(movieId, sizedEntry, () =>
      verifyLocalVideoHeader(localPath, path.basename(localPath)),
    ).catch(() => false);
    if (!safe) return null;
    return { size: stat.size, contentType, createStream: (start, end) => fs.createReadStream(localPath, { start, end }) };
  }

  if (!(entry.size > 0)) return null;
  // Empty path: keep the shared server alive without registering a long-lived token per request.
  const serve = await ensureStreamServer("", 300);
  if (!serve.ok) throw new Error(serve.error || "Stream server unavailable");
  const { relPath, size } = entry;
  const safe = await ensureVerifiedHeader(movieId, entry, () =>
    verifyStreamVideoHeader(async () => {
      const streams = createPlayerStreams();
      const url = streams.register(relPath, "movie");
      if (!url) {
        streams.release();
        throw new Error("Stream server unavailable");
      }
      return readLoopbackPrefix(url, size, () => streams.release());
    }, path.posix.basename(relPath)),
  ).catch(() => false);
  if (!safe) return null;

  return {
    size,
    contentType,
    // A fresh session token per range keeps every browser request independently revocable.
    createStream: (start, end) => {
      const streams = createPlayerStreams();
      const url = streams.register(relPath, "movie");
      if (!url) {
        streams.release();
        throw new Error("Stream server unavailable");
      }
      return readLoopbackRange(url, start, end, size, () => streams.release());
    },
  };
}

async function openHlsSource(movieId: string): Promise<WebShareSource | null> {
  const entry = sharedEntries().get(movieId);
  if (!entry) return null;

  if (entry.localPath) {
    const stat = await fs.promises.stat(entry.localPath).catch(() => null);
    if (!stat?.isFile()) return null;
    const localPath = entry.localPath;
    const name = path.basename(localPath);
    const sizedEntry: SharedEntry = { ...entry, size: stat.size };
    const safe = await ensureVerifiedHeader(movieId, sizedEntry, () =>
      verifyLocalVideoHeader(localPath, name),
    ).catch(() => false);
    if (!safe) return null;
    return {
      size: stat.size,
      name,
      local: true,
      version: `${stat.size}|${stat.mtimeMs}`,
      createStream: (start, end) => fs.createReadStream(localPath, { start, end }),
    };
  }

  if (!(entry.size > 0)) return null;
  const serve = await ensureStreamServer("", 300);
  if (!serve.ok) throw new Error(serve.error || "Stream server unavailable");
  const { relPath, size } = entry;
  const name = path.posix.basename(relPath);
  const safe = await ensureVerifiedHeader(movieId, entry, () =>
    verifyStreamVideoHeader(async () => {
      const streams = createPlayerStreams();
      const url = streams.register(relPath, "movie");
      if (!url) {
        streams.release();
        throw new Error("Stream server unavailable");
      }
      return readLoopbackPrefix(url, size, () => streams.release());
    }, name),
  ).catch(() => false);
  if (!safe) return null;

  return {
    size,
    name,
    local: false,
    version: `${size}|${entry.modTime ?? ""}`,
    createStream: (start, end) => {
      const streams = createPlayerStreams();
      const url = streams.register(relPath, "movie");
      if (!url) {
        streams.release();
        throw new Error("Stream server unavailable");
      }
      return readLoopbackRange(url, start, end, size, () => streams.release());
    },
  };
}

// ---------- Progress ----------

const progressSessions = new Map<string, string>();

function onProgress(movieId: string, positionSec: number, durationSec: number | undefined): void {
  const entry = sharedEntries().get(movieId);
  if (!entry) return;
  let sessionId = progressSessions.get(movieId);
  if (!sessionId) {
    sessionId = recordPlayback(entry.relPath, resolveMovieMetadata(entry).title, positionSec);
    progressSessions.set(movieId, sessionId);
  }
  savePlaybackProgress(entry.relPath, sessionId, positionSec, durationSec ?? null);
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
let hostGeneration = 0;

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
  progressSessions.clear();
  movieRelPaths.clear();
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

interface WebShareHostSettings {
  customDomain?: string;
}

export function getConfiguredCustomDomain(): string | undefined {
  const fromEnv = normalizeCustomDomain(process.env.LUMEX_WEB_SHARE_DOMAIN);
  if (fromEnv) return fromEnv;
  const saved = readJsonFile<WebShareHostSettings>(path.join(getDataDir(), "web-share-settings.json"));
  return normalizeCustomDomain(saved?.customDomain);
}

export interface StartWebShareHostOptions {
  /** Injectable mDNS starter for tests. */
  startMdns?: (opts: WebShareMdnsOptions) => Promise<WebShareMdnsHandle | null>;
  /** Optional custom HTTPS domain override (defaults to web-share-settings.json / LUMEX_WEB_SHARE_DOMAIN). */
  customDomain?: string;
}

export async function startWebShareHost(
  onState: (s: WebShareState) => void,
  hostOpts: StartWebShareHostOptions = {},
): Promise<WebShareState> {
  const generation = ++hostGeneration;
  await stopWebShareHostMdns();
  clearSessionCaches();

  const customDomain = normalizeCustomDomain(hostOpts.customDomain) ?? getConfiguredCustomDomain();

  const wrappedOnState = (state: WebShareState): void => {
    if (!state.running) {
      if (generation === hostGeneration) hostGeneration += 1;
      clearSessionCaches();
      void stopWebShareHostMdns();
      onState(state);
      return;
    }
    onState(withMdnsUrl(state, activeMdns?.hostName));
  };

  const hls = new WebShareHls({
    openSource: openHlsSource,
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

  const state = await startWebShare({
    pagesDir: path.join(__dirname, "..", "web-share"),
    trustStore,
    library: buildLibrary,
    openMedia,
    openPoster,
    openArt,
    streaming: hls,
    ...(customDomain
      ? { bindAddress: "127.0.0.1", customDomain, trustLoopbackProxy: true }
      : {}),
    onProgress,
    setFavorite,
    setWatchlist,
    onState: wrappedOnState,
  });

  if (!state.running || generation !== hostGeneration) {
    return state;
  }

  // Warm missing poster and TMDB art bytes into Lumex's own disk caches in the background (never per HTTP request).
  const currentEntries = Array.from(sharedEntries().values());
  warmPosterDiskCache(currentEntries, getWebSharePosterCacheDir(), generation);
  void warmArtDiskCache(currentEntries, getWebShareArtCacheDir(), () => generation === hostGeneration);

  if (customDomain) return state;

  const bound = extractBoundEndpoint(state);
  if (!bound) return state;

  const launchMdns = hostOpts.startMdns ?? startWebShareMdns;
  let mdns: WebShareMdnsHandle | null = null;
  try {
    mdns = await launchMdns({ address: bound.address, port: bound.port });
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
