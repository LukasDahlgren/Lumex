import type { Readable } from "node:stream";

// Video packets only, before audio and MPEG-TS overhead. Reuse the sandbox's stderr pipe.
export function addTvEncodeStats(args: string[]): void {
  // Output options go immediately before the final MPEG-TS pipe URL.
  args.splice(-1, 0,
    "-stats_enc_post:v:0", "pipe:2", "-stats_enc_post_fmt:v:0", "lumex-video:{dt}:{size}",
  );
}

export interface TvEncodeSample {
  mediaSec: number;
  videoMbps: number;
  speed: number;
  outputPausedPct: number;
}

/** Speed includes downstream waits. A paused stdout is evidence of backpressure, not encoder load. */
export function watchTvEncodeStats(
  stderr: Readable, stdout: Readable, report: (sample: TvEncodeSample) => void,
  now = () => performance.now(),
): void {
  let partial = "";
  let start: number | undefined;
  let wallStart = 0;
  let bytes = 0;
  let pausedAt: number | undefined;
  let pausedMs = 0;
  stdout.on("pause", () => { pausedAt ??= now(); });
  stdout.on("resume", () => {
    if (pausedAt !== undefined) pausedMs += now() - pausedAt;
    pausedAt = undefined;
  });
  stderr.on("data", (chunk: Buffer) => {
    const lines = (partial + chunk.toString("utf8")).split("\n");
    const tail = lines.pop()!;
    partial = tail.length <= 80 ? tail : "-";
    for (const line of lines) {
      const match = /^lumex-video:(-?\d{1,7}(?:\.\d{1,9})?):(\d{1,9})\r?$/.exec(line);
      if (!match) continue;
      const dts = Number(match[1]);
      // Count [start, dts), leaving the boundary packet for the next window.
      if (start === undefined || dts < start || dts - start >= 5) {
        const at = now();
        if (start !== undefined && dts > start && at > wallStart) {
          const mediaSec = dts - start;
          const elapsed = at - wallStart;
          const paused = pausedMs + (pausedAt === undefined ? 0 : at - pausedAt);
          report({
            mediaSec, videoMbps: bytes * 8 / mediaSec / 1e6,
            speed: mediaSec * 1000 / elapsed, outputPausedPct: 100 * paused / elapsed,
          });
        }
        start = dts;
        wallStart = at;
        bytes = pausedMs = 0;
        if (pausedAt !== undefined) pausedAt = at;
      }
      bytes += Number(match[2]);
    }
  });
}
