import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";

interface SubtitleAppearance {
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
  "--sub-font-size=43.8",
  "--sub-line-spacing=-6.5",
  "--sub-margin-x=83",
  "--sub-margin-y=62",
  // A hairline transparent outline keeps libass blurring only the shadow, not the letters.
  "--sub-outline-size=0.05",
  "--sub-outline-color=#00000000",
  "--sub-blur=1",
  "--sub-shadow-offset=0.4",
  "--sub-back-color=#E6000000",
  // Not WrapStyle=1 (fill lines like the browser): mpv applies style overrides to ASS tracks too, and
  // it would re-wrap signs that ask for none. Lines too long for 1564 px are rare in SRT anyway.
];

/** The appearance settings as mpv properties; the macOS player's setSubtitleAppearance matches these. */
export function subtitleAppearanceProperties(appearance: Pick<SubtitleAppearance, "yellow" | "background">): Array<[string, string]> {
  return [
    ["sub-color", appearance.yellow ? "#FFE680" : "#FFFFFF"],
    ["sub-border-style", appearance.background ? "background-box" : "outline-and-shadow"],
    // sub-back-color is also sub-shadow-color: the soft shadow without the box, the box itself with it.
    ["sub-back-color", appearance.background ? "#8C000000" : "#E6000000"],
  ];
}

const settingsPath = () => path.join(getDataDir(), "subtitle-appearance.json");

export function readSubtitleAppearance(): SubtitleAppearance | undefined {
  try {
    return parseSubtitleAppearance(JSON.parse(fs.readFileSync(settingsPath(), "utf8")));
  } catch {
    return undefined;
  }
}

export function saveSubtitleAppearance(value: SubtitleAppearance): void {
  const file = settingsPath();
  fs.writeFileSync(file + ".tmp", JSON.stringify(value));
  fs.renameSync(file + ".tmp", file);
}
