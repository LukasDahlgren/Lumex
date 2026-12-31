/**
 * Wake-on-LAN: wakes a sleeping computer on the same home network. The packet is a local broadcast, so it
 * has to come from a computer that is on that network and awake.
 */
import dgram from "node:dgram";
import { isLabEnabled } from "./labs";
import { normalizeMac } from "./lan-mac";
import { parseIpv4Octets, privateLanInterfaces, type LanInterface } from "./lan-network";

export const MAX_MACS = 4;
const WAKE_PORT = 9;
/** UDP can be lost, and a repeat costs nothing. */
const REPEATS = 3;
const REPEAT_MS = 150;

/** The hardware addresses another computer can wake this one by. */
export function lanMacs(interfaces: LanInterface[] = privateLanInterfaces()): string[] {
  return [...new Set(interfaces.flatMap(({ mac }) => normalizeMac(mac) ?? []))].slice(0, MAX_MACS);
}

export function magicPacket(mac: string): Buffer {
  const address = Buffer.from(mac.replace(/:/g, ""), "hex");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => address)]);
}

/** The broadcast address of one network, e.g. 192.168.1.255. */
export function broadcastAddress({ address, netmask }: Pick<LanInterface, "address" | "netmask">): string | null {
  const ip = parseIpv4Octets(address);
  const mask = netmask.split(".").map(Number);
  if (!ip || mask.length !== 4 || mask.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ip.map((octet, i) => octet | (~mask[i] & 255)).join(".");
}

function sendFrom(lan: LanInterface, packets: Buffer[], port: number): Promise<boolean> {
  const targets = [...new Set([broadcastAddress(lan) ?? "255.255.255.255", "255.255.255.255"])];
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    let sent = false;
    const finish = () => {
      try { socket.close(); } catch { /* already closed */ }
      resolve(sent);
    };
    socket.once("error", finish);
    // Bound to one address, so a computer with a VPN still sends on its home network.
    socket.bind(0, lan.address, async () => {
      try {
        socket.setBroadcast(true);
        for (let round = 0; round < REPEATS; round += 1) {
          if (round) await new Promise((done) => setTimeout(done, REPEAT_MS));
          await Promise.all(targets.flatMap((target) => packets.map((packet) => new Promise<void>((done) => {
            socket.send(packet, port, target, (err) => { sent ||= !err; done(); });
          }))));
        }
      } catch {
        // The network went away; `sent` says whether anything got out.
      }
      finish();
    });
  });
}

/** Resolves to false when nothing could be sent, for example without a home network. */
export async function sendMagicPackets(
  macs: readonly string[], interfaces?: LanInterface[], port = WAKE_PORT,
): Promise<boolean> {
  if (interfaces === undefined && !isLabEnabled("remoteHost")) return false;
  const targets = interfaces ?? privateLanInterfaces();
  const packets = macs.flatMap((raw) => normalizeMac(raw) ?? []).slice(0, MAX_MACS).map(magicPacket);
  if (!packets.length) return false;
  return (await Promise.all(targets.map((lan) => sendFrom(lan, packets, port)))).some(Boolean);
}
