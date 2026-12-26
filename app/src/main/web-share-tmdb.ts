/**
 * Rich TMDB / Railway metadata for Web Sharing (pass 3): backdrops, card art, title logos, genres,
 * director, cast, IMDb rating, favorite flag and added date for each shared movie.
 *
 * Everything here reads what Lumex already saved on disk (description cache, poster cache, overrides,
 * saved IMDb ratings). Nothing is looked up per HTTP request: art bytes are warmed once in the
 * background with the SSRF-hardened `fetchPublicHttpsBuffer` into Lumex's own cache directory, and
 * `/api/art/:id/:kind` reads strictly from that directory (realpath containment, size cap, JPEG/PNG/WebP
 * magic bytes; SVG logos are never fetched or served).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MovieDescription } from "../shared/types";
import type { WebShareCastRole } from "../shared/web-share-protocol";
import { getDataDir } from "./config";
import { readCachedDescription } from "./description-cache";
import { peekSavedImdbRating } from "./imdb-ratings";
import {
  episodeForPath,
  makePosterKey,
  movieDescriptionKey,
  moviePosterIdentity,
  resolveDisplay,
} from "./media";
import { getOverride, getPosterEntry } from "./store";
import { fetchPublicHttpsBuffer } from "./url-pipe";

export type WebShareArtKind =
  | "backdrop"
  | "backdrop-1"
  | "backdrop-2"
  | "backdrop-3"
  | "backdrop-4"
  | "card-backdrop"
  | "logo"
  | `cast-${number}`;
export const WEB_SHARE_ART_KINDS: readonly ("backdrop" | "card-backdrop" | "logo")[] = Object.freeze(["backdrop", "card-backdrop", "logo"]);
const MAX_SHARED_BACKDROPS = 5;
const BACKDROP_INDEX_KIND_RE = /^backdrop-([1-4])$/;
/** Photo of the Nth billed cast member (MAX_ROLES = 12). */
const CAST_KIND_RE = /^cast-(\d|1[01])$/;

export const MAX_ART_BYTES = 6 * 1024 * 1024;
const ART_WARM_CONCURRENCY = 3;
const ART_WARM_MAX_PER_SESSION = 450;
/** Cast photos (about 10 KB each) have their own allowance and download after all other art. */
const CAST_WARM_MAX_PER_SESSION = 600;
const ART_WARM_TIMEOUT_MS = 8_000;
const MAX_GENRES = 8;
const MAX_CAST = 5;
const MAX_ROLES = 12;
const MAX_CREDITS = 4;
const MAX_NAME_CHARS = 80;
const ART_CACHE_EXTS = ["jpg", "png", "webp"] as const;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Only TMDB's image CDN, in the exact sizes the description cache stores. Logos: PNG only (no SVG). */
const REMOTE_ART_RE: Record<"backdrop" | "card-backdrop" | "logo" | "cast", RegExp> = {
  backdrop: /^https:\/\/image\.tmdb\.org\/t\/p\/w1280\/\w[\w.-]*$/,
  "card-backdrop": /^https:\/\/image\.tmdb\.org\/t\/p\/w780\/\w[\w.-]*$/,
  logo: /^https:\/\/image\.tmdb\.org\/t\/p\/w500\/\w[\w.-]*\.png$/,
  cast: /^https:\/\/image\.tmdb\.org\/t\/p\/w185\/\w[\w.-]*$/,
};

/** Structurally the same as web-share-host.ts's SharedEntry (kept local to avoid an import cycle). */
export interface WebShareTmdbEntry {
  relPath: string;
  title: string;
  modTime?: string;
  localPath?: string;
  addedAt?: string;
}

export interface WebShareArtImage {
  contentType: "image/jpeg" | "image/png" | "image/webp";
  data: Buffer;
}

export interface WebShareRemoteArtUrls {
  backdrop: string | null;
  backdrops: string[];
  "card-backdrop": string | null;
  logo: string | null;
  /** By billing position, matching the cast-N art kinds; null where TMDB has no photo. */
  cast: (string | null)[];
}

export interface RichMovieMeta {
  backdropUrl?: string;
  backdropUrls?: string[];
  cardBackdropUrl?: string;
  logoUrl?: string;
  certification?: string;
  tagline?: string;
  director?: string;
  genres?: string[];
  cast?: string[];
  rating?: number;
  /** Movie-page "About the movie" facts from the same cached TMDB description. */
  originalTitle?: string;
  writers?: string[];
  releaseDate?: string;
  originalLanguage?: string;
  studios?: string[];
  roles?: WebShareCastRole[];
  favorite?: boolean;
  addedAt?: string;
  /** Remote TMDB URLs the host may warm into the disk cache; never sent to browsers. */
  remoteArtUrls: WebShareRemoteArtUrls;
}

export function getWebShareArtCacheDir(): string {
  return path.join(getDataDir(), "web-share-art");
}

export function isWebShareArtKind(value: unknown): value is WebShareArtKind {
  return (
    typeof value === "string" &&
    ((WEB_SHARE_ART_KINDS as readonly string[]).includes(value) || BACKDROP_INDEX_KIND_RE.test(value) || CAST_KIND_RE.test(value))
  );
}

export function artFileStem(remoteUrl: string): string {
  return crypto.createHash("sha256").update(remoteUrl.trim()).digest("hex");
}

export function sniffArtImageType(data: Buffer): { contentType: WebShareArtImage["contentType"]; ext: "jpg" | "png" | "webp" } | null {
  if (!Buffer.isBuffer(data) || data.length < 3) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { contentType: "image/jpeg", ext: "jpg" };
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) return { contentType: "image/png", ext: "png" };
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    return { contentType: "image/webp", ext: "webp" };
  }
  return null;
}

function remoteArt(kind: keyof typeof REMOTE_ART_RE, value: unknown): string | null {
  return typeof value === "string" && REMOTE_ART_RE[kind].test(value) ? value : null;
}

function cleanName(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_CHARS) : "";
}

function cleanNames(values: unknown, max: number): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(cleanName).filter(Boolean))].slice(0, max);
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 40) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** The cached description for a shared file, found exactly as the desktop and posters find it. Disk only. */
function cachedDescriptionFor(entry: WebShareTmdbEntry): MovieDescription | null {
  const episode = episodeForPath(entry.relPath, entry.localPath);
  if (episode) return readCachedDescription(JSON.stringify(["tv", episode.showKey]));
  const display = resolveDisplay(entry.relPath, entry.title);
  const posterEntry = getPosterEntry(makePosterKey(display.title, display.year));
  const remotePosterUrl = (display.poster || posterEntry?.posterUrl || posterEntry?.url || "").trim() || null;
  const posterIdentity = moviePosterIdentity(remotePosterUrl);
  return readCachedDescription(movieDescriptionKey(display.title, display.year, posterIdentity))
    || (posterIdentity ? readCachedDescription(movieDescriptionKey(display.title, display.year, "")) : null);
}

/** Billed cast, deduplicated. The position in this list is the N of a photo's cast-N art kind. */
function castFrom(desc: MovieDescription | null): { name: string; character: string; photo: string | null }[] {
  const cast: { name: string; character: string; photo: string | null }[] = [];
  for (const role of Array.isArray(desc?.details?.roles) ? desc.details.roles : []) {
    const name = cleanName(role?.name);
    if (!name || cast.some((r) => r.name === name)) continue;
    cast.push({ name, character: cleanName(role?.character), photo: remoteArt("cast", role?.photoUrl) });
    if (cast.length >= MAX_ROLES) break;
  }
  return cast;
}

function remoteArtUrlsFrom(desc: MovieDescription | null): WebShareRemoteArtUrls {
  const rawBackdrops = Array.isArray(desc?.backdropUrls) && desc.backdropUrls.length
    ? desc.backdropUrls
    : desc?.backdropUrl
      ? [desc.backdropUrl]
      : [];
  const backdrops: string[] = [];
  for (const raw of rawBackdrops) {
    const valid = remoteArt("backdrop", raw);
    if (valid && !backdrops.includes(valid)) {
      backdrops.push(valid);
      if (backdrops.length >= MAX_SHARED_BACKDROPS) break;
    }
  }
  return {
    backdrop: backdrops[0] || null,
    backdrops,
    "card-backdrop": remoteArt("card-backdrop", desc?.cardBackdropUrl),
    logo: remoteArt("logo", desc?.logoUrl),
    cast: castFrom(desc).map((role) => role.photo),
  };
}

/** Remote TMDB art URLs for an entry (validated), without touching the network. */
export function remoteArtUrlsFor(entry: WebShareTmdbEntry): WebShareRemoteArtUrls {
  return remoteArtUrlsFrom(cachedDescriptionFor(entry));
}

/** Name of an already-cached art file for `remoteUrl` in `cacheDir`, or null. Never fetches. `files` is an optional listing of `cacheDir`. */
export function findCachedArtFile(
  cacheDir: string,
  remoteUrl: string | null | undefined,
  files?: ReadonlySet<string>,
): string | null {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const stem = artFileStem(remoteUrl);
  for (const ext of ART_CACHE_EXTS) {
    const fileName = `${stem}.${ext}`;
    try {
      if (files ? files.has(fileName) : fs.existsSync(path.join(cacheDir, fileName))) return fileName;
    } catch { /* unreadable directory: treat as not cached */ }
  }
  return null;
}

/**
 * Rich metadata for one shared entry from Lumex's caches only. Art URLs (`/api/art/:movieId/:kind`) are
 * included only when `movieId` is given and the image is already in the disk cache, like posterUrl. Cast
 * photos are the exception: checking a dozen files per movie would slow every library request, so their
 * URLs are always included and the page shows initials when one is missing.
 */
export function resolveRichMovieMeta(
  entry: WebShareTmdbEntry,
  movieId?: string,
  cacheDir: string = getWebShareArtCacheDir(),
  files?: ReadonlySet<string>,
): RichMovieMeta {
  const desc = cachedDescriptionFor(entry);
  const remoteArtUrls = remoteArtUrlsFrom(desc);
  const safeId = typeof movieId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(movieId) ? movieId : "";
  const artUrl = (kind: "backdrop" | "card-backdrop" | "logo") =>
    safeId && findCachedArtFile(cacheDir, remoteArtUrls[kind], files) ? `/api/art/${safeId}/${kind}` : undefined;

  const backdropUrls: string[] = [];
  if (safeId) {
    for (let i = 0; i < remoteArtUrls.backdrops.length; i += 1) {
      if (findCachedArtFile(cacheDir, remoteArtUrls.backdrops[i], files)) {
        backdropUrls.push(i === 0 ? `/api/art/${safeId}/backdrop` : `/api/art/${safeId}/backdrop-${i}`);
      }
    }
  }

  const genres = cleanNames(desc?.genres, MAX_GENRES);
  const cast = cleanNames(desc?.cast, MAX_CAST);
  const directors = cleanNames(desc?.details?.directors, 2);
  const certification = cleanName(desc?.details?.swedishCertification).slice(0, 16);
  const rawTagline = (desc as { tagline?: unknown } | null)?.tagline;
  const tagline = typeof rawTagline === "string" ? rawTagline.trim().slice(0, 200) : "";
  const rating = desc ? peekSavedImdbRating(desc.imdbId) : null;
  const details = desc?.details;
  const writers = cleanNames(details?.writers, MAX_CREDITS);
  const studios = cleanNames(details?.studios, MAX_CREDITS);
  const releaseDate = typeof details?.releaseDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(details.releaseDate) ? details.releaseDate : "";
  const originalLanguage = typeof details?.originalLanguage === "string" && /^[a-z]{2,3}$/i.test(details.originalLanguage)
    ? details.originalLanguage.toLowerCase() : "";
  const originalTitle = cleanName(desc?.originalTitle).slice(0, 200);
  const roles = castFrom(desc).map(({ name, character, photo }, i): WebShareCastRole => ({
    name,
    ...(character ? { character } : {}),
    ...(photo && safeId ? { photoUrl: `/api/art/${safeId}/cast-${i}` } : {}),
  }));
  const favorite = getOverride(entry.relPath)?.favorite === true;
  const addedAt = isoDate(entry.addedAt) ?? isoDate(entry.modTime);

  const backdropUrl = backdropUrls[0] || artUrl("backdrop");
  const cardBackdropUrl = artUrl("card-backdrop");
  const logoUrl = artUrl("logo");
  return {
    ...(backdropUrl ? { backdropUrl } : {}),
    ...(backdropUrls.length > 1 ? { backdropUrls } : {}),
    ...(cardBackdropUrl ? { cardBackdropUrl } : {}),
    ...(logoUrl ? { logoUrl } : {}),
    ...(certification ? { certification } : {}),
    ...(tagline ? { tagline } : {}),
    ...(directors.length ? { director: directors.join(", ") } : {}),
    ...(genres.length ? { genres } : {}),
    ...(cast.length ? { cast } : {}),
    ...(typeof rating === "number" && Number.isFinite(rating) && rating >= 0 && rating <= 10 ? { rating } : {}),
    ...(originalTitle ? { originalTitle } : {}),
    ...(writers.length ? { writers } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(originalLanguage ? { originalLanguage } : {}),
    ...(studios.length ? { studios } : {}),
    ...(roles.length ? { roles } : {}),
    ...(favorite ? { favorite: true } : {}),
    ...(addedAt ? { addedAt } : {}),
    remoteArtUrls,
  };
}

const attemptedArtUrls = new Set<string>();

/** Forget which URLs were tried, so the next sharing session retries failures. Call when sharing stops. */
export function resetArtWarmAttempts(): void {
  attemptedArtUrls.clear();
}

/**
 * Background-download missing backdrops, card backdrops, PNG logos and cast photos into `cacheDir`. Returns at once;
 * the returned promise settles when the queue drains (tests await it, the host need not).
 * `isAlive()` is checked between downloads so stopping Web Sharing ends the warm-up.
 */
export function warmArtDiskCache(
  entries: Iterable<WebShareTmdbEntry>,
  cacheDir: string,
  isAlive: () => boolean,
  fetchImpl: typeof fetchPublicHttpsBuffer = fetchPublicHttpsBuffer,
): Promise<void> {
  const queue: string[] = [];
  const extraBackdrops: string[] = [];
  const castPhotos: string[][] = Array.from({ length: MAX_ROLES }, () => []);
  for (const entry of entries) {
    if (queue.length >= ART_WARM_MAX_PER_SESSION) break;
    let urls: WebShareRemoteArtUrls;
    try {
      urls = remoteArtUrlsFor(entry);
    } catch {
      continue;
    }
    for (const kind of WEB_SHARE_ART_KINDS) {
      const url = urls[kind];
      if (!url || attemptedArtUrls.has(url) || queue.length >= ART_WARM_MAX_PER_SESSION) continue;
      attemptedArtUrls.add(url);
      if (!findCachedArtFile(cacheDir, url)) queue.push(url);
    }
    for (let i = 1; i < urls.backdrops.length; i += 1) {
      const url = urls.backdrops[i];
      if (!url || attemptedArtUrls.has(url)) continue;
      extraBackdrops.push(url);
    }
    urls.cast.forEach((url, i) => {
      if (url && !attemptedArtUrls.has(url)) castPhotos[i].push(url);
    });
  }
  for (const url of extraBackdrops) {
    if (queue.length >= ART_WARM_MAX_PER_SESSION) break;
    if (attemptedArtUrls.has(url)) continue;
    attemptedArtUrls.add(url);
    if (!findCachedArtFile(cacheDir, url)) queue.push(url);
  }
  // Every movie's leads come before anyone's twelfth-billed, so a capped run still fills the visible row.
  let castQueued = 0;
  for (const url of castPhotos.flat()) {
    if (castQueued >= CAST_WARM_MAX_PER_SESSION) break;
    if (attemptedArtUrls.has(url)) continue;
    attemptedArtUrls.add(url);
    if (findCachedArtFile(cacheDir, url)) continue;
    queue.push(url);
    castQueued += 1;
  }
  if (queue.length === 0) return Promise.resolve();

  return (async () => {
    try {
      await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    } catch {
      return;
    }
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        if (!isAlive()) return;
        const url = queue[cursor++];
        try {
          const res = await fetchImpl(url, {
            maxBytes: MAX_ART_BYTES,
            timeoutMs: ART_WARM_TIMEOUT_MS,
            headers: { Accept: "image/jpeg,image/png,image/webp;q=0.9" },
          });
          if (!isAlive()) return;
          if (!res.ok || res.data.length === 0 || res.data.length > MAX_ART_BYTES) continue;
          const detected = sniffArtImageType(res.data);
          if (!detected) continue;
          const target = path.join(cacheDir, `${artFileStem(url)}.${detected.ext}`);
          const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
          try {
            await fs.promises.writeFile(tmp, res.data, { mode: 0o600 });
            await fs.promises.rename(tmp, target);
          } finally {
            await fs.promises.unlink(tmp).catch(() => undefined);
          }
        } catch {
          // Offline or blocked: the page falls back to posters and title text.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ART_WARM_CONCURRENCY, queue.length) }, () => worker()));
  })().catch(() => undefined);
}

function isSafeArtFileName(fileName: string): boolean {
  return /^[0-9a-f]{64}\.(?:jpg|png|webp)$/.test(fileName);
}

/** Reads one cached art file strictly inside `cacheDir` (realpath containment, size cap, magic bytes). */
export async function readCachedArtFile(
  cacheDir: string,
  fileName: string,
  maxBytes = MAX_ART_BYTES,
): Promise<WebShareArtImage | null> {
  if (!isSafeArtFileName(fileName)) return null;
  const cap = Math.max(1, maxBytes);
  let targetReal: string;
  let stat: fs.Stats;
  try {
    const cacheRoot = await fs.promises.realpath(cacheDir);
    targetReal = await fs.promises.realpath(path.join(cacheRoot, fileName));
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
  const detected = sniffArtImageType(data);
  return detected ? { contentType: detected.contentType, data } : null;
}

/**
 * The cached image for `/api/art/:movieId/:kind`. `entry` must be the shared entry the host resolved for
 * `movieId` (after share restrictions). Disk only: a missing image is null, never a fetch.
 */
export async function openCachedArt(
  movieId: string,
  kind: WebShareArtKind,
  entry: WebShareTmdbEntry | null | undefined,
  cacheDir: string = getWebShareArtCacheDir(),
): Promise<WebShareArtImage | null> {
  if (!entry || typeof movieId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(movieId) || !isWebShareArtKind(kind)) return null;
  let url: string | null;
  try {
    const urls = remoteArtUrlsFor(entry);
    const idxMatch = BACKDROP_INDEX_KIND_RE.exec(kind);
    const castMatch = CAST_KIND_RE.exec(kind);
    url = idxMatch ? (urls.backdrops[Number(idxMatch[1])] || null)
      : castMatch ? (urls.cast[Number(castMatch[1])] || null)
        : urls[kind as "backdrop" | "card-backdrop" | "logo"];
  } catch {
    return null;
  }
  const fileName = findCachedArtFile(cacheDir, url);
  return fileName ? readCachedArtFile(cacheDir, fileName) : null;
}
