import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFile, spawn } from "child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { bufferRemuxPrefix, launchRemuxTool, probeRemuxStreams, REMUX_FORMATS } from "./remux-input";
import { inspectVideoStream } from "./media-safety";
import { isLoopbackHttpUrl } from "./sandbox";
import { watchMacWorkerMemory, MAC_WORKER_MEMORY_MIB, MAC_WORKER_CPU_PERCENT } from "./mac-worker-limits";
import { promisify } from "util";
import { createRcloneEnv, findFfmpeg, findFfprobe, getDataDir, getResolvedBins, REMOTE } from "./config";
import { diagnosticLog } from "./diagnostic-log";

const execFileAsync = promisify(execFile);

export const SPRITE_COUNT = 200;
export const SPRITE_COLS = 20;
export const SPRITE_ROWS = 10;
export const SPRITE_TILE_W = 480;
export const SPRITE_TILE_H = 270;
export const SPRITE_FRAME_BYTES = SPRITE_TILE_W * SPRITE_TILE_H * 4;

const SPRITE_REMOTE_DIR = ".lumex-sprites";

function spriteKey(relPath: string): string {
  return crypto.createHash("sha256").update(relPath.replace(/\\/g, "/")).digest("hex").slice(0, 24);
}

export function getSpriteDir(): string {
  const dir = path.join(getDataDir(), "sprites");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getLocalSpriteJpgPath(relPath: string): string {
  return path.join(getSpriteDir(), `${spriteKey(relPath)}.jpg`);
}

export function getLocalSpriteBgraPath(relPath: string): string {
  return path.join(os.tmpdir(), `lumex-sprite-${spriteKey(relPath)}.bgra`);
}

export function getRemoteSpritePath(relPath: string): string {
  return `${SPRITE_REMOTE_DIR}/${spriteKey(relPath)}.jpg`;
}

/** Sample a published movie in one low-thread-count, network-isolated background worker. */
export async function generateSpriteSheet(streamUrl: string, relPath: string, callerSignal?: AbortSignal): Promise<string | null> {
  const ffmpegBin = findFfmpeg();
  const ffprobeBin = findFfprobe();
  if (!ffmpegBin || !ffprobeBin) return null;
  const guard = new AbortController();
  const signal = AbortSignal.any([guard.signal, AbortSignal.timeout(10 * 60_000), ...(callerSignal ? [callerSignal] : [])]);
  let launch: ReturnType<typeof launchRemuxTool> | undefined;
  let replay: ReadableStream<Uint8Array> | undefined;
  let tmpPath: string | undefined;
  try {
    if (!isLoopbackHttpUrl(streamUrl)) throw new Error("Preview generation requires an internal movie stream.");
    const response = await fetch(streamUrl, { signal, redirect: "error" });
    if (!response.ok || !response.body) throw new Error("Could not read the movie for previews.");
    const checked = await inspectVideoStream(response.body, path.basename(relPath), signal);
    const buffered = await bufferRemuxPrefix(checked, signal);
    replay = buffered.replay;
    const streams = await probeRemuxStreams(ffprobeBin, buffered.bytes, signal);
    if (!streams.duration) throw new Error("Could not determine preview duration.");
    const fps = (SPRITE_COUNT / streams.duration).toFixed(9);
    const vf = `fps=${fps},scale=${SPRITE_TILE_W}:${SPRITE_TILE_H}:flags=bilinear:force_original_aspect_ratio=decrease,pad=${SPRITE_TILE_W}:${SPRITE_TILE_H}:(ow-iw)/2:(oh-ih)/2,eq=saturation=1.4:contrast=1.05,tile=${SPRITE_COLS}x${SPRITE_ROWS}`;
    launch = launchRemuxTool(ffmpegBin, [
      "-nostdin", "-v", "error", "-max_alloc", "268435456", "-threads", "1", "-filter_threads", "1",
      "-max_streams", "128", "-protocol_whitelist", "pipe", "-format_whitelist", REMUX_FORMATS, "-i", "pipe:0",
      "-map", `0:v:${streams.video[0].ordinal}`, "-an", "-sn", "-map_metadata", "-1", "-vf", vf, "-frames:v", "1", "-threads:v", "1",
      "-pix_fmt", "yuvj420p", "-q:v", "2", "-f", "image2pipe", "pipe:1",
    ]);
    const proc = spawn(launch.command, launch.args, { stdio: ["pipe", "pipe", "pipe"], env: launch.env, windowsHide: true, signal, killSignal: "SIGKILL" });
    watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.remux, MAC_WORKER_CPU_PERCENT.probe);
    let spawnError: Error | undefined;
    proc.on("error", (error) => { spawnError = error; guard.abort(error); });
    proc.stderr.resume();
    const exited = new Promise((resolve) => proc.once("close", resolve));
    const chunks: Buffer[] = [];
    let size = 0;
    proc.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) guard.abort(new Error("Preview image exceeded its size limit."));
      else chunks.push(chunk);
    });
    const piped = pipeline(Readable.fromWeb(replay as import("node:stream/web").ReadableStream<Uint8Array>), proc.stdin, { signal });
    // FFmpeg can finish its one image before consuming the final input packets.
    const [exit, input] = await Promise.allSettled([exited, piped]);
    signal.throwIfAborted();
    if (spawnError || exit.status !== "fulfilled" || exit.value !== 0 || !size) throw new Error("Preview worker failed.");
    if (input.status === "rejected" && (input.reason as NodeJS.ErrnoException)?.code !== "EPIPE" &&
        (input.reason as NodeJS.ErrnoException)?.code !== "ERR_STREAM_PREMATURE_CLOSE") throw input.reason;
    const outPath = getLocalSpriteJpgPath(relPath);
    tmpPath = `${outPath}.tmp.${crypto.randomUUID()}.jpg`;
    await fs.promises.writeFile(tmpPath, Buffer.concat(chunks));
    await fs.promises.rename(tmpPath, outPath);
    return outPath;
  } catch (error) {
    diagnosticLog("app", `Sprite sheet generation failed for ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    guard.abort();
    if (replay && !replay.locked) await replay.cancel().catch(() => {});
    launch?.cleanup();
    if (tmpPath) await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * Uploads a generated sprite sheet JPEG to Drive under .lumex-sprites/<hash>.jpg.
 * Non-fatal: logs and returns false on failure.
 */
export async function uploadSpriteSheet(localJpgPath: string, relPath: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const rcloneBin = getResolvedBins().rclone;
    if (!rcloneBin) return false;
    const remotePath = `${REMOTE}${getRemoteSpritePath(relPath)}`;
    await execFileAsync(rcloneBin, ["copyto", localJpgPath, remotePath], {
      windowsHide: true,
      env: createRcloneEnv(),
      timeout: 60_000,
      signal,
    });
    return true;
  } catch (error) {
    diagnosticLog("app", `Sprite sheet upload failed for ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Ensures a sequential raw BGRA sprite file exists locally for mpv's overlay-add.
 * Checks local BGRA cache -> local JPG cache -> Drive .lumex-sprites/.
 * Returns the local .bgra path, or null if unavailable.
 */
export async function ensureLocalSpriteBgra(relPath: string): Promise<string | null> {
  const bgraPath = getLocalSpriteBgraPath(relPath);
  if (fs.existsSync(bgraPath) && fs.statSync(bgraPath).size >= SPRITE_COUNT * SPRITE_FRAME_BYTES) {
    return bgraPath;
  }

  let jpgPath = getLocalSpriteJpgPath(relPath);
  if (!fs.existsSync(jpgPath) || fs.statSync(jpgPath).size === 0) {
    try {
      const rcloneBin = getResolvedBins().rclone;
      if (!rcloneBin) return null;
      const remotePath = `${REMOTE}${getRemoteSpritePath(relPath)}`;
      await execFileAsync(rcloneBin, ["copyto", remotePath, jpgPath], {
        windowsHide: true,
        env: createRcloneEnv(),
        timeout: 30_000
      });
    } catch {
      return null;
    }
  }

  if (!fs.existsSync(jpgPath) || fs.statSync(jpgPath).size === 0) return null;

  const ffmpegBin = findFfmpeg();
  if (!ffmpegBin) return null;

  try {
    const gridW = SPRITE_COLS * SPRITE_TILE_W;
    const gridH = SPRITE_ROWS * SPRITE_TILE_H;
    const { stdout } = await execFileAsync(
      ffmpegBin,
      ["-y", "-i", jpgPath, "-vf", `scale=${gridW}:${gridH}`, "-f", "rawvideo", "-pix_fmt", "bgra", "pipe:1"],
      { windowsHide: true, timeout: 30_000, encoding: "buffer", maxBuffer: 256 * 1024 * 1024 }
    );
    const gridStride = gridW * 4;
    const tileStride = SPRITE_TILE_W * 4;
    const expectedGridBytes = gridH * gridStride;
    if (stdout.length < expectedGridBytes) return null;

    const outBuf = Buffer.allocUnsafe(SPRITE_COUNT * SPRITE_FRAME_BYTES);
    const cornerRadius = 10;
    for (let i = 0; i < SPRITE_COUNT; i++) {
      const col = i % SPRITE_COLS;
      const row = Math.floor(i / SPRITE_COLS);
      const dstBase = i * SPRITE_FRAME_BYTES;
      for (let y = 0; y < SPRITE_TILE_H; y++) {
        const srcOffset = (row * SPRITE_TILE_H + y) * gridStride + col * tileStride;
        stdout.copy(outBuf, dstBase + y * tileStride, srcOffset, srcOffset + tileStride);
      }
      // Apply a subtle anti-aliased rounded-corner alpha mask to match Lumex's card radius.
      for (let y = 0; y < cornerRadius; y++) {
        for (let x = 0; x < cornerRadius; x++) {
          const dx = cornerRadius - 0.5 - x;
          const dy = cornerRadius - 0.5 - y;
          const dist = Math.hypot(dx, dy);
          const alpha = dist <= cornerRadius - 0.5 ? 255 : dist >= cornerRadius + 0.5 ? 0 : Math.round((cornerRadius + 0.5 - dist) * 255);
          if (alpha < 255) {
            const corners: [number, number][] = [
              [x, y],
              [SPRITE_TILE_W - 1 - x, y],
              [x, SPRITE_TILE_H - 1 - y],
              [SPRITE_TILE_W - 1 - x, SPRITE_TILE_H - 1 - y],
            ];
            for (const [cx, cy] of corners) {
              outBuf[dstBase + (cy * SPRITE_TILE_W + cx) * 4 + 3] = alpha;
            }
          }
        }
      }
    }

    const tmpBgra = `${bgraPath}.tmp.${crypto.randomUUID()}.bgra`;
    fs.writeFileSync(tmpBgra, outBuf);
    fs.renameSync(tmpBgra, bgraPath);
    return bgraPath;
  } catch (error) {
    diagnosticLog("app", `Sprite BGRA conversion failed for ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
