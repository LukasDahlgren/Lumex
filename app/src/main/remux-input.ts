import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { buildFfprobeSandboxProfile, createSanitizedEnv, wrapMacSandbox } from "./sandbox";
import { prepareWindowsMediaSandbox } from "./windows-media-sandbox";

export const REMUX_FORMATS = "matroska,webm,mov,avi,asf,mpegts";
const PROBE_PREFIX_BYTES = 4 * 1024 * 1024;
const MAX_PROBE_OUTPUT = 128 * 1024;
const TEXT_CODECS = new Set(["subrip", "webvtt", "mov_text"]);

interface SubtitleTrack {
  ordinal: number;
  language?: string;
}

/** Reuse the read-only, network-isolated remux profile for both FFmpeg tools. */
export function launchRemuxTool(bin: string, args: string[]) {
  if (process.platform === "win32") {
    const sandbox = prepareWindowsMediaSandbox(bin, args);
    return { ...sandbox, args: ["--remux", ...sandbox.args] };
  }
  return {
    ...wrapMacSandbox(bin, args, buildFfprobeSandboxProfile({ ffprobeBin: bin })),
    env: createSanitizedEnv(),
    cleanup() {},
  };
}

/** Keep a bounded prefix for probing and replay every byte from the same response. */
export async function bufferRemuxPrefix(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const prefix = Buffer.alloc(PROBE_PREFIX_BYTES);
  let length = 0;
  let remainder: Uint8Array | undefined;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (length < prefix.length) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const consumed = Math.min(value.length, prefix.length - length);
      prefix.set(value.subarray(0, consumed), length);
      length += consumed;
      if (consumed < value.length) remainder = value.subarray(consumed);
    }
    signal.throwIfAborted();
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    reader.releaseLock();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }

  const bytes = prefix.subarray(0, length);
  let pendingPrefix = length ? bytes : undefined;
  const replay = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pendingPrefix) {
        controller.enqueue(pendingPrefix);
        pendingPrefix = undefined;
        return;
      }
      if (remainder) {
        controller.enqueue(remainder);
        remainder = undefined;
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
  return { bytes, replay };
}

/** A second open gives ffprobe an independent seek position. Match the already opened source. */
export async function openRemuxProbeFile(localPath: string, source: FileHandle): Promise<FileHandle> {
  const probe = await open(localPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const [original, reopened] = await Promise.all([source.stat({ bigint: true }), probe.stat({ bigint: true })]);
    if (!reopened.isFile() || original.ino === 0n ||
        original.dev !== reopened.dev || original.ino !== reopened.ino ||
        original.size !== reopened.size || original.mtimeNs !== reopened.mtimeNs ||
        original.ctimeNs !== reopened.ctimeNs) {
      throw new Error("The selected video changed before subtitle inspection.");
    }
    return probe;
  } catch (error) {
    await probe.close();
    throw error;
  }
}

export async function probeRemuxSubtitles(
  ffprobe: string,
  input: FileHandle | Buffer,
  signal: AbortSignal,
): Promise<SubtitleTrack[]> {
  const buffered = Buffer.isBuffer(input);
  const args = [
    "-v", "error", "-protocol_whitelist", buffered ? "pipe" : "fd",
    "-format_whitelist", REMUX_FORMATS, "-probesize", String(PROBE_PREFIX_BYTES),
    "-analyzeduration", "2000000", "-select_streams", "s",
    "-show_entries", "stream=codec_name:stream_tags=language", "-of", "json",
    "-i", buffered ? "pipe:0" : "fd:",
  ];
  signal.throwIfAborted();
  const launch = launchRemuxTool(ffprobe, args);
  try {
    const proc = spawn(launch.command, launch.args, {
      stdio: [buffered ? "pipe" : input.fd, "pipe", "ignore"],
      env: launch.env,
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let failed = false;
    proc.on("error", () => { failed = true; });
    const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
    proc.stdout!.on("data", (chunk: Buffer) => {
      if (failed) return;
      length += chunk.length;
      if (length > MAX_PROBE_OUTPUT) {
        failed = true;
        proc.kill("SIGKILL");
      } else {
        chunks.push(chunk);
      }
    });
    if (buffered) {
      // ffprobe can finish once it has enough headers and close stdin early.
      proc.stdin!.on("error", () => {});
      proc.stdin!.end(input);
    }
    const code = await exited;
    signal.throwIfAborted();
    if (failed || code !== 0) throw new Error("Could not inspect the video's subtitle tracks.");
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      streams?: Array<{ codec_name?: string; tags?: { language?: string } }>;
    };
    if (!Array.isArray(result.streams)) throw new Error("FFprobe did not return a subtitle track list.");
    return result.streams.flatMap((stream, ordinal) => {
      if (!stream.codec_name || !TEXT_CODECS.has(stream.codec_name)) return [];
      const language = stream.tags?.language;
      return [{ ordinal, language: language && /^[a-z]{3}$/i.test(language) ? language.toLowerCase() : undefined }];
    });
  } finally {
    launch.cleanup();
  }
}
