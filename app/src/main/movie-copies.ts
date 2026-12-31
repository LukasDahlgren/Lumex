// Smaller copies of cloud movies, for downloading to a phone. Each is a hidden MP4 next to its movie in
// the encrypted remote (`.lumex-copy-1080p-<movie name>.mp4`), never a library entry of its own.
import path from "node:path";
import { MOVIE_COPY_KINDS, type DownloadQuality, type MovieCopy, type MovieCopyKind } from "../shared/types";
import { getMovieCopiesPath } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import type { ValidatedRemuxStreams } from "./remux-input";

export interface StoredMovieCopy extends MovieCopy {
  path: string;
  modTime: string;
}

type CopyFile = Pick<StoredMovieCopy, "path" | "size" | "modTime">;

export const MOVIE_COPY_LABELS: Record<MovieCopyKind, string> = { "1080p": "1080p", "4k": "4K" };

const COPY_FILE = /^\.lumex-copy-(1080p|4k)-(.+)\.mp4$/;

/** Video targets for HEVC. Movies already near or below them get less; see fitMovieCopyQuality. */
const COPY_QUALITY: Record<MovieCopyKind, DownloadQuality> = {
  "1080p": { resolution: "1080p", videoKbps: 5000, mp4: true },
  "4k": { resolution: "source", videoKbps: 15_000, mp4: true },
};

export function isMovieCopyKind(value: unknown): value is MovieCopyKind {
  return typeof value === "string" && (MOVIE_COPY_KINDS as readonly string[]).includes(value);
}

/** The valid, distinct kinds in a request; anything else is ignored. */
export function parseMovieCopyKinds(value: unknown): MovieCopyKind[] {
  return Array.isArray(value) ? MOVIE_COPY_KINDS.filter((kind) => value.includes(kind)) : [];
}

/** A movie without its extension: cleaning can turn an .mp4 into an .mkv, and its copies stay valid. */
export function movieCopyKey(relPath: string): string {
  const { dir, name } = path.posix.parse(relPath);
  return dir ? `${dir}/${name}` : name;
}

export function sameMovieKey(a: string, b: string): boolean {
  return movieCopyKey(a) === movieCopyKey(b);
}

export function movieCopyPath(moviePath: string, kind: MovieCopyKind): string {
  const { dir, name } = path.posix.parse(moviePath);
  return `${dir ? `${dir}/` : ""}.lumex-copy-${kind}-${name}.mp4`;
}

export function parseMovieCopyPath(relPath: string): { key: string; kind: MovieCopyKind } | null {
  const { dir, base } = path.posix.parse(relPath);
  const match = COPY_FILE.exec(base);
  return match ? { key: dir ? `${dir}/${match[2]}` : match[2], kind: match[1] as MovieCopyKind } : null;
}

export function isMovieCopyPath(relPath: string): boolean {
  return parseMovieCopyPath(relPath) !== null;
}

let copies: Map<string, StoredMovieCopy[]> | undefined;

function index(list: Iterable<CopyFile>): Map<string, StoredMovieCopy[]> {
  const out = new Map<string, StoredMovieCopy[]>();
  for (const { path: copyPath, size, modTime } of list) {
    const parsed = typeof copyPath === "string" ? parseMovieCopyPath(copyPath) : null;
    if (!parsed || !Number.isSafeInteger(size) || size <= 0) continue;
    const others = (out.get(parsed.key) ?? []).filter((copy) => copy.kind !== parsed.kind);
    out.set(parsed.key, [...others, { kind: parsed.kind, path: copyPath, size, modTime: String(modTime ?? "") }]);
  }
  return out;
}

function all(): Map<string, StoredMovieCopy[]> {
  if (!copies) {
    const saved = readJsonFile<unknown>(getMovieCopiesPath());
    copies = index(Array.isArray(saved) ? saved.filter((entry) => entry && typeof entry === "object") : []);
  }
  return copies;
}

/** Replaces the known copies, for example with those found by a full cloud listing. */
export function setMovieCopies(list: Iterable<CopyFile>): void {
  const before = JSON.stringify([...all().values()].flat());
  copies = index(list);
  const known = [...copies.values()].flat();
  if (JSON.stringify(known) !== before) writeJsonAtomic(getMovieCopiesPath(), known);
}

/** A movie's finished copies, smallest kind first. */
export function getMovieCopies(moviePath: string): StoredMovieCopy[] {
  const found = all().get(movieCopyKey(moviePath)) ?? [];
  return MOVIE_COPY_KINDS.flatMap((kind) => found.filter((copy) => copy.kind === kind));
}

export function addMovieCopy(copy: CopyFile): void {
  setMovieCopies([...[...all().values()].flat().filter((entry) => entry.path !== copy.path), copy]);
}

export function forgetMovieCopy(copyPath: string): void {
  const known = [...all().values()].flat();
  if (known.some((entry) => entry.path === copyPath)) setMovieCopies(known.filter((entry) => entry.path !== copyPath));
}

export function movieCopyQuality(kind: MovieCopyKind): DownloadQuality {
  return { ...COPY_QUALITY[kind] };
}

/** Keeps a copy meaningfully smaller than its movie, once the movie's streams are known. */
export function fitMovieCopyQuality(quality: DownloadQuality, streams: ValidatedRemuxStreams, inputBytes?: number): DownloadQuality {
  const { width = 0, height = 0 } = streams.video[0] ?? {};
  if (quality.resolution === "source" && width <= 1920 && height <= 1088) {
    throw new Error("This movie is not 4K. Make a 1080p copy instead.");
  }
  if (!inputBytes || !streams.duration) return quality;
  const sourceKbps = inputBytes * 8 / streams.duration / 1000;
  const most = Math.max(500, Math.round(sourceKbps * 0.75 / 100) * 100);
  return { ...quality, videoKbps: Math.min(quality.videoKbps, most) };
}
