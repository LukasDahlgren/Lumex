// Who may reach the gateway at all: devices on the owner's Tailscale network (the default), or anyone who
// has the password. Sign-in is the same in both modes. A missing or damaged file means Tailscale only.
import net from "node:net";
import path from "node:path";
import { readJsonFile, writeJsonFileAtomic } from "./state-file.mjs";

export const ACCESS_FILE = "access.json";
export const ACCESS_MODES = Object.freeze(["tailscale", "public"]);

// Tailscale's address ranges, plus this computer itself.
const tailnet = new net.BlockList();
tailnet.addSubnet("100.64.0.0", 10, "ipv4");
tailnet.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");
tailnet.addSubnet("127.0.0.0", 8, "ipv4");
tailnet.addAddress("::1", "ipv6");

export function isTailnetAddress(ip) {
  const family = net.isIP(ip);
  return family !== 0 && tailnet.check(ip, family === 6 ? "ipv6" : "ipv4");
}

export class AccessPolicy {
  constructor({ stateDir }) {
    this.file = path.join(stateDir, ACCESS_FILE);
    this.mode = readJsonFile(this.file)?.mode === "public" ? "public" : "tailscale";
  }

  allows(ip) {
    return this.mode === "public" || isTailnetAddress(ip);
  }

  set(mode) {
    if (!ACCESS_MODES.includes(mode)) throw new TypeError("unknown access mode");
    // Closing takes effect even if the file can't be written; opening needs the file first.
    if (mode === "tailscale") this.mode = mode;
    writeJsonFileAtomic(this.file, { version: 1, mode });
    this.mode = mode;
  }
}
