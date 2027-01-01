// Optional size-limited log file, for hosts whose service manager does not rotate logs (launchd).
// The current file and one older one are kept. A failed write never stops the gateway.
import fs from "node:fs";

export function createLogFile(file, { maxBytes = 10 * 1024 * 1024 } = {}) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* first run */ }
  return (line) => {
    const data = `${line}\n`;
    try {
      if (size > 0 && size + Buffer.byteLength(data) > maxBytes) {
        fs.renameSync(file, `${file}.1`);
        size = 0;
      }
      fs.appendFileSync(file, data, { mode: 0o600 });
      size += Buffer.byteLength(data);
    } catch { /* logging is best effort */ }
  };
}
