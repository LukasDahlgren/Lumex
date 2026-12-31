import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Notification } from "electron";
import type {
  CopyUrlRequest,
  DeepCleanQueueState,
  DownloadQuality,
  ImportCloudRequest,
  MovieCopyKind,
  TransferJob,
  UploadFilesRequest,
} from "../shared/types";
import { renamePlayback } from "./cloud-sync";
import { getDeepCleanQueuePath, REMOTE } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { recordDriveCounter } from "./drive-activity";
import { setFolderMembership } from "./folders";
import * as engine from "./job-engine";
import { JobWorkerClient } from "./job-worker-client";
import type { JobWorkerSnapshot, SequencedWorkerEffect } from "./job-worker-protocol";
import { findNodeBinary } from "./job-worker-runtime";
import { cleanJournalDir } from "./jobs-clean-recovery";
import { readJsonFile } from "./json-file";
import { scheduleProbe } from "./media";
import { assertVideoFilename } from "./media-safety";
import { addMovieCopy, getMovieCopies, parseMovieCopyKinds } from "./movie-copies";
import { isHoldingDownloadsForPlayback, onPlaybackHoldChange } from "./playback-bandwidth";
import { hasActivePlayers, renameActivePlayback } from "./player";
import { markStreamDirty, normalizeSourceRemote } from "./rclone";
import {
  getSanitizedDrivePaths,
  migrateMetaCachePath,
  renameLibraryItem,
  renameOverridePath,
  setMetaEntry,
  upsertLibraryItem,
} from "./store";
import { getTrackLanguages } from "./track-languages";
import { getTrackReviews } from "./track-service";
import { dismissRemoteSyncedJob, getRemoteSyncedJobs, notifyLocalTransfersChanged, registerTransferSyncSource } from "./transfer-sync";
import { resolveIconPath } from "./tray";

export { getPendingCleanSwapPaths, type CleanRequest } from "./job-engine";

let jobsChangeListener: ((activeCount: number) => void) | null = null;
const jobsSubscribers = new Set<() => void>();

function showDesktopNotification(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    new Notification({ title, body, icon: resolveIconPath(false) ?? undefined }).show();
  } catch {
    // Ignore notification errors in headless/CI environments
  }
}

function notifyAllSubscribers(): void {
  if (jobsChangeListener) {
    try {
      jobsChangeListener(getActiveJobCount());
    } catch {
      // Ignore listener errors
    }
  }
  for (const subscriber of jobsSubscribers) {
    try {
      subscriber();
    } catch {
      // Ignore subscriber errors
    }
  }
  notifyLocalTransfersChanged();
}

// --- External Worker Mode vs In-Process Fallback ---

let externalWorkerEnabled: boolean | null = null;
let workerClient: JobWorkerClient | null = null;
const remoteDriveCounterTokens = new Map<string, object>();

/**
 * True when jobs run in the detached Lumex Job Worker process (survives app updates and window close).
 * Falls back to in-process execution when Node.js is unavailable, under `LUMEX_IN_PROCESS_JOBS=1`,
 * or during unit tests (`NODE_TEST_CONTEXT`) unless `LUMEX_FORCE_JOB_WORKER=1` is set.
 */
export function isExternalJobWorkerEnabled(): boolean {
  if (externalWorkerEnabled !== null) return externalWorkerEnabled;
  if (process.env.LUMEX_IN_PROCESS_JOBS === "1") {
    externalWorkerEnabled = false;
    return false;
  }
  if (process.env.NODE_TEST_CONTEXT && process.env.LUMEX_FORCE_JOB_WORKER !== "1") {
    externalWorkerEnabled = false;
    return false;
  }
  externalWorkerEnabled = Boolean(findNodeBinary());
  if (!externalWorkerEnabled) {
    diagnosticLog("app", "[job-worker] Node.js not found; running background jobs in-process.");
  }
  return externalWorkerEnabled;
}

let movieAddedListener: ((relPath: string) => void) | null = null;

/** Called with every movie a job adds to the library. Set it before `initJobWorker`, which replays missed ones. */
export function setMovieAddedListener(listener: ((relPath: string) => void) | null): void {
  movieAddedListener = listener;
}

function noteMovieAdded(relPath: string): void {
  try {
    movieAddedListener?.(relPath);
  } catch (error) {
    diagnosticLog("app", `Could not check the new movie ${relPath}: ${String(error)}`);
  }
}

function applyWorkerEffect(effect: SequencedWorkerEffect): void {
  switch (effect.type) {
    case "notify":
      showDesktopNotification(effect.title, effect.body);
      break;
    case "streamDirty":
      markStreamDirty(effect.relPath);
      break;
    case "upsertLibraryItem": {
      const file = upsertLibraryItem(effect.relPath, effect.item);
      const cacheKey = `${file.Path}|${file.Size}|${file.ModTime}`;
      if (effect.meta) setMetaEntry(cacheKey, effect.meta);
      if (effect.scheduleProbe) scheduleProbe(cacheKey, effect.relPath, { force: true });
      if (effect.folderId) {
        try {
          setFolderMembership(effect.folderId, effect.relPath, true);
        } catch (error) {
          diagnosticLog("app", `Uploaded ${effect.relPath}, but could not add it to the chosen folder: ${String(error)}`);
        }
      }
      noteMovieAdded(effect.relPath);
      break;
    }
    case "addMovieCopy":
      addMovieCopy(effect.copy);
      break;
    case "cleanSwapCommit": {
      const { original, target, file, meta } = effect;
      if (target !== original) {
        renameLibraryItem(original, target);
        renameOverridePath(original, target);
        migrateMetaCachePath(original, target);
        renamePlayback(original, target);
        renameActivePlayback(original, target);
        markStreamDirty(original);
      }
      const updated = upsertLibraryItem(target, { size: file.Size, modTime: file.ModTime, mimeType: file.MimeType });
      const cacheKey = `${updated.Path}|${updated.Size}|${updated.ModTime}`;
      setMetaEntry(cacheKey, meta);
      markStreamDirty(target);
      break;
    }
    case "replaceTracks":
      try {
        getTrackReviews().replaced(effect.oldFile, effect.newFile, effect.kept, effect.fromReview);
      } catch (error) {
        diagnosticLog("app", `Could not update replaced tracks for ${effect.newFile.path}: ${String(error)}`);
      }
      break;
    case "recordTracks":
      try {
        getTrackReviews().recordWritten(effect.file, effect.info, effect.kept, effect.uncertain, effect.answered, getTrackLanguages());
      } catch (error) {
        diagnosticLog("app", `Could not save track review for ${effect.file.path}: ${String(error)}`);
      }
      break;
    case "addSubtitles":
      try {
        getTrackReviews().addSubtitles(effect.entries);
      } catch (error) {
        diagnosticLog("app", `Could not save captured subtitles: ${String(error)}`);
      }
      break;
    case "removeSubtitleFiles":
      try {
        getTrackReviews().removeSubtitleFiles(effect.filenames);
      } catch {
        // Best-effort cleanup
      }
      break;
    case "convertSavedSubtitles":
      engine.convertSavedSubtitles();
      break;
  }
}

function getWorkerClient(): JobWorkerClient {
  if (!workerClient) {
    workerClient = new JobWorkerClient({
      onSnapshot: (_snapshot: JobWorkerSnapshot) => {
        notifyAllSubscribers();
      },
      onApplyEffect: applyWorkerEffect,
      onDriveCounter: (direction, procKey, bytes) => {
        let tok = remoteDriveCounterTokens.get(procKey);
        if (!tok) {
          tok = {};
          remoteDriveCounterTokens.set(procKey, tok);
          if (remoteDriveCounterTokens.size > 64) {
            const first = remoteDriveCounterTokens.keys().next().value;
            if (first !== undefined) remoteDriveCounterTokens.delete(first);
          }
        }
        recordDriveCounter(direction, tok, bytes);
      },
      getPlaybackState: () => ({ active: hasActivePlayers(), buffering: isHoldingDownloadsForPlayback() }),
    });
  }
  return workerClient;
}

// Configure the in-process engine (used both in fallback mode and for main-process saved subtitle conversion).
engine.configureJobEngineHost({
  notify: showDesktopNotification,
  hasActivePlayers: () => hasActivePlayers(),
  onLocalTransfersChanged: () => notifyAllSubscribers(),
  onMovieAdded: noteMovieAdded,
});

// Forward playback buffering changes to the detached worker when connected.
onPlaybackHoldChange((buffering) => {
  if (workerClient?.isConnected()) {
    workerClient.pushPlaybackState(hasActivePlayers(), buffering);
  }
});

/** Called by main process on startup to attach to any running job worker and replay pending effects. */
export async function initJobWorker(): Promise<void> {
  if (!isExternalJobWorkerEnabled()) return;
  await getWorkerClient().connectExisting();
}

/** Called when playback starts or stops so the worker's Deep Clean idle-only gate stays accurate. */
export function notifyPlaybackActiveChanged(active: boolean): void {
  if (workerClient?.isConnected()) {
    workerClient.pushPlaybackState(active, isHoldingDownloadsForPlayback());
  }
}

/** Disconnects from the detached job worker on app exit so running jobs continue uninterrupted. */
export function disconnectJobWorker(): void {
  workerClient?.disconnect();
}

// --- Public API (preserves 100% of existing jobs.ts exports) ---

export function setJobsChangeListener(listener: ((activeCount: number) => void) | null): void {
  jobsChangeListener = listener;
  if (listener) {
    listener(getActiveJobCount());
  }
}

export function onJobsChanged(listener: () => void): () => void {
  jobsSubscribers.add(listener);
  return () => {
    jobsSubscribers.delete(listener);
  };
}

export function getActiveJobCount(): number {
  const local = engine.getActiveJobCount();
  if (!isExternalJobWorkerEnabled()) return local;
  return local + getWorkerClient().getSnapshot().activeCount;
}

export function hasRunningTransfers(): boolean {
  if (engine.hasRunningTransfers()) return true;
  if (!isExternalJobWorkerEnabled()) return false;
  return getWorkerClient().getSnapshot().hasRunningTransfers;
}

export function hasActiveJobs(): boolean {
  if (engine.hasActiveJobs()) return true;
  if (!isExternalJobWorkerEnabled()) return false;
  return getWorkerClient().getSnapshot().hasActiveJobs;
}

export function notifyRemoteTransfersChanged(): void {
  for (const subscriber of jobsSubscribers) {
    try {
      subscriber();
    } catch {
      // Ignore subscriber errors
    }
  }
}

function cleanSubdir(dest?: string): string {
  if (!dest) return "";
  return dest.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function hasPersistedDeepCleanWork(): boolean {
  interface StoredQueue {
    entries?: Array<{ state?: string }>;
    copies?: Array<{ state?: string }>;
    pendingStages?: unknown[];
  }
  const raw = readJsonFile<StoredQueue>(getDeepCleanQueuePath()) ?? {};
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const copies = Array.isArray(raw.copies) ? raw.copies : [];
  const pendingStages = Array.isArray(raw.pendingStages) ? raw.pendingStages : [];
  return entries.some((e) => e.state !== "failed") || copies.some((c) => c.state !== "failed") || pendingStages.length > 0;
}

function hasPendingCleanJournals(): boolean {
  try {
    return fs.readdirSync(cleanJournalDir()).some((entry) => /^[a-f0-9-]{36}\.json$/.test(entry));
  } catch {
    return false;
  }
}

export function startCleanRecovery(): void {
  if (!isExternalJobWorkerEnabled()) {
    engine.startCleanRecovery();
    return;
  }
  if (!hasPendingCleanJournals()) return;
  void getWorkerClient()
    .call("startCleanRecovery", undefined, true)
    .catch((err) => diagnosticLog("app", `[job-worker] Could not start clean recovery in worker: ${String(err)}`));
}

export function startDeepCleanQueue(): void {
  if (!isExternalJobWorkerEnabled()) {
    engine.startDeepCleanQueue();
    return;
  }
  // Convert any saved subtitles in main process right away.
  engine.convertSavedSubtitles();
  if (!hasPersistedDeepCleanWork() && !getWorkerClient().isConnected()) return;
  void getWorkerClient()
    .call("startDeepCleanQueue", undefined, true)
    .catch((err) => diagnosticLog("app", `[job-worker] Could not start Deep Clean queue in worker: ${String(err)}`));
}

export function enqueueDeepClean(relPath: string): { ok: boolean; queueId?: string; error?: string } {
  if (!isExternalJobWorkerEnabled()) {
    return engine.enqueueDeepClean(relPath);
  }
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  if (!cleanPath) return { ok: false, error: "Invalid movie path." };
  assertVideoFilename(path.posix.basename(cleanPath));
  if (getSanitizedDrivePaths(true).includes(cleanPath)) return { ok: false, error: "This movie is already Deep Cleaned." };
  void getWorkerClient()
    .call("enqueueDeepClean", { relPath: cleanPath }, true)
    .catch((err) => diagnosticLog("app", `[job-worker] enqueueDeepClean failed: ${String(err)}`));
  return { ok: true };
}

export function enqueueMovieCopy(relPath: string, copy: MovieCopyKind): { ok: boolean; error?: string } {
  if (!isExternalJobWorkerEnabled()) {
    return engine.enqueueMovieCopy(relPath, copy);
  }
  if (getMovieCopies(relPath).some((done) => done.kind === copy)) {
    return { ok: false, error: "This movie already has that copy." };
  }
  void getWorkerClient()
    .call("enqueueMovieCopy", { relPath, copy }, true)
    .catch((err) => diagnosticLog("app", `[job-worker] enqueueMovieCopy failed: ${String(err)}`));
  return { ok: true };
}

export async function getDeepCleanQueueState(): Promise<DeepCleanQueueState> {
  if (!isExternalJobWorkerEnabled()) {
    return engine.getDeepCleanQueueState();
  }
  const client = getWorkerClient();
  if (client.isConnected() || (await client.connectExisting())) {
    return client.getDeepCleanQueueState();
  }
  // No worker running: read persisted queue state cleanly without spawning a worker.
  return engine.getDeepCleanQueueState();
}

export async function cancelDeepClean(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!isExternalJobWorkerEnabled()) {
    return engine.cancelDeepClean(id);
  }
  const client = getWorkerClient();
  if (client.isConnected() || (await client.connectExisting())) {
    return client.call<{ ok: boolean; error?: string }>("cancelDeepClean", { id: String(id || "") });
  }
  return engine.cancelDeepClean(id);
}

export function retryDeepClean(id: string): { ok: boolean; error?: string } {
  if (!isExternalJobWorkerEnabled()) {
    return engine.retryDeepClean(id);
  }
  void getWorkerClient()
    .call("retryDeepClean", { id: String(id || "") }, true)
    .catch((err) => diagnosticLog("app", `[job-worker] retryDeepClean failed: ${String(err)}`));
  return { ok: true };
}

export function moveDeepClean(id: string, direction: "up" | "down" | "top"): { ok: boolean; error?: string } {
  if (!isExternalJobWorkerEnabled()) {
    return engine.moveDeepClean(id, direction);
  }
  const client = getWorkerClient();
  if (client.isConnected()) {
    void client.call("moveDeepClean", { id: String(id || ""), direction }).catch(() => {});
    return { ok: true };
  }
  return engine.moveDeepClean(id, direction);
}

export function setDeepCleanIdleOnly(idleOnly: boolean): void {
  if (!isExternalJobWorkerEnabled()) {
    engine.setDeepCleanIdleOnly(idleOnly);
    return;
  }
  const client = getWorkerClient();
  if (client.isConnected()) {
    void client.call("setDeepCleanIdleOnly", { idleOnly: idleOnly === true }).catch(() => {});
  } else {
    engine.setDeepCleanIdleOnly(idleOnly);
  }
}

export function setMovieCopyTempDisk(tempDisk: boolean): void {
  if (!isExternalJobWorkerEnabled()) {
    engine.setMovieCopyTempDisk(tempDisk);
    return;
  }
  const client = getWorkerClient();
  if (client.isConnected()) {
    void client.call("setMovieCopyTempDisk", { tempDisk: tempDisk === true }).catch(() => {});
  } else {
    engine.setMovieCopyTempDisk(tempDisk);
  }
}

export function followDeepCleanRename(oldPath: string, newPath: string): void {
  getTrackReviews().renamed(oldPath, newPath);
  if (!isExternalJobWorkerEnabled()) {
    engine.followDeepCleanRename(oldPath, newPath);
    return;
  }
  const client = getWorkerClient();
  if (client.isConnected()) {
    void client.call("followDeepCleanRename", { oldPath, newPath }).catch(() => {});
  } else {
    engine.followDeepCleanRename(oldPath, newPath);
  }
}

export function dropDeepCleanMovie(relPath: string): void {
  getTrackReviews().movieDeleted(relPath);
  if (!isExternalJobWorkerEnabled()) {
    engine.dropDeepCleanMovie(relPath);
    return;
  }
  const client = getWorkerClient();
  if (client.isConnected()) {
    void client.call("dropDeepCleanMovie", { relPath }).catch(() => {});
  } else {
    engine.dropDeepCleanMovie(relPath);
  }
}

export function enqueueCopyUrlJob(req: CopyUrlRequest): string {
  if (!isExternalJobWorkerEnabled()) {
    return engine.enqueueCopyUrlJob(req);
  }
  const jobId = crypto.randomBytes(4).toString("hex");
  const dest = cleanSubdir(req.dest);
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;
  const client = getWorkerClient();
  client.patchOptimisticJob({
    id: jobId,
    url: String(req.url || "").trim(),
    filename: String(req.filename || "").trim(),
    dest: baseRemote,
    kind: "copyurl",
    status: "queued",
    log: "Starting background worker...",
  });
  void client
    .call("enqueueCopyUrl", { jobId, req }, true)
    .catch((err) => {
      client.patchOptimisticJob({
        id: jobId,
        url: String(req.url || "").trim(),
        filename: String(req.filename || "").trim(),
        dest: baseRemote,
        kind: "copyurl",
        status: "error",
        log: err instanceof Error ? err.message : String(err),
      });
    });
  return jobId;
}

export function enqueueDownloadJob(
  relPath: string,
  localPath: string,
  sourceBytes?: number,
  quality?: DownloadQuality,
  moviePath?: string,
): string {
  if (!isExternalJobWorkerEnabled()) {
    return engine.enqueueDownloadJob(relPath, localPath, sourceBytes, quality, moviePath);
  }
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  const target = String(localPath || "");
  if (!cleanPath || cleanPath.includes("\0") || cleanPath.split("/").includes("..")) throw new Error("Invalid movie path.");
  if (!target || target.includes("\0") || !path.isAbsolute(target)) throw new Error("Choose a full file path to save to.");
  assertVideoFilename(path.posix.basename(cleanPath));
  assertVideoFilename(path.basename(target));
  const previousFile = fs.lstatSync(target, { throwIfNoEntry: false });
  if (previousFile && !previousFile.isFile()) throw new Error("Choose a regular file for this download.");

  const jobId = crypto.randomBytes(4).toString("hex");
  const client = getWorkerClient();
  client.patchOptimisticJob({
    id: jobId,
    url: cleanPath,
    filename: path.posix.basename(moviePath ?? cleanPath),
    dest: target,
    kind: "download",
    status: "queued",
    log: "Starting background worker...",
    ...(Number.isSafeInteger(sourceBytes) && (sourceBytes as number) > 0 ? { sourceBytes } : {}),
  });
  void client
    .call("enqueueDownload", { jobId, relPath: cleanPath, localPath: target, sourceBytes, quality, moviePath }, true)
    .catch((err) => {
      client.patchOptimisticJob({
        id: jobId,
        url: cleanPath,
        filename: path.posix.basename(moviePath ?? cleanPath),
        dest: target,
        kind: "download",
        status: "error",
        log: err instanceof Error ? err.message : String(err),
      });
    });
  return jobId;
}

export function enqueueImportCloudJobs(req: ImportCloudRequest): string[] {
  if (!isExternalJobWorkerEnabled()) {
    return engine.enqueueImportCloudJobs(req);
  }
  const sourceRemote = normalizeSourceRemote(req.sourceRemote);
  if (!sourceRemote) throw new Error("Invalid source cloud remote.");
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;
  const jobIds: string[] = [];
  const client = getWorkerClient();

  for (const rawPath of rawPaths) {
    const sourcePath = String(rawPath || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!sourcePath || sourcePath.includes("\0") || sourcePath.split("/").includes("..")) continue;
    const filename = path.posix.basename(sourcePath);
    if (!filename || filename.startsWith(".")) continue;
    const jobId = crypto.randomBytes(4).toString("hex");
    jobIds.push(jobId);
    client.patchOptimisticJob({
      id: jobId,
      url: `${sourceRemote}${sourcePath}`,
      filename,
      dest: baseRemote,
      kind: "import-cloud",
      status: "queued",
      log: "Starting background worker...",
    });
  }

  if (jobIds.length > 0) {
    void client
      .call("enqueueImportCloud", { jobIds, req: { ...req, copies: parseMovieCopyKinds(req.copies) } }, true)
      .catch((err) => diagnosticLog("app", `[job-worker] enqueueImportCloud failed: ${String(err)}`));
  }
  return jobIds;
}

export function enqueueUploadFilesJobs(req: UploadFilesRequest): string[] {
  if (!isExternalJobWorkerEnabled()) {
    return engine.enqueueUploadFilesJobs(req);
  }
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const move = Boolean(req.move);
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;
  const jobIds: string[] = [];
  const client = getWorkerClient();

  for (const rawPath of rawPaths) {
    const localPath = String(rawPath || "").trim();
    if (!localPath) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(localPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const jobId = crypto.randomBytes(4).toString("hex");
    jobIds.push(jobId);
    client.patchOptimisticJob({
      id: jobId,
      url: "",
      filename: path.basename(localPath),
      dest: baseRemote,
      kind: move ? "move" : "copy",
      localPath,
      status: "queued",
      log: "Starting background worker...",
    });
  }

  if (jobIds.length > 0) {
    void client
      .call("enqueueUploadFiles", { jobIds, req: { ...req, copies: parseMovieCopyKinds(req.copies) } }, true)
      .catch((err) => diagnosticLog("app", `[job-worker] enqueueUploadFiles failed: ${String(err)}`));
  }
  return jobIds;
}

export function cleaningPaths(): Set<string> {
  const paths = engine.cleaningPaths();
  if (isExternalJobWorkerEnabled()) {
    for (const p of getWorkerClient().getSnapshot().cleaningPaths) {
      paths.add(p);
    }
  }
  return paths;
}

export function enqueueCleanMovieJob(
  relPath: string,
  deepClean = false,
  background?: { queueId: string; onStage: (stage: string | undefined) => void },
  request?: engine.CleanRequest,
): string {
  if (!isExternalJobWorkerEnabled() || background) {
    return engine.enqueueCleanMovieJob(relPath, deepClean, background, request);
  }
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  if (!cleanPath) throw new Error("Invalid movie path.");
  assertVideoFilename(path.posix.basename(cleanPath));
  if (cleaningPaths().has(cleanPath)) throw new Error("This movie is already queued for cleaning.");
  const jobId = crypto.randomBytes(4).toString("hex");
  const dir = path.posix.dirname(cleanPath);
  const client = getWorkerClient();
  client.patchOptimisticJob({
    id: jobId,
    url: cleanPath,
    filename: path.posix.basename(cleanPath),
    dest: dir === "." ? REMOTE : `${REMOTE}${dir}/`,
    kind: "clean",
    status: "queued",
    log: "Starting background worker...",
  });
  void client
    .call("enqueueCleanMovie", { jobId, relPath: cleanPath, deepClean, request }, true)
    .catch((err) => {
      client.patchOptimisticJob({
        id: jobId,
        url: cleanPath,
        filename: path.posix.basename(cleanPath),
        dest: dir === "." ? REMOTE : `${REMOTE}${dir}/`,
        kind: "clean",
        status: "error",
        log: err instanceof Error ? err.message : String(err),
      });
    });
  return jobId;
}

export function triggerJobQueue(): void {
  if (!isExternalJobWorkerEnabled()) {
    engine.triggerJobQueue();
    return;
  }
  if (workerClient?.isConnected()) {
    void workerClient.call("triggerJobQueue").catch(() => {});
  }
}

export function convertSavedSubtitles(): void {
  engine.convertSavedSubtitles();
}

export function subtitleProgress(): { title: string; status: string } | undefined {
  return engine.subtitleProgress();
}

export async function setJobPaused(
  jobId: string,
  paused: boolean,
): Promise<{ ok: boolean; status?: string; error?: string }> {
  if (!isExternalJobWorkerEnabled()) {
    return engine.setJobPaused(jobId, paused);
  }
  const client = getWorkerClient();
  if (client.isConnected() || (await client.connectExisting())) {
    return client.call("setJobPaused", { jobId, paused });
  }
  return engine.setJobPaused(jobId, paused);
}

export async function cancelJob(jobId: string): Promise<{ ok: boolean; status?: string; error?: string }> {
  if (!isExternalJobWorkerEnabled()) {
    return engine.cancelJob(jobId);
  }
  const client = getWorkerClient();
  if (client.isConnected() || (await client.connectExisting())) {
    return client.call("cancelJob", { jobId });
  }
  return engine.cancelJob(jobId);
}

export function dismissJob(jobId: string): { ok: boolean; error?: string } {
  const cleanId = String(jobId || "").trim();
  if (cleanId.startsWith("remote:")) {
    dismissRemoteSyncedJob(cleanId);
    return { ok: true };
  }
  if (!isExternalJobWorkerEnabled()) {
    return engine.dismissJob(cleanId);
  }
  if (workerClient?.isConnected()) {
    void workerClient.call("dismissJob", { jobId: cleanId }).catch(() => {});
  }
  engine.dismissJob(cleanId);
  return { ok: true };
}

export function stopAllJobs(): void {
  engine.stopAllJobs();
}

export function scanExternalTransfers(force = false): Promise<Record<string, TransferJob>> {
  const extraPids = isExternalJobWorkerEnabled() ? getWorkerClient().getSnapshot().ownRclonePids : undefined;
  return engine.scanExternalTransfers(force, extraPids);
}

export function stopExternalTransfer(pid: number): Promise<{ ok: boolean; status?: string; error?: string }> {
  const extraPids = isExternalJobWorkerEnabled() ? getWorkerClient().getSnapshot().ownRclonePids : undefined;
  return engine.stopExternalTransfer(pid, extraPids);
}

export async function getLocalJobsSnapshot(): Promise<Record<string, TransferJob>> {
  const local = await engine.getLocalJobsSnapshot();
  if (!isExternalJobWorkerEnabled()) return local;
  const client = getWorkerClient();
  if (client.isConnected()) {
    try {
      const workerJobs = await client.call<Record<string, TransferJob>>("getLocalJobs");
      return { ...workerJobs, ...local };
    } catch {
      return { ...client.getSnapshot().jobs, ...local };
    }
  }
  return { ...client.getSnapshot().jobs, ...local };
}

registerTransferSyncSource({
  getLocalJobs: getLocalJobsSnapshot,
  onRemoteChanged: notifyRemoteTransfersChanged,
});

export async function getMergedJobs(): Promise<Record<string, TransferJob>> {
  const [extJobs, localJobs] = await Promise.all([scanExternalTransfers(false), getLocalJobsSnapshot()]);
  const merged: Record<string, TransferJob> = { ...localJobs };
  for (const [jid, extJob] of Object.entries(extJobs)) {
    merged[jid] = extJob;
  }
  for (const [jid, remoteJob] of Object.entries(getRemoteSyncedJobs())) {
    if (!(jid in merged)) {
      merged[jid] = remoteJob;
    }
  }
  return merged;
}
