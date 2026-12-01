import { HEADER_BYTES, assertVideoHeader } from "./media-safety";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Notification } from "electron";
import type { CopyUrlRequest, MediaMeta, TransferJob, UploadFilesRequest } from "../shared/types";
import { createRcloneEnv, findFreePort, getResolvedBins, REMOTE, utcNowIso } from "./config";
import { fetchRcStats, getStreamPid, markStreamDirty, verifyRemoteFile } from "./rclone";
import { isVideoItem, setMetaEntry, upsertLibraryItem } from "./store";
import { probeUploadSource, scheduleProbe } from "./media";
import { resolveIconPath } from "./tray";
import { openUrlForRamPipe, pumpStreamWithRamBuffer } from "./url-pipe";
import { setTransferProcessPaused } from "./transfer-process";
import { recordDriveCounter } from "./drive-activity";

const execFileAsync = promisify(execFile);

const TRANSFER_SUBCMDS = new Set(["copyurl", "rcat", "copy", "copyto", "move", "sync"]);
const RCLONE_BOOL_FLAGS = new Set([
  "-a",
  "--auto-filename",
  "-P",
  "--progress",
  "-v",
  "-vv",
  "-q",
  "--rc",
  "--rc-no-auth",
  "--read-only",
  "--no-clobber",
  "--no-traverse",
  "--dry-run",
  "-n",
  "--create-empty-src-dirs",
  "--fast-list",
  "--ignore-existing",
  "--update",
  "-u",
  "--checksum",
  "-c",
  "--size-only",
  "--delete-empty-src-dirs",
]);

type QueueItem =
  | {
      kind: "copyurl";
      jobId: string;
      url: string;
      filename: string;
      dest: string;
      cookie: string;
    }
  | {
      kind: "upload";
      jobId: string;
      localPath: string;
      filename: string;
      dest: string;
      move: boolean;
    };

interface ExternalRawJob extends TransferJob {
  rcAddr?: string | null;
}

const jobs = new Map<string, TransferJob>();
const jobProcs = new Map<string, ChildProcess>();
const jobAborts = new Map<string, () => void>();
const jobRcAddrs = new Map<string, string>();
const jobRcAuths = new Map<string, string>();
const changingPause = new Set<string>();

function createEphemeralRcAuth(): { rcUser: string; rcPass: string; rcAuthHeader: string } {
  const rcUser = "gwatch";
  const rcPass = crypto.randomBytes(24).toString("hex");
  const rcAuthHeader = `Basic ${Buffer.from(`${rcUser}:${rcPass}`).toString("base64")}`;
  return { rcUser, rcPass, rcAuthHeader };
}

function isSameLocalFile(localPath: string, expectedStat: fs.Stats): boolean {
  try {
    const current = fs.statSync(localPath);
    if (!current.isFile()) return false;
    if (process.platform !== "win32") {
      return current.dev === expectedStat.dev && current.ino === expectedStat.ino;
    }
    return current.size === expectedStat.size && current.mtimeMs === expectedStat.mtimeMs;
  } catch {
    return false;
  }
}

function createFileHandleStream(
  fileHandle: fs.promises.FileHandle,
  prefix: Buffer,
  totalSize: number,
): { stream: ReadableStream<Uint8Array>; waitIdle: () => Promise<void> } {
  let sentPrefix = false;
  let offset = prefix.byteLength;
  let inflight: Promise<void> = Promise.resolve();
  const CHUNK_SIZE = 1024 * 1024;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentPrefix) {
        sentPrefix = true;
        if (prefix.byteLength > 0) {
          controller.enqueue(prefix);
          if (offset >= totalSize) {
            controller.close();
          }
          return;
        }
      }
      if (offset >= totalSize) {
        controller.close();
        return;
      }
      const remaining = totalSize - offset;
      const toRead = Math.min(CHUNK_SIZE, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const readPos = offset;
      const p = fileHandle
        .read(buf, 0, toRead, readPos)
        .then(({ bytesRead }) => {
          if (bytesRead === 0) {
            controller.close();
            return;
          }
          offset += bytesRead;
          controller.enqueue(buf.subarray(0, bytesRead));
          if (offset >= totalSize) {
            controller.close();
          }
        })
        .catch((err) => {
          controller.error(err);
        });
      inflight = p.catch(() => {});
      return p;
    },
  });

  return {
    stream,
    waitIdle: () => inflight,
  };
}
const pausedSources = new Map<string, { wait: Promise<void>; resume: () => void }>();
const jobQueue: QueueItem[] = [];
let activeWorkers = 0;
let jobsChangeListener: ((activeCount: number) => void) | null = null;

function getMaxConcurrentTransfers(): number {
  return Number.POSITIVE_INFINITY;
}

const extProcCache = new Map<number, { cmdline: string; startedAt: number | null }>();
let extScanTs = 0;
let extScanJobs: Record<string, ExternalRawJob> = {};
let extScanInflight: Promise<Record<string, TransferJob>> | null = null;

export function setJobsChangeListener(listener: ((activeCount: number) => void) | null): void {
  jobsChangeListener = listener;
  if (listener) {
    listener(getActiveJobCount());
  }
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

export function hasActiveJobs(): boolean {
  for (const proc of jobProcs.values()) {
    if (proc.exitCode === null && !proc.killed) {
      return true;
    }
  }
  return getActiveJobCount() > 0;
}

function notifyJobsChanged(): void {
  if (jobsChangeListener) {
    try {
      jobsChangeListener(getActiveJobCount());
    } catch {
      // Ignore listener errors
    }
  }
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
        execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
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
  });

  notifyJobsChanged();
  void drainQueue();
  return jobId;
}

export function enqueueUploadFilesJobs(req: UploadFilesRequest): string[] {
  const rawPaths = Array.isArray(req.paths) ? req.paths : [];
  const dest = cleanSubdir(req.dest);
  const move = Boolean(req.move);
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
    });
    jobIds.push(jobId);
  }

  if (jobIds.length > 0) {
    notifyJobsChanged();
    void drainQueue();
  }
  return jobIds;
}

async function runQueueItem(item: QueueItem): Promise<void> {
  if (item.kind === "copyurl") {
    await runCopyUrlJob(item);
  } else {
    await runUploadJob(item);
  }
}

export function triggerJobQueue(): void {
  drainQueue();
}

function drainQueue(): void {
  const limit = getMaxConcurrentTransfers();
  while (activeWorkers < limit && jobQueue.length > 0) {
    const item = jobQueue.shift();
    if (!item) continue;
    const job = jobs.get(item.jobId);
    if (!job || job.status === "cancelled") {
      continue;
    }
    activeWorkers += 1;
    void runQueueItem(item).finally(() => {
      activeWorkers -= 1;
      notifyJobsChanged();
      drainQueue();
    });
  }
}

function attachRcloneOutput(
  proc: ChildProcess,
  jobId: string,
  onCopiedName: (name: string) => void,
): void {
  let block: string[] = [];
  let stdoutBuf = "";
  let stderrBuf = "";

  const appendLogLine = (rawLine: string) => {
    const line = rawLine.trimEnd();
    if (!line) return;

    const copiedMatch = /INFO\s+:\s+(.+?):\s+(?:Copied|Moved)\b/.exec(line);
    if (copiedMatch && copiedMatch[1]) {
      const candidate = copiedMatch[1].trim();
      if (candidate) {
        onCopiedName(candidate);
      }
    }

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
          recordDriveCounter("upload", proc, entry.stats?.bytes);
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

async function runCopyUrlJob(item: Extract<QueueItem, { kind: "copyurl" }>): Promise<void> {
  const { jobId, url, filename, dest, cookie } = item;
  const rcloneBin = getResolvedBins().rclone;
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;

  const job = jobs.get(jobId);
  if (!job || job.status === "cancelled") return;

  if (!rcloneBin) {
    job.status = "error";
    job.log = "rclone was not found. Install rclone and configure movies-crypt:.";
    showDesktopNotification("Transfer Failed", "rclone was not found.");
    return;
  }

  let rcPort: number;
  try {
    rcPort = await findFreePort(0);
  } catch (err) {
    if (jobs.get(jobId)?.status === "cancelled") return;
    job.status = "error";
    job.log = err instanceof Error ? err.message : String(err);
    return;
  }
  const rcAddr = `127.0.0.1:${rcPort}`;

  if (job.status !== "queued") return;
  job.status = "running";
  job.startedAt = Date.now() / 1000;
  job.dest = baseRemote;
  job.log = "Connecting...";
  notifyJobsChanged();

  const abortController = new AbortController();
  jobAborts.set(jobId, () => abortController.abort());

  let copiedName = filename;
  let knownSize = 0;
  try {
    // Try full-duplex RAM pipe (Node HTTP -> 256 MiB RAM buffer -> rclone rcat) first
    // so download and Drive chunk upload overlap simultaneously instead of alternating.
    const opened = await openUrlForRamPipe(url, filename, cookie, abortController.signal);

    const afterOpenJob = jobs.get(jobId);
    if (!afterOpenJob || afterOpenJob.status === "cancelled") {
      if (opened) {
        void opened.body.cancel().catch(() => {});
      }
      return;
    }

    let exitCode: number;

    if (opened) {
      copiedName = opened.filename;
      knownSize = opened.contentLength;
      if (!afterOpenJob.filename) {
        afterOpenJob.filename = opened.filename;
      }

      const { rcUser, rcPass, rcAuthHeader } = createEphemeralRcAuth();
      const rcatArgs = [
        "rcat",
        `${baseRemote}${opened.filename}`,
        "--size",
        String(opened.contentLength),
        "--drive-chunk-size",
        "128M",
        "--use-json-log",
        "--stats",
        "2s",
        "--rc",
        "--rc-addr",
        rcAddr,
        "-v",
      ];

      const proc = spawn(rcloneBin, rcatArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: createRcloneEnv({
          RCLONE_RC_USER: rcUser,
          RCLONE_RC_PASS: rcPass,
        }),
      });

      const liveJob = jobs.get(jobId);
      if (!liveJob || liveJob.status === "cancelled") {
        void opened.body.cancel().catch(() => {});
        terminateChildProcess(proc);
        return;
      }

      jobProcs.set(jobId, proc);
      jobRcAddrs.set(jobId, rcAddr);
      jobRcAuths.set(jobId, rcAuthHeader);

      attachRcloneOutput(proc, jobId, (name) => {
        copiedName = name;
      });

      const exitPromise = new Promise<number>((resolve, reject) => {
        proc.once("error", (err) => {
          abortController.abort();
          resumeSource(jobId);
          reject(err);
        });
        proc.once("close", (code) => {
          if (code !== 0) {
            abortController.abort();
          }
          resumeSource(jobId);
          resolve(code ?? 1);
        });
      });
      void exitPromise.catch(() => {});

      let pumpError: Error | null = null;
      try {
        await pumpStreamWithRamBuffer(opened.body, proc.stdin, opened.contentLength, {
          signal: abortController.signal,
          waitWhilePaused: () => pausedSources.get(jobId)?.wait,
          onSample: (stats) => {
            if (liveJob.status === "running") liveJob.sourceStats = stats;
          },
        });
      } catch (err) {
        pumpError = err instanceof Error ? err : new Error(String(err));
        terminateChildProcess(proc);
      }

      exitCode = await exitPromise.catch((err) => {
        if (!pumpError) {
          throw err;
        }
        return 1;
      });

      const postJob = jobs.get(jobId);
      if (pumpError && postJob && postJob.status !== "cancelled" && exitCode !== 0) {
        postJob.log = pumpError.message;
      }
      if (pumpError && exitCode === 0) {
        throw pumpError;
      }
    } else {
      throw new Error("Download blocked: could not verify the video response, filename and size. Use a direct video link with Content-Length.");
    }

    const currentJob = jobs.get(jobId);
    if (currentJob && currentJob.status !== "cancelled") {
      currentJob.status = exitCode === 0 ? "done" : "error";
      currentJob.exitCode = exitCode;
      const finalName = (copiedName || currentJob.filename || "").trim();
      if (finalName && !currentJob.filename) {
        currentJob.filename = finalName;
      }
      const st = currentJob.stats;
      const finalSize = Math.floor(Number(st?.totalBytes || st?.bytes || knownSize || 0));

      if (exitCode === 0) {
        if (finalName) {
          const cleanName = finalName.replace(/^\/+/, "");
          const relPath = dest ? `${dest}/${cleanName}` : cleanName;
          await recordTransferCompletion(relPath, finalSize);
        }
        showDesktopNotification(
          "Transfer Complete",
          `${finalName || "Movie"} is now ready in ${REMOTE}`,
        );
      } else {
        showDesktopNotification(
          "Transfer Failed",
          `${finalName || _shortUrlLabel(url)} failed (exit ${exitCode}).`,
        );
      }
    }
  } catch (err) {
    const currentJob = jobs.get(jobId);
    if (currentJob && currentJob.status !== "cancelled") {
      currentJob.status = "error";
      currentJob.log = err instanceof Error ? err.message : String(err);
      showDesktopNotification(
        "Transfer Failed",
        `${filename || _shortUrlLabel(url)}: ${currentJob.log}`,
      );
    }
  } finally {
    jobAborts.delete(jobId);
    jobProcs.delete(jobId);
    jobRcAddrs.delete(jobId);
    jobRcAuths.delete(jobId);
  }
}

async function recordTransferCompletion(
  relPath: string,
  finalSize: number,
  source?: { stat: fs.Stats; meta: MediaMeta },
): Promise<void> {
  // The sync index uses rclone's modification time, which copy/move preserve.
  const remote = isVideoItem(relPath, finalSize, "")
    ? (await verifyRemoteFile(relPath)).info
    : null;
  const file = upsertLibraryItem(relPath, {
    size: remote?.Size ?? (finalSize > 0 ? finalSize : null),
    modTime: remote?.ModTime || utcNowIso(),
    mimeType: remote?.MimeType,
  });
  markStreamDirty(relPath);
  if (!isVideoItem(file.Path, file.Size, file.MimeType)) return;

  const cacheKey = `${file.Path}|${file.Size}|${file.ModTime}`;
  if (source && remote && remote.Size === source.stat.size &&
      Math.abs(Date.parse(remote.ModTime) - source.stat.mtimeMs) < 1) {
    setMetaEntry(cacheKey, source.meta);
  } else if (remote?.ModTime) {
    scheduleProbe(cacheKey, file.Path);
  }
}

async function runUploadJob(item: Extract<QueueItem, { kind: "upload" }>): Promise<void> {
  const { jobId, localPath, filename, dest, move } = item;
  const rcloneBin = getResolvedBins().rclone;
  const baseRemote = dest ? `${REMOTE}${dest}/` : REMOTE;

  const job = jobs.get(jobId);
  if (!job || job.status === "cancelled") return;

  if (!rcloneBin) {
    job.status = "error";
    job.log = "rclone was not found. Install rclone and configure movies-crypt:.";
    showDesktopNotification("Upload Failed", "rclone was not found.");
    return;
  }

  let fileHandle: fs.promises.FileHandle;
  try {
    fileHandle = await fs.promises.open(localPath, "r");
  } catch {
    job.status = "error";
    job.log = `File not found: ${localPath}`;
    showDesktopNotification("Upload Failed", `File not found: ${filename}`);
    return;
  }

  let fileClosed = false;
  let waitStreamIdle: () => Promise<void> = () => Promise.resolve();
  const closeFileHandle = async () => {
    if (fileClosed) return;
    fileClosed = true;
    await waitStreamIdle().catch(() => {});
    await fileHandle.close().catch(() => {});
  };

  try {
    const localStat = await fileHandle.stat();
    if (!localStat.isFile()) {
      job.status = "error";
      job.log = "Selected path is not a file.";
      return;
    }

    const headerTarget = Math.min(HEADER_BYTES, localStat.size);
    const headerBuf = Buffer.alloc(headerTarget);
    let headerRead = 0;
    while (headerRead < headerTarget) {
      const { bytesRead } = await fileHandle.read(
        headerBuf,
        headerRead,
        headerTarget - headerRead,
        headerRead,
      );
      if (bytesRead === 0) break;
      headerRead += bytesRead;
    }
    const validatedPrefix = headerBuf.subarray(0, headerRead);

    try {
      assertVideoHeader(validatedPrefix, filename);
    } catch (error) {
      job.status = "error";
      job.log = error instanceof Error ? error.message : String(error);
      showDesktopNotification("Upload Failed", job.log);
      return;
    }

    const localMeta =
      isVideoItem(filename, localStat.size, "") && isSameLocalFile(localPath, localStat)
        ? await probeUploadSource(localPath)
        : null;
    const verifiedLocalMeta =
      localMeta && isSameLocalFile(localPath, localStat) ? localMeta : null;
    if (job.status !== "queued") return;

    let rcPort: number;
    try {
      rcPort = await findFreePort(0);
    } catch (err) {
      if (jobs.get(jobId)?.status === "cancelled") return;
      job.status = "error";
      job.log = err instanceof Error ? err.message : String(err);
      return;
    }
    const rcAddr = `127.0.0.1:${rcPort}`;

    if (job.status !== "queued") return;
    const { rcUser, rcPass, rcAuthHeader } = createEphemeralRcAuth();
    const args = [
      "rcat",
      `${baseRemote}${filename}`,
      "--size",
      String(localStat.size),
      "--drive-chunk-size",
      "128M",
      "--buffer-size",
      "256M",
      "--use-json-log",
      "--stats",
      "2s",
      "--rc",
      "--rc-addr",
      rcAddr,
      "-v",
    ];

    job.status = "running";
    job.startedAt = Date.now() / 1000;
    job.dest = baseRemote;
    job.log = move ? "Encrypting & moving to Drive..." : "Encrypting & uploading to Drive...";
    notifyJobsChanged();

    const abortController = new AbortController();
    jobAborts.set(jobId, () => abortController.abort());

    let copiedName = filename;
    const proc = spawn(rcloneBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: createRcloneEnv({
        RCLONE_RC_USER: rcUser,
        RCLONE_RC_PASS: rcPass,
      }),
    });

    const liveJob = jobs.get(jobId);
    if (!liveJob || liveJob.status === "cancelled") {
      terminateChildProcess(proc);
      return;
    }

    jobProcs.set(jobId, proc);
    jobRcAddrs.set(jobId, rcAddr);
    jobRcAuths.set(jobId, rcAuthHeader);

    attachRcloneOutput(proc, jobId, (name) => {
      copiedName = name;
    });

    const exitPromise = new Promise<number>((resolve, reject) => {
      proc.once("error", (err) => {
        abortController.abort();
        resumeSource(jobId);
        reject(err);
      });
      proc.once("close", (code) => {
        if (code !== 0) {
          abortController.abort();
        }
        resumeSource(jobId);
        resolve(code ?? 1);
      });
    });
    void exitPromise.catch(() => {});

    const { stream: fileStream, waitIdle } = createFileHandleStream(
      fileHandle,
      validatedPrefix,
      localStat.size,
    );
    waitStreamIdle = waitIdle;

    let pumpError: Error | null = null;
    try {
      await pumpStreamWithRamBuffer(fileStream, proc.stdin, localStat.size, {
        maxBufferBytes: 16 * 1024 * 1024,
        signal: abortController.signal,
        waitWhilePaused: () => pausedSources.get(jobId)?.wait,
      });
    } catch (err) {
      pumpError = err instanceof Error ? err : new Error(String(err));
      terminateChildProcess(proc);
    }

    const exitCode = await exitPromise.catch((err) => {
      if (!pumpError) {
        throw err;
      }
      return 1;
    });

    await closeFileHandle();

    const postJob = jobs.get(jobId);
    if (pumpError && postJob && postJob.status !== "cancelled" && exitCode !== 0) {
      postJob.log = pumpError.message;
    }
    if (pumpError && exitCode === 0) {
      throw pumpError;
    }

    const currentJob = jobs.get(jobId);
    if (currentJob && currentJob.status !== "cancelled") {
      currentJob.status = exitCode === 0 ? "done" : "error";
      currentJob.exitCode = exitCode;
      const finalName = (copiedName || filename).trim();
      const st = currentJob.stats;
      const finalSize = localStat.size || Math.floor(Number(st?.totalBytes || st?.bytes || 0));

      if (exitCode === 0) {
        if (move && isSameLocalFile(localPath, localStat)) {
          try {
            fs.unlinkSync(localPath);
          } catch {
            // Ignore unlink failures after upload completed
          }
        }
        const cleanName = finalName.replace(/^\/+/, "");
        const relPath = dest ? `${dest}/${cleanName}` : cleanName;
        await recordTransferCompletion(
          relPath,
          finalSize,
          verifiedLocalMeta ? { stat: localStat, meta: verifiedLocalMeta } : undefined,
        );
        showDesktopNotification(
          "Upload Complete",
          `${finalName} ${move ? "moved" : "uploaded"} to ${REMOTE}`,
        );
      } else {
        showDesktopNotification("Upload Failed", `${finalName} failed (exit ${exitCode}).`);
      }
    }
  } catch (err) {
    const currentJob = jobs.get(jobId);
    if (currentJob && currentJob.status !== "cancelled") {
      currentJob.status = "error";
      currentJob.log = err instanceof Error ? err.message : String(err);
      showDesktopNotification("Upload Failed", `${filename}: ${currentJob.log}`);
    }
  } finally {
    jobAborts.delete(jobId);
    jobProcs.delete(jobId);
    jobRcAddrs.delete(jobId);
    jobRcAuths.delete(jobId);
    await closeFileHandle();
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
  }
  return { ok: true };
}

export function stopAllJobs(): void {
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

function _shortUrlLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = (u.hostname || "").replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);
    let tail = "";
    if (segs.length > 0) {
      const last = decodeURIComponent(segs[segs.length - 1]);
      tail = segs.length > 1 ? `/â€¦/${last}` : `/${last}`;
    }
    return `${host}${tail}` || rawUrl.slice(0, 60);
  } catch {
    return rawUrl.slice(0, 60);
  }
}

function formatElapsed(startedAt?: number | null): string {
  if (!startedAt) return "";
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - startedAt));
  const h = Math.floor(sec / 3600);
  const rem = sec % 3600;
  const m = Math.floor(rem / 60);
  const s = rem % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function splitCmdline(cmdline: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escapeNext = false;

  for (let i = 0; i < cmdline.length; i += 1) {
    const ch = cmdline[i];
    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }
    if (ch === "\\" && process.platform !== "win32" && quote !== "'") {
      escapeNext = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function parseRcloneTransfer(
  pid: number,
  cmdline: string,
  startedAt: number | null,
): ExternalRawJob | null {
  if (!cmdline) return null;
  const tokens = splitCmdline(cmdline);
  if (tokens.length < 2) return null;

  let subcmd: string | null = null;
  let subIdx = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith("-")) continue;
    const low = tok.toLowerCase();
    if (TRANSFER_SUBCMDS.has(low)) {
      subcmd = low;
      subIdx = i;
    }
    break;
  }
  if (!subcmd || subIdx < 0) return null;

  const pos: string[] = [];
  let rcAddr: string | null = null;
  let i = subIdx + 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "--rc-addr" && i + 1 < tokens.length) {
      const cand = tokens[i + 1].trim();
      if (cand.startsWith("127.0.0.1:") || cand.startsWith("localhost:")) {
        rcAddr = cand;
      }
      i += 2;
      continue;
    }
    if (tok.startsWith("--rc-addr=")) {
      const cand = tok.slice("--rc-addr=".length).trim();
      if (cand.startsWith("127.0.0.1:") || cand.startsWith("localhost:")) {
        rcAddr = cand;
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      if (tok.includes("=") || RCLONE_BOOL_FLAGS.has(tok)) {
        i += 1;
      } else {
        i += 2;
      }
      continue;
    }
    pos.push(tok);
    i += 1;
  }

  let label = `rclone ${subcmd}`;
  let destLabel = "";
  if (subcmd === "copyurl") {
    const srcUrl = pos[0] || "";
    const dest = pos[1] || "";
    destLabel = dest || REMOTE;
    const colonIdx = dest.indexOf(":");
    const afterColon = colonIdx >= 0 ? dest.slice(colonIdx + 1).replace(/^\/+|\/+$/g, "") : "";
    if (afterColon && !dest.endsWith("/") && !dest.endsWith("\\")) {
      const parts = afterColon.split("/");
      label = parts[parts.length - 1] || label;
    } else if (srcUrl) {
      label = _shortUrlLabel(srcUrl);
    }
  } else {
    const src = pos[0] || "";
    const dest = (subcmd === "rcat" ? pos[0] : pos[1]) || "";
    destLabel = dest;
    const normalizedSrc = src.replace(/[/\\]+$/, "").replace(/\\/g, "/");
    let srcName = normalizedSrc ? normalizedSrc.split("/").pop() || "" : "";
    const colonIdx = srcName.indexOf(":");
    if (colonIdx >= 0) {
      srcName = srcName.slice(colonIdx + 1) || srcName;
    }
    label = srcName || src || label;
  }

  const elapsed = formatElapsed(startedAt);
  const parts = [`rclone ${subcmd}${destLabel ? ` â†’ ${destLabel}` : ""}`, `PID ${pid}`];
  if (elapsed) {
    parts.push(`${elapsed} elapsed`);
  }

  return {
    id: `ext-${pid}`,
    external: true,
    pid,
    kind: subcmd,
    dest: destLabel,
    rcAddr,
    filename: label,
    url: "",
    status: "running",
    startedAt: startedAt ?? undefined,
    log: parts.join(" Â· "),
  };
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

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

async function scanWindowsRclone(ownPids: Set<number>): Promise<Record<string, ExternalRawJob>> {
  const { stdout } = await execFileAsync(
    "tasklist",
    ["/FI", "IMAGENAME eq rclone.exe", "/NH", "/FO", "CSV"],
    { timeout: 5000, windowsHide: true },
  );

  const livePids = new Set<number>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = parseCsvLine(trimmed);
    if (row.length >= 2 && /^\d+$/.test(row[1].trim())) {
      const pid = Number(row[1].trim());
      if (!ownPids.has(pid)) {
        livePids.add(pid);
      }
    }
  }

  for (const cachedPid of Array.from(extProcCache.keys())) {
    if (!livePids.has(cachedPid)) {
      extProcCache.delete(cachedPid);
    }
  }

  const missing = Array.from(livePids).filter((pid) => !extProcCache.has(pid));
  if (missing.length > 0) {
    const psCmd =
      "@(Get-CimInstance Win32_Process -Filter \"Name='rclone.exe'\" " +
      "| Select-Object ProcessId, CommandLine, CreationDate) | ConvertTo-Json -Compress";
    try {
      const psRes = await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", psCmd],
        { timeout: 8000, windowsHide: true },
      );
      const raw = psRes.stdout.trim();
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const pid = Number(rec.ProcessId || 0);
          if (!livePids.has(pid)) continue;
          const cmdline = String(rec.CommandLine || "");
          let startedAt: number | null = null;
          const cdate = String(rec.CreationDate || "");
          const dateMatch = /\/Date\((\d+)\)\//.exec(cdate);
          if (dateMatch && dateMatch[1]) {
            startedAt = Number(dateMatch[1]) / 1000;
          }
          extProcCache.set(pid, { cmdline, startedAt });
        }
      }
    } catch {
      // Ignore PowerShell query failures
    }
  }

  const results: Record<string, ExternalRawJob> = {};
  const sortedPids = Array.from(livePids).sort((a, b) => a - b);
  for (const pid of sortedPids) {
    const info = extProcCache.get(pid);
    if (!info) continue;
    const job = parseRcloneTransfer(pid, info.cmdline, info.startedAt);
    if (job) {
      results[job.id] = job;
    }
  }
  return results;
}

function parsePsEtime(etime: string): number | null {
  // Format: [[dd-]hh:]mm:ss
  const clean = etime.trim();
  if (!clean) return null;
  let days = 0;
  let rest = clean;
  if (rest.includes("-")) {
    const [dStr, after] = rest.split("-", 2);
    days = Number(dStr);
    if (!Number.isFinite(days)) return null;
    rest = after;
  }
  const parts = rest.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) {
    return days * 86400 + parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
}

async function scanPosixRclone(ownPids: Set<number>): Promise<Record<string, ExternalRawJob>> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,etime=,args="], { timeout: 5000 });
  const results: Record<string, ExternalRawJob> = {};
  const nowSec = Date.now() / 1000;

  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (ownPids.has(pid)) continue;
    const etimeSec = parsePsEtime(match[2]);
    const cmdline = match[3];
    const firstArg = cmdline.split(/\s+/, 1)[0] || "";
    if (!firstArg.includes("rclone")) continue;

    const startedAt = etimeSec !== null ? nowSec - etimeSec : null;
    const job = parseRcloneTransfer(pid, cmdline, startedAt);
    if (job) {
      results[job.id] = job;
    }
  }
  return results;
}

async function enrichExternalJobs(
  rawJobs: Record<string, ExternalRawJob>,
): Promise<Record<string, TransferJob>> {
  const entries = Object.entries(rawJobs);
  const enriched: Record<string, TransferJob> = {};

  await Promise.all(
    entries.map(async ([jid, raw]) => {
      const { rcAddr, ...rest } = raw;
      const copy: TransferJob = { ...rest };
      const stats = rcAddr ? await fetchRcStats(rcAddr) : null;
      if (stats) {
        if (stats.name) {
          copy.filename = stats.name;
        }
        copy.stats = stats;
      }
      if (copy.startedAt) {
        const baseLog = copy.log.replace(/ Â· [^Â·]+ elapsed$/, "");
        const elapsed = formatElapsed(copy.startedAt);
        copy.log = elapsed ? `${baseLog} Â· ${elapsed} elapsed` : baseLog;
      }
      enriched[jid] = copy;
    }),
  );

  return enriched;
}

export async function scanExternalTransfers(force = false): Promise<Record<string, TransferJob>> {
  const now = Date.now();
  if (!force && now - extScanTs < 2000) {
    return enrichExternalJobs(extScanJobs);
  }

  if (extScanInflight && !force) {
    return extScanInflight;
  }

  const run = (async () => {
    const ownPids = getOwnRclonePids();
    let found: Record<string, ExternalRawJob> = {};
    try {
      found =
        process.platform === "win32"
          ? await scanWindowsRclone(ownPids)
          : await scanPosixRclone(ownPids);
    } catch {
      found = {};
    }
    extScanTs = Date.now();
    extScanJobs = found;
    return enrichExternalJobs(found);
  })();

  extScanInflight = run;
  try {
    return await run;
  } finally {
    if (extScanInflight === run) {
      extScanInflight = null;
    }
  }
}

export async function stopExternalTransfer(
  pid: number,
): Promise<{ ok: boolean; status?: string; error?: string }> {
  const active = await scanExternalTransfers(true);
  if (!active[`ext-${pid}`]) {
    return { ok: false, error: "External transfer is no longer running" };
  }
  try {
    if (process.platform === "win32") {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        timeout: 5000,
        windowsHide: true,
      });
    } else {
      process.kill(pid, "SIGTERM");
    }
    extProcCache.delete(pid);
    extScanTs = 0;
    return { ok: true, status: "cancelled" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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

export async function getMergedJobs(): Promise<Record<string, TransferJob>> {
  const [extJobs, uiEntries] = await Promise.all([
    scanExternalTransfers(false),
    Promise.all(
      Array.from(jobs.entries()).map(async ([jid, job]) => {
        const copy: TransferJob = { ...job, url: redactJobUrlForUi(job.url) };
        const rcAddr = jobRcAddrs.get(jid);
        if (copy.status === "running" && rcAddr && !changingPause.has(jid)) {
          const stats = await fetchRcStats(rcAddr, jobRcAuths.get(jid));
          if (stats) {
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
    ),
  ]);

  const merged: Record<string, TransferJob> = {};
  for (const [jid, jobCopy] of uiEntries) {
    merged[jid] = jobCopy;
  }
  for (const [jid, extJob] of Object.entries(extJobs)) {
    merged[jid] = extJob;
  }
  return merged;
}
