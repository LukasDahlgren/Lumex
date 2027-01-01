/**
 * Turns browser streaming on the home network on and off (home-share-server.ts is the server itself).
 *
 * It stays on across restarts, but only on the network it was turned on for: elsewhere it pauses, and it
 * comes back at home. The network is recognised by its address range and, when known, its router.
 *
 * It can also listen on this computer's Tailscale address, for watching away from home. That is off until the
 * owner turns it on, and works wherever the computer is. Each has its own switch. Both share the viewer, the
 * code and the devices.
 */
import path from "node:path";
import type { HomeShareState } from "../shared/types";
import { homeNetworkClientIp, startHomeShareServer, type HomeShareServer, type HomeShareServerOptions } from "./home-share-server";
import { subnetOf, tailscaleClientIp, type LanInterface } from "./lan-network";
import { qrSvgFor } from "./qr-code";
import type { HomeViewerChannel } from "./web-share-host";
import type { WebShareMdnsHandle } from "./web-share-mdns";
import { WebSharePairing, type WebShareTrustStore } from "./web-share-pairing";

/** 47101 to 47103 belong to the gateway. */
const PORTS = [47100, 47104, 47105, 47106];
const WATCH_MS = 5_000;
/** A longer gap between two checks means the computer slept, possibly through a move. */
const SLEPT_MS = 20_000;
/** A phone that missed its renewed cookie can still use the old one for this long. */
const OLD_COOKIE_MS = 24 * 60 * 60_000;

export interface HomeShareSettings {
  enabled: boolean;
  network?: { subnet: string; routerMac?: string };
  /** Reachable through Tailscale. */
  tailscale?: boolean;
  /** What was on when the single switch in the tray turned everything off. */
  resume?: { home: boolean; tailscale: boolean };
}

export interface HomeShareDeps {
  interfaces(): LanInterface[];
  /** This computer's Tailscale address, or null while Tailscale isn't connected. */
  tailscaleAddress(): string | null;
  /** Hardware address of a device on the network, or null when unknown. */
  macOf(ip: string): Promise<string | null>;
  openViewer(): Promise<HomeViewerChannel>;
  startMdns(options: { address: string; port: number }): Promise<WebShareMdnsHandle | null>;
  /** Viewer sessions that are playing now. */
  playingSessions(): ReadonlySet<string>;
  settings: { load(): HomeShareSettings | null; save(settings: HomeShareSettings): void };
  trust: WebShareTrustStore;
  pagesDir: string;
  /** Called after every change, and every few seconds while on. */
  onChange?(): void;
  log?(message: string): void;
  ports?: readonly number[];
  clientAddress?: Parameters<typeof startHomeShareServer>[0]["clientAddress"];
  now?(): number;
}

const ELSEWHERE = "Paused. This computer is on a different network than the one you turned this on for. To use this network instead, turn it off and on again.";

/** One address other devices can reach. */
interface Door {
  address: string;
  server: HomeShareServer;
}

interface Running extends Door {
  mdns: WebShareMdnsHandle | null;
}

/** How often to ask for a known router's address before starting without it. */
const ROUTER_TRIES = 6;

/** Most home routers take the first address of their network. */
const likelyRouter = (subnet: string) => subnet.split("/")[0].replace(/\d+$/, (last) => String(Number(last) + 1));

export class HomeShare {
  private readonly pairing: WebSharePairing;
  private settings: HomeShareSettings;
  /** At home. */
  private running: Running | null = null;
  private tailscale: Door | null = null;
  /** Shared by both doors, and open while either is. */
  private viewer: HomeViewerChannel | null = null;
  private status: HomeShareState["status"] = "off";
  private error = "";
  private tailscaleError = "";
  /** By address, for the current invite. */
  private readonly qrs = new Map<string, HomeShareState["qr"]>();
  private inviteToken = "";
  private timer: NodeJS.Timeout | null = null;
  private lastCheckAt = 0;
  private routerChecked = false;
  private routerMismatch = false;
  private routerTries = 0;
  private closed = false;
  /** One change at a time, so quick clicks and network changes cannot overlap. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: HomeShareDeps) {
    this.settings = deps.settings.load() ?? { enabled: false };
    this.pairing = new WebSharePairing({
      store: deps.trust, rotationGraceMs: OLD_COOKIE_MS, replaceSameName: false, ...(deps.now ? { now: deps.now } : {}),
    });
  }

  /** Either way in is turned on. */
  isEnabled(): boolean {
    return this.settings.enabled || this.settings.tailscale === true;
  }

  isStreaming(): boolean {
    return this.playingDevices().size > 0;
  }

  /** Turns it on again after a restart when it was on before. */
  startSaved(): Promise<void> {
    return this.isEnabled() ? this.inOrder(() => this.follow()) : Promise.resolve();
  }

  /** One switch for both, for the tray: turning it back on restores what was on. */
  async setAll(on: boolean): Promise<void> {
    if (on) {
      const { home, tailscale } = this.settings.resume ?? { home: true, tailscale: false };
      if (tailscale) await this.setTailscale(true);
      if (home) await this.setEnabled(true);
      return;
    }
    if (!this.isEnabled()) return;
    const resume = { home: this.settings.enabled, tailscale: this.settings.tailscale === true };
    await this.setEnabled(false);
    await this.setTailscale(false);
    this.save({ resume });
  }

  /** At home only. */
  setEnabled(enabled: boolean): Promise<void> {
    return this.inOrder(async () => {
      this.error = "";
      if (!enabled) {
        this.pause();
        this.save({ enabled: false, resume: undefined });
        this.status = "off";
        return;
      }
      if (this.settings.enabled && this.running) return;
      const lan = this.deps.interfaces()[0];
      const subnet = lan && subnetOf(lan.address, lan.netmask);
      if (!subnet) {
        this.error = "Connect this computer to your home network first.";
        return;
      }
      this.save({ enabled: true, network: { subnet }, resume: undefined });
      this.forgetRouterCheck();
      await this.follow();
      if (this.running) return;
      this.pause();
      this.save({ enabled: false }); // It never worked, so don't keep trying after a restart.
      this.status = "off";
    });
  }

  setTailscale(on: boolean): Promise<void> {
    return this.inOrder(async () => {
      this.save({ tailscale: on, resume: undefined });
      await this.followTailscale();
    });
  }

  newCode(): void {
    if (this.isOpen()) this.issueCode();
  }

  removeDevice(deviceId: string): boolean {
    return this.pairing.revoke(deviceId);
  }

  deviceNameForSession(sessionId: string): string | undefined {
    const deviceId = this.deviceForSession(sessionId);
    return deviceId ? this.pairing.getDevice(deviceId)?.name : undefined;
  }

  /** `connecting`: the Sharing page is open, so a new device needs a code to type. */
  getState(connecting = false): HomeShareState {
    const watching = this.playingDevices();
    const state: HomeShareState = {
      status: this.status,
      ...(this.error ? { error: this.error } : {}),
      devices: this.pairing.listDevices().map(({ deviceId, name, lastSeenAt }) => ({
        deviceId, name, watching: watching.has(deviceId),
        ...(lastSeenAt ? { lastSeenAt: Date.parse(lastSeenAt) } : {}),
      })),
      tailscale: {
        on: this.settings.tailscale === true,
        available: this.deps.tailscaleAddress() !== null,
        ...(this.tailscaleError ? { error: this.tailscaleError } : {}),
      },
    };
    if (!this.isOpen()) return state;
    if (this.running) {
      const { address, server, mdns } = this.running;
      state.url = `http://${mdns?.hostName ?? address}:${server.port}`;
      state.ipUrl = `http://${address}:${server.port}`;
    }
    if (this.tailscale) state.tailscale.url = `http://${this.tailscale.address}:${this.tailscale.server.port}`;
    if (connecting && !this.pairing.getActiveCode() && !this.pairing.isCodeLocked()) this.issueCode();
    const code = this.pairing.getActiveCode();
    if (code) {
      state.code = code.code;
      state.codeExpiresInMs = this.pairing.codeRemainingMs() ?? 0;
      if (state.ipUrl) state.qr = this.qrFor(state.ipUrl);
      if (state.tailscale.url) state.tailscale.qr = this.qrFor(state.tailscale.url);
    } else if (this.pairing.isCodeLocked()) {
      state.codeLocked = true;
    }
    return state;
  }

  /** Stops at once, for quitting. It comes back at the next start when it was on. */
  closeNow(): void {
    this.closed = true;
    this.closeDoors();
  }

  private isOpen(): boolean {
    return Boolean(this.running || this.tailscale);
  }

  private deviceForSession(sessionId: string): string | undefined {
    return this.running?.server.deviceForSession(sessionId) ?? this.tailscale?.server.deviceForSession(sessionId);
  }

  private qrFor(url: string): HomeShareState["qr"] {
    let qr = this.qrs.get(url);
    // In the fragment, so the invite never reaches a log and opening the page does not use it up.
    if (!qr) this.qrs.set(url, qr = qrSvgFor(`${url}/login#${this.inviteToken}`));
    return qr;
  }

  private inOrder(job: () => Promise<void>): Promise<void> {
    const next = this.queue.then(async () => {
      if (this.closed) return;
      try {
        await job();
      } finally {
        this.watch();
        this.deps.onChange?.();
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  private save(change: Partial<HomeShareSettings>): void {
    this.settings = { ...this.settings, ...change };
    this.deps.settings.save(this.settings);
  }

  private watch(): void {
    if (this.isEnabled() && !this.closed) {
      if (this.timer) return;
      this.timer = setInterval(() => void this.inOrder(() => this.follow()).catch(() => {}), WATCH_MS);
      this.timer.unref?.();
    } else if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async follow(): Promise<void> {
    await this.followHome();
    await this.followTailscale();
  }

  /** Runs on the saved network, moves along when the computer's address changes, and pauses anywhere else. */
  private async followHome(): Promise<void> {
    const network = this.settings.network;
    if (!this.settings.enabled || !network) return;
    const now = Date.now();
    if (now - this.lastCheckAt > SLEPT_MS) this.recheckRouter();
    this.lastCheckAt = now;

    const all = this.deps.interfaces();
    const here = all.filter((lan) => subnetOf(lan.address, lan.netmask) === network.subnet);
    const lan = here.find(({ address }) => address === this.running?.address) ?? here[0];
    const router = lan && await this.checkRouter(network);
    if (router === "unknown" && !this.running) {
      this.status = "waiting";
      this.error = this.routerMismatch ? ELSEWHERE : "Checking that this is your home network…";
      return;
    }
    if (!lan || router === "other") {
      this.pause();
      this.status = "waiting";
      this.error = all.length
        ? ELSEWHERE
        : "Paused. This computer isn't connected to your home network.";
      return;
    }
    if (this.running?.address === lan.address || this.closed) return;
    this.pause();
    this.status = "starting";
    try {
      await this.start(lan);
      this.status = "on";
      this.error = "";
    } catch (err) {
      this.status = "waiting";
      this.error = `Could not start browser streaming. ${err instanceof Error ? err.message : String(err)}`;
      this.deps.log?.(`[HomeShare] ${this.error}`);
    }
  }

  /** Runs wherever this computer is, for as long as Tailscale is connected. */
  private async followTailscale(): Promise<void> {
    const wanted = this.settings.tailscale === true && !this.closed;
    const address = wanted ? this.deps.tailscaleAddress() : null;
    if (address && address === this.tailscale?.address) return;
    this.closeTailscale();
    this.tailscaleError = "";
    if (!address) return;
    try {
      const server = await this.openDoor({ address, clientIp: tailscaleClientIp, deviceSuffix: " · Tailscale" });
      if (server) this.tailscale = { address, server };
    } catch (err) {
      this.tailscaleError = `Could not start on Tailscale. ${err instanceof Error ? err.message : String(err)}`;
      this.deps.log?.(`[HomeShare] ${this.tailscaleError}`);
    }
  }

  private recheckRouter(): void {
    this.routerChecked = false;
    this.routerTries = 0;
  }

  private forgetRouterCheck(): void {
    this.recheckRouter();
    this.routerMismatch = false;
  }

  /** "unknown" holds a start back: a café can use the same addresses as home. */
  private async checkRouter(network: NonNullable<HomeShareSettings["network"]>): Promise<"same" | "other" | "unknown"> {
    if (this.routerChecked) return "same";
    const mac = await this.deps.macOf(likelyRouter(network.subnet)).catch(() => null);
    if (!mac) {
      if (!network.routerMac) return "same"; // Just turned on here, or a network whose router never answers.
      this.routerTries += 1;
      // Some networks stop answering this question. After a while, trust the address range as before.
      return !this.routerMismatch && this.routerTries > ROUTER_TRIES ? "same" : "unknown";
    }
    if (network.routerMac && mac !== network.routerMac) {
      this.routerMismatch = true;
      return "other";
    }
    if (!network.routerMac) this.save({ enabled: true, network: { ...network, routerMac: mac } });
    this.routerMismatch = false;
    this.routerChecked = true;
    return "same";
  }

  /** Null when Lumex closed meanwhile. */
  private async openDoor(door: Pick<HomeShareServerOptions, "address" | "clientIp" | "deviceSuffix">): Promise<HomeShareServer | null> {
    const viewer = this.viewer ??= await this.deps.openViewer();
    let server: HomeShareServer;
    try {
      server = await startHomeShareServer({
        ...door, ports: this.deps.ports ?? PORTS, pagesDir: this.deps.pagesDir,
        pairing: this.pairing, viewer,
        onPaired: () => this.dropCode(),
        ...(this.deps.clientAddress ? { clientAddress: this.deps.clientAddress } : {}),
      });
    } catch (err) {
      this.closeIfUnused();
      throw err;
    }
    if (this.closed) {
      server.close();
      this.closeIfUnused();
      return null;
    }
    this.deps.log?.(`[HomeShare] Listening on port ${server.port}`);
    return server;
  }

  private async start(lan: LanInterface): Promise<void> {
    const server = await this.openDoor({ address: lan.address, clientIp: homeNetworkClientIp(lan.address, lan.netmask) });
    if (!server) return;
    const running: Running = { address: lan.address, server, mdns: null };
    this.running = running;
    // The .local name takes a moment to claim and may be unavailable. The IP address always works.
    void this.deps.startMdns({ address: lan.address, port: server.port }).then((mdns) => {
      if (this.running !== running) return void mdns?.stop();
      running.mdns = mdns;
      server.setHostName(mdns?.hostName ?? null);
      this.deps.onChange?.();
    }).catch(() => {});
  }

  private pause(): void {
    const running = this.running;
    this.running = null;
    running?.server.close();
    void running?.mdns?.stop().catch(() => {});
    this.closeIfUnused();
  }

  private closeTailscale(): void {
    this.tailscale?.server.close();
    this.tailscale = null;
    this.closeIfUnused();
  }

  private closeDoors(): void {
    this.pause();
    this.closeTailscale();
  }

  private closeIfUnused(): void {
    if (this.isOpen()) return;
    this.dropCode();
    this.viewer?.close();
    this.viewer = null;
  }

  private issueCode(): void {
    this.inviteToken = this.pairing.issueInvite().token;
    this.qrs.clear();
    this.pairing.issueCode();
  }

  private dropCode(): void {
    this.pairing.clearCode();
    this.pairing.clearInvite();
  }

  private playingDevices(): Set<string> {
    const devices = new Set<string>();
    for (const sessionId of this.deps.playingSessions()) {
      const deviceId = this.deviceForSession(sessionId);
      if (deviceId) devices.add(deviceId);
    }
    return devices;
  }
}

/** Files in the data folder. The devices file is new: devices paired with the removed TV app stay out. */
export const HOME_SHARE_FILES = { settings: "home-share.json", devices: "home-share-devices.json" } as const;
export const homeSharePagesDir = () => path.join(__dirname, "..", "web-share");
