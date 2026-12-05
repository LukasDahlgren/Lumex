import { diagnosticLog } from "./diagnostic-log";
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

let playRequestedAt: number | undefined;

export function isPlaybackTraceEnabled(): boolean {
  return TRUE_VALUES.has((process.env.LUMEX_TRACE_PLAYBACK || "").trim().toLowerCase())
    || process.argv.includes("--trace-playback");
}

/** Starts the shared clock so every later trace line shows its offset from Play. */
export function markPlaybackRequested(): void {
  playRequestedAt = performance.now();
}

/** Local diagnostics only: never makes a Drive request. */
export function tracePlayback(detail: string): void {
  if (!isPlaybackTraceEnabled()) return;
  const sincePlay = playRequestedAt === undefined ? "" : ` [+${Math.round(performance.now() - playRequestedAt)}ms]`;
  const line = `[playback-trace] ${new Date().toISOString()}${sincePlay} ${detail}`;
  diagnosticLog("app", line);
  console.info(line);
}
