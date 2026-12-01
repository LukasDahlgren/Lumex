import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { createInterface } from "node:readline";
import type { DlnaState } from "../shared/types";
import { createRcloneEnv, getResolvedBins, REMOTE } from "./config";
import { diagnosticLog } from "./diagnostic-log";

const VPN_OR_VIRTUAL_IFACE_RE = /^(?:utun|tun|tap|wg|ppp|zt|tailscale|docker|br-|veth|virbr|vmnet|bridge|awdl|llw|anpi|lo)/i;
const PREFERRED_LAN_IFACE_RE = /^(?:en0|en1|eth0|wi-fi|wifi|ethernet)/i;
const DLNA_DEFAULT_PORT = 7879;

let state: DlnaState = { status: "stopped", name: "GWatch" };
let server: ChildProcess | null = null;

function isRfc1918Ipv4(address: string): boolean {
  const parts = address.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

/**
 * Pick a private RFC 1918 LAN IPv4 address so DLNA never binds 0.0.0.0 across VPNs or public interfaces.
 */
export function selectPrivateLanAddress(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  const candidates: Array<{ name: string; address: string; preferred: boolean }> = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!entries || VPN_OR_VIRTUAL_IFACE_RE.test(name)) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (entry.internal || (family !== "IPv4" && family !== "4")) continue;
      if (!isRfc1918Ipv4(entry.address)) continue;
      candidates.push({
        name,
        address: entry.address,
        preferred: PREFERRED_LAN_IFACE_RE.test(name),
      });
    }
  }
  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  return candidates[0]?.address ?? null;
}

export function getDlnaState(): DlnaState {
  return state;
}

export function startDlnaServer(requestedName: unknown, onState: (state: DlnaState) => void): void {
  if (server) return;

  const name = typeof requestedName === "string" ? requestedName.trim() || "GWatch" : "GWatch";
  if (name.length > 64 || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name)) {
    throw new Error("Enter a name of up to 64 characters without control characters.");
  }
  // rclone's device description inserts the friendly name into a plain-text XML template.
  const xmlName = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

  const publish = (status: DlnaState["status"], error?: string) => {
    state = { status, name, error };
    onState(state);
  };
  const rclone = getResolvedBins(true).rclone;
  if (!rclone) {
    publish("stopped", "rclone was not found. Install rclone to start TV Sharing.");
    return;
  }

  const lanIp = selectPrivateLanAddress();
  if (!lanIp) {
    publish("stopped", "No private LAN network interface found for TV Sharing.");
    return;
  }

  const child = spawn(rclone, [
    "serve", "dlna", REMOTE, `--addr=${lanIp}:${DLNA_DEFAULT_PORT}`, `--name=${xmlName}`, "--read-only",
    "--buffer-size", "128M", "--vfs-read-chunk-size", "64M",
    "--vfs-read-chunk-size-limit", "2G", "--dir-cache-time", "24h",
    "--poll-interval", "0", "-v",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: createRcloneEnv() });
  server = child;
  publish("starting");

  let error = "";
  const startup = setTimeout(() => {
    if (state.status !== "starting") return;
    error ||= "TV Sharing did not start within 15 seconds.";
    child.kill();
  }, 15_000);

  createInterface({ input: child.stderr }).on("line", (line) => {
    diagnosticLog("app", `[DLNA] ${line}`);
    if (/\b(?:ERROR\s*:|CRITICAL\s*:|Failed to)/i.test(line)) error = line;
    if (state.status === "starting" && !child.killed && line.includes("Started SSDP on ")) {
      clearTimeout(startup);
      publish("running");
    }
  });
  child.on("error", (err) => { error = err.message; });
  child.once("close", (code) => {
    clearTimeout(startup);
    server = null;
    const failure = state.status === "stopping" ? undefined : error || `TV Sharing stopped unexpectedly (code ${code ?? "unknown"}).`;
    publish("stopped", failure);
  });
}

export function stopDlnaServer(onState?: (state: DlnaState) => void): void {
  if (!server || state.status === "stopping") return;
  if (!server.kill()) return;
  state = { status: "stopping", name: state.name };
  onState?.(state);
}
