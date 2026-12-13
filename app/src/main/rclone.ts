import { diagnosticLog } from "./diagnostic-log";
import { recordDriveCounter } from "./drive-activity";
import { BACKEND_LOST_MESSAGE, MediaDenial, StreamErrors } from "./stream-errors";
import { recordStreamFailure } from "./playback-diagnostics";
import { tracePlayback } from "./playback-trace";
import { mediaCache, sharedCacheUsage, sharedUploadsSettled } from "./shared-cache";
import { HEAD_CACHE_BYTES, PlaybackRangeCache } from "./playback-range-cache";
import { prefetchMemoryPlan } from "./playback-memory";
import { STREAM_RECONNECT_DELAYS_MS, pipeResumable, responseSpan, validRange } from "./playback-resume";
import { spawn, ChildProcess } from "child_process";
import * as crypto from "crypto";
import * as http from "http";
import * as net from "net";
import { queueSync } from "./sync-events";
import { traceDrive, isDriveTraceEnabled } from "./drive-trace";
import { createDriveRequestTrace, isDriveRequestTraceEnabled } from "./drive-request-trace";
import {
  JobStats,
  LibraryCacheFile,
  LibraryRawItem,
  SourceRemoteFile,
  SpaceInfo,
  StorageEntry,
} from "../shared/types";
import {
  DRIVE_REMOTE,
  REMOTE,
  REMOTE_NAME,
  STREAM_IDLE_GRACE_MS,
  VIDEO_EXTS,
  buildVfsPlaybackArgs,
  createRcloneEnv,
  encodeRemotePath,
  findFreePort,
  getResolvedBins,
  isDirectPlayback,
  utcNowIso,
} from "./config";
import {
  getLibrarySnapshot,
  isLumexTempPath,
  migrateMetaCachePath,
  normalizeLibraryItem,
  removeLibraryItem,
  removeMetaCachePath,
  removeOverridePath,
  renameLibraryItem,
  renameOverridePath,
  setCachedSpace,
  setLibrarySnapshot,
} from "./store";

let streamErrors = new StreamErrors();
let playbackStreamError: ((relPath: string, message: string) => void) | null = null;
export function setPlaybackStreamErrorListener(listener: (relPath: string, message: string) => void): void {
  playbackStreamError = listener;
}
let unindexedPlaybackListener: ((relPath: string) => void) | null = null;
/** Called when a confirmed play turns out to be a Matroska file without a seek index. */
export function setUnindexedPlaybackListener(listener: (relPath: string) => void): void {
  unindexedPlaybackListener = listener;
}
let streamServerStartedListener: ((port: number) => void) | null = null;
/** Called with the playback proxy port each time the stream server starts, before rclone is ready. */
export function setStreamServerStartedListener(listener: (port: number) => void): void {
  streamServerStartedListener = listener;
}
let streamPort = 0;
let streamProxyServer: http.Server | null = null;
let streamProc: ChildProcess | null = null;
let streamPid: number | null = null;
let streamBackendPort = 0;
let streamRcdAddr: string | null = null;
let streamRcdAuthHeader: string | null = null;
let streamDirty = false;
let lastStreamActivityMs = 0;
let streamIdleGraceMs = STREAM_IDLE_GRACE_MS;
const activeProxyRequests = new Map<http.ServerResponse, {
  path: string;
  backend: "vfs" | "direct";
  method: string;
  range: string;
}>();
let streamRequestId = 0;
const MEDIA_DENIAL_BACKOFF_MS = 5 * 60 * 1000;
let playbackBackoff: { until: number; reason: MediaDenial["reason"] } | null = null;

// If rclone exits while a movie plays, the playback proxy stays up on the same port and a new rclone
// is started behind it. Requests made meanwhile wait for it, and a response cut off mid-body is
// resumed at the next byte (playback-resume.ts), so the player sees a pause rather than an error.
/** Waits before each restart attempt of one outage. */
const BACKEND_RESTART_DELAYS_MS = [0, 500, 1500, 3000];
/**
 * The whole outage, including each new rclone's start-up. The Windows media broker drops a
 * request that has no response headers after 20 s, and the first range after a restart still
 * has to reach the provider within that.
 */
const BACKEND_RESTART_BUDGET_MS = 10_000;
/** rclone exiting more often than this is not transient; playback stops with an error instead. */
const MAX_BACKEND_RESTARTS = 3;
const BACKEND_RESTART_WINDOW_MS = 10 * 60 * 1000;
/** Paths requested this recently are told when the stream cannot be restored. */
const RECENT_PLAYBACK_MS = 2 * 60 * 1000;
let backendRestarts: number[] = [];
let backendRecovery: { abort: AbortController; done: Promise<boolean> } | null = null;
let activePlayersChecker: () => boolean = () => false;
const recentPlaybackPaths = new Map<string, number>();

interface PlaybackTarget {
  relPath: string;
  encodedName: string;
  /** Only player-issued URLs expire with their movie, including in-flight reads. */
  responses?: Set<http.ServerResponse>;
  /** Distinguishes movie vs sidecar targets for player-session URLs. */
  sessionKind?: "movie" | "subtitle";
}

const tokenToTarget = new Map<string, PlaybackTarget>();
const pathToTokens = new Map<string, Set<string>>();
// In-memory startup caches (header, Cues, start/resume windows) bounded by total RAM budget.
const MAX_RANGE_CACHES = 16;
const IDLE_MEDIA_WINDOW_EVICT_MS = 30 * 60 * 1000;
const MAX_SIDECAR_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_SIDECAR_TOTAL_BYTES = 24 * 1024 * 1024;
const PREFETCH_SIDECAR_TIMEOUT_MS = 10_000;
const MAX_PREFETCH_SIDECARS_PER_MOVIE = 4;
const rangeCaches = new Map<string, PlaybackRangeCache>();
let pinnedRangeCaches: ReadonlySet<string> = new Set();
let favoriteHeaders: ReadonlySet<string> = new Set();
let libraryVersions = new Map<string, LibraryRawItem>();
const activePrefetchCounts = new Map<string, number>();
const recentPrefetchUntil = new Map<string, number>();
const PREFETCH_DENIAL_GRACE_MS = 10_000;
const sidecarCache = new Map<string, { data: Buffer; contentType: string; movieRelPath: string }>();
let sidecarCacheBytes = 0;
let activePrefetches = 0;
let idleCacheEvictTimer: NodeJS.Timeout | null = null;
// Only a confirmed play (or an explicit prefetch) uses the range cache; probes and copied URLs stream directly.
const PLAYBACK_PREFETCH_WINDOW_MS = 60_000;
const prefetchAllowedUntil = new Map<string, number>();

function scheduleIdleMediaWindowEvict(): void {
  if (idleCacheEvictTimer) clearTimeout(idleCacheEvictTimer);
  idleCacheEvictTimer = setTimeout(() => {
    idleCacheEvictTimer = null;
    if (activePlayersChecker() || activePrefetches > 0 || activeProxyRequests.size > 0) {
      scheduleIdleMediaWindowEvict();
      return;
    }
    let freed = 0;
    for (const cache of rangeCaches.values()) freed += cache.evictMediaWindows();
    if (freed > 0) {
      tracePlayback(`stream cache: evicted ${Math.round(freed / (1024 * 1024))} MiB of idle prefetch windows`);
    }
  }, IDLE_MEDIA_WINDOW_EVICT_MS);
  idleCacheEvictTimer.unref();
}

/** Total Buffer bytes currently held across all in-memory movie and sidecar caches. */
export function getPrefetchCacheMemoryBytes(): number {
  let total = sidecarCacheBytes;
  for (const cache of rangeCaches.values()) total += cache.memoryBytes();
  return total;
}

function enforceRangeCacheBudget(protectRelPath?: string): void {
  const budgetBytes = prefetchMemoryPlan().budgetMiB * 1024 * 1024;
  let total = getPrefetchCacheMemoryBytes();
  // Pass 1a: evict large media windows from non-pinned (browsed page/hover) entries first so
  // Continue Watching resumes survive casual library browsing.
  if (total > budgetBytes) {
    for (const [relPath, cache] of rangeCaches) {
      if (total <= budgetBytes) break;
      if (relPath === protectRelPath || cache.inUse || pinnedRangeCaches.has(relPath)) continue;
      total -= cache.evictMediaWindows();
    }
  }
  // Pass 1b: if still over budget, evict media windows from oldest pinned entries (keeping header + Cues).
  if (total > budgetBytes) {
    for (const [relPath, cache] of rangeCaches) {
      if (total <= budgetBytes) break;
      if (relPath === protectRelPath || cache.inUse || !pinnedRangeCaches.has(relPath)) continue;
      total -= cache.evictMediaWindows();
    }
  }
  // Keep compact Favorite headers and indexes even after their large page windows are gone.
  // Stable sort preserves least-recently-used order within each priority.
  const rank = (path: string) => favoriteHeaders.has(path) ? 2 : pinnedRangeCaches.has(path) ? 1 : 0;
  if (total <= budgetBytes && rangeCaches.size <= MAX_RANGE_CACHES) return;
  for (const [relPath, cache] of [...rangeCaches].sort(([a], [b]) => rank(a) - rank(b))) {
    if (total <= budgetBytes && rangeCaches.size <= MAX_RANGE_CACHES) break;
    if (relPath === protectRelPath || cache.inUse) continue;
    disposeRangeCache(relPath);
    total = getPrefetchCacheMemoryBytes();
  }
}

/** Lets the proxy cache the start of `relPath` and prefetch its index for a play that was just confirmed. */
export function allowPlaybackPrefetch(relPath: string): void {
  const clean = normalizePlaybackRelPath(relPath);
  if (clean) prefetchAllowedUntil.set(clean, Date.now() + PLAYBACK_PREFETCH_WINDOW_MS);
}

function isConfirmedPlayback(relPath: string): boolean {
  const until = prefetchAllowedUntil.get(relPath);
  if (until !== undefined && until <= Date.now()) prefetchAllowedUntil.delete(relPath);
  if (until !== undefined && until > Date.now()) return true;
  // Keep cold-seek capture working throughout an active play session (even after >60 s or pause).
  return activePlayersChecker() && pathToTokens.has(relPath);
}

/** Refresh shelf membership without touching warm bytes. A new library snapshot can replace a
 * movie or subtitle at the same path, including while the streaming backend is idle. */
export function updatePrefetchPriorities(
  continuing: ReadonlySet<string>, favorites: ReadonlySet<string>, files: LibraryRawItem[],
): void {
  pinnedRangeCaches = continuing;
  favoriteHeaders = favorites;
  const next = new Map(files.map((item) => [item.Path, item]));
  for (const path of [...rangeCaches.keys(), ...sidecarCache.keys()]) {
    const prev = libraryVersions.get(path);
    const item = next.get(path);
    if (prev && (!item || prev.Size !== item.Size || prev.ModTime !== item.ModTime || prev.ID !== item.ID)) {
      disposeRangeCache(path);
    }
  }
  libraryVersions = next;
}

function usesRangeCache(relPath: string): boolean {
  if (isConfirmedPlayback(relPath)) return true;
  return rangeCaches.has(relPath);
}

/** True when a recent Drive/provider quota or rate-limit refusal has paused media reads globally. */
export function isPlaybackBackedOff(): boolean {
  return Boolean(playbackBackoffError());
}

/** True when header, Cues, window, and sidecars for `(relPath, startSec, windowBytes)` are already in RAM. */
export function hasCachedPrefetchTarget(
  relPath: string,
  startSec = 0,
  windowBytes?: number,
  sidecars?: readonly string[],
): boolean {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return false;
  const cache = rangeCaches.get(clean);
  if (!cache) return false;
  const targetBytes = windowBytes ?? prefetchMemoryPlan().windowMiB * 1024 * 1024;
  if (!cache.hasCachedTarget(startSec, targetBytes)) return false;
  if (sidecars?.length) {
    for (const sub of sidecars.slice(0, MAX_PREFETCH_SIDECARS_PER_MOVIE)) {
      const cleanSub = normalizePlaybackRelPath(sub);
      if (cleanSub && !sidecarCache.has(cleanSub)) return false;
    }
  }
  return true;
}

function rangeCacheFor(target: PlaybackTarget): PlaybackRangeCache {
  let cache = rangeCaches.get(target.relPath);
  if (cache) {
    rangeCaches.delete(target.relPath);
  } else {
    const relPath = target.relPath;
    cache = new PlaybackRangeCache(
      (start, end, options) => openBackendRange(relPath, start, end, options),
      relPath,
      () => unindexedPlaybackListener?.(relPath),
      () => enforceRangeCacheBudget(relPath),
    );
  }
  rangeCaches.set(target.relPath, cache);
  scheduleIdleMediaWindowEvict();
  enforceRangeCacheBudget(target.relPath);
  return cache;
}

function disposeRangeCache(relPath?: string): void {
  for (const [path, cache] of [...rangeCaches]) {
    if (relPath !== undefined && path !== relPath) continue;
    rangeCaches.delete(path);
    cache.dispose();
  }
  if (relPath === undefined) {
    prefetchAllowedUntil.clear();
    sidecarCache.clear();
    sidecarCacheBytes = 0;
    if (idleCacheEvictTimer) { clearTimeout(idleCacheEvictTimer); idleCacheEvictTimer = null; }
  } else {
    prefetchAllowedUntil.delete(relPath);
    for (const [subPath, sidecar] of [...sidecarCache]) {
      if (subPath === relPath || sidecar.movieRelPath === relPath) {
        sidecarCache.delete(subPath);
        sidecarCacheBytes = Math.max(0, sidecarCacheBytes - sidecar.data.length);
      }
    }
  }
}

function detachRangeCacheStreams(): void {
  for (const cache of rangeCaches.values()) cache.detachBackendStreams();
}

function rememberSidecar(clean: string, movieRelPath: string, data: Buffer, contentType: string): void {
  if (sidecarCache.has(clean)) return;
  while (sidecarCacheBytes + data.length > MAX_SIDECAR_TOTAL_BYTES && sidecarCache.size > 0) {
    const oldestKey = sidecarCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = sidecarCache.get(oldestKey);
    sidecarCache.delete(oldestKey);
    if (oldest) sidecarCacheBytes = Math.max(0, sidecarCacheBytes - oldest.data.length);
  }
  if (data.length <= MAX_SIDECAR_TOTAL_BYTES) {
    sidecarCache.set(clean, { data, contentType, movieRelPath });
    sidecarCacheBytes += data.length;
    tracePlayback(`stream cache: cached sidecar subtitle (${Math.round(data.length / 1024)} KiB) in memory`);
  }
}

async function prefetchSidecarFile(relPath: string, movieRelPath: string, signal?: AbortSignal): Promise<void> {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean || sidecarCache.has(clean) || signal?.aborted || playbackBackoffError()) return;
  let response: http.IncomingMessage | undefined;
  let timer: NodeJS.Timeout | undefined;
  const onAbort = () => response?.destroy();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const item = libraryVersions.get(clean);
    const shared = mediaCache(item);
    if (shared && shared.size <= MAX_SIDECAR_CACHE_BYTES) {
      const data = await shared.read("subtitle", 0, shared.size, signal);
      if (signal?.aborted || libraryVersions.get(clean) !== item) return;
      if (data?.length === shared.size) {
        rememberSidecar(clean, movieRelPath, data, "application/octet-stream");
        return;
      }
    }
    response = await openBackendRange(clean, 0, MAX_SIDECAR_CACHE_BYTES - 1, {
      signal,
      timeoutMs: PREFETCH_SIDECAR_TIMEOUT_MS,
    });
    response.on("error", () => {});
    const totalSize = validRange(response, 0, undefined);
    if (signal?.aborted || totalSize === undefined || totalSize <= 0 || totalSize > MAX_SIDECAR_CACHE_BYTES) {
      response.destroy();
      return;
    }
    const contentType = typeof response.headers["content-type"] === "string"
      ? response.headers["content-type"]
      : "application/octet-stream";
    timer = setTimeout(() => response?.destroy(), PREFETCH_SIDECAR_TIMEOUT_MS);
    timer.unref();
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      if (signal?.aborted) { response.destroy(); return; }
      received += chunk.length;
      if (received > totalSize) { response.destroy(); return; }
      chunks.push(chunk);
    }
    if (received !== totalSize || signal?.aborted) return;
    const data = Buffer.concat(chunks, totalSize);
    if (shared?.size === totalSize) shared.write("subtitle", 0, data);
    rememberSidecar(clean, movieRelPath, data, contentType);
  } catch {
    response?.destroy();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface PrefetchTargetOptions {
  /** Expected playback start position in seconds (0 for beginning). */
  startSec?: number;
  /** Override media window size in bytes (defaults to RAM-scaled prefetchMemoryPlan().windowMiB). */
  windowBytes?: number;
  /** Optional relative paths of sidecar subtitle files to cache alongside the movie. */
  sidecars?: readonly string[];
  /** Cancels speculative background work cleanly when preempted or leaving a page. */
  signal?: AbortSignal;
}

/**
 * Proactively fetches a movie's header, Matroska Cues, bounded start/resume media window, and
 * sidecar subtitles into the loopback proxy's RAM cache. Never registers a public URL or writes to disk.
 */
export async function prefetchPlaybackTarget(relPath: string, options: PrefetchTargetOptions = {}): Promise<boolean> {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean || options.signal?.aborted || playbackBackoffError()) return false;
  const startSec = options.startSec ?? 0;
  const windowBytes = options.windowBytes ?? prefetchMemoryPlan().windowMiB * 1024 * 1024;
  // Already satisfied in RAM: return without waking an idled-out rclone or resetting idle timers.
  if (hasCachedPrefetchTarget(clean, startSec, windowBytes, options.sidecars)) {
    return true;
  }
  activePrefetches += 1;
  const trackedPaths = [
    clean,
    ...(options.sidecars ?? [])
      .slice(0, MAX_PREFETCH_SIDECARS_PER_MOVIE)
      .map((s) => normalizePlaybackRelPath(s))
      .filter((s): s is string => Boolean(s)),
  ];
  const cleanSidecars = trackedPaths.slice(1);
  for (const p of trackedPaths) {
    activePrefetchCounts.set(p, (activePrefetchCounts.get(p) ?? 0) + 1);
  }
  try {
    // Let a complete shared hit warm RAM without even starting the Drive backend.
    const shared = mediaCache(libraryVersions.get(clean));
    if (!shared || isStreamServerRunning()) {
      const ensured = await ensureStreamServer("", 180);
      if (!ensured.ok || options.signal?.aborted) return false;
    }
    const cache = rangeCacheFor({ relPath: clean, encodedName: "" });
    const ok = await cache.prefetch({
      startSec,
      windowBytes,
      shared,
      signal: options.signal,
    });
    if (ok && cleanSidecars.length && !options.signal?.aborted) {
      for (const sidecar of cleanSidecars) {
        if (options.signal?.aborted) break;
        await prefetchSidecarFile(sidecar, clean, options.signal);
      }
    }
    enforceRangeCacheBudget(clean);
    return ok;
  } catch {
    return false;
  } finally {
    activePrefetches = Math.max(0, activePrefetches - 1);
    const graceUntil = Date.now() + PREFETCH_DENIAL_GRACE_MS;
    for (const p of trackedPaths) {
      const next = (activePrefetchCounts.get(p) ?? 1) - 1;
      if (next <= 0) activePrefetchCounts.delete(p);
      else activePrefetchCounts.set(p, next);
      recentPrefetchUntil.set(p, graceUntil);
    }
  }
}

/** Stop seeding while the shared cache is this full, so seeds never evict each other or real preloads. */
const SEED_MAX_FILL = 0.8;
const SEED_USAGE_TTL_MS = 60_000;
let seedUsage: { at: number; room: boolean } | undefined;

async function sharedCacheHasRoom(signal?: AbortSignal): Promise<boolean> {
  if (seedUsage && Date.now() - seedUsage.at < SEED_USAGE_TTL_MS) return seedUsage.room;
  const usage = await sharedCacheUsage(signal);
  // Older servers can't report usage: don't seed blindly into their LRU.
  const room = usage !== undefined && usage.bytes < usage.limit * SEED_MAX_FILL;
  seedUsage = { at: Date.now(), room };
  return room;
}

export type SeedResult = "stored" | "present" | "skipped";

/**
 * Puts a movie's header, seek index and start window in the shared cache without keeping them in
 * RAM. Movies already stored cost two lookups and no media bytes. "skipped" means no cache, no
 * room, or a failed fill, and the caller should stop or retry later.
 */
export async function seedPlaybackTarget(relPath: string, options: { windowBytes: number; signal?: AbortSignal }): Promise<SeedResult> {
  const clean = normalizePlaybackRelPath(relPath);
  const item = clean ? libraryVersions.get(clean) : undefined;
  const shared = mediaCache(item);
  if (!clean || !shared?.has || options.signal?.aborted || playbackBackoffError()) return "skipped";
  const startOffset = Math.min(shared.size, HEAD_CACHE_BYTES);
  const [index, start] = await Promise.all([
    shared.has("index", 0, options.signal),
    startOffset >= shared.size ? true : shared.has("start", startOffset, options.signal),
  ]);
  if (index && start) return "present";
  if (options.signal?.aborted || !(await sharedCacheHasRoom(options.signal))) return "skipped";
  // The client drops an upload that would queue behind another full window, so start clean.
  await sharedUploadsSettled();
  if (options.signal?.aborted) return "skipped";
  const wasCached = rangeCaches.has(clean);
  const ok = await prefetchPlaybackTarget(clean, { startSec: 0, windowBytes: options.windowBytes, signal: options.signal });
  if (ok) await sharedUploadsSettled();
  seedUsage = undefined;
  // Seeding fills the bucket, not RAM: drop what this job added unless something else wants it.
  // An interrupted seed may have handed its movie to a page or Play, so leave that alone.
  const cache = rangeCaches.get(clean);
  if (!options.signal?.aborted && cache && !cache.inUse && !activePrefetchCounts.has(clean) && !pinnedRangeCaches.has(clean)) {
    if (!wasCached && !favoriteHeaders.has(clean)) disposeRangeCache(clean);
    else cache.evictMediaWindows();
  }
  if (!ok || options.signal?.aborted) return "skipped";
  // A window already in RAM, or an upload the client declined, leaves nothing new in the bucket.
  const stored = await Promise.all([shared.has("index", 0), startOffset >= shared.size ? true : shared.has("start", startOffset)]);
  return stored.every(Boolean) ? "stored" : "skipped";
}

let startingPromise: Promise<EnsureStreamResult> | null = null;
let streamStartup: AbortController | null = null;
let idleWatchdogTimer: NodeJS.Timeout | null = null;
let idleWatchdogTicking = false;
let activeProbesChecker: () => boolean = () => false;

export function setActiveProbesChecker(fn: () => boolean): void {
  activeProbesChecker = fn;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function safeRcloneEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  if (typeof createRcloneEnv === "function") {
    return createRcloneEnv(extra);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "LUMEX_SYNC_TOKEN" ||
      upper === "LUMEX_GH_TOKEN" ||
      upper === "GH_TOKEN" ||
      upper === "TMDB_API_KEY" ||
      upper.startsWith("LUMEX_")
    ) {
      continue;
    }
    env[key] = value;
  }
  return extra ? { ...env, ...extra } : env;
}

function runProcess(
  bin: string,
  args: string[],
  timeoutMs = 0
): Promise<ExecResult> {
  if (bin.toLowerCase().includes("rclone")) {
    traceDrive("rclone:exec", args.join(" "));
  }
  return new Promise((resolve, reject) => {
    let proc: ChildProcess;
    try {
      proc = spawn(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: safeRcloneEnv(),
      });
    } catch (err) {
      reject(err);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (res: ExecResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateProc(proc);
      }, timeoutMs);
      timer.unref();
    }

    proc.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    proc.once("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        timedOut,
      });
    });
  });
}

function isProcAlive(proc: ChildProcess | null): boolean {
  return proc !== null && proc.exitCode === null && proc.signalCode === null && !proc.killed;
}

function terminateProc(proc: ChildProcess | null): void {
  if (!isProcAlive(proc) || !proc) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  }, 1500);
  killTimer.unref();
}

function requireRcloneBin(): string {
  const bin = getResolvedBins().rclone;
  if (!bin) {
    throw new Error("rclone was not found. Install rclone and ensure it is in your PATH.");
  }
  return bin;
}

function isAuthOrNetworkError(lowerText: string): boolean {
  const tokens = [
    "token",
    "oauth",
    "invalid_grant",
    "unauthorized",
    "401",
    "403",
    "429",
    "rate limit",
    "timeout",
    "no such host",
    "connection refused",
  ];
  return tokens.some((tok) => lowerText.includes(tok));
}

function isNotFoundError(code: number | null, lowerText: string): boolean {
  if (isAuthOrNetworkError(lowerText)) return false;
  if (code === 3 || code === 4) return true;
  const tokens = [
    "object not found",
    "file not found",
    "directory not found",
    "not found",
    "doesn't exist",
    "does not exist",
  ];
  return tokens.some((tok) => lowerText.includes(tok));
}

function probeTcpConnect(host: string, port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePlaybackRelPath(relPath: string): string | null {
  const clean = String(relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!clean || clean.endsWith("/") || clean.includes("\0")) return null;
  const parts = clean.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return clean;
}

function registerPlaybackTarget(
  relPath: string,
  session?: Set<string>,
  sessionKind?: "movie" | "subtitle",
): string | null {
  if (!streamPort) return null;
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return null;

  // Copied links, probes and cleaning jobs can outlive a player, even for the same path.
  const tokens = pathToTokens.get(clean) ?? new Set<string>();
  let token = session ? undefined : [...tokens].find(key => !tokenToTarget.get(key)?.responses);
  const basename = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
  const encodedName = encodeRemotePath(basename);
  if (!token) {
    token = crypto.randomBytes(18).toString("base64url");
    tokens.add(token);
    pathToTokens.set(clean, tokens);
    session?.add(token);
    tokenToTarget.set(token, {
      relPath: clean,
      encodedName,
      responses: session ? new Set() : undefined,
      sessionKind,
    });
  }
  return `http://127.0.0.1:${streamPort}/stream/${token}/${encodedName}`;
}

function revokeToken(token: string): void {
  const target = tokenToTarget.get(token);
  if (!target) return;
  tokenToTarget.delete(token);
  const tokens = pathToTokens.get(target.relPath);
  tokens?.delete(token);
  if (!tokens?.size) pathToTokens.delete(target.relPath);
  target.responses?.forEach(response => response.destroy());
}

/** Fresh URLs for one play, independent of concurrent launches and the RAM cache. */
export function createPlayerStreams() {
  const tokens = new Set<string>();
  let released = false;
  return {
    register: (relPath: string, kind: "movie" | "subtitle") =>
      released || (kind !== "movie" && kind !== "subtitle") ? null : registerPlaybackTarget(relPath, tokens, kind),
    release: () => {
      released = true;
      tokens.forEach(revokeToken);
      tokens.clear();
    },
  };
}

/**
 * Verifies from live trusted proxy state that `url` targets the currently listening
 * Lumex loopback proxy port and an actively registered player-session stream target.
 */
export function isPermittedPlaybackStreamUrl(url: string, kind: "movie" | "subtitle"): boolean {
  const port = getLiveStreamPort();
  if (!port) return false;
  // The broker receives the original URL from registerPlaybackTarget. Require an exact match.
  const prefix = `http://127.0.0.1:${port}/stream/`;
  if (!url.startsWith(prefix)) return false;
  const separator = url.indexOf("/", prefix.length);
  if (separator < 0) return false;
  const target = tokenToTarget.get(url.slice(prefix.length, separator));
  return !!target?.responses && target.sessionKind === kind && target.encodedName === url.slice(separator + 1);
}

function revokePlaybackTarget(relPath: string): void {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return;
  pathToTokens.get(clean)?.forEach(revokeToken);
  disposeRangeCache(clean);
}

function clearPlaybackTargets(): void {
  tokenToTarget.clear();
  pathToTokens.clear();
  disposeRangeCache();
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (!port || typeof hostHeader !== "string") return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function playbackBackoffError(): string | undefined {
  const now = Date.now();
  if (!playbackBackoff || now >= playbackBackoff.until) return undefined;
  const reason = playbackBackoff.reason === "drive-quota"
    ? "Your cloud storage provider refused a media download because its quota was exceeded."
    : "Your cloud storage provider limited media requests.";
  const minutes = Math.ceil((playbackBackoff.until - now) / 60_000);
  return `${reason} Try playback again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

function pausePlaybackOnMediaDenial(denial: MediaDenial, backend: "vfs" | "direct"): void {
  const requests = [...activeProxyRequests.values()];
  const context = requests.find(request => request.path === denial.path && request.method === "GET");
  const recentUntil = recentPrefetchUntil.get(denial.path);
  const isPrefetching = (activePrefetchCounts.get(denial.path) ?? 0) > 0 ||
    (recentUntil !== undefined && recentUntil > Date.now());
  if (!context && !pathToTokens.has(denial.path) && !isPrefetching) return;
  playbackBackoff = { until: Date.now() + MEDIA_DENIAL_BACKOFF_MS, reason: denial.reason };
  stopStreamServer();
  recordStreamFailure({
    path: denial.path, backend, method: "GET", range: context?.range ?? "",
    status: denial.status, reason: denial.reason,
  });
  const message = playbackBackoffError();
  if (message) {
    for (const path of new Set([denial.path, ...requests.map(request => request.path)])) {
      playbackStreamError?.(path, message);
    }
  }
}

function handlePlaybackProxyRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const boundPort = req.socket?.localPort || streamPort;
  if (!isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
    res.end("Method Not Allowed");
    return;
  }

  const rawPath = (req.url || "/").split("?", 1)[0];
  const match = /^\/stream\/([A-Za-z0-9_-]+)(?:\/([^/]+))?$/.exec(rawPath);
  if (!match) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }

  const token = match[1];
  const requestedName = match[2];
  const target = tokenToTarget.get(token);
  if (!target) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }

  if (requestedName !== undefined && requestedName !== target.encodedName) {
    try {
      const decodedReq = decodeURIComponent(requestedName);
      const decodedExpected = decodeURIComponent(target.encodedName);
      if (decodedReq !== decodedExpected) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }
  }

  const cached = !isDirectPlayback();
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
  const failureContext = { path: target.relPath, backend: cached ? "vfs" as const : "direct" as const, method, range: rangeHeader };
  if (!backendRecovery && !backendAvailable()) {
    recordStreamFailure({ ...failureContext, status: 503, reason: "backend-unavailable" });
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("Stream backend unavailable");
    return;
  }

  lastStreamActivityMs = Date.now();
  recentPlaybackPaths.set(target.relPath, Date.now());
  activeProxyRequests.set(res, failureContext);
  target.responses?.add(res);
  const traceEnabled = isDriveTraceEnabled();
  const requestId = traceEnabled ? ++streamRequestId : 0;
  const requestStarted = performance.now();
  const requestDetail = `${method} ${target.relPath}${rangeHeader ? ` range=${rangeHeader}` : ""}`;
  const errorLog = streamErrors;
  const upstreamPath = backendPathFor(target.relPath);
  let forwardedBytes = 0;
  const release = () => {
    target.responses?.delete(res);
    if (!activeProxyRequests.delete(res)) return;
    lastStreamActivityMs = Date.now();
    if (traceEnabled) {
      const outcome = res.writableFinished ? "finished" : "closed";
      traceDrive("stream:end", `${requestDetail} id=${requestId} ${outcome} bytes=${forwardedBytes} elapsedMs=${Math.round(performance.now() - requestStarted)}`);
    }
  };
  res.once("close", release);
  res.once("finish", release);

  let connectFailures = 0;
  // Set once the body is handed to the resumer, which then owns every upstream failure.
  let resuming = false;
  const forwardToBackend = async (): Promise<void> => {
    // During an rclone restart this waits for the new backend instead of failing the request.
    const backend = await awaitBackend();
    if (res.destroyed) return;
    if (!backend) {
      recordStreamFailure({ ...failureContext, status: 503, reason: "backend-unavailable" });
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("Stream backend unavailable");
      }
      return;
    }
    const upstreamHeaders: http.OutgoingHttpHeaders = {
      Authorization: backend.authorization,
    };
    for (const h of ["range", "if-range", "if-modified-since", "if-none-match"]) {
      const val = req.headers[h];
      if (val !== undefined) {
        upstreamHeaders[h] = val;
      }
    }

    if (traceEnabled) traceDrive("stream:req", `${requestDetail} id=${requestId}`);
    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port: backend.port,
        method,
        path: upstreamPath,
        headers: upstreamHeaders,
      },
      (upstreamRes) => {
        const responseMs = Math.round(performance.now() - requestStarted);
        tracePlayback(`stream ${method}${rangeHeader ? ` ${rangeHeader}` : ""} response: ${responseMs}ms (HTTP ${upstreamRes.statusCode})`);
        if (responseMs >= 3000) {
          diagnosticLog("app", `[playback] ${new Date().toISOString()} slow stream response (${responseMs}ms, HTTP ${upstreamRes.statusCode}): ${requestDetail}`);
        }
        if (method === "GET") upstreamRes.once("data", () => {
          const firstByteMs = Math.round(performance.now() - requestStarted);
          tracePlayback(`stream first bytes: ${firstByteMs}ms`);
          if (firstByteMs >= 3000 && firstByteMs - responseMs >= 1000) {
            diagnosticLog("app", `[playback] ${new Date().toISOString()} slow stream first bytes (${firstByteMs}ms): ${requestDetail}`);
          }
        });
        if ((upstreamRes.statusCode || 502) >= 400) {
          const status = upstreamRes.statusCode || 502;
          // stderr and HTTP arrive on separate pipes; allow the error line to catch up.
          setTimeout(() => {
            if (streamErrors === errorLog && playbackBackoffError()) return;
            recordStreamFailure({ ...failureContext, status, reason: errorLog.reason(target.relPath) });
            playbackStreamError?.(target.relPath, errorLog.message(target.relPath, status));
          }, 100).unref();
        }
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const h of [
          "content-type",
          "content-length",
          "content-range",
          "accept-ranges",
          "last-modified",
          "etag",
          "cache-control",
          "content-disposition",
        ]) {
          const val = upstreamRes.headers[h];
          if (val !== undefined) {
            outHeaders[h] = val;
          }
        }
        res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        const span = method === "GET" ? responseSpan(upstreamRes) : undefined;
        if (method === "HEAD") {
          upstreamRes.resume();
          res.end();
        } else if (span) {
          resuming = true;
          pipeResumable({
            res,
            response: upstreamRes,
            ...span,
            reopen: (from) => openBackendRange(target.relPath, from, span.end === span.total - 1 ? undefined : span.end),
            canRetry: () => !playbackBackoffError(),
            onBytes: traceEnabled ? (bytes) => { forwardedBytes += bytes; } : undefined,
            onReconnect: (from, attempt, reason) => diagnosticLog("app",
              `[playback] ${new Date().toISOString()} resuming stream at byte ${from} (attempt ${attempt}, ${reason}): ${requestDetail}`),
            onGiveUp: (from, reason) => {
              diagnosticLog("app", `[playback] ${new Date().toISOString()} could not resume stream at byte ${from} (${reason}): ${requestDetail}`);
              recordStreamFailure({ ...failureContext, status: 502, reason: "backend-connection" });
            },
          });
        } else {
          if (traceEnabled) upstreamRes.on("data", (chunk: Buffer) => { forwardedBytes += chunk.length; });
          upstreamRes.once("aborted", () => {
            diagnosticLog("app", `[playback] ${new Date().toISOString()} upstream stream aborted: ${requestDetail}`);
            res.destroy();
          });
          upstreamRes.pipe(res);
        }
      }
    );

    upstreamReq.on("error", (err) => {
      if (resuming || res.destroyed || (streamErrors === errorLog && playbackBackoffError())) return;
      // rclone closing its port as it exits: wait, then ask again (by then a restart is under way).
      if (!res.headersSent && connectFailures < STREAM_RECONNECT_DELAYS_MS.length) {
        const delay = STREAM_RECONNECT_DELAYS_MS[connectFailures];
        connectFailures += 1;
        diagnosticLog("app", `[playback] ${new Date().toISOString()} upstream stream error (${err.message}), retrying in ${delay}ms: ${requestDetail}`);
        setTimeout(() => { if (!res.destroyed) void forwardToBackend(); }, delay);
        return;
      }
      diagnosticLog("app", `[playback] ${new Date().toISOString()} upstream stream error (${err.message}): ${requestDetail}`);
      recordStreamFailure({ ...failureContext, status: 502, reason: "backend-connection" });
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
      } else {
        res.destroy();
      }
    });

    res.once("close", () => {
      if (!res.writableFinished && !resuming) {
        upstreamReq.destroy();
      }
    });

    upstreamReq.end();
  };

  // Serve cached sidecar subtitles straight from memory (zero Drive round-trip).
  const cachedSidecar = sidecarCache.get(target.relPath);
  const conditional = ["if-range", "if-modified-since", "if-none-match"].some(h => req.headers[h] !== undefined);
  if (cachedSidecar && !conditional) {
    const data = cachedSidecar.data;
    const sidecarRange = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (sidecarRange) {
      const start = Number(sidecarRange[1]);
      const end = sidecarRange[2] ? Math.min(data.length - 1, Number(sidecarRange[2])) : data.length - 1;
      if (Number.isSafeInteger(start) && start < data.length && end >= start) {
        res.writeHead(206, {
          "content-type": cachedSidecar.contentType,
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${data.length}`,
          "content-length": String(end - start + 1),
        });
        tracePlayback(`stream cache: serving sidecar ${target.relPath} bytes=${start}-${end} from memory`);
        if (method === "HEAD") res.end();
        else res.end(data.subarray(start, end + 1));
        return;
      }
    } else {
      res.writeHead(200, {
        "content-type": cachedSidecar.contentType,
        "accept-ranges": "bytes",
        "content-length": String(data.length),
      });
      tracePlayback(`stream cache: serving sidecar ${target.relPath} from memory`);
      if (method === "HEAD") res.end();
      else res.end(data);
      return;
    }
  }

  // A plain single range can come from the in-memory start of the file, Cues, or cached media window.
  // Only confirmed playback may open cold-seek captures and held continuations; other valid tokens
  // (e.g. probes or copied URLs) can read already-cached slices without allocating new fills.
  const range = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
  if (method === "GET" && range && !conditional && usesRangeCache(target.relPath)) {
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : undefined;
    if (Number.isSafeInteger(start) && (end === undefined || (Number.isSafeInteger(end) && end >= start))) {
      const confirmed = isConfirmedPlayback(target.relPath);
      if (confirmed) allowPlaybackPrefetch(target.relPath);
      void rangeCacheFor(target).serve(res, start, end, confirmed).then(
        handled => { if (!handled && !res.destroyed && !res.headersSent) void forwardToBackend(); },
        () => { if (res.headersSent) res.destroy(); else if (!res.destroyed) void forwardToBackend(); },
      );
      return;
    }
  }
  void forwardToBackend();
}

function backendPathFor(relPath: string): string {
  return !isDirectPlayback()
    ? `/${encodeRemotePath(relPath)}`
    : `/[${REMOTE}]/${encodeRemotePath(relPath)}`;
}

function backendAvailable(): boolean {
  return Boolean(streamBackendPort && streamRcdAuthHeader && isProcAlive(streamProc));
}

/** The running backend, after any rclone restart in progress; null when there is none. */
async function awaitBackend(): Promise<{ port: number; authorization: string } | null> {
  const recovery = backendRecovery;
  if (recovery) await recovery.done;
  if (!backendAvailable()) return null;
  return { port: streamBackendPort, authorization: streamRcdAuthHeader! };
}

/** A range request the proxy makes itself, ahead of the player or to resume a dropped response. */
async function openBackendRange(
  relPath: string,
  start: number,
  end?: number,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<http.IncomingMessage> {
  if (options?.signal?.aborted) throw new Error("Range request aborted");
  if (activePrefetchCounts.has(relPath) && !isStreamServerRunning() && !backendRecovery) {
    const ensured = await ensureStreamServer("", 180);
    if (!ensured.ok) throw new Error("Stream backend unavailable");
  }
  const backend = await awaitBackend();
  if (!backend) throw new Error("Stream backend unavailable");
  if (options?.signal?.aborted) throw new Error("Range request aborted");
  if (playbackBackoffError()) throw new Error("Playback is paused after a provider refusal");
  const { port, authorization } = backend;
  const range = `bytes=${start}-${end ?? ""}`;
  const started = performance.now();
  if (isDriveTraceEnabled()) traceDrive("stream:cache-req", `GET ${relPath} range=${range}`);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method: "GET",
      path: backendPathFor(relPath),
      headers: { Authorization: authorization, Range: range, "Accept-Encoding": "identity" },
    }, (response) => {
      cleanup();
      tracePlayback(`stream cache GET ${range} response: ${Math.round(performance.now() - started)}ms (HTTP ${response.statusCode})`);
      lastStreamActivityMs = Date.now();
      resolve(response);
    });
    const onAbort = () => {
      cleanup();
      req.destroy(new Error("Range request aborted"));
    };
    const cleanup = () => {
      options?.signal?.removeEventListener("abort", onAbort);
      req.setTimeout(0);
    };
    req.once("error", (err) => {
      cleanup();
      reject(err);
    });
    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (options?.timeoutMs && options.timeoutMs > 0) {
      req.setTimeout(options.timeoutMs, () => {
        cleanup();
        req.destroy(new Error("Range request timed out"));
      });
    }
    req.end();
  });
}

/** Open client sockets on the playback proxy (players keep these alive between range requests). */
const proxySockets = new WeakMap<http.Server, Set<net.Socket>>();

function trackProxySockets(server: http.Server): void {
  const sockets = new Set<net.Socket>();
  proxySockets.set(server, sockets);
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
}

/** Counts proxy sockets still able to carry a request; half-closed or destroyed ones do not count. */
export function countOpenProxySockets(server: http.Server | null = streamProxyServer): number {
  const sockets = server ? proxySockets.get(server) : undefined;
  if (!sockets) return 0;
  let open = 0;
  for (const socket of sockets) {
    if (socket.destroyed || !socket.readable || !socket.writable) {
      sockets.delete(socket);
      continue;
    }
    open += 1;
  }
  return open;
}

function startPlaybackProxyServer(preferredPort: number): Promise<{ server: http.Server; port: number }> {
  const tryListen = (port: number): Promise<{ server: http.Server; port: number }> =>
    new Promise((resolve, reject) => {
      const server = http.createServer(handlePlaybackProxyRequest);
      trackProxySockets(server);
      server.once("error", (err) => {
        reject(err);
      });
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        const boundPort = addr && typeof addr === "object" ? addr.port : 0;
        if (!boundPort) {
          server.close();
          reject(new Error("Failed to bind local playback proxy port"));
          return;
        }
        server.unref();
        resolve({ server, port: boundPort });
      });
    });

  if (preferredPort > 0) {
    return tryListen(preferredPort).catch(() => tryListen(0));
  }
  return tryListen(0);
}

async function forgetStreamCache(): Promise<void> {
  if (!streamRcdAddr || !streamRcdAuthHeader) return;
  try {
    const endpoint = !isDirectPlayback() ? "vfs/forget" : "fscache/clear";
    await fetch(`http://${streamRcdAddr}/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: streamRcdAuthHeader,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Best-effort cache invalidation
  }
}

export function getStreamPort(): number {
  return streamPort;
}

/** Returns the playback proxy port only while the Lumex proxy server is actively listening. */
export function getLiveStreamPort(): number {
  return streamProxyServer?.listening && streamPort > 0 ? streamPort : 0;
}

export function getStreamPid(): number | null {
  return isStreamServerRunning() ? streamPid : null;
}

export function isStreamServerRunning(): boolean {
  return isProcAlive(streamProc) && streamBackendPort > 0 && streamProxyServer !== null && streamProxyServer.listening;
}

/**
 * The playback proxy stays on one loopback port for the app's lifetime, even while rclone is
 * stopped, so the macOS player helper (whose sandbox allows only that port) can start before rclone.
 * It answers 503 while no backend runs. Idle, it is only a listening socket.
 */
async function ensurePlaybackProxy(): Promise<number> {
  if (streamProxyServer?.listening) return streamPort;
  const { server, port } = await startPlaybackProxyServer(streamPort);
  if (streamProxyServer?.listening) {
    server.close();
    return streamPort;
  }
  server.once("close", () => { if (streamProxyServer === server) streamProxyServer = null; });
  streamProxyServer = server;
  streamPort = port;
  return port;
}

/** Ends every proxied request; the proxy itself keeps listening. */
function dropProxyConnections(): void {
  try {
    streamProxyServer?.closeAllConnections();
  } catch {
    // Ignore
  }
}

/** Stops rclone when idle while keeping completed RAM caches alive until eviction or invalidation. */
function stopIdleStreamBackend(): void {
  streamStartup?.abort();
  backendRecovery?.abort.abort();
  backendRecovery = null;
  const proc = streamProc;
  forgetBackend();
  tokenToTarget.clear();
  pathToTokens.clear();
  recentPlaybackPaths.clear();
  detachRangeCacheStreams();
  dropProxyConnections();
  if (proc) {
    terminateProc(proc);
  }
}

/** Stops rclone. The playback proxy keeps its port; `closePlaybackProxy` releases it at quit. */
export function stopStreamServer(): void {
  streamStartup?.abort();
  backendRecovery?.abort.abort();
  backendRecovery = null;
  const proc = streamProc;
  forgetBackend();
  resetPlaybackStream();
  if (proc) {
    terminateProc(proc);
  }
}

/** Forgets every playback URL and ends proxied requests. The proxy keeps its port. */
function resetPlaybackStream(): void {
  clearPlaybackTargets();
  recentPlaybackPaths.clear();
  dropProxyConnections();
}

export function closePlaybackProxy(): void {
  const proxy = streamProxyServer;
  streamProxyServer = null;
  if (!proxy) return;
  try {
    proxy.close();
    proxy.closeAllConnections();
  } catch {
    // Ignore
  }
}

function forgetBackend(): void {
  streamProc = null;
  streamPid = null;
  streamBackendPort = 0;
  streamRcdAddr = null;
  streamRcdAuthHeader = null;
  streamDirty = false;
}

function onBackendExit(proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
  // A deliberate stop or a replaced backend clears streamProc first.
  if (streamProc !== proc) return;
  diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream exited unexpectedly code=${code ?? "null"} signal=${signal ?? "null"}`);
  forgetBackend();
  // A restart attempt that dies is retried by the restart loop itself.
  if (backendRecovery) return;
  // rclone exited while starting; ensureStreamServer reports it.
  if (streamStartup) return;
  const playing = activeProxyRequests.size > 0 || activePlayersChecker();
  if (!playing || playbackBackoffError()) {
    resetPlaybackStream();
    return;
  }
  const now = Date.now();
  backendRestarts = backendRestarts.filter(at => now - at < BACKEND_RESTART_WINDOW_MS);
  if (backendRestarts.length >= MAX_BACKEND_RESTARTS) {
    failPlaybackRecovery(`rclone exited ${backendRestarts.length + 1} times within ${BACKEND_RESTART_WINDOW_MS / 60_000} minutes`);
    return;
  }
  backendRestarts.push(now);
  startBackendRecovery();
}

/** Tells the player(s) the stream is gone, then drops their connections. */
function failPlaybackRecovery(detail: string): void {
  diagnosticLog("app", `[playback] ${new Date().toISOString()} could not restore the rclone stream: ${detail}`);
  const now = Date.now();
  const paths = new Set<string>();
  for (const request of activeProxyRequests.values()) paths.add(request.path);
  for (const [path, at] of recentPlaybackPaths) if (now - at < RECENT_PLAYBACK_MS) paths.add(path);
  const backend = !isDirectPlayback() ? "vfs" as const : "direct" as const;
  // Report before closing connections so playback stops with this message, not a truncated file.
  for (const path of paths) {
    recordStreamFailure({ path, backend, method: "GET", range: "", status: 503, reason: "backend-unavailable" });
    playbackStreamError?.(path, BACKEND_LOST_MESSAGE);
  }
  resetPlaybackStream();
}

/** Starts a new rclone behind the running proxy, keeping its port and playback URLs. */
function startBackendRecovery(): void {
  const abort = new AbortController();
  const started = performance.now();
  const done = (async (): Promise<boolean> => {
    const rcloneBin = getResolvedBins().rclone;
    if (!rcloneBin) return false;
    for (let attempt = 0; attempt < BACKEND_RESTART_DELAYS_MS.length; attempt += 1) {
      await sleep(BACKEND_RESTART_DELAYS_MS[attempt]);
      if (abort.signal.aborted || playbackBackoffError()) return false;
      const remaining = BACKEND_RESTART_BUDGET_MS - (performance.now() - started);
      if (remaining <= 0) return false;
      try {
        const backend = await launchBackend(rcloneBin, abort.signal, remaining);
        if (abort.signal.aborted) {
          terminateProc(backend.proc);
          return false;
        }
        installBackend(backend);
        diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream restarted after ${Math.round(performance.now() - started)}ms (attempt ${attempt + 1})`);
        return true;
      } catch (err) {
        if (abort.signal.aborted) return false;
        diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream restart attempt ${attempt + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return false;
  })().catch(() => false).then((ok) => {
    if (backendRecovery?.abort !== abort) return ok;
    backendRecovery = null;
    if (!ok && !abort.signal.aborted) {
      if (playbackBackoffError()) resetPlaybackStream();
      else failPlaybackRecovery(`rclone could not be restarted within ${BACKEND_RESTART_BUDGET_MS / 1000} s`);
    }
    return ok;
  });
  backendRecovery = { abort, done };
}

export function markStreamDirty(relPath = ""): void {
  if (relPath) {
    revokePlaybackTarget(relPath);
  } else {
    disposeRangeCache();
  }
  if (isStreamServerRunning()) {
    streamDirty = true;
    void forgetStreamCache();
  }
}

export interface EnsureStreamResult {
  ok: boolean;
  error?: string;
  port: number;
  streamBase: string;
  url?: string;
}

interface StreamBackend {
  proc: ChildProcess;
  port: number;
  rcdAddr: string;
  authHeader: string;
}

function installBackend(backend: StreamBackend): void {
  streamProc = backend.proc;
  streamPid = backend.proc.pid ?? null;
  streamBackendPort = backend.port;
  streamRcdAddr = backend.rcdAddr;
  streamRcdAuthHeader = backend.authHeader;
  streamDirty = false;
  lastStreamActivityMs = Date.now();
}

/** Spawns rclone's playback backend and resolves once it accepts connections. */
async function launchBackend(
  rcloneBin: string,
  signal: AbortSignal,
  readyTimeoutMs: number,
  startupMs: () => number = () => 0,
): Promise<StreamBackend> {
  const useVfs = !isDirectPlayback();
  const backendPort = await findFreePort(0);
  const backendAddr = `127.0.0.1:${backendPort}`;
  let rcdPort = backendPort;
  if (useVfs) {
    do {
      rcdPort = await findFreePort(0);
    } while (rcdPort === backendPort);
  }
  signal.throwIfAborted();
  const rcdAddr = `127.0.0.1:${rcdPort}`;
  const rcUser = "lumex";
  const rcPass = crypto.randomBytes(24).toString("hex");
  const rcAuthHeader = `Basic ${Buffer.from(`${rcUser}:${rcPass}`).toString("base64")}`;

  streamErrors = new StreamErrors(denial => {
    if (streamProc === proc) pausePlaybackOnMediaDenial(denial, useVfs ? "vfs" : "direct");
  });
  const backendErrors = streamErrors;
  traceDrive(useVfs ? "rclone:vfs-start" : "rclone:rcd-start", backendAddr);
  const requestTrace = isDriveRequestTraceEnabled()
    ? createDriveRequestTrace(line => backendErrors.push(line))
    : null;

  const env = safeRcloneEnv({
    RCLONE_RC_USER: rcUser,
    RCLONE_RC_PASS: rcPass,
    ...(requestTrace ? { RCLONE_LOG_SYSTEMD: "false" } : {}),
    // rclone 1.70.3 ignores the newer option when supplied via the environment.
    ...(useVfs ? { RCLONE_USER: rcUser, RCLONE_PASS: rcPass, RCLONE_VFS_HANDLE_CACHING: "0" } : {}),
  });
  if (useVfs) {
    // Playback flags own these values. In particular rclone can reuse the
    // environment's cache mode when the flag is set to its default, "off".
    for (const key of Object.keys(env)) {
      if (/^RCLONE_VFS_CACHE_(MODE|MAX_SIZE|MAX_AGE)$/i.test(key)) delete env[key];
    }
  }

  const proc = spawn(
    rcloneBin,
    [
      ...(useVfs
        ? ["serve", "http", REMOTE, "--addr", backendAddr, "--rc", "--read-only",
            "--dir-cache-time", "30m", "--poll-interval", "0",
            ...buildVfsPlaybackArgs()]
        : ["rcd", "--rc-serve", "--buffer-size", "16M"]),
      "--use-json-log",
      // Direct serving logs object-open failures at DEBUG before returning HTTP 404.
      "--log-level", useVfs && !requestTrace ? "INFO" : "DEBUG",
      ...(requestTrace ? ["--dump", "headers", "--dump-bodies=false", "--log-file", "",
        "--syslog=false"] : []),
      "--rc-addr",
      rcdAddr,
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env,
    }
  );
  streamProc = proc;
  tracePlayback(`rclone ${useVfs ? "serve http" : "rcd"} spawned after ${startupMs()}ms`);

  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("data", (chunk: string) => {
    if (requestTrace) {
      requestTrace.push(chunk);
    } else {
      backendErrors.push(chunk);
      if (isDriveTraceEnabled()) {
        diagnosticLog("app-rclone", chunk);
      } else {
        for (const line of chunk.split(/\r?\n/)) {
          if (/"level":"(?:error|critical)"/i.test(line) || /\b(?:ERROR|CRITICAL)\s*:/.test(line)) {
            diagnosticLog("app", `[rclone] ${line.slice(0, 512)}`);
          }
        }
      }
    }
  });

  const spawnState: { error: Error | null } = { error: null };
  proc.once("error", (err) => {
    spawnState.error = err;
    diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream error: ${err.message}`);
  });
  proc.once("exit", (code, exitSignal) => onBackendExit(proc, code, exitSignal));

  const readyBy = performance.now() + readyTimeoutMs;
  for (let i = 0; ; i += 1) {
    if (spawnState.error) {
      if (streamProc === proc) streamProc = null;
      throw spawnState.error;
    }
    if (!isProcAlive(proc)) throw new Error("rclone rcd exited unexpectedly");
    if (signal.aborted) {
      terminateProc(proc);
      signal.throwIfAborted();
    }
    if (await probeTcpConnect("127.0.0.1", backendPort, 200)) {
      tracePlayback(`rclone backend accepting connections after ${startupMs()}ms (${i + 1} probes)`);
      break;
    }
    if (performance.now() >= readyBy) {
      terminateProc(proc);
      throw new Error("Timed out starting local rclone stream server");
    }
    await sleep(100);
  }
  return { proc, port: backendPort, rcdAddr, authHeader: rcAuthHeader };
}

export async function ensureStreamServer(
  relPath = "",
  idleGraceSec = 60
): Promise<EnsureStreamResult> {
  const backoffError = playbackBackoffError();
  if (backoffError) return { ok: false, error: backoffError, port: 0, streamBase: "" };
  const requestedGraceMs = Math.max(1000, idleGraceSec * 1000);
  lastStreamActivityMs = Date.now();

  // rclone is restarting behind the running proxy: keep its port rather than start a second one.
  if (backendRecovery) {
    tracePlayback("waiting for the rclone stream to restart");
    await backendRecovery.done;
    const error = playbackBackoffError();
    if (error) return { ok: false, error, port: 0, streamBase: "" };
  }

  if (isStreamServerRunning()) {
    tracePlayback("stream server already running");
    streamIdleGraceMs = Math.max(streamIdleGraceMs, requestedGraceMs);
    if (streamDirty) {
      await forgetStreamCache();
      streamDirty = false;
      const error = playbackBackoffError();
      if (error) return { ok: false, error, port: 0, streamBase: "" };
    }
    const url = relPath ? registerPlaybackTarget(relPath) ?? undefined : undefined;
    return {
      ok: true,
      port: streamPort,
      streamBase: `http://127.0.0.1:${streamPort}`,
      ...(url ? { url } : {}),
    };
  }

  if (startingPromise) {
    tracePlayback("waiting for stream server that is already starting");
    const started = await startingPromise;
    if (!started.ok) return started;
    const error = playbackBackoffError();
    if (error) return { ok: false, error, port: 0, streamBase: "" };
    const url = relPath ? registerPlaybackTarget(relPath) ?? undefined : undefined;
    return {
      ...started,
      ...(url ? { url } : {}),
    };
  }

  const startup = new AbortController();
  streamStartup = startup;
  startingPromise = (async (): Promise<EnsureStreamResult> => {
    try {
      const rcloneBin = getResolvedBins().rclone;
      if (!rcloneBin) {
        return {
          ok: false,
          error: "rclone was not found. Install rclone and ensure it is in your PATH.",
          port: 0,
          streamBase: "",
        };
      }

      const startupStarted = performance.now();
      const startupMs = () => Math.round(performance.now() - startupStarted);
      let proxyPort: number;
      try {
        proxyPort = await ensurePlaybackProxy();
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), port: 0, streamBase: "" };
      }
      tracePlayback(`playback proxy listening on its port after ${startupMs()}ms`);
      // The macOS helper can start now, while rclone starts.
      streamServerStartedListener?.(proxyPort);

      let backend: StreamBackend;
      try {
        backend = await launchBackend(rcloneBin, startup.signal, 30_000, startupMs);
      } catch (err) {
        if (startup.signal.aborted) throw err;
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          port: 0,
          streamBase: "",
        };
      }
      const proc = backend.proc;

      startup.signal.throwIfAborted();
      if (!isProcAlive(proc)) throw new Error("rclone stream startup was interrupted");
      if (!streamProxyServer?.listening || streamPort !== proxyPort) {
        if (streamProc === proc) streamProc = null;
        terminateProc(proc);
        return { ok: false, error: "The local playback proxy stopped", port: 0, streamBase: "" };
      }

      tracePlayback(`rclone backend ready behind playback proxy after ${startupMs()}ms`);
      installBackend(backend);
      streamIdleGraceMs = requestedGraceMs;

      const url = relPath ? registerPlaybackTarget(relPath) ?? undefined : undefined;
      return {
        ok: true,
        port: streamPort,
        streamBase: `http://127.0.0.1:${streamPort}`,
        ...(url ? { url } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: msg,
        port: 0,
        streamBase: "",
      };
    } finally {
      streamStartup = null;
      startingPromise = null;
    }
  })();

  return startingPromise;
}

export async function hasActiveStreamConnections(): Promise<boolean> {
  if (!streamPort || !isStreamServerRunning()) {
    return false;
  }
  if (activeProxyRequests.size > 0) {
    return true;
  }

  // Every player (including the direct-playback route) reaches rclone through this proxy, so its
  // own socket set replaces polling lsof/netstat. An idle keep-alive socket still counts, as an
  // ESTABLISHED row did before; a player that exits closes it.
  return countOpenProxySockets() > 0;
}

export function startStreamIdleWatchdog(
  hasActivePlayersFn: () => boolean,
  hasActiveProbesFn?: () => boolean
): void {
  stopStreamIdleWatchdog();
  activePlayersChecker = hasActivePlayersFn;
  idleWatchdogTimer = setInterval(() => {
    if (idleWatchdogTicking || !isStreamServerRunning()) return;
    idleWatchdogTicking = true;
    void (async () => {
      try {
        const probing = activeProbesChecker() || (hasActiveProbesFn ? hasActiveProbesFn() : false);
        const players = hasActivePlayersFn();
        const prefetching = activePrefetches > 0;
        const conns = players || probing || prefetching ? false : await hasActiveStreamConnections();

        if (players || probing || prefetching || conns) {
          lastStreamActivityMs = Date.now();
          streamIdleGraceMs = STREAM_IDLE_GRACE_MS;
          return;
        }

        const idleForMs = Date.now() - lastStreamActivityMs;
        if (idleForMs >= streamIdleGraceMs) {
          stopIdleStreamBackend();
        }
      } finally {
        idleWatchdogTicking = false;
      }
    })();
  }, 5000);
  idleWatchdogTimer.unref();
}

export function stopStreamIdleWatchdog(): void {
  if (idleWatchdogTimer) {
    clearInterval(idleWatchdogTimer);
    idleWatchdogTimer = null;
  }
  idleWatchdogTicking = false;
}

function getAboutRemote(): string {
  return process.env.GMOVIE_DRIVE_REMOTE ? DRIVE_REMOTE : REMOTE;
}

function isAboutUnsupported(errText: string): boolean {
  return /doesn't support about|does not support about|not implemented/i.test(errText);
}

export async function fetchDriveSpace(): Promise<SpaceInfo> {
  const rcloneBin = requireRcloneBin();
  const res = await runProcess(rcloneBin, ["about", getAboutRemote(), "--json"], 15_000);
  if (res.timedOut) {
    throw new Error("Timed out fetching cloud storage usage");
  }
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    if (isAboutUnsupported(errText)) {
      setCachedSpace({});
      return {};
    }
    throw new Error(errText || `rclone about failed (exit code ${res.code})`);
  }
  const parsed = JSON.parse(res.stdout || "{}") as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const space = parsed as SpaceInfo;
    setCachedSpace(space);
    return space;
  }
  return {};
}

let librarySyncFlight: Promise<LibraryCacheFile> | null = null;

export function syncLibraryFromDrive(): Promise<LibraryCacheFile> {
  if (!librarySyncFlight) {
    librarySyncFlight = readLibraryFromDrive().finally(() => { librarySyncFlight = null; });
  }
  return librarySyncFlight;
}

/** Reads the optional storage usage; a failure only leaves the cached value in place. */
async function readDriveSpaceForSync(rcloneBin: string): Promise<SpaceInfo | null> {
  try {
    const spRes = await runProcess(rcloneBin, ["about", getAboutRemote(), "--json"], 15_000);
    if (!spRes.timedOut && spRes.code === 0 && spRes.stdout.trim()) {
      const parsedSp = JSON.parse(spRes.stdout) as unknown;
      if (parsedSp && typeof parsedSp === "object" && !Array.isArray(parsedSp)) {
        return parsedSp as SpaceInfo;
      }
    }
  } catch {
    // Non-fatal: space info is optional during library sync
  }
  return null;
}

async function readLibraryFromDrive(): Promise<LibraryCacheFile> {
  const rcloneBin = requireRcloneBin();
  // The listing and the usage query are independent remote calls; run them together.
  const [res, space] = await Promise.all([
    runProcess(rcloneBin, ["lsjson", "-R", "--files-only", "--fast-list", REMOTE], 120_000),
    readDriveSpaceForSync(rcloneBin),
  ]);
  if (res.timedOut) {
    throw new Error("Timed out syncing library from cloud storage");
  }
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone lsjson failed (exit code ${res.code})`);
  }

  const rawItems = JSON.parse(res.stdout || "[]") as unknown;
  const normalized: LibraryRawItem[] = [];
  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      const norm = normalizeLibraryItem(raw);
      if (norm) normalized.push(norm);
    }
  }

  return setLibrarySnapshot(normalized, space, utcNowIso());
}

export interface VerifyRemoteFileResult {
  status: "ok" | "missing" | "error";
  info: LibraryRawItem | null;
  error: string | null;
}

export async function verifyRemoteFile(relPath: string): Promise<VerifyRemoteFileResult> {
  const cleanPath = relPath.replace(/^\/+/, "");
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) {
    return { status: "error", info: null, error: "rclone was not found" };
  }

  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, ["lsjson", "--stat", `${REMOTE}${cleanPath}`], 25_000);
  } catch (err) {
    return { status: "error", info: null, error: err instanceof Error ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { status: "error", info: null, error: "Timed out checking cloud storage" };
  }

  if (res.code === 0 && res.stdout.trim()) {
    try {
      const info = JSON.parse(res.stdout) as Record<string, unknown>;
      if (info && typeof info === "object" && !info.IsDir) {
        const parsedSize = Number.parseInt(String(info.Size ?? 0), 10);
        const normalized: LibraryRawItem = {
          ...(typeof info.ID === "string" && info.ID ? { ID: info.ID } : {}),
          Path: cleanPath,
          Name: cleanPath.includes("/") ? cleanPath.slice(cleanPath.lastIndexOf("/") + 1) : cleanPath,
          Size: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
          ModTime: String(info.ModTime ?? ""),
          MimeType: String(info.MimeType ?? ""),
        };
        return { status: "ok", info: normalized, error: null };
      }
      return {
        status: "missing",
        info: null,
        error: "File not found in cloud storage — it may have been moved or deleted.",
      };
    } catch (err) {
      return {
        status: "error",
        info: null,
        error: `Unexpected rclone output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const errText = (res.stderr || res.stdout || "").trim();
  const low = errText.toLowerCase();
  if (isNotFoundError(res.code, low)) {
    return {
      status: "missing",
      info: null,
      error: "File not found in cloud storage — it may have been moved or deleted.",
    };
  }

  return {
    status: "error",
    info: null,
    error: errText || `rclone check failed (exit code ${res.code})`,
  };
}

export interface RenameRemoteMovieResult {
  ok: boolean;
  targetPath?: string;
  targetName?: string;
  conflict?: boolean;
  error?: string;
}

export async function renameRemoteMovie(
  oldPath: string,
  newName: string
): Promise<RenameRemoteMovieResult> {
  const cleanOld = oldPath.replace(/^\/+/, "");
  const trimmedNew = newName.trim();

  if (!cleanOld || cleanOld.split("/").includes("..")) {
    return { ok: false, error: "Invalid path" };
  }

  const slashIdx = cleanOld.lastIndexOf("/");
  const oldDir = slashIdx >= 0 ? cleanOld.slice(0, slashIdx) : "";
  const oldName = slashIdx >= 0 ? cleanOld.slice(slashIdx + 1) : cleanOld;

  if (!trimmedNew || trimmedNew === oldName) {
    return { ok: true, targetPath: cleanOld, targetName: oldName };
  }

  if (
    trimmedNew.includes("/") ||
    trimmedNew.includes("\\") ||
    trimmedNew.includes("\0") ||
    trimmedNew === "." ||
    trimmedNew === ".."
  ) {
    return { ok: false, error: "Invalid filename" };
  }

  const targetPath = oldDir ? `${oldDir}/${trimmedNew}` : trimmedNew;

  // Guard against overwriting an existing file using local cache (0 Drive reads)
  const snapshot = getLibrarySnapshot();
  if (snapshot.files.some((f) => f.Path === targetPath)) {
    return {
      ok: false,
      conflict: true,
      error: `'${trimmedNew}' already exists in this folder`,
    };
  }

  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) {
    return { ok: false, error: "rclone was not found" };
  }

  let res: ExecResult;
  try {
    res = await runProcess(
      rcloneBin,
      ["moveto", `${REMOTE}${cleanOld}`, `${REMOTE}${targetPath}`],
      60_000
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { ok: false, error: "Timed out renaming file in cloud storage" };
  }
  if (res.code !== 0) {
    const errMsg = (res.stderr || res.stdout || "rclone moveto failed").trim();
    return { ok: false, error: errMsg };
  }

  renameLibraryItem(cleanOld, targetPath);
  markStreamDirty(cleanOld);
  migrateMetaCachePath(cleanOld, targetPath);
  renameOverridePath(cleanOld, targetPath);

  return { ok: true, targetPath, targetName: trimmedNew };
}

export interface DeleteRemoteMovieResult {
  ok: boolean;
  alreadyMissing: boolean;
  error: string | null;
}

export async function deleteRemoteMovie(
  relPath: string,
  permanent = false
): Promise<DeleteRemoteMovieResult> {
  const cleanPath = relPath.replace(/^\/+/, "");
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) {
    return { ok: false, alreadyMissing: false, error: "rclone was not found" };
  }

  const args = ["deletefile", `${REMOTE}${cleanPath}`];
  if (permanent) {
    args.push("--drive-use-trash=false");
  }

  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, args, 60_000);
  } catch (err) {
    return {
      ok: false,
      alreadyMissing: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (res.timedOut) {
    return { ok: false, alreadyMissing: false, error: "Timed out deleting file from cloud storage" };
  }

  let alreadyMissing = false;
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    const low = errText.toLowerCase();
    if (!isNotFoundError(res.code, low)) {
      return {
        ok: false,
        alreadyMissing: false,
        error: errText || `rclone deletefile failed (exit code ${res.code})`,
      };
    }
    alreadyMissing = true;
  }

  forgetRemoteFile(cleanPath);

  return { ok: true, alreadyMissing, error: null };
}

/** Drops every trace of a file that no longer exists in cloud storage. */
export function forgetRemoteFile(relPath: string): void {
  const cleanPath = relPath.replace(/^\/+/, "");
  removeLibraryItem(cleanPath);
  removeMetaCachePath(cleanPath);
  removeOverridePath(cleanPath);
  queueSync("/api/movies/delete", { path: cleanPath });
  markStreamDirty(cleanPath);
}

function parseStorageEntry(raw: unknown, prefix = ""): StorageEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const rel = String(rec.Path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!rel) return null;
  const entryPath = prefix ? `${prefix}/${rel}` : rel;
  const isDir = rec.IsDir === true;
  const parsedSize = Number.parseInt(String(rec.Size ?? 0), 10);
  return {
    path: entryPath,
    name: String(rec.Name ?? entryPath.slice(entryPath.lastIndexOf("/") + 1)),
    size: !isDir && Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
    modTime: String(rec.ModTime ?? ""),
    isDir,
    lumexTemp: !isDir && isLumexTempPath(entryPath),
  };
}

async function lsjsonStorage(relDir: string, filesOnly: boolean): Promise<StorageEntry[]> {
  const rcloneBin = requireRcloneBin();
  const args = ["lsjson", "-R", "--fast-list"];
  if (filesOnly) args.push("--files-only");
  args.push(`${REMOTE}${relDir}`);
  const res = await runProcess(rcloneBin, args, 180_000);
  if (res.timedOut) throw new Error("Timed out listing cloud storage");
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone lsjson failed (exit code ${res.code})`);
  }
  const raw = JSON.parse(res.stdout || "[]") as unknown;
  if (!Array.isArray(raw)) return [];
  const entries: StorageEntry[] = [];
  for (const item of raw) {
    const entry = parseStorageEntry(item, relDir);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Every file and folder in the encrypted remote, including Lumex working files. */
export function listRemoteStorage(): Promise<StorageEntry[]> {
  return lsjsonStorage("", false);
}

/** Every file below a folder of the encrypted remote, with paths relative to the remote root. */
export function listRemoteFolderFiles(relDir: string): Promise<StorageEntry[]> {
  const cleanDir = relDir.replace(/^\/+|\/+$/g, "");
  if (!cleanDir) return Promise.reject(new Error("Refusing to list the storage root as a folder"));
  return lsjsonStorage(cleanDir, true);
}

export interface RemoteEntryStat {
  status: "ok" | "missing" | "error";
  isDir: boolean;
  error: string | null;
}

export async function statRemoteEntry(relPath: string): Promise<RemoteEntryStat> {
  const cleanPath = relPath.replace(/^\/+|\/+$/g, "");
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) return { status: "error", isDir: false, error: "rclone was not found" };
  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, ["lsjson", "--stat", `${REMOTE}${cleanPath}`], 25_000);
  } catch (err) {
    return { status: "error", isDir: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (res.timedOut) return { status: "error", isDir: false, error: "Timed out checking cloud storage" };
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const info = JSON.parse(res.stdout) as Record<string, unknown>;
      return { status: "ok", isDir: info?.IsDir === true, error: null };
    } catch (err) {
      return { status: "error", isDir: false, error: `Unexpected rclone output: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const errText = (res.stderr || res.stdout || "").trim();
  if (isNotFoundError(res.code, errText.toLowerCase())) return { status: "missing", isDir: false, error: null };
  return { status: "error", isDir: false, error: errText || `rclone check failed (exit code ${res.code})` };
}

export interface DeleteRemoteFolderResult {
  ok: boolean;
  /** Files that are gone afterwards. On a partial failure this is re-checked against Drive. */
  removed: string[];
  error: string | null;
}

/**
 * Deletes a folder and everything in it. `files` is the folder's listing taken just before,
 * so each removed file can be dropped from the library like a single movie delete.
 */
export async function deleteRemoteFolder(
  relDir: string,
  files: StorageEntry[],
  permanent = false
): Promise<DeleteRemoteFolderResult> {
  const cleanDir = relDir.replace(/^\/+|\/+$/g, "");
  if (!cleanDir) return { ok: false, removed: [], error: "Refusing to delete the storage root" };
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) return { ok: false, removed: [], error: "rclone was not found" };

  const args = ["purge", `${REMOTE}${cleanDir}`];
  if (permanent) args.push("--drive-use-trash=false");
  let res: ExecResult | null = null;
  let error: string | null = null;
  try {
    res = await runProcess(rcloneBin, args, 300_000);
    if (res.timedOut) error = "Timed out deleting folder from cloud storage";
    else if (res.code !== 0 && !isNotFoundError(res.code, (res.stderr || res.stdout || "").toLowerCase())) {
      error = (res.stderr || res.stdout || "").trim() || `rclone purge failed (exit code ${res.code})`;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  let removed = files.map((file) => file.path);
  if (error) {
    // Part of the folder may be gone. Forget only the files that no longer exist.
    try {
      const left = new Set((await listRemoteFolderFiles(cleanDir)).map((file) => file.path));
      removed = removed.filter((filePath) => !left.has(filePath));
    } catch {
      removed = [];
    }
  }
  for (const filePath of removed) forgetRemoteFile(filePath);
  return { ok: !error, removed, error };
}

async function fetchRcCounters(rcAddr: string, authorization?: string): Promise<Record<string, unknown> | null> {
  if (!rcAddr) return null;
  if (!rcAddr.startsWith("127.0.0.1:") && !rcAddr.startsWith("localhost:")) {
    return null;
  }

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authorization) headers.Authorization = authorization;
    const resp = await fetch(`http://${rcAddr}/core/stats`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(500),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

let samplingStreamReads = false;
export async function sampleStreamDriveReads(): Promise<void> {
  const proc = streamProc;
  if (samplingStreamReads || !proc || !streamRcdAddr || !streamRcdAuthHeader) return;
  samplingStreamReads = true;
  try {
    const data = await fetchRcCounters(streamRcdAddr, streamRcdAuthHeader);
    if (data) recordDriveCounter("read", proc, data.bytes);
  } finally {
    samplingStreamReads = false;
  }
}

export async function fetchRcStats(
  rcAddr: string,
  authorization?: string,
  expectedTotalBytes?: number,
): Promise<JobStats | null> {
  const data = await fetchRcCounters(rcAddr, authorization);
  if (!data) return null;

  const transferring = Array.isArray(data.transferring) ? data.transferring : [];
  const active: Record<string, unknown> =
    transferring.length > 0 && transferring[0] && typeof transferring[0] === "object"
      ? (transferring[0] as Record<string, unknown>)
      : {};
  const hasActive = Object.keys(active).length > 0;

  const rawName = String(active.name ?? "").trim();
  const totalBytesNum = Number(active.size ?? data.totalBytes ?? 0);
  const reportedTotal = Number.isFinite(totalBytesNum) && totalBytesNum > 0 ? Math.trunc(totalBytesNum) : 0;
  const fallbackTotal = reportedTotal === 0 && expectedTotalBytes && Number.isFinite(expectedTotalBytes) && expectedTotalBytes > 0
    ? Math.trunc(expectedTotalBytes)
    : 0;
  const totalBytes = reportedTotal > 0 ? reportedTotal : fallbackTotal;

  const doneBytesRaw = hasActive ? active.bytes ?? 0 : data.bytes ?? 0;
  const doneBytesNum = Number(doneBytesRaw);
  const doneBytes = Number.isFinite(doneBytesNum) && doneBytesNum >= 0 ? Math.trunc(doneBytesNum) : 0;

  const speedRaw = Number(active.speedAvg ?? data.speed ?? active.speed ?? 0);
  const speed = Number.isFinite(speedRaw) && speedRaw > 0 ? speedRaw : 0;
  const totalSpeed = Number(data.speed ?? speed);
  const errors = Number(data.errors ?? 0);

  let eta: number | null = null;
  const etaRaw = active.eta !== undefined && active.eta !== null ? active.eta : data.eta;
  if (etaRaw !== undefined && etaRaw !== null) {
    const etaNum = Number(etaRaw);
    if (Number.isFinite(etaNum) && etaNum >= 0) {
      eta = Math.trunc(etaNum);
    }
  }
  if ((eta === null || eta === 0) && totalBytes > doneBytes && speed > 0) {
    eta = Math.ceil((totalBytes - doneBytes) / speed);
  }

  let pct: number | null = null;
  if (totalBytes > 0) {
    pct = Math.min(100, Math.max(0, (doneBytes / totalBytes) * 100));
  } else if (active.percentage !== undefined && active.percentage !== null) {
    const parsedPct = Number(active.percentage);
    if (Number.isFinite(parsedPct)) {
      pct = parsedPct;
    }
  }
  const roundedPct = pct !== null ? Math.round(pct * 10) / 10 : null;

  let elapsed: number | null = null;
  if (data.elapsedTime !== undefined && data.elapsedTime !== null) {
    const elNum = Number(data.elapsedTime);
    if (Number.isFinite(elNum)) {
      elapsed = Math.trunc(elNum);
    }
  }

  return {
    name: rawName || null,
    bytes: doneBytes,
    totalBytes: totalBytes > 0 ? totalBytes : null,
    percentage: roundedPct,
    percent: roundedPct,
    speed,
    totalSpeed: Number.isFinite(totalSpeed) && totalSpeed >= 0 ? totalSpeed : speed,
    errors: Number.isFinite(errors) && errors > 0 ? errors : 0,
    eta,
    elapsed,
    exact: true,
  };
}

export function normalizeSourceRemote(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const withColon = trimmed.endsWith(":") ? trimmed : `${trimmed}:`;
  if (!/^[A-Za-z0-9_.-]+:$/.test(withColon)) return null;
  if (withColon.toLowerCase() === REMOTE.toLowerCase()) return null;
  return withColon;
}

async function getCryptWrappedTarget(rcloneBin: string): Promise<{ remote: string; prefix: string } | null> {
  try {
    const res = await runProcess(rcloneBin, ["config", "show", REMOTE_NAME], 10_000);
    if (res.timedOut || res.code !== 0) return null;
    const match = /^\s*remote\s*=\s*(.+)$/m.exec(res.stdout);
    if (!match) return null;
    const raw = match[1].trim();
    const colon = raw.indexOf(":");
    if (colon <= 0) return null;
    const remote = `${raw.slice(0, colon + 1)}`;
    const prefix = raw.slice(colon + 1).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return { remote: remote.toLowerCase(), prefix: prefix.toLowerCase() };
  } catch {
    return null;
  }
}

export async function listSourceRemotes(): Promise<string[]> {
  const rcloneBin = requireRcloneBin();
  const res = await runProcess(rcloneBin, ["listremotes"], 15_000);
  if (res.timedOut) throw new Error("Timed out listing rclone remotes");
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone listremotes failed (exit code ${res.code})`);
  }
  const remotes: string[] = [];
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    const normalized = normalizeSourceRemote(line);
    if (normalized) remotes.push(normalized);
  }
  return remotes;
}

export async function listSourceRemoteVideos(
  sourceRemote: string,
  subpath = ""
): Promise<SourceRemoteFile[]> {
  const remote = normalizeSourceRemote(sourceRemote);
  if (!remote) throw new Error("Invalid source cloud remote");
  const cleanSub = String(subpath || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (cleanSub.includes("\0") || cleanSub.split("/").includes("..")) {
    throw new Error("Invalid source folder path");
  }
  const rcloneBin = requireRcloneBin();
  const target = cleanSub ? `${remote}${cleanSub}` : remote;
  const [res, cryptTarget] = await Promise.all([
    runProcess(rcloneBin, ["lsjson", "-R", "--files-only", "--fast-list", target], 120_000),
    getCryptWrappedTarget(rcloneBin),
  ]);
  if (res.timedOut) throw new Error(`Timed out scanning ${target}`);
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone lsjson failed (exit code ${res.code})`);
  }
  const rawItems = JSON.parse(res.stdout || "[]") as unknown;
  if (!Array.isArray(rawItems)) return [];

  const skipPrefix =
    cryptTarget && cryptTarget.remote === remote.toLowerCase() && cryptTarget.prefix
      ? `${cryptTarget.prefix}/`
      : null;

  const files: SourceRemoteFile[] = [];
  for (const raw of rawItems) {
    const norm = normalizeLibraryItem(raw);
    if (!norm || norm.Size <= 0) continue;
    const fullPath = cleanSub ? `${cleanSub}/${norm.Path}` : norm.Path;
    if (skipPrefix && (fullPath.toLowerCase() === cryptTarget!.prefix || fullPath.toLowerCase().startsWith(skipPrefix))) {
      continue;
    }
    const base = fullPath.includes("/") ? fullPath.slice(fullPath.lastIndexOf("/") + 1) : fullPath;
    if (base.startsWith(".")) continue;
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot).toLowerCase() : "";
    if (!VIDEO_EXTS.has(ext)) continue;
    files.push({
      path: fullPath,
      name: base,
      size: norm.Size,
      modTime: norm.ModTime,
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export async function statSourceRemoteFile(
  sourceRemote: string,
  relPath: string
): Promise<VerifyRemoteFileResult> {
  const remote = normalizeSourceRemote(sourceRemote);
  if (!remote) return { status: "error", info: null, error: "Invalid source cloud remote" };
  const cleanPath = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanPath || cleanPath.includes("\0") || cleanPath.split("/").includes("..")) {
    return { status: "error", info: null, error: "Invalid source file path" };
  }
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) return { status: "error", info: null, error: "rclone was not found" };

  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, ["lsjson", "--stat", `${remote}${cleanPath}`], 25_000);
  } catch (err) {
    return { status: "error", info: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (res.timedOut) return { status: "error", info: null, error: `Timed out checking ${remote}` };
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const info = JSON.parse(res.stdout) as Record<string, unknown>;
      if (info && typeof info === "object" && !info.IsDir) {
        const parsedSize = Number.parseInt(String(info.Size ?? 0), 10);
        return {
          status: "ok",
          info: {
            ...(typeof info.ID === "string" && info.ID ? { ID: info.ID } : {}),
            Path: cleanPath,
            Name: cleanPath.includes("/") ? cleanPath.slice(cleanPath.lastIndexOf("/") + 1) : cleanPath,
            Size: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
            ModTime: String(info.ModTime ?? ""),
            MimeType: String(info.MimeType ?? ""),
          },
          error: null,
        };
      }
      return { status: "missing", info: null, error: "Source file was not found." };
    } catch (err) {
      return {
        status: "error",
        info: null,
        error: `Unexpected rclone output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const errText = (res.stderr || res.stdout || "").trim();
  if (isNotFoundError(res.code, errText.toLowerCase())) {
    return { status: "missing", info: null, error: "Source file was not found." };
  }
  return { status: "error", info: null, error: errText || `rclone check failed (exit code ${res.code})` };
}
