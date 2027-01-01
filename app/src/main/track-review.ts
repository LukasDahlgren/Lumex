/**
 * What is known about the tracks of cloud movies: which ones need the user's ear or eye, which are
 * ready to trim, and which are already clean. Saved on this computer only. Entries belong to one exact
 * file (path, size and modification time), because track numbers mean nothing in another version.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SubtitleDecision, TrackDecision, TrackLanguages } from "../shared/types";
import { diagnosticLog } from "./diagnostic-log";
import { readJsonFile, writeJsonAtomic, writeJsonAtomicOrThrow } from "./json-file";
import type { LanguageGuess } from "./media-ai-client";
import { isPgs, MAX_CAPTURE_BYTES, type CaptureFile } from "./subtitle-capture";
import { wavFile, type UncertainTrack } from "./track-detect";
import {
  DEFAULT_KEEP_LANGUAGES, filterTracksForRemux, languageDisplayName, resolveOriginalLanguage, synthesizeAudioTitle,
  synthesizeSubtitleTitle, trackLanguage,
  type FilteredTracks, type PolicyStreams, type RemuxTrack, type TrackOverride, type TrackOverrides, type TrackPolicyOptions,
} from "./track-policy";
import { protectWindowsPrivatePath } from "./windows-private-paths";

/** A cloud file as the library lists it. */
export interface CloudFile { path: string; size: number; modTime: string }

export interface ReviewEntry {
  type: "audio" | "sub";
  ordinal: number;
  /** "original" asks about a tagged foreign track, because the movie's original language is unknown. */
  reason: "language" | "original";
  /** The track's own tag, for "original". */
  language?: string;
  codec?: string;
  guesses: LanguageGuess[];
  speechSeconds?: number;
  snippets?: Array<{ positionSec: number; filename: string }>;
  sampleLines?: string[];
  forced?: true;
  sdh?: true;
  decision?: TrackDecision;
}

type TrackLists = Pick<PolicyStreams, "audio" | "subtitles">;

export interface ReviewItem extends CloudFile {
  id: string;
  title: string;
  durationSec?: number;
  originalLanguage?: string;
  /** Languages that were recognised with confidence. */
  overrides: TrackOverrides;
  tracks: TrackLists;
  entries: ReviewEntry[];
  /** Subtitles that become text files next to the movie, such as "2 ASS → SRT (English, Swedish)". */
  convert?: string[];
}

/**
 * Styled subtitles saved while a movie was cleaned, or picture subtitles the user asked to convert, until they
 * are a text file next to it. They can be the only copy left (older versions also removed picture subtitles from
 * the movie), so the file goes only once it is uploaded, unwanted, or its movie is deleted.
 */
export interface SavedSubtitle {
  id: string;
  path: string;
  title: string;
  format: "pgs" | "ass";
  /** A `.sup` (PGS) or `.srt` (ASS) file in the clips folder. */
  filename: string;
  ordinal: number;
  language?: string;
  forced?: true;
  sdh?: true;
  durationSec?: number;
  originalLanguage?: string;
  /** "waiting" is Lumex's turn, "review" is the user's. */
  state: "waiting" | "review";
  guesses: LanguageGuess[];
  sampleLines?: string[];
  decision?: SubtitleDecision;
  /** Why it could not be converted. */
  error?: string;
}

/** A movie that can be trimmed without questions. */
export interface ReadyItem extends CloudFile {
  title: string;
  originalLanguage?: string;
  overrides: TrackOverrides;
  plan: TrackPlan;
  /** Some of its styled subtitles have no language, which the service has to find, so it waits while that is offline. */
  needsOcr?: true;
}

// ---------- plans ----------

export interface TrackPlan {
  keep: string[];
  drop: string[];
  /** Subtitles that become text files next to the movie. Missing in lists saved by older versions. */
  convert?: string[];
  /** An estimate from typical bitrates. */
  savedBytes: number;
  /** Nothing is removed; only names or language tags are corrected. */
  labelsOnly: boolean;
}

const LOSSLESS_KBPS: Record<string, number> = { truehd: 3500, mlp: 3500, flac: 2000, alac: 2000 };
const LOSSY_KBPS: Record<string, number> = { eac3: 768, ac3: 640, dts: 1509, aac: 384, opus: 384 };

function audioBytes(track: RemuxTrack, durationSec: number): number {
  const codec = track.codec?.toLowerCase() ?? "";
  const channels = typeof track.channels === "number" ? track.channels : 2;
  const kbps = codec.startsWith("pcm_") ? 768 * channels
    : codec === "dts" && /\bma\b/i.test(track.profile ?? "") ? 3500
    : LOSSLESS_KBPS[codec] ? LOSSLESS_KBPS[codec] * (channels > 2 ? 1 : 0.4)
    : (LOSSY_KBPS[codec] ?? 192) * (channels > 2 ? 1 : 0.35);
  return kbps * 125 * durationSec;
}

/** Whether the title is one Lumex writes, or missing. The format in it may be a source's that no longer shows. */
function hasCleanTitle(type: "audio" | "sub", track: RemuxTrack): boolean {
  if (!track.title) return true;
  if (type === "sub") return track.title === synthesizeSubtitleTitle({ ...track, title: undefined });
  const prefix = `${languageDisplayName(track.language ?? "")} · `;
  return track.title.startsWith(prefix) && /^[A-Za-z0-9.: -]{2,30}$/.test(track.title.slice(prefix.length));
}

const imageLabel = (track: RemuxTrack) => `${synthesizeSubtitleTitle(track)} · ${isPgs(track) ? "PGS" : "ASS"}`;

/** What happens to the wanted ASS subtitles, such as "2 ASS → SRT (English, Swedish)". PGS stays in the movie. */
export function convertedSubtitles({ assSubtitles = [] }: FilteredTracks<RemuxTrack, RemuxTrack>): string[] {
  return assSubtitles.length ? [`${assSubtitles.length} ASS → SRT (${assSubtitles.map(synthesizeSubtitleTitle).join(", ")})`] : [];
}

/**
 * Wanted ASS subtitles without a language that cleaning would take away for now: no text track matches them,
 * and the track AI service is not there to name them. ASS with a language needs no service.
 */
export function lostSubtitles(filtered: FilteredTracks<RemuxTrack, RemuxTrack>, ocrReady = false): string[] {
  if (ocrReady) return [];
  const key = (track: RemuxTrack) => `${trackLanguage(track)}|${track.forced ?? false}`;
  const text = new Set(filtered.subtitles.filter(trackLanguage).map(key));
  return (filtered.assSubtitles ?? []).filter((track) => !trackLanguage(track))
    .filter((track) => !text.has(key(track))).map(imageLabel);
}

/** What cleaning would change, or undefined when the file already follows the track policy. */
export function planTracks(streams: PolicyStreams & { duration?: number }, policy: TrackPolicyOptions):
  { plan?: TrackPlan; lost: string[]; filtered: FilteredTracks<RemuxTrack, RemuxTrack> } {
  const filtered = filterTracksForRemux(streams, policy);
  const labelled = Object.values({ ...policy.trackOverrides?.audio }).concat(Object.values({ ...policy.trackOverrides?.subtitles }))
    .some(({ lang }) => lang);
  const messy = filtered.audio.some((track) => !hasCleanTitle("audio", track)) || [...filtered.subtitles, ...filtered.pgsSubtitles ?? []].some((track) => !hasCleanTitle("sub", track));
  const lost = lostSubtitles(filtered);
  if (!filtered.dropped.length && !labelled && !messy) return { lost, filtered };
  const gone = (type: "audio" | "subtitle", tracks: readonly RemuxTrack[] = []) =>
    tracks.filter(({ ordinal }) => filtered.dropped.some((track) => track.type === type && track.ordinal === ordinal));
  const audio = gone("audio", streams.audio);
  const drop = [
    ...audio.map(synthesizeAudioTitle),
    ...gone("subtitle", streams.subtitles).map(synthesizeSubtitleTitle),
    ...gone("subtitle", [...streams.pgsSubtitles ?? [], ...streams.assSubtitles ?? []]).map(imageLabel),
  ];
  const convert = convertedSubtitles(filtered);
  return {
    lost, filtered,
    plan: {
      keep: [...filtered.audio.map(synthesizeAudioTitle), ...filtered.subtitles.map(synthesizeSubtitleTitle),
        ...(filtered.pgsSubtitles ?? []).map(imageLabel)],
      drop,
      ...(convert.length ? { convert } : {}),
      savedBytes: Math.round(audio.reduce((sum, track) => sum + audioBytes(track, streams.duration ?? 0), 0) +
        gone("subtitle", streams.pgsSubtitles).length * 30e6),
      labelsOnly: !drop.length && !convert.length,
    },
  };
}

/** Questions about tagged foreign audio, when nobody knows which track is the original. */
export function originalQuestions(filtered: FilteredTracks<RemuxTrack, RemuxTrack>,
  keepLanguages: TrackLanguages = DEFAULT_KEEP_LANGUAGES): ReviewEntry[] {
  // With one language there is nothing to choose between.
  if (!filtered.unknownOriginalKept || new Set(filtered.audio.map(trackLanguage)).size < 2) return [];
  return filtered.audio.flatMap((track) => {
    const language = trackLanguage(track);
    return language && !keepLanguages.audio.includes(language)
      ? [{ type: "audio" as const, ordinal: track.ordinal, reason: "original" as const, language, guesses: [], ...(track.codec ? { codec: track.codec } : {}) }]
      : [];
  });
}

// ---------- decisions ----------

const CONFIDENT_GUESS = 0.5;

/** The track policy for a fully decided movie, or why it cannot be cleaned yet. */
export function reviewPolicy(item: Pick<ReviewItem, "entries" | "overrides" | "originalLanguage" | "tracks">, keepLanguages?: TrackLanguages):
  { policy: TrackPolicyOptions; error?: undefined } | { policy?: undefined; error: string } {
  if (item.entries.some(({ decision }) => !decision)) return { error: "Decide every track first." };
  const audio: Record<number, TrackOverride> = { ...item.overrides.audio };
  const subtitles: Record<number, TrackOverride> = { ...item.overrides.subtitles };
  let originalLanguage = item.originalLanguage ?? resolveOriginalLanguage(item.tracks.audio);
  if (!originalLanguage) {
    // The user names the original: use its tag, or a guess that is more likely than not.
    const named = new Set(item.entries.filter(({ type, decision }) => type === "audio" && decision === "original")
      .flatMap(({ language, guesses }) => language ?? (guesses[0]?.prob >= CONFIDENT_GUESS ? guesses[0].lang : [])));
    if (named.size === 1) originalLanguage = [...named][0];
  }
  for (const entry of item.entries) {
    const target = entry.type === "audio" ? audio : subtitles;
    const lang = entry.decision === "original" ? entry.language ?? originalLanguage : entry.decision;
    target[entry.ordinal] = entry.decision === "delete" ? { drop: true } : {
      drop: false, ...(lang ? { lang } : {}),
      ...(entry.forced ? { forced: true } : {}), ...(entry.sdh ? { sdh: true } : {}),
    };
  }
  const policy: TrackPolicyOptions = { ...(originalLanguage ? { originalLanguage } : {}), ...(keepLanguages ? { keepLanguages } : {}), trackOverrides: { audio, subtitles } };
  // The policy would bring deleted tracks back rather than leave a silent movie.
  const deletesAudio = item.entries.some(({ type, decision }) => type === "audio" && decision === "delete");
  if (deletesAudio && filterTracksForRemux(item.tracks, policy).audioFallbackKept) return { error: "Keep at least one audio track." };
  return { policy };
}

// ---------- store ----------

interface Saved {
  version: 1;
  review: ReviewItem[];
  ready: ReadyItem[];
  /** Files that follow the policy, and files the user does not want to be asked about. */
  clean: string[];
  dismissed: string[];
  subtitles: SavedSubtitle[];
}

const DECISIONS: readonly TrackDecision[] = ["original", "en", "sv", "da", "delete"];
const SNIPPET_NAME = /^[0-9a-f-]{36}\.wav$/;
const SUBTITLE_NAME = /^[0-9a-f-]{36}\.(?:sup|srt)$/;
/** Saved subtitles wait here for the service or the user, so they get a limit and never fill the disk. */
const MAX_SAVED_SUBTITLE_BYTES = 4 * 1024 ** 3;
const SPARE_DISK_BYTES = 2 * 1024 ** 3;
const fileKey = (file: CloudFile) => `${file.path}|${file.size}|${file.modTime}`;
const sameFile = (a: CloudFile, b: CloudFile) => fileKey(a) === fileKey(b);

/** Track numbers in the file a remux writes from these tracks. */
const renumber = (tracks: readonly RemuxTrack[]): RemuxTrack[] => tracks.map((track, ordinal) => ({ ...track, ordinal }));

const isFile = (value: unknown): value is CloudFile => {
  const file = value as CloudFile | null;
  return typeof file?.path === "string" && Number.isSafeInteger(file.size) && typeof file.modTime === "string";
};
const isReview = (value: unknown): value is ReviewItem => {
  const item = value as ReviewItem;
  return isFile(value) && typeof item.id === "string" && typeof item.title === "string" && typeof item.overrides === "object" &&
    Array.isArray(item.tracks?.audio) && Array.isArray(item.tracks.subtitles) && Array.isArray(item.entries) &&
    item.entries.every((entry) => (entry.type === "audio" || entry.type === "sub") && Number.isSafeInteger(entry.ordinal) &&
      Array.isArray(entry.guesses) && (entry.snippets ?? []).every(({ filename }) => SNIPPET_NAME.test(filename)));
};
const isSavedSubtitle = (value: unknown): value is SavedSubtitle => {
  const item = value as SavedSubtitle | null;
  return typeof item?.id === "string" && typeof item.path === "string" && typeof item.title === "string" &&
    (item.format === "pgs" || item.format === "ass") && typeof item.filename === "string" && SUBTITLE_NAME.test(item.filename) &&
    Number.isSafeInteger(item.ordinal) && (item.state === "waiting" || item.state === "review") && Array.isArray(item.guesses);
};
const isReady = (value: unknown): value is ReadyItem => {
  const item = value as ReadyItem;
  return isFile(value) && typeof item.title === "string" && typeof item.overrides === "object" &&
    Array.isArray(item.plan?.keep) && Array.isArray(item.plan.drop);
};

/** Plans from versions that turned PGS into text. Those movies are checked again. */
const convertsPgs = ({ convert }: { convert?: string[] }) => Boolean(convert?.some((line) => line.includes("PGS")));

function readSaved(file: string): Saved {
  const saved = readJsonFile<Partial<Saved>>(file);
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  return {
    version: 1,
    review: Array.isArray(saved?.review) ? saved.review.filter(isReview).map((item) => convertsPgs(item) ? { ...item, convert: undefined } : item) : [],
    ready: Array.isArray(saved?.ready) ? saved.ready.filter((item) => isReady(item) && !convertsPgs(item.plan)) : [],
    clean: strings(saved?.clean),
    dismissed: strings(saved?.dismissed),
    subtitles: Array.isArray(saved?.subtitles) ? saved.subtitles.filter(isSavedSubtitle) : [],
  };
}

/** What the app saved about one file, for the job worker. The store itself would remove files the app still uses. */
export function lookupSavedTracks(savedFile: string, file: CloudFile): { hasReview: boolean; known?: ReviewItem | ReadyItem; dismissed: boolean } {
  const saved = readSaved(savedFile);
  const review = saved.review.find((item) => sameFile(item, file));
  return {
    hasReview: Boolean(review),
    known: review ?? saved.ready.find((item) => sameFile(item, file)),
    dismissed: saved.dismissed.includes(fileKey(file)),
  };
}

/** Creates a private subtitle file. It belongs to the caller until it is handed over. */
export function openSubtitleFile(dir: string, extension: "sup" | "srt"): CaptureFile {
  const filename = `${randomUUID()}.${extension}`;
  const target = path.join(dir, filename);
  let fd: number | undefined = fs.openSync(target, "wx", 0o600);
  return {
    filename,
    write(data) {
      if (fd === undefined) throw new Error("The subtitle file is closed.");
      for (let at = 0; at < data.length;) at += fs.writeSync(fd, data, at);
    },
    close() {
      if (fd === undefined) return;
      const open = fd;
      fd = undefined;
      fs.closeSync(open);
    },
    remove() { fs.rmSync(target, { force: true }); },
  };
}

/** The size of a regular file, not of a link; undefined when there is none. */
function fileSize(target: string): number | undefined {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.size : undefined;
}

/** How much one movie may save in `dir` now. A file on its way from the worker to the app counts once. */
function captureBudget(dir: string, subtitles: readonly SavedSubtitle[], snippetsDir: string, capturesDir?: string): number {
  const names = new Set(subtitles.map(({ filename }) => filename));
  if (capturesDir && fs.existsSync(capturesDir)) {
    for (const name of fs.readdirSync(capturesDir)) if (SUBTITLE_NAME.test(name)) names.add(name);
  }
  let used = 0;
  for (const name of names) {
    used += fileSize(path.join(snippetsDir, name)) ?? (capturesDir ? fileSize(path.join(capturesDir, name)) : undefined) ?? 0;
  }
  const { bavail, bsize } = fs.statfsSync(dir);
  return Math.max(0, Math.min(MAX_CAPTURE_BYTES, MAX_SAVED_SUBTITLE_BYTES - used, bavail * bsize - SPARE_DISK_BYTES));
}

/** captureBudget for the job worker, which must not open the store. */
export function workerCaptureBudget(savedFile: string, snippetsDir: string, capturesDir: string): number {
  try {
    return captureBudget(capturesDir, readSaved(savedFile).subtitles, snippetsDir, capturesDir);
  } catch {
    return 0;
  }
}

export class TrackReviewStore {
  private readonly data: Saved;
  private folderReady = false;

  /** `capturesDir` is where the job worker leaves subtitles. Only files that belong to a saved entry are taken from it. */
  constructor(private readonly file: string, private readonly snippetsDir: string, private readonly capturesDir?: string) {
    this.data = readSaved(file);
    this.adoptMissing();
    this.sweepSnippets();
  }

  get review(): readonly ReviewItem[] { return this.data.review; }
  get ready(): readonly ReadyItem[] { return this.data.ready; }
  get subtitles(): readonly SavedSubtitle[] { return this.data.subtitles; }

  reviewFor(file: CloudFile): ReviewItem | undefined {
    return this.data.review.find((item) => sameFile(item, file));
  }

  isDismissed(file: CloudFile): boolean { return this.data.dismissed.includes(fileKey(file)); }
  isClean(file: CloudFile): boolean { return this.data.clean.includes(fileKey(file)); }

  /** Replaces whatever was known about this path. */
  addReview(item: Omit<ReviewItem, "id" | "entries">, uncertain: readonly UncertainTrack[], questions: readonly ReviewEntry[] = []): ReviewItem {
    this.forget(item.path);
    const entries: ReviewEntry[] = uncertain.map(({ clips, sampleLines, type, ordinal, guesses, speechSeconds, forced, sdh }) => {
      const codec = item.tracks[type === "audio" ? "audio" : "subtitles"].find((track) => track.ordinal === ordinal)?.codec;
      return {
        type, ordinal, reason: "language", guesses,
        ...(codec ? { codec } : {}), ...(speechSeconds !== undefined ? { speechSeconds } : {}),
        ...(clips ? { snippets: this.saveClips(clips) } : {}), ...(sampleLines ? { sampleLines } : {}),
        ...(forced ? { forced } : {}), ...(sdh ? { sdh } : {}),
      };
    });
    const added = { ...item, id: randomUUID(), entries: [...entries, ...questions] };
    this.data.review.push(added);
    this.save();
    return added;
  }

  addReady(item: ReadyItem): void {
    this.forget(item.path);
    this.data.ready.push(item);
    this.save();
  }

  markClean(file: CloudFile): void {
    this.forget(file.path);
    this.data.clean.push(fileKey(file));
    this.save();
  }

  /**
   * The user chose other languages to keep. Plans made for the old ones no longer hold, and with a language
   * removed, a clean movie can have tracks to trim. Answers and dismissed movies stay.
   */
  languagesChanged(removed: boolean): void {
    this.data.ready = [];
    if (removed) this.data.clean = [];
    this.save();
  }

  decide(id: string, type: ReviewEntry["type"], ordinal: number, decision: TrackDecision | null): boolean {
    const entry = this.data.review.find((item) => item.id === id)?.entries.find((track) => track.type === type && track.ordinal === ordinal);
    if (!entry || (decision !== null && !DECISIONS.includes(decision))) return false;
    if (decision) entry.decision = decision;
    else delete entry.decision;
    this.save();
    return true;
  }

  /** Stops asking about this version of the file. Its tracks stay as they are. */
  dismiss(id: string): boolean {
    const item = this.data.review.find((entry) => entry.id === id);
    if (!item) return false;
    this.forget(item.path);
    this.data.dismissed.push(fileKey(item));
    this.save();
    return true;
  }

  /** Clips are only needed while deciding. The decisions stay until the clean has succeeded. */
  dropSnippets(id: string): void {
    const item = this.data.review.find((entry) => entry.id === id);
    if (!item) return;
    for (const entry of item.entries) {
      this.removeSnippets(entry);
      delete entry.snippets;
    }
    this.save();
  }

  /** A clip's audio. Only names this store wrote are ever opened. */
  snippet(id: string, type: ReviewEntry["type"], ordinal: number, index: number): Buffer | undefined {
    const name = this.data.review.find((item) => item.id === id)?.entries
      .find((entry) => entry.type === type && entry.ordinal === ordinal)?.snippets?.[index]?.filename;
    try {
      return name && SNIPPET_NAME.test(name) ? fs.readFileSync(path.join(this.snippetsDir, name)) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A cleaned file took this one's place, holding `kept` in that order. Open questions move to the new
   * track numbers; everything else known about the old file is dropped.
   */
  replaced(before: CloudFile, after: CloudFile, kept: TrackLists, answered = false): void {
    const item = answered ? undefined : this.reviewFor(before);
    const dismissed = this.isDismissed(before);
    const entries = item?.entries.flatMap((entry) => {
      const ordinal = kept[entry.type === "audio" ? "audio" : "subtitles"].findIndex((track) => track.ordinal === entry.ordinal);
      return ordinal < 0 ? [] : [{ entry, moved: { ...entry, ordinal } }];
    }) ?? [];
    if (item) {
      this.data.review = this.data.review.filter((other) => other !== item);
      for (const entry of item.entries) if (!entries.some((found) => found.entry === entry)) this.removeSnippets(entry);
    }
    this.moveSubtitles(before.path, after.path);
    this.forget(before.path);
    this.forget(after.path);
    if (item && entries.length) {
      this.data.review.push({
        ...item, ...after, overrides: {}, entries: entries.map(({ moved }) => moved),
        tracks: { audio: renumber(kept.audio), subtitles: renumber(kept.subtitles) }, convert: undefined,
      });
    }
    if (dismissed) this.data.dismissed.push(fileKey(after));
    this.save();
  }

  /**
   * Remembers a file Lumex has just written from `kept`. `uncertain` and `answered` use the source's
   * track numbers; a track the user has answered for is not asked about again. Returns how many tracks the user is asked about.
   */
  recordWritten(file: CloudFile, about: Pick<ReviewItem, "title" | "durationSec" | "originalLanguage">,
    kept: FilteredTracks<RemuxTrack, RemuxTrack>, uncertain: readonly UncertainTrack[] = [], answered: TrackOverrides = {},
    keepLanguages?: TrackLanguages): number {
    const settled = (type: "audio" | "subtitles", ordinal: number) => Boolean(answered[type]?.[kept[type][ordinal].ordinal]);
    const written = { audio: renumber(kept.audio), subtitles: renumber(kept.subtitles) };
    const open = uncertain.flatMap((track) => {
      const ordinal = kept[track.type === "audio" ? "audio" : "subtitles"].findIndex((entry) => entry.ordinal === track.ordinal);
      return ordinal < 0 ? [] : [{ ...track, ordinal }];
    });
    const questions = originalQuestions({ ...kept, ...written }, keepLanguages).filter(({ ordinal }) => !settled("audio", ordinal));
    if (open.length || questions.length) this.addReview({ ...file, ...about, overrides: {}, tracks: written }, open, questions);
    // An unknown track nobody could check is left for the next scan.
    else if ((["audio", "subtitles"] as const).every((type) => written[type].every((track) => trackLanguage(track) || settled(type, track.ordinal)))) this.markClean(file);
    else this.removed(file.path);
    return open.length + questions.length;
  }

  renamed(from: string, to: string): void {
    let changed = this.moveSubtitles(from, to);
    for (const item of [...this.data.review, ...this.data.ready]) {
      if (item.path === from) { item.path = to; changed = true; }
    }
    for (const list of [this.data.clean, this.data.dismissed]) {
      list.forEach((key, i) => {
        if (key.startsWith(`${from}|`)) { list[i] = to + key.slice(from.length); changed = true; }
      });
    }
    if (changed) this.save();
  }

  removed(relPath: string): void {
    if (this.forget(relPath)) this.save();
  }

  // ---------- saved subtitles ----------

  /** A new private file for captured subtitles. It belongs to the caller until addSubtitles takes it over. */
  createSubtitleFile(extension: "sup" | "srt"): CaptureFile {
    this.ensureFolder();
    return openSubtitleFile(this.snippetsDir, extension);
  }

  /** How much one movie may save now. */
  subtitleBudget(): number {
    try {
      this.ensureFolder();
      return captureBudget(this.snippetsDir, this.data.subtitles, this.snippetsDir, this.capturesDir);
    } catch {
      return 0;
    }
  }

  /** Returns their IDs. */
  addSubtitles(items: ReadonlyArray<Omit<SavedSubtitle, "id" | "state" | "guesses">>): string[] {
    if (!items.length) return [];
    const added = items.map((item): SavedSubtitle => ({ ...item, id: randomUUID(), state: "waiting", guesses: [] }));
    this.data.subtitles.push(...added);
    this.save();
    return added.map(({ id }) => id);
  }

  /**
   * Takes over subtitles that the job worker captured. The list is saved before the files move, so a crash
   * leaves each file where it is looked for. Safe to repeat. Throws when the list cannot be saved.
   */
  adoptSubtitles(items: ReadonlyArray<Omit<SavedSubtitle, "id" | "state" | "guesses">>): void {
    const added = items.map((item): SavedSubtitle => ({ ...item, id: randomUUID(), state: "waiting", guesses: [] })).filter((item) =>
      // Without a file, an earlier run has already converted or removed it.
      isSavedSubtitle(item) && !this.data.subtitles.some(({ filename }) => filename === item.filename) && this.locate(item.filename));
    this.data.subtitles.push(...added);
    if (items.length) writeJsonAtomicOrThrow(this.file, this.data, { mode: 0o600 });
    for (const { filename } of items) this.adopt(filename);
  }

  /** The worker's movie was not replaced after all, or its capture was not finished. */
  releaseSubtitles(filenames: readonly string[]): void {
    this.dropSubtitles((item) => filenames.includes(item.filename));
    this.removeSubtitleFiles(filenames);
  }

  /** Nothing when it was removed meanwhile. */
  updateSubtitle(id: string, change: Partial<Pick<SavedSubtitle, "state" | "guesses" | "sampleLines" | "decision" | "error">>): boolean {
    const item = this.data.subtitles.find((entry) => entry.id === id);
    if (!item) return false;
    Object.assign(item, change);
    this.save();
    return true;
  }

  /** The saved bytes. Throws when the file is gone. */
  readSubtitle(id: string): Buffer {
    const item = this.data.subtitles.find((entry) => entry.id === id);
    if (!item) throw new Error("These subtitles were removed.");
    return fs.readFileSync(this.locate(item.filename) ?? path.join(this.snippetsDir, item.filename));
  }

  removeSubtitle(id: string): boolean {
    return this.dropSubtitles((item) => item.id === id);
  }

  /** The movie itself was deleted. */
  movieDeleted(relPath: string): void {
    this.removed(relPath);
    this.dropSubtitles((item) => item.path === relPath);
  }

  removeSubtitleFiles(filenames: readonly string[]): void {
    for (const name of filenames) {
      if (!SUBTITLE_NAME.test(name)) continue;
      for (const dir of [this.snippetsDir, this.capturesDir]) {
        try { if (dir) fs.rmSync(path.join(dir, name), { force: true }); } catch { /* Swept on the next launch, except in the worker's folder. */ }
      }
    }
  }

  /** Also finds a capture that could not be moved yet. */
  private locate(filename: string): string | undefined {
    if (!SUBTITLE_NAME.test(filename)) return undefined;
    return [this.snippetsDir, this.capturesDir].flatMap((dir) => dir ? path.join(dir, filename) : [])
      .find((target) => fileSize(target) !== undefined);
  }

  /** Moves a capture that is in the saved list to the private folder. A failure leaves it where it can still be read. */
  private adopt(filename: string): boolean {
    if (!this.capturesDir || !SUBTITLE_NAME.test(filename)) return false;
    const source = path.join(this.capturesDir, filename);
    const target = path.join(this.snippetsDir, filename);
    try {
      if (fileSize(source) === undefined || fs.lstatSync(target, { throwIfNoEntry: false })) return false;
      this.ensureFolder();
      // A moved file keeps its permissions instead of taking the new folder's.
      if (process.platform === "win32") protectWindowsPrivatePath(source, "file");
      fs.renameSync(source, target);
      return true;
    } catch (error) {
      diagnosticLog("app", `Could not move captured subtitles: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Finishes a move that a crash stopped, and finds subtitles that older versions left in the worker's folder. */
  private adoptMissing(): void {
    let retry = false;
    for (const item of this.data.subtitles) {
      if (!this.adopt(item.filename) || item.state !== "review" || !item.error?.startsWith("ENOENT")) continue;
      // Older versions gave up only because they looked in the wrong folder.
      item.state = "waiting";
      item.guesses = [];
      delete item.error;
      retry = true;
    }
    if (retry) this.save();
  }

  private dropSubtitles(matches: (item: SavedSubtitle) => boolean): boolean {
    const gone = this.data.subtitles.filter(matches);
    if (!gone.length) return false;
    this.data.subtitles = this.data.subtitles.filter((item) => !gone.includes(item));
    this.removeSubtitleFiles(gone.map(({ filename }) => filename));
    this.save();
    return true;
  }

  private moveSubtitles(from: string, to: string): boolean {
    const moved = this.data.subtitles.filter((item) => item.path === from && from !== to);
    for (const item of moved) item.path = to;
    return moved.length > 0;
  }

  /** Drops entries whose file is gone or changed. An empty library says nothing, so it drops nothing. */
  prune(files: readonly CloudFile[]): void {
    if (!files.length) return;
    const known = new Set(files.map(fileKey));
    for (const item of [...this.data.review, ...this.data.ready]) if (!known.has(fileKey(item))) this.forget(item.path);
    this.data.clean = this.data.clean.filter((key) => known.has(key));
    this.data.dismissed = this.data.dismissed.filter((key) => known.has(key));
    // Subtitles belong to the movie, whichever version of its file is there. Cleaning can change its extension.
    const stem = (relPath: string) => relPath.slice(0, relPath.length - path.posix.extname(relPath).length);
    const movies = new Set(files.map((file) => stem(file.path)));
    this.dropSubtitles((item) => !movies.has(stem(item.path)));
    this.save();
  }

  private forget(relPath: string): boolean {
    const before = JSON.stringify(this.data);
    for (const item of this.data.review) if (item.path === relPath) item.entries.forEach((entry) => this.removeSnippets(entry));
    this.data.review = this.data.review.filter((item) => item.path !== relPath);
    this.data.ready = this.data.ready.filter((item) => item.path !== relPath);
    this.data.clean = this.data.clean.filter((key) => !key.startsWith(`${relPath}|`));
    this.data.dismissed = this.data.dismissed.filter((key) => !key.startsWith(`${relPath}|`));
    return JSON.stringify(this.data) !== before;
  }

  private ensureFolder(): void {
    fs.mkdirSync(this.snippetsDir, { recursive: true, mode: 0o700 });
    if (!this.folderReady && process.platform === "win32") protectWindowsPrivatePath(this.snippetsDir, "directory");
    this.folderReady = true;
  }

  private saveClips(clips: NonNullable<UncertainTrack["clips"]>): NonNullable<ReviewEntry["snippets"]> {
    try {
      this.ensureFolder();
      return clips.map(({ positionSec, pcm }) => {
        const filename = `${randomUUID()}.wav`;
        fs.writeFileSync(path.join(this.snippetsDir, filename), wavFile(pcm), { mode: 0o600, flag: "wx" });
        return { positionSec, filename };
      });
    } catch (error) {
      // The track can still be decided from its guesses.
      diagnosticLog("app", `Could not save audio clips for review: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private removeSnippets(entry: ReviewEntry): void {
    for (const { filename } of entry.snippets ?? []) {
      try { fs.rmSync(path.join(this.snippetsDir, filename), { force: true }); } catch { /* Swept on the next launch. */ }
    }
  }

  /** Removes clips and subtitles left by a crash. */
  private sweepSnippets(): void {
    const used = new Set(this.data.review.flatMap((item) => item.entries.flatMap((entry) => entry.snippets ?? [])).map(({ filename }) => filename));
    for (const { filename } of this.data.subtitles) used.add(filename);
    let names: string[] = [];
    try { names = fs.readdirSync(this.snippetsDir); } catch { return; }
    for (const name of names) {
      if (!(SNIPPET_NAME.test(name) || SUBTITLE_NAME.test(name)) || used.has(name)) continue;
      try { fs.rmSync(path.join(this.snippetsDir, name), { force: true }); } catch { /* Tried again on the next launch. */ }
    }
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data, { mode: 0o600 });
  }
}
