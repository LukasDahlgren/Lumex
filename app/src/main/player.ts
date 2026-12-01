import { MPV_SAFETY_ARGS } from "./media-safety";
import { tracePlayback } from "./playback-trace";
import { spawn, ChildProcess } from "child_process";
import { getResolvedBins } from "./config";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getProgress, recordPlayback, savePlaybackProgress } from "./cloud-sync";
import { observePlayback } from "./playback-ipc";
import { sendMpvCommand } from "./mpv-command";
import { focusPlayerWindow } from "./player-focus";
import { NativePlayerSession, usesNativeMacPlayer, nativeMacPlayerPath } from "./native-mac-player";
import {
  buildPlayerSandboxProfile,
  canonicalizePath,
  createSandboxTempDir,
  createSanitizedEnv,
  createShortSocketDir,
  extractLoopbackPort,
  isLoopbackHttpUrl,
  wrapMacSandbox,
} from "./sandbox";
import type { ActivePlayback, PlaybackAction } from "../shared/types";

type PlayerSandboxScope =
  | { kind: "loopback"; port?: number }
  | { kind: "local"; canonicalPath: string }
  | { kind: "unrestricted" };

interface Player {
  bin: string;
  proc: ChildProcess | NativePlayerSession;
  socketPath: string;
  sandboxScope: PlayerSandboxScope;
  spawned: Promise<boolean>;
  abort: AbortController;
  disposed: boolean;
  dispose: () => void;
  stopObserving?: () => void;
  playback?: ActivePlayback;
  ended?: boolean;
}

const activePlayers = new Set<Player>();
let quitApp = () => {};

export function setPlayerQuitHandler(handler: () => void): void {
  quitApp = handler;
}

function isAlive(player: Player): boolean {
  return !player.disposed && player.proc.exitCode === null && player.proc.signalCode === null && !player.proc.killed;
}

function resolveSandboxScope(url: string): PlayerSandboxScope {
  if (/^https?:\/\//i.test(url)) return { kind: "loopback", port: extractLoopbackPort(url) };
  if (process.platform === "darwin" && path.isAbsolute(url)) {
    return { kind: "local", canonicalPath: canonicalizePath(url) };
  }
  return { kind: "unrestricted" };
}

function canReuseSandboxScope(current: PlayerSandboxScope, next: PlayerSandboxScope): boolean {
  if (current.kind === "unrestricted" && next.kind === "unrestricted") return true;
  if (current.kind === "loopback" && next.kind === "loopback") {
    return current.port === next.port;
  }
  if (current.kind === "local" && next.kind === "local") {
    return current.canonicalPath === next.canonicalPath;
  }
  return false;
}

function createPlayer(
  bin: string,
  args: string[],
  ipc: boolean,
  url: string,
  assetRoot: string,
  native?: { url: string; title: string; start: number }
): Player {
  const socketDir = ipc && process.platform !== "win32" ? createShortSocketDir("gw-") : null;
  const socketPath = socketDir
    ? path.join(socketDir, native ? "rpc.sock" : "mpv.sock")
    : `\\\\.\\pipe\\gwatch-${randomUUID()}`;
  const sandboxTempDir = native ? null : createSandboxTempDir("gwatch-mpv-home-");
  const sandboxScope = resolveSandboxScope(url);
  let proc: ChildProcess | NativePlayerSession;
  try {
    if (native) {
      proc = new NativePlayerSession(socketPath, native.url, native.title, native.start);
      proc.on("quit-requested", () => quitApp());
    } else {
      const mpvArgs = [...(ipc ? [`--input-ipc-server=${socketPath}`] : []), ...args];
      const isHttp = isLoopbackHttpUrl(url) || /^https?:\/\//i.test(url);
      const loopbackPort = extractLoopbackPort(url);
      const localFilePath = !isHttp && path.isAbsolute(url) ? canonicalizePath(url) : undefined;
      const readOnlyDirs = [assetRoot];
      if (path.isAbsolute(bin)) readOnlyDirs.push(path.dirname(bin));
      const profile = buildPlayerSandboxProfile({
        socketDir: socketDir || undefined,
        tempDir: sandboxTempDir || undefined,
        readOnlyDirs,
        localFilePath,
        allowLoopbackTcp: isHttp,
        loopbackPort,
      });
      const wrapped = wrapMacSandbox(bin, mpvArgs, profile);
      const env = createSanitizedEnv({
        homeDir: sandboxTempDir || undefined,
        tmpDir: sandboxTempDir || undefined,
      });
      proc = spawn(wrapped.command, wrapped.args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env,
      });
    }
  } catch (error) {
    if (socketDir) {
      try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch { /* Best effort. */ }
    }
    if (sandboxTempDir) {
      try { fs.rmSync(sandboxTempDir, { recursive: true, force: true }); } catch { /* Best effort. */ }
    }
    throw error;
  }
  const player: Player = {
    bin, proc, socketPath, sandboxScope, abort: new AbortController(), disposed: false,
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
      if (sandboxTempDir) {
        try { fs.rmSync(sandboxTempDir, { recursive: true, force: true }); } catch { /* Best effort. */ }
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
    try { player.proc.kill(); } catch { /* Already exited. */ }
  }
  player.dispose();
}

export interface LaunchPlayerResult {
  ok: boolean;
  pid?: number;
  error?: string;
}

function trackPlayback(
  player: Player,
  relPath: string | undefined,
  title: string | undefined,
  start: number,
  started: number,
  mode: string,
  onLoaded: () => void
): Promise<void> {
  player.stopObserving?.();
  player.ended = false;
  let session: string | null = null;
  player.playback = {
    id: randomUUID(),
    path: relPath || "",
    title: title || relPath || "Movie",
    status: "opening",
    positionSec: start,
    durationSec: null,
    controllable: false,
  };
  return new Promise((resolve, reject) => {
    const timeoutMs = player.proc instanceof NativePlayerSession || mode === "cold" ? 5000 : 750;
    const timer = setTimeout(() => reject(new Error("mpv observer timed out")), timeoutMs);
    timer.unref();
    const callbacks = {
      quitRequested: () => quitApp(),
      ready: () => { clearTimeout(timer); resolve(); },
      loaded: () => {
        tracePlayback(`mpv ${mode} file loaded in ${Math.round(performance.now() - started)}ms`);
        onLoaded();
        if (player.proc instanceof NativePlayerSession) void player.proc.focus().catch(() => {});
        else focusPlayerWindow(player.proc.pid);
        if (relPath) session = recordPlayback(relPath, title || relPath, start);
      },
      progress: (position: number, duration: number | null, ended: boolean) => {
        if (relPath && session) savePlaybackProgress(relPath, session, position, duration, ended);
      },
      state: (state: { positionSec: number; durationSec: number | null; paused: boolean; connected: boolean; loaded: boolean; ended: boolean }) => {
        if (!player.playback) return;
        player.playback.positionSec = state.positionSec;
        player.playback.durationSec = state.durationSec;
        player.playback.status = !state.loaded ? "opening" : state.paused ? "paused" : "playing";
        player.playback.controllable = state.connected && state.loaded && !state.ended;
        player.ended = state.ended;
      },
    };
    player.stopObserving = player.proc instanceof NativePlayerSession
      ? player.proc.observe(callbacks)
      : observePlayback(player.socketPath, callbacks);
  });
}

let launchQueue: Promise<unknown> = Promise.resolve();
export function launchPlayer(...args: Parameters<typeof launchPlayerInternal>): Promise<LaunchPlayerResult> {
  const result = launchQueue.then(() => launchPlayerInternal(...args));
  launchQueue = result.catch(() => {});
  return result;
}
async function launchPlayerInternal(url: string, relPath?: string, title?: string, onLoaded?: () => void, startOverride?: number): Promise<LaunchPlayerResult> {
  const native = usesNativeMacPlayer();
  const mpvBin = native ? nativeMacPlayerPath() : getResolvedBins().mpv;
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
    const nextScope = resolveSandboxScope(url);
    const current = [...activePlayers].find(isAlive);
    if (current && supportsIpc && current.bin === mpvBin && canReuseSandboxScope(current.sandboxScope, nextScope)) {
      try {
        if (current.proc instanceof NativePlayerSession) {
          await current.proc.stop(current.abort.signal);
          await trackPlayback(current, relPath, title, start, started, "reused", notifyLoaded);
          await current.proc.load(url, title || relPath || "Movie", start, current.abort.signal);
          return { ok: true, pid: current.proc.pid };
        }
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
    const controlsArgs = !native && supportsIpc && fs.existsSync(controls)
      ? ["--osc=no", "--osd-bar=no", `--script=${controls}`, ...(process.platform === "win32" ? ["--title-bar=no", "--window-dragging=yes"] : process.platform === "darwin" ? ["--border=yes", "--title-bar=yes", "--window-dragging=yes"] : [])]
      : [];
    const titleArgs = title ? [`--force-media-title=${title}`] : [];
    // Never expose loopback stream bearer tokens in external mpv process argv; send via IPC once ready.
    const loadTokenViaIpc = !native && supportsIpc && isLoopbackHttpUrl(url) && /\/stream\/[A-Za-z0-9_-]+/.test(url);
    const player = createPlayer(
      mpvBin,
      supportsIpc
        ? [...MPV_SAFETY_ARGS, "--idle=yes", "--fullscreen", "--ontop=no", ...controlsArgs, ...(process.platform === "darwin" ? ["--autofit-larger=70%x70%", "--macos-app-activation-policy=accessory"] : []), ...titleArgs, `--start=${start}`, "--resume-playback=no", "--demuxer-mkv-subtitle-preroll=yes", "--demuxer-mkv-subtitle-preroll-secs=10", ...(loadTokenViaIpc ? [] : ["--", url])]
        : [url],
      supportsIpc,
      url,
      path.join(assetRoot, "assets"),
      native ? { url, title: title || relPath || "Movie", start } : undefined
    );
    if (!await player.spawned || !isAlive(player)) return { ok: false, error: "Failed to launch media player" };
    activePlayers.add(player);
    if (supportsIpc) {
      // Cold starts must not wait for IPC; observation keeps retrying independently.
      const tracking = trackPlayback(player, relPath, title, start, started, "cold", notifyLoaded);
      if (loadTokenViaIpc) {
        void tracking
          .then(() => sendMpvCommand(player.socketPath, ["loadfile", url, "replace"], 3000, player.abort.signal))
          .catch(() => { if (isAlive(player)) discardPlayer(player); });
      } else {
        void tracking.catch(() => {});
      }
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

  if (player.proc instanceof NativePlayerSession) {
    try {
      if (action === "focus") {
        await player.proc.focus(player.abort.signal);
        return { ok: true };
      }
      if (action === "toggle-pause") {
        await player.proc.togglePause(player.abort.signal);
        return { ok: true };
      }
      if (action === "stop") {
        await player.proc.quit(player.abort.signal);
        return { ok: true };
      }
      if (action === "seek" && typeof positionSec === "number" && Number.isFinite(positionSec) && positionSec >= 0) {
        await player.proc.seek(Math.min(positionSec, player.playback.durationSec ?? positionSec), player.abort.signal);
        return { ok: true };
      }
      return { ok: false, error: "Invalid player control" };
    } catch (err) {
      if (action === "stop" && !isAlive(player)) return { ok: true };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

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
