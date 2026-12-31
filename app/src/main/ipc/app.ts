import { app, clipboard, shell } from "electron";
import type { AppInfo, LabsSettings, LabsState, UpdateState } from "../../shared/types";
import { DRIVE_REMOTE, getDataDir, getResolvedBins, REMOTE, getTmdbApiKey } from "../config";
import { getLabsState, setAllLabsEnabled, updateLabsSettings } from "../labs";
import { checkRemote, detectRclone, getSetupState, markSetupDone, readSetupState, testRemote } from "../setup-wizard";
import { getLibrarySnapshot, getLocalLibraryItemsWithStatus } from "../store";
import { checkForUpdates, downloadUpdate, getUpdateState, installUpdate, openReleasePage } from "../updater";
import { errorMessage, playerBin, type IpcContext } from "./shared";

export function registerAppIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, answerQuitPrompt, getMainWindow } = ctx;

  const broadcastLabsState = (state: LabsState): void => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send("lumex:labs-changed", state);
    }
  };

  handleTrusted("lumex:getLabsSettings", async (): Promise<LabsState> => {
    return getLabsState();
  });

  handleTrusted("lumex:updateLabsSettings", async (_event, patch: Partial<LabsSettings>): Promise<LabsState> => {
    const next = updateLabsSettings(patch && typeof patch === "object" ? patch : {});
    broadcastLabsState(next);
    return next;
  });

  handleTrusted("lumex:setAllLabsEnabled", async (_event, enabled: unknown): Promise<LabsState> => {
    const next = setAllLabsEnabled(Boolean(enabled));
    broadcastLabsState(next);
    return next;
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
      hasTmdbKey: Boolean(getTmdbApiKey()),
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
