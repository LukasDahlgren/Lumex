import fs from "node:fs";
import path from "node:path";
import type { BrowserWindow as ElectronBrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import {
  SPRITE_COLS,
  SPRITE_COUNT,
  SPRITE_ROWS,
  SPRITE_TILE_H,
  SPRITE_TILE_W,
  getLocalSpriteJpgPath,
} from "./sprites";
import type { HelperStatus, HelperWindowState, NativePlayerSession } from "./native-mac-player";
import type { ExternalOverlayPatch } from "./playback-ipc";
import type {
  OverlayCommand,
  OverlayPlaybackState,
  OverlayStats,
  OverlayTrack,
  OverlayUiEvent,
} from "../shared/types";

const MAX_SPRITE_BYTES = 12 * 1024 * 1024;

export function usesGpuPlayerOverlay(): boolean {
  return Boolean(process.versions.electron) && process.env.LUMEX_LEGACY_OSD !== "1";
}

function getElectron(): typeof import("electron") | null {
  if (!process.versions.electron) return null;
  try {
    return require("electron") as typeof import("electron");
  } catch {
    return null;
  }
}

export interface ExternalMpvOverlayAdapter {
  sendMpvCommand: (command: unknown[]) => Promise<void>;
  getMpvProperty?: (name: string) => Promise<unknown>;
  quitApp?: () => void;
  closePlayer: () => void;
}

interface ActiveOverlayTarget {
  kind: "native" | "external";
  relPath?: string;
  sendCommand: (cmd: OverlayCommand) => Promise<void>;
  getStats: () => Promise<OverlayStats | null>;
  moveWindow?: (dx: number, dy: number) => void;
  cleanup: () => void;
}

function createInitialState(title = ""): OverlayPlaybackState {
  return {
    platform: process.platform,
    positionSec: 0,
    durationSec: null,
    paused: false,
    volume: 15,
    mute: false,
    seekable: true,
    fullscreen: true,
    mediaTitle: title,
    buffering: false,
    bufferPercent: null,
    audioTracks: [],
    subtitleTracks: [],
    aid: "auto",
    sid: "auto",
    subScale: 1,
    subBrightness: 100,
    hasSprite: false,
    spriteCols: SPRITE_COLS,
    spriteRows: SPRITE_ROWS,
    spriteCount: SPRITE_COUNT,
    spriteTileW: SPRITE_TILE_W,
    spriteTileH: SPRITE_TILE_H,
    focused: true,
    loaded: false,
  };
}

function validateOverlayCommand(raw: unknown): OverlayCommand | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cmd = raw as Record<string, unknown>;
  switch (cmd.type) {
    case "toggle-pause":
    case "toggle-mute":
    case "toggle-fullscreen":
    case "minimize":
    case "maximize":
    case "close":
    case "quit-app":
      return { type: cmd.type };
    case "seek":
      if (typeof cmd.positionSec === "number" && Number.isFinite(cmd.positionSec) && cmd.positionSec >= 0 && cmd.positionSec <= 1e9) {
        return { type: "seek", positionSec: cmd.positionSec };
      }
      return null;
    case "seek-relative":
      if (typeof cmd.deltaSec === "number" && Number.isFinite(cmd.deltaSec) && Math.abs(cmd.deltaSec) <= 86400) {
        return { type: "seek-relative", deltaSec: cmd.deltaSec };
      }
      return null;
    case "set-volume":
      if (typeof cmd.volume === "number" && Number.isFinite(cmd.volume) && cmd.volume >= 0 && cmd.volume <= 150) {
        return { type: "set-volume", volume: Math.round(cmd.volume) };
      }
      return null;
    case "set-fullscreen":
      if (typeof cmd.fullscreen === "boolean") {
        return { type: "set-fullscreen", fullscreen: cmd.fullscreen };
      }
      return null;
    case "set-audio-track":
    case "set-subtitle-track": {
      const id = cmd.trackId;
      if (id === "no" || id === "auto" || (typeof id === "number" && Number.isSafeInteger(id) && id >= 0 && id <= 999999)) {
        return { type: cmd.type, trackId: id };
      }
      return null;
    }
    case "set-sub-scale":
      if (typeof cmd.scale === "number" && Number.isFinite(cmd.scale) && cmd.scale >= 0.25 && cmd.scale <= 4) {
        return { type: "set-sub-scale", scale: Math.round(cmd.scale * 100) / 100 };
      }
      return null;
    case "set-sub-brightness":
      if (typeof cmd.brightness === "number" && Number.isFinite(cmd.brightness) && cmd.brightness >= 10 && cmd.brightness <= 500) {
        return { type: "set-sub-brightness", brightness: Math.round(cmd.brightness) };
      }
      return null;
    case "set-cursor-hidden":
      if (typeof cmd.hidden === "boolean") {
        return { type: "set-cursor-hidden", hidden: cmd.hidden };
      }
      return null;
    default:
      return null;
  }
}

class PlayerOverlayManager {
  private win: ElectronBrowserWindow | null = null;
  private ipcRegistered = false;
  private target: ActiveOverlayTarget | null = null;
  private state: OverlayPlaybackState = createInitialState();
  private lastWindowState: HelperWindowState | null = null;
  private interactive = false;
  private readyToSend = false;
  private lastPushedAt = 0;
  private pushTimer: NodeJS.Timeout | null = null;
  private boundsSettleTimer: NodeJS.Timeout | null = null;
  private cachedSpriteKey = "";
  private cachedSpriteDataUrl: string | null = null;

  private isTrustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    if (!this.win || this.win.isDestroyed()) return false;
    if (event.sender !== this.win.webContents) return false;
    if (event.senderFrame && event.senderFrame !== this.win.webContents.mainFrame) return false;
    return true;
  }

  private ensureIpc(): void {
    if (this.ipcRegistered) return;
    const electron = getElectron();
    if (!electron) return;
    this.ipcRegistered = true;

    electron.ipcMain.handle("lumex-overlay:command", async (event, rawCmd: unknown) => {
      if (!this.isTrustedSender(event)) throw new Error("Untrusted overlay IPC sender");
      const cmd = validateOverlayCommand(rawCmd);
      if (!cmd) return { ok: false, error: "Invalid overlay command" };
      if (!this.target) return { ok: false, error: "No active player" };
      try {
        await this.target.sendCommand(cmd);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });

    electron.ipcMain.on("lumex-overlay:interactive", (event, value: unknown) => {
      if (!this.isTrustedSender(event)) return;
      this.setInteractive(Boolean(value));
    });

    electron.ipcMain.handle("lumex-overlay:getStats", async (event) => {
      if (!this.isTrustedSender(event)) throw new Error("Untrusted overlay IPC sender");
      if (!this.target) return null;
      try {
        return await this.target.getStats();
      } catch {
        return null;
      }
    });

    electron.ipcMain.handle("lumex-overlay:getSpriteUrl", async (event) => {
      if (!this.isTrustedSender(event)) throw new Error("Untrusted overlay IPC sender");
      return this.loadSpriteDataUrl();
    });

    electron.ipcMain.on("lumex-overlay:drag", (event, dx: unknown, dy: unknown) => {
      if (!this.isTrustedSender(event)) return;
      if (typeof dx !== "number" || typeof dy !== "number" || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
      if (Math.abs(dx) > 4000 || Math.abs(dy) > 4000) return;
      this.target?.moveWindow?.(dx, dy);
    });
  }

  private loadSpriteDataUrl(): string | null {
    const relPath = this.target?.relPath;
    if (!relPath) return null;
    if (this.cachedSpriteKey === relPath) return this.cachedSpriteDataUrl;
    try {
      const jpgPath = getLocalSpriteJpgPath(relPath);
      if (!fs.existsSync(jpgPath)) {
        this.cachedSpriteKey = relPath;
        this.cachedSpriteDataUrl = null;
        return null;
      }
      const stat = fs.statSync(jpgPath);
      if (stat.size === 0 || stat.size > MAX_SPRITE_BYTES) {
        this.cachedSpriteKey = relPath;
        this.cachedSpriteDataUrl = null;
        return null;
      }
      const b64 = fs.readFileSync(jpgPath).toString("base64");
      this.cachedSpriteKey = relPath;
      this.cachedSpriteDataUrl = `data:image/jpeg;base64,${b64}`;
      return this.cachedSpriteDataUrl;
    } catch {
      return null;
    }
  }

  private ensureWindow(): ElectronBrowserWindow | null {
    if (!usesGpuPlayerOverlay()) return null;
    const electron = getElectron();
    if (!electron || !electron.app.isReady()) return null;
    this.ensureIpc();
    if (this.win && !this.win.isDestroyed()) return this.win;

    const preloadPath = path.join(__dirname, "../preload/overlay.js");
    const htmlPath = path.join(__dirname, "../renderer/player-overlay.html");
    if (!fs.existsSync(htmlPath) || !fs.existsSync(preloadPath)) return null;

    const win = new electron.BrowserWindow({
      show: false,
      transparent: true,
      frame: false,
      hasShadow: false,
      skipTaskbar: true,
      // Keep resizable: true so setBounds() can shrink/grow between fullscreen and windowed on macOS.
      resizable: true,
      enableLargerThanScreen: true,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: process.platform !== "darwin",
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      backgroundColor: "#00000000",
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    win.setIgnoreMouseEvents(true, { forward: true });
    this.interactive = false;
    this.readyToSend = false;

    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => {
      event.preventDefault();
    });

    win.webContents.once("did-finish-load", () => {
      this.readyToSend = true;
      this.pushState(true);
    });

    win.on("focus", () => {
      this.syncVisibilityAndZOrder();
    });

    win.on("blur", () => {
      this.syncVisibilityAndZOrder();
    });

    win.on("closed", () => {
      if (this.win === win) {
        this.win = null;
        this.readyToSend = false;
      }
    });

    this.win = win;
    void win.loadFile(htmlPath).catch(() => {});
    return win;
  }

  private setInteractive(interactive: boolean): void {
    if (this.interactive === interactive) return;
    this.interactive = interactive;
    if (!this.win || this.win.isDestroyed()) return;
    if (interactive) {
      this.win.setIgnoreMouseEvents(false);
    } else {
      this.win.setIgnoreMouseEvents(true, { forward: true });
    }
  }

  private pushState(force = false): void {
    if (!this.win || this.win.isDestroyed() || !this.readyToSend) return;
    const now = Date.now();
    if (!force && now - this.lastPushedAt < 50) {
      if (!this.pushTimer) {
        this.pushTimer = setTimeout(() => {
          this.pushTimer = null;
          this.pushState(true);
        }, 50);
        this.pushTimer.unref();
      }
      return;
    }
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.lastPushedAt = now;
    try {
      this.win.webContents.send("lumex-overlay:state", this.state);
    } catch {
      // Window may be tearing down.
    }
  }

  private pushEvent(event: OverlayUiEvent): void {
    if (!this.win || this.win.isDestroyed() || !this.readyToSend) return;
    try {
      this.win.webContents.send("lumex-overlay:event", event);
    } catch {
      // Ignore during teardown.
    }
  }

  private syncVisibilityAndZOrder(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const ws = this.lastWindowState;
    if (!this.target || !ws || !ws.visible || ws.miniaturized || ws.boundsWidth < 50 || ws.boundsHeight < 50) {
      if (win.isVisible()) {
        this.setInteractive(false);
        win.hide();
      }
      return;
    }

    const active = ws.focused || win.isFocused();
    if (!active && !ws.fullscreen) {
      win.setAlwaysOnTop(false);
      if (win.isVisible()) {
        this.setInteractive(false);
        win.hide();
      }
      return;
    }

    const electron = getElectron();
    let targetBounds = {
      x: ws.boundsX,
      y: ws.boundsY,
      width: ws.boundsWidth,
      height: ws.boundsHeight,
    };
    if (ws.fullscreen && electron && process.platform === "win32") {
      // A maximized mpv window can extend beyond the monitor when it enters fullscreen.
      const display = electron.screen.getDisplayMatching(targetBounds).bounds;
      const x = Math.max(targetBounds.x, display.x);
      const y = Math.max(targetBounds.y, display.y);
      targetBounds = {
        x,
        y,
        width: Math.min(targetBounds.x + targetBounds.width, display.x + display.width) - x,
        height: Math.min(targetBounds.y + targetBounds.height, display.y + display.height) - y,
      };
    } else if (ws.fullscreen && electron) {
      const display = electron.screen.getDisplayMatching({
        x: ws.boundsX,
        y: ws.boundsY,
        width: Math.max(1, ws.boundsWidth),
        height: Math.max(1, ws.boundsHeight),
      });
      if (display?.bounds) {
        targetBounds = {
          x: display.bounds.x,
          y: display.bounds.y,
          width: display.bounds.width,
          height: display.bounds.height,
        };
      }
    }

    if (active) {
      win.setAlwaysOnTop(true, ws.fullscreen ? "screen-saver" : "floating", 1);
      if (process.platform === "darwin") {
        win.setVisibleOnAllWorkspaces(false);
      }
      const current = win.getBounds();
      // Fractional Windows scaling can round a setBounds/getBounds round trip by one DIP.
      const tolerance = process.platform === "win32" ? 1 : 0;
      if (
        Math.abs(current.x - targetBounds.x) > tolerance ||
        Math.abs(current.y - targetBounds.y) > tolerance ||
        Math.abs(current.width - targetBounds.width) > tolerance ||
        Math.abs(current.height - targetBounds.height) > tolerance
      ) {
        win.setBounds(targetBounds, false);
      }
      if (!win.isVisible()) {
        win.showInactive();
      }
    } else {
      win.setAlwaysOnTop(false);
      if (win.isVisible()) {
        this.setInteractive(false);
        win.hide();
      }
    }
  }

  private applyStatus(status: HelperStatus): void {
    let important = false;
    if (status.positionSec !== undefined) this.state.positionSec = status.positionSec;
    if (status.durationSec !== undefined) {
      if (this.state.durationSec !== status.durationSec) important = true;
      this.state.durationSec = status.durationSec;
    }
    if (status.paused !== undefined && this.state.paused !== status.paused) {
      this.state.paused = status.paused;
      important = true;
    }
    if (status.volume !== undefined && this.state.volume !== status.volume) {
      this.state.volume = status.volume;
      important = true;
    }
    if (status.mute !== undefined && this.state.mute !== status.mute) {
      this.state.mute = status.mute;
      important = true;
    }
    if (status.seekable !== undefined && this.state.seekable !== status.seekable) {
      this.state.seekable = status.seekable;
      important = true;
    }
    if (status.fullscreen !== undefined && this.state.fullscreen !== status.fullscreen) {
      this.state.fullscreen = status.fullscreen;
      important = true;
    }
    if (status.mediaTitle !== undefined && this.state.mediaTitle !== status.mediaTitle) {
      this.state.mediaTitle = status.mediaTitle;
      important = true;
    }
    if (status.subScale !== undefined && this.state.subScale !== status.subScale) {
      this.state.subScale = status.subScale;
      important = true;
    }
    if (status.subBrightness !== undefined && this.state.subBrightness !== status.subBrightness) {
      this.state.subBrightness = status.subBrightness;
      important = true;
    }
    if (status.buffering !== undefined && this.state.buffering !== status.buffering) {
      this.state.buffering = status.buffering;
      important = true;
    }
    if (status.bufferPercent !== undefined) {
      this.state.bufferPercent = status.bufferPercent;
    }
    if (status.audioTrack !== undefined && this.state.aid !== status.audioTrack) {
      this.state.aid = status.audioTrack;
      important = true;
    }
    if (status.subtitleTrack !== undefined && this.state.sid !== status.subtitleTrack) {
      this.state.sid = status.subtitleTrack;
      important = true;
    }
    if (status.tracks !== undefined) {
      this.state.audioTracks = status.tracks.filter((t): t is OverlayTrack => t.type === "audio");
      this.state.subtitleTracks = status.tracks.filter((t): t is OverlayTrack => t.type === "sub");
      important = true;
    }
    this.pushState(important);
  }

  attachNativeSession(
    session: NativePlayerSession,
    opts: { relPath?: string; title?: string; quitApp?: () => void }
  ): void {
    if (!usesGpuPlayerOverlay()) return;
    this.detach();
    const win = this.ensureWindow();
    if (!win) return;

    this.cachedSpriteKey = "";
    this.cachedSpriteDataUrl = null;
    this.state = createInitialState(opts.title || "");
    this.state.hasSprite = Boolean(opts.relPath && fs.existsSync(getLocalSpriteJpgPath(opts.relPath)));
    this.lastWindowState = null;

    const onWindowState = (ws: HelperWindowState) => {
      const prev = this.lastWindowState;
      this.lastWindowState = ws;
      const fsChanged = !prev || prev.fullscreen !== ws.fullscreen;
      const focusChanged = !prev || prev.focused !== ws.focused;
      const visChanged = !prev || prev.visible !== ws.visible || prev.miniaturized !== ws.miniaturized;
      const boundsChanged = Boolean(
        prev &&
        (prev.boundsX !== ws.boundsX ||
          prev.boundsY !== ws.boundsY ||
          prev.boundsWidth !== ws.boundsWidth ||
          prev.boundsHeight !== ws.boundsHeight)
      );

      this.state.fullscreen = ws.fullscreen;
      this.state.focused = ws.focused;

      if (!ws.fullscreen && boundsChanged && !fsChanged && !visChanged) {
        // Hide overlay during live window move/resize to avoid cross-process trailing,
        // flicker, and GPU contention with MoltenVK; snap once the drag settles.
        if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
          this.setInteractive(false);
          this.win.hide();
        }
        if (this.boundsSettleTimer) clearTimeout(this.boundsSettleTimer);
        this.boundsSettleTimer = setTimeout(() => {
          this.boundsSettleTimer = null;
          this.syncVisibilityAndZOrder();
        }, 140);
        this.boundsSettleTimer.unref();
        return;
      }

      if (this.boundsSettleTimer) {
        clearTimeout(this.boundsSettleTimer);
        this.boundsSettleTimer = null;
      }
      this.syncVisibilityAndZOrder();
      if (fsChanged || focusChanged) this.pushState(true);
    };
    const onStatus = (status: HelperStatus) => {
      this.state.loaded = true;
      this.applyStatus(status);
    };
    const onToggleStats = () => {
      this.pushEvent({ type: "toggle-stats" });
    };
    const onUserActivity = () => {
      this.pushEvent({ type: "user-activity" });
    };
    const onExit = () => {
      if (this.target?.cleanup === cleanup) {
        this.detach();
      }
    };

    session.on("window-state", onWindowState);
    session.on("status", onStatus);
    session.on("toggle-stats", onToggleStats);
    session.on("user-activity", onUserActivity);
    session.once("exit", onExit);

    const cleanup = () => {
      session.off("window-state", onWindowState);
      session.off("status", onStatus);
      session.off("toggle-stats", onToggleStats);
      session.off("user-activity", onUserActivity);
      session.off("exit", onExit);
    };

    this.target = {
      kind: "native",
      relPath: opts.relPath,
      cleanup,
      moveWindow: (dx, dy) => {
        void session.moveWindow(dx, dy).catch(() => {});
      },
      getStats: () => session.getStats(),
      sendCommand: async (cmd) => {
        switch (cmd.type) {
          case "toggle-pause":
            await session.togglePause();
            break;
          case "seek":
            await session.seek(cmd.positionSec);
            break;
          case "seek-relative":
            await session.seekRelative(cmd.deltaSec);
            break;
          case "set-volume":
            await session.setVolume(cmd.volume);
            break;
          case "toggle-mute":
            await session.toggleMute();
            break;
          case "set-fullscreen":
            await session.setFullscreen(cmd.fullscreen);
            break;
          case "toggle-fullscreen":
            await session.setFullscreen(!this.state.fullscreen);
            break;
          case "set-audio-track":
            await session.setAudioTrack(cmd.trackId);
            break;
          case "set-subtitle-track":
            await session.setSubtitleTrack(cmd.trackId);
            break;
          case "set-sub-scale":
            await session.setSubScale(cmd.scale);
            break;
          case "set-sub-brightness":
            await session.setSubBrightness(cmd.brightness);
            break;
          case "set-cursor-hidden":
            await session.setCursorHidden(cmd.hidden);
            break;
          case "minimize":
            await session.minimize();
            break;
          case "maximize":
            await session.setFullscreen(!this.state.fullscreen);
            break;
          case "close":
            await session.quit();
            break;
          case "quit-app":
            opts.quitApp?.();
            break;
        }
      },
    };

    this.pushEvent({ type: "reset" });
    this.pushState(true);
    void session.getWindowState().then((raw) => {
      if (raw && this.target?.cleanup === cleanup && typeof raw.boundsWidth === "number") {
        onWindowState({
          visible: Boolean(raw.visible),
          miniaturized: Boolean(raw.miniaturized),
          focused: Boolean(raw.focused),
          fullscreen: Boolean(raw.fullscreen),
          borderlessFullscreen: Boolean(raw.borderlessFullscreen),
          transitioning: Boolean(raw.transitioning),
          boundsX: Number(raw.boundsX) || 0,
          boundsY: Number(raw.boundsY) || 0,
          boundsWidth: Number(raw.boundsWidth) || 0,
          boundsHeight: Number(raw.boundsHeight) || 0,
        });
      }
    }).catch(() => {});
  }

  attachExternalMpv(
    adapter: ExternalMpvOverlayAdapter,
    opts: { relPath?: string; title?: string }
  ): {
    updateState: (patch: ExternalOverlayPatch) => void;
    toggleStats: () => void;
    detach: () => void;
  } {
    const noop = { updateState() {}, toggleStats() {}, detach() {} };
    if (!usesGpuPlayerOverlay()) return noop;
    this.detach();
    const win = this.ensureWindow();
    if (!win) return noop;

    const electron = getElectron();
    this.cachedSpriteKey = "";
    this.cachedSpriteDataUrl = null;
    this.state = createInitialState(opts.title || "");
    this.state.hasSprite = Boolean(opts.relPath && fs.existsSync(getLocalSpriteJpgPath(opts.relPath)));

    let clientWindow: ExternalOverlayPatch["clientWindow"] = null;
    const updateWindowBounds = (visible: boolean, miniaturized: boolean, focused: boolean, fullscreen: boolean) => {
      const bounds = process.platform === "win32"
        ? clientWindow && electron?.screen.screenToDipRect(null, clientWindow.bounds)
        : electron?.screen.getPrimaryDisplay().bounds ?? { x: 0, y: 0, width: 1280, height: 720 };
      this.lastWindowState = {
        visible: visible && Boolean(bounds),
        miniaturized,
        focused,
        fullscreen,
        borderlessFullscreen: fullscreen,
        transitioning: false,
        boundsX: bounds?.x ?? 0,
        boundsY: bounds?.y ?? 0,
        boundsWidth: bounds?.width ?? 0,
        boundsHeight: bounds?.height ?? 0,
      };
      this.syncVisibilityAndZOrder();
    };

    const cleanup = () => {};

    this.target = {
      kind: "external",
      relPath: opts.relPath,
      cleanup,
      getStats: async () => {
        if (!adapter.getMpvProperty) return null;
        const props = [
          "video-format", "video-params/w", "video-params/h", "container-fps", "video-bitrate",
          "video-params/pixelformat", "hwdec-current", "video-params/gamma",
          "current-tracks/video/dolby-vision-profile", "video-params/primaries",
          "video-target-params/primaries", "video-target-params/gamma", "tone-mapping",
          "video-params/max-cll", "video-params/max-fall", "video-target-params/max-luma",
          "audio-codec-name", "audio-params/hr-channels", "audio-params/samplerate",
          "audio-bitrate", "current-tracks/audio/lang", "audio-out-params/hr-channels",
          "demuxer-cache-duration", "demuxer-cache-state/total-bytes",
          "demuxer-cache-state/raw-input-rate", "paused-for-cache",
          "frame-drop-count", "decoder-frame-drop-count", "avsync", "display-fps",
        ];
        const out: OverlayStats = {};
        await Promise.all(props.map(async (prop) => {
          try {
            const val = await adapter.getMpvProperty!(prop);
            if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
              out[prop] = val;
            }
          } catch {
            // Property unavailable.
          }
        }));
        return out;
      },
      sendCommand: async (cmd) => {
        switch (cmd.type) {
          case "toggle-pause":
            await adapter.sendMpvCommand(["cycle", "pause"]);
            break;
          case "seek":
            await adapter.sendMpvCommand(["seek", cmd.positionSec, "absolute"]);
            break;
          case "seek-relative":
            await adapter.sendMpvCommand(["seek", cmd.deltaSec, "relative"]);
            break;
          case "set-volume":
            await adapter.sendMpvCommand(["set_property", "volume", cmd.volume]);
            break;
          case "toggle-mute":
            await adapter.sendMpvCommand(["cycle", "mute"]);
            break;
          case "set-fullscreen":
            await adapter.sendMpvCommand(["set_property", "fullscreen", cmd.fullscreen]);
            break;
          case "toggle-fullscreen":
            await adapter.sendMpvCommand(["cycle", "fullscreen"]);
            break;
          case "set-audio-track":
            await adapter.sendMpvCommand(["set_property", "aid", String(cmd.trackId)]);
            break;
          case "set-subtitle-track":
            await adapter.sendMpvCommand(["set_property", "sid", String(cmd.trackId)]);
            break;
          case "set-sub-scale":
            await adapter.sendMpvCommand(["script-message", "lumex-sub-scale", String(cmd.scale)]);
            await adapter.sendMpvCommand(["set_property", "sub-scale", cmd.scale]);
            break;
          case "set-sub-brightness":
            await adapter.sendMpvCommand(["script-message", "lumex-sub-brightness", String(cmd.brightness)]);
            break;
          case "set-cursor-hidden":
            await adapter.sendMpvCommand(["set_property", "cursor-autohide", cmd.hidden ? "always" : "no"]);
            break;
          case "minimize":
            await adapter.sendMpvCommand(["set_property", "window-minimized", true]);
            break;
          case "maximize":
            await adapter.sendMpvCommand(["cycle", "window-maximized"]);
            break;
          case "close":
            adapter.closePlayer();
            break;
          case "quit-app":
            adapter.quitApp?.();
            break;
        }
      },
    };

    this.pushEvent({ type: "reset" });
    this.pushState(true);

    let lastVisible = false;
    let lastMiniaturized = false;
    let lastFocused = true;

    return {
      updateState: (patch) => {
        if (this.target?.cleanup !== cleanup) return;
        this.state.loaded = true;
        if (patch.maximized !== undefined) this.state.maximized = patch.maximized;
        this.applyStatus(patch);
        if (patch.visible !== undefined) lastVisible = patch.visible;
        if (patch.miniaturized !== undefined) lastMiniaturized = patch.miniaturized;
        if (patch.focused !== undefined) lastFocused = patch.focused;
        if (patch.clientWindow !== undefined) clientWindow = patch.clientWindow;
        const focused = process.platform === "win32" ? Boolean(clientWindow?.focused) : lastFocused;
        updateWindowBounds(lastVisible, lastMiniaturized, focused, this.state.fullscreen);
      },
      toggleStats: () => {
        if (this.target?.cleanup === cleanup) this.pushEvent({ type: "toggle-stats" });
      },
      detach: () => {
        if (this.target?.cleanup === cleanup) this.detach();
      },
    };
  }

  updateMediaContext(relPath?: string, title?: string): void {
    if (!this.target) return;
    this.target.relPath = relPath;
    this.cachedSpriteKey = "";
    this.cachedSpriteDataUrl = null;
    this.state.mediaTitle = title || "";
    this.state.hasSprite = Boolean(relPath && fs.existsSync(getLocalSpriteJpgPath(relPath)));
    this.pushEvent({ type: "reset" });
    this.pushState(true);
  }

  detach(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.boundsSettleTimer) {
      clearTimeout(this.boundsSettleTimer);
      this.boundsSettleTimer = null;
    }
    this.target?.cleanup();
    this.target = null;
    this.lastWindowState = null;
    this.setInteractive(false);
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  destroy(): void {
    this.detach();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}

export const playerOverlay = new PlayerOverlayManager();
