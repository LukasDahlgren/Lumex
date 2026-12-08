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
    ratings = dataset;
    refreshAfter = Date.now() + DAY_MS;
    void refreshSaved(dataset);
  } catch {
    refreshAfter = Date.now() + RETRY_MS;
  }
}

/**
 * One download refreshes every saved title. Each lookup scans the whole dataset, so this
 * runs detached and yields between titles to keep IPC and the playback proxy responsive.
 */
async function refreshSaved(dataset: Buffer): Promise<void> {
  const map = loadSaved();
  const now = Date.now();
  for (const id of [...map.keys()]) {
    await new Promise((resolve) => setImmediate(resolve));
    const entry = map.get(id);
    if (entry && entry.at < now) map.set(id, { rating: readRating(dataset, id), at: now });
  }
  persistSaved();
}

function readRating(dataset: Buffer, titleId: string): number | null {
  const key = `\n${titleId}\t`;
  const match = dataset.indexOf(key);
  if (match < 0) return null;
  const start = match + key.length;
  const end = dataset.indexOf(9, start);
  if (end < 0 || end - start > 4) return null;
  const text = dataset.toString("ascii", start, end);
  if (!/^\d{1,2}\.\d$/.test(text)) return null;
  const score = Number(text);
  return score >= 1 && score <= 10 ? score : null;
}

function startRefresh(): Promise<void> {
  refresh ??= refreshRatings().finally(() => { refresh = undefined; });
  return refresh;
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
  const rating = readRating(ratings, titleId);
  if (!persist) return rating;
  const map = loadSaved();
  map.delete(titleId);
  map.set(titleId, { rating, at: Date.now() });
  persistSaved();
  return rating;
}
