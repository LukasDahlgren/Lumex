import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type {
  CopyUrlRequest,
  DownloadQuality,
  ImportCloudRequest,
  LibraryCacheFile,
  LibraryRawItem,
  MediaMeta,
  MovieCopyKind,
  UploadFilesRequest,
} from "../shared/types";
import { getDataDir, getLibraryCachePath, getMetaCachePath, getMovieCopiesPath } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import {
  cancelDeepClean,
  cancelJob,
  configureJobEngineHost,
  dismissJob,
  dropDeepCleanMovie,
  enqueueCleanMovieJob,
  enqueueCopyUrlJob,
  enqueueDeepClean,
  enqueueDownloadJob,
  enqueueImportCloudJobs,
  enqueueMovieCopy,
  enqueueUploadFilesJobs,
  followDeepCleanRename,
  getActiveJobCount,
  getDeepCleanQueueState,
  getEngineSnapshot,
  getLocalJobsSnapshot,
  hasPendingDeepCleanWork,
  moveDeepClean,
  onJobsChanged,
  retryDeepClean,
  setDeepCleanIdleOnly,
  setJobPaused,
  setMovieCopyTempDisk,
  startCleanRecovery,
  startDeepCleanQueue,
  stopAllJobs,
  triggerJobQueue,
  type CleanRequest,
} from "./job-engine";
import { cleanRecovery, configureCleanRecoveryHooks } from "./jobs-clean-recovery";
import { WorkerEffectLog } from "./job-worker-effects";
import type {
  JobWorkerEffect,
  JobWorkerSnapshot,
  JobWorkerStateFile,
  WorkerAuthMessage,
  WorkerPushMessage,
  WorkerRpcRequest,
  WorkerRpcResponse,
} from "./job-worker-protocol";
import { movieCopyKey, parseMovieCopyPath } from "./movie-copies";
import { holdDownloadsForPlayback } from "./playback-bandwidth";
import { stopStreamServer } from "./rclone";
import { MAX_CAPTURE_BYTES, type CaptureFile } from "./subtitle-capture";
import type { CloudFile } from "./track-review";
import { protectWindowsPrivatePath } from "./windows-private-paths";

const WORKER_VERSION = (process.env.LUMEX_WORKER_VERSION || "dev").trim();
const STATE_FILE = (process.env.LUMEX_WORKER_STATE_FILE || path.join(getDataDir(), "job-worker-state.json")).trim();
const IDLE_EXIT_MS = Math.max(
  1_000,
  Number.parseInt(process.env.LUMEX_WORKER_IDLE_MS || "30000", 10) || 30_000,
);
const SNAPSHOT_INTERVAL_MS = 1_000;

const token = crypto.randomBytes(32).toString("hex");
const tokenBuf = Buffer.from(token, "utf8");
const effectLog = new WorkerEffectLog();
const authenticatedClients = new Set<net.Socket>();
const remotePlayerHoldToken = {};

let playbackActive = false;
let draining = false;
let exiting = false;
let lastBusyAt = Date.now();
let snapshotTimer: NodeJS.Timeout | null = null;
let snapshotBroadcastPending = false;
let server: net.Server | null = null;

// --- Disk-backed read-only store queries (+ un-acked worker effect overlay) ---

function readLibraryFilesFromDisk(): LibraryRawItem[] {
  const raw = readJsonFile<Partial<LibraryCacheFile>>(getLibraryCachePath()) ?? {};
  const files = Array.isArray(raw.files) ? [...raw.files] : [];
  const byPath = new Map<string, LibraryRawItem>();
  for (const file of files) {
    if (file && typeof file.Path === "string") byPath.set(file.Path, file);
  }
  for (const effect of effectLog.pending()) {
    if (effect.type === "upsertLibraryItem") {
      byPath.set(effect.relPath, {
        Path: effect.relPath,
        Name: path.posix.basename(effect.relPath),
        Size: effect.item.size,
        ModTime: effect.item.modTime,
        MimeType: effect.item.mimeType ?? "",
      });
    } else if (effect.type === "cleanSwapCommit") {
      if (effect.target !== effect.original) byPath.delete(effect.original);
      byPath.set(effect.target, {
        ...effect.file,
        Path: effect.target,
        Name: path.posix.basename(effect.target),
      });
    }
  }
  return [...byPath.values()];
}

function readMetaCacheFromDisk(): Record<string, MediaMeta> {
  const meta = { ...(readJsonFile<Record<string, MediaMeta>>(getMetaCachePath()) ?? {}) };
  for (const effect of effectLog.pending()) {
    if (effect.type === "upsertLibraryItem" && effect.meta) {
      const key = `${effect.relPath}|${effect.item.size}|${effect.item.modTime}`;
      meta[key] = effect.meta;
    } else if (effect.type === "cleanSwapCommit") {
      const key = `${effect.target}|${effect.file.Size}|${effect.file.ModTime}`;
      meta[key] = effect.meta;
    }
  }
  return meta;
}

function isSanitizedMeta(meta: MediaMeta | undefined, deepOnly: boolean): boolean {
  const s = meta?.sanitized;
  if (!s || s.version !== 1) return false;
  return deepOnly ? s.mode === "deep" : true;
}

function getSanitizedDrivePathsFromDisk(deepOnly: boolean): string[] {
  const files = readLibraryFilesFromDisk();
  const meta = readMetaCacheFromDisk();
  const out: string[] = [];
  for (const file of files) {
    const key = `${file.Path}|${file.Size}|${file.ModTime}`;
    if (isSanitizedMeta(meta[key], deepOnly)) out.push(file.Path);
  }
  return out;
}

function isSanitizedDriveEntryFromDisk(relPath: string, size: number, modTime: string, deepOnly: boolean): boolean {
  const meta = readMetaCacheFromDisk();
  const key = `${relPath}|${size}|${modTime}`;
  return isSanitizedMeta(meta[key], deepOnly);
}

function getMovieCopiesFromDisk(relPath: string): Array<{ kind: MovieCopyKind; path: string; size: number; modTime: string }> {
  interface StoredCopyFile {
    copies?: Array<{ path?: string; size?: number; modTime?: string }>;
  }
  const raw = readJsonFile<StoredCopyFile>(getMovieCopiesPath()) ?? {};
  const byPath = new Map<string, { path: string; size: number; modTime: string }>();
  for (const c of Array.isArray(raw.copies) ? raw.copies : []) {
    if (c && typeof c.path === "string") {
      byPath.set(c.path, { path: c.path, size: Number(c.size || 0), modTime: String(c.modTime || "") });
    }
  }
  for (const effect of effectLog.pending()) {
    if (effect.type === "addMovieCopy") {
      byPath.set(effect.copy.path, effect.copy);
    }
  }
  const targetKey = movieCopyKey(relPath);
  const out: Array<{ kind: MovieCopyKind; path: string; size: number; modTime: string }> = [];
  for (const item of byPath.values()) {
    const parsed = parseMovieCopyPath(item.path);
    if (parsed && parsed.key === targetKey) {
      out.push({ kind: parsed.kind, path: item.path, size: item.size, modTime: item.modTime });
    }
  }
  return out;
}

function lookupTrackReviewFromDisk(file: CloudFile) {
  interface DiskReviews {
    reviews?: Array<{ path: string; size: number; modTime: string; originalLanguage?: string; overrides?: Record<string, string> }>;
    ready?: Array<{ path: string; size: number; modTime: string; originalLanguage?: string; overrides?: Record<string, string> }>;
    dismissed?: Array<{ path: string; size: number; modTime: string }>;
  }
  const reviewsPath = path.join(getDataDir(), "track-reviews.json");
  const raw = readJsonFile<DiskReviews>(reviewsPath) ?? {};
  const matches = (entry: { path: string; size: number; modTime: string }) =>
    entry.path === file.path && entry.size === file.size && entry.modTime === file.modTime;
  const reviewItem = Array.isArray(raw.reviews) ? raw.reviews.find(matches) : undefined;
  const readyItem = !reviewItem && Array.isArray(raw.ready) ? raw.ready.find(matches) : undefined;
  const dismissed = Array.isArray(raw.dismissed) ? raw.dismissed.some(matches) : false;
  return {
    hasReview: Boolean(reviewItem),
    known: reviewItem ?? readyItem,
    dismissed,
  };
}

function createWorkerSubtitleFile(extension: "sup" | "srt"): CaptureFile {
  const clipsDir = path.join(getDataDir(), "track-clips");
  fs.mkdirSync(clipsDir, { recursive: true, mode: 0o700 });
  const filename = `${crypto.randomUUID()}.${extension}`;
  const fullPath = path.join(clipsDir, filename);
  let fd: number | null = fs.openSync(fullPath, "wx", 0o600);
  return {
    filename,
    write(data: Buffer) {
      if (fd === null) throw new Error("Subtitle capture file is closed.");
      fs.writeSync(fd, data);
    },
    close() {
      if (fd !== null) {
        fs.closeSync(fd);
        fd = null;
      }
    },
    remove() {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* Ignore */ }
        fd = null;
      }
      try { fs.unlinkSync(fullPath); } catch { /* Ignore */ }
    },
  };
}

function workerSubtitleBudget(): number {
  const clipsDir = path.join(getDataDir(), "track-clips");
  let used = 0;
  try {
    for (const name of fs.readdirSync(clipsDir)) {
      try {
        const stat = fs.statSync(path.join(clipsDir, name));
        if (stat.isFile()) used += stat.size;
      } catch {
        // Ignore vanished file
      }
    }
  } catch {
    // Clips dir doesn't exist yet
  }
  return Math.max(0, MAX_CAPTURE_BYTES - used);
}

// --- Messaging & Effect Broadcast ---

function sendJson(socket: net.Socket, payload: WorkerPushMessage | WorkerRpcResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(JSON.stringify(payload) + "\n");
  } catch {
    // Ignore broken pipe
  }
}

function broadcast(payload: WorkerPushMessage): void {
  for (const client of authenticatedClients) {
    sendJson(client, payload);
  }
}

function emitWorkerEffect(effect: JobWorkerEffect): void {
  const sequenced = effectLog.append(effect);
  broadcast({ type: "effect", effect: sequenced });
}

async function broadcastSnapshotNow(): Promise<void> {
  if (authenticatedClients.size === 0) return;
  try {
    const snapshot = await getEngineSnapshot(WORKER_VERSION, draining);
    broadcast({ type: "snapshot", snapshot });
  } catch {
    // Ignore transient snapshot error
  }
}

function scheduleSnapshotBroadcast(): void {
  if (snapshotBroadcastPending || authenticatedClients.size === 0) return;
  snapshotBroadcastPending = true;
  setTimeout(() => {
    snapshotBroadcastPending = false;
    void broadcastSnapshotNow();
  }, 50).unref();
}

// Configure engine hooks BEFORE starting server or recovery.
configureCleanRecoveryHooks({
  onStreamDirty: (relPath) => emitWorkerEffect({ type: "streamDirty", relPath }),
  onCommit: (swap, file) => emitWorkerEffect({
    type: "cleanSwapCommit",
    original: swap.original,
    target: swap.target,
    file,
    meta: swap.meta,
  }),
});

configureJobEngineHost({
  notify: (title, body) => emitWorkerEffect({ type: "notify", title, body }),
  hasActivePlayers: () => playbackActive,
  onLocalTransfersChanged: () => {
    lastBusyAt = Date.now();
    scheduleSnapshotBroadcast();
  },
  markStreamDirty: (relPath) => emitWorkerEffect({ type: "streamDirty", relPath }),
  recordDriveCounter: (direction, proc, bytes) => {
    if (authenticatedClients.size === 0) return;
    broadcast({ type: "driveCounter", direction, procKey: String(proc.pid ?? 0), bytes });
  },
  getSanitizedDrivePaths: getSanitizedDrivePathsFromDisk,
  isSanitizedDriveEntry: isSanitizedDriveEntryFromDisk,
  getMovieCopies: getMovieCopiesFromDisk,
  getDriveLibraryEntry: (relPath) => readLibraryFilesFromDisk().find((file) => file.Path === relPath),
  getLibraryFilePaths: () => readLibraryFilesFromDisk().map((file) => file.Path),
  emitEffect: emitWorkerEffect,
  workerTrackMode: {
    lookupFile: lookupTrackReviewFromDisk,
    createSubtitleFile: createWorkerSubtitleFile,
    subtitleBudget: workerSubtitleBudget,
  },
});

onJobsChanged(() => {
  lastBusyAt = Date.now();
  scheduleSnapshotBroadcast();
  checkIdleExit();
});

// --- Lifecycle & Idle Exit ---

function isWorkerBusy(): boolean {
  return getActiveJobCount() > 0 || hasPendingDeepCleanWork();
}

function removeOwnStateFile(): void {
  try {
    const current = readJsonFile<Partial<JobWorkerStateFile>>(STATE_FILE);
    if (current && current.pid === process.pid && current.token === token) {
      fs.unlinkSync(STATE_FILE);
    }
  } catch {
    // Ignore cleanup errors
  }
}

function shutdownWorker(forceStopJobs: boolean): void {
  if (exiting) return;
  exiting = true;
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
  if (forceStopJobs) {
    try {
      stopAllJobs();
    } catch {
      // Ignore
    }
  }
  try {
    stopStreamServer();
  } catch {
    // Ignore
  }
  removeOwnStateFile();
  for (const client of authenticatedClients) {
    try {
      client.end();
    } catch {
      // Ignore
    }
  }
  server?.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 500).unref();
}

function checkIdleExit(): void {
  if (exiting) return;
  if (isWorkerBusy()) {
    lastBusyAt = Date.now();
    return;
  }
  if (draining) {
    diagnosticLog("app", `[job-worker] Drained all active jobs (pid=${process.pid}); exiting.`);
    shutdownWorker(false);
    return;
  }
  if (authenticatedClients.size === 0 && Date.now() - lastBusyAt >= IDLE_EXIT_MS) {
    diagnosticLog("app", `[job-worker] Idle with no clients (pid=${process.pid}); exiting.`);
    shutdownWorker(false);
  }
}

// --- RPC Dispatcher ---

async function handleRpc(req: WorkerRpcRequest): Promise<unknown> {
  const p = req.params ?? {};
  switch (req.method) {
    case "ping":
      return { ok: true, pid: process.pid, version: WORKER_VERSION, draining };
    case "getSnapshot":
      return await getEngineSnapshot(WORKER_VERSION, draining);
    case "getLocalJobs":
      return await getLocalJobsSnapshot();
    case "getDeepCleanQueueState":
      return await getDeepCleanQueueState();
    case "enqueueCopyUrl": {
      const jobId = enqueueCopyUrlJob(p.req as CopyUrlRequest, typeof p.jobId === "string" ? p.jobId : undefined);
      return { jobId };
    }
    case "enqueueDownload": {
      const jobId = enqueueDownloadJob(
        String(p.relPath || ""),
        String(p.localPath || ""),
        typeof p.sourceBytes === "number" ? p.sourceBytes : undefined,
        p.quality as DownloadQuality | undefined,
        typeof p.moviePath === "string" ? p.moviePath : undefined,
        typeof p.jobId === "string" ? p.jobId : undefined,
      );
      return { jobId };
    }
    case "enqueueImportCloud": {
      const jobIds = enqueueImportCloudJobs(
        p.req as ImportCloudRequest,
        Array.isArray(p.jobIds) ? (p.jobIds as string[]) : undefined,
      );
      return { jobIds };
    }
    case "enqueueUploadFiles": {
      const jobIds = enqueueUploadFilesJobs(
        p.req as UploadFilesRequest,
        Array.isArray(p.jobIds) ? (p.jobIds as string[]) : undefined,
      );
      return { jobIds };
    }
    case "enqueueCleanMovie": {
      const jobId = enqueueCleanMovieJob(
        String(p.relPath || ""),
        Boolean(p.deepClean),
        undefined,
        p.request as CleanRequest | undefined,
        typeof p.jobId === "string" ? p.jobId : undefined,
      );
      return { jobId };
    }
    case "enqueueDeepClean":
      return enqueueDeepClean(String(p.relPath || ""));
    case "enqueueMovieCopy":
      return enqueueMovieCopy(String(p.relPath || ""), p.copy as MovieCopyKind);
    case "setJobPaused":
      return await setJobPaused(String(p.jobId || ""), Boolean(p.paused));
    case "cancelJob":
      return await cancelJob(String(p.jobId || ""));
    case "dismissJob":
      return dismissJob(String(p.jobId || ""));
    case "cancelDeepClean":
      return await cancelDeepClean(String(p.id || ""));
    case "retryDeepClean":
      return retryDeepClean(String(p.id || ""));
    case "moveDeepClean":
      return moveDeepClean(String(p.id || ""), p.direction as "up" | "down" | "top");
    case "setDeepCleanIdleOnly":
      setDeepCleanIdleOnly(Boolean(p.idleOnly));
      return { ok: true };
    case "setMovieCopyTempDisk":
      setMovieCopyTempDisk(Boolean(p.tempDisk));
      return { ok: true };
    case "followDeepCleanRename":
      followDeepCleanRename(String(p.oldPath || ""), String(p.newPath || ""));
      return { ok: true };
    case "dropDeepCleanMovie":
      dropDeepCleanMovie(String(p.relPath || ""));
      return { ok: true };
    case "triggerJobQueue":
      triggerJobQueue();
      return { ok: true };
    case "startDeepCleanQueue":
      startDeepCleanQueue();
      return { ok: true };
    case "startCleanRecovery":
      startCleanRecovery();
      await cleanRecovery;
      return { ok: true };
    case "setPlaybackState": {
      playbackActive = Boolean(p.active);
      holdDownloadsForPlayback(remotePlayerHoldToken, Boolean(p.buffering));
      return { ok: true };
    }
    case "ackEffects": {
      const upToSeq = Number(p.upToSeq || 0);
      if (Number.isSafeInteger(upToSeq) && upToSeq > 0) {
        effectLog.ack(upToSeq);
      }
      return { ok: true };
    }
    case "drainAndExit": {
      draining = true;
      setImmediate(() => checkIdleExit());
      return { ok: true, busy: isWorkerBusy() };
    }
    case "shutdown": {
      const force = Boolean(p.force);
      if (force || !isWorkerBusy()) {
        setImmediate(() => shutdownWorker(force));
        return { ok: true, exiting: true };
      }
      draining = true;
      return { ok: true, exiting: false, draining: true };
    }
    default:
      throw new Error(`Unknown worker RPC method: ${String(req.method)}`);
  }
}

function constantTimeTokenMatch(candidate: string): boolean {
  const candBuf = Buffer.from(candidate, "utf8");
  if (candBuf.length !== tokenBuf.length) return false;
  return crypto.timingSafeEqual(candBuf, tokenBuf);
}

// --- TCP Server ---

function startServer(): void {
  server = net.createServer((socket) => {
    let authed = false;
    let buffer = "";

    const authTimer = setTimeout(() => {
      if (!authed) socket.destroy();
    }, 5_000);
    authTimer.unref();

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (!line) continue;

        let msg: WorkerAuthMessage | WorkerRpcRequest;
        try {
          msg = JSON.parse(line) as WorkerAuthMessage | WorkerRpcRequest;
        } catch {
          socket.destroy();
          return;
        }

        if (!authed) {
          if (msg.type === "auth" && typeof msg.token === "string" && constantTimeTokenMatch(msg.token)) {
            authed = true;
            clearTimeout(authTimer);
            authenticatedClients.add(socket);
            void getEngineSnapshot(WORKER_VERSION, draining).then((snapshot: JobWorkerSnapshot) => {
              sendJson(socket, {
                type: "auth-ok",
                version: WORKER_VERSION,
                pid: process.pid,
                snapshot,
                pendingEffects: effectLog.pending(),
              });
            });
          } else {
            sendJson(socket, { type: "auth-error", error: "Unauthorized" });
            socket.destroy();
            return;
          }
          continue;
        }

        if (msg.type === "req" && typeof msg.id === "number" && typeof msg.method === "string") {
          void handleRpc(msg)
            .then((result) => sendJson(socket, { type: "res", id: msg.id, ok: true, result }))
            .catch((err) =>
              sendJson(socket, {
                type: "res",
                id: msg.id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
        }
      }
    });

    const onDisconnect = () => {
      clearTimeout(authTimer);
      authenticatedClients.delete(socket);
      if (authenticatedClients.size === 0) {
        // When Lumex disconnects (window closed / app quitting / updating), playback is no longer active.
        playbackActive = false;
        holdDownloadsForPlayback(remotePlayerHoldToken, false);
        lastBusyAt = Date.now();
        checkIdleExit();
      }
    };
    socket.on("close", onDisconnect);
    socket.on("error", onDisconnect);
  });

  server.listen(0, "127.0.0.1", () => {
    const addr = server?.address();
    if (!addr || typeof addr === "string") {
      process.exit(1);
    }
    const state: JobWorkerStateFile = {
      pid: process.pid,
      port: addr.port,
      token,
      version: WORKER_VERSION,
      startedAt: Date.now(),
    };
    writeJsonAtomic(STATE_FILE, state, { mode: 0o600 });
    if (process.platform === "win32") {
      try {
        protectWindowsPrivatePath(STATE_FILE, "file");
      } catch {
        // Best-effort ACL tightening
      }
    }
    diagnosticLog("app", `[job-worker] Listening on 127.0.0.1:${addr.port} (pid=${process.pid}, version=${WORKER_VERSION})`);
  });

  server.on("error", (err) => {
    diagnosticLog("app", `[job-worker] Server error: ${String(err)}`);
    shutdownWorker(true);
  });

  snapshotTimer = setInterval(() => {
    if (authenticatedClients.size > 0 && isWorkerBusy()) {
      void broadcastSnapshotNow();
    }
    checkIdleExit();
  }, SNAPSHOT_INTERVAL_MS);
  snapshotTimer.unref();
}

process.on("SIGTERM", () => shutdownWorker(true));
process.on("SIGINT", () => shutdownWorker(true));
process.on("uncaughtException", (err) => {
  diagnosticLog("app", `[job-worker] Uncaught exception: ${err?.stack || String(err)}`);
});
process.on("unhandledRejection", (err) => {
  diagnosticLog("app", `[job-worker] Unhandled rejection: ${String(err)}`);
});

startServer();
