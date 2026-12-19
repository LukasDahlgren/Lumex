import { diagnosticLog } from "./diagnostic-log";
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

let playRequestedAt: number | undefined;
let profileListener: ((detail: string, sincePlayMs: number | undefined) => void) | undefined;

/** Profiles use the same Play clock without turning on verbose path and request logging. */
export function setPlaybackProfileListener(listener?: typeof profileListener): void {
  profileListener = listener;
}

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
  const enabled = isPlaybackTraceEnabled();
  if (!enabled && !profileListener) return;
  const elapsed = playRequestedAt === undefined ? undefined : Math.round(performance.now() - playRequestedAt);
  profileListener?.(detail, elapsed);
  if (!enabled) return;
  const sincePlay = elapsed === undefined ? "" : ` [+${elapsed}ms]`;
  const line = `[playback-trace] ${new Date().toISOString()}${sincePlay} ${detail}`;
  diagnosticLog("app", line);
  console.info(line);
}
