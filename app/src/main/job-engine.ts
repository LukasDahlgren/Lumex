import { assertMediaSource, assertVideoFilename } from "./media-safety";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type {
  DownloadQuality,
  LibraryRawItem,
  MediaMeta,
  CopyUrlRequest,
  ImportCloudRequest,
  TransferJob,
  UploadFilesRequest,
} from "../shared/types";
import {
  createRcloneEnv,
  findFfmpeg,
  findFreePort,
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
import { getDriveLibraryEntry, getLibrarySnapshot, setMetaEntry, upsertLibraryItem } from "./store";
import { findOriginalLanguage, parseFfprobeData, resolveDisplay, runFfprobe, scheduleProbe } from "./media";
import { openUrlForRamPipe } from "./url-pipe";
import { prioritizePlayback } from "./playback-bandwidth";
import { remuxToStaging, remuxToStream, type RemuxStreamConsumer } from "./remux";
import { readConversionMode } from "./performance-settings";
import { MAX_TRANSFER_WORKERS } from "./remux-resources";
import { diagnosticLog } from "./diagnostic-log";
import { MediaAiError } from "./media-ai-client";
import { readMatroskaPgsBlocks, readMatroskaSubtitleIndex } from "./matroska-subtitles";
import { OcrAhead } from "./ocr-ahead";
import { convertSubtitle, needsTrackAi, pictureTracksToConvert, sidecarPath, type SidecarTags } from "./pgs-ocr";
import { findSidecarSubtitles } from "./sidecar-subtitles";
import { isPgs, MAX_SUP_BYTES, SubtitleCapture, supSegments, type CaptureFile } from "./subtitle-capture";
import { classifySubtitleTrack, filterTracksForRemux, trackLanguage, type FilteredTracks, type RemuxTrack, type TrackPolicyOptions } from "./track-policy";
import { getTrackLanguages } from "./track-languages";
import type { CloudFile, SavedSubtitle } from "./track-review";
import { connectOcr, detectBeforeTransfer, getTrackReviews, type TransferDetection } from "./track-service";
import { cloudTrackSource, localTrackSource, probeTrackSource, remoteTrackSource, SCATTERED_READS, scatteredTrackSource, urlTrackSource, type TrackSource } from "./track-source";
import { readRange } from "./web-share-hls-workers";
import { setFolderMembership } from "./folders";
import { setTransferProcessPaused } from "./transfer-process";
import { recordDriveCounter } from "./drive-activity";
import { createEphemeralRcAuth } from "./rclone/rc-stats";
import { system32 } from "./windows-tools";
import { type CleanSwap } from "./clean-swap";
import {
  scanExternalTransfers as scanExternalRcloneTransfers,
  stopExternalTransfer as stopExternalRcloneTransfer,
} from "./jobs-external";
import { retireBackgroundQueue } from "./retired-queue";
import { cleanJournalDir, cleanRecovery, pendingCleanPaths, recoverCleanSwap, writeCleanJournal } from "./jobs-clean-recovery";
import type { JobWorkerEffect, JobWorkerSnapshot } from "./job-worker-protocol";

export {
  getPendingCleanSwapPaths,
  startCleanRecovery,
} from "./jobs-clean-recovery";

const execFileAsync = promisify(execFile);

type QueueItem =
  | {
      kind: "copyurl";
      jobId: string;
      url: string;
      filename: string;
      dest: string;
      cookie: string;
      folderId?: string;
    }
  | {
      kind: "upload";
      jobId: string;
      localPath: string;
      filename: string;
      dest: string;
      move: boolean;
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
      request?: CleanRequest;
    };

/** Track choices made for one exact version of a movie. */
export interface CleanRequest {
  file: CloudFile;
  tracks: TrackPolicyOptions;
  /** Refuse to start while the track AI service cannot name the language of this movie's styled subtitles. */
  needsOcr?: true;
}

type KeptTracks = FilteredTracks<RemuxTrack, RemuxTrack>;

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

/** True while any transfer or clean is moving data, i.e. sharing the network link. */
export function hasRunningTransfers(): boolean {
  for (const proc of jobProcs.values()) {
    if (proc.exitCode === null && !proc.killed) return true;
  }
  for (const job of jobs.values()) {
    if (job.status === "running" && job.kind !== "subtitles") return true;
  }
  return false;
}

/**
 * True while a transfer the user is waiting on is running. Subtitle conversions are excluded: quitting
 * stops them safely and they resume on the next launch, so they must not hold up quitting or updates.
 */
export function hasActiveJobs(): boolean {
  for (const proc of jobProcs.values()) {
    if (proc.exitCode === null && !proc.killed) {
      return true;
    }
  }
  for (const job of jobs.values()) {
    if (job.kind !== "subtitles" && (job.status === "queued" || job.status === "running" || job.status === "paused")) return true;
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

export interface JobEngineHost {
  notify: (title: string, body: string) => void;
  onLocalTransfersChanged: () => void;
  /** A new movie was published by an in-process job. Worker jobs report it with an effect instead. */
  onMovieAdded: (relPath: string) => void;
  markStreamDirty: (relPath: string) => void;
  recordDriveCounter: (direction: "read" | "upload", proc: ChildProcess, bytes?: number) => void;
  getDriveLibraryEntry: (relPath: string) => LibraryRawItem | undefined;
  getLibraryFilePaths: () => string[];
  emitEffect?: (effect: JobWorkerEffect) => void;
  /** When set (worker mode), bypasses local TrackReviewStore writes and uses disk-read + durable effects. */
  workerTrackMode?: {
    lookupFile: (file: CloudFile) => {
      hasReview: boolean;
      known?: { originalLanguage?: string; overrides?: TrackPolicyOptions["trackOverrides"] };
      dismissed: boolean;
    };
    createSubtitleFile: (extension: "sup" | "srt") => CaptureFile;
    subtitleBudget: () => number;
  };
}

let engineHost: JobEngineHost = {
  notify: () => {},
  onLocalTransfersChanged: () => {},
  onMovieAdded: () => {},
  markStreamDirty: (relPath) => markStreamDirty(relPath),
  recordDriveCounter: (direction, proc, bytes) => recordDriveCounter(direction, proc, bytes),
  getDriveLibraryEntry: (relPath) => getDriveLibraryEntry(relPath) ?? undefined,
  getLibraryFilePaths: () => getLibrarySnapshot().files.map((file) => file.Path),
};

export function configureJobEngineHost(host: Partial<JobEngineHost>): void {
  engineHost = { ...engineHost, ...host };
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
  engineHost.onLocalTransfersChanged();
}

let shuttingDown = false;

/** After swap recovery: removes what the retired background queue left behind, then converts saved subtitles. */
export function startBackgroundWork(): void {
  void (async () => {
    await cleanRecovery;
    const { rclone } = getResolvedBins();
    // A failed delete keeps the queue file, the only record of these uploads, for the next launch.
    await retireBackgroundQueue(cleanJournalDir(), async (stage) => {
      if (!rclone) throw new Error("rclone was not found.");
      await deleteStagedRemoteFile(rclone, stage);
    }).catch((error) => diagnosticLog("app", `Could not remove the old background queue: ${String(error)}`));
    convertSavedSubtitles();
  })().catch((error) => diagnosticLog("app", `Could not start background work: ${String(error)}`));
}

export function followMovieRename(oldPath: string, newPath: string): void {
  if (!engineHost.workerTrackMode) getTrackReviews().renamed(oldPath, newPath);
}
export function dropDeletedMovie(relPath: string): void {
  if (!engineHost.workerTrackMode) getTrackReviews().movieDeleted(relPath);
}

function showDesktopNotification(title: string, body: string): void {
  engineHost.notify(title, body);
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

export function enqueueCopyUrlJob(req: CopyUrlRequest, preferredJobId?: string): string {
  const url = String(req.url || "").trim();
  const filename = String(req.filename || "").trim();
  const dest = cleanSubdir(req.dest);
  const cookie = String(req.cookie || "").trim();
  const folderId = typeof req.folderId === "string" && req.folderId ? req.folderId : undefined;

  const jobId = preferredJobId || crypto.randomBytes(4).toString("hex");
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
    folderId,
  });

  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

/** Only the local copy is converted when a custom bitrate is requested. */
export function enqueueDownloadJob(
  relPath: string, localPath: string, sourceBytes?: number, quality?: DownloadQuality, preferredJobId?: string,
): string {
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  const target = String(localPath || "");
  if (!cleanPath || cleanPath.includes("\0") || cleanPath.split("/").includes("..")) throw new Error("Invalid movie path.");
  if (!target || target.includes("\0") || !path.isAbsolute(target)) throw new Error("Choose a full file path to save to.");
  assertVideoFilename(path.posix.basename(cleanPath));
  assertVideoFilename(path.basename(target));
  const previousFile = fs.lstatSync(target, { throwIfNoEntry: false });
  if (previousFile && !previousFile.isFile()) throw new Error("Choose a regular file for this download.");
  const jobId = preferredJobId || crypto.randomBytes(4).toString("hex");
  jobs.set(jobId, {
    id: jobId,
    url: cleanPath,
    // The remote name lets the sidebar find the movie's poster and title.
    filename: path.posix.basename(cleanPath),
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

export function enqueueImportCloudJobs(req: ImportCloudRequest, preferredJobIds?: string[]): string[] {
  const sourceRemote = normalizeSourceRemote(req.sourceRemote);
  if (!sourceRemote) throw new Error("Invalid source cloud remote.");
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const removeSource = Boolean(req.removeSource);
  const folderId = typeof req.folderId === "string" && req.folderId ? req.folderId : undefined;
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;
  const jobIds: string[] = [];

  for (const rawPath of rawPaths) {
    const sourcePath = String(rawPath || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!sourcePath || sourcePath.includes("\0") || sourcePath.split("/").includes("..")) continue;
    const filename = path.posix.basename(sourcePath);
    if (!filename || filename.startsWith(".")) continue;
    const jobId = preferredJobIds?.[jobIds.length] || crypto.randomBytes(4).toString("hex");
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

export function enqueueUploadFilesJobs(req: UploadFilesRequest, preferredJobIds?: string[]): string[] {
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const move = Boolean(req.move);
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
    const jobId = preferredJobIds?.[jobIds.length] || crypto.randomBytes(4).toString("hex");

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

/** Movies with a waiting or running clean. */
export function cleaningPaths(): Set<string> {
  return new Set([...jobs.values()].filter(({ kind, status }) =>
    kind === "clean" && (status === "queued" || status === "running" || status === "paused")).map(({ url }) => url));
}

export function enqueueCleanMovieJob(
  relPath: string,
  request?: CleanRequest,
  preferredJobId?: string,
): string {
  const cleanPath = String(relPath || "").trim().replace(/^\/+/, "");
  if (!cleanPath) throw new Error("Invalid movie path.");
  assertVideoFilename(path.posix.basename(cleanPath));
  if (cleaningPaths().has(cleanPath)) throw new Error("This movie is already queued for cleaning.");
  const jobId = preferredJobId || crypto.randomBytes(4).toString("hex");
  const dir = path.posix.dirname(cleanPath);
  jobs.set(jobId, {
    id: jobId,
    url: cleanPath,
    filename: path.posix.basename(cleanPath),
    dest: dir === "." ? REMOTE : `${REMOTE}${dir}/`,
    kind: "clean",
    status: "queued",
    log: "Waiting in queue...",
  });
  jobQueue.push({ kind: "clean", jobId, relPath: cleanPath, request });
  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

export function triggerJobQueue(): void {
  drainQueue();
}

function drainQueue(): void {
  while (activeWorkers < MAX_TRANSFER_WORKERS && jobQueue.length > 0) {
    const item = jobQueue.shift();
    if (!item) continue;
    const job = jobs.get(item.jobId);
    if (!job || job.status === "cancelled") continue;
    activeWorkers += 1;
    const runner = item.kind === "clean" ? runCleanJob(item)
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
          engineHost.recordDriveCounter(direction, proc, entry.stats?.bytes);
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

/** Dropped tracks are gone from the new file, so the log says which and why. */
function logTracks(name: string, tracks: KeptTracks, policy: TrackPolicyOptions): void {
  if (!tracks.dropped.length && !tracks.audioFallbackKept && !tracks.unknownOriginalKept) return;
  const dropped = tracks.dropped.map(({ type, ordinal, reason }) => `${type} ${ordinal + 1} (${reason})`).join(", ");
  diagnosticLog("app", `Tracks of ${name} (original language ${policy.originalLanguage ?? "unknown"}): kept ${tracks.audio.length} audio and ` +
    `${tracks.subtitles.length + (tracks.pgsSubtitles?.length ?? 0)} subtitle${dropped ? `; left out ${dropped}` : ""}` +
    `${tracks.audioFallbackKept ? "; kept audio outside the chosen languages because nothing else was left" : ""}` +
    `${tracks.unknownOriginalKept ? "; kept foreign audio because one of those tracks may be the original" : ""}.`);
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
  tracks: TrackPolicyOptions = {},
  onKept?: (kept: KeptTracks, durationSec?: number) => void,
  subtitles?: SubtitleSaver,
): Promise<number> {
  job.sourceBytes = "fileHandle" in input && input.fileHandle
    ? (await input.fileHandle.stat()).size : ("contentLength" in input ? input.contentLength : undefined);
  job.log = "Remuxing and uploading...";
  let outputBytes = 0;
  const consume: RemuxStreamConsumer = async (body, attemptSignal) => {
    const rcAddr = `127.0.0.1:${await findFreePort()}`;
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
    const uploadTotal = { estimate: job.sourceBytes, final: undefined as number | undefined };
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
    ffmpegBin, ffprobeBin, signal, ...tracks,
    onTracks: (kept, durationSec) => {
      logTracks(job.filename, kept, tracks);
      onKept?.(kept, durationSec);
    },
    ...(subtitles ? { captureSubtitles: (wanted) => subtitles.start(wanted) } : {}),
    onIndex: (outcome) => {
      // The reserved Cues position is a conservative bound; an overrun means it needs widening.
      if (outcome === "appended") diagnosticLog("app", "Streamed upload outgrew its reserved seek index; appended the Cues instead.");
    },
    sourceOptions: {
      waitWhilePaused: () => pausedSources.get(jobId)?.wait,
      onSample: (sample) => { if (job.status === "running") job.sourceStats = sample; },
    },
  });
  signal.throwIfAborted();
  job.sourceStats = undefined;
  return outputBytes;
}

/** Rejects unless the object is gone afterwards. */
async function deleteStagedRemoteFile(rcloneBin: string, stagedPath: string): Promise<void> {
  try {
    await execFileAsync(rcloneBin, ["deletefile", REMOTE + stagedPath, "--drive-use-trash=false"], {
      env: createRcloneEnv(), timeout: 30_000, windowsHide: true,
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== 3 && code !== 4) throw error; // 3 and 4: already gone.
  }
}

async function cleanupStagedRemoteFile(rcloneBin: string | null | undefined, stagedPath: string | undefined): Promise<void> {
  if (!stagedPath || !rcloneBin) return;
  try {
    await deleteStagedRemoteFile(rcloneBin, stagedPath);
  } catch {
    diagnosticLog("app", `Could not remove unfinished staging object: ${stagedPath}`);
  }
}

/** Opens the source on the first read, so it does not sit idle while the movie's tracks are checked. */
function openOnRead(open: () => ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      reader ??= open().getReader();
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) { await reader?.cancel(reason); },
  }, { highWaterMark: 0 });
}

/** Saves which tracks still need the user. The movie is already in place, so a problem here is only logged. */
function recordTracks(relPath: string, info: LibraryRawItem, kept: KeptTracks | undefined, originalLanguage?: string,
  found?: TransferDetection, answered?: TrackPolicyOptions["trackOverrides"]): number {
  if (!kept) return 0;
  const trackInfo = {
    title: resolveDisplay(relPath, path.posix.basename(relPath)).title,
    originalLanguage,
    durationSec: found?.streams.duration,
  };
  if (engineHost.emitEffect) {
    engineHost.emitEffect({
      type: "recordTracks",
      file: { path: relPath, size: info.Size, modTime: info.ModTime },
      info: trackInfo,
      kept,
      uncertain: found?.detection.uncertain,
      answered,
    });
    return found?.detection.uncertain?.length ?? 0;
  }
  try {
    return getTrackReviews().recordWritten({ path: relPath, size: info.Size, modTime: info.ModTime }, trackInfo, kept, found?.detection.uncertain, answered, getTrackLanguages());
  } catch (error) {
    diagnosticLog("app", `Could not save the track review of ${relPath}: ${String(error)}`);
    return 0;
  }
}

/** What is remembered about a subtitle track until it is a text file. */
function savedSubtitle(relPath: string, track: RemuxTrack, filename: string, originalLanguage?: string, durationSec?: number) {
  const { forced, sdh } = classifySubtitleTrack(track);
  const language = trackLanguage(track);
  return {
    path: relPath, title: resolveDisplay(relPath, path.posix.basename(relPath)).title, filename, ordinal: track.ordinal,
    format: isPgs(track) ? "pgs" as const : "ass" as const, ...(language ? { language } : {}),
    ...(forced ? { forced: true as const } : {}), ...(sdh ? { sdh: true as const } : {}),
    ...(durationSec ? { durationSec } : {}), ...(originalLanguage ? { originalLanguage } : {}),
  };
}

/** Saves the styled subtitles of one movie while it is cleaned. Picture subtitles stay in the movie. */
class SubtitleSaver {
  private capture?: SubtitleCapture;
  private ids?: string[];
  private workerSavedFiles?: string[];
  /** Set by keep(): a wanted track exists only in the source now, which must stay. */
  incomplete = false;

  start(tracks: RemuxTrack[]): SubtitleCapture {
    if (engineHost.workerTrackMode) {
      const mode = engineHost.workerTrackMode;
      return this.capture = new SubtitleCapture(tracks, (extension) => mode.createSubtitleFile(extension), mode.subtitleBudget());
    }
    // The store sweeps unknown files when it is created, so it has to exist first.
    const reviews = getTrackReviews();
    return this.capture = new SubtitleCapture(tracks, (extension) => reviews.createSubtitleFile(extension), reviews.subtitleBudget());
  }

  /** Why a track could not be saved, once the movie has been written. */
  problem(): string | undefined {
    return this.capture?.end(true).failed[0]?.error;
  }

  /** Hands the files over for conversion, which starts once the job has let go of the movie. Returns a note for the log. */
  keep(relPath: string, originalLanguage?: string, durationSec?: number): string {
    if (!this.capture) return "";
    const { saved, failed } = this.capture.end(true);
    this.incomplete = failed.length > 0;
    for (const { track, error } of failed) diagnosticLog("app", `Subtitle ${track.ordinal + 1} of ${relPath} was not saved: ${error}`);
    const entries = saved.map(({ track, filename }) => savedSubtitle(relPath, track, filename, originalLanguage, durationSec));
    if (engineHost.emitEffect) {
      // Set first: files that could not be handed over are left behind rather than removed.
      this.workerSavedFiles = saved.map(({ filename }) => filename);
      try {
        if (entries.length > 0) engineHost.emitEffect({ type: "addSubtitles", entries });
      } catch (error) {
        this.incomplete = true;
        diagnosticLog("app", `Could not save the subtitles of ${relPath}: ${String(error)}`);
        return " Its styled subtitles could not be saved.";
      }
    } else {
      try {
        this.ids = getTrackReviews().addSubtitles(entries);
      } catch (error) {
        this.incomplete = true;
        diagnosticLog("app", `Could not save the subtitles of ${relPath}: ${String(error)}`);
        return " Its styled subtitles could not be saved.";
      }
    }
    return (saved.length ? ` ${saved.length === 1 ? "One subtitle track is" : `${saved.length} subtitle tracks are`} converted to text next.` : "") +
      (failed.length ? ` ${failed.length === 1 ? "One styled subtitle track" : `${failed.length} styled subtitle tracks`} could not be saved.` : "");
  }

  /** The movie was not replaced after all, so it still has its subtitles. */
  undo(): void {
    if (engineHost.emitEffect) {
      if (this.workerSavedFiles?.length) {
        engineHost.emitEffect({ type: "removeSubtitleFiles", filenames: this.workerSavedFiles });
        this.workerSavedFiles = undefined;
      }
      return;
    }
    for (const id of this.ids ?? []) getTrackReviews().removeSubtitle(id);
  }

  /** Removes files that were never handed over. */
  discard(): void {
    if (this.capture && !this.ids && !this.workerSavedFiles) {
      const filenames = this.capture.end(false).saved.map(({ filename }) => filename);
      if (filenames.length === 0) return;
      if (engineHost.emitEffect) {
        engineHost.emitEffect({ type: "removeSubtitleFiles", filenames });
      } else {
        getTrackReviews().removeSubtitleFiles(filenames);
      }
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

// --- Saved subtitles -------------------------------------------------------------
// Styled subtitles follow the transfer as their own job. Picture subtitles take a minute or two each to read, so
// they are only converted when the user asks. Everything runs one at a time. Whatever cannot be converted yet stays saved: until the service is back, or for the user.

let subtitleWork: Promise<void> | undefined;
let subtitlesAdded = false;
let subtitleJobId: string | undefined;

export function convertSavedSubtitles(): void {
  if (shuttingDown) return;
  if (engineHost.emitEffect) {
    engineHost.emitEffect({ type: "convertSavedSubtitles" });
    return;
  }
  if (subtitleWork) { subtitlesAdded = true; return; }
  subtitleWork = runSavedSubtitles()
    .catch((error) => diagnosticLog("app", `Could not convert saved subtitles: ${String(error)}`))
    .finally(() => {
      subtitleWork = undefined;
      if (!subtitlesAdded) return;
      subtitlesAdded = false;
      convertSavedSubtitles();
    });
}

export function subtitleProgress(): { title: string; status: string } | undefined {
  const job = subtitleJobId === undefined ? undefined : jobs.get(subtitleJobId);
  return job && { title: resolveDisplay(job.url, job.filename).title, status: job.log };
}

async function runSavedSubtitles(): Promise<void> {
  const reviews = getTrackReviews();
  const { rclone: rcloneBin } = getResolvedBins();
  if (!rcloneBin || !reviews.subtitles.some(({ state }) => state === "waiting")) return;
  let client = await connectOcr();
  while (!shuttingDown) {
    const ready = reviews.subtitles.filter((item) => item.state === "waiting" && !pendingCleanPaths.has(item.path) && (client || !needsTrackAi(item)));
    if (!ready.length) return;
    const movie = ready.filter((item) => item.path === ready[0].path);
    if (!await convertMovieSubtitles(rcloneBin, movie, client)) client = undefined;
  }
}

const readingPictures = new Set<string>();
/** What was already read of a saved track while it downloaded, by file name. Lost on quitting: the file is then read again. */
const ocrAhead = new Map<string, OcrAhead>();

/**
 * Converts the picture subtitles of one cloud movie, because the user asked. Only their own blocks are read, and the
 * movie is not changed. Resolves with the job once it has started; each track joins the saved subtitles once it is read.
 */
export async function convertPictureSubtitles(relPath: string): Promise<string> {
  const info = engineHost.getDriveLibraryEntry(relPath);
  if (!info) throw new Error("This movie is not in cloud storage.");
  if (pendingCleanPaths.has(relPath) || ingestPaths.has(relPath)) throw new Error("Another transfer is already using this movie.");
  const saved = getTrackReviews().subtitles.filter((item) => item.path === relPath && item.format === "pgs");
  if (saved.some(({ state }) => state === "review")) throw new Error("This movie has subtitles waiting for your answer in Cleanup, Tracks.");
  if (saved.length || readingPictures.has(relPath)) throw new Error("This movie's picture subtitles are already being converted.");
  const { ffprobe: ffprobeBin } = getResolvedBins();
  if (!ffprobeBin) throw new Error("Install FFmpeg and ffprobe to convert subtitles.");
  readingPictures.add(relPath);
  let client: Awaited<ReturnType<typeof connectOcr>>;
  try {
    client = await connectOcr();
    if (!client) throw new Error("Local AI is offline, so picture subtitles cannot be read.");
    if (shuttingDown) throw new Error("Lumex is closing.");
  } catch (error) {
    readingPictures.delete(relPath);
    throw error;
  }
  const jobId = crypto.randomBytes(4).toString("hex");
  const dir = path.posix.dirname(relPath);
  const job: TransferJob = {
    id: jobId, url: relPath, filename: path.posix.basename(relPath), dest: dir === "." ? REMOTE : `${REMOTE}${dir}/`,
    kind: "subtitles", status: "running", startedAt: Date.now() / 1000, log: "Looking for picture subtitles...",
  };
  const controller = new AbortController();
  jobs.set(jobId, job);
  jobAborts.set(jobId, () => controller.abort());
  notifyJobsChanged();
  void savePictureSubtitles(relPath, info, ffprobeBin, client, job, controller.signal)
    .then((done) => {
      if (controller.signal.aborted) return;
      // The conversion shows up as its own job.
      if (done === undefined) jobs.delete(jobId);
      else Object.assign(job, { status: "done", exitCode: 0, log: done });
    })
    .catch((error) => {
      if (controller.signal.aborted) return;
      Object.assign(job, { status: "error", exitCode: 1, log: error instanceof Error ? error.message : String(error) });
    })
    .finally(() => {
      controller.abort();
      readingPictures.delete(relPath);
      jobAborts.delete(jobId);
      notifyJobsChanged();
      convertSavedSubtitles();
    });
  return jobId;
}

/** Returns what to tell the user when there was nothing to convert. Rejects when a track could not be read. */
async function savePictureSubtitles(relPath: string, item: LibraryRawItem, ffprobeBin: string,
  client: NonNullable<Awaited<ReturnType<typeof connectOcr>>>, job: TransferJob, signal: AbortSignal): Promise<string | undefined> {
  const source = scatteredTrackSource(item);
  const [streams, originalLanguage] = await Promise.all([probeTrackSource(ffprobeBin, source, signal), findOriginalLanguage(relPath)]);
  const sidecars = findSidecarSubtitles(relPath, getLibrarySnapshot().files);
  const policy = { originalLanguage, keepLanguages: getTrackLanguages() };
  const tracks = pictureTracksToConvert(streams, sidecars, policy);
  if (!tracks.length) {
    const files = sidecars.length ? ` Text files next to it: ${sidecars.map(({ title }) => title).join(", ")}.` : "";
    if (!streams.pgsSubtitles?.length) return `Nothing to convert: this movie has no picture subtitles.${files}`;
    return filterTracksForRemux(streams, policy).pgsSubtitles?.length
      ? `Nothing to convert: your languages already have text subtitles.${files}`
      : "Nothing to convert: none of the picture subtitles are in your languages.";
  }
  const read = (start: number, end: number, readSignal?: AbortSignal) => readRange(source, start, end, readSignal ?? signal);
  const index = await readMatroskaSubtitleIndex(read, item.Size, signal);
  const reviews = getTrackReviews();
  const handedOver: string[] = [];
  let failure: string | undefined;
  try {
    for (const [at, track] of tracks.entries()) {
      job.log = `Reading picture subtitles from the movie (${at + 1} of ${tracks.length})...`;
      notifyJobsChanged();
      let file: CaptureFile | undefined;
      const language = trackLanguage(track);
      // Without a language, a short sample first decides whether the track is read at all.
      const ahead = language ? new OcrAhead(client, language, streams.duration) : undefined;
      try {
        const blocks = await readMatroskaPgsBlocks(read, index, track.ordinal, MAX_SUP_BYTES, signal, {
          concurrency: SCATTERED_READS,
          onProgress: (fraction) => { job.conversion = { fraction: (at + fraction) / tracks.length, eta: null, updatedAt: Date.now() }; },
          onBlocks: (ready) => { for (const { payload, timeSec } of ready) ahead?.push(supSegments(payload, timeSec * 1000)); },
        });
        const sup = Buffer.concat(blocks.map(({ payload, timeSec }) => supSegments(payload, timeSec * 1000)));
        if (sup.length > Math.min(MAX_SUP_BYTES, reviews.subtitleBudget())) throw new Error("There is not enough space to save the subtitles.");
        signal.throwIfAborted();
        file = reviews.createSubtitleFile("sup");
        file.write(sup);
        file.close();
        if (ahead) {
          ahead.finish(sup);
          ocrAhead.set(file.filename, ahead);
        }
        handedOver.push(...reviews.addSubtitles([savedSubtitle(relPath, track, file.filename, originalLanguage, streams.duration)]));
        file = undefined;
        // Converted while the next track is read.
        convertSavedSubtitles();
      } catch (error) {
        ahead?.stop();
        if (file) ocrAhead.delete(file.filename);
        try { file?.close(); } catch { /* Removed below. */ }
        try { file?.remove(); } catch { /* Swept on the next launch. */ }
        signal.throwIfAborted();
        failure ??= error instanceof Error ? error.message : String(error);
        diagnosticLog("app", `Picture subtitle ${track.ordinal + 1} of ${relPath} could not be read: ${String(error)}`);
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    // Cancelling also stops the tracks already handed over. Quitting keeps them for the next launch.
    if (signal.aborted && !shuttingDown) {
      for (const { id, state, filename } of [...reviews.subtitles]) {
        if (state !== "waiting" || !handedOver.includes(id)) continue;
        reviews.removeSubtitle(id);
        ocrAhead.get(filename)?.stop();
        ocrAhead.delete(filename);
      }
      if (subtitleJobId !== undefined && jobs.get(subtitleJobId)?.url === relPath) await cancelJob(subtitleJobId);
    }
    throw error;
  }
  if (failure) throw new Error(failure);
  return undefined;
}

const OFFLINE_CLIENT: NonNullable<Awaited<ReturnType<typeof connectOcr>>> = {
  ocrPgs() { throw new MediaAiError("The track AI service is not reachable.", "offline"); },
  detectTextLanguage() { throw new MediaAiError("The track AI service is not reachable.", "offline"); },
};

/** False when the service went away; the remaining tracks then keep waiting. */
async function convertMovieSubtitles(rcloneBin: string, items: readonly SavedSubtitle[], client = OFFLINE_CLIENT): Promise<boolean> {
  const reviews = getTrackReviews();
  const relPath = items[0].path;
  const jobId = crypto.randomBytes(4).toString("hex");
  const dir = path.posix.dirname(relPath);
  const job: TransferJob = {
    id: jobId, url: relPath, filename: path.posix.basename(relPath), dest: dir === "." ? REMOTE : `${REMOTE}${dir}/`,
    kind: "subtitles", status: "running", startedAt: Date.now() / 1000, log: "Reading subtitles...",
  };
  const controller = new AbortController();
  const { signal } = controller;
  jobs.set(jobId, job);
  jobAborts.set(jobId, () => controller.abort());
  subtitleJobId = jobId;
  notifyJobsChanged();
  const added: string[] = [];
  let questions = 0;
  let failure: string | undefined;
  let online = true;
  /** Leaves a track to the user, with its own language as the suggestion. */
  const askUser = (item: SavedSubtitle, change: Partial<SavedSubtitle>) => reviews.updateSubtitle(item.id, {
    state: "review", decision: undefined, error: undefined,
    ...(!item.guesses.length && item.language ? { guesses: [{ lang: item.language, prob: 1 }] } : {}), ...change,
  });
  try {
    for (const [index, item] of items.entries()) {
      // Deleted, or answered, while an earlier track was read.
      if (!reviews.subtitles.includes(item) || item.state !== "waiting") continue;
      const name = `Subtitle ${item.ordinal + 1} of ${item.path}`;
      job.log = `Converting ${item.format === "pgs" ? "picture" : "styled"} subtitles to text${items.length > 1 ? ` (${index + 1} of ${items.length})` : ""}...`;
      notifyJobsChanged();
      try {
        const outcome = await convertSubtitle(item, reviews.readSubtitle(item.id), ocrAhead.get(item.filename) ?? client, signal, getTrackLanguages());
        signal.throwIfAborted();
        if (!reviews.subtitles.includes(item)) continue;
        if (outcome.action === "review") {
          askUser(item, { guesses: outcome.guesses, sampleLines: outcome.sampleLines, ...(outcome.error ? { error: outcome.error } : {}) });
          questions++;
          continue;
        }
        if (outcome.action === "upload") {
          job.log = "Uploading the subtitle file...";
          const target = await uploadSidecar(rcloneBin, jobId, item, outcome.srt, outcome.tags, signal);
          added.push(path.posix.basename(target));
          diagnosticLog("app", `${name} was saved as ${path.posix.basename(target)}.`);
        } else diagnosticLog("app", `${name} was left out: ${outcome.reason}.`);
        reviews.removeSubtitle(item.id);
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof MediaAiError && error.kind === "offline") { online = false; break; }
        failure = error instanceof Error ? error.message : String(error);
        diagnosticLog("app", `${name} could not be converted: ${failure}`);
        askUser(item, { error: failure });
      }
    }
    if (signal.aborted) {
      // Quitting resumes on the next launch. A track the user stopped waits for the user.
      if (!shuttingDown) for (const item of items) if (item.state === "waiting") askUser(item, { error: "Stopped before it was converted." });
      return online;
    }
    const review = questions ? ` ${questions === 1 ? "One subtitle track needs" : `${questions} subtitle tracks need`} your review in Settings, Tracks.` : "";
    job.status = failure || !online ? "error" : "done";
    job.exitCode = failure || !online ? 1 : 0;
    job.log = `${added.length ? `Added ${added.join(", ")}.` : failure || !online || review ? "" : "No subtitles to add."}${review}` +
      `${failure ? ` ${failure} The subtitles are kept in Settings, Tracks.` : ""}` +
      `${online ? "" : " The track AI service went offline. The remaining subtitles are saved and continue when it is back."}`;
    job.log = job.log.trim();
    return online;
  } finally {
    controller.abort();
    for (const { filename } of items) {
      ocrAhead.get(filename)?.stop();
      ocrAhead.delete(filename);
    }
    jobAborts.delete(jobId);
    subtitleJobId = undefined;
    notifyJobsChanged();
  }
}

/** Puts a text file next to the movie under a free name, and shows it in the library. */
async function uploadSidecar(rcloneBin: string, jobId: string, item: SavedSubtitle, srt: string, tags: SidecarTags, signal: AbortSignal): Promise<string> {
  const data = Buffer.from(srt, "utf8");
  const stage = path.posix.join(path.posix.dirname(item.path), `.lumex-ingest-${crypto.randomUUID()}.partial`);
  let staged = true;
  try {
    const proc = spawn(rcloneBin, ["rcat", REMOTE + stage], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: createRcloneEnv() });
    const stop = () => terminateChildProcess(proc);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        proc.once("error", reject);
        proc.once("close", resolve);
        proc.stdin!.on("error", () => {}); // The exit code says why.
        proc.stdin!.end(data);
      });
      signal.throwIfAborted();
      if (code !== 0) throw new Error("Cloud storage rejected the subtitle file.");
    } finally {
      signal.removeEventListener("abort", stop);
    }
    const info = (await verifyRemoteFile(stage)).info;
    if (!info || info.Size !== data.length || !info.ModTime) throw new Error("Could not verify the subtitle file in cloud storage.");
    // A clean that is just replacing the movie takes its name away for a moment.
    for (let wait = 0; pendingCleanPaths.has(item.path) && wait < 60; wait++) await delay(1000, undefined, { signal });
    // A rename during the upload has changed the path.
    const movie = item.path;
    if ((await verifyRemoteFile(movie)).status !== "ok") throw new Error("The movie could not be found in cloud storage.");
    const taken = new Set(getLibrarySnapshot().files.map((file) => file.Path.toLowerCase()));
    for (let attempt = 1; attempt < 100; attempt++) {
      const target = sidecarPath(movie, tags, attempt);
      if (taken.has(target.toLowerCase())) continue;
      const existing = await verifyRemoteFile(target);
      if (existing.status === "ok") continue;
      if (existing.status !== "missing") throw new Error(existing.error || "Could not check the subtitle file's name in cloud storage.");
      signal.throwIfAborted();
      publishingJobs.add(jobId);
      const published = await publishStage(rcloneBin, stage, info, target);
      staged = false;
      upsertLibraryItem(target, { size: published.Size, modTime: published.ModTime, mimeType: published.MimeType });
      return target;
    }
    throw new Error("This movie already has too many subtitle files.");
  } finally {
    publishingJobs.delete(jobId);
    if (staged) await cleanupStagedRemoteFile(rcloneBin, stage);
  }
}

async function runCleanJob(item: Extract<QueueItem, { kind: "clean" }>): Promise<void> {
  const { jobId, relPath } = item;
  const job = jobs.get(jobId);
  if (!job || job.status !== "queued") return;

  const { rclone: rcloneBin, ffprobe: ffprobeBin } = getResolvedBins();
  const ffmpegBin = findFfmpeg();
  const controller = new AbortController();
  const { signal } = controller;
  jobAborts.set(jobId, () => controller.abort());

  let input: Parameters<typeof remuxToStream>[0] | undefined;
  let stagedPath: string | undefined;
  const subtitles = new SubtitleSaver();
  let durationSec: number | undefined;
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

    const language = findOriginalLanguage(relPath);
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
    const file: CloudFile = { path: relPath, size: originalInfo.Size, modTime: originalInfo.ModTime };
    if (item.request && (item.request.file.size !== file.size || item.request.file.modTime !== file.modTime)) {
      throw new Error("This movie changed after its tracks were checked. Scan it again.");
    }
    if (target !== relPath) {
      const existingTarget = await verifyRemoteFile(target);
      if (existingTarget.status === "ok") throw new Error(`"${finalName}" already exists in cloud storage.`);
      if (existingTarget.status !== "missing") throw new Error(existingTarget.error || "Could not check destination in cloud storage.");
    }

    if (item.request?.needsOcr && !await connectOcr(signal)) {
      throw new Error("Local Track AI is offline, so the language of this movie's styled subtitles cannot be found. Nothing was changed.");
    }

    // Languages that a scan already found, or that the user chose, are not looked up again.
    let review = false;
    let known: { originalLanguage?: string; overrides?: TrackPolicyOptions["trackOverrides"] } | undefined;
    let dismissed = false;
    if (engineHost.workerTrackMode) {
      const lookup = engineHost.workerTrackMode.lookupFile(file);
      review = lookup.hasReview;
      known = lookup.known;
      dismissed = lookup.dismissed;
    } else {
      const reviews = getTrackReviews();
      const reviewItem = reviews.reviewFor(file);
      review = Boolean(reviewItem);
      known = reviewItem ?? reviews.ready.find((entry) => entry.path === file.path && entry.size === file.size && entry.modTime === file.modTime);
      dismissed = reviews.isDismissed(file);
    }
    let tracks: TrackPolicyOptions = {
      keepLanguages: getTrackLanguages(),
      ...(item.request?.tracks ?? { originalLanguage: await language ?? known?.originalLanguage, trackOverrides: known?.overrides }),
    };
    let found: TransferDetection | undefined;
    if (!item.request && !known && !dismissed) {
      found = await detectBeforeTransfer({
        source: cloudTrackSource(relPath, originalInfo.Size), ffmpegBin, ffprobeBin, originalLanguage: tracks.originalLanguage, signal,
        onStart: () => { job.log = "Checking track languages..."; },
      });
      tracks = { ...tracks, trackOverrides: found?.detection.overrides };
    }
    let kept: KeptTracks | undefined;
    signal.throwIfAborted();
    job.log = "Connecting to cloud stream...";
    input = {
      filename: path.posix.basename(relPath),
      body: await openMovieBody(relPath, originalInfo.Size, signal),
      contentLength: originalInfo.Size,
    };

    const swapId = crypto.randomUUID();
    const stage = `${prefix}.lumex-clean-${swapId}.stage.mkv`;
    stagedPath = stage;
    const outputBytes = await streamRemuxToStage(jobId, job, rcloneBin, ffmpegBin, ffprobeBin, input, stage, signal, tracks,
      (result, duration) => { kept = result; durationSec = duration; }, subtitles);
    // The original still has them, so a trim stops here rather than lose any.
    const unsaved = item.request && subtitles.problem();
    if (unsaved) throw new Error(`Could not save this movie's styled subtitles: ${unsaved} Nothing was changed.`);

    job.log = "Verifying clean copy in cloud storage...";
    const staged = (await verifyRemoteFile(stage)).info;
    if (!staged?.Size || staged.Size !== outputBytes || !staged.ModTime) {
      throw new Error("Could not verify the cleaned movie in cloud storage.");
    }
    signal.throwIfAborted();

    engineHost.markStreamDirty(stage);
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
      meta: { ...verifiedMeta, probedAt: Date.now(), sanitized: { version: 1, mode: "remux", cleanedAt: utcNowIso() } },
    };
    // Saved first: after the swap, these files are the only copy, even if Lumex stops halfway.
    const subtitleNote = subtitles.keep(target, tracks.originalLanguage, durationSec);
    if (item.request && subtitles.incomplete) throw new Error("Could not save this movie's styled subtitles. Nothing was changed.");
    const journal = writeCleanJournal(swap);
    pendingCleanPaths.add(relPath);
    pendingCleanPaths.add(target);
    stagedPath = undefined; // The recovery record now owns the staged file.
    let published: boolean;
    try {
      published = await recoverCleanSwap(journal, swap, rcloneBin, true);
    } catch {
      published = await recoverCleanSwap(journal, swap, rcloneBin, false);
    }
    pendingCleanPaths.delete(relPath);
    pendingCleanPaths.delete(target);
    if (!published) {
      subtitles.undo();
      throw new Error("Could not publish the cleaned movie. The original was preserved.");
    }
    const written = engineHost.getDriveLibraryEntry(target) ?? staged;
    if (kept) {
      const newCloudFile = { path: target, size: written.Size, modTime: written.ModTime };
      if (engineHost.emitEffect) {
        engineHost.emitEffect({ type: "replaceTracks", oldFile: file, newFile: newCloudFile, kept, fromReview: Boolean(item.request) });
      } else {
        getTrackReviews().replaced(file, newCloudFile, kept, Boolean(item.request));
      }
      if (item.request || (!review && !dismissed)) {
        recordTracks(target, written, kept, tracks.originalLanguage, found, item.request?.tracks.trackOverrides);
      }
    }

    job.filename = finalName;
    job.status = "done";
    job.exitCode = 0;
    job.log = "Cleaned movie ready in cloud storage." + subtitleNote;
    showDesktopNotification("Movie Cleaned", `${finalName} is now cleaned and ready for TV/DLNA.`);
  } catch (error) {
    if (!signal.aborted) {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      showDesktopNotification("Clean Failed", job.log);
    }
  } finally {
    controller.abort();
    subtitles.discard();
    if (input && "body" in input && !input.body.locked) void input.body.cancel().catch(() => {});
    // The original is untouched until the swap; a failed or cancelled run only removes its own staging.
    await cleanupStagedRemoteFile(rcloneBin, stagedPath);
    publishingJobs.delete(jobId);
    for (const owned of ownedPaths) ingestPaths.delete(owned);
    jobAborts.delete(jobId);
    jobProcs.delete(jobId);
    jobRcAddrs.delete(jobId);
    jobRcAuths.delete(jobId);
    convertSavedSubtitles();
  }
}

async function saveConvertedMovie(
  item: Extract<QueueItem, { kind: "download" }>, job: TransferJob, quality: DownloadQuality, signal: AbortSignal,
): Promise<void> {
  const { relPath, localPath } = item;
  const { ffprobe: ffprobeBin } = getResolvedBins();
  const ffmpegBin = findFfmpeg();
  if (!ffmpegBin || !ffprobeBin) throw new Error("Custom downloads require FFmpeg and ffprobe.");
  if (readConversionMode() === "cpu") {
    throw new Error("Video conversion is set to CPU only, and converting a download needs the graphics hardware. Change the setting or try Original file.");
  }
  const contentLength = job.sourceBytes;
  if (!contentLength) throw new Error("Unknown movie size. Refresh the library or download the original file.");
  const stage = path.join(path.dirname(localPath), `.lumex-${crypto.randomUUID()}.partial.mkv`);
  const tracks: TrackPolicyOptions = { originalLanguage: await findOriginalLanguage(relPath), keepLanguages: getTrackLanguages() };
  signal.throwIfAborted();
  const body = await openMovieBody(relPath, contentLength, signal);
  try {
    job.log = "Converting and downloading…";
    await remuxToStaging({ filename: job.filename, body, contentLength }, stage, {
      ffmpegBin, ffprobeBin, quality, signal, ...tracks,
      onTracks: (kept) => logTracks(job.filename, kept, tracks),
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
      const rcAddr = `127.0.0.1:${await findFreePort()}`;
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

async function runIngestJob(item: Exclude<QueueItem, { kind: "clean" | "download" }>): Promise<void> {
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
  const subtitles = new SubtitleSaver();
  let durationSec: number | undefined;
  try {
    if (!rcloneBin) throw new Error("rclone was not found. Install rclone and configure movies-crypt:.");
    if (!ffmpegBin || !ffprobeBin) throw new Error("Install FFmpeg and ffprobe to clean movies.");

    job.status = "running";
    job.startedAt = Date.now() / 1000;
    job.log = item.kind === "copyurl"
      ? "Connecting..."
      : (item.kind === "import-cloud" ? `Checking ${item.sourceRemote}...` : "Checking local file...");
    notifyJobsChanged();

    let trackSource: TrackSource;
    /** For a direct download: closes the waiting connection, and opens a new one. */
    let pauseSource: (() => Promise<void>) | undefined;
    let resumeOpenSource: (() => Promise<ReadableStream<Uint8Array>>) | undefined;
    if (item.kind === "copyurl") {
      const opened = await openUrlForRamPipe(item.url, item.filename, item.cookie, signal);
      signal.throwIfAborted();
      if (!opened) throw new Error("Download blocked. Use a direct video link with a verified filename and Content-Length.");
      const body = prioritizePlayback(opened.body, signal);
      const reopen = async (retrySignal: AbortSignal) => {
        const reopened = await openUrlForRamPipe(item.url, item.filename, item.cookie, retrySignal);
        if (!reopened) throw new Error("The download server stopped answering.");
        if (reopened.filename !== opened.filename || reopened.contentLength !== opened.contentLength) {
          void reopened.body.cancel().catch(() => {});
          throw new Error("The video download changed before it could be opened again.");
        }
        return prioritizePlayback(reopened.body, retrySignal);
      };
      input = { ...opened, body };
      trackSource = urlTrackSource(item.url, item.cookie, opened.filename, opened.contentLength);
      pauseSource = () => body.cancel();
      resumeOpenSource = async () => {
        // The check must not cost the download, so a server that hesitates is asked again.
        for (const waitMs of [500, 2000, 5000]) {
          try {
            return await reopen(signal);
          } catch {
            await delay(waitMs, undefined, { signal });
          }
        }
        return reopen(signal);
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
        body: openOnRead(() => openCloudBody(signal)),
        contentLength: sourceInfo.Size,
      };
      trackSource = remoteTrackSource(rcloneBin, `${item.sourceRemote}${item.sourcePath}`, item.filename, sourceInfo.Size);
    } else {
      fileHandle = await fs.promises.open(item.localPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      localStat = await fileHandle.stat();
      if (!localStat.isFile()) throw new Error("Selected path is not a file.");
      input = { filename: item.filename, localPath: item.localPath, fileHandle };
      trackSource = localTrackSource(item.localPath, item.filename, localStat.size, fileHandle);
    }

    assertVideoFilename(input.filename);
    const finalName = path.parse(input.filename).name + ".mkv";
    const prefix = dest ? dest + "/" : "";
    const target = prefix + finalName;
    job.filename = finalName;
    notifyJobsChanged();
    const language = findOriginalLanguage(target);
    await cleanRecovery;
    signal.throwIfAborted();
    if (pendingCleanPaths.has(target) || ingestPaths.has(target)) throw new Error("Another upload is already using this movie name.");
    ingestPaths.add(target);
    ownedPath = target;
    const existing = await verifyRemoteFile(target);
    if (existing.status === "ok") throw new Error("A movie with this name already exists in cloud storage.");
    if (existing.status !== "missing") throw new Error(existing.error || "Could not check the upload destination.");

    // A track that stays unknown is uploaded as it is, and the user is asked about it afterwards.
    const originalLanguage = await language;
    let sourcePaused = false;
    const found = await detectBeforeTransfer({
      source: trackSource, ffmpegBin, ffprobeBin, originalLanguage, signal,
      async onStart() {
        job.log = "Checking track languages...";
        // The server has just answered range requests, so it can be asked again.
        sourcePaused = Boolean(pauseSource);
        await pauseSource?.();
      },
    });
    if (sourcePaused && "body" in input) input = { ...input, body: await resumeOpenSource!() };

    job.log = "Remuxing and uploading to cloud storage...";
    const stage = `${prefix}.lumex-ingest-${crypto.randomUUID()}.partial`;
    const tracks: TrackPolicyOptions = { originalLanguage, keepLanguages: getTrackLanguages(), trackOverrides: found?.detection.overrides };
    let kept: KeptTracks | undefined;
    signal.throwIfAborted();
    stagedPath = stage;
    const outputBytes = await streamRemuxToStage(jobId, job, rcloneBin, ffmpegBin, ffprobeBin, input, stage, signal, tracks,
      (result, duration) => { kept = result; durationSec = duration; }, subtitles);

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

    const sanitizedMeta: MediaMeta = { sanitized: { version: 1, mode: "remux", cleanedAt: utcNowIso() } };
    if (engineHost.emitEffect) {
      engineHost.emitEffect({
        type: "upsertLibraryItem",
        relPath: target,
        item: { size: published.Size, modTime: published.ModTime, mimeType: published.MimeType },
        meta: sanitizedMeta,
        scheduleProbe: true,
        ...(item.folderId ? { folderId: item.folderId } : {}),
      });
    } else {
      const file = upsertLibraryItem(target, { size: published.Size, modTime: published.ModTime, mimeType: published.MimeType });
      const cacheKey = `${file.Path}|${file.Size}|${file.ModTime}`;
      setMetaEntry(cacheKey, sanitizedMeta);
      // Analyze the new upload even when background Drive probes are suppressed.
      scheduleProbe(cacheKey, target, { force: true });
      if (item.folderId) {
        try { setFolderMembership(item.folderId, target, true); }
        catch (error) { diagnosticLog("app", `Uploaded ${target}, but could not add it to the chosen folder: ${String(error)}`); }
      }
      engineHost.onMovieAdded(target);
    }
    engineHost.markStreamDirty(target);
    const questions = recordTracks(target, published, kept, originalLanguage, found);

    // Before any source is deleted: it is the only other copy of these subtitles.
    let subtitleNote = subtitles.keep(target, originalLanguage, durationSec);
    const removesSource = item.kind === "upload" ? item.move : item.kind === "import-cloud" && item.removeSource;
    if (removesSource && subtitles.incomplete) {
      subtitleNote += " The original file was kept.";
    } else if (item.kind === "upload" && item.move) {
      const { localPath } = item;
      if (localStat && isSameLocalFile(localPath, localStat)) {
        try { fs.unlinkSync(localPath); } catch { /* The published movie remains available. */ }
      }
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
    job.log = "Movie ready in cloud storage." +
      (questions ? ` ${questions === 1 ? "One track needs" : `${questions} tracks need`} your review in Settings, Tracks.` : "") + subtitleNote;
    showDesktopNotification("Transfer Complete", `${finalName} is now ready in ${REMOTE}`);
  } catch (error) {
    if (!signal.aborted) {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      showDesktopNotification("Transfer Failed", job.log);
    }
  } finally {
    controller.abort();
    subtitles.discard();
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
    convertSavedSubtitles();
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
  const job = jobs.get(cleanId);
  if (job && job.status !== "running" && job.status !== "queued" && job.status !== "paused") {
    jobs.delete(cleanId);
    notifyJobsChanged();
  }
  return { ok: true };
}

export function stopAllJobs(): void {
  shuttingDown = true;
  jobQueue.length = 0;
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

export function getOwnRclonePids(): Set<number> {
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

export async function getEngineSnapshot(version: string, draining = false): Promise<JobWorkerSnapshot> {
  return {
    jobs: await getLocalJobs(),
    activeCount: getActiveJobCount(),
    hasActiveJobs: hasActiveJobs(),
    hasRunningTransfers: hasRunningTransfers(),
    cleaningPaths: [...cleaningPaths()],
    ownRclonePids: [...getOwnRclonePids()],
    version,
    pid: process.pid,
    draining,
  };
}

export function scanExternalTransfers(force = false, extraOwnPids?: Iterable<number>): Promise<Record<string, TransferJob>> {
  return scanExternalRcloneTransfers(() => {
    const pids = getOwnRclonePids();
    if (extraOwnPids) {
      for (const pid of extraOwnPids) pids.add(pid);
    }
    return pids;
  }, force);
}

export function stopExternalTransfer(pid: number, extraOwnPids?: Iterable<number>): Promise<{ ok: boolean; status?: string; error?: string }> {
  return stopExternalRcloneTransfer(() => {
    const pids = getOwnRclonePids();
    if (extraOwnPids) {
      for (const pid of extraOwnPids) pids.add(pid);
    }
    return pids;
  }, pid);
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
        return [jid, { ...copy, status: job.status, canPause: jobProcs.has(jid) }] as const;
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

export async function getMergedJobs(): Promise<Record<string, TransferJob>> {
  const [extJobs, merged] = await Promise.all([scanExternalTransfers(false), getLocalJobs()]);
  for (const [jid, extJob] of Object.entries(extJobs)) {
    merged[jid] = extJob;
  }
  return merged;
}
