// Detects rclone transfers started outside Lumex (user CLI runs) so the Transfers
// page can show and stop them. Lumex's own rclone processes are excluded by PID.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TransferJob } from "../shared/types";
import { REMOTE } from "./config";
import { fetchRcStats } from "./rclone";
import { isLumexTempPath } from "./store";
import { system32, windowsPowerShell } from "./windows-tools";

const execFileAsync = promisify(execFile);

const TRANSFER_SUBCMDS = new Set(["copyurl", "rcat", "copy", "copyto", "move", "sync"]);
const RCLONE_BOOL_FLAGS = new Set([
  "-a",
  "--auto-filename",
  "-P",
  "--progress",
  "-v",
  "-vv",
  "-q",
  "--rc",
  "--rc-no-auth",
  "--read-only",
  "--no-clobber",
  "--no-traverse",
  "--dry-run",
  "-n",
  "--create-empty-src-dirs",
  "--fast-list",
  "--ignore-existing",
  "--update",
  "-u",
  "--checksum",
  "-c",
  "--size-only",
  "--delete-empty-src-dirs",
]);

export interface ExternalRawJob extends TransferJob {
  rcAddr?: string | null;
}

const extProcCache = new Map<number, { cmdline: string; startedAt: number | null }>();
let extScanTs = 0;
let extScanJobs: Record<string, ExternalRawJob> = {};
let extScanInflight: Promise<Record<string, TransferJob>> | null = null;

function _shortUrlLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = (u.hostname || "").replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);
    let tail = "";
    if (segs.length > 0) {
      const last = decodeURIComponent(segs[segs.length - 1]);
      tail = segs.length > 1 ? `/â€¦/${last}` : `/${last}`;
    }
    return `${host}${tail}` || rawUrl.slice(0, 60);
  } catch {
    return rawUrl.slice(0, 60);
  }
}

function formatElapsed(startedAt?: number | null): string {
  if (!startedAt) return "";
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - startedAt));
  const h = Math.floor(sec / 3600);
  const rem = sec % 3600;
  const m = Math.floor(rem / 60);
  const s = rem % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function splitCmdline(cmdline: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escapeNext = false;

  for (let i = 0; i < cmdline.length; i += 1) {
    const ch = cmdline[i];
    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }
    if (ch === "\\" && process.platform !== "win32" && quote !== "'") {
      escapeNext = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function isLumexInternalTransferArg(arg: string): boolean {
  const normalized = arg.replace(/\\/g, "/");
  const colonIdx = normalized.indexOf(":");
  const relPath = (colonIdx >= 0 ? normalized.slice(colonIdx + 1) : normalized).replace(/^\/+/, "");
  return isLumexTempPath(relPath);
}

export function parseRcloneTransfer(
  pid: number,
  cmdline: string,
  startedAt: number | null,
): ExternalRawJob | null {
  if (!cmdline) return null;
  const tokens = splitCmdline(cmdline);
  if (tokens.length < 2) return null;

  let subcmd: string | null = null;
  let subIdx = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith("-")) continue;
    const low = tok.toLowerCase();
    if (TRANSFER_SUBCMDS.has(low)) {
      subcmd = low;
      subIdx = i;
    }
    break;
  }
  if (!subcmd || subIdx < 0) return null;

  const pos: string[] = [];
  let rcAddr: string | null = null;
  let i = subIdx + 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "--rc-addr" && i + 1 < tokens.length) {
      const cand = tokens[i + 1].trim();
      if (cand.startsWith("127.0.0.1:") || cand.startsWith("localhost:")) {
        rcAddr = cand;
      }
      i += 2;
      continue;
    }
    if (tok.startsWith("--rc-addr=")) {
      const cand = tok.slice("--rc-addr=".length).trim();
      if (cand.startsWith("127.0.0.1:") || cand.startsWith("localhost:")) {
        rcAddr = cand;
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      if (tok.includes("=") || RCLONE_BOOL_FLAGS.has(tok)) {
        i += 1;
      } else {
        i += 2;
      }
      continue;
    }
    pos.push(tok);
    i += 1;
  }

  if (pos.some(isLumexInternalTransferArg)) return null;

  let label = `rclone ${subcmd}`;
  let destLabel = "";
  if (subcmd === "copyurl") {
    const srcUrl = pos[0] || "";
    const dest = pos[1] || "";
    destLabel = dest || REMOTE;
    const colonIdx = dest.indexOf(":");
    const afterColon = colonIdx >= 0 ? dest.slice(colonIdx + 1).replace(/^\/+|\/+$/g, "") : "";
    if (afterColon && !dest.endsWith("/") && !dest.endsWith("\\")) {
      const parts = afterColon.split("/");
      label = parts[parts.length - 1] || label;
    } else if (srcUrl) {
      label = _shortUrlLabel(srcUrl);
    }
  } else {
    const src = pos[0] || "";
    const dest = (subcmd === "rcat" ? pos[0] : pos[1]) || "";
    destLabel = dest;
    const normalizedSrc = src.replace(/[/\\]+$/, "").replace(/\\/g, "/");
    let srcName = normalizedSrc ? normalizedSrc.split("/").pop() || "" : "";
    const colonIdx = srcName.indexOf(":");
    if (colonIdx >= 0) {
      srcName = srcName.slice(colonIdx + 1) || srcName;
    }
    label = srcName || src || label;
  }

  const elapsed = formatElapsed(startedAt);
  const parts = [`rclone ${subcmd}${destLabel ? ` → ${destLabel}` : ""}`, `PID ${pid}`];
  if (elapsed) {
    parts.push(`${elapsed} elapsed`);
  }

  return {
    id: `ext-${pid}`,
    external: true,
    pid,
    kind: subcmd,
    dest: destLabel,
    rcAddr,
    filename: label,
    url: "",
    status: "running",
    startedAt: startedAt ?? undefined,
    log: parts.join(" · "),
  };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

async function scanWindowsRclone(ownPids: Set<number>): Promise<Record<string, ExternalRawJob>> {
  const { stdout } = await execFileAsync(
    system32("tasklist.exe"),
    ["/FI", "IMAGENAME eq rclone.exe", "/NH", "/FO", "CSV"],
    { timeout: 5000, windowsHide: true },
  );

  const livePids = new Set<number>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = parseCsvLine(trimmed);
    if (row.length >= 2 && /^\d+$/.test(row[1].trim())) {
      const pid = Number(row[1].trim());
      if (!ownPids.has(pid)) {
        livePids.add(pid);
      }
    }
  }

  for (const cachedPid of Array.from(extProcCache.keys())) {
    if (!livePids.has(cachedPid)) {
      extProcCache.delete(cachedPid);
    }
  }

  const missing = Array.from(livePids).filter((pid) => !extProcCache.has(pid));
  if (missing.length > 0) {
    const psCmd =
      "@(Get-CimInstance Win32_Process -Filter \"Name='rclone.exe'\" " +
      "| Select-Object ProcessId, CommandLine, CreationDate) | ConvertTo-Json -Compress";
    try {
      const psRes = await execFileAsync(
        windowsPowerShell(),
        ["-NoProfile", "-NonInteractive", "-Command", psCmd],
        { timeout: 8000, windowsHide: true },
      );
      const raw = psRes.stdout.trim();
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const pid = Number(rec.ProcessId || 0);
          if (!livePids.has(pid)) continue;
          const cmdline = String(rec.CommandLine || "");
          let startedAt: number | null = null;
          const cdate = String(rec.CreationDate || "");
          const dateMatch = /\/Date\((\d+)\)\//.exec(cdate);
          if (dateMatch && dateMatch[1]) {
            startedAt = Number(dateMatch[1]) / 1000;
          }
          extProcCache.set(pid, { cmdline, startedAt });
        }
      }
    } catch {
      // Ignore PowerShell query failures
    }
  }

  const results: Record<string, ExternalRawJob> = {};
  const sortedPids = Array.from(livePids).sort((a, b) => a - b);
  for (const pid of sortedPids) {
    const info = extProcCache.get(pid);
    if (!info) continue;
    const job = parseRcloneTransfer(pid, info.cmdline, info.startedAt);
    if (job) {
      results[job.id] = job;
    }
  }
  return results;
}

function parsePsEtime(etime: string): number | null {
  // Format: [[dd-]hh:]mm:ss
  const clean = etime.trim();
  if (!clean) return null;
  let days = 0;
  let rest = clean;
  if (rest.includes("-")) {
    const [dStr, after] = rest.split("-", 2);
    days = Number(dStr);
    if (!Number.isFinite(days)) return null;
    rest = after;
  }
  const parts = rest.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) {
    return days * 86400 + parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
}

async function scanPosixRclone(ownPids: Set<number>): Promise<Record<string, ExternalRawJob>> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,etime=,args="], { timeout: 5000 });
  const results: Record<string, ExternalRawJob> = {};
  const nowSec = Date.now() / 1000;

  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (ownPids.has(pid)) continue;
    const etimeSec = parsePsEtime(match[2]);
    const cmdline = match[3];
    const firstArg = cmdline.split(/\s+/, 1)[0] || "";
    if (!firstArg.includes("rclone")) continue;

    const startedAt = etimeSec !== null ? nowSec - etimeSec : null;
    const job = parseRcloneTransfer(pid, cmdline, startedAt);
    if (job) {
      results[job.id] = job;
    }
  }
  return results;
}

async function enrichExternalJobs(
  rawJobs: Record<string, ExternalRawJob>,
): Promise<Record<string, TransferJob>> {
  const entries = Object.entries(rawJobs);
  const enriched: Record<string, TransferJob> = {};

  await Promise.all(
    entries.map(async ([jid, raw]) => {
      const { rcAddr, ...rest } = raw;
      const copy: TransferJob = { ...rest };
      const stats = rcAddr ? await fetchRcStats(rcAddr) : null;
      if (stats) {
        if (stats.name) {
          copy.filename = stats.name;
        }
        copy.stats = stats;
      }
      if (copy.startedAt) {
        const baseLog = copy.log.replace(/ · [^·]+ elapsed$/, "");
        const elapsed = formatElapsed(copy.startedAt);
        copy.log = elapsed ? `${baseLog} · ${elapsed} elapsed` : baseLog;
      }
      enriched[jid] = copy;
    }),
  );

  return enriched;
}

export async function scanExternalTransfers(
  getOwnRclonePids: () => Set<number>,
  force = false,
): Promise<Record<string, TransferJob>> {
  const now = Date.now();
  if (!force && now - extScanTs < 2000) {
    return enrichExternalJobs(extScanJobs);
  }

  if (extScanInflight && !force) {
    return extScanInflight;
  }

  const run = (async () => {
    const ownPids = getOwnRclonePids();
    let found: Record<string, ExternalRawJob> = {};
    try {
      found =
        process.platform === "win32"
          ? await scanWindowsRclone(ownPids)
          : await scanPosixRclone(ownPids);
    } catch {
      found = {};
    }
    extScanTs = Date.now();
    extScanJobs = found;
    return enrichExternalJobs(found);
  })();

  extScanInflight = run;
  try {
    return await run;
  } finally {
    if (extScanInflight === run) {
      extScanInflight = null;
    }
  }
}

export async function stopExternalTransfer(
  getOwnRclonePids: () => Set<number>,
  pid: number,
): Promise<{ ok: boolean; status?: string; error?: string }> {
  const active = await scanExternalTransfers(getOwnRclonePids, true);
  if (!active[`ext-${pid}`]) {
    return { ok: false, error: "External transfer is no longer running" };
  }
  try {
    if (process.platform === "win32") {
      await execFileAsync(system32("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        timeout: 5000,
        windowsHide: true,
      });
    } else {
      process.kill(pid, "SIGTERM");
    }
    extProcCache.delete(pid);
    extScanTs = 0;
    return { ok: true, status: "cancelled" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
