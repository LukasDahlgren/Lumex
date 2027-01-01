// The one HomeShare of this app, connected to the real network, viewer and data folder.
import path from "node:path";
import { getDataDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { HOME_SHARE_FILES, HomeShare, homeSharePagesDir, type HomeShareSettings } from "./home-share";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { createMacResolver } from "./lan-mac";
import { privateLanInterfaces } from "./lan-network";
import { tailscaleIpv4 } from "./web-share-access";
import { getWebShareViewerActivity, isDomainSharingSetUp, isWebShareViewerEnabled, openHomeViewerChannel } from "./web-share-host";
import { startWebShareMdns } from "./web-share-mdns";
import type { WebShareTrustData } from "./web-share-pairing";

let homeShare: HomeShare | undefined;
let onChange: (() => void) | undefined;

const dataFile = (name: string) => path.join(getDataDir(), name);

export function getHomeShare(): HomeShare {
  return homeShare ??= new HomeShare({
    interfaces: () => privateLanInterfaces(),
    tailscaleAddress: () => tailscaleIpv4(),
    macOf: createMacResolver(),
    openViewer: openHomeViewerChannel,
    startMdns: (options) => startWebShareMdns(options),
    playingSessions: () => new Set(getWebShareViewerActivity().streams.filter((s) => !s.preloading).map((s) => s.sessionId)),
    settings: {
      load: () => readJsonFile<HomeShareSettings>(dataFile(HOME_SHARE_FILES.settings)),
      save: (settings) => writeJsonAtomic(dataFile(HOME_SHARE_FILES.settings), settings),
    },
    trust: {
      load: () => readJsonFile<WebShareTrustData>(dataFile(HOME_SHARE_FILES.devices)),
      save: (data) => writeJsonAtomic(dataFile(HOME_SHARE_FILES.devices), data, { mode: 0o600 }),
    },
    pagesDir: homeSharePagesDir(),
    onChange: () => onChange?.(),
    log: (message) => diagnosticLog("app", message),
  });
}

export function setHomeShareListener(listener: () => void): void {
  onChange = listener;
}

/**
 * What the tray's single switch shows: the owner's domain where that is set up, and the home network
 * otherwise. ipc/sharing.ts changes the same one. The Mac panel uses At home and Away from home instead.
 */
export function isBrowserSwitchOn(): boolean {
  return isDomainSharingSetUp() ? isWebShareViewerEnabled() : getHomeShare().isEnabled();
}

/** Browser streaming is on in any way: at home, through the owner's domain, or both. */
export function isBrowserStreamingOn(): boolean {
  return isWebShareViewerEnabled() || getHomeShare().isEnabled();
}

/** The Sharing page's At home and Away from home switches, for the Mac panel and remote control. */
export function localSharingWays(): {
  home: { on: boolean; error?: string };
  away: { on: boolean; error?: string };
  awayKind: "tailscale" | "domain";
} {
  const home = getHomeShare().getState();
  const domain = isDomainSharingSetUp();
  const awayOn = domain ? isWebShareViewerEnabled() : home.tailscale.on;
  const awayError = domain ? undefined
    : home.tailscale.error
      || (home.tailscale.on && !home.tailscale.url ? "Paused. Open Tailscale on this computer to continue." : undefined)
      || (!home.tailscale.on && !home.tailscale.available ? "Needs Tailscale on this computer" : undefined);
  return {
    home: { on: home.status !== "off", ...(home.error ? { error: home.error } : {}) },
    away: { on: awayOn, ...(awayError ? { error: awayError } : {}) },
    awayKind: domain ? "domain" : "tailscale",
  };
}
