import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type {
  AddLocalMoviesRequest,
  CopyUrlRequest,
  DlnaDeviceDecision,
  DlnaSettings,
  DlnaStartOptions,
  DlnaState,
  GWatchBridge,
  HdrPrompt,
  RenameRequest,
  UpdateState,
  UploadFilesRequest,
} from "../shared/types";

const api: GWatchBridge = {
  windowAction: (action) => ipcRenderer.invoke("gwatch:windowAction", action),
  onWindowFullscreen: (cb) => {
    const handler = (_event: IpcRendererEvent, fullscreen: boolean) => cb(fullscreen);
    ipcRenderer.on("gwatch:window-fullscreen", handler);
    return () => ipcRenderer.removeListener("gwatch:window-fullscreen", handler);
  },
  getDlnaState: () => ipcRenderer.invoke("gwatch:getDlnaState"),
  setDlnaRunning: (running: boolean, options?: string | DlnaStartOptions) =>
    ipcRenderer.invoke("gwatch:setDlnaRunning", running, options),
  onDlnaState: (cb) => {
    const handler = (_event: IpcRendererEvent, state: DlnaState) => cb(state);
    ipcRenderer.on("gwatch:dlna-state", handler);
    return () => ipcRenderer.removeListener("gwatch:dlna-state", handler);
  },
  getDlnaSettings: () => ipcRenderer.invoke("gwatch:getDlnaSettings"),
  getPlaybackCacheLimitGiB: () => ipcRenderer.invoke("gwatch:getPlaybackCacheLimitGiB"),
  setPlaybackCacheLimitGiB: (limitGiB) => ipcRenderer.invoke("gwatch:setPlaybackCacheLimitGiB", limitGiB),
  updateDlnaSettings: (patch: Partial<DlnaSettings>) =>
    ipcRenderer.invoke("gwatch:updateDlnaSettings", patch),
  respondDlnaDevice: (ip: string, decision: DlnaDeviceDecision, label?: string) =>
    ipcRenderer.invoke("gwatch:respondDlnaDevice", ip, decision, label),
  setMovieWatched: (path, watched) => ipcRenderer.invoke("gwatch:setMovieWatched", path, watched),
  resetMovieProgress: (path) => ipcRenderer.invoke("gwatch:resetMovieProgress", path),
  createFolder: (name) => ipcRenderer.invoke("gwatch:createFolder", name),
  renameFolder: (id, name) => ipcRenderer.invoke("gwatch:renameFolder", id, name),
  deleteFolder: (id) => ipcRenderer.invoke("gwatch:deleteFolder", id),
  setFolderMembership: (id, path, included) => ipcRenderer.invoke("gwatch:setFolderMembership", id, path, included),
  onHdrPrompt: (cb) => {
    const handler = (_event: IpcRendererEvent, prompt: HdrPrompt) => cb(prompt);
    ipcRenderer.on("gwatch:hdr-prompt", handler);
    return () => ipcRenderer.removeListener("gwatch:hdr-prompt", handler);
  },
  respondHdrPrompt: (id, choice) => ipcRenderer.send("gwatch:hdr-prompt-response", id, choice),
  getPreferences: () => ipcRenderer.invoke("gwatch:getPreferences"),
  setPreferences: (patch, seed) => ipcRenderer.invoke("gwatch:setPreferences", patch, seed),
  getCloudState: () => ipcRenderer.invoke("gwatch:getCloudState"),
  syncNow: () => ipcRenderer.invoke("gwatch:syncNow"),
  onCloudState: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("gwatch:cloud-state", handler);
    return () => ipcRenderer.removeListener("gwatch:cloud-state", handler);
  },
  getAppInfo: () => ipcRenderer.invoke("gwatch:getAppInfo"),
  onTitlebarHover: (cb) => {
    const handler = (_event: IpcRendererEvent, hovered: boolean) => cb(hovered);
    ipcRenderer.on("gwatch:titlebar-hover", handler);
    return () => ipcRenderer.removeListener("gwatch:titlebar-hover", handler);
  },
  getLibrary: () => ipcRenderer.invoke("gwatch:getLibrary"),
  syncDrive: () => ipcRenderer.invoke("gwatch:syncDrive"),
  getMeta: () => ipcRenderer.invoke("gwatch:getMeta"),
  getPosters: () => ipcRenderer.invoke("gwatch:getPosters"),
  searchPosters: (query: string, year?: string) =>
    ipcRenderer.invoke("gwatch:searchPosters", query, year),
  getSpace: (refresh?: boolean) => ipcRenderer.invoke("gwatch:getSpace", Boolean(refresh)),
  getJobs: () => ipcRenderer.invoke("gwatch:getJobs"),
  getDriveActivity: () => ipcRenderer.invoke("gwatch:getDriveActivity"),
  getActivePlayback: () => ipcRenderer.invoke("gwatch:getActivePlayback"),
  controlPlayback: (id, action, positionSec) => ipcRenderer.invoke("gwatch:controlPlayback", id, action, positionSec),
  onPlaybackOpening: (cb: (path: string) => void) => {
    const handler = (_event: IpcRendererEvent, relPath: string) => cb(relPath);
    ipcRenderer.on("gwatch:playback-opening", handler);
    return () => ipcRenderer.removeListener("gwatch:playback-opening", handler);
  },
  playMovie: (relPath: string) => ipcRenderer.invoke("gwatch:playMovie", relPath),
  ensureStream: (relPath?: string) => ipcRenderer.invoke("gwatch:ensureStream", relPath),
  removeFromCache: (relPath: string) => ipcRenderer.invoke("gwatch:removeFromCache", relPath),
  archiveMovie: (relPath: string, archived: boolean) =>
    ipcRenderer.invoke("gwatch:archiveMovie", relPath, archived),
  deleteMovie: (relPath: string, permanent?: boolean) =>
    ipcRenderer.invoke("gwatch:deleteMovie", relPath, Boolean(permanent)),
  cleanMovie: (relPath: string) => ipcRenderer.invoke("gwatch:cleanMovie", relPath),
  copyUrl: (req: CopyUrlRequest) => ipcRenderer.invoke("gwatch:copyUrl", req),
  uploadFiles: (req: UploadFilesRequest) => ipcRenderer.invoke("gwatch:uploadFiles", req),
  pickFilesToUpload: () => ipcRenderer.invoke("gwatch:pickFilesToUpload"),
  addLocalMovies: (req: AddLocalMoviesRequest) => ipcRenderer.invoke("gwatch:addLocalMovies", req),
  pickLocalFiles: () => ipcRenderer.invoke("gwatch:pickLocalFiles"),
  pickLocalFolder: () => ipcRenderer.invoke("gwatch:pickLocalFolder"),
  showInFolder: (localPath: string) => ipcRenderer.invoke("gwatch:showInFolder", localPath),
  cancelJob: (jobId: string) => ipcRenderer.invoke("gwatch:cancelJob", jobId),
  setJobPaused: (jobId: string, paused: boolean) => ipcRenderer.invoke("gwatch:setJobPaused", jobId, paused),
  dismissJob: (jobId: string) => ipcRenderer.invoke("gwatch:dismissJob", jobId),
  renameMovie: (req: RenameRequest) => ipcRenderer.invoke("gwatch:renameMovie", req),
  copyText: (text: string) => ipcRenderer.invoke("gwatch:copyText", text),
  openDataDir: () => ipcRenderer.invoke("gwatch:openDataDir"),
  quitApp: () => ipcRenderer.invoke("gwatch:quitApp"),
  getUpdateState: () => ipcRenderer.invoke("gwatch:getUpdateState"),
  checkForUpdates: () => ipcRenderer.invoke("gwatch:checkForUpdates"),
  downloadUpdate: () => ipcRenderer.invoke("gwatch:downloadUpdate"),
  installUpdate: () => ipcRenderer.invoke("gwatch:installUpdate"),
  openReleasePage: () => ipcRenderer.invoke("gwatch:openReleasePage"),
  onMenuAction: (cb: (action: string) => void) => {
    const handler = (_event: IpcRendererEvent, action: string) => {
      try {
        cb(String(action || ""));
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("gwatch:menu-action", handler);
    return () => {
      ipcRenderer.removeListener("gwatch:menu-action", handler);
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
    ipcRenderer.on("gwatch:update-state", handler);
    return () => {
      ipcRenderer.removeListener("gwatch:update-state", handler);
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

contextBridge.exposeInMainWorld("gwatch", api);
