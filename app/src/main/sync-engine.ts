import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { SyncStatus } from "../shared/types";
import { TRACK_NAMES_ENDPOINT, type QueuedEdit } from "./sync-events";
import { isServerStorage, libraryFiles, looksReplaced } from "./sync-storage";
export type { SyncStatus } from "../shared/types";

export interface SyncOperation {
  id: string;
  endpoint: string;
  payload: Record<string, unknown>;
}

const LEGACY_SYNC_DOMAINS = ["library", "overrides", "meta", "posters", "preferences", "progress", "history"] as const;
const SYNC_DOMAINS = [...LEGACY_SYNC_DOMAINS, "folders", "watchlist", "discover", "playbackSettings"] as const;
const RECONCILE_ENDPOINT = "/api/library/reconcile";
/** A refresh that drops fewer files than this from a storage that matched before is sent without a check. */
const MIN_REMOVED_TO_CHECK = 5;
const FULL_SYNC_INTERVAL = 15_000;
const PROGRESS_POLL_INTERVAL = 2_000;
type SyncDomain = typeof SYNC_DOMAINS[number];
type Revisions = Partial<Record<SyncDomain, string>>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const removedPaths = (op: SyncOperation): string[] =>
  Array.isArray(op.payload.removed) ? op.payload.removed.filter((entry): entry is string => typeof entry === "string") : [];

const isWatchlistSyncEndpoint = (endpoint: string): boolean =>
  endpoint.startsWith("/api/watchlist/") || endpoint.startsWith("/api/discover/");

const isPlaybackSettingsSyncEndpoint = (endpoint: string): boolean =>
  endpoint.startsWith("/api/playback-settings/");

function validState(state: unknown, required: readonly string[]): state is Record<string, unknown> {
  if (!isRecord(state) || required.some((key) => !(key in state))) return false;
  return Object.entries(state).every(([key, value]) => {
    if (!SYNC_DOMAINS.includes(key as SyncDomain)) return false;
    if (key === "history") return Array.isArray(value);
    if (key === "library") return isRecord(value) && Array.isArray(value.files);
    if (key === "watchlist") return isRecord(value) && Array.isArray(value.items);
    if (key === "discover") return isRecord(value) && isRecord(value.dismissed) && isRecord(value.seen);
    if (key === "playbackSettings") return isRecord(value) && isRecord(value.tracks);
    return isRecord(value);
  });
}

/** Optional server capabilities. Unknown names are ignored, so either side can be older. */
export interface SyncFeatures {
  overrideMedia?: boolean;
  overrideMarkers?: boolean;
  playbackSettings?: boolean;
  trackNames?: boolean;
}

function parseFeatures(raw: unknown): SyncFeatures {
  const names = Array.isArray(raw) ? raw.filter((name): name is string => typeof name === "string").slice(0, 32) : [];
  const features: SyncFeatures = {};
  if (names.includes("override-media")) features.overrideMedia = true;
  if (names.includes("override-markers")) features.overrideMarkers = true;
  if (names.includes("playback-settings")) features.playbackSettings = true;
  if (names.includes("track-names")) features.trackNames = true;
  return features;
}

export function writeAtomic(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const tmp = `${filename}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filename);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

/** A persisted outbox. Only an acknowledged batch can leave the queue. */
export class SyncEngine {
  private pending: SyncOperation[];
  private migrated: boolean;
  private watchlistMigrated: boolean;
  private watchlistSupported: boolean | null = null;
  private playbackSettingsMigrated: boolean;
  private playbackSettingsSupported: boolean | null = null;
  private flight: Promise<void> | null = null;
  private progressFlight = false;
  private progressPolling = false;
  private nextFullSyncAt = 0;
  private immediatePending = false;
  private timer: NodeJS.Timeout | null = null;
  private timerDue = 0;
  private stopped = false;
  /** This storage held the server's library when they were compared. */
  private storageVerified: boolean;
  /** Files this computer added to the server's library before the comparison. They prove nothing. */
  private ownPaths: string[];
  /** Set while nothing is exchanged, because the storage does not look like the server's. */
  private held = false;
  /** Compare again. Not on every poll: it reads the server's whole state. */
  private recheck = true;
  /** The refresh that passed the comparison. A newer one is not sent before its own. */
  private checkedListing = "";
  private status: SyncStatus;
  // Tokens are kept with their un-applied patches in memory. A restart requests
  // a fresh snapshot instead of trusting tokens whose cache writes may have failed.
  private revisions: Revisions = {};
  private deferredState: Record<string, unknown> = {};
  // Capabilities of the server that produced deferredState. Older servers send none.
  private features: SyncFeatures = {};

  constructor(private options: {
    filename: string;
    url: string;
    token: string;
    bootstrap: () => Record<string, unknown>;
    watchlistBootstrap?: () => Record<string, unknown> | null;
    playbackSettingsBootstrap?: () => Record<string, unknown> | null;
    apply: (state: Record<string, unknown>, features: SyncFeatures) => void;
    /** Compares this computer's storage with the server's library before it can delete from it. */
    storage?: {
      /** This server was last used with another remote, so nothing is exchanged before a comparison. */
      changed: boolean;
    };
    changed?: () => void;
    request?: typeof fetch;
  }) {
    // Fail closed on a damaged outbox: silently starting over would lose offline edits.
    const saved = fs.existsSync(options.filename)
      ? JSON.parse(fs.readFileSync(options.filename, "utf8")) : { pending: [], migrated: false, watchlistMigrated: false };
    if (!saved || !Array.isArray(saved.pending) || saved.pending.some((op: SyncOperation) =>
      !op || typeof op.id !== "string" || typeof op.endpoint !== "string" || !op.payload || typeof op.payload !== "object")) {
      throw new Error("Cloud sync queue is damaged; restore it from backup before syncing.");
    }
    this.pending = saved.pending;
    this.migrated = Boolean(saved.migrated);
    this.watchlistMigrated = Boolean(saved.watchlistMigrated);
    this.playbackSettingsMigrated = Boolean(saved.playbackSettingsMigrated);
    // Queues from before this check belong to installs that already sync.
    this.storageVerified = typeof saved.storageVerified === "boolean" ? saved.storageVerified : this.migrated;
    this.ownPaths = Array.isArray(saved.ownPaths) ? saved.ownPaths.filter((entry: unknown) => typeof entry === "string") : [];
    this.status = { enabled: true, connected: false, pending: this.pending.length, lastSyncAt: null, error: null };
    if (this.needsListing()) this.hold();
    if (!this.migrated && !this.pending.some((op) => op.endpoint === "/api/sync/migrate")) {
      this.enqueue("/api/sync/migrate", options.bootstrap());
    } else {
      if (this.migrated && !this.watchlistMigrated && options.watchlistBootstrap
        && !this.pending.some((op) => op.endpoint === "/api/watchlist/migrate")) {
        const seed = options.watchlistBootstrap();
        if (seed) {
          this.enqueue("/api/watchlist/migrate", seed);
        } else {
          this.watchlistMigrated = true;
        }
      }
      if (this.migrated && !this.playbackSettingsMigrated && options.playbackSettingsBootstrap
        && !this.pending.some((op) => op.endpoint === "/api/playback-settings/migrate")) {
        const seed = options.playbackSettingsBootstrap();
        if (seed) {
          this.enqueue("/api/playback-settings/migrate", seed);
        } else {
          this.playbackSettingsMigrated = true;
        }
      }
    }
  }

  getStatus(): SyncStatus { return { ...this.status, pending: this.pending.length }; }

  /** Deletes would reach the server although this storage was never compared with its library. */
  isStorageUnchecked(): boolean {
    return Boolean(this.options.storage) && !this.storageVerified && !this.held && !this.hasListing();
  }

  private needsCheck(op: SyncOperation): boolean {
    return Boolean(this.options.storage) && op.endpoint === RECONCILE_ENDPOINT && op.id !== this.checkedListing
      && (!this.storageVerified || removedPaths(op).length >= MIN_REMOVED_TO_CHECK);
  }

  private hasListing(): boolean { return this.pending.some((op) => op.endpoint === RECONCILE_ENDPOINT); }
  private needsListing(): boolean {
    return Boolean(this.options.storage?.changed) && !this.storageVerified && !this.hasListing();
  }

  private hold(): void {
    this.held = true;
    this.status = {
      ...this.status, connected: false,
      error: this.storageVerified || this.hasListing()
        ? "Sync is paused: this computer's cloud storage does not hold the library on your sync server, so syncing could remove movies from it. No movies were removed there, and your library changes stay on this computer. Check the cloud storage, then choose Sync Library from Cloud. For another storage, use another sync server."
        : "Sync is paused: this sync server was last used with another cloud storage. Choose Sync Library from Cloud, so Lumex can check that this one holds the same library.",
    };
  }

  /** Several refreshes become one. An older one, taken from the wrong storage, must not remove what the newest one found. */
  private mergeListings(): SyncOperation | undefined {
    const all = this.pending.filter((op) => op.endpoint === RECONCILE_ENDPOINT);
    const newest = all.at(-1);
    if (!newest || all.length === 1) return newest;
    const here = new Set(libraryFiles(newest.payload.files).map((file) => file.Path));
    const removed = [...new Set(all.flatMap(removedPaths))].filter((entry) => !here.has(entry));
    const merged = { id: randomUUID(), endpoint: RECONCILE_ENDPOINT, payload: { ...newest.payload, removed } };
    const old = this.pending;
    this.pending = old.flatMap((op) => (op === newest ? [merged] : all.includes(op) ? [] : [op]));
    try { this.persist(); } catch (err) { this.pending = old; throw err; }
    return merged;
  }

  /** False when nothing may be sent. Only reads from the server. */
  private async storageAllowsSync(): Promise<boolean> {
    if (this.held && !this.recheck) return false;
    if (this.needsListing()) {
      this.recheck = false;
      this.hold();
      return false;
    }
    if (this.pending.some((op) => this.needsCheck(op))) {
      const listing = this.mergeListings()!;
      this.recheck = false;
      let allowed: boolean;
      try {
        const response = await (this.options.request || fetch)(`${this.options.url}/api/sync/exchange`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ operations: [], revisions: {} }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`Cloud sync returned HTTP ${response.status}`);
        const library = (await response.json() as { state?: { library?: { files?: unknown } } })?.state?.library;
        if (!Array.isArray(library?.files)) throw new Error("Invalid cloud sync response; queued changes were retained.");
        if (this.stopped) return false;
        const own = new Set(this.ownPaths);
        const server = libraryFiles(library.files).filter((file) => this.storageVerified || !own.has(file.Path));
        const files = libraryFiles(listing.payload.files);
        allowed = this.storageVerified ? !looksReplaced(server, files) : isServerStorage(server, files);
        if (allowed && !this.storageVerified && files.length) {
          this.storageVerified = true;
          this.ownPaths = [];
          try { this.persist(); } catch (err) {
            this.storageVerified = false;
            this.ownPaths = [...own];
            throw err;
          }
        }
      } catch (err) {
        this.recheck = true;
        throw err;
      }
      if (!allowed) {
        this.hold();
        return false;
      }
      this.checkedListing = listing.id;
    }
    this.held = false;
    return true;
  }

  private sendablePending(): SyncOperation[] {
    // Wait until a server confirms newer domain support before sending those ops,
    // so older servers keep syncing library/progress/folders without failing the batch.
    return this.pending.filter((op) => {
      if (isWatchlistSyncEndpoint(op.endpoint) && this.watchlistSupported !== true) return false;
      if (isPlaybackSettingsSyncEndpoint(op.endpoint) && this.playbackSettingsSupported !== true) return false;
      if (op.endpoint === TRACK_NAMES_ENDPOINT && !this.features.trackNames) return false;
      return true;
    });
  }

  private persist(): void {
    writeAtomic(this.options.filename, {
      version: 1,
      migrated: this.migrated,
      watchlistMigrated: this.watchlistMigrated,
      playbackSettingsMigrated: this.playbackSettingsMigrated,
      ...(this.options.storage ? { storageVerified: this.storageVerified, ...(this.ownPaths.length ? { ownPaths: this.ownPaths } : {}) } : {}),
      pending: this.pending,
    });
  }

  enqueue(endpoint: string, payload: Record<string, unknown>, immediate = false): void {
    this.enqueueMany([{ endpoint, payload }], immediate);
  }

  /** Queues every operation in order with one durable write, or none of them if that write fails. */
  enqueueMany(ops: QueuedEdit[], immediate = false): void {
    if (!ops.length) return;
    const queued = this.pending.length;
    this.pending.push(...ops.map(({ endpoint, payload }) => ({ id: randomUUID(), endpoint, payload: structuredClone(payload) })));
    const ownPaths = this.ownPaths;
    if (this.options.storage && !this.storageVerified) {
      const added = ops.flatMap(({ endpoint, payload }) =>
        endpoint === "/api/library/upsert" ? String(payload.Path) : endpoint === "/api/movies/rename" ? String(payload.newPath) : []);
      if (added.length) this.ownPaths = [...new Set([...ownPaths, ...added])];
    }
    try { this.persist(); } catch (err) { this.pending.length = queued; this.ownPaths = ownPaths; throw err; }
    const refreshed = ops.some((op) => op.endpoint === RECONCILE_ENDPOINT);
    if (refreshed) this.recheck = true;
    this.options.changed?.();
    // Keep an offline retry's backoff, but send new edits ahead of an idle poll.
    this.immediatePending ||= immediate;
    if (this.status.connected || !this.timer || (refreshed && this.held)) this.schedule(this.immediatePending ? 0 : 750);
  }

  start(): void { this.stopped = false; this.schedule(0); }
  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  refreshOnFocus(): void {
    if (this.stopped) return;
    const lastSyncAt = this.status.lastSyncAt;
    if (this.status.connected && lastSyncAt && Date.now() - Date.parse(lastSyncAt) >= 1000) {
      this.schedule(0);
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.stopped || this.flight) return;
    const due = Date.now() + ms;
    if (this.timer && this.timerDue <= due) return;
    this.clearTimer();
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      const progressOnly = this.progressPolling && this.status.connected && !this.sendablePending().length &&
        Date.now() < this.nextFullSyncAt;
      void this.runExchange(progressOnly);
    }, ms);
    this.timer.unref();
  }

  flush(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.recheck = true;
    if (this.flight && this.progressFlight) return this.flight.then(() => this.flush());
    return this.runExchange(false);
  }

  private runExchange(progressOnly: boolean): Promise<void> {
    if (this.flight) return this.flight;
    this.clearTimer();
    this.progressFlight = progressOnly;
    if (!progressOnly) this.immediatePending = false;
    this.flight = this.exchange(progressOnly).finally(() => {
      this.flight = null;
      if (!progressOnly) this.nextFullSyncAt = Date.now() + FULL_SYNC_INTERVAL;
      if (this.status.connected && this.sendablePending().length) {
        this.schedule(this.immediatePending ? 0 : 750);
      } else if (this.status.connected && this.progressPolling) {
        this.schedule(Math.min(PROGRESS_POLL_INTERVAL, Math.max(0, this.nextFullSyncAt - Date.now())));
      } else {
        this.schedule(FULL_SYNC_INTERVAL);
      }
    });
    return this.flight;
  }

  private async exchange(progressOnly: boolean): Promise<void> {
    let notify = !progressOnly;
    try {
      const checking = this.recheck;
      const check = this.held || this.needsListing() || this.pending.some((op) => this.needsCheck(op));
      if (!progressOnly && check && !await this.storageAllowsSync()) {
        if (checking) this.options.changed?.();
        return;
      }
      let batch = progressOnly ? [] : this.sendablePending().slice(0, 100);
      // A refresh that finished during the comparison waits for its own.
      const unchecked = batch.findIndex((op) => this.needsCheck(op));
      if (unchecked >= 0) batch = batch.slice(0, unchecked);
      const revisions = progressOnly ? { progress: this.revisions.progress } : this.revisions;
      const response = await (this.options.request || fetch)(`${this.options.url}/api/sync/exchange`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(progressOnly
          ? { operations: batch, revisions, progressOnly: true }
          : { operations: batch, revisions, includeFolders: true, includeWatchlist: true, includePlaybackSettings: true }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Cloud sync returned HTTP ${response.status}${response.status === 400 && batch.some((op) => op.endpoint.startsWith("/api/folders/")) ? "; Railway may need the folder update" : ""}`);
      const result = await response.json() as {
        acknowledged?: string[]; state?: Record<string, unknown>; partial?: boolean; revisions?: Revisions;
        progressPolling?: boolean; features?: unknown;
      };
      // Another connection may have taken over the outbox and the caches. The server knows the IDs of
      // operations it already applied, so sending them again later is safe.
      if (this.stopped) return;
      if (progressOnly && result.progressPolling !== true) {
        this.progressPolling = false;
        return;
      }
      const partial = result.partial === true;
      // Keep existing library sync working until an older Railway server is updated.
      const hasDomain = (name: SyncDomain) =>
        (isRecord(result.state) && name in result.state) || (isRecord(result.revisions) && name in result.revisions);
      const hasFolders = hasDomain("folders");
      const hasWatchlist = hasDomain("watchlist");
      const hasDiscover = hasDomain("discover");
      const hasPlaybackSettings = hasDomain("playbackSettings");
      const domains: SyncDomain[] = progressOnly
        ? ["progress"]
        : [
            ...LEGACY_SYNC_DOMAINS,
            ...(hasFolders ? (["folders"] as const) : []),
            ...(hasWatchlist ? (["watchlist"] as const) : []),
            ...(hasDiscover ? (["discover"] as const) : []),
            ...(hasPlaybackSettings ? (["playbackSettings"] as const) : []),
          ];
      const validRevisions = isRecord(result.revisions) && domains.every((domain) =>
        typeof result.revisions![domain] === "string" && /^\d+$/.test(result.revisions![domain]!));
      const required = partial && validRevisions
        ? domains.filter((domain) => revisions[domain] !== result.revisions![domain]) : domains;
      if (!Array.isArray(result.acknowledged) || (partial && !validRevisions) || !validState(result.state, required)
        || (progressOnly && (!partial || Object.keys(result.state).some((key) => key !== "progress")
          || Object.keys(result.revisions!).some((key) => key !== "progress")))
        || batch.some((op) => !result.acknowledged!.includes(op.id))) {
        throw new Error("Invalid cloud sync response; queued changes were retained.");
      }
      if (!progressOnly) {
        this.watchlistSupported = hasWatchlist && hasDiscover;
        this.playbackSettingsSupported = hasPlaybackSettings;
      }
      // New edits can be appended while the request is in flight. Leave their optimistic state
      // untouched until the next exchange has acknowledged them too.
      const old = this.pending;
      const migrated = this.migrated;
      const watchlistMigrated = this.watchlistMigrated;
      const playbackSettingsMigrated = this.playbackSettingsMigrated;
      const sentIds = new Set(batch.map((sent) => sent.id));
      this.pending = this.pending.filter((op) => !sentIds.has(op.id));
      this.migrated = true;
      if (this.watchlistSupported && (!this.pending.some((op) => op.endpoint === "/api/watchlist/migrate"))) {
        this.watchlistMigrated = true;
      }
      if (this.playbackSettingsSupported && (!this.pending.some((op) => op.endpoint === "/api/playback-settings/migrate"))) {
        this.playbackSettingsMigrated = true;
      }
      try {
        if (batch.length || !migrated || watchlistMigrated !== this.watchlistMigrated || playbackSettingsMigrated !== this.playbackSettingsMigrated) this.persist();
      } catch (err) {
        this.pending = old;
        this.migrated = migrated;
        this.watchlistMigrated = watchlistMigrated;
        this.playbackSettingsMigrated = playbackSettingsMigrated;
        throw err;
      }
      // Only changed domains reach the store: a playback update must not replace
      // newly fetched metadata with an older in-memory snapshot.
      this.deferredState = { ...this.deferredState, ...result.state };
      if (!progressOnly) this.features = parseFeatures(result.features);
      if (this.sendablePending().length === 0 && Object.keys(this.deferredState).length) {
        this.options.apply(this.deferredState, this.features);
        this.deferredState = {};
        notify = true;
      }
      this.revisions = partial ? { ...(progressOnly ? this.revisions : {}), ...result.revisions } : {};
      this.progressPolling = partial && result.progressPolling === true;
      this.status = { ...this.status, connected: true, error: null, lastSyncAt: new Date().toISOString() };
    } catch (err) {
      this.status = { ...this.status, connected: false, error: err instanceof Error ? err.message : "Cloud sync failed" };
      notify = true;
    }
    if (notify) this.options.changed?.();
  }
}
