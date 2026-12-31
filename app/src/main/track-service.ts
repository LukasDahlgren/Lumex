/** The saved track review, and language detection for movies that are being uploaded or cleaned. */
import { getTrackCapturesDir, getTrackReviewPath, getTrackSnippetsDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { isLabEnabled } from "./labs";
import { createMediaAiClient, type MediaAiClient } from "./media-ai-client";
import type { ValidatedRemuxStreams } from "./remux-input";
import { detectUnknownTracks, hasUnknownTracks, logDetection, unclearSubtitleRoles, type TrackDetection } from "./track-detect";
import { getTrackLanguages } from "./track-languages";
import { TrackReviewStore } from "./track-review";
import { probeTrackSource, type TrackSource } from "./track-source";

let store: TrackReviewStore | undefined;

export function getTrackReviews(): TrackReviewStore {
  return store ??= new TrackReviewStore(getTrackReviewPath(), getTrackSnippetsDir(), getTrackCapturesDir());
}

/** The service, when it is there and can read pictures; undefined otherwise. Rejects only when `signal` is aborted. */
export async function connectOcr(signal?: AbortSignal): Promise<Pick<MediaAiClient, "ocrPgs" | "detectTextLanguage"> | undefined> {
  if (!isLabEnabled("trackTools")) return undefined;
  try {
    const client = createMediaAiClient();
    return (await client.health(signal)).ocrReady ? client : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/** A transfer waits this long at most; whatever is still unknown then is kept. */
const TRANSFER_DETECT_MS = 120_000;

export interface TransferDetection { streams: ValidatedRemuxStreams; detection: TrackDetection }

/**
 * Checks a movie's unknown tracks before it is transferred. Undefined when there is nothing to check,
 * the service is offline, or anything goes wrong: the transfer then keeps every unknown track.
 * Rejects only when `signal` is aborted. `onStart` runs before clips are read.
 */
export async function detectBeforeTransfer(options: {
  source: TrackSource;
  ffmpegBin: string;
  ffprobeBin: string;
  originalLanguage?: string;
  signal: AbortSignal;
  onStart?: () => void | Promise<void>;
}): Promise<TransferDetection | undefined> {
  if (!isLabEnabled("trackTools")) return undefined;
  const { source, ffmpegBin, ffprobeBin, originalLanguage } = options;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(TRANSFER_DETECT_MS)]);
  try {
    const client = createMediaAiClient();
    // First, so an offline service costs no extra reads.
    await client.health(signal);
    const streams = await probeTrackSource(ffprobeBin, source, signal);
    const keepLanguages = getTrackLanguages();
    if (!hasUnknownTracks(streams) && !unclearSubtitleRoles(streams, originalLanguage, keepLanguages).length) return undefined;
    await options.onStart?.();
    const detection = await detectUnknownTracks({ client, ffmpegBin, source, streams, originalLanguage, keepLanguages, signal });
    logDetection(source.name, detection);
    return { streams, detection };
  } catch (error) {
    options.signal.throwIfAborted();
    diagnosticLog("app", `Track languages of ${source.name} were not checked, so unknown tracks are kept: ` +
      `${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
