// Loopback stream reads and cached video header checks for Web Sharing media.
import fs from "node:fs";
import http from "node:http";
import type { Readable } from "node:stream";
import { diagnosticLog } from "./diagnostic-log";
import { assertVideoHeader, HEADER_BYTES } from "./media-safety";
import { openPlaybackRangeStream } from "./rclone";
import { type SharedEntry } from "./web-share-host";

const HEADER_CHECK_TIMEOUT_MS = 15_000;

export function readLoopbackText(url: string, maxBytes: number, release: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      release();
      fn();
    };
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(() => reject(new Error(`Subtitle fetch returned ${res.statusCode}`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(() => reject(new Error("Subtitle exceeds size limit")));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => finish(() => resolve(Buffer.concat(chunks, total).toString("utf8"))));
      res.on("error", (err) => finish(() => reject(err)));
    });
    timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error("Subtitle fetch timed out")));
    }, HEADER_CHECK_TIMEOUT_MS);
    timer.unref?.();
    req.once("error", (err) => finish(() => reject(err)));
  });
}

export const verifiedHeaders = new Map<string, boolean>();
export const inFlightHeaderChecks = new Map<string, Promise<boolean>>();

function headerCacheKey(movieId: string, entry: SharedEntry): string {
  return `${movieId}|${entry.size}|${entry.localPath ?? entry.relPath}`;
}

/** Validate the first `HEADER_BYTES` of a local video file via `assertVideoHeader`. */
export async function verifyLocalVideoHeader(localPath: string, filename: string): Promise<boolean> {
  const fh = await fs.promises.open(localPath, "r");
  try {
    const buf = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEADER_BYTES, 0);
    try {
      assertVideoHeader(buf.subarray(0, bytesRead), filename);
      return true;
    } catch {
      return false;
    }
  } finally {
    await fh.close();
  }
}

/** Validate the first `HEADER_BYTES` from a stream reader via `assertVideoHeader`. */
export async function verifyStreamVideoHeader(
  readPrefix: () => Promise<Buffer>,
  filename: string,
): Promise<boolean> {
  const prefix = await readPrefix();
  try {
    assertVideoHeader(prefix, filename);
    return true;
  } catch {
    return false;
  }
}

export function readLoopbackPrefix(url: string, size: number, release: () => void): Promise<Buffer> {
  const limit = Math.min(HEADER_BYTES, size);
  const end = Math.max(0, limit - 1);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      release();
      fn();
    };
    const req = http.get(url, { headers: { Range: `bytes=0-${end}` } }, (res) => {
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        finish(() => reject(new Error(`Stream header check returned ${res.statusCode}`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        const need = limit - total;
        if (need <= 0) return;
        chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
        total += Math.min(chunk.length, need);
        if (total >= limit) {
          res.destroy();
          finish(() => resolve(Buffer.concat(chunks, total)));
        }
      });
      res.on("end", () => finish(() => resolve(Buffer.concat(chunks, total))));
      res.on("error", (err) => finish(() => reject(err)));
      res.on("close", () => {
        if (!settled) finish(() => resolve(Buffer.concat(chunks, total)));
      });
    });
    timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error("Stream header check timed out")));
    }, HEADER_CHECK_TIMEOUT_MS);
    timer.unref?.();
    req.once("error", (err) => finish(() => reject(err)));
  });
}

export async function ensureVerifiedHeader(
  movieId: string,
  entry: SharedEntry,
  check: () => Promise<boolean>,
): Promise<boolean> {
  const key = headerCacheKey(movieId, entry);
  const cached = verifiedHeaders.get(key);
  if (cached !== undefined) return cached;

  const existing = inFlightHeaderChecks.get(key);
  if (existing) return existing;

  const run = (async () => {
    const ok = await check();
    verifiedHeaders.set(key, ok);
    if (!ok) {
      diagnosticLog("app", `[WebShare] Blocked unsafe video header for ${entry.relPath}`);
    }
    return ok;
  })();
  inFlightHeaderChecks.set(key, run);
  try {
    return await run;
  } finally {
    inFlightHeaderChecks.delete(key);
  }
}

export function readLoopbackRange(url: string, start: number, end: number, size: number, release: () => void): Promise<Readable> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Range: `bytes=${start}-${end}` } }, (res) => {
      if (res.statusCode !== 206 && !(res.statusCode === 200 && start === 0 && end === size - 1)) {
        res.resume();
        release();
        reject(new Error(`Stream returned ${res.statusCode}`));
        return;
      }
      res.once("close", release);
      resolve(res);
    });
    req.once("error", (err) => {
      release();
      reject(err);
    });
  });
}

/** Read a UTF-8 sidecar subtitle directly from the in-process playback proxy (no loopback TCP hop). */
export async function readPlaybackText(relPath: string, maxBytes: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEADER_CHECK_TIMEOUT_MS);
  timer.unref?.();
  let stream: Readable | undefined;
  try {
    stream = await openPlaybackRangeStream(relPath, undefined, undefined, {
      signal: controller.signal,
      readOnlyCache: true,
    });
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const onAbort = () => {
        stream?.destroy();
        finish(() => reject(new Error("Subtitle fetch timed out")));
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      const chunks: Buffer[] = [];
      let total = 0;
      stream!.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          controller.signal.removeEventListener("abort", onAbort);
          stream!.destroy();
          finish(() => reject(new Error("Subtitle exceeds size limit")));
          return;
        }
        chunks.push(chunk);
      });
      stream!.once("end", () => {
        controller.signal.removeEventListener("abort", onAbort);
        finish(() => resolve(Buffer.concat(chunks, total).toString("utf8")));
      });
      stream!.once("error", (err) => {
        controller.signal.removeEventListener("abort", onAbort);
        finish(() => reject(err));
      });
      stream!.once("close", () => {
        controller.signal.removeEventListener("abort", onAbort);
        if (!settled) finish(() => reject(new Error("Subtitle stream closed early")));
      });
    });
  } catch (err) {
    stream?.destroy();
    if (controller.signal.aborted) throw new Error("Subtitle fetch timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Read up to `HEADER_BYTES` from a Drive movie directly in-process (no loopback TCP hop). */
export async function readPlaybackPrefix(relPath: string, size: number): Promise<Buffer> {
  const limit = Math.min(HEADER_BYTES, size);
  const end = Math.max(0, limit - 1);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEADER_CHECK_TIMEOUT_MS);
  timer.unref?.();
  let stream: Readable | undefined;
  try {
    stream = await openPlaybackRangeStream(relPath, 0, end, {
      size,
      allowFullResponse: true,
      signal: controller.signal,
      readOnlyCache: true,
    });
    return await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const onAbort = () => {
        stream?.destroy();
        finish(() => reject(new Error("Stream header check timed out")));
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      const chunks: Buffer[] = [];
      let total = 0;
      stream!.on("data", (chunk: Buffer) => {
        if (settled) return;
        const need = limit - total;
        if (need <= 0) return;
        chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
        total += Math.min(chunk.length, need);
        if (total >= limit) {
          controller.signal.removeEventListener("abort", onAbort);
          stream!.destroy();
          finish(() => resolve(Buffer.concat(chunks, total)));
        }
      });
      stream!.once("end", () => {
        controller.signal.removeEventListener("abort", onAbort);
        finish(() => resolve(Buffer.concat(chunks, total)));
      });
      stream!.once("error", (err) => {
        controller.signal.removeEventListener("abort", onAbort);
        finish(() => reject(err));
      });
      stream!.once("close", () => {
        controller.signal.removeEventListener("abort", onAbort);
        if (!settled) finish(() => resolve(Buffer.concat(chunks, total)));
      });
    });
  } catch (err) {
    stream?.destroy();
    if (controller.signal.aborted) throw new Error("Stream header check timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
