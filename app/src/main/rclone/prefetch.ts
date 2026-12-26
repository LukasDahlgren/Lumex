import * as http from "http";
import type { Readable } from "stream";
import { tracePlayback } from "../playback-trace";
import { mediaCache, sharedCacheUsage, sharedUploadsSettled } from "../shared-cache";
import { HEAD_CACHE_BYTES, MAX_CUES_CACHE_BYTES, PlaybackRangeCache, type RangeResponse } from "../playback-range-cache";
import { type HostCache, joinRanges, openCachedRange } from "../web-share-host-cache";
import { prefetchMemoryPlan } from "../playback-memory";
import { validRange } from "../playback-resume";
import { traceDrive, isDriveTraceEnabled } from "../drive-trace";
import { LibraryRawItem } from "../../shared/types";
import { REMOTE_NAME } from "../config";
import { DIRECT_LEAD_BYTES, DirectDrive } from "./direct-drive";
import { normalizePlaybackRelPath } from "./process";
import {
  PlaybackTarget,
  awaitBackend,
  backendPathFor,
  getBoundedBackendAgent,
  getStreamBackendAgent,
  isStreamServerRunning,
  playbackBackoffError,
  streamState,
} from "./state";

// In-memory startup caches (header, Cues, start/resume windows) bounded by total RAM budget.
const MAX_RANGE_CACHES = 16;
const IDLE_MEDIA_WINDOW_EVICT_MS = 30 * 60 * 1000;
const MAX_SIDECAR_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_SIDECAR_TOTAL_BYTES = 24 * 1024 * 1024;
const PREFETCH_SIDECAR_TIMEOUT_MS = 10_000;
const MAX_PREFETCH_SIDECARS_PER_MOVIE = 4;
const PREFETCH_DENIAL_GRACE_MS = 10_000;
// Only a confirmed play (or an explicit prefetch) uses the range cache; probes and copied URLs stream directly.
const PLAYBACK_PREFETCH_WINDOW_MS = 60_000;

const rangeCaches = new Map<string, PlaybackRangeCache>();
let pinnedRangeCaches: ReadonlySet<string> = new Set();
let favoriteHeaders: ReadonlySet<string> = new Set();
let libraryVersions = new Map<string, LibraryRawItem>();
const sidecarCache = new Map<string, { data: Buffer; contentType: string; movieRelPath: string }>();
let sidecarCacheBytes = 0;
let idleCacheEvictTimer: NodeJS.Timeout | null = null;
const prefetchAllowedUntil = new Map<string, number>();
const pendingPlayStart = new Map<string, number>();
// LUMEX_DIRECT_DRIVE=0 reads everything through rclone, to compare or to rule it out.
const directDrive = process.env.LUMEX_DIRECT_DRIVE === "0" ? undefined : new DirectDrive(REMOTE_NAME);
/** A direct read that has not started by now is left to rclone. */
const DIRECT_FIRST_BYTES_MS = 1500;

/**
 * Records the expected start offset for a pending Play and, when its start or resume window is
 * already in RAM, opens the Drive range after it right away: that round trip (often 1-1.5 s) then
 * overlaps the HDR check and resume prompt as well as mpv's load. Confirmation tries again for a
 * window that was still filling. An unused parked range closes itself after 15 s.
 */
export function notePlayPrefetchStart(relPath: string, startSec: number): void {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return;
  pendingPlayStart.set(clean, Math.max(0, startSec));
  rangeCaches.get(clean)?.prepareContinuation(Math.max(0, startSec));
}

/** Clears recorded Play start offsets (e.g. when a play is cancelled before confirmation). */
export function clearPendingPlayStart(relPath?: string): void {
  if (relPath === undefined) {
    pendingPlayStart.clear();
    return;
  }
  const clean = normalizePlaybackRelPath(relPath);
  if (clean) pendingPlayStart.delete(clean);
}

/** Destroys unused parked continuations on `relPath` once no active reader or token remains. */
export function dropParkedRangeContinuations(relPath: string): void {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return;
  const cache = rangeCaches.get(clean);
  if (cache && !cache.inUse) cache.dropParkedContinuations();
}

export function getCachedSidecar(relPath: string): { data: Buffer; contentType: string; movieRelPath: string } | undefined {
  return sidecarCache.get(relPath);
}

let playbackDiskCache: () => HostCache | null = () => null;

/** Lets playback on this device read the Web Share host cache (web-share-host-cache.ts). Read-only. */
export function setPlaybackDiskCache(active: () => HostCache | null): void {
  playbackDiskCache = active;
}

/** The movie in the host cache, by the library's version of it. */
function onDisk(relPath: string): { cache: HostCache; version: string; item: LibraryRawItem } | undefined {
  const cache = playbackDiskCache();
  const item = libraryVersions.get(relPath);
  if (!cache || !item?.ModTime || !Number.isSafeInteger(item.Size) || item.Size <= 0) return undefined;
  return { cache, item, version: cache.versionOf(relPath, item.Size, item.ModTime) };
}

/** Bytes of each movie read from the host cache instead of Drive since they were last taken. */
const diskServed = new Map<string, number>();

/** So a preload that came from this device's disk does not use up the speculative Drive allowance. */
export function takeDiskServedBytes(relPath: string): number {
  const bytes = diskServed.get(relPath) ?? 0;
  diskServed.delete(relPath);
  return bytes;
}

/** Media bytes of each movie that preloads took from the shared cache since they were last taken. */
const sharedServed = new Map<string, number>();
/** Movies with a range opened on Drive since they were last taken. */
const driveRead = new Set<string>();

/**
 * What a movie's reads took from this device's disk and the shared cache, and whether any of them
 * went to Drive, since this was last called. The two counts never cover the same bytes.
 */
export function takeCacheServed(relPath: string): { bytes: number; fromDrive: boolean } {
  const bytes = takeDiskServedBytes(relPath) + (sharedServed.get(relPath) ?? 0);
  const fromDrive = driveRead.has(relPath);
  sharedServed.delete(relPath);
  driveRead.delete(relPath);
  return { bytes, fromDrive };
}

/** A movie range that begins with whatever the host cache holds of it and continues from Drive. */
export async function openMovieRange(
  relPath: string,
  start: number,
  end?: number,
  options?: { signal?: AbortSignal; timeoutMs?: number; urgent?: boolean },
): Promise<RangeResponse> {
  const drive = () => {
    driveRead.add(relPath);
    return openDriveRange(relPath, start, end, options);
  };
  const disk = onDisk(relPath);
  if (!disk || options?.signal?.aborted || playbackBackoffError()) return drive();
  const { cache, version, item } = disk;
  const stop = Math.min(end === undefined ? item.Size : end + 1, item.Size);
  const body = openCachedRange(cache, version, start, stop, async (from, _to, signal) => {
    driveRead.add(relPath);
    const response = await openBackendRange(relPath, from, end, { signal, timeoutMs: options?.timeoutMs });
    signal.addEventListener("abort", () => response.destroy(), { once: true });
    if (validRange(response, from, item.Size) !== undefined) return response;
    response.on("error", () => {});
    response.destroy();
    if (validRange(response, from, undefined) !== undefined) {
      // Drive has a different file than the library lists: drop the old one so the next Play works.
      void cache.forget(version);
      setImmediate(() => disposeRangeCache(relPath));
    }
    throw new Error(`Range not usable (HTTP ${response.statusCode})`);
  });
  if (!body) return drive();
  if (end !== undefined) {
    diskServed.set(relPath, (diskServed.get(relPath) ?? 0) + Math.min(stop, cache.coveredTo(version, start)) - start);
  }
  tracePlayback(`host cache: serving bytes=${start}-${end ?? ""} from disk`);
  return asRangeResponse(body, start, stop, item);
}

/**
 * A range from Drive. Where a wait would show, its first bytes come straight from Drive in one request
 * (direct-drive.ts) while rclone, which needs two, opens the rest.
 */
async function openDriveRange(
  relPath: string,
  start: number,
  end?: number,
  options?: { signal?: AbortSignal; timeoutMs?: number; urgent?: boolean },
): Promise<RangeResponse> {
  const throughRclone = () => openBackendRange(relPath, start, end, options);
  const item = libraryVersions.get(relPath);
  if (!directDrive || !item || start <= 0 || start >= item.Size || options?.signal?.aborted || playbackBackoffError()) return throughRclone();
  const stop = Math.min(end === undefined ? item.Size : end + 1, item.Size);
  // A short range is one request instead of two. A long one costs an extra request, so only a waiting viewer gets it.
  if (stop - start > DIRECT_LEAD_BYTES && !options?.urgent) return throughRclone();
  const covered = Math.min(stop, start + DIRECT_LEAD_BYTES);
  const abort = new AbortController();
  const signal = options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  const lead = directDrive.open(item, start, covered, signal);
  if (!lead) {
    // Ready for the next jump, also after the login was renewed. Titles that are only warmed are not worth the requests.
    if (options?.urgent) void directDrive.prepare(item);
    return throughRclone();
  }

  const openRest = async (from: number): Promise<Readable> => {
    const response = await openBackendRange(relPath, from, end, { signal, timeoutMs: options?.timeoutMs });
    response.on("error", () => {});
    if (signal.aborted || validRange(response, from, item.Size) === undefined) {
      response.destroy();
      throw new Error(`Range not usable (HTTP ${response.statusCode})`);
    }
    signal.addEventListener("abort", () => response.destroy(), { once: true });
    return response;
  };
  let ahead = covered < stop ? openRest(covered) : undefined;
  ahead?.catch(() => {});

  const requested = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer in time")), DIRECT_FIRST_BYTES_MS);
  });
  const waiting = lead.next();
  waiting.catch(() => {});
  const first = await Promise.race([waiting, late]).catch((error: unknown) => {
    tracePlayback(`direct drive: reading bytes=${start}- through rclone instead (${error instanceof Error ? error.message : "unknown error"})`);
  });
  clearTimeout(timer);
  if (!first || first.done) {
    abort.abort();
    return throughRclone();
  }
  tracePlayback(`direct drive: bytes=${start}-${covered - 1} first bytes: ${Math.round(performance.now() - requested)}ms`);

  async function* read(): AsyncGenerator<Buffer> {
    yield first!.value as Buffer;
    try {
      yield* lead!;
    } catch (error) {
      if (signal.aborted) throw error;
      tracePlayback(`direct drive: stopped early (${error instanceof Error ? error.message : "unknown error"}), rclone continues`);
    }
  }
  const body = joinRanges(read, start, covered, stop, (from) => {
    const opened = from === covered ? ahead : undefined;
    ahead = undefined;
    return opened ?? openRest(from);
  }, signal);
  body.once("close", () => abort.abort());
  return asRangeResponse(body, start, stop, item, false);
}

function asRangeResponse(body: Readable, start: number, stop: number, item: LibraryRawItem, fromDisk = true): RangeResponse {
  return Object.assign(body, {
    fromDisk,
    statusCode: 206,
    headers: {
      "accept-ranges": "bytes",
      "content-range": `bytes ${start}-${stop - 1}/${item.Size}`,
      "content-length": String(stop - start),
      ...(item.MimeType ? { "content-type": item.MimeType } : {}),
    },
  }) as unknown as RangeResponse;
}

/** A range request the proxy makes itself, ahead of the player or to resume a dropped response. */
export async function openBackendRange(
  relPath: string,
  start: number,
  end?: number,
  options?: { signal?: AbortSignal; timeoutMs?: number; bounded?: boolean },
): Promise<http.IncomingMessage> {
  if (options?.signal?.aborted) throw new Error("Range request aborted");
  if (streamState.activePrefetchCounts.has(relPath) && !isStreamServerRunning() && !streamState.backendRecovery) {
    const ensured = await streamState.ensureStreamServer("", 180);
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
      agent: options?.bounded ? getBoundedBackendAgent() : getStreamBackendAgent(),
    }, (response) => {
      cleanup();
      tracePlayback(`stream cache GET ${range} response: ${Math.round(performance.now() - started)}ms (HTTP ${response.statusCode})`);
      streamState.lastStreamActivityMs = Date.now();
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

function scheduleIdleMediaWindowEvict(): void {
  if (idleCacheEvictTimer) clearTimeout(idleCacheEvictTimer);
  idleCacheEvictTimer = setTimeout(() => {
    idleCacheEvictTimer = null;
    if (streamState.activePlayersChecker() || streamState.activePrefetches > 0 || streamState.activeProxyRequests.size > 0) {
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

// Keep warm windows across plays when they fit. In particular a credits preload
// must never evict the movie whose player is still reading through the proxy.
function playerOwnsCache(path: string, cache: PlaybackRangeCache): boolean {
  if (cache.inUse) return true;
  for (const token of streamState.pathToTokens.get(path) ?? []) {
    if (streamState.tokenToTarget.get(token)?.sessionKind === "movie") return true;
  }
  return false;
}

function enforceRangeCacheBudget(protectRelPath?: string): void {
  const protectedCache = (path: string, cache: PlaybackRangeCache) => path === protectRelPath || playerOwnsCache(path, cache);
  const budgetBytes = prefetchMemoryPlan().budgetMiB * 1024 * 1024;
  let total = getPrefetchCacheMemoryBytes();
  // Pass 1a: evict large media windows from non-pinned (browsed page/hover) entries first so
  // Continue Watching resumes survive casual library browsing.
  if (total > budgetBytes) {
    for (const [relPath, cache] of rangeCaches) {
      if (total <= budgetBytes) break;
      if (protectedCache(relPath, cache) || pinnedRangeCaches.has(relPath)) continue;
      total -= cache.evictMediaWindows();
    }
  }
  // Pass 1b: if still over budget, evict media windows from oldest pinned entries (keeping header + Cues).
  if (total > budgetBytes) {
    for (const [relPath, cache] of rangeCaches) {
      if (total <= budgetBytes) break;
      if (protectedCache(relPath, cache) || !pinnedRangeCaches.has(relPath)) continue;
      total -= cache.evictMediaWindows();
    }
  }
  // Keep compact Favorite headers and indexes even after their large page windows are gone.
  // Stable sort preserves least-recently-used order within each priority.
  const rank = (path: string) => favoriteHeaders.has(path) ? 2 : pinnedRangeCaches.has(path) ? 1 : 0;
  if (total <= budgetBytes && rangeCaches.size <= MAX_RANGE_CACHES) return;
  for (const [relPath, cache] of [...rangeCaches].sort(([a], [b]) => rank(a) - rank(b))) {
    if (total <= budgetBytes && rangeCaches.size <= MAX_RANGE_CACHES) break;
    if (protectedCache(relPath, cache)) continue;
    disposeRangeCache(relPath);
    total = getPrefetchCacheMemoryBytes();
  }
}

/** Lets the proxy cache the start of `relPath` and prefetch its index for a play that was just confirmed. */
export function allowPlaybackPrefetch(relPath: string): void {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return;
  prefetchAllowedUntil.set(clean, Date.now() + PLAYBACK_PREFETCH_WINDOW_MS);
  enforceRangeCacheBudget(clean);
  const item = libraryVersions.get(clean);
  if (item) void directDrive?.prepare(item);
  const startSec = pendingPlayStart.get(clean);
  if (startSec !== undefined) {
    pendingPlayStart.delete(clean);
    rangeCaches.get(clean)?.prepareContinuation(startSec);
  }
}

export function isConfirmedPlayback(relPath: string): boolean {
  const until = prefetchAllowedUntil.get(relPath);
  if (until !== undefined && until <= Date.now()) prefetchAllowedUntil.delete(relPath);
  if (until !== undefined && until > Date.now()) return true;
  // Keep cold-seek capture working throughout an active play session (even after >60 s or pause).
  return streamState.activePlayersChecker() && streamState.pathToTokens.has(relPath);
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

/** The Dolby Vision profile from a movie's cached header, when its Tracks element is in RAM (see matroskaDolbyVisionProfile). */
export function cachedDolbyVisionProfile(relPath: string): number | null | undefined {
  const clean = normalizePlaybackRelPath(relPath);
  return clean ? rangeCaches.get(clean)?.dolbyVisionProfile() : undefined;
}

export function hasRangeCache(relPath: string): boolean {
  return rangeCaches.has(relPath);
}

export function usesRangeCache(relPath: string): boolean {
  if (isConfirmedPlayback(relPath)) return true;
  return rangeCaches.has(relPath);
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

export function rangeCacheFor(target: PlaybackTarget): PlaybackRangeCache {
  let cache = rangeCaches.get(target.relPath);
  if (cache) {
    rangeCaches.delete(target.relPath);
  } else {
    const relPath = target.relPath;
    cache = new PlaybackRangeCache(
      (start, end, options) => openMovieRange(relPath, start, end, options),
      relPath,
      () => streamState.unindexedPlaybackListener?.(relPath),
      () => enforceRangeCacheBudget(relPath),
    );
  }
  rangeCaches.set(target.relPath, cache);
  scheduleIdleMediaWindowEvict();
  enforceRangeCacheBudget(target.relPath);
  return cache;
}

export function disposeRangeCache(relPath?: string): void {
  for (const [path, cache] of [...rangeCaches]) {
    if (relPath !== undefined && path !== relPath) continue;
    rangeCaches.delete(path);
    cache.dispose();
  }
  if (relPath === undefined) {
    prefetchAllowedUntil.clear();
    pendingPlayStart.clear();
    sidecarCache.clear();
    sidecarCacheBytes = 0;
    if (idleCacheEvictTimer) { clearTimeout(idleCacheEvictTimer); idleCacheEvictTimer = null; }
  } else {
    prefetchAllowedUntil.delete(relPath);
    pendingPlayStart.delete(relPath);
    for (const [subPath, sidecar] of [...sidecarCache]) {
      if (subPath === relPath || sidecar.movieRelPath === relPath) {
        sidecarCache.delete(subPath);
        sidecarCacheBytes = Math.max(0, sidecarCacheBytes - sidecar.data.length);
      }
    }
  }
}

export function detachRangeCacheStreams(): void {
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
      bounded: true,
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
  /** Fill local RAM without reading or populating the shared cache. */
  memoryOnly?: boolean;
  /** A credits preload must leave room for the current player. */
  nextEpisode?: boolean;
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
  if (options.nextEpisode) {
    // All other idle windows can be evicted. Keep the current player, existing
    // sidecars and this episode's index within the same RAM budget.
    let reserved = sidecarCacheBytes + windowBytes + MAX_CUES_CACHE_BYTES + (startSec > 0 ? HEAD_CACHE_BYTES : 0);
    reserved += Math.min(options.sidecars?.length ?? 0, MAX_PREFETCH_SIDECARS_PER_MOVIE) * MAX_SIDECAR_CACHE_BYTES;
    for (const [path, cache] of rangeCaches) {
      if (path !== clean && playerOwnsCache(path, cache)) reserved += cache.memoryBytes();
    }
    if (reserved > prefetchMemoryPlan().budgetMiB * 1024 ** 2) return false;
  }
  streamState.activePrefetches += 1;
  const trackedPaths = [
    clean,
    ...(options.sidecars ?? [])
      .slice(0, MAX_PREFETCH_SIDECARS_PER_MOVIE)
      .map((s) => normalizePlaybackRelPath(s))
      .filter((s): s is string => Boolean(s)),
  ];
  const cleanSidecars = trackedPaths.slice(1);
  for (const p of trackedPaths) {
    streamState.activePrefetchCounts.set(p, (streamState.activePrefetchCounts.get(p) ?? 0) + 1);
  }
  try {
    // Let a complete shared or disk hit warm RAM without even starting the Drive backend.
    const shared = options.memoryOnly ? undefined : mediaCache(libraryVersions.get(clean));
    const disk = onDisk(clean);
    if ((!shared && !(disk && disk.cache.coveredTo(disk.version, 0) > 0)) || isStreamServerRunning()) {
      const ensured = await streamState.ensureStreamServer("", 180);
      if (!ensured.ok || options.signal?.aborted) return false;
    }
    const cache = rangeCacheFor({ relPath: clean, encodedName: "" });
    const ok = await cache.prefetch({
      startSec,
      windowBytes,
      shared,
      ...(disk ? { diskCoveredTo: (position: number) => disk.cache.coveredTo(disk.version, position) } : {}),
      onSharedBytes: (bytes: number) => sharedServed.set(clean, (sharedServed.get(clean) ?? 0) + bytes),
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
    streamState.activePrefetches = Math.max(0, streamState.activePrefetches - 1);
    const graceUntil = Date.now() + PREFETCH_DENIAL_GRACE_MS;
    for (const p of trackedPaths) {
      const next = (streamState.activePrefetchCounts.get(p) ?? 1) - 1;
      if (next <= 0) streamState.activePrefetchCounts.delete(p);
      else streamState.activePrefetchCounts.set(p, next);
      streamState.recentPrefetchUntil.set(p, graceUntil);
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
  if (signal?.aborted) return false;
  // Older servers can't report usage: don't seed blindly into their LRU.
  const room = usage !== undefined && usage.bytes < usage.limit * SEED_MAX_FILL;
  seedUsage = { at: Date.now(), room };
  return room;
}

/** "full" means no room for any movie, so the caller should drop the rest of its seeds. */
export type SeedResult = "stored" | "present" | "skipped" | "full";

/**
 * Puts a movie's header, seek index and start window in the shared cache without keeping them in
 * RAM. Movies already stored cost two lookups and no media bytes. "skipped" means no cache or a
 * failed fill, and the caller should retry later.
 */
export async function seedPlaybackTarget(relPath: string, options: { windowBytes: number; signal?: AbortSignal }): Promise<SeedResult> {
  const clean = normalizePlaybackRelPath(relPath);
  const item = clean ? libraryVersions.get(clean) : undefined;
  const shared = mediaCache(item);
  if (!clean || !shared?.has || options.signal?.aborted || playbackBackoffError()) return "skipped";
  if (!(await sharedCacheHasRoom(options.signal))) return options.signal?.aborted ? "skipped" : "full";
  const startOffset = Math.min(shared.size, HEAD_CACHE_BYTES);
  const [index, start] = await Promise.all([
    shared.has("index", 0, options.signal),
    startOffset >= shared.size ? true : shared.has("start", startOffset, options.signal),
  ]);
  if (index && start) return "present";
  if (options.signal?.aborted) return "skipped";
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
  if (!options.signal?.aborted && cache && !cache.inUse && !streamState.activePrefetchCounts.has(clean) && !pinnedRangeCaches.has(clean)) {
    if (!wasCached && !favoriteHeaders.has(clean)) disposeRangeCache(clean);
    else cache.evictMediaWindows();
  }
  if (!ok || options.signal?.aborted) return "skipped";
  // A window already in RAM, or an upload the client declined, leaves nothing new in the bucket.
  const stored = await Promise.all([shared.has("index", 0), startOffset >= shared.size ? true : shared.has("start", startOffset)]);
  return stored.every(Boolean) ? "stored" : "skipped";
}
