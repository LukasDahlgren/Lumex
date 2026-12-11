/**
 * Intro and credits markers: detection from container chapters, precedence of the viewer's own
 * markers, and when the player offers Skip Intro / Skip Credits.
 *
 * Detection only reads the chapter list the player already parsed when it opened the file, so it
 * costs no extra download. Heavier detectors (black frames, audio fingerprints) can later return
 * the same `SkipMarkers` shape and be passed to `resolveSkipMarkers` as another automatic source.
 */
import type { ResolvedPlaybackMarkers, SkipMarkers } from "../shared/types";

export type { SkipMarkers };

export interface ChapterEntry {
  title: string;
  /** Chapter start, in seconds. */
  time: number;
}

export type ChapterKind = "intro" | "recap" | "credits";

/** How a field of the resolved markers was found. */
export type MarkerSource = "manual" | "chapters";

export type ResolvedSkipMarkers = ResolvedPlaybackMarkers;

/** What the player should offer at the current position. */
export type SkipPromptKind = "intro" | "credits" | "up-next";

export interface SkipPrompt {
  kind: SkipPromptKind;
  /** Intro: where Skip Intro seeks to. */
  target?: number;
}

// An intro longer than this, or starting later than this, is more likely a mislabelled chapter.
const MAX_INTRO_SEC = 10 * 60;
const MAX_INTRO_START_SEC = 15 * 60;
const MAX_INTRO_START_FRACTION = 0.25;
// Credits must start near the end: in the last quarter, and within the last 20 minutes.
const CREDITS_TAIL_FRACTION = 0.75;
const CREDITS_TAIL_SEC = 20 * 60;
// Without a credits marker, an unobtrusive Up Next prompt appears this close to the end.
const UP_NEXT_FRACTION = 0.02;
const UP_NEXT_MIN_SEC = 30;
const UP_NEXT_MAX_SEC = 180;
// The prompt disappears this close to the target, so a seek that lands on it does not re-offer it.
const PROMPT_END_SLACK_SEC = 1;

/** Lowercase, without diacritics, with punctuation turned into spaces. */
function normalize(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim();
}

// Phrases are matched on normalized text as whole words. Opening phrases are checked before
// credits ones, so "Opening Credits" is an intro.
const INTRO_PHRASES = [
  "intro", "introduction", "opening", "opening credits", "opening titles", "opening theme", "opening song",
  "title sequence", "main titles", "main title", "theme song",
  // Swedish, Norwegian, Danish
  "inledning", "fortexter", "fortekster", "vinjett", "vignett",
  // German, French, Spanish, Italian, Dutch, Portuguese
  "vorspann", "einleitung", "generique de debut", "generique d ouverture", "ouverture",
  "apertura", "cabecera", "creditos iniciales", "sigla", "sigla iniziale", "titoli di testa", "begintitels",
  "abertura", "creditos de abertura",
  // Japanese, Korean
  "オープニング", "오프닝",
];
const RECAP_PHRASES = [
  "recap", "previously", "previously on", "last time", "story so far",
  "tidigare", "tidligere", "tidigare i", "rückblick", "ruckblick", "zuvor", "precedemment", "anteriormente",
  "nelle puntate precedenti", "eerder",
  "前回", "前回のあらすじ",
];
const CREDITS_PHRASES = [
  "credits", "end credits", "closing credits", "end titles", "closing titles", "ending", "ending credits",
  "ending theme", "ending song", "outro",
  // Swedish, Norwegian, Danish
  "eftertexter", "sluttekster", "rulletekster", "rulletekst", "eftertekster", "avslutning",
  // German, French, Spanish, Italian, Dutch, Portuguese
  "abspann", "generique de fin", "generique final", "creditos", "creditos finales", "titoli di coda",
  "aftiteling", "creditos finais",
  // Japanese, Korean
  "エンディング", "スタッフロール", "엔딩",
];

function compilePhrases(phrases: readonly string[]): RegExp[] {
  // A trailing number is allowed on short tags like OP1 / ED 2 / Intro 2.
  return phrases.map((phrase) => {
    const escaped = normalize(phrase).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^| )${escaped}(?: ?\\d{1,2})?(?: |$)`, "u");
  });
}
const INTRO_PATTERNS = compilePhrases(INTRO_PHRASES);
const RECAP_PATTERNS = compilePhrases(RECAP_PHRASES);
const CREDITS_PATTERNS = compilePhrases(CREDITS_PHRASES);
// Short anime-style tags only count as the whole title ("OP", "ED2"), so "Ed's story" is not credits.
const SHORT_INTRO = /^(?:op|ncop) ?\d{0,2}$/u;
const SHORT_CREDITS = /^(?:ed|nced) ?\d{0,2}$/u;
const OPENING_ONLY = new RegExp(`(?:^| )(?:opening|opening credits|generique de debut|creditos iniciales|titoli di testa|creditos de abertura)(?: |$)`, "u");

/** Classifies one chapter title, or returns null when it names neither an intro nor credits. */
export function classifyChapterTitle(title: unknown): ChapterKind | null {
  if (typeof title !== "string") return null;
  const text = normalize(title.slice(0, 200));
  if (!text) return null;
  if (SHORT_INTRO.test(text) || OPENING_ONLY.test(text)) return "intro";
  if (SHORT_CREDITS.test(text)) return "credits";
  if (CREDITS_PATTERNS.some((re) => re.test(text)) && !/(?:^| )(?:opening|begin|start)(?: |$)/.test(text)) return "credits";
  if (RECAP_PATTERNS.some((re) => re.test(text))) return "recap";
  if (INTRO_PATTERNS.some((re) => re.test(text))) return "intro";
  return null;
}

/** Keeps well-formed chapters, sorted by start time. */
export function sanitizeChapters(raw: unknown): ChapterEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ChapterEntry[] = [];
  for (const item of raw.slice(0, 512)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.time !== "number" || !Number.isFinite(rec.time) || rec.time < 0 || rec.time > 1e7) continue;
    out.push({ title: typeof rec.title === "string" ? rec.title.slice(0, 200) : "", time: rec.time });
  }
  return out.sort((a, b) => a.time - b.time);
}

function validDuration(durationSec: number | null | undefined): durationSec is number {
  return typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0;
}

/** Finds intro and credits markers from named chapters. Unnamed or generic chapters give nothing. */
export function detectChapterMarkers(chapters: readonly ChapterEntry[], durationSec: number | null | undefined): SkipMarkers {
  const list = sanitizeChapters(chapters);
  if (list.length < 2) return {};
  const duration = validDuration(durationSec) ? durationSec : null;
  const endOf = (index: number) => list[index + 1]?.time ?? duration ?? Number.NaN;
  const kinds = list.map((chapter) => classifyChapterTitle(chapter.title));
  const introStartLimit = duration ? Math.min(MAX_INTRO_START_SEC, duration * MAX_INTRO_START_FRACTION) : MAX_INTRO_START_SEC;
  const markers: SkipMarkers = {};

  // Intro: the first run of recap/intro chapters near the start. A "Credits" chapter that early is
  // the opening credits, so it counts as intro too.
  for (let i = 0; i < list.length; i++) {
    const early = list[i].time <= introStartLimit;
    if (!early) break;
    const kind = kinds[i] === "credits" && i <= 2 ? "intro" : kinds[i];
    if (kind !== "intro" && kind !== "recap") continue;
    let last = i;
    let sawIntro = kind === "intro";
    while (last + 1 < list.length) {
      const next = kinds[last + 1] === "credits" && last + 1 <= 2 ? "intro" : kinds[last + 1];
      if (next !== "intro" && next !== "recap") break;
      last++;
      sawIntro ||= next === "intro";
    }
    // A recap alone is skippable as intro too; streaming services offer "Skip Recap" the same way.
    const start = list[i].time;
    const end = endOf(last);
    if (Number.isFinite(end) && end > start && end - start <= MAX_INTRO_SEC && (sawIntro || kind === "recap")) {
      markers.introStart = start;
      markers.introEnd = end;
    }
    break;
  }

  if (duration) {
    const tailStart = Math.max(duration * CREDITS_TAIL_FRACTION, duration - CREDITS_TAIL_SEC);
    for (let i = 1; i < list.length; i++) {
      if (kinds[i] !== "credits") continue;
      const time = list[i].time;
      if (time < tailStart || time >= duration) continue;
      if (markers.introEnd !== undefined && time <= markers.introEnd) continue;
      markers.creditsStart = time;
      break;
    }
  }
  return markers;
}

function finiteMarker(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e7;
}

/** Drops anything that is not a sane marker; used for stored, synced, and IPC input. */
export function sanitizeSkipMarkers(raw: unknown): SkipMarkers | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: SkipMarkers = {};
  if (finiteMarker(rec.introStart)) out.introStart = Math.round(rec.introStart * 1000) / 1000;
  if (finiteMarker(rec.introEnd) && rec.introEnd > 0) out.introEnd = Math.round(rec.introEnd * 1000) / 1000;
  if (finiteMarker(rec.creditsStart) && rec.creditsStart > 0) out.creditsStart = Math.round(rec.creditsStart * 1000) / 1000;
  if (out.introStart !== undefined && (out.introEnd === undefined || out.introStart >= out.introEnd)) delete out.introStart;
  return Object.keys(out).length ? out : null;
}

/**
 * Manual markers override automatic ones field by field: a manual intro end keeps the automatic
 * intro start only when it lies before it, and a manual credits start replaces the detected one.
 */
export function resolveSkipMarkers(
  manual: SkipMarkers | null | undefined,
  auto: SkipMarkers | null | undefined,
  durationSec?: number | null,
): ResolvedSkipMarkers {
  const m = sanitizeSkipMarkers(manual) ?? {};
  const a = sanitizeSkipMarkers(auto) ?? {};
  const out: ResolvedSkipMarkers = {};
  if (m.introEnd !== undefined) {
    out.introEnd = m.introEnd;
    const start = m.introStart ?? (a.introStart !== undefined && a.introStart < m.introEnd ? a.introStart : 0);
    out.introStart = start < m.introEnd ? start : 0;
    out.introSource = "manual";
  } else if (a.introEnd !== undefined) {
    out.introStart = a.introStart ?? 0;
    out.introEnd = a.introEnd;
    out.introSource = "chapters";
  }
  const credits = m.creditsStart ?? a.creditsStart;
  if (credits !== undefined) {
    out.creditsStart = credits;
    out.creditsSource = m.creditsStart !== undefined ? "manual" : "chapters";
  }
  const duration = validDuration(durationSec) ? durationSec : null;
  if (duration !== null) {
    if (out.introEnd !== undefined && out.introEnd >= duration) {
      delete out.introStart; delete out.introEnd; delete out.introSource;
    }
    if (out.creditsStart !== undefined && out.creditsStart >= duration) {
      delete out.creditsStart; delete out.creditsSource;
    }
  }
  // Credits inside the intro would offer both buttons at once; the intro wins.
  if (out.creditsStart !== undefined && out.introEnd !== undefined && out.creditsStart <= out.introEnd) {
    delete out.creditsStart; delete out.creditsSource;
  }
  return out;
}

/** The Up Next window used when there is no credits marker: the last ~2% (30 s to 3 min). */
export function upNextWindowSec(durationSec: number): number {
  return Math.min(UP_NEXT_MAX_SEC, Math.max(UP_NEXT_MIN_SEC, durationSec * UP_NEXT_FRACTION));
}

/** What to offer at a position. Credits without a marker are never guessed; only Up Next is offered. */
export function skipPromptAt(positionSec: number, markers: ResolvedSkipMarkers, durationSec: number | null | undefined): SkipPrompt | null {
  if (!Number.isFinite(positionSec) || positionSec < 0) return null;
  const duration = validDuration(durationSec) ? durationSec : null;
  if (markers.introEnd !== undefined && positionSec >= (markers.introStart ?? 0) && positionSec < markers.introEnd - PROMPT_END_SLACK_SEC) {
    return { kind: "intro", target: markers.introEnd };
  }
  if (markers.creditsStart !== undefined) {
    if (positionSec >= markers.creditsStart && (duration === null || positionSec < duration - PROMPT_END_SLACK_SEC)) return { kind: "credits" };
    return null;
  }
  if (duration !== null && duration > 10 * 60 && positionSec >= duration - upNextWindowSec(duration) && positionSec < duration - PROMPT_END_SLACK_SEC) {
    return { kind: "up-next" };
  }
  return null;
}
