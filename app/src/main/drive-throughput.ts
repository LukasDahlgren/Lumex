/**
 * Passive estimate of single-stream Drive download speed. Samples come from bounded prefetch
 * window fills that are already happening, so measuring never downloads extra bytes.
 * Playback reads one stream, so a single-connection sample is what matters.
 */

/** Smaller fills are dominated by TCP ramp-up and say little about sustained speed. */
export const MIN_SAMPLE_BYTES = 16 * 1024 * 1024;
const MIN_SAMPLE_MS = 50;
/** A slow link may time out before filling a window; a long partial fill is still a fair sample. */
export const MIN_PARTIAL_SAMPLE_BYTES = 4 * 1024 * 1024;
export const MIN_PARTIAL_SAMPLE_MS = 8_000;
const MAX_SAMPLES = 5;
/** Laptops change networks; drop samples older than this. */
export const SAMPLE_TTL_MS = 30 * 60 * 1000;

export interface DriveThroughputEstimate {
  /** Median of recent samples, in bits per second. */
  bitsPerSecond: number;
  samples: number;
  measuredAt: number;
}

interface Sample { bitsPerSecond: number; at: number }

let samples: Sample[] = [];
/** Returns true while other transfers share the link, which would understate playback speed. */
let linkBusy: () => boolean = () => false;

export function setDriveThroughputBusyCheck(check: () => boolean): void {
  linkBusy = check;
}

/** Records one completed fill. `elapsedMs` should start at the first received byte, not the request. */
export function recordDriveThroughputSample(bytes: number, elapsedMs: number, now = Date.now()): boolean {
  const fullSample = bytes >= MIN_SAMPLE_BYTES && elapsedMs >= MIN_SAMPLE_MS;
  const longSample = bytes >= MIN_PARTIAL_SAMPLE_BYTES && elapsedMs >= MIN_PARTIAL_SAMPLE_MS;
  if (!fullSample && !longSample) return false;
  try {
    if (linkBusy()) return false;
  } catch {
    return false;
  }
  samples.push({ bitsPerSecond: (bytes * 8 * 1000) / elapsedMs, at: now });
  if (samples.length > MAX_SAMPLES) samples = samples.slice(-MAX_SAMPLES);
  return true;
}

export function getDriveThroughputEstimate(now = Date.now()): DriveThroughputEstimate | null {
  samples = samples.filter((sample) => now - sample.at <= SAMPLE_TTL_MS);
  if (!samples.length) return null;
  const sorted = samples.map((sample) => sample.bitsPerSecond).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    bitsPerSecond: Math.round(median),
    samples: sorted.length,
    measuredAt: Math.max(...samples.map((sample) => sample.at)),
  };
}

export function resetDriveThroughputSamples(): void {
  samples = [];
}
