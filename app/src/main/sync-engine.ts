import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { SyncStatus } from "../shared/types";
export type { SyncStatus } from "../shared/types";

export interface SyncOperation {
  id: string;
  endpoint: string;
  payload: Record<string, unknown>;
}

const LEGACY_SYNC_DOMAINS = ["library", "overrides", "meta", "posters", "preferences", "progress", "history"] as const;
const SYNC_DOMAINS = [...LEGACY_SYNC_DOMAINS, "folders"] as const;
type SyncDomain = typeof SYNC_DOMAINS[number];
type Revisions = Partial<Record<SyncDomain, string>>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function validState(state: unknown, required: readonly string[]): state is Record<string, unknown> {
  if (!isRecord(state) || required.some((key) => !(key in state))) return false;
  return Object.entries(state).every(([key, value]) => {
    if (!SYNC_DOMAINS.includes(key as SyncDomain)) return false;
    if (key === "history") return Array.isArray(value);
    if (key === "library") return isRecord(value) && Array.isArray(value.files);
    return isRecord(value);
  });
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
  private flight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private status: SyncStatus;
  // Tokens are kept with their un-applied patches in memory. A restart requests
  // a fresh snapshot instead of trusting tokens whose cache writes may have failed.
  private revisions: Revisions = {};
  private deferredState: Record<string, unknown> = {};

  constructor(private options: {
    filename: string;
    url: string;
    token: string;
    bootstrap: () => Record<string, unknown>;
    apply: (state: Record<string, unknown>) => void;
    changed?: () => void;
    request?: typeof fetch;
  }) {
    // Fail closed on a damaged outbox: silently starting over would lose offline edits.
    const saved = fs.existsSync(options.filename)
      ? JSON.parse(fs.readFileSync(options.filename, "utf8")) : { pending: [], migrated: false };
    if (!saved || !Array.isArray(saved.pending) || saved.pending.some((op: SyncOperation) =>
      !op || typeof op.id !== "string" || typeof op.endpoint !== "string" || !op.payload || typeof op.payload !== "object")) {
      throw new Error("Cloud sync queue is damaged; restore it from backup before syncing.");
    }
    this.pending = saved.pending;
    this.migrated = Boolean(saved.migrated);
    this.status = { enabled: true, connected: false, pending: this.pending.length, lastSyncAt: null, error: null };
    if (!this.migrated && !this.pending.some((op) => op.endpoint === "/api/sync/migrate")) {
      this.enqueue("/api/sync/migrate", options.bootstrap());
    }
  }

  getStatus(): SyncStatus { return { ...this.status, pending: this.pending.length }; }

  private persist(): void {
    writeAtomic(this.options.filename, { version: 1, migrated: this.migrated, pending: this.pending });
  }

  enqueue(endpoint: string, payload: Record<string, unknown>): void {
    const op = { id: randomUUID(), endpoint, payload: structuredClone(payload) };
    this.pending.push(op);
    try { this.persist(); } catch (err) { this.pending.pop(); throw err; }
    this.options.changed?.();
    this.schedule(750);
  }

  start(): void { this.stopped = false; this.schedule(0); }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, ms);
    this.timer.unref();
  }

  flush(): Promise<void> {
    if (this.flight) return this.flight;
    this.flight = this.exchange().finally(() => {
      this.flight = null;
      this.schedule(this.status.connected && this.pending.length ? 750 : 15_000);
    });
    return this.flight;
  }

  private async exchange(): Promise<void> {
    try {
      const batch = this.pending.slice(0, 100);
      const response = await (this.options.request || fetch)(`${this.options.url}/api/sync/exchange`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ operations: batch, revisions: this.revisions, includeFolders: true }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Cloud sync returned HTTP ${response.status}${response.status === 400 && batch.some((op) => op.endpoint.startsWith("/api/folders/")) ? "; Railway may need the folder update" : ""}`);
      const result = await response.json() as {
        acknowledged?: string[]; state?: Record<string, unknown>; partial?: boolean; revisions?: Revisions;
      };
      const partial = result.partial === true;
      // Keep existing library sync working until an older Railway server is updated.
      const hasFolders = (isRecord(result.state) && "folders" in result.state) || (isRecord(result.revisions) && "folders" in result.revisions);
      const domains = hasFolders ? SYNC_DOMAINS : LEGACY_SYNC_DOMAINS;
      const validRevisions = isRecord(result.revisions) && domains.every((domain) =>
        typeof result.revisions![domain] === "string" && /^\d+$/.test(result.revisions![domain]!));
      const required = partial && validRevisions
        ? domains.filter((domain) => this.revisions[domain] !== result.revisions![domain]) : domains;
      if (!Array.isArray(result.acknowledged) || (partial && !validRevisions) || !validState(result.state, required)
        || batch.some((op) => !result.acknowledged!.includes(op.id))) {
        throw new Error("Invalid cloud sync response; queued changes were retained.");
      }
      // New edits can be appended while the request is in flight. Leave their optimistic state
      // untouched until the next exchange has acknowledged them too.
      const old = this.pending;
      const migrated = this.migrated;
      this.pending = this.pending.filter((op) => !batch.some((sent) => sent.id === op.id));
      this.migrated = true;
      try { if (batch.length || !migrated) this.persist(); } catch (err) { this.pending = old; this.migrated = migrated; throw err; }
      // Only changed domains reach the store: a playback update must not replace
      // newly fetched metadata with an older in-memory snapshot.
      this.deferredState = { ...this.deferredState, ...result.state };
      if (this.pending.length === 0 && Object.keys(this.deferredState).length) {
        this.options.apply(this.deferredState);
        this.deferredState = {};
      }
      this.revisions = partial ? { ...result.revisions } : {};
      this.status = { ...this.status, connected: true, error: null, lastSyncAt: new Date().toISOString() };
    } catch (err) {
      this.status = { ...this.status, connected: false, error: err instanceof Error ? err.message : "Cloud sync failed" };
    }
    this.options.changed?.();
  }
}
