import { inspectVideoStream, resolveVideoFilenameFromHeader } from "./media-safety";
import { Readable, type Writable } from "node:stream";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { request } from "node:https";
import type { SourceTransferStats } from "../shared/types";

export const DEFAULT_RAM_BUFFER_BYTES = 256 * 1024 * 1024; // 256 MiB read-ahead
const RESPONSE_HEADER_TIMEOUT_MS = 30_000; // Connect, TLS and response headers, per redirect hop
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

// Allow public destinations only, even when DNS returns mixed public/private answers.
const blockedIPv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedIPv4.addSubnet(address, prefix);
const publicIPv6 = new BlockList();
publicIPv6.addSubnet("2000::", 3, "ipv6");
const blockedIPv6 = new BlockList();
// Special-purpose, documentation and transition ranges are not public destinations.
blockedIPv6.addSubnet("2001::", 23, "ipv6");
blockedIPv6.addSubnet("2001:db8::", 32, "ipv6");
blockedIPv6.addSubnet("2002::", 16, "ipv6");
blockedIPv6.addSubnet("3fff::", 20, "ipv6");

export function isPublicIpv4(address: string): boolean {
  return isIP(address) === 4 && !blockedIPv4.check(address, "ipv4");
}

function assertDownloadUrl(url: URL): void {
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Downloads require an HTTPS URL without embedded credentials.");
  }
}

type DownloadResponse = Pick<Response, "status" | "ok" | "headers"> & {
  body: ReadableStream<Uint8Array>;
};

async function openPinnedResponse(url: URL, headers: Record<string, string>, signal: AbortSignal) {
  assertDownloadUrl(url);
  signal.throwIfAborted();
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => {
    const version = isIP(address);
    if (version === 4) return blockedIPv4.check(address, "ipv4");
    return version !== 6 || !publicIPv6.check(address, "ipv6") || blockedIPv6.check(address, "ipv6");
  })) {
    throw new Error("Download blocked: destination must resolve only to public IP addresses.");
  }
  signal.throwIfAborted();
  const pinned = addresses[0];
  // Preserve the URL for Host, SNI and certificate checks; replace only DNS.
  // A fresh agent prevents socket reuse or another DNS lookup bypassing validation.
  return new Promise<DownloadResponse>((resolve, reject) => {
    const req = request(url, {
      method: "GET", headers, signal, agent: false,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      },
    }, (res) => {
      clearTimeout(headerTimer);
      const responseHeaders = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      }
      const status = res.statusCode ?? 0;
      resolve({
        status, ok: status >= 200 && status < 300, headers: responseHeaders,
        body: Readable.toWeb(res, {
          strategy: { highWaterMark: res.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
        }) as ReadableStream<Uint8Array>,
      });
    });
    // A silent server would otherwise hold a transfer slot until the user cancels.
    const headerTimer = setTimeout(() => req.destroy(new Error("The server did not respond in time.")), RESPONSE_HEADER_TIMEOUT_MS);
    req.on("error", (error) => { clearTimeout(headerTimer); reject(error); });
    req.end();
  });
}

/**
 * Fetch a bounded public HTTPS resource with full SSRF / DNS-rebinding / IP-pinning
 * and HTTPS-only redirect validation.
 */
export async function fetchPublicHttpsBuffer(
  rawUrl: string,
  options: {
    maxBytes: number;
    timeoutMs: number;
    headers?: Record<string, string>;
    maxRedirects?: number;
  },
): Promise<{ status: number; ok: boolean; headers: Headers; data: Buffer }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const maxBytes = Math.max(1, options.maxBytes);
  const signal = AbortSignal.timeout(Math.max(500, options.timeoutMs));
  const reqHeaders: Record<string, string> = { ...(options.headers || {}) };

  let current = new URL(rawUrl);
  assertDownloadUrl(current);
  let res: DownloadResponse;

  for (let redirects = 0; ; redirects++) {
    res = await openPinnedResponse(current, reqHeaders, signal);
    if (![301, 302, 303, 307, 308].includes(res.status)) break;
    const location = res.headers.get("location");
    await res.body?.cancel();
    if (!location || redirects >= maxRedirects) {
      throw new Error("Too many redirects.");
    }
    const next = new URL(location, current);
    assertDownloadUrl(next);
    if (next.origin !== current.origin) delete reqHeaders.Cookie;
    current = next;
  }

  if (!res.ok || !res.body) {
    try {
      await res.body?.cancel();
    } catch {
      // Ignore cleanup errors
    }
    return { status: res.status, ok: false, headers: res.headers, data: Buffer.alloc(0) };
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Response size out of bounds.");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors
    }
  }

  return {
    status: res.status,
    ok: true,
    headers: res.headers,
    data: Buffer.concat(chunks, total),
  };
}

/** Every hop is checked and pinned by openPinnedResponse. */
async function followDownloadRedirects(url: URL, headers: Record<string, string>, signal: AbortSignal) {
  let current = url;
  for (let redirects = 0; ; redirects++) {
    const res = await openPinnedResponse(current, headers, signal);
    if (![301, 302, 303, 307, 308].includes(res.status)) return { res, current };
    const location = res.headers.get("location");
    await res.body?.cancel();
    if (!location || redirects >= 5) throw new Error("Too many download redirects.");
    const next = new URL(location, current);
    assertDownloadUrl(next);
    // A host serving the movie must not receive another host's session cookie.
    if (next.origin !== current.origin) delete headers.Cookie;
    current = next;
  }
}

function downloadHeaders(cookie: string): Record<string, string> {
  return { "Accept-Encoding": "identity", "User-Agent": "rclone/v1.76.0", ...(cookie ? { Cookie: cookie } : {}) };
}

/** Whether a response is exactly the requested part of a file of the expected size. */
export function isExactRange(status: number, contentRange: string | null, start: number, end: number, total: number): boolean {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange?.trim() ?? "");
  return status === 206 && match !== null && Number(match[1]) === start && Number(match[2]) === end && Number(match[3]) === total;
}

/** One byte range of a download, under the same checks as the download itself. Throws when the server cannot seek. */
export async function openUrlRange(
  url: string, cookie: string, start: number, end: number, total: number, signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const { res } = await followDownloadRedirects(new URL(url), { ...downloadHeaders(cookie), Range: `bytes=${start}-${end}` }, signal);
  if (!isExactRange(res.status, res.headers.get("content-range"), start, end, total)) {
    await res.body.cancel().catch(() => {});
    throw new Error("This download server does not support seeking.");
  }
  return res.body;
}

/**
 * Opens a public HTTPS GET stream suitable for full-duplex RAM piping into `rclone rcat`.
 * Returns `null` when Content-Length cannot be determined; container bytes determine the filename extension.
 */
export async function openUrlForRamPipe(
  url: string,
  explicitFilename: string,
  cookie: string,
  signal: AbortSignal,
): Promise<OpenedUrlStream | null> {
  const parsedUrl = new URL(url);
  assertDownloadUrl(parsedUrl);
  const headers = downloadHeaders(cookie);

  let res: DownloadResponse;
  let current: URL;
  try {
    ({ res, current } = await followDownloadRedirects(parsedUrl, headers, signal));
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
  const finalUrl = current.href;
  let filename = resolveStreamFilename(
    explicitFilename,
    res.headers.get("content-disposition"),
    finalUrl,
  );

  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    try {
      await res.body.cancel();
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }

  const body = await inspectVideoStream(res.body, (header) => {
    filename = resolveVideoFilenameFromHeader(header, filename);
    return filename;
  }, signal, { stage: "Download" });
  return {
    body,
    contentLength,
    filename,
    finalUrl,
  };
}

function ignoreLateWriteError(): void {}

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
      bytesRead,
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
      bytesRead,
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
    // A write can still be in flight when the pump stops (e.g. a cancelled job
    // kills the child process). Its late EPIPE/EOF must not become an uncaught
    // exception in the main process once our listener is gone.
    writable.on("error", ignoreLateWriteError);
    writable.off("error", onWritableError);
    writable.off("close", onWritableClose);
    signal?.removeEventListener("abort", onAbort);
    chunks = [];
    head = 0;
    bufferedBytes = 0;
  }
}
