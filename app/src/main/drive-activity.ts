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
const MAX_PENDING_EVENTS = 100;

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

const counters = new WeakMap<object, number>();
const recent: { time: number; direction: Direction; bytes: number }[] = [];
let buckets: Map<number, Bucket> | undefined;
let localDirty = false;
const unsent = new Map<number, Bucket>();
let pending: DriveActivityEvent[] = [];
let connection: DriveActivitySyncConfig | undefined;
let saveTimer: NodeJS.Timeout | undefined;
let syncTimer: NodeJS.Timeout | undefined;
let syncing: Promise<void> | null = null;

function historyPath(): string {
  return connection?.historyFilename || path.join(getDataDir(), "drive-activity.json");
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

function currentBuckets(now: number): Map<number, Bucket> {
  if (!buckets) {
    buckets = normalizeBuckets(readJsonFile<Bucket[]>(historyPath()), now);
  }
  for (const minute of buckets.keys()) {
    if (!isWithinWindow(minute, now)) buckets.delete(minute);
  }
  return buckets;
}

function prunePending(now: number): boolean {
  let changed = false;
  const next: DriveActivityEvent[] = [];
  for (const event of pending) {
    const filtered = event.buckets.filter((bucket) => isWithinWindow(bucket.minute, now) && (bucket.read > 0 || bucket.upload > 0));
    if (filtered.length !== event.buckets.length) changed = true;
    if (filtered.length > 0) {
      next.push({ id: event.id, buckets: filtered });
    } else {
      changed = true;
    }
  }
  if (next.length > MAX_PENDING_EVENTS) {
    next.splice(0, next.length - MAX_PENDING_EVENTS);
    changed = true;
  }
  if (changed) pending = next;
  return changed;
}

function persistPending(target = connection): void {
  if (!target) return;
  try {
    writeAtomic(target.filename, pending);
  } catch {
    // Best-effort; in-memory pending events still retry while the app runs.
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
    return loaded.slice(-MAX_PENDING_EVENTS);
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
  connection = config;
  buckets = undefined;
  pending = loadPending(config.filename, now);
  if (unsent.size > 0) flushDriveActivity();
  scheduleSync(0);
}

export function stopDriveActivitySync(): void {
  flushDriveActivity();
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = undefined;
  }
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  connection = undefined;
}

export function flushDriveActivity(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  const now = Date.now();
  if (connection) {
    if (unsent.size === 0) return;
    const eventBuckets: Bucket[] = [];
    for (const bucket of unsent.values()) {
      if (isWithinWindow(bucket.minute, now) && (bucket.read > 0 || bucket.upload > 0)) {
        eventBuckets.push({ ...bucket });
      }
    }
    unsent.clear();
    if (eventBuckets.length === 0) return;
    pending.push({ id: randomUUID(), buckets: eventBuckets });
    prunePending(now);
    persistPending();
    scheduleSync(0);
    return;
  }
  if (!localDirty) return;
  localDirty = false;
  writeJsonAtomic(historyPath(), [...currentBuckets(now).values()]);
}

export function syncDriveActivityNow(): Promise<void> {
  if (!connection) return Promise.resolve();
  flushDriveActivity();
  if (syncing) return syncing;
  syncing = runSyncOnce().finally(() => {
    syncing = null;
  });
  return syncing;
}

async function runSyncOnce(): Promise<void> {
  const active = connection;
  if (!active) return;
  const now = Date.now();
  if (prunePending(now)) persistPending(active);
  const batch = pending.slice(0, MAX_PENDING_EVENTS);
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
      if (Array.isArray(result?.acknowledged) && Array.isArray(result?.buckets)) {
        const acked = new Set(result.acknowledged.filter((id): id is string => typeof id === "string"));
        if (acked.size > 0) {
          const before = pending.length;
          pending = pending.filter((event) => !acked.has(event.id));
          if (pending.length !== before) persistPending(active);
        }
        buckets = normalizeBuckets(result.buckets, Date.now());
        writeJsonAtomic(active.historyFilename || path.join(getDataDir(), "drive-activity.json"), [...buckets.values()]);
        nextDelay = pending.length > 0 ? 1_000 : SYNC_POLL_MS;
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Retry independently of library sync and playback.
  }
  if (connection === active) {
    scheduleSync(nextDelay);
  }
}

export function recordDriveCounter(direction: Direction, source: object, value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
  const previous = counters.get(source) ?? 0;
  counters.set(source, value);
  const bytes = value < previous ? value : value - previous;
  if (bytes === 0) return;

  const time = Date.now();
  const minute = Math.floor(time / MINUTE_MS) * MINUTE_MS;
  if (connection) {
    const bucket = unsent.get(minute) ?? { minute, read: 0, upload: 0 };
    bucket[direction] += bytes;
    unsent.set(minute, bucket);
  } else {
    const history = currentBuckets(time);
    const bucket = history.get(minute) ?? { minute, read: 0, upload: 0 };
    bucket[direction] += bytes;
    history.set(minute, bucket);
    localDirty = true;
  }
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
  for (const bucket of currentBuckets(now).values()) {
    totals.read += bucket.read;
    totals.upload += bucket.upload;
  }
  for (const event of pending) {
    for (const bucket of event.buckets) {
      if (!isWithinWindow(bucket.minute, now)) continue;
      totals.read += bucket.read;
      totals.upload += bucket.upload;
    }
  }
  for (const bucket of unsent.values()) {
    if (!isWithinWindow(bucket.minute, now)) continue;
    totals.read += bucket.read;
    totals.upload += bucket.upload;
  }
  return {
    readPerSecond: rates.read / (RATE_WINDOW_MS / 1000),
    uploadPerSecond: rates.upload / (RATE_WINDOW_MS / 1000),
    read24h: totals.read,
    upload24h: totals.upload,
  };
}
