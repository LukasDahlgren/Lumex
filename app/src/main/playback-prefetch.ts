import { getProgress } from "./cloud-sync";
import { VIDEO_EXTS } from "./config";
import { prefetchMemoryPlan } from "./playback-memory";
import { tracePlayback } from "./playback-trace";
import { hasActivePlayers } from "./player";
import { hasCachedPrefetchTarget, isPlaybackBackedOff, pinPrefetchTarget, prefetchPlaybackTarget } from "./rclone";
import { getResumeStart } from "./resume-position";
import { findSidecarSubtitles } from "./sidecar-subtitles";
import { getLibrarySnapshot, getLocalLibraryEntry, getOverride } from "./store";

export type PrefetchPriority = "play" | "page" | "hover" | "continue";

const PRIORITY_RANK: Record<PrefetchPriority, number> = {
  continue: 1,
  hover: 2,
  page: 3,
  play: 4,
};

/** How long to wait before retrying a path whose speculative prefetch failed. */
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
/** Initial delay before background Continue Watching pre-warming so startup UI/posters settle. */
const CONTINUE_START_DELAY_MS = 1_500;
/** Human-paced pause between sequential background Continue Watching prefetches. */
const CONTINUE_GAP_MS = 900;
/** Rolling cap on speculative prefetches (excluding confirmed "play") so rapid hovering can never burn quota. */
const SPECULATIVE_WINDOW_MS = 10 * 60 * 1000;
const MAX_SPECULATIVE_STARTS_PER_WINDOW = 12;
const MAX_SPECULATIVE_BYTES_PER_WINDOW = 512 * 1024 * 1024;
/** Minimum gap before re-starting a speculative prefetch for the same movie (blocks hover ping-pong). */
const SPECULATIVE_REPREFETCH_MIN_MS = 30_000;

interface ActiveJob {
  relPath: string;
  startSec: number;
  priority: PrefetchPriority;
  abort: AbortController;
}

let activeJob: ActiveJob | null = null;
let continueQueue: string[] = [];
let continueTimer: NodeJS.Timeout | null = null;
/** Background Continue Watching paths already attempted this session (prevents looping). */
const attemptedContinue = new Set<string>();
const playedInSession = new Set<string>();
const failedUntil = new Map<string, number>();
const lastSpeculativeStartAt = new Map<string, number>();
const speculativeHistory: Array<{ at: number; bytes: number }> = [];

function pruneSpeculativeHistory(now: number): void {
  const cutoff = now - SPECULATIVE_WINDOW_MS;
  while (speculativeHistory.length > 0 && speculativeHistory[0].at < cutoff) {
    speculativeHistory.shift();
  }
}

function canStartSpeculativePrefetch(relPath: string, estimatedBytes: number): boolean {
  const now = Date.now();
  const prev = lastSpeculativeStartAt.get(relPath);
  if (prev !== undefined && now - prev < SPECULATIVE_REPREFETCH_MIN_MS) return false;
  pruneSpeculativeHistory(now);
  if (speculativeHistory.length >= MAX_SPECULATIVE_STARTS_PER_WINDOW) return false;
  let totalBytes = 0;
  for (const entry of speculativeHistory) totalBytes += entry.bytes;
  if (totalBytes + estimatedBytes > MAX_SPECULATIVE_BYTES_PER_WINDOW) return false;
  return true;
}

function recordSpeculativePrefetch(relPath: string, estimatedBytes: number): { at: number; bytes: number } {
  const now = Date.now();
  lastSpeculativeStartAt.set(relPath, now);
  pruneSpeculativeHistory(now);
  const entry = { at: now, bytes: estimatedBytes };
  speculativeHistory.push(entry);
  return entry;
}

function isVideoName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && VIDEO_EXTS.has(name.slice(dot).toLowerCase());
}

function clearContinueTimer(): void {
  if (continueTimer) {
    clearTimeout(continueTimer);
    continueTimer = null;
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

function runPrefetch(relPath: string, startSec: number, priority: PrefetchPriority, sidecars: string[]): void {
  if (isPlaybackBackedOff()) {
    clearContinueTimer();
    continueQueue = [];
    return;
  }
  if (priority !== "play" && hasActivePlayers()) return;
  if (priority !== "play" && isCoolingDown(relPath)) return;

  const plan = prefetchMemoryPlan();
  const windowBytes = plan.windowMiB * 1024 * 1024;
  // Already completely warm in RAM: pin if Continue Watching and skip without disturbing any active job.
  if (hasCachedPrefetchTarget(relPath, startSec, windowBytes, sidecars)) {
    if (priority === "continue") {
      attemptedContinue.add(relPath);
      pinPrefetchTarget(relPath);
      if (continueQueue.length > 0) scheduleNextContinue(CONTINUE_GAP_MS);
    }
    return;
  }

  if (activeJob) {
    // Already prefetching the exact same movie and region: upgrade priority and let it finish.
    if (activeJob.relPath === relPath && Math.abs(activeJob.startSec - startSec) <= 2) {
      if (PRIORITY_RANK[priority] > PRIORITY_RANK[activeJob.priority]) activeJob.priority = priority;
      return;
    }
    // Never interrupt a higher-priority job (e.g. a live Play or open movie page).
    if (PRIORITY_RANK[priority] < PRIORITY_RANK[activeJob.priority]) return;
  }

  let historyEntry: { at: number; bytes: number } | undefined;
  if (priority !== "play") {
    const estimatedBytes = windowBytes + 5 * 1024 * 1024;
    if (!canStartSpeculativePrefetch(relPath, estimatedBytes)) {
      tracePlayback(`prefetch (${priority}): skipped ${relPath} (speculative quota guard)`);
      return;
    }
    historyEntry = recordSpeculativePrefetch(relPath, estimatedBytes);
  }

  if (activeJob) {
    activeJob.abort.abort();
    activeJob = null;
  }
  if (priority === "continue") attemptedContinue.add(relPath);

  const abort = new AbortController();
  const job: ActiveJob = { relPath, startSec, priority, abort };
  activeJob = job;
  tracePlayback(`prefetch (${priority}): starting ${relPath} at ${Math.round(startSec)}s (window ${plan.windowMiB} MiB)`);
  void prefetchPlaybackTarget(relPath, {
    startSec,
    windowBytes,
    sidecars,
    pinned: priority === "continue",
    signal: abort.signal,
  }).then((ok) => {
    if (activeJob === job) activeJob = null;
    if (abort.signal.aborted && historyEntry) {
      // Aborted early: cap its budget charge rather than charging a full window.
      historyEntry.bytes = Math.min(historyEntry.bytes, 16 * 1024 * 1024);
    }
    if (abort.signal.aborted && priority === "continue" && !playedInSession.has(relPath)) {
      // Preempted by a page/hover/play before finishing: allow Continue Watching to finish warming it later.
      attemptedContinue.delete(relPath);
    }
    if (!ok && !abort.signal.aborted && priority !== "play") {
      failedUntil.set(relPath, Date.now() + FAILURE_COOLDOWN_MS);
      // Stop the Continue Watching queue on any failure rather than retrying additional titles.
      clearContinueTimer();
      continueQueue = [];
      return;
    }
    if (!abort.signal.aborted && priority === "continue" && continueQueue.length > 0 && !isPlaybackBackedOff()) {
      scheduleNextContinue(CONTINUE_GAP_MS);
    }
  });
}

function scheduleNextContinue(delayMs: number): void {
  clearContinueTimer();
  if (!continueQueue.length || hasActivePlayers()) return;
  continueTimer = setTimeout(() => {
    continueTimer = null;
    if (hasActivePlayers() || activeJob) return;
    while (continueQueue.length > 0) {
      const nextPath = continueQueue.shift()!;
      if (attemptedContinue.has(nextPath) || isCoolingDown(nextPath)) continue;
      const libraryFiles = getLibrarySnapshot().files;
      const item = libraryFiles.find((entry) => entry.Path === nextPath);
      if (!item || getLocalLibraryEntry(nextPath) || getOverride(nextPath)?.archived) continue;
      const startSec = getResumeStart(getProgress(nextPath));
      if (startSec <= 0) continue;
      const sidecars = findSidecarSubtitles(nextPath, libraryFiles).map((sub) => sub.relPath);
      runPrefetch(nextPath, startSec, "continue", sidecars);
      return;
    }
  }, delayMs);
  continueTimer.unref();
}

/**
 * Requests an in-memory prefetch for a specific Drive movie (`relPath` must already be sanitized).
 * Silently skips local movies, missing snapshot items, or when another movie is playing (unless `play`).
 */
export function requestMoviePrefetch(
  relPath: string,
  priority: PrefetchPriority,
  startOverride?: number,
): void {
  if (!relPath) return;
  if (priority !== "play" && hasActivePlayers()) return;
  if (getLocalLibraryEntry(relPath)) return;
  const libraryFiles = getLibrarySnapshot().files;
  const item = libraryFiles.find((entry) => entry.Path === relPath);
  if (!item || !isVideoName(item.Name)) return;
  const startSec = startOverride !== undefined ? Math.max(0, startOverride) : getResumeStart(getProgress(relPath));
  const sidecars = findSidecarSubtitles(relPath, libraryFiles).map((sub) => sub.relPath);
  if (priority === "play") {
    // Pause background Continue Watching while a confirmed Play is starting, and mark this movie
    // as already handled so closing it does not trigger an immediate Continue Watching re-prefetch.
    playedInSession.add(relPath);
    attemptedContinue.add(relPath);
    clearContinueTimer();
    continueQueue = [];
  }
  runPrefetch(relPath, startSec, priority, sidecars);
}

/**
 * Queues the top `prefetchMemoryPlan().continueCount` Drive movies from Continue Watching for
 * one-shot sequential pre-warming in RAM. Safe to call repeatedly: each movie runs at most once per session.
 */
export function scheduleContinueWatchingPrefetch(): void {
  if (hasActivePlayers() || isPlaybackBackedOff()) return;
  const limit = prefetchMemoryPlan().continueCount;
  if (limit <= 0) return;
  const libraryFiles = getLibrarySnapshot().files;
  const candidates: Array<{ path: string; lastPlayedAt: string }> = [];
  for (const item of libraryFiles) {
    if (!isVideoName(item.Name)) continue;
    if (getLocalLibraryEntry(item.Path)) continue;
    if (getOverride(item.Path)?.archived) continue;
    const progress = getProgress(item.Path);
    if (getResumeStart(progress) <= 0) continue;
    candidates.push({ path: item.Path, lastPlayedAt: progress?.lastPlayedAt || "" });
  }
  candidates.sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt));
  const selected = candidates
    .slice(0, limit)
    .map((entry) => entry.path)
    .filter((moviePath) => !attemptedContinue.has(moviePath) && !isCoolingDown(moviePath));
  if (!selected.length) return;
  continueQueue = selected;
  if (!activeJob && !continueTimer) {
    scheduleNextContinue(CONTINUE_START_DELAY_MS);
  }
}

/** Cancels a speculative page/hover prefetch (e.g. when leaving a movie page immediately). */
export function cancelSpeculativeMoviePrefetch(relPath?: string): void {
  if (!activeJob || activeJob.priority === "play") return;
  if (relPath !== undefined && activeJob.relPath !== relPath) return;
  activeJob.abort.abort();
  activeJob = null;
}

/** Cancels every speculative prefetch and pending background queue (and optionally an in-flight play prefetch). */
export function cancelAllSpeculativePrefetches(includePlay = false): void {
  clearContinueTimer();
  continueQueue = [];
  if (activeJob && (includePlay || activeJob.priority !== "play")) {
    activeJob.abort.abort();
    activeJob = null;
  }
}

/** Resets session state (for tests). */
export function resetPrefetchCoordinator(): void {
  clearContinueTimer();
  continueQueue = [];
  attemptedContinue.clear();
  playedInSession.clear();
  failedUntil.clear();
  lastSpeculativeStartAt.clear();
  speculativeHistory.length = 0;
  if (activeJob) {
    activeJob.abort.abort();
    activeJob = null;
  }
}
