import path from "node:path";
import type { DriveActivity } from "../shared/types";
import { getDataDir } from "./config";
import { readJsonFile, writeJsonAtomic } from "./store";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const RATE_WINDOW_MS = 5_000;

type Direction = "read" | "upload";
type Totals = Record<Direction, number>;
type Bucket = Totals & { minute: number };
const counters = new WeakMap<object, number>();
const recent: { time: number; direction: Direction; bytes: number }[] = [];
let buckets: Map<number, Bucket> | undefined;
let saveTimer: NodeJS.Timeout | undefined;

function historyPath(): string {
  return path.join(getDataDir(), "drive-activity.json");
}

function currentBuckets(now: number): Map<number, Bucket> {
  if (!buckets) {
    buckets = new Map();
    const saved = readJsonFile<Bucket[]>(historyPath());
    if (Array.isArray(saved)) {
      for (const bucket of saved) {
        if (bucket && [bucket.minute, bucket.read, bucket.upload]
          .every((value) => Number.isSafeInteger(value) && value >= 0)) {
          buckets.set(bucket.minute, bucket);
        }
      }
    }
  }
  for (const minute of buckets.keys()) {
    if (minute + MINUTE_MS <= now - DAY_MS || minute > now) buckets.delete(minute);
  }
  return buckets;
}

export function flushDriveActivity(): void {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  writeJsonAtomic(historyPath(), [...currentBuckets(Date.now()).values()]);
}

export function recordDriveCounter(direction: Direction, source: object, value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
  const previous = counters.get(source) ?? 0;
  counters.set(source, value);
  const bytes = value < previous ? value : value - previous;
  if (bytes === 0) return;

  const time = Date.now();
  const history = currentBuckets(time);
  const minute = Math.floor(time / MINUTE_MS) * MINUTE_MS;
  const bucket = history.get(minute) ?? { minute, read: 0, upload: 0 };
  bucket[direction] += bytes;
  history.set(minute, bucket);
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
  return {
    readPerSecond: rates.read / (RATE_WINDOW_MS / 1000),
    uploadPerSecond: rates.upload / (RATE_WINDOW_MS / 1000),
    read24h: totals.read,
    upload24h: totals.upload,
  };
}
