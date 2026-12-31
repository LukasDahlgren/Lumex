/**
 * Standardizes messy filenames on Google Drive (and local libraries) using TMDB + the optional
 * local text LLM (via `media-ai`), verifies every match against TMDB (including runtime sanity
 * checks), renames files into a clean standardized format, and clears redundant manual overrides.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveEpisode } from "../shared/episodes";
import type {
  MediaClassification,
  MovieOverride,
  TitleReviewCandidate,
  TitleReviewItem,
  TitleReviewState,
  TitleReviewSuggestion,
  TitleScanSummary,
} from "../shared/types";
import { renamePlayback } from "./cloud-sync";
import { getTitleReviewPath } from "./config";
import { followDeepCleanRename } from "./jobs";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { isLabEnabled, labDisabledError, onLabsChanged } from "./labs";
import {
  createMediaAiClient,
  MediaAiError,
  type LlmTitleCandidate,
  type MediaAiClient,
} from "./media-ai-client";
import { probeTitleHeader, type TitleHeaderHint } from "./media-probe";
import { makePosterKey, parseTitle } from "./media-title";
import { renameActivePlayback } from "./player";
import { renameRemoteMovie } from "./rclone";
import {
  getLibrarySnapshot,
  getLocalLibraryEntry,
  getLocalLibraryItemsWithStatus,
  getOverride,
  getPosterEntry,
  isLumexTempPath,
  isVideoItem,
  lookupMetaCached,
  migrateMetaCachePath,
  renameLocalLibraryItem,
  renameOverridePath,
  updateOverride,
} from "./store";
import { bestMovieTitleMatches, getTmdbJson, tmdbImagePath, tmdbNumber, tmdbRecords } from "./tmdb-client";

const EDITION_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:director'?s?\s*cut|dc)\b/i, "Director's Cut"],
  [/\bfinal\s*cut\b/i, "Final Cut"],
  [/\bextended(?:\s+cut|\s+edition)?\b/i, "Extended"],
  [/\b(?:theatrical(?:\s+cut)?|tc)\b/i, "Theatrical"],
  [/\bopen\s*matte\b/i, "Open Matte"],
  [/\bunrated\b/i, "Unrated"],
  [/\bspecial\s*edition\b/i, "Special Edition"],
  [/\bcollector'?s?\s*edition\b/i, "Collector's Edition"],
  [/\bultimate\s*edition\b/i, "Ultimate Edition"],
  [/\bcriterion\b/i, "Criterion"],
  [/\bremaster(?:ed)?\b/i, "Remastered"],
  [/\buncut\b/i, "Uncut"],
  [/\bredux\b/i, "Redux"],
  [/\bimax\b/i, "IMAX"],
  [/\bworkprint\b/i, "Workprint"],
  [/\bassembly\s*cut\b/i, "Assembly Cut"],
];

const EDITION_RE =
  /\b(?:director'?s?\s*cut|final\s*cut|extended(?:\s+cut|\s+edition)?|theatrical(?:\s+cut)?|open\s*matte|unrated|special\s*edition|collector'?s?\s*edition|ultimate\s*edition|criterion|remaster(?:ed)?|uncut|redux|imax|tc|dc|workprint|assembly\s*cut)\b/i;

const NOISY_TITLE_RE =
  /(?:\b(?:rip|xvid|divx|cam|ts|hdcam|telesync|dvdscr|web|bluray|bdrip|remux|internal|readnfo|sample)\b|[\[\]{}()])/i;

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;

const MAX_LISTED_FAILURES = 50;
const VERIFIED_CONFIDENCE = 0.85;
const THINKING_THRESHOLD = 0.75;
const SCAN_CONCURRENCY = 4;
const RENAME_CONCURRENCY = 5;

export interface TitleLibraryFile {
  path: string;
  name: string;
  size: number;
  modTime: string;
  localPath?: string;
}

export interface TitleMediaMetaHint {
  height?: number | null;
  resolution?: string | null;
  hdr?: string | null;
}

export interface TitleOverrideHint {
  title?: string;
  year?: string;
  media?: MediaClassification;
}

export interface TmdbLookupCandidate {
  tmdbId: number;
  kind: "movie" | "tv";
  title: string;
  originalTitle?: string;
  year: string;
  posterUrl: string;
  runtimeMin?: number;
}

export interface TitleTmdbApi {
  searchMovies(query: string, year?: string): Promise<TmdbLookupCandidate[]>;
  searchTv(query: string, year?: string): Promise<TmdbLookupCandidate[]>;
  getDetails(kind: "movie" | "tv", tmdbId: number): Promise<TmdbLookupCandidate | null>;
}

type LlmClient = Pick<MediaAiClient, "health" | "parseTitleWithLlm">;

export interface TitleFixerDeps {
  store(): TitleReviewStore;
  files(): TitleLibraryFile[];
  hasOverrideTitle(relPath: string): boolean;
  overrideHint?(relPath: string): TitleOverrideHint | undefined;
  hasPosterMatch(title: string, year: string): boolean;
  runtimeSec(file: TitleLibraryFile): number | undefined;
  mediaMeta?(file: TitleLibraryFile): TitleMediaMetaHint | undefined;
  audioLanguages?(file: TitleLibraryFile): string[] | undefined;
  probeHeader?(file: TitleLibraryFile, signal: AbortSignal): Promise<TitleHeaderHint | null>;
  client(): LlmClient;
  tmdb: TitleTmdbApi;
  applyOverride(
    relPath: string,
    choice: TitleReviewCandidate & { season?: number; episode?: number },
  ): Promise<void> | void;
  isEnabled?: () => boolean;
}

// ---------- helpers ----------

export function extractParentFolders(relPath: string, localPath?: string): string[] {
  const raw = (localPath || relPath || "").replace(/\\/g, "/");
  const parts = raw.split("/").filter(Boolean);
  // Drop filename and root/drive/generic markers.
  parts.pop();
  return parts
    .filter((seg) => !/^(?:@local|[a-z]:|users|home|volumes|mnt|media|movies|films|tv|shows|downloads|library)$/i.test(seg))
    .slice(-3);
}

/** Strips common edition phrases so an initial TMDB search can still return candidates for the LLM. */
export function stripEditionWords(title: string): string {
  return title
    .replace(new RegExp(EDITION_RE.source, "gi"), " ")
    .replace(/[\s\-–—._()[\]]+/g, " ")
    .trim();
}

/** Normalizes an edition string (from filename or LLM) into clean canonical casing. */
export function normalizeEdition(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const spaced = raw.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  for (const [pattern, label] of EDITION_PATTERNS) {
    if (pattern.test(spaced)) return label;
  }
  return spaced.replace(/[\\/?*<>|":\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || undefined;
}

/** Extracts a recognized edition tag (Director's Cut, IMAX, Final Cut, etc.) from a filename. */
export function extractEditionFromFilename(filename: string): string | undefined {
  const base = (filename || "").replace(VIDEO_EXT_RE, "").replace(/[._]+/g, " ");
  for (const [pattern, label] of EDITION_PATTERNS) {
    if (pattern.test(base)) return label;
  }
  return undefined;
}

/** Extracts ordered resolution, HDR/DV, and source/format tags from media metadata and filename. */
export function extractMediaTags(filename: string, meta?: TitleMediaMetaHint): string[] {
  const base = (filename || "").replace(VIDEO_EXT_RE, "");
  const spaced = base.replace(/[._]+/g, " ");
  const tags: string[] = [];

  // 1. Resolution (prefer probed metadata, fall back to filename)
  let res = "";
  const height = typeof meta?.height === "number" && meta.height > 0 ? meta.height : 0;
  const metaRes = (meta?.resolution || "").toLowerCase();
  if (height >= 2000 || /2160|4k|uhd/.test(metaRes)) res = "2160p";
  else if (height >= 1000 || /1080/.test(metaRes)) res = "1080p";
  else if (height >= 700 || /720/.test(metaRes)) res = "720p";
  else if (height >= 450 || /480/.test(metaRes)) res = "480p";
  else if (/\b(?:2160p|4k|uhd)\b/i.test(spaced)) res = "2160p";
  else if (/\b1080[pi]\b/i.test(spaced)) res = "1080p";
  else if (/\b720p\b/i.test(spaced)) res = "720p";
  else if (/\b480p\b/i.test(spaced)) res = "480p";
  if (res) tags.push(res);

  // 2. HDR / Dolby Vision (combine metadata + filename)
  const hdrCombined = `${meta?.hdr || ""} ${spaced}`;
  const hasDv = /\b(?:dv|dovi|dolby[\s-]*vision)\b/i.test(hdrCombined);
  const hasHdr10Plus = /\bhdr10(?:\+|plus|p\b)/i.test(hdrCombined);
  const hasHdr10 = !hasHdr10Plus && /\bhdr10\b/i.test(hdrCombined);
  const hasHdr = !hasHdr10Plus && !hasHdr10 && /\bhdr\b/i.test(hdrCombined);
  if (hasDv) tags.push("DV");
  if (hasHdr10Plus) tags.push("HDR10+");
  else if (hasHdr10) tags.push("HDR10");
  else if (hasHdr) tags.push("HDR");

  // 3. Source / format (from filename)
  const hasBluRay = /\b(?:blu-?ray|bdrip|brrip)\b/i.test(spaced) || /\buhd[\s._-]+br\b/i.test(base);
  const hasRemux = /\bremux\b/i.test(spaced);
  if (hasBluRay && hasRemux) tags.push("BluRay REMUX");
  else if (hasRemux) tags.push("REMUX");
  else if (hasBluRay) tags.push("BluRay");
  else if (/\bweb[\s-]?dl\b/i.test(spaced)) tags.push("WEB-DL");
  else if (/\bwebrip\b/i.test(spaced)) tags.push("WEBRip");
  else if (/\bhdtv\b/i.test(spaced)) tags.push("HDTV");
  else if (/\bdvdrip\b/i.test(spaced)) tags.push("DVDRip");

  return tags;
}

/** Sanitizes a TMDB title into a safe cross-platform filename stem. */
function sanitizeTitleForFilename(title: string): string {
  return title
    .replace(/:\s+/g, " - ")
    .replace(/[:\\/?*<>|"\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/[\s.]+$/g, "")
    .trim();
}

/**
 * Formats a standardized, cross-platform filename that `parseTitle` and `resolveEpisode` parse
 * cleanly without needing manual overrides:
 *   Movie: `Title (2023) - Director's Cut [2160p DV BluRay REMUX].mkv`
 *   TV:    `Show (2022) - S02E08 [2160p DV WEB-DL].mkv`
 */
export function formatStandardFilename(input: {
  kind: "movie" | "tv";
  title: string;
  year?: string;
  edition?: string;
  season?: number;
  episode?: number;
  tags?: readonly string[];
  originalFilename: string;
}): string {
  const extMatch = VIDEO_EXT_RE.exec(input.originalFilename || "");
  const ext = extMatch ? extMatch[0].toLowerCase() : ".mkv";
  const safeTitle = sanitizeTitleForFilename(input.title);
  if (!safeTitle) return input.originalFilename;

  const yearPart = input.year && /^(?:19|20)\d{2}$/.test(input.year) ? ` (${input.year})` : "";
  let stem = `${safeTitle}${yearPart}`;

  if (input.kind === "tv" && input.season !== undefined && input.episode !== undefined) {
    const ep = `S${String(input.season).padStart(2, "0")}E${String(input.episode).padStart(2, "0")}`;
    stem = `${stem} - ${ep}`;
  }

  const edition = normalizeEdition(input.edition);
  if (edition && !safeTitle.toLowerCase().includes(edition.toLowerCase())) {
    stem = `${stem} - ${edition}`;
  }

  const cleanTags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
  if (cleanTags.length) {
    stem = `${stem} [${cleanTags.join(" ")}]`;
  }

  return `${stem}${ext}`;
}

/** True when a filename already follows the standardized `Title (YYYY)... [Tags].ext` convention. */
export function isStandardizedFilename(filename: string): boolean {
  const match = VIDEO_EXT_RE.exec(filename || "");
  if (!match) return false;
  const stem = filename.slice(0, -match[0].length);
  // Release-dot style names (e.g. `Oppenheimer.2023.UHD...`) are never standardized.
  if (/\.[A-Za-z0-9]{2,}\.[A-Za-z0-9]{2,}/.test(stem) || /_/.test(stem)) return false;
  // Movie: `Title (2023)`, optional ` - Edition`, optional ` [Tags]`
  const movieRe = /^[^[\]]+\s+\((?:19|20)\d{2}\)(?:\s+-\s+[^[\]]+)?(?:\s+\[[A-Za-z0-9+ -]+\])?$/;
  // TV: `Show (2022) - S02E08` (year optional), optional ` [Tags]`
  const tvRe = /^[^[\]]+(?:\s+\((?:19|20)\d{2}\))?\s+-\s+S\d{2,}E\d{2,}(?:\s+\[[A-Za-z0-9+ -]+\])?$/;
  return movieRe.test(stem) || tvRe.test(stem);
}

export function evaluateRuntimeMatch(
  kind: "movie" | "tv",
  fileRuntimeSec: number | undefined,
  tmdbRuntimeMin: number | undefined,
  edition?: string,
): "good" | "close" | "mismatch" | undefined {
  if (kind !== "movie" || !fileRuntimeSec || fileRuntimeSec <= 0 || !tmdbRuntimeMin || tmdbRuntimeMin <= 0) {
    return undefined;
  }
  const fileMin = Math.round(fileRuntimeSec / 60);
  const diff = Math.abs(fileMin - tmdbRuntimeMin);
  const maxGood = edition
    ? Math.max(20, Math.round(tmdbRuntimeMin * 0.2))
    : Math.max(12, Math.round(tmdbRuntimeMin * 0.12));
  if (diff <= maxGood) return "good";
  const maxClose = Math.max(30, Math.round(tmdbRuntimeMin * 0.25));
  if (diff <= maxClose) return "close";
  return "mismatch";
}

/** Decides whether a file's parsed title needs the local LLM to disambiguate it. */
export function needsLlmTitleFix(input: {
  filename: string;
  parsedTitle: string;
  parsedYear: string;
  hasOverrideTitle: boolean;
  hasPosterMatch: boolean;
  tmdbHits: readonly TmdbLookupCandidate[];
}): { needed: boolean; reason?: string } {
  if (input.hasOverrideTitle && isStandardizedFilename(input.filename)) return { needed: false };
  const title = input.parsedTitle.trim();
  if (!title) return { needed: true, reason: "empty title" };
  if (EDITION_RE.test(title)) return { needed: true, reason: "edition tag in title" };
  if (NOISY_TITLE_RE.test(title)) return { needed: true, reason: "release tags left in title" };
  if (title.length <= 4 && !input.parsedYear && !input.hasPosterMatch) {
    return { needed: true, reason: "short cryptic filename" };
  }
  if (!input.tmdbHits.length) return { needed: true, reason: "no TMDB match" };
  const exact = bestMovieTitleMatches([...input.tmdbHits], title, (c) => [c.title, c.originalTitle]);
  if (exact.length === 1 && (!input.parsedYear || exact[0].year === input.parsedYear)) {
    return { needed: false };
  }
  return { needed: true, reason: exact.length > 1 ? "ambiguous TMDB match" : "uncertain TMDB match" };
}

// ---------- TMDB implementation ----------

function toMovieCandidate(raw: Record<string, unknown>): TmdbLookupCandidate | null {
  const id = tmdbNumber(raw.id);
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id || !title) return null;
  const originalTitle = typeof raw.original_title === "string" ? raw.original_title.trim() : undefined;
  const rel = typeof raw.release_date === "string" ? raw.release_date : "";
  const year = /^\d{4}/.test(rel) ? rel.slice(0, 4) : "";
  const posterUrl = tmdbImagePath(raw.poster_path) ? `https://image.tmdb.org/t/p/w342${raw.poster_path}` : "";
  const runtime = tmdbNumber(raw.runtime);
  return {
    tmdbId: id,
    kind: "movie",
    title,
    ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
    year,
    posterUrl,
    ...(runtime > 0 ? { runtimeMin: Math.round(runtime) } : {}),
  };
}

function toTvCandidate(raw: Record<string, unknown>): TmdbLookupCandidate | null {
  const id = tmdbNumber(raw.id);
  const title = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!id || !title) return null;
  const originalTitle = typeof raw.original_name === "string" ? raw.original_name.trim() : undefined;
  const rel = typeof raw.first_air_date === "string" ? raw.first_air_date : "";
  const year = /^\d{4}/.test(rel) ? rel.slice(0, 4) : "";
  const posterUrl = tmdbImagePath(raw.poster_path) ? `https://image.tmdb.org/t/p/w342${raw.poster_path}` : "";
  const runtimes = Array.isArray(raw.episode_run_time)
    ? raw.episode_run_time.filter((v): v is number => typeof v === "number" && v > 0)
    : [];
  const runtimeMin = runtimes.length ? Math.round(runtimes[0]) : undefined;
  return {
    tmdbId: id,
    kind: "tv",
    title,
    ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
    year,
    posterUrl,
    ...(runtimeMin ? { runtimeMin } : {}),
  };
}

export const defaultTitleTmdbApi: TitleTmdbApi = {
  async searchMovies(query, year) {
    if (!query.trim()) return [];
    try {
      const params: Record<string, string> = { query: query.trim(), include_adult: "false" };
      if (year && /^\d{4}$/.test(year)) params.year = year;
      let records = tmdbRecords((await getTmdbJson("search/movie", params)).results);
      if (!records.length && params.year) {
        delete params.year;
        records = tmdbRecords((await getTmdbJson("search/movie", params)).results);
      }
      return records.slice(0, 8).map(toMovieCandidate).filter((c): c is TmdbLookupCandidate => Boolean(c));
    } catch {
      return [];
    }
  },
  async searchTv(query, year) {
    if (!query.trim()) return [];
    try {
      const params: Record<string, string> = { query: query.trim(), include_adult: "false" };
      if (year && /^\d{4}$/.test(year)) params.first_air_date_year = year;
      let records = tmdbRecords((await getTmdbJson("search/tv", params)).results);
      if (!records.length && params.first_air_date_year) {
        delete params.first_air_date_year;
        records = tmdbRecords((await getTmdbJson("search/tv", params)).results);
      }
      return records.slice(0, 6).map(toTvCandidate).filter((c): c is TmdbLookupCandidate => Boolean(c));
    } catch {
      return [];
    }
  },
  async getDetails(kind, tmdbId) {
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
    try {
      const data = await getTmdbJson(`${kind}/${tmdbId}`, {});
      return kind === "tv" ? toTvCandidate(data) : toMovieCandidate(data);
    } catch {
      return null;
    }
  },
};

// ---------- store ----------

interface SavedTitleReviews {
  version: 1;
  review: TitleReviewItem[];
  dismissed: string[];
}

export class TitleReviewStore {
  private data: SavedTitleReviews;

  constructor(private readonly filePath: string = getTitleReviewPath()) {
    const raw = readJsonFile<Partial<SavedTitleReviews>>(filePath);
    this.data = {
      version: 1,
      review: Array.isArray(raw?.review) ? raw.review.filter((item): item is TitleReviewItem =>
        Boolean(item && typeof item.id === "string" && typeof item.path === "string" && item.suggestion?.tmdbId)) : [],
      dismissed: Array.isArray(raw?.dismissed) ? raw.dismissed.filter((p): p is string => typeof p === "string") : [],
    };
  }

  get review(): readonly TitleReviewItem[] {
    return this.data.review;
  }

  find(id: string): TitleReviewItem | undefined {
    return this.data.review.find((item) => item.id === id);
  }

  findByPath(relPath: string): TitleReviewItem | undefined {
    return this.data.review.find((item) => item.path === relPath);
  }

  isDismissed(relPath: string): boolean {
    return this.data.dismissed.includes(relPath);
  }

  upsert(item: TitleReviewItem): void {
    this.data.review = this.data.review.filter((entry) => entry.path !== item.path);
    this.data.review.push(item);
    this.data.dismissed = this.data.dismissed.filter((p) => p !== item.path);
    this.save();
  }

  remove(id: string): boolean {
    const before = this.data.review.length;
    this.data.review = this.data.review.filter((entry) => entry.id !== id);
    if (this.data.review.length === before) return false;
    this.save();
    return true;
  }

  dismiss(id: string): boolean {
    const item = this.find(id);
    if (!item) return false;
    this.data.review = this.data.review.filter((entry) => entry.id !== id);
    if (!this.data.dismissed.includes(item.path)) this.data.dismissed.push(item.path);
    this.save();
    return true;
  }

  prune(existingPaths: ReadonlySet<string>): void {
    const beforeReview = this.data.review.length;
    const beforeDismissed = this.data.dismissed.length;
    this.data.review = this.data.review.filter((entry) => existingPaths.has(entry.path));
    this.data.dismissed = this.data.dismissed.filter((p) => existingPaths.has(p));
    if (this.data.review.length !== beforeReview || this.data.dismissed.length !== beforeDismissed) {
      this.save();
    }
  }

  private save(): void {
    writeJsonAtomic(this.filePath, this.data);
  }
}

// ---------- scanner ----------

const emptySummary = (): TitleScanSummary => ({
  checked: 0,
  clean: 0,
  review: 0,
  waiting: 0,
  failed: [],
  cancelled: false,
});

const toReviewCandidate = (
  c: TmdbLookupCandidate,
  proposedFilename?: string,
): TitleReviewCandidate => ({
  kind: c.kind,
  title: c.title,
  year: c.year,
  tmdbId: c.tmdbId,
  posterUrl: c.posterUrl,
  ...(c.runtimeMin ? { tmdbRuntimeMin: c.runtimeMin } : {}),
  ...(proposedFilename ? { proposedFilename } : {}),
});

const toLlmCandidate = (c: TmdbLookupCandidate): LlmTitleCandidate => ({
  tmdbId: c.tmdbId,
  kind: c.kind,
  title: c.title,
  ...(c.originalTitle ? { originalTitle: c.originalTitle } : {}),
  ...(c.year ? { year: c.year } : {}),
  ...(c.runtimeMin ? { runtimeMin: c.runtimeMin } : {}),
});

export class TitleFixer {
  private scanState: TitleReviewState["scan"] = { running: false, done: 0, total: 0 };
  private applyState: NonNullable<TitleReviewState["apply"]> = { running: false, done: 0, total: 0 };
  private abort: AbortController | undefined;

  constructor(private readonly deps: TitleFixerDeps) {}

  state(): TitleReviewState {
    return {
      scan: { ...this.scanState },
      apply: { ...this.applyState },
      review: [...this.deps.store().review],
    };
  }

  cancel(): void {
    this.abort?.abort();
  }

  async scan(relPaths?: string | readonly string[]): Promise<void> {
    if (this.deps.isEnabled && !this.deps.isEnabled()) {
      throw new Error(labDisabledError("localAi"));
    }
    if (this.scanState.running) throw new Error("A title scan is already running.");
    const all = this.deps.files();
    const explicit = relPaths !== undefined;
    const wanted = typeof relPaths === "string"
      ? new Set([relPaths])
      : Array.isArray(relPaths)
        ? new Set(relPaths)
        : undefined;
    const files = wanted ? all.filter((f) => wanted.has(f.path)) : all;
    if (!files.length) {
      throw new Error(!explicit ? "There are no videos to scan." : "Selected files were not found in your library.");
    }
    const store = this.deps.store();
    store.prune(new Set(all.map((f) => f.path)));
    const { signal } = (this.abort = new AbortController());
    const summary = emptySummary();
    this.scanState = { running: true, done: 0, total: files.length };
    try {
      let llmClientPromise: Promise<LlmClient | undefined> | undefined;
      // Serialize local LLM calls so concurrent TMDB workers never contend for GPU VRAM.
      let llmChain: Promise<unknown> = Promise.resolve();
      const serializeLlm = <T>(run: () => Promise<T>): Promise<T> => {
        const next = llmChain.then(run, run);
        llmChain = next.catch(() => {});
        return next;
      };
      const getLlm = (): Promise<LlmClient | undefined> =>
        (llmClientPromise ??= this.connectLlm(signal)).then((client) => {
          if (!client) return undefined;
          return {
            health: (s) => client.health(s),
            parseTitleWithLlm: (req, s) => serializeLlm(() => client.parseTitleWithLlm(req, s)),
          };
        });

      let cursor = 0;
      const workerCount = Math.min(SCAN_CONCURRENCY, files.length);
      const worker = async () => {
        while (cursor < files.length) {
          signal.throwIfAborted();
          const file = files[cursor++];
          const parsed = parseTitle(file.name);
          this.scanState.current = parsed.title || file.name;
          try {
            await this.scanFile(file, parsed, getLlm, summary, explicit, signal);
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof MediaAiError) {
              llmClientPromise = undefined;
              summary.waiting++;
            } else if (summary.failed.length < MAX_LISTED_FAILURES) {
              summary.failed.push({
                title: parsed.title || file.name,
                error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
              });
            }
          }
          summary.checked++;
          this.scanState.done++;
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } catch (error) {
      if (!signal.aborted) throw error;
      summary.cancelled = true;
    } finally {
      this.scanState = { running: false, done: this.scanState.done, total: files.length, summary };
      this.abort = undefined;
    }
  }

  private async connectLlm(signal: AbortSignal): Promise<LlmClient | undefined> {
    try {
      const client = this.deps.client();
      const health = await client.health(signal);
      return health.llmReady ? client : undefined;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }

  private async gatherInitialCandidates(
    queries: readonly { query: string; year?: string; kind?: "movie" | "tv" }[],
    signal: AbortSignal,
  ): Promise<TmdbLookupCandidate[]> {
    const seen = new Map<string, TmdbLookupCandidate>();
    const tried = new Set<string>();
    for (const entry of queries) {
      const q = entry.query.trim();
      if (!q) continue;
      const kind = entry.kind ?? "movie";
      const sig = `${kind}:${q.toLowerCase()}:${entry.year || ""}`;
      if (tried.has(sig)) continue;
      tried.add(sig);
      signal.throwIfAborted();
      const hits = kind === "tv"
        ? await this.deps.tmdb.searchTv(q, entry.year)
        : await this.deps.tmdb.searchMovies(q, entry.year);
      for (const hit of hits) {
        const key = `${hit.kind}:${hit.tmdbId}`;
        if (!seen.has(key)) seen.set(key, hit);
      }
      if (seen.size >= 6) break;
    }

    // Fetch exact runtimes for the top candidates so Qwen and runtime checks can disambiguate.
    const top = [...seen.values()].slice(0, 5);
    return Promise.all(
      top.map(async (cand) => {
        if (cand.runtimeMin) return cand;
        const details = await this.deps.tmdb.getDetails(cand.kind, cand.tmdbId);
        return details ?? cand;
      }),
    );
  }

  private async scanFile(
    file: TitleLibraryFile,
    parsed: { title: string; year: string },
    getLlm: () => Promise<LlmClient | undefined>,
    summary: TitleScanSummary,
    explicit: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const store = this.deps.store();
    const hasOverride = this.deps.hasOverrideTitle(file.path);
    const alreadyStandard = isStandardizedFilename(file.name);

    if (!explicit) {
      if (store.findByPath(file.path)) {
        summary.review++;
        return;
      }
      if (store.isDismissed(file.path)) {
        summary.clean++;
        return;
      }
      // Already in standardized format and has no redundant manual override -> nothing to do.
      if (alreadyStandard && !hasOverride) {
        summary.clean++;
        return;
      }
    }

    const overrideHint = this.deps.overrideHint?.(file.path);
    const episodeInfo = resolveEpisode(file.localPath || file.path, overrideHint?.media);
    let runtimeSec = this.deps.runtimeSec(file);
    let metaHint = this.deps.mediaMeta?.(file);
    const filenameEdition = extractEditionFromFilename(file.name);

    // Build initial TMDB search queries from episode detection, existing override hint, and parsed title.
    const searchQueries: { query: string; year?: string; kind?: "movie" | "tv" }[] = [];
    if (episodeInfo) {
      searchQueries.push({ query: episodeInfo.show, year: episodeInfo.showYear, kind: "tv" });
    } else {
      if (overrideHint?.title) {
        searchQueries.push({ query: overrideHint.title, year: overrideHint.year || parsed.year, kind: "movie" });
      }
      if (parsed.title) {
        searchQueries.push({ query: parsed.title, year: parsed.year, kind: "movie" });
        const stripped = stripEditionWords(parsed.title);
        if (stripped && stripped !== parsed.title) {
          searchQueries.push({ query: stripped, year: parsed.year, kind: "movie" });
        }
      }
    }

    const initialCandidates = await this.gatherInitialCandidates(searchQueries, signal);
    signal.throwIfAborted();

    // Fast path: if TMDB already gave a single unambiguous exact match, standardize without needing the LLM.
    const lookupTitle = episodeInfo?.show || overrideHint?.title || stripEditionWords(parsed.title) || parsed.title;
    const lookupYear = episodeInfo?.showYear || overrideHint?.year || parsed.year;
    const fastMatch = this.pickUnambiguousCandidate(initialCandidates, {
      kind: episodeInfo ? "tv" : "movie",
      title: lookupTitle,
      year: lookupYear,
      runtimeSec,
      edition: filenameEdition,
    });

    if (fastMatch) {
      const tags = extractMediaTags(file.name, metaHint);
      const proposedFilename = formatStandardFilename({
        kind: fastMatch.kind,
        title: fastMatch.title,
        year: fastMatch.year,
        edition: fastMatch.kind === "movie" ? filenameEdition : undefined,
        season: episodeInfo?.season,
        episode: episodeInfo?.episode,
        tags,
        originalFilename: file.name,
      });

      if (!explicit && proposedFilename === file.name && !hasOverride) {
        summary.clean++;
        return;
      }

      const runtimeMatch = evaluateRuntimeMatch(fastMatch.kind, runtimeSec, fastMatch.runtimeMin, filenameEdition);
      const suggestion: TitleReviewSuggestion = {
        ...toReviewCandidate(fastMatch, proposedFilename),
        ...(fastMatch.kind === "movie" && filenameEdition ? { edition: filenameEdition } : {}),
        ...(episodeInfo ? { season: episodeInfo.season, episode: episodeInfo.episode } : {}),
        confidence: 0.98,
        ...(runtimeMatch ? { runtimeMatch } : {}),
        verified: runtimeMatch !== "mismatch",
        reason: hasOverride
          ? "Matched on TMDB; will standardize filename and clear manual override."
          : "Exact TMDB match; will standardize filename.",
      };
      const alternatives = initialCandidates
        .filter((c) => !(c.kind === fastMatch.kind && c.tmdbId === fastMatch.tmdbId))
        .slice(0, 4)
        .map((alt) => toReviewCandidate(alt, formatStandardFilename({
          kind: alt.kind,
          title: alt.title,
          year: alt.year,
          edition: alt.kind === "movie" ? filenameEdition : undefined,
          season: episodeInfo?.season,
          episode: episodeInfo?.episode,
          tags,
          originalFilename: file.name,
        })));

      store.upsert({
        id: randomUUID(),
        path: file.path,
        filename: file.name,
        currentTitle: overrideHint?.title || parsed.title || file.name,
        currentYear: overrideHint?.year || parsed.year,
        ...(runtimeSec ? { runtimeMin: Math.round(runtimeSec / 60) } : {}),
        suggestion,
        alternatives,
      });
      summary.review++;
      return;
    }

    // Ambiguous or cryptic filename -> use the local text LLM.
    const llm = await getLlm();
    if (!llm) {
      summary.waiting++;
      return;
    }

    let audioLanguages = this.deps.audioLanguages?.(file);
    let containerTitle: string | undefined;
    if (this.deps.probeHeader) {
      try {
        const hint = await this.deps.probeHeader(file, signal);
        signal.throwIfAborted();
        if (hint) {
          containerTitle = hint.containerTitle;
          runtimeSec ??= hint.runtimeSec;
          if (!audioLanguages?.length && hint.audioLanguages?.length) audioLanguages = hint.audioLanguages;
          if (hint.resolution || hint.hdr) {
            metaHint = {
              ...metaHint,
              resolution: metaHint?.resolution || hint.resolution,
              hdr: metaHint?.hdr || hint.hdr,
            };
          }
        }
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }

    // If a cryptic filename (e.g. `into.mkv`) yielded few TMDB hits, use the container title tag to find candidates.
    let candidates = initialCandidates;
    if (containerTitle && candidates.length < 3) {
      const fromContainer = await this.gatherInitialCandidates([{ query: containerTitle, year: parsed.year }], signal);
      signal.throwIfAborted();
      const merged = new Map(candidates.map((c) => [`${c.kind}:${c.tmdbId}`, c]));
      for (const c of fromContainer) {
        const key = `${c.kind}:${c.tmdbId}`;
        if (!merged.has(key)) merged.set(key, c);
      }
      candidates = [...merged.values()].slice(0, 8);
    }

    const parentFolders = extractParentFolders(file.path, file.localPath);
    const request = {
      filename: file.name,
      ...(parentFolders.length ? { parentFolders } : {}),
      ...(containerTitle || overrideHint?.title ? { containerTitle: containerTitle || overrideHint?.title } : {}),
      ...(runtimeSec ? { runtimeSec } : {}),
      ...(audioLanguages?.length ? { audioLanguages } : {}),
      ...(candidates.length ? { candidates: candidates.map(toLlmCandidate) } : {}),
    };

    let result = await llm.parseTitleWithLlm({ ...request, thinking: false }, signal);
    if ((!result.confident || result.confidence < THINKING_THRESHOLD) && candidates.length > 1) {
      const deeper = await llm.parseTitleWithLlm({ ...request, thinking: true }, signal);
      if (deeper.title && (deeper.confidence >= result.confidence || deeper.confident)) {
        result = deeper;
      }
    }
    signal.throwIfAborted();

    if (!result.title) {
      summary.clean++;
      return;
    }

    // Verify every LLM answer against TMDB before putting it in the Review Queue.
    const verified = await this.verifyWithTmdb(result, candidates, signal);
    signal.throwIfAborted();
    if (!verified) {
      throw new Error(`Could not verify "${result.title}" on TMDB.`);
    }

    const edition = normalizeEdition(result.edition) || filenameEdition;
    const tags = extractMediaTags(file.name, metaHint);
    const proposedFilename = formatStandardFilename({
      kind: verified.kind,
      title: verified.title,
      year: verified.year,
      edition: verified.kind === "movie" ? edition : undefined,
      season: result.season ?? episodeInfo?.season,
      episode: result.episode ?? episodeInfo?.episode,
      tags,
      originalFilename: file.name,
    });

    if (!explicit && proposedFilename === file.name && !hasOverride) {
      summary.clean++;
      return;
    }

    const runtimeMatch = evaluateRuntimeMatch(verified.kind, runtimeSec, verified.runtimeMin, edition);
    const isVerified =
      result.confident &&
      result.confidence >= VERIFIED_CONFIDENCE &&
      runtimeMatch !== "mismatch";

    const suggestion: TitleReviewSuggestion = {
      ...toReviewCandidate(verified, proposedFilename),
      ...(verified.kind === "movie" && edition ? { edition } : {}),
      ...(result.season !== undefined ? { season: result.season } : {}),
      ...(result.episode !== undefined ? { episode: result.episode } : {}),
      confidence: result.confidence,
      ...(runtimeMatch ? { runtimeMatch } : {}),
      verified: isVerified,
      ...(result.reason ? { reason: result.reason } : {}),
    };

    const alternatives = candidates
      .filter((c) => !(c.kind === verified.kind && c.tmdbId === verified.tmdbId))
      .slice(0, 4)
      .map((alt) => toReviewCandidate(alt, formatStandardFilename({
        kind: alt.kind,
        title: alt.title,
        year: alt.year,
        edition: alt.kind === "movie" ? edition : undefined,
        season: result.season ?? episodeInfo?.season,
        episode: result.episode ?? episodeInfo?.episode,
        tags,
        originalFilename: file.name,
      })));

    store.upsert({
      id: randomUUID(),
      path: file.path,
      filename: file.name,
      currentTitle: overrideHint?.title || parsed.title || file.name,
      currentYear: overrideHint?.year || parsed.year,
      ...(runtimeSec ? { runtimeMin: Math.round(runtimeSec / 60) } : {}),
      suggestion,
      alternatives,
    });
    summary.review++;
  }

  private pickUnambiguousCandidate(
    candidates: readonly TmdbLookupCandidate[],
    input: {
      kind: "movie" | "tv";
      title: string;
      year: string;
      runtimeSec?: number;
      edition?: string;
    },
  ): TmdbLookupCandidate | null {
    const title = input.title.trim();
    if (!title || title.length <= 4 && !input.year) return null;
    const sameKind = candidates.filter((c) => c.kind === input.kind);
    if (!sameKind.length) return null;
    const exact = bestMovieTitleMatches(sameKind, title, (c) => [c.title, c.originalTitle]);
    if (!exact.length) return null;
    const narrowed = input.year ? exact.filter((c) => c.year === input.year) : exact;
    if (narrowed.length !== 1) return null;
    const best = narrowed[0];
    // For movies, require either a matching year or a good runtime check so remakes aren't auto-picked blindly.
    if (input.kind === "movie" && !input.year) {
      const rt = evaluateRuntimeMatch("movie", input.runtimeSec, best.runtimeMin, input.edition);
      if (rt === "mismatch") return null;
      if (exact.length > 1) return null;
    }
    return best;
  }

  private async verifyWithTmdb(
    result: { kind: "movie" | "tv"; title: string; year?: string; tmdbId?: number },
    initialCandidates: readonly TmdbLookupCandidate[],
    signal: AbortSignal,
  ): Promise<TmdbLookupCandidate | null> {
    if (result.tmdbId) {
      const existing = initialCandidates.find((c) => c.kind === result.kind && c.tmdbId === result.tmdbId);
      if (existing && existing.runtimeMin) return existing;
      const fetched = await this.deps.tmdb.getDetails(result.kind, result.tmdbId);
      if (fetched) return fetched;
    }
    signal.throwIfAborted();
    const hits = result.kind === "tv"
      ? await this.deps.tmdb.searchTv(result.title, result.year)
      : await this.deps.tmdb.searchMovies(result.title, result.year);
    if (!hits.length) return null;
    const exact = bestMovieTitleMatches(hits, result.title, (c) => [c.title, c.originalTitle]);
    const best = exact[0] ?? hits[0];
    return (await this.deps.tmdb.getDetails(best.kind, best.tmdbId)) ?? best;
  }

  async apply(id: string, tmdbId?: number): Promise<void> {
    const store = this.deps.store();
    const item = store.find(id);
    if (!item) throw new Error("This title suggestion no longer exists.");
    const chosen = tmdbId !== undefined && tmdbId !== item.suggestion.tmdbId
      ? item.alternatives.find((alt) => alt.tmdbId === tmdbId)
      : item.suggestion;
    if (!chosen) throw new Error("That TMDB match is no longer available.");
    await this.deps.applyOverride(item.path, {
      ...chosen,
      ...(chosen === item.suggestion && item.suggestion.season !== undefined ? { season: item.suggestion.season } : {}),
      ...(chosen === item.suggestion && item.suggestion.episode !== undefined ? { episode: item.suggestion.episode } : {}),
    });
    store.remove(id);
  }

  async applyAllVerified(): Promise<{ applied: number; failed: number; errors: string[] }> {
    if (this.applyState.running) throw new Error("A title rename batch is already running.");
    const verified = this.deps.store().review.filter((item) => item.suggestion.verified);
    if (!verified.length) throw new Error("No verified title matches are waiting.");

    this.applyState = { running: true, done: 0, total: verified.length };
    let applied = 0;
    let failed = 0;
    const errors: string[] = [];
    let cursor = 0;
    const workerCount = Math.min(RENAME_CONCURRENCY, verified.length);

    try {
      const worker = async () => {
        while (cursor < verified.length) {
          const item = verified[cursor++];
          this.applyState.current = item.suggestion.proposedFilename || item.suggestion.title;
          try {
            await this.apply(item.id);
            applied++;
          } catch (error) {
            failed++;
            errors.push(`${item.filename}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}`);
          }
          this.applyState.done++;
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return { applied, failed, errors };
    } finally {
      this.applyState = { running: false, done: this.applyState.done, total: verified.length };
    }
  }

  dismiss(id: string): boolean {
    return this.deps.store().dismiss(id);
  }
}

// ---------- singleton ----------

let storeInstance: TitleReviewStore | undefined;
let fixerInstance: TitleFixer | undefined;

/**
 * Renames the movie/episode on Drive (or local disk) to its standardized filename, migrates
 * playback/metadata/folder state, and clears redundant manual title/year/media overrides.
 */
export async function applyTitleOverride(
  relPath: string,
  choice: TitleReviewCandidate & { season?: number; episode?: number },
): Promise<void> {
  const localEntry = getLocalLibraryEntry(relPath);
  const oldName = localEntry ? localEntry.name : path.posix.basename(relPath);
  const targetFilename = choice.proposedFilename?.trim() || formatStandardFilename({
    kind: choice.kind,
    title: choice.title,
    year: choice.year,
    season: choice.season,
    episode: choice.episode,
    originalFilename: oldName,
  });

  let targetPath = relPath;
  if (targetFilename && targetFilename !== oldName) {
    if (localEntry) {
      if (!fs.existsSync(localEntry.localPath)) {
        throw new Error("Local file no longer exists on disk.");
      }
      const nextLocalPath = path.join(path.dirname(localEntry.localPath), targetFilename);
      const sameFileCaseChange =
        process.platform === "win32" &&
        nextLocalPath.toLowerCase() === localEntry.localPath.toLowerCase();
      if (!sameFileCaseChange && fs.existsSync(nextLocalPath)) {
        throw new Error(`A local file named "${targetFilename}" already exists in that folder.`);
      }
      fs.renameSync(localEntry.localPath, nextLocalPath);
      const renamed = renameLocalLibraryItem(relPath, nextLocalPath);
      if (!renamed) throw new Error("Failed to update local library entry.");
      targetPath = renamed.path;
      renameOverridePath(relPath, targetPath);
      migrateMetaCachePath(relPath, targetPath);
    } else {
      const mv = await renameRemoteMovie(relPath, targetFilename);
      if (!mv.ok) throw new Error(mv.error || "Failed to rename movie on Google Drive.");
      targetPath = mv.targetPath || targetPath;
    }

    if (relPath !== targetPath) {
      renamePlayback(relPath, targetPath);
      renameActivePlayback(relPath, targetPath);
      if (!localEntry) followDeepCleanRename(relPath, targetPath);
    }
  }

  // Clear redundant manual display/classification overrides now that the filename is standardized.
  updateOverride(targetPath, (current) => {
    const next: MovieOverride = { ...current };
    delete next.title;
    delete next.year;
    delete next.media;
    delete next.poster;
    return Object.keys(next).length > 0 ? next : null;
  });
}

export function getTitleFixer(): TitleFixer {
  if (!fixerInstance) {
    storeInstance ??= new TitleReviewStore();
    fixerInstance = new TitleFixer({
      store: () => storeInstance!,
      files: () => {
        const cloud = getLibrarySnapshot().files
          .filter((item) => isVideoItem(item.Path) && !isLumexTempPath(item.Path))
          .map((item): TitleLibraryFile => ({
            path: item.Path,
            name: item.Name || path.posix.basename(item.Path),
            size: item.Size,
            modTime: item.ModTime,
          }));
        const local = getLocalLibraryItemsWithStatus()
          .filter((item) => !item.missingOnDisk)
          .map((item): TitleLibraryFile => ({
            path: item.path,
            name: item.name,
            size: item.size,
            modTime: item.modTime,
            localPath: item.localPath,
          }));
        return [...cloud, ...local];
      },
      hasOverrideTitle: (relPath) => {
        const ov = getOverride(relPath);
        return Boolean(ov?.title?.trim() || ov?.media);
      },
      overrideHint: (relPath) => {
        const ov = getOverride(relPath);
        if (!ov?.title?.trim() && !ov?.media) return undefined;
        return {
          ...(ov.title?.trim() ? { title: ov.title.trim() } : {}),
          ...(ov.year?.trim() ? { year: ov.year.trim() } : {}),
          ...(ov.media ? { media: ov.media } : {}),
        };
      },
      hasPosterMatch: (title, year) => {
        const cached = getPosterEntry(makePosterKey(title, year));
        return Boolean(cached?.posterUrl || cached?.url);
      },
      runtimeSec: (file) => {
        const cacheKey = `${file.path}|${file.size}|${file.modTime}`;
        const meta = lookupMetaCached(cacheKey, file.path, file.size);
        return typeof meta?.duration === "number" && meta.duration > 0 ? meta.duration : undefined;
      },
      mediaMeta: (file) => {
        const cacheKey = `${file.path}|${file.size}|${file.modTime}`;
        const meta = lookupMetaCached(cacheKey, file.path, file.size);
        if (!meta) return undefined;
        return { height: meta.height, resolution: meta.resolution, hdr: meta.hdr };
      },
      audioLanguages: (file) => {
        const cacheKey = `${file.path}|${file.size}|${file.modTime}`;
        const meta = lookupMetaCached(cacheKey, file.path, file.size);
        return Array.isArray(meta?.audioLanguages) && meta.audioLanguages.length ? meta.audioLanguages : undefined;
      },
      probeHeader: (file) => probeTitleHeader({ relPath: file.path, localPath: file.localPath }),
      client: createMediaAiClient,
      tmdb: defaultTitleTmdbApi,
      applyOverride: applyTitleOverride,
      isEnabled: () => isLabEnabled("localAi"),
    });
    onLabsChanged((next, _prev, changed) => {
      if (changed.includes("localAi") && !next.localAi) {
        fixerInstance?.cancel();
      }
    });
  }
  return fixerInstance;
}
