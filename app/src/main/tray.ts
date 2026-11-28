import fs from "node:fs";
import path from "node:path";
import { app, Menu, nativeImage, Tray, type BrowserWindow, type NativeImage } from "electron";
import { REPO_ROOT } from "./config";

export interface TrayCallbacks {
  getMainWindow: () => BrowserWindow | null;
  onToggleWindow: () => void;
  onMenuAction: (action: string) => void;
  onQuit: () => void;
}

let trayInstance: Tray | null = null;
let trayCallbacks: TrayCallbacks | null = null;
let lastActiveJobCount = 0;

export function resolveIconPath(preferIco: boolean): string | null {
  const names = preferIco ? ["icon.ico", "icon.png"] : ["icon.png", "icon.ico"];
  const dirs = [
    path.join(app.getAppPath(), "assets"),
    path.resolve(__dirname, "..", "..", "assets"),
    path.join(REPO_ROOT, "ui"),
    ...(process.resourcesPath ? [path.join(process.resourcesPath, "assets")] : []),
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
  const iconPath = resolveIconPath(process.platform === "win32");
  if (!iconPath) {
    return nativeImage.createEmpty();
  }
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) {
    return img;
  }
  if (process.platform === "darwin") {
    img = img.resize({ width: 18, height: 18, quality: "best" });
  } else if (process.platform === "win32" && !iconPath.toLowerCase().endsWith(".ico")) {
    img = img.resize({ width: 16, height: 16, quality: "best" });
  } else if (process.platform === "linux") {
    img = img.resize({ width: 22, height: 22, quality: "best" });
  }
  return img;
}

function buildContextMenu(): Menu {
  const cbs = trayCallbacks;
  const win = cbs?.getMainWindow() ?? null;
  const isVisible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());

  return Menu.buildFromTemplate([
    {
      label: isVisible ? "Hide GWatch" : "Show GWatch",
      click: () => {
        cbs?.onToggleWindow();
      },
    },
    { type: "separator" },
    {
      label: "Sync Library from Drive",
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
      label: "Quit GWatch",
      click: () => {
        cbs?.onQuit();
      },
    },
  ]);
}

export function refreshTrayMenu(): void {
  if (!trayInstance || trayInstance.isDestroyed()) return;
  trayInstance.setContextMenu(buildContextMenu());
}

export function updateTrayTooltip(activeJobCount: number): void {
  lastActiveJobCount = Math.max(0, Math.floor(activeJobCount || 0));
  if (!trayInstance || trayInstance.isDestroyed()) return;
  if (lastActiveJobCount > 0) {
    const noun = lastActiveJobCount === 1 ? "active transfer" : "active transfers";
    trayInstance.setToolTip(`GWatch — ${lastActiveJobCount} ${noun}`);
  } else {
    trayInstance.setToolTip("GWatch");
  }
}

export function createTray(callbacks: TrayCallbacks): Tray | null {
  destroyTray();
  trayCallbacks = callbacks;

  try {
    const icon = createTrayImage();
    trayInstance = new Tray(icon);
    updateTrayTooltip(lastActiveJobCount);
    trayInstance.setContextMenu(buildContextMenu());

    trayInstance.on("click", () => {
      trayCallbacks?.onToggleWindow();
      refreshTrayMenu();
    });

    trayInstance.on("right-click", () => {
      refreshTrayMenu();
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
