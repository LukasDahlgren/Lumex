import type { Readable } from "node:stream";
import type { TransferJob } from "../shared/types";

export type ConversionListener = (progress: NonNullable<TransferJob["conversion"]>) => void;
export const DOWNLOAD_PROGRESS_ARGS = ["-nostats", "-stats_period", "1", "-progress", "pipe:2"];

/**
 * Measure the final muxer's progress through the film. This includes time waiting for the
 * source and keeps advancing after network read-ahead has filled the input buffer.
 * Only accept numeric timestamps. Never store or forward worker diagnostics or metadata.
 */
export function watchDownloadProgress(stderr: Readable, duration: number, report: ConversionListener, now = Date.now): void {
  let partial = "";
  let last = 0;
  const samples: Array<{ at: number; seconds: number }> = [];
  stderr.on("data", (chunk: Buffer) => {
    const lines = (partial + chunk.toString("utf8")).split("\n");
    const tail = lines.pop()!;
    partial = tail.length <= 32 ? tail : "-";
    for (const line of lines) {
      const match = /^out_time_us=(\d{1,14})\r?$/.exec(line);
      if (!match) continue;
      const seconds = Number(match[1]) / 1e6;
      if (seconds <= last || seconds > duration + 2) continue;
      last = seconds;
      const at = now();
      // Keep about a minute of samples, with a hard bound even for a noisy worker.
      while (samples.length && (samples.length >= 64 || at - samples[0].at > 60_000)) samples.shift();
      samples.push({ at, seconds });
      const first = samples[0];
      const elapsed = (at - first.at) / 1000;
      const remaining = duration - seconds;
      const eta = elapsed >= 5 && remaining > 0
        ? Math.ceil(remaining * elapsed / (seconds - first.seconds)) : null;
      report({ fraction: Math.min(1, seconds / duration), eta, updatedAt: at });
    }
  });
}
