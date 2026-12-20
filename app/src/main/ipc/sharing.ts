import * as path from "path";
import type { DlnaDeviceDecision, DlnaSettings, DlnaStartOptions } from "../../shared/types";
import { WEB_SHARE_IPC, type WebShareState } from "../../shared/web-share-protocol";
import {
  getDlnaSettings,
  getDlnaState,
  respondDlnaDevice,
  startDlnaServer,
  stopDlnaServer,
  updateDlnaSettings,
} from "../dlna";
import {
  newWebSharePairingCode,
  revokeWebShareDevice,
  setWebShareDeviceUpload,
  setWebShareStateListener,
  stopWebShare,
} from "../web-share";
import { getWebShareHostState, initWebShareTrust, startWebShareHost, withActiveMdnsUrl } from "../web-share-host";
import { getSharingActivity } from "../sharing-dashboard";
import type { IpcContext } from "./shared";

export function registerSharingIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow, syncSharingPowerSaveBlocker, choosePlaybackStart } = ctx;

  const publishDlnaState = (dlnaState: ReturnType<typeof getDlnaState>) => {
    syncSharingPowerSaveBlocker();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("lumex:dlna-state", dlnaState);
  };

  handleTrusted("lumex:getDlnaState", () => getDlnaState());
  handleTrusted("lumex:setDlnaRunning", async (_event, running: boolean, options?: string | DlnaStartOptions) => {
    if (running === true) {
      let resolvedOptions = options;
      if (
        options &&
        typeof options === "object" &&
        typeof options.singleMoviePath === "string" &&
        options.singleMoviePath.trim() &&
        options.startAtSeconds === undefined
      ) {
        const cleanRelPath = options.singleMoviePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        const title = options.singleMovieTitle?.trim() || path.basename(cleanRelPath);
        const startSec = await choosePlaybackStart(getMainWindow(), cleanRelPath, title);
        if (startSec === null) return;
        resolvedOptions = { ...options, startAtSeconds: startSec };
      }
      startDlnaServer(resolvedOptions, publishDlnaState);
    }
    if (running === false) stopDlnaServer(publishDlnaState);
  });

  const publishWebShareState = (state: WebShareState) => {
    syncSharingPowerSaveBlocker();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(WEB_SHARE_IPC.stateEvent, state);
  };
  initWebShareTrust();
  setWebShareStateListener((state) => publishWebShareState(withActiveMdnsUrl(state)));

  handleTrusted(WEB_SHARE_IPC.getState, () => getWebShareHostState());
  handleTrusted(WEB_SHARE_IPC.setRunning, async (_event, running: unknown) => {
    if (running === true) return startWebShareHost(publishWebShareState);
    if (running === false) return stopWebShare();
    return getWebShareHostState();
  });
  handleTrusted(WEB_SHARE_IPC.newPairingCode, () => withActiveMdnsUrl(newWebSharePairingCode()));
  handleTrusted(WEB_SHARE_IPC.revokeDevice, (_event, deviceId: unknown) =>
    typeof deviceId === "string" ? withActiveMdnsUrl(revokeWebShareDevice(deviceId)) : getWebShareHostState(),
  );
  handleTrusted(WEB_SHARE_IPC.setDeviceUpload, (_event, deviceId: unknown, canUpload: unknown) =>
    typeof deviceId === "string" && typeof canUpload === "boolean"
      ? withActiveMdnsUrl(setWebShareDeviceUpload(deviceId, canUpload))
      : getWebShareHostState(),
  );

  handleTrusted("lumex:getSharingActivity", () => getSharingActivity());
  handleTrusted("lumex:getDlnaSettings", () => getDlnaSettings());
  handleTrusted("lumex:updateDlnaSettings", (_event, patch: Partial<DlnaSettings>) =>
    updateDlnaSettings(patch, publishDlnaState),
  );
  handleTrusted("lumex:respondDlnaDevice", (_event, ip: string, decision: DlnaDeviceDecision, label?: string) =>
    respondDlnaDevice(ip, decision, label, publishDlnaState),
  );
}
