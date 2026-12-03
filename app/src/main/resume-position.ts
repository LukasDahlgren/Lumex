import type { MovieProgress } from "../shared/types";

export function getResumePosition(progress: MovieProgress | null): number {
  if (!progress || !Number.isFinite(progress.positionSec) || progress.positionSec <= 5) return 0;
  const { positionSec, durationSec } = progress;
  if (durationSec && positionSec / durationSec >= 0.95) return 0;
  return positionSec;
}
