/**
 * Detects movie franchises and shared universes across the user's library using TMDB collections
 * and (when online) the optional local text LLM via `media-ai`. New folders are only suggested, for
 * the user to review. A newly added movie joins the franchise folder its collection already has.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { AsyncSemaphore } from "./async-semaphore";
import { getTmdbApiKey } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { readCachedSimilar, readCachedTmdbId, writeCachedTmdbId } from "./discover-cache";
import { createFolder, getFolders, setFolderKindLocal, setFolderMembership } from "./folders";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { getFranchiseReviewPath } from "./config";
import { isLabEnabled, labDisabledError, onLabsChanged } from "./labs";
import {
  createMediaAiClient,
  MediaAiError,
  type LlmFranchiseMovieInput,
  type MediaAiClient,
} from "./media-ai-client";
import { makePosterKey, resolveDisplay } from "./media";
import { parseTitle } from "./media-title";
import { resolveEpisode } from "../shared/episodes";
import { queueSync } from "./sync-events";
import {
  getDriveLibraryEntry,
  getLibrarySnapshot,
  getLocalLibraryItemsWithStatus,
  getOverride,
  getPosterEntry,
  isLumexTempPath,
  isVideoItem,
} from "./store";
import { bestMovieTitleMatches, getTmdbJson, tmdbImagePath, tmdbRecords } from "./tmdb-client";
import type {
  FolderCollectionDetails,
  FolderCollectionPart,
  FolderKind,
  FranchiseMember,
  FranchiseReviewState,
  FranchiseScanSummary,
  FranchiseSuggestion,
  MovieFolders,
} from "../shared/types";

const SCAN_CONCURRENCY = 4;

export interface FranchiseMovieInput {
  path: string;
  title: string;
  year: string;
  posterUrl?: string;
}

export interface FranchiseCollectionInfo {
  id: number;
  name: string;
}

export interface FranchiseTmdbApi {
  hasKey(): boolean;
  searchMovieTmdbId(title: string, year: string): Promise<number | null>;
  getMovieCollection(tmdbId: number): Promise<FranchiseCollectionInfo | null | undefined>;
  getCollectionPartCount(collectionId: number): Promise<number | undefined>;
  getCollectionDetails?(collectionId: number): Promise<FolderCollectionDetails | null>;
}

type FranchiseLlmClient = Pick<MediaAiClient, "health" | "groupFranchisesWithLlm">;

export interface FranchiseStoreData {
  version: number;
  review: FranchiseSuggestion[];
  dismissed: string[];
  /** Maps created folder UUIDs to their TMDB collection ID so folder pages can load backdrop & missing titles. */
  applied?: Record<string, number>;
  /** Newly added movies that still have to be checked, kept across restarts and TMDB failures. */
  pending?: string[];
}

export interface FranchiseDetectorDeps {
  store(): FranchiseReviewStore;
  movies(): FranchiseMovieInput[];
  tmdb: FranchiseTmdbApi;
  client(): FranchiseLlmClient;
  createFolderWithMembers(name: string, paths: string[], kind?: FolderKind): string;
  folders?(): MovieFolders;
  addToFolder?(folderId: string, moviePath: string): void;
  isEnabled?: () => boolean;
}

// ---------- helpers ----------

/** Strips TMDB's boilerplate " Collection" suffix for cleaner folder names. */
export function cleanCollectionName(raw: string): string {
  const cleaned = raw.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  const stripped = cleaned.replace(/\s+Collection$/i, "").trim();
  return (stripped || cleaned).slice(0, 100);
}

function compareMembers(a: FranchiseMember, b: FranchiseMember): number {
  const ay = a.year ? Number(a.year) : Number.POSITIVE_INFINITY;
  const by = b.year ? Number(b.year) : Number.POSITIVE_INFINITY;
  if (ay !== by) return ay - by;
  return a.title.localeCompare(b.title);
}

function tmdbIdCacheKey(title: string, year: string): string {
  return `${title.trim().toLowerCase()}|${year.trim()}`;
}

function sanitizeMember(raw: unknown): FranchiseMember | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const path = typeof r.path === "string" && r.path && !r.path.includes("\0") ? r.path : "";
  const tmdbId = typeof r.tmdbId === "number" && Number.isSafeInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : 0;
  const title = typeof r.title === "string" ? r.title.trim().slice(0, 200) : "";
  if (!path || !tmdbId || !title) return null;
  const year = typeof r.year === "string" && /^\d{4}$/.test(r.year) ? r.year : undefined;
  const posterUrl = typeof r.posterUrl === "string" && /^https:\/\/image\.tmdb\.org\/t\/p\//.test(r.posterUrl)
    ? r.posterUrl : undefined;
  return { path, tmdbId, title, ...(year ? { year } : {}), ...(posterUrl ? { posterUrl } : {}) };
}

function sanitizeSuggestion(raw: unknown): FranchiseSuggestion | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && /^[0-9a-f-]{36}$/.test(r.id) ? r.id : "";
  const key = typeof r.key === "string" && r.key.trim() ? r.key.trim().slice(0, 1000) : "";
  const name = typeof r.name === "string" ? r.name.replace(/\p{Cc}/gu, " ").trim().slice(0, 100) : "";
  const source = r.source === "llm" ? "llm" : r.source === "tmdb" ? "tmdb" : null;
  const members = Array.isArray(r.members)
    ? r.members.map(sanitizeMember).filter((m): m is FranchiseMember => Boolean(m))
    : [];
  if (!id || !key || !name || !source || members.length < 2) return null;
  const tmdbCollectionId = typeof r.tmdbCollectionId === "number" && Number.isSafeInteger(r.tmdbCollectionId) && r.tmdbCollectionId > 0
    ? r.tmdbCollectionId : undefined;
  const totalInCollection = typeof r.totalInCollection === "number" && Number.isSafeInteger(r.totalInCollection) && r.totalInCollection > 0
    ? r.totalInCollection : undefined;
  const order = r.order === "chronological" ? "chronological" : r.order === "release" ? "release" : undefined;
  const reason = typeof r.reason === "string" ? r.reason.trim().slice(0, 200) : undefined;
  return {
    id,
    key,
    name,
    source,
    ...(tmdbCollectionId !== undefined ? { tmdbCollectionId } : {}),
    ...(totalInCollection !== undefined ? { totalInCollection } : {}),
    ...(order ? { order } : {}),
    ...(reason ? { reason } : {}),
    members,
  };
}

// ---------- store ----------

export class FranchiseReviewStore {
  private data: FranchiseStoreData | null = null;

  constructor(private readonly filePath: string = getFranchiseReviewPath()) {}

  private load(): FranchiseStoreData {
    if (this.data) return this.data;
    const raw = readJsonFile<Partial<FranchiseStoreData>>(this.filePath);
    const review = Array.isArray(raw?.review)
      ? raw.review.map(sanitizeSuggestion).filter((item): item is FranchiseSuggestion => Boolean(item))
      : [];
    const dismissed = Array.isArray(raw?.dismissed)
      ? [...new Set(raw.dismissed.filter((k): k is string => typeof k === "string" && k.length > 0 && k.length <= 1000))]
      : [];
    const applied: Record<string, number> = {};
    if (raw?.applied && typeof raw.applied === "object" && !Array.isArray(raw.applied)) {
      for (const [folderId, colId] of Object.entries(raw.applied)) {
        if (/^[0-9a-f-]{36}$/.test(folderId) && typeof colId === "number" && Number.isSafeInteger(colId) && colId > 0) {
          applied[folderId] = colId;
        }
      }
    }
    const pending = Array.isArray(raw?.pending)
      ? [...new Set(raw.pending.filter((p): p is string => typeof p === "string" && p.length > 0 && !p.includes("\0")))]
      : [];
    this.data = { version: 1, review, dismissed, applied, pending };
    return this.data;
  }

  private save(): void {
    writeJsonAtomic(this.filePath, this.load(), { mode: 0o600 });
  }

  list(): FranchiseSuggestion[] {
    return structuredClone(this.load().review);
  }

  get(id: string): FranchiseSuggestion | undefined {
    const found = this.load().review.find((item) => item.id === id);
    return found ? structuredClone(found) : undefined;
  }

  dismissedKeys(): Set<string> {
    return new Set(this.load().dismissed);
  }

  replace(items: FranchiseSuggestion[]): void {
    this.load().review = items;
    this.save();
  }

  remove(id: string): boolean {
    const data = this.load();
    const next = data.review.filter((item) => item.id !== id);
    if (next.length === data.review.length) return false;
    data.review = next;
    this.save();
    return true;
  }

  dismiss(id: string): boolean {
    const data = this.load();
    const target = data.review.find((item) => item.id === id);
    if (!target) return false;
    if (!data.dismissed.includes(target.key)) {
      data.dismissed.push(target.key);
    }
    data.review = data.review.filter((item) => item.id !== id);
    this.save();
    return true;
  }

  recordApplied(folderId: string, tmdbCollectionId: number): void {
    const data = this.load();
    if (!data.applied) data.applied = {};
    data.applied[folderId] = tmdbCollectionId;
    this.save();
  }

  appliedCollectionId(folderId: string): number | undefined {
    const id = this.load().applied?.[folderId];
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }

  appliedFolderIds(): Set<string> {
    return new Set(Object.keys(this.load().applied || {}));
  }

  pendingMovies(): string[] {
    return [...(this.load().pending ?? [])];
  }

  addPending(moviePath: string): void {
    const data = this.load();
    if (data.pending?.includes(moviePath)) return;
    data.pending = [...(data.pending ?? []), moviePath];
    this.save();
  }

  removePending(moviePath: string): void {
    const data = this.load();
    if (!data.pending?.includes(moviePath)) return;
    data.pending = data.pending.filter((p) => p !== moviePath);
    this.save();
  }
}

// ---------- detector ----------

export class FranchiseDetector {
  private scanState: FranchiseReviewState["scan"] = { running: false, done: 0, total: 0 };
  private controller: AbortController | null = null;

  constructor(private readonly deps: FranchiseDetectorDeps) {}

  state(): FranchiseReviewState {
    return {
      scan: structuredClone(this.scanState),
      review: this.deps.store().list(),
    };
  }

  cancel(): void {
    this.controller?.abort();
  }

  /** The franchise folder of a collection: the one created for it, else the one holding most of its movies. */
  private findFranchiseFolder(collectionId: number, collectionPaths: ReadonlySet<string>): { id: string; paths: readonly string[] } | null {
    const store = this.deps.store();
    let best: { id: string; paths: readonly string[] } | null = null;
    let bestCount = 0;
    for (const [id, folder] of Object.entries(this.deps.folders?.() ?? {})) {
      const applied = store.appliedCollectionId(id);
      // Custom folders are the user's own; nothing is added to them.
      if (folder.kind !== "franchise" && !applied) continue;
      if (applied === collectionId) return { id, paths: folder.paths };
      const count = folder.paths.filter((p) => collectionPaths.has(p)).length;
      if (count > bestCount) {
        best = { id, paths: folder.paths };
        bestCount = count;
      }
    }
    return best;
  }

  private filing: Promise<unknown> = Promise.resolve();

  /**
   * Checks every pending new movie, one at a time. A movie that fails (TMDB offline, no cloud sync yet)
   * stays pending for the next call. Resolves to whether any folder changed.
   */
  fileNewMovies(): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      let changed = false;
      if (!this.deps.tmdb.hasKey()) return false; // They wait until a key is set.
      const store = this.deps.store();
      for (const moviePath of store.pendingMovies()) {
        try {
          if (await this.fileNewMovie(moviePath)) changed = true;
          store.removePending(moviePath);
        } catch (error) {
          diagnosticLog("app", `Could not check ${moviePath} for a franchise; trying again later: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return changed;
    };
    const result = this.filing.then(run);
    this.filing = result.catch(() => {});
    return result;
  }

  private addMovieToFolder(folder: { id: string; paths: readonly string[] }, moviePath: string): boolean {
    if (folder.paths.includes(moviePath) || !this.deps.addToFolder) return false;
    this.deps.addToFolder(folder.id, moviePath);
    return true;
  }

  /**
   * Adds a movie to the franchise folder of its TMDB collection. Without such a folder, a collection
   * with two or more owned movies becomes a suggestion instead. Returns whether a folder changed.
   */
  private async fileNewMovie(moviePath: string): Promise<boolean> {
    const { tmdb } = this.deps;
    if (!tmdb.hasKey()) return false;
    const movies = this.deps.movies();
    const movie = movies.find((m) => m.path === moviePath);
    if (!movie) return false; // An episode, or no longer in the library.
    const tmdbId = await tmdb.searchMovieTmdbId(movie.title, movie.year);
    if (!tmdbId) return false;
    const collection = await tmdb.getMovieCollection(tmdbId);
    if (!collection) return false;

    const known = this.findFranchiseFolder(collection.id, new Set([moviePath]));
    if (known && this.deps.store().appliedCollectionId(known.id) === collection.id) return this.addMovieToFolder(known, moviePath);

    // Only movies released in the same years as the collection's parts need a lookup.
    const parts = (await tmdb.getCollectionDetails?.(collection.id))?.parts ?? [];
    const partIds = new Set([tmdbId, ...parts.map((part) => part.tmdbId)]);
    const years = new Set(parts.map((part) => Number(part.year)));
    const sem = new AsyncSemaphore(SCAN_CONCURRENCY);
    const owned: Array<FranchiseMovieInput & { tmdbId: number }> = [{ ...movie, tmdbId }];
    await Promise.all(movies.map((other) => sem.run(async () => {
      if (other.path === moviePath) return;
      const year = Number(other.year);
      if (other.year && !years.has(year) && !years.has(year - 1) && !years.has(year + 1)) return;
      const id = await tmdb.searchMovieTmdbId(other.title, other.year);
      if (id && partIds.has(id)) owned.push({ ...other, tmdbId: id });
    })));

    const folder = this.findFranchiseFolder(collection.id, new Set(owned.map((m) => m.path)));
    if (folder) return this.addMovieToFolder(folder, moviePath);
    if (this.deps.isEnabled && !this.deps.isEnabled()) return false; // Nowhere to show a suggestion.

    const key = `tmdb:${collection.id}`;
    const store = this.deps.store();
    if (store.dismissedKeys().has(key)) return false;
    const byTmdbId = new Map<number, FranchiseMember>();
    for (const m of owned) {
      if (byTmdbId.has(m.tmdbId)) continue;
      byTmdbId.set(m.tmdbId, {
        path: m.path,
        tmdbId: m.tmdbId,
        title: m.title,
        ...(m.year ? { year: m.year } : {}),
        ...(m.posterUrl ? { posterUrl: m.posterUrl } : {}),
      });
    }
    if (byTmdbId.size < 2) return false;
    const members = [...byTmdbId.values()].sort(compareMembers);
    const review = store.list();
    const existing = review.find((item) => item.key === key || item.tmdbCollectionId === collection.id);
    if (existing) {
      existing.members = members;
    } else {
      review.push({
        id: randomUUID(),
        key,
        name: cleanCollectionName(collection.name),
        source: "tmdb",
        tmdbCollectionId: collection.id,
        ...(parts.length >= members.length ? { totalInCollection: parts.length } : {}),
        order: "release",
        members,
      });
    }
    store.replace(review);
    return false;
  }

  async scan(): Promise<FranchiseScanSummary> {
    if (this.deps.isEnabled && !this.deps.isEnabled()) {
      throw new Error(labDisabledError("localAi"));
    }
    if (this.scanState.running) throw new Error("A franchise scan is already running.");
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;

    const movies = this.deps.movies();
    const summary: FranchiseScanSummary = {
      checked: 0,
      found: 0,
      tmdbGroups: 0,
      llmGroups: 0,
      llmUsed: false,
      failed: 0,
      cancelled: false,
    };
    this.scanState = { running: true, done: 0, total: movies.length };

    try {
      if (!this.deps.tmdb.hasKey()) {
        throw new Error("Finding collections needs a TMDB key. Add one under Settings → TMDB.");
      }

      const sem = new AsyncSemaphore(SCAN_CONCURRENCY);
      interface ResolvedMovie extends FranchiseMovieInput {
        tmdbId: number;
        collection?: FranchiseCollectionInfo | null;
      }
      const resolved: ResolvedMovie[] = [];

      await Promise.all(movies.map((movie) => sem.run(async () => {
        if (signal.aborted) return;
        this.scanState.current = movie.title;
        try {
          const tmdbId = await this.deps.tmdb.searchMovieTmdbId(movie.title, movie.year);
          if (signal.aborted) return;
          if (!tmdbId) {
            summary.checked += 1;
            return;
          }
          const collection = await this.deps.tmdb.getMovieCollection(tmdbId);
          if (signal.aborted) return;
          resolved.push({ ...movie, tmdbId, collection: collection ?? null });
          summary.checked += 1;
        } catch {
          summary.failed += 1;
        } finally {
          this.scanState.done += 1;
        }
      })));

      if (signal.aborted) {
        summary.cancelled = true;
        return summary;
      }

      // Deduplicate owned movies by tmdbId (keep the first copy for folder membership).
      const byTmdbId = new Map<number, ResolvedMovie>();
      for (const movie of resolved) {
        if (!byTmdbId.has(movie.tmdbId)) byTmdbId.set(movie.tmdbId, movie);
      }

      // Layer 1: Exact TMDB collections.
      const tmdbBuckets = new Map<number, { info: FranchiseCollectionInfo; members: FranchiseMember[] }>();
      for (const movie of byTmdbId.values()) {
        if (!movie.collection) continue;
        let bucket = tmdbBuckets.get(movie.collection.id);
        if (!bucket) {
          bucket = { info: movie.collection, members: [] };
          tmdbBuckets.set(movie.collection.id, bucket);
        }
        bucket.members.push({
          path: movie.path,
          tmdbId: movie.tmdbId,
          title: movie.title,
          ...(movie.year ? { year: movie.year } : {}),
          ...(movie.posterUrl ? { posterUrl: movie.posterUrl } : {}),
        });
      }

      const tmdbSuggestions: FranchiseSuggestion[] = [];
      for (const bucket of tmdbBuckets.values()) {
        if (bucket.members.length < 2) continue;
        if (signal.aborted) break;
        bucket.members.sort(compareMembers);
        let totalInCollection: number | undefined;
        try {
          totalInCollection = await this.deps.tmdb.getCollectionPartCount(bucket.info.id);
        } catch { /* Optional badge count. */ }
        tmdbSuggestions.push({
          id: randomUUID(),
          key: `tmdb:${bucket.info.id}`,
          name: cleanCollectionName(bucket.info.name),
          source: "tmdb",
          tmdbCollectionId: bucket.info.id,
          ...(totalInCollection && totalInCollection >= bucket.members.length ? { totalInCollection } : {}),
          order: "release",
          members: bucket.members,
        });
      }

      // Layer 2: Optional local Qwen universe grouping & name cleanup.
      const finalSuggestions: FranchiseSuggestion[] = [];
      const absorbedTmdbCollectionIds = new Set<number>();
      let llmSuggestions: FranchiseSuggestion[] = [];

      if (!signal.aborted && byTmdbId.size >= 2) {
        try {
          const client = this.deps.client();
          const health = await client.health(signal);
          if (health.llmReady) {
            this.scanState.current = "Grouping universes with local LLM…";
            const llmInput: LlmFranchiseMovieInput[] = [...byTmdbId.values()].map((m) => ({
              tmdbId: m.tmdbId,
              title: m.title,
              ...(m.year ? { year: m.year } : {}),
              ...(m.collection ? { collectionName: m.collection.name } : {}),
            }));
            const llmRes = await client.groupFranchisesWithLlm({ movies: llmInput, thinking: true }, signal);
            summary.llmUsed = true;

            for (const group of llmRes.groups) {
              const members: FranchiseMember[] = [];
              const seen = new Set<number>();
              for (const tmdbId of group.tmdbIds) {
                const movie = byTmdbId.get(tmdbId);
                if (!movie || seen.has(tmdbId)) continue;
                seen.add(tmdbId);
                members.push({
                  path: movie.path,
                  tmdbId: movie.tmdbId,
                  title: movie.title,
                  ...(movie.year ? { year: movie.year } : {}),
                  ...(movie.posterUrl ? { posterUrl: movie.posterUrl } : {}),
                });
              }
              if (members.length < 2) continue;

              // Find any TMDB collections whose members are all contained in this LLM group.
              const memberIds = new Set(members.map((m) => m.tmdbId));
              let matchedSingleCollection: FranchiseSuggestion | undefined;
              let matchedCount = 0;
              for (const tmdbGroup of tmdbSuggestions) {
                if (tmdbGroup.members.every((m) => memberIds.has(m.tmdbId))) {
                  absorbedTmdbCollectionIds.add(tmdbGroup.tmdbCollectionId!);
                  matchedCount += 1;
                  if (tmdbGroup.members.length === members.length) {
                    matchedSingleCollection = tmdbGroup;
                  }
                }
              }

              // Keep chronological order from LLM when requested, otherwise release order.
              if (group.order !== "chronological") {
                members.sort(compareMembers);
              }
              const sortedKey = [...memberIds].sort((a, b) => a - b).join(",");
              llmSuggestions.push({
                id: randomUUID(),
                key: matchedSingleCollection ? matchedSingleCollection.key : `llm:${sortedKey}`,
                name: cleanCollectionName(group.name),
                source: "llm",
                ...(matchedCount === 1 && matchedSingleCollection?.tmdbCollectionId
                  ? { tmdbCollectionId: matchedSingleCollection.tmdbCollectionId } : {}),
                ...(matchedCount === 1 && matchedSingleCollection?.totalInCollection
                  ? { totalInCollection: matchedSingleCollection.totalInCollection } : {}),
                order: group.order ?? "release",
                ...(group.reason ? { reason: group.reason } : {}),
                members,
              });
            }
          } else {
            summary.llmNote = "TMDB collections only — local LLM is not ready.";
          }
        } catch (error) {
          if (signal.aborted) {
            summary.cancelled = true;
            return summary;
          }
          if (error instanceof MediaAiError && error.kind === "rejected") {
            summary.llmNote = "TMDB collections only — /group-franchises is not available on media-ai.";
          } else {
            summary.llmNote = "TMDB collections only — local LLM offline.";
          }
          llmSuggestions = [];
          absorbedTmdbCollectionIds.clear();
        }
      }

      if (signal.aborted) {
        summary.cancelled = true;
        return summary;
      }

      const dismissed = this.deps.store().dismissedKeys();
      // Groups that already have a folder with all of their movies need no suggestion.
      const folderIds = Object.values(this.deps.folders?.() ?? {})
        .filter((folder) => folder.kind === "franchise")
        .map((folder) => new Set(resolved.filter((m) => folder.paths.includes(m.path)).map((m) => m.tmdbId)));
      const hasFolder = (s: FranchiseSuggestion) => folderIds.some((ids) => s.members.every((m) => ids.has(m.tmdbId)));
      for (const s of llmSuggestions) {
        if (!dismissed.has(s.key) && !hasFolder(s)) {
          finalSuggestions.push(s);
          summary.llmGroups += 1;
        }
      }
      for (const s of tmdbSuggestions) {
        if (s.tmdbCollectionId && absorbedTmdbCollectionIds.has(s.tmdbCollectionId)) continue;
        if (!dismissed.has(s.key) && !hasFolder(s)) {
          finalSuggestions.push(s);
          summary.tmdbGroups += 1;
        }
      }

      finalSuggestions.sort((a, b) => b.members.length - a.members.length || a.name.localeCompare(b.name));
      summary.found = finalSuggestions.length;
      this.deps.store().replace(finalSuggestions);
      return summary;
    } finally {
      this.controller = null;
      this.scanState = {
        running: false,
        done: this.scanState.done,
        total: this.scanState.total,
        summary,
      };
    }
  }

  /** Creates the suggested folder, or adds the missing movies when the collection already has one. */
  private applySuggestion(item: FranchiseSuggestion): string {
    const store = this.deps.store();
    const paths = item.members.map((m) => m.path);
    const folder = item.tmdbCollectionId && this.deps.addToFolder
      ? this.findFranchiseFolder(item.tmdbCollectionId, new Set(paths)) : null;
    let folderId: string;
    if (folder) {
      folderId = folder.id;
      for (const p of paths) {
        if (!folder.paths.includes(p)) this.deps.addToFolder!(folderId, p);
      }
    } else {
      folderId = this.deps.createFolderWithMembers(item.name, paths, "franchise");
      if (item.tmdbCollectionId) store.recordApplied(folderId, item.tmdbCollectionId);
    }
    store.remove(item.id);
    return folderId;
  }

  apply(id: string): string {
    const item = this.deps.store().get(id);
    if (!item) throw new Error("This franchise suggestion no longer exists.");
    return this.applySuggestion(item);
  }

  applyAll(): { created: number; failed: number; errors: string[] } {
    const items = this.deps.store().list();
    let created = 0;
    let failed = 0;
    const errors: string[] = [];
    for (const item of items) {
      try {
        this.applySuggestion(item);
        created += 1;
      } catch (error) {
        failed += 1;
        errors.push(error instanceof Error ? error.message : String(error));
        // Cloud sync missing will fail identically for every remaining suggestion.
        if (/cloud sync/i.test(errors[errors.length - 1])) break;
      }
    }
    return { created, failed, errors };
  }

  private readonly collectionCache = new Map<number, { fetchedAt: number; details: FolderCollectionDetails | null }>();
  private readonly legacyChecked = new Set<string>();
  private legacyClassifyPromise: Promise<boolean> | null = null;

  /** Returns a copy of `folders` with `kind: "franchise"` applied to any folder tracked in `applied`. */
  enrichFolders(source: MovieFolders): MovieFolders {
    const appliedIds = this.deps.store().appliedFolderIds();
    if (!appliedIds.size) return source;
    const out: MovieFolders = {};
    for (const [id, folder] of Object.entries(source)) {
      out[id] = !folder.kind && appliedIds.has(id) ? { ...folder, kind: "franchise" } : folder;
    }
    return out;
  }

  /**
   * One-time background migration for pre-`kind` franchise folders (e.g. synced from another device
   * before `kind` existed). Marks a folder as `"franchise"` only when its checked movies belong to
   * a single TMDB collection with a clear majority (>= 2 movies and >= 60%), so custom mixed folders
   * stay in Folders.
   */
  classifyLegacyFolders(
    source: MovieFolders,
    markFranchise: (id: string) => boolean = (id) => setFolderKindLocal(id, "franchise"),
  ): Promise<boolean> {
    if (this.legacyClassifyPromise) return this.legacyClassifyPromise;
    const run = async (): Promise<boolean> => {
      let changed = false;
      const store = this.deps.store();
      const pending: Array<[string, readonly string[]]> = [];
      for (const [id, folder] of Object.entries(source)) {
        if (folder.kind === "franchise") continue;
        if (store.appliedCollectionId(id)) {
          if (markFranchise(id)) changed = true;
          continue;
        }
        if (this.legacyChecked.has(id) || folder.paths.length < 2) continue;
        this.legacyChecked.add(id);
        pending.push([id, folder.paths]);
      }
      if (!pending.length || !this.deps.tmdb.hasKey()) return changed;

      const byPath = new Map(this.deps.movies().map((m) => [m.path, m]));
      for (const [folderId, folderPaths] of pending) {
        const counts = new Map<number, number>();
        let checked = 0;
        for (const p of folderPaths.slice(0, 6)) {
          const movie = byPath.get(p);
          let title = movie?.title || "";
          let year = movie?.year || "";
          if (!title) {
            const parsed = parseTitle(path.posix.basename(p.replace(/\\/g, "/")));
            title = parsed.title;
            year = parsed.year || "";
          }
          if (!title) continue;
          try {
            const tmdbId = await this.deps.tmdb.searchMovieTmdbId(title, year);
            if (!tmdbId) continue;
            checked += 1;
            const info = await this.deps.tmdb.getMovieCollection(tmdbId);
            if (info) counts.set(info.id, (counts.get(info.id) ?? 0) + 1);
          } catch { /* Best-effort lookup. */ }
        }
        if (counts.size === 1) {
          const [[collectionId, matched]] = [...counts.entries()];
          if (matched >= 2 && matched >= Math.ceil(checked * 0.6)) {
            store.recordApplied(folderId, collectionId);
            if (markFranchise(folderId)) changed = true;
          }
        }
      }
      return changed;
    };
    this.legacyClassifyPromise = run().finally(() => { this.legacyClassifyPromise = null; });
    return this.legacyClassifyPromise;
  }

  /** Checks folders again that were skipped while there was no TMDB key. */
  forgetLegacyChecks(): void {
    this.legacyChecked.clear();
  }

  /** Loads TMDB collection details (backdrop, overview, released parts in release order) for a folder. */
  async getFolderCollection(folderId: string, folderPaths?: readonly string[]): Promise<FolderCollectionDetails | null> {
    if (!this.deps.tmdb.hasKey() || !this.deps.tmdb.getCollectionDetails) return null;
    let collectionId = this.deps.store().appliedCollectionId(folderId);

    // Fallback for folders created before `applied` tracking existed: infer from member movies.
    if (!collectionId && folderPaths?.length) {
      const byPath = new Map(this.deps.movies().map((m) => [m.path, m]));
      const counts = new Map<number, number>();
      for (const p of folderPaths.slice(0, 6)) {
        const movie = byPath.get(p);
        let title = movie?.title || "";
        let year = movie?.year || "";
        if (!title) {
          // On a Remote Host client without a local Drive snapshot, parse directly from the filename.
          const parsed = parseTitle(path.posix.basename(p.replace(/\\/g, "/")));
          title = parsed.title;
          year = parsed.year || "";
        }
        if (!title) continue;
        try {
          const tmdbId = await this.deps.tmdb.searchMovieTmdbId(title, year);
          if (!tmdbId) continue;
          const info = await this.deps.tmdb.getMovieCollection(tmdbId);
          if (!info) continue;
          const next = (counts.get(info.id) ?? 0) + 1;
          counts.set(info.id, next);
          if (next >= 2) {
            collectionId = info.id;
            break;
          }
        } catch { /* Best-effort lookup. */ }
      }
      if (!collectionId && counts.size === 1) {
        collectionId = [...counts.keys()][0];
      }
      if (collectionId) {
        this.deps.store().recordApplied(folderId, collectionId);
      }
    }

    if (!collectionId) return null;
    const cached = this.collectionCache.get(collectionId);
    if (cached && Date.now() - cached.fetchedAt < 24 * 60 * 60 * 1000) return cached.details;
    const details = await this.deps.tmdb.getCollectionDetails(collectionId).catch(() => null);
    if (details) this.collectionCache.set(collectionId, { fetchedAt: Date.now(), details });
    return details;
  }

  dismiss(id: string): boolean {
    return this.deps.store().dismiss(id);
  }
}

// ---------- default wiring ----------

function collectLibraryMovies(): FranchiseMovieInput[] {
  const driveFiles = getLibrarySnapshot().files;
  const localFiles = getLocalLibraryItemsWithStatus();
  const rawEntries: Array<{ path: string; name: string }> = [
    ...driveFiles.map((f) => ({ path: f.Path, name: f.Name })),
    ...localFiles.map((f) => ({ path: f.path, name: f.name })),
  ];

  const movies: FranchiseMovieInput[] = [];
  const seen = new Set<string>();
  for (const file of rawEntries) {
    if (!isVideoItem(file.path) || isLumexTempPath(file.path) || seen.has(file.path)) continue;
    const ov = getOverride(file.path);
    if (resolveEpisode(file.path, ov?.media)) continue;
    const { title, year, poster: ovPoster } = resolveDisplay(file.path, file.name);
    if (!title) continue;
    const posterEntry = getPosterEntry(makePosterKey(title, year));
    const candidatePoster = ovPoster || posterEntry?.posterUrl || posterEntry?.url || "";
    const posterUrl = /^https:\/\/image\.tmdb\.org\/t\/p\//.test(candidatePoster) ? candidatePoster : undefined;
    seen.add(file.path);
    movies.push({
      path: file.path,
      title,
      year,
      ...(posterUrl ? { posterUrl } : {}),
    });
  }
  return movies;
}

const defaultTmdb: FranchiseTmdbApi = {
  hasKey: () => Boolean(getTmdbApiKey()),
  async searchMovieTmdbId(title: string, year: string): Promise<number | null> {
    const key = tmdbIdCacheKey(title, year);
    const cached = readCachedTmdbId(key, { allowStale: false });
    if (cached.hit) return cached.tmdbId;
    const params: Record<string, string> = { query: title, language: "en-US", include_adult: "false" };
    if (/^\d{4}$/.test(year)) params.year = year;
    const data = await getTmdbJson("search/movie", params);
    const matches = bestMovieTitleMatches(tmdbRecords(data.results), title, (entry) => [entry.title, entry.original_title]);
    const best = matches[0];
    const id = best && typeof best.id === "number" && Number.isSafeInteger(best.id) && best.id > 0 ? best.id : null;
    writeCachedTmdbId(key, id);
    return id;
  },
  async getMovieCollection(tmdbId: number): Promise<FranchiseCollectionInfo | null | undefined> {
    const cached = readCachedSimilar(tmdbId, { allowStale: true });
    if (cached && cached.collectionInfo !== undefined) return cached.collectionInfo;
    const data = await getTmdbJson(`movie/${tmdbId}`, { language: "en-US" });
    const raw = data.belongs_to_collection as { id?: unknown; name?: unknown } | null | undefined;
    const id = typeof raw?.id === "number" && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : 0;
    const name = typeof raw?.name === "string" ? raw.name.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
    return id && name ? { id, name } : null;
  },
  async getCollectionPartCount(collectionId: number): Promise<number | undefined> {
    const data = await getTmdbJson(`collection/${collectionId}`, { language: "en-US" });
    const now = Date.now();
    const parts = tmdbRecords(data.parts).filter((part) => {
      if (part.adult === true) return false;
      const release = typeof part.release_date === "string" ? part.release_date : "";
      if (!release) return false;
      const time = Date.parse(release);
      return Number.isFinite(time) && time <= now;
    });
    return parts.length || undefined;
  },
  async getCollectionDetails(collectionId: number): Promise<FolderCollectionDetails | null> {
    const data = await getTmdbJson(`collection/${collectionId}`, { language: "en-US" });
    const name = typeof data.name === "string" ? cleanCollectionName(data.name) : "";
    if (!name) return null;
    const overview = typeof data.overview === "string" ? data.overview.trim().slice(0, 1000) : "";
    const backdropPath = tmdbImagePath(data.backdrop_path) ? data.backdrop_path : "";
    const now = Date.now();
    const parts: FolderCollectionPart[] = tmdbRecords(data.parts)
      .filter((part) => {
        if (part.adult === true) return false;
        const release = typeof part.release_date === "string" ? part.release_date : "";
        if (!release) return false;
        const time = Date.parse(release);
        return Number.isFinite(time) && time <= now;
      })
      .map((part) => {
        const id = typeof part.id === "number" && Number.isSafeInteger(part.id) && part.id > 0 ? part.id : 0;
        const title = typeof part.title === "string" ? part.title.trim() : "";
        const releaseDate = typeof part.release_date === "string" ? part.release_date : "";
        const year = /^\d{4}/.test(releaseDate) ? releaseDate.slice(0, 4) : "";
        const posterPath = tmdbImagePath(part.poster_path) ? part.poster_path : "";
        const partBackdrop = tmdbImagePath(part.backdrop_path) ? part.backdrop_path : "";
        if (!id || !title) return null;
        return {
          tmdbId: id,
          title,
          ...(typeof part.original_title === "string" && part.original_title.trim() ? { originalTitle: part.original_title.trim() } : {}),
          year,
          ...(releaseDate ? { releaseDate } : {}),
          ...(posterPath ? { posterUrl: `https://image.tmdb.org/t/p/w342${posterPath}` } : {}),
          ...(partBackdrop ? { backdropUrl: `https://image.tmdb.org/t/p/w780${partBackdrop}` } : {}),
          ...(typeof part.overview === "string" && part.overview.trim() ? { overview: part.overview.trim().slice(0, 1200) } : {}),
          ...(typeof part.vote_average === "number" && Number.isFinite(part.vote_average) ? { voteAverage: part.vote_average } : {}),
        };
      })
      .filter((p): p is FolderCollectionPart => Boolean(p))
      .sort((a, b) => (a.releaseDate || a.year || "9999").localeCompare(b.releaseDate || b.year || "9999") || a.title.localeCompare(b.title));

    // Fall back to the first part's backdrop when TMDB omits the collection backdrop.
    const resolvedBackdrop = backdropPath
      ? `https://image.tmdb.org/t/p/w1280${backdropPath}`
      : parts.find((p) => p.backdropUrl)?.backdropUrl;

    return {
      tmdbCollectionId: collectionId,
      name,
      ...(overview ? { overview } : {}),
      ...(resolvedBackdrop ? { backdropUrl: resolvedBackdrop } : {}),
      parts,
    };
  },
};

let singleton: FranchiseDetector | null = null;
let storeSingleton: FranchiseReviewStore | null = null;

export function getFranchiseDetector(): FranchiseDetector {
  if (!singleton) {
    storeSingleton = new FranchiseReviewStore();
    singleton = new FranchiseDetector({
      store: () => storeSingleton!,
      movies: collectLibraryMovies,
      tmdb: defaultTmdb,
      client: () => createMediaAiClient(),
      createFolderWithMembers(name: string, paths: string[], kind?: FolderKind): string {
        const folderId = createFolder(name, kind);
        for (const p of paths) {
          setFolderMembership(folderId, p, true);
        }
        return folderId;
      },
      folders: getFolders,
      addToFolder: (folderId, moviePath) => setFolderMembership(folderId, moviePath, true),
      isEnabled: () => isLabEnabled("localAi"),
    });
    onLabsChanged((next, _prev, changed) => {
      if (changed.includes("localAi") && !next.localAi) {
        singleton?.cancel();
      }
    });
  }
  return singleton;
}

let foldersChangedListener: (() => void) | null = null;

function fileNewMovies(): void {
  if (!foldersChangedListener) return;
  void getFranchiseDetector().fileNewMovies().then((changed) => {
    if (changed) foldersChangedListener?.();
  }).catch((error: unknown) => diagnosticLog("app", `Franchise check stopped: ${String(error)}`));
}

/** Call after a TMDB key was set: movies and folders that waited for one are checked now. */
export function retryFranchiseChecks(): void {
  singleton?.forgetLegacyChecks();
  fileNewMovies();
}

/** Notes a finished download or upload. It is checked right away, or once `startFranchiseFiling` has run. */
export function checkNewMovieForFranchise(moviePath: string): void {
  getFranchiseDetector();
  storeSingleton!.addPending(moviePath);
  fileNewMovies();
}

/** Starts checking new movies. Call after cloud sync starts: folder edits need its queue. */
export function startFranchiseFiling(onFoldersChanged: () => void): void {
  getFranchiseDetector();
  // A job that finished while Lumex was closed is replayed before cloud sync starts, which drops its
  // library edit. The server ignores folder edits for movies it doesn't know, so send those again first.
  for (const moviePath of storeSingleton!.pendingMovies()) {
    const entry = getDriveLibraryEntry(moviePath);
    if (entry) queueSync("/api/library/upsert", { ...entry });
  }
  foldersChangedListener = onFoldersChanged;
  fileNewMovies();
}
