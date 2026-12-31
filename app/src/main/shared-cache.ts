import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { createRcloneEnv, getResolvedBins, REMOTE_NAME } from "./config";
import { isLabEnabled } from "./labs";
import { tracePlayback } from "./playback-trace";
import type { LibraryRawItem } from "../shared/types";

type Kind = "index" | "start" | "resume" | "subtitle" | "tmdb";
type Connection = { url: string; token: string };
// v2 objects: a random salt, then 1 MiB AES-GCM records that are each authenticated on arrival,
// so playback can start on the first record instead of waiting for a whole 60 MiB window.
export const SALT = 16;
export const TAG = 16;
export const RECORD = 1024 * 1024;
const MAX_BYTES = 80 * 1024 ** 2;
// The sync server accepts objects up to 80 MiB + 28 bytes. Media windows above this are stored
// truncated; the reader treats the rest as a cache miss and continues from the provider.
const MAX_PLAIN = MAX_BYTES - 64 * 1024;
const MEDIA_KINDS = new Set<Kind>(["start", "resume"]);
/** Each attempt to derive the key runs rclone for up to 5 s, so a failed one waits this long to retry. */
const DERIVE_RETRY_MS = 60_000;
let shared: SharedCache | undefined;

/** Bind devices to the same crypt library without reading the config or contacting the provider.
 * Use a reserved input whose encoded name exceeds 255 characters.
 * Keep both the derived secret and rclone output out of diagnostics and subprocess arguments. */
export async function librarySecret(): Promise<Buffer | undefined> {
  const bin = getResolvedBins().rclone;
  if (!bin || !/^[\w .-]+$/.test(REMOTE_NAME)) return;
  const remote = REMOTE_NAME + ",remote=:memory:,filename_encryption=standard,filename_encoding=base32:";
  const label = "lumex-preload-key-v1-".padEnd(192, "_");
  try {
    const { stdout } = await promisify(execFile)(bin, ["cryptdecode", "--reverse", remote, label, "--ask-password=false"], {
      env: createRcloneEnv(), windowsHide: true, timeout: 5000, maxBuffer: 4096,
    });
    const [input, encoded] = stdout.trim().split(/\s+/);
    if (input === label && /^[0-9a-v]{333}$/.test(encoded)) {
      return Buffer.from(hkdfSync("sha256", encoded, "", "lumex/shared-cache/v1", 32));
    }
  } catch { /* No usable crypt remote. Playback still works without this cache. */ }
}

export function configureSharedCache(connection?: Connection): void {
  shared?.stop();
  shared = connection && isLabEnabled("cloudSync") && process.env.LUMEX_SHARED_CACHE !== "0"
    ? new SharedCache(connection)
    : undefined;
}

export function isSharedCacheEnabled(): boolean {
  return isLabEnabled("cloudSync") && shared !== undefined;
}

export function mediaCache(item?: LibraryRawItem): MediaCache | undefined {
  if (!isLabEnabled("cloudSync") || !shared || !item?.ModTime || !item.Path || item.Path.startsWith("@local/") || !Number.isSafeInteger(item.Size) || item.Size <= 0) return;
  const client = shared;
  const version = JSON.stringify([item.Size, item.ModTime, item.ID || ""]);
  return {
    size: item.Size,
    read: (kind, offset, max, signal) => client.read(kind, item.Path, version + "/" + offset, max, signal),
    stream: (kind, offset, max, signal) => client.stream(kind, item.Path, version + "/" + offset, max, signal),
    has: (kind, offset, signal) => client.has(kind, item.Path, version + "/" + offset, signal),
    write: (kind, offset, data) => { void client.write(kind, item.Path, version + "/" + offset, data); },
  };
}

/** A cache hit whose records are each authenticated before they are yielded. */
export interface SharedStream {
  length: number;
  records: AsyncIterable<Buffer>;
}

export interface MediaCache {
  size: number;
  read(kind: Exclude<Kind, "tmdb">, offset: number, max: number, signal?: AbortSignal): Promise<Buffer | undefined>;
  stream(kind: Exclude<Kind, "tmdb">, offset: number, max: number, signal?: AbortSignal): Promise<SharedStream | undefined>;
  /** A lookup only: true when the object is stored, without downloading it. */
  has(kind: Exclude<Kind, "tmdb">, offset: number, signal?: AbortSignal): Promise<boolean>;
  write(kind: Exclude<Kind, "tmdb">, offset: number, data: Buffer): void;
}

/** What the HLS pipeline stores per movie is at most an init segment (4 MiB). */
const MAX_DERIVED_BYTES = 4 * 1024 ** 2;

export interface SharedDerived {
  read(name: string, signal?: AbortSignal): Promise<Buffer | undefined>;
  /** Keeps what is already stored under that name. */
  write(name: string, data: Buffer): void;
}

/**
 * Small results computed from one movie version (its ffprobe output and init segments), for hosts
 * without a disk cache and after a restart. They are "index" objects under names of their own, so
 * every deployed server accepts them and keeps them as long as the seek index.
 */
export function sharedDerived(movie: { relPath: string; size: number; modTime?: string }, client?: SharedCache): SharedDerived | undefined {
  const target = client ?? (isLabEnabled("cloudSync") ? shared : undefined);
  if (!target || !movie.modTime || !(movie.size > 0)) return;
  const revision = JSON.stringify([movie.size, movie.modTime]);
  const slot = (name: string) => JSON.stringify(["derived", movie.relPath, name]);
  return {
    read: (name, signal) => target.read("index", slot(name), revision, MAX_DERIVED_BYTES, signal),
    write: (name, data) => {
      if (data.length > MAX_DERIVED_BYTES) return;
      void target.has("index", slot(name), revision).then((stored) => {
        if (!stored) return target.write("index", slot(name), revision, data);
      });
    },
  };
}

/** Bytes stored against the server's limit, or undefined when the server can't say. */
export function sharedCacheUsage(signal?: AbortSignal): Promise<{ bytes: number; limit: number } | undefined> {
  return isLabEnabled("cloudSync") && shared ? shared.usage(signal) : Promise.resolve(undefined);
}

/** Resolves once every upload started so far has finished or failed. */
export function sharedUploadsSettled(): Promise<void> {
  return shared ? shared.settled() : Promise.resolve();
}

export async function readSharedTmdb(key: string): Promise<unknown> {
  if (!isLabEnabled("cloudSync") || !shared) return;
  const data = await shared.read("tmdb", key, "en-US/v1", 512 * 1024);
  if (!data) return;
  try { return JSON.parse(data.toString()); } catch { return; }
}

export function writeSharedTmdb(key: string, value: unknown): void {
  if (!isLabEnabled("cloudSync") || !shared) return;
  const data = Buffer.from(JSON.stringify(value));
  if (data.length <= 512 * 1024) void shared.write("tmdb", key, "en-US/v1", data);
}

function bucketUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.t3\.storageapi\.dev$/.test(url.host)
      || url.username || url.password || !url.pathname.startsWith("/preload/v1/")) throw new Error("Invalid bucket URL");
  return url;
}

export function recordCount(plain: number): number {
  return Math.max(1, Math.ceil(plain / RECORD));
}

export function encryptedBytes(plain: number): number {
  return SALT + plain + TAG * recordCount(plain);
}

/** Plaintext length of a v2 object, or undefined when `bytes` cannot be one. */
export function plainBytes(bytes: number): number | undefined {
  const count = Math.ceil((bytes - SALT) / (RECORD + TAG));
  const plain = bytes - SALT - TAG * count;
  return plain > 0 && recordCount(plain) === count ? plain : undefined;
}

export function recordKey(key: Buffer, salt: Buffer): Buffer {
  return createHmac("sha256", key).update("record").update(salt).digest();
}

// Bind each record to its position, the object length and whether it is the last one,
// so reordered, spliced or truncated objects fail authentication.
function recordAad(plain: number, index: number, last: boolean): Buffer {
  const aad = Buffer.alloc(13);
  aad.writeBigUInt64BE(BigInt(plain));
  aad.writeUInt32BE(index, 8);
  aad[12] = last ? 1 : 0;
  return aad;
}

function nonce(index: number): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(index, 8);
  return iv;
}

/** Ciphertext and tag of record `index` of an object of `plain` bytes, under its `recordKey`. */
export function sealRecord(subkey: Buffer, plain: number, index: number, data: Buffer): Buffer {
  const cipher = createCipheriv("aes-256-gcm", subkey, nonce(index));
  cipher.setAAD(recordAad(plain, index, index === recordCount(plain) - 1));
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

/** Plaintext of one sealed record. Throws unless its tag verifies for this position and length. */
export function openRecord(subkey: Buffer, plain: number, index: number, record: Buffer): Buffer {
  const cipher = createDecipheriv("aes-256-gcm", subkey, nonce(index));
  cipher.setAAD(recordAad(plain, index, index === recordCount(plain) - 1));
  cipher.setAuthTag(record.subarray(record.length - TAG));
  return Buffer.concat([cipher.update(record.subarray(0, record.length - TAG)), cipher.final()]);
}

// Encrypt one record at a time so a slow network cannot queue full extra copies of a movie window.
async function* encrypt(key: Buffer, data: Buffer) {
  const salt = randomBytes(SALT);
  const subkey = recordKey(key, salt);
  yield salt;
  const count = recordCount(data.length);
  for (let i = 0; i < count; i++) {
    yield sealRecord(subkey, data.length, i, data.subarray(i * RECORD, (i + 1) * RECORD));
  }
}

/** Yields each record only after its tag verifies. Never hands unverified plaintext to playback. */
async function* decrypt(key: Buffer, reader: ReadableStreamDefaultReader<Uint8Array>, plain: number) {
  let pending: Buffer = Buffer.alloc(0);
  let finished = false;
  const need = async (bytes: number) => {
    const parts: Buffer[] = [pending];
    let length = pending.length;
    while (length < bytes) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Truncated object");
      parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      length += value.byteLength;
    }
    const all = parts.length === 1 ? pending : Buffer.concat(parts, length);
    pending = all.subarray(bytes);
    return all.subarray(0, bytes);
  };
  try {
    const subkey = recordKey(key, Buffer.from(await need(SALT)));
    const count = recordCount(plain);
    for (let i = 0; i < count; i++) {
      const size = Math.min(RECORD, plain - i * RECORD);
      const body = openRecord(subkey, plain, i, await need(size + TAG));
      if (i === count - 1) {
        if (pending.length || !(await reader.read()).done) throw new Error("Oversized object");
        finished = true;
      }
      yield body;
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class SharedCache {
  private secret?: Buffer;
  private deriving?: Promise<Buffer | undefined>;
  /** Set once an attempt failed: when the next one may start. */
  private retryAt?: number;
  private readonly controller = new AbortController();
  private disabledUntil = 0;
  private uploading = 0;
  private uploads = 0;
  private readonly pending = new Set<Promise<void>>();

  constructor(private connection: Connection, private derive = librarySecret, private request = fetch) {}

  stop(): void { this.controller.abort(); }

  /**
   * The derived key, memoized once it succeeds. Callers share one attempt at a time. Only the first
   * is waited for: after a failure, lookups miss at once while the next attempt runs a minute later.
   */
  private secretOrMiss(): Buffer | Promise<Buffer | undefined> | undefined {
    if (this.secret) return this.secret;
    if (this.deriving) return this.retryAt === undefined ? this.deriving : undefined;
    if (this.retryAt !== undefined && Date.now() < this.retryAt) return;
    const attempt = this.deriving = (async () => this.derive())().catch(() => undefined).then((secret) => {
      this.deriving = undefined;
      if (secret) this.secret = secret;
      else this.retryAt = Date.now() + DERIVE_RETRY_MS;
      return secret;
    });
    return this.retryAt === undefined ? attempt : undefined;
  }

  private async identity(kind: Kind, name: string, revision: string) {
    if (Date.now() < this.disabledUntil || this.controller.signal.aborted) return;
    const secret = await this.secretOrMiss();
    if (!secret) return;
    const mac = (...parts: string[]) => createHmac("sha256", secret).update(JSON.stringify(parts)).digest();
    // "v2" keeps v1 whole-object entries from being fetched only to fail authentication.
    const slot = mac("slot", "v2", kind, name).toString("hex");
    const version = mac("version", slot, revision).toString("hex");
    return { slot, version, key: mac("encryption", version) };
  }

  private async post(route: string, payload: object, signal = this.controller.signal) {
    const response = await this.request(this.connection.url + "/api/cache/" + route, {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
      headers: { Authorization: "Bearer " + this.connection.token, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(error => {
      if (!signal.aborted) this.disabledUntil = Date.now() + 30_000;
      throw error;
    });
    if (!response.ok) {
      await response.body?.cancel();
      this.disabledUntil = Date.now() + (response.status === 404 || response.status === 503 ? 300_000 : 30_000);
      throw new Error("Cache unavailable");
    }
    return response;
  }

  async has(kind: Kind, name: string, revision: string, abort?: AbortSignal): Promise<boolean> {
    const signal = abort ? AbortSignal.any([this.controller.signal, abort]) : this.controller.signal;
    try {
      const identity = await this.identity(kind, name, revision);
      if (!identity || signal.aborted) return false;
      const result = await this.post("lookup", { slot: identity.slot, version: identity.version, touch: false }, signal);
      const { bytes, url } = await result.json() as { bytes?: number; url?: string };
      return Boolean(url) && Number.isSafeInteger(bytes) && plainBytes(bytes!) !== undefined;
    } catch {
      return false;
    }
  }

  /** Doesn't back the cache off on failure: older servers simply have no usage route. */
  async usage(abort?: AbortSignal): Promise<{ bytes: number; limit: number } | undefined> {
    if (Date.now() < this.disabledUntil || this.controller.signal.aborted) return;
    const signals = [this.controller.signal, AbortSignal.timeout(2000), ...(abort ? [abort] : [])];
    try {
      const response = await this.request(this.connection.url + "/api/cache/usage", {
        method: "POST", redirect: "error", signal: AbortSignal.any(signals),
        headers: { Authorization: "Bearer " + this.connection.token, "Content-Type": "application/json" },
        body: "{}",
      });
      if (!response.ok) { await response.body?.cancel(); return; }
      const { bytes, limit } = await response.json() as { bytes: number; limit: number };
      return Number.isSafeInteger(bytes) && Number.isSafeInteger(limit) && limit > 0 ? { bytes, limit } : undefined;
    } catch {
      return;
    }
  }

  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** Resolves once the object's response has started (or on a miss), before its body arrives. */
  async stream(kind: Kind, name: string, revision: string, max: number, abort?: AbortSignal): Promise<SharedStream | undefined> {
    const signal = abort ? AbortSignal.any([this.controller.signal, abort]) : this.controller.signal;
    try {
      const identity = await this.identity(kind, name, revision);
      if (!identity || signal.aborted) return;
      const { slot, version, key } = identity;
      const result = await this.post("lookup", { slot, version }, signal);
      const { bytes, url } = await result.json() as { bytes: number; url: string };
      const plain = Number.isSafeInteger(bytes) && bytes <= MAX_BYTES + 28 ? plainBytes(bytes) : undefined;
      if (!url || plain === undefined || plain > Math.min(max, MAX_PLAIN)) return;
      const response = await this.request(bucketUrl(url), {
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(kind === "tmdb" ? 2500 : 15000)]),
      });
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) !== bytes) {
        await response.body?.cancel();
        throw new Error("Invalid cache response");
      }
      const records = decrypt(key, response.body.getReader(), plain);
      return { length: plain, records: this.traced(kind, records, signal) };
    } catch {
      if (!signal.aborted) tracePlayback("shared cache: read failed, falling back (" + kind + ")");
      return;
    }
  }

  private async *traced(kind: Kind, records: AsyncGenerator<Buffer>, signal: AbortSignal) {
    let first = true;
    try {
      for await (const record of records) {
        if (first) tracePlayback("shared cache: hit " + kind);
        first = false;
        yield record;
      }
    } catch (error) {
      if (!signal.aborted) tracePlayback("shared cache: read failed, falling back (" + kind + ")");
      throw error;
    }
  }

  async read(kind: Kind, name: string, revision: string, max: number, abort?: AbortSignal): Promise<Buffer | undefined> {
    const opened = await this.stream(kind, name, revision, max, abort);
    if (!opened) return;
    try {
      const parts: Buffer[] = [];
      for await (const record of opened.records) parts.push(record);
      return Buffer.concat(parts, opened.length);
    } catch {
      return;
    }
  }

  write(kind: Kind, name: string, revision: string, data: Buffer): Promise<void> {
    const upload = this.upload(kind, name, revision, data);
    this.pending.add(upload);
    void upload.finally(() => this.pending.delete(upload));
    return upload;
  }

  private async upload(kind: Kind, name: string, revision: string, data: Buffer): Promise<void> {
    if (MEDIA_KINDS.has(kind) && data.length > MAX_PLAIN) data = data.subarray(0, MAX_PLAIN);
    if (!data.length || data.length > MAX_PLAIN || this.uploads >= 8 || this.uploading + data.length > MAX_BYTES + 16 * 1024 ** 2) return;
    this.uploads++;
    this.uploading += data.length;
    try {
      const identity = await this.identity(kind, name, revision);
      if (!identity) return;
      const { slot, version, key } = identity;
      const bytes = encryptedBytes(data.length);
      const result = await this.post("reserve", { slot, version, kind, bytes });
      const { url, id } = await result.json() as { url: string; id: string };
      if (!url || !/^[0-9a-f-]{36}$/.test(id)) return;
      const response = await this.request(bucketUrl(url), {
        method: "PUT", redirect: "error", headers: { "Content-Length": String(bytes) },
        body: encrypt(key, data), duplex: "half",
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(90_000)]),
      } as unknown as RequestInit);
      await response.body?.cancel();
      if (response.ok) {
        await this.post("complete/" + id, {});
        tracePlayback("shared cache: stored " + kind);
      }
    } catch { tracePlayback("shared cache: skipped upload (" + kind + ")"); }
    finally { this.uploads--; this.uploading -= data.length; }
  }
}
