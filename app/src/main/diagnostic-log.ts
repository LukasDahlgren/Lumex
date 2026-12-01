import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const diagnosticDirectory = path.join(os.tmpdir(), "gwatch-diagnostics");
/** Bounded local logs; logging failure must never interrupt playback. */
export function diagnosticLog(name: "app" | "app-rclone" | "playback-errors", text: string): void {
  try {
    fs.mkdirSync(diagnosticDirectory, { recursive: true });
    const file = path.join(diagnosticDirectory, `${name}.log`);
    if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) {
      fs.rmSync(`${file}.previous`, { force: true });
      fs.renameSync(file, `${file}.previous`);
    }
    // Preserve stderr chunk boundaries without inserting newlines into JSON records.
    fs.appendFileSync(file, name === "app-rclone" || text.endsWith("\n") ? text : `${text}\n`, "utf8");
  } catch { /* Best effort. */ }
}
