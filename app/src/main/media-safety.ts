import path from "node:path";
import { open } from "node:fs/promises";

// Passive checks only: no media decoder, external program or downloaded code runs here.
export const HEADER_BYTES = 4096;
export const ENCODED_HEADER_TIMEOUT_MS = 120_000;
const EXTENSIONS = new Set([".mkv", ".webm", ".mp4", ".mov", ".m4v", ".avi", ".wmv", ".ts", ".m2ts"]);
const BLOCKED = "File blocked: its contents do not match a supported video container.";

export function assertVideoFilename(filename: string): void {
  const name = path.basename(filename.replace(/\\/g, "/"));
  if (/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069:]/u.test(name) || !EXTENSIONS.has(path.extname(name).toLowerCase())) {
    throw new Error("File blocked: use a supported video filename (for example .mkv or .mp4).");
  }
}

export function assertVideoHeader(header: Uint8Array, filename: string): void {
  assertVideoFilename(filename);
  const b = Buffer.from(header.buffer, header.byteOffset, Math.min(header.byteLength, HEADER_BYTES));
  const ext = path.extname(filename).toLowerCase();
  let valid = false;
  if (ext === ".mkv" || ext === ".webm") {
    // EBML signature plus the EBML DocType element (0x4282).
    const doc = b.indexOf(Buffer.from([0x42, 0x82]));
    const type = ext === ".webm" ? "webm" : "matroska";
    valid = b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && doc >= 4 &&
      b[doc + 2] === (0x80 | type.length) && b.subarray(doc + 3, doc + 3 + type.length).toString("ascii") === type;
  } else if ([".mp4", ".mov", ".m4v"].includes(ext)) {
    valid = b.length >= 16 && ["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(b.toString("ascii", 4, 8)) &&
      (b.readUInt32BE(0) === 1 || b.readUInt32BE(0) >= 8);
  } else if (ext === ".avi") {
    valid = b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "AVI ";
  } else if (ext === ".wmv") {
    valid = b.subarray(0, 16).equals(Buffer.from("3026b2758e66cf11a6d900aa0062ce6c", "hex"));
  } else {
    const stride = ext === ".m2ts" ? 192 : 188;
    const offset = ext === ".m2ts" ? 4 : 0;
    valid = [0, 1, 2].every((n) => b[offset + n * stride] === 0x47);
  }
  if (!valid) throw new Error(BLOCKED);
}

/** Download names are hints; accept only containers identified from their bytes. */
export function resolveVideoFilenameFromHeader(header: Uint8Array, filename: string): string {
  const name = filename || "download";
  const ext = path.extname(name).toLowerCase();
  if (EXTENSIONS.has(ext)) {
    try { assertVideoHeader(header, name); return name; } catch { /* Detect the actual container below. */ }
  }
  for (const detected of [".mkv", ".webm", ".mp4", ".avi", ".wmv", ".ts", ".m2ts"]) {
    const corrected = (EXTENSIONS.has(ext) ? name.slice(0, -ext.length) : name) + detected;
    try { assertVideoHeader(header, corrected); return corrected; } catch { /* Try the next supported container. */ }
  }
  throw new Error(BLOCKED);
}

/** Inspect a bounded prefix, then replay every byte from the SAME response for upload. */
export async function inspectVideoStream(
  body: ReadableStream<Uint8Array>,
  filename: string | ((header: Uint8Array) => string),
  signal?: AbortSignal,
  options: { timeoutMs?: number; stage?: string } = {},
): Promise<ReadableStream<Uint8Array>> {
  const timeoutMessage = `${options.stage || "Video"} header check timed out.`;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let ended = false;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel(new Error(timeoutMessage)).catch(() => {}); }, options.timeoutMs ?? 15_000);
  const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (typeof filename === "string") assertVideoFilename(filename);
    while (length < HEADER_BYTES) {
      const { done, value } = await reader.read();
      if (done) { ended = true; break; }
      if (value?.length) { chunks.push(value); length += value.length; }
    }
    signal?.throwIfAborted();
    if (timedOut) throw new Error(timeoutMessage);
    const prefix = Buffer.concat(chunks.map((c) => Buffer.from(c).subarray(0, HEADER_BYTES)), Math.min(length, HEADER_BYTES));
    assertVideoHeader(prefix, typeof filename === "function" ? filename(prefix) : filename);
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) { controller.enqueue(chunks[index++]); return; }
      if (ended) { controller.close(); reader.releaseLock(); return; }
      try {
        const next = await reader.read();
        if (next.done) { controller.close(); reader.releaseLock(); }
        else controller.enqueue(next.value);
      } catch (error) { controller.error(error); }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

/** Checks on every call, including existing Drive files. Web Sharing caches its own check by path, size and modified time. */
export async function assertMediaSource(source: string, filename: string): Promise<void> {
  assertVideoFilename(filename);
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, {
      headers: { Range: `bytes=0-${HEADER_BYTES - 1}`, "Accept-Encoding": "identity" },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Could not check the video header. Playback was blocked.");
    }
    const inspected = await inspectVideoStream(response.body, filename);
    await inspected.cancel();
  } else {
    if (!path.isAbsolute(source)) throw new Error("Unsupported playback source.");
    const file = await open(source, "r");
    try {
      const header = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      assertVideoHeader(header.subarray(0, bytesRead), filename);
    } finally { await file.close(); }
  }
}

// Local files cannot fetch network references; remote streams are piped over stdin so ffprobe never opens sockets.
export function probeSafetyArgs(source: string, localThroughStdin = false): string[] {
  const protocols = /^https?:\/\//i.test(source) ? "pipe,fd" : localThroughStdin ? "fd" : "file";
  return ["-protocol_whitelist", protocols,
    "-format_whitelist", "matroska,webm,mov,avi,asf,mpegts"];
}

export const MPV_SAFETY_ARGS = [
  "--config=no", "--load-scripts=no", "--ytdl=no", "--access-references=no",
  "--load-unsafe-playlists=no", "--sub-auto=no", "--audio-file-auto=no", "--cover-art-auto=no",
];
