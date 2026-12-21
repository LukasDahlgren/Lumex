import path from "node:path";
import { resolveEpisode } from "../shared/episodes";
import { getProgress } from "./cloud-sync";
import { getDataDir, VIDEO_EXTS } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { prefetchMemoryPlan } from "./playback-memory";
import { HEAD_CACHE_BYTES, MAX_CUES_CACHE_BYTES } from "./playback-range-cache";
import { tracePlayback } from "./playback-trace";
import { hasActivePlayers } from "./player";
import { clearPendingPlayStart, hasCachedPrefetchTarget, isPlaybackBackedOff, notePlayPrefetchStart, prefetchPlaybackTarget, seedPlaybackTarget, takeDiskServedBytes, updatePrefetchPriorities } from "./rclone";
import { isSharedCacheEnabled } from "./shared-cache";
import { sharingActivity } from "./sharing-activity";
import { getResumePoint, getResumeStart } from "./resume-position";
import { findSidecarSubtitles } from "./sidecar-subtitles";
import { getLibrarySnapshot, getLocalLibraryEntry, getOverride } from "./store";

export type PrefetchPriority = "play" | "episode" | "tv-episode" | "page" | "hover" | "continue" | "favorite" | "seed";
type BackgroundPriority = "continue" | "favorite" | "seed";

const PRIORITY_RANK: Record<PrefetchPriority, number> = {
  /** Fills the shared cache for the rest of the library; anything else interrupts it. */
  seed: -1,
  favorite: 0,
  continue: 1,
  "tv-episode": 2,
  hover: 3,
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
/** Re-verify persisted shared-cache seed entries after this long in case the bucket LRU evicted them. */
const SEED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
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
/** Movies whose header and start window are already in the shared cache this session. */
const seeded = new Set<string>();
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
  if (seeded.has(item.Path)) return true;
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
  seeded.add(relPath);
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

function speculativeDelay(relPath: string, estimatedBytes: number): number {
  const now = Date.now();
  const prev = lastSpeculativeStartAt.get(relPath);
  if (prev !== undefined && now - prev < SPECULATIVE_REPREFETCH_MIN_MS) return prev + SPECULATIVE_REPREFETCH_MIN_MS - now;
  pruneSpeculativeHistory(now);

  let totalBytes = 0;
  for (const entry of speculativeHistory) totalBytes += entry.bytes;
  if (speculativeHistory.length >= MAX_SPECULATIVE_STARTS_PER_WINDOW || totalBytes + estimatedBytes > MAX_SPECULATIVE_BYTES_PER_WINDOW) {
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

/** The allowance guards Drive, so give back what the host cache on this disk served. */
function refundDiskReads(entry: { at: number; bytes: number }, servedBytes: number, fullBytes: number): void {
  entry.bytes = Math.max(0, entry.bytes - servedBytes);
  const at = speculativeHistory.indexOf(entry);
  if (servedBytes >= fullBytes && at >= 0) speculativeHistory.splice(at, 1);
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

  // Take ownership BEFORE testing coverage. Even if the window looks warm, a pending fill
  // (including sidecars) must survive page teardown and final playback confirmation.
  if (activeJob) {
    if (PRIORITY_RANK[priority] < PRIORITY_RANK[activeJob.priority]) return false;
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
    let delay = speculativeDelay(relPath, windowBytes + headerBytes);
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
  if (historyEntry) takeDiskServedBytes?.(relPath); // Forget what earlier reads left.
  const run = priority === "seed"
    ? seedPlaybackTarget(relPath, { windowBytes, signal: abort.signal }).then((result) => {
      tracePlayback(`prefetch (seed): ${result} ${relPath}`);
      if (result !== "skipped") recordSeededMovie(relPath);
      return result !== "skipped";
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
    const served = historyEntry ? takeDiskServedBytes?.(relPath) ?? 0 : 0;
    if (historyEntry && served > 0) refundDiskReads(historyEntry, served, windowBytes || HEAD_CACHE_BYTES);
    if (activeJob !== job) return false;
    activeJob = null;
    if (job.upgrade) {
      runPrefetch(relPath, job.upgrade.startSec, job.priority, job.upgrade.sidecars);
    } else if (!ok && job.priority !== "play") {
      failedUntil.set(relPath, Date.now() + FAILURE_COOLDOWN_MS);
    }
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
        if (getResumePoint(progress) <= 0 || path === lastPlayed) continue;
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

/** Rebuild the idle queue from the current shelf membership, without restarting warm movies. */
export function scheduleContinueWatchingPrefetch(): void {
  if (hasActivePlayback()) return;
  const plan = prefetchMemoryPlan();
  const files = getLibrarySnapshot().files;
  const resumes: Array<{ path: string; lastPlayedAt: string }> = [];
  const favorites: Array<{ path: string; title: string }> = [];
  for (const item of files) {
    if (!isVideoName(item.Name) || getLocalLibraryEntry(item.Path)) continue;
    const override = getOverride(item.Path);
    if (override?.archived) continue;
    const progress = getProgress(item.Path);
    if (getResumePoint(progress) > 0) {
      resumes.push({ path: item.Path, lastPlayedAt: progress?.lastPlayedAt || "" });
    }
    if (override?.favorite && !resolveEpisode(item.Path, override.media)) {
      favorites.push({ path: item.Path, title: override.title || item.Name });
    }
  }
  resumes.sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt));
  favorites.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }));
  const continuing = new Set(resumes.slice(0, plan.continueCount).map((entry) => entry.path));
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
  // and skip movies already confirmed in the persisted 7-day seed cache.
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
  seeded.clear();
  persistedSeeds = null;
  batteryChecker = () => false;
}
