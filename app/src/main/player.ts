import { spawn, ChildProcess } from "child_process";
import { getResolvedBins } from "./config";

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

export function launchPlayer(url: string): LaunchPlayerResult {
  const mpvBin = getResolvedBins().mpv;
  if (!mpvBin) {
    return {
      ok: false,
      error: "mpv was not found. Install mpv or place mpv.exe in the app folder.",
    };
  }

  try {
    const proc = spawn(mpvBin, [url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });

    activePlayers.add(proc);
    proc.once("exit", () => {
      activePlayers.delete(proc);
    });
    proc.once("error", () => {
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
