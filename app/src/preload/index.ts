import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type {
  AddLocalMoviesRequest,
  CopyUrlRequest,
  DiscoverFeedbackRequest,
  DlnaDeviceDecision,
  DlnaSettings,
  DlnaStartOptions,
  DlnaState,
  ImportCloudRequest,
  LabsSettings,
  LabsState,
  LumexBridge,
  MovieProgress,
  HdrPrompt,
  RemoteHostConnectRequest,
  RemoteHostState,
  RenameRequest,
  TmdbKeyStatus,
  UpdateState,
  UploadFilesRequest,
  WatchlistAddRequest,
} from "../shared/types";

const api: LumexBridge = {
  getDlnaState: () => ipcRenderer.invoke("lumex:getDlnaState"),
  setDlnaRunning: (running: boolean, options?: string | DlnaStartOptions) =>
    ipcRenderer.invoke("lumex:setDlnaRunning", running, options),
  onDlnaState: (cb) => {
    const handler = (_event: IpcRendererEvent, state: DlnaState) => cb(state);
    ipcRenderer.on("lumex:dlna-state", handler);
    return () => ipcRenderer.removeListener("lumex:dlna-state", handler);
  },
  getWebShareManagementState: () => ipcRenderer.invoke("lumex:getWebShareManagementState"),
  getDomainSetup: () => ipcRenderer.invoke("lumex:getDomainSetup"),
  setUpDomain: (input) => ipcRenderer.invoke("lumex:setUpDomain", input),
  removeDomain: () => ipcRenderer.invoke("lumex:removeDomain"),
  setDomainStartsAtLogin: (on: boolean) => ipcRenderer.invoke("lumex:setDomainStartsAtLogin", on),
  getHomeShare: (connecting: boolean) => ipcRenderer.invoke("lumex:getHomeShare", connecting),
  setHomeShareEnabled: (enabled: boolean) => ipcRenderer.invoke("lumex:setHomeShareEnabled", enabled),
  setHomeShareTailscale: (on: boolean) => ipcRenderer.invoke("lumex:setHomeShareTailscale", on),
  newHomeShareCode: () => ipcRenderer.invoke("lumex:newHomeShareCode"),
  removeHomeShareDevice: (deviceId: string) => ipcRenderer.invoke("lumex:removeHomeShareDevice", deviceId),
  setWebShareViewerEnabled: (enabled: boolean) => ipcRenderer.invoke("lumex:setWebShareViewerEnabled", enabled),
  onWebShareViewerChanged: (cb: (enabled: boolean) => void) => {
    const handler = (_event: IpcRendererEvent, enabled: unknown) => {
      try {
        cb(Boolean(enabled));
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("lumex:web-share-viewer-changed", handler);
    return () => ipcRenderer.removeListener("lumex:web-share-viewer-changed", handler);
  },
  setWebShareAccessMode: (mode) => ipcRenderer.invoke("lumex:setWebShareAccessMode", mode),
  setWebSharePassword: (password: string) => ipcRenderer.invoke("lumex:setWebSharePassword", password),
  revokeWebShareSession: (sessionId: string) => ipcRenderer.invoke("lumex:revokeWebShareSession", sessionId),
  revokeWebShareRememberedDevice: (deviceId: string) => ipcRenderer.invoke("lumex:revokeWebShareRememberedDevice", deviceId),
  revokeAllWebShareSessions: () => ipcRenderer.invoke("lumex:revokeAllWebShareSessions"),
  getWebShareHostCache: () => ipcRenderer.invoke("lumex:getWebShareHostCache"),
  setWebShareHostCache: (sizeGb: number) => ipcRenderer.invoke("lumex:setWebShareHostCache", sizeGb),
  getPerformanceSettings: () => ipcRenderer.invoke("lumex:getPerformanceSettings"),
  setPerformanceSettings: (patch) => ipcRenderer.invoke("lumex:setPerformanceSettings", patch),
  stopWebShareBrowserStream: (playbackId: string) => ipcRenderer.invoke("lumex:stopWebShareBrowserStream", playbackId),
  getRemoteControl: () => ipcRenderer.invoke("lumex:getRemoteControl"),
  getRemoteSharing: () => ipcRenderer.invoke("lumex:getRemoteSharing"),
  setRemoteControlAllowed: (allowed: boolean) => ipcRenderer.invoke("lumex:setRemoteControlAllowed", allowed),
  getSharingActivity: () => ipcRenderer.invoke("lumex:getSharingActivity"),
  getDlnaSettings: () => ipcRenderer.invoke("lumex:getDlnaSettings"),
  updateDlnaSettings: (patch: Partial<DlnaSettings>) =>
    ipcRenderer.invoke("lumex:updateDlnaSettings", patch),
  respondDlnaDevice: (ip: string, decision: DlnaDeviceDecision, label?: string) =>
    ipcRenderer.invoke("lumex:respondDlnaDevice", ip, decision, label),
  setMovieWatched: (path, watched) => ipcRenderer.invoke("lumex:setMovieWatched", path, watched),
  resetMovieProgress: (path) => ipcRenderer.invoke("lumex:resetMovieProgress", path),
  createFolder: (name) => ipcRenderer.invoke("lumex:createFolder", name),
  renameFolder: (id, name) => ipcRenderer.invoke("lumex:renameFolder", id, name),
  deleteFolder: (id) => ipcRenderer.invoke("lumex:deleteFolder", id),
  restoreFolder: (name, paths, kind) => ipcRenderer.invoke("lumex:restoreFolder", name, paths, kind),
  setFolderMembership: (id, path, included) => ipcRenderer.invoke("lumex:setFolderMembership", id, path, included),
  onHdrPrompt: (cb) => {
    const handler = (_event: IpcRendererEvent, prompt: HdrPrompt) => cb(prompt);
    ipcRenderer.on("lumex:hdr-prompt", handler);
    return () => ipcRenderer.removeListener("lumex:hdr-prompt", handler);
  },
  respondHdrPrompt: (id, choice) => ipcRenderer.send("lumex:hdr-prompt-response", id, choice),
  setPreferences: (patch, seed) => ipcRenderer.invoke("lumex:setPreferences", patch, seed),
  getCloudState: () => ipcRenderer.invoke("lumex:getCloudState"),
  syncNow: () => ipcRenderer.invoke("lumex:syncNow"),
  onCloudState: (cb) => {
    const handler = (_event: IpcRendererEvent, change?: { reload?: unknown; progress?: unknown; watchlistChanged?: unknown }) => {
      const progress = change?.progress;
      cb({
        reload: change?.reload !== false,
        ...(progress && typeof progress === "object" && !Array.isArray(progress) ? { progress: progress as Record<string, MovieProgress | null> } : {}),
        ...(change?.watchlistChanged === true ? { watchlistChanged: true } : {}),
      });
    };
    ipcRenderer.on("lumex:cloud-state", handler);
    return () => ipcRenderer.removeListener("lumex:cloud-state", handler);
  },
  getAppInfo: () => ipcRenderer.invoke("lumex:getAppInfo"),
  getLabsSettings: () => ipcRenderer.invoke("lumex:getLabsSettings"),
  updateLabsSettings: (patch: Partial<LabsSettings>) => ipcRenderer.invoke("lumex:updateLabsSettings", patch),
  setAllLabsEnabled: (enabled: boolean) => ipcRenderer.invoke("lumex:setAllLabsEnabled", Boolean(enabled)),
  onLabsChanged: (cb: (state: LabsState) => void) => {
    const handler = (_event: IpcRendererEvent, state: LabsState) => cb(state);
    ipcRenderer.on("lumex:labs-changed", handler);
    return () => ipcRenderer.removeListener("lumex:labs-changed", handler);
  },
  onTitlebarHover: (cb) => {
    const handler = (_event: IpcRendererEvent, hovered: boolean) => cb(hovered);
    ipcRenderer.on("lumex:titlebar-hover", handler);
    return () => ipcRenderer.removeListener("lumex:titlebar-hover", handler);
  },
  getRemoteHostState: () => ipcRenderer.invoke("lumex:getRemoteHostState"),
  connectRemoteHost: (req: RemoteHostConnectRequest) => ipcRenderer.invoke("lumex:connectRemoteHost", req),
  disconnectRemoteHost: () => ipcRenderer.invoke("lumex:disconnectRemoteHost"),
  testRemoteHost: () => ipcRenderer.invoke("lumex:testRemoteHost"),
  connectSavedRemoteHost: (url: string) => ipcRenderer.invoke("lumex:connectSavedRemoteHost", url),
  forgetRemoteHost: (url: string) => ipcRenderer.invoke("lumex:forgetRemoteHost", url),
  setRemoteHostAuto: (change) => ipcRenderer.invoke("lumex:setRemoteHostAuto", change),
  onRemoteHostState: (cb) => {
    const handler = (_event: IpcRendererEvent, state: RemoteHostState) => cb(state);
    ipcRenderer.on("lumex:remoteHostState", handler);
    return () => ipcRenderer.removeListener("lumex:remoteHostState", handler);
  },
  getLibrary: () => ipcRenderer.invoke("lumex:getLibrary"),
  syncDrive: () => ipcRenderer.invoke("lumex:syncDrive"),
  getMeta: () => ipcRenderer.invoke("lumex:getMeta"),
  reprobeMovie: (relPath: string) => ipcRenderer.invoke("lumex:reprobeMovie", relPath),
  getPosters: () => ipcRenderer.invoke("lumex:getPosters"),
  searchPosters: (query: string, year?: string) =>
    ipcRenderer.invoke("lumex:searchPosters", query, year),
  searchTmdbMovies: (query: string) => ipcRenderer.invoke("lumex:searchTmdbMovies", query),
  searchTmdbShows: (query: string) => ipcRenderer.invoke("lumex:searchTmdbShows", query),
  getTmdbImdbId: (tmdbId: number) => ipcRenderer.invoke("lumex:getTmdbImdbId", tmdbId),
  getDiscoverSettings: () => ipcRenderer.invoke("lumex:getDiscoverSettings"),
  updateDiscoverSettings: (patch: { enabled?: boolean }) =>
    ipcRenderer.invoke("lumex:updateDiscoverSettings", patch),
  getDiscoverSuggestions: (opts?: { refresh?: boolean }) =>
    ipcRenderer.invoke("lumex:getDiscoverSuggestions", opts),
  getSimilarMovies: (tmdbId: number) => ipcRenderer.invoke("lumex:getSimilarMovies", tmdbId),
  getDiscoverFeedback: () => ipcRenderer.invoke("lumex:getDiscoverFeedback"),
  setDiscoverFeedback: (req: DiscoverFeedbackRequest) =>
    ipcRenderer.invoke("lumex:setDiscoverFeedback", req),
  clearDiscoverFeedback: (tmdbId: number) =>
    ipcRenderer.invoke("lumex:clearDiscoverFeedback", tmdbId),
  getWatchlist: () => ipcRenderer.invoke("lumex:getWatchlist"),
  addToWatchlist: (req: WatchlistAddRequest) => ipcRenderer.invoke("lumex:addToWatchlist", req),
  removeFromWatchlist: (id: string) => ipcRenderer.invoke("lumex:removeFromWatchlist", id),
  reorderWatchlist: (orderedIds: string[]) => ipcRenderer.invoke("lumex:reorderWatchlist", orderedIds),
  getMovieDescription: (title, year, poster, browseOnly, moviePath) =>
    ipcRenderer.invoke("lumex:getMovieDescription", title, year, poster, browseOnly === true, typeof moviePath === "string" ? moviePath : undefined),
  getShowDescription: (show, year, browseOnly) => ipcRenderer.invoke("lumex:getShowDescription", show, year, browseOnly === true),
  getShowEpisodes: (show, year, browseOnly) => ipcRenderer.invoke("lumex:getShowEpisodes", show, year, browseOnly === true),
  getAddedShows: () => ipcRenderer.invoke("lumex:getAddedShows"),
  setShowAdded: (show, added) => ipcRenderer.invoke("lumex:setShowAdded", show, added === true),
  setMediaClassification: (entries) => ipcRenderer.invoke("lumex:setMediaClassification", entries),
  getImdbRating: (titleId, browseOnly) => ipcRenderer.invoke("lumex:getImdbRating", titleId, browseOnly === true),
  getSpace: (refresh?: boolean) => ipcRenderer.invoke("lumex:getSpace", Boolean(refresh)),
  getJobs: () => ipcRenderer.invoke("lumex:getJobs"),
  getDriveActivity: () => ipcRenderer.invoke("lumex:getDriveActivity"),
  getActivePlayback: () => ipcRenderer.invoke("lumex:getActivePlayback"),
  controlPlayback: (id, action, positionSec) => ipcRenderer.invoke("lumex:controlPlayback", id, action, positionSec),
  onPlaybackOpening: (cb: (path: string) => void) => {
    const handler = (_event: IpcRendererEvent, relPath: string) => cb(relPath);
    ipcRenderer.on("lumex:playback-opening", handler);
    return () => ipcRenderer.removeListener("lumex:playback-opening", handler);
  },
  onNavigateBack: (cb: () => void) => {
    ipcRenderer.on("lumex:navigate-back", () => cb());
  },
  playMovie: (relPath: string, opts?: { resume?: boolean }) => ipcRenderer.invoke("lumex:playMovie", relPath, opts),
  ensureStream: (relPath?: string) => ipcRenderer.invoke("lumex:ensureStream", relPath),
  prewarmStream: () => ipcRenderer.invoke("lumex:prewarmStream"),
  prefetchMovie: (relPath: string, reason?: "page" | "hover" | "peek") =>
    ipcRenderer.invoke("lumex:prefetchMovie", relPath, reason),
  cancelMoviePrefetch: (relPath?: string) =>
    ipcRenderer.invoke("lumex:cancelMoviePrefetch", relPath),
  prefetchContinueWatching: () => ipcRenderer.invoke("lumex:prefetchContinueWatching"),
  getDriveThroughput: () => ipcRenderer.invoke("lumex:getDriveThroughput"),
  removeFromCache: (relPath: string) => ipcRenderer.invoke("lumex:removeFromCache", relPath),
  archiveMovie: (relPath: string, archived: boolean) =>
    ipcRenderer.invoke("lumex:archiveMovie", relPath, archived),
  setMovieFavorite: (relPath: string, favorite: boolean) =>
    ipcRenderer.invoke("lumex:setMovieFavorite", relPath, favorite),
  getMovieMarkers: (relPath: string) => ipcRenderer.invoke("lumex:getMovieMarkers", relPath),
  setMovieMarkers: (relPath: string, markers: unknown) =>
    ipcRenderer.invoke("lumex:setMovieMarkers", relPath, markers),
  deleteMovie: (relPath: string, permanent?: boolean) =>
    ipcRenderer.invoke("lumex:deleteMovie", relPath, Boolean(permanent)),
  listStorage: () => ipcRenderer.invoke("lumex:listStorage"),
  deleteStorage: (paths: string[], permanent?: boolean) =>
    ipcRenderer.invoke("lumex:deleteStorage", paths, Boolean(permanent)),
  cleanMovie: (relPath: string) => ipcRenderer.invoke("lumex:cleanMovie", relPath),
  getMediaAiStatus: () => ipcRenderer.invoke("lumex:getMediaAiStatus"),
  setMediaAiUrl: (url: string) => ipcRenderer.invoke("lumex:setMediaAiUrl", url),
  getTrackLanguages: () => ipcRenderer.invoke("lumex:getTrackLanguages"),
  setTrackLanguages: (patch) => ipcRenderer.invoke("lumex:setTrackLanguages", patch),
  getTrackReview: () => ipcRenderer.invoke("lumex:getTrackReview"),
  scanTracks: (relPath?: string) => ipcRenderer.invoke("lumex:scanTracks", relPath),
  cancelTrackScan: () => ipcRenderer.invoke("lumex:cancelTrackScan"),
  getTrackSnippet: (id, type, ordinal, index) => ipcRenderer.invoke("lumex:getTrackSnippet", id, type, ordinal, index),
  decideTrack: (id, type, ordinal, decision) => ipcRenderer.invoke("lumex:decideTrack", id, type, ordinal, decision),
  decideSubtitle: (id, decision) => ipcRenderer.invoke("lumex:decideSubtitle", id, decision),
  convertPictureSubtitles: (relPath: string) => ipcRenderer.invoke("lumex:convertPictureSubtitles", relPath),
  dismissTrackReview: (id: string) => ipcRenderer.invoke("lumex:dismissTrackReview", id),
  applyTrackReview: (id: string) => ipcRenderer.invoke("lumex:applyTrackReview", id),
  cleanReadyTracks: (relPath?: string) => ipcRenderer.invoke("lumex:cleanReadyTracks", relPath),
  getTitleReview: () => ipcRenderer.invoke("lumex:getTitleReview"),
  scanMessyTitles: (relPath?: string | string[]) => ipcRenderer.invoke("lumex:scanMessyTitles", relPath),
  cancelTitleScan: () => ipcRenderer.invoke("lumex:cancelTitleScan"),
  applyTitleReview: (id: string, tmdbId?: number) => ipcRenderer.invoke("lumex:applyTitleReview", id, tmdbId),
  applyAllVerifiedTitles: () => ipcRenderer.invoke("lumex:applyAllVerifiedTitles"),
  dismissTitleReview: (id: string) => ipcRenderer.invoke("lumex:dismissTitleReview", id),
  getFranchiseReview: () => ipcRenderer.invoke("lumex:getFranchiseReview"),
  scanFranchises: () => ipcRenderer.invoke("lumex:scanFranchises"),
  cancelFranchiseScan: () => ipcRenderer.invoke("lumex:cancelFranchiseScan"),
  applyFranchise: (id: string) => ipcRenderer.invoke("lumex:applyFranchise", id),
  applyAllFranchises: () => ipcRenderer.invoke("lumex:applyAllFranchises"),
  dismissFranchise: (id: string) => ipcRenderer.invoke("lumex:dismissFranchise", id),
  getFolderCollection: (folderId: string) => ipcRenderer.invoke("lumex:getFolderCollection", folderId),
  getSubtitleAppearance: () => ipcRenderer.invoke("lumex:getSubtitleAppearance"),
  setSubtitleAppearance: (value: { scale: number; yellow: boolean; background: boolean }) =>
    ipcRenderer.invoke("lumex:setSubtitleAppearance", value),
  getVideoQuality: () => ipcRenderer.invoke("lumex:getVideoQuality"),
  setVideoQuality: (high: boolean) => ipcRenderer.invoke("lumex:setVideoQuality", high),
  copyUrl: (req: CopyUrlRequest) => ipcRenderer.invoke("lumex:copyUrl", req),
  downloadMovie: (relPath, choice) => ipcRenderer.invoke("lumex:downloadMovie", relPath, choice),
  uploadFiles: (req: UploadFilesRequest) => ipcRenderer.invoke("lumex:uploadFiles", req),
  listSourceRemotes: () => ipcRenderer.invoke("lumex:listSourceRemotes"),
  getSetupState: () => ipcRenderer.invoke("lumex:getSetupState"),
  setupDetectRclone: () => ipcRenderer.invoke("lumex:setupDetectRclone"),
  setupCheckRemote: () => ipcRenderer.invoke("lumex:setupCheckRemote"),
  setupTestRemote: () => ipcRenderer.invoke("lumex:setupTestRemote"),
  setupFinish: (outcome) => ipcRenderer.invoke("lumex:setupFinish", outcome),
  getTmdbKeyStatus: () => ipcRenderer.invoke("lumex:getTmdbKeyStatus"),
  saveTmdbKey: (key: string) => ipcRenderer.invoke("lumex:saveTmdbKey", key),
  removeTmdbKey: () => ipcRenderer.invoke("lumex:removeTmdbKey"),
  onTmdbKeyChanged: (cb) => {
    const handler = (_event: IpcRendererEvent, status: TmdbKeyStatus) => cb(status);
    ipcRenderer.on("lumex:tmdb-key-changed", handler);
    return () => ipcRenderer.removeListener("lumex:tmdb-key-changed", handler);
  },
  getSyncConnection: () => ipcRenderer.invoke("lumex:getSyncConnection"),
  testSyncConnection: (connection) => ipcRenderer.invoke("lumex:testSyncConnection", connection),
  saveSyncConnection: (connection) => ipcRenderer.invoke("lumex:saveSyncConnection", connection),
  removeSyncConnection: () => ipcRenderer.invoke("lumex:removeSyncConnection"),
  listCloudRemotes: () => ipcRenderer.invoke("lumex:listCloudRemotes"),
  chooseCloudRemote: (name: string) => ipcRenderer.invoke("lumex:chooseCloudRemote", name),
  listSourceRemoteVideos: (sourceRemote: string, subpath?: string) =>
    ipcRenderer.invoke("lumex:listSourceRemoteVideos", sourceRemote, subpath),
  importFromCloud: (req: ImportCloudRequest) => ipcRenderer.invoke("lumex:importFromCloud", req),
  pickFilesToUpload: () => ipcRenderer.invoke("lumex:pickFilesToUpload"),
  addLocalMovies: (req: AddLocalMoviesRequest) => ipcRenderer.invoke("lumex:addLocalMovies", req),
  pickLocalFiles: () => ipcRenderer.invoke("lumex:pickLocalFiles"),
  pickLocalFolder: () => ipcRenderer.invoke("lumex:pickLocalFolder"),
  cancelJob: (jobId: string) => ipcRenderer.invoke("lumex:cancelJob", jobId),
  setJobPaused: (jobId: string, paused: boolean) => ipcRenderer.invoke("lumex:setJobPaused", jobId, paused),
  dismissJob: (jobId: string) => ipcRenderer.invoke("lumex:dismissJob", jobId),
  renameMovie: (req: RenameRequest) => ipcRenderer.invoke("lumex:renameMovie", req),
  copyText: (text: string) => ipcRenderer.invoke("lumex:copyText", text),
  openDataDir: () => ipcRenderer.invoke("lumex:openDataDir"),
  answerQuitPrompt: (choice: "keep" | "quit" | "background") => ipcRenderer.invoke("lumex:answerQuitPrompt", choice),
  onConfirmQuit: (cb: (request: { canBackground: boolean; hasTransfers: boolean; hasBrowserShare: boolean }) => void) => {
    const handler = (
      _event: IpcRendererEvent,
      request: { canBackground?: unknown; hasTransfers?: unknown; hasBrowserShare?: unknown },
    ) => {
      try {
        cb({
          canBackground: Boolean(request?.canBackground),
          hasTransfers: Boolean(request?.hasTransfers),
          hasBrowserShare: Boolean(request?.hasBrowserShare),
        });
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("lumex:confirm-quit", handler);
    return () => {
      ipcRenderer.removeListener("lumex:confirm-quit", handler);
    };
  },
  getUpdateState: () => ipcRenderer.invoke("lumex:getUpdateState"),
  checkForUpdates: () => ipcRenderer.invoke("lumex:checkForUpdates"),
  downloadUpdate: () => ipcRenderer.invoke("lumex:downloadUpdate"),
  installUpdate: () => ipcRenderer.invoke("lumex:installUpdate"),
  openReleasePage: () => ipcRenderer.invoke("lumex:openReleasePage"),
  onMenuAction: (cb: (action: string) => void) => {
    const handler = (_event: IpcRendererEvent, action: string) => {
      try {
        cb(String(action || ""));
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("lumex:menu-action", handler);
    return () => {
      ipcRenderer.removeListener("lumex:menu-action", handler);
    };
  },
  onUpdateState: (cb: (state: UpdateState) => void) => {
    const handler = (_event: IpcRendererEvent, state: UpdateState) => {
      try {
        cb(state);
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("lumex:update-state", handler);
    return () => {
      ipcRenderer.removeListener("lumex:update-state", handler);
    };
  },
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
};

contextBridge.exposeInMainWorld("lumex", api);
