import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./json-file";
import { isLabEnabled, labDisabledError, onLabsChanged } from "./labs";
import type { MovieCopyKind } from "../shared/types";
import { isMovieCopyKind } from "./movie-copies";

/**
 * Persistent, one-at-a-time queue of background Deep Cleans and smaller copies.
 *
 * The queue only decides *what runs next* and remembers it across restarts. The
 * actual work (stream the cloud original through the sandbox, verify, swap
 * recoverably) is the existing cloud cleaner, injected as `start`.
 */

export type DeepCleanState = "queued" | "running" | "failed";

export interface DeepCleanEntry {
  id: string;
  path: string;
  /** Makes a smaller copy of the movie instead of deep cleaning it. */
  copy?: MovieCopyKind;
  state: DeepCleanState;
  addedAt: number;
  attempts: number;
  error?: string;
  /** Hidden staging object while a run is uploading. Persisted so a crash cannot orphan it. */
  stage?: string;
  /** Live transfer job for the running entry. Never persisted. */
  jobId?: string;
  /**
   * This copy can be made without reading the movie back from the cloud, for as long as this process
   * runs. "pending" also means the movie is still being uploaded, so the entry is not saved yet.
   */
  local?: "pending" | "ready";
}

export type DeepCleanOutcome =
  | { status: "done" }
  | { status: "failed"; error: string }
  /** The user cancelled this run. The entry is dropped. */
  | { status: "cancelled" }
  /** The app is exiting. The entry goes back to the queue for the next launch. */
  | { status: "interrupted" };

export interface DeepCleanRun {
  jobId: string;
  done: Promise<DeepCleanOutcome>;
  cancel: () => Promise<{ ok: boolean; error?: string }>;
}

export interface DeepCleanQueueOptions {
  file: string;
  start: (entry: DeepCleanEntry, hooks: { onStage: (stage: string | undefined) => void }) => DeepCleanRun | Promise<DeepCleanRun>;
  /** Extra gate evaluated before every start, e.g. "nothing is playing". */
  canStart?: () => boolean;
  /** Skip movies that no longer need cleaning. */
  isAlreadyDone?: (relPath: string, copy?: MovieCopyKind) => boolean;
  /** Optional gate for whether Deep Clean entries (non-copy) may run. Defaults to `isLabEnabled("deepCleanTools")`. */
  isDeepCleanEnabled?: () => boolean;
  onChange?: () => void;
}

export interface DeepCleanQueueSnapshot {
  idleOnly: boolean;
  tempDisk: boolean;
  entries: DeepCleanEntry[];
}

type StoredEntry = Pick<DeepCleanEntry, "id" | "path" | "state" | "addedAt" | "attempts" | "error" | "stage">;

interface Stored {
  version: 1;
  idleOnly: boolean;
  tempDisk?: boolean;
  entries: StoredEntry[];
  /**
   * Smaller copies, with their place in the whole queue. They are kept apart because an older Lumex
   * ignores `copy` and would deep clean the original instead.
   */
  copies?: Array<StoredEntry & { copy: MovieCopyKind; at: number }>;
  /** Unfinished uploads of copies whose movie has not arrived yet, to remove after a crash. */
  pendingStages?: Array<{ path: string; stage: string }>;
}

const MAX_ENTRIES = 500;
const STAGE_NAME = /^\.lumex-(?:clean-[0-9a-f-]{36}\.stage\.mkv|copy-[0-9a-f-]{36}\.stage\.mp4)$/i;

/**
 * True only for a hidden cleaner staging object that belongs next to `moviePath`.
 * The queue file is plain JSON on disk, and a stage is later deleted permanently,
 * so a stage name is trusted only if it has exactly the cleaner's own shape.
 */
export function isCleanStageFor(moviePath: string, stage: unknown): stage is string {
  if (typeof stage !== "string" || stage.includes("\0") || stage.includes("\\")) return false;
  const movieDir = path.posix.dirname(moviePath);
  return path.posix.dirname(stage) === movieDir && STAGE_NAME.test(path.posix.basename(stage));
}
const RECHECK_MS = 15_000;

function sanitizeEntry(raw: unknown): DeepCleanEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const entryPath = typeof rec.path === "string" ? rec.path.replace(/\\/g, "/").replace(/^\/+/, "") : "";
  if (!entryPath || entryPath.includes("\0") || entryPath.split("/").includes("..")) return null;
  const id = typeof rec.id === "string" && /^[a-f0-9]{8,32}$/.test(rec.id) ? rec.id : crypto.randomBytes(6).toString("hex");
  const failed = rec.state === "failed";
  return {
    id,
    path: entryPath,
    // A run that was in flight when the app stopped simply goes back to waiting.
    state: failed ? "failed" : "queued",
    addedAt: Number.isFinite(rec.addedAt) ? Number(rec.addedAt) : Date.now(),
    attempts: Number.isSafeInteger(rec.attempts) ? Number(rec.attempts) : 0,
    ...(failed && typeof rec.error === "string" ? { error: rec.error.slice(0, 300) } : {}),
    ...(isCleanStageFor(entryPath, rec.stage) ? { stage: rec.stage } : {}),
  };
}

export class DeepCleanQueue {
  private entries: DeepCleanEntry[] = [];
  private idleOnly = false;
  private tempDisk = false;
  private current: { entry: DeepCleanEntry; run: DeepCleanRun; cancelRequested: boolean } | undefined;
  private starting = false;
  private closing = false;
  /** Cancels requested while the run was still being created. */
  private readonly earlyCancels = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribeLabs: (() => void) | undefined;
  private settled: Promise<void> = Promise.resolve();
  /** Staging objects left behind by a previous process. */
  readonly orphanStages: Array<{ path: string; stage: string }> = [];

  constructor(private readonly options: DeepCleanQueueOptions) {
    this.load();
    if (!this.options.isDeepCleanEnabled) {
      this.unsubscribeLabs = onLabsChanged((next, prev) => {
        if (!prev.deepCleanTools && next.deepCleanTools && !this.closing) {
          this.pump();
        }
      });
    }
  }

  private isDeepCleanAllowed(): boolean {
    try {
      return this.options.isDeepCleanEnabled ? this.options.isDeepCleanEnabled() : isLabEnabled("deepCleanTools");
    } catch {
      return false;
    }
  }

  private load(): void {
    let parsed: Partial<Stored> | undefined;
    try {
      parsed = JSON.parse(fs.readFileSync(this.options.file, "utf8")) as Partial<Stored>;
    } catch {
      return;
    }
    this.idleOnly = parsed.idleOnly === true;
    this.tempDisk = parsed.tempDisk === true;
    for (const raw of Array.isArray(parsed.pendingStages) ? parsed.pendingStages : []) {
      const entry = sanitizeEntry(raw);
      if (entry?.stage) this.orphanStages.push({ path: entry.path, stage: entry.stage });
    }
    const add = (raw: unknown, copy?: MovieCopyKind, at = this.entries.length): void => {
      const entry = sanitizeEntry(raw);
      if (!entry || this.find(entry.path, copy) || this.entries.length >= MAX_ENTRIES) return;
      if (copy) entry.copy = copy;
      if (entry.stage) {
        this.orphanStages.push({ path: entry.path, stage: entry.stage });
        delete entry.stage;
      }
      this.entries.splice(at, 0, entry);
    };
    for (const raw of Array.isArray(parsed.entries) ? parsed.entries : []) add(raw);
    for (const raw of Array.isArray(parsed.copies) ? parsed.copies : []) {
      if (isMovieCopyKind(raw?.copy)) add(raw, raw.copy, Number.isSafeInteger(raw.at) && raw.at >= 0 ? raw.at : undefined);
    }
  }

  private find(relPath: string, copy?: MovieCopyKind): DeepCleanEntry | undefined {
    return this.entries.find((entry) => entry.path === relPath && entry.copy === copy);
  }

  private save(): void {
    const stored = ({ id, path: p, state, addedAt, attempts, error, stage }: DeepCleanEntry): StoredEntry => ({
      id, path: p, state: state === "running" ? "queued" : state, addedAt, attempts,
      ...(error ? { error } : {}), ...(stage ? { stage } : {}),
    });
    const saved = this.entries.filter((entry) => entry.local !== "pending");
    const pendingStages = this.entries.flatMap(({ local, path: p, stage }) => local === "pending" && stage ? [{ path: p, stage }] : []);
    const copies = saved.flatMap((entry, at) => entry.copy ? [{ ...stored(entry), copy: entry.copy, at }] : []);
    const data: Stored = {
      version: 1,
      idleOnly: this.idleOnly,
      ...(this.tempDisk ? { tempDisk: true } : {}),
      entries: saved.filter((entry) => !entry.copy).map(stored),
      ...(copies.length ? { copies } : {}),
      ...(pendingStages.length ? { pendingStages } : {}),
    };
    writeJsonAtomic(this.options.file, data, { mode: 0o600 });
  }

  private changed(): void {
    this.save();
    try { this.options.onChange?.(); } catch { /* listener errors are not queue errors */ }
  }

  snapshot(): DeepCleanQueueSnapshot {
    return { idleOnly: this.idleOnly, tempDisk: this.tempDisk, entries: this.entries.map((entry) => ({ ...entry })) };
  }

  has(relPath: string): boolean {
    return this.entries.some((entry) => entry.path === relPath);
  }

  enqueue(relPath: string, copy?: MovieCopyKind): { ok: boolean; entry?: DeepCleanEntry; error?: string } {
    if (!copy && !this.isDeepCleanAllowed()) {
      return { ok: false, error: labDisabledError("deepCleanTools") };
    }
    const cleanPath = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanPath || cleanPath.includes("\0") || cleanPath.split("/").includes("..")) return { ok: false, error: "Invalid movie path." };
    const existing = this.find(cleanPath, copy);
    if (existing) return { ok: true, entry: { ...existing } };
    if (this.entries.length >= MAX_ENTRIES) return { ok: false, error: "The background queue is full." };
    const entry: DeepCleanEntry = { id: crypto.randomBytes(6).toString("hex"), path: cleanPath, ...(copy ? { copy } : {}), state: "queued", addedAt: Date.now(), attempts: 0 };
    this.entries.push(entry);
    this.changed();
    this.pump();
    return { ok: true, entry: { ...entry } };
  }

  /**
   * Queues copies of a movie that is still being uploaded, ahead of other waiting work so that its
   * temporary data is not held for longer than needed. settleLocal must follow.
   */
  enqueueLocal(relPath: string, copies: readonly MovieCopyKind[]): void {
    for (const copy of copies) {
      const existing = this.find(relPath, copy);
      if (existing?.state === "running") continue;
      // The movie is new, so an older entry with its name is out of date.
      if (existing) this.entries = this.entries.filter((entry) => entry !== existing);
      if (this.entries.length >= MAX_ENTRIES) break;
      const next = this.entries.findIndex((entry) => entry.state === "queued" && !entry.local);
      this.entries.splice(next < 0 ? this.entries.length : next, 0,
        { id: crypto.randomBytes(6).toString("hex"), path: relPath, copy, state: "queued", addedAt: Date.now(), attempts: 0, local: "pending" });
    }
    this.changed();
    this.pump();
  }

  /** Keeps the copies of a movie whose upload succeeded, and drops them otherwise. A running one ends by itself. */
  settleLocal(relPath: string, uploaded: boolean): void {
    const pending = this.entries.filter((entry) => entry.path === relPath && entry.local === "pending");
    if (uploaded) for (const entry of pending) entry.local = "ready";
    else this.entries = this.entries.filter((entry) => !pending.includes(entry) || entry.state === "running");
    this.changed();
  }

  /** True while a waiting or running copy can still use the movie's local data. */
  hasLocal(relPath: string): boolean {
    return this.entries.some((entry) => entry.path === relPath && entry.local && entry.state !== "failed");
  }

  async cancel(id: string): Promise<{ ok: boolean; error?: string }> {
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (!entry) return { ok: false, error: "That item is no longer in the queue." };
    if (entry.state === "running" && this.current?.entry !== entry) {
      this.earlyCancels.add(entry.id);
      await this.settled;
      return { ok: true };
    }
    if (this.current?.entry === entry) {
      this.current.cancelRequested = true;
      const result = await this.current.run.cancel();
      if (!result.ok) {
        this.current.cancelRequested = false;
        return result;
      }
      await this.settled;
      return { ok: true };
    }
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    this.changed();
    return { ok: true };
  }

  retry(id: string): { ok: boolean; error?: string } {
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (!entry || entry.state !== "failed") return { ok: false, error: "Only failed items can be retried." };
    entry.state = "queued";
    delete entry.error;
    this.changed();
    this.pump();
    return { ok: true };
  }

  /** Move a waiting entry. Running and failed entries keep their place. */
  move(id: string, direction: "up" | "down" | "top"): { ok: boolean; error?: string } {
    const waiting = this.entries.filter((entry) => entry.state === "queued");
    const entry = waiting.find((candidate) => candidate.id === id);
    if (!entry) return { ok: false, error: "Only waiting items can be reordered." };
    const at = waiting.indexOf(entry);
    const to = direction === "top" ? 0 : direction === "up" ? at - 1 : at + 1;
    if (to < 0 || to >= waiting.length || to === at) return { ok: true };
    const target = waiting[to];
    const from = this.entries.indexOf(entry);
    this.entries.splice(from, 1);
    const targetIndex = this.entries.indexOf(target);
    this.entries.splice(direction === "down" ? targetIndex + 1 : targetIndex, 0, entry);
    this.changed();
    return { ok: true };
  }

  setIdleOnly(value: boolean): void {
    if (this.idleOnly === value) return;
    this.idleOnly = value;
    this.changed();
    this.pump();
  }

  /** Whether downloads may keep a temporary file to make their copies from. */
  setTempDisk(value: boolean): void {
    if (this.tempDisk === value) return;
    this.tempDisk = value;
    this.changed();
  }

  /** Follow a library rename so a queued movie is still found. */
  renamePath(oldPath: string, newPath: string): void {
    const moved = this.entries.filter((entry) => entry.path === oldPath && !this.find(newPath, entry.copy));
    if (!moved.length) return;
    for (const entry of moved) entry.path = newPath;
    this.changed();
  }

  /** Called for every library removal so the queue never points at a deleted movie. */
  removePath(relPath: string): void {
    const kept = this.entries.filter((entry) => entry.path !== relPath || entry === this.current?.entry);
    if (kept.length === this.entries.length) return;
    this.entries = kept;
    this.changed();
  }

  /** Wait for the queue to have nothing running or about to start. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.starting || this.current) await this.settled.then(() => new Promise((resolve) => setImmediate(resolve)));
  }

  /** Stop launching work. A run that ends after this stays queued for the next launch. */
  shutdown(): void {
    this.closing = true;
    this.unsubscribeLabs?.();
    this.unsubscribeLabs = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.save();
  }

  private blocked(): boolean {
    if (!this.idleOnly || !this.options.canStart) return false;
    try { return !this.options.canStart(); } catch { return false; }
  }

  private scheduleRecheck(): void {
    if (this.timer || this.closing) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, RECHECK_MS);
    this.timer.unref();
  }

  pump(): void {
    if (this.closing || this.current || this.starting) return;
    const deepCleanEnabled = this.isDeepCleanAllowed();
    // Entries that were finished elsewhere (e.g. deep cleaned through the movie dialog) are dropped.
    // When Deep Clean is disabled, keep queued Deep Clean entries untouched on disk.
    const dropped = this.entries.filter(
      (entry) => entry.state === "queued" && (Boolean(entry.copy) || deepCleanEnabled) && this.options.isAlreadyDone?.(entry.path, entry.copy),
    );
    if (dropped.length) {
      this.entries = this.entries.filter((entry) => !dropped.includes(entry));
      this.changed();
    }
    const next = this.entries.find((entry) => entry.state === "queued" && (Boolean(entry.copy) || deepCleanEnabled));
    if (!next) return;
    if (this.blocked()) { this.scheduleRecheck(); return; }
    this.starting = true;
    this.settled = this.run(next).finally(() => {
      this.starting = false;
      this.current = undefined;
      if (!this.closing) this.pump();
    });
  }

  private async run(entry: DeepCleanEntry): Promise<void> {
    entry.state = "running";
    entry.attempts += 1;
    delete entry.error;
    this.changed();
    let outcome: DeepCleanOutcome;
    try {
      const run = await this.options.start(entry, {
        onStage: (stage) => {
          if (stage) entry.stage = stage; else delete entry.stage;
          this.save();
        },
      });
      entry.jobId = run.jobId;
      this.current = { entry, run, cancelRequested: false };
      this.starting = false;
      this.changed();
      if (this.earlyCancels.delete(entry.id)) {
        this.current.cancelRequested = true;
        await run.cancel();
      }
      outcome = await run.done;
    } catch (error) {
      outcome = { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    const cancelled = this.current?.cancelRequested === true || outcome.status === "cancelled";
    this.earlyCancels.delete(entry.id);
    delete entry.jobId;
    delete entry.stage; // The run's own cleanup owns the staging object once it ends.
    if (outcome.status === "done" || (cancelled && !this.closing)) {
      this.entries = this.entries.filter((candidate) => candidate !== entry);
    } else if (outcome.status === "interrupted" || this.closing) {
      entry.state = "queued";
      entry.attempts = Math.max(0, entry.attempts - 1);
    } else {
      entry.state = "failed";
      entry.error = (outcome.status === "failed" ? outcome.error : "The background job failed.").slice(0, 300);
    }
    this.changed();
  }
}

export function createDeepCleanQueue(options: DeepCleanQueueOptions): DeepCleanQueue {
  return new DeepCleanQueue(options);
}
