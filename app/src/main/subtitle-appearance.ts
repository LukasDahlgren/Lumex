import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import { queueSync } from "./sync-events";

export interface SubtitleAppearance {
  scale: number;
  yellow: boolean;
  background: boolean;
}

export function parseSubtitleAppearance(value: unknown): SubtitleAppearance | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { scale, yellow, background } = value as Record<string, unknown>;
  if (typeof scale !== "number" || !Number.isFinite(scale) || scale < 0.5 || scale > 2 ||
      typeof yellow !== "boolean" || typeof background !== "boolean") return undefined;
  return { scale, yellow, background };
}

/**
 * mpv options that draw text subtitles like the Samsung TV app (tv/tizen/css/tv.css, .sub-text):
 * Inter with the TV browser's synthetic bold (fonts/LumexSubtitles.ttf, see
 * scripts/build-subtitle-font.py), 46 px on a 1080-line screen, a soft shadow, wrapped 160 px from
 * the sides (inside the box's 18 px padding) and 90 px above the bottom. Every value was fitted
 * by rendering mpv and the TV page at 1080p; mpv's units here are not plain pixels.
 * native/mac/main.m repeats these.
 */
export const SUBTITLE_STYLE_ARGS: readonly string[] = [
  "--sub-font=Lumex Subtitles",
  "--sub-font-size=30.19",
  "--sub-line-spacing=12",
  "--sub-margin-x=83",
  "--sub-margin-y=68",
  // A hairline transparent outline keeps libass blurring only the shadow, not the letters. With the
  // Dark background the players raise it to 5: in that mode it is the box's padding on every side.
  "--sub-outline-size=0.05",
  "--sub-outline-color=#00000000",
  "--sub-blur=1",
  "--sub-shadow-offset=0.4",
  "--sub-back-color=#E6000000",
  // Not WrapStyle=1 (fill lines like the browser): mpv applies style overrides to ASS tracks too, and
  // it would re-wrap signs that ask for none. Lines too long for 1564 px are rare in SRT anyway.
];

const settingsPath = () => path.join(getDataDir(), "subtitle-appearance.json");

export function readSubtitleAppearance(): SubtitleAppearance | undefined {
  try {
    return parseSubtitleAppearance(JSON.parse(fs.readFileSync(settingsPath(), "utf8")));
  } catch {
    return undefined;
  }
}

export function saveSubtitleAppearance(value: SubtitleAppearance, options: { sync?: boolean } = {}): void {
  const clean = parseSubtitleAppearance(value);
  if (!clean) return;
  const previous = readSubtitleAppearance();
  const changed = JSON.stringify(previous) !== JSON.stringify(clean);
  const file = settingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(clean));
  fs.renameSync(file + ".tmp", file);
  if (options.sync !== false && changed) {
    queueSync("/api/playback-settings/subtitle-appearance", { ...clean });
  }
}

export function applySyncedSubtitleAppearance(raw: unknown): boolean {
  const clean = parseSubtitleAppearance(raw);
  if (!clean) return false;
  const previous = readSubtitleAppearance();
  if (JSON.stringify(previous) === JSON.stringify(clean)) return false;
  try {
    saveSubtitleAppearance(clean, { sync: false });
    return true;
  } catch {
    return false;
  }
}
