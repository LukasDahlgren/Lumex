import { diagnosticLog } from "./diagnostic-log";
import { isLabEnabled } from "./labs";
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

export function isDriveTraceEnabled(): boolean {
  if (!isLabEnabled("diagnostics")) return false;
  const envVal = (process.env.LUMEX_TRACE_DRIVE || "").trim().toLowerCase();
  return TRUE_VALUES.has(envVal) || process.argv.includes("--trace-drive");
}

export function traceDrive(event: string, detail = ""): void {
  if (!isDriveTraceEnabled()) return;
  const ts = new Date().toISOString();
  const suffix = detail ? ` ${detail}` : "";
  const line = `[drive-trace] ${ts} ${event}${suffix}`;
  diagnosticLog("app", line);
  console.log(line);
}
