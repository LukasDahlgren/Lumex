/** mpv's sub-pos: 100 keeps subtitles at the bottom, lower values raise them. Remembered per movie. */
export const SUBTITLE_POSITION_MIN = 20;
export const SUBTITLE_POSITION_MAX = 100;

export function isSubtitlePosition(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= SUBTITLE_POSITION_MIN && value <= SUBTITLE_POSITION_MAX;
}
