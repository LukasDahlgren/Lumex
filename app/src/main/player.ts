import {
  watchMacWorkerMemory,
  MAC_WORKER_MEMORY_MIB,
  MAC_WORKER_CPU_PERCENT,
  MAC_WORKER_KERNEL_MEMORY_MIB,
} from "./mac-worker-limits";
import { validateLocalPlaybackStreams } from "./media";
import { MPV_SAFETY_ARGS } from "./media-safety";
import { diagnosticLog } from "./diagnostic-log";
import { tracePlayback } from "./playback-trace";
import { spawn, ChildProcess } from "child_process";
import { getResolvedBins } from "./config";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getProgress, recordPlayback, savePlaybackProgress } from "./cloud-sync";
import {
  describeTrack,
  KnownTrack,
  readMoviePlaybackSettings,
  resolveTrackChoice,
  saveMoviePlaybackSettings,
} from "./movie-playback-settings";
import type { HelperStatus } from "./native-mac-player";
import { createResumeAnchor, getResumePoint, getResumeStart } from "./resume-position";
import { readPlaybackVolume, savePlaybackVolume } from "./playback-volume";
import { HIGH_QUALITY_OPTIONS, NEUTRAL_PICTURE, PICTURE_KEYS, readHighQualityVideo, saveHighQualityVideo, type PictureSettings } from "./video-picture";
import { debugLaunchArgs, readDebugOptions } from "./video-debug-options";
import { observePlayback, parseMpvTrackList } from "./playback-ipc";
import { holdDownloadsForPlayback } from "./playback-bandwidth";
import { requestMpv, sendMpvCommand } from "./mpv-command";
import { launchWindowsPlayer, nativeWindowsPlayer, usesWindowsPlayerSandbox } from "./windows-player";
import { focusPlayerWindow } from "./player-focus";
import { playerOverlay, usesGpuPlayerOverlay } from "./player-overlay";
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
import type { ActivePlayback, OverlayTrack, PlaybackAction } from "../shared/types";

/** A sidecar subtitle file of the movie, streamed from the loopback proxy. */
export interface PlayerSubtitle {
  url: string;
  /** File name, which remembers the track between plays. */
  name: string;
  /** Unique among the movie's sidecars; identifies the track in mpv's track list. */
  title: string;
  lang?: string;
}

// mpv waits for a sidecar to download before it answers sub-add.
const SUBTITLE_ADD_TIMEOUT_MS = 15_000;
// Track changes this soon after restoring are mpv settling, not the viewer choosing.
const TRACK_MEMORY_GRACE_MS = 1500;

type PlayerSandboxScope =
  | { kind: "loopback"; port?: number }
  | { kind: "local"; canonicalPath: string }
  | { kind: "unrestricted" };

interface Player {
  bin: string;
  proc: ChildProcess | NativePlayerSession;
  socketPath: string;
  windows?: ReturnType<typeof launchWindowsPlayer>;
  sandboxScope: PlayerSandboxScope;
  spawned: Promise<boolean>;
  abort: AbortController;
  disposed: boolean;
  dispose: () => void;
  stopObserving?: () => void;
  playback?: ActivePlayback;
  /** Where this playback was asked to start, in seconds. */
  startSec?: number;
  ended?: boolean;
  /** The high-quality rendering preference this player last applied. */
  highQuality?: boolean;
  /** The picture adjustments the player has, as far as Lumex knows. */
  picture?: PictureSettings;
  /** Diagnostic rendering overrides this player has (see video-debug-options.ts). */
  debugOptions?: Map<string, string>;
  /** Set when other settings may have replaced the overrides, so they are all sent again. */
  debugResend?: boolean;
  /** Windows: the current movie plays its Dolby Vision base layer only (see syncWindowsDolbyVision). */
  dolbyVisionDropped?: boolean;
}

const activePlayers = new Set<Player>();
let prewarmedPlayer: Player | null = null;
let quitApp = () => {};
let windowHandlers: {
  onPlaybackLoaded?: () => void;
  onPlaybackClosed?: () => void;
  onPlayerRestored?: () => void;
  onPlaybackRejected?: (message: string) => void;
} = {};
let activeLaunches = 0;

/** "none" leaves mpv reading from the beginning; an explicit 0 makes it seek right after file-loaded. */
function mpvStartOption(start: number): string {
  return start > 0 ? String(start) : "none";
}

/** Pre-spawn an idle sandboxed macOS player scoped to the loopback stream port. */
export function prewarmNativePlayer(port: number): void {
  if (!usesNativeMacPlayer() || !Number.isInteger(port) || port <= 0) return;
  if (prewarmedPlayer && isAlive(prewarmedPlayer)) {
    if (prewarmedPlayer.sandboxScope.kind === "loopback" && prewarmedPlayer.sandboxScope.port === port) return;
    discardPlayer(prewarmedPlayer);
    prewarmedPlayer = null;
  }
  const mpvBin = nativeMacPlayerPath();
  if (!mpvBin || !fs.existsSync(mpvBin)) return;
  try {
    const url = `http://127.0.0.1:${port}/`;
    const assetRoot = path.resolve(__dirname, "../../assets");
    const player = createPlayer(mpvBin, [], true, url, assetRoot, "", { url, title: "Lumex", start: 0, prewarm: true });
    prewarmedPlayer = player;
    tracePlayback(`macOS player helper prewarm started for port ${port}`);
    player.proc.once("exit", () => {
      if (prewarmedPlayer === player) prewarmedPlayer = null;
      player.dispose();
    });
    player.proc.once("error", () => {
      if (prewarmedPlayer === player) prewarmedPlayer = null;
      player.dispose();
    });
  } catch { /* Best effort prewarm. */ }
}

export function setPlayerQuitHandler(handler: () => void): void {
  quitApp = handler;
}

export function setPlayerWindowHandlers(handlers: typeof windowHandlers): void {
  windowHandlers = handlers;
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

function playerPid(player: Player): number | undefined {
  return player.windows ? player.windows.pid : player.proc.pid;
}

/** `slow` commands may take `timeoutMs`; on Windows they run async so the shared connection stays free for the controls. */
async function sendPlayerCommand(player: Player, command: unknown[], { timeoutMs = 3000, slow = false } = {}): Promise<void> {
  if (player.windows) {
    await player.windows.ipc.command(command, timeoutMs, player.abort.signal, slow);
  } else {
    await sendMpvCommand(player.socketPath, command, timeoutMs, player.abort.signal);
  }
}

/**
 * Commands sent right after a movie loads. mpv's core can be busy for a few seconds then while it
 * compiles shaders for the first frame (longer with High quality video on a slow GPU), and a
 * timed-out restore would silently skip the remembered tracks.
 */
const RESTORE_TIMEOUT_MS = 10_000;

async function getPlayerProperty(player: Player, name: string): Promise<unknown> {
  return player.windows
    ? (await player.windows.ipc.command(["get_property", name], 3000, player.abort.signal)).data
    : await requestMpv(player.socketPath, ["get_property", name], 3000, player.abort.signal);
}

/**
 * Applies the high-quality rendering preference, or mpv's defaults when it is off, when the player
 * does not have it yet. Call it before loadfile: while video is showing, each option change makes
 * mpv rebuild its shaders and stalls playback (about 2 s with Direct3D 11 on Windows). Before
 * the video output exists, it costs nothing.
 */
async function syncVideoQuality(player: Player): Promise<void> {
  const high = readHighQualityVideo();
  if (player.highQuality === high) return;
  player.highQuality = high;
  if (player.proc instanceof NativePlayerSession) {
    await player.proc.setVideoQuality(high, player.abort.signal);
    return;
  }
  // The quality options may have replaced diagnostic overrides; send those again.
  if (player.debugOptions?.size) player.debugResend = true;
  for (const [name, value] of HIGH_QUALITY_OPTIONS) {
    try {
      const target = high ? value : await mpvDefaultValue(player, name);
      if (target === undefined) continue;
      // "set" parses the value as text, the same way a command-line option would be.
      await sendPlayerCommand(player, ["set", name, target]);
    } catch (error) {
      diagnosticLog("app", `[playback] ${new Date().toISOString()} video option ${name} not set: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** mpv's built-in default for an option, as text for "set". */
async function mpvDefaultValue(player: Player, name: string): Promise<string | undefined> {
  const fallback = await getPlayerProperty(player, `option-info/${name}/default-value`);
  if (typeof fallback === "boolean") return fallback ? "yes" : "no";
  if (typeof fallback === "number" || typeof fallback === "string") return String(fallback);
  return undefined;
}

/** The value Lumex itself uses for an option, for when a diagnostic override is removed. */
async function lumexRenderingValue(player: Player, name: string): Promise<string | undefined> {
  const quality = HIGH_QUALITY_OPTIONS.find(([option]) => option === name);
  if (quality && readHighQualityVideo()) return quality[1];
  if (name === "hwdec") return "auto-safe";
  if (name === "vf") return "";
  return mpvDefaultValue(player, name);
}

/**
 * Applies the Windows diagnostic rendering overrides from mpv-debug-options.txt, and puts back
 * Lumex's own values for overrides that were removed. Each change rebuilds mpv's shaders, so
 * unchanged values are not sent. Logs what mpv reports back, to confirm each test took effect.
 */
async function syncDebugOptions(player: Player): Promise<void> {
  if (!player.windows) return;
  const wanted = readDebugOptions();
  const applied = player.debugOptions ?? new Map<string, string>();
  const resend = player.debugResend === true;
  player.debugResend = false;
  if (!resend && wanted.size === applied.size && [...wanted].every(([name, value]) => applied.get(name) === value)) return;
  const changes: Array<[string, string | undefined]> = [
    ...[...applied.keys()].filter((name) => !wanted.has(name)).map((name) => [name, undefined] as [string, undefined]),
    ...[...wanted].filter(([name, value]) => resend || applied.get(name) !== value),
  ];
  const result = new Map(wanted);
  const report: string[] = [];
  for (const [name, override] of changes) {
    try {
      const value = override ?? await lumexRenderingValue(player, name);
      if (value === undefined) continue;
      await sendPlayerCommand(player, ["set", name, value]);
      const now = await getPlayerProperty(player, name).catch(() => undefined);
      report.push(`${name}=${override === undefined ? `${value} (restored)` : value} -> ${JSON.stringify(now)}`);
    } catch (error) {
      result.delete(name);
      report.push(`${name} FAILED: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  player.debugOptions = result;
  if (report.length) diagnosticLog("app", `[playback] ${new Date().toISOString()} debug video options applied: ${report.join("; ")}`);
}

/** The format filter that plays a Dolby Vision file's base layer without its per-shot metadata. */
const DROP_DOLBY_VISION = "format=dolbyvision=no";

/**
 * Windows: with Dolby Vision's per-shot metadata, bright highlights flicker inside the Windows
 * player (gpu-next on Direct3D 11, in both SDR and HDR desktop modes; the same file and display are
 * steady on macOS, and target-colorspace-hint=yes does not help). Profiles 7 and 8 carry an HDR10,
 * HLG or SDR base layer, so those play the base layer instead. Profile 5 (and 10, whose base layer
 * may be incompatible) needs the metadata for correct colour, so it keeps it.
 * Runs after the file loads, because the profile is only known then.
 */
async function syncWindowsDolbyVision(player: Player): Promise<void> {
  if (!player.windows || player.debugOptions?.has("vf")) return;
  const profile = await getPlayerProperty(player, "current-tracks/video/dolby-vision-profile").catch(() => undefined);
  const drop = profile === 7 || profile === 8;
  if (drop === Boolean(player.dolbyVisionDropped)) return;
  await sendPlayerCommand(player, ["set", "vf", drop ? DROP_DOLBY_VISION : ""]);
  player.dolbyVisionDropped = drop;
  if (drop) diagnosticLog("app", `[playback] ${new Date().toISOString()} Dolby Vision profile ${profile}: playing the base layer without per-shot metadata`);
}

/** Sets everything about how the next movie is drawn, before it loads. Failures are cosmetic. */
async function prepareRendering(player: Player, relPath: string | undefined): Promise<void> {
  await syncVideoQuality(player).catch(() => {});
  const saved = relPath ? readMoviePlaybackSettings(relPath).picture : undefined;
  await applyPicture(player, { ...NEUTRAL_PICTURE, ...saved }).catch(() => {});
  await syncDebugOptions(player).catch(() => {});
  // A reused player must not drop the next movie's metadata before its profile is known.
  if (player.dolbyVisionDropped && !player.debugOptions?.has("vf")) {
    await sendPlayerCommand(player, ["set", "vf", ""]).then(() => { player.dolbyVisionDropped = false; }, () => {});
  }
}

/**
 * Sets the picture adjustments that differ from what the player has. Setting one, even to its
 * current value, makes mpv rebuild its renderer, so unchanged values are never sent.
 */
async function applyPicture(player: Player, picture: PictureSettings): Promise<void> {
  const current = player.picture;
  const changed = PICTURE_KEYS.filter((key) => current?.[key] !== picture[key]);
  if (!changed.length) return;
  player.picture = { ...picture };
  try {
    if (player.proc instanceof NativePlayerSession) {
      await player.proc.setPicture(picture, player.abort.signal);
      return;
    }
    for (const key of changed) await sendPlayerCommand(player, ["set_property", key, picture[key]]);
  } catch (error) {
    player.picture = undefined; // Unknown again; the next apply sends every value.
    throw error;
  }
}

function createPlayer(
  bin: string,
  args: string[],
  ipc: boolean,
  url: string,
  assetRoot: string,
  windowsControls: string,
  native?: { url: string; title: string; start: number; prewarm?: boolean; audioLanguage?: string },
  windowsLibrary?: string,
): Player {
  const socketDir = ipc && process.platform !== "win32" ? createShortSocketDir("gw-") : null;
  const socketPath = socketDir
    ? path.join(socketDir, native ? "rpc.sock" : "mpv.sock")
    : `\\\\.\\pipe\\lumex-${randomUUID()}`;
  const sandboxTempDir = native || usesWindowsPlayerSandbox() ? null : createSandboxTempDir("lumex-mpv-home-");
  const sandboxScope = resolveSandboxScope(url);
  let proc: ChildProcess | NativePlayerSession;
  let windows: Player["windows"];
  try {
    if (native) {
      proc = new NativePlayerSession(socketPath, native.url, native.title, native.start, {
        prewarm: native.prewarm,
        audioLanguage: native.audioLanguage,
      });
      proc.on("quit-requested", () => quitApp());
    } else if (usesWindowsPlayerSandbox()) {
      windows = launchWindowsPlayer(bin, args, windowsLibrary!, assetRoot);
      proc = windows.proc;
    } else {
      const mpvArgs = [...(ipc ? [`--input-ipc-server=${socketPath}`] : []), ...args];
      const isHttp = isLoopbackHttpUrl(url) || /^https?:\/\//i.test(url);
      const loopbackPort = extractLoopbackPort(url);
      const localFilePath = !isHttp && path.isAbsolute(url) ? canonicalizePath(url) : undefined;
      const readOnlyDirs = [assetRoot];
      if (path.isAbsolute(bin)) readOnlyDirs.push(path.dirname(bin));
      const profile = buildPlayerSandboxProfile({
        executable: bin,
        socketDir: socketDir || undefined,
        tempDir: sandboxTempDir || undefined,
        readOnlyDirs,
        localFilePath,
        allowLoopbackTcp: isHttp,
        loopbackPort,
      });
      const wrapped = wrapMacSandbox(bin, mpvArgs, profile, { memoryMiB: MAC_WORKER_KERNEL_MEMORY_MIB.player });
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
      watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.player, MAC_WORKER_CPU_PERCENT.player);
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
    bin, proc, socketPath, windows, sandboxScope, abort: new AbortController(), disposed: false,
    // The macOS helper reads the preference from its environment before its first load.
    highQuality: proc instanceof NativePlayerSession ? proc.highQuality : undefined,
    picture: { ...NEUTRAL_PICTURE }, // mpv starts with a neutral picture.
    spawned: new Promise<boolean>((resolve) => {
      proc.once("spawn", () => resolve(true));
      proc.once("error", () => resolve(false));
    }),
    dispose: () => {
      if (player.disposed) return;
      player.disposed = true;
      player.abort.abort();
      player.stopObserving?.();
      windows?.ipc.close();
      windows?.broker.close();
      const wasActive = activePlayers.delete(player);
      if (socketDir) {
        try { fs.unlinkSync(socketPath); } catch { /* mpv may already have removed the socket. */ }
        try { fs.rmdirSync(socketDir); } catch { /* Best effort. */ }
      }
      if (sandboxTempDir) {
        try { fs.rmSync(sandboxTempDir, { recursive: true, force: true }); } catch { /* Best effort. */ }
      }
      if (wasActive && activePlayers.size === 0 && activeLaunches === 0) {
        playerOverlay.detach();
        try { windowHandlers.onPlaybackClosed?.(); } catch { /* Window changes must not interrupt cleanup. */ }
      }
    },
  };
  proc.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    if ((code !== null && code !== 0) || signal) {
      diagnosticLog("app", `[playback] ${new Date().toISOString()} player exited code=${code ?? "null"} signal=${signal ?? "null"}`);
    }
    player.dispose();
  });
  proc.once("error", (err: Error) => {
    diagnosticLog("app", `[playback] ${new Date().toISOString()} player process error: ${err.message}`);
    player.dispose();
  });
  windows?.ipc.once("disconnect", () => {
    if (!player.disposed) {
      diagnosticLog("app", `[playback] ${new Date().toISOString()} windows player ipc disconnected`);
      discardPlayer(player);
    }
  });
  proc.unref();
  return player;
}

function discardPlayer(player: Player): void {
  if (isAlive(player)) {
    try { player.proc.kill(); } catch { /* Already exited. */ }
  }
  player.dispose();
}

/** On Windows, start downloading the sidecars into memory while mpv opens the movie. */
function preloadSubtitles(player: Player, subtitles: readonly PlayerSubtitle[]): void {
  for (const sub of subtitles) {
    try { player.windows?.broker.addSubtitle(sub.url); } catch { /* addSidecars reports it. */ }
  }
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
  onLoaded: () => void,
  networkPlayback: boolean,
  subtitles: readonly PlayerSubtitle[] = [],
): Promise<void> {
  player.stopObserving?.();
  player.ended = false;
  player.startSec = start;
  if (player.windows) {
    player.windows.broker.onSourceRejected = (message) => {
      diagnosticLog("app", `[playback] ${new Date().toISOString()} remote video header rejected`);
      discardPlayer(player);
      try { windowHandlers.onPlaybackRejected?.(message); } catch { /* The player is already closed. */ }
    };
  }
  let session: string | null = null;
  // Read before recordPlayback overwrites it: a rewound resume keeps persisting the
  // saved point until playback passes it, so reopening never walks it backwards.
  const resumeAnchor = createResumeAnchor(start, relPath ? getResumePoint(getProgress(relPath)) : 0);
  let settingsReady = false;
  let observing = true;
  const bandwidthOwner = {};
  let bufferSeconds: number | undefined;
  let cacheEof = false;
  let buffering = false;
  let lowBuffer = false;
  let playbackActive = false;
  let firstFrameTraced = false;
  const updateDownloadHold = () => {
    lowBuffer = bufferSeconds !== undefined && bufferSeconds < (lowBuffer ? 6 : 3);
    holdDownloadsForPlayback(bandwidthOwner,
      observing && playbackActive && (buffering || (!cacheEof && lowBuffer)));
  };
  const savedSettings = relPath ? readMoviePlaybackSettings(relPath) : {};
  // The picture this movie was last shown with; neutral unless the viewer adjusted it.
  let picture: PictureSettings = { ...NEUTRAL_PICTURE, ...savedSettings.picture };
  // The latest track list, and waiters for a list that satisfies them.
  let tracks: OverlayTrack[] = [];
  const trackWaiters = new Set<() => void>();
  const sidecarByTitle = new Map(subtitles.map((sub) => [sub.title.toLowerCase(), sub.name]));
  const knownTracks = (): KnownTrack[] => tracks.map((t) => t.type === "sub" && t.external && t.title
    ? { ...t, externalName: sidecarByTitle.get(t.title.toLowerCase()) } : t);
  const setTracks = (list: OverlayTrack[]) => {
    tracks = list;
    for (const check of [...trackWaiters]) check();
  };
  // Ask the player directly: a track-list change can arrive before file-loaded, when it is not forwarded.
  const refreshTracks = async () => {
    try {
      const list = player.proc instanceof NativePlayerSession
        ? (await player.proc.getStatus(player.abort.signal)).tracks
        : parseMpvTrackList(player.windows
          ? (await player.windows.ipc.command(["get_property", "track-list"], RESTORE_TIMEOUT_MS, player.abort.signal)).data
          : await requestMpv(player.socketPath, ["get_property", "track-list"], RESTORE_TIMEOUT_MS, player.abort.signal));
      if (list?.length) setTracks(list);
    } catch { /* Status updates still deliver the list. */ }
  };
  const waitForTracks = (done: (list: KnownTrack[]) => boolean, timeoutMs: number) => new Promise<void>((resolve) => {
    const check = () => {
      if (observing && !done(knownTracks())) return;
      clearTimeout(timer);
      trackWaiters.delete(check);
      resolve();
    };
    const timer = setTimeout(() => { trackWaiters.delete(check); resolve(); }, timeoutMs);
    timer.unref();
    trackWaiters.add(check);
    check();
  });
  // Track choices are remembered from this time on, compared with the last values seen.
  let trackMemoryFrom = Infinity;
  const seenTrack: { audio?: string; sub?: string } = {};
  const setTrack = async (type: "audio" | "sub", id: string) => {
    if (player.proc instanceof NativePlayerSession) {
      const value = id === "auto" || id === "no" ? id : Number(id);
      await (type === "audio" ? player.proc.setAudioTrack(value) : player.proc.setSubtitleTrack(value));
    } else {
      await sendPlayerCommand(player, ["set_property", type === "audio" ? "aid" : "sid", id], { timeoutMs: RESTORE_TIMEOUT_MS });
      if (type === "audio" && id !== "no" && id !== "auto") {
        // Work around mpv#18869 / mpv#18365: force a demuxer seek after switching audio tracks
        // so DV Profile 7 / TrueHD MKVs do not go silent until the read-ahead drains.
        const pos = player.playback?.positionSec;
        if (typeof pos === "number" && Number.isFinite(pos) && pos >= 0) {
          await sendPlayerCommand(player, ["drop-buffers"]).catch(() => {});
          await sendPlayerCommand(player, ["seek", pos, "absolute+exact"]).catch(() => {});
        }
      }
    }
  };
  const addSidecars = async () => {
    const proc = player.proc;
    // Register every Windows source first so their downloads overlap; mpv then opens them in order.
    const sources = subtitles.map((sub) => {
      try { return player.windows ? player.windows.broker.addSubtitle(sub.url) : sub.url; } catch { return null; }
    });
    for (const [index, sub] of subtitles.entries()) {
      const source = sources[index];
      if (!observing || !source) continue;
      try {
        if (proc instanceof NativePlayerSession) await proc.addSubtitle(source, sub.title, sub.lang);
        else await sendPlayerCommand(player, ["sub-add", source, "auto", sub.title, ...(sub.lang ? [sub.lang] : [])],
          { timeoutMs: SUBTITLE_ADD_TIMEOUT_MS, slow: true });
      } catch (error) {
        diagnosticLog("app", `[playback] ${new Date().toISOString()} sidecar subtitle not added: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  const restoreSettings = async () => {
    const settings = { subScale: 1, subBrightness: 100, ...savedSettings };
    try {
      if (!observing) return;
      // Usually already applied before loadfile; this covers players that load from their argv.
      // Rendering preferences are cosmetic: a player that rejects them still restores tracks.
      await syncVideoQuality(player).catch(() => {});
      if (!observing) return;
      await applyPicture(player, picture).catch(() => {});
      await syncDebugOptions(player).catch(() => {});
      if (player.proc instanceof NativePlayerSession) {
        if (!observing) return;
        await player.proc.setSubScale(settings.subScale);
        if (!observing) return;
        await player.proc.setSubBrightness(settings.subBrightness);
      } else {
        if (!observing) return;
        if (!player.windows?.native) {
          await sendPlayerCommand(player, ["script-message", "lumex-sub-scale", String(settings.subScale)], { timeoutMs: RESTORE_TIMEOUT_MS });
          if (!observing) return;
        }
        await sendPlayerCommand(player, ["set_property", "sub-scale", settings.subScale], { timeoutMs: RESTORE_TIMEOUT_MS });
        if (!player.windows?.native && observing) {
          await sendPlayerCommand(player, ["script-message", "lumex-sub-brightness", String(settings.subBrightness)], { timeoutMs: RESTORE_TIMEOUT_MS });
        }
      }
      await refreshTracks();
      await waitForTracks((list) => list.length > 0, 2000);
      if (!observing) return;
      await syncWindowsDolbyVision(player).catch((error) => {
        diagnosticLog("app", `[playback] ${new Date().toISOString()} Dolby Vision base layer not selected: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (!observing) return;
      // A remembered audio track that is gone leaves the language preference (alang) in charge.
      const audio = resolveTrackChoice(knownTracks(), "audio", settings.audio);
      if (audio !== undefined) await setTrack("audio", audio);
      if (subtitles.length) {
        await addSidecars();
        await refreshTracks();
        // The macOS helper adds sidecars asynchronously. Wait longer only when one of them is the remembered track.
        await waitForTracks((list) => subtitles.every((sub) => list.some((t) => t.externalName === sub.name)),
          settings.subtitle?.external ? SUBTITLE_ADD_TIMEOUT_MS : 3000);
      }
      if (!observing) return;
      const legacy = settings.subtitleTrack;
      const sid = resolveTrackChoice(knownTracks(), "sub", settings.subtitle)
        ?? (!settings.subtitle && legacy && (legacy === "no" || tracks.some((t) => t.type === "sub" && String(t.id) === legacy)) ? legacy : "auto");
      // Setting sid also resets a choice a reused player carried over from the previous movie.
      await setTrack("sub", sid);
      settingsReady = observing;
      trackMemoryFrom = Date.now() + TRACK_MEMORY_GRACE_MS;
    } catch { /* Leave saved preferences intact if restoration fails. */ }
  };
  const rememberSettings = (status: Partial<HelperStatus>) => {
    if (status.tracks) setTracks(status.tracks);
    // Status updates repeat the selected tracks; only a change can be the viewer's choice.
    const changed: Array<["audio" | "sub", string]> = [];
    for (const [type, id] of [["audio", status.audioTrack], ["sub", status.subtitleTrack]] as const) {
      if (id === undefined || id === seenTrack[type]) continue;
      seenTrack[type] = id;
      changed.push([type, id]);
    }
    // Track what the player shows even before restore finishes, so a later apply diffs correctly.
    for (const key of PICTURE_KEYS) {
      const value = status[key];
      if (value !== undefined) player.picture = { ...NEUTRAL_PICTURE, ...player.picture, [key]: value };
    }
    const target = player.playback?.path || relPath;
    if (!settingsReady || !observing || !target || player.ended) return;
    const patch: Parameters<typeof saveMoviePlaybackSettings>[1] = {};
    if (status.subScale !== undefined) patch.subScale = status.subScale;
    if (status.subBrightness !== undefined) patch.subBrightness = status.subBrightness;
    const nextPicture = { ...picture };
    for (const key of PICTURE_KEYS) {
      const value = status[key];
      if (value !== undefined) nextPicture[key] = value;
    }
    if (PICTURE_KEYS.some((key) => nextPicture[key] !== picture[key])) {
      picture = nextPicture;
      patch.picture = picture;
    }
    for (const [type, id] of Date.now() < trackMemoryFrom ? [] : changed) {
      const choice = describeTrack(knownTracks(), type, id);
      if (choice) patch[type === "audio" ? "audio" : "subtitle"] = choice;
    }
    if (Object.keys(patch).length) saveMoviePlaybackSettings(target, patch);
  };
  player.playback = {
    id: randomUUID(),
    path: relPath || "",
    title: title || relPath || "Movie",
    status: "opening",
    positionSec: start,
    durationSec: null,
    controllable: false,
  };
  const externalOverlay = !(player.proc instanceof NativePlayerSession) && !player.windows?.native && usesGpuPlayerOverlay()
    ? playerOverlay.attachExternalMpv(
        {
          sendMpvCommand: (command) => sendPlayerCommand(player, command),
          getMpvProperty: player.windows
            ? (name) => player.windows!.ipc.command(["get_property", name], 2000, player.abort.signal).then((r) => (r as { data?: unknown })?.data)
            : undefined,
          quitApp: () => quitApp(),
          closePlayer: () => discardPlayer(player),
        },
        { relPath, title }
      )
    : null;
  if (player.proc instanceof NativePlayerSession) {
    playerOverlay.attachNativeSession(player.proc, { relPath, title, quitApp: () => quitApp() });
  }
  return new Promise((resolve, reject) => {
    const timeoutMs = player.proc instanceof NativePlayerSession || mode !== "reused" ? 5000 : 750;
    const timer = setTimeout(() => reject(new Error("mpv observer timed out")), timeoutMs);
    timer.unref();
    const callbacks = {
      volume: savePlaybackVolume,
      settings: rememberSettings,
      ...(networkPlayback ? {
        cache: (seconds: number | undefined, eof: boolean) => {
          bufferSeconds = seconds;
          cacheEof = eof;
          updateDownloadHold();
        },
        buffering: (waiting: boolean) => {
          buffering = waiting;
          updateDownloadHold();
        },
      } : {}),
      quitRequested: () => quitApp(),
      playerRestored: () => {
        try { windowHandlers.onPlayerRestored?.(); } catch { /* Window changes must not interrupt playback. */ }
      },
      ready: () => { clearTimeout(timer); resolve(); },
      restarted: () => {
        if (firstFrameTraced) return;
        firstFrameTraced = true;
        tracePlayback(`mpv ${mode} playback started (first playback-restart) in ${Math.round(performance.now() - started)}ms`);
        player.windows?.broker.traceStats("at first playback-restart");
      },
      loaded: () => {
        tracePlayback(`mpv ${mode} file loaded in ${Math.round(performance.now() - started)}ms`);
        player.windows?.broker.traceStats("at file-loaded");
        void restoreSettings();
        onLoaded();
        if (player.proc instanceof NativePlayerSession) void player.proc.focus().catch(() => {});
        else focusPlayerWindow(playerPid(player));
        if (relPath) session = recordPlayback(relPath, title || relPath, resumeAnchor.startPosition);
      },
      progress: (position: number, duration: number | null, ended: boolean, final: boolean) => {
        if (relPath && session) savePlaybackProgress(relPath, session, resumeAnchor.persist(position, ended), duration, ended, final);
      },
      state: (state: { positionSec: number; durationSec: number | null; paused: boolean; connected: boolean; loaded: boolean; ended: boolean }) => {
        if (!player.playback) return;
        player.playback.positionSec = state.positionSec;
        player.playback.durationSec = state.durationSec;
        player.playback.status = !state.loaded ? "opening" : state.paused ? "paused" : "playing";
        player.playback.controllable = state.connected && state.loaded && !state.ended;
        player.ended = state.ended;
        playbackActive = networkPlayback && state.connected && !state.paused && !state.ended;
        updateDownloadHold();
        if (state.ended) player.windows?.broker.releaseSource();
      },
      ...(externalOverlay ? {
        overlay: externalOverlay.updateState,
        toggleStats: externalOverlay.toggleStats,
      } : {}),
    };
    const stopBase = player.proc instanceof NativePlayerSession
      ? player.proc.observe(callbacks)
      : observePlayback(player.socketPath, callbacks, undefined, player.windows?.ipc);
    player.stopObserving = () => {
      observing = false;
      holdDownloadsForPlayback(bandwidthOwner, false);
      settingsReady = false;
      stopBase();
      externalOverlay?.detach();
    };
  });
}

interface PlayerLaunchOptions {
  mpvBin: string;
  native: boolean;
  windows: boolean;
  windowsNative: ReturnType<typeof nativeWindowsPlayer>;
  supportsIpc: boolean;
  url: string;
  title?: string;
  start: number;
  audioLanguage?: string;
  hidden?: boolean;
}

function buildPlayerLaunch({ mpvBin, native, windows, windowsNative, supportsIpc, url, title, start, hidden, audioLanguage = "en" }: PlayerLaunchOptions) {
  const appDir = path.resolve(__dirname, "../..");
  // mpv opens this file itself, so packaged launches must use the unpacked path.
  const assetRoot = path.basename(appDir) === "app.asar" ? `${appDir}.unpacked` : appDir;
  const controls = path.join(assetRoot, "assets", "lumex-controls.lua");
  const hasControls = !native && !windowsNative && supportsIpc && fs.existsSync(controls);
  const gpuOverlay = usesGpuPlayerOverlay();
  const overlayOptArgs = gpuOverlay ? ["--script-opts-append=lumex_overlay=1"] : [];
  const windowArgs = windows
    ? ["--title-bar=no", "--window-dragging=yes"]
    : process.platform === "darwin" ? ["--border=yes", "--title-bar=yes", "--window-dragging=yes"] : [];
  const controlsArgs = hasControls
    ? ["--osc=no", "--osd-bar=no", ...overlayOptArgs, ...(windows ? [] : [`--script=${controls}`]), ...windowArgs]
    : [];
  const titleArgs = [
    ...(title ? [`--force-media-title=${title}`] : []),
    ...(windowsNative ? [] : ["--title=${?media-title:${media-title}}${!media-title:Lumex}"]),
  ];
  // Never expose loopback stream bearer tokens in external mpv process argv; send via IPC once ready.
  const loadViaIpc = !native && supportsIpc &&
    (windows || (isLoopbackHttpUrl(url) && /\/stream\/[A-Za-z0-9_-]+/.test(url)));
  const volume = readPlaybackVolume();
  const volumeArgs = volume === undefined ? [] : [`--volume=${volume}`];
  // The native Windows player stays hidden until Lumex sends lumex-native-show.
  const hiddenArgs = hidden && windowsNative ? ["--lumex-start-hidden=yes"] : [];
  // Diagnostic overrides mpv only reads when it creates the video output (Windows only, opt-in).
  const debugArgs = windowsNative ? debugLaunchArgs() : [];
  const bufferArgs = [
    "--cache=yes", "--cache-on-disk=no", "--cache-secs=50", "--demuxer-readahead-secs=50",
    // mpv limits rewind by bytes. 192 MiB holds about 30 seconds at 54 Mbps.
    "--demuxer-max-bytes=512MiB", "--demuxer-max-back-bytes=192MiB", "--demuxer-donate-buffer=no",
  ];
  const args = supportsIpc
    ? [...MPV_SAFETY_ARGS, `--alang=${audioLanguage}`, "--aid=auto", "--sub-font=Inter", `--sub-fonts-dir=${path.join(assetRoot, "assets", "fonts")}`, ...volumeArgs, "--hwdec=auto-safe", ...bufferArgs, ...debugArgs, "--idle=yes", ...(windowsNative ? [] : ["--fullscreen", "--ontop=no", "--keepaspect-window=no", "--autofit-larger=70%x70%"]), ...controlsArgs, ...titleArgs, ...hiddenArgs, ...(start > 0 ? [`--start=${start}`] : []), "--resume-playback=no", "--demuxer-mkv-subtitle-preroll=yes", "--demuxer-mkv-subtitle-preroll-secs=4", ...(loadViaIpc ? [] : ["--", url])]
    : [`--mpv-alang=${audioLanguage}`, "--mpv-aid=auto", url];
  return {
    args,
    assetDir: path.join(assetRoot, "assets"),
    windowsControls: windows && hasControls ? controls : "",
    loadViaIpc,
  };
}

// A hidden Windows player, so a movie does not wait for the sandboxed player to start. One is
// kept ready in the background between movies; otherwise Play starts one while the resume/HDR
// prompt is open and closes it after this delay if it goes unused.
const PRESTARTED_PLAYER_MS = 120_000;
let prestartedPlayer: { player: Player; timer?: NodeJS.Timeout; keepWarm: boolean } | null = null;

/** Keep an idle hidden Windows player ready in the background (about 55 MiB). */
export function prewarmWindowsPlayer(): void {
  if (prestartedPlayer && isAlive(prestartedPlayer.player)) {
    clearTimeout(prestartedPlayer.timer);
    prestartedPlayer.timer = undefined;
    prestartedPlayer.keepWarm = true;
    return;
  }
  startHiddenWindowsPlayer(true);
}

/** Start a hidden Windows player for a Play that may still be cancelled. */
export function prestartWindowsPlayer(): void {
  startHiddenWindowsPlayer(false);
}

function startHiddenWindowsPlayer(keepWarm: boolean): void {
  if (!usesWindowsPlayerSandbox()) return;
  if (prestartedPlayer && isAlive(prestartedPlayer.player)) return;
  discardPrestartedPlayer(true);
  // A running player is reused instead.
  if ([...activePlayers].some(isAlive) || activeLaunches > 0) return;
  const windowsNative = nativeWindowsPlayer();
  if (!windowsNative || !fs.existsSync(windowsNative.executable) || !fs.existsSync(windowsNative.library)) return;
  try {
    const launch = buildPlayerLaunch({
      mpvBin: windowsNative.executable, native: false, windows: true, windowsNative,
      supportsIpc: true, url: "", start: 0, hidden: true,
    });
    const player = createPlayer(windowsNative.executable, launch.args, true, "", launch.assetDir, launch.windowsControls, undefined, windowsNative.library);
    const timer = keepWarm ? undefined
      : setTimeout(() => { if (prestartedPlayer?.player === player) discardPrestartedPlayer(true); }, PRESTARTED_PLAYER_MS);
    timer?.unref();
    prestartedPlayer = { player, timer, keepWarm };
    player.proc.once("exit", () => {
      if (prestartedPlayer?.player !== player) return;
      clearTimeout(prestartedPlayer.timer);
      prestartedPlayer = null;
    });
    tracePlayback(keepWarm ? "background hidden windows player started" : "hidden windows player started");
  } catch (error) {
    diagnosticLog("app", `[playback] ${new Date().toISOString()} hidden player start failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Close a hidden player started for a play that was cancelled or failed; a background one stays ready. */
export function discardPrestartedPlayer(includeBackground = false): void {
  if (!prestartedPlayer || (prestartedPlayer.keepWarm && !includeBackground)) return;
  const { player, timer } = prestartedPlayer;
  prestartedPlayer = null;
  clearTimeout(timer);
  discardPlayer(player);
}

function takePrestartedPlayer(mpvBin: string): Player | null {
  if (!prestartedPlayer) return null;
  const { player, timer } = prestartedPlayer;
  prestartedPlayer = null;
  clearTimeout(timer);
  if (isAlive(player) && player.bin === mpvBin && player.windows) return player;
  discardPlayer(player);
  return null;
}

let launchQueue: Promise<unknown> = Promise.resolve();
export function launchPlayer(...args: Parameters<typeof launchPlayerInternal>): Promise<LaunchPlayerResult> {
  const result = launchQueue.then(() => launchPlayerInternal(...args));
  launchQueue = result.catch(() => {});
  return result;
}
/**
 * `sourceCheck` is a header check still in flight for `url`. The macOS helper starts while it runs,
 * but no player receives the URL until it passes.
 */
async function launchPlayerInternal(
  url: string, relPath?: string, title?: string, onLoaded?: () => void, startOverride?: number, audioLanguage = "en",
  subtitles: readonly PlayerSubtitle[] = [], sourceCheck?: Promise<void>,
): Promise<LaunchPlayerResult> {
  const native = usesNativeMacPlayer();
  const windows = usesWindowsPlayerSandbox();
  const windowsNative = windows ? nativeWindowsPlayer() : null;
  const mpvBin = native ? nativeMacPlayerPath() : windowsNative?.executable ?? getResolvedBins().mpv;
  if (!mpvBin) return { ok: false, error: "mpv was not found. Install mpv or place mpv.exe in the app folder." };
  if (windowsNative && (!fs.existsSync(windowsNative.executable) || !fs.existsSync(windowsNative.library))) {
    return { ok: false, error: "The Windows native player is missing. Launch Lumex with npm run dev:win-player." };
  }
  const started = performance.now();
  let notifiedLoaded = false;
  const notifyLoaded = () => {
    if (notifiedLoaded) return;
    notifiedLoaded = true;
    try { onLoaded?.(); } catch { /* Window changes must not interrupt playback. */ }
    try { windowHandlers.onPlaybackLoaded?.(); } catch { /* Window changes must not interrupt playback. */ }
  };
  activeLaunches += 1;
  try {
    if (process.env.LUMEX_STRICT_LOCAL_STREAMS === "1" && path.isAbsolute(url)) {
      await validateLocalPlaybackStreams(url);
    }
    const start = startOverride ?? (relPath ? getResumeStart(getProgress(relPath)) : 0);
    const supportsIpc = windows || !path.basename(mpvBin).toLowerCase().includes("iina");
    const nextScope = resolveSandboxScope(url);
    const networkPlayback = /^https?:\/\//i.test(url);
    if (sourceCheck) {
      // A movie that is already open is reused instead.
      if (native && nextScope.kind === "loopback" && nextScope.port && ![...activePlayers].some(isAlive)) {
        prewarmNativePlayer(nextScope.port);
      }
      await sourceCheck;
      tracePlayback(`remote header check passed after ${Math.round(performance.now() - started)}ms`);
    }
    if (native && prewarmedPlayer && isAlive(prewarmedPlayer) && prewarmedPlayer.bin === mpvBin &&
        canReuseSandboxScope(prewarmedPlayer.sandboxScope, nextScope) &&
        prewarmedPlayer.proc instanceof NativePlayerSession) {
      const warm = prewarmedPlayer;
      const warmProc = warm.proc as NativePlayerSession;
      prewarmedPlayer = null;
      activePlayers.add(warm);
      try {
        await trackPlayback(warm, relPath, title, start, started, "reused", notifyLoaded, networkPlayback, subtitles);
        await prepareRendering(warm, relPath);
        await warmProc.load(url, title || relPath || "Movie", start, warm.abort.signal, audioLanguage);
        return { ok: true, pid: warmProc.pid ?? undefined };
      } catch {
        discardPlayer(warm);
      }
    }
    const current = [...activePlayers].find(isAlive);
    const prestarted = windows ? takePrestartedPlayer(mpvBin) : null;
    if (prestarted && current) discardPlayer(prestarted);
    else if (prestarted) {
      prestarted.windows!.broker.validate(url);
      activePlayers.add(prestarted);
      try {
        await prestarted.windows!.ready;
        tracePlayback(`hidden windows player ready after ${Math.round(performance.now() - started)}ms`);
        await trackPlayback(prestarted, relPath, title, start, started, "prestarted", notifyLoaded, networkPlayback, subtitles);
        await sendPlayerCommand(prestarted, ["set_property", "options/start", mpvStartOption(start)]);
        await sendPlayerCommand(prestarted, ["set_property", "options/force-media-title", title || ""]);
        await sendPlayerCommand(prestarted, ["set_property", "options/alang", audioLanguage]);
        // A background player may have started before the volume last changed.
        const volume = readPlaybackVolume();
        if (volume !== undefined) await sendPlayerCommand(prestarted, ["set_property", "volume", volume]);
        const source = prestarted.windows!.broker.select(url);
        preloadSubtitles(prestarted, subtitles);
        await prepareRendering(prestarted, relPath);
        await sendPlayerCommand(prestarted, ["script-message", "lumex-native-show"]);
        // Hand focus over now rather than at file-loaded, so the loading player is in front of the library.
        focusPlayerWindow(playerPid(prestarted));
        await sendPlayerCommand(prestarted, ["loadfile", source, "replace"]);
        tracePlayback(`loadfile accepted by hidden player after ${Math.round(performance.now() - started)}ms`);
        return { ok: true, pid: playerPid(prestarted) };
      } catch (error) {
        diagnosticLog("app", `[playback] ${new Date().toISOString()} hidden player could not load: ${error instanceof Error ? error.message : String(error)}`);
        discardPlayer(prestarted);
      }
    }
    if (current && supportsIpc && current.bin === mpvBin &&
        (current.windows || canReuseSandboxScope(current.sandboxScope, nextScope))) {
      // Source rejection must reach the caller without discarding a healthy player.
      current.windows?.broker.validate(url);
      try {
        if (current.proc instanceof NativePlayerSession) {
          await current.proc.stop(current.abort.signal);
          await trackPlayback(current, relPath, title, start, started, "reused", notifyLoaded, networkPlayback, subtitles);
          await prepareRendering(current, relPath);
          await current.proc.load(url, title || relPath || "Movie", start, current.abort.signal, audioLanguage);
          return { ok: true, pid: current.proc.pid };
        }
        current.windows?.broker.releaseSource();
        await sendPlayerCommand(current, ["stop"]);
        await trackPlayback(current, relPath, title, start, started, "reused", notifyLoaded, networkPlayback, subtitles);
        await sendPlayerCommand(current, ["set_property", "options/start", mpvStartOption(start)]);
        await sendPlayerCommand(current, ["set_property", "options/force-media-title", title || ""]);
        await sendPlayerCommand(current, ["set_property", "options/alang", audioLanguage]);
        await sendPlayerCommand(current, ["set_property", "options/aid", "auto"]);
        const source = current.windows?.broker.select(url) ?? url;
        preloadSubtitles(current, subtitles);
        await prepareRendering(current, relPath);
        await sendPlayerCommand(current, ["loadfile", source, "replace"]);
        tracePlayback(`loadfile accepted by reused player after ${Math.round(performance.now() - started)}ms`);
        await sendPlayerCommand(current, ["set_property", "pause", false]);
        return { ok: true, pid: playerPid(current) };
      } catch { discardPlayer(current); }
    } else if (current) { discardPlayer(current); }
    const launch = buildPlayerLaunch({ mpvBin, native, windows, windowsNative, supportsIpc, url, title, start, audioLanguage });
    const player = createPlayer(
      mpvBin,
      launch.args,
      supportsIpc,
      url,
      launch.assetDir,
      launch.windowsControls,
      native ? { url, title: title || relPath || "Movie", start, audioLanguage } : undefined,
      windowsNative?.library,
    );
    if (!await player.spawned || !isAlive(player)) return { ok: false, error: "Failed to launch media player" };
    activePlayers.add(player);
    if (player.windows) {
      try {
        await player.windows.ready;
        tracePlayback(`windows player ready for commands after ${Math.round(performance.now() - started)}ms`);
        await trackPlayback(player, relPath, title, start, started, "cold", notifyLoaded, networkPlayback, subtitles);
        tracePlayback(`player property observers registered after ${Math.round(performance.now() - started)}ms`);
        const source = player.windows.broker.select(url);
        preloadSubtitles(player, subtitles);
        await prepareRendering(player, relPath);
        await sendPlayerCommand(player, ["loadfile", source, "replace"]);
        tracePlayback(`loadfile accepted after ${Math.round(performance.now() - started)}ms`);
      } catch (error) {
        discardPlayer(player);
        throw error;
      }
    } else if (supportsIpc) {
      // Cold starts must not wait for IPC; observation keeps retrying independently.
      const tracking = trackPlayback(player, relPath, title, start, started, "cold", notifyLoaded, networkPlayback, subtitles);
      if (launch.loadViaIpc) {
        void tracking
          .then(() => prepareRendering(player, relPath))
          .then(() => sendPlayerCommand(player, ["loadfile", url, "replace"]))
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
    return { ok: true, pid: playerPid(player) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    diagnosticLog("app", `[playback] ${new Date().toISOString()} launchPlayer failed: ${message}`);
    return { ok: false, error: message };
  } finally {
    activeLaunches -= 1;
    if (activeLaunches === 0 && activePlayers.size === 0) {
      try { windowHandlers.onPlaybackClosed?.(); } catch { /* Window changes must not interrupt cleanup. */ }
    }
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

/** Reopening Lumex also brings back its current movie, without starting playback. */
export async function restoreActivePlayerWindows(): Promise<void> {
  await Promise.all(getActivePlayback().filter((playback) => playback.controllable)
    .map((playback) => controlPlayback(playback.id, "focus")));
}

/**
 * Saves the high-quality rendering preference. It applies from the next movie: changing it while
 * one plays would stall the picture while mpv rebuilds its shaders.
 */
export function setHighQualityVideo(high: boolean): void {
  saveHighQualityVideo(high);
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
  if (action === "focus") command = player.windows?.native
    ? ["script-message", "lumex-native-restore"]
    : ["set_property", "window-minimized", false];
  else if (action === "toggle-pause") command = ["cycle", "pause"];
  else if (action === "stop") command = ["quit"];
  else if (action === "seek" && typeof positionSec === "number" && Number.isFinite(positionSec) && positionSec >= 0) {
    command = ["seek", Math.min(positionSec, player.playback.durationSec ?? positionSec), "absolute"];
  } else return { ok: false, error: "Invalid player control" };
  try {
    await sendPlayerCommand(player, command);
    if (action === "focus") {
      focusPlayerWindow(playerPid(player));
      if (!player.windows?.native) {
        await sendPlayerCommand(player, ["set_property", "ontop", true]);
        await sendPlayerCommand(player, ["set_property", "ontop", false]);
      }
    }
    return { ok: true };
  }
  catch (err) {
    if (action === "stop" && !isAlive(player)) return { ok: true };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function stopAllPlayers(): void {
  discardPrestartedPlayer(true);
  playerOverlay.detach();
  for (const player of activePlayers) discardPlayer(player);
  if (prewarmedPlayer) {
    const warm = prewarmedPlayer;
    prewarmedPlayer = null;
    discardPlayer(warm);
  }
}

/** Stops players that were asked to start partway into `relPath`. True when one was stopped. */
export function stopResumedPlayback(relPath: string): boolean {
  let stopped = false;
  for (const player of activePlayers) {
    if (player.playback?.path === relPath && !player.ended && (player.startSec ?? 0) > 1) {
      discardPlayer(player);
      stopped = true;
    }
  }
  return stopped;
}

/** Stop only the player affected by a failed stream, including one still opening. */
export function stopFailedPlayback(relPath: string): boolean {
  let stopped = false;
  for (const player of activePlayers) {
    if (player.playback?.path === relPath) { discardPlayer(player); stopped = true; }
  }
  return stopped;
}
