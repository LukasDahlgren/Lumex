import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { assertVideoHeader, HEADER_BYTES } from "./media-safety";

const requestBytes = 16;
const maxRead = 256 * 1024;
const maxOffset = BigInt(Number.MAX_SAFE_INTEGER);

function openRange(url: string, offset: number, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // The URL comes from Lumex's main process. The player supplies only offsets.
    const req = request(url, {
      headers: { Range: `bytes=${offset}-`, "Accept-Encoding": "identity" },
      signal,
    }, (res) => {
      // Clear the socket idle timeout once headers arrive so pausing does not kill the stream.
      req.setTimeout(0);
      res.socket?.setTimeout(0);
      resolve(res);
    });
    req.once("error", reject);
    req.setTimeout(20_000, () => req.destroy(new Error("Playback media read timed out")));
    req.end();
  });
}

class MediaSource {
  private readonly abort = new AbortController();
  private file?: Promise<FileHandle>;
  private response?: IncomingMessage;
  private reader?: AsyncIterator<Buffer>;
  private tail: Buffer = Buffer.alloc(0);
  private position = 0;
  private responseEnd = 0;
  private size?: number;

  constructor(private readonly url: string, private readonly remote: boolean) {}

  close(): void {
    this.abort.abort();
    this.response?.destroy();
    void this.file?.then((file) => file.close()).catch(() => {});
  }

  private async openRemote(offset: number): Promise<number> {
    this.response?.destroy();
    this.reader = undefined;
    this.tail = Buffer.alloc(0);
    const response = await openRange(this.url, offset, this.abort.signal);
    this.response = response;
    // Cancellation can arrive before the first async-iterator read.
    response.on("error", () => {});
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers["content-range"] ?? ""));
    const size = range ? Number(range[3]) : Number(response.headers["content-length"]);
    const start = range ? Number(range[1]) : 0;
    const end = range ? Number(range[2]) + 1 : size;
    const validStatus = range ? response.statusCode === 206 : response.statusCode === 200;
    if (!validStatus || start !== offset || !Number.isSafeInteger(size) ||
        !Number.isSafeInteger(end) || end <= offset || end > size ||
        (this.size !== undefined && this.size !== size) ||
        (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
      response.destroy();
      throw new Error("Playback proxy returned an invalid media range");
    }
    this.size = size;
    this.position = offset;
    this.responseEnd = end;
    this.reader = response[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    return size;
  }

  async read(offset: number, length: number): Promise<number | Buffer> {
    this.abort.signal.throwIfAborted();
    if (!this.remote) {
      this.file ??= open(this.url, constants.O_RDONLY | constants.O_NONBLOCK);
      const file = await this.file;
      if (this.size === undefined) {
        try {
          const stat = await file.stat();
          if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error("Invalid local video");
          const header = Buffer.alloc(HEADER_BYTES);
          const { bytesRead } = await file.read(header, 0, header.length, 0);
          assertVideoHeader(header.subarray(0, bytesRead), this.url);
          this.size = stat.size;
        } catch (error) {
          this.file = undefined;
          await file.close().catch(() => {});
          throw error;
        }
      }
      if (!length) return this.size;
      const buffer = Buffer.allocUnsafe(Math.min(length, Math.max(0, this.size - offset)));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      return buffer.subarray(0, bytesRead);
    }

    if (!length) return this.size ?? this.openRemote(0);
    if (this.size !== undefined && offset >= this.size) return Buffer.alloc(0);
    const reused = Boolean(this.reader) && offset === this.position && offset < this.responseEnd;
    if (!reused) await this.openRemote(offset);
    if (!this.tail.length) {
      let next: IteratorResult<Buffer>;
      try {
        next = await this.reader!.next();
      } catch (error) {
        if (!reused || this.abort.signal.aborted) throw error;
        await this.openRemote(offset);
        next = await this.reader!.next();
      }
      if (next.done && reused && !this.abort.signal.aborted) {
        await this.openRemote(offset);
        next = await this.reader!.next();
      }
      if (next.done || next.value.length > this.responseEnd - offset) {
        throw new Error("Playback proxy returned an incomplete or oversized media range");
      }
      this.tail = next.value;
    }
    const data = this.tail.subarray(0, length);
    this.tail = this.tail.subarray(data.length);
    this.position += data.length;
    return data;
  }
}

/** Only the currently selected source is available through this connected pipe. */
export class WindowsMediaBroker {
  private selected?: { id: number; source: MediaSource };
  private nextId = 0;
  private buffer: Buffer = Buffer.alloc(0);
  private busy = false;
  private closed = false;
  private handshaken = false;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private readonly startupTimer: NodeJS.Timeout;
  readonly ready = new Promise<void>((resolve, reject) => {
    this.resolveReady = resolve;
    this.rejectReady = reject;
  });

  constructor(private readonly pipe: Duplex, onDisconnect: () => void) {
    this.startupTimer = setTimeout(() => this.close(), 10_000);
    this.startupTimer.unref();
    void this.ready.catch(() => {});
    pipe.on("data", (chunk: Buffer) => { void this.receive(chunk); });
    pipe.on("error", () => this.close());
    pipe.once("close", () => { this.close(); onDisconnect(); });
  }

  validate(url: string): void {
    const remote = /^http:\/\//i.test(url);
    if (remote) {
      const parsed = new URL(url);
      if (parsed.hostname !== "127.0.0.1" || !parsed.port || parsed.username || parsed.password ||
          !/^\/stream\/[A-Za-z0-9_-]+\/.+/.test(parsed.pathname)) {
        throw new Error("Windows remote playback requires a Lumex stream");
      }
    }
    if (!remote && !/^[a-z]:[\\/]/i.test(url)) throw new Error("Windows playback requires a local file or a Lumex stream");
  }

  select(url: string): string {
    this.validate(url);
    const remote = /^http:\/\//i.test(url);
    const id = ++this.nextId;
    if (this.closed || id > 0xffffffff) throw new Error("The Windows media broker is unavailable");
    this.releaseSource();
    this.selected = { id, source: new MediaSource(remote ? url : path.resolve(url), remote) };
    return `lumex://${id}`;
  }

  releaseSource(): void {
    this.selected?.source.close();
    this.selected = undefined;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.startupTimer);
    this.rejectReady(new Error("The sandboxed mpv media connection did not start or disconnected"));
    this.releaseSource();
    this.pipe.destroy();
  }

  private async receive(chunk: Buffer): Promise<void> {
    if (this.closed) return;
    if (this.busy || this.buffer.length + chunk.length > requestBytes) { this.close(); return; }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length < requestBytes) return;
    const id = this.buffer.readUInt32LE(0);
    const length = this.buffer.readUInt32LE(4);
    const offset = this.buffer.readBigUInt64LE(8);
    this.buffer = Buffer.alloc(0);
    this.busy = true;
    const selected = this.selected;
    let result: number | Buffer = -1;
    try {
      if (!this.handshaken) {
        if (id || length || offset) { this.close(); return; }
        this.handshaken = true;
        result = 0;
      } else if (id === selected?.id && length <= maxRead && offset <= maxOffset && (length || !offset)) {
        result = await selected.source.read(Number(offset), length);
        if (selected !== this.selected) result = -1;
      }
    } catch { /* Invalid, cancelled, and failed reads return a media error. */ }
    if (this.closed) return;
    const body = typeof result === "number" ? null : result;
    const header = Buffer.alloc(8);
    header.writeBigInt64LE(BigInt(typeof result === "number" ? result : result.length));
    this.busy = false;
    try {
      this.pipe.write(body?.length ? Buffer.concat([header, body]) : header);
      if (id === 0 && result === 0) {
        clearTimeout(this.startupTimer);
        this.resolveReady();
      }
    } catch { this.close(); }
  }
}
