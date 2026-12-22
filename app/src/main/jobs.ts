import { assertMediaSource, assertVideoFilename } from "./media-safety";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { Notification } from "electron";
import type {
  DownloadQuality,
  DeepCleanQueueState,
  LibraryRawItem,
  MovieCopyKind,
  CopyUrlRequest,
  ImportCloudRequest,
  TransferJob,
  UploadFilesRequest,
} from "../shared/types";
import {
  createRcloneEnv,
  findFfmpeg,
  findFreePort,
  getCopySourcesDir,
  getDeepCleanQueuePath,
  getResolvedBins,
  REMOTE,
  utcNowIso,
} from "./config";
import {
  ensureStreamServer,
  fetchRcStats,
  getStreamPid,
  markStreamDirty,
  normalizeSourceRemote,
  statSourceRemoteFile,
  verifyRemoteFile,
} from "./rclone";
import { getSanitizedDrivePaths, setMetaEntry, upsertLibraryItem } from "./store";
import { parseFfprobeData, runFfprobe, scheduleProbe } from "./media";
import { hasActivePlayers } from "./player";
import { resolveIconPath } from "./tray";
import { openUrlForRamPipe } from "./url-pipe";
import { prioritizePlayback } from "./playback-bandwidth";
import { remuxToStaging, remuxToStream, type RemuxStreamConsumer } from "./remux";
import { MAX_TRANSFER_WORKERS } from "./remux-resources";
import { diagnosticLog } from "./diagnostic-log";
import { setFolderMembership } from "./folders";
import { setTransferProcessPaused } from "./transfer-process";
import { recordDriveCounter } from "./drive-activity";
import { dismissRemoteSyncedJob, getRemoteSyncedJobs, notifyLocalTransfersChanged, registerTransferSyncSource } from "./transfer-sync";
import { createEphemeralRcAuth } from "./rclone/rc-stats";
import { system32 } from "./windows-tools";
import { type CleanSwap } from "./clean-swap";
import {
  parseRcloneTransfer,
  scanExternalTransfers as scanExternalRcloneTransfers,
  stopExternalTransfer as stopExternalRcloneTransfer,
} from "./jobs-external";
import { clearTempSources, localFileSource, TempFileSource, type CopySource } from "./copy-sources";
import { createDeepCleanQueue, isCleanStageFor, type DeepCleanOutcome, type DeepCleanQueue } from "./deep-clean-queue";
import { addMovieCopy, getMovieCopies, MOVIE_COPY_LABELS, movieCopyPath, movieCopyQuality, parseMovieCopyKinds } from "./movie-copies";
import { cleanJournalDir, cleanRecovery, pendingCleanPaths, recoverCleanSwap, writeCleanJournal } from "./jobs-clean-recovery";

export {
  getPendingCleanSwapPaths,
  startCleanRecovery,
} from "./jobs-clean-recovery";

const execFileAsync = promisify(execFile);

export { parseRcloneTransfer };

type QueueItem =
  | {
      kind: "copyurl";
      jobId: string;
      url: string;
      filename: string;
      dest: string;
      cookie: string;
      deepClean?: boolean;
      copies?: MovieCopyKind[];
      folderId?: string;
    }
  | {
      kind: "upload";
      jobId: string;
      localPath: string;
      filename: string;
      dest: string;
      move: boolean;
      deepClean?: boolean;
      copies?: MovieCopyKind[];
      folderId?: string;
    }
  | {
      kind: "import-cloud";
      jobId: string;
      sourceRemote: string;
      sourcePath: string;
      filename: string;
      dest: string;
      removeSource: boolean;
      deepClean?: boolean;
      copies?: MovieCopyKind[];
      folderId?: string;
    }
  | {
      kind: "download";
      jobId: string;
      /** Library path of the cloud movie, resolved by the main process. */
      relPath: string;
      quality?: DownloadQuality;
      previousFile?: fs.Stats;
      /** Absolute path chosen by the user in the Save dialog. */
      localPath: string;
    }
  | {
      kind: "clean";
      jobId: string;
      relPath: string;
      deepClean?: boolean;
      /** Set for runs started by the background Deep Clean queue. */
      queueId?: string;
      onStage?: (stage: string | undefined) => void;
    }
  | {
      kind: "movie-copy";
      jobId: string;
      relPath: string;
      copy: MovieCopyKind;
      queueId: string;
      onStage: (stage: string | undefined) => void;
    };

type BackgroundRun = { queueId: string; onStage: (stage: string | undefined) => void };

const jobs = new Map<string, TransferJob>();
const jobProcs = new Map<string, ChildProcess>();
const jobAborts = new Map<string, () => void>();
const jobRcAddrs = new Map<string, string>();
const jobRcAuths = new Map<string, string>();
const streamingUploadTotals = new Map<string, { estimate?: number; final?: number }>();
const changingPause = new Set<string>();
const publishingJobs = new Set<string>();
const ingestPaths = new Set<string>();

function isSameLocalFile(localPath: string, expectedStat: fs.Stats): boolean {
  try {
    const current = fs.statSync(localPath);
    if (!current.isFile()) return false;
    return current.ino !== 0 && current.dev === expectedStat.dev && current.ino === expectedStat.ino &&
      current.size === expectedStat.size && current.mtimeMs === expectedStat.mtimeMs;
  } catch {
    return false;
  }
}

const pausedSources = new Map<string, { wait: Promise<void>; resume: () => void }>();
const jobQueue: QueueItem[] = [];
let activeWorkers = 0;
let jobsChangeListener: ((activeCount: number) => void) | null = null;
const jobsSubscribers = new Set<() => void>();

export function setJobsChangeListener(listener: ((activeCount: number) => void) | null): void {
  jobsChangeListener = listener;
  if (listener) {
    listener(getActiveJobCount());
  }
}

/** Subscribe to transfer status transitions (enqueued, started, paused, completed, cancelled, dismissed). */
export function onJobsChanged(listener: () => void): () => void {
  jobsSubscribers.add(listener);
  return () => {
    jobsSubscribers.delete(listener);
  };
}

export function getActiveJobCount(): number {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.status === "queued" || job.status === "running" || job.status === "paused") {
      count += 1;
    }
  }
  return count;
}

/** True while any transfer or Deep Clean is moving data, i.e. sharing the network link. */
export function hasRunningTransfers(): boolean {
  for (const proc of jobProcs.values()) {
    if (proc.exitCode === null && !proc.killed) return true;
  }
  for (const job of jobs.values()) {
    if (job.status === "running") return true;
  }
  return false;
}

/**
 * True while a transfer the user is waiting on is running. Background Deep Cleans
 * are excluded: quitting stops them safely, they resume on the next launch, and
 * they must not hold up quit prompts or update installs for hours.
 */
export function hasActiveJobs(): boolean {
  for (const [jobId, proc] of jobProcs) {
    if (proc.exitCode === null && !proc.killed && !jobs.get(jobId)?.queueId) {
      return true;
    }
  }
  for (const job of jobs.values()) {
    if (!job.queueId && (job.status === "queued" || job.status === "running" || job.status === "paused")) return true;
  }
  return false;
}

function notifyJobsSubscribers(): void {
  for (const subscriber of jobsSubscribers) {
    try {
      subscriber();
    } catch {
      // Ignore subscriber errors
    }
  }
}

/** Called when remote synced transfers change; wakes UI/Web Share listeners without altering local active counts. */
export function notifyRemoteTransfersChanged(): void {
  notifyJobsSubscribers();
}

function notifyJobsChanged(): void {
  if (jobsChangeListener) {
    try {
      jobsChangeListener(getActiveJobCount());
    } catch {
      // Ignore listener errors
    }
  }
  notifyJobsSubscribers();
  notifyLocalTransfersChanged();
}

// --- Background Deep Clean queue -------------------------------------------------
// Transfers run Clean container inline at network speed. Deep Clean is a separate,
// persistent, one-at-a-time background step that reuses the cloud cleaner below.
// Smaller copies wait in the same queue, since both need the video encoder.

const cleanWaiters = new Map<string, (outcome: DeepCleanOutcome) => void>();
let shuttingDown = false;
let deepQueue: DeepCleanQueue | undefined;

function settleCleanJob(jobId: string, outcome: DeepCleanOutcome): void {
  const waiter = cleanWaiters.get(jobId);
  if (!waiter) return;
  cleanWaiters.delete(jobId);
  waiter(outcome);
}

function getDeepQueue(): DeepCleanQueue {
  deepQueue ??= createDeepCleanQueue({
    file: getDeepCleanQueuePath(),
    start: (entry, hooks) => {
      const background = { queueId: entry.id, onStage: hooks.onStage };
      const jobId = entry.copy ? enqueueMovieCopyJob(entry.path, entry.copy, background)
        : enqueueCleanMovieJob(entry.path, true, background);
      const done = new Promise<DeepCleanOutcome>((resolve) => cleanWaiters.set(jobId, resolve));
      return { jobId, done, cancel: async () => {
        const result = await cancelJob(jobId);
        return { ok: result.ok, error: result.error };
      } };
    },
    canStart: () => !hasActivePlayers(),
    isAlreadyDone: (relPath, copy) => copy ? getMovieCopies(relPath).some((done) => done.kind === copy)
      : getSanitizedDrivePaths(true).includes(relPath),
    onChange: releaseCopySources,
  });
  return deepQueue;
}

/** A movie being added whose smaller copies are made from local data instead of the cloud. */
interface CopySourceRun {
  source: CopySource;
  /** The uploaded movie, or undefined when its transfer failed. */
  done: Promise<LibraryRawItem | undefined>;
  resolve: (published: LibraryRawItem | undefined) => void;
  settled: boolean;
  published?: LibraryRawItem;
  /** "Delete after upload", which waits for the copies. */
  deleteOriginal?: () => void;
}

const copySources = new Map<string, CopySourceRun>();

/** Drops local data that no waiting or running copy needs. */
function releaseCopySources(): void {
  for (const [relPath, run] of [...copySources]) {
    if (deepQueue?.hasLocal(relPath)) continue;
    run.source.release();
    if (!run.settled) continue;
    copySources.delete(relPath);
    if (run.published) run.deleteOriginal?.();
  }
}

function startCopySource(relPath: string, copies: MovieCopyKind[], source: CopySource): CopySourceRun {
  let resolve!: CopySourceRun["resolve"];
  const done = new Promise<LibraryRawItem | undefined>((settle) => { resolve = settle; });
  const run: CopySourceRun = { source, done, resolve, settled: false };
  copySources.set(relPath, run);
  getDeepQueue().enqueueLocal(relPath, copies);
  return run;
}

function settleCopySource(relPath: string, run: CopySourceRun, published: LibraryRawItem | undefined): void {
  run.settled = true;
  run.published = published;
  run.resolve(published);
  if (!published || shuttingDown) {
    copySources.delete(relPath);
    run.source.release();
    if (published) run.deleteOriginal?.();
  }
  getDeepQueue().settleLocal(relPath, Boolean(published));
}

export function enqueueDeepClean(relPath: string): { ok: boolean; queueId?: string; error?: string } {
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  if (!cleanPath) return { ok: false, error: "Invalid movie path." };
  assertVideoFilename(path.posix.basename(cleanPath));
  if (getSanitizedDrivePaths(true).includes(cleanPath)) return { ok: false, error: "This movie is already Deep Cleaned." };
  const result = getDeepQueue().enqueue(cleanPath);
  return { ok: result.ok, queueId: result.entry?.id, error: result.error };
}

export function enqueueMovieCopy(relPath: string, copy: MovieCopyKind): { ok: boolean; error?: string } {
  if (getMovieCopies(relPath).some((done) => done.kind === copy)) return { ok: false, error: "This movie already has that copy." };
  const { ok, error } = getDeepQueue().enqueue(relPath, copy);
  return { ok, error };
}

/** Load the persisted queue after swap recovery, clear orphaned staging objects, then start. */
export function startDeepCleanQueue(): void {
  clearTempSources(getCopySourcesDir());
  void (async () => {
    await cleanRecovery;
    const queue = getDeepQueue();
    const { rclone } = getResolvedBins();
    // A stage named by a recovery journal belongs to that journal, never to the queue.
    const journaled = new Set<string>();
    try {
      for (const name of fs.readdirSync(cleanJournalDir()).filter((entry) => /^[a-f0-9-]{36}\.json$/.test(entry))) {
        const swap = JSON.parse(fs.readFileSync(path.join(cleanJournalDir(), name), "utf8")) as CleanSwap;
        journaled.add(swap.stage);
      }
    } catch { /* No journals. */ }
    for (const orphan of queue.orphanStages.splice(0)) {
      // Deleted permanently, so re-check the shape even though the queue already validated it.
      if (isCleanStageFor(orphan.path, orphan.stage) && !journaled.has(orphan.stage)) await cleanupStagedRemoteFile(rclone, orphan.stage);
    }
    queue.pump();
  })().catch((error) => diagnosticLog("app", `Could not start the Deep Clean queue: ${String(error)}`));
}

export async function getDeepCleanQueueState(): Promise<DeepCleanQueueState> {
  const snapshot = getDeepQueue().snapshot();
  const live = snapshot.entries.some((entry) => entry.jobId) ? await getLocalJobs() : {};
  return {
    idleOnly: snapshot.idleOnly,
    tempDisk: snapshot.tempDisk,
    items: snapshot.entries.map((entry) => ({
      id: entry.id,
      path: entry.path,
      ...(entry.copy ? { copy: entry.copy } : {}),
      state: entry.state,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.jobId && live[entry.jobId] ? { job: live[entry.jobId] } : {}),
    })),
  };
}

export const cancelDeepClean = (id: string) => getDeepQueue().cancel(String(id || ""));
export const retryDeepClean = (id: string) => getDeepQueue().retry(String(id || ""));
export const moveDeepClean = (id: string, direction: "up" | "down" | "top") =>
  getDeepQueue().move(String(id || ""), direction === "up" || direction === "top" ? direction : "down");
export function setDeepCleanIdleOnly(idleOnly: boolean): void { getDeepQueue().setIdleOnly(idleOnly === true); }
export function setMovieCopyTempDisk(tempDisk: boolean): void { getDeepQueue().setTempDisk(tempDisk === true); }
export function followDeepCleanRename(oldPath: string, newPath: string): void {
  const run = copySources.get(oldPath);
  if (run?.settled) {
    copySources.delete(oldPath);
    copySources.set(newPath, run);
  }
  deepQueue?.renamePath(oldPath, newPath);
}
export function dropDeepCleanMovie(relPath: string): void {
  // The cloud movie is gone, so the user's own file stays.
  const run = copySources.get(relPath);
  if (run) run.deleteOriginal = undefined;
  deepQueue?.removePath(relPath);
}

function showDesktopNotification(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    new Notification({ title, body, icon: resolveIconPath(false) ?? undefined }).show();
  } catch {
    // Ignore notification errors in headless/CI environments
  }
}

function cleanSubdir(dest?: string): string {
  if (!dest) return "";
  return dest
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

function terminateChildProcess(proc: ChildProcess, suspended = false): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const pid = proc.pid;
  try {
    proc.kill(suspended ? "SIGKILL" : "SIGTERM");
  } catch {
    // Ignore
  }
  const timer = setTimeout(() => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      if (process.platform === "win32" && pid) {
        execFile(system32("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
          // Best-effort kill
        });
      } else {
        proc.kill("SIGKILL");
      }
    } catch {
      // Ignore
    }
  }, 1500);
  timer.unref();
}

export function enqueueCopyUrlJob(req: CopyUrlRequest): string {
  const url = String(req.url || "").trim();
  const filename = String(req.filename || "").trim();
  const dest = cleanSubdir(req.dest);
  const cookie = String(req.cookie || "").trim();
  const deepClean = Boolean(req.deepClean);
  const copies = parseMovieCopyKinds(req.copies);
  const folderId = typeof req.folderId === "string" && req.folderId ? req.folderId : undefined;

  const jobId = crypto.randomBytes(4).toString("hex");
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;

  jobs.set(jobId, {
    id: jobId,
    url,
    filename,
    dest: baseRemote,
    kind: "copyurl",
    status: "queued",
    log: "Waiting in queue...",
  });

  jobQueue.push({
    kind: "copyurl",
    jobId,
    url,
    filename,
    dest,
    cookie,
    deepClean,
    copies,
    folderId,
  });

  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

/**
 * Only the local copy is converted when a custom bitrate is requested. `moviePath` names the movie when
 * `relPath` is one of its smaller copies.
 */
export function enqueueDownloadJob(
  relPath: string, localPath: string, sourceBytes?: number, quality?: DownloadQuality, moviePath?: string,
): string {
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  const target = String(localPath || "");
  if (!cleanPath || cleanPath.includes("\0") || cleanPath.split("/").includes("..")) throw new Error("Invalid movie path.");
  if (!target || target.includes("\0") || !path.isAbsolute(target)) throw new Error("Choose a full file path to save to.");
  assertVideoFilename(path.posix.basename(cleanPath));
  assertVideoFilename(path.basename(target));
  const previousFile = fs.lstatSync(target, { throwIfNoEntry: false });
  if (previousFile && !previousFile.isFile()) throw new Error("Choose a regular file for this download.");
  const jobId = crypto.randomBytes(4).toString("hex");
  jobs.set(jobId, {
    id: jobId,
    url: cleanPath,
    // The remote name lets the sidebar find the movie's poster and title.
    filename: path.posix.basename(moviePath ?? cleanPath),
    dest: target,
    kind: "download",
    status: "queued",
    log: "Waiting in queue...",
    ...(Number.isSafeInteger(sourceBytes) && (sourceBytes as number) > 0 ? { sourceBytes } : {}),
  });
  jobQueue.push({ kind: "download", jobId, relPath: cleanPath, localPath: target, quality, previousFile });
  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

export function enqueueImportCloudJobs(req: ImportCloudRequest): string[] {
  const sourceRemote = normalizeSourceRemote(req.sourceRemote);
  if (!sourceRemote) throw new Error("Invalid source cloud remote.");
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const removeSource = Boolean(req.removeSource);
  const deepClean = Boolean(req.deepClean);
  const copies = parseMovieCopyKinds(req.copies);
  const folderId = typeof req.folderId === "string" && req.folderId ? req.folderId : undefined;
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;
  const jobIds: string[] = [];

  for (const rawPath of rawPaths) {
    const sourcePath = String(rawPath || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!sourcePath || sourcePath.includes("\0") || sourcePath.split("/").includes("..")) continue;
    const filename = path.posix.basename(sourcePath);
    if (!filename || filename.startsWith(".")) continue;
    const jobId = crypto.randomBytes(4).toString("hex");
    jobs.set(jobId, {
      id: jobId,
      url: `${sourceRemote}${sourcePath}`,
      filename,
      dest: baseRemote,
      kind: "import-cloud",
      status: "queued",
      log: "Waiting in queue...",
    });
    jobQueue.push({
      kind: "import-cloud",
      jobId,
      sourceRemote,
      sourcePath,
      filename,
      dest,
      removeSource,
      deepClean,
      copies,
      folderId,
    });
    jobIds.push(jobId);
  }

  if (jobIds.length > 0) {
    notifyJobsChanged();
    void drainQueue();
  }
  return jobIds;
}

export function enqueueUploadFilesJobs(req: UploadFilesRequest): string[] {
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const move = Boolean(req.move);
  const deepClean = Boolean(req.deepClean);
  const copies = parseMovieCopyKinds(req.copies);
  const folderId = typeof req.folderId === "string" && req.folderId ? req.folderId : undefined;
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;
  const jobIds: string[] = [];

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

    const filename = path.basename(localPath);
    const jobId = crypto.randomBytes(4).toString("hex");

    jobs.set(jobId, {
      id: jobId,
      url: "",
      filename,
      dest: baseRemote,
      kind: move ? "move" : "copy",
      localPath,
      status: "queued",
      log: "Waiting in queue...",
    });

    jobQueue.push({
      kind: "upload",
      jobId,
      localPath,
      filename,
      dest,
      move,
      deepClean,
      copies,
      folderId,
    });
    jobIds.push(jobId);
  }

  if (jobIds.length > 0) {
    notifyJobsChanged();
    void drainQueue();
  }
  return jobIds;
}

export function enqueueCleanMovieJob(
  relPath: string,
  deepClean = false,
  background?: BackgroundRun,
): string {
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  if (!cleanPath) throw new Error("Invalid movie path.");
  assertVideoFilename(path.posix.basename(cleanPath));
  for (const existing of jobs.values()) {
    if (existing.kind === "clean" && existing.url === cleanPath &&
        (existing.status === "queued" || existing.status === "running" || existing.status === "paused")) {
      throw new Error("This movie is already queued for cleaning.");
    }
  }
  const jobId = addMovieJob(cleanPath, background?.queueId);
  jobQueue.push({ kind: "clean", jobId, relPath: cleanPath, deepClean, queueId: background?.queueId, onStage: background?.onStage });
  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

function enqueueMovieCopyJob(relPath: string, copy: MovieCopyKind, { queueId, onStage }: BackgroundRun): string {
  assertVideoFilename(path.posix.basename(relPath));
  const jobId = addMovieJob(relPath, queueId);
  jobQueue.push({ kind: "movie-copy", jobId, relPath, copy, queueId, onStage });
  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

/** The visible job for work on a movie that is already in the cloud. */
function addMovieJob(relPath: string, queueId?: string): string {
  const jobId = crypto.randomBytes(4).toString("hex");
  const dir = path.posix.dirname(relPath);
  if (queueId) {
    // Background runs live in the Deep Clean queue; drop the finished ones.
    for (const [id, old] of jobs) {
      if (old.queueId && old.status !== "queued" && old.status !== "running" && old.status !== "paused") jobs.delete(id);
    }
  }
  jobs.set(jobId, {
    id: jobId,
    url: relPath,
    filename: path.posix.basename(relPath),
    dest: dir === "." ? REMOTE : `${REMOTE}${dir}/`,
    kind: "clean",
    status: "queued",
    log: queueId ? "Waiting for a free transfer slot..." : "Waiting in queue...",
    ...(queueId ? { queueId } : {}),
  });
  return jobId;
}

export function triggerJobQueue(): void {
  drainQueue();
}

function drainQueue(): void {
  while (activeWorkers < MAX_TRANSFER_WORKERS && jobQueue.length > 0) {
    // The background queue never takes a slot ahead of a transfer the user is waiting for.
    const foreground = jobQueue.findIndex((candidate) => !("queueId" in candidate && candidate.queueId));
    const item = jobQueue.splice(foreground >= 0 ? foreground : 0, 1)[0];
    if (!item) continue;
    const job = jobs.get(item.jobId);
    if (!job || job.status === "cancelled") {
      settleCleanJob(item.jobId, { status: shuttingDown ? "interrupted" : "cancelled" });
      continue;
    }
    activeWorkers += 1;
    const runner = item.kind === "clean" ? runCleanJob(item)
      : item.kind === "movie-copy" ? runCopyJob(item)
      : item.kind === "download" ? runDownloadJob(item) : runIngestJob(item);
    void runner.finally(() => {
      activeWorkers -= 1;
      notifyJobsChanged();
      drainQueue();
    });
  }
}

function attachRcloneOutput(proc: ChildProcess, jobId: string, direction: "read" | "upload" = "upload"): void {
  let block: string[] = [];
  let stdoutBuf = "";
  let stderrBuf = "";

  const appendLogLine = (rawLine: string) => {
    const line = rawLine.trimEnd();
    if (!line) return;

    const job = jobs.get(jobId);
    if (!job || job.status === "cancelled") {
      return;
    }

    if (line.includes("INFO  :") || line.includes("INFO :")) {
      if (block.length > 0) {
        job.log = block.join("\n");
      }
      block = [line];
    } else {
      block.push(line);
      if (block.length > 10) {
        block = block.slice(-10);
      }
      job.log = block.join("\n");
    }
  };

  const handleLine = (line: string) => {
    if (line.startsWith("{")) {
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry.msg === "string") {
          recordDriveCounter(direction, proc, entry.stats?.bytes);
          const level = String(entry.level || "info").toUpperCase().padEnd(5);
          const object = typeof entry.object === "string" ? `${entry.object}: ` : "";
          const message = `${entry.time || ""} ${level}: ${object}${entry.msg}`;
          for (const messageLine of message.split("\n")) appendLogLine(messageLine);
          return;
        }
      } catch {
        // Non-JSON output can still be useful in the job log.
      }
    }
    appendLogLine(line);
  };

  const feed = (chunk: Buffer | string, isErr: boolean) => {
    const text = chunk.toString("utf-8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (isErr) {
      stderrBuf += text;
      const lines = stderrBuf.split("\n");
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    } else {
      stdoutBuf += text;
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    }
  };

  proc.stdout?.on("data", (chunk: Buffer) => feed(chunk, false));
  proc.stderr?.on("data", (chunk: Buffer) => feed(chunk, true));
  proc.once("close", () => {
    if (stdoutBuf) handleLine(stdoutBuf);
    if (stderrBuf) handleLine(stderrBuf);
    const job = jobs.get(jobId);
    if (job && job.status !== "cancelled" && block.length > 0) {
      job.log = block.join("\n");
    }
  });
}

async function streamRemuxToStage(
  jobId: string,
  job: TransferJob,
  rcloneBin: string,
  ffmpegBin: string | null,
  ffprobeBin: string | null,
  input: Parameters<typeof remuxToStream>[0],
  stage: string,
  signal: AbortSignal,
  deepClean = false,
  quality?: DownloadQuality,
  /** Set while the input waits for a download, which must not count as a stalled conversion. */
  waitForInput?: () => Promise<void> | undefined,
): Promise<number> {
  job.sourceBytes = "fileHandle" in input && input.fileHandle
    ? (await input.fileHandle.stat()).size : ("contentLength" in input ? input.contentLength : undefined);
  job.log = quality ? "Converting and uploading..." : deepClean ? "Deep-cleaning and uploading..." : "Remuxing and uploading...";
  let outputBytes = 0;
  const consume: RemuxStreamConsumer = async (body, attemptSignal) => {
    // Each encoder attempt gets a fresh upload. A failed hardware attempt is
    // stopped completely before the software attempt overwrites the hidden stage.
    outputBytes = 0;
    job.stats = undefined;
    job.sourceStats = undefined;
    const rcAddr = `127.0.0.1:${await findFreePort(0)}`;
    attemptSignal.throwIfAborted();
    const { rcUser, rcPass, rcAuthHeader } = createEphemeralRcAuth();
    const proc = spawn(rcloneBin, [
      "rcat", REMOTE + stage, "--drive-chunk-size", "16M", "--streaming-upload-cutoff", "0",
      "--use-json-log", "--stats", "2s", "--rc", "--rc-addr", rcAddr, "-v",
    ], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: createRcloneEnv({ RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass }),
    });
    jobProcs.set(jobId, proc);
    jobRcAddrs.set(jobId, rcAddr);
    jobRcAuths.set(jobId, rcAuthHeader);
    const uploadTotal = { estimate: !deepClean ? job.sourceBytes : undefined, final: undefined as number | undefined };
    streamingUploadTotals.set(jobId, uploadTotal);
    attachRcloneOutput(proc, jobId);
    let spawnError: Error | undefined;
    proc.on("error", (error) => { spawnError = error; });
    const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
    const uploadGuard = new AbortController();
    const uploadSignal = AbortSignal.any([attemptSignal, uploadGuard.signal]);
    const onAbort = () => {
      resumeSource(jobId);
      terminateChildProcess(proc, job.status === "paused" || changingPause.has(jobId));
    };
    uploadSignal.addEventListener("abort", onAbort, { once: true });
    proc.once("exit", (code) => {
      if (code !== 0) uploadGuard.abort(new Error("Cloud storage rejected the streaming upload."));
    });
    const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        outputBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        uploadTotal.final = outputBytes;
      },
    }), { signal: uploadSignal });
    try {
      const piped = pipeline(Readable.fromWeb(counted as NodeReadableStream<Uint8Array>), proc.stdin!, { signal: uploadSignal });
      const [copied, exit] = await Promise.allSettled([
        piped.catch((error) => { uploadGuard.abort(error); throw error; }), exited,
      ]);
      attemptSignal.throwIfAborted();
      if (spawnError) throw new Error("Could not start the streaming upload.", { cause: spawnError });
      if (copied.status === "rejected") throw copied.reason;
      if (exit.status !== "fulfilled" || exit.value !== 0) throw new Error("Cloud storage rejected the streaming upload.");
    } finally {
      uploadSignal.removeEventListener("abort", onAbort);
      jobProcs.delete(jobId);
      jobRcAddrs.delete(jobId);
      jobRcAuths.delete(jobId);
      streamingUploadTotals.delete(jobId);
      resumeSource(jobId);
    }
  };
  if (!ffmpegBin || !ffprobeBin) throw new Error("Install FFmpeg and ffprobe to clean movies.");
  await remuxToStream(input, consume, {
    ffmpegBin, ffprobeBin, signal, deepClean, quality,
    ...(quality ? {
      onConversion: (progress) => { if (!signal.aborted) job.conversion = progress; },
      onDownloadDecoder: (decoder) => { if (!signal.aborted) job.downloadDecoder = decoder; },
    } : {}),
    onEncoder: encoder => { if (!quality) job.log = `Deep-cleaning with ${encoder.startsWith("hevc_") ? "GPU" : "CPU"} and uploading...`; },
    onIndex: (outcome) => {
      // The reserved Cues position is a conservative bound; an overrun means it needs widening.
      if (outcome === "appended") diagnosticLog("app", "Streamed upload outgrew its reserved seek index; appended the Cues instead.");
    },
    sourceOptions: {
      waitWhilePaused: () => pausedSources.get(jobId)?.wait ?? waitForInput?.(),
      onSample: (sample) => { if (job.status === "running") job.sourceStats = sample; },
    },
  });
  signal.throwIfAborted();
  job.sourceStats = undefined;
  return outputBytes;
}

async function cleanupStagedRemoteFile(rcloneBin: string | null | undefined, stagedPath: string | undefined): Promise<void> {
  if (!stagedPath || !rcloneBin) return;
  try {
    await execFileAsync(rcloneBin, ["deletefile", REMOTE + stagedPath, "--drive-use-trash=false"], {
      env: createRcloneEnv(), timeout: 30_000, windowsHide: true,
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== 3 && code !== 4) {
      diagnosticLog("app", `Could not remove unfinished staging object: ${stagedPath}`);
    }
  }
}

async function openMovieBody(relPath: string, expectedBytes: number, readSignal: AbortSignal) {
  readSignal.throwIfAborted();
  const stream = await ensureStreamServer(relPath);
  if (!stream.ok || !stream.url) throw new Error(stream.error || "Could not start local cloud stream.");
  const response = await fetch(stream.url, {
    redirect: "error",
    headers: { "Accept-Encoding": "identity" },
    signal: readSignal,
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Could not read movie from cloud storage (HTTP ${response.status}).`);
  }
  const rawLen = response.headers.get("content-length");
  const headerLength = rawLen && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
  if (headerLength !== undefined && headerLength !== expectedBytes) {
    void response.body.cancel().catch(() => {});
    throw new Error("Movie size changed. Refresh the library and try again.");
  }
  // Yield to playback the way imports do.
  return prioritizePlayback(response.body, readSignal);
}

/** The movie's cloud stream, reopened for a retry only while the file is unchanged. */
async function openCloudMovie(relPath: string, info: LibraryRawItem, signal: AbortSignal) {
  return {
    filename: path.posix.basename(relPath),
    body: await openMovieBody(relPath, info.Size, signal),
    contentLength: info.Size,
    async reopen(retrySignal: AbortSignal) {
      const current = await verifyRemoteFile(relPath);
      retrySignal.throwIfAborted();
      if (current.status !== "ok" || !isSameCloudFile(current.info, info)) {
        throw new Error("The cloud video changed before the conversion could retry.");
      }
      return openMovieBody(relPath, info.Size, retrySignal);
    },
  };
}

function isSameCloudFile(current: LibraryRawItem | null | undefined, before: LibraryRawItem): boolean {
  return Boolean(current) && current!.ID === before.ID && current!.Size === before.Size && current!.ModTime === before.ModTime;
}

/** Gives a verified upload its final name, never replacing a file that is already there. */
async function publishStage(rcloneBin: string, stage: string, staged: LibraryRawItem, target: string): Promise<LibraryRawItem> {
  let publishError: unknown;
  try {
    await execFileAsync(rcloneBin, ["moveto", REMOTE + stage, REMOTE + target, "--immutable", "--ignore-existing"],
      { windowsHide: true, env: createRcloneEnv(), timeout: 60_000 });
  } catch (error) {
    publishError = error;
  }
  const remaining = await verifyRemoteFile(stage);
  if (remaining.status === "ok") {
    throw publishError ?? new Error("A movie with this name already exists in cloud storage.");
  }
  if (remaining.status !== "missing") throw new Error("Could not confirm cloud storage published the movie.");
  const published = (await verifyRemoteFile(target)).info;
  if (!published || published.Size !== staged.Size || published.ModTime !== staged.ModTime) {
    throw publishError ?? new Error("Could not verify the published movie in cloud storage.");
  }
  return published;
}

/**
 * Makes a smaller copy next to a cloud movie. The movie itself is only read. While the movie is still being
 * uploaded, the copy is made from the same local data and published only after the movie.
 */
async function runCopyJob(item: Extract<QueueItem, { kind: "movie-copy" }>): Promise<void> {
  const { jobId, relPath, copy } = item;
  const job = jobs.get(jobId);
  if (!job || job.status !== "queued") {
    settleCleanJob(jobId, { status: shuttingDown ? "interrupted" : "cancelled" });
    return;
  }
  let outcome: DeepCleanOutcome = { status: "cancelled" };
  const { rclone: rcloneBin, ffprobe: ffprobeBin } = getResolvedBins();
  const controller = new AbortController();
  const { signal } = controller;
  jobAborts.set(jobId, () => controller.abort());
  const target = movieCopyPath(relPath, copy);
  const name = path.posix.parse(relPath).name;
  const run = copySources.get(relPath);
  let input: Parameters<typeof remuxToStream>[0] | undefined;
  let original: LibraryRawItem | undefined;
  let stagedPath: string | undefined;
  const owned: string[] = [];
  const claim = (used: string): void => {
    if (pendingCleanPaths.has(used) || ingestPaths.has(used)) throw new Error("Another transfer is already using this movie.");
    ingestPaths.add(used);
    owned.push(used);
  };
  /** Takes over the movie once its transfer has finished with it. */
  const claimMovie = async (): Promise<LibraryRawItem> => {
    if (original) return original;
    if (run && !run.settled) {
      signal.throwIfAborted();
      job.log = "Waiting for the movie to finish uploading...";
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        void run.done.then(() => resolve());
      });
    }
    signal.throwIfAborted();
    claim(relPath);
    const found = await verifyRemoteFile(relPath);
    if (found.status === "missing") throw new Error("Movie was not found in cloud storage.");
    if (found.status !== "ok" || !found.info) throw new Error(found.error || "Could not check movie in cloud storage.");
    original = found.info;
    return original;
  };
  // Without its movie there is nothing to copy.
  void run?.done.then((published) => { if (!published) controller.abort(); });
  try {
    if (!rcloneBin) throw new Error("rclone was not found. Install rclone and configure movies-crypt:.");
    job.status = "running";
    job.startedAt = Date.now() / 1000;
    job.log = "Checking movie in cloud storage...";
    notifyJobsChanged();

    await cleanRecovery;
    signal.throwIfAborted();
    claim(target);
    if (!run || run.settled) await claimMovie();
    const existing = await verifyRemoteFile(target);
    if (existing.status !== "ok" && existing.status !== "missing") {
      throw new Error(existing.error || "Could not check destination in cloud storage.");
    }
    // Another computer can have made this copy already.
    let finished = existing.status === "ok" ? existing.info : undefined;
    if (!finished) {
      signal.throwIfAborted();
      const stage = path.posix.join(path.posix.dirname(relPath), `.lumex-copy-${crypto.randomUUID()}.stage.mp4`);
      stagedPath = stage;
      item.onStage(stage);
      const convert = (from: typeof input & {}, waitForInput?: () => Promise<void> | undefined) => {
        input = from;
        return streamRemuxToStage(jobId, job, rcloneBin, findFfmpeg(), ffprobeBin, from, stage, signal, true,
          movieCopyQuality(copy), waitForInput);
      };
      let outputBytes: number | undefined;
      // The movie can have been cleaned or replaced since it was added.
      if (run?.source.usable() && (!original || (run.published && isSameCloudFile(original, run.published)))) {
        const { source } = run;
        try {
          outputBytes = await convert(await source.input(signal), () => source.waiting());
        } catch (error) {
          signal.throwIfAborted();
          if (source.usable()) throw error;
        }
        if (!source.usable()) {
          diagnosticLog("app", `Reading ${relPath} back from the cloud for its smaller copy: the local data is no longer available.`);
          outputBytes = undefined;
        }
      }
      if (outputBytes === undefined) {
        const info = await claimMovie();
        outputBytes = await convert(await openCloudMovie(relPath, info, signal));
      }
      job.log = "Verifying the copy in cloud storage...";
      const staged = (await verifyRemoteFile(stage)).info;
      if (!staged?.Size || staged.Size !== outputBytes || !staged.ModTime) {
        throw new Error("Could not verify the smaller copy in cloud storage.");
      }
      // A movie renamed or replaced meanwhile must not get a copy it does not match.
      const movie = await claimMovie();
      if (!isSameCloudFile((await verifyRemoteFile(relPath)).info, movie)) {
        throw new Error("The movie changed while its copy was being made. Try again.");
      }
      signal.throwIfAborted();
      publishingJobs.add(jobId);
      finished = await publishStage(rcloneBin, stage, staged, target);
      stagedPath = undefined;
    }
    await claimMovie();
    addMovieCopy({ path: target, size: finished.Size, modTime: finished.ModTime });
    markStreamDirty(target);
    job.status = "done";
    job.exitCode = 0;
    job.log = "The smaller copy is ready to download.";
    outcome = { status: "done" };
    showDesktopNotification("Smaller Copy Ready", `The ${MOVIE_COPY_LABELS[copy]} copy of ${name} is ready to download.`);
  } catch (error) {
    if (!signal.aborted) {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      outcome = { status: "failed", error: job.log };
      showDesktopNotification("Smaller Copy Failed", `${name}: ${job.log}`);
    }
  } finally {
    controller.abort();
    if (input && "body" in input && !input.body.locked) void input.body.cancel().catch(() => {});
    await cleanupStagedRemoteFile(rcloneBin, stagedPath);
    item.onStage(undefined);
    publishingJobs.delete(jobId);
    for (const used of owned) ingestPaths.delete(used);
    jobAborts.delete(jobId);
    settleCleanJob(jobId, outcome.status === "cancelled" && shuttingDown ? { status: "interrupted" } : outcome);
  }
}

async function runCleanJob(item: Extract<QueueItem, { kind: "clean" }>): Promise<void> {
  const { jobId, relPath, deepClean = false } = item;
  const job = jobs.get(jobId);
  if (!job || job.status !== "queued") {
    settleCleanJob(jobId, { status: shuttingDown ? "interrupted" : "cancelled" });
    return;
  }
  // Reported to the background queue. Anything that is not success or failure is
  // a cancel, or an exit that the queue resumes on the next launch.
  let outcome: DeepCleanOutcome = { status: shuttingDown ? "interrupted" : "cancelled" };

  const { rclone: rcloneBin, ffprobe: ffprobeBin } = getResolvedBins();
  const ffmpegBin = findFfmpeg();
  const controller = new AbortController();
  const { signal } = controller;
  jobAborts.set(jobId, () => controller.abort());

  let input: Parameters<typeof remuxToStream>[0] | undefined;
  let stagedPath: string | undefined;
  const ownedPaths: string[] = [];
  try {
    if (!rcloneBin) throw new Error("rclone was not found. Install rclone and configure movies-crypt:.");
    if (!ffmpegBin || !ffprobeBin) throw new Error("Install FFmpeg and ffprobe to clean movies.");

    job.status = "running";
    job.startedAt = Date.now() / 1000;
    job.log = "Checking movie in cloud storage...";
    notifyJobsChanged();

    const fileName = path.posix.basename(relPath);
    assertVideoFilename(fileName);
    const dir = path.posix.dirname(relPath);
    const prefix = dir === "." ? "" : `${dir}/`;
    const finalName = path.posix.parse(fileName).name + ".mkv";
    const target = `${prefix}${finalName}`;

    await cleanRecovery;
    if (pendingCleanPaths.has(relPath) || pendingCleanPaths.has(target)) {
      throw new Error("This movie has an unfinished replacement. Restart Lumex to retry recovery.");
    }
    if (ingestPaths.has(relPath) || ingestPaths.has(target)) {
      throw new Error("Another transfer is already using this movie.");
    }
    ingestPaths.add(relPath);
    ownedPaths.push(relPath);
    if (target !== relPath) {
      ingestPaths.add(target);
      ownedPaths.push(target);
    }

    const original = await verifyRemoteFile(relPath);
    if (original.status === "missing") throw new Error("Movie was not found in cloud storage.");
    if (original.status !== "ok" || !original.info) throw new Error(original.error || "Could not check movie in cloud storage.");
    const originalInfo = original.info;
    if (target !== relPath) {
      const existingTarget = await verifyRemoteFile(target);
      if (existingTarget.status === "ok") throw new Error(`"${finalName}" already exists in cloud storage.`);
      if (existingTarget.status !== "missing") throw new Error(existingTarget.error || "Could not check destination in cloud storage.");
    }

    signal.throwIfAborted();
    job.log = "Connecting to cloud stream...";
    input = await openCloudMovie(relPath, originalInfo, signal);

    const swapId = crypto.randomUUID();
    const stage = `${prefix}.lumex-clean-${swapId}.stage.mkv`;
    stagedPath = stage;
    item.onStage?.(stage);
    const outputBytes = await streamRemuxToStage(jobId, job, rcloneBin, ffmpegBin, ffprobeBin, input, stage, signal, deepClean);

    job.log = "Verifying clean copy in cloud storage...";
    const staged = (await verifyRemoteFile(stage)).info;
    if (!staged?.Size || staged.Size !== outputBytes || !staged.ModTime) {
      throw new Error("Could not verify the cleaned movie in cloud storage.");
    }
    signal.throwIfAborted();

    markStreamDirty(stage);
    const stageStream = await ensureStreamServer(stage);
    if (!stageStream.ok || !stageStream.url) {
      throw new Error(stageStream.error || "Could not open cleaned movie for verification.");
    }
    const probeJson = await runFfprobe(ffprobeBin, stageStream.url, 30_000, finalName);
    if (!probeJson) throw new Error("Cleaned movie failed ffprobe sanity verification.");
    const parsedProbe = JSON.parse(probeJson) as Parameters<typeof parseFfprobeData>[0];
    if (!Array.isArray(parsedProbe.streams) || parsedProbe.streams.length === 0) {
      throw new Error("Cleaned movie has no readable media streams.");
    }
    const verifiedMeta = parseFfprobeData(parsedProbe);
    if (typeof verifiedMeta.duration !== "number" || !Number.isFinite(verifiedMeta.duration) || verifiedMeta.duration <= 0) {
      throw new Error("Cleaned movie is missing valid duration metadata.");
    }
    signal.throwIfAborted();

    publishingJobs.add(jobId);
    job.log = "Replacing original movie in cloud storage...";
    const swap: CleanSwap = {
      original: relPath, target, stage, backup: `${prefix}.lumex-clean-${swapId}.backup`,
      originalId: original.info.ID || "", stagedId: staged.ID || "",
      originalSize: original.info.Size, originalModTime: original.info.ModTime,
      stagedSize: staged.Size, stagedModTime: staged.ModTime,
      meta: { ...verifiedMeta, probedAt: Date.now(), sanitized: { version: 1, mode: deepClean ? "reencode" : "remux", cleanedAt: utcNowIso() } },
    };
    const journal = writeCleanJournal(swap);
    pendingCleanPaths.add(relPath);
    pendingCleanPaths.add(target);
    stagedPath = undefined; // The recovery record now owns the staged file.
    item.onStage?.(undefined);
    let published: boolean;
    try {
      published = await recoverCleanSwap(journal, swap, rcloneBin, true);
    } catch {
      published = await recoverCleanSwap(journal, swap, rcloneBin, false);
    }
    pendingCleanPaths.delete(relPath);
    pendingCleanPaths.delete(target);
    if (!published) throw new Error("Could not publish the cleaned movie. The original was preserved.");
    // Cleaning can change the extension; other queued work on this movie follows it.
    if (target !== relPath) deepQueue?.renamePath(relPath, target);

    job.filename = finalName;
    job.status = "done";
    job.exitCode = 0;
    job.log = deepClean ? "Deep Cleaned movie ready in cloud storage." : "Cleaned movie ready in cloud storage.";
    outcome = { status: "done" };
    showDesktopNotification(deepClean ? "Movie Deep Cleaned" : "Movie Cleaned", `${finalName} is now ${deepClean ? "deep cleaned" : "cleaned"} and ready for TV/DLNA.`);
  } catch (error) {
    if (!signal.aborted) {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      outcome = { status: "failed", error: job.log };
      showDesktopNotification(deepClean ? "Deep Clean Failed" : "Clean Failed", job.log);
    }
  } finally {
    controller.abort();
    if (input && "body" in input && !input.body.locked) void input.body.cancel().catch(() => {});
    // The original is untouched until the swap; a failed or cancelled run only removes its own staging.
    await cleanupStagedRemoteFile(rcloneBin, stagedPath);
    item.onStage?.(undefined);
    publishingJobs.delete(jobId);
    for (const owned of ownedPaths) ingestPaths.delete(owned);
    jobAborts.delete(jobId);
    jobProcs.delete(jobId);
    jobRcAddrs.delete(jobId);
    jobRcAuths.delete(jobId);
    settleCleanJob(jobId, outcome.status !== "done" && outcome.status !== "failed" && shuttingDown ? { status: "interrupted" } : outcome);
  }
}

async function saveConvertedMovie(
  item: Extract<QueueItem, { kind: "download" }>, job: TransferJob, quality: DownloadQuality, signal: AbortSignal,
): Promise<void> {
  const { relPath, localPath } = item;
  const { ffprobe: ffprobeBin } = getResolvedBins();
  const ffmpegBin = findFfmpeg();
  if (!ffmpegBin || !ffprobeBin) throw new Error("Custom downloads require FFmpeg and ffprobe.");
  const contentLength = job.sourceBytes;
  if (!contentLength) throw new Error("Unknown movie size. Refresh the library or download the original file.");
  const stage = path.join(path.dirname(localPath), `.lumex-${crypto.randomUUID()}.partial.mkv`);
  const body = await openMovieBody(relPath, contentLength, signal);
  try {
    job.log = "Converting and downloading…";
    await remuxToStaging({ filename: job.filename, body, contentLength }, stage, {
      ffmpegBin, ffprobeBin, quality, signal,
      onDownloadDecoder(decoder) {
        if (!signal.aborted) job.downloadDecoder = decoder;
      },
      onConversion(progress) {
        if (!signal.aborted) job.conversion = progress;
      },
      sourceOptions: { onSample(sample) {
        if (signal.aborted) return;
        job.sourceStats = sample;
        if (sample.complete) job.log = "Finishing the local copy…";
      } },
    });
  } finally {
    if (!body.locked) await body.cancel().catch(() => {});
  }
  // The encoder removes failed stages. Once successful, publish only the completed file.
  await publishDownload(stage, item, job, signal);
}

/** Marks a file as coming from the internet, so the OS checks or warns before running anything disguised as a movie. */
async function markFromInternet(file: string): Promise<void> {
  if (process.platform === "darwin") {
    // Flags 0081: downloaded by an app, not yet approved by the user. Some volumes store no attributes.
    const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};Lumex;`;
    await promisify(execFile)("/usr/bin/xattr", ["-w", "com.apple.quarantine", value, file], { timeout: 5000 }).catch(() => {});
    return;
  }
  if (process.platform !== "win32") return;
  // FAT and some network drives have no alternate data streams.
  await fs.promises.writeFile(`${file}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n").catch(() => {});
}

/** Moves a finished stage to the chosen filename, or removes it. */
async function publishDownload(
  stage: string, { localPath, previousFile }: Extract<QueueItem, { kind: "download" }>, job: TransferJob, signal: AbortSignal,
): Promise<void> {
  try {
    const { size } = await fs.promises.stat(stage);
    await markFromInternet(stage);
    signal.throwIfAborted();
    if (previousFile ? !isSameLocalFile(localPath, previousFile) : fs.existsSync(localPath)) {
      throw new Error("The destination changed during download. Choose another filename.");
    }
    fs.renameSync(stage, localPath);
    job.savedBytes = size;
  } catch (error) {
    await fs.promises.rm(stage, { force: true }).catch(() => {});
    throw error;
  }
}

async function runDownloadJob(item: Extract<QueueItem, { kind: "download" }>): Promise<void> {
  const { jobId, relPath, localPath } = item;
  const job = jobs.get(jobId);
  if (!job || job.status !== "queued") return;
  const { rclone: rcloneBin } = getResolvedBins();
  const controller = new AbortController();
  let stage: string | undefined;
  jobAborts.set(jobId, () => controller.abort());
  try {
    if (!rcloneBin) throw new Error("rclone was not found. Install rclone and configure movies-crypt:.");
    job.status = "running";
    job.startedAt = Date.now() / 1000;
    job.log = "Starting download...";
    notifyJobsChanged();
    if (item.quality) {
      await saveConvertedMovie(item, job, item.quality, controller.signal);
    } else {
      const sourceName = path.posix.basename(relPath);
      // Refuse a disguised or misnamed file before downloading all of it.
      const stream = await ensureStreamServer(relPath);
      if (!stream.ok || !stream.url) throw new Error(stream.error || "Could not start local cloud stream.");
      await assertMediaSource(stream.url, sourceName);
      const rcAddr = `127.0.0.1:${await findFreePort(0)}`;
      controller.signal.throwIfAborted();
      stage = path.join(path.dirname(localPath), `.lumex-${crypto.randomUUID()}.partial${path.posix.extname(sourceName)}`);
      const { rcUser, rcPass, rcAuthHeader } = createEphemeralRcAuth();
      // The crypt remote decrypts on read. The bytes go to a hidden file beside the chosen one, which is
      // checked and renamed at the end; --inplace keeps rclone from adding a second temporary file.
      const proc = spawn(rcloneBin, [
        "copyto", REMOTE + relPath, stage, "--inplace",
        "--use-json-log", "--stats", "2s", "--rc", "--rc-addr", rcAddr, "-v",
      ], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: createRcloneEnv({ RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass }),
      });
      jobProcs.set(jobId, proc);
      jobRcAddrs.set(jobId, rcAddr);
      jobRcAuths.set(jobId, rcAuthHeader);
      // copyto from the remote is a Drive download.
      attachRcloneOutput(proc, jobId, "read");
      let spawnError: Error | undefined;
      proc.on("error", (error) => { spawnError = error; });
      const code = await new Promise<number | null>((resolve) => proc.once("close", resolve));
      if ((job.status as TransferJob["status"]) === "cancelled" || controller.signal.aborted) return;
      if (spawnError) throw new Error("Could not start the download.", { cause: spawnError });
      if (code !== 0) {
        throw new Error(String(job.log || "").trim().split("\n").pop() || `Download failed (rclone exit ${String(code)}).`);
      }
      // The cloud copy can change after the first check, so check the bytes that were saved.
      await assertMediaSource(stage, sourceName);
      await publishDownload(stage, item, job, controller.signal);
    }
    job.status = "done";
    job.exitCode = 0;
    job.log = `Saved to ${localPath}`;
    showDesktopNotification("Download Complete", `${path.basename(localPath)} was saved.`);
  } catch (error) {
    if (!controller.signal.aborted && (job.status as TransferJob["status"]) !== "cancelled") {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      showDesktopNotification("Download Failed", job.log);
    }
  } finally {
    controller.abort();
    if (stage) await fs.promises.rm(stage, { force: true }).catch(() => {});
    jobAborts.delete(jobId);
    jobProcs.delete(jobId);
    jobRcAddrs.delete(jobId);
    jobRcAuths.delete(jobId);
    notifyJobsChanged();
  }
}

async function runIngestJob(item: Exclude<QueueItem, { kind: "clean" | "movie-copy" | "download" }>): Promise<void> {
  const { jobId, dest } = item;
  const job = jobs.get(jobId);
  if (!job || job.status !== "queued") return;
  const { rclone: rcloneBin, ffprobe: ffprobeBin } = getResolvedBins();
  const ffmpegBin = findFfmpeg();
  const controller = new AbortController();
  const { signal } = controller;
  jobAborts.set(jobId, () => controller.abort());

  let fileHandle: fs.promises.FileHandle | undefined;
  let localStat: fs.Stats | undefined;
  let catProc: ChildProcess | undefined;
  let sourceCloudStat: LibraryRawItem | undefined;
  let input: Parameters<typeof remuxToStream>[0] | undefined;
  let ownedPath: string | undefined;
  let stagedPath: string | undefined;
  let publishedPath: string | undefined;
  let publishedInfo: LibraryRawItem | undefined;
  let copyRun: CopySourceRun | undefined;
  let copyNote = "";
  try {
    if (!rcloneBin) throw new Error("rclone was not found. Install rclone and configure movies-crypt:.");
    if (!ffmpegBin || !ffprobeBin) throw new Error("Install FFmpeg and ffprobe to clean movies.");

    job.status = "running";
    job.startedAt = Date.now() / 1000;
    job.log = item.kind === "copyurl"
      ? "Connecting..."
      : (item.kind === "import-cloud" ? `Checking ${item.sourceRemote}...` : "Checking local file...");
    notifyJobsChanged();

    if (item.kind === "copyurl") {
      const opened = await openUrlForRamPipe(item.url, item.filename, item.cookie, signal);
      signal.throwIfAborted();
      if (!opened) throw new Error("Download blocked. Use a direct video link with a verified filename and Content-Length.");
      input = {
        ...opened,
        body: prioritizePlayback(opened.body, signal),
        async reopen(retrySignal) {
          const reopened = await openUrlForRamPipe(item.url, item.filename, item.cookie, retrySignal);
          if (!reopened || reopened.filename !== opened.filename || reopened.contentLength !== opened.contentLength) {
            if (reopened) void reopened.body.cancel().catch(() => {});
            throw new Error("The video download changed before Deep Clean could retry.");
          }
          return prioritizePlayback(reopened.body, retrySignal);
        },
      };
    } else if (item.kind === "import-cloud") {
      const srcCheck = await statSourceRemoteFile(item.sourceRemote, item.sourcePath);
      signal.throwIfAborted();
      if (srcCheck.status === "missing") throw new Error(`Source file was not found in ${item.sourceRemote}.`);
      if (srcCheck.status !== "ok" || !srcCheck.info || srcCheck.info.Size <= 0) {
        throw new Error(srcCheck.error || `Could not inspect source file in ${item.sourceRemote}.`);
      }
      sourceCloudStat = srcCheck.info;
      assertVideoFilename(item.filename);
      const sourceInfo = sourceCloudStat;
      const openCloudBody = (readSignal: AbortSignal) => {
        readSignal.throwIfAborted();
        const proc = spawn(rcloneBin, ["cat", `${item.sourceRemote}${item.sourcePath}`], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: createRcloneEnv(),
          signal: readSignal,
        });
        catProc = proc;
        proc.on("error", (error) => proc.stdout?.destroy(error));
        proc.stderr?.resume();
        const stdout = proc.stdout!;
        const body = Readable.toWeb(stdout, {
          strategy: { highWaterMark: stdout.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
        }) as unknown as ReadableStream<Uint8Array>;
        return prioritizePlayback(body, readSignal);
      };
      input = {
        filename: item.filename,
        body: openCloudBody(signal),
        contentLength: sourceInfo.Size,
        async reopen(retrySignal) {
          if (catProc) terminateChildProcess(catProc);
          const current = await statSourceRemoteFile(item.sourceRemote, item.sourcePath);
          retrySignal.throwIfAborted();
          if (current.status !== "ok" || current.info?.Size !== sourceInfo.Size ||
              current.info.ModTime !== sourceInfo.ModTime) {
            throw new Error("The cloud video changed before Deep Clean could retry.");
          }
          return openCloudBody(retrySignal);
        },
      };
    } else {
      fileHandle = await fs.promises.open(item.localPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      localStat = await fileHandle.stat();
      if (!localStat.isFile()) throw new Error("Selected path is not a file.");
      input = { filename: item.filename, localPath: item.localPath, fileHandle };
    }

    assertVideoFilename(input.filename);
    const finalName = path.parse(input.filename).name + ".mkv";
    const prefix = dest ? dest + "/" : "";
    const target = prefix + finalName;
    await cleanRecovery;
    signal.throwIfAborted();
    if (pendingCleanPaths.has(target) || ingestPaths.has(target)) throw new Error("Another upload is already using this movie name.");
    ingestPaths.add(target);
    ownedPath = target;
    job.filename = finalName;
    const existing = await verifyRemoteFile(target);
    if (existing.status === "ok") throw new Error("A movie with this name already exists in cloud storage.");
    if (existing.status !== "missing") throw new Error(existing.error || "Could not check the upload destination.");

    // Smaller copies are made alongside the upload when their source is on this computer.
    if (item.copies?.length && item.kind === "upload") {
      const { localPath } = item;
      const stat = localStat!;
      copyRun = startCopySource(target, item.copies,
        localFileSource(localPath, input.filename, stat.size, () => isSameLocalFile(localPath, stat)));
    } else if (item.copies?.length && "body" in input && input.contentLength && getDeepQueue().snapshot().tempDisk) {
      try {
        const source = await TempFileSource.open(getCopySourcesDir(), input.filename, input.contentLength,
          (error) => { if (!signal.aborted) diagnosticLog("app", `Stopped using temporary disk space for ${target}: ${String(error)}`); });
        const { body, reopen } = input;
        input = {
          ...input,
          body: source.tee(body),
          reopen: reopen && ((retrySignal) => {
            source.fail(new Error("The download started over."));
            return reopen(retrySignal);
          }),
        };
        copyRun = startCopySource(target, item.copies, source);
      } catch (error) {
        copyNote = " Temporary disk space was not available, so the movie is read back from Drive.";
        diagnosticLog("app", `No temporary disk space for ${target}: ${String(error)}`);
      }
      signal.throwIfAborted();
    }

    // Deep Clean never runs inline: it would hold the download to encoder speed.
    // The transfer cleans the container at network speed, and Deep Clean follows in the background.
    job.log = "Remuxing and uploading to cloud storage...";
    const stage = `${prefix}.lumex-ingest-${crypto.randomUUID()}.partial`;
    stagedPath = stage;
    const outputBytes = await streamRemuxToStage(jobId, job, rcloneBin, ffmpegBin, ffprobeBin, input, stage, signal, false);

    if (fileHandle) {
      const afterRemux = await fileHandle.stat();
      if (afterRemux.size !== localStat?.size || afterRemux.mtimeMs !== localStat.mtimeMs ||
          afterRemux.ctimeMs !== localStat.ctimeMs) {
        throw new Error("The local video changed during upload.");
      }
      await fileHandle.close();
      fileHandle = undefined;
    }
    const staged = (await verifyRemoteFile(stage)).info;
    if (!staged?.Size || staged.Size !== outputBytes || !staged.ModTime) throw new Error("Could not verify the staged movie in cloud storage.");
    signal.throwIfAborted();
    // Once the rename starts, the complete object can become visible even if the request times out.
    publishingJobs.add(jobId);
    job.log = "Publishing verified movie...";
    const published = await publishStage(rcloneBin, stage, staged, target);
    stagedPath = undefined;
    publishedInfo = published;

    const file = upsertLibraryItem(target, { size: published.Size, modTime: published.ModTime, mimeType: published.MimeType });
    const cacheKey = `${file.Path}|${file.Size}|${file.ModTime}`;
    setMetaEntry(cacheKey, { sanitized: { version: 1, mode: "remux", cleanedAt: utcNowIso() } });
    markStreamDirty(target);
    // Analyze the new upload even when background Drive probes are suppressed.
    scheduleProbe(cacheKey, target, { force: true });
    if (item.folderId) {
      try { setFolderMembership(item.folderId, target, true); }
      catch (error) { diagnosticLog("app", `Uploaded ${target}, but could not add it to the chosen folder: ${String(error)}`); }
    }


    if (item.kind === "upload" && item.move) {
      const { localPath } = item;
      const deleteOriginal = () => {
        if (!localStat || !isSameLocalFile(localPath, localStat)) return;
        try { fs.unlinkSync(localPath); } catch { /* The published movie remains available. */ }
      };
      if (copyRun) {
        copyRun.deleteOriginal = deleteOriginal;
        copyNote = " The local file is deleted after that.";
      } else deleteOriginal();
    } else if (item.kind === "import-cloud" && item.removeSource && sourceCloudStat) {
      const recheck = await statSourceRemoteFile(item.sourceRemote, item.sourcePath);
      if (
        recheck.status === "ok" &&
        recheck.info &&
        recheck.info.Size === sourceCloudStat.Size &&
        recheck.info.ModTime === sourceCloudStat.ModTime
      ) {
        try {
          await execFileAsync(rcloneBin, ["deletefile", `${item.sourceRemote}${item.sourcePath}`],
            { windowsHide: true, env: createRcloneEnv(), timeout: 60_000 });
        } catch {
          diagnosticLog("app", `Published encrypted copy, but could not remove source ${item.sourceRemote}${item.sourcePath}`);
        }
      }
    }
    job.status = "done";
    job.exitCode = 0;
    const queued = [
      ...(item.copies?.length ? [item.copies.length > 1 ? "Smaller copies" : "Smaller copy"] : []),
      ...(item.deepClean ? ["Deep Clean"] : []),
    ].join(" and ");
    job.log = `Movie ready in cloud storage.${queued ? ` ${queued} queued.${copyNote}` : ""}`;
    publishedPath = target;
    showDesktopNotification("Transfer Complete", `${finalName} is now ready in ${REMOTE}`);
  } catch (error) {
    if (!signal.aborted) {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      showDesktopNotification("Transfer Failed", job.log);
    }
  } finally {
    controller.abort();
    if (catProc) terminateChildProcess(catProc);
    if (input && "body" in input && !input.body.locked) void input.body.cancel().catch(() => {});
    await fileHandle?.close().catch(() => {});
    await cleanupStagedRemoteFile(rcloneBin, stagedPath);
    publishingJobs.delete(jobId);
    if (ownedPath) ingestPaths.delete(ownedPath);
    jobAborts.delete(jobId);
    jobProcs.delete(jobId);
    jobRcAddrs.delete(jobId);
    jobRcAuths.delete(jobId);
    // Queue only after the transfer has released the movie path, so the cleaner can claim it.
    // Copies go first, so they are made from the original quality.
    if (copyRun && ownedPath) settleCopySource(ownedPath, copyRun, publishedPath ? publishedInfo : undefined);
    if (publishedPath) {
      try {
        if (!copyRun) for (const copy of item.copies ?? []) getDeepQueue().enqueue(publishedPath, copy);
        if (item.deepClean) getDeepQueue().enqueue(publishedPath);
      } catch (error) {
        diagnosticLog("app", `Could not queue background work: ${String(error)}`);
      }
    }
  }
}

function resumeSource(jobId: string): void {
  pausedSources.get(jobId)?.resume();
  pausedSources.delete(jobId);
}

export async function setJobPaused(
  jobId: string,
  paused: boolean,
): Promise<{ ok: boolean; error?: string }> {
  if (String(jobId || "").trim().startsWith("remote:")) {
    return { ok: false, error: "Transfers running on another device cannot be controlled here." };
  }
  const job = jobs.get(jobId);
  const proc = jobProcs.get(jobId);
  const rcAddr = jobRcAddrs.get(jobId);
  if (!job || !proc || !rcAddr || (job.status !== "running" && job.status !== "paused")) {
    return { ok: false, error: "Transfer is unavailable. Try again once it has started." };
  }
  if (changingPause.has(jobId)) {
    return { ok: false, error: "A transfer action is already in progress." };
  }
  const targetStatus = paused ? "paused" : "running";
  if (job.status === targetStatus) return { ok: true };

  const previousStatus = job.status;
  changingPause.add(jobId);
  try {
    await setTransferProcessPaused(proc, rcAddr, paused);
    if (job.status !== previousStatus || jobProcs.get(jobId) !== proc ||
        proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
      return { ok: false, error: "Transfer has already stopped." };
    }
    if (paused && jobAborts.has(jobId)) {
      let resume!: () => void;
      const wait = new Promise<void>((resolve) => { resume = resolve; });
      pausedSources.set(jobId, { wait, resume });
    } else if (!paused) {
      resumeSource(jobId);
    }
    job.status = targetStatus;
    notifyJobsChanged();
    return { ok: true };
  } finally {
    changingPause.delete(jobId);
  }
}

export async function cancelJob(
  jobId: string,
): Promise<{ ok: boolean; status?: string; error?: string }> {
  const cleanId = String(jobId || "").trim();
  if (!cleanId) {
    return { ok: false, error: "Missing jobId" };
  }

  if (cleanId.startsWith("remote:")) {
    return { ok: false, error: "Transfers running on another device cannot be controlled here." };
  }

  if (cleanId.startsWith("ext-") && /^\d+$/.test(cleanId.slice(4))) {
    return stopExternalTransfer(Number(cleanId.slice(4)));
  }

  const job = jobs.get(cleanId);
  if (!job) {
    return { ok: false, error: "Job not found" };
  }
  if (job.status !== "queued" && job.status !== "running" && job.status !== "paused") {
    return { ok: true, status: job.status };
  }

  if (publishingJobs.has(cleanId)) {
    return { ok: false, error: "The complete movie is being published to cloud storage." };
  }

  const wasRunning = job.status !== "queued";
  const suspended = job.status === "paused" || changingPause.has(cleanId);
  job.status = "cancelled";
  job.log = wasRunning ? "Stopped by user." : "Cancelled from queue.";
  if (!wasRunning) settleCleanJob(cleanId, { status: "cancelled" });

  const abort = jobAborts.get(cleanId);
  if (abort) {
    abort();
  }
  resumeSource(cleanId);
  const proc = jobProcs.get(cleanId);
  if (proc) {
    terminateChildProcess(proc, suspended);
  }
  notifyJobsChanged();
  return { ok: true, status: "cancelled" };
}

export function dismissJob(jobId: string): { ok: boolean; error?: string } {
  const cleanId = String(jobId || "").trim();
  if (cleanId.startsWith("remote:")) {
    dismissRemoteSyncedJob(cleanId);
    return { ok: true };
  }
  const job = jobs.get(cleanId);
  if (job && job.status !== "running" && job.status !== "queued" && job.status !== "paused") {
    jobs.delete(cleanId);
    notifyJobsChanged();
  }
  return { ok: true };
}

export function stopAllJobs(): void {
  shuttingDown = true;
  deepQueue?.shutdown();
  for (const queued of jobQueue) settleCleanJob(queued.jobId, { status: "interrupted" });
  jobQueue.length = 0;
  for (const [relPath, run] of [...copySources]) {
    run.source.release();
    if (!run.settled) continue;
    copySources.delete(relPath);
    if (run.published) run.deleteOriginal?.();
  }
  const aborts = Array.from(jobAborts.values());
  for (const [jobId, proc] of jobProcs) {
    terminateChildProcess(proc, jobs.get(jobId)?.status === "paused" || changingPause.has(jobId));
  }
  for (const job of jobs.values()) {
    if (job.status === "queued" || job.status === "running" || job.status === "paused") {
      job.status = "cancelled";
      job.log = "Stopped on exit.";
    }
  }
  for (const abort of aborts) {
    abort();
  }
  for (const jobId of pausedSources.keys()) {
    resumeSource(jobId);
  }
  notifyJobsChanged();
}

function getOwnRclonePids(): Set<number> {
  const pids = new Set<number>();
  const streamPid = getStreamPid();
  if (streamPid) {
    pids.add(streamPid);
  }
  for (const proc of jobProcs.values()) {
    if (proc.pid) {
      pids.add(proc.pid);
    }
  }
  return pids;
}

export function scanExternalTransfers(force = false): Promise<Record<string, TransferJob>> {
  return scanExternalRcloneTransfers(getOwnRclonePids, force);
}

export function stopExternalTransfer(pid: number): Promise<{ ok: boolean; status?: string; error?: string }> {
  return stopExternalRcloneTransfer(getOwnRclonePids, pid);
}

function redactJobUrlForUi(rawUrl: string): string {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

async function getLocalJobs(): Promise<Record<string, TransferJob>> {
  const uiEntries = await
    Promise.all(
      Array.from(jobs.entries()).map(async ([jid, job]) => {
        const copy: TransferJob = { ...job, url: redactJobUrlForUi(job.url) };
        const rcAddr = jobRcAddrs.get(jid);
        if (copy.status === "running" && rcAddr && !changingPause.has(jid)) {
          const stats = await fetchRcStats(rcAddr, jobRcAuths.get(jid));
          if (stats && jobRcAddrs.get(jid) === rcAddr) {
            const uploadTotal = streamingUploadTotals.get(jid);
            if (uploadTotal) {
              const remaining = (uploadTotal.final ?? uploadTotal.estimate ?? 0) - stats.bytes;
              stats.eta = remaining > 0 && stats.speed > 0 ? Math.ceil(remaining / stats.speed) : null;
              stats.etaEstimated = stats.eta !== null;
            }
            if (stats.name && !copy.filename) {
              copy.filename = stats.name;
            }
            copy.stats = stats;
            const live = jobs.get(jid);
            if (live) {
              if (stats.name && !live.filename) {
                live.filename = stats.name;
              }
              live.stats = stats;
            }
          } else if (copy.stats) {
            copy.stats = { ...copy.stats, totalSpeed: undefined, errors: undefined, speed: 0 };
          }
        }
        // Background Deep Cleans are controlled from their queue; pausing one would leave its row stale.
        return [jid, { ...copy, status: job.status, canPause: jobProcs.has(jid) && !job.queueId }] as const;
      }),
    );

  const local: Record<string, TransferJob> = {};
  for (const [jid, jobCopy] of uiEntries) {
    local[jid] = jobCopy;
  }
  return local;
}

export function getLocalJobsSnapshot(): Promise<Record<string, TransferJob>> {
  return getLocalJobs();
}

registerTransferSyncSource({
  getLocalJobs: getLocalJobsSnapshot,
  onRemoteChanged: notifyRemoteTransfersChanged,
});

export async function getMergedJobs(): Promise<Record<string, TransferJob>> {
  const [extJobs, merged] = await Promise.all([scanExternalTransfers(false), getLocalJobs()]);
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
