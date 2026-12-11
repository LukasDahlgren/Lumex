import os from "node:os";

const GiB = 1024 ** 3;

/** In-memory playback buffer sizes for mpv, chosen from the machine's installed RAM. Nothing goes to disk. */
export interface PlaybackMemoryPlan {
  /** mpv read-ahead limit (demuxer-max-bytes). */
  forwardMiB: number;
  /** mpv rewind buffer (demuxer-max-back-bytes); the main gain, since a rewind past it waits on Drive. */
  backMiB: number;
  /** mpv read-ahead time (cache-secs and demuxer-readahead-secs); usually the limit that binds first. */
  readaheadSecs: number;
  /** Windows player sandbox job memory cap; leaves room for decoding and video output beside the buffers. */
  windowsPlayerLimitMiB: number;
}

// Thresholds sit below the nominal size because the OS reports a little less than what is installed.
// Keep in-player buffers lean (~384 MiB max on 16 GB+) so total app RAM stays steady near ~1 GiB
// and more budget goes to instant multi-movie preloading rather than deep rewind buffers.
const TIERS: Array<{ minBytes: number; plan: PlaybackMemoryPlan }> = [
  // 16 GB+ (PC & Mac): ~35 s ahead and ~20 s of instant rewind at 54 Mbps.
  { minBytes: 14 * GiB, plan: { forwardMiB: 256, backMiB: 128, readaheadSecs: 35, windowsPlayerLimitMiB: 4096 } },
];
const BASE_PLAN: PlaybackMemoryPlan = { forwardMiB: 192, backMiB: 96, readaheadSecs: 30, windowsPlayerLimitMiB: 4096 };

export function playbackMemoryPlan(totalBytes = os.totalmem(), _platform: NodeJS.Platform = process.platform): PlaybackMemoryPlan {
  const tier = TIERS.find((entry) => totalBytes >= entry.minBytes);
  return { ...(tier?.plan ?? BASE_PLAN) };
}

/** In-memory prefetch cache sizing for the loopback proxy (main process, never written to disk). */
export interface PrefetchMemoryPlan {
  /** Hard cap on total cached media bytes across all prefetched movies. */
  budgetMiB: number;
  /** Size of each prefetched start or resume media window. */
  windowMiB: number;
  /** How many Continue Watching Drive movies may be pre-warmed sequentially on library load. */
  continueCount: number;
  /** Additional Favorites to warm with just the header and seek index. */
  favoriteCount: number;
}

const PREFETCH_TIERS: Array<{ minBytes: number; plan: PrefetchMemoryPlan }> = [
  // 32 GB+: 80 MiB windows keep 6+ movies warm under a 512 MiB cap (~1 GiB total steady app RAM).
  { minBytes: 28 * GiB, plan: { budgetMiB: 512, windowMiB: 80, continueCount: 3, favoriteCount: 6 } },
  // 16 GB: 64 MiB windows keep 3 Continue Watching + 3 browsed pages warm under a 384 MiB cap.
  { minBytes: 14 * GiB, plan: { budgetMiB: 384, windowMiB: 64, continueCount: 3, favoriteCount: 4 } },
];
const BASE_PREFETCH_PLAN: PrefetchMemoryPlan = { budgetMiB: 128, windowMiB: 48, continueCount: 1, favoriteCount: 2 };

export function prefetchMemoryPlan(totalBytes = os.totalmem()): PrefetchMemoryPlan {
  const tier = PREFETCH_TIERS.find((entry) => totalBytes >= entry.minBytes);
  return { ...(tier?.plan ?? BASE_PREFETCH_PLAN) };
}
