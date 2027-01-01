/**
 * The macOS menu bar panel under the Lumex menu bar icon. It is about the host computer this Mac streams
 * from (remote-control.ts), and shows this Mac's own sharing only while no host is known.
 * Its window has its own small preload, and only its own page may use these channels.
 */
import path from "node:path";
import { BrowserWindow, clipboard, ipcMain, Notification, screen, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle } from "electron";
import type {
  HostAction, HostSharing, SharingPanelAction, SharingPanelActionResult, SharingPanelComputer, SharingPanelState,
  SharingPanelSwitch, SharingPanelTransfer,
} from "../shared/sharing-panel";
import { getDataDir } from "./config";
import { getDlnaSettings, getDlnaState } from "./dlna";
import { getDriveActivity } from "./drive-activity";
import { movieHdr } from "./hdr";
import { isAllowedRendererUrl } from "./ipc";
import type { SharingController } from "./ipc/sharing";
import { errorMessage } from "./ipc/shared";
import { getMergedJobs, onJobsChanged } from "./jobs";
import { resolveMoviePoster } from "./media";
import { resolveDisplay } from "./media-title";
import { getRemoteControlStatus, getRemoteHosts, refreshRemoteHosts, sendRemoteAction } from "./remote-control";
import { getSharingActivity } from "./sharing-dashboard";
import { HostMemory, HostWatch } from "./sharing-panel-host";
import { buildPanelTransfers, buildSharingPanelState, isHostAction, parseSharingPanelAction, type PanelMovie } from "./sharing-panel-state";
import { getDriveLibraryEntry, getLocalLibraryItemsWithStatus, lookupMetaCached } from "./store";
import { resolveIconPath } from "./tray";
import { createNativeMacMenu, type NativeMacMenuEvent, type NativeMacMenuHandle } from "./native-mac-menu";
import { fetchUpNextPosterBase64 } from "./up-next";
import { lanMacs, sendMagicPackets } from "./wake-on-lan";
import { isBrowserSwitchOn, localSharingWays } from "./home-share-service";

const WIDTH = 340;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 640;
const MARGIN = 8;
const REFRESH_MS = 1000;
const REMOTE_REFRESH_MS = 2000;
const WATCH_MS = 20_000;
/** How long a newly opened panel waits for news of the host before it draws. */
const FIRST_ANSWER_MS = 2000;
/** Clicking the icon blurs the open panel first; that click must close it, not open it again. */
const REOPEN_GUARD_MS = 250;
const MOVIE_CACHE_MS = 30_000;

export interface SharingPanelDependencies {
  getController: () => SharingController | null;
  openLumex: () => void;
  openSharing: () => void;
  quit: () => void;
  onRightClick?: () => void;
}

let deps: SharingPanelDependencies | null = null;
let panel: BrowserWindow | null = null;
let nativeMenu: NativeMacMenuHandle | null = null;
let refreshTimer: NodeJS.Timeout | null = null;
let remoteTimer: NodeJS.Timeout | null = null;
let watchTimer: NodeJS.Timeout | null = null;
let memory: HostMemory | null = null;
const watch = new HostWatch();
/** Kept so a click still reaches a notification after a garbage collection. */
const notices = new Map<string, Notification>();
/** Set while a newly opened panel waits for the first answer about its host. */
let firstAnswer: Promise<void> | null = null;
/** Changes on their way to a host. */
const remoteBusy = new Set<string>();
let hiddenAt = 0;
let lastIcon: Rectangle | null = null;
let channelsReady = false;
let activeTransfers: SharingPanelTransfer[] = [];
let activeTransfersSig = "[]";
let refreshingTransfers = false;
let stopJobsListener: (() => void) | null = null;
const busy = new Set<SharingPanelSwitch>();
const movies = new Map<string, { at: number; movie: PanelMovie | null }>();
/** Posters by address. null is one still loading, or one that failed, which is not tried again until the panel reopens. */
const posters = new Map<string, string | null>();

const panelHtml = () => path.join(__dirname, "..", "renderer", "sharing-panel.html");

function readMovie(relPath: string): PanelMovie | null {
  const drive = getDriveLibraryEntry(relPath);
  const local = drive ? undefined : getLocalLibraryItemsWithStatus().find((item) => item.path === relPath);
  const name = drive?.Name ?? local?.name;
  if (!name) return null;
  const size = drive?.Size ?? local?.size;
  const modTime = drive?.ModTime ?? local?.modTime ?? "";
  const meta = lookupMetaCached(`${relPath}|${size}|${modTime}`);
  return {
    title: resolveDisplay(relPath, name).title || name,
    resolution: meta?.resolution,
    hdr: movieHdr(name, meta),
    posterUrl: resolveMoviePoster(relPath, name, true).poster,
  };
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
export function getLocalSharing(controller: SharingController | null | undefined = deps?.getController()): HostSharing {
  controller?.refreshBrowserAccessMode?.();
  const { maxBitrateMbps = 0, maxResolution = 0 } = getDlnaSettings();
  const ways = localSharingWays();
  const sharing = buildSharingPanelState({
    activity: getSharingActivity(),
    dlna: getDlnaState(),
    browserOn: isBrowserSwitchOn(),
    busy,
    movie: movieFor,
    limit: { maxBitrateMbps, maxResolution },
    accessMode: controller?.getBrowserAccessMode?.(),
    driveBitsPerSecond: getDriveActivity().readPerSecond * 8,
    home: ways.home,
    away: ways.away,
    awayKind: ways.awayKind,
  });
  return { ...sharing, macs: lanMacs() };
}

// Read on first use, since the data folder is not settled when this file loads.
const hostMemory = () => (memory ??= new HostMemory(path.join(getDataDir(), "sharing-panel.json")));

/** The host as it last reported itself, or undefined while it is offline. */
function onlineHost(id: string) {
  return hostMemory().isFresh() ? getRemoteHosts().find((h) => h.deviceId === id) : undefined;
}

function hostSharing(id: string): HostSharing {
  const remote = onlineHost(id);
  if (!remote) {
    const off = { on: false, busy: false };
    return { switches: { browser: off, tv: off, dlna: off }, streams: [], bitsPerSecond: 0, pending: [] };
  }
  const { deviceId, deviceName, results, ...sharing } = remote;
  const withBusy = (name: "browser" | "tv" | "dlna") =>
    ({ ...sharing.switches[name], busy: sharing.switches[name].busy || remoteBusy.has(`${id}:${name}`) });
  const wayBusy = (name: "home" | "away") => {
    const way = sharing[name];
    return way ? { ...way, busy: way.busy || remoteBusy.has(`${id}:${name}`) } : undefined;
  };
  const home = wayBusy("home");
  const away = wayBusy("away");
  return {
    ...sharing,
    switches: { browser: withBusy("browser"), tv: withBusy("tv"), dlna: withBusy("dlna") },
    ...(home ? { home } : {}),
    ...(away ? { away } : {}),
  };
}

/** Fetched and shrunk here, so the panel's page needs no network access. It shows once it has loaded. */
function posterFor(url: string): string | null {
  const known = posters.get(url);
  if (known !== undefined) return known;
  posters.set(url, null);
  void fetchUpNextPosterBase64(url).then((base64) => {
    if (!base64 || !isPanelOpen()) return;
    posters.set(url, `data:image/jpeg;base64,${base64}`);
    pushState();
  });
  return null;
}

function currentState(): SharingPanelState {
  const saved = hostMemory().host;
  const active = hostMemory().activeHost;
  const fresh = hostMemory().isFresh();
  const remoteComputers: SharingPanelComputer[] = getRemoteHosts().map((h) => ({
    id: h.deviceId,
    name: h.deviceName,
    online: fresh,
  }));
  if (saved && !remoteComputers.some((c) => c.id === saved.hostId)) {
    remoteComputers.unshift({ id: saved.hostId, name: saved.hostName, online: false });
  }
  const computers: SharingPanelComputer[] = remoteComputers.length
    ? [...remoteComputers, { id: "", name: "This Mac" }]
    : [];
  const sharing = active ? hostSharing(active.hostId) : getLocalSharing();
  return {
    ...sharing,
    streams: sharing.streams.map((s) => {
      const poster = s.posterUrl && posterFor(s.posterUrl);
      return poster ? { ...s, poster } : s;
    }),
    computers,
    computer: active?.hostId ?? "",
    transfers: activeTransfers,
    ...(active ? { host: {
      name: active.hostName,
      online: Boolean(onlineHost(active.hostId)),
      ...(active.lastSeenAt !== undefined ? { lastSeenAt: active.lastSeenAt } : {}),
    } } : {}),
  };
}

async function refreshTransfers(): Promise<void> {
  if (refreshingTransfers) return;
  refreshingTransfers = true;
  try {
    const next = buildPanelTransfers(await getMergedJobs());
    const sig = JSON.stringify(next);
    if (sig !== activeTransfersSig) {
      activeTransfers = next;
      activeTransfersSig = sig;
      pushState();
    }
  } catch {
    // Keep the last snapshot until the next refresh.
  } finally {
    refreshingTransfers = false;
  }
}

const isPanelOpen = () =>
  nativeMenu ? nativeMenu.isOpen() : Boolean(panel) && !panel!.isDestroyed() && panel!.isVisible();

function notify(body: string): void {
  try {
    if (!Notification.isSupported()) return;
    const notice = new Notification({ title: "Lumex", body, icon: resolveIconPath(false) ?? undefined });
    notice.on("click", () => {
      notices.delete(body);
      if (!isPanelOpen()) openPanel();
    });
    notices.set(body, notice);
    notice.show();
  } catch {
    // The panel shows the same thing.
  }
}

/** Asks the sync server about the hosts. A failure changes nothing: it says nothing about them. */
async function refreshRemote(quiet = false): Promise<void> {
  try {
    await refreshRemoteHosts(quiet ? { watch: false } : undefined);
  } catch {
    return;
  }
  const { available, allowed } = getRemoteControlStatus();
  if (!available) return;
  const hosts = getRemoteHosts();
  // A computer that allows control is probably the host itself, so it does not pick one on its own.
  hostMemory().noteRefresh(hosts, !allowed);
  const saved = hostMemory().host;
  if (saved && watchTimer) {
    const listed = hosts.find((h) => h.deviceId === saved.hostId);
    const check = { id: saved.hostId, name: saved.hostName, listed: Boolean(listed), pending: listed?.pending ?? [] };
    watch.check(check, isPanelOpen()).forEach(notify);
  }
  pushState();
}

function pushState(): void {
  if (firstAnswer || !isPanelOpen()) return;
  const state = currentState();
  if (nativeMenu) nativeMenu.setState(state);
  else panel!.webContents.send("lumex-panel:state", state);
}

/**
 * Nothing recent is known right after a start or sleep. Drawing then would flash "offline", so the panel
 * waits briefly for the first answer.
 */
function awaitFirstAnswer(answer: Promise<void>): void {
  if (!hostMemory().activeHost || hostMemory().isFresh()) return;
  let timeout: NodeJS.Timeout | undefined;
  const wait = Promise.race([answer, new Promise<void>((resolve) => { timeout = setTimeout(resolve, FIRST_ANSWER_MS); })]).then(() => {
    clearTimeout(timeout);
    if (firstAnswer !== wait) return;
    firstAnswer = null;
    pushState();
  });
  firstAnswer = wait;
}

function stopRefreshing(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if (remoteTimer) clearInterval(remoteTimer);
  remoteTimer = null;
  if (stopJobsListener) stopJobsListener();
  stopJobsListener = null;
  firstAnswer = null;
  movies.clear();
  posters.clear();
}

async function setSwitch(controller: SharingController, name: SharingPanelSwitch, on: boolean): Promise<SharingPanelActionResult> {
  // Older versions of Lumex can still ask for the removed TV app.
  if (name === "tv") return on ? { ok: false, message: "This version of Lumex has no TV app." } : { ok: true };
  if (busy.has(name)) return { ok: false, message: "Still working on the last change." };
  busy.add(name);
  pushState();
  try {
    if (name === "browser") {
      const result = await controller.setBrowserStreaming(on);
      return { ok: result.ok, ...(result.message ? { message: result.message } : {}) };
    }
    if (name === "home") {
      const result = await controller.setHomeShare(on);
      return { ok: result.ok, ...(result.message ? { message: result.message } : {}) };
    }
    if (name === "away") {
      const result = await controller.setAwayShare(on);
      return { ok: result.ok, ...(result.message ? { message: result.message } : {}) };
    }
    controller.setDlnaRunning(on);
    return { ok: true };
  } finally {
    busy.delete(name);
    pushState();
  }
}

/** Runs an action on this computer, for the panel or for a remote computer. */
export async function runSharingAction(controller: SharingController, action: HostAction): Promise<SharingPanelActionResult> {
  switch (action.type) {
    case "switch":
      return setSwitch(controller, action.name, action.on);
    case "stop-stream":
      controller.stopBrowserStream(action.playbackId);
      break;
    case "answer-tv":
      // Only a TV that is asking now, so a late or forged answer cannot approve another address.
      if (!getDlnaState().pendingDevices?.some((tv) => tv.ip === action.ip)) return { ok: false, message: "That TV is no longer asking." };
      controller.respondDlnaDevice(action.ip, action.decision);
      break;
    case "set-limit":
      controller.setStreamLimit({ maxBitrateMbps: action.maxBitrateMbps, maxResolution: action.maxResolution });
      break;
    case "set-access-mode": {
      const result = await controller.setBrowserAccessMode(action.mode);
      return { ok: result.ok, ...(result.message ? { message: result.message } : {}) };
    }
    case "wake":
      if (!await sendMagicPackets(action.macs)) return { ok: false, message: "That computer is not on a home network right now." };
      break;
  }
  return { ok: true };
}

async function runRemoteAction(deviceId: string, action: HostAction): Promise<SharingPanelActionResult> {
  const key = action.type === "switch" ? `${deviceId}:${action.name}`
    : action.type === "set-limit" ? `${deviceId}:limit`
    : action.type === "set-access-mode" ? `${deviceId}:accessMode`
    : "";
  if (key && remoteBusy.has(key)) return { ok: false, message: "Still working on the last change." };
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
  const saved = hostMemory().host;
  const active = hostMemory().activeHost;
  if (isHostAction(action)) {
    if (!active) {
      const result = await runSharingAction(controller, action);
      pushState();
      return result;
    }
    if (!onlineHost(active.hostId)) return { ok: false, message: `${active.hostName} is not reachable right now.` };
    return runRemoteAction(active.hostId, action);
  }
  switch (action.type) {
    case "choose-computer": {
      if (action.id === "") {
        hostMemory().chooseLocal();
        break;
      }
      const chosen = getRemoteHosts().find((h) => h.deviceId === action.id);
      if (chosen) {
        hostMemory().choose(chosen);
        break;
      }
      if (action.id === saved?.hostId) {
        hostMemory().selectSaved();
        break;
      }
      return { ok: false, message: "That computer is not available right now." };
    }
    case "forget-host":
      // An online host would be picked again by the next refresh.
      if (active && onlineHost(active.hostId)) return { ok: false, message: `${active.hostName} is online.` };
      hostMemory().forget();
      break;
    case "copy-link": {
      const { publicUrl } = currentState();
      if (!publicUrl) return { ok: false, message: "There is no link to copy right now." };
      clipboard.writeText(publicUrl);
      break;
    }
    case "open-sharing":
      hidePanel();
      deps.openSharing();
      break;
    case "open-lumex":
      hidePanel();
      deps.openLumex();
      break;
    case "quit":
      hidePanel();
      deps.quit();
      break;
  }
  pushState();
  return { ok: true };
}

function hidePanel(): void {
  if (nativeMenu) nativeMenu.close();
  else panel?.hide();
}

async function handlePanelAction(raw: unknown, shown: unknown): Promise<SharingPanelActionResult> {
  const action = parseSharingPanelAction(raw);
  if (!action) return { ok: false, message: "Unknown action." };
  // The panel can move to another computer between drawing it and the click.
  const aboutShown = isHostAction(action) || action.type === "copy-link" || action.type === "forget-host";
  if (aboutShown && (hostMemory().activeHost?.hostId ?? "") !== shown) {
    return { ok: false, message: "That computer is not available right now." };
  }
  try {
    return await act(action);
  } catch (err) {
    return { ok: false, message: errorMessage(err) || "That did not work." };
  }
}

function isPanelSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return Boolean(panel) && !panel!.isDestroyed() && event.sender === panel!.webContents &&
    event.senderFrame === panel!.webContents.mainFrame && isAllowedRendererUrl(event.senderFrame.url, panelHtml());
}

function registerChannels(): void {
  if (channelsReady) return;
  channelsReady = true;
  ipcMain.handle("lumex-panel:get-state", async (event) => {
    if (!isPanelSender(event)) throw new Error("Untrusted IPC sender");
    await firstAnswer;
    return currentState();
  });
  ipcMain.handle("lumex-panel:act", async (event, raw: unknown, shown: unknown): Promise<SharingPanelActionResult> => {
    if (!isPanelSender(event)) throw new Error("Untrusted IPC sender");
    return handlePanelAction(raw, shown);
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
  if (panel && !panel.isDestroyed() && panel.isVisible()) {
    panel.hide();
    return;
  }
  if (Date.now() - hiddenAt < REOPEN_GUARD_MS) return;
  lastIcon = icon;
  openPanel();
}

function startPanelRefresh(): void {
  stopRefreshing();
  awaitFirstAnswer(refreshRemote());
  void refreshTransfers();
  pushState();
  stopJobsListener = onJobsChanged(() => void refreshTransfers());
  refreshTimer = setInterval(() => {
    pushState();
    void refreshTransfers();
  }, REFRESH_MS);
  remoteTimer = setInterval(() => void refreshRemote(), REMOTE_REFRESH_MS);
}

function handleNativeMenuEvent(event: NativeMacMenuEvent): void {
  if (event.type === "opened") {
    startPanelRefresh();
    return;
  }
  if (event.type === "closed") {
    hiddenAt = Date.now();
    stopRefreshing();
    return;
  }
  if (event.type === "right-click") {
    deps?.onRightClick?.();
    return;
  }
  if (event.type === "action") {
    void handlePanelAction(event.action, event.computer).then((result) => {
      nativeMenu?.resolveAction(event.requestId, result);
      pushState();
    });
  }
}

/**
 * macOS: initializes the native SwiftUI Liquid Glass menu bar item & popover when the compiled
 * addon is available. Returns true if the native menu owns the status item.
 */
export function initNativeSharingMenu(dependencies: SharingPanelDependencies): boolean {
  deps = dependencies;
  if (process.platform !== "darwin") return false;
  if (nativeMenu) return true;
  const iconPath = resolveIconPath(false) ?? "";
  nativeMenu = createNativeMacMenu(iconPath, "Lumex", handleNativeMenuEvent);
  if (!nativeMenu) return false;
  // Seed initial state so the first open measures the real content height immediately.
  nativeMenu.setState(currentState());
  return true;
}

export function setNativeSharingMenuTooltip(tooltip: string): void {
  nativeMenu?.setTooltip(tooltip);
}

/** Under the icon, or where the menu bar icons are when it has not been clicked yet (from a notification). */
function openPanel(): void {
  if (nativeMenu) {
    nativeMenu.setState(currentState());
    nativeMenu.open();
    return;
  }
  registerChannels();
  if (!panel || panel.isDestroyed()) panel = createPanel();
  const { x: left, y: top, width } = screen.getPrimaryDisplay().workArea;
  const icon = lastIcon ?? { x: left + width, y: top, width: 0, height: 0 };
  const { x, y } = panelPosition(icon, screen.getDisplayNearestPoint({ x: icon.x, y: icon.y }).workArea);
  panel.setPosition(x, y);
  panel.show();
  startPanelRefresh();
}

/** Notices while the panel is closed when a TV asks for approval on the host, or the host goes away. */
export function startSharingPanelWatch(dependencies: SharingPanelDependencies): void {
  deps = dependencies;
  if (watchTimer) return;
  watchTimer = setInterval(() => {
    if (isPanelOpen()) return;
    const { available, allowed } = getRemoteControlStatus();
    if (available && (hostMemory().host || !allowed)) void refreshRemote(true);
  }, WATCH_MS);
  watchTimer.unref();
}

export function destroySharingPanel(): void {
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
  stopRefreshing();
  if (nativeMenu) {
    nativeMenu.destroy();
    nativeMenu = null;
  }
  if (panel && !panel.isDestroyed()) panel.destroy();
  panel = null;
}
