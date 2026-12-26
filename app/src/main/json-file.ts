// Small JSON file helpers: atomic writes (temp file + rename) and tolerant reads.
import * as fs from "fs";
import * as path from "path";

export interface JsonWriteOptions {
  /** File mode on macOS; private files use 0o600. */
  mode?: number;
  /** Spaces per level; 0 writes a single line. Default 2. */
  indent?: number;
}

/** Writes through a temporary file, so a crash leaves the old file. Throws when the write fails. */
export function writeJsonAtomicOrThrow(filePath: string, data: unknown, { mode, indent = 2 }: JsonWriteOptions = {}): void {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, indent), { encoding: "utf-8", mode });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/** Best-effort write: a failure leaves the old file and is not reported. */
export function writeJsonAtomic(filePath: string, data: unknown, options?: JsonWriteOptions): void {
  try {
    writeJsonAtomicOrThrow(filePath, data, options);
  } catch {
    // The caller keeps its in-memory copy.
  }
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, { encoding: "utf-8" });
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
