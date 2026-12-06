import type { MovieProgress } from "../shared/types";

// Keep these rules in sync with resumePoint()/resumeStart() in src/renderer/app.js,
// which drive the library's "Resume m:ss" labels and DLNA share start.

/** A saved position at or below this is "barely started": play from the beginning. */
export const MIN_RESUME_SEC = 5;
/** Resuming starts this far before the saved point so the viewer regains context. */
export const RESUME_REWIND_SEC = 10;
/** The final stretch treated as credits scales with duration, within these bounds. */
const CREDITS_FRACTION = 0.06;
const MIN_CREDITS_SEC = 5;
const MAX_CREDITS_SEC = 8 * 60;

const validDuration = (durationSec: number | null | undefined): durationSec is number =>
  typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0;

/**
 * True once playback reached the credits: the last 6% of the file, at least 5 s and at
 * most 8 min. That is ~90 s of a 25-minute episode, ~7 min of a 2-hour film and 8 min
 * of anything longer. An unknown duration never counts as finished.
 */
export function isPlaybackFinished(positionSec: number, durationSec: number | null | undefined): boolean {
  if (!validDuration(durationSec) || !Number.isFinite(positionSec)) return false;
  const credits = Math.min(MAX_CREDITS_SEC, Math.max(MIN_CREDITS_SEC, durationSec * CREDITS_FRACTION));
  return durationSec - positionSec <= credits;
}

/** Where the viewer stopped, or 0 when there is nothing worth resuming. */
export function getResumePoint(progress: MovieProgress | null | undefined): number {
  if (!progress || !Number.isFinite(progress.positionSec) || progress.positionSec <= MIN_RESUME_SEC) return 0;
  if (isPlaybackFinished(progress.positionSec, progress.durationSec)) return 0;
  return progress.positionSec;
}

/** Where resumed playback should start: slightly before the saved point, never below 0. */
export function getResumeStart(progress: MovieProgress | null | undefined): number {
  const point = getResumePoint(progress);
  return point > 0 ? Math.max(0, point - RESUME_REWIND_SEC) : 0;
}

export interface ResumeAnchor {
  /** The position to record for the play event: the saved point for a rewound resume. */
  startPosition: number;
  /** Maps a reported player position to the position to persist. */
  persist: (positionSec: number, ended?: boolean) => number;
}

/**
 * Keeps the rewind from compounding. A resumed player starts before the saved point, so
 * closing it within the rewind window would otherwise save an earlier point each time.
 * Until playback reaches `resumePoint`, positions inside [start, resumePoint) persist as
 * `resumePoint`. Seeking past it or back before the start ends the anchoring for good.
 * Without an anchor, `persist` is the identity and `startPosition` is the start.
 */
export function createResumeAnchor(startSec: number, resumePoint: number): ResumeAnchor {
  // Only a start inside the rewind window just before the saved point is a rewound resume;
  // a custom start somewhere else (e.g. "Start from beginning") persists positions as is.
  let anchored = resumePoint > 0 && startSec < resumePoint && resumePoint - startSec <= RESUME_REWIND_SEC + 0.5;
  // A player can report 0 or an earlier keyframe before its start seek settles, so a
  // position before the start only counts as a seek once playback reached the window.
  let settled = false;
  const startPosition = anchored ? resumePoint : startSec;
  const persist = (positionSec: number, ended = false): number => {
    if (!anchored || ended) return positionSec;
    if (positionSec >= resumePoint || (settled && positionSec < startSec - 2)) {
      anchored = false;
      return positionSec;
    }
    // mpv may land a little before the requested start; allow a small tolerance.
    if (positionSec >= startSec - 2) settled = true;
    return resumePoint;
  };
  return { startPosition, persist };
}
