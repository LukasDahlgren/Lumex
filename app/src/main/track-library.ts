/**
 * Checks the tracks of cloud movies already in the library, and cleans the ones the user approves.
 * Scanning only reads: every change goes through the normal clean job and its safe replacement.
 */
import type { TrackDecision, TrackLanguages, TrackReadyMovie, TrackReviewEntry, TrackReviewMovie, TrackReviewState, TrackScanSummary, TrackSubtitleReview } from "../shared/types";
import { findFfmpeg, getResolvedBins } from "./config";
import { cleaningPaths, convertSavedSubtitles, enqueueCleanMovieJob, subtitleProgress, type CleanRequest } from "./jobs";
import { findOriginalLanguage, resolveDisplay } from "./media";
import { createMediaAiClient, MediaAiError, type MediaAiClient } from "./media-ai-client";
import { hasActivePlayers } from "./player";
import type { ValidatedRemuxStreams } from "./remux-input";
import { sharingActivity } from "./sharing-activity";
import { getLibrarySnapshot, isLumexTempPath, isVideoItem } from "./store";
import { detectUnknownTracks, hasUnknownTracks, logDetection, unclearSubtitleRoles, type TrackDetection } from "./track-detect";
import { audioFormatLabel, languageDisplayName, synthesizeAudioTitle, synthesizeSubtitleTitle } from "./track-policy";
import { convertedSubtitles, lostSubtitles, originalQuestions, planTracks, reviewPolicy, type CloudFile, type ReviewItem, type SavedSubtitle, type TrackReviewStore } from "./track-review";
import { getTrackLanguages } from "./track-languages";
import { getTrackReviews } from "./track-service";
import { cloudTrackSource, probeTrackSource } from "./track-source";

type Client = Pick<MediaAiClient, "health" | "detectAudioLanguage" | "detectTextLanguage">;

/** Everything outside this module, so tests can run a scan without a cloud, FFmpeg or the service. */
export interface TrackLibraryDeps {
  reviews(): TrackReviewStore;
  files(): CloudFile[];
  title(relPath: string): string;
  originalLanguage(relPath: string): Promise<string | undefined>;
  /** The languages to keep besides the original; the policy's defaults when left out. */
  keepLanguages?(): TrackLanguages;
  probe(file: CloudFile, signal: AbortSignal): Promise<ValidatedRemuxStreams>;
  client(): Client;
  detect(client: Client, file: CloudFile, streams: ValidatedRemuxStreams, originalLanguage: string | undefined, signal: AbortSignal,
    keepLanguages?: TrackLanguages): Promise<TrackDetection>;
  /** Someone is watching, so the scan waits. */
  isWatching(): boolean;
  cleaning(): Set<string>;
  clean(request: CleanRequest): void;
  /** Starts on the saved subtitles that wait, if it is not already running. */
  convertSubtitles?(): void;
  subtitleProgress?(): TrackReviewState["subtitles"]["running"];
  pollMs?: number;
}

const MAX_LISTED = 50;
const emptySummary = (): TrackScanSummary =>
  ({ checked: 0, clean: 0, ready: 0, review: 0, held: [], waiting: 0, failed: [], cancelled: false });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class TrackLibrary {
  private scanState: TrackReviewState["scan"] = { running: false, done: 0, total: 0 };
  private abort: AbortController | undefined;
  private ocrReady = false;

  constructor(private readonly deps: TrackLibraryDeps) {}

  /** Starts a scan of one movie, or of every cloud movie. Resolves when it has finished. */
  async scan(relPath?: string): Promise<void> {
    if (this.scanState.running) throw new Error("A track scan is already running.");
    const { deps } = this;
    const all = deps.files();
    const files = relPath === undefined ? all : all.filter((file) => file.path === relPath);
    if (!files.length) throw new Error(relPath === undefined ? "There are no cloud movies to scan." : "This movie is not in cloud storage.");
    const reviews = deps.reviews();
    reviews.prune(all);
    const { signal } = this.abort = new AbortController();
    const summary = emptySummary();
    this.scanState = { running: true, done: 0, total: files.length };
    try {
      let online: Promise<Client | undefined> | undefined;
      const client = () => online ??= this.connect(signal);
      for (const file of files) {
        await this.waitForPlayback(signal);
        const title = deps.title(file.path);
        this.scanState.current = title;
        try {
          await this.scanMovie(file, title, client, summary, relPath !== undefined, signal);
        } catch (error) {
          signal.throwIfAborted();
          // The service went away: ask again for the next movie instead of failing them all.
          if (error instanceof MediaAiError) { online = undefined; summary.waiting++; }
          else if (summary.failed.length < MAX_LISTED) summary.failed.push({ title, error: message(error).slice(0, 300) });
        }
        summary.checked++;
        this.scanState.done++;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      summary.cancelled = true;
    } finally {
      this.scanState = { running: false, done: this.scanState.done, total: files.length, summary };
      this.abort = undefined;
    }
  }

  cancel(): void { this.abort?.abort(); }

  private async connect(signal: AbortSignal): Promise<Client | undefined> {
    this.ocrReady = false;
    try {
      const client = this.deps.client();
      this.ocrReady = (await client.health(signal)).ocrReady === true;
      return client;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }

  private async waitForPlayback(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    while (this.deps.isWatching()) {
      this.scanState.current = undefined;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, this.deps.pollMs ?? 5000);
        signal.addEventListener("abort", done, { once: true });
      });
      signal.throwIfAborted();
    }
  }

  private async scanMovie(file: CloudFile, title: string, client: () => Promise<Client | undefined>,
    summary: TrackScanSummary, again: boolean, signal: AbortSignal): Promise<void> {
    const { deps } = this;
    const reviews = deps.reviews();
    // A running clean records the movie itself when it finishes.
    if (deps.cleaning().has(file.path)) return;
    // Open questions keep the answers already given.
    if (reviews.reviewFor(file)) { summary.review++; return; }
    if (!again) {
      if (reviews.isClean(file) || reviews.isDismissed(file)) { summary.clean++; return; }
      if (reviews.ready.some((item) => item.path === file.path && item.size === file.size && item.modTime === file.modTime)) { summary.ready++; return; }
    }
    const [originalLanguage, streams] = await Promise.all([deps.originalLanguage(file.path), deps.probe(file, signal)]);
    signal.throwIfAborted();
    // One choice for the whole movie: changing it stops the scan.
    const keepLanguages = deps.keepLanguages?.();
    const unknown = hasUnknownTracks(streams);
    let detection: TrackDetection | undefined;
    if (unknown || unclearSubtitleRoles(streams, originalLanguage, keepLanguages).length) {
      const service = await client();
      if (service) {
        detection = await deps.detect(service, file, streams, originalLanguage, signal, keepLanguages);
        // Without this, an outage would cost every remaining movie its clips before failing.
        if (detection.failed.length) await service.health(signal);
      } else if (unknown) { summary.waiting++; return; }
    }
    signal.throwIfAborted();
    // A clean that started meanwhile replaces this file.
    if (deps.cleaning().has(file.path)) return;
    const overrides = detection?.overrides ?? { audio: {}, subtitles: {} };
    const { plan, lost: unreadable, filtered } = planTracks(streams, { originalLanguage, keepLanguages, trackOverrides: overrides });
    // Only a movie that would be offered for trimming is worth asking the service about.
    const lost = plan && unreadable.length && !(await client() && this.ocrReady) ? lostSubtitles(filtered) : [];
    signal.throwIfAborted();
    const uncertain = detection?.uncertain ?? [];
    const questions = originalQuestions(filtered, keepLanguages);
    const convert = convertedSubtitles(filtered);
    if (uncertain.length || questions.length) {
      reviews.addReview({
        ...file, title, originalLanguage, overrides, durationSec: streams.duration,
        tracks: { audio: streams.audio, subtitles: streams.subtitles }, ...(convert.length ? { convert } : {}),
      }, uncertain, questions);
      summary.review++;
    } else if (detection?.failed.length) {
      throw new Error(detection.failed[0].error);
    } else if (!plan) {
      reviews.markClean(file);
      summary.clean++;
    } else if (lost.length) {
      reviews.removed(file.path);
      if (summary.held.length < MAX_LISTED) summary.held.push({ title, subtitles: lost });
    } else {
      reviews.addReady({ ...file, title, originalLanguage, overrides, plan, ...(unreadable.length ? { needsOcr: true as const } : {}) });
      summary.ready++;
    }
  }

  state(): TrackReviewState {
    const reviews = this.deps.reviews();
    const cleaning = this.deps.cleaning();
    return {
      scan: { ...this.scanState },
      review: reviews.review.map((item) => reviewView(item, cleaning.has(item.path))),
      ready: reviews.ready.map(({ path, title, plan }): TrackReadyMovie => ({
        path, title, keep: plan.keep, drop: plan.drop, convert: plan.convert ?? [], savedBytes: plan.savedBytes, labelsOnly: plan.labelsOnly, cleaning: cleaning.has(path),
      })),
      subtitles: {
        review: reviews.subtitles.filter(({ state }) => state === "review").map(subtitleView),
        waiting: reviews.subtitles.filter(({ state }) => state === "waiting").length,
        running: this.deps.subtitleProgress?.(),
      },
    };
  }

  /** Drops results that were worked out for other languages. */
  languagesChanged(before: TrackLanguages, after: TrackLanguages): void {
    const removed = (["audio", "subtitles"] as const).some((type) => before[type].some((code) => !after[type].includes(code)));
    this.cancel();
    this.deps.reviews().languagesChanged(removed);
  }

  convertSubtitles(): void { this.deps.convertSubtitles?.(); }

  /** An answer about saved subtitles needs no new clean: the text file is made and uploaded on its own. */
  decideSubtitle(id: string, decision: TrackDecision): void {
    const reviews = this.deps.reviews();
    if (!reviews.subtitles.some((item) => item.id === id && item.state === "review")) throw new Error("These subtitles are no longer in review.");
    if (decision === "delete") { reviews.removeSubtitle(id); return; }
    reviews.updateSubtitle(id, { decision, state: "waiting", error: undefined });
    this.convertSubtitles();
  }

  /** Cleans a movie with the user's decisions. They stay saved until the clean has succeeded. */
  apply(id: string): void {
    const reviews = this.deps.reviews();
    const item = reviews.review.find((entry) => entry.id === id);
    if (!item) throw new Error("This review no longer exists.");
    const { policy, error } = reviewPolicy(item, this.deps.keepLanguages?.());
    if (error !== undefined) throw new Error(error);
    this.deps.clean({ file: fileOf(item), tracks: policy });
    reviews.dropSnippets(id);
  }

  cleanReady(relPath?: string): number {
    const cleaning = this.deps.cleaning();
    const items = this.deps.reviews().ready.filter((item) => (relPath === undefined || item.path === relPath) && !cleaning.has(item.path));
    if (!items.length) throw new Error(relPath === undefined ? "No movies are ready to trim." : "This movie is no longer ready to trim. Scan it again.");
    const keepLanguages = this.deps.keepLanguages?.();
    let queued = 0;
    let failure: unknown;
    for (const item of items) {
      try {
        this.deps.clean({ file: fileOf(item), tracks: { originalLanguage: item.originalLanguage, ...(keepLanguages ? { keepLanguages } : {}), trackOverrides: item.overrides }, ...(item.needsOcr ? { needsOcr: true } : {}) });
        queued++;
      } catch (error) {
        failure ??= error;
      }
    }
    if (!queued) throw failure;
    return queued;
  }
}

const fileOf = ({ path, size, modTime }: CloudFile): CloudFile => ({ path, size, modTime });
const percent = (positionSec: number, durationSec?: number) => durationSec ? ` (${Math.round(positionSec / durationSec * 100)}%)` : "";

function subtitleView({ id, title, ordinal, format, forced, sdh, guesses, sampleLines, error }: SavedSubtitle): TrackSubtitleReview {
  const roles = [forced && "Forced", sdh && "SDH"].filter(Boolean).join(", ");
  return {
    id, title, label: `Subtitle #${ordinal + 1}${roles ? ` · ${roles}` : ""}`, badge: format === "pgs" ? "PGS OCR" : "ASS",
    guesses: guesses.slice(0, 3).map(({ lang, prob }) => ({ name: languageDisplayName(lang), prob })),
    ...(sampleLines?.length ? { sampleLines } : {}), ...(error ? { error } : {}),
  };
}

function reviewView(item: ReviewItem, cleaning: boolean): TrackReviewMovie {
  const asked = (type: "audio" | "sub", ordinal: number) => item.entries.some((entry) => entry.type === type && entry.ordinal === ordinal);
  const named = (tracks: ReviewItem["tracks"]["audio"], type: "audio" | "sub") => tracks
    .filter(({ ordinal }) => !asked(type, ordinal))
    .map((track) => ({ ...track, language: item.overrides[type === "audio" ? "audio" : "subtitles"]?.[track.ordinal]?.lang ?? track.language }));
  return {
    id: item.id, path: item.path, title: item.title, cleaning, convert: item.convert ?? [],
    ...(item.originalLanguage ? { originalLanguage: languageDisplayName(item.originalLanguage) } : {}),
    otherTracks: [
      ...named(item.tracks.audio, "audio").map((track) => `Audio: ${synthesizeAudioTitle(track)}`),
      ...named(item.tracks.subtitles, "sub").map((track) => `Subtitles: ${synthesizeSubtitleTitle(track)}`),
    ],
    entries: item.entries.map((entry): TrackReviewEntry => {
      const track = item.tracks[entry.type === "audio" ? "audio" : "subtitles"].find(({ ordinal }) => ordinal === entry.ordinal);
      const format = entry.type === "audio" ? track && audioFormatLabel(track) : [entry.forced && "Forced", entry.sdh && "SDH"].filter(Boolean).join(", ");
      return {
        type: entry.type, ordinal: entry.ordinal, reason: entry.reason,
        label: `${entry.type === "audio" ? "Audio" : "Subtitle"} #${entry.ordinal + 1}${format ? ` · ${format}` : ""}`,
        ...(entry.language ? { language: languageDisplayName(entry.language) } : {}),
        guesses: entry.guesses.slice(0, 3).map(({ lang, prob }) => ({ name: languageDisplayName(lang), prob })),
        ...(entry.speechSeconds !== undefined ? { speechSeconds: entry.speechSeconds } : {}),
        clips: (entry.snippets ?? []).map(({ positionSec }, index) => `Clip ${index + 1}${percent(positionSec, item.durationSec)}`),
        ...(entry.sampleLines ? { sampleLines: entry.sampleLines } : {}),
        ...(entry.decision ? { decision: entry.decision } : {}),
      };
    }),
  };
}

let library: TrackLibrary | undefined;

export function getTrackLibrary(): TrackLibrary {
  return library ??= new TrackLibrary({
    reviews: getTrackReviews,
    files: () => getLibrarySnapshot().files
      .filter(({ Path }) => isVideoItem(Path) && !isLumexTempPath(Path))
      .map(({ Path, Size, ModTime }) => ({ path: Path, size: Size, modTime: ModTime })),
    title: (relPath) => resolveDisplay(relPath, relPath.slice(relPath.lastIndexOf("/") + 1)).title,
    originalLanguage: findOriginalLanguage,
    keepLanguages: getTrackLanguages,
    probe: (file, signal) => {
      const { ffprobe } = getResolvedBins();
      if (!ffprobe) throw new Error("Install FFmpeg and ffprobe to scan movies.");
      return probeTrackSource(ffprobe, cloudTrackSource(file.path, file.size), signal);
    },
    client: createMediaAiClient,
    detect: async (client, file, streams, originalLanguage, signal, keepLanguages) => {
      const ffmpegBin = findFfmpeg();
      if (!ffmpegBin) throw new Error("Install FFmpeg and ffprobe to scan movies.");
      const detection = await detectUnknownTracks({ client, ffmpegBin, source: cloudTrackSource(file.path, file.size), streams, originalLanguage, keepLanguages, signal });
      logDetection(file.path, detection);
      return detection;
    },
    isWatching: () => hasActivePlayers() || sharingActivity.hasActiveStreams(),
    cleaning: cleaningPaths,
    clean: (request) => { enqueueCleanMovieJob(request.file.path, false, undefined, request); },
    convertSubtitles: convertSavedSubtitles,
    subtitleProgress,
  });
}
