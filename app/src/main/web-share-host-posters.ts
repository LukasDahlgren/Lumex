// The on-disk image caches for Web Sharing (posters, and the TMDB art in web-share-tmdb.ts): file names, image type sniffing and safe reads.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import type { WebShareViewerImage } from "./web-share-viewer";

export const MAX_POSTER_BYTES = 4 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const POSTER_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const POSTER_CACHE_EXTS = ["jpg", "png", "webp"] as const;

export function getWebSharePosterCacheDir(): string {
  return path.join(getDataDir(), "web-share-posters");
}

export function posterFileStem(posterUrl: string): string {
  return crypto.createHash("sha256").update(posterUrl.trim()).digest("hex");
}

export function sniffPosterImageType(
  data: Buffer,
): { contentType: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } | null {
  if (!Buffer.isBuffer(data) || data.length < 3) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { contentType: "image/jpeg", ext: "jpg" };
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) {
    return { contentType: "image/png", ext: "png" };
  }
  if (
    data.length >= 12 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { contentType: "image/webp", ext: "webp" };
  }
  return null;
}

function isSafePosterFileName(fileName: string): boolean {
  if (typeof fileName !== "string" || !fileName || fileName.length > 200) return false;
  if (
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes(":") ||
    fileName.includes("\0") ||
    fileName.startsWith(".") ||
    fileName === ".."
  ) {
    return false;
  }
  return POSTER_EXTS.has(path.extname(fileName).toLowerCase());
}

/**
 * Read a cached poster image strictly from `cacheDir`, enforcing single-segment filenames,
 * realpath containment (rejecting symlinks escaping `cacheDir`), size cap, and JPEG/PNG/WebP magic bytes.
 */
export async function readCachedPosterFile(
  cacheDir: string,
  fileName: string,
  maxBytes = MAX_POSTER_BYTES,
): Promise<WebShareViewerImage | null> {
  if (!isSafePosterFileName(fileName)) return null;
  const cap = Math.max(1, maxBytes);
  let cacheRoot: string;
  let targetReal: string;
  let stat: fs.Stats;
  try {
    cacheRoot = await fs.promises.realpath(cacheDir);
    const candidate = path.resolve(cacheRoot, fileName);
    const preRel = path.relative(cacheRoot, candidate);
    if (!preRel || preRel.startsWith("..") || path.isAbsolute(preRel)) return null;
    targetReal = await fs.promises.realpath(candidate);
    const rel = path.relative(cacheRoot, targetReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) return null;
    stat = await fs.promises.stat(targetReal);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > cap) return null;

  let data: Buffer;
  try {
    data = await fs.promises.readFile(targetReal);
  } catch {
    return null;
  }
  if (data.length <= 0 || data.length > cap) return null;

  const detected = sniffPosterImageType(data);
  if (!detected) return null;
  return { contentType: detected.contentType, data };
}

/** File names in an image cache folder, read once when many movies are looked up. Empty when it is missing. */
export function listCacheFiles(cacheDir: string): ReadonlySet<string> {
  try {
    return new Set(fs.readdirSync(cacheDir));
  } catch {
    return new Set();
  }
}

/**
 * Locate an already-cached poster file in `cacheDir` for `posterUrl`, without touching the network.
 * `files` is an optional listCacheFiles(cacheDir), which avoids checking the disk per movie.
 */
export function findCachedPosterFile(
  cacheDir: string,
  posterUrl: string | null | undefined,
  files?: ReadonlySet<string>,
): string | null {
  if (!posterUrl || typeof posterUrl !== "string") return null;
  const trimmed = posterUrl.trim();
  if (!trimmed) return null;
  const stem = posterFileStem(trimmed);
  for (const ext of POSTER_CACHE_EXTS) {
    const fileName = `${stem}.${ext}`;
    try {
      if (files ? files.has(fileName) : fs.existsSync(path.join(cacheDir, fileName))) return fileName;
    } catch {
      // Ignore unreadable directory.
    }
  }
  return null;
}
