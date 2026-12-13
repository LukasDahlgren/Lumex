/**
 * Minimal multicast DNS responder (RFC 6762) + optional DNS-SD (_http._tcp) for Web Sharing.
 *
 * Advertises `lumex.local` (falling back to `lumex-2.local`, etc. on conflict) with the bound
 * private LAN IPv4 address while Web Sharing is running so other Macs and Windows PCs can open
 * `http://lumex.local:47100/` without typing an IP address.
 *
 * Platform notes:
 * - macOS (`darwin`): Apple's `mDNSResponder` already holds UDP port 5353. Creating a `udp4`
 *   socket with `reuseAddr: true` enables `SO_REUSEADDR`/`SO_REUSEPORT` on Darwin, allowing a
 *   second listener on `0.0.0.0:5353`. Binding to `0.0.0.0` (not the unicast IP) is required on
 *   BSD/macOS to receive multicast datagrams addressed to `224.0.0.251`; calling
 *   `addMembership("224.0.0.251", address)` and `setMulticastInterface(address)` then confines
 *   both group membership and outbound multicast packets to the chosen LAN interface only.
 * - Windows (`win32`): Windows 10+ runs a built-in mDNS responder inside the `dnscache` service
 *   on UDP port 5353. Depending on Windows version, socket sharing policy, and firewall state,
 *   binding 5353 with `reuseAddr: true` or joining multicast on the interface may fail with
 *   `EADDRINUSE`, `EACCES`, `EADDRNOTAVAIL`, or `EINVAL`. Every bind/socket error therefore
 *   fails soft (logs a diagnostic message and returns `null`) so Web Sharing keeps running over
 *   its direct IP URL instead of crashing or failing to start.
 */
import dgram from "node:dgram";
import { diagnosticLog } from "./diagnostic-log";

export const MDNS_MULTICAST_ADDR = "224.0.0.251";
export const MDNS_PORT = 5353;
/** RFC 6762 §17 caps mDNS messages at 9000 bytes (including IP/UDP headers). */
export const MAX_MDNS_PACKET_BYTES = 9000;
const MAX_DNS_NAME_BYTES = 255;
const MAX_DNS_LABEL_BYTES = 63;
const MAX_DNS_LABELS = 128;
const MAX_COMPRESSION_JUMPS = 16;
const MAX_SECTION_RECORDS = 64;
const MAX_TOTAL_RECORDS = 128;

export const DNS_TYPE = {
  A: 1,
  PTR: 12,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  ANY: 255,
} as const;

export const DNS_CLASS = {
  IN: 1,
  ANY: 255,
} as const;

/** Top bit of RR class in mDNS responses (RFC 6762 §10.2) — unique records only, never PTR. */
export const CACHE_FLUSH_BIT = 0x8000;
/** Top bit of QCLASS in mDNS questions (RFC 6762 §5.4) — unicast response requested. */
export const UNICAST_RESPONSE_BIT = 0x8000;

const DEFAULT_BASE_NAME = "lumex";
const DEFAULT_SERVICE_NAME = "Lumex";
const HTTP_SERVICE_TYPE = "_http._tcp.local";
const DNSSD_META_TYPE = "_services._dns-sd._udp.local";
/** RFC 6762 §10 recommends 120 s for host-name / address records. */
const HOST_TTL_SEC = 120;
const LEGACY_UNICAST_MAX_TTL_SEC = 10;
const DEFAULT_PROBE_COUNT = 3;
const DEFAULT_PROBE_INTERVAL_MS = 250;
const DEFAULT_ANNOUNCE_INTERVAL_MS = 1000;
const DEFAULT_MAX_CONFLICT_ATTEMPTS = 20;
const STOP_SEND_TIMEOUT_MS = 250;
const BASE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,50}[a-z0-9])?$/;

// ---------- Pure helpers & packet codec ----------

export interface MdnsQuestion {
  name: string;
  type: number;
  qclass: number;
  unicastResponse?: boolean;
}

export interface MdnsRecord {
  name: string;
  type: number;
  rclass: number;
  cacheFlush?: boolean;
  ttl: number;
  rdata?: Buffer;
  /** Convenience typed payload for TYPE_A records. */
  address?: string;
  /** Convenience typed payload for TYPE_PTR and TYPE_SRV records. */
  target?: string;
  priority?: number;
  weight?: number;
  port?: number;
  /** Convenience typed payload for TYPE_TXT records. */
  txt?: string[];
}

export interface MdnsPacket {
  id: number;
  isResponse: boolean;
  opcode: number;
  authoritative: boolean;
  truncated: boolean;
  rcode: number;
  questions: MdnsQuestion[];
  answers: MdnsRecord[];
  authorities: MdnsRecord[];
  additionals: MdnsRecord[];
}

/** Parse a strict dotted-quad IPv4 address into 4 octets, or null if invalid. */
export function parseIpv4Octets(raw: string | undefined): [number, number, number, number] | null {
  if (typeof raw !== "string" || !raw) return null;
  let value = raw.trim();
  if (value.toLowerCase().startsWith("::ffff:")) {
    value = value.slice(7);
  }
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return [out[0], out[1], out[2], out[3]];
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

/** Build the candidate `.local` host name for attempt 1 (`lumex.local`), 2 (`lumex-2.local`), etc. */
export function candidateHostName(baseName: string, attempt: number): string {
  const clean = normalizeBaseName(baseName);
  return attempt <= 1 ? `${clean}.local` : `${clean}-${attempt}.local`;
}

function normalizeBaseName(baseName: string | undefined): string {
  const clean = String(baseName || DEFAULT_BASE_NAME).trim().toLowerCase().replace(/\.local\.?$/, "");
  return BASE_NAME_RE.test(clean) ? clean : DEFAULT_BASE_NAME;
}

function candidateServiceInstance(serviceName: string, attempt: number): string {
  const clean = (serviceName || DEFAULT_SERVICE_NAME)
    .replace(/[\x00-\x1f\x7f.]/g, " ")
    .trim()
    .slice(0, 48) || DEFAULT_SERVICE_NAME;
  const label = attempt <= 1 ? clean : `${clean} ${attempt}`;
  return `${label}.${HTTP_SERVICE_TYPE}`;
}

/** Encode a domain name in uncompressed DNS wire format (labels + terminating 0x00). */
export function encodeDnsName(name: string): Buffer {
  const trimmed = name.endsWith(".") ? name.slice(0, -1) : name;
  if (!trimmed) return Buffer.from([0]);
  const labels = trimmed.split(".");
  if (labels.length > MAX_DNS_LABELS) {
    throw new Error("DNS name has too many labels");
  }
  const parts: Buffer[] = [];
  let total = 1; // terminating 0 byte
  for (const label of labels) {
    const encoded = Buffer.from(label, "utf8");
    if (encoded.length === 0 || encoded.length > MAX_DNS_LABEL_BYTES) {
      throw new Error(`Invalid DNS label length: ${encoded.length}`);
    }
    total += 1 + encoded.length;
    if (total > MAX_DNS_NAME_BYTES) {
      throw new Error("DNS name exceeds 255 bytes");
    }
    parts.push(Buffer.from([encoded.length]), encoded);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts, total);
}

/**
 * Decode a DNS domain name starting at `offset` with full bounds checking, reserved-bit
 * rejection, compression pointer loop detection, and jump/length caps.
 */
export function decodeDnsName(buf: Buffer, offset: number): { name: string; nextOffset: number } | null {
  if (!Buffer.isBuffer(buf) || offset < 0 || offset >= buf.length) return null;

  let pos = offset;
  let nextOffset = -1;
  let jumps = 0;
  let totalWireBytes = 1; // terminating root byte
  const visited = new Set<number>();
  const labels: string[] = [];

  while (true) {
    if (pos < 0 || pos >= buf.length) return null;
    const len = buf[pos];

    if (len === 0) {
      if (nextOffset === -1) nextOffset = pos + 1;
      break;
    }

    const typeBits = len & 0xc0;
    if (typeBits === 0xc0) {
      // RFC 1035 §4.1.4 compression pointer: 2 bytes.
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (ptr >= buf.length) return null;
      if (visited.has(ptr) || ptr === pos) return null;
      jumps += 1;
      if (jumps > MAX_COMPRESSION_JUMPS) return null;
      visited.add(ptr);
      if (nextOffset === -1) nextOffset = pos + 2;
      pos = ptr;
      continue;
    }

    if (typeBits !== 0) {
      // Reserved label types (0x40 / 0x80) are invalid in mDNS packets.
      return null;
    }

    // Standard label (1..63 bytes).
    if (pos + 1 + len > buf.length) return null;
    totalWireBytes += 1 + len;
    if (totalWireBytes > MAX_DNS_NAME_BYTES || labels.length >= MAX_DNS_LABELS) return null;
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString("utf8"));
    pos += 1 + len;
  }

  return { name: labels.join("."), nextOffset };
}

function encodeTxtRdata(entries: string[]): Buffer {
  if (!entries.length) return Buffer.from([0]);
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const raw = Buffer.from(entry, "utf8");
    if (raw.length > 255) throw new Error("TXT entry exceeds 255 bytes");
    parts.push(Buffer.from([raw.length]), raw);
  }
  return Buffer.concat(parts);
}

function decodeTxtRdata(buf: Buffer, start: number, length: number): string[] | null {
  if (length === 0) return [];
  const end = start + length;
  if (start < 0 || end > buf.length) return null;
  const out: string[] = [];
  let pos = start;
  while (pos < end) {
    const len = buf[pos];
    pos += 1;
    if (pos + len > end) return null;
    out.push(buf.subarray(pos, pos + len).toString("utf8"));
    pos += len;
  }
  return out;
}

function encodeRecordRdata(record: MdnsRecord): Buffer {
  if (record.rdata) return record.rdata;
  switch (record.type) {
    case DNS_TYPE.A: {
      const octets = parseIpv4Octets(record.address);
      if (!octets) throw new Error(`Invalid IPv4 address for A record: ${record.address}`);
      return Buffer.from(octets);
    }
    case DNS_TYPE.PTR: {
      if (!record.target) throw new Error("PTR record requires target");
      return encodeDnsName(record.target);
    }
    case DNS_TYPE.SRV: {
      if (!record.target) throw new Error("SRV record requires target");
      const head = Buffer.alloc(6);
      head.writeUInt16BE((record.priority ?? 0) & 0xffff, 0);
      head.writeUInt16BE((record.weight ?? 0) & 0xffff, 2);
      head.writeUInt16BE((record.port ?? 0) & 0xffff, 4);
      return Buffer.concat([head, encodeDnsName(record.target)]);
    }
    case DNS_TYPE.TXT: {
      return encodeTxtRdata(record.txt ?? []);
    }
    default:
      return Buffer.alloc(0);
  }
}

function encodeRecord(record: MdnsRecord): Buffer {
  const nameBuf = encodeDnsName(record.name);
  const rdata = encodeRecordRdata(record);
  if (rdata.length > 0xffff) throw new Error("RDATA exceeds uint16 length");
  const meta = Buffer.alloc(10);
  const rclass = (record.rclass & 0x7fff) | (record.cacheFlush ? CACHE_FLUSH_BIT : 0);
  meta.writeUInt16BE(record.type & 0xffff, 0);
  meta.writeUInt16BE(rclass, 2);
  meta.writeUInt32BE(Math.max(0, record.ttl >>> 0), 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, meta, rdata]);
}

/** Serialize an mDNS query or response packet into DNS wire format. */
export function buildMdnsPacket(input: Partial<MdnsPacket>): Buffer {
  const questions = input.questions ?? [];
  const answers = input.answers ?? [];
  const authorities = input.authorities ?? [];
  const additionals = input.additionals ?? [];

  const header = Buffer.alloc(12);
  header.writeUInt16BE((input.id ?? 0) & 0xffff, 0);
  const flags =
    (input.isResponse ? 0x8000 : 0) |
    (((input.opcode ?? 0) & 0x0f) << 11) |
    (input.authoritative ? 0x0400 : 0) |
    (input.truncated ? 0x0200 : 0) |
    ((input.rcode ?? 0) & 0x0f);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(questions.length, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(authorities.length, 8);
  header.writeUInt16BE(additionals.length, 10);

  const chunks: Buffer[] = [header];
  for (const q of questions) {
    const nameBuf = encodeDnsName(q.name);
    const tail = Buffer.alloc(4);
    const qclass = (q.qclass & 0x7fff) | (q.unicastResponse ? UNICAST_RESPONSE_BIT : 0);
    tail.writeUInt16BE(q.type & 0xffff, 0);
    tail.writeUInt16BE(qclass, 2);
    chunks.push(nameBuf, tail);
  }
  for (const rr of answers) chunks.push(encodeRecord(rr));
  for (const rr of authorities) chunks.push(encodeRecord(rr));
  for (const rr of additionals) chunks.push(encodeRecord(rr));

  const packet = Buffer.concat(chunks);
  if (packet.length > MAX_MDNS_PACKET_BYTES) {
    throw new Error(`mDNS packet exceeds ${MAX_MDNS_PACKET_BYTES} bytes`);
  }
  return packet;
}

function parseRecordSection(
  buf: Buffer,
  startOffset: number,
  count: number,
): { records: MdnsRecord[]; nextOffset: number } | null {
  let offset = startOffset;
  const records: MdnsRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const decodedName = decodeDnsName(buf, offset);
    if (!decodedName) return null;
    offset = decodedName.nextOffset;
    if (offset + 10 > buf.length) return null;

    const type = buf.readUInt16BE(offset);
    const rawClass = buf.readUInt16BE(offset + 2);
    const ttl = buf.readUInt32BE(offset + 4);
    const rdlength = buf.readUInt16BE(offset + 8);
    offset += 10;

    if (offset + rdlength > buf.length) return null;
    const rdataStart = offset;
    const rdata = Buffer.from(buf.subarray(rdataStart, rdataStart + rdlength));
    offset += rdlength;

    const record: MdnsRecord = {
      name: decodedName.name,
      type,
      rclass: rawClass & 0x7fff,
      cacheFlush: (rawClass & CACHE_FLUSH_BIT) !== 0,
      ttl,
      rdata,
    };

    if (type === DNS_TYPE.A) {
      if (rdlength !== 4) return null;
      record.address = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
    } else if (type === DNS_TYPE.PTR) {
      const target = decodeDnsName(buf, rdataStart);
      if (!target || target.nextOffset !== rdataStart + rdlength) return null;
      record.target = target.name;
    } else if (type === DNS_TYPE.SRV) {
      if (rdlength < 7) return null;
      record.priority = buf.readUInt16BE(rdataStart);
      record.weight = buf.readUInt16BE(rdataStart + 2);
      record.port = buf.readUInt16BE(rdataStart + 4);
      const target = decodeDnsName(buf, rdataStart + 6);
      if (!target || target.nextOffset !== rdataStart + rdlength) return null;
      record.target = target.name;
    } else if (type === DNS_TYPE.TXT) {
      const txt = decodeTxtRdata(buf, rdataStart, rdlength);
      if (!txt) return null;
      record.txt = txt;
    }

    records.push(record);
  }
  return { records, nextOffset: offset };
}

/**
 * Defensively parse a DNS/mDNS UDP payload. Returns `null` for any malformed, truncated,
 * oversized, or cyclic packet.
 */
export function parseMdnsPacket(buf: Buffer): MdnsPacket | null {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.length > MAX_MDNS_PACKET_BYTES) {
    return null;
  }

  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  const nscount = buf.readUInt16BE(8);
  const arcount = buf.readUInt16BE(10);

  if (
    qdcount > MAX_SECTION_RECORDS ||
    ancount > MAX_SECTION_RECORDS ||
    nscount > MAX_SECTION_RECORDS ||
    arcount > MAX_SECTION_RECORDS ||
    qdcount + ancount + nscount + arcount > MAX_TOTAL_RECORDS
  ) {
    return null;
  }

  let offset = 12;
  const questions: MdnsQuestion[] = [];
  for (let i = 0; i < qdcount; i += 1) {
    const decoded = decodeDnsName(buf, offset);
    if (!decoded) return null;
    offset = decoded.nextOffset;
    if (offset + 4 > buf.length) return null;
    const type = buf.readUInt16BE(offset);
    const rawClass = buf.readUInt16BE(offset + 2);
    offset += 4;
    questions.push({
      name: decoded.name,
      type,
      qclass: rawClass & 0x7fff,
      unicastResponse: (rawClass & UNICAST_RESPONSE_BIT) !== 0,
    });
  }

  const ans = parseRecordSection(buf, offset, ancount);
  if (!ans) return null;
  const auth = parseRecordSection(buf, ans.nextOffset, nscount);
  if (!auth) return null;
  const add = parseRecordSection(buf, auth.nextOffset, arcount);
  if (!add) return null;

  return {
    id,
    isResponse: (flags & 0x8000) !== 0,
    opcode: (flags >> 11) & 0x0f,
    authoritative: (flags & 0x0400) !== 0,
    truncated: (flags & 0x0200) !== 0,
    rcode: flags & 0x0f,
    questions,
    answers: ans.records,
    authorities: auth.records,
    additionals: add.records,
  };
}

// ---------- Responder ----------

export interface MdnsRemoteInfo {
  address: string;
  port: number;
}

/** Minimal UDP socket interface so unit tests can inject an in-memory socket without real I/O. */
export interface MdnsSocketLike {
  on(event: "message", listener: (msg: Buffer, rinfo: MdnsRemoteInfo) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  once(event: "listening", listener: () => void): this;
  once(event: "error", listener: (err: Error) => void): this;
  off(event: "error", listener: (err: Error) => void): this;
  bind(port: number, address?: string): void;
  addMembership(multicastAddress: string, multicastInterface?: string): void;
  dropMembership?(multicastAddress: string, multicastInterface?: string): void;
  setMulticastInterface?(multicastInterface: string): void;
  setMulticastTTL?(ttl: number): void;
  setMulticastLoopback?(flag: boolean): void;
  send(msg: Buffer, port: number, address: string, callback?: (error: Error | null) => void): void;
  close(callback?: () => void): void;
  unref?(): void;
}

export interface WebShareMdnsOptions {
  /** Bound private LAN IPv4 address to advertise. */
  address: string;
  /** Bound TCP port of the Web Sharing HTTP server. */
  port: number;
  /** Single-label host base name (without `.local`). Defaults to `"lumex"`. */
  baseName?: string;
  /** Service display name for optional DNS-SD `_http._tcp.local`. Defaults to `"Lumex"`. */
  serviceName?: string;
  /** Advertise `_http._tcp.local` PTR/SRV/TXT in addition to `A`. Defaults to `true`. */
  advertiseService?: boolean;
  /** RFC 6762 §8.1 probe interval in ms. Defaults to 250 ms. */
  probeIntervalMs?: number;
  /** Number of probes sent per candidate name before claiming. Defaults to 3. */
  probeCount?: number;
  /** Delay between the two startup announcements in ms. Defaults to 1000 ms. */
  announceIntervalMs?: number;
  /** Maximum conflict rename attempts (`lumex.local` .. `lumex-N.local`). Defaults to 20. */
  maxConflictAttempts?: number;
  /** Injectable socket factory (tests). */
  createSocket?: () => MdnsSocketLike;
  /** Injectable timer functions (tests). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Optional logger; defaults to `diagnosticLog("app", ...)`. */
  log?: (message: string) => void;
}

export interface WebShareMdnsHandle {
  /** Final claimed `.local` host name (e.g. `"lumex.local"` or `"lumex-2.local"`). */
  readonly hostName: string;
  /** Claimed DNS-SD service instance name when service advertisement is enabled. */
  readonly serviceInstance?: string;
  /** Send a TTL=0 goodbye packet, cancel pending timers, and close the UDP socket. */
  stop(): Promise<void>;
}

function defaultSetTimer(fn: () => void, ms: number): NodeJS.Timeout {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return t;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as NodeJS.Timeout);
}

function sendPacket(socket: MdnsSocketLike, payload: Buffer, port: number, address: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      socket.send(payload, port, address, () => resolve());
    } catch {
      resolve();
    }
  });
}

function buildServiceRecords(
  hostName: string,
  address: string,
  port: number,
  serviceInstance: string | undefined,
  ttl: number,
  allowCacheFlush: boolean,
): { a: MdnsRecord; ptr?: MdnsRecord; srv?: MdnsRecord; txt?: MdnsRecord } {
  const a: MdnsRecord = {
    name: hostName,
    type: DNS_TYPE.A,
    rclass: DNS_CLASS.IN,
    cacheFlush: allowCacheFlush,
    ttl,
    address,
  };
  if (!serviceInstance) return { a };
  return {
    a,
    ptr: {
      name: HTTP_SERVICE_TYPE,
      type: DNS_TYPE.PTR,
      rclass: DNS_CLASS.IN,
      // RFC 6762 §10.2: PTR is a shared record and MUST NOT set the cache-flush bit.
      cacheFlush: false,
      ttl,
      target: serviceInstance,
    },
    srv: {
      name: serviceInstance,
      type: DNS_TYPE.SRV,
      rclass: DNS_CLASS.IN,
      cacheFlush: allowCacheFlush,
      ttl,
      priority: 0,
      weight: 0,
      port,
      target: hostName,
    },
    txt: {
      name: serviceInstance,
      type: DNS_TYPE.TXT,
      rclass: DNS_CLASS.IN,
      cacheFlush: allowCacheFlush,
      ttl,
      txt: ["path=/"],
    },
  };
}

function recordKey(rec: MdnsRecord): string {
  return `${rec.name.toLowerCase()}|${rec.type}|${rec.target?.toLowerCase() ?? rec.address ?? ""}`;
}

function isKnownAnswer(packet: MdnsPacket, rec: MdnsRecord): boolean {
  const wantRdata = encodeRecordRdata(rec);
  const wantName = rec.name.toLowerCase();
  return packet.answers.some((ans) =>
    ans.type === rec.type &&
    ans.rclass === rec.rclass &&
    ans.name.toLowerCase() === wantName &&
    ans.ttl >= Math.floor(rec.ttl / 2) &&
    ans.rdata !== undefined &&
    ans.rdata.equals(wantRdata),
  );
}

/**
 * Start a minimal RFC 6762 mDNS responder bound to `224.0.0.251:5353` on the chosen LAN interface.
 * Probes for conflicts first (`lumex.local` → `lumex-2.local` …), then announces twice (1 s apart)
 * and responds to RFC 1918 LAN queries until `stop()` sends a TTL=0 goodbye packet.
 *
 * Returns `null` (failing soft) if `address` is not an RFC 1918 IPv4 address, if port 5353 cannot
 * be bound or joined on this OS (e.g. Windows system mDNS conflict), or if all candidate names conflict.
 */
export async function startWebShareMdns(options: WebShareMdnsOptions): Promise<WebShareMdnsHandle | null> {
  const log = options.log ?? ((msg: string) => diagnosticLog("app", `[WebShare mDNS] ${msg}`));
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;

  const octets = parseIpv4Octets(options.address);
  if (!octets || !isRfc1918Ipv4(options.address)) {
    log(`Skipping mDNS: "${options.address}" is not an RFC 1918 IPv4 address.`);
    return null;
  }
  const address = octets.join(".");
  const addressBuf = Buffer.from(octets);
  const port = Number.isInteger(options.port) && options.port >= 1 && options.port <= 65535 ? options.port : 0;
  if (!port) {
    log(`Skipping mDNS: invalid port ${options.port}.`);
    return null;
  }

  const baseName = normalizeBaseName(options.baseName);
  const serviceName = options.serviceName ?? DEFAULT_SERVICE_NAME;
  const advertiseService = options.advertiseService !== false;
  const probeCount = Math.max(1, Math.min(10, options.probeCount ?? DEFAULT_PROBE_COUNT));
  const probeIntervalMs = Math.max(0, options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
  const announceIntervalMs = Math.max(0, options.announceIntervalMs ?? DEFAULT_ANNOUNCE_INTERVAL_MS);
  const maxConflictAttempts = Math.max(1, Math.min(50, options.maxConflictAttempts ?? DEFAULT_MAX_CONFLICT_ATTEMPTS));

  const socket: MdnsSocketLike = options.createSocket
    ? options.createSocket()
    : dgram.createSocket({ type: "udp4", reuseAddr: true });

  // Bind and join 224.0.0.251:5353 strictly on the chosen LAN interface.
  // Fails soft on Windows (or restricted environments) when port 5353 conflicts with system mDNS.
  let joinedMembership = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      socket.once("error", onError);
      socket.once("listening", () => {
        socket.off("error", onError);
        resolve();
      });
      socket.bind(MDNS_PORT, "0.0.0.0");
    });

    socket.addMembership(MDNS_MULTICAST_ADDR, address);
    joinedMembership = true;
    socket.setMulticastInterface?.(address);
    socket.setMulticastTTL?.(255);
    try {
      socket.setMulticastLoopback?.(false);
    } catch {
      // Non-fatal on platforms or mock sockets that do not expose loopback control.
    }
    socket.unref?.();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code || "UNKNOWN";
    const msg = err instanceof Error ? err.message : String(err);
    log(`Could not start mDNS on ${address}:5353 (${code}: ${msg}); falling back to IP URL.`);
    try {
      if (joinedMembership) socket.dropMembership?.(MDNS_MULTICAST_ADDR, address);
    } catch { /* ignore */ }
    try {
      socket.close();
    } catch { /* ignore */ }
    return null;
  }

  let closed = false;
  let activeHostName: string | null = null;
  let activeServiceInstance: string | undefined;
  let announceTimer: unknown = null;
  let probeConflictCallback: (() => void) | null = null;
  let probingHostLower = "";
  let probingInstanceLower = "";

  socket.on("error", (err) => {
    const code = (err as NodeJS.ErrnoException)?.code || "UNKNOWN";
    log(`Socket error (${code}): ${err.message}`);
  });

  socket.on("message", (msg, rinfo) => {
    if (closed) return;
    if (!isRfc1918Ipv4(rinfo?.address)) return;

    const packet = parseMdnsPacket(msg);
    if (!packet) return;
    // RFC 6762 §18.3 & §18.11: silently ignore non-zero OPCODE or RCODE.
    if (packet.opcode !== 0 || packet.rcode !== 0) return;

    // 1. Probing phase: detect conflicts with existing responders or simultaneous probes.
    if (!activeHostName) {
      if (!probingHostLower) return;
      if (packet.isResponse) {
        const records = [...packet.answers, ...packet.additionals];
        const conflicted = records.some((rr) => {
          if (rr.ttl === 0) return false; // Goodbye packet — host is releasing the name.
          const lower = rr.name.toLowerCase();
          return lower === probingHostLower || (Boolean(probingInstanceLower) && lower === probingInstanceLower);
        });
        if (conflicted) probeConflictCallback?.();
        return;
      }
      // RFC 6762 §8.2 simultaneous probe tiebreaking on proposed A record in authority section.
      const tieLost = packet.authorities.some((rr) =>
        rr.type === DNS_TYPE.A &&
        rr.name.toLowerCase() === probingHostLower &&
        rr.rdata !== undefined &&
        rr.rdata.length === 4 &&
        Buffer.compare(rr.rdata, addressBuf) > 0,
      );
      if (tieLost) probeConflictCallback?.();
      return;
    }

    // 2. Active phase: answer queries from RFC 1918 peers.
    if (packet.isResponse || packet.questions.length === 0) return;

    const hostLower = activeHostName.toLowerCase();
    const instanceLower = activeServiceInstance?.toLowerCase();
    const legacyUnicast = rinfo.port !== MDNS_PORT;
    const replyTtl = legacyUnicast ? Math.min(HOST_TTL_SEC, LEGACY_UNICAST_MAX_TTL_SEC) : HOST_TTL_SEC;
    const allowCacheFlush = !legacyUnicast;
    const records = buildServiceRecords(activeHostName, address, port, activeServiceInstance, replyTtl, allowCacheFlush);

    const answersMap = new Map<string, MdnsRecord>();
    const additionalsMap = new Map<string, MdnsRecord>();
    const matchedQuestions: MdnsQuestion[] = [];

    const addAnswer = (rec: MdnsRecord | undefined) => {
      if (!rec) return;
      const key = recordKey(rec);
      answersMap.set(key, rec);
      additionalsMap.delete(key);
    };
    const addAdditional = (rec: MdnsRecord | undefined) => {
      if (!rec) return;
      const key = recordKey(rec);
      if (!answersMap.has(key)) additionalsMap.set(key, rec);
    };

    for (const q of packet.questions) {
      if (q.qclass !== DNS_CLASS.IN && q.qclass !== DNS_CLASS.ANY) continue;
      const qName = q.name.toLowerCase();

      if (qName === hostLower) {
        if (q.type === DNS_TYPE.A || q.type === DNS_TYPE.ANY) {
          matchedQuestions.push(q);
          addAnswer(records.a);
        }
      } else if (advertiseService && qName === HTTP_SERVICE_TYPE) {
        if (q.type === DNS_TYPE.PTR || q.type === DNS_TYPE.ANY) {
          matchedQuestions.push(q);
          addAnswer(records.ptr);
          addAdditional(records.srv);
          addAdditional(records.txt);
          addAdditional(records.a);
        }
      } else if (advertiseService && instanceLower && qName === instanceLower) {
        if (q.type === DNS_TYPE.SRV || q.type === DNS_TYPE.ANY) {
          matchedQuestions.push(q);
          addAnswer(records.srv);
          addAdditional(records.a);
        }
        if (q.type === DNS_TYPE.TXT || q.type === DNS_TYPE.ANY) {
          if (!matchedQuestions.includes(q)) matchedQuestions.push(q);
          addAnswer(records.txt);
        }
      } else if (advertiseService && qName === DNSSD_META_TYPE) {
        if (q.type === DNS_TYPE.PTR || q.type === DNS_TYPE.ANY) {
          matchedQuestions.push(q);
          addAnswer({
            name: DNSSD_META_TYPE,
            type: DNS_TYPE.PTR,
            rclass: DNS_CLASS.IN,
            cacheFlush: false,
            ttl: replyTtl,
            target: HTTP_SERVICE_TYPE,
          });
        }
      }
    }

    if (answersMap.size === 0) return;

    // Known-answer suppression (RFC 6762 §7.1) for standard multicast queries.
    let answers = Array.from(answersMap.values());
    if (!legacyUnicast && packet.answers.length > 0) {
      answers = answers.filter((rec) => !isKnownAnswer(packet, rec));
      if (answers.length === 0) return;
    }
    const additionals = Array.from(additionalsMap.values());

    const sendUnicast = legacyUnicast || matchedQuestions.every((q) => q.unicastResponse === true);
    const responseBuf = buildMdnsPacket({
      id: legacyUnicast ? packet.id : 0,
      isResponse: true,
      opcode: 0,
      authoritative: true,
      truncated: false,
      rcode: 0,
      questions: legacyUnicast ? matchedQuestions : [],
      answers,
      authorities: [],
      additionals,
    });

    if (sendUnicast) {
      void sendPacket(socket, responseBuf, rinfo.port, rinfo.address);
    } else {
      void sendPacket(socket, responseBuf, MDNS_PORT, MDNS_MULTICAST_ADDR);
    }
  });

  // RFC 6762 §8.1 probing loop: try `lumex.local`, then `lumex-2.local`, etc. on conflict.
  let chosenHost: string | null = null;
  let chosenInstance: string | undefined;

  for (let attempt = 1; attempt <= maxConflictAttempts; attempt += 1) {
    if (closed) break;
    const candidate = candidateHostName(baseName, attempt);
    const candidateInstance = advertiseService ? candidateServiceInstance(serviceName, attempt) : undefined;
    probingHostLower = candidate.toLowerCase();
    probingInstanceLower = candidateInstance?.toLowerCase() ?? "";

    const probeQuestions: MdnsQuestion[] = [
      { name: candidate, type: DNS_TYPE.ANY, qclass: DNS_CLASS.IN, unicastResponse: true },
    ];
    const proposed = buildServiceRecords(candidate, address, port, candidateInstance, HOST_TTL_SEC, false);
    const probeAuthorities: MdnsRecord[] = [proposed.a];
    if (candidateInstance && proposed.srv && proposed.txt) {
      probeQuestions.push({ name: candidateInstance, type: DNS_TYPE.ANY, qclass: DNS_CLASS.IN, unicastResponse: true });
      probeAuthorities.push(proposed.srv, proposed.txt);
    }
    const probeBuf = buildMdnsPacket({
      id: 0,
      isResponse: false,
      opcode: 0,
      authoritative: false,
      truncated: false,
      rcode: 0,
      questions: probeQuestions,
      answers: [],
      authorities: probeAuthorities,
      additionals: [],
    });

    let conflicted = false;
    for (let i = 0; i < probeCount; i += 1) {
      if (closed || conflicted) break;
      await new Promise<void>((resolve) => {
        let done = false;
        let timer: unknown = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer !== null) clearTimer(timer);
          probeConflictCallback = null;
          resolve();
        };
        probeConflictCallback = () => {
          conflicted = true;
          finish();
        };
        timer = setTimer(finish, probeIntervalMs);
        void sendPacket(socket, probeBuf, MDNS_PORT, MDNS_MULTICAST_ADDR);
      });
    }

    probeConflictCallback = null;
    if (!conflicted && !closed) {
      chosenHost = candidate;
      chosenInstance = candidateInstance;
      break;
    }
    if (conflicted) {
      log(`mDNS name conflict for ${candidate}; trying next candidate.`);
    }
  }

  probingHostLower = "";
  probingInstanceLower = "";

  if (!chosenHost || closed) {
    log(`Could not claim an mDNS name after ${maxConflictAttempts} attempt(s).`);
    closed = true;
    try {
      if (joinedMembership) socket.dropMembership?.(MDNS_MULTICAST_ADDR, address);
    } catch { /* ignore */ }
    try {
      socket.close();
    } catch { /* ignore */ }
    return null;
  }

  activeHostName = chosenHost;
  activeServiceInstance = chosenInstance;

  // RFC 6762 §8.3: announce on start (2 unsolicited responses, 1 s apart).
  const buildAnnouncement = (ttl: number): Buffer => {
    const recs = buildServiceRecords(activeHostName!, address, port, activeServiceInstance, ttl, true);
    const answers: MdnsRecord[] = [recs.a];
    if (recs.ptr && recs.srv && recs.txt) {
      answers.push(recs.ptr, recs.srv, recs.txt);
    }
    return buildMdnsPacket({
      id: 0,
      isResponse: true,
      opcode: 0,
      authoritative: true,
      truncated: false,
      rcode: 0,
      questions: [],
      answers,
      authorities: [],
      additionals: [],
    });
  };

  const announceBuf = buildAnnouncement(HOST_TTL_SEC);
  await sendPacket(socket, announceBuf, MDNS_PORT, MDNS_MULTICAST_ADDR);
  if (!closed) {
    announceTimer = setTimer(() => {
      announceTimer = null;
      if (closed) return;
      void sendPacket(socket, announceBuf, MDNS_PORT, MDNS_MULTICAST_ADDR);
    }, announceIntervalMs);
  }

  log(`Advertising http://${activeHostName}:${port}/ -> ${address}`);

  const stop = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (announceTimer !== null) {
      clearTimer(announceTimer);
      announceTimer = null;
    }
    // RFC 6762 §10.1: send goodbye packet (TTL 0) so peers flush cached entries promptly.
    if (activeHostName) {
      const goodbyeBuf = buildAnnouncement(0);
      await new Promise<void>((resolve) => {
        let done = false;
        let timer: unknown = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer !== null) clearTimer(timer);
          resolve();
        };
        timer = setTimer(finish, STOP_SEND_TIMEOUT_MS);
        void sendPacket(socket, goodbyeBuf, MDNS_PORT, MDNS_MULTICAST_ADDR).then(finish);
      });
    }
    try {
      if (joinedMembership) socket.dropMembership?.(MDNS_MULTICAST_ADDR, address);
    } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  return {
    hostName: activeHostName,
    ...(activeServiceInstance ? { serviceInstance: activeServiceInstance } : {}),
    stop,
  };
}
