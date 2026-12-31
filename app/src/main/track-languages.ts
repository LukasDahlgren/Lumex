/**
 * The languages the user keeps when Lumex cleans or converts a movie. Read from disk each time: jobs run in
 * a separate, long-lived process that would otherwise miss a change.
 */
import type { TrackLanguages, TrackLanguagesState } from "../shared/types";
import { getTrackLanguagesPath } from "./config";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";
import { DEFAULT_KEEP_LANGUAGES, LANGUAGE_CODES, languageDisplayName, normalizeLanguageCode } from "./track-policy";

const MAX_LANGUAGES = 200;

/** Canonical codes without duplicates, or undefined when this is not a list of languages. */
function parseList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LANGUAGES) return undefined;
  const codes = value.map((code) => normalizeLanguageCode(code));
  return codes.every((code) => code !== undefined) ? [...new Set(codes)] : undefined;
}

export function getTrackLanguages(): TrackLanguages {
  const saved = readJsonFile<Partial<TrackLanguages>>(getTrackLanguagesPath());
  return {
    audio: parseList(saved?.audio) ?? [...DEFAULT_KEEP_LANGUAGES.audio],
    subtitles: parseList(saved?.subtitles) ?? [...DEFAULT_KEEP_LANGUAGES.subtitles],
  };
}

/** Changes one list or both. An empty list keeps only the original language and unknown tracks. */
export function setTrackLanguages(patch: unknown): { before: TrackLanguages; after: TrackLanguages } {
  const before = getTrackLanguages();
  const after = { ...before };
  for (const type of ["audio", "subtitles"] as const) {
    const value = (patch as Partial<TrackLanguages> | null | undefined)?.[type];
    if (value === undefined) continue;
    const list = parseList(value);
    if (!list) throw new Error("Choose languages from the list.");
    after[type] = list;
  }
  writeJsonAtomicOrThrow(getTrackLanguagesPath(), after);
  return { before, after };
}

export function getTrackLanguagesState(): TrackLanguagesState {
  const languages = getTrackLanguages();
  const codes = new Set([...LANGUAGE_CODES, ...languages.audio, ...languages.subtitles]);
  return {
    ...languages,
    available: [...codes].map((code) => ({ code, name: languageDisplayName(code) })).sort((a, b) => a.name.localeCompare(b.name, "en")),
  };
}
