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
const TIERS: Array<{ minBytes: number; plan: PlaybackMemoryPlan }> = [
  // 32 GB: about 2.5 minutes of rewind at 54 Mbps.
  { minBytes: 28 * GiB, plan: { forwardMiB: 1024, backMiB: 1024, readaheadSecs: 120, windowsPlayerLimitMiB: 6144 } },
  // 16 GB: about 80 seconds of rewind at 54 Mbps.
  { minBytes: 14 * GiB, plan: { forwardMiB: 1024, backMiB: 512, readaheadSecs: 120, windowsPlayerLimitMiB: 5120 } },
];
const BASE_PLAN: PlaybackMemoryPlan = { forwardMiB: 512, backMiB: 192, readaheadSecs: 50, windowsPlayerLimitMiB: 4096 };

export function playbackMemoryPlan(totalBytes = os.totalmem(), platform: NodeJS.Platform = process.platform): PlaybackMemoryPlan {
  // The macOS player is stopped above a 4 GiB RSS budget (mac-worker-limits.ts). 4K HDR playback
  // itself peaks near 0.6 GiB, so Macs stop at the 16 GB tier (1.5 GiB of buffers).
  const tiers = platform === "darwin" ? TIERS.slice(1) : TIERS;
  const tier = tiers.find((entry) => totalBytes >= entry.minBytes);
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
}

const PREFETCH_TIERS: Array<{ minBytes: number; plan: PrefetchMemoryPlan }> = [
  // 32 GB+: 120 MiB plaintext fits cleanly inside one 128 MiB rclone crypt VFS chunk (avoiding a
  // second 256 MiB chunk read for the final 32 KiB of crypt overhead), under a 768 MiB cap.
  { minBytes: 28 * GiB, plan: { budgetMiB: 768, windowMiB: 120, continueCount: 3 } },
  // 16 GB: 96 MiB window covers heavy 4K remux resumes inside one 128 MiB rclone VFS chunk.
  { minBytes: 14 * GiB, plan: { budgetMiB: 320, windowMiB: 96, continueCount: 2 } },
];
const BASE_PREFETCH_PLAN: PrefetchMemoryPlan = { budgetMiB: 128, windowMiB: 48, continueCount: 1 };

export function prefetchMemoryPlan(totalBytes = os.totalmem()): PrefetchMemoryPlan {
  const tier = PREFETCH_TIERS.find((entry) => totalBytes >= entry.minBytes);
  return { ...(tier?.plan ?? BASE_PREFETCH_PLAN) };
}
