/**
 * The macOS menu bar panel: sharing switches and live streams under the Lumex menu bar icon, for this
 * computer or another one that allows it (remote-control.ts).
 * Its window has its own small preload, and only its own page may use these channels.
 */
import path from "node:path";
import { BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle } from "electron";
import type { SharingPanelAction, SharingPanelActionResult, SharingPanelState, SharingPanelSwitch } from "../shared/sharing-panel";
import { getDlnaState } from "./dlna";
import { movieHdr } from "./hdr";
import { isAllowedRendererUrl } from "./ipc";
import type { SharingController } from "./ipc/sharing";
import { errorMessage } from "./ipc/shared";
import { resolveDisplay } from "./media-title";
import { getRemoteHosts, refreshRemoteHosts, sendRemoteAction, type RemoteAction } from "./remote-control";
import { getSharingActivity } from "./sharing-dashboard";
import { buildSharingPanelState, parseSharingPanelAction, type PanelMovie } from "./sharing-panel-state";
import { getDriveLibraryEntry, getLocalLibraryItemsWithStatus, lookupMetaCached } from "./store";
import { getWebShareHostState, isWebShareViewerEnabled } from "./web-share-host";

const WIDTH = 340;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 640;
const MARGIN = 8;
const REFRESH_MS = 1000;
const REMOTE_REFRESH_MS = 2000;
/** Clicking the icon blurs the open panel first; that click must close it, not open it again. */
const REOPEN_GUARD_MS = 250;
const MOVIE_CACHE_MS = 30_000;

export interface SharingPanelDependencies {
  getController: () => SharingController | null;
  openLumex: () => void;
  openSharing: () => void;
  quit: () => void;
}

let deps: SharingPanelDependencies | null = null;
let panel: BrowserWindow | null = null;
let refreshTimer: NodeJS.Timeout | null = null;
let remoteTimer: NodeJS.Timeout | null = null;
/** The computer the panel shows; "" is this one. */
let computer = "";
const remoteBusy = new Set<string>();
let hiddenAt = 0;
let channelsReady = false;
const busy = new Set<SharingPanelSwitch>();
const movies = new Map<string, { at: number; movie: PanelMovie | null }>();

const panelHtml = () => path.join(__dirname, "..", "renderer", "sharing-panel.html");

function readMovie(relPath: string): PanelMovie | null {
  const drive = getDriveLibraryEntry(relPath);
  const local = drive ? undefined : getLocalLibraryItemsWithStatus().find((item) => item.path === relPath);
  const name = drive?.Name ?? local?.name;
  if (!name) return null;
  const size = drive?.Size ?? local?.size;
  const modTime = drive?.ModTime ?? local?.modTime ?? "";
  const meta = lookupMetaCached(`${relPath}|${size}|${modTime}`);
  return { title: resolveDisplay(relPath, name).title || name, resolution: meta?.resolution, hdr: movieHdr(name, meta) };
}

function movieFor(relPath: string): PanelMovie | null {
  const now = Date.now();
  const hit = movies.get(relPath);
  if (hit && now - hit.at < MOVIE_CACHE_MS) return hit.movie;
  const movie = readMovie(relPath);
  movies.set(relPath, { at: now, movie });
  return movie;
}

/** Sharing on this computer. The remote control host reports it too. */
export function getLocalSharing(): SharingPanelState {
  return buildSharingPanelState({
    activity: getSharingActivity(),
    dlna: getDlnaState(),
    web: getWebShareHostState(),
    browserOn: isWebShareViewerEnabled(),
    busy,
    movie: movieFor,
  });
}

function currentState(): SharingPanelState {
  const hosts = getRemoteHosts();
  const computers = hosts.map((h) => ({ id: h.deviceId, name: h.deviceName }));
  const remote = hosts.find((h) => h.deviceId === computer);
  if (!remote) {
    computer = "";
    return { ...getLocalSharing(), computers };
  }
  const { switches, streams, bitsPerSecond } = remote;
  const withBusy = (name: SharingPanelSwitch) =>
    ({ ...switches[name], busy: switches[name].busy || remoteBusy.has(`${computer}:${name}`) });
  return {
    computers,
    computer,
    switches: { browser: withBusy("browser"), tv: withBusy("tv"), dlna: withBusy("dlna") },
    pending: [],
    streams,
    bitsPerSecond,
  };
}

function refreshRemote(): void {
  void refreshRemoteHosts().then(pushState, () => undefined);
}

function pushState(): void {
  if (panel && !panel.isDestroyed() && panel.isVisible()) panel.webContents.send("lumex-panel:state", currentState());
}

function stopRefreshing(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if (remoteTimer) clearInterval(remoteTimer);
  remoteTimer = null;
  movies.clear();
}

async function setSwitch(controller: SharingController, name: SharingPanelSwitch, on: boolean): Promise<SharingPanelActionResult> {
  if (busy.has(name)) return { ok: false, message: "Still working on the last change." };
  busy.add(name);
  pushState();
  try {
    if (name === "browser") {
      const result = await controller.setBrowserShareEnabled(on);
      return { ok: result.ok, ...(result.message ? { message: result.message } : {}) };
    }
    if (name === "tv") {
      const state = await controller.setTvAccessRunning(on);
      return { ok: state.running === on, ...(state.error ? { message: state.error } : {}) };
    }
    controller.setDlnaRunning(on);
    return { ok: true };
  } finally {
    busy.delete(name);
    pushState();
  }
}

/** Runs a switch change or a stream stop on this computer, for the panel or for a remote computer. */
export async function runSharingAction(controller: SharingController, action: RemoteAction): Promise<SharingPanelActionResult> {
  if (action.type === "switch") return setSwitch(controller, action.name, action.on);
  controller.stopBrowserStream(action.playbackId);
  return { ok: true };
}

async function runRemoteAction(deviceId: string, action: RemoteAction): Promise<SharingPanelActionResult> {
  const key = action.type === "switch" ? `${deviceId}:${action.name}` : "";
  if (key) remoteBusy.add(key);
  pushState();
  try {
    return await sendRemoteAction(deviceId, action);
  } finally {
    remoteBusy.delete(key);
    pushState();
  }
}

async function act(action: SharingPanelAction): Promise<SharingPanelActionResult> {
  const controller = deps?.getController();
  if (!deps || !controller) return { ok: false, message: "Lumex is still starting." };
  switch (action.type) {
    case "switch":
    case "stop-stream":
      return computer ? runRemoteAction(computer, action) : runSharingAction(controller, action);
    case "choose-computer":
      computer = action.id;
      break;
    case "answer-tv":
      controller.respondDlnaDevice(action.ip, action.decision);
      break;
    case "open-sharing":
      panel?.hide();
      deps.openSharing();
      break;
    case "open-lumex":
      panel?.hide();
      deps.openLumex();
      break;
    case "quit":
      panel?.hide();
      deps.quit();
      break;
  }
  pushState();
  return { ok: true };
}

function isPanelSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return Boolean(panel) && !panel!.isDestroyed() && event.sender === panel!.webContents &&
    event.senderFrame === panel!.webContents.mainFrame && isAllowedRendererUrl(event.senderFrame.url, panelHtml());
}

function registerChannels(): void {
  if (channelsReady) return;
  channelsReady = true;
  ipcMain.handle("lumex-panel:get-state", (event) => {
    if (!isPanelSender(event)) throw new Error("Untrusted IPC sender");
    return currentState();
  });
  ipcMain.handle("lumex-panel:act", async (event, raw: unknown, shown: unknown): Promise<SharingPanelActionResult> => {
    if (!isPanelSender(event)) throw new Error("Untrusted IPC sender");
    const action = parseSharingPanelAction(raw);
    if (!action) return { ok: false, message: "Unknown action." };
    // The other computer can drop off between drawing the panel and the click.
    if (currentState().computer !== shown) return { ok: false, message: "That computer is not available right now." };
    try {
      return await act(action);
    } catch (err) {
      return { ok: false, message: errorMessage(err) || "That did not work." };
    }
  });
  ipcMain.on("lumex-panel:height", (event, height: unknown) => {
    if (!isPanelSender(event) || typeof height !== "number" || !Number.isFinite(height)) return;
    panel!.setContentSize(WIDTH, Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height))));
  });
}

function createPanel(): BrowserWindow {
  const win = new BrowserWindow({
    width: WIDTH,
    height: 320,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor: "#0b0b0b",
    title: "Lumex sharing",
    // An NSPanel can open over a fullscreen app without switching to Lumex.
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "sharing-panel.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setAlwaysOnTop(true, "pop-up-menu");
  // skipTransformProcessType keeps the Dock icon from blinking.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.key !== "Escape") return;
    event.preventDefault();
    win.hide();
  });
  win.on("blur", () => win.hide());
  win.on("hide", () => {
    hiddenAt = Date.now();
    stopRefreshing();
  });
  win.on("closed", () => {
    stopRefreshing();
    if (panel === win) panel = null;
  });
  void win.loadFile(panelHtml()).catch((err) => {
    if (!win.isDestroyed()) console.error("[sharing-panel] Could not load:", err);
  });
  return win;
}

/** Centered under the menu bar icon, kept on that icon's display. */
export function panelPosition(icon: Rectangle, workArea: Rectangle, width = WIDTH): { x: number; y: number } {
  const centered = Math.round(icon.x + icon.width / 2 - width / 2);
  const right = workArea.x + workArea.width - width - MARGIN;
  return { x: Math.max(workArea.x + MARGIN, Math.min(centered, right)), y: Math.round(icon.y + icon.height + 4) };
}

export function toggleSharingPanel(icon: Rectangle, dependencies: SharingPanelDependencies): void {
  deps = dependencies;
  registerChannels();
  if (panel && !panel.isDestroyed() && panel.isVisible()) {
    panel.hide();
    return;
  }
  if (Date.now() - hiddenAt < REOPEN_GUARD_MS) return;
  if (!panel || panel.isDestroyed()) panel = createPanel();
  const { x, y } = panelPosition(icon, screen.getDisplayNearestPoint({ x: icon.x, y: icon.y }).workArea);
  panel.setPosition(x, y);
  panel.show();
  stopRefreshing();
  pushState();
  refreshTimer = setInterval(pushState, REFRESH_MS);
  refreshRemote();
  remoteTimer = setInterval(refreshRemote, REMOTE_REFRESH_MS);
}

export function destroySharingPanel(): void {
  stopRefreshing();
  if (panel && !panel.isDestroyed()) panel.destroy();
  panel = null;
}
