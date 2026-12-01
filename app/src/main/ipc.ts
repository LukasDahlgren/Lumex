import { tracePlayback } from "./playback-trace";
import { showHdrPrompt } from "./hdr-prompt";
import { getDlnaState, startDlnaServer, stopDlnaServer } from "./dlna";
import * as fs from "fs";
import * as path from "path";
import { app, clipboard, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import type {
  AddLocalMoviesRequest,
  AddLocalMoviesResponse,
  AppInfo,
  ArchiveResponse,
  CacheRemoveResponse,
  CopyUrlRequest,
  DeleteResponse,
  LibraryFilePayload,
  LibraryResponse,
  MetaResponse,
  MovieOverride,
  PlayResponse,
  PosterSearchResult,
  PostersResponse,
  RenameRequest,
  RenameResponse,
  SpaceInfo,
  StreamEnsureResponse,
  TransferJob,
  UpdateState,
  UploadFilesRequest,
} from "../shared/types";
import { getDriveActivity } from "./drive-activity";
import {
  checkForUpdates,
  downloadUpdate,
  getUpdateState,
  installUpdate,
  openReleasePage,
} from "./updater";

import {
  DRIVE_REMOTE,
  encodeRemotePath,
  getDataDir,
  getResolvedBins,
  REMOTE,
  TMDB_API_KEY,
  VIDEO_EXTS,
} from "./config";
import {
  cancelJob,
  dismissJob,
  enqueueCopyUrlJob,
  enqueueUploadFilesJobs,
  getMergedJobs,
  setJobPaused,
  triggerJobQueue,
} from "./jobs";
import {
  buildLibraryFilePayload,
  getPendingPosterCount,
  getPendingProbeCount,
  resolveDisplay,
  resolveMoviePoster,
  scheduleLocalProbe,
  scheduleProbe,
  searchPosters,
} from "./media";
import { launchPlayer, getActivePlayback, controlPlayback, renameActivePlayback } from "./player";
import { prepareHdrPlayback } from "./hdr";
import { deletePlayback, getHistory, getPreferences, getProgress, getSyncStatus, renamePlayback, setPreferences, syncNow } from "./cloud-sync";
import type { Preferences } from "../shared/types";
import { createFolder, deleteFolder, getFolders, renameFolder, setFolderMembership } from "./folders";
import {
  deleteRemoteMovie,
  ensureStreamServer,
  fetchDriveSpace,
  getStreamPort,
  isStreamServerRunning,
  renameRemoteMovie,
  syncLibraryFromDrive,
} from "./rclone";
import {
  getCachedSpace,
  getLibrarySnapshot,
  getLocalLibraryEntry,
  getLocalLibraryItemsWithStatus,
  getMetaCache,
  getPosterCache,
  migrateMetaCachePath,
  removeLibraryItem,
  removeLocalLibraryItem,
  removeMetaCachePath,
  removeOverridePath,
  renameLocalLibraryItem,
  renameOverridePath,
  setMovieArchived,
  updateOverride,
  upsertLocalLibraryItem,
} from "./store";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sanitizeRelPath(raw: unknown): string | null {
  const s = String(raw ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!s || s.includes("\0")) return null;
  const parts = s.split("/");
  if (parts.some((p) => p === ".." || p === ".")) return null;
  return s;
}

function sanitizeOptionalSubdir(raw: unknown): string | null {
  const s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  if (s.includes("\0")) return null;
  const parts = s.split("/");
  if (parts.some((p) => p === ".." || p === ".")) return null;
  return s;
}

function isValidFilename(name: string): boolean {
  if (!name) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return true;
}

function collectLocalVideoPaths(inputPaths: string[]): { files: string[]; skipped: number } {
  const collected: string[] = [];
  const seen = new Set<string>();
  let skipped = 0;

  const visit = (rawPath: string, depth: number): void => {
    if (depth > 8) return;
    const trimmed = String(rawPath ?? "").trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      skipped += 1;
      return;
    }

    if (st.isFile()) {
      const ext = path.extname(resolved).toLowerCase();
      if (!VIDEO_EXTS.has(ext)) {
        skipped += 1;
        return;
      }
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        collected.push(resolved);
      }
      return;
    }

    if (st.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith(".")) continue;
        const child = path.join(resolved, entry.name);
        if (entry.isDirectory()) {
          visit(child, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (VIDEO_EXTS.has(ext)) {
            const key = process.platform === "win32" ? child.toLowerCase() : child;
            if (!seen.has(key)) {
              seen.add(key);
              collected.push(child);
            }
          }
        }
      }
    }
  };

  for (const p of inputPaths) {
    visit(p, 0);
  }

  return { files: collected, skipped };
}

export function registerIpcHandlers(
  getMainWindow: () => BrowserWindow | null,
  requestQuit: () => void,
): void {
  ipcMain.handle("gwatch:windowAction", (event, action: unknown) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "fullscreen") win.setFullScreen(!win.isFullScreen());
  });
  ipcMain.handle("gwatch:getDlnaState", () => getDlnaState());
  ipcMain.handle("gwatch:setDlnaRunning", (_event, running: boolean, name?: string) => {
    const publish = (state: ReturnType<typeof getDlnaState>) => {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) win.webContents.send("gwatch:dlna-state", state);
    };
    if (running === true) startDlnaServer(name, publish);
    if (running === false) stopDlnaServer(publish);
  });
  ipcMain.handle("gwatch:getPreferences", () => getPreferences());
  ipcMain.handle("gwatch:setPreferences", (_event, patch: Preferences, seed = false) => {
    const next = setPreferences(patch, Boolean(seed));
    triggerJobQueue();
    return next;
  });
  ipcMain.handle("gwatch:getCloudState", () => ({ preferences: getPreferences(), folders: getFolders(),
    progress: Object.fromEntries(getLibrarySnapshot().files.map((file) => [file.Path, getProgress(file.Path)]).filter(([, value]) => value)),
    history: getHistory(), sync: getSyncStatus() }));
  ipcMain.handle("gwatch:syncNow", () => syncNow());
  const folderAction = (action: () => string | void) => {
    try { const id = action(); return { ok: true, id, folders: getFolders() }; }
    catch (err) { return { ok: false, error: errorMessage(err) }; }
  };
  ipcMain.handle("gwatch:createFolder", (_event, name: string) => folderAction(() => createFolder(name)));
  ipcMain.handle("gwatch:renameFolder", (_event, id: string, name: string) => folderAction(() => renameFolder(id, name)));
  ipcMain.handle("gwatch:deleteFolder", (_event, id: string) => folderAction(() => deleteFolder(id)));
  ipcMain.handle("gwatch:setFolderMembership", (_event, id: string, moviePath: string, included: boolean) => folderAction(() => {
    const clean = sanitizeRelPath(moviePath);
    if (!clean || (typeof included !== "boolean") || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
      throw new Error("Movie is no longer in your library.");
    }
    setFolderMembership(id, clean, included);
  }));
  ipcMain.handle("gwatch:getAppInfo", async (): Promise<AppInfo> => {
    const bins = getResolvedBins();
    return {
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      dataDir: getDataDir(),
      remote: REMOTE,
      driveRemote: DRIVE_REMOTE,
      rcloneBin: bins.rclone,
      mpvBin: bins.mpv,
      ffprobeBin: bins.ffprobe,
      hasTmdbKey: Boolean(TMDB_API_KEY),
    };
  });

  const readLibrary = async (forceRefresh = false): Promise<LibraryResponse> => {
    const snapshot = forceRefresh ? await syncLibraryFromDrive() : getLibrarySnapshot();
    const localItems = getLocalLibraryItemsWithStatus();
    const bins = getResolvedBins();

    const files: LibraryFilePayload[] = [];
    let totalBytes = 0;
    let pendingPosters = 0;

    for (const item of snapshot.files) {
      const { file, posterPending } = buildLibraryFilePayload(item, { source: "drive" });
      totalBytes += file.size;
      if (posterPending) {
        pendingPosters += 1;
      }
      files.push(file);
    }

    for (const local of localItems) {
      const { file, posterPending } = buildLibraryFilePayload(
        {
          Path: local.path,
          Name: local.name,
          Size: local.size,
          ModTime: local.modTime,
          MimeType: local.mimeType,
        },
        {
          source: "local",
          localPath: local.localPath,
          missingOnDisk: local.missingOnDisk,
        },
      );
      if (!local.missingOnDisk && file.isVideo && file.meta === null && bins.ffprobe) {
        scheduleLocalProbe(file.cacheKey, local.localPath);
        file.probing = true;
      }
      totalBytes += file.size;
      if (posterPending) {
        pendingPosters += 1;
      }
      files.push(file);
    }

    files.sort((a, b) => {
      if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
      return a.path.toLowerCase().localeCompare(b.path.toLowerCase());
    });

    const port = getStreamPort();
    for (const file of files) file.progress = getProgress(file.path);

    return {
      remote: REMOTE,
      streamBase: port ? `http://127.0.0.1:${port}` : "",
      streamRunning: isStreamServerRunning(),
      hasMpv: bins.mpv !== null,
      hasFfprobe: bins.ffprobe !== null,
      hasRclone: bins.rclone !== null,
      pendingProbes: getPendingProbeCount(),
      pendingPosters: Math.max(pendingPosters, getPendingPosterCount()),
      totalBytes,
      fromCache: !forceRefresh,
      syncedAt: snapshot.syncedAt,
      seededFromMeta: Boolean(snapshot.seededFromMeta),
      space: snapshot.space,
      files,
    };
  };
  // Cache reads cannot become a Drive scan through a stale or accidental refresh argument.
  ipcMain.handle("gwatch:getLibrary", () => readLibrary());
  ipcMain.handle("gwatch:syncDrive", () => readLibrary(true));

  ipcMain.handle("gwatch:getMeta", async (): Promise<MetaResponse> => {
    return {
      meta: { ...getMetaCache() },
      pending: getPendingProbeCount(),
    };
  });

  ipcMain.handle("gwatch:getPosters", async (): Promise<PostersResponse> => {
    return {
      posters: { ...getPosterCache() },
      pending: getPendingPosterCount(),
    };
  });

  ipcMain.handle(
    "gwatch:searchPosters",
    async (
      _event,
      query: string,
      year?: string,
    ): Promise<{ results: PosterSearchResult[]; error?: string }> => {
      try {
        const cleanQuery = String(query ?? "").trim();
        const cleanYear = String(year ?? "").trim();
        if (!cleanQuery) {
          return { results: [] };
        }
        const results = await searchPosters(cleanQuery, cleanYear || undefined, 12);
        return { results };
      } catch (err) {
        return { results: [], error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle("gwatch:getSpace", async (_event, refresh = false): Promise<SpaceInfo> => {
    try {
      if (!refresh) {
        return getCachedSpace() ?? {};
      }
      return await fetchDriveSpace();
    } catch (err) {
      return { error: errorMessage(err) };
    }
  });

  ipcMain.handle("gwatch:getDriveActivity", () => getDriveActivity());
  ipcMain.handle("gwatch:getJobs", async (): Promise<Record<string, TransferJob>> => {
    try {
      return await getMergedJobs();
    } catch {
      return {};
    }
  });

  ipcMain.handle("gwatch:getActivePlayback", () => getActivePlayback());
  ipcMain.handle("gwatch:controlPlayback", (_event, id, action, positionSec) => controlPlayback(id, action, positionSec));

  ipcMain.handle("gwatch:playMovie", async (_event, relPath: string): Promise<PlayResponse> => {
    const started = performance.now();
    tracePlayback("Play requested");
    let lastStage = started;
    const timing = (stage: string) => {
      const now = performance.now();
      tracePlayback(`${stage}: ${Math.round(now - lastStage)}ms (${Math.round(now - started)}ms since Play)`);
      lastStage = now;
    };
    try {
      const cleanPath = sanitizeRelPath(relPath);
      if (!cleanPath) {
        return { ok: false, error: "Invalid path" };
      }


      const bins = getResolvedBins();
      if (!bins.mpv) {
        return {
          ok: false,
          error: "mpv was not found. Install mpv or place mpv.exe in the repo root.",
        };
      }

      const localEntry = getLocalLibraryEntry(cleanPath);
      if (localEntry) {
        let st: fs.Stats | null = null;
        try {
          st = fs.statSync(localEntry.localPath);
        } catch {
          st = null;
        }
        if (!st || !st.isFile()) {
          return {
            ok: false,
            error: `Local file not found on disk: ${localEntry.localPath}`,
            missing: true,
            path: cleanPath,
          };
        }

        const refreshed = upsertLocalLibraryItem(localEntry.localPath);
        const current = refreshed ? refreshed.item : localEntry;

        const { file } = buildLibraryFilePayload(
          {
            Path: current.path,
            Name: current.name,
            Size: current.size,
            ModTime: current.modTime,
            MimeType: current.mimeType,
          },
          {
            source: "local",
            localPath: current.localPath,
            missingOnDisk: false,
          },
        );

        timing("local file check");
        const { title } = resolveDisplay(cleanPath, file.name);
        const start = await choosePlaybackStart(getMainWindow(), cleanPath, title);
        if (start === null) return { ok: false, cancelled: true };
        const ready = await prepareHdrPlayback(current.name, file.meta, getMainWindow());
        timing("HDR preparation (including any user prompt)");
        if (!ready) return { ok: false, cancelled: true };
        _event.sender.send("gwatch:playback-opening", cleanPath);
        const launched = await launchPlayer(current.localPath, cleanPath, title, undefined, start);
        timing("player launch");
        if (!launched.ok) {
          return { ok: false, error: launched.error || "Failed to launch media player" };
        }

        let probing = false;
        if (file.isVideo && file.meta === null && bins.ffprobe) {
          scheduleLocalProbe(file.cacheKey, current.localPath);
          file.probing = true;
          probing = true;
        }

        return {
          ok: true,
          url: current.localPath,
          file,
          probing,
        };
      }

      // Trust the library snapshot; stream errors handle missing remote files.
      const updatedItem = getLibrarySnapshot().files.find((item) => item.Path === cleanPath);
      if (!updatedItem) return { ok: false, error: "Movie not found in library", path: cleanPath };
      timing("cached library lookup");

      const { file } = buildLibraryFilePayload(updatedItem);
      const { title } = resolveDisplay(cleanPath, file.name);
      const start = await choosePlaybackStart(getMainWindow(), cleanPath, title);
      if (start === null) { return { ok: false, cancelled: true }; }
      const ready = await prepareHdrPlayback(updatedItem.Name, file.meta, getMainWindow());
      timing("HDR preparation (including any user prompt)");
      if (!ready) { return { ok: false, cancelled: true }; }

      const confirmedAt = performance.now();
      tracePlayback("final playback confirmation accepted");
      _event.sender.send("gwatch:playback-opening", cleanPath);
      const serve = await ensureStreamServer(cleanPath, 60);
      timing("stream server preparation");
      if (!serve.ok || !serve.url) {
        return {
          ok: false,
          error: serve.error || "Failed to start local stream server",
        };
      }

      const url = serve.url;
      const launched = await launchPlayer(url, cleanPath, title, undefined, start);
      timing("player launch");
      tracePlayback(`final confirmation to mpv handoff: ${Math.round(performance.now() - confirmedAt)}ms`);
      if (!launched.ok) {
        return {
          ok: false,
          error: launched.error || "Failed to launch media player",
        };
      }

      let probing = false;
      if (file.isVideo && file.meta === null && bins.ffprobe) {
        scheduleProbe(file.cacheKey, cleanPath);
        file.probing = true;
        probing = true;
      }

      return {
        ok: true,
        url,
        streamBase: serve.streamBase,
        file,
        probing,
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  ipcMain.handle(
    "gwatch:ensureStream",
    async (_event, relPath?: string): Promise<StreamEnsureResponse> => {
      try {
        let cleanPath: string | undefined;
        if (relPath !== undefined && relPath !== null && String(relPath).trim() !== "") {
          const validated = sanitizeRelPath(relPath);
          if (!validated) {
            return { ok: false, error: "Invalid path" };
          }
          cleanPath = validated;
        }
        if (cleanPath && getLocalLibraryEntry(cleanPath)) {
          return { ok: false, error: "Local movies play directly from disk. Use the local file path instead of a Drive stream URL." };
        }
        const serve = await ensureStreamServer(cleanPath, 300);
        if (!serve.ok) {
          return {
            ok: false,
            error: serve.error || "Failed to start local stream server",
          };
        }
        return {
          ok: true,
          streamBase: serve.streamBase,
          ...(serve.url ? { url: serve.url } : {}),
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:removeFromCache",
    async (_event, relPath: string): Promise<CacheRemoveResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }
        if (getLocalLibraryEntry(cleanPath)) {
          const removed = removeLocalLibraryItem(cleanPath);
          if (removed) {
            removeOverridePath(cleanPath);
            removeMetaCachePath(cleanPath);
          }
          return { ok: true, removed, path: cleanPath };
        }
        const removed = removeLibraryItem(cleanPath);
        return { ok: true, removed, path: cleanPath };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:archiveMovie",
    async (_event, relPath: string, archived: boolean): Promise<ArchiveResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }
        const flag = Boolean(archived);
        const override = setMovieArchived(cleanPath, flag);
        return {
          ok: true,
          path: cleanPath,
          archived: flag,
          override,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:deleteMovie",
    async (_event, relPath: string, permanent = false): Promise<DeleteResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }

        const localEntry = getLocalLibraryEntry(cleanPath);
        if (localEntry) {
          const trashLocal = Boolean(permanent);
          let alreadyMissing = false;
          if (trashLocal) {
            if (fs.existsSync(localEntry.localPath)) {
              await shell.trashItem(localEntry.localPath);
            } else {
              alreadyMissing = true;
            }
          }
          removeLocalLibraryItem(cleanPath);
          removeOverridePath(cleanPath);
          removeMetaCachePath(cleanPath);
          return {
            ok: true,
            path: cleanPath,
            source: "local",
            permanent: trashLocal,
            trashedLocal: trashLocal && !alreadyMissing,
            alreadyMissing,
          };
        }

        const isPermanent = Boolean(permanent);
        const res = await deleteRemoteMovie(cleanPath, isPermanent);
        if (!res.ok) {
          return { ok: false, error: res.error || "Failed to delete movie" };
        }
        deletePlayback(cleanPath);
        return {
          ok: true,
          path: cleanPath,
          source: "drive",
          permanent: isPermanent,
          alreadyMissing: res.alreadyMissing,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:copyUrl",
    async (
      _event,
      req: CopyUrlRequest,
    ): Promise<{ ok: boolean; jobId?: string; error?: string }> => {
      try {
        const url = String(req?.url ?? "").trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
          return { ok: false, error: "URL must start with http:// or https://" };
        }
        const filename = String(req?.filename ?? "").trim();
        if (filename && !isValidFilename(filename)) {
          return { ok: false, error: "Invalid filename" };
        }
        const dest = sanitizeOptionalSubdir(req?.dest);
        if (dest === null) {
          return { ok: false, error: "Invalid destination folder" };
        }
        const cookie = String(req?.cookie ?? "").trim();
        const jobId = enqueueCopyUrlJob({ url, filename, dest, cookie });
        return { ok: true, jobId };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:uploadFiles",
    async (
      _event,
      req: UploadFilesRequest,
    ): Promise<{ ok: boolean; jobIds?: string[]; error?: string }> => {
      try {
        const paths = Array.isArray(req?.paths) ? req.paths : [];
        if (paths.length === 0) {
          return { ok: false, error: "No files selected for upload" };
        }
        const dest = sanitizeOptionalSubdir(req?.dest);
        if (dest === null) {
          return { ok: false, error: "Invalid destination folder" };
        }
        const jobIds = enqueueUploadFilesJobs({
          paths,
          dest,
          move: Boolean(req?.move),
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

  ipcMain.handle("gwatch:pickFilesToUpload", async (): Promise<string[]> => {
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

  ipcMain.handle("gwatch:pickLocalFiles", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Add Local Movie Files (No Drive Upload)",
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

  ipcMain.handle("gwatch:pickLocalFolder", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Add Local Movie Folder (No Drive Upload)",
        properties: ["openDirectory", "multiSelections"],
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

  ipcMain.handle(
    "gwatch:addLocalMovies",
    async (_event, req: AddLocalMoviesRequest): Promise<AddLocalMoviesResponse> => {
      try {
        const rawPaths = Array.isArray(req?.paths) ? req.paths : [];
        if (rawPaths.length === 0) {
          return { ok: false, error: "No local files or folders selected" };
        }

        const { files: videoFiles, skipped } = collectLocalVideoPaths(rawPaths);
        if (videoFiles.length === 0) {
          return {
            ok: false,
            error: "No supported video files found (.mkv, .mp4, .mov, .avi, .webm, .ts, .m2ts, .wmv)",
          };
        }

        const bins = getResolvedBins();
        const addedPayloads: LibraryFilePayload[] = [];
        let added = 0;
        let updated = 0;

        for (const diskPath of videoFiles) {
          const res = upsertLocalLibraryItem(diskPath);
          if (!res) continue;
          if (res.created) added += 1;
          else updated += 1;

          const { file } = buildLibraryFilePayload(
            {
              Path: res.item.path,
              Name: res.item.name,
              Size: res.item.size,
              ModTime: res.item.modTime,
              MimeType: res.item.mimeType,
            },
            {
              source: "local",
              localPath: res.item.localPath,
              missingOnDisk: false,
            },
          );
          if (file.isVideo && file.meta === null && bins.ffprobe) {
            scheduleLocalProbe(file.cacheKey, res.item.localPath);
            file.probing = true;
          }
          addedPayloads.push(file);
        }

        return {
          ok: true,
          added,
          updated,
          skipped,
          files: addedPayloads,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:showInFolder",
    async (_event, localPath: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const clean = String(localPath ?? "").trim();
        if (!clean) return { ok: false, error: "Invalid path" };
        const resolved = path.resolve(clean);
        if (!fs.existsSync(resolved)) {
          return { ok: false, error: "Local file no longer exists on disk" };
        }
        shell.showItemInFolder(resolved);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:cancelJob",
    async (
      _event,
      jobId: string,
    ): Promise<{ ok: boolean; status?: string; error?: string }> => {
      try {
        return await cancelJob(jobId);
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:setJobPaused",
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

  ipcMain.handle(
    "gwatch:dismissJob",
    async (_event, jobId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        return dismissJob(jobId);
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle(
    "gwatch:renameMovie",
    async (_event, req: RenameRequest): Promise<RenameResponse> => {
      try {
        const oldPath = sanitizeRelPath(req?.path);
        if (!oldPath) {
          return { ok: false, error: "Invalid path" };
        }

        const newName = String(req?.newName ?? "").trim();
        const clearDisplay = Boolean(req?.clearDisplay);
        const displayTitle = String(req?.displayTitle ?? "").trim();
        const displayYear = String(req?.displayYear ?? "").trim();
        const hasPosterField =
          req !== null &&
          typeof req === "object" &&
          ("posterUrl" in req || "clearPoster" in req);
        const clearPoster = Boolean(req?.clearPoster);
        const posterUrl = String(req?.posterUrl ?? "").trim();

        if (posterUrl && !posterUrl.startsWith("http://") && !posterUrl.startsWith("https://")) {
          return { ok: false, error: "Poster URL must start with http:// or https://" };
        }

        const localEntry = getLocalLibraryEntry(oldPath);
        const slashIdx = oldPath.lastIndexOf("/");
        const oldName = localEntry ? localEntry.name : (slashIdx >= 0 ? oldPath.slice(slashIdx + 1) : oldPath);
        let targetPath = oldPath;
        let targetName = oldName;
        let targetLocalPath = localEntry?.localPath;

        if (newName && newName !== oldName) {
          if (!isValidFilename(newName)) {
            return { ok: false, error: "Invalid filename" };
          }
          if (localEntry) {
            if (!fs.existsSync(localEntry.localPath)) {
              return { ok: false, error: "Local file no longer exists on disk" };
            }
            const nextLocalPath = path.join(path.dirname(localEntry.localPath), newName);
            const sameFileCaseChange =
              process.platform === "win32" &&
              nextLocalPath.toLowerCase() === localEntry.localPath.toLowerCase();
            if (!sameFileCaseChange && fs.existsSync(nextLocalPath)) {
              return { ok: false, error: `A local file named "${newName}" already exists in that folder` };
            }
            fs.renameSync(localEntry.localPath, nextLocalPath);
            const renamed = renameLocalLibraryItem(oldPath, nextLocalPath);
            if (!renamed) {
              return { ok: false, error: "Failed to update local library entry" };
            }
            targetPath = renamed.path;
            targetName = renamed.name;
            targetLocalPath = renamed.localPath;
            renameOverridePath(oldPath, targetPath);
            migrateMetaCachePath(oldPath, targetPath);
          } else {
            const mv = await renameRemoteMovie(oldPath, newName);
            if (!mv.ok) {
              return { ok: false, error: mv.error || "Failed to rename movie" };
            }
            targetPath = mv.targetPath || targetPath;
            targetName = mv.targetName || newName;
          }
        }

        if (oldPath !== targetPath) {
          renamePlayback(oldPath, targetPath);
          renameActivePlayback(oldPath, targetPath);
        }
        const finalOverride = updateOverride(targetPath, (current) => {
          const next: MovieOverride = { ...current };
          if (clearDisplay) {
            delete next.title;
            delete next.year;
          } else if (displayTitle || displayYear) {
            next.title = displayTitle;
            next.year = displayYear;
          }

          if (hasPosterField) {
            if (clearPoster || !posterUrl) {
              delete next.poster;
            } else {
              next.poster = posterUrl;
            }
          }

          return Object.keys(next).length > 0 ? next : null;
        });

        const { posterKey, poster, posterPending } = resolveMoviePoster(
          targetPath,
          targetName,
          true,
        );

        return {
          ok: true,
          path: targetPath,
          name: targetName,
          ...(targetLocalPath ? { localPath: targetLocalPath } : {}),
          override: finalOverride,
          posterKey,
          poster,
          posterPending,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  ipcMain.handle("gwatch:copyText", async (_event, text: string): Promise<{ ok: boolean }> => {
    try {
      clipboard.writeText(String(text ?? ""));
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle("gwatch:openDataDir", async (): Promise<{ ok: boolean }> => {
    try {
      const err = await shell.openPath(getDataDir());
      return { ok: !err };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle("gwatch:quitApp", async (): Promise<{ ok: boolean }> => {
    setTimeout(() => {
      requestQuit();
    }, 50);
    return { ok: true };
  });

  ipcMain.handle("gwatch:getUpdateState", async (): Promise<UpdateState> => {
    return getUpdateState();
  });

  ipcMain.handle("gwatch:checkForUpdates", async (): Promise<UpdateState> => {
    return checkForUpdates(true);
  });

  ipcMain.handle("gwatch:downloadUpdate", async (): Promise<{ ok: boolean; error?: string }> => {
    return downloadUpdate();
  });

  ipcMain.handle("gwatch:installUpdate", async (): Promise<{ ok: boolean; error?: string }> => {
    return installUpdate();
  });

  ipcMain.handle("gwatch:openReleasePage", async (): Promise<{ ok: boolean }> => {
    return openReleasePage();
  });
}

async function choosePlaybackStart(window: import("electron").BrowserWindow | null, relPath: string, title: string): Promise<number | null> {
  const previous = getProgress(relPath);
  if (!previous || previous.watched || previous.positionSec <= 5) return 0;
  const seconds = Math.floor(previous.positionSec);
  const timestamp = `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  const choice = await showHdrPrompt(window, {
    type: "info", title: "Resume movie", message: "Continue watching?",
    detail: `${title}\nResume from ${timestamp}, or start from the beginning.`,
    format: "CONTINUE WATCHING", buttons: ["Resume", "Start from beginning", "Cancel"], defaultId: 0, cancelId: 2,
  });
  return choice === 0 ? previous.positionSec : choice === 1 ? 0 : null;
}
