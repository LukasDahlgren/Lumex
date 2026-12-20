import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import { protectWindowsPrivatePath } from "./windows-private-paths";

const logNames = ["app", "app-rclone", "playback-errors", "drive-requests", "mac-profile", "windows-profile", "web-share-profile"] as const;

const windowsDirectoryProtection = new Map<string, boolean>();

export function getDiagnosticDirectory(): string {
  return path.join(getDataDir(), "diagnostics");
}

export function scrubDiagnosticText(text: string): string {
  return String(text).replace(/\/stream\/[A-Za-z0-9_-]+/g, "/stream/[REDACTED]");
}

/** Bounded, owner-only local logs inside Lumex data dir; logging failure must never interrupt playback. */
export function diagnosticLog(name: (typeof logNames)[number], text: string): void {
  try {
    const dir = getDiagnosticDirectory();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform === "win32") {
      if (!windowsDirectoryProtection.has(dir)) {
        windowsDirectoryProtection.set(dir, false);
        protectWindowsPrivatePath(dir, "directory");
        for (const log of logNames) {
          for (const suffix of [".log", ".log.previous"]) {
            const existing = path.join(dir, log + suffix);
            if (fs.lstatSync(existing, { throwIfNoEntry: false })) protectWindowsPrivatePath(existing, "file");
          }
        }
        windowsDirectoryProtection.set(dir, true);
      }
      if (!windowsDirectoryProtection.get(dir)) return;
    } else {
      try { fs.chmodSync(dir, 0o700); } catch { /* Best effort. */ }
    }
    const file = path.join(dir, `${name}.log`);
    if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) {
      fs.rmSync(`${file}.previous`, { force: true });
      fs.renameSync(file, `${file}.previous`);
    }
    const scrubbed = scrubDiagnosticText(text);
    // Preserve stderr chunk boundaries without inserting newlines into JSON records.
    fs.appendFileSync(
      file,
      name === "app-rclone" || scrubbed.endsWith("\n") ? scrubbed : `${scrubbed}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    if (process.platform !== "win32") {
      try { fs.chmodSync(file, 0o600); } catch { /* Best effort. */ }
    }
  } catch { /* Best effort. */ }
}
