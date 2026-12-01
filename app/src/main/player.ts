import { tracePlayback } from "./playback-trace";
import { spawn, ChildProcess } from "child_process";
import { getResolvedBins } from "./config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getProgress, recordPlayback, savePlaybackProgress } from "./cloud-sync";
import { observePlayback } from "./playback-ipc";
import { sendMpvCommand } from "./mpv-command";
import { focusPlayerWindow } from "./player-focus";
import type { ActivePlayback, PlaybackAction } from "../shared/types";

interface Player {
  bin: string;
  proc: ChildProcess;
  socketPath: string;
  spawned: Promise<boolean>;
  abort: AbortController;
  disposed: boolean;
  dispose: () => void;
  stopObserving?: () => void;
  playback?: ActivePlayback;
  ended?: boolean;
}

const activePlayers = new Set<Player>();

function isAlive(player: Player): boolean {
  return !player.disposed && player.proc.exitCode === null && player.proc.signalCode === null && !player.proc.killed;
}

function createPlayer(bin: string, args: string[], ipc: boolean): Player {
  const socketDir = ipc && process.platform !== "win32" ? fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-")) : null;
  if (socketDir) fs.chmodSync(socketDir, 0o700);
  const socketPath = socketDir ? path.join(socketDir, "mpv.sock") : `\\\\.\\pipe\\gwatch-${randomUUID()}`;
  let proc: ChildProcess;
  try {
    proc = spawn(bin, [...(ipc ? [`--input-ipc-server=${socketPath}`] : []), ...args], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
  } catch (error) {
    if (socketDir) fs.rmdirSync(socketDir);
    throw error;
  }
  const player: Player = {
    bin, proc, socketPath, abort: new AbortController(), disposed: false,
    spawned: new Promise<boolean>((resolve) => {
      proc.once("spawn", () => resolve(true));
      proc.once("error", () => resolve(false));
    }),
    dispose: () => {
      if (player.disposed) return;
      player.disposed = true;
      player.abort.abort();
      player.stopObserving?.();
      activePlayers.delete(player);
      if (socketDir) {
        try { fs.unlinkSync(socketPath); } catch { /* mpv may already have removed the socket. */ }
        try { fs.rmdirSync(socketDir); } catch { /* Best effort. */ }
      }
    },
  };
  proc.once("exit", player.dispose);
  proc.once("error", player.dispose);
  proc.unref();
  return player;
}

function discardPlayer(player: Player): void {
  if (isAlive(player)) {
    try { player.proc.kill("SIGTERM"); } catch { /* Already exited. */ }
  }
  player.dispose();
}

export interface LaunchPlayerResult {
  ok: boolean;
  pid?: number;
  error?: string;
}

function trackPlayback(player: Player, relPath: string | undefined, title: string | undefined, start: number, started: number, mode: string, onLoaded: () => void): Promise<void> {
  player.stopObserving?.();
  player.ended = false;
  let session: string | null = null;
  player.playback = { id: randomUUID(), path: relPath || "", title: title || relPath || "Movie", status: "opening", positionSec: start, durationSec: null, controllable: false };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mpv observer timed out")), 750);
    timer.unref();
    player.stopObserving = observePlayback(player.socketPath, {
      ready: () => { clearTimeout(timer); resolve(); },
      loaded: () => {
        tracePlayback(`mpv ${mode} file loaded in ${Math.round(performance.now() - started)}ms`);
        onLoaded();
        focusPlayerWindow(player.proc.pid);
        if (relPath) session = recordPlayback(relPath, title || relPath, start);
      },
      progress: (position, duration, ended) => {
        if (relPath && session) savePlaybackProgress(relPath, session, position, duration, ended);
      },
      state: (state) => {
        if (!player.playback) return;
        player.playback.positionSec = state.positionSec;
        player.playback.durationSec = state.durationSec;
        player.playback.status = !state.loaded ? "opening" : state.paused ? "paused" : "playing";
        player.playback.controllable = state.connected && state.loaded && !state.ended;
        player.ended = state.ended;
      },
    });
  });
}

let launchQueue: Promise<unknown> = Promise.resolve();
export function launchPlayer(...args: Parameters<typeof launchPlayerInternal>): Promise<LaunchPlayerResult> {
  const result = launchQueue.then(() => launchPlayerInternal(...args));
  launchQueue = result.catch(() => {});
  return result;
}
async function launchPlayerInternal(url: string, relPath?: string, title?: string, onLoaded?: () => void, startOverride?: number): Promise<LaunchPlayerResult> {
  const mpvBin = getResolvedBins().mpv;
  if (!mpvBin) return { ok: false, error: "mpv was not found. Install mpv or place mpv.exe in the app folder." };
  const started = performance.now();
  let notifiedLoaded = false;
  const notifyLoaded = () => {
    if (notifiedLoaded) return;
    notifiedLoaded = true;
    try { onLoaded?.(); } catch { /* Window changes must not interrupt playback. */ }
  };
  try {
    const previous = relPath ? getProgress(relPath) : null;
    const start = startOverride ?? (previous && !previous.watched && previous.positionSec > 5 ? previous.positionSec : 0);
    const supportsIpc = !path.basename(mpvBin).toLowerCase().includes("iina");
    const current = [...activePlayers].find(isAlive);
    if (current && supportsIpc && current.bin === mpvBin) {
      try {
        await sendMpvCommand(current.socketPath, ["stop"], 3000, current.abort.signal);
        await trackPlayback(current, relPath, title, start, started, "reused", notifyLoaded);
        await sendMpvCommand(current.socketPath, ["set_property", "options/start", String(start)], 3000, current.abort.signal);
        await sendMpvCommand(current.socketPath, ["set_property", "options/force-media-title", title || ""], 3000, current.abort.signal);
        await sendMpvCommand(current.socketPath, ["loadfile", url, "replace"], 3000, current.abort.signal);
        await sendMpvCommand(current.socketPath, ["set_property", "pause", false], 3000, current.abort.signal);
        return { ok: true, pid: current.proc.pid };
      } catch { discardPlayer(current); }
    } else if (current) { discardPlayer(current); }
    const appDir = path.resolve(__dirname, "../..");
    // mpv opens this file itself, so packaged launches must use the unpacked path.
    const assetRoot = path.basename(appDir) === "app.asar" ? `${appDir}.unpacked` : appDir;
    const controls = path.join(assetRoot, "assets", "gwatch-controls.lua");
    const controlsArgs = supportsIpc && fs.existsSync(controls)
      ? ["--osc=no", "--osd-bar=no", `--script=${controls}`, ...(process.platform === "win32" ? ["--title-bar=no", "--window-dragging=yes"] : process.platform === "darwin" ? ["--border=no", "--window-dragging=yes"] : [])]
      : [];
    const titleArgs = title ? [`--force-media-title=${title}`] : [];
    const player = createPlayer(mpvBin, supportsIpc
      ? ["--idle=yes", "--fullscreen", "--ontop=no", ...controlsArgs, ...(process.platform === "darwin" ? ["--autofit-larger=70%x70%", "--macos-app-activation-policy=accessory"] : []), ...titleArgs, `--start=${start}`, "--resume-playback=no", "--demuxer-mkv-subtitle-preroll=yes", "--demuxer-mkv-subtitle-preroll-secs=10", "--", url] : [url], supportsIpc);
    if (!await player.spawned || !isAlive(player)) return { ok: false, error: "Failed to launch media player" };
    activePlayers.add(player);
    if (supportsIpc) {
      // Cold starts must not wait for IPC; observation keeps retrying independently.
      void trackPlayback(player, relPath, title, start, started, "cold", notifyLoaded).catch(() => {});
    } else {
      player.playback = { id: randomUUID(), path: relPath || "", title: title || relPath || "Movie", status: "playing", positionSec: 0, durationSec: null, controllable: false };
      // IINA has no mpv IPC load event; hand over the window after a successful spawn.
      notifyLoaded();
      if (relPath) recordPlayback(relPath, title || relPath, 0);
    }
    tracePlayback(`cold mpv launch in ${Math.round(performance.now() - started)}ms`);
    return { ok: true, pid: player.proc.pid };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function hasActivePlayers(): boolean {
  for (const player of activePlayers) if (!isAlive(player)) player.dispose();
  return activePlayers.size > 0;
}

export function getActivePlayback(): ActivePlayback[] {
  hasActivePlayers();
  return [...activePlayers].filter((player) => player.playback && !player.ended).map((player) => ({ ...player.playback! }));
}

/** Reopening GWatch also brings back its current movie, without starting playback. */
export async function restoreActivePlayerWindows(): Promise<void> {
  await Promise.all(getActivePlayback().filter((playback) => playback.controllable)
    .map((playback) => controlPlayback(playback.id, "focus")));
}

export function renameActivePlayback(oldPath: string, newPath: string): void {
  for (const player of activePlayers) if (player.playback?.path === oldPath) player.playback.path = newPath;
}

export async function controlPlayback(id: string, action: PlaybackAction, positionSec?: number): Promise<{ ok: boolean; error?: string }> {
  hasActivePlayers();
  const player = [...activePlayers].find((player) => player.playback?.id === id && !player.ended);
  if (!player?.playback?.controllable) return { ok: false, error: "Player controls are not available" };
  let command: unknown[];
  if (action === "focus") command = ["set_property", "window-minimized", false];
  else if (action === "toggle-pause") command = ["cycle", "pause"];
  else if (action === "stop") command = ["quit"];
  else if (action === "seek" && typeof positionSec === "number" && Number.isFinite(positionSec) && positionSec >= 0) {
    command = ["seek", Math.min(positionSec, player.playback.durationSec ?? positionSec), "absolute"];
  } else return { ok: false, error: "Invalid player control" };
  try {
    await sendMpvCommand(player.socketPath, command, 3000, player.abort.signal);
    if (action === "focus") {
      focusPlayerWindow(player.proc.pid);
      await sendMpvCommand(player.socketPath, ["set_property", "ontop", true], 3000, player.abort.signal);
      await sendMpvCommand(player.socketPath, ["set_property", "ontop", false], 3000, player.abort.signal);
    }
    return { ok: true };
  }
  catch (err) {
    if (action === "stop" && !isAlive(player)) return { ok: true };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function stopAllPlayers(): void {
  for (const player of activePlayers) discardPlayer(player);
}

/** Stop only the player affected by a failed stream, including one still opening. */
export function stopFailedPlayback(relPath: string): boolean {
  let stopped = false;
  for (const player of activePlayers) {
    if (player.playback?.path === relPath) { discardPlayer(player); stopped = true; }
  }
  return stopped;
}
