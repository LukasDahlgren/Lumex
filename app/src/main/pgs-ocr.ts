/**
 * Turns saved subtitles into text files next to the movie: ASS left out while it was cleaned, and PGS when the
 * user asks. PGS pictures are read by the local track AI service, which gets only the subtitle stream and the
 * movie's length, never a name or path.
 */
import path from "node:path";
import { isLabEnabled } from "./labs";
import type { LanguageGuess, LlmProofreadRequest, MediaAiClient } from "./media-ai-client";
import { MAX_SIDECAR_SUBTITLE_BYTES, type SidecarSubtitle } from "./sidecar-subtitles";
import { reviewLines, srtLines } from "./track-detect";
import { classifySubtitleTrack, filterTracksForRemux, normalizeLanguageCode, trackLanguage, type PolicyStreams, type RemuxTrack, type TrackPolicyOptions } from "./track-policy";
import type { TrackLanguages } from "../shared/types";
import type { SavedSubtitle } from "./track-review";

/** Enough lines to name the language, read in about a second. */
export const SAMPLE_CUES = 15;
const TEXT_SAMPLE_LINES = 40;
const LIKELY_GUESS = 0.5;
const PROOFREAD_CHUNK_CUES = 40;
const PROOFREAD_CHUNK_BYTES = 6_000;
/** One bad answer costs its own lines; after this many in a row the rest is left as it was read. */
export const PROOFREAD_MAX_FAILURES = 2;

export interface SidecarTags { lang?: string; forced: boolean; sdh: boolean }

/**
 * `Movie.en.srt`, `Movie.en.forced.srt` or `Movie.en.sdh.srt` next to the movie, with a number when that name
 * is taken. sidecar-subtitles.ts reads the language and role back from it. `attempt` counts from 1.
 */
export function sidecarPath(moviePath: string, { lang, forced, sdh }: SidecarTags, attempt = 1): string {
  const { dir, name } = path.posix.parse(moviePath);
  const code = normalizeLanguageCode(lang);
  const role = forced ? "forced" : sdh ? "sdh" : undefined;
  return path.posix.join(dir, [name, code, role, attempt > 1 ? String(attempt) : undefined, "srt"].filter(Boolean).join("."));
}

const TIMING = /^\s*(\d{2,3}:\d{2}:\d{2})[,.](\d{3})\s*-->\s*(\d{2,3}:\d{2}:\d{2})[,.](\d{3})/;

/** Rebuilds SRT from its timed entries, so whatever else the text held is gone. Undefined without any entry. */
export function sanitizeSrt(srt: string): string | undefined {
  const out: string[] = [];
  let bytes = 0;
  for (const entry of srt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = entry.split("\n");
    const at = lines.findIndex((line) => TIMING.test(line));
    if (at < 0) continue;
    const [, start, startMs, end, endMs] = TIMING.exec(lines[at])!;
    const text = lines.slice(at + 1).map((line) => line.replace(/\p{Cc}/gu, "").replace(/-->/g, "->").trim()).filter(Boolean).join("\n");
    if (!text) continue;
    const block = `${out.length + 1}\n${start},${startMs} --> ${end},${endMs}\n${text}\n`;
    bytes += Buffer.byteLength(block) + 1;
    if (bytes > MAX_SIDECAR_SUBTITLE_BYTES) break;
    out.push(block);
  }
  return out.length ? out.join("\n") : undefined;
}

/** Whether the track policy keeps subtitles in this language. */
export function isWantedLanguage(language: string, originalLanguage?: string, keepLanguages?: TrackLanguages): boolean {
  return filterTracksForRemux({ audio: [], subtitles: [{ ordinal: 0, language }] }, { originalLanguage, keepLanguages }).subtitles.length > 0;
}

/**
 * The wanted PGS tracks worth converting: one for each language, and one forced, that has no text version in
 * the movie or next to it. Full subtitles are chosen over SDH ones. Tracks without a language are all read.
 */
export function pictureTracksToConvert(streams: PolicyStreams, sidecars: readonly Pick<SidecarSubtitle, "lang" | "forced">[],
  policy: TrackPolicyOptions): RemuxTrack[] {
  const kept = filterTracksForRemux(streams, policy);
  const key = (language: string, forced: boolean) => `${language}|${forced}`;
  const done = new Set<string>();
  for (const track of kept.subtitles) {
    const language = trackLanguage(track);
    if (language) done.add(key(language, classifySubtitleTrack(track).forced));
  }
  for (const { lang, forced } of sidecars) {
    const language = normalizeLanguageCode(lang);
    if (language) done.add(key(language, forced));
  }
  const sdh = (track: RemuxTrack) => Number(classifySubtitleTrack(track).sdh);
  return [...kept.pgsSubtitles ?? []].sort((a, b) => sdh(a) - sdh(b) || a.ordinal - b.ordinal).filter((track) => {
    const language = trackLanguage(track);
    if (!language) return true;
    const role = key(language, classifySubtitleTrack(track).forced);
    return !done.has(role) && Boolean(done.add(role));
  });
}

interface ParsedSrtCue { index: number; timing: string; text: string }

function parseSanitizedSrt(srt: string): ParsedSrtCue[] {
  const cues: ParsedSrtCue[] = [];
  for (const entry of srt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = entry.split("\n");
    const at = lines.findIndex((line) => TIMING.test(line));
    if (at < 0) continue;
    const [, start, startMs, end, endMs] = TIMING.exec(lines[at])!;
    const text = lines.slice(at + 1).join("\n").trim();
    if (!text) continue;
    cues.push({ index: cues.length + 1, timing: `${start},${startMs} --> ${end},${endMs}`, text });
  }
  return cues;
}

/** The requests that proofread these lines, in order. Adding lines at the end changes only the last one. */
export function proofreadRequests(srt: string, language: string | undefined): LlmProofreadRequest[] {
  const chunks: ParsedSrtCue[][] = [];
  let current: ParsedSrtCue[] = [];
  let bytes = 0;
  for (const cue of parseSanitizedSrt(srt)) {
    const cueBytes = Buffer.byteLength(cue.text) + 32;
    if (current.length >= PROOFREAD_CHUNK_CUES || (current.length > 0 && bytes + cueBytes > PROOFREAD_CHUNK_BYTES)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(cue);
    bytes += cueBytes;
  }
  if (current.length) chunks.push(current);
  return chunks.map((chunk) => ({ cues: chunk.map(({ index, text }) => ({ index, text })), ...(language ? { language } : {}) }));
}

/**
 * Runs the optional local text LLM over OCR'd SRT cues in bounded chunks to fix common OCR typos
 * (`l`/`I`, `rn`/`m`, Nordic diacritics) while preserving every timestamp verbatim.
 * Falls back gracefully to the original SRT if the LLM endpoint is offline, missing, or times out.
 */
export async function proofreadSrtWithLlm(
  srt: string,
  language: string | undefined,
  client: Pick<MediaAiClient, "proofreadSrt">,
  signal?: AbortSignal,
): Promise<string> {
  if (!isLabEnabled("trackTools")) return srt;
  const cues = parseSanitizedSrt(srt);
  if (!cues.length) return srt;
  const updated = new Map<number, string>();
  const origByIndex = new Map(cues.map((c) => [c.index, c.text]));
  let failures = 0;
  for (const request of proofreadRequests(srt, language)) {
    signal?.throwIfAborted();
    try {
      const result = await client.proofreadSrt(request, signal);
      failures = 0;
      for (const corrected of result.cues) {
        const orig = origByIndex.get(corrected.index);
        if (!orig) continue;
        // Guard against runaway generations: proofreading should stay close in length to the OCR cue.
        if (corrected.text.length > orig.length * 3 + 40) continue;
        updated.set(corrected.index, corrected.text);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      failures += 1;
      if (failures >= PROOFREAD_MAX_FAILURES) break;
    }
  }
  if (!updated.size) return srt;
  const rebuilt = cues
    .map((cue) => `${cue.index}\n${cue.timing}\n${updated.get(cue.index) ?? cue.text}\n`)
    .join("\n");
  return sanitizeSrt(rebuilt) ?? srt;
}

/** ASS with a known language is already text. Everything else is read by the service. */
export const needsTrackAi = (item: SavedSubtitle): boolean => item.format === "pgs" || !(item.language ?? item.decision);

export type SubtitleOutcome =
  | { action: "upload"; srt: string; tags: SidecarTags }
  | { action: "drop"; reason: string }
  | { action: "review"; guesses: LanguageGuess[]; sampleLines: string[]; error?: string };

/** What to do with one saved track. Rejects with a MediaAiError when the service cannot answer. */
export async function convertSubtitle(
  item: SavedSubtitle,
  data: Buffer,
  client: Pick<MediaAiClient, "ocrPgs" | "detectTextLanguage"> & Partial<Pick<MediaAiClient, "proofreadSrt">>,
  signal?: AbortSignal,
  keepLanguages?: TrackLanguages,
): Promise<SubtitleOutcome> {
  const { decision, originalLanguage, durationSec } = item;
  const guess = item.guesses[0];
  let lang = decision === "original" ? normalizeLanguageCode(originalLanguage) ?? (guess?.prob >= LIKELY_GUESS ? guess.lang : undefined)
    : decision ?? normalizeLanguageCode(item.language);
  const tags = (detected?: { forced: boolean; sdh: boolean }): SidecarTags =>
    ({ ...(lang ? { lang } : {}), forced: Boolean(item.forced || detected?.forced), sdh: Boolean(item.sdh || detected?.sdh) });
  const foreign = (found: string): SubtitleOutcome => ({ action: "drop", reason: `the language is ${found}` });
  const length = durationSec ? { durationSec } : {};

  if (item.format === "ass") {
    const srt = sanitizeSrt(data.toString("utf8"));
    if (!srt) return { action: "drop", reason: "it has no text" };
    if (lang || decision) return { action: "upload", srt, tags: tags() };
    const lines = srtLines(srt);
    const first = Math.max(0, Math.floor((lines.length - TEXT_SAMPLE_LINES) / 2));
    const sample = lines.slice(first, first + TEXT_SAMPLE_LINES);
    const detected = await client.detectTextLanguage(sample, { totalCues: lines.length, ...length }, signal);
    if (!detected.confident || !detected.lang) return { action: "review", guesses: detected.topCandidates, sampleLines: reviewLines(sample) };
    if (!isWantedLanguage(detected.lang, originalLanguage, keepLanguages)) return foreign(detected.lang);
    lang = detected.lang;
    return { action: "upload", srt, tags: tags(detected) };
  }

  if (!lang && !decision) {
    // `cueCount` is the whole track's, whatever `maxCues` says.
    const { detected, lines, cueCount } = await client.ocrPgs({ sup: data, maxCues: SAMPLE_CUES, ...length }, signal);
    if (!cueCount) return { action: "drop", reason: "it has no pictures" };
    if (!detected.confident || !detected.lang) {
      return { action: "review", guesses: detected.topCandidates, sampleLines: reviewLines(lines.map((line) => line.replace(/\p{Cc}/gu, "").slice(0, 500))) };
    }
    if (!isWantedLanguage(detected.lang, originalLanguage, keepLanguages)) return foreign(detected.lang);
    lang = detected.lang;
  }
  const { srt: read, detected, cueCount } = await client.ocrPgs({ sup: data, ...(lang ? { langHint: lang } : {}), ...length }, signal);
  if (!cueCount) return { action: "drop", reason: "it has no pictures" };
  let srt = sanitizeSrt(read);
  // The pictures exist, so the user decides whether they can go.
  if (!srt) return { action: "review", guesses: item.guesses, sampleLines: [], error: "No text could be read from these subtitles." };
  if (typeof client.proofreadSrt === "function") {
    srt = await proofreadSrtWithLlm(srt, lang ?? detected.lang, { proofreadSrt: client.proofreadSrt.bind(client) }, signal);
  }
  return { action: "upload", srt, tags: tags(detected) };
}
