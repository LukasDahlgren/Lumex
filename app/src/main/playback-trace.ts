import { diagnosticLog } from "./diagnostic-log";
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

export function isPlaybackTraceEnabled(): boolean {
  return TRUE_VALUES.has((process.env.GWATCH_TRACE_PLAYBACK || "").trim().toLowerCase())
    || process.argv.includes("--trace-playback");
}

/** Local diagnostics only: never makes a Drive request. */
export function tracePlayback(detail: string): void {
  if (!isPlaybackTraceEnabled()) return;
  const line = `[playback-trace] ${new Date().toISOString()} ${detail}`;
  diagnosticLog("app", line);
  console.info(line);
}
