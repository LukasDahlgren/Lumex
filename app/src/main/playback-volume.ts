import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";

let savedVolume: number | undefined;

export function isPlaybackVolume(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function readPlaybackVolume(): number | undefined {
  if (savedVolume !== undefined) return savedVolume;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(getDataDir(), "playback-volume.json"), "utf8"));
    if (isPlaybackVolume(value)) savedVolume = value;
  } catch { /* Use the player default when no preference can be read. */ }
  return savedVolume;
}

export function savePlaybackVolume(value: number): void {
  if (value === savedVolume) return;
  savedVolume = value;
  try {
    const file = path.join(getDataDir(), "playback-volume.json");
    const temporary = file + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(value));
    fs.renameSync(temporary, file);
  } catch { /* Keep the preference in memory if the disk write fails. */ }
}
