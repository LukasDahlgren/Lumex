/**
 * Loader for the macOS-only in-process native player host addon
 * (`assets/mac-player-host/lumex-mac-player-host.node`).
 *
 * Owns the playback NSWindow, borderless fullscreen presentation, CALayerHost
 * (which displays frames exported by the Seatbelt-sandboxed Lumex Player worker
 * via CAContext), and the NativeHUD inside Lumex.app so macOS sees a single app.
 */
import fs from "node:fs";
import path from "node:path";
import type { NamedTrack } from "./movie-playback-settings";
import type { UpNextPlayerCard } from "./up-next";
import { isValidRemoteStreamQuality } from "./remote-host";
import type { OverlayStats } from "../shared/types";

export interface HostGeometry {
  width: number;
  height: number;
  scale: number;
  screenX: number;
  screenY: number;
  fullscreen: boolean;
  /** How far above SDR white the window's screen can go right now; 1 means no HDR headroom. */
  headroom?: number;
}

export type NativeMacPlayerHostEvent =
  | ({ type: "geometry-changed" } & HostGeometry)
  | { type: "window-state"; state: Record<string, unknown> }
  | { type: "close-requested" }
  | { type: "request-stats" }
  | { type: "toggle-pause" }
  | { type: "set-paused"; paused: boolean }
  | { type: "seek-relative"; deltaSec: number }
  | { type: "seek-keyframes"; positionSec: number }
  | { type: "set-volume"; volume: number }
  | { type: "add-volume"; delta: number }
  | { type: "toggle-mute" }
  | { type: "set-audio-track"; trackId: number | "no" | "auto" }
  | { type: "set-subtitle-track"; trackId: number | "no" | "auto" }
  | { type: "set-subtitle-appearance"; yellow: boolean; background: boolean }
  | { type: "set-sub-scale"; scale: number }
  | { type: "set-sub-pos"; position: number }
  | { type: "set-sub-brightness"; brightness: number }
  | { type: "keypress"; key: string }
  | { type: "skip"; kind: "intro" | "credits" | "up-next" }
  | { type: "mark"; kind: "intro-end" | "credits-start" }
  | { type: "up-next-select"; id: string }
  | { type: "up-next-dismiss" | "up-next-close" }
  | { type: "select-quality"; quality: string }
  | { type: "rename-track"; track: "audio" | "sub"; id: string; name: string };

interface RawNativeMacPlayerHostAddon {
  init(onEvent: (eventJson: string) => void): boolean;
  openWindow(optionsJson: string): void;
  closeWindow(): void;
  attachSurface(contextId: number, width: number, height: number, scale: number): void;
  detachSurface(): void;
  focusWindow(): void;
  setFullscreen(fullscreen: boolean): void;
  getWindowState(): string | undefined;
  updateStatus(statusJson: string): void;
  updateStats(statsJson: string): void;
  setTrackNames(namesJson: string): void;
  setSkipPrompt(kind: string, label: string): void;
  setUpNext(payloadJson: string): void;
  setUpNextPoster(itemId: string, data: Buffer): void;
  setRemoteQuality(enabled: boolean, quality: string): void;
  setRemoteConnection(stateJson: string): void;
  destroy(): void;
}

export type NativeMacPlayerHostEventListener = (event: NativeMacPlayerHostEvent) => void;

export interface NativeMacPlayerHostHandle {
  setEventListener(listener: NativeMacPlayerHostEventListener): void;
  clearEventListener(listener: NativeMacPlayerHostEventListener): void;
  openWindow(options: { title: string; fullscreen?: boolean; audioLanguage?: string }): void;
  closeWindow(): void;
  attachSurface(contextId: number, width: number, height: number, scale: number): void;
  detachSurface(): void;
  focusWindow(): void;
  setFullscreen(fullscreen: boolean): void;
  getWindowState(): Record<string, unknown> | null;
  updateStatus(status: Record<string, unknown>): void;
  updateStats(stats: OverlayStats): void;
  setTrackNames(names: readonly NamedTrack[]): void;
  setSkipPrompt(kind: "intro" | "credits" | "up-next" | "notice" | "none", label?: string): void;
  setUpNext(payload: {
    visible: boolean;
    ended?: boolean;
    autoplaySec?: number;
    armEof?: boolean;
    items?: UpNextPlayerCard[];
  }): void;
  setUpNextPoster(id: string, data: Buffer): void;
  setRemoteQuality(enabled: boolean, quality: string): void;
  setRemoteConnection(params: Record<string, unknown>): void;
  destroy(): void;
}

const ALLOWED_SKIP_KINDS = new Set(["intro", "credits", "up-next"]);
const ALLOWED_MARK_KINDS = new Set(["intro-end", "credits-start"]);
const UP_NEXT_ID_RE = /^[0-9]{1,2}$/;

function resolveAddonPath(): string | null {
  if (process.platform !== "darwin") return null;
  let electronApp: { getAppPath?: () => string } | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    electronApp = (require("electron") as { app?: { getAppPath?: () => string } }).app;
  } catch {
    // Headless Node unit test without Electron runtime.
  }
  const candidates = [
    ...(process.resourcesPath
      ? [
          path.join(process.resourcesPath, "app.asar.unpacked", "assets", "mac-player-host", "lumex-mac-player-host.node"),
          path.join(process.resourcesPath, "assets", "mac-player-host", "lumex-mac-player-host.node"),
        ]
      : []),
    ...(electronApp && typeof electronApp.getAppPath === "function"
      ? [path.join(electronApp.getAppPath(), "assets", "mac-player-host", "lumex-mac-player-host.node")]
      : []),
    path.resolve(__dirname, "..", "..", "assets", "mac-player-host", "lumex-mac-player-host.node"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Try next location.
    }
  }
  return null;
}

function parseTrackId(raw: unknown): number | "no" | "auto" | null {
  if (raw === "no" || raw === "auto") return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === "string" && /^\d{1,6}$/.test(raw)) return Number(raw);
  return null;
}

export function parseNativeMacPlayerHostEvent(raw: string): NativeMacPlayerHostEvent | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return null;
    switch (parsed.type) {
      case "geometry-changed": {
        const { width, height, scale, screenX, screenY, fullscreen, headroom } = parsed;
        if (
          typeof width === "number" && Number.isFinite(width) && width >= 1 &&
          typeof height === "number" && Number.isFinite(height) && height >= 1 &&
          typeof scale === "number" && Number.isFinite(scale) && scale > 0
        ) {
          return {
            type: "geometry-changed",
            width,
            height,
            scale,
            screenX: typeof screenX === "number" && Number.isFinite(screenX) ? screenX : 0,
            screenY: typeof screenY === "number" && Number.isFinite(screenY) ? screenY : 0,
            fullscreen: Boolean(fullscreen),
            ...(typeof headroom === "number" && Number.isFinite(headroom) && headroom >= 1 ? { headroom } : {}),
          };
        }
        return null;
      }
      case "window-state":
        return parsed.state && typeof parsed.state === "object" && !Array.isArray(parsed.state)
          ? { type: "window-state", state: parsed.state as Record<string, unknown> }
          : null;
      case "close-requested":
      case "request-stats":
      case "toggle-pause":
      case "toggle-mute":
      case "up-next-dismiss":
      case "up-next-close":
        return { type: parsed.type };
      case "set-paused":
        return typeof parsed.paused === "boolean"
          ? { type: "set-paused", paused: parsed.paused }
          : null;
      case "seek-relative":
        return typeof parsed.deltaSec === "number" && Number.isFinite(parsed.deltaSec)
          ? { type: "seek-relative", deltaSec: parsed.deltaSec }
          : null;
      case "seek-keyframes":
        return typeof parsed.positionSec === "number" && Number.isFinite(parsed.positionSec) && parsed.positionSec >= 0
          ? { type: "seek-keyframes", positionSec: parsed.positionSec }
          : null;
      case "set-volume":
        return typeof parsed.volume === "number" && Number.isFinite(parsed.volume)
          ? { type: "set-volume", volume: Math.max(0, Math.min(100, parsed.volume)) }
          : null;
      case "add-volume":
        return typeof parsed.delta === "number" && Number.isFinite(parsed.delta)
          ? { type: "add-volume", delta: parsed.delta }
          : null;
      case "set-audio-track": {
        const trackId = parseTrackId(parsed.trackId);
        return trackId !== null ? { type: "set-audio-track", trackId } : null;
      }
      case "set-subtitle-track": {
        const trackId = parseTrackId(parsed.trackId);
        return trackId !== null ? { type: "set-subtitle-track", trackId } : null;
      }
      case "set-subtitle-appearance":
        return typeof parsed.yellow === "boolean" && typeof parsed.background === "boolean"
          ? { type: "set-subtitle-appearance", yellow: parsed.yellow, background: parsed.background }
          : null;
      case "set-sub-scale":
        return typeof parsed.scale === "number" && Number.isFinite(parsed.scale)
          ? { type: "set-sub-scale", scale: parsed.scale }
          : null;
      case "set-sub-pos":
        return typeof parsed.position === "number" && Number.isFinite(parsed.position)
          ? { type: "set-sub-pos", position: parsed.position }
          : null;
      case "set-sub-brightness":
        return typeof parsed.brightness === "number" && Number.isFinite(parsed.brightness)
          ? { type: "set-sub-brightness", brightness: parsed.brightness }
          : null;
      case "keypress":
        return typeof parsed.key === "string" && parsed.key.length > 0 && parsed.key.length <= 32
          ? { type: "keypress", key: parsed.key }
          : null;
      case "skip":
        return typeof parsed.kind === "string" && ALLOWED_SKIP_KINDS.has(parsed.kind)
          ? { type: "skip", kind: parsed.kind as "intro" | "credits" | "up-next" }
          : null;
      case "mark":
        return typeof parsed.kind === "string" && ALLOWED_MARK_KINDS.has(parsed.kind)
          ? { type: "mark", kind: parsed.kind as "intro-end" | "credits-start" }
          : null;
      case "up-next-select":
        return typeof parsed.id === "string" && UP_NEXT_ID_RE.test(parsed.id)
          ? { type: "up-next-select", id: parsed.id }
          : null;
      case "select-quality":
        return typeof parsed.quality === "string" && isValidRemoteStreamQuality(parsed.quality)
          ? { type: "select-quality", quality: parsed.quality }
          : null;
      case "rename-track":
        return (parsed.track === "audio" || parsed.track === "sub") &&
          typeof parsed.id === "string" && /^[0-9]{1,6}$/.test(parsed.id) &&
          typeof parsed.name === "string"
          ? { type: "rename-track", track: parsed.track, id: parsed.id, name: parsed.name.slice(0, 512) }
          : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

let sharedHost: NativeMacPlayerHostHandle | null = null;
let sharedLoadAttempted = false;

export function getSharedNativeMacPlayerHost(): NativeMacPlayerHostHandle | null {
  if (sharedHost) return sharedHost;
  if (sharedLoadAttempted) return null;
  if (process.platform !== "darwin" || !process.versions.electron) return null;
  sharedLoadAttempted = true;

  const addonPath = resolveAddonPath();
  if (!addonPath) {
    console.warn("[mac-player-host] Native player host addon not found.");
    return null;
  }

  let addon: RawNativeMacPlayerHostAddon;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    addon = require(addonPath) as RawNativeMacPlayerHostAddon;
  } catch (err) {
    console.warn("[mac-player-host] Could not load native player host addon:", err);
    return null;
  }

  let activeListener: NativeMacPlayerHostEventListener | null = null;
  let destroyed = false;

  try {
    const ok = addon.init((rawJson) => {
      if (destroyed) return;
      const event = parseNativeMacPlayerHostEvent(rawJson);
      if (event && activeListener) {
        try {
          activeListener(event);
        } catch {
          // Listener errors must not crash the N-API callback bridge.
        }
      }
    });
    if (!ok) return null;
  } catch (err) {
    console.warn("[mac-player-host] Native player host init failed:", err);
    return null;
  }

  sharedHost = {
    setEventListener(listener) {
      activeListener = listener;
    },
    clearEventListener(listener) {
      if (activeListener === listener) activeListener = null;
    },
    openWindow(options) {
      if (!destroyed) addon.openWindow(JSON.stringify(options));
    },
    closeWindow() {
      if (!destroyed) addon.closeWindow();
    },
    attachSurface(contextId, width, height, scale) {
      if (!destroyed) addon.attachSurface(contextId, width, height, scale);
    },
    detachSurface() {
      if (!destroyed) addon.detachSurface();
    },
    focusWindow() {
      if (!destroyed) addon.focusWindow();
    },
    setFullscreen(fullscreen) {
      if (!destroyed) addon.setFullscreen(fullscreen);
    },
    getWindowState() {
      if (destroyed) return null;
      try {
        const raw = addon.getWindowState();
        if (!raw) return null;
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    },
    updateStatus(status) {
      if (!destroyed) addon.updateStatus(JSON.stringify(status));
    },
    updateStats(stats) {
      if (!destroyed) addon.updateStats(JSON.stringify(stats));
    },
    setTrackNames(names) {
      if (!destroyed) {
        addon.setTrackNames(JSON.stringify(names.map(({ type, id, name }) => ({ type, id, name }))));
      }
    },
    setSkipPrompt(kind, label = "") {
      if (!destroyed) addon.setSkipPrompt(kind, label.slice(0, 80));
    },
    setUpNext(payload) {
      if (!destroyed) addon.setUpNext(JSON.stringify(payload));
    },
    setUpNextPoster(id, data) {
      if (!destroyed && data.length > 0) addon.setUpNextPoster(id.slice(0, 16), data);
    },
    setRemoteQuality(enabled, quality) {
      if (!destroyed) {
        const safeQuality = isValidRemoteStreamQuality(quality) ? quality : "original";
        addon.setRemoteQuality(enabled, safeQuality);
      }
    },
    setRemoteConnection(params) {
      if (!destroyed) addon.setRemoteConnection(JSON.stringify(params));
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      activeListener = null;
      sharedHost = null;
      sharedLoadAttempted = false;
      try {
        addon.destroy();
      } catch {
        // Best-effort cleanup.
      }
    },
  };
  return sharedHost;
}

export function destroySharedNativeMacPlayerHost(): void {
  sharedHost?.destroy();
}
