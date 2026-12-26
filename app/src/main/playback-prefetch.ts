import path from "node:path";
import { makeShowKey, resolveEpisode, type EpisodeInfo } from "../shared/episodes";
import type { MovieProgress } from "../shared/types";
import { getProgress } from "./cloud-sync";
import { getDataDir, VIDEO_EXTS } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { prefetchMemoryPlan } from "./playback-memory";
import { HEAD_CACHE_BYTES, MAX_CUES_CACHE_BYTES } from "./playback-range-cache";
import { tracePlayback } from "./playback-trace";
import { hasActivePlayers } from "./player";
import { clearPendingPlayStart, hasCachedPrefetchTarget, isPlaybackBackedOff, notePlayPrefetchStart, prefetchPlaybackTarget, seedPlaybackTarget, takeCacheServed, updatePrefetchPriorities } from "./rclone";
import { isSharedCacheEnabled } from "./shared-cache";
import { sharingActivity } from "./sharing-activity";
import { getResumePoint, getResumeStart } from "./resume-position";
import { findSidecarSubtitles } from "./sidecar-subtitles";
import { getLibrarySnapshot, getLocalLibraryEntry, getLocalLibraryItemsWithStatus, getOverride } from "./store";

export type PrefetchPriority = "play" | "episode" | "tv-episode" | "page" | "hover" | "peek" | "continue" | "favorite" | "seed";
type BackgroundPriority = "continue" | "favorite" | "seed";

const PRIORITY_RANK: Record<PrefetchPriority, number> = {
  /** Fills the shared cache for the rest of the library; anything else interrupts it. */
  seed: -1,
  favorite: 0,
  continue: 1,
  "tv-episode": 2,
  hover: 3,
  /** Pointing at one of a show's episodes: just the header and seek index, unless it resumes partway. */
  peek: 3,
  page: 4,
  episode: 5,
  play: 6,
};

/** How long to wait before retrying a path whose speculative prefetch failed. */
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
/** Initial delay before background pre-warming so startup UI/posters settle. */
const BACKGROUND_START_DELAY_MS = 1_500;
/** Human-paced pause between sequential background prefetches. */
const BACKGROUND_GAP_MS = 900;
/** Rolling cap on speculative prefetches (excluding confirmed "play") so rapid hovering can never burn quota. */
const SPECULATIVE_WINDOW_MS = 10 * 60 * 1000;
const MAX_SPECULATIVE_STARTS_PER_WINDOW = 12;
const MAX_SPECULATIVE_BYTES_PER_WINDOW = 512 * 1024 * 1024;
/** Minimum gap before re-starting a speculative prefetch for the same movie (blocks hover ping-pong). */
const SPECULATIVE_REPREFETCH_MIN_MS = 30_000;
/** Re-verify seeded movies after this long in case the bucket LRU evicted them (two small lookups each). */
const SEED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SEED_CACHE_SAVE_DEBOUNCE_MS = 1_500;
const SEED_CACHE_FILENAME = "shared-seed-cache.json";

interface SeedCacheRecord {
  key: string;
  at: number;
}

interface ActiveJob {
  relPath: string;
  startSec: number;
  priority: PrefetchPriority;
  abort: AbortController;
  origin: PrefetchPriority;
  compact: boolean;
  tvReady?: Promise<boolean>;
  /** A page or Play request that arrived while its Favorite header was loading. */
  upgrade?: { startSec: number; sidecars: string[] };
}

let activeJob: ActiveJob | null = null;
let hasPendingPlayStart = false;
let backgroundQueue: Array<{ path: string; priority: BackgroundPriority }> = [];
/** Continue Watching episodes offered as next rather than resumed. */
let upNextPaths = new Set<string>();
/** The episode pointed at while a page's own preload was still running. */
let waitingPeek: string | null = null;
/** When each movie's header and start window were last found or stored in the shared cache this session. */
const seeded = new Map<string, number>();
let persistedSeeds: Map<string, SeedCacheRecord> | null = null;
let seedSaveTimer: NodeJS.Timeout | null = null;
let batteryChecker: () => boolean = () => false;
let backgroundTimer: NodeJS.Timeout | null = null;

/** Lets Electron main pause background library-wide seeding while on battery power. */
export function setPrefetchBatteryCheck(checker?: () => boolean): void {
  batteryChecker = checker ?? (() => false);
}

export function isOnBattery(): boolean {
  try { return batteryChecker(); } catch { return false; }
}

function seedCachePath(): string | null {
  try {
    if (typeof getDataDir !== "function") return null;
    const dir = getDataDir();
    return dir ? path.join(dir, SEED_CACHE_FILENAME) : null;
  } catch {
    return null;
  }
}

function seedVersionKey(item: { Size?: number; ModTime?: string } | undefined): string {
  return `${Number(item?.Size) || 0}:${String(item?.ModTime || "")}`;
}

function loadPersistedSeeds(): Map<string, SeedCacheRecord> {
  if (persistedSeeds) return persistedSeeds;
  persistedSeeds = new Map();
  const filePath = seedCachePath();
  if (!filePath) return persistedSeeds;
  const raw = readJsonFile<Record<string, SeedCacheRecord>>(filePath);
  if (!raw || typeof raw !== "object") return persistedSeeds;
  const now = Date.now();
  for (const [relPath, entry] of Object.entries(raw)) {
    if (!entry || typeof entry.key !== "string" || typeof entry.at !== "number") continue;
    if (now - entry.at < SEED_CACHE_TTL_MS) persistedSeeds.set(relPath, { key: entry.key, at: entry.at });
  }
  return persistedSeeds;
}

function isMovieSeeded(item: { Path: string; Size?: number; ModTime?: string }): boolean {
  const at = seeded.get(item.Path);
  if (at !== undefined && Date.now() - at < SEED_CACHE_TTL_MS) return true;
  seeded.delete(item.Path);
  const entry = loadPersistedSeeds().get(item.Path);
  if (!entry) return false;
  if (entry.key !== seedVersionKey(item) || Date.now() - entry.at >= SEED_CACHE_TTL_MS) {
    loadPersistedSeeds().delete(item.Path);
    return false;
  }
  return true;
}

function flushPersistedSeeds(): void {
  if (seedSaveTimer) {
    clearTimeout(seedSaveTimer);
    seedSaveTimer = null;
  }
  const filePath = seedCachePath();
  if (!filePath || !persistedSeeds) return;
  const now = Date.now();
  const out: Record<string, SeedCacheRecord> = {};
  for (const [relPath, entry] of persistedSeeds) {
    if (now - entry.at < SEED_CACHE_TTL_MS) out[relPath] = entry;
  }
  writeJsonAtomic(filePath, out);
}

function recordSeededMovie(relPath: string): void {
  seeded.set(relPath, Date.now());
  if (!seedCachePath()) return;
  const item = getLibrarySnapshot().files.find((entry) => entry.Path === relPath);
  if (!item) return;
  loadPersistedSeeds().set(relPath, { key: seedVersionKey(item), at: Date.now() });
  if (seedSaveTimer) clearTimeout(seedSaveTimer);
  seedSaveTimer = setTimeout(flushPersistedSeeds, SEED_CACHE_SAVE_DEBOUNCE_MS);
  seedSaveTimer.unref();
}
// Do not download a new resume immediately after closing that same movie.
// Other titles must pass the real cache coverage check on every queue rebuild.
let lastPlayed: string | undefined;
const failedUntil = new Map<string, number>();
const lastSpeculativeStartAt = new Map<string, number>();
const speculativeHistory: Array<{ at: number; bytes: number }> = [];

function pruneSpeculativeHistory(now: number): void {
  const cutoff = now - SPECULATIVE_WINDOW_MS;
  while (speculativeHistory.length > 0 && speculativeHistory[0].at < cutoff) {
    speculativeHistory.shift();
  }
}

/** `reserve` keeps one start and that many bytes of the allowance free for something likelier. */
function speculativeDelay(relPath: string, estimatedBytes: number, reserve = 0): number {
  const now = Date.now();
  const prev = lastSpeculativeStartAt.get(relPath);
  if (prev !== undefined && now - prev < SPECULATIVE_REPREFETCH_MIN_MS) return prev + SPECULATIVE_REPREFETCH_MIN_MS - now;
  pruneSpeculativeHistory(now);

  let totalBytes = 0;
  for (const entry of speculativeHistory) totalBytes += entry.bytes;
  if (speculativeHistory.length + (reserve ? 1 : 0) >= MAX_SPECULATIVE_STARTS_PER_WINDOW ||
      totalBytes + estimatedBytes + reserve > MAX_SPECULATIVE_BYTES_PER_WINDOW) {
    return speculativeHistory[0].at + SPECULATIVE_WINDOW_MS - now + 1;
  }
  return 0;
}

function recordSpeculativePrefetch(relPath: string | undefined, estimatedBytes: number): { at: number; bytes: number } {
  const now = Date.now();
  if (relPath) lastSpeculativeStartAt.set(relPath, now);
  pruneSpeculativeHistory(now);
  const entry = { at: now, bytes: estimatedBytes };
  speculativeHistory.push(entry);
  return entry;
}

/**
 * The allowance guards Drive, so give back what this device's disk and the shared cache served.
 * A preload that read nothing from Drive gives back its start too.
 */
function refundCachedReads(entry: { at: number; bytes: number }, served: { bytes: number; fromDrive: boolean }, ok: boolean): void {
  entry.bytes = Math.max(0, entry.bytes - served.bytes);
  const at = speculativeHistory.indexOf(entry);
  if (ok && !served.fromDrive && at >= 0) speculativeHistory.splice(at, 1);
}

function isVideoName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && VIDEO_EXTS.has(name.slice(dot).toLowerCase());
}

function clearBackgroundTimer(): void {
  if (backgroundTimer) {
    clearTimeout(backgroundTimer);
    backgroundTimer = null;
  }
}

function isCoolingDown(relPath: string): boolean {
  const until = failedUntil.get(relPath);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    failedUntil.delete(relPath);
    return false;
  }
  return true;
}

function hasActivePlayback(): boolean {
  return hasActivePlayers() || sharingActivity.hasActiveStreams();
}

function runPrefetch(relPath: string, startSec: number, priority: PrefetchPriority, sidecars: string[]): boolean | Promise<boolean> {
  const tvEpisode = priority === "tv-episode";
  const tvWindowBytes = 8 * 1024 * 1024;
  if (tvEpisode && hasCachedPrefetchTarget(relPath, startSec, tvWindowBytes, sidecars)) return true;
  if (isPlaybackBackedOff()) return false;
  if (priority !== "play" && (isCoolingDown(relPath) ||
      (priority === "episode" ? sharingActivity.hasActiveStreams() : hasActivePlayback()))) return false;
  if (priority === "play") {
    hasPendingPlayStart = true;
    notePlayPrefetchStart?.(relPath, startSec);
  }
  let windowBytes = priority === "favorite" ? 0 : prefetchMemoryPlan().windowMiB * 1024 * 1024;
  if (tvEpisode) windowBytes = tvWindowBytes;
  if (priority === "peek" && startSec === 0) {
    windowBytes = 0;
    sidecars = [];
  }

  // Take ownership BEFORE testing coverage. Even if the window looks warm, a pending fill
  // (including sidecars) must survive page teardown and final playback confirmation.
  if (activeJob) {
    if (PRIORITY_RANK[priority] < PRIORITY_RANK[activeJob.priority]) {
      if (priority === "peek" && activeJob.priority === "page" && activeJob.relPath !== relPath) waitingPeek = relPath;
      return false;
    }
    if (tvEpisode && activeJob.relPath === relPath) return activeJob.tvReady ?? false;
    // A seed only fills the bucket and then drops its RAM, so a page or Play replaces it.
    if (activeJob.relPath === relPath && activeJob.origin !== "seed") {
      if (activeJob.compact) {
        activeJob.upgrade = { startSec, sidecars };
        activeJob.priority = priority;
        return false;
      }
      if (activeJob.startSec === startSec && activeJob.origin !== "tv-episode") {
        activeJob.priority = priority;
        tracePlayback(`prefetch (${priority}): reusing in-flight ${relPath}`);
        return false;
      }
    }
  }
  if (priority === "play" && activeJob) {
    activeJob.abort.abort();
    activeJob = null;
  }
  // RAM coverage says nothing about the shared cache, so seeds always ask the bucket.
  if (!tvEpisode && priority !== "seed" && hasCachedPrefetchTarget(relPath, startSec, windowBytes, sidecars)) {
    return true;
  }

  let historyEntry: { at: number; bytes: number } | undefined;
  if (priority !== "play" && priority !== "seed") {
    const headerBytes = HEAD_CACHE_BYTES + MAX_CUES_CACHE_BYTES;
    const reserve = priority === "peek" ? prefetchMemoryPlan().windowMiB * 1024 * 1024 + headerBytes : 0;
    let delay = speculativeDelay(relPath, windowBytes + headerBytes, reserve);
    // When the remaining byte allowance cannot cover another full page, a header can
    // still save two round trips. The same per-path cooldown and start cap apply.
    if (delay && priority === "page" && !speculativeDelay(relPath, headerBytes)) {
      if (hasCachedPrefetchTarget(relPath, 0, 0)) return false;
      windowBytes = 0;
      sidecars = [];
      delay = 0;
    }
    if (delay > 0) {
      tracePlayback(`prefetch (${priority}): skipped ${relPath} (speculative quota guard)`);
      if (priority === "continue" || priority === "favorite") {
        backgroundQueue.push({ path: relPath, priority });
        scheduleNextBackground(delay);
      }
      return false;
    }
    // A compact header must not impose the full-window cooldown on its own movie page.
    historyEntry = recordSpeculativePrefetch(windowBytes ? relPath : undefined, windowBytes + headerBytes);
  }

  if (activeJob && (activeJob.origin === "continue" || activeJob.origin === "favorite" || activeJob.origin === "seed")) {
    backgroundQueue.push({ path: activeJob.relPath, priority: activeJob.origin });
  }
  activeJob?.abort.abort();
  const abort = new AbortController();
  const job: ActiveJob = { relPath, startSec, origin: priority, priority, compact: !windowBytes, abort };
  activeJob = job;
  tracePlayback(`prefetch (${priority}): starting ${relPath} at ${Math.round(startSec)}s (window ${windowBytes / 1024 / 1024} MiB)`);
  if (historyEntry) takeCacheServed?.(relPath); // Forget what earlier reads left.
  const run = priority === "seed"
    ? seedPlaybackTarget(relPath, { windowBytes, signal: abort.signal }).then((result) => {
      tracePlayback(`prefetch (seed): ${result} ${relPath}`);
      if (result === "full") backgroundQueue = backgroundQueue.filter((entry) => entry.priority !== "seed");
      const seeded = result === "stored" || result === "present";
      if (seeded) recordSeededMovie(relPath);
      return seeded;
    })
    : prefetchPlaybackTarget(relPath, {
      startSec, windowBytes, sidecars, signal: abort.signal,
      nextEpisode: priority === "episode",
      memoryOnly: priority === "tv-episode",
    });
  const completed = run.then((ok) => {
    if (abort.signal.aborted) {
      if (historyEntry) historyEntry.bytes = Math.min(historyEntry.bytes, 16 * 1024 * 1024);
      return false;
    }
    const served = historyEntry ? takeCacheServed?.(relPath) : undefined;
    if (historyEntry && served?.bytes) refundCachedReads(historyEntry, served, ok);
    if (activeJob !== job) return false;
    activeJob = null;
    if (job.upgrade) {
      runPrefetch(relPath, job.upgrade.startSec, job.priority, job.upgrade.sidecars);
    } else if (!ok && job.priority !== "play") {
      failedUntil.set(relPath, Date.now() + FAILURE_COOLDOWN_MS);
    }
    if (waitingPeek && !activeJob) requestMoviePrefetch(waitingPeek, "peek");
    scheduleNextBackground(BACKGROUND_GAP_MS);
    return ok;
  });
  if (!tvEpisode) return false;
  job.tvReady = new Promise((resolve) => {
    const onAbort = () => resolve(false);
    abort.signal.addEventListener("abort", onAbort, { once: true });
    void completed.then((ready) => {
      abort.signal.removeEventListener("abort", onAbort);
      resolve(ready);
    });
  });
  return job.tvReady;
}

function scheduleNextBackground(delayMs: number): void {
  if (backgroundTimer || activeJob || !backgroundQueue.length || hasActivePlayback() || isPlaybackBackedOff()) return;
  backgroundTimer = setTimeout(() => {
    backgroundTimer = null;
    if (hasActivePlayback() || activeJob || isPlaybackBackedOff()) return;
    const files = getLibrarySnapshot().files;
    while (backgroundQueue.length > 0 && !activeJob && !backgroundTimer) {
      const { path, priority } = backgroundQueue.shift()!;
      const item = files.find((entry) => entry.Path === path);
      const override = getOverride(path);
      if (!item || getLocalLibraryEntry(path) || override?.archived || isCoolingDown(path)) continue;
      if (priority === "seed") {
        if (!isOnBattery() && !isMovieSeeded(item)) runPrefetch(path, 0, priority, []);
      } else if (priority === "favorite") {
        if (override?.favorite) runPrefetch(path, 0, priority, []);
      } else {
        // Match the shelf: a title stopped in the first 10 s still resumes (from 0).
        const progress = getProgress(path);
        if (path === lastPlayed) continue;
        if (getResumePoint(progress) <= 0 && (!upNextPaths.has(path) || progress?.watched)) continue;
        runPrefetch(path, getResumeStart(progress), priority, findSidecarSubtitles(path, files).map((sub) => sub.relPath));
      }
    }
  }, delayMs);
  backgroundTimer.unref();
}

/**
 * Requests an in-memory prefetch for a specific Drive movie (`relPath` must already be sanitized).
 * Silently skips local movies, missing snapshot items, or when another movie is playing (unless `play`).
 */
export function requestMoviePrefetch(
  relPath: string,
  priority: PrefetchPriority,
  startOverride?: number,
): boolean | Promise<boolean> {
  if (!relPath) return false;
  if (priority !== "play" && priority !== "episode" && priority !== "tv-episode" && hasActivePlayback()) return false;
  if (getLocalLibraryEntry(relPath)) return false;
  const libraryFiles = getLibrarySnapshot().files;
  const item = libraryFiles.find((entry) => entry.Path === relPath);
  if (!item || !isVideoName(item.Name)) return false;
  const startSec = priority === "tv-episode" ? 0
    : startOverride !== undefined ? Math.max(0, startOverride) : getResumeStart(getProgress(relPath));
  const sidecars = priority === "tv-episode" ? [] : findSidecarSubtitles(relPath, libraryFiles).map((sub) => sub.relPath);
  waitingPeek = null;
  if (priority === "play") {
    clearBackgroundTimer();
    backgroundQueue = [];
  }
  return runPrefetch(relPath, startSec, priority, sidecars);
}

/** Only a lead episode may compete with playback, and only while the player has headroom. */
export function prefetchNextEpisode(path: string): () => void {
  requestMoviePrefetch(path, "episode");
  const job = activeJob;
  return () => {
    if (job && activeJob === job && job.relPath === path && job.priority === "episode") {
      cancelSpeculativeMoviePrefetch(path);
    }
  };
}

/** Closing a player should not immediately download another large window for that movie. */
export function noteMoviePlayed(relPath: string): void {
  lastPlayed = relPath;
}

interface ShelfItem {
  path: string;
  name: string;
  progress: MovieProgress | null | undefined;
  episode: EpisodeInfo | null;
}

/**
 * What is worth preloading, most recent first: everything in Continue Watching, then the next episode
 * of each started show without a resumable one. Mirrors nextEpisode and continueWatching in shows.js.
 */
function continueShelf(items: ShelfItem[]): Array<{ path: string; at: string; upNext: boolean }> {
  const playedAt = (item: ShelfItem) => item.progress?.lastPlayedAt || "";
  const resumable = (item: ShelfItem) => getResumePoint(item.progress) > 0;
  const shelf = items.filter((item) => !item.episode && resumable(item))
    .map((item) => ({ path: item.path, at: playedAt(item), upNext: false }));
  // A yearless episode joins the one show that has the same name and a year.
  const yeared = new Map<string, Set<string>>();
  for (const { episode } of items) {
    if (!episode?.showYear) continue;
    const base = makeShowKey(episode.show);
    yeared.set(base, (yeared.get(base) ?? new Set()).add(episode.showKey));
  }
  const shows = new Map<string, Array<ShelfItem & { episode: EpisodeInfo }>>();
  for (const item of items) {
    if (!item.episode) continue;
    const { showKey } = item.episode;
    const joined = yeared.get(showKey);
    const key = joined?.size === 1 ? [...joined][0] : showKey;
    const list = shows.get(key) ?? [];
    list.push({ ...item, episode: item.episode });
    shows.set(key, list);
  }
  const seasonOrder = (season: number) => season === 0 ? Number.MAX_SAFE_INTEGER : season;
  for (const episodes of shows.values()) {
    const showAt = episodes.reduce((at, item) => playedAt(item) > at ? playedAt(item) : at, "");
    if (!showAt) continue;
    const resume = episodes.filter(resumable).sort((a, b) => playedAt(b).localeCompare(playedAt(a)))[0];
    if (resume) {
      shelf.push({ path: resume.path, at: playedAt(resume) || showAt, upNext: false });
      continue;
    }
    episodes.sort((a, b) => seasonOrder(a.episode.season) - seasonOrder(b.episode.season) || a.episode.episode - b.episode.episode ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const regular = episodes.filter((item) => item.episode.season !== 0);
    const order = regular.length ? regular : episodes;
    let last = -1;
    order.forEach((item, i) => {
      if (playedAt(item) && playedAt(item) >= (last < 0 ? "" : playedAt(order[last]))) last = i;
    });
    const unwatched = (item: ShelfItem) => !item.progress?.watched;
    const next = order.slice(last + 1).find(unwatched) ?? order.find(unwatched) ?? episodes.find(unwatched);
    if (next) shelf.push({ path: next.path, at: showAt, upNext: true });
  }
  return shelf.sort((a, b) => Number(a.upNext) - Number(b.upNext) || b.at.localeCompare(a.at));
}

/** Rebuild the idle queue from the current shelf membership, without restarting warm movies. */
export function scheduleContinueWatchingPrefetch(): void {
  if (hasActivePlayback()) return;
  const plan = prefetchMemoryPlan();
  const files = getLibrarySnapshot().files;
  const shelfItems: ShelfItem[] = [];
  const favorites: Array<{ path: string; title: string }> = [];
  for (const item of files) {
    if (!isVideoName(item.Name) || getLocalLibraryEntry(item.Path)) continue;
    const override = getOverride(item.Path);
    if (override?.archived) continue;
    const episode = resolveEpisode(item.Path, override?.media);
    shelfItems.push({ path: item.Path, name: item.Name, progress: getProgress(item.Path), episode });
    if (override?.favorite && !episode) {
      favorites.push({ path: item.Path, title: override.title || item.Name });
    }
  }
  // Local episodes need no preload, but one can be the next in its show.
  for (const local of getLocalLibraryItemsWithStatus()) {
    const override = getOverride(local.path);
    const episode = resolveEpisode(local.path, override?.media);
    if (episode && !override?.archived) shelfItems.push({ path: local.path, name: local.name, progress: getProgress(local.path), episode });
  }
  const shelf = continueShelf(shelfItems).filter((entry) => !getLocalLibraryEntry(entry.path)).slice(0, plan.continueCount);
  upNextPaths = new Set(shelf.filter((entry) => entry.upNext).map((entry) => entry.path));
  favorites.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }));
  const continuing = new Set(shelf.map((entry) => entry.path));
  const favoritePaths = favorites.map((entry) => entry.path);
  updatePrefetchPriorities(continuing, new Set(favoritePaths), files);
  backgroundQueue = [];
  if (isPlaybackBackedOff()) return;
  for (const path of continuing) {
    if (path !== lastPlayed) backgroundQueue.push({ path, priority: "continue" });
  }
  for (const path of favoritePaths.filter((path) => !continuing.has(path) || path === lastPlayed).slice(0, plan.favoriteCount)) {
    backgroundQueue.push({ path, priority: "favorite" });
  }
  // Then store every other movie's start in the shared cache, newest first, so any cold Play
  // can start from the bucket. Episodes stay out, like Favorites. Skip while on battery power
  // and skip movies confirmed in the shared cache within the last day.
  if (isSharedCacheEnabled() && !isOnBattery()) {
    const seeds = files.filter((item) => isVideoName(item.Name) && !getLocalLibraryEntry(item.Path) &&
      !continuing.has(item.Path) && !isMovieSeeded(item) && !getOverride(item.Path)?.archived &&
      !resolveEpisode(item.Path, getOverride(item.Path)?.media));
    seeds.sort((a, b) => String(b.ModTime || "").localeCompare(String(a.ModTime || "")));
    for (const item of seeds) backgroundQueue.push({ path: item.Path, priority: "seed" });
  }
  // Newly queued Continue Watching or Favorites work goes ahead of a seed in progress.
  if (activeJob?.origin === "seed" && backgroundQueue.some((entry) => entry.priority !== "seed")) {
    backgroundQueue.push({ path: activeJob.relPath, priority: "seed" });
    activeJob.abort.abort();
    activeJob = null;
  }
  scheduleNextBackground(BACKGROUND_START_DELAY_MS);
}

export function cancelTvEpisodePrefetch(relPath: string): void {
  if (activeJob?.relPath !== relPath || activeJob.priority !== "tv-episode") return;
  activeJob.abort.abort();
  activeJob = null;
  scheduleNextBackground(BACKGROUND_GAP_MS);
}

/** Cancels a speculative page/hover prefetch (e.g. when leaving a movie page immediately). */
export function cancelSpeculativeMoviePrefetch(relPath?: string): void {
  waitingPeek = null;
  if (!activeJob || activeJob.priority === "play") return;
  if (relPath !== undefined && activeJob.relPath !== relPath) return;
  if (activeJob.origin === "continue" || activeJob.origin === "favorite" || activeJob.origin === "seed") {
    activeJob.priority = activeJob.origin;
    activeJob.upgrade = undefined;
    return;
  }
  activeJob.abort.abort();
  activeJob = null;
  scheduleNextBackground(BACKGROUND_GAP_MS);
}

/** Cancels every speculative prefetch and pending background queue (and optionally an in-flight play prefetch). */
export function cancelAllSpeculativePrefetches(includePlay = false): void {
  clearBackgroundTimer();
  backgroundQueue = [];
  waitingPeek = null;
  if (seedSaveTimer) flushPersistedSeeds();
  if (includePlay && hasPendingPlayStart) {
    hasPendingPlayStart = false;
    clearPendingPlayStart?.();
  }
  if (activeJob && (includePlay || activeJob.priority !== "play")) {
    activeJob.abort.abort();
    activeJob = null;
  }
}

/** Resets session state (for tests). */
export function resetPrefetchCoordinator(): void {
  if (seedSaveTimer) {
    clearTimeout(seedSaveTimer);
    seedSaveTimer = null;
  }
  cancelAllSpeculativePrefetches(true);
  hasPendingPlayStart = false;
  lastPlayed = undefined;
  failedUntil.clear();
  lastSpeculativeStartAt.clear();
  speculativeHistory.length = 0;
  upNextPaths.clear();
  seeded.clear();
  persistedSeeds = null;
  batteryChecker = () => false;
}
