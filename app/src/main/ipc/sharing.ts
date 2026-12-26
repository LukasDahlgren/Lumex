import * as path from "path";
import type {
  DlnaDeviceDecision,
  DlnaSettings,
  DlnaStartOptions,
  WebShareManagementActionResult,
  WebShareManagementState,
} from "../../shared/types";
import type { SharingLimit } from "../../shared/sharing-panel";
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
  setWebShareStateListener,
  stopWebShare,
} from "../web-share";
import { isWebShareViewerEnabled, setWebShareViewerEnabled, stopWebShareViewerPlayback, getWebShareHostState, initWebShareTrust, startWebShareHost, withActiveMdnsUrl } from "../web-share-host";
import { getWebShareManagementClient, type WebShareManagementClient } from "../web-share-management";
import { getHostCacheStatus, setHostCacheSize } from "../web-share-host-cache-service";
import { getRemoteControlStatus, getRemoteHosts, refreshRemoteHosts, setRemoteControlAllowed } from "../remote-control";
import { getSharingActivity } from "../sharing-dashboard";
import { errorMessage, type IpcContext } from "./shared";

export interface SharingIpcDependencies {
  management?: WebShareManagementClient;
  isViewerEnabled?: () => boolean;
  setViewerEnabled?: (enabled: boolean) => Promise<void>;
  onBrowserShareChanged?: (enabled: boolean) => void;
}

export interface SharingController {
  setBrowserShareEnabled: (enabled: boolean) => Promise<WebShareManagementActionResult>;
  endAllBrowserSessions: () => Promise<boolean>;
  setTvAccessRunning: (running: boolean) => Promise<WebShareState>;
  /** Starts with the saved TV Sharing settings. */
  setDlnaRunning: (running: boolean) => void;
  respondDlnaDevice: (ip: string, decision: DlnaDeviceDecision) => void;
  stopBrowserStream: (playbackId: string) => boolean;
  /** Saves the limit on converted streams, the same one as in TV Sharing settings. */
  setStreamLimit: (limit: SharingLimit) => void;
}

function unavailableState(viewerEnabled: boolean, message: string): WebShareManagementState {
  return {
    viewerEnabled,
    gateway: {
      reachable: false,
      passwordConfigured: false,
      sessionCount: 0,
      deviceCount: 0,
      error: "unavailable",
      message,
    },
    sessions: [],
    devices: [],
  };
}

export function registerSharingIpcHandlers(
  ctx: IpcContext,
  deps: SharingIpcDependencies = {},
): SharingController {
  const { handleTrusted, getMainWindow, syncSharingPowerSaveBlocker, choosePlaybackStart } = ctx;
  const isViewerEnabled = deps.isViewerEnabled ?? isWebShareViewerEnabled;
  const setViewerEnabled = deps.setViewerEnabled ?? setWebShareViewerEnabled;
  const notifyBrowserShareChanged = () => {
    const enabled = isViewerEnabled();
    deps.onBrowserShareChanged?.(enabled);
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("lumex:web-share-viewer-changed", enabled);
  };

  const managementClient = (): WebShareManagementClient | null => {
    if (deps.management) return deps.management;
    return typeof getWebShareManagementClient === "function" ? getWebShareManagementClient() : null;
  };

  // Stopping browser access ends live sessions but keeps remembered devices: only an explicit revoke forgets them.
  // Disabling while the gateway is offline still owes that; deliver it on the next reachable poll.
  let pendingEndAll = false;
  const flushPendingEnd = async (client: WebShareManagementClient | null): Promise<boolean> => {
    if (!pendingEndAll) return true;
    const result = await client?.endAllSessions().catch(() => null);
    if (result?.ok) pendingEndAll = false;
    return !pendingEndAll;
  };

  const loadManagementState = async (): Promise<WebShareManagementState> => {
    const enabled = isViewerEnabled();
    const client = managementClient();
    if (!client) return unavailableState(enabled, "Web Share management client is unavailable.");
    const state = await client.getManagementState(enabled);
    if (!pendingEndAll || !state.gateway.reachable) return state;
    return await flushPendingEnd(client) ? client.getManagementState(enabled) : state;
  };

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

  const setBrowserShareEnabled = async (enabled: boolean): Promise<WebShareManagementActionResult> => {
    try {
      if (enabled) {
        const { gateway } = await loadManagementState();
        if (!gateway.reachable || !gateway.passwordConfigured) {
          throw new Error("Connect the gateway and set a password before enabling browser access.");
        }
        if (!await flushPendingEnd(managementClient())) {
          throw new Error("Could not sign out earlier browser sessions. Try again when the gateway responds.");
        }
      }
      await setViewerEnabled(enabled);
      syncSharingPowerSaveBlocker();
      notifyBrowserShareChanged();
      if (!enabled) {
        pendingEndAll = true;
        if (!await flushPendingEnd(managementClient())) {
          return {
            ok: false,
            error: "unavailable",
            message: "Browser access stopped. Browser sessions will be signed out when the gateway reconnects.",
            state: await loadManagementState(),
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        error: "unavailable",
        message: errorMessage(err) || "Could not update browser access.",
        state: await loadManagementState(),
      };
    }
    return { ok: true, state: await loadManagementState() };
  };

  handleTrusted("lumex:getWebShareManagementState", async (): Promise<WebShareManagementState> => loadManagementState());

  handleTrusted(
    "lumex:setWebShareViewerEnabled",
    async (_event, enabled: unknown): Promise<WebShareManagementActionResult> => {
      if (typeof enabled !== "boolean") {
        return { ok: false, error: "bad_request", message: "Invalid browser access value." };
      }
      return setBrowserShareEnabled(enabled);
    },
  );

  handleTrusted(
    "lumex:setWebSharePassword",
    async (_event, password: unknown): Promise<WebShareManagementActionResult> => {
      if (typeof password !== "string") {
        return { ok: false, error: "bad_request", message: "Password must be a string." };
      }
      const client = managementClient();
      if (!client) {
        return { ok: false, error: "unavailable", message: "Web Share management client is unavailable." };
      }
      const result = await client.setPassword(password);
      if (!result.ok) return result;
      return { ok: true, state: await loadManagementState() };
    },
  );

  handleTrusted(
    "lumex:revokeWebShareSession",
    async (_event, sessionId: unknown): Promise<WebShareManagementActionResult> => {
      if (typeof sessionId !== "string") {
        return { ok: false, error: "bad_request", message: "Invalid session identifier." };
      }
      const client = managementClient();
      if (!client) {
        return { ok: false, error: "unavailable", message: "Web Share management client is unavailable." };
      }
      const result = await client.revokeSession(sessionId);
      if (!result.ok) return result;
      return { ok: true, revoked: result.revoked, state: await loadManagementState() };
    },
  );

  handleTrusted(
    "lumex:revokeWebShareRememberedDevice",
    async (_event, deviceId: unknown): Promise<WebShareManagementActionResult> => {
      if (typeof deviceId !== "string") {
        return { ok: false, error: "bad_request", message: "Invalid device identifier." };
      }
      const client = managementClient();
      if (!client) {
        return { ok: false, error: "unavailable", message: "Web Share management client is unavailable." };
      }
      const result = await client.revokeDevice(deviceId);
      if (!result.ok) return result;
      return { ok: true, revoked: result.revoked, state: await loadManagementState() };
    },
  );

  handleTrusted(
    "lumex:revokeAllWebShareSessions",
    async (): Promise<WebShareManagementActionResult> => {
      const client = managementClient();
      if (!client) {
        return { ok: false, error: "unavailable", message: "Web Share management client is unavailable." };
      }
      const result = await client.revokeAll();
      if (!result.ok) return result;
      pendingEndAll = false;
      return { ok: true, state: await loadManagementState() };
    },
  );

  handleTrusted(
    "lumex:stopWebShareBrowserStream",
    (_event, playbackId: unknown): { ok: boolean; stopped?: boolean; error?: string; message?: string } => {
      if (typeof playbackId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(playbackId)) {
        return { ok: false, error: "bad_request", message: "Invalid stream identifier." };
      }
      const stopped = typeof stopWebShareViewerPlayback === "function" ? stopWebShareViewerPlayback(playbackId) : false;
      return { ok: true, stopped };
    },
  );

  handleTrusted("lumex:getWebShareHostCache", () => getHostCacheStatus());
  handleTrusted("lumex:setWebShareHostCache", (_event, sizeGb: unknown) => setHostCacheSize(sizeGb));
  handleTrusted("lumex:getRemoteControl", () => getRemoteControlStatus());
  handleTrusted("lumex:getRemoteSharing", async () => {
    await refreshRemoteHosts();
    return getRemoteHosts();
  });
  handleTrusted("lumex:setRemoteControlAllowed", (_event, allowed: unknown) => setRemoteControlAllowed(allowed));
  handleTrusted("lumex:getSharingActivity", () => getSharingActivity());
  handleTrusted("lumex:getDlnaSettings", () => getDlnaSettings());
  handleTrusted("lumex:updateDlnaSettings", (_event, patch: Partial<DlnaSettings>) =>
    updateDlnaSettings(patch, publishDlnaState),
  );
  handleTrusted("lumex:respondDlnaDevice", (_event, ip: string, decision: DlnaDeviceDecision, label?: string) =>
    respondDlnaDevice(ip, decision, label, publishDlnaState),
  );

  return {
    setBrowserShareEnabled,
    endAllBrowserSessions: async () => {
      pendingEndAll = true;
      return flushPendingEnd(managementClient());
    },
    setTvAccessRunning: async (running) =>
      withActiveMdnsUrl(running ? await startWebShareHost(publishWebShareState) : await stopWebShare()),
    setDlnaRunning: (running) => {
      if (running) startDlnaServer(undefined, publishDlnaState);
      else stopDlnaServer(publishDlnaState);
    },
    respondDlnaDevice: (ip, decision) => {
      respondDlnaDevice(ip, decision, undefined, publishDlnaState);
    },
    stopBrowserStream: (playbackId) => stopWebShareViewerPlayback(playbackId),
    setStreamLimit: ({ maxBitrateMbps, maxResolution }) => {
      updateDlnaSettings({ maxBitrateMbps, maxResolution }, publishDlnaState);
    },
  };
}
