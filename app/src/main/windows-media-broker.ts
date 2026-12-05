import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { assertVideoHeader, HEADER_BYTES } from "./media-safety";
import { isPlaybackTraceEnabled, tracePlayback } from "./playback-trace";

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

/** A remote file's header failed validation; mpv must not receive any of its bytes. */
export class MediaRejectedError extends Error {}

// mpv reads a container's index elsewhere in the file and then returns near the start. Keeping the
// first bytes in memory, and the range stream that continues them, avoids a cloud round trip for each return.
const HEAD_CACHE_BYTES = 4 * 1024 * 1024;
const PARKED_STREAM_MS = 15_000;

/** Reads an EBML variable-length integer. IDs keep their length marker; sizes do not. */
function readVint(data: Buffer, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined {
  const first = data[offset];
  if (!first) return undefined;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) { mask >>= 1; length += 1; }
  if (offset + length > data.length) return undefined;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + data[offset + i];
    allOnes &&= data[offset + i] === 0xff;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

/**
 * Finds the absolute offset of a Matroska file's Cues (seek index) from the SeekHead in its
 * first bytes. mpv reads the Cues right after the header, so they can be requested in parallel.
 */
export function matroskaCuesOffset(head: Buffer): number | undefined {
  const element = (offset: number) => {
    const id = readVint(head, offset, true);
    const size = id && readVint(head, offset + id.length, false);
    if (!id || !size || (!size.unknown && !Number.isSafeInteger(size.value))) return undefined;
    return { id: id.value, data: offset + id.length + size.length, size: size.unknown ? undefined : size.value };
  };
  const ebml = element(0);
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size === undefined) return undefined;
  const segment = element(ebml.data + ebml.size);
  if (!segment || segment.id !== 0x18538067) return undefined;
  let offset = segment.data;
  for (let children = 0; children < 8 && offset < head.length; children += 1) {
    const child = element(offset);
    if (!child || child.size === undefined) return undefined;
    if (child.id === 0x1f43b675) return undefined; // The first Cluster: no SeekHead before the media.
    if (child.id === 0x114d9b74) {
      const end = Math.min(child.data + child.size, head.length);
      for (let seek = child.data; seek < end;) {
        const entry = element(seek);
        if (!entry || entry.size === undefined) return undefined;
        if (entry.id === 0x4dbb) {
          let target: number | undefined;
          let position: number | undefined;
          for (let field = entry.data; field < Math.min(entry.data + entry.size, end);) {
            const value = element(field);
            if (!value || value.size === undefined || value.size > 8 || value.data + value.size > head.length) return undefined;
            const bytes = head.subarray(value.data, value.data + value.size);
            const number = bytes.reduce((total, byte) => total * 256 + byte, 0);
            if (value.id === 0x53ab) target = number;
            if (value.id === 0x53ac) position = number;
            field = value.data + value.size;
          }
          if (target === 0x1c53bb6b && position !== undefined && Number.isSafeInteger(segment.data + position)) {
            return segment.data + position;
          }
        }
        seek = entry.data + entry.size;
      }
      return undefined;
    }
    offset = child.data + child.size;
  }
  return undefined;
}

interface RangeStream {
  response: IncomingMessage;
  reader: AsyncIterator<Buffer>;
  tail: Buffer;
  position: number;
  end: number;
}

class MediaSource {
  private readonly abort = new AbortController();
  private file?: Promise<FileHandle>;
  private current?: RangeStream;
  private parked?: { stream: RangeStream; timer: NodeJS.Timeout };
  private prefetch?: { offset: number; stream: Promise<RangeStream>; timer: NodeJS.Timeout };
  private head?: Buffer;
  private headLength = 0;
  private headerChecked = false;
  private rejected?: Error;
  private size?: number;
  /** Startup diagnostics: how mpv's reads map onto HTTP range requests. */
  readonly stats = { reads: 0, requestedBytes: 0, returnedBytes: 0, waitMs: 0, rangeOpens: 0, rangeOpenMs: 0 };

  constructor(private readonly url: string, private readonly remote: boolean, private readonly filename: string) {}

  close(): void {
    this.abort.abort();
    this.current?.response.destroy();
    this.current = undefined;
    this.dropParked();
    this.dropPrefetch();
    this.head = undefined;
    this.headLength = 0;
    void this.file?.then((file) => file.close()).catch(() => {});
  }

  private dropParked(): void {
    if (!this.parked) return;
    clearTimeout(this.parked.timer);
    this.parked.stream.response.destroy();
    this.parked = undefined;
  }

  private park(stream: RangeStream): void {
    this.dropParked();
    const timer = setTimeout(() => { if (this.parked?.stream === stream) this.dropParked(); }, PARKED_STREAM_MS);
    timer.unref();
    this.parked = { stream, timer };
  }

  private dropPrefetch(): void {
    if (!this.prefetch) return;
    clearTimeout(this.prefetch.timer);
    void this.prefetch.stream.then((stream) => stream.response.destroy(), () => {});
    this.prefetch = undefined;
  }

  /** Requests the Matroska Cues while mpv is still reading the header. */
  private startPrefetch(): void {
    if (!/\.(mkv|webm)$/i.test(this.filename) || !this.head || this.size === undefined) return;
    const offset = matroskaCuesOffset(this.head.subarray(0, this.headLength));
    if (offset === undefined || offset < this.headLength || offset >= this.size) return;
    const stream = this.openStream(offset, "prefetch ");
    void stream.catch(() => {});
    const timer = setTimeout(() => { if (this.prefetch?.stream === stream) this.dropPrefetch(); }, PARKED_STREAM_MS);
    timer.unref();
    this.prefetch = { offset, stream, timer };
  }

  private retireCurrent(nextOffset: number): void {
    const previous = this.current;
    this.current = undefined;
    if (!previous) return;
    // Park the stream that continues the cached head instead of discarding it.
    if (this.headLength && previous.position === this.headLength && previous.position !== nextOffset &&
        previous.position < previous.end) this.park(previous);
    else previous.response.destroy();
  }

  private async openRemote(offset: number): Promise<number> {
    this.retireCurrent(offset);
    this.current = await this.openStream(offset);
    return this.size!;
  }

  private async openStream(offset: number, kind = ""): Promise<RangeStream> {
    const opened = performance.now();
    const response = await openRange(this.url, offset, this.abort.signal);
    const openMs = performance.now() - opened;
    this.stats.rangeOpens += 1;
    this.stats.rangeOpenMs += openMs;
    if (isPlaybackTraceEnabled()) {
      const at = this.size ? ` (${(offset / this.size * 100).toFixed(1)}% of file)` : "";
      tracePlayback(`broker ${kind}range #${this.stats.rangeOpens} from byte ${offset}${at}: headers in ${Math.round(openMs)}ms after ${this.stats.reads} reads`);
    }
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
    return {
      response,
      reader: response[Symbol.asyncIterator]() as AsyncIterator<Buffer>,
      tail: Buffer.alloc(0),
      position: offset,
      end,
    };
  }

  async read(offset: number, length: number): Promise<number | Buffer> {
    const started = performance.now();
    const result = await this.readUntimed(offset, length);
    this.stats.reads += 1;
    this.stats.requestedBytes += length;
    if (typeof result !== "number") this.stats.returnedBytes += result.length;
    this.stats.waitMs += performance.now() - started;
    return result;
  }

  private async readUntimed(offset: number, length: number): Promise<number | Buffer> {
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

    if (this.rejected) throw this.rejected;
    if (!length) return this.size ?? this.openRemote(0);
    if (this.size !== undefined && offset >= this.size) return Buffer.alloc(0);
    if (!this.headerChecked) await this.checkHeader();
    if (offset < this.headLength) return this.head!.subarray(offset, Math.min(this.headLength, offset + length));
    return this.readStream(offset, length);
  }

  /** The same check as a local file, made on the bytes mpv is about to receive instead of a separate request. */
  private async checkHeader(): Promise<void> {
    while (this.headLength < HEADER_BYTES) {
      const data = await this.readStream(this.headLength, HEADER_BYTES - this.headLength);
      if (!data.length) break;
    }
    try {
      assertVideoHeader(this.head?.subarray(0, Math.min(this.headLength, HEADER_BYTES)) ?? Buffer.alloc(0), this.filename);
    } catch (error) {
      this.rejected = new MediaRejectedError(error instanceof Error ? error.message : String(error));
      this.close();
      throw this.rejected;
    }
    this.headerChecked = true;
    this.startPrefetch();
  }

  private async readStream(offset: number, length: number): Promise<Buffer> {
    if (this.size !== undefined && offset >= this.size) return Buffer.alloc(0);
    let reused = Boolean(this.current) && offset === this.current!.position && offset < this.current!.end;
    if (!reused && this.parked?.stream.position === offset) {
      const { stream, timer } = this.parked;
      clearTimeout(timer);
      this.parked = undefined;
      this.current?.response.destroy();
      this.current = stream;
      reused = true;
      tracePlayback(`broker resumed the parked range at byte ${offset} without a new request`);
    }
    if (!reused && this.prefetch?.offset === offset) {
      const { stream, timer } = this.prefetch;
      clearTimeout(timer);
      this.prefetch = undefined;
      try {
        const prefetched = await stream;
        this.retireCurrent(offset);
        this.current = prefetched;
        reused = true;
        tracePlayback(`broker used the prefetched Matroska index range at byte ${offset}`);
      } catch { /* Open the range normally below. */ }
    }
    if (!reused) await this.openRemote(offset);
    let stream = this.current!;
    if (!stream.tail.length) {
      let next: IteratorResult<Buffer>;
      try {
        next = await stream.reader.next();
      } catch (error) {
        if (!reused || this.abort.signal.aborted) throw error;
        await this.openRemote(offset);
        stream = this.current!;
        next = await stream.reader.next();
      }
      if (next.done && reused && !this.abort.signal.aborted) {
        await this.openRemote(offset);
        stream = this.current!;
        next = await stream.reader.next();
      }
      if (next.done || next.value.length > stream.end - offset) {
        throw new Error("Playback proxy returned an incomplete or oversized media range");
      }
      stream.tail = next.value;
    }
    const data = stream.tail.subarray(0, length);
    stream.tail = stream.tail.subarray(data.length);
    stream.position += data.length;
    if (offset === this.headLength && this.headLength < HEAD_CACHE_BYTES && data.length) {
      this.head ??= Buffer.allocUnsafe(Math.min(HEAD_CACHE_BYTES, this.size ?? HEAD_CACHE_BYTES));
      this.headLength += data.copy(this.head, this.headLength, 0, Math.min(data.length, this.head.length - this.headLength));
    }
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
  private rejectionReported = false;
  /** Called once when the selected remote file fails the video header check. */
  onSourceRejected?: (message: string) => void;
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
    this.rejectionReported = false;
    const filename = remote ? decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "") : path.resolve(url);
    this.selected = { id, source: new MediaSource(remote ? url : path.resolve(url), remote, filename) };
    return `lumex://${id}`;
  }

  traceStats(label: string): void {
    const source = this.selected?.source;
    if (!source || !isPlaybackTraceEnabled()) return;
    const { reads, requestedBytes, returnedBytes, waitMs, rangeOpens, rangeOpenMs } = source.stats;
    const avg = (bytes: number) => reads ? Math.round(bytes / reads / 1024) : 0;
    tracePlayback(`broker ${label}: ${reads} reads, ${(returnedBytes / 1048576).toFixed(1)} MiB ` +
      `(avg ${avg(returnedBytes)} KiB returned / ${avg(requestedBytes)} KiB requested), ` +
      `${Math.round(waitMs)}ms waiting on source, ${rangeOpens} range opens (${Math.round(rangeOpenMs)}ms)`);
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
    } catch (error) {
      // Invalid, cancelled, and failed reads return a media error.
      if (error instanceof MediaRejectedError && selected === this.selected && !this.rejectionReported) {
        this.rejectionReported = true;
        try { this.onSourceRejected?.(error.message); } catch { /* The media error still reaches mpv. */ }
      }
    }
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
