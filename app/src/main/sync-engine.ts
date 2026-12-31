import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { SyncStatus } from "../shared/types";
import { TRACK_NAMES_ENDPOINT, type QueuedEdit } from "./sync-events";
export type { SyncStatus } from "../shared/types";

export interface SyncOperation {
  id: string;
  endpoint: string;
  payload: Record<string, unknown>;
}

const LEGACY_SYNC_DOMAINS = ["library", "overrides", "meta", "posters", "preferences", "progress", "history"] as const;
const SYNC_DOMAINS = [...LEGACY_SYNC_DOMAINS, "folders", "watchlist", "discover", "playbackSettings"] as const;
const FULL_SYNC_INTERVAL = 15_000;
const PROGRESS_POLL_INTERVAL = 2_000;
type SyncDomain = typeof SYNC_DOMAINS[number];
type Revisions = Partial<Record<SyncDomain, string>>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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
    this.status = { enabled: true, connected: false, pending: this.pending.length, lastSyncAt: null, error: null };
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
    try { this.persist(); } catch (err) { this.pending.length = queued; throw err; }
    this.options.changed?.();
    // Keep an offline retry's backoff, but send new edits ahead of an idle poll.
    this.immediatePending ||= immediate;
    if (this.status.connected || !this.timer) this.schedule(this.immediatePending ? 0 : 750);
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
      const batch = progressOnly ? [] : this.sendablePending().slice(0, 100);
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
