import * as path from "path";
import { pathToFileURL } from "node:url";
import { ipcMain, powerSaveBlocker, type BrowserWindow } from "electron";
import { diagnosticLog } from "./diagnostic-log";
import { getDlnaState } from "./dlna";
import { isWebShareViewerEnabled } from "./web-share-host";
import { getHomeShare } from "./home-share-service";
import type { IpcContext } from "./ipc/shared";
import { registerAppIpcHandlers } from "./ipc/app";
import { registerCloudIpcHandlers } from "./ipc/cloud";
import { registerConnectionIpcHandlers } from "./ipc/connections";
import { registerDiscoverIpcHandlers } from "./ipc/discover";
import { registerLibraryIpcHandlers } from "./ipc/library";
import { choosePlaybackStart, registerPlaybackIpcHandlers } from "./ipc/playback";
import { registerRemoteHostIpcHandlers } from "./ipc/remote-host";
import { registerSharingIpcHandlers, type SharingController } from "./ipc/sharing";
import { registerTracksIpcHandlers } from "./ipc/tracks";
import { registerTransfersIpcHandlers } from "./ipc/transfers";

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
 * while either browser access or TV Sharing (DLNA) is active, letting the display sleep normally.
 */
export function syncSharingPowerSaveBlocker(active?: boolean): void {
  const shouldHold = active ?? (
    isWebShareViewerEnabled() ||
    getHomeShare().isStreaming() || // It can stay on for good, so only watching keeps the computer awake.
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

export interface RegisterIpcOptions {
  onBrowserShareChanged?: (enabled: boolean) => void;
}

export function registerIpcHandlers(
  getMainWindow: () => BrowserWindow | null,
  answerQuitPrompt: (choice: "keep" | "quit" | "background") => void = () => {},
  options: RegisterIpcOptions = {},
): { sharing: SharingController } {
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

  const ctx: IpcContext = {
    handleTrusted,
    getMainWindow,
    answerQuitPrompt,
    syncSharingPowerSaveBlocker,
    choosePlaybackStart,
  };

  registerAppIpcHandlers(ctx);
  const sharing = registerSharingIpcHandlers(ctx, {
    onBrowserShareChanged: options.onBrowserShareChanged,
  });
  registerCloudIpcHandlers(ctx);
  registerConnectionIpcHandlers(ctx);
  registerRemoteHostIpcHandlers(ctx);
  registerLibraryIpcHandlers(ctx);
  registerDiscoverIpcHandlers(ctx);
  registerPlaybackIpcHandlers(ctx);
  registerTransfersIpcHandlers(ctx);
  registerTracksIpcHandlers(ctx);
  return { sharing };
}
