import { app, clipboard, shell } from "electron";
import type { AppInfo, UpdateState } from "../../shared/types";
import { DRIVE_REMOTE, getDataDir, getResolvedBins, REMOTE, TMDB_API_KEY } from "../config";
import { checkRemote, detectRclone, getSetupState, markSetupDone, readSetupState, testRemote } from "../setup-wizard";
import { getLibrarySnapshot, getLocalLibraryItemsWithStatus } from "../store";
import { checkForUpdates, downloadUpdate, getUpdateState, installUpdate, openReleasePage } from "../updater";
import { errorMessage, playerBin, type IpcContext } from "./shared";

export function registerAppIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow, requestQuit, answerQuitPrompt } = ctx;

  handleTrusted("lumex:windowAction", (event, action: unknown) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "fullscreen") win.setFullScreen(!win.isFullScreen());
  });

  handleTrusted("lumex:getAppInfo", async (): Promise<AppInfo> => {
    const bins = getResolvedBins();
    return {
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      dataDir: getDataDir(),
      remote: REMOTE,
      driveRemote: DRIVE_REMOTE,
      rcloneBin: bins.rclone,
      mpvBin: playerBin(),
      ffprobeBin: bins.ffprobe,
      hasTmdbKey: Boolean(TMDB_API_KEY),
    };
  });

  handleTrusted("lumex:getSetupState", () => {
    // Once setup was seen, skip the library scan below (it stats every local file).
    if (readSetupState()) return getSetupState({ driveFiles: 0, localFiles: 0, syncedAt: null });
    const snapshot = getLibrarySnapshot();
    return getSetupState({
      driveFiles: snapshot.files.length,
      localFiles: getLocalLibraryItemsWithStatus().length,
      syncedAt: snapshot.syncedAt || null,
    });
  });
  handleTrusted("lumex:setupDetectRclone", () => detectRclone());
  handleTrusted("lumex:setupCheckRemote", () => checkRemote());
  handleTrusted("lumex:setupTestRemote", () => testRemote());
  handleTrusted("lumex:setupFinish", (_event, outcome: unknown) => {
    try {
      markSetupDone(outcome);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:copyText", async (_event, text: string): Promise<{ ok: boolean }> => {
    try {
      if (typeof text !== "string") return { ok: false };
      clipboard.writeText(text);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  handleTrusted("lumex:openDataDir", async (): Promise<{ ok: boolean }> => {
    try {
      const err = await shell.openPath(getDataDir());
      return { ok: !err };
    } catch {
      return { ok: false };
    }
  });

  handleTrusted("lumex:quitApp", async (): Promise<{ ok: boolean }> => {
    setTimeout(() => {
      requestQuit();
    }, 50);
    return { ok: true };
  });

  handleTrusted("lumex:answerQuitPrompt", async (_event, choice: unknown): Promise<void> => {
    answerQuitPrompt(choice === "quit" || choice === "background" ? choice : "keep");
  });

  handleTrusted("lumex:getUpdateState", async (): Promise<UpdateState> => {
    return getUpdateState();
  });

  handleTrusted("lumex:checkForUpdates", async (): Promise<UpdateState> => {
    return checkForUpdates(true);
  });

  handleTrusted("lumex:downloadUpdate", async (): Promise<{ ok: boolean; error?: string }> => {
    return downloadUpdate();
  });

  handleTrusted("lumex:installUpdate", async (): Promise<{ ok: boolean; error?: string }> => {
    return installUpdate();
  });

  handleTrusted("lumex:openReleasePage", async (): Promise<{ ok: boolean }> => {
    return openReleasePage();
  });
}
