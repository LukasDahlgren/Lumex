import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import type { CleanSwap } from "./clean-swap";
import { readJsonFile } from "./json-file";

/**
 * Older versions kept a background queue of re-encodes and smaller copies. This removes its files and any
 * upload it left unfinished. A stage is deleted from the cloud for good, and the queue file is plain JSON,
 * so a name is trusted only if it has exactly the shape the queue gave it, next to its movie.
 */
const STAGE_NAME = /^\.lumex-(?:clean-[0-9a-f-]{36}\.stage\.mkv|copy-[0-9a-f-]{36}\.stage\.mp4)$/i;

export function isQueueStageFor(moviePath: unknown, stage: unknown): stage is string {
  return typeof moviePath === "string" && typeof stage === "string" && !/[\0\\]/.test(stage) &&
    path.posix.dirname(stage) === path.posix.dirname(moviePath) && STAGE_NAME.test(path.posix.basename(stage));
}

export async function retireBackgroundQueue(journalDir: string, removeStage: (stage: string) => Promise<void>): Promise<void> {
  const dir = getDataDir();
  const file = path.join(dir, "deep-clean-queue.json");
  if (fs.existsSync(file)) {
    // A stage named by a recovery journal can be the only copy of a movie, so an unreadable journal stops this.
    const journaled = new Set<string>();
    const journals = fs.existsSync(journalDir) ? fs.readdirSync(journalDir).filter((name) => name.endsWith(".json")) : [];
    for (const name of journals) {
      journaled.add((JSON.parse(fs.readFileSync(path.join(journalDir, name), "utf8")) as CleanSwap).stage);
    }
    const saved = readJsonFile<Record<string, unknown>>(file) ?? {};
    const entries = [saved.entries, saved.copies, saved.pendingStages].flatMap((list) => Array.isArray(list) ? list as unknown[] : []);
    for (const entry of entries) {
      const { path: moviePath, stage } = (entry ?? {}) as { path?: unknown; stage?: unknown };
      if (isQueueStageFor(moviePath, stage) && !journaled.has(stage)) await removeStage(stage);
    }
    fs.rmSync(file, { force: true });
  }
  fs.rmSync(path.join(dir, "movie-copies.json"), { force: true });
  fs.rmSync(path.join(dir, "copy-sources"), { recursive: true, force: true });
}
