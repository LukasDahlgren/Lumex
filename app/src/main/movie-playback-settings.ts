import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import { isSharedPath, queueSync } from "./sync-events";
import type { OverlayTrack } from "../shared/types";
import { SUBTITLE_POSITION_MAX, SUBTITLE_POSITION_MIN } from "./subtitle-position";
import { validPicture, type PictureSettings } from "./video-picture";

/** A track from mpv's list; a sidecar subtitle also carries the name of the file it came from. */
export type KnownTrack = OverlayTrack & { externalName?: string };

/**
 * A remembered audio or subtitle track. Track ids shift when the file is replaced or its sidecar
 * subtitles change, so a choice is matched again by what describes the track.
 */
export interface TrackChoice {
  /** "no" turns the track type off. */
  off?: true;
  id?: number;
  /** Only this file version has confirmed the embedded track number. */
  version?: string;
  lang?: string;
  title?: string;
  codec?: string;
  channels?: string;
  forced?: boolean;
  /** A sidecar subtitle, by its file name. */
  external?: string;
  /** Position among tracks of this type with the same language, to tell identical tracks apart. */
  ordinal?: number;
}

export interface MoviePlaybackSettings {
  /** Legacy: the subtitle track id chosen before tracks were remembered by description. */
  subtitleTrack?: string;
  subScale?: number;
  /** Subtitle white on HDR video, in nits (macOS slider 10-500, Windows 80-1000). */
  subBrightness?: number;
  /** mpv sub-pos from the player's Subtitles menu: 100 is the bottom, lower raises subtitles. */
  subPos?: number;
  audio?: TrackChoice;
  subtitle?: TrackChoice;
  /** Brightness, contrast, gamma and saturation adjustments for this movie. */
  picture?: PictureSettings;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.slice(0, max) : undefined;
}

export function validTrackChoice(raw: unknown): TrackChoice | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.off === true) return { off: true };
  const out: TrackChoice = {};
  if (typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id >= 0 && value.id <= 999_999) out.id = value.id;
  const version = text(value.version, 512); if (version) out.version = version;
  const lang = text(value.lang, 32); if (lang) out.lang = lang;
  const title = text(value.title, 160); if (title) out.title = title;
  const codec = text(value.codec, 48); if (codec) out.codec = codec;
  const channels = text(value.channels, 32); if (channels) out.channels = channels;
  if (typeof value.forced === "boolean") out.forced = value.forced;
  const external = text(value.external, 255); if (external) out.external = external;
  if (typeof value.ordinal === "number" && Number.isSafeInteger(value.ordinal) && value.ordinal >= 0 && value.ordinal < 128) out.ordinal = value.ordinal;
  return out.id === undefined && !out.external ? undefined : out;
}

export function validMovieSettings(raw: unknown): MoviePlaybackSettings {
  const out: MoviePlaybackSettings = {};
  if (!raw || typeof raw !== "object") return out;
  const value = raw as Record<string, unknown>;
  if (typeof value.subtitleTrack === "string" && /^(no|auto|[0-9]{1,6})$/.test(value.subtitleTrack)) {
    out.subtitleTrack = value.subtitleTrack;
  }
  for (const [key, min, max] of [
    ["subScale", 0.25, 4], ["subBrightness", 10, 1000], ["subPos", SUBTITLE_POSITION_MIN, SUBTITLE_POSITION_MAX],
  ] as const) {
    const n = value[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= min && n <= max) out[key] = n;
  }
  const audio = validTrackChoice(value.audio);
  if (audio) out.audio = audio;
  const subtitle = validTrackChoice(value.subtitle);
  if (subtitle) out.subtitle = subtitle;
  const picture = validPicture(value.picture);
  if (picture) out.picture = picture;
  return out;
}

export type InitialTracks = { aid?: string; sid?: string };

/** File replacements and sidecars need the full post-load description match. */
export function initialTracks(settings: MoviePlaybackSettings, version?: string): InitialTracks {
  const id = (choice?: TrackChoice) => {
    if (choice?.off) return "no";
    if (!version || choice?.version !== version || choice.external || !choice.id) return undefined;
    return String(choice.id);
  };
  return { aid: id(settings.audio), sid: id(settings.subtitle) };
}

/** "eng", "en" and "en-US" (or "swe" and "sv") are one language. */
function primaryLanguage(tag: string | undefined): string {
  const t = (tag ?? "").trim();
  if (!t) return "";
  try {
    return new Intl.Locale(Intl.getCanonicalLocales(t)[0]).language;
  } catch {
    return t.toLowerCase();
  }
}

/**
 * Whether two track language tags name the same language. mpv reports a Matroska file's IETF tag
 * ("en-US", "sv") where FFmpeg (Web Sharing) reports its ISO 639-2 code ("eng", "swe").
 */
export function sameLanguage(a: string | undefined, b: string | undefined): boolean {
  return a === b || primaryLanguage(a) === primaryLanguage(b);
}

/** Describes the selected track `id` from mpv's track list, so it can be found again on a later play. */
export function describeTrack(tracks: readonly KnownTrack[], type: OverlayTrack["type"], id: string): TrackChoice | undefined {
  if (id === "no") return { off: true };
  const numeric = Number(id);
  const track = tracks.find((t) => t.type === type && t.id === numeric);
  if (!track) return undefined;
  const sameLanguageTracks = tracks.filter((t) => t.type === type && !t.external && sameLanguage(t.lang, track.lang));
  const choice: TrackChoice = { id: track.id };
  if (track.lang) choice.lang = track.lang;
  if (track.title) choice.title = track.title;
  if (track.codec) choice.codec = track.codec;
  if (track.channels) choice.channels = track.channels;
  if (track.forced !== undefined) choice.forced = track.forced;
  if (track.external && !track.externalName) return undefined; // Not one of Lumex's sidecars.
  if (track.externalName) choice.external = track.externalName;
  else choice.ordinal = Math.max(0, sameLanguageTracks.indexOf(track));
  return validTrackChoice(choice);
}

/**
 * The track id to select for a remembered choice: "no", a track id, or undefined when the track
 * no longer exists and the language preferences should decide.
 */
export function resolveTrackChoice(tracks: readonly KnownTrack[], type: OverlayTrack["type"], choice: TrackChoice | undefined): string | undefined {
  if (!choice) return undefined;
  if (choice.off) return "no";
  const ofType = tracks.filter((t) => t.type === type);
  if (choice.external) {
    return ofType.find((t) => t.externalName?.toLowerCase() === choice.external!.toLowerCase())?.id.toString();
  }
  let candidates = ofType.filter((t) => !t.external && sameLanguage(t.lang, choice.lang));
  if (choice.forced !== undefined) {
    const sameForced = candidates.filter((t) => Boolean(t.forced) === choice.forced);
    if (sameForced.length) candidates = sameForced;
  }
  if (!candidates.length) return undefined;
  const exact = candidates.find((t) => t.id === choice.id && (t.title ?? "") === (choice.title ?? "") && (t.codec ?? "") === (choice.codec ?? ""));
  if (exact) return String(exact.id);
  for (const key of ["title", "codec", "channels"] as const) {
    if (!choice[key]) continue;
    const narrowed = candidates.filter((t) => t[key] === choice[key]);
    if (narrowed.length) candidates = narrowed;
    else if (key === "title") return undefined; // A differently titled track is a different track (e.g. commentary).
  }
  if (candidates.length === 1) return String(candidates[0].id);
  const sameLanguageTracks = ofType.filter((t) => !t.external && sameLanguage(t.lang, choice.lang));
  const byOrdinal = choice.ordinal !== undefined ? sameLanguageTracks[choice.ordinal] : undefined;
  if (byOrdinal && candidates.includes(byOrdinal)) return String(byOrdinal.id);
  return String(candidates[0].id);
}

function settingsFilePath(): string {
  return path.join(getDataDir(), "movie-playback-settings.json");
}
function readAll(): Record<string, MoviePlaybackSettings> {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFilePath(), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}
function writeAll(all: Record<string, MoviePlaybackSettings>): void {
  const file = settingsFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(all));
  fs.renameSync(file + ".tmp", file);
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
    writeAll(all);
  } catch { /* Persistence must not interrupt playback. */ }
  const audioChanged = Boolean(clean.audio) && JSON.stringify(previous.audio) !== JSON.stringify(next.audio);
  const subtitleChanged = Boolean(clean.subtitle) && JSON.stringify(previous.subtitle) !== JSON.stringify(next.subtitle);
  if (audioChanged || subtitleChanged) {
    queueSync("/api/playback-settings/tracks", {
      path: movie,
      ...(audioChanged && next.audio ? { audio: next.audio } : {}),
      ...(subtitleChanged && next.subtitle ? { subtitle: next.subtitle } : {}),
      updatedAt: new Date().toISOString(),
    });
  }
}

export function getPlaybackTracksSyncBootstrap(): Record<string, { audio?: TrackChoice; subtitle?: TrackChoice }> {
  const all = readAll();
  const out: Record<string, { audio?: TrackChoice; subtitle?: TrackChoice }> = {};
  for (const [movie, raw] of Object.entries(all)) {
    if (!isSharedPath(movie)) continue;
    const clean = validMovieSettings(raw);
    if (!clean.audio && !clean.subtitle) continue;
    out[movie] = {
      ...(clean.audio ? { audio: clean.audio } : {}),
      ...(clean.subtitle ? { subtitle: clean.subtitle } : {}),
    };
  }
  return out;
}

/** Merge synced audio/subtitle track choices without touching local display settings or @local/ movies. */
export function applySyncedPlaybackTracks(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const all = readAll();
  let changed = false;
  for (const [movie, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSharedPath(movie) || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const audio = validTrackChoice(obj.audio);
    const subtitle = validTrackChoice(obj.subtitle);
    if (!audio && !subtitle) continue;
    const previous = validMovieSettings(Object.hasOwn(all, movie) ? all[movie] : undefined);
    const next: MoviePlaybackSettings = {
      ...previous,
      ...(audio ? { audio } : {}),
      ...(subtitle ? { subtitle } : {}),
    };
    if (JSON.stringify(previous) === JSON.stringify(next)) continue;
    Object.defineProperty(all, movie, { value: next, enumerable: true, configurable: true, writable: true });
    changed = true;
  }
  if (changed) {
    try { writeAll(all); } catch { /* Persistence must not interrupt sync. */ }
  }
  return changed;
}

export function renameMoviePlaybackSettings(oldPath: string, newPath: string): void {
  if (!oldPath || !newPath || oldPath === newPath) return;
  const all = readAll();
  if (!Object.hasOwn(all, oldPath)) return;
  const entry = all[oldPath];
  delete all[oldPath];
  Object.defineProperty(all, newPath, { value: entry, enumerable: true, configurable: true, writable: true });
  try { writeAll(all); } catch { /* Ignore local cache cleanup failures. */ }
}

export function deleteMoviePlaybackSettings(relPath: string): void {
  if (!relPath) return;
  const all = readAll();
  if (!Object.hasOwn(all, relPath)) return;
  delete all[relPath];
  try { writeAll(all); } catch { /* Ignore local cache cleanup failures. */ }
}
