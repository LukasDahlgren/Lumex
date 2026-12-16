import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";

/** mpv's sub-pos: 100 keeps subtitles at the bottom, lower values raise them. */
export const SUBTITLE_POSITION_MIN = 20;
export const SUBTITLE_POSITION_MAX = 100;

let savedPosition: number | undefined;

export function isSubtitlePosition(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= SUBTITLE_POSITION_MIN && value <= SUBTITLE_POSITION_MAX;
}

export function readSubtitlePosition(): number | undefined {
  if (savedPosition !== undefined) return savedPosition;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(getDataDir(), "subtitle-position.json"), "utf8"));
    if (isSubtitlePosition(value)) savedPosition = value;
  } catch { /* Subtitles stay at the bottom when no preference can be read. */ }
  return savedPosition;
}

/** One placement for every movie and subtitle track, set from the player's Subtitles menu. */
export function saveSubtitlePosition(value: number): void {
  const rounded = Math.round(value);
  if (!isSubtitlePosition(rounded) || rounded === readSubtitlePosition()) return;
  savedPosition = rounded;
  try {
    const file = path.join(getDataDir(), "subtitle-position.json");
    const temporary = file + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(rounded));
    fs.renameSync(temporary, file);
  } catch { /* Keep the preference in memory if the disk write fails. */ }
}
