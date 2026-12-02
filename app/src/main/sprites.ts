import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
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

async function probeDurationSeconds(ffprobeBin: string, inputPath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    ffprobeBin,
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", inputPath],
    { windowsHide: true, timeout: 30_000 }
  );
  const dur = Number.parseFloat(stdout.trim());
  return Number.isFinite(dur) && dur > 0 ? dur : 0;
}

/**
 * Generates a 10x10 (100-frame) 160x90 JPEG sprite sheet from a local video file.
 * Returns the local JPEG path, or null if generation fails.
 */
export async function generateSpriteSheet(localVideoPath: string, relPath: string): Promise<string | null> {
  const ffmpegBin = findFfmpeg();
  const ffprobeBin = findFfprobe();
  if (!ffmpegBin || !ffprobeBin) return null;

  try {
    const duration = await probeDurationSeconds(ffprobeBin, localVideoPath);
    if (duration <= 0) return null;

    const outPath = getLocalSpriteJpgPath(relPath);
    const tmpPath = `${outPath}.tmp.${crypto.randomUUID()}.jpg`;
    const fps = (SPRITE_COUNT / duration).toFixed(6);
    const vf = `fps=${fps},scale=${SPRITE_TILE_W}:${SPRITE_TILE_H}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${SPRITE_TILE_W}:${SPRITE_TILE_H}:(ow-iw)/2:(oh-ih)/2,eq=saturation=1.4:contrast=1.05,tile=${SPRITE_COLS}x${SPRITE_ROWS}`;

    await execFileAsync(
      ffmpegBin,
      ["-y", "-i", localVideoPath, "-vf", vf, "-frames:v", "1", "-q:v", "2", tmpPath],
      { windowsHide: true, timeout: 120_000 }
    );

    if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      return null;
    }
    fs.renameSync(tmpPath, outPath);
    return outPath;
  } catch (error) {
    diagnosticLog("app", `Sprite sheet generation failed for ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Uploads a generated sprite sheet JPEG to Drive under .lumex-sprites/<hash>.jpg.
 * Non-fatal: logs and returns false on failure.
 */
export async function uploadSpriteSheet(localJpgPath: string, relPath: string): Promise<boolean> {
  try {
    const rcloneBin = getResolvedBins().rclone;
    if (!rcloneBin) return false;
    const remotePath = `${REMOTE}${getRemoteSpritePath(relPath)}`;
    await execFileAsync(rcloneBin, ["copyto", localJpgPath, remotePath], {
      windowsHide: true,
      env: createRcloneEnv(),
      timeout: 60_000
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
