import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { request, type IncomingMessage, type RequestOptions } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { assertVideoHeader, HEADER_BYTES } from "./media-safety";
import { isPlaybackTraceEnabled, tracePlayback } from "./playback-trace";
import { matroskaCuesOffset } from "./matroska";
import { getLiveStreamPort, isPermittedPlaybackStreamUrl } from "./rclone";
import { getRemoteStreamPort, isPermittedRemoteStreamUrl } from "./remote-host";

export { matroskaCuesOffset };

export type WindowsStreamKind = "movie" | "subtitle";

export interface WindowsStreamAuthorization {
  /** Returns the currently listening Lumex loopback proxy port (> 0), or 0 when inactive. */
  getProxyPort: () => number;
  /** Optional extra authorized loopback ports (for example, the Remote Host proxy). */
  getAdditionalProxyPorts?: () => number[];
  /** Returns true only if `url` targets an actively permitted Lumex stream for `kind`. */
  isPermittedStream: (url: string, kind: WindowsStreamKind) => boolean;
}

const defaultWindowsStreamAuthorization: WindowsStreamAuthorization = {
  getProxyPort: getLiveStreamPort,
  getAdditionalProxyPorts: () => {
    const remotePort = getRemoteStreamPort();
    return remotePort > 0 ? [remotePort] : [];
  },
  isPermittedStream: (url, kind) => isPermittedPlaybackStreamUrl(url, kind) || isPermittedRemoteStreamUrl(url, kind),
};

interface AuthorizedRemoteTarget {
  port: number;
  path: string;
  filename: string;
}

const requestBytes = 16;
const maxRead = 256 * 1024;
const maxOffset = BigInt(Number.MAX_SAFE_INTEGER);

function openRange(
  authorize: () => AuthorizedRemoteTarget,
  offset: number,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let target: AuthorizedRemoteTarget;
    try {
      target = authorize();
    } catch (error) {
      reject(error);
      return;
    }
    // The target is re-verified against live Lumex proxy state on every HTTP request.
    // The sandboxed player supplies only offsets.
    const options: RequestOptions & { highWaterMark: number } = {
      hostname: "127.0.0.1",
      port: target.port,
      path: target.path,
      method: "GET",
      headers: { Range: `bytes=${offset}-`, "Accept-Encoding": "identity" },
      // Each player read returns at most the response's buffered chunk. Node's default 16 KiB
      // buffer caps that near 64 KiB (one socket read), so steady 4K playback made well over 100
      // pipe round trips a second. Buffering up to one full player read cuts that about 4x.
      highWaterMark: maxRead,
      signal,
    };
    const req = request(options, (res) => {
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

  constructor(
    private readonly url: string,
    private readonly remote: boolean,
    private readonly filename: string,
    private readonly authorizeRemote?: () => AuthorizedRemoteTarget,
  ) {}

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
    if (!this.authorizeRemote) throw new Error("Windows remote playback requires a Lumex stream");
    const opened = performance.now();
    const response = await openRange(this.authorizeRemote, offset, this.abort.signal);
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

/** Subtitle files are small text files: read once into memory, never written to disk. */
export const MAX_SUBTITLE_SOURCE_BYTES = 8 * 1024 * 1024;

/** A sidecar subtitle served from memory. It skips the video header check: mpv parses it as text. */
class SubtitleSource {
  private readonly abort = new AbortController();
  private readonly data: Promise<Buffer>;

  constructor(authorize: () => AuthorizedRemoteTarget, deadlineMs: number) {
    this.data = this.fetch(authorize, AbortSignal.any([this.abort.signal, AbortSignal.timeout(deadlineMs)]));
    // A failed fetch reaches mpv as a read error; it must not be an unhandled rejection.
    this.data.catch(() => {});
  }

  // mpv holds the shared pipe while it waits for a read, so a stalled download must end on a deadline.
  private async fetch(authorize: () => AuthorizedRemoteTarget, signal: AbortSignal): Promise<Buffer> {
    const response = await openRange(authorize, 0, signal);
    try {
      const status = response.statusCode ?? 0;
      if (status !== 200 && status !== 206) throw new Error(`Subtitle request failed (HTTP ${status})`);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > MAX_SUBTITLE_SOURCE_BYTES) throw new Error("Subtitle file is too large");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    } finally {
      response.destroy();
    }
  }

  close(): void { this.abort.abort(); }

  async read(offset: number, length: number): Promise<number | Buffer> {
    const data = await this.data;
    if (!length) return data.length;
    return data.subarray(Math.min(offset, data.length), Math.min(offset + length, data.length));
  }
}

/** Only the currently selected source, and the subtitles added for it, are available through this connected pipe. */
export class WindowsMediaBroker {
  private selected?: { id: number; source: MediaSource };
  private readonly subtitles = new Map<number, SubtitleSource>();
  private readonly subtitleIds = new Map<string, number>();
  /** How long a sidecar subtitle may take to download before mpv gets a read error. */
  subtitleDeadlineMs = 10_000;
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

  constructor(
    private readonly pipe: Duplex,
    onDisconnect: () => void,
    private readonly streamAuth: WindowsStreamAuthorization = defaultWindowsStreamAuthorization,
  ) {
    this.startupTimer = setTimeout(() => this.close(), 10_000);
    this.startupTimer.unref();
    void this.ready.catch(() => {});
    pipe.on("data", (chunk: Buffer) => { void this.receive(chunk); });
    pipe.on("error", () => this.close());
    pipe.once("close", () => { this.close(); onDisconnect(); });
  }

  private authorizeRemoteUrl(
    url: string,
    kind: WindowsStreamKind,
    errorMessage: string,
  ): AuthorizedRemoteTarget {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(errorMessage);
    }
    const allowedPorts = [
      this.streamAuth.getProxyPort(),
      ...(this.streamAuth.getAdditionalProxyPorts?.() ?? []),
    ].filter((port) => Number.isSafeInteger(port) && port >= 1 && port <= 65535);
    const parsedPort = parsed.port ? Number(parsed.port) : 0;
    if (
      !allowedPorts.includes(parsedPort) ||
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(errorMessage);
    }
    const livePort = parsedPort;
    const match = /^\/stream\/([A-Za-z0-9_-]+)\/([^/]+)$/.exec(parsed.pathname);
    if (!match) throw new Error(errorMessage);
    if (!this.streamAuth.isPermittedStream(url, kind)) {
      throw new Error(errorMessage);
    }
    let filename: string;
    try {
      filename = decodeURIComponent(match[2]);
    } catch {
      throw new Error(errorMessage);
    }
    if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("\0")) {
      throw new Error(errorMessage);
    }
    return { port: livePort, path: parsed.pathname, filename };
  }

  validate(url: string): void {
    const remote = /^https?:\/\//i.test(url);
    if (remote) {
      this.authorizeRemoteUrl(url, "movie", "Windows remote playback requires a Lumex stream");
      return;
    }
    if (!/^[a-z]:[\\/]/i.test(url)) throw new Error("Windows playback requires a local file or a Lumex stream");
  }

  select(url: string): string {
    const remote = /^https?:\/\//i.test(url);
    const authorized = remote
      ? this.authorizeRemoteUrl(url, "movie", "Windows remote playback requires a Lumex stream")
      : undefined;
    if (!remote) this.validate(url);
    const id = ++this.nextId;
    if (this.closed || id > 0xffffffff) throw new Error("The Windows media broker is unavailable");
    this.releaseSource();
    this.rejectionReported = false;
    const filename = authorized ? authorized.filename : path.resolve(url);
    const authorizeRemote = remote
      ? () => this.authorizeRemoteUrl(url, "movie", "Windows remote playback requires a Lumex stream")
      : undefined;
    this.selected = {
      id,
      source: new MediaSource(remote ? url : path.resolve(url), remote, filename, authorizeRemote),
    };
    return `lumex://${id}`;
  }

  /**
   * Makes a sidecar subtitle of the selected movie readable by mpv, until the movie is released.
   * The fetch starts now, so the file is usually in memory by the time mpv opens it. Adding the
   * same URL again returns the same source.
   */
  addSubtitle(url: string): string {
    this.authorizeRemoteUrl(url, "subtitle", "Windows subtitles require a Lumex stream");
    if (!this.selected) throw new Error("No movie is selected");
    const existing = this.subtitleIds.get(url);
    if (existing !== undefined) return `lumex://${existing}`;
    const id = ++this.nextId;
    if (this.closed || id > 0xffffffff) throw new Error("The Windows media broker is unavailable");
    const authorize = () => this.authorizeRemoteUrl(url, "subtitle", "Windows subtitles require a Lumex stream");
    this.subtitles.set(id, new SubtitleSource(authorize, this.subtitleDeadlineMs));
    this.subtitleIds.set(url, id);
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
    for (const subtitle of this.subtitles.values()) subtitle.close();
    this.subtitles.clear();
    this.subtitleIds.clear();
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
      } else if (this.subtitles.has(id) && length <= maxRead && offset <= maxOffset && (length || !offset)) {
        const subtitle = this.subtitles.get(id)!;
        result = await subtitle.read(Number(offset), length);
        if (this.subtitles.get(id) !== subtitle) result = -1;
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
