/**
 * Filter graph that draws image subtitle `subtitleOrdinal` (PGS/VobSub/DVB, decoded by FFmpeg's
 * sub2video) over video stream `videoOrdinal`, fitted inside the video frame and centered: a
 * 1080p PGS canvas on a 4K movie is scaled 2x, a 16:9 canvas on a cropped scope movie shrinks to
 * fit. `after` (e.g. fps or scaling) runs on the result. Output label: `[lumexv]`.
 */
export function subtitleBurnInFilterGraph(o: {
  videoOrdinal?: number;
  subtitleOrdinal: number;
  width: number;
  height: number;
  after?: string;
}): string {
  const video = o.videoOrdinal ?? 0;
  for (const n of [video, o.subtitleOrdinal]) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 127) throw new Error("Invalid stream");
  }
  if (!(Number.isSafeInteger(o.width) && Number.isSafeInteger(o.height) && o.width > 0 && o.height > 0)) {
    throw new Error("Unknown video size");
  }
  return `[0:s:${o.subtitleOrdinal}]scale=w=${o.width}:h=${o.height}:force_original_aspect_ratio=decrease[lumexsub];` +
    `[0:v:${video}][lumexsub]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=pass${o.after ? `,${o.after}` : ""}[lumexv]`;
}
