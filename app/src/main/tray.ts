import fs from "node:fs";
import path from "node:path";
import { app, Menu, nativeImage, Tray, type BrowserWindow, type NativeImage, type Rectangle } from "electron";
import { REPO_ROOT } from "./config";

export interface TrayCallbacks {
  getMainWindow: () => BrowserWindow | null;
  onToggleWindow: () => void;
  onMenuAction: (action: string) => void;
  onQuit: () => void;
  isBrowserShareEnabled?: () => boolean;
  onToggleBrowserShare?: () => void;
  /** macOS: a click opens the sharing panel under the icon, and a right-click opens the menu. */
  onOpenPanel?: (iconBounds: Rectangle) => void;
  /** macOS: the native SwiftUI menu owns the NSStatusItem; tray.ts only supplies tooltips and the right-click menu. */
  nativeOwned?: boolean;
  onTooltipChange?: (tooltip: string) => void;
}

let trayInstance: Tray | null = null;
let trayCallbacks: TrayCallbacks | null = null;
let lastActiveJobCount = 0;
let lastBrowserShareEnabled = false;

export function resolveIconPath(preferIco: boolean, macAppIcon = false): string | null {
  const names = macAppIcon ? ["icon-mac.png", "icon.png"] : preferIco ? ["icon.ico", "icon.png"] : ["icon.png", "icon.ico"];
  const dirs = [
    ...(process.resourcesPath
      ? [
          path.join(process.resourcesPath, "app.asar.unpacked", "assets"),
          path.join(process.resourcesPath, "assets"),
        ]
      : []),
    path.join(app.getAppPath(), "assets"),
    path.resolve(__dirname, "..", "..", "assets"),
    path.join(REPO_ROOT, "ui"),
  ];

  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function createTrayImage(): NativeImage {
  // Prefer unpacked on-disk icon.ico on Windows; if inside .asar, load icon.png via buffer
  // because Win32 LoadImage cannot read .ico directly from an asar archive.
  const icoPath = process.platform === "win32" ? resolveIconPath(true) : null;
  if (icoPath && icoPath.toLowerCase().endsWith(".ico") && !icoPath.includes("app.asar" + path.sep)) {
    const img = nativeImage.createFromPath(icoPath);
    if (!img.isEmpty()) {
      return img;
    }
  }

  const pngPath = resolveIconPath(false);
  if (pngPath) {
    try {
      let img = nativeImage.createFromBuffer(fs.readFileSync(pngPath));
      if (!img.isEmpty()) {
        if (process.platform === "darwin") {
          img = img.resize({ width: 18, height: 18, quality: "best" });
        } else if (process.platform === "win32") {
          img = img.resize({ width: 32, height: 32, quality: "best" });
        } else if (process.platform === "linux") {
          img = img.resize({ width: 22, height: 22, quality: "best" });
        }
        return img;
      }
    } catch {
      // Fall through to createFromPath
    }
    const fallback = nativeImage.createFromPath(pngPath);
    if (!fallback.isEmpty()) {
      return fallback;
    }
  }

  return nativeImage.createEmpty();
}

function buildContextMenu(): Menu {
  const cbs = trayCallbacks;
  const win = cbs?.getMainWindow() ?? null;
  const isVisible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  const browserShareOn = Boolean(cbs?.isBrowserShareEnabled?.() ?? lastBrowserShareEnabled);

  return Menu.buildFromTemplate([
    {
      label: isVisible ? "Hide Lumex" : "Show Lumex",
      click: () => {
        cbs?.onToggleWindow();
      },
    },
    ...(cbs?.onToggleBrowserShare
      ? [
          { type: "separator" as const },
          {
            label: browserShareOn ? "Stop Browser Streaming" : "Start Browser Streaming",
            click: () => {
              cbs.onToggleBrowserShare?.();
            },
          },
        ]
      : []),
    { type: "separator" },
    {
      label: "Sync Library from Cloud",
      click: () => {
        cbs?.onMenuAction("refresh");
      },
    },
    {
      label: "Add Movie from URL",
      click: () => {
        cbs?.onMenuAction("add-url");
      },
    },
    {
      label: "Upload Local Files",
      click: () => {
        cbs?.onMenuAction("upload-files");
      },
    },
    { type: "separator" },
    {
      label: "Check for Updates...",
      click: () => {
        cbs?.onMenuAction("check-updates");
      },
    },
    { type: "separator" },
    {
      label: "Quit Lumex",
      click: () => {
        cbs?.onQuit();
      },
    },
  ]);
}

export function refreshTrayMenu(): void {
  if (!trayInstance || trayInstance.isDestroyed()) return;
  // On macOS a set menu would open on every click and hide the panel's click event.
  if (trayCallbacks?.onOpenPanel || trayCallbacks?.nativeOwned) return;
  trayInstance.setContextMenu(buildContextMenu());
}

export function popupTrayContextMenu(): void {
  if (!trayCallbacks) return;
  try {
    buildContextMenu().popup();
  } catch {
    // Ignore menu popup failures during teardown.
  }
}

function renderTrayTooltip(): void {
  const parts: string[] = [];
  if (lastActiveJobCount > 0) {
    const noun = lastActiveJobCount === 1 ? "active transfer" : "active transfers";
    parts.push(`${lastActiveJobCount} ${noun}`);
  }
  if (lastBrowserShareEnabled) {
    parts.push("Browser streaming on");
  }
  const tooltip = parts.length ? `Lumex — ${parts.join(" · ")}` : "Lumex";
  if (trayCallbacks?.nativeOwned) {
    trayCallbacks.onTooltipChange?.(tooltip);
    return;
  }
  if (!trayInstance || trayInstance.isDestroyed()) return;
  trayInstance.setToolTip(tooltip);
}

export function updateTrayTooltip(activeJobCount: number): void {
  lastActiveJobCount = Math.max(0, Math.floor(activeJobCount || 0));
  renderTrayTooltip();
}

export function updateTrayBrowserShare(enabled: boolean): void {
  lastBrowserShareEnabled = Boolean(enabled);
  renderTrayTooltip();
  refreshTrayMenu();
}

export function createTray(callbacks: TrayCallbacks): Tray | null {
  destroyTray();
  trayCallbacks = callbacks;

  if (callbacks.nativeOwned) {
    renderTrayTooltip();
    return null;
  }

  try {
    const icon = createTrayImage();
    trayInstance = new Tray(icon);
    updateTrayTooltip(lastActiveJobCount);
    refreshTrayMenu();

    trayInstance.on("click", (_event, bounds) => {
      if (trayCallbacks?.onOpenPanel) {
        trayCallbacks.onOpenPanel(bounds);
        return;
      }
      trayCallbacks?.onToggleWindow();
      refreshTrayMenu();
    });

    trayInstance.on("right-click", () => {
      if (trayCallbacks?.onOpenPanel) trayInstance?.popUpContextMenu(buildContextMenu());
      else refreshTrayMenu();
    });

    return trayInstance;
  } catch (err) {
    console.error("[tray] Failed to create system tray:", err);
    trayInstance = null;
    return null;
  }
}

export function destroyTray(): void {
  if (trayInstance && !trayInstance.isDestroyed()) {
    try {
      trayInstance.destroy();
    } catch {
      // Ignore destroy errors during shutdown
    }
  }
  trayInstance = null;
  trayCallbacks = null;
}
