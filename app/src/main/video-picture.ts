import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import { writeJsonAtomic } from "./json-file";

/**
 * Rendering options for the "High quality video" preference: mpv's built-in high-quality profile
 * (v0.42) plus debanding. They only change how frames are scaled and drawn, never the file.
 * Applied at runtime, so an option a libmpv build rejects cannot stop playback from starting.
 */
export const HIGH_QUALITY_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ["scale", "ewa_lanczossharp"],
  ["scale-antiring", "0.6"],
  ["hdr-peak-percentile", "99.995"],
  ["hdr-contrast-recovery", "0.30"],
  ["deband", "yes"],
];

let savedQuality: boolean | undefined;

export function readHighQualityVideo(): boolean {
  if (savedQuality !== undefined) return savedQuality;
  savedQuality = true;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(getDataDir(), "video-quality.json"), "utf8"));
    if (value && typeof value === "object" && typeof (value as { high?: unknown }).high === "boolean") {
      savedQuality = (value as { high: boolean }).high;
    }
  } catch { /* High quality is the default. */ }
  return savedQuality;
}

export function saveHighQualityVideo(high: boolean): void {
  savedQuality = high;
  // The preference stays in memory if the disk write fails.
  writeJsonAtomic(path.join(getDataDir(), "video-quality.json"), { high }, { indent: 0 });
}
