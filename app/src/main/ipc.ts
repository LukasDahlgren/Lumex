import { parseDownloadQuality } from "./download-quality";
import { assertMediaSource, assertVideoFilename } from "./media-safety";
import { markPlaybackRequested, tracePlayback } from "./playback-trace";
import { traceDrivePlayConfirmed } from "./drive-request-trace";
import { showHdrPrompt } from "./hdr-prompt";
import { getImdbRating } from "./imdb-ratings";
import {
  getDlnaSettings,
  getDlnaState,
  respondDlnaDevice,
  startDlnaServer,
  stopDlnaServer,
  updateDlnaSettings,
} from "./dlna";
import { newWebSharePairingCode, revokeWebShareDevice, setWebShareStateListener, stopWebShare } from "./web-share";
import { getWebShareHostState, initWebShareTrust, startWebShareHost, withActiveMdnsUrl } from "./web-share-host";
import { WEB_SHARE_IPC, type WebShareState } from "../shared/web-share-protocol";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "node:url";
import { app, clipboard, dialog, ipcMain, powerSaveBlocker, shell, type BrowserWindow } from "electron";
import { diagnosticLog } from "./diagnostic-log";
import type {
  AddLocalMoviesRequest,
  AddLocalMoviesResponse,
  AppInfo,
  ArchiveResponse,
  CacheRemoveResponse,
  CopyUrlRequest,
  DeleteResponse,
  DiscoverFeedbackRequest,
  DlnaDeviceDecision,
  DlnaSettings,
  DlnaStartOptions,
  FavoriteResponse,
  ImportCloudRequest,
  LibraryFilePayload,
  LibraryResponse,
  MetaResponse,
  MovieOverride,
  PlayMovieOptions,
  PlayResponse,
  PosterSearchResult,
  TmdbMovieResult,
  PostersResponse,
  RenameRequest,
  RenameResponse,
  SourceRemoteFile,
  SpaceInfo,
  StorageDeleteResponse,
  StorageDeleteResult,
  StorageListResponse,
  StreamEnsureResponse,
  TransferJob,
  UpdateState,
  UploadFilesRequest,
  WatchlistAddRequest,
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
  getDataDir,
  getResolvedBins,
  REMOTE,
  TMDB_API_KEY,
  VIDEO_EXTS,
} from "./config";
import {
  cancelDeepClean,
  cancelJob,
  dismissJob,
  dropDeepCleanMovie,
  enqueueCleanMovieJob,
  enqueueDeepClean,
  followDeepCleanRename,
  getDeepCleanQueueState,
  moveDeepClean,
  retryDeepClean,
  setDeepCleanIdleOnly,
  enqueueCopyUrlJob,
  enqueueDownloadJob,
  enqueueImportCloudJobs,
  enqueueUploadFilesJobs,
  getMergedJobs,
  getPendingCleanSwapPaths,
  setJobPaused,
  triggerJobQueue,
} from "./jobs";
import {
  buildLibraryFilePayload,
  getPendingPosterCount,
  getPendingProbeCount,
  getPendingProbeKeys,
  resolveDisplay,
  resolveMoviePoster,
  scheduleLocalProbe,
  scheduleProbe,
  searchPosters,
  searchTmdbMovies,
  getTmdbImdbId,
  getMovieDescription,
  getPlaybackAudioLanguage,
  getShowDescription,
} from "./media";
import { launchPlayer, getActivePlayback, controlPlayback, renameActivePlayback, prestartWindowsPlayer, discardPrestartedPlayer, setHighQualityVideo, refreshPlaybackMarkers } from "./player";
import { sanitizeSkipMarkers } from "./skip-markers";
import { readHighQualityVideo } from "./video-picture";
import { getResumePoint, getResumeStart } from "./resume-position";
import { nativeMacPlayerPath, usesNativeMacPlayer } from "./native-mac-player";
import { nativeWindowsPlayer, usesWindowsPlayerSandbox } from "./windows-player";
import { movieHdr, prepareHdrPlayback } from "./hdr";
import { prewarmWindowsHdr } from "./windows-hdr";
import { prewarmMacHdr } from "./mac-hdr";
import {
  cancelAllSpeculativePrefetches,
  cancelSpeculativeMoviePrefetch,
  noteMoviePlayed,
  requestMoviePrefetch,
  scheduleContinueWatchingPrefetch,
} from "./playback-prefetch";
import { getDriveThroughputEstimate } from "./drive-throughput";
import { deletePlayback, getHistory, getPreferences, getProgress, getSyncStatus, renamePlayback, resetMovieProgress, setMovieWatched, setPreferences, syncNow } from "./cloud-sync";
import type { MediaClassificationResponse, PlaybackAction, Preferences, SkipMarkers } from "../shared/types";
import { sanitizeMediaClassification, type MediaClassification } from "../shared/episodes";
import { createFolder, deleteFolder, getFolders, renameFolder, restoreFolder, setFolderMembership } from "./folders";
import {
  addToWatchlistResolved,
  getDiscoverSuggestions,
  getSimilarMovies,
  getWatchlistWithStatus,
} from "./discover";
import {
  clearDiscoverFeedback,
  getDiscoverFeedback,
  getDiscoverSettings,
  getWatchlistCount,
  removeFromWatchlist,
  reorderWatchlist,
  setDiscoverFeedback,
  updateDiscoverSettings,
  updateWatchlistNote,
} from "./watchlist-store";
import {
  deleteRemoteFolder,
  deleteRemoteMovie,
  forgetRemoteFile,
  allowPlaybackPrefetch,
  ensureStreamServer,
  fetchDriveSpace,
  getStreamPort,
  isStreamServerRunning,
  listSourceRemotes,
  listRemoteFolderFiles,
  listRemoteStorage,
  listSourceRemoteVideos,
  normalizeSourceRemote,
  createPlayerStreams,
  renameRemoteMovie,
  statRemoteEntry,
  syncLibraryFromDrive,
} from "./rclone";
import { findSidecarSubtitles } from "./sidecar-subtitles";
import { checkRemote, detectRclone, getSetupState, markSetupDone, readSetupState, testRemote } from "./setup-wizard";
import {
  getCachedSpace,
  getLibrarySnapshot,
  getLocalLibraryEntry,
  getLocalLibraryItemsWithStatus,
  getMetaCache,
  getPosterCache,
  isLumexTempPath,
  isVideoItem,
  migrateMetaCachePath,
  removeLibraryItem,
  removeLocalLibraryItem,
  removeMetaCachePath,
  removeOverridePath,
  renameLocalLibraryItem,
  renameOverridePath,
  setMediaClassification,
  setMovieArchived,
  setMovieFavorite,
  setMovieMarkers,
  getOverride,
  updateOverride,
  upsertLocalLibraryItem,
} from "./store";

/** The built-in player for this platform; Lumex has no other player. */
function playerBin(): string | null {
  return nativeWindowsPlayer()?.executable ?? (usesNativeMacPlayer() ? nativeMacPlayerPath() : null);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Local state that a deleted Drive movie leaves behind: watch progress and Deep Clean queue entries. */
function forgetDeletedDriveMovie(relPath: string): void {
  deletePlayback(relPath);
  dropDeepCleanMovie(relPath);
}

/** Like forgetDeletedDriveMovie, for any deleted file; only videos can carry that state. */
function forgetDeletedDriveFile(relPath: string): void {
  if (isVideoItem(relPath, 0, "")) forgetDeletedDriveMovie(relPath);
}

/** True while an upload, download, clean or Deep Clean could own a Lumex working file. */
async function storageWorkBusy(): Promise<boolean> {
  const active = new Set(["queued", "running", "paused"]);
  const jobs = await getMergedJobs().catch(() => null);
  if (!jobs) return true;
  if (Object.values(jobs).some((job) => active.has(job.status))) return true;
  const queue = await getDeepCleanQueueState().catch(() => null);
  return !queue || queue.items.some((item) => item.state === "running");
}

function sanitizeRelPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("\0")) return null;
  const s = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!s) return null;
  const parts = s.split("/");
  if (parts.some((p) => !p || p === ".." || p === ".")) return null;
  return s;
}

function sanitizeOptionalSubdir(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string" || raw.includes("\0")) return null;
  const s = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  const parts = s.split("/");
  if (parts.some((p) => !p || p === ".." || p === ".")) return null;
  return s;
}

/** "" for no folder, null when the requested app folder no longer exists. */
function sanitizeOptionalFolderId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") return null;
  return Object.hasOwn(getFolders(), raw) ? raw : null;
}

function isValidFilename(name: unknown): boolean {
  if (typeof name !== "string" || !name) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return true;
}

function collectLocalVideoPaths(inputPaths: unknown[]): { files: string[]; skipped: number } {
  const collected: string[] = [];
  const seen = new Set<string>();
  let skipped = 0;

  const visit = (rawPath: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof rawPath !== "string" || rawPath.includes("\0")) {
      skipped += 1;
      return;
    }
    const trimmed = rawPath.trim();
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

export function isAllowedRendererUrl(
  rawUrl: string,
  rendererHtmlPath = path.join(__dirname, "..", "renderer", "index.html"),
): boolean {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    const candidate = new URL(rawUrl);
    if (candidate.protocol !== "file:") return false;
    const expected = pathToFileURL(path.resolve(rendererHtmlPath));
    const a = path.resolve(decodeURIComponent(candidate.pathname));
    const b = path.resolve(decodeURIComponent(expected.pathname));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

let sharingPowerSaveBlockerId: number | null = null;

/**
 * Keep the host awake (macOS `PreventUserIdleSystemSleep` / Windows `ES_SYSTEM_REQUIRED`)
 * while either Web Sharing or TV Sharing (DLNA) is active, letting the display sleep normally.
 */
export function syncSharingPowerSaveBlocker(active?: boolean): void {
  const shouldHold = active ?? (
    getWebShareHostState().running ||
    getDlnaState().status === "running" ||
    getDlnaState().status === "starting"
  );
  if (!powerSaveBlocker) return;
  if (shouldHold) {
    if (sharingPowerSaveBlockerId !== null && powerSaveBlocker.isStarted(sharingPowerSaveBlockerId)) return;
    sharingPowerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    diagnosticLog("app", "[Sharing] Sleep prevention enabled (prevent-app-suspension)");
  } else if (sharingPowerSaveBlockerId !== null) {
    const id = sharingPowerSaveBlockerId;
    sharingPowerSaveBlockerId = null;
    if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
    diagnosticLog("app", "[Sharing] Sleep prevention disabled");
  }
}

export function stopSharingPowerSaveBlocker(): void {
  syncSharingPowerSaveBlocker(false);
}

export function registerIpcHandlers(
  getMainWindow: () => BrowserWindow | null,
  requestQuit: () => void,
  answerQuitPrompt: (choice: "keep" | "quit" | "background") => void = () => {},
): void {
  const isTrustedSender = (event: Electron.IpcMainInvokeEvent | null | undefined): boolean => {
    const win = getMainWindow();
    if (!win || (typeof win.isDestroyed === "function" && win.isDestroyed())) {
      return true;
    }
    const expectedWebContents = win.webContents;
    if (!expectedWebContents) {
      return true;
    }
    if (!event || event.sender !== expectedWebContents) {
      return false;
    }
    if (
      event.senderFrame &&
      expectedWebContents.mainFrame &&
      event.senderFrame !== expectedWebContents.mainFrame
    ) {
      return false;
    }
    const frameUrl = event.senderFrame?.url;
    if (typeof frameUrl === "string" && frameUrl.length > 0 && !isAllowedRendererUrl(frameUrl)) {
      return false;
    }
    return true;
  };

  const handleTrusted = <Args extends unknown[], Result>(
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Result,
  ): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isTrustedSender(event)) {
        throw new Error("Untrusted IPC sender");
      }
      return await handler(event, ...(args as Args));
    });
  };

  handleTrusted("lumex:windowAction", (event, action: unknown) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "fullscreen") win.setFullScreen(!win.isFullScreen());
  });
  const publishDlnaState = (dlnaState: ReturnType<typeof getDlnaState>) => {
    syncSharingPowerSaveBlocker();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("lumex:dlna-state", dlnaState);
  };
  handleTrusted("lumex:getDlnaState", () => getDlnaState());
  handleTrusted("lumex:setDlnaRunning", async (_event, running: boolean, options?: string | DlnaStartOptions) => {
    if (running === true) {
      let resolvedOptions = options;
      if (
        options &&
        typeof options === "object" &&
        typeof options.singleMoviePath === "string" &&
        options.singleMoviePath.trim() &&
        options.startAtSeconds === undefined
      ) {
        const cleanRelPath = options.singleMoviePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        const title = options.singleMovieTitle?.trim() || path.basename(cleanRelPath);
        const startSec = await choosePlaybackStart(getMainWindow(), cleanRelPath, title);
        if (startSec === null) return;
        resolvedOptions = { ...options, startAtSeconds: startSec };
      }
      startDlnaServer(resolvedOptions, publishDlnaState);
    }
    if (running === false) stopDlnaServer(publishDlnaState);
  });
  const publishWebShareState = (state: WebShareState) => {
    syncSharingPowerSaveBlocker();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(WEB_SHARE_IPC.stateEvent, state);
  };
  initWebShareTrust();
  setWebShareStateListener((state) => publishWebShareState(withActiveMdnsUrl(state)));
  handleTrusted(WEB_SHARE_IPC.getState, () => getWebShareHostState());
  handleTrusted(WEB_SHARE_IPC.setRunning, async (_event, running: unknown) => {
    if (running === true) return startWebShareHost(publishWebShareState);
    if (running === false) return stopWebShare();
    return getWebShareHostState();
  });
  handleTrusted(WEB_SHARE_IPC.newPairingCode, () => withActiveMdnsUrl(newWebSharePairingCode()));
  handleTrusted(WEB_SHARE_IPC.revokeDevice, (_event, deviceId: unknown) =>
    typeof deviceId === "string" ? withActiveMdnsUrl(revokeWebShareDevice(deviceId)) : getWebShareHostState(),
  );
  handleTrusted("lumex:getDlnaSettings", () => getDlnaSettings());
  handleTrusted("lumex:updateDlnaSettings", (_event, patch: Partial<DlnaSettings>) =>
    updateDlnaSettings(patch, publishDlnaState),
  );
  handleTrusted("lumex:respondDlnaDevice", (_event, ip: string, decision: DlnaDeviceDecision, label?: string) =>
    respondDlnaDevice(ip, decision, label, publishDlnaState),
  );
  handleTrusted("lumex:getPreferences", () => getPreferences());
  handleTrusted("lumex:setPreferences", (_event, patch: Preferences, seed = false) => {
    const next = setPreferences(patch, Boolean(seed));
    triggerJobQueue();
    return next;
  });
  handleTrusted("lumex:getCloudState", () => ({
    preferences: getPreferences(),
    folders: getFolders(),
    progress: Object.fromEntries(getLibrarySnapshot().files.map((file) => [file.Path, getProgress(file.Path)]).filter(([, value]) => value)),
    history: getHistory(),
    sync: getSyncStatus(),
    watchlistCount: typeof getWatchlistCount === "function" ? getWatchlistCount() : 0,
  }));
  handleTrusted("lumex:setMovieWatched", (_event, moviePath: string, watched: boolean) => {
    try {
      const clean = sanitizeRelPath(moviePath);
      if (!clean || typeof watched !== "boolean" || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
        throw new Error("Movie is no longer in your library.");
      }
      return { ok: true, progress: setMovieWatched(clean, watched) };
    } catch (err) { return { ok: false, error: errorMessage(err) }; }
  });
  handleTrusted("lumex:resetMovieProgress", (_event, moviePath: string) => {
    try {
      const clean = sanitizeRelPath(moviePath);
      if (!clean || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
        throw new Error("Movie is no longer in your library.");
      }
      return { ok: true, progress: resetMovieProgress(clean) };
    } catch (err) { return { ok: false, error: errorMessage(err) }; }
  });
  handleTrusted("lumex:syncNow", () => syncNow());
  const folderAction = (action: () => string | void) => {
    try { const id = action(); return { ok: true, id, folders: getFolders() }; }
    catch (err) { return { ok: false, error: errorMessage(err) }; }
  };
  handleTrusted("lumex:createFolder", (_event, name: string) => folderAction(() => createFolder(name)));
  handleTrusted("lumex:renameFolder", (_event, id: string, name: string) => folderAction(() => renameFolder(id, name)));
  handleTrusted("lumex:deleteFolder", (_event, id: string) => folderAction(() => deleteFolder(id)));
  handleTrusted("lumex:restoreFolder", (_event, name: string, paths: unknown) => folderAction(() => {
    if (!Array.isArray(paths) || paths.length > 10_000) throw new Error("Invalid folder members");
    const library = new Set(getLibrarySnapshot().files.map((file) => file.Path));
    // Movies deleted while the folder was gone are left out; everything else returns.
    const members = paths.map((p) => (typeof p === "string" ? sanitizeRelPath(p) : null))
      .filter((p): p is string => Boolean(p) && (library.has(p as string) || Boolean(getLocalLibraryEntry(p as string))));
    return restoreFolder(name, members);
  }));
  handleTrusted("lumex:setFolderMembership", (_event, id: string, moviePath: string, included: boolean) => folderAction(() => {
    const clean = sanitizeRelPath(moviePath);
    if (!clean || (typeof included !== "boolean") || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
      throw new Error("Movie is no longer in your library.");
    }
    setFolderMembership(id, clean, included);
  }));
  handleTrusted("lumex:getAppInfo", async (): Promise<AppInfo> => {
    const bins = getResolvedBins();
    return {
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      dataDir: getDataDir(),
      remote: REMOTE,
      driveRemote: DRIVE_REMOTE,
      rcloneBin: bins.rclone,
      mpvBin: playerBin(),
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
      hasMpv: Boolean(playerBin()),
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
  handleTrusted("lumex:getLibrary", () => readLibrary());
  handleTrusted("lumex:syncDrive", () => readLibrary(true));

  handleTrusted("lumex:getMeta", async (): Promise<MetaResponse> => {
    return {
      meta: { ...getMetaCache() },
      pending: getPendingProbeCount(),
      pendingKeys: getPendingProbeKeys(),
    };
  });

  handleTrusted("lumex:reprobeMovie", async (_event, rawPath: unknown): Promise<{ ok: boolean; probing?: boolean; cacheKey?: string; error?: string }> => {
    const cleanPath = String(rawPath || "").replace(/^\/+/, "");
    if (!cleanPath) return { ok: false, error: "Movie path is required" };
    const bins = getResolvedBins();
    if (!bins.ffprobe) {
      return { ok: false, error: "ffprobe was not found. Install or configure ffprobe first." };
    }
    const localEntry = getLocalLibraryEntry(cleanPath);
    if (localEntry) {
      const refreshed = upsertLocalLibraryItem(localEntry.localPath);
      const current = refreshed ? refreshed.item : localEntry;
      if (!fs.existsSync(current.localPath)) {
        return { ok: false, error: `Local file not found on disk: ${current.localPath}` };
      }
      const { file } = buildLibraryFilePayload(
        { Path: current.path, Name: current.name, Size: current.size, ModTime: current.modTime, MimeType: current.mimeType },
        { source: "local", localPath: current.localPath },
      );
      if (!file.isVideo) return { ok: false, error: "Only video files can be probed" };
      scheduleLocalProbe(file.cacheKey, current.localPath, true);
      return { ok: true, probing: true, cacheKey: file.cacheKey };
    }
    const item = getLibrarySnapshot().files.find((entry) => entry.Path === cleanPath);
    if (!item) return { ok: false, error: "Movie not found in library" };
    const { file } = buildLibraryFilePayload(item);
    if (!file.isVideo) return { ok: false, error: "Only video files can be probed" };
    scheduleProbe(file.cacheKey, cleanPath, { force: true });
    return { ok: true, probing: true, cacheKey: file.cacheKey };
  });

  handleTrusted("lumex:getPosters", async (): Promise<PostersResponse> => {
    return {
      posters: { ...getPosterCache() },
      pending: getPendingPosterCount(),
    };
  });

  handleTrusted("lumex:getMovieDescription", async (_event, title: unknown, year: unknown, poster: unknown, browseOnly: unknown) => {
    if (typeof title !== "string" || !title.trim() || title.length > 240) return null;
    const releaseYear = typeof year === "string" && /^\d{4}$/.test(year) ? year : "";
    const posterUrl = typeof poster === "string" && poster.length <= 2048 ? poster : undefined;
    return getMovieDescription(title.trim(), releaseYear, posterUrl, browseOnly !== true);
  });
  handleTrusted("lumex:getShowDescription", async (_event, show: unknown, year: unknown) => {
    if (typeof show !== "string" || !show.trim() || show.length > 240) return null;
    return getShowDescription(show.trim(), typeof year === "string" && /^\d{4}$/.test(year) ? year : "");
  });
  handleTrusted("lumex:setMediaClassification", async (_event, entries: unknown): Promise<MediaClassificationResponse> => {
    try {
      if (!Array.isArray(entries) || entries.length === 0 || entries.length > 2000) return { ok: false, error: "Invalid selection" };
      const valid: { path: string; media: MediaClassification | null }[] = [];
      for (const entry of entries) {
        const cleanPath = sanitizeRelPath(entry?.path);
        if (!cleanPath) return { ok: false, error: "Invalid path" };
        if (entry.media === null) { valid.push({ path: cleanPath, media: null }); continue; }
        const media = sanitizeMediaClassification(entry.media);
        if (!media) return { ok: false, error: "Enter a show name, season and episode number." };
        valid.push({ path: cleanPath, media });
      }
      // Validate everything first so a bad entry never leaves a half-applied bulk edit.
      for (const { path: relPath, media } of valid) setMediaClassification(relPath, media);
      const wanted = new Set(valid.map((entry) => entry.path));
      const files: LibraryFilePayload[] = [];
      for (const item of getLibrarySnapshot().files) {
        if (wanted.has(item.Path)) files.push(buildLibraryFilePayload(item, { source: "drive" }).file);
      }
      for (const item of getLocalLibraryItemsWithStatus()) {
        if (!wanted.has(item.path)) continue;
        files.push(buildLibraryFilePayload(
          { Path: item.path, Name: item.name, Size: item.size, ModTime: item.modTime, MimeType: item.mimeType },
          { source: "local", localPath: item.localPath, missingOnDisk: item.missingOnDisk },
        ).file);
      }
      return { ok: true, files };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });
  handleTrusted("lumex:getImdbRating", (_event, titleId: unknown, browseOnly: unknown) => getImdbRating(titleId, browseOnly !== true));

  handleTrusted(
    "lumex:searchPosters",
    async (
      _event,
      query: string,
      year?: string,
    ): Promise<{ results: PosterSearchResult[]; error?: string }> => {
      try {
        const cleanQuery = typeof query === "string" ? query.trim() : "";
        const cleanYear = typeof year === "string" ? year.trim() : "";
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

  handleTrusted(
    "lumex:searchTmdbMovies",
    async (_event, query: unknown): Promise<{ results: TmdbMovieResult[]; error?: string }> => {
      const cleanQuery = typeof query === "string" ? query.trim() : "";
      if (!cleanQuery || cleanQuery.length > 200) return { results: [] };
      try {
        return { results: await searchTmdbMovies(cleanQuery) };
      } catch (err) {
        return { results: [], error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:getTmdbImdbId", async (_event, tmdbId: unknown): Promise<string> => {
    if (typeof tmdbId !== "number") return "";
    try { return await getTmdbImdbId(tmdbId); } catch { return ""; }
  });

  handleTrusted("lumex:getDiscoverSettings", () => getDiscoverSettings());
  handleTrusted("lumex:updateDiscoverSettings", (_event, patch: unknown) => {
    try {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return { ok: false, error: "Invalid Discover settings" };
      }
      return { ok: true, settings: updateDiscoverSettings(patch as { enabled?: unknown }) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getDiscoverSuggestions", async (_event, opts?: unknown) => {
    const refresh = Boolean(opts && typeof opts === "object" && (opts as { refresh?: unknown }).refresh === true);
    return await getDiscoverSuggestions({ refresh });
  });

  handleTrusted("lumex:getSimilarMovies", async (_event, tmdbId: unknown) => {
    if (typeof tmdbId !== "number" || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
      return { ok: false, error: "Invalid TMDB ID", items: [] };
    }
    try {
      return { ok: true, items: await getSimilarMovies(tmdbId) };
    } catch (err) {
      return { ok: false, error: errorMessage(err), items: [] };
    }
  });

  handleTrusted("lumex:getDiscoverFeedback", () => getDiscoverFeedback());
  handleTrusted("lumex:setDiscoverFeedback", (_event, req: unknown) => {
    try {
      if (!req || typeof req !== "object" || Array.isArray(req)) {
        return { ok: false, error: "Invalid feedback payload" };
      }
      const r = req as Partial<DiscoverFeedbackRequest>;
      if (typeof r.tmdbId !== "number" || !Number.isSafeInteger(r.tmdbId) || r.tmdbId <= 0) {
        return { ok: false, error: "Invalid TMDB movie ID" };
      }
      if (r.kind !== "dismissed" && r.kind !== "seen") {
        return { ok: false, error: "Invalid feedback type" };
      }
      const feedback = setDiscoverFeedback({
        tmdbId: r.tmdbId,
        kind: r.kind,
        liked: r.kind === "seen" ? Boolean(r.liked) : false,
        title: typeof r.title === "string" ? r.title : "",
        year: typeof r.year === "string" ? r.year : "",
        posterUrl: typeof r.posterUrl === "string" ? r.posterUrl : "",
      });
      return { ok: true, feedback };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:clearDiscoverFeedback", (_event, tmdbId: unknown) => {
    try {
      if (typeof tmdbId !== "number" || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
        return { ok: false, error: "Invalid TMDB movie ID" };
      }
      return { ok: true, feedback: clearDiscoverFeedback(tmdbId) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getWatchlist", () => getWatchlistWithStatus());
  handleTrusted("lumex:addToWatchlist", async (_event, req: unknown) => {
    try {
      if (!req || typeof req !== "object" || Array.isArray(req)) {
        return { ok: false, items: [], hasTmdbKey: Boolean(TMDB_API_KEY), error: "Invalid watchlist movie" };
      }
      const r = req as Partial<WatchlistAddRequest>;
      let libraryPath: string | null = null;
      if (r.libraryPath !== undefined && r.libraryPath !== null && r.libraryPath !== "") {
        const clean = sanitizeRelPath(r.libraryPath);
        if (!clean) {
          return { ok: false, items: [], hasTmdbKey: Boolean(TMDB_API_KEY), error: "Invalid movie path" };
        }
        libraryPath = clean;
      }
      return await addToWatchlistResolved({
        tmdbId: typeof r.tmdbId === "number" && Number.isSafeInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : null,
        libraryPath,
        title: typeof r.title === "string" ? r.title : "",
        originalTitle: typeof r.originalTitle === "string" ? r.originalTitle : undefined,
        year: typeof r.year === "string" ? r.year : "",
        posterUrl: typeof r.posterUrl === "string" ? r.posterUrl : "",
        rating: typeof r.rating === "number" && Number.isFinite(r.rating) ? r.rating : null,
        note: typeof r.note === "string" ? r.note : undefined,
      });
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:removeFromWatchlist", (_event, id: unknown) => {
    try {
      if (typeof id !== "string" || !id.trim()) {
        return { ...getWatchlistWithStatus(), ok: false, error: "Invalid watchlist item ID" };
      }
      removeFromWatchlist(id.trim());
      return getWatchlistWithStatus();
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:updateWatchlistNote", (_event, id: unknown, note: unknown) => {
    try {
      if (typeof id !== "string" || !id.trim() || typeof note !== "string") {
        return { ...getWatchlistWithStatus(), ok: false, error: "Invalid watchlist note" };
      }
      updateWatchlistNote(id.trim(), note);
      return getWatchlistWithStatus();
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:reorderWatchlist", (_event, orderedIds: unknown) => {
    try {
      if (!Array.isArray(orderedIds) || orderedIds.length > 2000 || orderedIds.some((id) => typeof id !== "string")) {
        return { ...getWatchlistWithStatus(), ok: false, error: "Invalid watchlist order" };
      }
      reorderWatchlist(orderedIds as string[]);
      return getWatchlistWithStatus();
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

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

  handleTrusted("lumex:getActivePlayback", () => getActivePlayback());
  handleTrusted("lumex:controlPlayback", (_event, id: string, action: PlaybackAction, positionSec?: number) => controlPlayback(id, action, positionSec));

  handleTrusted("lumex:playMovie", async (event, relPath: string, opts?: PlayMovieOptions): Promise<PlayResponse> => {
    markPlaybackRequested();
    tracePlayback("Play requested");
    // On Windows, start a hidden player now so its start-up overlaps the prompts and stream preparation.
    prestartWindowsPlayer();
    const result = await playMovie(event, relPath, opts?.resume === true);
    if (!result.ok) {
      discardPrestartedPlayer();
      cancelAllSpeculativePrefetches?.(true);
      scheduleContinueWatchingPrefetch?.();
    }
    return result;
  });

  const playMovie = async (_event: Electron.IpcMainInvokeEvent, relPath: string, resumeDirectly = false): Promise<PlayResponse> => {
    const started = performance.now();
    let pendingStreams: ReturnType<typeof createPlayerStreams> | undefined;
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


      if (!playerBin()) {
        return { ok: false, error: "Lumex plays movies on Windows and macOS only." };
      }
      const bins = getResolvedBins();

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

        await assertMediaSource(current.localPath, current.name);
        timing("local file check");
        const { title, year } = resolveDisplay(cleanPath, file.name);
        const start = await choosePlaybackStart(getMainWindow(), cleanPath, title, resumeDirectly);
        if (start === null) return { ok: false, cancelled: true };
        const ready = await prepareHdrPlayback(current.name, file.meta, getMainWindow(), "hdr-capable");
        timing("HDR preparation (including any user prompt)");
        if (!ready) return { ok: false, cancelled: true };
        cancelAllSpeculativePrefetches?.(true);
        _event.sender.send("lumex:playback-opening", cleanPath);
        const audioLanguage = await getPlaybackAudioLanguage(cleanPath, title, year, file.poster || undefined);
        const launched = await launchPlayer(current.localPath, cleanPath, title, undefined, start, audioLanguage);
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
          file,
          probing,
        };
      }

      // Trust the library snapshot; stream errors handle missing remote files.
      const libraryFiles = getLibrarySnapshot().files;
      const updatedItem = libraryFiles.find((item) => item.Path === cleanPath);
      if (!updatedItem) return { ok: false, error: "Movie not found in library", path: cleanPath };
      timing("cached library lookup");

      const { file } = buildLibraryFilePayload(updatedItem);
      const { title, year } = resolveDisplay(cleanPath, file.name);
      // Start the local stream server and begin prefetching startup bytes into RAM while any resume
      // or HDR prompt runs. No movie URL is registered or given to a player until playback is confirmed.
      void ensureStreamServer("", 60);
      const predictedStart = getResumeStart(getProgress(cleanPath));
      requestMoviePrefetch?.(cleanPath, "play", predictedStart);
      const start = await choosePlaybackStart(getMainWindow(), cleanPath, title, resumeDirectly);
      if (start === null) return { ok: false, cancelled: true };
      if (start !== predictedStart) requestMoviePrefetch?.(cleanPath, "play", start);
      const ready = await prepareHdrPlayback(updatedItem.Name, file.meta, getMainWindow(), "hdr-capable");
      timing("HDR preparation (including any user prompt)");
      if (!ready) return { ok: false, cancelled: true };

      const confirmedAt = performance.now();
      tracePlayback("final playback confirmation accepted");
      traceDrivePlayConfirmed();
      cancelAllSpeculativePrefetches?.();
      _event.sender.send("lumex:playback-opening", cleanPath);
      const audioLanguage = getPlaybackAudioLanguage(cleanPath, title, year, file.poster || undefined);
      const serve = await ensureStreamServer("", 60);
      timing("stream server preparation");
      if (!serve.ok) {
        return {
          ok: false,
          error: serve.error || "Failed to start local stream server",
        };
      }

      const streams = createPlayerStreams();
      pendingStreams = streams;
      const url = streams.register(cleanPath, "movie");
      if (!url) return { ok: false, error: "Could not register the movie stream" };
      allowPlaybackPrefetch(cleanPath);
      let sourceCheck: Promise<void> | undefined;
      if (usesWindowsPlayerSandbox()) {
        // The Windows media broker checks the header on the first bytes mpv reads, before mpv
        // receives any of them, which saves a separate cloud round trip.
        assertVideoFilename(updatedItem.Name);
      } else {
        // The check fills the proxy's head cache. The player starts meanwhile and gets the URL once it passes.
        sourceCheck = assertMediaSource(url, updatedItem.Name);
        sourceCheck.catch(() => {});
      }
      // Sidecar subtitles come from the last library scan, so Play makes no extra cloud listing.
      const subtitles = findSidecarSubtitles(cleanPath, libraryFiles).flatMap((sub) => {
        const subUrl = streams.register(sub.relPath, "subtitle");
        return subUrl ? [{ url: subUrl, name: sub.name, title: sub.title, ...(sub.lang ? { lang: sub.lang } : {}) }] : [];
      });
      if (subtitles.length) tracePlayback(`sidecar subtitles: ${subtitles.length}`);
      const launched = await launchPlayer(url, cleanPath, title, undefined, start, await audioLanguage, subtitles, sourceCheck, streams.release);
      if (launched.ok) pendingStreams = undefined; // The player now owns this movie and its sidecars.
      timing("player launch");
      tracePlayback(`final confirmation to mpv handoff: ${Math.round(performance.now() - confirmedAt)}ms`);
      if (!launched.ok) {
        return {
          ok: false,
          error: launched.error || "Failed to launch media player",
        };
      }

      noteMoviePlayed?.(cleanPath);
      let probing = false;
      if (file.isVideo && file.meta === null && bins.ffprobe) {
        scheduleProbe(file.cacheKey, cleanPath);
        file.probing = true;
        probing = true;
      }

      return {
        ok: true,
        streamBase: serve.streamBase,
        file,
        probing,
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    } finally {
      pendingStreams?.release();
    }
  };

  // Starts rclone and, as soon as the playback proxy has its port, the macOS player helper, when a Drive
  // play looks likely, so Play does not wait about a second for it. No movie is registered or read;
  // the idle watchdog stops the server again if nothing plays.
  handleTrusted("lumex:prewarmStream", async (): Promise<void> => {
    if (isStreamServerRunning()) return;
    tracePlayback("stream server prewarm requested");
    await ensureStreamServer("", 60);
  });

  // Proactively fetches a Drive movie's header, Cues, bounded start/resume window, and sidecars into
  // RAM (and warms the Windows HDR display check if the movie is HDR) ahead of a likely Play click.
  handleTrusted("lumex:prefetchMovie", async (_event, relPath: string, reason?: "page" | "hover"): Promise<void> => {
    const cleanPath = sanitizeRelPath(relPath);
    if (!cleanPath || getLocalLibraryEntry(cleanPath)) return;
    const item = getLibrarySnapshot().files.find((entry) => entry.Path === cleanPath);
    if (!item) return;
    const priority = reason === "page" ? "page" : "hover";
    requestMoviePrefetch?.(cleanPath, priority);
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      const { file } = buildLibraryFilePayload(item);
      if (movieHdr?.(item.Name, file.meta)) {
        prewarmWindowsHdr?.(win.getNativeWindowHandle());
        prewarmMacHdr?.(win);
      }
    }
  });

  handleTrusted("lumex:cancelMoviePrefetch", async (_event, relPath?: string): Promise<void> => {
    if (relPath === undefined || relPath === null) {
      cancelSpeculativeMoviePrefetch?.();
      return;
    }
    const cleanPath = sanitizeRelPath(relPath);
    if (!cleanPath) return;
    cancelSpeculativeMoviePrefetch?.(cleanPath);
  });

  // Passive single-stream Drive speed from recent prefetch fills; null until one has been measured.
  handleTrusted("lumex:getDriveThroughput", async () => getDriveThroughputEstimate());

  handleTrusted("lumex:prefetchContinueWatching", async (): Promise<void> => {
    scheduleContinueWatchingPrefetch?.();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      const files = getLibrarySnapshot().files;
      const hasContinueHdr = files.some((item) => {
        if (getLocalLibraryEntry(item.Path) || getResumeStart(getProgress(item.Path)) <= 0) return false;
        const { file } = buildLibraryFilePayload(item);
        return Boolean(movieHdr?.(item.Name, file.meta));
      });
      if (hasContinueHdr) {
        prewarmWindowsHdr?.(win.getNativeWindowHandle());
        prewarmMacHdr?.(win);
      }
    }
  });

  handleTrusted(
    "lumex:ensureStream",
    async (_event, relPath?: string): Promise<StreamEnsureResponse> => {
      try {
        let cleanPath: string | undefined;
        if (relPath !== undefined && relPath !== null) {
          if (typeof relPath !== "string") {
            return { ok: false, error: "Invalid path" };
          }
          if (relPath.trim() !== "") {
            const validated = sanitizeRelPath(relPath);
            if (!validated) {
              return { ok: false, error: "Invalid path" };
            }
            cleanPath = validated;
          }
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
        if (cleanPath && serve.url) await assertMediaSource(serve.url, cleanPath);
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

  handleTrusted(
    "lumex:removeFromCache",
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

  handleTrusted(
    "lumex:archiveMovie",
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

  handleTrusted("lumex:getMovieMarkers", (_event, relPath: string): SkipMarkers | null => {
    const cleanPath = sanitizeRelPath(relPath);
    return cleanPath ? sanitizeSkipMarkers(getOverride(cleanPath)?.markers) : null;
  });

  handleTrusted(
    "lumex:setMovieMarkers",
    async (_event, relPath: string, markers: unknown): Promise<{ ok: boolean; path?: string; override?: MovieOverride | null; error?: string }> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) return { ok: false, error: "Invalid path" };
        const clean = markers === null ? null : sanitizeSkipMarkers(markers);
        if (markers !== null && !clean) return { ok: false, error: "Invalid markers" };
        const override = setMovieMarkers(cleanPath, clean);
        refreshPlaybackMarkers(cleanPath);
        return { ok: true, path: cleanPath, override };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:setMovieFavorite",
    async (_event, relPath: string, favorite: boolean): Promise<FavoriteResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }
        const flag = Boolean(favorite);
        const override = setMovieFavorite(cleanPath, flag);
        scheduleContinueWatchingPrefetch?.();
        return {
          ok: true,
          path: cleanPath,
          favorite: flag,
          override,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:deleteMovie",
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
        forgetDeletedDriveMovie(cleanPath);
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
        const jobId = enqueueCopyUrlJob({ url, filename, dest, cookie, deepClean: Boolean(req.deepClean), folderId });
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
        const quality = parseDownloadQuality(optionsRaw);
        const source = path.posix.parse(item.Path);
        const name = quality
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
        const jobId = enqueueDownloadJob(cleanPath, result.filePath, item.Size, quality);
        return { ok: true, jobId };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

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
        if (deepClean === true) {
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

  handleTrusted("lumex:getDeepCleanQueue", () => getDeepCleanQueueState());
  handleTrusted("lumex:cancelDeepClean", async (_event, id: unknown) =>
    typeof id === "string" ? cancelDeepClean(id) : { ok: false, error: "Invalid Deep Clean id" });
  handleTrusted("lumex:retryDeepClean", (_event, id: unknown) =>
    typeof id === "string" ? retryDeepClean(id) : { ok: false, error: "Invalid Deep Clean id" });
  handleTrusted("lumex:moveDeepClean", (_event, id: unknown, direction: unknown) =>
    typeof id === "string" && (direction === "up" || direction === "down" || direction === "top")
      ? moveDeepClean(id, direction) : { ok: false, error: "Invalid Deep Clean move" });
  handleTrusted("lumex:setDeepCleanIdleOnly", (_event, idleOnly: unknown) => {
    if (typeof idleOnly !== "boolean") return { ok: false, error: "Invalid setting" };
    setDeepCleanIdleOnly(idleOnly);
    return { ok: true };
  });
  handleTrusted("lumex:getVideoQuality", () => ({ high: readHighQualityVideo() }));
  handleTrusted("lumex:setVideoQuality", (_event, high: unknown) => {
    if (typeof high !== "boolean") return { ok: false, error: "Invalid setting" };
    setHighQualityVideo(high);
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
          deepClean: Boolean(req?.deepClean),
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

  handleTrusted("lumex:getSetupState", () => {
    // Once setup was seen, skip the library scan below (it stats every local file).
    if (readSetupState()) return getSetupState({ driveFiles: 0, localFiles: 0, syncedAt: null });
    const snapshot = getLibrarySnapshot();
    return getSetupState({
      driveFiles: snapshot.files.length,
      localFiles: getLocalLibraryItemsWithStatus().length,
      syncedAt: snapshot.syncedAt || null,
    });
  });
  handleTrusted("lumex:setupDetectRclone", () => detectRclone());
  handleTrusted("lumex:setupCheckRemote", () => checkRemote());
  handleTrusted("lumex:setupTestRemote", () => testRemote());
  handleTrusted("lumex:setupFinish", (_event, outcome: unknown) => {
    try {
      markSetupDone(outcome);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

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
          deepClean: Boolean(req?.deepClean),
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

  handleTrusted("lumex:pickLocalFiles", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Add Local Movie Files (No Cloud Upload)",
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

  handleTrusted("lumex:pickLocalFolder", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Add Local Movie Folder (No Cloud Upload)",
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

  handleTrusted(
    "lumex:addLocalMovies",
    async (_event, req: AddLocalMoviesRequest): Promise<AddLocalMoviesResponse> => {
      try {
        const rawPaths = Array.isArray(req?.paths) ? req.paths : [];
        if (rawPaths.length === 0) {
          return { ok: false, error: "No local files or folders selected" };
        }
        if (rawPaths.some((p) => typeof p !== "string" || p.includes("\0"))) {
          return { ok: false, error: "Invalid local path" };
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

  handleTrusted(
    "lumex:showInFolder",
    async (_event, localPath: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        if (typeof localPath !== "string" || localPath.includes("\0")) {
          return { ok: false, error: "Invalid path" };
        }
        const clean = localPath.trim();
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

  handleTrusted(
    "lumex:renameMovie",
    async (_event, req: RenameRequest): Promise<RenameResponse> => {
      try {
        const oldPath = sanitizeRelPath(req?.path);
        if (!oldPath) {
          return { ok: false, error: "Invalid path" };
        }

        if (req?.newName !== undefined && req?.newName !== null && typeof req.newName !== "string") {
          return { ok: false, error: "Invalid filename" };
        }
        const newName = typeof req?.newName === "string" ? req.newName.trim() : "";
        const clearDisplay = Boolean(req?.clearDisplay);
        const displayTitle = typeof req?.displayTitle === "string" ? req.displayTitle.trim() : "";
        const displayYear = typeof req?.displayYear === "string" ? req.displayYear.trim() : "";
        const hasPosterField =
          req !== null &&
          typeof req === "object" &&
          ("posterUrl" in req || "clearPoster" in req);
        const clearPoster = Boolean(req?.clearPoster);
        if (req?.posterUrl !== undefined && req?.posterUrl !== null && typeof req.posterUrl !== "string") {
          return { ok: false, error: "Poster URL must start with http:// or https://" };
        }
        const posterUrl = typeof req?.posterUrl === "string" ? req.posterUrl.trim() : "";

        if (posterUrl) {
          let validPosterUrl = false;
          try {
            const parsed = new URL(posterUrl);
            validPosterUrl = parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            validPosterUrl = false;
          }
          if (!validPosterUrl || posterUrl.includes("\0")) {
            return { ok: false, error: "Poster URL must start with http:// or https://" };
          }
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
          // Only cloud movies enter the Deep Clean queue.
          if (!localEntry) followDeepCleanRename(oldPath, targetPath);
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

        const moviePoster = resolveMoviePoster(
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
          ...moviePoster,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:copyText", async (_event, text: string): Promise<{ ok: boolean }> => {
    try {
      if (typeof text !== "string") return { ok: false };
      clipboard.writeText(text);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  handleTrusted("lumex:openDataDir", async (): Promise<{ ok: boolean }> => {
    try {
      const err = await shell.openPath(getDataDir());
      return { ok: !err };
    } catch {
      return { ok: false };
    }
  });

  handleTrusted("lumex:quitApp", async (): Promise<{ ok: boolean }> => {
    setTimeout(() => {
      requestQuit();
    }, 50);
    return { ok: true };
  });

  handleTrusted("lumex:answerQuitPrompt", async (_event, choice: unknown): Promise<void> => {
    answerQuitPrompt(choice === "quit" || choice === "background" ? choice : "keep");
  });

  handleTrusted("lumex:getUpdateState", async (): Promise<UpdateState> => {
    return getUpdateState();
  });

  handleTrusted("lumex:checkForUpdates", async (): Promise<UpdateState> => {
    return checkForUpdates(true);
  });

  handleTrusted("lumex:downloadUpdate", async (): Promise<{ ok: boolean; error?: string }> => {
    return downloadUpdate();
  });

  handleTrusted("lumex:installUpdate", async (): Promise<{ ok: boolean; error?: string }> => {
    return installUpdate();
  });

  handleTrusted("lumex:openReleasePage", async (): Promise<{ ok: boolean }> => {
    return openReleasePage();
  });
}

/** Asks whether to resume a started movie. `resumeDirectly` skips the prompt (Continue Watching). */
async function choosePlaybackStart(
  window: import("electron").BrowserWindow | null,
  relPath: string,
  title: string,
  resumeDirectly = false,
): Promise<number | null> {
  const progress = getProgress(relPath);
  const point = getResumePoint(progress);
  if (!point) return 0;
  const resume = getResumeStart(progress);
  if (resumeDirectly) return resume;
  // Show where the viewer stopped, matching the library's "Resume" label; playback
  // itself starts a few seconds earlier.
  const seconds = Math.floor(point);
  const timestamp = `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  const choice = await showHdrPrompt(window, {
    type: "info", title: "Resume movie", message: "Continue watching?",
    detail: `${title}\nResume from ${timestamp}, or start from the beginning.`,
    format: "CONTINUE WATCHING", buttons: ["Resume", "Start from beginning", "Cancel"], defaultId: 0, cancelId: 2,
  });
  return choice === 0 ? resume : choice === 1 ? 0 : null;
}
