// Crash-safe Clean swaps: journals written before a cleaned movie replaces the original, and recovery
// that finishes or rolls back unfinished swaps on the next launch.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { LibraryRawItem } from "../shared/types";
import { createRcloneEnv, getDataDir, getResolvedBins, REMOTE } from "./config";
import { remoteDataName } from "./cloud-remote-name";
import { markStreamDirty, verifyRemoteFile } from "./rclone";
import {
  migrateMetaCachePath,
  renameLibraryItem,
  renameOverridePath,
  setMetaEntry,
  upsertLibraryItem,
} from "./store";
import { renamePlayback } from "./cloud-sync";
import { renameActivePlayback } from "./player";
import { diagnosticLog } from "./diagnostic-log";
import { finishCleanSwap, type CleanSwap } from "./clean-swap";

const execFileAsync = promisify(execFile);

export interface CleanRecoveryHooks {
  onStreamDirty?: (relPath: string) => void;
  onCommit?: (swap: CleanSwap, file: LibraryRawItem) => void;
}

let recoveryHooks: CleanRecoveryHooks = {};

export function configureCleanRecoveryHooks(hooks: CleanRecoveryHooks): void {
  recoveryHooks = hooks;
}

function notifyStreamDirty(relPath: string): void {
  if (recoveryHooks.onStreamDirty) {
    recoveryHooks.onStreamDirty(relPath);
  } else {
    markStreamDirty(relPath);
  }
}

export function cleanJournalDir(): string {
  return path.join(getDataDir(), remoteDataName(".lumex-clean-recovery"));
}

export function writeCleanJournal(swap: CleanSwap): string {
  const dir = cleanJournalDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const journal = path.join(dir, `${crypto.randomUUID()}.json`);
  fs.writeFileSync(journal + ".tmp", JSON.stringify(swap), { flag: "wx", mode: 0o600, flush: true });
  fs.renameSync(journal + ".tmp", journal);
  return journal;
}

export async function recoverCleanSwap(journal: string, swap: CleanSwap, rclone: string, publish: boolean): Promise<boolean> {
  const options = { windowsHide: true, env: createRcloneEnv(), timeout: 60_000 };
  const result = await finishCleanSwap(swap, {
    async stat(relPath) {
      const result = await verifyRemoteFile(relPath);
      if (result.status === "error") throw new Error(result.error || "Could not check the movie in cloud storage.");
      return result.info;
    },
    async move(from, to) {
      try {
        await execFileAsync(rclone, ["moveto", REMOTE + from, REMOTE + to, "--immutable", "--retries", "1"], options);
      } finally {
        notifyStreamDirty(from);
        notifyStreamDirty(to);
      }
    },
    async trash(relPath) {
      await execFileAsync(rclone, ["deletefile", REMOTE + relPath, "--drive-use-trash=true"], options);
      notifyStreamDirty(relPath);
    },
    commit(file: LibraryRawItem) {
      if (recoveryHooks.onCommit) {
        recoveryHooks.onCommit(swap, file);
        return;
      }
      const { original, target } = swap;
      if (target !== original) {
        renameLibraryItem(original, target);
        renameOverridePath(original, target);
        migrateMetaCachePath(original, target);
        renamePlayback(original, target);
        renameActivePlayback(original, target);
        notifyStreamDirty(original);
      }
      const updated = upsertLibraryItem(target, { size: file.Size, modTime: file.ModTime, mimeType: file.MimeType });
      const cacheKey = `${updated.Path}|${updated.Size}|${updated.ModTime}`;
      setMetaEntry(cacheKey, swap.meta);
      notifyStreamDirty(target);
    },
  }, publish);
  fs.unlinkSync(journal);
  return result;
}

/**
 * Remote paths named by unfinished clean-swap journals. Until recovery finishes, the backup
 * can be the only copy of a movie, so none of these may be deleted. `unreadable` is set when a
 * journal exists but can't be parsed, so callers can protect every working file instead.
 */
export function getPendingCleanSwapPaths(): { paths: Set<string>; unreadable: boolean } {
  const paths = new Set<string>();
  let unreadable = false;
  let names: string[] = [];
  try {
    names = fs.readdirSync(cleanJournalDir()).filter((entry) => /^[a-f0-9-]{36}\.json$/.test(entry));
  } catch (error) {
    return { paths, unreadable: (error as NodeJS.ErrnoException)?.code !== "ENOENT" };
  }
  for (const name of names) {
    try {
      const swap = JSON.parse(fs.readFileSync(path.join(cleanJournalDir(), name), "utf8")) as Partial<CleanSwap>;
      for (const entry of [swap.original, swap.target, swap.stage, swap.backup]) {
        if (typeof entry === "string" && entry) paths.add(entry);
      }
    } catch {
      unreadable = true;
    }
  }
  return { paths, unreadable };
}

export let cleanRecovery = Promise.resolve();
export const pendingCleanPaths = new Set<string>();

export function startCleanRecovery(): void {
  cleanRecovery = (async () => {
    const dir = cleanJournalDir();
    if (!fs.existsSync(dir)) return;
    const { rclone } = getResolvedBins();
    for (const name of fs.readdirSync(dir).filter((entry) => /^[a-f0-9-]{36}\.json$/.test(entry))) {
      const journal = path.join(dir, name);
      try {
        const swap = JSON.parse(fs.readFileSync(journal, "utf8")) as CleanSwap;
        pendingCleanPaths.add(swap.original);
        pendingCleanPaths.add(swap.target);
        if (!rclone) continue;
        await recoverCleanSwap(journal, swap, rclone, false);
        pendingCleanPaths.delete(swap.original);
        pendingCleanPaths.delete(swap.target);
      } catch (error) {
        diagnosticLog("app", `Movie cleaner recovery pending: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })().catch((error) => diagnosticLog("app", `Could not read movie cleaner recovery: ${String(error)}`));
}
