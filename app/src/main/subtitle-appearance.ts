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
