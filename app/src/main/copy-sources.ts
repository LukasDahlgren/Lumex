// Where a smaller copy reads its movie while the movie is still being added, so it does not have to be
// downloaded again from the cloud: the user's own file, or an encrypted temporary file.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { reserveRemuxSpace } from "./remux-resources";

const MiB = 1024 ** 2;
const READ_BYTES = MiB;
/** Lets the copy probe and start encoding without waiting for the download. */
const HEAD_START_BYTES = 64 * MiB;
const SPACE_CHECK_BYTES = 64 * MiB;
/** Disk space the temporary file never takes. */
const SPARE_BYTES = 10 * 1024 * MiB;
/** These can keep their index at the end, which needs a real file instead of a stream. */
const NEEDS_SEEKING = /\.(?:mp4|m4v|mov)$/i;

type Bytes = ReadableStream<Uint8Array>;
type CopyInput =
  | { filename: string; localPath: string }
  | { filename: string; body: Bytes; contentLength: number; reopen: (signal: AbortSignal) => Promise<Bytes> };

export interface CopySource {
  /** The movie from its start. */
  input(signal: AbortSignal): Promise<CopyInput>;
  /** False once the data is gone or changed: read the movie from the cloud instead. */
  usable(): boolean;
  /** Set while a reader has caught up with the download. */
  waiting(): Promise<void> | undefined;
  /** Removes temporary data. Safe to repeat, and finishes its deletion before returning. */
  release(): void;
}

export function localFileSource(localPath: string, filename: string, bytes: number, unchanged: () => boolean): CopySource {
  const open = async (signal: AbortSignal): Promise<Bytes> => {
    const stream = fs.createReadStream(localPath, { signal, highWaterMark: READ_BYTES });
    return Readable.toWeb(stream, {
      strategy: { highWaterMark: READ_BYTES, size: (chunk: Uint8Array) => chunk.byteLength },
    }) as unknown as Bytes;
  };
  return {
    input: async (signal) => NEEDS_SEEKING.test(filename) ? { filename, localPath }
      : { filename, body: await open(signal), contentLength: bytes, reopen: open },
    usable: unchanged,
    waiting: () => undefined,
    release() {},
  };
}

/**
 * A movie saved while it passes through to the upload. It is encrypted with a key that exists only in
 * memory, so a file left behind by a crash is unreadable. Problems with it never fail the upload.
 */
export class TempFileSource implements CopySource {
  private readonly key = crypto.randomBytes(32);
  private readonly iv = crypto.randomBytes(16);
  private readonly cipher = crypto.createCipheriv("aes-256-ctr", this.key, this.iv);
  private written = 0;
  private checkedAt = 0;
  private released = false;
  private growth: { promise: Promise<void>; resolve: () => void } | undefined;

  private constructor(
    private readonly file: string,
    private readonly handle: fs.promises.FileHandle,
    private readonly filename: string,
    private readonly bytes: number,
    private readonly space: Awaited<ReturnType<typeof reserveRemuxSpace>>,
    private readonly onProblem: (error: unknown) => void,
  ) {}

  /** Throws when the drive has too little room for the whole movie. */
  static async open(dir: string, filename: string, bytes: number, onProblem: (error: unknown) => void): Promise<TempFileSource> {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${crypto.randomUUID()}.tmp`);
    const handle = await fs.promises.open(file, "wx+", 0o600);
    try {
      const space = await reserveRemuxSpace(dir, (await handle.stat()).dev, bytes + SPARE_BYTES);
      return new TempFileSource(file, handle, filename, bytes, space, onProblem);
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.promises.rm(file, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** Passes the download through unchanged, saving it on the way. */
  tee(body: Bytes): Bytes {
    const reader = body.getReader();
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.checkComplete();
            controller.close();
            return;
          }
          await this.append(value);
          controller.enqueue(value);
        } catch (error) {
          this.fail(error);
          controller.error(error);
        }
      },
      cancel: (reason) => {
        this.checkComplete();
        return reader.cancel(reason);
      },
    }, { highWaterMark: 0 });
  }

  async input(signal: AbortSignal): Promise<CopyInput> {
    const open = async (readSignal: AbortSignal) => this.read(readSignal);
    await this.waitFor(Math.min(HEAD_START_BYTES, this.bytes), signal);
    return { filename: this.filename, body: await open(signal), contentLength: this.bytes, reopen: open };
  }

  usable(): boolean { return !this.released; }
  waiting(): Promise<void> | undefined { return this.growth?.promise; }

  fail(error: unknown): void {
    if (this.released) return;
    this.release();
    this.onProblem(error);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.space.release();
    // Unlinked first, because closing is asynchronous and the app may be exiting.
    try { fs.rmSync(this.file, { force: true }); } catch { /* The next launch removes it. */ }
    void this.handle.close().catch(() => {}).then(() => fs.promises.rm(this.file, { force: true })).catch(() => {});
    this.wake();
  }

  private checkComplete(): void {
    if (this.written < this.bytes) this.fail(new Error("The download stopped before the temporary file was complete."));
  }

  private async append(chunk: Uint8Array): Promise<void> {
    if (this.released) return;
    try {
      if (this.written + chunk.byteLength > this.bytes) throw new Error("The download was larger than expected.");
      const data = this.cipher.update(chunk);
      for (let offset = 0; offset < data.length;) {
        offset += (await this.handle.write(data, offset, data.length - offset, this.written + offset)).bytesWritten;
      }
      this.written += data.length;
      if (this.written === this.bytes) this.space.release();
      else if (this.written - this.checkedAt >= SPACE_CHECK_BYTES) {
        this.checkedAt = this.written;
        await this.space.check(BigInt(this.written));
      }
      this.wake();
    } catch (error) {
      this.fail(error);
    }
  }

  private wake(): void {
    this.growth?.resolve();
    this.growth = undefined;
  }

  private async waitFor(position: number, signal: AbortSignal): Promise<void> {
    const onAbort = () => this.wake();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        if (this.released) throw new Error("The temporary copy of this movie is gone.");
        if (this.written >= position) return;
        if (!this.growth) {
          let resolve!: () => void;
          this.growth = { promise: new Promise<void>((done) => { resolve = done; }), resolve };
        }
        await this.growth.promise;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private read(signal: AbortSignal): Bytes {
    const decipher = crypto.createDecipheriv("aes-256-ctr", this.key, this.iv);
    const cancelled = new AbortController();
    const readSignal = AbortSignal.any([signal, cancelled.signal]);
    let position = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          if (position === this.bytes) { controller.close(); return; }
          await this.waitFor(position + 1, readSignal);
          const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, this.written - position));
          const { bytesRead } = await this.handle.read(buffer, 0, buffer.length, position);
          if (!bytesRead) throw new Error("The temporary copy of this movie ended early.");
          position += bytesRead;
          controller.enqueue(decipher.update(buffer.subarray(0, bytesRead)));
        } catch (error) {
          if (!cancelled.signal.aborted) controller.error(error);
        }
      },
      cancel: () => cancelled.abort(),
    }, { highWaterMark: 0 });
  }
}

/** Removes temporary movies that a crash left behind. */
export function clearTempSources(dir: string): void {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!/^[0-9a-f-]{36}\.tmp$/.test(name)) continue;
    try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* Tried again on the next launch. */ }
  }
}
