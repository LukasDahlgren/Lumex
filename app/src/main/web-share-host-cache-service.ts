/** Owns the Web Share host cache for this process: its size setting, opening, filling and removal. */
import fs from "node:fs";
import path from "node:path";
import { HOST_CACHE_SIZES_GB, type HostCacheStatus } from "../shared/types";
import { getDataDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { setPlaybackDiskCache } from "./rclone/prefetch";
import { librarySecret } from "./shared-cache";
import { HostCache } from "./web-share-host-cache";
import { type HostCacheFillDeps, HostCacheFiller } from "./web-share-host-cache-fill";

const GIB = 1024 ** 3;

let cache: HostCache | null = null;
let filler: HostCacheFiller | null = null;
let fillDeps: HostCacheFillDeps | null = null;
let error: string | undefined;
/** Opening, resizing and removing run one after another. */
let change: Promise<void> = Promise.resolve();

const cacheDir = () => path.join(getDataDir(), "web-share-host-cache");
const settingsFile = () => path.join(getDataDir(), "web-share-settings.json");

function configuredGb(): number {
  const gb = readJsonFile<{ hostCacheGb?: unknown }>(settingsFile())?.hostCacheGb;
  return HOST_CACHE_SIZES_GB.find((size) => size === gb) ?? 0;
}

/** The open cache; null while it is off, still opening or unavailable. */
export function activeHostCache(): HostCache | null {
  return cache;
}

async function apply(): Promise<void> {
  const gb = configuredGb();
  if (gb > 0) {
    if (cache) cache.setLimit(gb * GIB);
    else {
      const secret = await librarySecret();
      if (!secret) {
        error = "Needs an encrypted cloud library";
        return;
      }
      cache = await HostCache.open(cacheDir(), secret, gb * GIB);
      error = undefined;
    }
    if (filler) void filler.run();
    else if (fillDeps) {
      filler = new HostCacheFiller(cache, fillDeps);
      filler.start();
    }
    return;
  }
  error = undefined;
  cache = null;
  const stopping = filler;
  filler = null;
  await stopping?.stop();
  await fs.promises.rm(cacheDir(), { recursive: true, force: true });
}

function enqueue(): Promise<void> {
  change = change.then(apply).catch((err) => {
    error = "The cache folder could not be used";
    diagnosticLog("app", `[Host cache] ${(err as Error).message}`);
  });
  return change;
}

/** Called when the app starts: its own player reads what is stored, whether or not it shares. It never adds anything. */
export function openHostCache(): void {
  setPlaybackDiskCache(activeHostCache);
  if (configuredGb() > 0) void enqueue();
}

/** Starts filling (once). `deps` decide what to fill and when. */
export function startHostCache(deps: HostCacheFillDeps): void {
  fillDeps = deps;
  if (configuredGb() > 0) void enqueue();
}

export function getHostCacheStatus(): HostCacheStatus {
  const movies = filler?.status ?? { ready: 0, total: 0 };
  return {
    sizeGb: configuredGb(),
    usedBytes: cache?.usedBytes ?? 0,
    readyMovies: movies.ready,
    totalMovies: movies.total,
    active: cache !== null,
    filling: filler?.filling ?? false,
    ...(error ? { error } : {}),
  };
}

/** Changes the size. 0 turns the cache off and deletes its files. */
export async function setHostCacheSize(gb: unknown): Promise<HostCacheStatus> {
  if (gb !== 0 && !HOST_CACHE_SIZES_GB.some((size) => size === gb)) throw new Error("Invalid cache size");
  const settings = readJsonFile<Record<string, unknown>>(settingsFile()) ?? {};
  writeJsonAtomic(settingsFile(), { ...settings, hostCacheGb: gb });
  await enqueue();
  return getHostCacheStatus();
}
