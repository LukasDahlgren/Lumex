// Private-LAN address helpers shared by Web Sharing and DLNA.
import os from "node:os";

const VPN_OR_VIRTUAL_IFACE_RE = /^(?:utun|tun|tap|wg|ppp|zt|tailscale|docker|br-|veth|virbr|vmnet|bridge|awdl|llw|anpi|lo)/i;
const PREFERRED_LAN_IFACE_RE = /^(?:en0|en1|eth0|wi-fi|wifi|ethernet)/i;

/**
 * Parse a strict dotted-quad IPv4 address (optionally IPv4-mapped `::ffff:a.b.c.d`) into 4 octets.
 * Rejects leading-zero octets (`010.0.0.1`), which some parsers read as octal.
 */
export function parseIpv4Octets(raw: string | undefined): [number, number, number, number] | null {
  if (typeof raw !== "string" || !raw) return null;
  let value = raw.trim();
  if (value.toLowerCase().startsWith("::ffff:")) value = value.slice(7);
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

/** Strict RFC 1918 private IPv4 check (10/8, 172.16/12, 192.168/16). Rejects loopback, link-local, public, IPv6. */
export function isRfc1918Ipv4(raw: string | undefined): boolean {
  const octets = parseIpv4Octets(raw);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Normalize a socket remoteAddress (including IPv4-mapped IPv6 ::ffff:192.168.x.x).
 * Returns the IPv4 string if it is RFC 1918 private or 127.0.0.1, otherwise null.
 */
export function normalizeClientIp(raw: string | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let ip = raw.trim();
  if (/^::ffff:/i.test(ip)) {
    ip = ip.slice(7);
  }
  if (ip === "127.0.0.1") return ip;
  if (isRfc1918Ipv4(ip)) return ip;
  return null;
}

/** Like normalizeClientIp, for a server on this computer's Tailscale address: only Tailscale's own range. */
export function tailscaleClientIp(raw: string | undefined): string | null {
  const octets = parseIpv4Octets(raw);
  return octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127 ? octets.join(".") : null;
}

export interface LanInterface {
  address: string;
  netmask: string;
  mac: string;
}

/** Every IPv4 address on a home or office network, the usual Ethernet and Wi-Fi names first. */
export function privateLanInterfaces(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LanInterface[] {
  const candidates: Array<LanInterface & { preferred: boolean }> = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!entries || VPN_OR_VIRTUAL_IFACE_RE.test(name)) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (entry.internal || (family !== "IPv4" && family !== "4")) continue;
      if (!isRfc1918Ipv4(entry.address)) continue;
      candidates.push({
        address: entry.address,
        netmask: entry.netmask,
        mac: entry.mac,
        preferred: PREFERRED_LAN_IFACE_RE.test(name),
      });
    }
  }
  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  return candidates.map(({ address, netmask, mac }) => ({ address, netmask, mac }));
}

/**
 * Pick a private RFC 1918 LAN IPv4 address so LAN servers (Web Sharing, DLNA) never bind 0.0.0.0 across VPNs or public interfaces.
 */
export function selectPrivateLanAddress(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  return privateLanInterfaces(interfaces)[0]?.address ?? null;
}

/** The network part of an address, such as "192.168.1.0/255.255.255.0". Null for anything malformed. */
export function subnetOf(address: string | undefined, netmask: string): string | null {
  const ip = parseIpv4Octets(address);
  const mask = parseIpv4Octets(netmask);
  return ip && mask ? `${ip.map((octet, i) => octet & mask[i]).join(".")}/${netmask}` : null;
}
