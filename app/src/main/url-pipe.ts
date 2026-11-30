import type { Writable } from "node:stream";
import type { SourceTransferStats } from "../shared/types";

export const DEFAULT_RAM_BUFFER_BYTES = 256 * 1024 * 1024; // 256 MiB read-ahead
const WRITE_BATCH_BYTES = 1024 * 1024; // Coalesce queued chunks up to 1 MiB per pipe write

export interface OpenedUrlStream {
  body: ReadableStream<Uint8Array>;
  contentLength: number;
  filename: string;
  finalUrl: string;
}

export function sanitizeFilename(raw: string): string {
  const cleaned = String(raw || "")
    .replace(/[\r\n\0]/g, "")
    .replace(/^.*[/\\]/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  return cleaned;
}

export function extractFilenameFromContentDisposition(header: string | null): string {
  if (!header) return "";
  // RFC 5987 extended parameter: filename*=UTF-8''encoded%20name.mkv
  const extMatch = /filename\*\s*=\s*(?:[^']*)'[^']*'([^;]+)/i.exec(header);
  if (extMatch && extMatch[1]) {
    try {
      const decoded = sanitizeFilename(decodeURIComponent(extMatch[1].trim().replace(/^"|"$/g, "")));
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  const candidate = plainMatch?.[1] || plainMatch?.[2] || "";
  return sanitizeFilename(candidate);
}

export function extractFilenameFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return "";
    const last = segs[segs.length - 1];
    try {
      return sanitizeFilename(decodeURIComponent(last));
    } catch {
      return sanitizeFilename(last);
    }
  } catch {
    return "";
  }
}

export function resolveStreamFilename(
  explicitFilename: string,
  contentDisposition: string | null,
  finalUrl: string,
): string {
  const explicit = sanitizeFilename(explicitFilename);
  if (explicit) return explicit;
  const fromHeader = extractFilenameFromContentDisposition(contentDisposition);
  if (fromHeader) return fromHeader;
  return extractFilenameFromUrl(finalUrl);
}

/**
 * Opens an HTTP(S) GET stream suitable for full-duplex RAM piping into `rclone rcat`.
 * Returns `null` when Content-Length or filename cannot be determined (caller falls back to `rclone copyurl`).
 */
export async function openUrlForRamPipe(
  url: string,
  explicitFilename: string,
  cookie: string,
  signal: AbortSignal,
): Promise<OpenedUrlStream | null> {
  const headers: Record<string, string> = {
    "Accept-Encoding": "identity",
    "User-Agent": "rclone/v1.76.0",
  };
  if (cookie) {
    headers.Cookie = cookie;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal,
    });
  } catch {
    return null;
  }

  if (!res.ok || !res.body) {
    try {
      await res.body?.cancel();
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }

  // If the server still sent a content-encoding, Content-Length won't match decompressed bytes.
  const contentEncoding = (res.headers.get("content-encoding") || "").trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    try {
      await res.body.cancel();
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }

  const rawLength = res.headers.get("content-length");
  const contentLength = rawLength && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : 0;
  const finalUrl = res.url || url;
  const filename = resolveStreamFilename(
    explicitFilename,
    res.headers.get("content-disposition"),
    finalUrl,
  );

  if (!Number.isSafeInteger(contentLength) || contentLength <= 0 || !filename) {
    try {
      await res.body.cancel();
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }

  return {
    body: res.body,
    contentLength,
    filename,
    finalUrl,
  };
}

/**
 * Pumps a ReadableStream into a Writable (e.g. `rclone rcat` stdin) through a bounded
 * in-memory ring buffer so network reads continue at full speed while the destination
 * blocks on chunk uploads.
 */
export async function pumpStreamWithRamBuffer(
  body: ReadableStream<Uint8Array>,
  writable: Writable,
  expectedBytes: number,
  options?: {
    maxBufferBytes?: number;
    signal?: AbortSignal;
    waitWhilePaused?: () => Promise<void> | undefined;
    onSample?: (stats: SourceTransferStats) => void;
  },
): Promise<{ bytesTransferred: number }> {
  const maxBufferBytes = Math.max(1024 * 1024, options?.maxBufferBytes ?? DEFAULT_RAM_BUFFER_BYTES);
  const signal = options?.signal;
  const reader = body.getReader();

  let chunks: Uint8Array[] = [];
  let head = 0;
  let bufferedBytes = 0;
  let bytesRead = 0;
  let producerDone = false;
  let aborted = false;
  let fatalError: Error | null = null;

  let waitingDrain = false;
  let spaceWaiter: (() => void) | null = null;
  let doneResolve: (() => void) | null = null;
  let doneReject: ((err: Error) => void) | null = null;

  const consumerFinished = new Promise<void>((resolve, reject) => {
    doneResolve = resolve;
    doneReject = reject;
  });
  // The destination can fail while the producer is waiting on the source.
  void consumerFinished.catch(() => {});

  const wakeProducer = () => {
    if (spaceWaiter) {
      const fn = spaceWaiter;
      spaceWaiter = null;
      fn();
    }
  };

  const fail = (err: Error) => {
    if (fatalError) return;
    fatalError = err;
    aborted = true;
    chunks = [];
    head = 0;
    bufferedBytes = 0;
    wakeProducer();
    void reader.cancel(err).catch(() => {
      // Ignore
    });
    doneReject?.(err);
  };

  const onWritableError = (err: Error) => {
    fail(err);
  };

  const onWritableClose = () => {
    if (!producerDone || head < chunks.length) {
      fail(new Error("Destination stream closed unexpectedly."));
    }
  };

  const onAbort = () => {
    fail(new Error("Transfer aborted."));
  };

  writable.on("error", onWritableError);
  writable.on("close", onWritableClose);
  signal?.addEventListener("abort", onAbort, { once: true });

  const takeNextWriteBuffer = (): Buffer | null => {
    if (head >= chunks.length) return null;
    const first = chunks[head];
    if (head + 1 === chunks.length || first.byteLength >= WRITE_BATCH_BYTES) {
      chunks[head] = undefined as unknown as Uint8Array;
      head += 1;
      bufferedBytes -= first.byteLength;
      if (head >= chunks.length) {
        chunks = [];
        head = 0;
      } else if (head > 1024) {
        chunks = chunks.slice(head);
        head = 0;
      }
      return Buffer.from(first.buffer, first.byteOffset, first.byteLength);
    }

    const batch: Uint8Array[] = [];
    let batchLen = 0;
    while (head < chunks.length && batchLen + chunks[head].byteLength <= WRITE_BATCH_BYTES) {
      const c = chunks[head];
      chunks[head] = undefined as unknown as Uint8Array;
      head += 1;
      batch.push(c);
      batchLen += c.byteLength;
    }
    bufferedBytes -= batchLen;
    if (head >= chunks.length) {
      chunks = [];
      head = 0;
    } else if (head > 1024) {
      chunks = chunks.slice(head);
      head = 0;
    }
    return Buffer.concat(batch, batchLen);
  };

  const drainConsumer = () => {
    if (aborted || waitingDrain) return;

    while (!aborted) {
      const buf = takeNextWriteBuffer();
      if (!buf) {
        if (producerDone) {
          writable.off("close", onWritableClose);
          writable.end(() => {
            doneResolve?.();
          });
        }
        return;
      }

      if (bufferedBytes < maxBufferBytes) {
        wakeProducer();
      }

      const ok = writable.write(buf);
      if (!ok) {
        waitingDrain = true;
        writable.once("drain", () => {
          waitingDrain = false;
          drainConsumer();
        });
        return;
      }
    }
  };

  const onSample = options?.onSample;
  let lastSampleTime = performance.now();
  let lastSampleBytes = 0;
  const sampleTimer = onSample && setInterval(() => {
    const now = performance.now();
    onSample({
      speed: (bytesRead - lastSampleBytes) * 1000 / (now - lastSampleTime),
      bufferedBytes,
      bufferCapacity: maxBufferBytes,
      waitingForRclone: spaceWaiter !== null,
      complete: producerDone,
    });
    lastSampleTime = now;
    lastSampleBytes = bytesRead;
  }, 2000);

  try {
    if (signal?.aborted) {
      throw new Error("Transfer aborted.");
    }

    while (!aborted) {
      if (bufferedBytes >= maxBufferBytes) {
        await new Promise<void>((resolve) => {
          spaceWaiter = resolve;
        });
        if (aborted) break;
      }

      const pause = options?.waitWhilePaused?.();
      if (pause) await Promise.race([pause, consumerFinished]);
      if (aborted) break;
      const { done, value } = await reader.read();
      if (aborted) break;
      if (done) {
        if (expectedBytes > 0 && bytesRead !== expectedBytes) {
          throw new Error(
            `Download ended early: received ${bytesRead} of ${expectedBytes} bytes.`,
          );
        }
        producerDone = true;
        drainConsumer();
        break;
      }

      if (value && value.byteLength > 0) {
        bytesRead += value.byteLength;
        if (expectedBytes > 0 && bytesRead > expectedBytes) {
          throw new Error(
            `Download exceeded Content-Length (${bytesRead} > ${expectedBytes} bytes).`,
          );
        }
        chunks.push(value);
        bufferedBytes += value.byteLength;
        drainConsumer();
      }
    }

    await consumerFinished;
    onSample?.({
      speed: 0,
      bufferedBytes: 0,
      bufferCapacity: maxBufferBytes,
      waitingForRclone: false,
      complete: true,
    });
    return { bytesTransferred: bytesRead };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    fail(error);
    // Avoid unhandled rejection if consumerFinished rejected concurrently
    await consumerFinished.catch(() => {});
    throw error;
  } finally {
    clearInterval(sampleTimer);
    writable.off("error", onWritableError);
    writable.off("close", onWritableClose);
    signal?.removeEventListener("abort", onAbort);
    chunks = [];
    head = 0;
    bufferedBytes = 0;
  }
}
