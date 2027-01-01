import * as path from "path";
import type {
  BrowserAccessMode,
  DomainSetupInput,
  DomainSetupResult,
  DlnaDeviceDecision,
  DlnaSettings,
  DlnaStartOptions,
  WebShareManagementActionResult,
  WebShareManagementErrorCode,
  WebShareManagementState,
} from "../../shared/types";
import type { SharingLimit } from "../../shared/sharing-panel";
import {
  getDlnaSettings,
  getDlnaState,
  respondDlnaDevice,
  startDlnaServer,
  stopDlnaServer,
  updateDlnaSettings,
} from "../dlna";
import { isLabEnabled, labDisabledError, type LabsFeatureKey } from "../labs";
import { getCloudflareTokenFile, getConfiguredCustomDomain, isDomainSharingSetUp, isWebShareViewerEnabled, setWebShareViewerEnabled, stopWebShareViewerPlayback } from "../web-share-host";
import { getHomeShare, setHomeShareListener } from "../home-share-service";
import type { HomeShare } from "../home-share";
import { getWebShareManagementClient, type WebShareManagementClient } from "../web-share-management";
import { syncBrowserAccessAddress, type AddressSyncResult } from "../web-share-access";
import { getMacDomainSetup, type MacDomainSetup } from "../mac-domain-setup";
import { diagnosticLog } from "../diagnostic-log";
import { getPerformanceStatus, setPerformanceSettings } from "../performance-limits";
import { getHostCacheStatus, setHostCacheSize } from "../web-share-host-cache-service";
import { getRemoteControlStatus, getRemoteHosts, refreshRemoteHosts, setRemoteControlAllowed } from "../remote-control";
import { getSharingActivity } from "../sharing-dashboard";
import { errorMessage, type IpcContext } from "./shared";

export interface SharingIpcDependencies {
  management?: WebShareManagementClient;
  isViewerEnabled?: () => boolean;
  setViewerEnabled?: (enabled: boolean) => Promise<void>;
  onBrowserShareChanged?: (enabled: boolean) => void;
  syncAddress?: (mode: BrowserAccessMode, host: string | undefined) => Promise<AddressSyncResult>;
  isLabEnabled?: (key: LabsFeatureKey) => boolean;
  homeShare?: HomeShare;
  isDomainSetUp?: () => boolean;
  domainSetup?: MacDomainSetup;
}

export interface SharingController {
  /** Browser streaming through the owner's domain. */
  setBrowserShareEnabled: (enabled: boolean) => Promise<WebShareManagementActionResult>;
  /**
   * The single Browser streaming switch of the tray, the Mac panel and remote control. It changes only the
   * owner's domain where that is set up, and the home network otherwise (isBrowserSwitchOn shows the same one).
   */
  setBrowserStreaming: (enabled: boolean) => Promise<{ ok: boolean; message?: string }>;
  /** At home, matching the Sharing page. */
  setHomeShare: (enabled: boolean) => Promise<{ ok: boolean; message?: string }>;
  /** Away from home: the owner's domain where that is set up, and Tailscale otherwise. */
  setAwayShare: (enabled: boolean) => Promise<{ ok: boolean; message?: string }>;
  setBrowserAccessMode: (mode: BrowserAccessMode) => Promise<WebShareManagementActionResult>;
  /** Last known gateway access mode ("tailscale" or "public"), or undefined when unreachable/unsupported. */
  getBrowserAccessMode?: () => BrowserAccessMode | undefined;
  /** Non-blocking background refresh of the cached gateway access mode. */
  refreshBrowserAccessMode?: () => void;
  endAllBrowserSessions: () => Promise<boolean>;
  /** Starts with the saved TVs (DLNA) settings. */
  setDlnaRunning: (running: boolean) => void;
  respondDlnaDevice: (ip: string, decision: DlnaDeviceDecision) => void;
  stopBrowserStream: (playbackId: string) => boolean;
  /** Saves the limit on converted streams, the same one as in the TVs (DLNA) settings. */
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
  const checkLab = deps.isLabEnabled ?? isLabEnabled;
  const homeShare = deps.homeShare ?? getHomeShare();
  const isDomainSetUp = deps.isDomainSetUp ?? isDomainSharingSetUp;
  const isSwitchOn = () => (isDomainSetUp() ? isViewerEnabled() : homeShare.isEnabled());
  const notifyBrowserShareChanged = () => {
    const enabled = isViewerEnabled();
    deps.onBrowserShareChanged?.(isSwitchOn());
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("lumex:web-share-viewer-changed", enabled);
  };

  const managementClient = (): WebShareManagementClient | null => {
    if (deps.management) return deps.management;
    return getWebShareManagementClient();
  };

  // Stopping browser streaming ends live sessions but keeps remembered devices: only an explicit revoke forgets them.
  // Disabling while the gateway is offline still owes that; deliver it on the next reachable poll.
  let pendingEndAll = false;
  const flushPendingEnd = async (client: WebShareManagementClient | null): Promise<boolean> => {
    if (!pendingEndAll) return true;
    const result = await client?.endAllSessions().catch(() => null);
    if (result?.ok) pendingEndAll = false;
    return !pendingEndAll;
  };

  let lastAccessMode: BrowserAccessMode | undefined;
  let lastAccessCheckAt = 0;
  let accessRefreshInFlight: Promise<void> | null = null;
  const ACCESS_MODE_CACHE_MS = 5_000;

  const sanitizePublicGatewayState = (state: WebShareManagementState): WebShareManagementState => {
    if (checkLab("publicGateway")) return state;
    const { host: _host, accessMode, ...restGateway } = state.gateway;
    return {
      ...state,
      gateway: {
        ...restGateway,
        ...(accessMode === "tailscale" || accessMode === "public" ? { accessMode: "tailscale" as const } : {}),
      },
    };
  };

  const rememberAccessMode = (rawState: WebShareManagementState): WebShareManagementState => {
    const state = sanitizePublicGatewayState(rawState);
    lastAccessCheckAt = Date.now();
    lastAccessMode = state.gateway.reachable && (state.gateway.accessMode === "tailscale" || state.gateway.accessMode === "public")
      ? state.gateway.accessMode
      : undefined;
    return state;
  };

  const loadManagementState = async (): Promise<WebShareManagementState> => {
    const enabled = isViewerEnabled();
    const client = managementClient();
    if (!client) return rememberAccessMode(unavailableState(enabled, "The login gateway client is unavailable."));
    const state = await client.getManagementState(enabled);
    if (!pendingEndAll || !state.gateway.reachable) return rememberAccessMode(state);
    return rememberAccessMode(await flushPendingEnd(client) ? await client.getManagementState(enabled) : state);
  };

  const refreshBrowserAccessMode = (): void => {
    if (accessRefreshInFlight || Date.now() - lastAccessCheckAt < ACCESS_MODE_CACHE_MS) return;
    accessRefreshInFlight = loadManagementState().then(() => undefined, () => undefined).finally(() => {
      accessRefreshInFlight = null;
    });
  };

  const syncAddress = deps.syncAddress ?? ((mode, host) => syncBrowserAccessAddress({
    mode,
    domain: getConfiguredCustomDomain() ?? host,
    tokenFile: getCloudflareTokenFile(),
  }));
  const pointAddress = async ({ gateway }: WebShareManagementState): Promise<AddressSyncResult | null> => {
    if (!gateway.accessMode || !checkLab("publicGateway")) return null;
    const result = await syncAddress(gateway.accessMode, gateway.host);
    diagnosticLog("app", `[BrowserShare] Web address for ${gateway.accessMode}: ${result.status}${"reason" in result ? ` (${result.reason})` : ""}`);
    return result;
  };

  // One at a time, so the address always ends up matching the last choice.
  let accessQueue: Promise<unknown> = Promise.resolve();
  const inAccessQueue = <T>(job: () => Promise<T>): Promise<T> => {
    const next = accessQueue.then(job);
    accessQueue = next.catch(() => {});
    return next;
  };

  const setBrowserAccessMode = (mode: BrowserAccessMode): Promise<WebShareManagementActionResult> => inAccessQueue(async () => {
    if (mode === "public" && !checkLab("publicGateway")) {
      const msg = labDisabledError("publicGateway");
      return { ok: false, error: msg as WebShareManagementErrorCode, message: msg };
    }
    const client = managementClient();
    if (!client) return { ok: false, error: "unavailable", message: "The login gateway client is unavailable." };
    const result = await client.setAccessMode(mode);
    if (!result.ok) {
      diagnosticLog("app", `[BrowserShare] Could not change access to ${mode}: ${result.message}`);
      return { ...result, state: await loadManagementState() };
    }
    const state = await loadManagementState();
    const address = await pointAddress(state);
    const warning = address && "reason" in address
      ? `Access changed, but the web address may still point to the old place: ${address.reason}.`
      : undefined;
    return { ok: true, state, ...(warning ? { message: warning } : {}) };
  });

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

  const setBrowserShareEnabled = async (enabled: boolean): Promise<WebShareManagementActionResult> => {
    try {
      if (enabled) {
        const { gateway } = await loadManagementState();
        if (!gateway.reachable || !gateway.passwordConfigured) {
          throw new Error("Connect the gateway and set a password before turning on browser streaming.");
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
            message: "Browser streaming stopped. Browser sessions will be signed out when the gateway reconnects.",
            state: await loadManagementState(),
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        error: "unavailable",
        message: errorMessage(err) || "Could not update browser streaming.",
        state: await loadManagementState(),
      };
    }
    const state = await loadManagementState();
    // The home's public address may have changed, or another computer may have had the web address since.
    if (enabled) void inAccessQueue(async () => pointAddress(await loadManagementState())).catch(() => {});
    return { ok: true, state };
  };

  let streamingOn: boolean | undefined;
  setHomeShareListener(() => {
    syncSharingPowerSaveBlocker();
    const on = isViewerEnabled() || homeShare.isEnabled();
    if (on !== streamingOn) notifyBrowserShareChanged();
    streamingOn = on;
  });
  handleTrusted("lumex:getHomeShare", (_event, connecting: unknown) => homeShare.getState(connecting === true));
  handleTrusted("lumex:setHomeShareEnabled", async (_event, enabled: unknown) => {
    if (typeof enabled === "boolean") await homeShare.setEnabled(enabled);
    return homeShare.getState(true);
  });
  handleTrusted("lumex:setHomeShareTailscale", async (_event, on: unknown) => {
    if (typeof on === "boolean") await homeShare.setTailscale(on);
    return homeShare.getState(true);
  });
  handleTrusted("lumex:newHomeShareCode", () => {
    homeShare.newCode();
    return homeShare.getState(true);
  });
  handleTrusted("lumex:removeHomeShareDevice", (_event, deviceId: unknown) => {
    if (typeof deviceId === "string") homeShare.removeDevice(deviceId);
    return homeShare.getState(true);
  });

  const setBrowserStreaming = async (enabled: boolean): Promise<{ ok: boolean; message?: string }> => {
    if (isDomainSetUp()) return setBrowserShareEnabled(enabled);
    await homeShare.setAll(enabled);
    const { error } = homeShare.getState();
    return error ? { ok: false, message: error } : { ok: true };
  };

  const setHomeShare = async (enabled: boolean): Promise<{ ok: boolean; message?: string }> => {
    await homeShare.setEnabled(enabled);
    const { error, status } = homeShare.getState();
    if (enabled && status === "off") return { ok: false, message: error || "Could not start sharing at home." };
    return { ok: true };
  };

  const setAwayShare = async (enabled: boolean): Promise<{ ok: boolean; message?: string }> => {
    if (isDomainSetUp()) return setBrowserShareEnabled(enabled);
    await homeShare.setTailscale(enabled);
    const { tailscale } = homeShare.getState();
    if (enabled && !tailscale.on) return { ok: false, message: tailscale.error || "Could not start sharing away from home." };
    return { ok: true };
  };

  handleTrusted("lumex:getWebShareManagementState", async (): Promise<WebShareManagementState> => loadManagementState());

  const domainSetup = () => deps.domainSetup ?? getMacDomainSetup();
  handleTrusted("lumex:getDomainSetup", () => domainSetup().getState());
  handleTrusted("lumex:setUpDomain", async (_event, input: unknown): Promise<DomainSetupResult> => {
    if (!checkLab("publicGateway")) return { ok: false, message: labDisabledError("publicGateway"), state: domainSetup().getState() };
    const { domain, token, password, accessMode } = (input && typeof input === "object" ? input : {}) as DomainSetupInput;
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    const result = await domainSetup().setUp({ domain: text(domain), token: text(token), password: text(password) });
    if (!result.ok || accessMode !== "public") return result;
    // Only the gateway's choice. The web address moves when sharing is turned on, as another computer may use it now.
    const access = await managementClient()?.setAccessMode("public");
    if (access?.ok) return result;
    const problem = `It is set to Tailscale only, because Public could not be turned on: ${access?.message ?? "the sign-in service didn't answer."}`;
    return { ...result, message: [result.message, problem].filter(Boolean).join(" ") };
  });
  handleTrusted("lumex:removeDomain", async (): Promise<DomainSetupResult> => {
    return domainSetup().remove(async () => {
      if (isViewerEnabled()) await setBrowserShareEnabled(false);
    });
  });
  handleTrusted("lumex:setDomainStartsAtLogin", (_event, on: unknown) => domainSetup().setStartsAtLogin(on === true));

  handleTrusted(
    "lumex:setWebShareViewerEnabled",
    async (_event, enabled: unknown): Promise<WebShareManagementActionResult> => {
      if (typeof enabled !== "boolean") {
        return { ok: false, error: "bad_request", message: "Invalid browser streaming value." };
      }
      return setBrowserShareEnabled(enabled);
    },
  );

  handleTrusted(
    "lumex:setWebShareAccessMode",
    async (_event, mode: unknown): Promise<WebShareManagementActionResult> => {
      if (mode !== "tailscale" && mode !== "public") {
        return { ok: false, error: "bad_request", message: "Invalid access mode." };
      }
      return setBrowserAccessMode(mode);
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
        return { ok: false, error: "unavailable", message: "The login gateway client is unavailable." };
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
        return { ok: false, error: "unavailable", message: "The login gateway client is unavailable." };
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
        return { ok: false, error: "unavailable", message: "The login gateway client is unavailable." };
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
        return { ok: false, error: "unavailable", message: "The login gateway client is unavailable." };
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
      const stopped = stopWebShareViewerPlayback(playbackId);
      return { ok: true, stopped };
    },
  );

  handleTrusted("lumex:getWebShareHostCache", () => getHostCacheStatus());
  handleTrusted("lumex:setWebShareHostCache", (_event, sizeGb: unknown) => setHostCacheSize(sizeGb));
  handleTrusted("lumex:getPerformanceSettings", () => getPerformanceStatus());
  handleTrusted("lumex:setPerformanceSettings", (_event, patch: unknown) => setPerformanceSettings(patch));
  handleTrusted("lumex:getRemoteControl", () => {
    if (!checkLab("remoteHost")) {
      return { available: false, allowed: false, problem: labDisabledError("remoteHost") };
    }
    return getRemoteControlStatus();
  });
  handleTrusted("lumex:getRemoteSharing", async () => {
    if (!checkLab("remoteHost")) return [];
    await refreshRemoteHosts();
    return getRemoteHosts();
  });
  handleTrusted("lumex:setRemoteControlAllowed", (_event, allowed: unknown) => {
    if (!checkLab("remoteHost")) {
      return { available: false, allowed: false, problem: labDisabledError("remoteHost") };
    }
    return setRemoteControlAllowed(allowed);
  });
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
    setBrowserStreaming,
    setHomeShare,
    setAwayShare,
    setBrowserAccessMode,
    getBrowserAccessMode: () => lastAccessMode,
    refreshBrowserAccessMode,
    endAllBrowserSessions: async () => {
      pendingEndAll = true;
      return flushPendingEnd(managementClient());
    },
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
