import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DriveActivity } from "../shared/types";
import { getDataDir } from "./config";
import { readJsonFile, writeJsonAtomic } from "./store";
import { writeAtomic } from "./sync-engine";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const FUTURE_TOLERANCE_MS = 5 * MINUTE_MS;
const RATE_WINDOW_MS = 5_000;
const SYNC_POLL_MS = 60_000;
const SYNC_RETRY_MS = 30_000;
/** The server accepts at most this many events per request. */
const SYNC_BATCH_EVENTS = 100;

type Direction = "read" | "upload";
type Totals = Record<Direction, number>;
type Bucket = Totals & { minute: number };
interface DriveActivityEvent {
  id: string;
  buckets: Bucket[];
}
export interface DriveActivitySyncConfig {
  url: string;
  token: string;
  filename: string;
  historyFilename?: string;
  request?: typeof fetch;
}
interface LocalStorageFiles {
  filename: string;
  historyFilename: string;
}

/*
 * Every byte goes unsent -> pending outbox event -> server. The outbox is persisted whether or not
 * cloud sync is connected (a local outbox before/without it), so nothing recorded is lost to a
 * restart, an offline stretch, or a server snapshot. The snapshot file is only a cache of the
 * server's 24h buckets (or empty without cloud sync); it never holds unsynced bytes.
 */
const counters = new WeakMap<object, number>();
const recent: { time: number; direction: Direction; bytes: number }[] = [];
let snapshot: Map<number, Bucket> | undefined;
const unsent = new Map<number, Bucket>();
let pending: DriveActivityEvent[] | undefined;
/** The newest pending event while no sync request has included it yet; flushes merge into it. */
let openEventId: string | undefined;
let connection: DriveActivitySyncConfig | undefined;
let localFilesOverride: LocalStorageFiles | undefined;
let saveTimer: NodeJS.Timeout | undefined;
let syncTimer: NodeJS.Timeout | undefined;
let syncing: Promise<void> | null = null;

function localFiles(): LocalStorageFiles {
  if (localFilesOverride) return localFilesOverride;
  const dir = getDataDir();
  return {
    filename: path.join(dir, "drive-activity-outbox-local.json"),
    historyFilename: path.join(dir, "drive-activity.json"),
  };
}

/** Test hook: where the outbox and snapshot live while cloud sync is not connected. */
export function setDriveActivityLocalFiles(files?: LocalStorageFiles): void {
  localFilesOverride = files;
  if (!connection) {
    snapshot = undefined;
    pending = undefined;
    openEventId = undefined;
  }
}

function historyPath(): string {
  return connection?.historyFilename || localFiles().historyFilename;
}

function outboxPath(): string {
  return connection?.filename || localFiles().filename;
}

function isValidBucket(value: unknown): value is Bucket {
  if (!value || typeof value !== "object") return false;
  const bucket = value as Record<string, unknown>;
  return [bucket.minute, bucket.read, bucket.upload]
    .every((entry) => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0);
}

function isWithinWindow(minute: number, now: number): boolean {
  return minute + MINUTE_MS > now - DAY_MS && minute <= now + FUTURE_TOLERANCE_MS;
}

function normalizeBuckets(list: unknown, now: number): Map<number, Bucket> {
  const map = new Map<number, Bucket>();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    if (!isValidBucket(item)) continue;
    const minute = Math.floor(item.minute / MINUTE_MS) * MINUTE_MS;
    if (!isWithinWindow(minute, now)) continue;
    if (item.read === 0 && item.upload === 0) continue;
    const existing = map.get(minute) ?? { minute, read: 0, upload: 0 };
    existing.read += item.read;
    existing.upload += item.upload;
    map.set(minute, existing);
  }
  return map;
}

function snapshotBuckets(now: number): Map<number, Bucket> {
  if (!snapshot) {
    snapshot = normalizeBuckets(readJsonFile<Bucket[]>(historyPath()), now);
  }
  for (const minute of snapshot.keys()) {
    if (!isWithinWindow(minute, now)) snapshot.delete(minute);
  }
  return snapshot;
}

function pendingEvents(now: number): DriveActivityEvent[] {
  pending ??= loadPending(outboxPath(), now);
  return pending;
}

/** Drops buckets that left the 24h window. Never drops in-window bytes. */
function prunePending(now: number): boolean {
  const events = pendingEvents(now);
  let changed = false;
  const next: DriveActivityEvent[] = [];
  for (const event of events) {
    const filtered = event.buckets.filter((bucket) => isWithinWindow(bucket.minute, now) && (bucket.read > 0 || bucket.upload > 0));
    if (filtered.length !== event.buckets.length) changed = true;
    if (filtered.length > 0) {
      next.push(filtered.length === event.buckets.length ? event : { id: event.id, buckets: filtered });
    }
  }
  if (changed) pending = next;
  return changed;
}

function persistPending(filename = outboxPath()): void {
  try {
    writeAtomic(filename, pending ?? []);
  } catch {
    // Best-effort; in-memory pending events still count and retry while the app runs.
  }
}

function loadPending(filename: string, now: number): DriveActivityEvent[] {
  try {
    const saved = JSON.parse(fs.readFileSync(filename, "utf8")) as unknown;
    if (!Array.isArray(saved)) return [];
    const loaded: DriveActivityEvent[] = [];
    for (const item of saved) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      if (typeof candidate.id !== "string" || !candidate.id) continue;
      const valid = [...normalizeBuckets(candidate.buckets, now).values()];
      if (valid.length > 0) loaded.push({ id: candidate.id, buckets: valid });
    }
    return loaded;
  } catch {
    return [];
  }
}

function scheduleSync(delayMs: number): void {
  if (!connection || syncTimer || syncing) return;
  syncTimer = setTimeout(() => {
    syncTimer = undefined;
    void syncDriveActivityNow();
  }, delayMs);
  syncTimer.unref();
}

export function startDriveActivitySync(config: DriveActivitySyncConfig): void {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = undefined;
  }
  const now = Date.now();
  // Bytes recorded before cloud sync connected (startup, or while it was off) go up with this outbox.
  const carried = connection ? [] : pendingEvents(now);
  const localOutbox = connection ? undefined : localFiles().filename;
  connection = config;
  snapshot = undefined;
  const loaded = loadPending(config.filename, now);
  const ids = new Set(loaded.map((event) => event.id));
  pending = [...loaded, ...carried.filter((event) => !ids.has(event.id))];
  if (!pending.some((event) => event.id === openEventId)) openEventId = undefined;
  if (carried.length > 0 && localOutbox) {
    persistPending(config.filename);
    try {
      writeAtomic(localOutbox, []);
    } catch {
      // Event IDs are idempotent on the server, so a stale local copy can't double-count.
    }
  }
  scheduleSync(0);
}

export function stopDriveActivitySync(): void {
  flushDriveActivity();
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = undefined;
  }
  connection = undefined;
  snapshot = undefined;
  pending = undefined;
  openEventId = undefined;
}

export function flushDriveActivity(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  if (unsent.size === 0) return;
  const now = Date.now();
  const events = pendingEvents(now);
  let open = openEventId ? events.find((event) => event.id === openEventId) : undefined;
  if (!open) {
    open = { id: randomUUID(), buckets: [] };
    events.push(open);
    openEventId = open.id;
  }
  for (const bucket of unsent.values()) {
    if (!isWithinWindow(bucket.minute, now) || (bucket.read === 0 && bucket.upload === 0)) continue;
    const existing = open.buckets.find((entry) => entry.minute === bucket.minute);
    if (existing) {
      existing.read += bucket.read;
      existing.upload += bucket.upload;
    } else {
      open.buckets.push({ ...bucket });
    }
  }
  unsent.clear();
  prunePending(now);
  persistPending();
  scheduleSync(0);
}

export function syncDriveActivityNow(): Promise<void> {
  if (!connection) return Promise.resolve();
  flushDriveActivity();
  if (syncing) return syncing;
  const active = connection;
  syncing = runSyncOnce(active).catch(() => SYNC_RETRY_MS).then((nextDelay) => {
    syncing = null;
    // scheduleSync ignores calls while a sync is running, so the next one is set here. A connection
    // replaced meanwhile has not synced yet.
    scheduleSync(connection === active ? nextDelay : 0);
  });
  return syncing;
}

/** Returns how long to wait before the next sync. */
async function runSyncOnce(active: DriveActivitySyncConfig): Promise<number> {
  const now = Date.now();
  if (prunePending(now)) persistPending(active.filename);
  const batch = pendingEvents(now).slice(0, SYNC_BATCH_EVENTS);
  // Once an event is sent it is immutable: the server may commit it even if the response is lost.
  if (batch.some((event) => event.id === openEventId)) openEventId = undefined;
  let nextDelay = SYNC_RETRY_MS;
  try {
    const response = await (active.request || fetch)(`${active.url}/api/drive-activity/sync`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${active.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ events: batch }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (response.ok) {
      const result = await response.json() as { acknowledged?: unknown; buckets?: unknown };
      if (connection === active && Array.isArray(result?.acknowledged) && Array.isArray(result?.buckets)) {
        const acked = new Set(result.acknowledged.filter((id): id is string => typeof id === "string"));
        if (acked.size > 0 && pending) {
          const before = pending.length;
          pending = pending.filter((event) => !acked.has(event.id));
          if (pending.length !== before) persistPending(active.filename);
        }
        snapshot = normalizeBuckets(result.buckets, Date.now());
        writeJsonAtomic(active.historyFilename || localFiles().historyFilename, [...snapshot.values()]);
        nextDelay = (pending?.length ?? 0) > 0 ? 1_000 : SYNC_POLL_MS;
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Retry independently of library sync and playback.
  }
  return nextDelay;
}

export function recordDriveCounter(direction: Direction, source: object, value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
  const previous = counters.get(source) ?? 0;
  counters.set(source, value);
  const bytes = value < previous ? value : value - previous;
  if (bytes === 0) return;

  const time = Date.now();
  const minute = Math.floor(time / MINUTE_MS) * MINUTE_MS;
  const bucket = unsent.get(minute) ?? { minute, read: 0, upload: 0 };
  bucket[direction] += bytes;
  unsent.set(minute, bucket);
  pruneRecent(time);
  recent.push({ time, direction, bytes });
  saveTimer ??= setTimeout(flushDriveActivity, RATE_WINDOW_MS);
  saveTimer.unref();
}

function pruneRecent(now: number): void {
  while (recent.length && recent[0].time <= now - RATE_WINDOW_MS) recent.shift();
}

export function getDriveActivity(): DriveActivity {
  const now = Date.now();
  pruneRecent(now);
  const rates = { read: 0, upload: 0 };
  const totals = { read: 0, upload: 0 };
  for (const sample of recent) rates[sample.direction] += sample.bytes;
  const add = (bucket: Bucket) => {
    if (!isWithinWindow(bucket.minute, now)) return;
    totals.read += bucket.read;
    totals.upload += bucket.upload;
  };
  for (const bucket of snapshotBuckets(now).values()) add(bucket);
  for (const event of pendingEvents(now)) event.buckets.forEach(add);
  for (const bucket of unsent.values()) add(bucket);
  return {
    readPerSecond: rates.read / (RATE_WINDOW_MS / 1000),
    uploadPerSecond: rates.upload / (RATE_WINDOW_MS / 1000),
    read24h: totals.read,
    upload24h: totals.upload,
  };
}
