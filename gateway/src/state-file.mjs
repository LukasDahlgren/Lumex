// Small JSON state files. Writes are atomic (temp file + rename). mode 0o600 has no effect on Windows:
// the state directory must carry an ACL limited to the gateway service identity (see README).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_STATE_BYTES = 1024 * 1024;

export function readJsonFile(file) {
  let raw;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return null;
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function writeJsonFileAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}
