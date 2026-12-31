// What "Automatic" means for each computer. Pure, so every kind of computer can be tested on one.
import type { ConversionHardware, PerformanceLimits } from "../shared/performance-settings";

const GiB = 1024 ** 3;

export interface ComputerProfile {
  /** What will convert video: "none" when the CPU does, by choice or because nothing else works. */
  encoder: ConversionHardware;
  cpuCount: number;
  memoryBytes: number;
  platform: NodeJS.Platform;
  arch: string;
}

/** Sharing's upload cap when nobody set one. */
export const AUTO_SHARING_MBPS = 500;

export function automaticLimits(computer: ComputerProfile): PerformanceLimits {
  const conversions = automaticConversions(computer);
  return {
    browserStreams: automaticStreams(computer),
    conversions,
    // As before the limits were shared. Two scaled GPU workers started side by side have hung for
    // 15–40 s on an RTX 3070, so more is the owner's choice.
    browserConversions: 1,
    dlnaConversions: Math.min(2, conversions),
    sharingMbps: AUTO_SHARING_MBPS,
  };
}

const isAppleSilicon = ({ platform, arch }: ComputerProfile) => platform === "darwin" && arch === "arm64";

/**
 * A stream holds up to 288 MiB of read-ahead, or 352 MiB from 16 GB (web-share-hls-session.ts). The
 * thresholds sit below the nominal size because the OS reports a little less than what is installed.
 */
function automaticStreams(computer: ComputerProfile): number {
  if (isAppleSilicon(computer) || computer.memoryBytes >= 14 * GiB) return 4;
  return computer.memoryBytes >= 7 * GiB ? 3 : 2;
}

/**
 * 3 is what the separate limits allowed together: one for browsers and two for DLNA. A Windows
 * conversion is up to five sandboxed workers and may decode or scale on the CPU, so smaller PCs get fewer.
 */
function automaticConversions(computer: ComputerProfile): number {
  const { encoder, cpuCount, memoryBytes } = computer;
  if (encoder === "none") return 1;
  if (encoder === "apple" && isAppleSilicon(computer)) return 3;
  if (cpuCount < 6 || memoryBytes < 7 * GiB) return 1;
  return encoder === "nvidia" && cpuCount >= 8 && memoryBytes >= 14 * GiB ? 3 : 2;
}

/**
 * The upload cap must not slow what a conversion reads: sending 20 Mbps of an 80 Mbps movie still
 * takes 80 Mbps of it. Copied streams read no faster than they are sent, so the upload cap holds them.
 */
export function sourceMbpsFor(sharingMbps: number): number {
  return Math.max(AUTO_SHARING_MBPS, sharingMbps);
}

/** Background fill of the host cache: at most a fifth of the sharing cap, and three fifths for a resume point. */
export function hostCacheFillMbps(sharingMbps: number): { opening: number; resume: number } {
  return { opening: Math.min(100, sharingMbps * 0.2), resume: Math.min(300, sharingMbps * 0.6) };
}
