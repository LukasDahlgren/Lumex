/**
 * Uses the optional local text LLM (via `media-ai`) to rescue raw/unparseable filenames and messy
 * editions, verifies every match against TMDB (including runtime sanity checks), and writes confirmed
 * fixes into synced `media-overrides.json`.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  MediaClassification,
  MovieOverride,
  TitleReviewCandidate,
  TitleReviewItem,
  TitleReviewState,
  TitleReviewSuggestion,
  TitleScanSummary,
} from "../shared/types";
import { getTitleReviewPath } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import {
  createMediaAiClient,
  MediaAiError,
  type LlmTitleCandidate,
  type MediaAiClient,
} from "./media-ai-client";
import { makePosterKey, parseTitle } from "./media-title";
import { probeTitleHeader, type TitleHeaderHint } from "./media-probe";
import {
  getLibrarySnapshot,
  getLocalLibraryItemsWithStatus,
  getOverride,
  getPosterEntry,
  isLumexTempPath,
  isVideoItem,
  lookupMetaCached,
  updateOverride,
} from "./store";
import { bestMovieTitleMatches, getTmdbJson, tmdbImagePath, tmdbNumber, tmdbRecords } from "./tmdb-client";

const EDITION_RE =
  /\b(?:director'?s?\s*cut|final\s*cut|extended(?:\s+cut|\s+edition)?|theatrical(?:\s+cut)?|open\s*matte|unrated|special\s*edition|collector'?s?\s*edition|ultimate\s*edition|criterion|remaster(?:ed)?|uncut|redux|imax|tc|dc|workprint|assembly\s*cut)\b/i;

const NOISY_TITLE_RE =
  /(?:\b(?:rip|xvid|divx|cam|ts|hdcam|telesync|dvdscr|web|bluray|bdrip|remux|internal|readnfo|sample)\b|[\[\]{}()])/i;

const MAX_LISTED_FAILURES = 50;
const VERIFIED_CONFIDENCE = 0.85;
const THINKING_THRESHOLD = 0.75;

export interface TitleLibraryFile {
  path: string;
  name: string;
  size: number;
  modTime: string;
  localPath?: string;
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
  hasPosterMatch(title: string, year: string): boolean;
  runtimeSec(file: TitleLibraryFile): number | undefined;
  audioLanguages?(file: TitleLibraryFile): string[] | undefined;
  probeHeader?(file: TitleLibraryFile, signal: AbortSignal): Promise<TitleHeaderHint | null>;
  client(): LlmClient;
  tmdb: TitleTmdbApi;
  applyOverride(relPath: string, choice: TitleReviewCandidate & { season?: number; episode?: number }): void;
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

/** Decides whether a file's parsed title looks clean or needs the local LLM to disambiguate it. */
export function needsLlmTitleFix(input: {
  filename: string;
  parsedTitle: string;
  parsedYear: string;
  hasOverrideTitle: boolean;
  hasPosterMatch: boolean;
  tmdbHits: readonly TmdbLookupCandidate[];
}): { needed: boolean; reason?: string } {
  if (input.hasOverrideTitle) return { needed: false };
  const title = input.parsedTitle.trim();
  if (!title) return { needed: true, reason: "empty title" };
  if (EDITION_RE.test(title)) return { needed: true, reason: "edition tag in title" };
  if (NOISY_TITLE_RE.test(title)) return { needed: true, reason: "release tags left in title" };
  if (title.length <= 4 && !input.parsedYear && !input.hasPosterMatch) {
    return { needed: true, reason: "short cryptic filename" };
  }
  if (!input.tmdbHits.length) return { needed: true, reason: "no TMDB match" };
  if (input.hasPosterMatch) return { needed: false };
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

const toReviewCandidate = (c: TmdbLookupCandidate): TitleReviewCandidate => ({
  kind: c.kind,
  title: c.title,
  year: c.year,
  tmdbId: c.tmdbId,
  posterUrl: c.posterUrl,
  ...(c.runtimeMin ? { tmdbRuntimeMin: c.runtimeMin } : {}),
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
  private abort: AbortController | undefined;

  constructor(private readonly deps: TitleFixerDeps) {}

  state(): TitleReviewState {
    return {
      scan: { ...this.scanState },
      review: [...this.deps.store().review],
    };
  }

  cancel(): void {
    this.abort?.abort();
  }

  async scan(relPath?: string): Promise<void> {
    if (this.scanState.running) throw new Error("A title scan is already running.");
    const all = this.deps.files();
    const files = relPath === undefined ? all : all.filter((f) => f.path === relPath);
    if (!files.length) {
      throw new Error(relPath === undefined ? "There are no videos to scan." : "This file is not in your library.");
    }
    const store = this.deps.store();
    store.prune(new Set(all.map((f) => f.path)));
    const { signal } = (this.abort = new AbortController());
    const summary = emptySummary();
    this.scanState = { running: true, done: 0, total: files.length };
    try {
      let llmClientPromise: Promise<LlmClient | undefined> | undefined;
      const getLlm = () => (llmClientPromise ??= this.connectLlm(signal));
      for (const file of files) {
        signal.throwIfAborted();
        const parsed = parseTitle(file.name);
        this.scanState.current = parsed.title || file.name;
        try {
          await this.scanFile(file, parsed, getLlm, summary, relPath !== undefined, signal);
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
    parsedTitle: string,
    parsedYear: string,
    signal: AbortSignal,
  ): Promise<TmdbLookupCandidate[]> {
    const queries = new Set<string>();
    if (parsedTitle) queries.add(parsedTitle);
    const stripped = stripEditionWords(parsedTitle);
    if (stripped && stripped !== parsedTitle) queries.add(stripped);

    const seen = new Map<string, TmdbLookupCandidate>();
    for (const q of queries) {
      signal.throwIfAborted();
      const hits = await this.deps.tmdb.searchMovies(q, parsedYear);
      for (const hit of hits) {
        const key = `${hit.kind}:${hit.tmdbId}`;
        if (!seen.has(key)) seen.set(key, hit);
      }
      if (seen.size >= 6) break;
    }

    // Fetch exact runtimes for the top candidates so Qwen can disambiguate cryptic filenames by length.
    const top = [...seen.values()].slice(0, 5);
    const enriched = await Promise.all(
      top.map(async (cand) => {
        if (cand.runtimeMin) return cand;
        const details = await this.deps.tmdb.getDetails(cand.kind, cand.tmdbId);
        return details ?? cand;
      }),
    );
    return enriched;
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
    if (!explicit) {
      if (store.findByPath(file.path)) {
        summary.review++;
        return;
      }
      if (store.isDismissed(file.path) || this.deps.hasOverrideTitle(file.path)) {
        summary.clean++;
        return;
      }
    }

    const hasPosterMatch = this.deps.hasPosterMatch(parsed.title, parsed.year);
    if (!explicit && hasPosterMatch && !EDITION_RE.test(parsed.title) && !NOISY_TITLE_RE.test(parsed.title)) {
      summary.clean++;
      return;
    }

    const initialCandidates = await this.gatherInitialCandidates(parsed.title, parsed.year, signal);
    signal.throwIfAborted();

    if (!explicit) {
      const check = needsLlmTitleFix({
        filename: file.name,
        parsedTitle: parsed.title,
        parsedYear: parsed.year,
        hasOverrideTitle: this.deps.hasOverrideTitle(file.path),
        hasPosterMatch,
        tmdbHits: initialCandidates,
      });
      if (!check.needed) {
        summary.clean++;
        return;
      }
    }

    const llm = await getLlm();
    if (!llm) {
      summary.waiting++;
      return;
    }

    let runtimeSec = this.deps.runtimeSec(file);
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
        }
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }

    // If a cryptic filename (e.g. `into.mkv`) yielded few TMDB hits, use the container title tag to find candidates.
    let candidates = initialCandidates;
    if (containerTitle && candidates.length < 3) {
      const fromContainer = await this.gatherInitialCandidates(containerTitle, parsed.year, signal);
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
      ...(containerTitle ? { containerTitle } : {}),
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

    const runtimeMatch = evaluateRuntimeMatch(verified.kind, runtimeSec, verified.runtimeMin, result.edition);
    const isVerified =
      result.confident &&
      result.confidence >= VERIFIED_CONFIDENCE &&
      runtimeMatch !== "mismatch";

    const suggestion: TitleReviewSuggestion = {
      ...toReviewCandidate(verified),
      ...(result.edition ? { edition: result.edition } : {}),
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
      .map(toReviewCandidate);

    store.upsert({
      id: randomUUID(),
      path: file.path,
      filename: file.name,
      currentTitle: parsed.title || file.name,
      currentYear: parsed.year,
      ...(runtimeSec ? { runtimeMin: Math.round(runtimeSec / 60) } : {}),
      suggestion,
      alternatives,
    });
    summary.review++;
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

  apply(id: string, tmdbId?: number): void {
    const store = this.deps.store();
    const item = store.find(id);
    if (!item) throw new Error("This title suggestion no longer exists.");
    const chosen = tmdbId !== undefined && tmdbId !== item.suggestion.tmdbId
      ? item.alternatives.find((alt) => alt.tmdbId === tmdbId)
      : item.suggestion;
    if (!chosen) throw new Error("That TMDB match is no longer available.");
    this.deps.applyOverride(item.path, {
      ...chosen,
      ...(chosen === item.suggestion && item.suggestion.season !== undefined ? { season: item.suggestion.season } : {}),
      ...(chosen === item.suggestion && item.suggestion.episode !== undefined ? { episode: item.suggestion.episode } : {}),
    });
    store.remove(id);
  }

  applyAllVerified(): number {
    const verified = this.deps.store().review.filter((item) => item.suggestion.verified);
    if (!verified.length) throw new Error("No verified title matches are waiting.");
    let applied = 0;
    for (const item of verified) {
      this.apply(item.id);
      applied++;
    }
    return applied;
  }

  dismiss(id: string): boolean {
    return this.deps.store().dismiss(id);
  }
}

// ---------- singleton ----------

let storeInstance: TitleReviewStore | undefined;
let fixerInstance: TitleFixer | undefined;

export function applyTitleOverride(
  relPath: string,
  choice: TitleReviewCandidate & { season?: number; episode?: number },
): void {
  updateOverride(relPath, (current) => {
    const next: MovieOverride = { ...current };
    if (choice.kind === "tv" && choice.season !== undefined && choice.episode !== undefined) {
      const media: MediaClassification = {
        kind: "episode",
        show: choice.title,
        season: choice.season,
        episode: choice.episode,
        ...(choice.year ? { showYear: choice.year } : {}),
      };
      next.media = media;
      delete next.title;
      delete next.year;
    } else {
      next.title = choice.title;
      if (choice.year) next.year = choice.year;
      else delete next.year;
      if (next.media?.kind === "episode") delete next.media;
    }
    if (choice.posterUrl) next.poster = choice.posterUrl;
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
      hasPosterMatch: (title, year) => {
        const cached = getPosterEntry(makePosterKey(title, year));
        return Boolean(cached?.posterUrl || cached?.url);
      },
      runtimeSec: (file) => {
        const cacheKey = `${file.path}|${file.size}|${file.modTime}`;
        const meta = lookupMetaCached(cacheKey, file.path, file.size);
        return typeof meta?.duration === "number" && meta.duration > 0 ? meta.duration : undefined;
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
    });
  }
  return fixerInstance;
}
