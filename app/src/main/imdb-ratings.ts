import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const DATASET_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz";
const HEADER = "tconst\taverageRating\tnumVotes\n";
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DATASET_BYTES = 96 * 1024 * 1024;
const decompress = promisify(gunzip);

let ratings: Buffer | null = null;
let refreshAfter = 0;
let refresh: Promise<void> | undefined;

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
  } catch {
    refreshAfter = Date.now() + RETRY_MS;
  }
}

export async function getImdbRating(titleId: unknown): Promise<number | null> {
  if (typeof titleId !== "string" || !/^tt\d{7,12}$/.test(titleId)) return null;
  if (Date.now() >= refreshAfter) {
    refresh ??= refreshRatings().finally(() => { refresh = undefined; });
    await refresh;
  }
  if (!ratings) return null;
  const key = `\n${titleId}\t`;
  const match = ratings.indexOf(key);
  if (match < 0) return null;
  const start = match + key.length;
  const end = ratings.indexOf(9, start);
  if (end < 0 || end - start > 4) return null;
  const text = ratings.toString("ascii", start, end);
  if (!/^\d{1,2}\.\d$/.test(text)) return null;
  const score = Number(text);
  return score >= 1 && score <= 10 ? score : null;
}
