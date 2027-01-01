import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { getDataDir } from "./config";
import { writeJsonAtomicOrThrow } from "./json-file";
import { isSharedPath, queueSync, TRACK_NAMES_ENDPOINT } from "./sync-events";
import type { OverlayTrack } from "../shared/types";
import { isGeneratedTitle } from "./track-policy";
import { SUBTITLE_POSITION_MAX, SUBTITLE_POSITION_MIN } from "./subtitle-position";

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

/** A name the viewer gave an audio or subtitle track, shown instead of the label the players build. */
export interface TrackName {
  /** Identifies the track by its description, so the name survives shifted track ids (see trackKeys). */
  key: string;
  type: OverlayTrack["type"];
  /** The track as it was when named, for Web Sharing, whose track lists carry less detail. */
  track: TrackChoice;
  /** Empty when the name was removed; kept so an older rename from another computer cannot bring it back. */
  name: string;
  updatedAt: string;
}

/** A name matched to a track id of the open movie. */
export interface NamedTrack {
  type: OverlayTrack["type"];
  id: number;
  name: string;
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
  trackNames?: TrackName[];
}

const MAX_TRACK_NAME = 80;
const MAX_TRACK_NAMES = 256;

/** One bounded line of text; "" when nothing readable is left. */
export function cleanTrackName(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = (text: string) => text.replace(/\p{Cs}/gu, "").replace(/[\p{Cc}\s]+/gu, " ").trim();
  // Cleaned again after the cut, which can split a character or leave a trailing space.
  return line(line(value).slice(0, MAX_TRACK_NAME));
}

function validTrackName(raw: unknown): TrackName | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.key !== "string" || !/^[0-9a-f]{32}$/.test(value.key)) return undefined;
  if (value.type !== "audio" && value.type !== "sub") return undefined;
  if (typeof value.name !== "string" || typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))) return undefined;
  const track = validTrackChoice(value.track);
  if (!track || track.off) return undefined;
  return { key: value.key, type: value.type, track, name: cleanTrackName(value.name), updatedAt: value.updatedAt.slice(0, 40) };
}

function validTrackNames(raw: unknown): TrackName[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_TRACK_NAMES).map(validTrackName).filter((entry): entry is TrackName => entry !== undefined);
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
  const trackNames = validTrackNames(value.trackNames);
  if (trackNames.length) out.trackNames = trackNames;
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
    return new Intl.Locale(Intl.getCanonicalLocales(t)[0]).language ?? "";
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
    // A conversion renames "English · TrueHD 7.1" to "English · AAC 7.1"; the format below tells such tracks apart.
    if (key === "title" && type === "audio" && isGeneratedTitle(type, choice)) {
      const plain = candidates.filter((t) => !t.title || isGeneratedTitle(type, t));
      if (!plain.length) return undefined;
      candidates = plain;
      continue;
    }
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

/** A text track inside a remote movie. A converted quality has none, so the player gets them as external files. */
export interface EmbeddedSubtitle {
  title: string;
  lang?: string;
  forced: boolean;
  /** Position among the movie's subtitle tracks, and among those in the same language. */
  ordinal: number;
  languageOrdinal: number;
}

const playerTrack = (tracks: readonly KnownTrack[], sub: EmbeddedSubtitle): KnownTrack | undefined =>
  tracks.find((t) => t.type === "sub" && t.external && t.title?.toLowerCase() === sub.title.toLowerCase());

/** Like describeTrack, for a converted quality: describes the movie's own track, so the choice also holds in the original. */
export function describeEmbeddedSubtitle(tracks: readonly KnownTrack[], embedded: readonly EmbeddedSubtitle[], id: string): TrackChoice | undefined {
  const sub = embedded.find((entry) => String(playerTrack(tracks, entry)?.id) === id);
  if (!sub) return describeTrack(tracks, "sub", id);
  return validTrackChoice({ id: sub.ordinal + 1, lang: sub.lang, forced: sub.forced, ordinal: sub.languageOrdinal });
}

/** Like resolveTrackChoice, for a converted quality. */
export function resolveEmbeddedSubtitle(tracks: readonly KnownTrack[], embedded: readonly EmbeddedSubtitle[], choice: TrackChoice | undefined): string | undefined {
  if (!choice || choice.off || choice.external) return resolveTrackChoice(tracks, "sub", choice);
  const sameLang = embedded.filter((sub) => sameLanguage(sub.lang, choice.lang));
  const sub = sameLang.find((entry) => entry.ordinal + 1 === choice.id)
    // An image track that cannot be shown here gives way to a text track of the same kind.
    ?? sameLang.find((entry) => entry.forced === Boolean(choice.forced));
  return sub && playerTrack(tracks, sub)?.id.toString();
}

/**
 * A key per track, from what describes it instead of its id, which shifts when the file is replaced.
 * Tracks with the same description are told apart by their order. External tracks that are not
 * Lumex's sidecars have no key.
 */
function trackKeys(tracks: readonly KnownTrack[], ignoreGeneratedTitles = false): Map<KnownTrack, string> {
  const seen = new Map<string, number>();
  const keys = new Map<KnownTrack, string>();
  for (const track of tracks) {
    if (track.external && !track.externalName) continue;
    const lang = primaryLanguage(track.lang);
    const identity = JSON.stringify(track.externalName ? [track.type, track.externalName.toLowerCase()] : [
      track.type,
      ["und", "mul", "zxx"].includes(lang) ? "" : lang,
      // The players cut long titles at slightly different places.
      (ignoreGeneratedTitles && isGeneratedTitle(track.type, { title: track.title, language: track.lang }) ? "" : track.title ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 140),
      track.codec ?? "",
      Boolean(track.forced),
    ]);
    const ordinal = seen.get(identity) ?? 0;
    seen.set(identity, ordinal + 1);
    keys.set(track, createHash("sha256").update(`${identity}#${ordinal}`).digest("hex").slice(0, 32));
  }
  return keys;
}

/** Finds a track's name. One given before cleaning wrote a title to the track is found without that title. */
function trackNameFinder(tracks: readonly KnownTrack[], names: readonly TrackName[]): (track: KnownTrack) => TrackName | undefined {
  const byKey = new Map(names.map((entry) => [entry.key, entry]));
  const keys = trackKeys(tracks);
  const untitled = trackKeys(tracks, true);
  return (track) => byKey.get(keys.get(track) ?? "") ?? byKey.get(untitled.get(track) ?? "");
}

/** The tracks of the open movie that have a name. */
export function resolveTrackNames(tracks: readonly KnownTrack[], names: readonly TrackName[] | undefined): NamedTrack[] {
  if (!names?.length) return [];
  const find = trackNameFinder(tracks, names);
  const out: NamedTrack[] = [];
  for (const track of tracks) {
    const name = find(track)?.name;
    if (name) out.push({ type: track.type, id: track.id, name });
  }
  return out;
}

const trackNameListeners = new Set<(movie: string) => void>();

/** Called when a movie's track names change here or on another computer. Returns the unsubscribe function. */
export function onTrackNamesChange(listener: (movie: string) => void): () => void {
  trackNameListeners.add(listener);
  return () => { trackNameListeners.delete(listener); };
}

function trackNamesChanged(movie: string): void {
  for (const listener of [...trackNameListeners]) {
    try { listener(movie); } catch { /* A player must not interrupt saving. */ }
  }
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
  writeJsonAtomicOrThrow(settingsFilePath(), all, { indent: 0 });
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

function queueTrackName(movie: string, entry: TrackName): void {
  queueSync(TRACK_NAMES_ENDPOINT, { path: movie, ...entry });
}

/** Names a track of the open movie on every Lumex player. An empty name brings the original label back. */
export function saveTrackName(movie: string, tracks: readonly KnownTrack[], type: OverlayTrack["type"], id: string, rawName: string): void {
  const track = tracks.find((t) => t.type === type && String(t.id) === id);
  const key = track && trackKeys(tracks).get(track);
  const choice = describeTrack(tracks, type, id);
  if (!movie || !key || !choice || choice.off) return;
  const name = cleanTrackName(rawName);
  const all = readAll();
  const previous = validMovieSettings(Object.hasOwn(all, movie) ? all[movie] : undefined);
  const names = previous.trackNames ?? [];
  const old = trackNameFinder(tracks, names)(track);
  if ((old?.name ?? "") === name) return;
  // The newest rename wins on every computer, also when another one's clock runs ahead of this one's.
  const updatedAt = new Date(Math.max(Date.now(), old ? Date.parse(old.updatedAt) + 1 : 0)).toISOString();
  const entry: TrackName = { key, type, track: choice, name, updatedAt };
  const next = { ...previous, trackNames: [...names.filter((other) => other.key !== key), entry].slice(-MAX_TRACK_NAMES) };
  Object.defineProperty(all, movie, { value: next, enumerable: true, configurable: true, writable: true });
  try { writeAll(all); } catch { return; /* Persistence must not interrupt playback. */ }
  queueTrackName(movie, entry);
  trackNamesChanged(movie);
}

/** Send every saved name, for a sync server that has not received this computer's names yet. */
export function queueAllTrackNames(): void {
  for (const [movie, raw] of Object.entries(readAll())) {
    if (!isSharedPath(movie)) continue;
    for (const entry of validMovieSettings(raw).trackNames ?? []) queueTrackName(movie, entry);
  }
}

/** Merge names from the other computers; the newest change to each track wins. */
export function applySyncedTrackNames(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const all = readAll();
  const changed: string[] = [];
  for (const [movie, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSharedPath(movie)) continue;
    const previous = validMovieSettings(Object.hasOwn(all, movie) ? all[movie] : undefined);
    const names = new Map((previous.trackNames ?? []).map((entry) => [entry.key, entry]));
    let updated = false;
    for (const entry of validTrackNames(entries)) {
      const old = names.get(entry.key);
      if (old && (old.name === entry.name || Date.parse(old.updatedAt) > Date.parse(entry.updatedAt))) continue;
      names.set(entry.key, entry);
      updated = true;
    }
    if (!updated) continue;
    const value = { ...previous, trackNames: [...names.values()].slice(-MAX_TRACK_NAMES) };
    Object.defineProperty(all, movie, { value, enumerable: true, configurable: true, writable: true });
    changed.push(movie);
  }
  if (!changed.length) return;
  try { writeAll(all); } catch { return; /* Persistence must not interrupt sync. */ }
  changed.forEach(trackNamesChanged);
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
