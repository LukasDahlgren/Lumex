// Bridges Web Sharing track ids ("a0", "s2") and the desktop player's per-movie track memory
// (movie-playback-settings.ts), so a choice made in a browser or on the desktop carries over to the other.
import type { WebShareAudioTrack, WebShareSubtitleTrack } from "../shared/web-share-protocol";
import { cleanTrackName, sameLanguage, type NamedTrack, type TrackChoice, type TrackName } from "./movie-playback-settings";

/** Embedded tracks only: "a3" / "s3" are the 4th audio / subtitle stream, which mpv numbers 4. */
function streamOrdinal(id: string, prefix: "a" | "s"): number | null {
  const m = new RegExp(`^${prefix}(\\d{1,3})$`).exec(id);
  return m ? Number(m[1]) : null;
}

/** "E-AC-3 Atmos" -> "eac3", "DTS-HD MA" -> "dts": the FFmpeg names mpv reports. */
export function codecNameFromLabel(label: string | undefined): string | undefined {
  const l = String(label || "").toLowerCase().replace(/\s*atmos$/, "").trim();
  if (!l) return undefined;
  if (l.startsWith("dts")) return "dts";
  if (l === "pcm") return undefined;
  return l.replace(/-/g, "");
}

type Track = (WebShareAudioTrack | WebShareSubtitleTrack) & { codec?: string; forced?: boolean };

/** Describe a chosen web track as a TrackChoice the desktop player can match. */
export function describeWebTrack(tracks: readonly Track[], type: "audio" | "sub", id: string | null): TrackChoice | undefined {
  if (id === null) return type === "sub" ? { off: true } : undefined;
  const prefix = type === "audio" ? "a" : "s";
  const track = tracks.find((t) => t.id === id);
  const ordinal = streamOrdinal(id, prefix);
  if (!track || ordinal === null) return undefined; // Sidecar subtitles are not mapped.
  const embedded = tracks.filter((t) => streamOrdinal(t.id, prefix) !== null);
  const sameLanguageTracks = embedded.filter((t) => sameLanguage(t.language, track.language));
  const choice: TrackChoice = { id: ordinal + 1, ordinal: Math.max(0, sameLanguageTracks.indexOf(track)) };
  if (track.language) choice.lang = track.language;
  if (type === "audio") {
    const codec = codecNameFromLabel(track.codec);
    if (codec) choice.codec = codec;
  } else {
    choice.forced = Boolean(track.forced);
  }
  return choice;
}

/**
 * The web track id for a remembered choice: a track id, null for "subtitles off", or undefined when
 * nothing matches (the player's own defaults decide).
 */
export function resolveWebTrack(tracks: readonly Track[], type: "audio" | "sub", choice: TrackChoice | undefined): string | null | undefined {
  if (!choice) return undefined;
  if (choice.off) return type === "sub" ? null : undefined;
  if (choice.external) return undefined;
  const prefix = type === "audio" ? "a" : "s";
  const embedded = tracks.filter((t) => streamOrdinal(t.id, prefix) !== null);
  const byId = choice.id !== undefined ? embedded.find((t) => streamOrdinal(t.id, prefix) === choice.id! - 1) : undefined;
  let candidates = embedded.filter((t) => sameLanguage(t.language, choice.lang));
  if (byId && candidates.includes(byId) && (type === "sub" || !choice.codec || codecNameFromLabel(byId.codec) === choice.codec)) {
    return byId.id;
  }
  if (type === "sub" && choice.forced !== undefined) {
    const same = candidates.filter((t) => Boolean(t.forced) === choice.forced);
    if (same.length) candidates = same;
  }
  if (type === "audio" && choice.codec) {
    const same = candidates.filter((t) => codecNameFromLabel(t.codec) === choice.codec);
    if (same.length) candidates = same;
  }
  if (!candidates.length) return undefined;
  const sameLanguageTracks = embedded.filter((t) => sameLanguage(t.language, choice.lang));
  const byOrdinal = choice.ordinal !== undefined ? sameLanguageTracks[choice.ordinal] : undefined;
  return byOrdinal && candidates.includes(byOrdinal) ? byOrdinal.id : candidates[0].id;
}

/** What the desktop player remembers about a movie's tracks. */
export interface TrackMemory {
  audio?: TrackChoice;
  subtitle?: TrackChoice;
  names?: readonly TrackName[];
}

/**
 * Shows the names given in the desktop player. Unlike a remembered choice, a name is dropped when
 * its track is not clearly the same one: a wrong name is worse than the original label.
 */
export function applyTrackNames<T extends Track>(tracks: T[], type: "audio" | "sub", names: readonly TrackName[] | undefined): T[] {
  const prefix = type === "audio" ? "a" : "s";
  const labels = new Map<string, string>();
  for (const { type: named, track: choice, name } of names ?? []) {
    if (named !== type || !name || choice.external) continue;
    const sameLanguageTracks = tracks.filter((t) => streamOrdinal(t.id, prefix) !== null && sameLanguage(t.language, choice.lang));
    const matches = (t: T | undefined) => t !== undefined && Boolean(t.forced) === Boolean(type === "sub" && choice.forced) &&
      (type === "sub" || !choice.codec || !codecNameFromLabel(t.codec) || codecNameFromLabel(t.codec) === choice.codec);
    const track = [
      sameLanguageTracks.find((t) => streamOrdinal(t.id, prefix) === (choice.id ?? 0) - 1),
      choice.ordinal !== undefined ? sameLanguageTracks[choice.ordinal] : undefined,
    ].find(matches);
    if (track && !labels.has(track.id)) labels.set(track.id, name);
  }
  return tracks.map((t) => labels.has(t.id) ? { ...t, label: labels.get(t.id)!, renamed: true } : t);
}

/** The names a remote host gives a movie's embedded tracks, by the ids mpv uses for them. */
export function hostTrackNames(info: { audioTracks?: Track[]; subtitleTracks?: Track[] } | null): NamedTrack[] {
  const named = (tracks: Track[] | undefined, type: "audio" | "sub") => (Array.isArray(tracks) ? tracks : []).flatMap((t): NamedTrack[] => {
    const ordinal = t?.renamed === true ? streamOrdinal(String(t.id), type === "audio" ? "a" : "s") : null;
    const name = ordinal === null ? "" : cleanTrackName(t.label);
    return name ? [{ type, id: ordinal! + 1, name }] : [];
  });
  return [...named(info?.audioTracks, "audio"), ...named(info?.subtitleTracks, "sub")];
}
