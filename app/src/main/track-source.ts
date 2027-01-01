/**
 * Seekable movie sources for inspecting tracks: a local file, a cloud movie, a file in another cloud
 * remote, or a direct download. Sandboxed FFmpeg has no network access, so Lumex reads the byte ranges
 * and pipes them in.
 */
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { AsyncSemaphore } from "./async-semaphore";
import { createRcloneEnv, REMOTE_NAME } from "./config";
import { assertVideoHeader } from "./media-safety";
import { isHoldingDownloadsForPlayback, prioritizePlayback } from "./playback-bandwidth";
import { ensureStreamServer } from "./rclone";
import { DirectDrive } from "./rclone/direct-drive";
import { openRemuxProbeFile, PROBE_PREFIX_BYTES, probeRemuxStreams, type ValidatedRemuxStreams } from "./remux-input";
import { isExactRange, openUrlRange } from "./url-pipe";
import type { LibraryRawItem } from "../shared/types";
import type { WebShareSource } from "./web-share-hls";
import { readRange } from "./web-share-hls-workers";

export interface TrackSource extends Pick<WebShareSource, "size" | "name" | "local" | "createStream"> {
  /** An independent, identity-checked handle to a local file. The caller closes it. */
  openLocal?(): Promise<FileHandle>;
}

function webBody(body: ReadableStream<Uint8Array>, signal: AbortSignal): Readable {
  return Readable.fromWeb(prioritizePlayback(body, signal) as NodeReadableStream<Uint8Array>);
}

/** `handle` is the already opened file; every read checks that the path still names it. */
export function localTrackSource(localPath: string, name: string, size: number, handle: FileHandle): TrackSource {
  const openLocal = () => openRemuxProbeFile(localPath, handle);
  return {
    size, name, local: true, openLocal,
    async createStream(start, end) {
      const file = await openLocal();
      return createReadStream("", { fd: file, start, end, autoClose: true });
    },
  };
}

/** A movie in Lumex's own cloud storage, read through the loopback stream server. */
export function cloudTrackSource(relPath: string, size: number): TrackSource {
  return {
    size, name: relPath.slice(relPath.lastIndexOf("/") + 1), local: false,
    async createStream(start, end, signal = new AbortController().signal) {
      const stream = await ensureStreamServer(relPath);
      if (!stream.ok || !stream.url) throw new Error(stream.error || "Could not start local cloud stream.");
      const response = await fetch(stream.url, {
        redirect: "error", signal, headers: { "Accept-Encoding": "identity", Range: `bytes=${start}-${end}` },
      });
      if (!response.body || !isExactRange(response.status, response.headers.get("content-range"), start, end, size)) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`Could not read part of the movie from cloud storage (HTTP ${response.status}).`);
      }
      return webBody(response.body, signal);
    },
  };
}

/** How many small reads scatteredTrackSource is worth running side by side. */
export const SCATTERED_READS = 12;
// Apart from the player's own, so its connections stay free and a refusal here never turns fast seeking off.
const scatteredDrive = process.env.LUMEX_DIRECT_DRIVE === "0" ? undefined : new DirectDrive(REMOTE_NAME, SCATTERED_READS);
/** rclone needs two Drive requests for each read, so fewer run through it. */
const rcloneReads = new AsyncSemaphore(4);

/**
 * A cloud movie for thousands of small reads all over the file, such as one subtitle track. They go straight
 * to Drive, in one request each; whatever that cannot deliver is read through rclone. Each read is held in memory.
 */
export function scatteredTrackSource(item: LibraryRawItem, drive: Pick<DirectDrive, "prepare" | "open"> | undefined = scatteredDrive): TrackSource {
  const cloud = cloudTrackSource(item.Path, item.Size);
  return {
    ...cloud,
    async createStream(start, end, signal = new AbortController().signal) {
      while (isHoldingDownloadsForPlayback()) await delay(200, undefined, { signal });
      if (drive) {
        try {
          // Its login comes from the running rclone.
          await ensureStreamServer(item.Path);
          await drive.prepare(item);
          const body = drive.open(item, start, end + 1, signal);
          if (body) {
            const parts: Buffer[] = [];
            for await (const part of body) parts.push(part);
            return Readable.from(parts);
          }
        } catch {
          signal.throwIfAborted();
        }
      }
      return rcloneReads.run(async () => {
        signal.throwIfAborted();
        return Readable.from([await readRange(cloud, start, end, signal)]);
      });
    },
  };
}

/** A file in another rclone remote, before it is imported. */
export function remoteTrackSource(rcloneBin: string, remotePath: string, name: string, size: number): TrackSource {
  return {
    size, name, local: false,
    createStream(start, end, signal) {
      const proc = spawn(rcloneBin, ["cat", remotePath, "--offset", String(start), "--count", String(end - start + 1)], {
        stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: createRcloneEnv(), signal,
      });
      const { stdout } = proc;
      proc.on("error", (error) => stdout.destroy(error));
      stdout.once("close", () => { if (proc.exitCode === null) proc.kill(); });
      return stdout;
    },
  };
}

/** A direct download whose server answers range requests; reads fail when it does not. */
export function urlTrackSource(url: string, cookie: string, name: string, size: number): TrackSource {
  return {
    size, name, local: false,
    async createStream(start, end, signal = new AbortController().signal) {
      return webBody(await openUrlRange(url, cookie, start, end, size, signal), signal);
    },
  };
}

/** Most headers fit here, so scanning a library reads little from each movie. */
const SMALL_PROBE_BYTES = 1024 * 1024;

/** Header check and sandboxed ffprobe, reading no more than the start of a remote file. */
export async function probeTrackSource(ffprobeBin: string, source: TrackSource, signal: AbortSignal): Promise<ValidatedRemuxStreams> {
  if (source.openLocal) {
    const header = await readRange(source, 0, Math.min(source.size, 4096) - 1, signal);
    assertVideoHeader(header, source.name);
    const file = await source.openLocal();
    try {
      return await probeRemuxStreams(ffprobeBin, file, signal);
    } finally {
      await file.close();
    }
  }
  const small = await readRange(source, 0, Math.min(source.size, SMALL_PROBE_BYTES) - 1, signal);
  assertVideoHeader(small, source.name);
  try {
    const streams = await probeRemuxStreams(ffprobeBin, small, signal);
    if (streams.duration || source.size <= SMALL_PROBE_BYTES) return streams;
  } catch (error) {
    signal.throwIfAborted();
    if (source.size <= SMALL_PROBE_BYTES) throw error;
  }
  const rest = await readRange(source, small.length, Math.min(source.size, PROBE_PREFIX_BYTES) - 1, signal);
  return probeRemuxStreams(ffprobeBin, Buffer.concat([small, rest]), signal);
}
