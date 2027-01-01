import { createDecipheriv, scrypt } from "node:crypto";
import * as https from "node:https";
import type { IncomingMessage } from "node:http";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa";
import type { LibraryRawItem } from "../../shared/types";
import { recordDriveCounter } from "../drive-activity";
import { traceDirectDriveRequest } from "../drive-request-trace";
import { tracePlayback } from "../playback-trace";
import { callStreamRc } from "./rc-stats";

// The first bytes of a jump, read straight from Google Drive.
//
// rclone needs two Drive requests one after the other for every range of an encrypted file: one from
// the beginning, only for the file's 32-byte header, and then the range itself. That is about 1.1 s
// to the first byte, twice what Drive needs. Here the header is kept, so a jump takes one request.
//
// rclone keeps owning the login: this only borrows the access token of the running rclone and never
// renews it. Token, key and headers stay in this process's memory. Every block is authenticated
// before it is passed on, and on any doubt the caller reads the same bytes through rclone instead.

/**
 * Enough for a player to start at the new spot while rclone opens the range that follows. With 16 MiB,
 * an 84 Mbps movie sometimes paused right after the jump because rclone had not answered yet.
 */
export const DIRECT_LEAD_BYTES = 32 * 1024 * 1024;

// rclone's crypt format: an 8-byte magic and a 24-byte nonce, then 64 KiB blocks of XSalsa20-Poly1305,
// each with its own nonce (the file's plus the block number).
const MAGIC = Buffer.from("RCLONE\0\0", "latin1");
const HEADER_BYTES = 32;
const TAG_BYTES = 16;
const BLOCK_BYTES = 64 * 1024;
const SEALED_BLOCK_BYTES = BLOCK_BYTES + TAG_BYTES;
const DEFAULT_SALT = Buffer.from("a80df43a8fbd0308a7cab83e581f86b1", "hex");
// Not a secret: rclone publishes this key, which only hides passwords in its config from a glance.
const OBSCURE_KEY = Buffer.from("9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638", "hex");

const API_HOST = "www.googleapis.com";
const STALL_MS = 4000;
const TOKEN_MARGIN_MS = 15_000; // rclone renews it 10 s before it expires.
const REFUSED_PAUSE_MS = 5 * 60_000;
const NETWORK_PAUSE_MS = 30_000;
const RETRY_PREPARE_MS = 5000;

interface Login {
  dataKey: Buffer;
  token: string;
  expiresAt: number;
}

interface DirectFile {
  version: string;
  id?: string;
  nonce?: Buffer;
  pending?: Promise<void>;
  retryAt: number;
}

/** rclone's reversible password format. The result is bytes: generated passwords are often not text. */
export function revealPassword(obscured: string): Buffer {
  const data = Buffer.from(obscured, "base64url");
  if (data.length < 16) throw new Error("Unusable crypt password");
  const cipher = createDecipheriv("aes-256-ctr", OBSCURE_KEY, data.subarray(0, 16));
  return Buffer.concat([cipher.update(data.subarray(16)), cipher.final()]);
}

export function deriveDataKey(password: Buffer, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt.length ? salt : DEFAULT_SALT, 80, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(Buffer.from(key.subarray(0, 32))));
  });
}

function blockNonce(nonce: Buffer, block: number): Buffer {
  const out = Buffer.from(nonce);
  let rest = block;
  let carry = 0;
  for (let i = 0; i < out.length && (rest > 0 || carry > 0); i += 1) {
    const sum = out[i] + (rest % 256) + carry;
    out[i] = sum & 0xff;
    carry = sum >> 8;
    rest = Math.floor(rest / 256);
  }
  return out;
}

function sealedSize(size: number): number {
  return HEADER_BYTES + size + Math.ceil(size / BLOCK_BYTES) * TAG_BYTES;
}

type Settings = Record<string, unknown>;

/** The crypt remote's passwords and its Drive remote's token, or undefined when this setup is not covered. */
function readLogin(config: Settings, cryptName: string): { password: string; password2: string; token: string; expiresAt: number } | undefined {
  const crypt = config[cryptName] as Settings | undefined;
  if (crypt?.type !== "crypt" || crypt.no_data_encryption === "true" || typeof crypt.password !== "string" || !crypt.password) return;
  const base = /^([\w .+@-]+):/.exec(String(crypt.remote ?? ""))?.[1];
  const drive = base ? config[base] as Settings | undefined : undefined;
  if (drive?.type !== "drive" || typeof drive.token !== "string" || !drive.token) return;
  const token = JSON.parse(drive.token) as { access_token?: unknown; expiry?: unknown };
  const expiresAt = Date.parse(String(token.expiry));
  if (typeof token.access_token !== "string" || !token.access_token || !Number.isFinite(expiresAt)) return;
  return { password: crypt.password, password2: typeof crypt.password2 === "string" ? crypt.password2 : "", token: token.access_token, expiresAt };
}

export class DirectDrive {
  private readonly agent: https.Agent;
  private readonly files = new Map<string, DirectFile>();
  private login?: Login;
  private unsupported = false;
  private pausedUntil = 0;
  private bytesRead = 0;

  constructor(private readonly cryptName: string, maxSockets = 4) {
    this.agent = new https.Agent({ keepAlive: true, maxSockets });
  }

  /** Learns what a jump in this movie will need, in the background. Safe to call on every read. */
  prepare(item: LibraryRawItem): Promise<void> {
    if (this.unsupported || Date.now() < this.pausedUntil || !Number.isSafeInteger(item.Size) || item.Size <= 0) return Promise.resolve();
    const version = `${item.Size}|${item.ModTime}`;
    let file = this.files.get(item.Path);
    if (file?.version !== version) this.files.set(item.Path, file = { version, retryAt: 0 });
    if (file.pending) return file.pending;
    if ((file.nonce && this.loginFresh()) || Date.now() < file.retryAt) return Promise.resolve();
    const target = file;
    target.pending = this.load(item, target).catch((error: unknown) => {
      target.retryAt = Date.now() + RETRY_PREPARE_MS;
      tracePlayback(`direct drive: not ready (${error instanceof Error ? error.message : "unknown error"})`);
    }).finally(() => { target.pending = undefined; });
    return target.pending;
  }

  /**
   * The movie's bytes [start, end), or null when it is not ready (see prepare).
   * The iterator throws when Drive refuses, stalls or sends something that does not authenticate.
   */
  open(item: LibraryRawItem, start: number, end: number, signal: AbortSignal): AsyncGenerator<Buffer> | null {
    if (this.unsupported || Date.now() < this.pausedUntil) return null;
    const file = this.files.get(item.Path);
    if (!this.login || !this.loginFresh() || !file?.id || !file.nonce || file.version !== `${item.Size}|${item.ModTime}`) return null;
    return this.read(item, { id: file.id, nonce: file.nonce }, this.login.dataKey, start, Math.min(end, item.Size), signal);
  }

  private loginFresh(): boolean {
    return this.login !== undefined && this.login.expiresAt > Date.now() + TOKEN_MARGIN_MS;
  }

  private async load(item: LibraryRawItem, file: DirectFile): Promise<void> {
    // Also makes rclone renew an expired token, so the config read after it has a fresh one.
    const stat = await callStreamRc("operations/stat", { fs: `${this.cryptName}:`, remote: item.Path });
    const found = stat?.item as { ID?: unknown; Size?: unknown } | null | undefined;
    if (!stat) throw new Error("rclone is not running");
    if (typeof found?.ID !== "string" || !/^[\w-]{10,128}$/.test(found.ID) || found.Size !== item.Size) throw new Error("no usable file ID");
    file.id = found.ID;
    if (!this.loginFresh()) await this.loadLogin();
    if (!file.nonce) file.nonce = await this.readNonce(item, found.ID);
  }

  private async loadLogin(): Promise<void> {
    const config = await callStreamRc("config/dump", {});
    if (!config) throw new Error("rclone is not running");
    const login = readLogin(config, this.cryptName);
    if (!login) {
      this.unsupported = true;
      throw new Error("not an encrypted Google Drive library");
    }
    const dataKey = await deriveDataKey(revealPassword(login.password), login.password2 ? revealPassword(login.password2) : Buffer.alloc(0));
    this.login = { dataKey, token: login.token, expiresAt: login.expiresAt };
    if (!this.loginFresh()) throw new Error("the Drive login is about to expire");
  }

  private async readNonce(item: LibraryRawItem, id: string): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const chunk of await this.request(item, id, 0, HEADER_BYTES - 1)) parts.push(chunk as Buffer);
    const header = Buffer.concat(parts);
    if (header.length !== HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an rclone crypt file");
    return Buffer.from(header.subarray(MAGIC.length));
  }

  private async *read(item: LibraryRawItem, file: { id: string; nonce: Buffer }, dataKey: Buffer,
    start: number, end: number, signal: AbortSignal): AsyncGenerator<Buffer> {
    let block = Math.floor(start / BLOCK_BYTES);
    const lastBlock = Math.floor((end - 1) / BLOCK_BYTES);
    const total = sealedSize(item.Size);
    const from = HEADER_BYTES + block * SEALED_BLOCK_BYTES;
    const to = Math.min(total, HEADER_BYTES + (lastBlock + 1) * SEALED_BLOCK_BYTES);
    const response = await this.request(item, file.id, from, to - 1, signal);
    try {
      const unseal = (sealed: Buffer): Buffer => {
        const offset = block * BLOCK_BYTES;
        let plain: Uint8Array;
        try {
          plain = xsalsa20poly1305(dataKey, blockNonce(file.nonce, block)).decrypt(sealed);
        } catch {
          // Replaced on Drive, or another key: read it through rclone, which can tell.
          this.files.delete(item.Path);
          this.pausedUntil = Date.now() + REFUSED_PAUSE_MS;
          throw new Error("block did not authenticate");
        }
        block += 1;
        return Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength)
          .subarray(Math.max(0, start - offset), Math.min(plain.byteLength, end - offset));
      };
      const pending = Buffer.allocUnsafe(SEALED_BLOCK_BYTES);
      let filled = 0;
      let left = to - from;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        this.bytesRead += chunk.length;
        recordDriveCounter("read", this, this.bytesRead);
        let used = 0;
        while (used < chunk.length) {
          const copied = chunk.copy(pending, filled, used);
          filled += copied;
          used += copied;
          left -= copied;
          if (filled < SEALED_BLOCK_BYTES && left > 0) break;
          yield unseal(pending.subarray(0, filled));
          filled = 0;
        }
      }
      if (left > 0) throw new Error("range ended early");
    } finally {
      response.destroy();
    }
  }

  /** One ranged media request. Resolves only for exactly the range asked of a file of the expected size. */
  private request(item: LibraryRawItem, id: string, from: number, to: number, signal?: AbortSignal): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const traced = traceDirectDriveRequest(`bytes=${from}-${to}`);
      let answer: IncomingMessage | undefined;
      const req = https.request({
        host: API_HOST,
        path: `/drive/v3/files/${id}?alt=media&supportsAllDrives=true`,
        agent: this.agent,
        headers: { Authorization: `Bearer ${this.login?.token ?? ""}`, Range: `bytes=${from}-${to}`, "Accept-Encoding": "identity" },
        signal,
      }, (response) => {
        answer = response;
        const status = response.statusCode ?? 0;
        traced(status);
        response.on("error", () => {});
        if (status === 206 && response.headers["content-range"] === `bytes ${from}-${to}/${sealedSize(item.Size)}`) {
          resolve(response);
          return;
        }
        response.destroy();
        // No retries: rclone asks next, and it knows Drive's limits and how to report a refusal.
        if (status === 401 && this.login) this.login.expiresAt = 0;
        else if (status === 206 || status === 404 || status === 416) this.files.delete(item.Path);
        else this.pausedUntil = Date.now() + REFUSED_PAUSE_MS;
        reject(new Error(`Drive answered HTTP ${status}`));
      });
      req.setTimeout(STALL_MS, () => {
        // Quiet because the player has not taken what already arrived: not Drive's doing.
        if (answer?.readableLength) return;
        req.destroy(new Error("Drive stopped answering"));
      });
      req.on("error", (error) => {
        if (!answer && !signal?.aborted) {
          traced("transport-error");
          this.pausedUntil = Math.max(this.pausedUntil, Date.now() + NETWORK_PAUSE_MS);
        }
        reject(error);
      });
      req.end();
    });
  }
}
