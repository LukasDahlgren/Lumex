/**
 * Turns browser streaming on the home network on and off (home-share-server.ts is the server itself).
 *
 * It stays on across restarts, but only on the network it was turned on for: elsewhere it pauses, and it
 * comes back at home. The network is recognised by its address range and, when known, its router.
 */
import path from "node:path";
import type { HomeShareState } from "../shared/types";
import { startHomeShareServer, type HomeShareServer } from "./home-share-server";
import { subnetOf, type LanInterface } from "./lan-network";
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
}

export interface HomeShareDeps {
  interfaces(): LanInterface[];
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

interface Running {
  address: string;
  server: HomeShareServer;
  viewer: HomeViewerChannel;
  mdns: WebShareMdnsHandle | null;
}

/** How often to ask for a known router's address before starting without it. */
const ROUTER_TRIES = 6;

/** Most home routers take the first address of their network. */
const likelyRouter = (subnet: string) => subnet.split("/")[0].replace(/\d+$/, (last) => String(Number(last) + 1));

export class HomeShare {
  private readonly pairing: WebSharePairing;
  private settings: HomeShareSettings;
  private running: Running | null = null;
  private status: HomeShareState["status"] = "off";
  private error = "";
  private qr: { token: string; svg: HomeShareState["qr"] } | null = null;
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

  isEnabled(): boolean {
    return this.settings.enabled;
  }

  isStreaming(): boolean {
    return this.playingDevices().size > 0;
  }

  /** Turns it on again after a restart when it was on before. */
  startSaved(): Promise<void> {
    return this.settings.enabled ? this.inOrder(() => this.follow()) : Promise.resolve();
  }

  setEnabled(enabled: boolean): Promise<void> {
    return this.inOrder(async () => {
      this.error = "";
      if (!enabled) {
        this.pause();
        this.save({ enabled: false });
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
      this.save({ enabled: true, network: { subnet } });
      this.forgetRouterCheck();
      await this.follow();
      if (!this.running) this.save({ enabled: false }); // It never worked, so don't keep trying after a restart.
      if (!this.running) this.status = "off";
    });
  }

  newCode(): void {
    if (this.running) this.issueCode();
  }

  removeDevice(deviceId: string): boolean {
    return this.pairing.revoke(deviceId);
  }

  deviceNameForSession(sessionId: string): string | undefined {
    const deviceId = this.running?.server.deviceForSession(sessionId);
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
    };
    if (!this.running) return state;
    const { address, server, mdns } = this.running;
    state.url = `http://${mdns?.hostName ?? address}:${server.port}`;
    state.ipUrl = `http://${address}:${server.port}`;
    if (connecting && !this.pairing.getActiveCode() && !this.pairing.isCodeLocked()) this.issueCode();
    const code = this.pairing.getActiveCode();
    if (code) {
      state.code = code.code;
      state.codeExpiresInMs = this.pairing.codeRemainingMs() ?? 0;
      if (this.qr?.token !== this.inviteToken) {
        // In the fragment, so the invite never reaches a log and opening the page does not use it up.
        this.qr = { token: this.inviteToken, svg: qrSvgFor(`${state.ipUrl}/login#${this.inviteToken}`) };
      }
      state.qr = this.qr.svg;
    } else if (this.pairing.isCodeLocked()) {
      state.codeLocked = true;
    }
    return state;
  }

  /** Stops at once, for quitting. It comes back at the next start when it was on. */
  closeNow(): void {
    this.closed = true;
    this.pause();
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

  private save(settings: HomeShareSettings): void {
    this.settings = settings;
    this.deps.settings.save(settings);
  }

  private watch(): void {
    if (this.settings.enabled && !this.closed) {
      if (this.timer) return;
      this.timer = setInterval(() => void this.inOrder(() => this.follow()).catch(() => {}), WATCH_MS);
      this.timer.unref?.();
    } else if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Runs on the saved network, moves along when the computer's address changes, and pauses anywhere else. */
  private async follow(): Promise<void> {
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

  private async start(lan: LanInterface): Promise<void> {
    const viewer = await this.deps.openViewer();
    let server: HomeShareServer;
    try {
      server = await startHomeShareServer({
        address: lan.address, netmask: lan.netmask, ports: this.deps.ports ?? PORTS, pagesDir: this.deps.pagesDir,
        pairing: this.pairing, viewer,
        onPaired: () => this.dropCode(),
        ...(this.deps.clientAddress ? { clientAddress: this.deps.clientAddress } : {}),
      });
    } catch (err) {
      viewer.close();
      throw err;
    }
    if (this.closed) {
      server.close();
      viewer.close();
      return;
    }
    const running: Running = { address: lan.address, server, viewer, mdns: null };
    this.running = running;
    this.deps.log?.(`[HomeShare] Listening on port ${server.port}`);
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
    this.dropCode();
    if (!running) return;
    running.server.close();
    running.viewer.close();
    void running.mdns?.stop().catch(() => {});
  }

  private issueCode(): void {
    this.inviteToken = this.pairing.issueInvite().token;
    this.pairing.issueCode();
  }

  private dropCode(): void {
    this.pairing.clearCode();
    this.pairing.clearInvite();
  }

  private playingDevices(): Set<string> {
    const devices = new Set<string>();
    if (!this.running) return devices;
    for (const sessionId of this.deps.playingSessions()) {
      const deviceId = this.running.server.deviceForSession(sessionId);
      if (deviceId) devices.add(deviceId);
    }
    return devices;
  }
}

/** Files in the data folder. The devices file is new: devices paired with the removed TV app stay out. */
export const HOME_SHARE_FILES = { settings: "home-share.json", devices: "home-share-devices.json" } as const;
export const homeSharePagesDir = () => path.join(__dirname, "..", "web-share");
