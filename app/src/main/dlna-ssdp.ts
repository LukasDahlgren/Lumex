// SSDP discovery responder that advertises the DLNA proxy on the LAN.
import dgram from "node:dgram";
import http from "node:http";
import { diagnosticLog } from "./diagnostic-log";
import { normalizeClientIp } from "./dlna-access";

const SSDP_MULTICAST_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;

interface SsdpOptions {
  lanIp: string;
  proxyPort: number;
  uuid: string;
  serverLabel: string;
}

const SSDP_SEARCH_TARGETS = [
  "upnp:rootdevice",
  "urn:schemas-upnp-org:device:MediaServer:1",
  "urn:schemas-upnp-org:service:ContentDirectory:1",
  "urn:schemas-upnp-org:service:ConnectionManager:1",
];

export class DlnaSsdpResponder {
  private readonly opts: SsdpOptions;
  private socket: dgram.Socket | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(opts: SsdpOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.socket || this.stopped) return;
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = sock;

      sock.on("error", (err) => {
        diagnosticLog("app", `[DLNA][SSDP] UDP socket error (continuing without SSDP): ${err.message}`);
        this.closeSocket();
      });

      sock.on("message", (msg, rinfo) => {
        this.handleMessage(msg.toString("utf8"), rinfo);
      });

      sock.bind(SSDP_PORT, () => {
        if (this.stopped || !this.socket) return;
        try {
          sock.setMulticastInterface(this.opts.lanIp);
          sock.addMembership(SSDP_MULTICAST_ADDR, this.opts.lanIp);
          sock.setMulticastTTL(4);
        } catch (err) {
          diagnosticLog("app", `[DLNA][SSDP] Multicast setup warning: ${(err as Error).message}`);
        }
        this.sendNotify("ssdp:alive");
        this.announceTimer = setInterval(() => this.sendNotify("ssdp:alive"), 60_000);
        this.announceTimer.unref();
      });
    } catch (err) {
      diagnosticLog("app", `[DLNA][SSDP] Failed to start SSDP responder: ${(err as Error).message}`);
      this.closeSocket();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.socket) {
      try {
        this.sendNotify("ssdp:byebye");
      } catch {
        // Best-effort byebye
      }
      this.closeSocket();
    }
  }

  private closeSocket(): void {
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        // Ignore close error
      }
    }
  }

  private locationUrl(): string {
    return `http://${this.opts.lanIp}:${this.opts.proxyPort}/rootDesc.xml`;
  }

  private usnFor(target: string): string {
    if (target === `uuid:${this.opts.uuid}`) return target;
    return `uuid:${this.opts.uuid}::${target}`;
  }

  private sendNotify(nts: "ssdp:alive" | "ssdp:byebye"): void {
    if (!this.socket) return;
    const targets = [`uuid:${this.opts.uuid}`, ...SSDP_SEARCH_TARGETS];
    for (const nt of targets) {
      const lines = [
        "NOTIFY * HTTP/1.1",
        `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
        `NT: ${nt}`,
        `NTS: ${nts}`,
        `USN: ${this.usnFor(nt)}`,
        ...(nts === "ssdp:alive"
          ? [
              `LOCATION: ${this.locationUrl()}`,
              "CACHE-CONTROL: max-age=1800",
              `SERVER: ${this.opts.serverLabel}`,
            ]
          : []),
        "",
        "",
      ];
      const payload = Buffer.from(lines.join("\r\n"), "utf8");
      try {
        this.socket.send(payload, 0, payload.length, SSDP_PORT, SSDP_MULTICAST_ADDR);
      } catch {
        // Ignore transient UDP send errors
      }
    }
  }

  private handleMessage(raw: string, rinfo: dgram.RemoteInfo): void {
    if (!this.socket || !raw.startsWith("M-SEARCH ")) return;
    if (!normalizeClientIp(rinfo.address)) return;
    const stMatch = /^ST:\s*(.+)$/im.exec(raw);
    if (!stMatch) return;
    const st = stMatch[1].trim();
    const uuidTarget = `uuid:${this.opts.uuid}`;
    const matchedTargets =
      st === "ssdp:all"
        ? [uuidTarget, ...SSDP_SEARCH_TARGETS]
        : st === uuidTarget || SSDP_SEARCH_TARGETS.includes(st)
          ? [st]
          : [];

    for (const target of matchedTargets) {
      const lines = [
        "HTTP/1.1 200 OK",
        "CACHE-CONTROL: max-age=1800",
        `DATE: ${new Date().toUTCString()}`,
        "EXT:",
        `LOCATION: ${this.locationUrl()}`,
        `SERVER: ${this.opts.serverLabel}`,
        `ST: ${target}`,
        `USN: ${this.usnFor(target)}`,
        "",
        "",
      ];
      const payload = Buffer.from(lines.join("\r\n"), "utf8");
      try {
        this.socket.send(payload, 0, payload.length, rinfo.port, rinfo.address);
      } catch {
        // Ignore transient UDP send errors
      }
    }
  }
}
