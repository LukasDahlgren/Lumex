import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";

/** Per-movie picture adjustments, mpv's equalizer properties (0 = unchanged). */
export const PICTURE_KEYS = ["brightness", "contrast", "gamma", "saturation"] as const;
export type PictureKey = typeof PICTURE_KEYS[number];
export type PictureSettings = Record<PictureKey, number>;
export const NEUTRAL_PICTURE: Readonly<PictureSettings> = Object.freeze({ brightness: 0, contrast: 0, gamma: 0, saturation: 0 });

/** mpv accepts -100..100. The player sliders stay within a gentler range of this. */
export function isPictureValue(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= -100 && value <= 100;
}

export function validPicture(raw: unknown): PictureSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out = { ...NEUTRAL_PICTURE };
  let any = false;
  for (const key of PICTURE_KEYS) {
    if (isPictureValue(value[key])) { out[key] = value[key]; any = true; }
  }
  return any ? out : undefined;
}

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
  try {
    const file = path.join(getDataDir(), "video-quality.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify({ high }));
    fs.renameSync(file + ".tmp", file);
  } catch { /* Keep the preference in memory if the disk write fails. */ }
}
