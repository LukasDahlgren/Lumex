import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { matroskaCuesOffset } from "./matroska";
import { tracePlayback } from "./playback-trace";

// mpv opens a movie as three cloud range requests in a row: the start of the file, the Matroska
// Cues (seek index) near the end, then back near the start. Each costs about a second on Drive.
// The proxy keeps the first bytes in memory with the upstream stream that continues them, and
// requests the Cues as soon as the SeekHead names them, so the player's reads overlap. Memory only.
export const HEAD_CACHE_BYTES = 4 * 1024 * 1024;
const PARKED_STREAM_MS = 15_000;
/** How far ahead of a held stream a request may start and still reuse it. */
const MAX_SKIP_BYTES = 1024 * 1024;
/** Stop looking for a SeekHead after this many head bytes. */
const SEEKHEAD_SCAN_BYTES = 256 * 1024;
const FORWARDED_HEADERS = ["content-type", "last-modified", "etag", "accept-ranges", "cache-control", "content-disposition"];

export type OpenUpstreamRange = (start: number, end?: number) => Promise<IncomingMessage>;

/** A paused upstream range response, held until a player request reaches its offset. */
interface HeldStream {
  position: number;
  leftover: Buffer;
  response: Promise<IncomingMessage | null>;
  timer?: NodeJS.Timeout;
}

/** Returns the total size when the response is the requested 206 range, otherwise undefined. */
function validRange(response: IncomingMessage, start: number, size: number | undefined): number | undefined {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers["content-range"] ?? ""));
  if (response.statusCode !== 206 || !match) return undefined;
  const total = Number(match[3]);
  const encoding = response.headers["content-encoding"];
  if (Number(match[1]) !== start || !Number.isSafeInteger(total) || Number(match[2]) >= total ||
      (size !== undefined && total !== size) || (encoding && encoding !== "identity")) return undefined;
  return total;
}

function destroyHeld(held: HeldStream | undefined): void {
  if (!held) return;
  clearTimeout(held.timer);
  void held.response.then((response) => response?.destroy(), () => {});
}

/** Forwards an upstream body to the player, dropping `skip` bytes first. */
function forward(response: IncomingMessage, res: ServerResponse, leftover: Buffer, skip: number): void {
  const write = (chunk: Buffer) => {
    if (skip) {
      if (chunk.length <= skip) { skip -= chunk.length; return; }
      chunk = chunk.subarray(skip);
      skip = 0;
    }
    if (!res.write(chunk)) {
      response.pause();
      res.once("drain", () => response.resume());
    }
  };
  res.once("close", () => { if (!res.writableFinished) response.destroy(); });
  response.once("aborted", () => res.destroy());
  response.once("error", () => res.destroy());
  response.once("end", () => res.end());
  if (leftover.length) write(leftover);
  response.on("data", write);
  response.resume();
}

/** In-memory start of one playback target, plus held range streams near where the player reads next. */
export class PlaybackRangeCache {
  private size?: number;
  private headers: OutgoingHttpHeaders = {};
  private head?: Buffer;
  private headLength = 0;
  private fill?: { response?: IncomingMessage; ready: Promise<boolean> };
  private continuation?: HeldStream;
  private cues?: HeldStream;
  private cuesChecked = false;
  private disposed = false;
  private readonly waiters = new Set<() => void>();
  private readonly matroska: boolean;

  constructor(private readonly open: OpenUpstreamRange, filename: string) {
    this.matroska = /\.(mkv|webm)$/i.test(filename);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fill?.response?.destroy();
    this.fill = undefined;
    destroyHeld(this.continuation);
    destroyHeld(this.cues);
    this.continuation = this.cues = undefined;
    this.head = undefined;
    this.headLength = 0;
    this.notify();
  }

  private get headComplete(): boolean {
    return this.head !== undefined && this.headLength === this.head.length;
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  /** Resolves once the head holds byte `position`, or nothing more is arriving. */
  private waitForHead(position: number): Promise<void> {
    if (this.headLength > position || !this.fill || this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        if (this.headLength > position || !this.fill || this.disposed) {
          this.waiters.delete(wake);
          resolve();
        }
      };
      this.waiters.add(wake);
    });
  }

  private hold(position: number, kind: string): HeldStream {
    const held: HeldStream = {
      position,
      leftover: Buffer.alloc(0),
      response: this.open(position).then((response) => {
        response.on("error", () => {});
        if (validRange(response, position, this.size) === undefined) {
          response.destroy();
          return null;
        }
        return response;
      }, () => null),
    };
    held.timer = setTimeout(() => {
      if (this.continuation === held) this.continuation = undefined;
      if (this.cues === held) this.cues = undefined;
      destroyHeld(held);
    }, PARKED_STREAM_MS);
    held.timer.unref();
    tracePlayback(`stream cache: requesting ${kind} at byte ${position} ahead of the player`);
    return held;
  }

  /** Starts (or resumes) filling the head from upstream. Resolves false when that fails. */
  private startFill(): Promise<boolean> {
    if (this.fill) return this.fill.ready;
    if (this.headComplete) return Promise.resolve(true);
    const start = this.headLength;
    const fill: { response?: IncomingMessage; ready: Promise<boolean> } = { ready: Promise.resolve(false) };
    this.fill = fill;
    const finish = () => {
      if (this.fill !== fill) return;
      this.fill = undefined;
      this.notify();
    };
    fill.ready = this.open(start).then((response) => {
      response.on("error", () => {});
      const size = validRange(response, start, this.size);
      if (this.disposed || this.fill !== fill || size === undefined) {
        response.destroy();
        finish();
        return false;
      }
      fill.response = response;
      this.size = size;
      if (!start) {
        this.headers = {};
        for (const name of FORWARDED_HEADERS) {
          const value = response.headers[name];
          if (value !== undefined) this.headers[name] = value;
        }
      }
      this.head ??= Buffer.allocUnsafe(Math.min(HEAD_CACHE_BYTES, size));
      const head = this.head;
      const onData = (chunk: Buffer) => {
        if (this.fill !== fill) return;
        const copied = chunk.copy(head, this.headLength, 0, Math.min(chunk.length, head.length - this.headLength));
        this.headLength += copied;
        this.findCues();
        if (this.headLength < head.length) { this.notify(); return; }
        // The head is full: hold the rest of this stream for the player's next read past it.
        response.off("data", onData);
        response.pause();
        if (this.headLength < size) {
          destroyHeld(this.continuation);
          this.continuation = {
            position: this.headLength,
            leftover: chunk.subarray(copied),
            response: Promise.resolve(response),
          };
          const held = this.continuation;
          held.timer = setTimeout(() => {
            if (this.continuation === held) this.continuation = undefined;
            destroyHeld(held);
          }, PARKED_STREAM_MS);
          held.timer.unref();
        } else {
          response.destroy();
        }
        fill.response = undefined;
        finish();
      };
      response.on("data", onData);
      response.once("end", finish);
      response.once("close", finish);
      return true;
    }, () => {
      finish();
      return false;
    });
    return fill.ready;
  }

  /** Requests a Matroska file's Cues as soon as the SeekHead in the head names them. */
  private findCues(): void {
    if (this.cuesChecked || !this.matroska || this.size === undefined || !this.head) return;
    const offset = matroskaCuesOffset(this.head.subarray(0, this.headLength));
    if (offset === undefined) {
      if (this.headLength >= Math.min(SEEKHEAD_SCAN_BYTES, this.head.length)) this.cuesChecked = true;
      return;
    }
    this.cuesChecked = true;
    if (offset < this.head.length || offset >= this.size) return;
    destroyHeld(this.cues);
    this.cues = this.hold(offset, "Matroska index");
  }

  private takeHeld(position: number, which: "continuation" | "cues"): HeldStream | undefined {
    const held = this[which];
    if (!held || position < held.position || position > held.position + MAX_SKIP_BYTES) return undefined;
    this[which] = undefined;
    clearTimeout(held.timer);
    return held;
  }

  private writeHeaders(res: ServerResponse, start: number, end: number): void {
    res.writeHead(206, {
      ...this.headers,
      "accept-ranges": "bytes",
      "content-range": `bytes ${start}-${end}/${this.size}`,
      "content-length": String(end - start + 1),
    });
  }

  /** Sends `start`..`end` (inclusive) from upstream, reusing a held stream when one is there. */
  private async sendRemainder(res: ServerResponse, start: number, end: number, openEnded: boolean): Promise<void> {
    const held = openEnded ? this.takeHeld(start, "continuation") ?? this.takeHeld(start, "cues") : undefined;
    if (held) {
      const response = await held.response;
      if (response && !res.destroyed) {
        const skip = start - held.position;
        tracePlayback(`stream cache: reused the held range at byte ${held.position} for bytes=${start}-`);
        forward(response, res, held.leftover, skip);
        return;
      }
      response?.destroy();
    }
    const response = await this.open(start, openEnded ? undefined : end).catch(() => null);
    if (!response || res.destroyed || validRange(response, start, this.size) === undefined) {
      response?.destroy();
      res.destroy();
      return;
    }
    forward(response, res, Buffer.alloc(0), 0);
  }

  /**
   * Serves a single `bytes=start-[end]` GET. Returns false, before sending anything, when the
   * request should go straight to the backend instead.
   */
  async serve(res: ServerResponse, start: number, requestedEnd?: number): Promise<boolean> {
    if (this.disposed) return false;
    const openEnded = requestedEnd === undefined;

    // Only a range inside the head that is cached, arriving, or starting it uses the head.
    const inHead = start < HEAD_CACHE_BYTES &&
      (start < this.headLength || start === 0 || (this.fill !== undefined && start <= this.headLength + MAX_SKIP_BYTES));
    if (inHead) {
      if (start === 0 && openEnded && this.headComplete && !this.cues) {
        // The player opening a cached head: request the Cues straight away.
        this.cuesChecked = false;
        this.findCues();
      }
      if (!this.headComplete && !(await this.startFill())) return false;
      if (this.disposed || this.size === undefined || !this.head || start >= this.size) return false;
      const size = this.size;
      const end = Math.min(requestedEnd ?? size - 1, size - 1);
      if (end < start) return false;
      // Open the stream after the head now, so it is ready when the player reads past it.
      if (openEnded && this.headComplete && this.head.length < size && !this.continuation && !this.fill) {
        this.continuation = this.hold(this.head.length, "the range after the cached start");
      }
      this.writeHeaders(res, start, end);
      tracePlayback(`stream cache: serving bytes=${start}-${openEnded ? "" : end} from memory`);
      let position = start;
      const stop = Math.min(end + 1, this.head.length);
      while (position < stop) {
        await this.waitForHead(position);
        if (this.disposed || res.destroyed) { res.destroy(); return true; }
        if (this.headLength <= position) break; // The fill stopped early; continue from upstream.
        const next = Math.min(this.headLength, stop);
        const head = this.head;
        if (!head) { res.destroy(); return true; }
        const flushed = res.write(head.subarray(position, next));
        position = next;
        if (!flushed && position <= end) {
          await new Promise<void>((resolve) => {
            const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
            res.once("drain", done);
            res.once("close", done);
          });
        }
      }
      if (res.destroyed) return true;
      if (position > end) { res.end(); return true; }
      await this.sendRemainder(res, position, end, openEnded);
      return true;
    }

    // The Cues request, or a return to the stream held after the head.
    if (openEnded && this.size !== undefined && start < this.size) {
      const held = this.takeHeld(start, "cues") ?? this.takeHeld(start, "continuation");
      if (!held) return false;
      const response = await held.response;
      if (!response || this.disposed || res.destroyed) {
        response?.destroy();
        return false;
      }
      this.writeHeaders(res, start, this.size - 1);
      tracePlayback(`stream cache: reused the held range at byte ${held.position} for bytes=${start}-`);
      forward(response, res, held.leftover, start - held.position);
      return true;
    }
    return false;
  }
}
