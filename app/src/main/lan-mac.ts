/**
 * Hardware (MAC) address of a LAN client, read from the OS ARP cache.
 *
 * TV Sharing records the MAC next to each approved IP and asks again when it changes, so a device
 * that takes over an approved TV's IP is not let in. The ARP command and its output differ by OS:
 *
 * - Windows: `%SystemRoot%\System32\ARP.EXE -a <ip>` prints `  192.168.1.20   3c-22-fb-01-0a-ff   dynamic`
 *   under a localized header, or a localized "No ARP Entries Found." line.
 * - macOS: `/usr/sbin/arp -n <ip>` prints `? (192.168.1.20) at 3c:22:fb:1:a:ff on en0 ifscope [ethernet]`
 *   (octets without leading zeros), or `... at (incomplete) on en0` / "no entry".
 * - Linux (development only): `arp -n <ip>` prints a table row with the MAC in colon form.
 *
 * Parsing keys on the IP and the MAC pattern only, never on localized words.
 */
import { execFile } from "node:child_process";
import path from "node:path";

export interface ArpCommand {
  command: string;
  args: string[];
}

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const MAC_TOKEN_RE = /^[0-9a-fA-F]{1,2}([:-])[0-9a-fA-F]{1,2}(?:\1[0-9a-fA-F]{1,2}){4}$/;
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_OUTPUT_BYTES = 64 * 1024;

/** Lowercase, colon-separated, zero-padded MAC ("3c:22:fb:01:0a:ff"), or null for anything else. */
export function normalizeMac(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const token = raw.trim();
  if (!MAC_TOKEN_RE.test(token)) return null;
  const mac = token
    .split(/[:-]/)
    .map((o) => o.toLowerCase().padStart(2, "0"))
    .join(":");
  // Broadcast, all-zero and multicast entries are not a device's own address.
  if (mac === "ff:ff:ff:ff:ff:ff" || mac === "00:00:00:00:00:00") return null;
  if (parseInt(mac.slice(0, 2), 16) & 1) return null;
  return mac;
}

/** The ARP command for one IPv4 address on this platform, using absolute paths (no PATH lookup). */
export function arpCommandFor(
  ip: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ArpCommand | null {
  if (!IPV4_RE.test(ip)) return null;
  if (platform === "win32") {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
    return { command: path.win32.join(systemRoot, "System32", "ARP.EXE"), args: ["-a", ip] };
  }
  if (platform === "darwin") return { command: "/usr/sbin/arp", args: ["-n", ip] };
  if (platform === "linux") return { command: "/usr/sbin/arp", args: ["-n", ip] };
  return null;
}

/** Find the MAC that the ARP output lists for exactly this IP, on Windows, macOS or Linux. */
export function parseArpOutput(output: string, ip: string): string | null {
  if (typeof output !== "string" || !IPV4_RE.test(ip)) return null;
  for (const line of output.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/);
    // Windows / Linux: the row starts with the IP. macOS: the IP is in parentheses after the host name.
    const ipIndex = tokens.findIndex((t) => t === ip || t === `(${ip})`);
    if (ipIndex < 0) continue;
    for (const token of tokens.slice(ipIndex + 1)) {
      const mac = normalizeMac(token);
      if (mac) return mac;
    }
  }
  return null;
}

export type ArpRunner = (cmd: ArpCommand, timeoutMs: number) => Promise<string>;

const defaultRunner: ArpRunner = (cmd, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      cmd.command,
      cmd.args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8", shell: false },
      // ARP exits non-zero when there is no entry; the output is still worth parsing.
      (_err, stdout) => resolve(typeof stdout === "string" ? stdout : ""),
    );
  });

export interface MacResolverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: ArpRunner;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
}

export type MacResolver = ((ip: string) => Promise<string | null>) & { clear(): void };

/**
 * Cached ARP lookups. A client that just opened a TCP connection from the same subnet is in the ARP
 * cache, so a lookup costs one short subprocess per IP per TTL. Concurrent lookups share one run.
 * Null means "unknown" (no entry, routed client, unsupported OS, command missing).
 */
export function createMacResolver(opts: MacResolverOptions = {}): MacResolver {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const run = opts.run ?? defaultRunner;
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache = new Map<string, { mac: string | null; at: number }>();
  const inflight = new Map<string, Promise<string | null>>();

  const resolve = (async (ip: string) => {
    const cmd = arpCommandFor(ip, platform, env);
    if (!cmd) return null;
    const hit = cache.get(ip);
    if (hit && now() - hit.at < ttlMs) return hit.mac;
    const pending = inflight.get(ip);
    if (pending) return pending;
    const lookup = (async () => {
      let mac: string | null = null;
      try {
        mac = parseArpOutput(await run(cmd, timeoutMs), ip);
      } catch {
        mac = null;
      }
      cache.delete(ip);
      cache.set(ip, { mac, at: now() });
      while (cache.size > MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return mac;
    })();
    inflight.set(ip, lookup);
    try {
      return await lookup;
    } finally {
      inflight.delete(ip);
    }
  }) as MacResolver;
  resolve.clear = () => cache.clear();
  return resolve;
}

// ---------- Approval matching (TV Sharing) ----------

export interface MacBoundEntry {
  ip: string;
  mac?: string;
}

/**
 * An approval matches when the IP matches and either side's MAC is unknown or both agree. An unknown
 * MAC (no ARP entry, ARP unavailable) falls back to the IP alone, as before MAC binding.
 */
export function isApprovedFor(entries: readonly MacBoundEntry[], ip: string, mac: string | null): boolean {
  return entries.some((e) => e.ip === ip && (!e.mac || !mac || e.mac === mac));
}

/** The IP was approved, but for another device: ask again and say why. */
export function isMacChangedFor(entries: readonly MacBoundEntry[], ip: string, mac: string | null): boolean {
  return Boolean(mac) && !isApprovedFor(entries, ip, mac) && entries.some((e) => e.ip === ip && e.mac && e.mac !== mac);
}

/** A block holds for its IP whatever the MAC, and for its MAC on any IP. */
export function isBlockedFor(entries: readonly MacBoundEntry[], ip: string, mac: string | null): boolean {
  return entries.some((e) => e.ip === ip || (Boolean(mac) && e.mac === mac));
}

/**
 * Approvals saved before MAC binding learn the MAC on their next approved request. Returns the
 * updated list, or null when nothing changed.
 */
export function learnMissingMac<T extends MacBoundEntry>(entries: readonly T[], ip: string, mac: string | null): T[] | null {
  if (!mac || !entries.some((e) => e.ip === ip && !e.mac)) return null;
  return entries.map((e) => (e.ip === ip && !e.mac ? { ...e, mac } : e));
}
