import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DEV_DATA_DIR, getDataDir, REPO_ROOT, REMOTE } from "./config";
import { isLabEnabled } from "./labs";
import { applySharedState, getSharedState } from "./store";
import { isSharedPath, queueSync, setSyncSink } from "./sync-events";
import { SyncEngine, SyncStatus, writeAtomic } from "./sync-engine";
import { applyFolders } from "./folders";
import {
  applySyncedDiscoverFeedback,
  applySyncedWatchlist,
  getWatchlistSyncBootstrap,
  hasLocalWatchlistSyncData,
} from "./watchlist-store";
import { startDriveActivitySync, stopDriveActivitySync, syncDriveActivityNow } from "./drive-activity";
import { startRemoteControl, stopRemoteControl } from "./remote-control";
import {
  getTransferSyncDeviceInfo,
  refreshTransferSyncOnFocus,
  startTransferSync,
  stopTransferSync,
  syncTransferStateNow,
} from "./transfer-sync";
import { startPlaybackDiagnosticUpload } from "./playback-diagnostics";
import { configureSharedCache } from "./shared-cache";
import { isPlaybackFinished } from "./resume-position";
import {
  applySyncedPlaybackTracks,
  applySyncedTrackNames,
  deleteMoviePlaybackSettings,
  getPlaybackTracksSyncBootstrap,
  queueAllTrackNames,
  renameMoviePlaybackSettings,
} from "./movie-playback-settings";
import { applySyncedSubtitleAppearance, readSubtitleAppearance } from "./subtitle-appearance";
import type { HomeShelfPreferences, MediaMeta, MovieProgress, Preferences, WatchHistoryItem } from "../shared/types";

let engine: SyncEngine | null = null;
let preferences: Preferences = {};
let progress: Record<string, MovieProgress> = {};
let history: WatchHistoryItem[] = [];
/**
 * reload=false: the renderer keeps its library and only applies `progress` (per-movie
 * playback state, null when cleared) and refreshes status, folders and preferences.
 */
export type CloudChange = {
  reload?: boolean;
  progress?: Record<string, MovieProgress | null>;
  watchlistChanged?: boolean;
};
let notify: ((change?: CloudChange) => void) | undefined;
let disabledError: string | null = null;
let cloudConnection: { url: string; token: string } | null = null;
const sessionPaths = new Map<string, string>();
const latestSessions = new Map<string, string>();

function read<T>(filename: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(filename, "utf8")) as T; } catch { return fallback; }
}
const dataFile = (name: string) => path.join(getDataDir(), name);
function saveHistory(): void { writeAtomic(dataFile("watch-history.json"), { progress, history: history.slice(0, 200) }); }

export function getPreferences(): Preferences { return { ...preferences }; }
export function getProgress(relPath: string): MovieProgress | null { return progress[relPath] ? { ...progress[relPath] } : null; }
/** Tell the desktop window that shared state changed outside its own IPC (e.g. a Web Sharing toggle). */
export function notifyCloudChange(change: CloudChange): void { notify?.(change); }
/** Playback saves update one movie's progress; they must not make the renderer reload the library. */
function notifyProgress(relPath: string): void { notify?.({ reload: false, progress: { [relPath]: getProgress(relPath) } }); }
export function getHistory(): WatchHistoryItem[] { return history.map((item) => ({ ...item })); }
export function getSyncStatus(): SyncStatus {
  if (!isLabEnabled("cloudSync")) {
    return { enabled: false, connected: false, pending: 0, lastSyncAt: null, error: null };
  }
  return engine?.getStatus() || { enabled: false, connected: false, pending: 0, lastSyncAt: null, error: disabledError };
}
export function syncNow(): Promise<void> {
  if (!isLabEnabled("cloudSync")) return Promise.resolve();
  return Promise.all([
    engine?.flush() || Promise.resolve(),
    syncDriveActivityNow(),
    syncTransferStateNow(),
  ]).then(() => undefined);
}

export function refreshCloudOnFocus(): void {
  if (!isLabEnabled("cloudSync")) return;
  engine?.refreshOnFocus();
  refreshTransferSyncOnFocus();
}

export type CloudMetaLookup =
  | { status: "found"; meta: MediaMeta }
  | { status: "missing" | "unavailable" | "disabled" };

/** A failed/unsupported Railway lookup is not evidence that metadata is missing. */
export async function lookupCloudMeta(cacheKey: string): Promise<CloudMetaLookup> {
  if (!isLabEnabled("cloudSync")) return { status: "disabled" };
  if (!cloudConnection) return { status: disabledError ? "unavailable" : "disabled" };
  try {
    const response = await fetch(`${cloudConnection.url}/api/meta/lookup?cacheKey=${encodeURIComponent(cacheKey)}`, {
      headers: { Authorization: `Bearer ${cloudConnection.token}` },
      signal: AbortSignal.timeout(5000),
    });
    // Old servers return 404/405. Defer probing until the server supports lookup,
    // rather than downloading a movie again because an endpoint is unavailable.
    if (!response.ok) return { status: "unavailable" };
    const result = await response.json() as { meta?: MediaMeta | null };
    if (result?.meta === null) return { status: "missing" };
    if (!result?.meta || typeof result.meta !== "object" || Array.isArray(result.meta)) return { status: "unavailable" };
    if (result.meta.error) return { status: "missing" };
    return { status: "found", meta: result.meta };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Shared movie descriptions (with their backdrops) live in their own Railway
 * table, outside the sync outbox: an older server answers 404/405 here, and a
 * queued batch containing an unknown endpoint would fail the whole batch.
 */
export async function lookupCloudDescription(key: string): Promise<unknown> {
  if (!isLabEnabled("cloudSync") || !cloudConnection) return null;
  try {
    const response = await fetch(`${cloudConnection.url}/api/descriptions/lookup?key=${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${cloudConnection.token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    return ((await response.json()) as { description?: unknown })?.description ?? null;
  } catch {
    return null;
  }
}

export async function saveCloudDescription(key: string, description: unknown): Promise<void> {
  if (!isLabEnabled("cloudSync") || !cloudConnection) return;
  try {
    await fetch(`${cloudConnection.url}/api/descriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cloudConnection.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ key, description }),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* The next lookup that reaches TMDB uploads it again. */ }
}

export function normalizeMaxConcurrentTransfers(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isInteger(n)) return undefined;
  return Math.max(1, Math.min(4, n));
}

const HOME_SHELF_IDS = new Set(["because", "tonight", "spotlight", "recent", "rated", "rewatch", "forgotten", "random"]);
/** Shelf ids saved by older versions, and the shelf that replaced each (keeps its place and hidden state). */
const RENAMED_HOME_SHELVES: Record<string, string> = { premium: "spotlight" };
const homeShelfId = (item: unknown): unknown => (typeof item === "string" ? RENAMED_HOME_SHELVES[item] || item : item);

export function normalizeHomeShelves(value: unknown): HomeShelfPreferences | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.order) || !Array.isArray(raw.hidden)) return undefined;
  const order: string[] = [];
  for (const savedItem of raw.order) {
    const item = homeShelfId(savedItem);
    if (typeof item === "string" && HOME_SHELF_IDS.has(item) && !order.includes(item)) order.push(item);
  }
  for (const id of HOME_SHELF_IDS) {
    if (!order.includes(id)) order.push(id);
  }
  const hidden: string[] = [];
  for (const savedItem of raw.hidden) {
    const item = homeShelfId(savedItem);
    if (typeof item === "string" && HOME_SHELF_IDS.has(item) && !hidden.includes(item)) hidden.push(item);
  }
  return { order, hidden };
}

export function setPreferences(patch: Preferences, seed = false): Preferences {
  const valid: Preferences = {};
  if (["list", "grid"].includes(String(patch?.layout))) valid.layout = patch.layout;
  if (["title", "recent", "size", "duration", "watched"].includes(String(patch?.sort))) valid.sort = patch.sort;
  const maxConcurrentTransfers = normalizeMaxConcurrentTransfers(patch?.maxConcurrentTransfers);
  if (maxConcurrentTransfers !== undefined) valid.maxConcurrentTransfers = maxConcurrentTransfers;
  const homeShelves = normalizeHomeShelves(patch?.homeShelves);
  if (homeShelves !== undefined) valid.homeShelves = homeShelves;
  if (Object.keys(valid).length > 0) queueSync(seed ? "/api/preferences/seed" : "/api/preferences", { ...valid });
  preferences = seed ? { ...valid, ...preferences } : { ...preferences, ...valid };
  writeAtomic(dataFile("preferences.json"), preferences);
  notify?.({ reload: false });
  return getPreferences();
}

export function recordPlayback(relPath: string, title: string, positionSec = 0): string {
  const sessionId = randomUUID();
  sessionPaths.set(sessionId, relPath);
  latestSessions.set(relPath, sessionId);
  const playedAt = new Date().toISOString();
  const device = os.hostname();
  queueSync("/api/history/play", { path: relPath, title, device, positionSec, playedAt, sessionId });
  const old = progress[relPath];
  progress[relPath] = { ...old, positionSec, watched: Boolean(old?.watched), playCount: (old?.playCount || 0) + 1, lastPlayedAt: playedAt, device };
  history.unshift({ id: sessionId, path: relPath, title, device, positionSec, playedAt });
  history = history.slice(0, 200);
  saveHistory();
  notifyProgress(relPath);
  return sessionId;
}

export function savePlaybackProgress(relPath: string, sessionId: string, positionSec: number, durationSec: number | null, ended = false, final = false): void {
  relPath = sessionPaths.get(sessionId) || relPath;
  if (latestSessions.get(relPath) !== sessionId) return;
  if (!Number.isFinite(positionSec) || positionSec < 0) return;
  const old = progress[relPath];
  const duration = durationSec && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : old?.durationSec;
  const watched = Boolean(old?.watched || ended || isPlaybackFinished(positionSec, duration));
  const resumePosition = ended ? 0 : positionSec;
  const payload = { path: relPath, sessionId, positionSec: resumePosition, durationSec: duration ?? null, watched, device: os.hostname(), updatedAt: new Date().toISOString(),
    ...(ended ? { historyPositionSec: positionSec } : {}) };
  queueSync("/api/progress", payload, final);
  progress[relPath] = { ...old, positionSec: resumePosition, durationSec: duration, watched, playCount: old?.playCount || 1 };
  const item = history.find((entry) => entry.id === sessionId);
  if (item) { item.positionSec = positionSec; item.durationSec = duration; }
  saveHistory();
  notifyProgress(relPath);
}

/** A manual choice supersedes updates from the current playback session. */
export function setMovieWatched(relPath: string, watched: boolean): MovieProgress {
  if (typeof watched !== "boolean") throw new Error("Invalid watched status.");
  const old = progress[relPath];
  queueSync("/api/progress/watched", { path: relPath, watched, updatedAt: new Date().toISOString(), device: os.hostname() });
  latestSessions.delete(relPath);
  progress[relPath] = { ...old, positionSec: old?.positionSec || 0, playCount: old?.playCount || 0, watched };
  saveHistory();
  notifyProgress(relPath);
  return { ...progress[relPath] };
}

/** Reset saved resume timestamp while keeping play history. */
export function resetMovieProgress(relPath: string): MovieProgress {
  const old = progress[relPath];
  queueSync("/api/progress/reset", { path: relPath, updatedAt: new Date().toISOString(), device: os.hostname() });
  latestSessions.delete(relPath);
  progress[relPath] = { ...old, positionSec: 0, watched: Boolean(old?.watched), playCount: old?.playCount || 0 };
  saveHistory();
  notifyProgress(relPath);
  return { ...progress[relPath] };
}

export function renamePlayback(oldPath: string, newPath: string): void {
  for (const [session, relPath] of sessionPaths) if (relPath === oldPath) sessionPaths.set(session, newPath);
  const active = latestSessions.get(oldPath);
  if (active) { latestSessions.set(newPath, active); latestSessions.delete(oldPath); }
  if (progress[oldPath]) { progress[newPath] = progress[oldPath]; delete progress[oldPath]; }
  history.forEach((item) => { if (item.path === oldPath) item.path = newPath; });
  renameMoviePlaybackSettings(oldPath, newPath);
  saveHistory();
}
export function deletePlayback(relPath: string): void {
  latestSessions.delete(relPath);
  delete progress[relPath];
  deleteMoviePlaybackSettings(relPath);
  saveHistory();
}

function getPlaybackSettingsSyncBootstrap(): Record<string, unknown> | null {
  const tracks = getPlaybackTracksSyncBootstrap();
  const subtitleAppearance = readSubtitleAppearance();
  if (!Object.keys(tracks).length && !subtitleAppearance) return null;
  return {
    tracks,
    ...(subtitleAppearance ? { subtitleAppearance } : {}),
  };
}

export function startCloudSync(changed?: (change?: CloudChange) => void): void {
  if (changed) notify = changed;
  const onChanged = notify ?? (() => {});
  // Always load local preferences and watch history, even when Cloud Sync is disabled in Labs.
  preferences = read<Preferences>(dataFile("preferences.json"), {});
  const saved = read<{ progress: Record<string, MovieProgress>; history: WatchHistoryItem[] }>(dataFile("watch-history.json"), { progress: {}, history: [] });
  progress = saved.progress || {}; history = saved.history || [];

  // Tear down any previous remote sync instance cleanly before (re)starting or staying local-only.
  if (engine || cloudConnection) stopCloudSync();
  disabledError = null;
  if (!isLabEnabled("cloudSync")) {
    setSyncSink(null);
    return;
  }

  // Set when an exchange applies new shared data; status-only exchanges skip the library reload.
  let sharedDataChanged = false;
  let watchlistChanged = false;
  // Progress-only changes from an exchange reach the renderer as a patch, not a reload.
  let progressPatch: Record<string, MovieProgress | null> = {};
  const engineChanged = () => {
    const reload = sharedDataChanged;
    const wlChanged = watchlistChanged;
    const patch = progressPatch;
    sharedDataChanged = false;
    watchlistChanged = false;
    progressPatch = {};
    onChanged(reload
      ? { reload, ...(wlChanged ? { watchlistChanged: true } : {}) }
      : {
          reload: false,
          ...(Object.keys(patch).length ? { progress: patch } : {}),
          ...(wlChanged ? { watchlistChanged: true } : {}),
        });
  };
  try {
    // Never read sync configs from untrusted process.cwd(); use trusted app/data directories only.
    const dataDir = getDataDir();
    const legacyDataDir = path.join(path.dirname(dataDir === DEV_DATA_DIR ? REPO_ROOT : dataDir), "GWatch");
    const candidates = [
      path.dirname(process.execPath),
      process.env.PORTABLE_EXECUTABLE_DIR,
      REPO_ROOT,
      legacyDataDir,
      dataDir,
    ];
    const config = Object.assign(
      {},
      ...candidates
        .filter((dir): dir is string => Boolean(dir))
        .flatMap((dir) => [
          read<{ url?: string; token?: string }>(path.join(dir, ".gwatch-sync.json"), {}),
          read<{ url?: string; token?: string }>(path.join(dir, ".lumex-sync.json"), {}),
        ]),
    );
    const url = (process.env.LUMEX_SYNC_URL || config.url || "").trim().replace(/\/+$/, "");
    const token = (process.env.LUMEX_SYNC_TOKEN || config.token || "").trim();
    if (!url || !token) return;
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
      throw new Error("Cloud sync needs HTTPS (HTTP is allowed for localhost tests).");
    }
    const scope = createHash("sha256").update(`${url}|${REMOTE}`).digest("hex").slice(0, 16);
    engine = new SyncEngine({
      filename: dataFile(`sync-outbox-${scope}.json`), url, token, changed: engineChanged,
      bootstrap: () => {
        const playbackSettings = getPlaybackSettingsSyncBootstrap();
        return {
          ...getSharedState(),
          ...getWatchlistSyncBootstrap(),
          ...(playbackSettings ? { playbackSettings } : {}),
          preferences,
          progress: Object.fromEntries(Object.entries(progress).filter(([key]) => isSharedPath(key))),
          history: history.filter((item) => isSharedPath(item.path)),
        };
      },
      watchlistBootstrap: () => (hasLocalWatchlistSyncData() ? getWatchlistSyncBootstrap() : null),
      playbackSettingsBootstrap: getPlaybackSettingsSyncBootstrap,
      apply: (state, features) => {
        const oldPreferences = JSON.stringify(preferences);
        const oldProgress = progress;
        const oldHistory = JSON.stringify(history);
        if (applySharedState(state, { ...features, overrideMarkers: features.overrideMarkers === true })) sharedDataChanged = true;
        if (state.folders) applyFolders(state.folders);
        if (state.watchlist && applySyncedWatchlist(state.watchlist)) watchlistChanged = true;
        if (state.discover && applySyncedDiscoverFeedback(state.discover)) watchlistChanged = true;
        if (state.playbackSettings && typeof state.playbackSettings === "object" && !Array.isArray(state.playbackSettings)) {
          const pb = state.playbackSettings as Record<string, unknown>;
          applySyncedPlaybackTracks(pb.tracks);
          applySyncedTrackNames(pb.trackNames);
          applySyncedSubtitleAppearance(pb.subtitleAppearance);
        }
        // Names given before this server was set up were never queued for it: send them once.
        const namesSent = dataFile(`track-names-sync-${scope}.json`);
        if (features.trackNames && !fs.existsSync(namesSent)) {
          queueAllTrackNames();
          writeAtomic(namesSent, { sent: true });
        }
        if (state.preferences) preferences = state.preferences as Preferences;
        if (state.progress) progress = { ...Object.fromEntries(Object.entries(progress).filter(([key]) => !isSharedPath(key))), ...state.progress as Record<string, MovieProgress> };
        if (state.history) history = [...history.filter((item) => !isSharedPath(item.path)), ...state.history as WatchHistoryItem[]]
          .sort((a, b) => b.playedAt.localeCompare(a.playedAt)).slice(0, 200);
        if (oldPreferences !== JSON.stringify(preferences)) writeAtomic(dataFile("preferences.json"), preferences);
        let playbackChanged = oldHistory !== JSON.stringify(history);
        if (progress !== oldProgress) {
          for (const key of new Set([...Object.keys(oldProgress), ...Object.keys(progress)])) {
            if (JSON.stringify(oldProgress[key]) === JSON.stringify(progress[key])) continue;
            progressPatch[key] = progress[key] ? { ...progress[key] } : null;
            playbackChanged = true;
          }
        }
        if (playbackChanged) saveHistory();
      },
    });
    cloudConnection = { url, token };
    configureSharedCache(cloudConnection);
    startPlaybackDiagnosticUpload({ url, token, filename: dataFile(`playback-outbox-${scope}.json`) });
    startDriveActivitySync({ url, token, filename: dataFile(`drive-activity-outbox-${scope}.json`) });
    startTransferSync({ url, token });
    startRemoteControl({ url, token, ...getTransferSyncDeviceInfo() });
    setSyncSink((endpoint, payload, immediate) => engine!.enqueue(endpoint, payload, immediate), (edits) => engine!.enqueueMany(edits));
    engine.start();
  } catch (err) {
    disabledError = err instanceof Error ? err.message : "Could not initialize cloud sync";
    setSyncSink(() => { throw new Error(disabledError!); });
    onChanged({ reload: true });
  }
}

export function stopCloudSync(): void {
  configureSharedCache();
  stopDriveActivitySync();
  stopTransferSync();
  stopRemoteControl();
  engine?.stop();
  engine = null;
  cloudConnection = null;
  disabledError = null;
  setSyncSink(null);
}
