/**
 * In-player Up Next suggestions and bounded poster loading.
 *
 * Runs strictly in the main process: ranks unwatched titles (putting the next episode first when
 * playing a TV show), fetches/sanitizes poster thumbnails in memory, and hands the sandboxed
 * native players only opaque IDs, bounded text, and bounded image bytes.
 */
import { formatEpisodeCode, makeShowKey, type EpisodeInfo } from "../shared/episodes";
import type { LibraryFilePayload, MovieFolders, MovieProgress } from "../shared/types";
import { getProgress } from "./cloud-sync";
import { getFolders, remotePathForCloudPath } from "./folders";
import { buildLibraryFilePayload, resolveDisplay } from "./media";
import { getResumePoint } from "./resume-position";
import { getLibrarySnapshot, getLocalLibraryItemsWithStatus } from "./store";
import { fetchPublicHttpsBuffer } from "./url-pipe";

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_DAYS = 30;
const WEIGHTS = { collection: 4.5, director: 4, resume: 3, genre: 1.5, genreCap: 3, recent: 2, favorite: 0.5 };

export const MAX_UP_NEXT_ITEMS = 5;
export const UP_NEXT_AUTOPLAY_SEC = 10;
export const MAX_POSTER_FETCH_BYTES = 2 * 1024 * 1024;
/** Keeps base64 IPC payloads ≤ 32 KiB per poster on both Windows mpv IPC and macOS JSON-RPC. */
export const MAX_POSTER_IPC_BYTES = 24 * 1024;
const POSTER_FETCH_TIMEOUT_MS = 4_000;
const POSTER_TARGET_WIDTH = 160;
const POSTER_MAX_HEIGHT = 240;
const POSTER_CACHE_LIMIT = 40;

export interface UpNextCandidate {
  path: string;
  name?: string;
  title?: string;
  year?: string;
  isVideo?: boolean;
  archived?: boolean;
  missingOnDrive?: boolean;
  missingOnDisk?: boolean;
  favorite?: boolean;
  modTime?: string;
  poster?: string | null;
  progress?: MovieProgress | null;
  genres?: string[];
  directors?: string[];
  facets?: { genres?: string[]; directors?: string[] };
  episode?: EpisodeInfo | null;
}

export interface RankedUpNextEntry {
  kind: "episode" | "movie";
  movie: UpNextCandidate;
  score: number;
  title: string;
  subtitle: string;
  reason: string;
}

/** Main-side record for one Up Next card; `path` and `posterUrl` never leave the main process. */
export interface UpNextItem {
  id: string;
  path: string;
  kind: "episode" | "movie";
  title: string;
  subtitle: string;
  posterUrl: string | null;
}

/** Bounded fields safe to send to a sandboxed native player. */
export interface UpNextPlayerCard {
  id: string;
  kind: "episode" | "movie";
  title: string;
  subtitle: string;
}

const normalize = (value: unknown): string => String(value || "").trim().toLowerCase();
const listOf = (value: unknown): string[] => (Array.isArray(value) ? value.map(normalize).filter(Boolean) : []);

function cleanLabel(value: unknown, maxLen: number): string {
  return String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function titleOf(movie: UpNextCandidate): string {
  return cleanLabel(movie.title || movie.name || movie.path, 120);
}

function inProgress(progress: MovieProgress | null | undefined): boolean {
  if (!progress || progress.watched) return false;
  return getResumePoint(progress) > 0;
}

function foldersOf(relPath: string | undefined, folders: MovieFolders): Array<{ id: string; name: string }> {
  if (!relPath) return [];
  const isRemote = relPath.startsWith("remote/");
  const out: Array<{ id: string; name: string }> = [];
  for (const [id, folder] of Object.entries(folders || {})) {
    if (!Array.isArray(folder?.paths)) continue;
    const match = folder.paths.includes(relPath)
      || (isRemote && folder.paths.some((p) => p && !p.startsWith("remote/") && !p.startsWith("@local/") && remotePathForCloudPath(p) === relPath));
    if (match) {
      out.push({ id, name: folder.name || "" });
    }
  }
  return out;
}

function isAvailableVideo(movie: UpNextCandidate | null | undefined): movie is UpNextCandidate {
  if (!movie || !movie.path) return false;
  if (movie.isVideo === false || movie.archived || movie.missingOnDrive || movie.missingOnDisk) return false;
  return true;
}

function eligibleMovie(movie: UpNextCandidate, current: UpNextCandidate | null | undefined): boolean {
  if (!isAvailableVideo(movie) || movie.path === current?.path) return false;
  if (movie.episode && typeof movie.episode === "object") return false;
  return !movie.progress?.watched;
}

function episodeSort(a: UpNextCandidate, b: UpNextCandidate): number {
  const ea = a.episode!;
  const eb = b.episode!;
  // Regular seasons first (1, 2, ...), specials (season 0) last.
  const sa = ea.season === 0 ? Number.MAX_SAFE_INTEGER : ea.season;
  const sb = eb.season === 0 ? Number.MAX_SAFE_INTEGER : eb.season;
  return sa - sb || ea.episode - eb.episode || a.path.localeCompare(b.path);
}

function sameShow(a: EpisodeInfo, b: EpisodeInfo, yearedSingle: Map<string, string>): boolean {
  const keyA = a.showYear ? a.showKey : (yearedSingle.get(makeShowKey(a.show)) ?? a.showKey);
  const keyB = b.showYear ? b.showKey : (yearedSingle.get(makeShowKey(b.show)) ?? b.showKey);
  return keyA === keyB;
}

/**
 * Finds the next unwatched episode after `current` in the same show (mirroring shows.js):
 * regular seasons first when `current` is a regular episode, otherwise the full episode list.
 */
export function findNextEpisode(
  current: UpNextCandidate | null | undefined,
  movies: readonly UpNextCandidate[],
): UpNextCandidate | null {
  const ep = current?.episode;
  if (!ep || typeof ep !== "object") return null;

  // Match shows.js: a yearless episode joins the single yeared show of the same name.
  const yearedKeysByBase = new Map<string, Set<string>>();
  for (const m of movies) {
    if (!isAvailableVideo(m) || !m.episode?.showYear) continue;
    const base = makeShowKey(m.episode.show);
    let set = yearedKeysByBase.get(base);
    if (!set) { set = new Set(); yearedKeysByBase.set(base, set); }
    set.add(m.episode.showKey);
  }
  const yearedSingle = new Map<string, string>();
  for (const [base, set] of yearedKeysByBase) {
    if (set.size === 1) yearedSingle.set(base, [...set][0]);
  }

  const showEpisodes = movies
    .filter((m) => isAvailableVideo(m) && m.episode && sameShow(m.episode, ep, yearedSingle))
    .sort(episodeSort);
  if (showEpisodes.length < 2) return null;

  const regular = showEpisodes.filter((m) => m.episode!.season !== 0);
  const order = regular.length && ep.season !== 0 ? regular : showEpisodes;
  const idx = order.findIndex((m) => m.path === current!.path);
  if (idx >= 0) {
    const after = order.slice(idx + 1).find((m) => !m.progress?.watched);
    if (after) return after;
  }
  // Fallback: first in-progress episode in the show, else first unwatched regular/any episode other than current.
  const pool = order.filter((m) => m.path !== current!.path);
  const resumed = pool.find((m) => inProgress(m.progress));
  if (resumed) return resumed;
  return pool.find((m) => !m.progress?.watched)
    ?? showEpisodes.find((m) => m.path !== current!.path && !m.progress?.watched)
    ?? null;
}

function episodeCardText(ep: EpisodeInfo): { title: string; subtitle: string } {
  const code = formatEpisodeCode(ep);
  const title = ep.episodeTitle
    ? cleanLabel(`${code} · ${ep.episodeTitle}`, 100)
    : cleanLabel(`${ep.show} · ${code}`, 100);
  return { title, subtitle: "Next episode" };
}

/**
 * Ranks unwatched movie suggestions for the item that is ending.
 */
export function rankUpNext(
  current: UpNextCandidate | null | undefined,
  movies: readonly UpNextCandidate[],
  options: { folders?: MovieFolders; now?: number; limit?: number } = {},
): RankedUpNextEntry[] {
  const folders = options.folders ?? {};
  const now = options.now ?? Date.now();
  const limit = options.limit ?? MAX_UP_NEXT_ITEMS;
  const currentFolders = new Set(foldersOf(current?.path, folders).map((f) => f.id));
  const currentDirectors = new Set(listOf(current?.directors?.length ? current.directors : current?.facets?.directors));
  const currentGenres = new Set(listOf(current?.genres?.length ? current.genres : current?.facets?.genres));

  const scored: Array<RankedUpNextEntry & { added: number }> = [];
  for (const movie of movies || []) {
    if (!eligibleMovie(movie, current)) continue;
    const signals: Array<[number, string]> = [];
    const sharedFolder = foldersOf(movie.path, folders).find((folder) => currentFolders.has(folder.id));
    if (sharedFolder) signals.push([WEIGHTS.collection, sharedFolder.name ? `In ${sharedFolder.name}` : "Same collection"]);
    const movieDirectors = movie.directors?.length ? movie.directors : movie.facets?.directors;
    const movieGenres = movie.genres?.length ? movie.genres : movie.facets?.genres;
    if (listOf(movieDirectors).some((name) => currentDirectors.has(name))) signals.push([WEIGHTS.director, "Same director"]);
    const genres = (Array.isArray(movieGenres) ? movieGenres : []).filter((genre) => currentGenres.has(normalize(genre)));
    if (genres.length) signals.push([Math.min(WEIGHTS.genreCap, genres.length * WEIGHTS.genre), String(genres[0])]);
    if (inProgress(movie.progress)) signals.push([WEIGHTS.resume, "Continue watching"]);
    const added = Date.parse(movie.modTime || "");
    const ageDays = Number.isFinite(added) ? (now - added) / DAY_MS : Infinity;
    if (ageDays >= 0 && ageDays < RECENT_DAYS) signals.push([WEIGHTS.recent * (1 - ageDays / RECENT_DAYS), "Recently added"]);
    if (movie.favorite) signals.push([WEIGHTS.favorite, "Favorite"]);
    const score = signals.reduce((sum, [weight]) => sum + weight, 0);
    const strongest = signals.slice().sort((a, b) => b[0] - a[0])[0];
    const reason = strongest ? strongest[1] : "Unwatched";
    const year = cleanLabel(movie.year, 8);
    const subtitle = cleanLabel(year ? `${year} · ${reason}` : reason, 80);
    scored.push({
      kind: "movie",
      movie,
      score,
      title: titleOf(movie),
      subtitle,
      reason,
      added: Number.isFinite(added) ? added : 0,
    });
  }
  scored.sort((a, b) => b.score - a.score || b.added - a.added || a.title.localeCompare(b.title));
  return scored.slice(0, Math.max(0, limit)).map(({ added: _added, ...entry }) => entry);
}

/** Builds the ordered Up Next cards: next episode first (when one exists), then ranked suggestions. */
export function buildUpNext(
  current: UpNextCandidate | null | undefined,
  movies: readonly UpNextCandidate[],
  options: { folders?: MovieFolders; now?: number; limit?: number } = {},
): RankedUpNextEntry[] {
  const limit = Math.max(0, options.limit ?? MAX_UP_NEXT_ITEMS);
  if (limit === 0) return [];
  const nextEp = findNextEpisode(current, movies);
  const lead: RankedUpNextEntry | null = nextEp && nextEp.episode
    ? {
        kind: "episode",
        movie: nextEp,
        score: Number.POSITIVE_INFINITY,
        ...episodeCardText(nextEp.episode),
        reason: `Next episode · ${formatEpisodeCode(nextEp.episode)}`,
      }
    : null;
  const rest = rankUpNext(
    current,
    (movies || []).filter((m) => m.path !== lead?.movie.path),
    { ...options, limit: lead ? limit - 1 : limit },
  );
  return lead ? [lead, ...rest] : rest;
}

function candidateFromPayload(file: LibraryFilePayload): UpNextCandidate {
  const display = resolveDisplay(file.path, file.name);
  return {
    path: file.path,
    name: file.name,
    title: display.title,
    year: display.year,
    isVideo: file.isVideo,
    archived: file.archived,
    missingOnDisk: file.missingOnDisk,
    favorite: file.favorite,
    modTime: file.modTime,
    poster: file.poster,
    progress: getProgress(file.path),
    genres: file.genres,
    directors: file.directors,
    facets: file.facets,
    episode: file.episode,
  };
}

/** Reads the current Drive + local library snapshot and returns up to `limit` Up Next items. */
export function buildUpNextItemsForPath(relPath: string | undefined, limit = MAX_UP_NEXT_ITEMS): UpNextItem[] {
  if (!relPath) return [];
  const candidates: UpNextCandidate[] = [];
  for (const item of getLibrarySnapshot().files) {
    const { file } = buildLibraryFilePayload(item, { source: "drive" });
    candidates.push(candidateFromPayload(file));
  }
  for (const local of getLocalLibraryItemsWithStatus()) {
    const { file } = buildLibraryFilePayload(
      { Path: local.path, Name: local.name, Size: local.size, ModTime: local.modTime, MimeType: local.mimeType },
      { source: "local", localPath: local.localPath, missingOnDisk: local.missingOnDisk },
    );
    candidates.push(candidateFromPayload(file));
  }
  const current = candidates.find((c) => c.path === relPath) ?? { path: relPath };
  const ranked = buildUpNext(current, candidates, { folders: getFolders(), limit });
  return ranked.map((entry, index) => ({
    id: String(index),
    path: entry.movie.path,
    kind: entry.kind,
    title: cleanLabel(entry.title, 100),
    subtitle: cleanLabel(entry.subtitle, 80),
    posterUrl: typeof entry.movie.poster === "string" && entry.movie.poster.trim() ? entry.movie.poster.trim() : null,
  }));
}

export function toPlayerUpNextCards(items: readonly UpNextItem[]): UpNextPlayerCard[] {
  return items.slice(0, MAX_UP_NEXT_ITEMS).map(({ id, kind, title, subtitle }) => ({
    id: cleanLabel(id, 16),
    kind,
    title: cleanLabel(title, 100),
    subtitle: cleanLabel(subtitle, 80),
  }));
}

// --- Bounded in-memory poster fetching & sanitization ------------------------------------------

const posterCache = new Map<string, string | null>();

function cachePoster(url: string, base64: string | null): void {
  if (posterCache.has(url)) posterCache.delete(url);
  posterCache.set(url, base64);
  while (posterCache.size > POSTER_CACHE_LIMIT) {
    const oldest = posterCache.keys().next().value;
    if (oldest === undefined) break;
    posterCache.delete(oldest);
  }
}

/** Downsizes TMDB poster URLs to w185 before fetching; rejects non-HTTPS URLs. */
export function normalizeUpNextPosterUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== "https:") return null;
  if (parsed.hostname === "image.tmdb.org" && /^\/t\/p\/(?:w\d+|original)\//.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/^\/t\/p\/(?:w\d+|original)\//, "/t/p/w185/");
  }
  return parsed.toString();
}

function isJpegOrPng(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return true;
  return false;
}

type NativeImageModule = {
  createFromBuffer: (buf: Buffer) => {
    isEmpty: () => boolean;
    getSize: () => { width: number; height: number };
    resize: (opts: { width?: number; height?: number; quality?: "good" | "better" | "best" }) => {
      toJPEG: (quality: number) => Buffer;
    };
    toJPEG: (quality: number) => Buffer;
  };
};

function loadNativeImage(): NativeImageModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { nativeImage?: NativeImageModule };
    return electron?.nativeImage && typeof electron.nativeImage.createFromBuffer === "function"
      ? electron.nativeImage
      : null;
  } catch {
    return null;
  }
}

/**
 * Validates and re-encodes remote poster bytes into a bounded JPEG (≤ 24 KiB raw) safe to pass
 * to the sandboxed native player. Returns a base64 string or null if invalid/oversized.
 */
export function sanitizeUpNextPosterBytes(
  raw: Buffer,
  nativeImageOverride?: NativeImageModule | null,
): string | null {
  if (!Buffer.isBuffer(raw) || raw.length < 16 || raw.length > MAX_POSTER_FETCH_BYTES) return null;
  const ni = nativeImageOverride === undefined ? loadNativeImage() : nativeImageOverride;
  if (ni) {
    try {
      const img = ni.createFromBuffer(raw);
      if (img.isEmpty()) return null;
      const { width, height } = img.getSize();
      if (width <= 0 || height <= 0) return null;
      const scale = Math.min(1, POSTER_TARGET_WIDTH / width, POSTER_MAX_HEIGHT / height);
      const resized = scale < 1
        ? img.resize({ width: Math.max(1, Math.round(width * scale)), quality: "good" })
        : img;
      for (const quality of [78, 60, 45]) {
        const jpeg = resized.toJPEG(quality);
        if (jpeg.length > 0 && jpeg.length <= MAX_POSTER_IPC_BYTES) {
          return jpeg.toString("base64");
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  // Headless fallback without Electron's nativeImage: accept only already-small valid JPEG/PNG.
  if (!isJpegOrPng(raw) || raw.length > MAX_POSTER_IPC_BYTES) return null;
  return raw.toString("base64");
}

/** Fetches, validates, resizes, and caches a poster as bounded base64 for the native player. */
export async function fetchUpNextPosterBase64(
  posterUrl: string | null | undefined,
  options: {
    fetcher?: (url: string) => Promise<{ ok: boolean; data: Buffer }>;
    nativeImage?: NativeImageModule | null;
  } = {},
): Promise<string | null> {
  const url = normalizeUpNextPosterUrl(posterUrl);
  if (!url) return null;
  if (!options.fetcher && posterCache.has(url)) return posterCache.get(url) ?? null;
  try {
    const res = options.fetcher
      ? await options.fetcher(url)
      : await fetchPublicHttpsBuffer(url, {
          maxBytes: MAX_POSTER_FETCH_BYTES,
          timeoutMs: POSTER_FETCH_TIMEOUT_MS,
          headers: { Accept: "image/jpeg,image/png,image/webp,*/*;q=0.5" },
        });
    if (!res.ok || !Buffer.isBuffer(res.data)) {
      if (!options.fetcher) cachePoster(url, null);
      return null;
    }
    const base64 = sanitizeUpNextPosterBytes(res.data, options.nativeImage);
    if (!options.fetcher) cachePoster(url, base64);
    return base64;
  } catch {
    return null;
  }
}
