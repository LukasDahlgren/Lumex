import fs from "node:fs";
import path from "node:path";
import {
  app,
  dialog,
  BrowserWindow,
  Menu,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  screen,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { getDataDir, getWindowStatePath } from "./config";
import { isAllowedRendererUrl, registerIpcHandlers, stopSharingPowerSaveBlocker } from "./ipc";
import type { BrowserAccessMode } from "../shared/types";
import type { HostAction } from "../shared/sharing-panel";
import type { SharingController } from "./ipc/sharing";
import { playMovieFromUpNext } from "./ipc/playback";
import {
  buildQuitConfirmContent,
  enableBrowserShareWithRetry,
  browserAccessArg,
  hasBrowserShareArg,
  hasQuitArg,
  hasShowWindowArg,
  stopBrowserShareForQuit,
  type QuitConfirmRequest,
} from "./browser-share-lifecycle";
import { setDriveThroughputBusyCheck } from "./drive-throughput";
import { stopDlnaServer } from "./dlna";
import { stopWebShare } from "./web-share";
import {
  startHostCacheFilling,
  closeWebShareViewerNow,
  isWebShareViewerEnabled,
  notifyWebShareCloudChange,
  stopWebShareHostMdns,
} from "./web-share-host";
import { flushDiscoverCache } from "./discover-cache";
import { checkNewMovieForFranchise, startFranchiseFiling } from "./franchise-detector";
import { flushDriveActivity, getDriveActivity } from "./drive-activity";
import { macProfileEnabled, startMacProfile } from "./mac-profile";
import { startWindowsProfile, windowsProfileEnabled } from "./windows-profile";
import {
  disconnectJobWorker,
  getMergedJobs,
  hasActiveJobs,
  hasRunningTransfers,
  initJobWorker,
  setMovieAddedListener,
  isExternalJobWorkerEnabled,
  notifyPlaybackActiveChanged,
  setJobsChangeListener,
  startCleanRecovery,
  startDeepCleanQueue,
  stopAllJobs,
} from "./jobs";
import {
  setPlayerQuitHandler,
  setPlayerWindowHandlers,
  hasActivePlayers,
  macProfilePlayers,
  windowsProfilePlayers,
  stopAllPlayers,
  stopFailedPlayback,
  stopResumedPlayback,
  prewarmNativePlayer,
  prewarmWindowsPlayer,
  warmWindowsPlayerShaders,
  restoreActivePlayerWindows,
} from "./player";
import { closePlaybackProxy, getPrefetchCacheMemoryBytes, getStreamPid, getStreamPort, sampleStreamDriveReads, startStreamIdleWatchdog, stopStreamIdleWatchdog, stopStreamServer, setPlaybackStreamErrorListener, setStreamServerStartedListener, setUnindexedPlaybackListener } from "./rclone";
import { startRemoteHostPicker, stopRemoteHostPicker } from "./ipc/remote-host";
import { closeRemoteHost, getRemoteHostState, suspendRemoteHost } from "./remote-host";
import { isLabEnabled, onLabsChanged } from "./labs";
import { openHostCache } from "./web-share-host-cache-service";
import { cancelAllSpeculativePrefetches, prefetchNextEpisode, scheduleContinueWatchingPrefetch, setPrefetchBatteryCheck } from "./playback-prefetch";
import { invalidateWindowsHdrCache } from "./windows-hdr";
import { invalidateMacHdrCache } from "./mac-hdr";
import { prewarmDarwinMetalCacheDir } from "./native-mac-player";
import { loadAllCaches } from "./store";
import { refreshCloudOnFocus, startCloudSync, stopCloudSync } from "./cloud-sync";
import { setPlaybackDiagnosticVersion } from "./playback-diagnostics";
import { lastPlaybackRequestAt } from "./playback-trace";
import { diagnosticLog } from "./diagnostic-log";
import { writeJsonAtomic } from "./json-file";
import { createTray, destroyTray, popupTrayContextMenu, refreshTrayMenu, resolveIconPath, updateTrayBrowserShare, updateTrayTooltip } from "./tray";
import { registerRemoteControlHost, syncRemoteControlLabState } from "./remote-control";
import { startLocalControl, stopLocalControl } from "./local-control";
import { destroySharingPanel, getLocalSharing, initNativeSharingMenu, runSharingAction, setNativeSharingMenuTooltip, startSharingPanelWatch, toggleSharingPanel } from "./sharing-panel";
import { destroySharedNativeMacPlayerHost } from "./native-mac-player-host";
import { checkForUpdates, initAutoUpdater, stopAutoUpdater } from "./updater";
import { sweepStaleWindowsWorkspaces } from "./windows-media-sandbox";
import { protectWindowsStartupPaths } from "./windows-private-paths";

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

const DEFAULT_WIDTH = 1380;
const DEFAULT_HEIGHT = 920;
const MIN_WIDTH = 860;
const MIN_HEIGHT = 600;
const DEFAULT_ZOOM_FACTOR = process.platform === "win32" ? 1.08 : 0.92;

let mainWindow: BrowserWindow | null = null;
let sharingController: SharingController | null = null;
let browserShareAutoStartInFlight: Promise<void> | null = null;
let browserShareTrayToggleInFlight = false;
let windowsPlayerPrewarmed = false;
let isQuitting = false;
let cleanedUp = false;
let closePromptOpen = false;
let hiddenForPlayback = false;
let saveBoundsTimer: NodeJS.Timeout | null = null;
let displayHdrListenersRegistered = false;

function ensureDisplayHdrListeners(): void {
  if (displayHdrListenersRegistered) return;
  displayHdrListenersRegistered = true;
  if (process.platform === "win32") {
    const mainWindowHandle = (): Buffer | undefined =>
      mainWindow && !mainWindow.isDestroyed() ? mainWindow.getNativeWindowHandle() : undefined;
    screen.on("display-added", () => invalidateWindowsHdrCache(mainWindowHandle()));
    screen.on("display-removed", () => invalidateWindowsHdrCache(mainWindowHandle()));
    screen.on("display-metrics-changed", (_event, _display, changedMetrics) => {
      if (changedMetrics.length === 1 && changedMetrics[0] === "workArea") return;
      invalidateWindowsHdrCache(mainWindowHandle());
    });
    powerMonitor.on("resume", () => invalidateWindowsHdrCache(mainWindowHandle()));
  } else if (process.platform === "darwin") {
    prewarmDarwinMetalCacheDir();
    screen.on("display-added", () => invalidateMacHdrCache());
    screen.on("display-removed", () => invalidateMacHdrCache());
    screen.on("display-metrics-changed", () => invalidateMacHdrCache());
  }
}

const START_IN_BROWSER_SHARE_MODE = hasBrowserShareArg(process.argv);
const HIDE_WINDOW_ON_STARTUP = START_IN_BROWSER_SHARE_MODE && !hasShowWindowArg(process.argv);

function scheduleWindowsPlayerPrewarmOnce(): void {
  if (windowsPlayerPrewarmed) return;
  windowsPlayerPrewarmed = true;
  // Let the library finish opening before the background Windows player starts.
  setTimeout(() => { if (!isQuitting) prewarmWindowsPlayer(); }, 5000).unref();
  scheduleShaderWarmup();
}

/** Compile the player's shaders while nothing plays; returns at once when they are already saved. */
function scheduleShaderWarmup(): void {
  if (process.platform !== "win32") return;
  setTimeout(() => {
    if (isQuitting) return;
    const { size, scaleFactor, colorSpace } = screen.getPrimaryDisplay();
    warmWindowsPlayerShaders(JSON.stringify([size.width, size.height, scaleFactor, colorSpace]));
  }, 12_000).unref();
}

function startBrowserShareInBackground(reason: "startup" | "second-instance"): void {
  if (!sharingController || isQuitting || isWebShareViewerEnabled() || browserShareAutoStartInFlight) return;
  const controller = sharingController;
  browserShareAutoStartInFlight = enableBrowserShareWithRetry(
    {
      isViewerEnabled: isWebShareViewerEnabled,
      enableViewer: () => controller.setBrowserShareEnabled(true),
      isStopped: () => isQuitting || cleanedUp,
      log: (msg) => diagnosticLog("app", `${msg} (${reason})`),
    },
    { maxWaitMs: 30_000, intervalMs: 1_000 },
  )
    .then((result) => {
      if (!result.ok && !result.cancelled) {
        console.warn(`[browser-share] Could not enable browser access on ${reason}: ${result.message || "unknown error"}`);
      }
    })
    .finally(() => {
      browserShareAutoStartInFlight = null;
    });
}

async function toggleBrowserShareFromTray(): Promise<void> {
  if (!sharingController || browserShareTrayToggleInFlight || isQuitting) return;
  browserShareTrayToggleInFlight = true;
  try {
    const nextEnabled = !isWebShareViewerEnabled();
    const result = await sharingController.setBrowserShareEnabled(nextEnabled);
    if (!result.ok) {
      const detail = result.message || (nextEnabled ? "Could not start browser access." : "Could not stop browser access.");
      diagnosticLog("app", `[BrowserShare] Tray toggle failed: ${detail}`);
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
        void dialog.showMessageBox(mainWindow, {
          type: "warning",
          title: "Browser access",
          message: detail,
          buttons: ["OK"],
        });
      } else {
        void dialog.showMessageBox({
          type: "warning",
          title: "Browser access",
          message: detail,
          buttons: ["OK"],
        });
      }
    }
  } finally {
    browserShareTrayToggleInFlight = false;
  }
}

function loadWindowState(): WindowState {
  const fallback = getDefaultCenteredState();
  try {
    const statePath = getWindowStatePath();
    if (!fs.existsSync(statePath)) {
      return fallback;
    }
    const raw = JSON.parse(fs.readFileSync(statePath, "utf-8")) as Partial<WindowState>;
    const width = Math.max(MIN_WIDTH, Math.round(Number(raw.width) || DEFAULT_WIDTH));
    const height = Math.max(MIN_HEIGHT, Math.round(Number(raw.height) || DEFAULT_HEIGHT));
    const isMaximized = Boolean(raw.isMaximized);

    const hasPos = typeof raw.x === "number" && Number.isFinite(raw.x) && typeof raw.y === "number" && Number.isFinite(raw.y);
    if (!hasPos) {
      return { width, height, isMaximized };
    }

    const x = Math.round(raw.x as number);
    const y = Math.round(raw.y as number);

    if (isBoundsVisibleOnDisplays({ x, y, width, height })) {
      return { x, y, width, height, isMaximized };
    }
  } catch {
    // Ignore corrupt state file and fall back to centered defaults
  }
  return fallback;
}

function getDefaultCenteredState(): WindowState {
  try {
    const workArea = screen.getPrimaryDisplay().workArea;
    const width = Math.min(DEFAULT_WIDTH, Math.max(MIN_WIDTH, workArea.width - 40));
    const height = Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, workArea.height - 40));
    const x = Math.round(workArea.x + Math.max(0, (workArea.width - width) / 2));
    const y = Math.round(workArea.y + Math.max(0, (workArea.height - height) / 2));
    return { x, y, width, height, isMaximized: false };
  } catch {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: false };
  }
}

function isBoundsVisibleOnDisplays(bounds: { x: number; y: number; width: number; height: number }): boolean {
  try {
    const displays = screen.getAllDisplays();
    if (!displays.length) return true;
    return displays.some((display) => {
      const wa = display.workArea;
      const overlapX = Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x);
      const overlapY = Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y);
      const titleBarVisible = bounds.y >= wa.y - 20 && bounds.y < wa.y + wa.height - 50;
      return overlapX >= 140 && overlapY >= 80 && titleBarVisible;
    });
  } catch {
    return true;
  }
}

function saveWindowState(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  try {
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    const state: WindowState = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(MIN_WIDTH, bounds.width),
      height: Math.max(MIN_HEIGHT, bounds.height),
      isMaximized,
    };
    writeJsonAtomic(getWindowStatePath(), state);
  } catch {
    // Best effort persistence
  }
}

function scheduleSaveWindowState(win: BrowserWindow): void {
  if (saveBoundsTimer) {
    clearTimeout(saveBoundsTimer);
  }
  saveBoundsTimer = setTimeout(() => {
    saveBoundsTimer = null;
    if (!win.isDestroyed()) {
      saveWindowState(win);
    }
  }, 300);
}

function focusMainWindow(win: BrowserWindow): void {
  if (process.platform === "win32") {
    // Bypass Windows' foreground lock when restoring after an external process exits or on second-instance.
    win.setAlwaysOnTop(true);
    win.moveTop();
    win.focus();
    win.setAlwaysOnTop(false);
  } else {
    win.focus();
  }
}

function showMainWindow(): void {
  hiddenForPlayback = false;
  if (!mainWindow || mainWindow.isDestroyed()) {
    const win = createMainWindow();
    focusMainWindow(win);
    void restoreActivePlayerWindows();
    return;
  }
  if (process.platform === "win32") {
    mainWindow.setSkipTaskbar(false);
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  focusMainWindow(mainWindow);
  void restoreActivePlayerWindows();
  refreshTrayMenu();
}

function hideMainWindowForPlayback(): void {
  cancelWorkAfterLibraryRestore();
  // Keep the library out of the Windows taskbar/Alt-Tab switcher while it stays open
  // behind the player. On macOS the library stays visible behind the player.
  if (process.platform !== "win32" || isQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  hiddenForPlayback = true;
  mainWindow.setSkipTaskbar(true);
  refreshTrayMenu();
}

function restoreMainWindowAfterPlayback(): void {
  const port = getStreamPort();
  if (port > 0 && !isQuitting) prewarmNativePlayer(port);
  if (!isQuitting) runAfterLibraryRestore(prewarmWindowsPlayer);
  scheduleShaderWarmup();
  if (!hiddenForPlayback) return;
  hiddenForPlayback = false;
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (process.platform === "win32") {
    mainWindow.setSkipTaskbar(false);
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  focusMainWindow(mainWindow);
  refreshTrayMenu();
}

/*
 * On Windows, closing the player uncovers the translucent (acrylic) library, which repaints in full
 * while it catches up on the movie's progress. Starting the next hidden player and the Continue
 * Watching prefetch (Drive reads through this process) in the same seconds stacked their CPU onto
 * that repaint, so they wait until it has settled. macOS keeps its immediate timing.
 */
const LIBRARY_RESTORE_SETTLE_MS = 3000;
let afterRestoreTimer: NodeJS.Timeout | null = null;
let afterRestoreTasks: Array<() => void> = [];
let afterRestoreSince = 0;

function runAfterLibraryRestore(task: () => void): void {
  if (process.platform !== "win32") {
    task();
    return;
  }
  if (!afterRestoreTasks.includes(task)) afterRestoreTasks.push(task);
  if (afterRestoreTimer) clearTimeout(afterRestoreTimer);
  afterRestoreSince = performance.now();
  afterRestoreTimer = setTimeout(() => {
    afterRestoreTimer = null;
    const tasks = afterRestoreTasks;
    afterRestoreTasks = [];
    // A Play since the close prepares its own player and prefetch; idle work would compete with it.
    const playRequestedAt = lastPlaybackRequestAt();
    if (isQuitting || hasActivePlayers() || (playRequestedAt !== undefined && playRequestedAt >= afterRestoreSince)) return;
    for (const run of tasks) {
      try { run(); } catch { /* Best-effort idle work. */ }
    }
  }, LIBRARY_RESTORE_SETTLE_MS);
  afterRestoreTimer.unref?.();
}

function cancelWorkAfterLibraryRestore(): void {
  if (afterRestoreTimer) clearTimeout(afterRestoreTimer);
  afterRestoreTimer = null;
  afterRestoreTasks = [];
}

function restoreMinimizedMainWindowForPlayback(): void {
  if (process.platform !== "win32" || isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isMinimized()) return;
  mainWindow.restore();
  void restoreActivePlayerWindows();
}

function toggleMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) {
    mainWindow.hide();
    refreshTrayMenu();
  } else {
    showMainWindow();
  }
}

function sendMenuAction(action: string): void {
  showMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.webContents.isLoadingMainFrame()) {
    mainWindow.webContents.once("did-finish-load", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("lumex:menu-action", action);
      }
    });
    return;
  }
  mainWindow.webContents.send("lumex:menu-action", action);
}

function requestQuit(): void {
  app.quit();
}

type QuitChoice = "keep" | "quit" | "background";

let resolveQuitPrompt: ((choice: QuitChoice) => void) | null = null;

function isRendererReadyForPrompt(win: BrowserWindow | null): win is BrowserWindow {
  return Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed()
    && !win.webContents.isCrashed() && !win.webContents.isLoadingMainFrame());
}

/** Asks with Lumex's own in-app dialog; resolves "keep" if the window goes away first. */
function askQuitInRenderer(win: BrowserWindow, request: QuitConfirmRequest): Promise<QuitChoice> {
  return new Promise((resolve) => {
    const settle = (choice: QuitChoice) => {
      if (resolveQuitPrompt !== settle) return;
      resolveQuitPrompt = null;
      win.removeListener("closed", onGone);
      win.webContents.removeListener("render-process-gone", onGone);
      win.webContents.removeListener("did-start-navigation", onNavigate);
      resolve(choice);
    };
    const onGone = () => settle("keep");
    const onNavigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame && !details.isSameDocument) settle("keep");
    };
    resolveQuitPrompt = settle;
    win.once("closed", onGone);
    win.webContents.once("render-process-gone", onGone);
    win.webContents.on("did-start-navigation", onNavigate);
    win.webContents.send("lumex:confirm-quit", request);
  });
}

async function askQuitNatively(parent: BrowserWindow | null, request: QuitConfirmRequest): Promise<QuitChoice> {
  const copy = buildQuitConfirmContent(request);
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: copy.title,
    message: copy.message,
    detail: request.canBackground ? copy.backgroundHint : undefined,
    buttons: request.canBackground
      ? [copy.keepLabel, copy.quitLabel, copy.backgroundLabel]
      : [copy.keepLabel, copy.quitLabel],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const { response } = parent && !parent.isDestroyed() && parent.isVisible()
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return response === 1 ? "quit" : response === 2 && request.canBackground ? "background" : "keep";
}

function hasBlockingInProcessTransfers(): boolean {
  // When jobs run in the detached worker process, they survive closing the window, quitting, and updating.
  return !isExternalJobWorkerEnabled() && hasActiveJobs();
}

async function confirmCloseOrQuit(windowToClose?: BrowserWindow): Promise<void> {
  if (closePromptOpen) {
    // A second close/quit while the in-app prompt is up just brings it forward.
    if (resolveQuitPrompt && mainWindow && !mainWindow.isDestroyed()) showMainWindow();
    return;
  }
  const hasTransfers = hasBlockingInProcessTransfers();
  const hasBrowserShare = isWebShareViewerEnabled();
  if (!hasTransfers && !hasBrowserShare) {
    if (!windowToClose) {
      isQuitting = true;
      requestQuit();
    }
    return;
  }
  closePromptOpen = true;
  try {
    const visibleMain = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
    const backgroundTarget = windowToClose ?? (hasBrowserShare ? visibleMain : null);
    const canBackground = Boolean(backgroundTarget);
    const request: QuitConfirmRequest = { canBackground, hasTransfers, hasBrowserShare };
    const parent = windowToClose ?? visibleMain;
    let choice: QuitChoice;
    if (
      isRendererReadyForPrompt(mainWindow) &&
      (!windowToClose || windowToClose === mainWindow) &&
      (Boolean(windowToClose) || mainWindow.isVisible())
    ) {
      showMainWindow();
      choice = await askQuitInRenderer(mainWindow, request);
    } else {
      choice = await askQuitNatively(parent, request);
    }
    if (choice === "quit") {
      if (isWebShareViewerEnabled()) {
        await stopBrowserShareForQuit({
          closeViewerNow: closeWebShareViewerNow,
          endAllSessions: () => sharingController?.endAllBrowserSessions() ?? Promise.resolve(false),
        });
        updateTrayBrowserShare(false);
      }
      isQuitting = true;
      requestQuit();
    } else if (choice === "background" && backgroundTarget && !backgroundTarget.isDestroyed()) {
      backgroundTarget.hide();
      refreshTrayMenu();
    }
  } catch (err) {
    console.error("[lifecycle] Could not show the close confirmation:", err);
  } finally {
    closePromptOpen = false;
  }
}

let driveReadTimer: NodeJS.Timeout | undefined;
let stopPerformanceProfile: (() => void) | undefined;
let playbackPowerSaveBlockerId: number | null = null;

function startPlaybackPowerSaveBlocker(): void {
  if (process.platform !== "darwin" || isQuitting) return;
  if (playbackPowerSaveBlockerId !== null && powerSaveBlocker.isStarted(playbackPowerSaveBlockerId)) return;
  playbackPowerSaveBlockerId = powerSaveBlocker.start("prevent-display-sleep");
}

function stopPlaybackPowerSaveBlocker(): void {
  if (playbackPowerSaveBlockerId === null) return;
  const id = playbackPowerSaveBlockerId;
  playbackPowerSaveBlockerId = null;
  if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
}

function cleanupBeforeQuit(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  clearInterval(driveReadTimer);
  cancelWorkAfterLibraryRestore();
  stopPerformanceProfile?.();
  stopPlaybackPowerSaveBlocker();
  stopSharingPowerSaveBlocker();
  flushDriveActivity();
  flushDiscoverCache();
  stopAllPlayers();
  destroySharedNativeMacPlayerHost();
  stopCloudSync();
  stopLocalControl();
  if (saveBoundsTimer) {
    clearTimeout(saveBoundsTimer);
    saveBoundsTimer = null;
  }
  try {
    stopAutoUpdater();
  } catch {
    // Ignore cleanup errors
  }
  try {
    stopStreamIdleWatchdog();
  } catch {
    // Ignore cleanup errors
  }
  try {
    disconnectJobWorker();
    stopAllJobs();
  } catch {
    // Ignore cleanup errors
  }
  try {
    cancelAllSpeculativePrefetches(true);
    stopDlnaServer();
    closeWebShareViewerNow();
    void stopWebShare({ silent: true });
    void stopWebShareHostMdns();
    stopStreamServer();
    closePlaybackProxy();
    stopRemoteHostPicker();
    closeRemoteHost();
  } catch {
    // Ignore cleanup errors
  }
  try {
    destroySharingPanel();
    destroyTray();
  } catch {
    // Ignore cleanup errors
  }
}

function buildApplicationMenu(): Menu {
  const isMac = process.platform === "darwin";

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              {
                label: "Check for Updates...",
                click: () => {
                  showMainWindow();
                  void checkForUpdates(true);
                },
              },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              {
                label: "Quit Lumex",
                accelerator: "Command+Q",
                click: () => requestQuit(),
              },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "Add Movie from URL...",
          accelerator: "CmdOrCtrl+N",
          click: () => sendMenuAction("add-url"),
        },
        {
          label: "Add Local Movies (No Upload)...",
          accelerator: "CmdOrCtrl+O",
          click: () => sendMenuAction("add-local"),
        },
        {
          label: "Upload Local Files to Cloud...",
          accelerator: "CmdOrCtrl+U",
          click: () => sendMenuAction("upload-files"),
        },
        { type: "separator" },
        {
          label: "Open Data Folder",
          click: () => {
            void shell.openPath(getDataDir());
          },
        },
        ...(isMac
          ? []
          : [
              {
                label: "Check for Updates...",
                click: () => {
                  showMainWindow();
                  void checkForUpdates(true);
                },
              },
              { type: "separator" as const },
              {
                label: "Quit Lumex",
                accelerator: "CmdOrCtrl+Q",
                click: () => requestQuit(),
              },
            ]),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        ...(isMac ? [{ role: "pasteAndMatchStyle" as const }] : []),
        { role: "delete" },
        { role: "selectAll" },
      ],
    },
    {
      label: "Library",
      submenu: [
        {
          label: "Sync Library from Cloud",
          click: () => sendMenuAction("refresh"),
        },
        {
          label: "Focus Search",
          accelerator: "CmdOrCtrl+F",
          click: () => sendMenuAction("focus-search"),
        },
        {
          label: "Toggle Grid / List View",
          accelerator: "CmdOrCtrl+Shift+V",
          click: () => sendMenuAction("toggle-view"),
        },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        {
          label: "Actual Size",
          accelerator: "CmdOrCtrl+0",
          click: (_item, focusedWindow) => {
            if (!(focusedWindow instanceof BrowserWindow)) return;
            focusedWindow.webContents.setZoomFactor(
              focusedWindow === mainWindow ? DEFAULT_ZOOM_FACTOR : 1,
            );
          },
        },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        ...(isMac ? [{ role: "zoom" as const }] : []),
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}

function trackTitlebarHover(win: BrowserWindow, headerHeight: number): void {
  let hovered = false;
  let timer: NodeJS.Timeout | undefined;
  let lastCursorX = Number.NaN;
  let lastCursorY = Number.NaN;
  let lastMovedAt = 0;
  let active = false;

  const stop = (): void => {
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const poll = (force = false): void => {
    if (win.isDestroyed()) { stop(); return; }
    // Electron's native drag regions do not deliver DOM pointer events.
    const cursor = screen.getCursorScreenPoint();
    const now = performance.now();
    if (cursor.x !== lastCursorX || cursor.y !== lastCursorY) {
      lastCursorX = cursor.x;
      lastCursorY = cursor.y;
      lastMovedAt = now;
    }
    const { x, y, width } = win.getContentBounds();
    const focused = win.isFocused() && win.isVisible() && !win.isMinimized();
    const next = focused && cursor.x >= x && cursor.x < x + width &&
      cursor.y >= y && cursor.y < y + headerHeight;
    if (force || next !== hovered) {
      hovered = next;
      win.webContents.send("lumex:titlebar-hover", hovered);
    }
    if (!active || !focused) return;
    // Fast 50ms polling while hovered or moving near the top strip; back off to 250ms while
    // moving elsewhere and 1s once the pointer is stationary so focused idle stays quiet.
    const movedRecently = now - lastMovedAt < 400;
    const nearTop = cursor.y >= y - 40 && cursor.y < y + headerHeight + 72;
    const delayMs = hovered || (movedRecently && nearTop) ? 50 : movedRecently ? 250 : 1000;
    timer = setTimeout(() => poll(false), delayMs);
    timer.unref();
  };

  const start = (): void => {
    stop();
    if (win.isDestroyed() || !win.isFocused() || !win.isVisible() || win.isMinimized()) return;
    active = true;
    lastMovedAt = performance.now();
    poll(false);
  };

  win.on("focus", start);
  win.on("show", start);
  win.on("restore", start);
  win.on("move", start);
  win.on("resize", start);
  win.on("blur", () => { stop(); poll(false); });
  win.on("hide", () => { stop(); poll(false); });
  win.on("minimize", () => { stop(); poll(false); });
  win.on("closed", stop);
  win.webContents.on("did-finish-load", () => poll(true));
}

// A load superseded by another navigation (e.g. the splash replaced by the library) rejects
// with net error -3. Electron copies the failure description into `code`, which can be empty.
function isAbortedNavigation(err: unknown): boolean {
  const e = err as { code?: unknown; errno?: unknown } | null | undefined;
  return e?.errno === -3 || e?.code === "ERR_ABORTED";
}

function createMainWindow(initialHtml?: string): BrowserWindow {
  const state = loadWindowState();
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  const iconPath = resolveIconPath(isWin);

  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    backgroundColor: isMac || isWin ? "#00000000" : "#000000",
    title: "Lumex",
    icon: iconPath ?? undefined,
    autoHideMenuBar: !isMac,
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 16, y: 19 },
          vibrancy: "under-window" as const,
          visualEffectState: "followWindow" as const,
        }
      : isWin
        ? {
            titleBarStyle: "hidden" as const,
            backgroundMaterial: "acrylic" as const,
            titleBarOverlay: {
              color: "#00000000",
              symbolColor: "#a8a8a8",
              height: 36,
            },
          }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      zoomFactor: DEFAULT_ZOOM_FACTOR,
    },
  });

  if (isMac) {
    win.on("enter-full-screen", () => win.setWindowButtonVisibility(false));
    win.on("leave-full-screen", () => win.setWindowButtonVisibility(true));
  }

  mainWindow = win;

  win.on("focus", refreshCloudOnFocus);
  win.on("show", () => refreshTrayMenu());
  win.on("hide", () => refreshTrayMenu());
  win.on("minimize", () => refreshTrayMenu());
  win.on("restore", () => refreshTrayMenu());

  // Only macOS styles .titlebar-hovered (.pane-drag-fade over the 28px drag strip).
  if (isMac) trackTitlebarHover(win, 28);
  ensureDisplayHdrListeners();
  if (isWin) {
    const setOverlaySymbolColor = (symbolColor: string): void => {
      if (win.isDestroyed()) return;
      try {
        win.setTitleBarOverlay({ color: "#00000000", symbolColor, height: 36 });
      } catch {
        // Ignore if unsupported
      }
    };
    const currentDisplayId = (): number | null => {
      try {
        return win.isDestroyed() ? null : screen.getDisplayMatching(win.getBounds()).id;
      } catch {
        return null;
      }
    };
    let lastDisplayId = currentDisplayId();
    win.on("focus", () => {
      setOverlaySymbolColor("#a8a8a8");
      if (!win.isDestroyed()) invalidateWindowsHdrCache(win.getNativeWindowHandle(), { fromFocus: true });
    });
    win.on("blur", () => setOverlaySymbolColor("#555555"));
    win.on("moved", () => {
      if (win.isDestroyed()) return;
      const nextDisplayId = currentDisplayId();
      if (nextDisplayId !== null && nextDisplayId === lastDisplayId) return;
      lastDisplayId = nextDisplayId;
      invalidateWindowsHdrCache(win.getNativeWindowHandle());
    });
  } else if (process.platform === "darwin") {
    win.on("focus", () => {
      if (!win.isDestroyed()) invalidateMacHdrCache(win, { fromFocus: true });
    });
    win.on("moved", () => invalidateMacHdrCache());
  }

  win.on("resize", () => scheduleSaveWindowState(win));
  win.on("move", () => scheduleSaveWindowState(win));
  win.on("maximize", () => scheduleSaveWindowState(win));
  win.on("unmaximize", () => scheduleSaveWindowState(win));

  win.on("close", (event) => {
    saveWindowState(win);

    if (isQuitting) {
      return;
    }

    if (closePromptOpen || hasBlockingInProcessTransfers() || (process.platform !== "darwin" && isWebShareViewerEnabled())) {
      event.preventDefault();
      void confirmCloseOrQuit(win);
      return;
    }

    if (process.platform === "darwin") {
      event.preventDefault();
      win.hide();
      refreshTrayMenu();
    }
  });

  // Windows shutdown, restart and logoff skip before-quit. Run the quit cleanup here so
  // open players save their final position before the session ends.
  win.on("session-end", () => {
    isQuitting = true;
    cleanupBeforeQuit();
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
    refreshTrayMenu();
  });

  const rendererHtml = path.join(__dirname, "..", "renderer", "index.html");

  win.webContents.on("did-navigate", (_event, url) => {
    // The startup document is transient. Native Back must never reopen it.
    if (isAllowedRendererUrl(url, rendererHtml)) win.webContents.navigationHistory.clear();
  });

  win.on("app-command", (event, command) => {
    if (command !== "browser-backward") return;
    event.preventDefault();
    win.webContents.send("lumex:navigate-back");
  });

  // macOS three-finger "Swipe between pages". Two-finger swipes arrive in the renderer as wheel events.
  win.on("swipe", (_event, direction) => {
    if (direction === "left") win.webContents.send("lumex:navigate-back");
  });

  // Cmd+W (macOS) / Ctrl+W (Windows) closes only the player, never the library window.
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" && input.type !== "keyUp") return;
    const primary = isMac ? input.meta && !input.control : input.control && !input.meta;
    if (primary && !input.alt && !input.shift && input.key.toLowerCase() === "w") {
      event.preventDefault();
    }
  });

  // Prevent in-app navigation to external or arbitrary local file:// URLs; open http(s) links in default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedRendererUrl(url, rendererHtml)) {
      event.preventDefault();
      if (url.startsWith("http://") || url.startsWith("https://")) {
        void shell.openExternal(url);
      }
    }
  });

  if (state.isMaximized) {
    win.maximize();
  }
  win.show();
  scheduleWindowsPlayerPrewarmOnce();
  void win.loadFile(initialHtml ?? rendererHtml).catch((err) => {
    // Electron aborts this navigation if the window closes or the page is reloaded.
    if (win.isDestroyed() || isAbortedNavigation(err)) return;
    console.error("[startup] Could not load the main window:", err);
    void dialog.showMessageBox(win, {
      type: "error",
      title: "Lumex could not load",
      message: "The Lumex interface could not be loaded.",
      detail: err instanceof Error ? err.message : String(err),
    });
  });

  return win;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

// `--quit` and `--browser-access` with no Lumex running have nothing to do.
if (!gotSingleInstanceLock || hasQuitArg(process.argv) || browserAccessArg(process.argv) !== undefined) {
  app.quit();
} else {
  app.setName("Lumex");
  if (process.platform === "win32") {
    app.setAppUserModelId("com.lukasdahlgren.lumex");
  }

  let starting = true;
  let pendingShowMainWindow = false;
  let pendingBrowserShareStart = false;
  let pendingAccessMode: BrowserAccessMode | null = null;
  app.on("second-instance", (_event, commandLine) => {
    if (hasQuitArg(commandLine)) {
      // Like Windows logoff: no prompt, players save their position. Browser access sessions are
      // kept so an update can turn it back on (update:win relaunches with --browser-share).
      diagnosticLog("app", "Quitting on request (--quit)");
      isQuitting = true;
      requestQuit();
      return;
    }
    const accessMode = browserAccessArg(commandLine);
    if (accessMode !== undefined) {
      if (accessMode && sharingController) void sharingController.setBrowserAccessMode(accessMode);
      else pendingAccessMode = accessMode;
      return;
    }
    const wantsBrowserShare = hasBrowserShareArg(commandLine);
    const wantsBrowserShareOnly = wantsBrowserShare && !hasShowWindowArg(commandLine);
    if (!app.isReady() || starting) {
      if (wantsBrowserShare) pendingBrowserShareStart = true;
      if (!wantsBrowserShareOnly) pendingShowMainWindow = true;
      return;
    }
    if (wantsBrowserShare) {
      startBrowserShareInBackground("second-instance");
    }
    if (!wantsBrowserShareOnly) {
      showMainWindow();
    }
  });

  app.whenReady().then(async () => {
    const rendererHtml = path.join(__dirname, "..", "renderer", "index.html");
    const startupHtml = path.join(__dirname, "..", "renderer", "startup.html");
    nativeTheme.themeSource = "dark";
    if (!HIDE_WINDOW_ON_STARTUP) {
      createMainWindow(startupHtml);
    }
    let startupSucceeded = false;
    try {
      // The checks run in parallel off the main thread; caches are read only after they finish.
      await protectWindowsStartupPaths(app.isPackaged ? getDataDir() : null, process.env.APPDATA);
      loadAllCaches();
      setMovieAddedListener(checkNewMovieForFranchise);
      await initJobWorker();
      startCleanRecovery();
      startDeepCleanQueue();
      setPlaybackDiagnosticVersion(app.getVersion());
      startCloudSync((change = { reload: true }) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("lumex:cloud-state", change);
        notifyWebShareCloudChange(change);
      });
      startFranchiseFiling(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("lumex:cloud-state", { reload: false });
      });
      setPlaybackStreamErrorListener((relPath, message) => {
        if (!stopFailedPlayback(relPath)) return; // Ignore metadata probes and duplicate failures.
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          void dialog.showMessageBox(mainWindow, { type: "error", title: "Playback unavailable", message, buttons: ["OK"] });
        }
      });
      if (!HIDE_WINDOW_ON_STARTUP) {
        scheduleWindowsPlayerPrewarmOnce();
      }
      setUnindexedPlaybackListener((relPath) => {
        diagnosticLog("app", `[playback] ${new Date().toISOString()} no seek index: ${relPath}`);
        // Without an index, a resume reads the whole movie up to that point. Plays from the start continue.
        if (!stopResumedPlayback(relPath)) return;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          void dialog.showMessageBox(mainWindow, {
            type: "warning",
            title: "Can't resume this movie",
            message: "This copy of the movie has no seek index, so resuming or skipping ahead would download everything before that point.",
            detail: "Play it from the start instead. Uploading the movie again gives it a seek index.",
            buttons: ["OK"],
          });
        }
      });
      setStreamServerStartedListener((port) => {
        if (port > 0 && !isQuitting) prewarmNativePlayer(port);
      });
      startStreamIdleWatchdog(hasActivePlayers);
      setPrefetchBatteryCheck(() => powerMonitor.isOnBatteryPower());
      openHostCache();
      // Leave the first seconds to the library, the hidden player and a quick first Play.
      setTimeout(() => { if (!isQuitting) startHostCacheFilling(); }, 15_000).unref();
      powerMonitor.on("on-ac", () => {
        if (!isQuitting && !hasActivePlayers()) scheduleContinueWatchingPrefetch();
      });
      driveReadTimer = setInterval(() => void sampleStreamDriveReads(), 2000);
      if (macProfileEnabled() && !cleanedUp) {
        stopPerformanceProfile = startMacProfile(() => ({
          electron: app.getAppMetrics(),
          players: macProfilePlayers(),
          streamPid: getStreamPid(),
          thermal: powerMonitor.getCurrentThermalState(),
          onBattery: powerMonitor.isOnBatteryPower(),
          driveReadBytesPerSec: getDriveActivity().readPerSecond,
          prefetchBytes: getPrefetchCacheMemoryBytes(),
        }));
        console.info("[profile-mac] Sampling every 2 seconds in", path.join(getDataDir(), "diagnostics", "mac-profile.log"));
      }
      if (windowsProfileEnabled() && !cleanedUp) {
        stopPerformanceProfile = startWindowsProfile(() => ({
          // Electron reports idle wakeups as 0 on Windows; ctxSwitchesPerSec replaces them.
          electron: app.getAppMetrics().map(({ pid, type }) => ({ pid, type, cpu: {} })),
          players: windowsProfilePlayers(),
          streamPid: getStreamPid(),
          thermal: powerMonitor.getCurrentThermalState(),
          onBattery: powerMonitor.isOnBatteryPower(),
          driveReadBytesPerSec: getDriveActivity().readPerSecond,
          prefetchBytes: getPrefetchCacheMemoryBytes(),
        }));
        console.info("[profile-windows] Sampling every 2 seconds in", path.join(getDataDir(), "diagnostics", "windows-profile.log"));
      }

      setPlayerQuitHandler(requestQuit);
      setPlayerWindowHandlers({
        onPreloadEpisode: prefetchNextEpisode,
        onPlaybackLoaded: () => {
          notifyPlaybackActiveChanged(true);
          startPlaybackPowerSaveBlocker();
          hideMainWindowForPlayback();
        },
        onPlaybackClosed: () => {
          notifyPlaybackActiveChanged(hasActivePlayers());
          stopPlaybackPowerSaveBlocker();
          restoreMainWindowAfterPlayback();
          if (!isQuitting) runAfterLibraryRestore(scheduleContinueWatchingPrefetch);
        },
        onPlayerRestored: restoreMinimizedMainWindowForPlayback,
        onPlayUpNext: (relPath) => {
          void playMovieFromUpNext(relPath, () => mainWindow);
        },
        onPlaybackRejected: (message) => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          mainWindow.show();
          void dialog.showMessageBox(mainWindow, { type: "error", title: "Playback blocked", message, buttons: ["OK"] });
        },
      });
      setDriveThroughputBusyCheck(hasRunningTransfers);
      ({ sharing: sharingController } = registerIpcHandlers(
        () => mainWindow,
        (choice) => resolveQuitPrompt?.(choice),
        {
          onBrowserShareChanged: (enabled) => {
            updateTrayBrowserShare(enabled);
          },
        },
      ));
      if (isLabEnabled("remoteHost")) startRemoteHostPicker(() => mainWindow);
      const controller = sharingController;
      if (pendingAccessMode) void controller.setBrowserAccessMode(pendingAccessMode);
      else controller.refreshBrowserAccessMode?.();
      const sharingHost = { getSharing: () => getLocalSharing(controller), act: (action: HostAction) => runSharingAction(controller, action) };
      registerRemoteControlHost(sharingHost);
      // Fleet's agent only exists on Windows.
      if (process.platform === "win32" && isLabEnabled("localControl")) void startLocalControl(sharingHost);
      onLabsChanged((next, _prev, changed) => {
        if (changed.includes("remoteHost")) {
          if (next.remoteHost) {
            startRemoteHostPicker(() => mainWindow);
            syncRemoteControlLabState();
          } else {
            stopRemoteHostPicker();
            suspendRemoteHost();
            syncRemoteControlLabState();
          }
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("lumex:remoteHostState", getRemoteHostState());
          }
        }
        if (changed.includes("cloudSync")) {
          if (next.cloudSync) startCloudSync();
          else stopCloudSync();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("lumex:cloud-state", { reload: false });
          }
        }
        if (changed.includes("deepCleanTools") && next.deepCleanTools) {
          startDeepCleanQueue();
        }
        if (changed.includes("localControl") && process.platform === "win32") {
          if (next.localControl) void startLocalControl(sharingHost);
          else stopLocalControl();
        }
        if (changed.includes("tizenTv") && !next.tizenTv) {
          stopWebShare();
          stopWebShareHostMdns();
        }
        if (changed.includes("diagnostics") && !next.diagnostics && stopPerformanceProfile) {
          stopPerformanceProfile();
          stopPerformanceProfile = undefined;
        }
      });
      const iconPath = resolveIconPath(false, process.platform === "darwin");
      if (iconPath) {
        app.setAboutPanelOptions({ iconPath });
        if (process.platform === "darwin") {
          app.dock?.setIcon(iconPath);
        }
      }
      Menu.setApplicationMenu(buildApplicationMenu());

      setJobsChangeListener((activeCount) => {
        updateTrayTooltip(activeCount);
      });

      const panelDependencies = {
        getController: () => sharingController,
        openLumex: showMainWindow,
        openSharing: () => sendMenuAction("open-sharing"),
        quit: requestQuit,
        onRightClick: () => popupTrayContextMenu(),
      };
      const nativeMacMenuActive = process.platform === "darwin" && initNativeSharingMenu(panelDependencies);
      createTray({
        getMainWindow: () => mainWindow,
        onToggleWindow: toggleMainWindow,
        onMenuAction: sendMenuAction,
        onQuit: requestQuit,
        isBrowserShareEnabled: isWebShareViewerEnabled,
        onToggleBrowserShare: () => {
          void toggleBrowserShareFromTray();
        },
        ...(nativeMacMenuActive
          ? { nativeOwned: true, onTooltipChange: (tooltip: string) => setNativeSharingMenuTooltip(tooltip) }
          : process.platform === "darwin"
            ? { onOpenPanel: (iconBounds: Electron.Rectangle) => toggleSharingPanel(iconBounds, panelDependencies) }
            : {}),
      });
      if (process.platform === "darwin") startSharingPanelWatch(panelDependencies);
      updateTrayBrowserShare(isWebShareViewerEnabled());
      initAutoUpdater({
        getMainWindow: () => mainWindow,
        canInstall: async () => {
          if (isExternalJobWorkerEnabled()) return true;
          if (hasActiveJobs()) return false;
          const jobs = await getMergedJobs();
          return !hasActiveJobs() && !Object.values(jobs).some((job) => !job.queueId &&
            (job.status === "running" || job.status === "queued" || job.status === "paused"));
        },
        beforeInstall: () => {
          if (hasBlockingInProcessTransfers()) throw new Error("Wait for active transfers before installing an update.");
          isQuitting = true;
          cleanupBeforeQuit();
        },
      });
      if (process.platform === "win32") {
        setTimeout(() => { if (!isQuitting) void sweepStaleWindowsWorkspaces(); }, 15_000).unref();
      }
      startupSucceeded = true;
    } finally {
      starting = false;
      // index.html shows the same splash until the library has loaded, so no minimum is needed here.
      if (startupSucceeded && mainWindow && !mainWindow.isDestroyed()) {
        void mainWindow.loadFile(rendererHtml).catch((err) => {
          if (mainWindow?.isDestroyed() || isAbortedNavigation(err)) return;
          console.error("[startup] Could not load the main window:", err);
          void dialog.showMessageBox(mainWindow!, {
            type: "error",
            title: "Lumex could not load",
            message: "The Lumex interface could not be loaded.",
            detail: err instanceof Error ? err.message : String(err),
          });
        });
      }
      if (startupSucceeded) {
        if (START_IN_BROWSER_SHARE_MODE || pendingBrowserShareStart) {
          pendingBrowserShareStart = false;
          startBrowserShareInBackground("startup");
        }
        if (pendingShowMainWindow) {
          pendingShowMainWindow = false;
          showMainWindow();
        }
      }
    }
  }).catch((err) => {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[startup] Could not initialize Lumex:", err);
    diagnosticLog("app", `[startup] Lumex startup failed: ${detail}`);
    isQuitting = true;
    cleanupBeforeQuit();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    dialog.showErrorBox("Lumex startup failed", detail);
    app.quit();
  });

  app.on("activate", () => {
    if (starting) return;
    if (hasActivePlayers()) {
      void restoreActivePlayerWindows();
      return;
    }
    if ((mainWindow && !mainWindow.isDestroyed()) || app.isReady()) {
      showMainWindow();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !isWebShareViewerEnabled() && !hasBlockingInProcessTransfers()) {
      app.quit();
    }
  });

  app.on("before-quit", (event) => {
    if (!isQuitting && (closePromptOpen || hasBlockingInProcessTransfers() || isWebShareViewerEnabled())) {
      event.preventDefault();
      void confirmCloseOrQuit();
      return;
    }
    isQuitting = true;
    cleanupBeforeQuit();
  });
}
