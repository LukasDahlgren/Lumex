import * as path from "path";
import { app, dialog } from "electron";
import type {
  CopyUrlRequest,
  ImportCloudRequest,
  SourceRemoteFile,
  SpaceInfo,
  StorageDeleteResponse,
  StorageDeleteResult,
  StorageListResponse,
  TransferJob,
  UploadFilesRequest,
} from "../../shared/types";
import { parseDownloadQuality } from "../download-quality";
import { getDriveActivity } from "../drive-activity";
import { isLabEnabled, labDisabledError } from "../labs";
import {
  cancelDeepClean,
  cancelJob,
  dismissJob,
  enqueueCleanMovieJob,
  enqueueCopyUrlJob,
  enqueueDeepClean,
  enqueueDownloadJob,
  enqueueImportCloudJobs,
  enqueueMovieCopy,
  enqueueUploadFilesJobs,
  getDeepCleanQueueState,
  getMergedJobs,
  getPendingCleanSwapPaths,
  moveDeepClean,
  retryDeepClean,
  setDeepCleanIdleOnly,
  setMovieCopyTempDisk,
  setJobPaused,
} from "../jobs";
import { getMovieCopies, isMovieCopyKind, MOVIE_COPY_LABELS, parseMovieCopyKinds, type StoredMovieCopy } from "../movie-copies";
import { getActivePlayback } from "../player";
import { copyUrlOnRemoteHost } from "../remote-host";
import {
  deleteRemoteFolder,
  deleteRemoteMovie,
  fetchDriveSpace,
  forgetRemoteFile,
  listRemoteFolderFiles,
  listRemoteStorage,
  listSourceRemotes,
  listSourceRemoteVideos,
  normalizeSourceRemote,
  statRemoteEntry,
} from "../rclone";
import { getCachedSpace, getLibrarySnapshot, getLocalLibraryEntry, isLumexTempPath } from "../store";
import {
  errorMessage,
  forgetDeletedDriveFile,
  isValidFilename,
  sanitizeOptionalFolderId,
  sanitizeOptionalSubdir,
  sanitizeRelPath,
  storageWorkBusy,
  type IpcContext,
} from "./shared";

export function registerTransfersIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow } = ctx;

  handleTrusted("lumex:getSpace", async (_event, refresh = false): Promise<SpaceInfo> => {
    try {
      if (!refresh) {
        return getCachedSpace() ?? {};
      }
      return await fetchDriveSpace();
    } catch (err) {
      return { error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getDriveActivity", () => getDriveActivity());
  handleTrusted("lumex:getJobs", async (): Promise<Record<string, TransferJob>> => {
    try {
      return await getMergedJobs();
    } catch {
      return {};
    }
  });

  handleTrusted("lumex:listStorage", async (): Promise<StorageListResponse> => {
    try {
      return { ok: true, entries: await listRemoteStorage() };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted(
    "lumex:deleteStorage",
    async (_event, rawPaths: unknown, permanent = false): Promise<StorageDeleteResponse> => {
      const results: StorageDeleteResult[] = [];
      const removedFiles: string[] = [];
      try {
        if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 1000) {
          return { ok: false, results, removedFiles, error: "Choose between 1 and 1000 items to delete" };
        }
        const cleaned = rawPaths.map((raw) => sanitizeRelPath(raw)?.replace(/\/+$/, "") || null);
        if (cleaned.some((p) => !p)) {
          return { ok: false, results, removedFiles, error: "Invalid path" };
        }
        // Shortest first, so anything inside a folder that is also selected goes with that folder.
        const targets = [...new Set(cleaned as string[])].sort((a, b) => a.length - b.length);
        const isPermanent = Boolean(permanent);
        const workBusy = await storageWorkBusy();
        const playing = new Set(getActivePlayback().map((item) => item.path));
        const swaps = getPendingCleanSwapPaths();
        // An unfinished clean swap's files (its backup can be the only copy) stay until recovery runs.
        const swapHeld = (filePath: string) => swaps.paths.has(filePath) || (swaps.unreadable && isLumexTempPath(filePath));
        const deletedDirs: string[] = [];
        const tempBusyError = "Lumex is still using this working file. Wait for transfers and cleans to finish.";
        const swapError = "An unfinished movie clean still needs this file. Restart Lumex so it can finish recovering first.";

        for (const target of targets) {
          if (deletedDirs.some((dir) => target.startsWith(`${dir}/`))) continue;
          const stat = await statRemoteEntry(target);
          if (stat.status === "error") {
            results.push({ path: target, ok: false, error: stat.error || "Could not check this item" });
            continue;
          }
          if (stat.status === "missing") {
            forgetRemoteFile(target);
            forgetDeletedDriveFile(target);
            removedFiles.push(target);
            results.push({ path: target, ok: true, alreadyMissing: true });
            continue;
          }
          if (!stat.isDir) {
            if (swapHeld(target)) {
              results.push({ path: target, ok: false, error: swapError });
              continue;
            }
            if (workBusy && isLumexTempPath(target)) {
              results.push({ path: target, ok: false, error: tempBusyError });
              continue;
            }
            if (playing.has(target)) {
              results.push({ path: target, ok: false, error: "Stop playback before deleting this movie." });
              continue;
            }
            const res = await deleteRemoteMovie(target, isPermanent);
            if (res.ok) {
              forgetDeletedDriveFile(target);
              removedFiles.push(target);
            }
            results.push({ path: target, ok: res.ok, alreadyMissing: res.alreadyMissing, error: res.error || undefined });
            continue;
          }

          const files = await listRemoteFolderFiles(target);
          if (files.some((file) => swapHeld(file.path))) {
            results.push({ path: target, ok: false, isDir: true, error: `This folder holds a file an unfinished movie clean needs. ${swapError}` });
            continue;
          }
          if (workBusy && files.some((file) => file.lumexTemp)) {
            results.push({ path: target, ok: false, isDir: true, error: `This folder holds a working file. ${tempBusyError}` });
            continue;
          }
          if (files.some((file) => playing.has(file.path))) {
            results.push({ path: target, ok: false, isDir: true, error: "Stop playback before deleting this folder." });
            continue;
          }
          const res = await deleteRemoteFolder(target, files, isPermanent);
          for (const filePath of res.removed) {
            forgetDeletedDriveFile(filePath);
            removedFiles.push(filePath);
          }
          if (res.ok) deletedDirs.push(target);
          results.push({ path: target, ok: res.ok, isDir: true, error: res.error || undefined });
        }
        return { ok: results.every((result) => result.ok), results, removedFiles };
      } catch (err) {
        return { ok: false, results, removedFiles, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:copyUrl",
    async (
      _event,
      req: CopyUrlRequest,
    ): Promise<{ ok: boolean; jobId?: string; error?: string }> => {
      try {
        if (!req || typeof req !== "object" || typeof req.url !== "string") {
          return { ok: false, error: "URL must start with http:// or https://" };
        }
        const url = req.url.trim();
        if ((!url.startsWith("http://") && !url.startsWith("https://")) || url.includes("\0")) {
          return { ok: false, error: "URL must start with http:// or https://" };
        }
        if (req.filename !== undefined && req.filename !== null && typeof req.filename !== "string") {
          return { ok: false, error: "Invalid filename" };
        }
        const filename = typeof req.filename === "string" ? req.filename.trim() : "";
        if (filename && !isValidFilename(filename)) {
          return { ok: false, error: "Invalid filename" };
        }
        const dest = sanitizeOptionalSubdir(req.dest);
        if (dest === null) {
          return { ok: false, error: "Invalid destination folder" };
        }
        if (req.cookie !== undefined && req.cookie !== null && typeof req.cookie !== "string") {
          return { ok: false, error: "Invalid cookie" };
        }
        const cookie = typeof req.cookie === "string" ? req.cookie.trim() : "";
        const folderId = sanitizeOptionalFolderId(req.folderId);
        if (folderId === null) return { ok: false, error: "That folder no longer exists" };
        const cleanReq: CopyUrlRequest = {
          url,
          filename,
          dest,
          cookie,
          deepClean: isLabEnabled("deepCleanTools") && Boolean(req.deepClean),
          copies: parseMovieCopyKinds(req.copies),
          folderId,
        };
        if (req.onRemoteHost === true) {
          return await copyUrlOnRemoteHost(cleanReq);
        }
        const jobId = enqueueCopyUrlJob(cleanReq);
        return { ok: true, jobId };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:downloadMovie",
    async (_event, relPath: unknown, optionsRaw?: unknown): Promise<{ ok: boolean; cancelled?: boolean; jobId?: string; error?: string }> => {
      try {
        const cleanPath = typeof relPath === "string" ? sanitizeRelPath(relPath) : "";
        if (!cleanPath) return { ok: false, error: "Invalid movie path" };
        if (getLocalLibraryEntry(cleanPath)) return { ok: false, error: "Local movies are already on this computer" };
        // The remote path comes from the library, never from the renderer.
        const item = getLibrarySnapshot().files.find((entry) => entry.Path === cleanPath);
        if (!item) return { ok: false, error: "Movie not found in cloud storage" };
        let copy: StoredMovieCopy | undefined;
        if (optionsRaw && typeof optionsRaw === "object" && "copy" in optionsRaw) {
          copy = getMovieCopies(cleanPath).find((entry) => entry.kind === optionsRaw.copy);
          if (!copy) return { ok: false, error: "That copy is no longer available. Refresh the library." };
        }
        const quality = copy ? undefined : parseDownloadQuality(optionsRaw);
        const source = path.posix.parse(item.Path);
        const name = copy ? `${source.name} (${MOVIE_COPY_LABELS[copy.kind]}).mp4`
          : quality
          ? `${source.name} (${quality.resolution === "1080p" ? "1080p max, " : ""}${quality.videoKbps / 1000} Mbps).mkv`
          : source.base;
        const ext = path.posix.extname(name).replace(/^./, "");
        const win = getMainWindow();
        const options: Electron.SaveDialogOptions = {
          title: "Download Movie",
          defaultPath: path.join(app.getPath("downloads"), name),
          filters: [
            ...(/^[A-Za-z0-9]+$/.test(ext) ? [{ name: `${ext.toUpperCase()} file`, extensions: [ext] }] : []),
            ...(quality ? [] : [{ name: "All Files", extensions: ["*"] }]),
          ],
        };
        const result =
          win && !win.isDestroyed()
            ? await dialog.showSaveDialog(win, options)
            : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return { ok: true, cancelled: true };
        if (!path.isAbsolute(result.filePath)) return { ok: false, error: "Choose a full file path to save to" };
        if (quality && path.extname(result.filePath).toLowerCase() !== ".mkv") {
          return { ok: false, error: "Save the converted movie as an .mkv file." };
        }
        const jobId = copy ? enqueueDownloadJob(copy.path, result.filePath, copy.size, undefined, cleanPath)
          : enqueueDownloadJob(cleanPath, result.filePath, item.Size, quality);
        return { ok: true, jobId };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  /** A cloud movie in the library, for requests about its smaller copies. */
  const cloudMovie = (relPath: unknown): string | null => {
    const cleanPath = typeof relPath === "string" ? sanitizeRelPath(relPath) : null;
    return cleanPath && !getLocalLibraryEntry(cleanPath) &&
      getLibrarySnapshot().files.some((entry) => entry.Path === cleanPath) ? cleanPath : null;
  };

  handleTrusted("lumex:makeMovieCopy", (_event, relPath: unknown, kind: unknown): { ok: boolean; error?: string } => {
    const cleanPath = cloudMovie(relPath);
    if (!cleanPath) return { ok: false, error: "Movie not found in cloud storage" };
    if (!isMovieCopyKind(kind)) return { ok: false, error: "Unknown copy size" };
    return enqueueMovieCopy(cleanPath, kind);
  });

  handleTrusted("lumex:deleteMovieCopy", async (_event, relPath: unknown, kind: unknown): Promise<{ ok: boolean; error?: string }> => {
    const cleanPath = cloudMovie(relPath);
    const copy = cleanPath ? getMovieCopies(cleanPath).find((entry) => entry.kind === kind) : undefined;
    if (!copy) return { ok: true };
    const res = await deleteRemoteMovie(copy.path);
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
  });

  handleTrusted(
    "lumex:cleanMovie",
    async (_event, relPath: string, deepClean?: boolean): Promise<{ ok: boolean; jobId?: string; queued?: boolean; error?: string }> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid movie path" };
        }
        if (getLocalLibraryEntry(cleanPath)) {
          return { ok: false, error: "Local files do not need cloud cleaning" };
        }
        // Deep Clean is always a background step in its own persistent queue.
        if (deepClean) {
          if (!isLabEnabled("deepCleanTools")) {
            return { ok: false, error: labDisabledError("deepCleanTools") };
          }
          const queued = enqueueDeepClean(cleanPath);
          return queued.ok ? { ok: true, queued: true } : { ok: false, error: queued.error };
        }
        const jobId = enqueueCleanMovieJob(cleanPath, false);
        return { ok: true, jobId };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:getDeepCleanQueue", async () => {
    if (!isLabEnabled("deepCleanTools")) {
      return { idleOnly: false, tempDisk: false, items: [] };
    }
    return getDeepCleanQueueState();
  });
  handleTrusted("lumex:cancelDeepClean", async (_event, id: unknown) => {
    if (!isLabEnabled("deepCleanTools")) return { ok: false, error: labDisabledError("deepCleanTools") };
    return typeof id === "string" ? cancelDeepClean(id) : { ok: false, error: "Invalid Deep Clean id" };
  });
  handleTrusted("lumex:retryDeepClean", (_event, id: unknown) => {
    if (!isLabEnabled("deepCleanTools")) return { ok: false, error: labDisabledError("deepCleanTools") };
    return typeof id === "string" ? retryDeepClean(id) : { ok: false, error: "Invalid Deep Clean id" };
  });
  handleTrusted("lumex:moveDeepClean", (_event, id: unknown, direction: unknown) => {
    if (!isLabEnabled("deepCleanTools")) return { ok: false, error: labDisabledError("deepCleanTools") };
    return typeof id === "string" && (direction === "up" || direction === "down" || direction === "top")
      ? moveDeepClean(id, direction) : { ok: false, error: "Invalid Deep Clean move" };
  });
  handleTrusted("lumex:setDeepCleanIdleOnly", (_event, idleOnly: unknown) => {
    if (!isLabEnabled("deepCleanTools")) return { ok: false, error: labDisabledError("deepCleanTools") };
    if (typeof idleOnly !== "boolean") return { ok: false, error: "Invalid setting" };
    setDeepCleanIdleOnly(idleOnly);
    return { ok: true };
  });
  handleTrusted("lumex:setMovieCopyTempDisk", (_event, tempDisk: unknown) => {
    if (typeof tempDisk !== "boolean") return { ok: false, error: "Invalid setting" };
    setMovieCopyTempDisk(tempDisk);
    return { ok: true };
  });

  handleTrusted(
    "lumex:uploadFiles",
    async (
      _event,
      req: UploadFilesRequest,
    ): Promise<{ ok: boolean; jobIds?: string[]; error?: string }> => {
      try {
        const rawPaths = Array.isArray(req?.paths) ? req.paths : [];
        if (rawPaths.length === 0) {
          return { ok: false, error: "No files selected for upload" };
        }
        if (rawPaths.some((p) => typeof p !== "string" || !p.trim() || p.includes("\0"))) {
          return { ok: false, error: "Invalid file path" };
        }
        const dest = sanitizeOptionalSubdir(req?.dest);
        if (dest === null) {
          return { ok: false, error: "Invalid destination folder" };
        }
        const folderId = sanitizeOptionalFolderId(req?.folderId);
        if (folderId === null) return { ok: false, error: "That folder no longer exists" };
        const jobIds = enqueueUploadFilesJobs({
          paths: rawPaths,
          dest,
          move: Boolean(req?.move),
          deepClean: isLabEnabled("deepCleanTools") && Boolean(req?.deepClean),
          copies: parseMovieCopyKinds(req?.copies),
          folderId,
        });
        if (jobIds.length === 0) {
          return { ok: false, error: "No valid local files found to upload" };
        }
        return { ok: true, jobIds };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:listSourceRemotes",
    async (): Promise<{ ok: boolean; remotes?: string[]; error?: string }> => {
      try {
        const remotes = await listSourceRemotes();
        return { ok: true, remotes };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:listSourceRemoteVideos",
    async (
      _event,
      sourceRemote: string,
      subpath?: string,
    ): Promise<{ ok: boolean; files?: SourceRemoteFile[]; error?: string }> => {
      try {
        const remote = normalizeSourceRemote(sourceRemote);
        if (!remote) return { ok: false, error: "Invalid source cloud remote" };
        const cleanSub = sanitizeOptionalSubdir(subpath);
        if (cleanSub === null) return { ok: false, error: "Invalid source folder path" };
        const files = await listSourceRemoteVideos(remote, cleanSub);
        return { ok: true, files };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:importFromCloud",
    async (
      _event,
      req: ImportCloudRequest,
    ): Promise<{ ok: boolean; jobIds?: string[]; error?: string }> => {
      try {
        const remote = normalizeSourceRemote(req?.sourceRemote);
        if (!remote) return { ok: false, error: "Invalid source cloud remote" };
        const rawPaths = Array.isArray(req?.paths) ? req.paths : [];
        if (rawPaths.length === 0) {
          return { ok: false, error: "No cloud files selected to import" };
        }
        if (rawPaths.some((p) => typeof p !== "string" || !sanitizeRelPath(p))) {
          return { ok: false, error: "Invalid source file path" };
        }
        const dest = sanitizeOptionalSubdir(req?.dest);
        if (dest === null) {
          return { ok: false, error: "Invalid destination folder" };
        }
        const folderId = sanitizeOptionalFolderId(req?.folderId);
        if (folderId === null) return { ok: false, error: "That folder no longer exists" };
        const jobIds = enqueueImportCloudJobs({
          sourceRemote: remote,
          paths: rawPaths,
          dest,
          removeSource: Boolean(req?.removeSource),
          deepClean: isLabEnabled("deepCleanTools") && Boolean(req?.deepClean),
          copies: parseMovieCopyKinds(req?.copies),
          folderId,
        });
        if (jobIds.length === 0) {
          return { ok: false, error: "No valid cloud files found to import" };
        }
        return { ok: true, jobIds };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:pickFilesToUpload", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Select Movie Files to Upload",
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "Video Files",
            extensions: ["mkv", "mp4", "avi", "mov", "m4v", "webm", "ts", "m2ts", "wmv"],
          },
          { name: "All Files", extensions: ["*"] },
        ],
      };
      const result =
        win && !win.isDestroyed()
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options);
      if (result.canceled) return [];
      return result.filePaths;
    } catch {
      return [];
    }
  });

  handleTrusted(
    "lumex:cancelJob",
    async (
      _event,
      jobId: string,
    ): Promise<{ ok: boolean; status?: string; error?: string }> => {
      try {
        if (typeof jobId !== "string" || !jobId || jobId.includes("\0")) {
          return { ok: false, error: "Invalid job id" };
        }
        return await cancelJob(jobId);
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:setJobPaused",
    async (_event, jobId: string, paused: boolean) => {
      if (typeof jobId !== "string" || typeof paused !== "boolean") {
        return { ok: false, error: "Invalid transfer action." };
      }
      try {
        return await setJobPaused(jobId, paused);
      } catch {
        return { ok: false, error: paused ? "Could not pause the transfer." : "Could not resume the transfer." };
      }
    },
  );

  handleTrusted(
    "lumex:dismissJob",
    async (_event, jobId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        if (typeof jobId !== "string" || !jobId || jobId.includes("\0")) {
          return { ok: false, error: "Invalid job id" };
        }
        return dismissJob(jobId);
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );
}
