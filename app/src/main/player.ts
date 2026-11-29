import { spawn, ChildProcess } from "child_process";
import { getResolvedBins } from "./config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getProgress, recordPlayback, savePlaybackProgress } from "./cloud-sync";
import { observePlayback } from "./playback-ipc";

const activePlayers = new Set<ChildProcess>();

function pruneExitedPlayers(): void {
  for (const proc of activePlayers) {
    if (proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
      activePlayers.delete(proc);
    }
  }
}

export interface LaunchPlayerResult {
  ok: boolean;
  pid?: number;
  error?: string;
}

export async function launchPlayer(url: string, relPath?: string, title?: string): Promise<LaunchPlayerResult> {
  const mpvBin = getResolvedBins().mpv;
  if (!mpvBin) {
    return {
      ok: false,
      error: "mpv was not found. Install mpv or place mpv.exe in the app folder.",
    };
  }

  try {
    const supportsIpc = !path.basename(mpvBin).toLowerCase().includes("iina");
    const socketDir = supportsIpc && relPath && process.platform !== "win32" ? fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-")) : null;
    if (socketDir) fs.chmodSync(socketDir, 0o700);
    const socketPath = socketDir ? path.join(socketDir, "mpv.sock") : `\\\\.\\pipe\\gwatch-${randomUUID()}`;
    const previous = relPath ? getProgress(relPath) : null;
    const start = previous && !previous.watched && previous.positionSec > 5 ? previous.positionSec : 0;
    const args = supportsIpc && relPath
      ? [`--input-ipc-server=${socketPath}`, `--start=${start}`, "--resume-playback=no", "--", url] : [url];
    const proc = spawn(mpvBin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });

    const spawned = await new Promise<boolean>((resolve) => {
      proc.once("spawn", () => resolve(true));
      proc.once("error", () => resolve(false));
    });
    if (!spawned) {
      if (socketDir) fs.rmdirSync(socketDir);
      return { ok: false, error: "Failed to launch media player" };
    }
    let session: string | null = null;
    let stopObserving: (() => void) | null = null;
    if (relPath && supportsIpc) {
      stopObserving = observePlayback(socketPath, {
        loaded: () => { session = recordPlayback(relPath, title || relPath, start); },
        progress: (position, duration, ended) => { if (session) savePlaybackProgress(relPath, session, position, duration, ended); },
      });
    } else if (relPath) {
      recordPlayback(relPath, title || relPath, 0);
    }
    const cleanup = () => {
      stopObserving?.();
      if (socketDir) {
        try { fs.unlinkSync(socketPath); } catch { /* mpv may already have removed the socket. */ }
        try { fs.rmdirSync(socketDir); } catch { /* Best effort. */ }
      }
    };

    activePlayers.add(proc);
    proc.once("exit", () => {
      cleanup();
      activePlayers.delete(proc);
    });
    proc.once("error", () => {
      cleanup();
      activePlayers.delete(proc);
    });
    // Allow main app to exit cleanly if needed, while still tracking process lifecycle via events
    proc.unref();

    return { ok: true, pid: proc.pid };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export function hasActivePlayers(): boolean {
  pruneExitedPlayers();
  return activePlayers.size > 0;
}

export function stopAllPlayers(): void {
  pruneExitedPlayers();
  for (const proc of activePlayers) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // Ignore already exited processes
    }
  }
  activePlayers.clear();
}
