import * as fs from "fs";
import * as path from "path";
import type { BrowserWindow } from "electron";
import { VIDEO_EXTS } from "../config";
import { deletePlayback } from "../cloud-sync";
import { getFolders } from "../folders";
import { dropDeepCleanMovie, getDeepCleanQueueState, getMergedJobs } from "../jobs";
import { nativeMacPlayerPath, usesNativeMacPlayer } from "../native-mac-player";
import { isVideoItem } from "../store";
import { nativeWindowsPlayer } from "../windows-player";

export type HandleTrusted = <Args extends unknown[], Result>(
  channel: string,
  handler: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Result,
) => void;

export interface IpcContext {
  handleTrusted: HandleTrusted;
  getMainWindow: () => BrowserWindow | null;
  requestQuit: () => void;
  answerQuitPrompt: (choice: "keep" | "quit" | "background") => void;
  syncSharingPowerSaveBlocker: (active?: boolean) => void;
  choosePlaybackStart: (
    window: BrowserWindow | null,
    relPath: string,
    title: string,
    resumeDirectly?: boolean,
  ) => Promise<number | null>;
}

/** The built-in player for this platform; Lumex has no other player. */
export function playerBin(): string | null {
  return nativeWindowsPlayer()?.executable ?? (usesNativeMacPlayer() ? nativeMacPlayerPath() : null);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Local state that a deleted Drive movie leaves behind: watch progress and Deep Clean queue entries. */
export function forgetDeletedDriveMovie(relPath: string): void {
  deletePlayback(relPath);
  dropDeepCleanMovie(relPath);
}

/** Like forgetDeletedDriveMovie, for any deleted file; only videos can carry that state. */
export function forgetDeletedDriveFile(relPath: string): void {
  if (isVideoItem(relPath, 0, "")) forgetDeletedDriveMovie(relPath);
}

/** True while an upload, download, clean or Deep Clean could own a Lumex working file. */
export async function storageWorkBusy(): Promise<boolean> {
  const active = new Set(["queued", "running", "paused"]);
  const jobs = await getMergedJobs().catch(() => null);
  if (!jobs) return true;
  if (Object.values(jobs).some((job) => active.has(job.status))) return true;
  const queue = await getDeepCleanQueueState().catch(() => null);
  return !queue || queue.items.some((item) => item.state === "running");
}

export function sanitizeRelPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("\0")) return null;
  const s = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!s) return null;
  const parts = s.split("/");
  if (parts.some((p) => !p || p === ".." || p === ".")) return null;
  return s;
}

export function sanitizeOptionalSubdir(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string" || raw.includes("\0")) return null;
  const s = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  const parts = s.split("/");
  if (parts.some((p) => !p || p === ".." || p === ".")) return null;
  return s;
}

/** "" for no folder, null when the requested app folder no longer exists. */
export function sanitizeOptionalFolderId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") return null;
  return Object.hasOwn(getFolders(), raw) ? raw : null;
}

export function isValidFilename(name: unknown): boolean {
  if (typeof name !== "string" || !name) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return true;
}

export function collectLocalVideoPaths(inputPaths: unknown[]): { files: string[]; skipped: number } {
  const collected: string[] = [];
  const seen = new Set<string>();
  let skipped = 0;

  const visit = (rawPath: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof rawPath !== "string" || rawPath.includes("\0")) {
      skipped += 1;
      return;
    }
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      skipped += 1;
      return;
    }

    if (st.isFile()) {
      const ext = path.extname(resolved).toLowerCase();
      if (!VIDEO_EXTS.has(ext)) {
        skipped += 1;
        return;
      }
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        collected.push(resolved);
      }
      return;
    }

    if (st.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith(".")) continue;
        const child = path.join(resolved, entry.name);
        if (entry.isDirectory()) {
          visit(child, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (VIDEO_EXTS.has(ext)) {
            const key = process.platform === "win32" ? child.toLowerCase() : child;
            if (!seen.has(key)) {
              seen.add(key);
              collected.push(child);
            }
          }
        }
      }
    }
  };

  for (const p of inputPaths) {
    visit(p, 0);
  }

  return { files: collected, skipped };
}
