import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";

export interface MoviePlaybackSettings {
  audioTrack?: string;
  subtitleTrack?: string;
  subScale?: number;
  subBrightness?: number;
}
export function validMovieSettings(raw: unknown): MoviePlaybackSettings {
  const out: MoviePlaybackSettings = {};
  if (!raw || typeof raw !== "object") return out;
  const value = raw as Record<string, unknown>;
  for (const key of ["audioTrack", "subtitleTrack"] as const) {
    if (typeof value[key] === "string" && /^(no|auto|[0-9]{1,6})$/.test(value[key])) out[key] = value[key];
  }
  for (const [key, min, max] of [["subScale", 0.25, 4], ["subBrightness", 10, 500]] as const) {
    const n = value[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= min && n <= max) out[key] = n;
  }
  return out;
}
function readAll(): Record<string, MoviePlaybackSettings> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(getDataDir(), "movie-playback-settings.json"), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}
export function readMoviePlaybackSettings(movie: string): MoviePlaybackSettings {
  const all = readAll();
  return validMovieSettings(Object.hasOwn(all, movie) ? all[movie] : undefined);
}
export function saveMoviePlaybackSettings(movie: string, patch: MoviePlaybackSettings): void {
  if (!movie) return;
  const clean = validMovieSettings(patch);
  if (!Object.keys(clean).length) return;
  const all = readAll();
  const previous = validMovieSettings(Object.hasOwn(all, movie) ? all[movie] : undefined);
  const next = { ...previous, ...clean };
  if (JSON.stringify(previous) === JSON.stringify(next)) return;
  Object.defineProperty(all, movie, { value: next, enumerable: true, configurable: true, writable: true });
  try {
    const file = path.join(getDataDir(), "movie-playback-settings.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(all));
    fs.renameSync(file + ".tmp", file);
  } catch { /* Persistence must not interrupt playback. */ }
}
