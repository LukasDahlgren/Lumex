import path from "node:path";
import fs from "node:fs";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { getDataDir } from "./config";
import { writeAtomic } from "./sync-engine";

const DATASET_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz";
const HEADER = "tconst\taverageRating\tnumVotes\n";
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DATASET_BYTES = 96 * 1024 * 1024;
/** A saved rating is shown at once; after a day it is refreshed in the background. */
const STALE_MS = DAY_MS;
const MAX_SAVED_AGE_MS = 30 * DAY_MS;
const MAX_SAVED = 2000;
const TITLE_ID_RE = /^tt\d{7,12}$/;
const decompress = promisify(gunzip);

let ratings: Buffer | null = null;
let refreshAfter = 0;
let refresh: Promise<void> | undefined;

type SavedRating = { rating: number | null; at: number };
let saved: Map<string, SavedRating> | null = null;

const savedFile = () => path.join(getDataDir(), "imdb-ratings.json");

/** Ratings for titles already looked up, so a new session does not download the whole dataset. */
function loadSaved(): Map<string, SavedRating> {
  if (saved) return saved;
  saved = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(savedFile(), "utf8")) as Record<string, unknown>;
    for (const [id, value] of Object.entries(parsed)) {
      const entry = value as Partial<SavedRating> | null;
      const rating = entry?.rating;
      if (!TITLE_ID_RE.test(id) || typeof entry?.at !== "number" || !Number.isFinite(entry.at)) continue;
      if (rating !== null && !(typeof rating === "number" && rating >= 1 && rating <= 10)) continue;
      saved.set(id, { rating: rating ?? null, at: entry.at });
    }
  } catch { /* A missing or damaged file only means a download. */ }
  return saved;
}

function persistSaved(): void {
  const map = loadSaved();
  while (map.size > MAX_SAVED) map.delete(map.keys().next().value as string);
  try { writeAtomic(savedFile(), Object.fromEntries(map)); } catch { /* The memory copy still serves this session. */ }
}

/** The ~30 MB dataset is dropped after this long without a lookup; a later miss downloads it again. */
const RELEASE_AFTER_MS = 10 * 60 * 1000;
let releaseTimer: NodeJS.Timeout | undefined;

function keepRatings(dataset: Buffer): void {
  ratings = dataset;
  touchRatings();
}

function touchRatings(): void {
  if (releaseTimer) clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => {
    releaseTimer = undefined;
    ratings = null;
    // The saved file still serves known titles; an unseen one may download again.
    refreshAfter = 0;
  }, RELEASE_AFTER_MS);
  releaseTimer.unref?.();
}

async function refreshRatings(): Promise<void> {
  try {
    const response = await fetch(DATASET_URL, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_COMPRESSED_BYTES) {
      await response.body?.cancel();
      throw new Error("IMDb ratings download failed");
    }
    const compressed = await response.arrayBuffer();
    if (compressed.byteLength > MAX_COMPRESSED_BYTES) throw new Error("IMDb ratings download is too large");
    const dataset = await decompress(Buffer.from(compressed), { maxOutputLength: MAX_DATASET_BYTES });
    if (dataset.toString("utf8", 0, HEADER.length) !== HEADER) throw new Error("Unexpected IMDb ratings format");
    keepRatings(dataset);
    refreshAfter = Date.now() + DAY_MS;
    void refreshSaved(dataset);
  } catch {
    refreshAfter = Date.now() + RETRY_MS;
  }
}

const NEWLINE = 10;
const TAB = 9;
/** Lines scanned per slice before yielding, so IPC and the playback proxy stay responsive. */
const SCAN_SLICE_LINES = 50_000;

/** One download refreshes every saved title in a single pass over the dataset. */
async function refreshSaved(dataset: Buffer): Promise<void> {
  const map = loadSaved();
  const now = Date.now();
  const wanted = new Set<string>();
  for (const [id, entry] of map) if (entry.at < now) wanted.add(id);
  if (!wanted.size) return;
  const found = new Map<string, number | null>();
  let lineStart = dataset.indexOf(NEWLINE) + 1;
  let lines = 0;
  while (lineStart > 0 && lineStart < dataset.length && found.size < wanted.size) {
    const tab = dataset.indexOf(TAB, lineStart);
    let next = dataset.indexOf(NEWLINE, lineStart);
    if (next < 0) next = dataset.length;
    if (tab > lineStart && tab < next && tab - lineStart <= 14) {
      const id = dataset.toString("ascii", lineStart, tab);
      if (wanted.has(id) && !found.has(id)) found.set(id, parseScore(dataset, tab + 1));
    }
    lineStart = next + 1;
    if (++lines % SCAN_SLICE_LINES === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  for (const id of wanted) {
    const entry = map.get(id);
    if (entry && entry.at < now) map.set(id, { rating: found.get(id) ?? null, at: now });
  }
  persistSaved();
}

function parseScore(dataset: Buffer, start: number): number | null {
  const end = dataset.indexOf(TAB, start);
  if (end < 0 || end - start > 4) return null;
  const text = dataset.toString("ascii", start, end);
  if (!/^\d{1,2}\.\d$/.test(text)) return null;
  const score = Number(text);
  return score >= 1 && score <= 10 ? score : null;
}

/** Title IDs order numerically (tt9999999 < tt10000000): shorter IDs first, then bytewise. */
function compareIds(a: Buffer, b: Buffer): number {
  return a.length - b.length || Buffer.compare(a, b);
}

function lineId(dataset: Buffer, lineStart: number): Buffer | null {
  const tab = dataset.indexOf(TAB, lineStart);
  const next = dataset.indexOf(NEWLINE, lineStart);
  if (tab < 0 || (next >= 0 && tab > next) || tab - lineStart > 14) return null;
  return dataset.subarray(lineStart, tab);
}

/** Whether every line is in title order, so binary search can be trusted. Checked once per download. */
const sortedDatasets = new WeakMap<Buffer, boolean>();
function isSorted(dataset: Buffer): boolean {
  const known = sortedDatasets.get(dataset);
  if (known !== undefined) return known;
  let sorted = true;
  let prev: Buffer | null = null;
  let lineStart = dataset.indexOf(NEWLINE) + 1;
  while (lineStart > 0 && lineStart < dataset.length) {
    const id = lineId(dataset, lineStart);
    if (!id || (prev && compareIds(prev, id) >= 0)) { sorted = false; break; }
    prev = id;
    lineStart = dataset.indexOf(NEWLINE, lineStart) + 1;
  }
  sortedDatasets.set(dataset, sorted);
  return sorted;
}

/** IMDb publishes the dataset sorted by title; binary search over byte offsets, snapping to line starts. */
function findLine(dataset: Buffer, titleId: string): number {
  const key = Buffer.from(titleId, "ascii");
  let lo = dataset.indexOf(NEWLINE) + 1;
  let hi = dataset.length;
  if (lo <= 0) return -1;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const lineStart = Math.max(dataset.lastIndexOf(NEWLINE, mid - 1) + 1, lo);
    const id = lineId(dataset, lineStart);
    if (!id) return -1;
    const cmp = compareIds(id, key);
    if (cmp === 0) return lineStart;
    if (cmp < 0) {
      const next = dataset.indexOf(NEWLINE, lineStart);
      lo = next < 0 ? hi : next + 1;
    } else {
      hi = lineStart;
    }
  }
  return -1;
}

function readRating(dataset: Buffer, titleId: string): number | null {
  let lineStart = findLine(dataset, titleId);
  if (lineStart < 0 && !isSorted(dataset)) {
    // Out-of-order data must not hide a rating: fall back to a scan.
    const key = `\n${titleId}\t`;
    const match = dataset.indexOf(key);
    if (match < 0) return null;
    lineStart = match + 1;
  }
  if (lineStart < 0) return null;
  return parseScore(dataset, lineStart + titleId.length + 1);
}

function startRefresh(): Promise<void> {
  refresh ??= refreshRatings().finally(() => { refresh = undefined; });
  return refresh;
}

/** A rating saved from an earlier lookup, without ever downloading or refreshing the dataset. */
export function peekSavedImdbRating(titleId: unknown): number | null {
  if (typeof titleId !== "string" || !TITLE_ID_RE.test(titleId)) return null;
  const known = loadSaved().get(titleId);
  return known && Date.now() - known.at < MAX_SAVED_AGE_MS ? known.rating : null;
}

/** persist=false is for movies the user only browses: a known rating is still used, but nothing new is saved. */
export async function getImdbRating(titleId: unknown, persist = true): Promise<number | null> {
  if (typeof titleId !== "string" || !TITLE_ID_RE.test(titleId)) return null;
  const known = loadSaved().get(titleId);
  const age = known ? Date.now() - known.at : Infinity;
  if (known && age < MAX_SAVED_AGE_MS) {
    if (age >= STALE_MS && Date.now() >= refreshAfter) void startRefresh();
    return known.rating;
  }
  if (Date.now() >= refreshAfter) await startRefresh();
  if (!ratings) return known?.rating ?? null;
  touchRatings();
  const rating = readRating(ratings, titleId);
  if (!persist) return rating;
  const map = loadSaved();
  map.delete(titleId);
  map.set(titleId, { rating, at: Date.now() });
  persistSaved();
  return rating;
}
