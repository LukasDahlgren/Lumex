import { spawn, ChildProcess } from "child_process";
import { getResolvedBins } from "./config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getProgress, recordPlayback, savePlaybackProgress } from "./cloud-sync";
import { observePlayback } from "./playback-ipc";
import { sendMpvCommand } from "./mpv-command";
import type { ActivePlayback, PlaybackAction } from "../shared/types";

interface Player {
  bin: string;
  proc: ChildProcess;
  socketPath: string;
  spawned: Promise<boolean>;
  abort: AbortController;
  ready: boolean;
  disposed: boolean;
  dispose: () => void;
  stopObserving?: () => void;
  playback?: ActivePlayback;
  ended?: boolean;
}

const activePlayers = new Set<Player>();
let preparedPlayer: Player | null = null;
let shuttingDown = false;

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
    bin, proc, socketPath, abort: new AbortController(), ready: false, disposed: false,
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
      if (preparedPlayer === player) preparedPlayer = null;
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

/** Keep one native mpv ready, without opening a window or reading a movie. */
export function preloadPlayer(): void {
  if (shuttingDown) return;
  const bin = getResolvedBins().mpv;
  // GUI wrappers (IINA/mpv.net) own their windows and process reuse; launch them normally.
  if (!bin || !/^mpv(?:\.exe)?$/i.test(path.basename(bin))) return;
  if (preparedPlayer && isAlive(preparedPlayer)) {
    if (preparedPlayer.bin === bin) return;
    discardPlayer(preparedPlayer);
  }
  try {
    const started = performance.now();
    const player = createPlayer(bin, ["--idle=once", "--force-window=no", "--terminal=no", "--resume-playback=no"], true);
    preparedPlayer = player;
    void (async () => {
      if (!await player.spawned || !isAlive(player)) return;
      const deadline = Date.now() + 15_000;
      while (isAlive(player) && !shuttingDown && Date.now() < deadline) {
        try {
          await sendMpvCommand(player.socketPath, ["get_property", "idle-active"], 750, player.abort.signal);
          if (!isAlive(player) || shuttingDown) break;
          player.ready = true;
          console.info(`[playback] mpv preload ready in ${Math.round(performance.now() - started)}ms`);
          return;
        } catch { /* mpv may still be loading its configuration and scripts. */ }
        if (!isAlive(player) || shuttingDown) break;
        await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 100); timer.unref(); });
      }
      discardPlayer(player);
    })().catch(() => discardPlayer(player));
  } catch { /* Preparation is optional; Play can still launch a new process. */ }
}

/** Stop only the unused spare. Playing movies retain their normal independent lifecycle. */
export function stopPlayerPreload(): void {
  shuttingDown = true;
  if (preparedPlayer) discardPlayer(preparedPlayer);
}

export interface LaunchPlayerResult {
  ok: boolean;
  pid?: number;
  error?: string;
}

function trackPlayback(player: Player, relPath: string | undefined, title: string | undefined, start: number, started: number, mode: string, onLoaded: () => void): Promise<void> {
  let session: string | null = null;
  player.playback = { id: randomUUID(), path: relPath || "", title: title || relPath || "Movie", status: "opening", positionSec: start, durationSec: null, controllable: false };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mpv observer timed out")), 750);
    timer.unref();
    player.stopObserving = observePlayback(player.socketPath, {
      ready: () => { clearTimeout(timer); resolve(); },
      loaded: () => {
        console.info(`[playback] mpv ${mode} file loaded in ${Math.round(performance.now() - started)}ms`);
        onLoaded();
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

export async function launchPlayer(url: string, relPath?: string, title?: string, onLoaded?: () => void, startOverride?: number): Promise<LaunchPlayerResult> {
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
    const spare = preparedPlayer;
    if (spare?.ready && spare.bin === mpvBin && isAlive(spare)) {
      // Claim synchronously, so simultaneous Play requests never share a player.
      preparedPlayer = null;
      activePlayers.add(spare);
      try {
        await trackPlayback(spare, relPath, title, start, started, "preloaded", notifyLoaded);
        await sendMpvCommand(spare.socketPath, ["set_property", "options/start", String(start)], 750, spare.abort.signal);
        await sendMpvCommand(spare.socketPath, ["set_property", "ontop", true], 750, spare.abort.signal);
        await sendMpvCommand(spare.socketPath, ["set_property", "fullscreen", true], 750, spare.abort.signal);
        await sendMpvCommand(spare.socketPath, ["loadfile", url, "replace"], 750, spare.abort.signal);
        console.info(`[playback] preloaded mpv handoff in ${Math.round(performance.now() - started)}ms`);
        preloadPlayer();
        return { ok: true, pid: spare.proc.pid };
      } catch {
        discardPlayer(spare);
        console.info("[playback] mpv preload unavailable; launching a new player");
      }
    }

    const player = createPlayer(mpvBin, supportsIpc
      ? ["--fullscreen", "--ontop", `--start=${start}`, "--resume-playback=no", "--", url] : [url], supportsIpc);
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
    console.info(`[playback] cold mpv launch in ${Math.round(performance.now() - started)}ms`);
    preloadPlayer();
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

export function renameActivePlayback(oldPath: string, newPath: string): void {
  for (const player of activePlayers) if (player.playback?.path === oldPath) player.playback.path = newPath;
}

export async function controlPlayback(id: string, action: PlaybackAction, positionSec?: number): Promise<{ ok: boolean; error?: string }> {
  hasActivePlayers();
  const player = [...activePlayers].find((player) => player.playback?.id === id && !player.ended);
  if (!player?.playback?.controllable) return { ok: false, error: "Player controls are not available" };
  let command: unknown[];
  if (action === "toggle-pause") command = ["cycle", "pause"];
  else if (action === "stop") command = ["quit"];
  else if (action === "seek" && typeof positionSec === "number" && Number.isFinite(positionSec) && positionSec >= 0) {
    command = ["seek", Math.min(positionSec, player.playback.durationSec ?? positionSec), "absolute"];
  } else return { ok: false, error: "Invalid player control" };
  try { await sendMpvCommand(player.socketPath, command, 3000, player.abort.signal); return { ok: true }; }
  catch (err) {
    if (action === "stop" && !isAlive(player)) return { ok: true };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function stopAllPlayers(): void {
  stopPlayerPreload();
  for (const player of activePlayers) discardPlayer(player);
}
