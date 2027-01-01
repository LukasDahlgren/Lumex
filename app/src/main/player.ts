import { validateLocalPlaybackStreams } from "./media";
import { MPV_SAFETY_ARGS } from "./media-safety";
import { playbackMemoryPlan } from "./playback-memory";
import { diagnosticLog } from "./diagnostic-log";
import { isPlaybackProfiling, isPlaybackTraceEnabled, tracePlayback } from "./playback-trace";
import type { ChildProcess } from "child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getProgress, recordPlayback, savePlaybackProgress } from "./cloud-sync";
import { getOverride, setMovieMarkers } from "./store";
import { PlaybackSkipController, type SkipPlayerAdapter, type UpNextDisplayState } from "./playback-skip";
import { buildUpNextItemsForPath, fetchUpNextPosterBase64, toPlayerUpNextCards, type UpNextItem } from "./up-next";
import {
  describeTrack,
  initialTracks,
  type InitialTracks,
  type MoviePlaybackSettings,
  KnownTrack,
  type NamedTrack,
  onTrackNamesChange,
  readMoviePlaybackSettings,
  resolveTrackChoice,
  resolveTrackNames,
  saveMoviePlaybackSettings,
  saveTrackName,
  describeEmbeddedSubtitle,
  resolveEmbeddedSubtitle,
  type EmbeddedSubtitle,
} from "./movie-playback-settings";
import type { HelperStatus } from "./native-mac-player";
import { createResumeAnchor, getResumePoint, getResumeStart } from "./resume-position";
import { readSubtitleAppearance, saveSubtitleAppearance, SUBTITLE_STYLE_ARGS, type SubtitleAppearance } from "./subtitle-appearance";
import { SUBTITLE_POSITION_MAX } from "./subtitle-position";
import { selectDefaultAudioTrack, selectDefaultSubtitleTrack } from "./track-policy";
import { readPlaybackVolume, savePlaybackVolume } from "./playback-volume";
import { HIGH_QUALITY_OPTIONS, readHighQualityVideo, saveHighQualityVideo } from "./video-picture";
import { debugLaunchArgs, readDebugOptions } from "./video-debug-options";
import { observePlayback, parseMpvTrackList } from "./playback-ipc";
import { holdDownloadsForPlayback } from "./playback-bandwidth";
import { hasShaderCache, saveShaderCache, shaderCacheKey, trimShaderCache } from "./player-shader-cache";
import { launchShaderWarmup, launchWindowsPlayer, nativeWindowsPlayer, usesWindowsPlayerSandbox } from "./windows-player";
import { cachedDolbyVisionProfile } from "./rclone/prefetch";
import { focusPlayerWindow } from "./player-focus";
import { NativePlayerSession, usesNativeMacPlayer, nativeMacPlayerPath } from "./native-mac-player";
import { pushRemoteConnection } from "./remote-connection";
import { canonicalizePath, createShortSocketDir, extractLoopbackPort } from "./sandbox";
import type { ActivePlayback, OverlayStats, OverlayTrack, PlaybackAction, RemotePlaybackConnection } from "../shared/types";
import { summarizeVoPasses, type ProfilePlayer } from "./profile-sampler";

/** What a movie streamed from a remote host adds to playback. */
export interface RemotePlaybackOptions {
  /** Resolves the stream URL for a quality; only present when the host can convert the movie. */
  urlForQuality?: (quality: string, startSec?: number) => string | null;
  /** The quality to start in; only the macOS player can start in anything but "original". */
  startQuality?: string;
  /** Whether the host can serve a quality now. */
  checkQuality?: (quality: string, startSec?: number, signal?: AbortSignal) => Promise<boolean>;
  /** The viewer picked this quality in the player's menu, and it loaded. */
  onQualityPicked?: (quality: string) => void;
  /** The movie's own text subtitles, added to the player in a converted quality. */
  embeddedSubtitles?: readonly (EmbeddedSubtitle & { url: string })[];
  /** Live link to the host, shown in the player's info popup. */
  connection?: () => RemotePlaybackConnection;
  /** Names the host's library gives this movie's embedded tracks. */
  trackNames?: readonly NamedTrack[];
}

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
  windows?: ReturnType<typeof launchWindowsPlayer>;
  sandboxScope: PlayerSandboxScope;
  spawned: Promise<boolean>;
  abort: AbortController;
  disposed: boolean;
  dispose: () => void;
  stopObserving?: () => void;
  releaseStreams?: () => void;
  playback?: ActivePlayback;
  /** Where this playback was asked to start, in seconds. */
  startSec?: number;
  ended?: boolean;
  /** The high-quality rendering preference this player last applied. */
  highQuality?: boolean;
  /** Diagnostic rendering overrides this player has (see video-debug-options.ts). */
  debugOptions?: Map<string, string>;
  /** Set when other settings may have replaced the overrides, so they are all sent again. */
  debugResend?: boolean;
  /** Windows: the current movie plays its Dolby Vision base layer only (see syncWindowsDolbyVision). */
  dolbyVisionDropped?: boolean;
  /** Skip Intro / Skip Credits and in-player Up Next state for the current movie. */
  skip?: PlaybackSkipController;
  /** Current movie's Up Next items mapped by opaque card ID (paths stay in main only). */
  upNextItems?: Map<string, UpNextItem>;
  /** Incremented on each Up Next open/movie switch so stale poster fetches never leak. */
  upNextToken?: number;
  /** Guards against double-triggering an Up Next selection while the next movie loads. */
  upNextSelecting?: boolean;
  /** The viewer closed from credits/Up Next: the final save records the movie as finished. */
  finishing?: boolean;
  /** Active remote-host quality switching state (undefined for local / direct Drive playback). */
  remoteQuality?: {
    enabled: boolean;
    quality: string;
    urlForQuality: (quality: string, startSec?: number) => string | null;
    audioLanguage: string;
    switching?: boolean;
    /** Picked in the menu; remembered once it plays. */
    picked?: string;
  };
  /** This player has shown a remote host, so every local or Drive movie after it clears that. */
  remoteConnectionShown?: boolean;
  /** Stops the info popup's updates for the current movie. */
  stopRemoteConnection?: () => void;
}

const activePlayers = new Set<Player>();
let prewarmedPlayer: Player | null = null;
let quitApp = () => {};
let windowHandlers: {
  onPlaybackLoaded?: () => void;
  onPlaybackClosed?: () => void;
  onPlayerRestored?: () => void;
  onPlaybackRejected?: (message: string) => void;
  onPreloadEpisode?: (path: string) => () => void;
  /** The viewer picked a card from the in-player Up Next row (or EOF next-episode autoplay fired). */
  onPlayUpNext?: (relPath: string) => Promise<void> | void;
} = {};
let activeLaunches = 0;

/** "none" leaves mpv reading from the beginning; an explicit 0 makes it seek right after file-loaded. */
function mpvStartOption(start: number): string {
  return start > 0 ? String(start) : "none";
}

/** Pre-spawn an idle sandboxed macOS player scoped to the loopback stream port. */
export function prewarmNativePlayer(port: number): void {
  if (!usesNativeMacPlayer() || !Number.isInteger(port) || port <= 0 || port > 65535) return;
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
    const player = createPlayer(mpvBin, [], url, assetRoot, { url, title: "Lumex", start: 0, prewarm: true });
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
    return current.port !== undefined && current.port === next.port;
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
  if (!player.windows) throw new Error("mpv commands go to the Windows player only");
  await player.windows.ipc.command(command, timeoutMs, player.abort.signal, slow);
}

/**
 * Commands sent right after a movie loads. mpv's core can be busy for a few seconds then while it
 * compiles shaders for the first frame (longer with High quality video on a slow GPU), and a
 * timeout can skip remembered tracks, reject an early seek or trigger a replacement player.
 */
const FIRST_FRAME_TIMEOUT_MS = 10_000;

async function getPlayerProperty(player: Player, name: string): Promise<unknown> {
  if (!player.windows) throw new Error("mpv commands go to the Windows player only");
  return (await player.windows.ipc.command(["get_property", name], 3000, player.abort.signal)).data;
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
  await Promise.all([
    syncVideoQuality(player).catch(() => {}),
    syncDebugOptions(player).catch(() => {}),
  ]);
  // Windows: when the cached header already names the Dolby Vision profile, set the filter before
  // loadfile. Setting it after load (syncWindowsDolbyVision) reconfigures the video and re-reads the
  // start, about 0.5 s more on every profile 7 or 8 movie. Without a profile, a reused player must
  // not drop the next movie's metadata before mpv reports it.
  const profile = player.windows && relPath ? cachedDolbyVisionProfile(relPath) : undefined;
  const drop = profile === 7 || profile === 8;
  if (drop !== Boolean(player.dolbyVisionDropped) && !player.debugOptions?.has("vf")) {
    await sendPlayerCommand(player, ["set", "vf", drop ? DROP_DOLBY_VISION : ""]).then(() => {
      player.dolbyVisionDropped = drop;
      if (drop) tracePlayback(`Dolby Vision profile ${profile} from the cached header: base layer set before load`);
    }, () => {});
  }
  // The Windows player keeps the movie paused until this is cleared (or 8 s pass), so restoring
  // the remembered audio track or the Dolby Vision filter after load cannot interrupt playback.
  if (player.windows) await setSettingsPending(player, true);
}

async function setSettingsPending(player: Player, pending: boolean): Promise<void> {
  await sendPlayerCommand(player, ["set_property", "user-data/lumex-settings-pending", pending]).catch(() => {});
}

function createPlayer(
  bin: string,
  args: string[],
  url: string,
  assetRoot: string,
  native?: { url: string; title: string; start: number; prewarm?: boolean; audioLanguage?: string; tracks?: InitialTracks },
  windowsLibrary?: string,
): Player {
  // The macOS helper connects back to Lumex over this socket; the Windows player uses inherited pipes.
  const socketDir = native ? createShortSocketDir("gw-") : null;
  const socketPath = socketDir ? path.join(socketDir, "rpc.sock") : "";
  const sandboxScope = resolveSandboxScope(url);
  let proc: ChildProcess | NativePlayerSession;
  let windows: Player["windows"];
  try {
    if (native) {
      proc = new NativePlayerSession(socketPath, native.url, native.title, native.start, {
        prewarm: native.prewarm,
        audioLanguage: native.audioLanguage,
        tracks: native.tracks,
      });
      proc.on("quit-requested", () => quitApp());
    } else {
      windows = launchWindowsPlayer(bin, args, windowsLibrary!, assetRoot);
      proc = windows.proc;
    }
  } catch (error) {
    if (socketDir) {
      try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch { /* Best effort. */ }
    }
    throw error;
  }
  const player: Player = {
    bin, proc, windows, sandboxScope, abort: new AbortController(), disposed: false,
    // The macOS helper reads the preference from its environment before its first load.
    highQuality: proc instanceof NativePlayerSession ? proc.highQuality : undefined,
    spawned: new Promise<boolean>((resolve) => {
      proc.once("spawn", () => resolve(true));
      proc.once("error", () => resolve(false));
    }),
    dispose: () => {
      if (player.disposed) return;
      player.disposed = true;
      releasePlayerStreams(player);
      player.abort.abort();
      player.stopObserving?.();
      player.stopRemoteConnection?.();
      windows?.ipc.close();
      windows?.broker.close();
      const wasActive = activePlayers.delete(player);
      if (socketDir) {
        try { fs.unlinkSync(socketPath); } catch { /* The helper may already have removed the socket. */ }
        try { fs.rmdirSync(socketDir); } catch { /* Best effort. */ }
      }
      if (wasActive && activePlayers.size === 0 && activeLaunches === 0) {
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
  /** The viewer closed the player before the movie was handed to it. */
  cancelled?: boolean;
}

/**
 * What a remote movie opens with: its start quality, or the original when the host can't convert it now.
 * Asked before loading because a player that can't open a stream closes. Call it once the previous
 * movie's streams are released and the header check is done: reading the original ends a conversion.
 */
async function chooseRemoteStart(url: string, start: number, remote?: RemotePlaybackOptions, signal?: AbortSignal): Promise<{ url: string; quality: string }> {
  const quality = remote?.startQuality ?? "original";
  const converted = quality === "original" ? null : remote?.urlForQuality?.(quality, start);
  if (!converted) return { url, quality: "original" };
  const ready = await remote?.checkQuality?.(quality, start, signal) ?? true;
  tracePlayback(ready ? `remote start quality: ${quality}` : `remote start quality: ${quality} not available, starting in original`);
  return ready ? { url: converted, quality } : { url, quality: "original" };
}

/** How Lumex shows skip prompts and the in-player Up Next row in each native player. */
function skipAdapter(player: Player): SkipPlayerAdapter {
  const report = (what: string) => (error: unknown) => {
    if (!isAlive(player)) return;
    diagnosticLog("app", `[playback] ${new Date().toISOString()} ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  };
  return {
    showPrompt: (prompt) => {
      const kind = prompt?.kind ?? "none";
      const label = prompt?.label ?? "";
      if (player.proc instanceof NativePlayerSession) void player.proc.setSkipPrompt(kind, label, player.abort.signal).catch(report("skip prompt"));
      else if (player.windows) void sendPlayerCommand(player, ["script-message", "lumex-skip-prompt", kind, label]).catch(report("skip prompt"));
    },
    seek: (positionSec) => {
      if (player.proc instanceof NativePlayerSession) void player.proc.seek(positionSec, player.abort.signal).catch(report("skip seek"));
      else if (player.windows) void sendPlayerCommand(player, ["seek", positionSec, "absolute"]).catch(report("skip seek"));
    },
    showUpNext: (state: UpNextDisplayState | null) => {
      tracePlayback(state ? `up next row shown (${state.items.length} items${state.ended ? ", eof" : ""}${state.autoplaySec ? `, autoplay ${state.autoplaySec}s` : ""})` : "up next row hidden");
      const proc = player.proc;
      if (proc instanceof NativePlayerSession) {
        if (!state) {
          void proc.setUpNext({ visible: false }, player.abort.signal).catch(report("up next"));
        } else {
          void proc.setUpNext({
            visible: true,
            ended: state.ended,
            autoplaySec: state.autoplaySec,
            items: state.items,
          }, player.abort.signal).catch(report("up next"));
        }
      } else if (player.windows) {
        if (!state) {
          void sendPlayerCommand(player, ["script-message", "lumex-up-next", "hide"]).catch(report("up next"));
        } else {
          const args: string[] = [
            "script-message", "lumex-up-next", "show",
            state.ended ? "1" : "0",
            String(state.autoplaySec),
            String(state.items.length),
          ];
          for (const item of state.items) {
            args.push(item.id, item.kind, item.title, item.subtitle);
          }
          void sendPlayerCommand(player, args).catch(report("up next"));
        }
      }
    },
  };
}

function sendUpNextPoster(player: Player, id: string, base64: string): void {
  if (!isAlive(player)) return;
  if (player.proc instanceof NativePlayerSession) {
    void player.proc.setUpNextPoster(id, base64, player.abort.signal).catch(() => {});
  } else if (player.windows) {
    void sendPlayerCommand(player, ["script-message", "lumex-up-next-poster", id, base64]).catch(() => {});
  }
}

/** Shows the remote host's connection in the player's info popup; null removes it. */
async function sendRemoteConnection(player: Player, state: RemotePlaybackConnection | null): Promise<void> {
  if (player.proc instanceof NativePlayerSession) await player.proc.setRemoteConnection(state, player.abort.signal);
  else if (!state) await sendPlayerCommand(player, ["script-message", "lumex-remote-connection", "hide"]);
  else {
    await sendPlayerCommand(player, ["script-message", "lumex-remote-connection", "show", state.hostLabel, state.status,
      String(state.bitsPerSecond ?? ""), String(state.latencyMs ?? "")]);
  }
}

/** Saves a manual marker at the player's position; it syncs with the movie's override. */
function markPlayback(player: Player, kind: "intro-end" | "credits-start"): boolean {
  const target = player.playback?.path;
  const next = player.skip?.markHere(kind);
  if (!target || !next) return false;
  try {
    setMovieMarkers(target, next);
  } catch (error) {
    diagnosticLog("app", `[playback] ${new Date().toISOString()} marker not saved: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  if (player.playback) player.playback.markers = player.skip?.markers;
  return true;
}

/**
 * Closing from the Up Next row or credits ends the movie. Reaching the credits counts as having
 * watched it, on top of the usual rule (the end, or the last few minutes), because credits can be
 * longer than that: the final progress save is recorded like a played-out file (watched, no resume point).
 */
async function finishPlayback(player: Player): Promise<void> {
  if (player.skip?.reachedCredits || player.skip?.upNextVisible || player.ended) player.finishing = true;
  if (player.proc instanceof NativePlayerSession) await player.proc.quit(player.abort.signal);
  else await sendPlayerCommand(player, ["quit"]);
}

function releasePlayerStreams(player: Player): void {
  player.releaseStreams?.();
  player.releaseStreams = undefined;
}

export type PlayerProgressHandler = (
  positionSec: number,
  durationSec: number | null,
  ended: boolean,
  final: boolean,
  paused: boolean,
) => void;

function trackPlayback(
  player: Player,
  relPath: string | undefined,
  title: string | undefined,
  start: number,
  started: number,
  mode: string,
  onLoaded: () => void,
  networkPlayback: boolean,
  subtitles: readonly PlayerSubtitle[],
  savedSettings: MoviePlaybackSettings,
  version?: string,
  onProgress?: PlayerProgressHandler,
  remote?: RemotePlaybackOptions,
  audioLanguage = "en",
): Promise<void> {
  releasePlayerStreams(player);
  player.stopObserving?.();
  player.stopRemoteConnection?.();
  player.stopRemoteConnection = undefined;
  player.ended = false;
  player.finishing = false;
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
  const resumeAnchor = createResumeAnchor(start, !onProgress && relPath ? getResumePoint(getProgress(relPath)) : start);
  let settingsReady = false;
  let observing = true;
  const bandwidthOwner = {};
  let bufferSeconds: number | undefined;
  let cacheEof = false;
  let buffering = false;
  let lowBuffer = false;
  let playbackActive = false;
  let firstFrameTraced = false;
  let nextEpisode: string | undefined;
  let cancelEpisode: (() => void) | undefined;
  const updateEpisodePreload = (path: string | undefined) => {
    const safe = !networkPlayback || player.ended || (!buffering && (cacheEof || (bufferSeconds ?? 0) >= 6));
    if (path !== nextEpisode || !safe || !observing) {
      cancelEpisode?.();
      cancelEpisode = undefined;
    }
    nextEpisode = path;
    if (observing && safe && path && !cancelEpisode) cancelEpisode = windowHandlers.onPreloadEpisode?.(path);
  };
  const updateDownloadHold = () => {
    if (nextEpisode) updateEpisodePreload(nextEpisode);
    lowBuffer = bufferSeconds !== undefined && bufferSeconds < (lowBuffer ? 6 : 3);
    holdDownloadsForPlayback(bandwidthOwner,
      observing && playbackActive && (buffering || (!cacheEof && lowBuffer)));
  };
  // The latest track list, and waiters for a list that satisfies them.
  let tracks: OverlayTrack[] = [];
  const trackWaiters = new Set<() => void>();
  const sidecarByTitle = new Map(subtitles.map((sub) => [sub.title.toLowerCase(), sub.name]));
  const knownTracks = (): KnownTrack[] => tracks.map((t) => t.type === "sub" && t.external && t.title
    ? { ...t, externalName: sidecarByTitle.get(t.title.toLowerCase()) } : t);
  // A converted quality has one audio track and no subtitles of its own, so track numbers mean something else there.
  const embeddedSubtitles = remote?.embeddedSubtitles ?? [];
  const isConverted = () => (player.remoteQuality?.quality ?? "original") !== "original";
  const resolveSubtitle = (choice: MoviePlaybackSettings["subtitle"]) => isConverted()
    ? resolveEmbeddedSubtitle(knownTracks(), embeddedSubtitles, choice) : resolveTrackChoice(knownTracks(), "sub", choice);
  const policyTracks = (type: OverlayTrack["type"]) => tracks.filter((t) => t.type === type)
    // mpv reports every flag; only a raised one says more than the title.
    .map((t) => ({ ...t, language: t.lang, forced: t.forced || undefined }));
  const setTracks = (list: OverlayTrack[]) => {
    tracks = list;
    for (const check of [...trackWaiters]) check();
    sendTrackNames();
  };
  // The names the player shows, or null until the movie has loaded (loading drops the previous movie's names).
  let shownTrackNames: string | null = null;
  const settingsPath = () => player.playback?.path || relPath || "";
  const sendTrackNames = () => {
    if (!observing || shownTrackNames === null) return;
    const own = resolveTrackNames(knownTracks(), readMoviePlaybackSettings(settingsPath()).trackNames);
    // The host's names are for the original's track numbers. Converted subtitles already carry them as titles.
    const names = [...(isConverted() ? [] : remote?.trackNames ?? []).filter((host) => !own.some((t) => t.type === host.type && t.id === host.id)), ...own];
    const next = JSON.stringify(names);
    if (next === shownTrackNames) return;
    shownTrackNames = next;
    const sent = player.proc instanceof NativePlayerSession
      ? player.proc.setTrackNames(names, player.abort.signal)
      : sendPlayerCommand(player, ["script-message", "lumex-track-names", ...names.flatMap(({ type, id, name }) => [type, String(id), name])],
        { timeoutMs: FIRST_FRAME_TIMEOUT_MS });
    // Track names are cosmetic: a player that misses them shows its own labels.
    void sent.catch(() => {});
  };
  const stopTrackNames = onTrackNamesChange((movie) => { if (movie === settingsPath()) sendTrackNames(); });
  // Ask the player directly: a track-list change can arrive before file-loaded, when it is not forwarded.
  const refreshTracks = async () => {
    try {
      const list = player.proc instanceof NativePlayerSession
        ? (await player.proc.getStatus(player.abort.signal)).tracks
        : player.windows
          ? parseMpvTrackList((await player.windows.ipc.command(["get_property", "track-list"], FIRST_FRAME_TIMEOUT_MS, player.abort.signal)).data)
          : [];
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
  // Tracks Lumex picked itself, until the player reports them: they are not the viewer's choice.
  // `from` is what the player had picked, which it may still report first.
  const automaticTrack: Partial<Record<"audio" | "sub", { id: string; from: string }>> = {};
  const selectAutomatically = async (type: "audio" | "sub", id: string) => {
    const from = tracks.find((t) => t.type === type && t.selected)?.id.toString() ?? "no";
    if (seenTrack[type] !== id) automaticTrack[type] = { id, from };
    await setTrack(type, id);
  };
  // "auto" leaves mpv's own pick alone when the movie has no subtitles to choose from.
  const defaultSubtitle = (): string => {
    const subs = policyTracks("sub");
    if (!subs.length) return "auto";
    const choice = selectDefaultSubtitleTrack(subs, audioLanguage);
    return choice === "no" ? "no" : String(choice.id);
  };
  /** Call right before this movie loads again in another quality: its tracks are not the viewer's new choices. */
  let reloads = 0;
  const prepareReload = () => {
    reloads += 1;
    settingsReady = false;
    trackMemoryFrom = Infinity;
    tracks = [];
    seenTrack.audio = seenTrack.sub = undefined;
    automaticTrack.audio = automaticTrack.sub = undefined;
  };
  // The subtitle size and style the player shows; the viewer's changes in its menu are saved for every movie.
  let seenStyle: SubtitleAppearance | undefined;
  const setTrack = async (type: "audio" | "sub", id: string) => {
    if (player.proc instanceof NativePlayerSession) {
      const value = id === "auto" || id === "no" ? id : Number(id);
      await (type === "audio" ? player.proc.setAudioTrack(value) : player.proc.setSubtitleTrack(value));
    } else if (type === "sub") {
      // The Windows player chooses subtitles itself: it keeps the English and Swedish tracks selected
      // in mpv's two subtitle slots and switches by visibility (see selectSubtitle in the player).
      await sendPlayerCommand(player, ["script-message", "lumex-select-sub", id], { timeoutMs: FIRST_FRAME_TIMEOUT_MS });
    } else {
      await sendPlayerCommand(player, ["set_property", "aid", id], { timeoutMs: FIRST_FRAME_TIMEOUT_MS });
      if (id !== "no" && id !== "auto") {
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
  const addSidecars = async (subtitles: readonly { url: string; title: string; lang?: string }[], current: () => boolean) => {
    const proc = player.proc;
    // Register every Windows source first so their downloads overlap; mpv then opens them in order.
    const sources = subtitles.map((sub) => {
      try { return player.windows ? player.windows.broker.addSubtitle(sub.url) : sub.url; } catch { return null; }
    });
    for (const [index, sub] of subtitles.entries()) {
      const source = sources[index];
      if (!current() || !source) continue;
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
    // Loading another quality starts this over; an earlier run must not touch the new file.
    const load = reloads;
    const current = () => observing && load === reloads;
    shownTrackNames = "[]";
    sendTrackNames();
    // After a quality switch, what the viewer chose since the movie opened counts too.
    const settings = { subScale: 1, ...savedSettings, ...(reloads ? readMoviePlaybackSettings(settingsPath()) : {}) };
    // Set every time, so a reused player drops the previous movie's style.
    const style: SubtitleAppearance = readSubtitleAppearance() ?? { scale: settings.subScale, yellow: false, background: false };
    seenStyle = { ...style };
    // Set every time: a reused player may carry the previous movie's placement over.
    const subPos = settings.subPos ?? SUBTITLE_POSITION_MAX;
    const macHelper = player.proc instanceof NativePlayerSession ? player.proc : undefined;
    // Both players hold the movie paused until this releases them (or 8 s pass).
    let settingsPending = Boolean(player.windows || macHelper);
    const releaseStart = () => {
      if (!settingsPending) return;
      settingsPending = false;
      if (macHelper) void macHelper.startupSettingsReady(player.abort.signal).catch(() => {});
      else void setSettingsPending(player, false);
    };
    try {
      if (!current()) return;
      // Usually already applied before loadfile; this covers players that load from their argv.
      // Rendering preferences are cosmetic: a player that rejects them still restores tracks.
      if (macHelper) {
        const signal = player.abort.signal;
        // Independent pre-track RPCs run concurrently to avoid serial round trips during the startup hold.
        await Promise.all([
          syncVideoQuality(player).catch(() => {}),
          syncDebugOptions(player).catch(() => {}),
          macHelper.setSubtitleAppearance(style.yellow, style.background, signal).catch(() => {}),
          macHelper.setSubScale(style.scale, signal),
          macHelper.setSubPos(subPos, signal).catch(() => {}),
          // The macOS slider spans 10-500 nits; a value saved on Windows may be higher.
          macHelper.setSubBrightness(Math.min(500, Math.max(10, settings.subBrightness ?? 100)), signal),
          refreshTracks(),
        ]);
      } else {
        await syncVideoQuality(player).catch(() => {});
        if (!current()) return;
        await syncDebugOptions(player).catch(() => {});
        if (!current()) return;
        // The Windows player turns these into mpv's subtitle colors (see applySubtitleStyle).
        for (const [property, value] of [["user-data/lumex-sub-yellow", style.yellow], ["user-data/lumex-sub-background", style.background]] as const) {
          if (!current()) return;
          await sendPlayerCommand(player, ["set_property", property, value], { timeoutMs: FIRST_FRAME_TIMEOUT_MS }).catch(() => {});
        }
        if (!current()) return;
        await sendPlayerCommand(player, ["set_property", "sub-scale", style.scale], { timeoutMs: FIRST_FRAME_TIMEOUT_MS });
        await sendPlayerCommand(player, ["set_property", "sub-pos", subPos], { timeoutMs: FIRST_FRAME_TIMEOUT_MS }).catch(() => {});
        // The Windows player turns this into mpv's text and image subtitle peaks (80-1000 nits).
        // Setting it also resets a value a reused player carried over from the previous movie.
        await sendPlayerCommand(player, ["set_property", "user-data/lumex-sub-brightness",
          Math.min(1000, Math.max(80, settings.subBrightness ?? 200))], { timeoutMs: FIRST_FRAME_TIMEOUT_MS }).catch(() => {});
        await refreshTracks();
      }
      if (!current()) return;
      await waitForTracks((list) => list.length > 0, 2000);
      if (!current()) return;
      await syncWindowsDolbyVision(player).catch((error) => {
        diagnosticLog("app", `[playback] ${new Date().toISOString()} Dolby Vision base layer not selected: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (!current()) return;
      // A remembered audio track that is gone leaves the language preference (alang) in charge.
      // With nothing remembered, Lumex picks: mpv would follow the default flags set by whoever made the file.
      const audio = settings.audio ? resolveTrackChoice(knownTracks(), "audio", settings.audio)
        : selectDefaultAudioTrack(policyTracks("audio"), audioLanguage)?.id.toString();
      // Switching tracks drops the buffered media, so skip it when mpv already picked this track.
      const selectedAudio = tracks.find((t) => t.type === "audio" && t.selected);
      if (audio !== undefined && (!selectedAudio || String(selectedAudio.id) !== audio)) {
        await (settings.audio ? setTrack : selectAutomatically)("audio", audio);
      }
      const automaticSubtitle = !settings.subtitle && !settings.subtitleTrack;
      // Windows: sidecars below may take seconds to download; they no longer hold the movie's start.
      // macOS keeps holding through the subtitle restore: its player reads sidecars directly from the
      // loopback stream, and switching to a subtitle track after the start refetches media while the
      // picture waits for it, so the first subtitle would otherwise stall playback.
      // Windows: an embedded remembered subtitle that is in neither of the player's subtitle slots
      // makes it drop its buffer and re-read from the current position. Do that inside the startup
      // hold; after the release it would freeze the picture that has just started (about 1 s on Drive).
      let restoredSid: string | undefined;
      if (!macHelper && !settings.subtitle?.external) {
        const early = automaticSubtitle ? defaultSubtitle() : resolveTrackChoice(knownTracks(), "sub", settings.subtitle);
        if (early !== undefined && early !== "auto") {
          await (automaticSubtitle ? selectAutomatically : setTrack)("sub", early);
          restoredSid = early;
        }
        if (!current()) return;
      }
      if (!macHelper) releaseStart();
      const embedded = isConverted() ? embeddedSubtitles : [];
      if (subtitles.length || embedded.length) {
        await addSidecars([...subtitles, ...embedded], current);
        await refreshTracks();
        // The macOS helper adds sidecars asynchronously. Wait longer only when one of them is the remembered track.
        await waitForTracks((list) => subtitles.every((sub) => list.some((t) => t.externalName === sub.name)) &&
          embedded.every((sub) => list.some((t) => t.type === "sub" && t.title?.toLowerCase() === sub.title.toLowerCase())),
          settings.subtitle?.external || embedded.length && settings.subtitle && !settings.subtitle.off ? SUBTITLE_ADD_TIMEOUT_MS : 3000);
      }
      if (!current()) return;
      const legacy = settings.subtitleTrack;
      // The movie may already be running while sidecars load; a subtitle picked meanwhile stays.
      const viewerChose = !macHelper && automaticSubtitle && !automaticTrack.sub &&
        seenTrack.sub !== undefined && seenTrack.sub !== (restoredSid ?? "no");
      const sid = automaticSubtitle ? (viewerChose ? "auto" : defaultSubtitle()) : resolveSubtitle(settings.subtitle)
        ?? (!settings.subtitle && legacy && (legacy === "no" || !isConverted() && tracks.some((t) => t.type === "sub" && String(t.id) === legacy)) ? legacy : "auto");
      // Setting sid also resets a choice a reused player carried over from the previous movie.
      if (sid !== restoredSid) await (automaticSubtitle && sid !== "auto" ? selectAutomatically : setTrack)("sub", sid);
      // Validate old settings against the actual track list once before trusting their
      // numbers at startup. Never bind a sidecar to an embedded slot.
      if (current() && relPath && version && !isConverted()) {
        const patch: MoviePlaybackSettings = {};
        for (const [key, type, id] of [["audio", "audio", audio], ["subtitle", "sub", sid]] as const) {
          const choice = settings[key];
          if (!choice || choice.off || choice.external || !id || id === "auto" || id === "no") continue;
          if (choice.version === version && String(choice.id) === id) continue;
          const matched = describeTrack(knownTracks(), type, id);
          if (matched && !matched.external) patch[key] = { ...matched, version };
        }
        if (patch.audio || patch.subtitle) saveMoviePlaybackSettings(relPath, patch);
      }
      if (!current()) return;
      settingsReady = true;
      trackMemoryFrom = Date.now() + TRACK_MEMORY_GRACE_MS;
    } catch { /* Leave saved preferences intact if restoration fails. */ } finally {
      if (current()) releaseStart();
    }
  };
  // Size, color and background chosen in the player's subtitle settings apply to every movie, like
  // Lumex's Settings page. Only what the player changed is written, so a change made in Settings
  // during playback is kept for the other fields.
  const rememberSubtitleStyle = (status: Partial<HelperStatus>) => {
    if (!seenStyle) return;
    const changed: Partial<SubtitleAppearance> = {};
    if (status.subScale !== undefined) {
      const scale = Math.min(2, Math.max(0.5, Math.round(status.subScale * 20) / 20));
      if (scale !== seenStyle.scale) changed.scale = scale;
    }
    if (status.subYellow !== undefined && status.subYellow !== seenStyle.yellow) changed.yellow = status.subYellow;
    if (status.subBackground !== undefined && status.subBackground !== seenStyle.background) changed.background = status.subBackground;
    if (!Object.keys(changed).length) return;
    seenStyle = { ...seenStyle, ...changed };
    try {
      saveSubtitleAppearance({ ...(readSubtitleAppearance() ?? seenStyle), ...changed });
    } catch { /* Persistence must not interrupt playback. */ }
  };
  const rememberSettings = (status: Partial<HelperStatus>) => {
    if (status.tracks) setTracks(status.tracks);
    // Status updates repeat the selected tracks; only a change can be the viewer's choice.
    const changed: Array<["audio" | "sub", string]> = [];
    for (const [type, id] of [["audio", status.audioTrack], ["sub", status.subtitleTrack]] as const) {
      if (id === undefined || id === seenTrack[type]) continue;
      seenTrack[type] = id;
      const automatic = automaticTrack[type];
      if (automatic && id !== automatic.from) automaticTrack[type] = undefined;
      if (automatic?.id === id) continue;
      changed.push([type, id]);
    }
    const target = settingsPath();
    if (!settingsReady || !observing || player.ended) return;
    rememberSubtitleStyle(status);
    if (!target) return;
    const patch: Parameters<typeof saveMoviePlaybackSettings>[1] = {};
    if (status.subPos !== undefined) patch.subPos = status.subPos;
    if (status.subBrightness !== undefined) patch.subBrightness = status.subBrightness;
    for (const [type, id] of Date.now() < trackMemoryFrom ? [] : changed) {
      if (type === "audio" && isConverted()) continue;
      const choice = type === "sub" && isConverted()
        ? describeEmbeddedSubtitle(knownTracks(), embeddedSubtitles, id) : describeTrack(knownTracks(), type, id);
      if (choice && version && !choice.external && !choice.off) choice.version = version;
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
  // A reused player may still be showing the previous movie's Up Next row.
  if (player.skip?.upNextVisible) skipAdapter(player).showUpNext(null);
  player.skip?.dispose();
  player.upNextItems = undefined;
  player.upNextSelecting = false;
  player.upNextToken = (player.upNextToken ?? 0) + 1;
  player.remoteQuality = remote?.urlForQuality
    ? { enabled: true, quality: "original", urlForQuality: remote.urlForQuality, audioLanguage }
    : undefined;
  if (player.proc instanceof NativePlayerSession) {
    void player.proc.setRemoteQuality?.(Boolean(player.remoteQuality?.enabled), player.remoteQuality?.quality ?? "original", player.abort.signal)?.catch(() => {});
  }
  if (remote?.connection || player.remoteConnectionShown) {
    if (remote?.connection) player.remoteConnectionShown = true;
    player.stopRemoteConnection = pushRemoteConnection((state) => sendRemoteConnection(player, state), remote?.connection);
  }
  const resolveUpNext = () => {
    const items = buildUpNextItemsForPath(relPath);
    player.upNextItems = new Map(items.map((item) => [item.id, item]));
    return toPlayerUpNextCards(items);
  };
  const streamUpNextPosters = () => {
    const items = player.upNextItems;
    if (!items || !items.size) return;
    const token = (player.upNextToken ?? 0) + 1;
    player.upNextToken = token;
    for (const item of items.values()) {
      if (!item.posterUrl) continue;
      void fetchUpNextPosterBase64(item.posterUrl).then((base64) => {
        if (!base64 || !observing || !isAlive(player) || player.upNextToken !== token || !player.skip?.upNextVisible) return;
        sendUpNextPoster(player, item.id, base64);
      }).catch(() => {});
    }
  };
  const preheatUpNext = () => {
    try {
      const items = buildUpNextItemsForPath(relPath);
      if (items[0]?.kind === "episode") updateEpisodePreload(items[0].path);
      if (items.length && player.proc instanceof NativePlayerSession) {
        void player.proc.setUpNext({ visible: false, armEof: true }, player.abort.signal).catch(() => {});
      }
      for (const item of items) {
        if (item.posterUrl) void fetchUpNextPosterBase64(item.posterUrl).catch(() => {});
      }
    } catch { /* Up Next preheat must never interrupt playback. */ }
  };
  const skip = new PlaybackSkipController(skipAdapter(player), {
    resolveUpNext,
    onUpNextPreheat: preheatUpNext,
    onUpNextChange: (state) => {
      const lead = state?.items[0];
      updateEpisodePreload(lead?.kind === "episode" ? player.upNextItems?.get(lead.id)?.path : undefined);
      if (state && state.items.length) streamUpNextPosters();
    },
  });
  player.skip = skip;
  skip.setManualMarkers(relPath ? getOverride(relPath)?.markers : null);
  player.playback.markers = skip.markers;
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
      chapters: (chapters: unknown) => {
        skip.setChapters(chapters, player.playback?.durationSec);
        if (player.playback) player.playback.markers = skip.markers;
        const detected = skip.detectedMarkers;
        if (detected.introEnd !== undefined || detected.creditsStart !== undefined) {
          tracePlayback(`chapter markers: intro ${detected.introStart ?? "-"}-${detected.introEnd ?? "-"}s, credits ${detected.creditsStart ?? "-"}s`);
        }
      },
      skip: (kind: string) => {
        if (observing) skip.requestSkip(kind);
      },
      mark: (kind: "intro-end" | "credits-start") => {
        if (observing) markPlayback(player, kind);
      },
      upNextSelect: (id: string) => {
        if (!observing || player.upNextSelecting) return;
        const item = player.upNextItems?.get(id);
        if (!item) return;
        player.upNextSelecting = true;
        if (player.skip?.reachedCredits || player.skip?.upNextVisible || player.ended) player.finishing = true;
        tracePlayback(`up next selected: ${item.path}`);
        void Promise.resolve(windowHandlers.onPlayUpNext?.(item.path)).catch((error) => {
          diagnosticLog("app", `[playback] ${new Date().toISOString()} up next launch failed: ${error instanceof Error ? error.message : String(error)}`);
        }).finally(() => {
          if (observing) player.upNextSelecting = false;
        });
      },
      upNextDismiss: () => {
        if (!observing) return;
        const { wasEnded } = skip.dismissUpNext();
        if (wasEnded) void finishPlayback(player).catch(() => {});
      },
      upNextClose: () => {
        if (!observing) return;
        void finishPlayback(player).catch(() => {});
      },
      renameTrack: (type: "audio" | "sub", id: string, name: string) => {
        if (!observing) return;
        // The player already shows what was typed; answer with what was saved, even if nothing changed.
        shownTrackNames &&= "";
        saveTrackName(settingsPath(), knownTracks(), type, id, name);
        sendTrackNames();
      },
      selectQuality: (quality: string) => {
        if (!observing || !player.remoteQuality?.enabled || player.remoteQuality.switching) return;
        if (quality === player.remoteQuality.quality) return;
        if (!(player.proc instanceof NativePlayerSession)) return;
        const pos = Math.max(0, player.playback?.positionSec ?? 0);
        const nextUrl = player.remoteQuality.urlForQuality(quality, pos);
        if (!nextUrl) return;
        const prevQuality = player.remoteQuality.quality;
        player.remoteQuality.switching = true;
        player.remoteQuality.quality = quality;
        player.remoteQuality.picked = quality;
        tracePlayback(`remote quality switch: ${prevQuality} -> ${quality} at ${pos.toFixed(1)}s`);
        void (async () => {
          try {
            const proc = player.proc as NativePlayerSession;
            await proc.setRemoteQuality(true, quality, player.abort.signal);
            prepareReload();
            await proc.load(nextUrl, player.playback?.title || relPath || "Movie", pos, player.abort.signal, player.remoteQuality?.audioLanguage || audioLanguage);
          } catch (error) {
            settingsReady = observing;
            trackMemoryFrom = Date.now() + TRACK_MEMORY_GRACE_MS;
            if (player.remoteQuality) {
              player.remoteQuality.quality = prevQuality;
              player.remoteQuality.switching = false;
              player.remoteQuality.picked = undefined;
              if (player.proc instanceof NativePlayerSession) {
                void player.proc.setRemoteQuality(true, prevQuality, player.abort.signal).catch(() => {});
              }
            }
            diagnosticLog("app", `[playback] ${new Date().toISOString()} remote quality switch failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        })();
      },
      conversionFailed: (error: string, position: number) => {
        const failed = player.remoteQuality?.quality ?? "unknown";
        const original = player.remoteQuality?.urlForQuality("original");
        const proc = player.proc;
        diagnosticLog("app", `[playback] ${new Date().toISOString()} remote quality ${failed} failed at ${position.toFixed(1)}s: ${error}; ${original ? "playing the original" : "closing the player"}`);
        if (!observing || !player.remoteQuality || !original || !(proc instanceof NativePlayerSession)) {
          discardPlayer(player);
          return;
        }
        player.remoteQuality.quality = "original";
        player.remoteQuality.picked = undefined;
        player.remoteQuality.switching = true;
        prepareReload();
        void proc.load(original, title || relPath || "Movie", position, player.abort.signal, audioLanguage).catch((loadError) => {
          if (player.disposed) return;
          diagnosticLog("app", `[playback] ${new Date().toISOString()} loading the original failed: ${loadError instanceof Error ? loadError.message : String(loadError)}`);
          discardPlayer(player);
        });
      },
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
        if (player.remoteQuality) {
          const { picked } = player.remoteQuality;
          player.remoteQuality.switching = false;
          player.remoteQuality.picked = undefined;
          if (picked) {
            try { remote?.onQualityPicked?.(picked); } catch { /* A disk error must not stop playback. */ }
          }
        }
        tracePlayback(`mpv ${mode} file loaded in ${Math.round(performance.now() - started)}ms`);
        player.windows?.broker.traceStats("at file-loaded");
        void restoreSettings();
        onLoaded();
        if (player.proc instanceof NativePlayerSession) {
          void player.proc.focus().catch(() => {});
          void player.proc.setRemoteQuality?.(Boolean(player.remoteQuality?.enabled), player.remoteQuality?.quality ?? "original", player.abort.signal)?.catch(() => {});
          // Arm macOS EOF stay-open (no network reads) so the window does not flicker out before Up Next opens.
          try {
            const hasUpNext = buildUpNextItemsForPath(relPath).length > 0;
            void player.proc.setUpNext({ visible: false, armEof: hasUpNext }, player.abort.signal).catch(() => {});
          } catch { /* Non-fatal. */ }
        }
        else focusPlayerWindow(playerPid(player));
        if (!onProgress && relPath) session = recordPlayback(relPath, title || relPath, resumeAnchor.startPosition);
      },
      progress: (position: number, duration: number | null, ended: boolean, final: boolean) => {
        // Closing the credits window counts as reaching the end (see finishPlayback).
        const done = ended || player.finishing === true;
        if (onProgress) {
          onProgress(resumeAnchor.persist(position, done), duration, done, final, player.playback?.status === "paused");
          return;
        }
        if (relPath && session) savePlaybackProgress(relPath, session, resumeAnchor.persist(position, done), duration, done, final);
      },
      state: (state: { positionSec: number; durationSec: number | null; paused: boolean; starting?: boolean; connected: boolean; loaded: boolean; ended: boolean; eof?: boolean }) => {
        if (!player.playback) return;
        player.playback.positionSec = state.positionSec;
        player.playback.durationSec = state.durationSec;
        // The startup hold pauses the movie while it buffers; that is still opening, not a viewer's pause.
        player.playback.status = !state.loaded || state.starting ? "opening" : state.paused ? "paused" : "playing";
        player.playback.controllable = state.connected && state.loaded && !state.ended;
        player.ended = state.ended;
        skip.update(state);
        if (nextEpisode && !skip.upNextVisible && !skip.inCreditsWindow) updateEpisodePreload(undefined);
        player.playback.markers = skip.markers;
        // Downloads also yield while the startup hold buffers.
        playbackActive = networkPlayback && state.connected && (!state.paused || state.starting === true) && !state.ended;
        updateDownloadHold();
        if (state.ended && observing && !player.remoteQuality?.switching) {
          releasePlayerStreams(player);
          player.stopRemoteConnection?.();
          player.windows?.broker.releaseSource();
        }
      },
    };
    const stopBase = player.proc instanceof NativePlayerSession
      ? player.proc.observe(callbacks)
      : observePlayback(player.windows!.ipc, callbacks);
    const stopFrameTrace = traceFrameHealth(player);
    player.stopObserving = () => {
      stopFrameTrace();
      stopTrackNames();
      observing = false;
      updateEpisodePreload(undefined);
      skip.dispose();
      holdDownloadsForPlayback(bandwidthOwner, false);
      settingsReady = false;
      stopBase();
    };
  });
}

// vo-presentation-delay (newer libmpv): how late the last timed frame reached the display, in seconds.
const FRAME_HEALTH_PROPERTIES = ["frame-drop-count", "decoder-frame-drop-count", "vo-delayed-frame-count", "avsync", "vo-presentation-delay"] as const;
/** Drops come within a few seconds of a hold's release (start-up or resize), so sample finely after each one. */
const FRAME_HEALTH_FAST_MS = 500;
const FRAME_HEALTH_FAST_FOR_MS = 10_000;
const FRAME_HEALTH_SLOW_MS = 2000;

/**
 * With --trace-playback or --profile-windows, logs the Windows player's dropped and late frames whenever they
 * change (every 0.5 s for 10 s after Play and after each `player hold: ... released`, otherwise every 2 s), so
 * stalls at start-up or on a fullscreen change show up in the timeline. The macOS helper reports its own
 * (polling it would read mpv synchronously on its main queue).
 */
function traceFrameHealth(player: Player): () => void {
  const ipc = player.windows?.ipc;
  if (!ipc || (!isPlaybackTraceEnabled() && !isPlaybackProfiling())) return () => {};
  let last = "";
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let fastUntil = Date.now() + FRAME_HEALTH_FAST_FOR_MS;
  const sample = () => {
    void Promise.all(FRAME_HEALTH_PROPERTIES.map((name) => getPlayerProperty(player, name).catch(() => undefined)))
      .then(([drops, decoderDrops, delayed, avsync, presentationDelay]) => {
        if (stopped || typeof drops !== "number") return;
        const line = `frames dropped=${drops} decoder-dropped=${decoderDrops ?? "?"} delayed=${delayed ?? "?"}`;
        if (line === last) return;
        last = line;
        const late = typeof presentationDelay === "number" ? ` presentation-delay=${(presentationDelay * 1000).toFixed(1)}ms` : "";
        tracePlayback(`${line} avsync=${typeof avsync === "number" ? avsync.toFixed(3) : "?"}${late}`);
      });
  };
  const schedule = () => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => {
      sample();
      schedule();
    }, Date.now() < fastUntil ? FRAME_HEALTH_FAST_MS : FRAME_HEALTH_SLOW_MS);
    timer.unref();
  };
  const onEvent = (event: Record<string, unknown>) => {
    const args = event.event === "client-message" && Array.isArray(event.args) ? event.args : undefined;
    if (args?.[0] !== "lumex-hold" || typeof args[1] !== "string" || !args[1].includes("released")) return;
    fastUntil = Date.now() + FRAME_HEALTH_FAST_FOR_MS;
    schedule();
  };
  ipc.on("event", onEvent);
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
    ipc.off("event", onEvent);
  };
}

interface PlayerLaunchOptions {
  title?: string;
  start: number;
  audioLanguage?: string;
  hidden?: boolean;
}

/** Arguments for the Windows player, which receives the movie over IPC so stream tokens stay out of argv. */
function buildPlayerLaunch({ title, start, hidden, audioLanguage = "en" }: PlayerLaunchOptions) {
  const appDir = path.resolve(__dirname, "../..");
  // The player opens these files itself, so packaged launches must use the unpacked path.
  const assetRoot = path.basename(appDir) === "app.asar" ? `${appDir}.unpacked` : appDir;
  const titleArgs = title ? [`--force-media-title=${title}`] : [];
  const volume = readPlaybackVolume();
  const volumeArgs = volume === undefined ? [] : [`--volume=${volume}`];
  // The Windows player stays hidden until Lumex sends lumex-native-show.
  const hiddenArgs = hidden ? ["--lumex-start-hidden=yes"] : [];
  // Diagnostic overrides mpv only reads when it creates the video output (opt-in).
  const debugArgs = debugLaunchArgs();
  // Buffer sizes scale with installed RAM (see playback-memory.ts); mpv limits rewind by bytes.
  const memory = playbackMemoryPlan();
  const bufferArgs = [
    "--cache=yes", "--cache-on-disk=no", `--cache-secs=${memory.readaheadSecs}`, `--demuxer-readahead-secs=${memory.readaheadSecs}`,
    `--demuxer-max-bytes=${memory.forwardMiB}MiB`, `--demuxer-max-back-bytes=${memory.backMiB}MiB`, "--demuxer-donate-buffer=no",
    // mpv refills its stream buffer with one read of the free space while keeping up to half of it
    // for seeking back (stream.c stream_read_more), so the 128 KiB default asks ~64 KiB per media-pipe
    // round trip. 512 KiB lets a read reach the pipe's 256 KiB cap. The broker still returns whatever
    // has arrived, so a seek never waits for a fuller read.
    "--stream-buffer-size=512KiB",
    // No --cache-pause-initial or longer --cache-pause-wait: a subtitle switch makes mpv re-read
    // from Drive, and these make it wait for more of that before resuming. The native player's
    // startup hold does its own 3 s buffering before the first frame.
  ];
  // The player shows Swedish from mpv's secondary subtitle slot; draw it like the primary one
  // (mpv puts it at the top and strips its styling by default).
  // Subtitle placement is per movie; restoreSettings sets sub-pos once the movie is known.
  const subtitleArgs = ["--secondary-sub-pos=100", "--secondary-sub-ass-override=scale"];
  const args = [...MPV_SAFETY_ARGS, `--alang=${audioLanguage}`, "--aid=auto", ...SUBTITLE_STYLE_ARGS, `--sub-fonts-dir=${path.join(assetRoot, "assets", "fonts")}`, ...volumeArgs, "--hwdec=auto-safe", ...bufferArgs, ...subtitleArgs, ...debugArgs, "--idle=yes", ...titleArgs, ...hiddenArgs, ...(start > 0 ? [`--start=${start}`] : []), "--resume-playback=no", "--demuxer-mkv-subtitle-preroll=yes", "--demuxer-mkv-subtitle-preroll-secs=4", "--demuxer-mkv-subtitle-preroll-secs-index=4"];
  return { args, assetDir: path.join(assetRoot, "assets") };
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
    const launch = buildPlayerLaunch({ start: 0, hidden: true });
    const player = createPlayer(windowsNative.executable, launch.args, "", launch.assetDir, undefined, windowsNative.library);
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

let shaderWarmup: { stop(): void } | null = null;
let failedShaderKey = "";

/**
 * Compile the player's shaders once per display, quality setting and libmpv, in the background, so a
 * movie's first frame does not wait for it. `display` describes the primary display (size, color).
 * Does nothing while a movie plays or when the saved cache already covers this combination.
 */
export function warmWindowsPlayerShaders(display: string): void {
  if (!usesWindowsPlayerSandbox() || shaderWarmup) return;
  if ([...activePlayers].some(isAlive) || activeLaunches > 0) return;
  const windowsNative = nativeWindowsPlayer();
  if (!windowsNative || !fs.existsSync(windowsNative.executable) || !fs.existsSync(windowsNative.library)) return;
  try {
    const { assetDir } = buildPlayerLaunch({ start: 0 });
    const clips = path.join(assetDir, "shader-warmup");
    const options = readHighQualityVideo() ? HIGH_QUALITY_OPTIONS.map(([name, value]) => `--${name}=${value}`) : [];
    const key = shaderCacheKey(windowsNative.library, clips, options, display);
    if (key === failedShaderKey || hasShaderCache(key)) return;
    trimShaderCache();
    const started = performance.now();
    let stopped = false;
    const run = launchShaderWarmup(windowsNative.executable, windowsNative.library, clips, options, (shaderDir) => {
      shaderWarmup = null;
      if (stopped) return; // Play interrupted it: the next idle moment tries again.
      let files = 0;
      try { files = shaderDir ? saveShaderCache(shaderDir, key) : 0; } catch { /* Reported below. */ }
      diagnosticLog("app", `[Player shaders] ${files ? `saved ${files} shaders` : "nothing saved"} in ${Math.round(performance.now() - started)}ms`);
      if (!files) { failedShaderKey = key; return; }
      // The player waiting in the background started without them.
      if (prestartedPlayer?.keepWarm) {
        discardPrestartedPlayer(true);
        startHiddenWindowsPlayer(true);
      }
    });
    shaderWarmup = { stop: () => { stopped = true; run.stop(); } };
  } catch (error) {
    diagnosticLog("app", `[Player shaders] warm-up not started: ${error instanceof Error ? error.message : String(error)}`);
  }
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

async function prepareWindowsTracks(player: Player, tracks: InitialTracks, reused = false): Promise<void> {
  if (reused || tracks.aid) await sendPlayerCommand(player, ["set_property", "options/aid", tracks.aid ?? "auto"]);
  // Release the previous secondary slot first so mpv may select that track as primary.
  if (reused) await sendPlayerCommand(player, ["set_property", "options/secondary-sid", "no"]);
  if (reused || tracks.sid) await sendPlayerCommand(player, ["set_property", "options/sid", tracks.sid ?? "auto"]);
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
  subtitles: readonly PlayerSubtitle[] = [], sourceCheck?: Promise<void>, releaseStreams?: () => void, version?: string,
  onProgress?: PlayerProgressHandler, remote?: RemotePlaybackOptions,
): Promise<LaunchPlayerResult> {
  // A failed warm load can retry cold with the same URLs. Transfer ownership only on success.
  const launched = (player: Player): LaunchPlayerResult => {
    if (player.disposed || player.ended) releaseStreams?.();
    else player.releaseStreams = releaseStreams;
    return { ok: true, pid: playerPid(player) };
  };
  const native = usesNativeMacPlayer();
  const windows = usesWindowsPlayerSandbox();
  const windowsNative = windows ? nativeWindowsPlayer() : null;
  if (!native && !windowsNative) return { ok: false, error: "Lumex plays movies on Windows and macOS only." };
  const mpvBin = native ? nativeMacPlayerPath() : windowsNative!.executable;
  if (windowsNative && (!fs.existsSync(windowsNative.executable) || !fs.existsSync(windowsNative.library))) {
    return { ok: false, error: "The Windows native player is missing. Launch Lumex with npm run dev:win-player." };
  }
  shaderWarmup?.stop(); // The movie gets the GPU.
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
    const savedSettings = relPath ? readMoviePlaybackSettings(relPath) : {};
    const tracks = initialTracks(savedSettings, version);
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
    let remoteStart: ReturnType<typeof chooseRemoteStart> | undefined; // A cold retry reuses the answer.
    const loadNative = async (player: Player): Promise<LaunchPlayerResult> => {
      await trackPlayback(player, relPath, title, start, started, "reused", notifyLoaded, networkPlayback, subtitles, savedSettings, version, onProgress, remote, audioLanguage);
      await prepareRendering(player, relPath);
      let source = url;
      if (player.remoteQuality && (remote?.startQuality ?? "original") !== "original") {
        player.remoteQuality.switching = true; // Until the movie loads, like a switch from the menu.
        remoteStart ??= chooseRemoteStart(url, start, remote, player.abort.signal);
        const chosen = await remoteStart;
        if (!isAlive(player)) return { ok: false, cancelled: true, error: "The player was closed." };
        source = chosen.url;
        player.remoteQuality.quality = chosen.quality; // The player's menu gets it when the movie loads.
      }
      await (player.proc as NativePlayerSession).load(source, title || relPath || "Movie", start, player.abort.signal, audioLanguage, tracks);
      return launched(player);
    };
    if (native && prewarmedPlayer && isAlive(prewarmedPlayer) && prewarmedPlayer.bin === mpvBin &&
        canReuseSandboxScope(prewarmedPlayer.sandboxScope, nextScope) &&
        prewarmedPlayer.proc instanceof NativePlayerSession) {
      // A replacement helper must retire the previous movie just like in-process reuse.
      for (const previous of activePlayers) discardPlayer(previous);
      const warm = prewarmedPlayer;
      prewarmedPlayer = null;
      activePlayers.add(warm);
      try {
        return await loadNative(warm);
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
        await trackPlayback(prestarted, relPath, title, start, started, "prestarted", notifyLoaded, networkPlayback, subtitles, savedSettings, version, onProgress, remote, audioLanguage);
        await sendPlayerCommand(prestarted, ["set_property", "options/start", mpvStartOption(start)]);
        await sendPlayerCommand(prestarted, ["set_property", "options/force-media-title", title || ""]);
        await sendPlayerCommand(prestarted, ["set_property", "options/alang", audioLanguage]);
        // A background player may have started before the volume last changed.
        const volume = readPlaybackVolume();
        if (volume !== undefined) await sendPlayerCommand(prestarted, ["set_property", "volume", volume]);
        const source = prestarted.windows!.broker.select(url);
        preloadSubtitles(prestarted, subtitles);
        await prepareWindowsTracks(prestarted, tracks);
        await prepareRendering(prestarted, relPath);
        await sendPlayerCommand(prestarted, ["script-message", "lumex-native-show"]);
        // Hand focus over now rather than at file-loaded, so the loading player is in front of the library.
        focusPlayerWindow(playerPid(prestarted));
        await sendPlayerCommand(prestarted, ["loadfile", source, "replace"]);
        tracePlayback(`loadfile accepted by hidden player after ${Math.round(performance.now() - started)}ms`);
        return launched(prestarted);
      } catch (error) {
        diagnosticLog("app", `[playback] ${new Date().toISOString()} hidden player could not load: ${error instanceof Error ? error.message : String(error)}`);
        discardPlayer(prestarted);
      }
    }
    if (current && current.bin === mpvBin &&
        (current.windows || canReuseSandboxScope(current.sandboxScope, nextScope))) {
      // Source rejection must reach the caller without discarding a healthy player.
      current.windows?.broker.validate(url);
      try {
        if (current.proc instanceof NativePlayerSession) {
          await current.proc.stop(current.abort.signal);
          return await loadNative(current);
        }
        current.windows!.broker.releaseSource();
        // gpu-next can hold mpv's core during first-frame shader compilation. Allow a
        // switch during startup to finish before discarding an otherwise healthy player.
        await sendPlayerCommand(current, ["stop"], { timeoutMs: FIRST_FRAME_TIMEOUT_MS });
        await trackPlayback(current, relPath, title, start, started, "reused", notifyLoaded, networkPlayback, subtitles, savedSettings, version, onProgress, remote, audioLanguage);
        await sendPlayerCommand(current, ["set_property", "options/start", mpvStartOption(start)]);
        await sendPlayerCommand(current, ["set_property", "options/force-media-title", title || ""]);
        await sendPlayerCommand(current, ["set_property", "options/alang", audioLanguage]);
        await prepareWindowsTracks(current, tracks, true);
        await sendPlayerCommand(current, ["set_property", "options/sub-visibility", true]);
        await sendPlayerCommand(current, ["set_property", "options/secondary-sub-visibility", false]);
        // Clear the previous movie's pause before loading: the player then holds the new one
        // paused itself until it can play smoothly, and unpausing after loadfile would end that early.
        await sendPlayerCommand(current, ["set_property", "pause", false]);
        const source = current.windows!.broker.select(url);
        preloadSubtitles(current, subtitles);
        await prepareRendering(current, relPath);
        await sendPlayerCommand(current, ["loadfile", source, "replace"]);
        tracePlayback(`loadfile accepted by reused player after ${Math.round(performance.now() - started)}ms`);
        return launched(current);
      } catch { discardPlayer(current); }
    } else if (current) { discardPlayer(current); }
    const source = native ? await (remoteStart ??= chooseRemoteStart(url, start, remote)) : { url, quality: "original" };
    const launch = native ? null : buildPlayerLaunch({ title, start, audioLanguage });
    const player = createPlayer(
      mpvBin,
      launch?.args ?? [],
      url,
      launch?.assetDir ?? path.resolve(__dirname, "../../assets"),
      native ? { url: source.url, title: title || relPath || "Movie", start, audioLanguage, tracks } : undefined,
      windowsNative?.library,
    );
    if (!await player.spawned || !isAlive(player)) return { ok: false, error: "Failed to launch media player" };
    activePlayers.add(player);
    if (player.windows) {
      try {
        await player.windows.ready;
        tracePlayback(`windows player ready for commands after ${Math.round(performance.now() - started)}ms`);
        await trackPlayback(player, relPath, title, start, started, "cold", notifyLoaded, networkPlayback, subtitles, savedSettings, version, onProgress, remote, audioLanguage);
        tracePlayback(`player property observers registered after ${Math.round(performance.now() - started)}ms`);
        const media = player.windows.broker.select(url);
        preloadSubtitles(player, subtitles);
        await prepareWindowsTracks(player, tracks);
        await prepareRendering(player, relPath);
        await sendPlayerCommand(player, ["loadfile", media, "replace"]);
        tracePlayback(`loadfile accepted after ${Math.round(performance.now() - started)}ms`);
      } catch (error) {
        discardPlayer(player);
        throw error;
      }
    } else {
      // Cold starts must not wait for the helper; observation keeps retrying independently.
      void trackPlayback(player, relPath, title, start, started, "cold", notifyLoaded, networkPlayback, subtitles, savedSettings, version, onProgress, remote, audioLanguage).catch(() => {});
      if (player.remoteQuality) {
        player.remoteQuality.quality = source.quality;
        player.remoteQuality.switching = source.quality !== "original"; // Until the movie loads.
      }
    }
    tracePlayback(`cold mpv launch in ${Math.round(performance.now() - started)}ms`);
    return launched(player);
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

/** Also true while a movie is still opening. */
export function isPlayerBusy(): boolean {
  return activeLaunches > 0 || hasActivePlayers();
}

export function getActivePlayback(): ActivePlayback[] {
  hasActivePlayers();
  return [...activePlayers].filter((player) => player.playback && !player.ended).map((player) => ({ ...player.playback! }));
}

/** Keep paths, titles, and helper-reported PIDs out of the profiler. */
export function macProfilePlayers() {
  const players = [...activePlayers];
  if (prewarmedPlayer) players.push(prewarmedPlayer);
  return players.flatMap((player) => {
    const proc = player.proc;
    if (!(proc instanceof NativePlayerSession) || !isAlive(player) || !proc.pid) return [];
    const playback = player.ended ? undefined : player.playback;
    const phase: ActivePlayback["status"] | "idle" = playback?.status ?? "idle";
    return [{
      pid: proc.pid, phase,
      getStats: playback?.controllable && phase !== "opening" ? async (signal: AbortSignal) => {
        const stats = await proc.getStats(signal);
        return player.playback === playback && !player.ended && isAlive(player) ? stats : null;
      } : undefined,
    }];
  });
}

const WINDOWS_STAT_STRINGS = ["video-format", "hwdec-current", "video-params/pixelformat", "video-params/gamma",
  "video-target-params/gamma"];
const WINDOWS_STAT_NUMBERS = ["video-params/w", "video-params/h", "osd-width", "osd-height", "container-fps", "display-fps",
  "avsync", "frame-drop-count", "decoder-frame-drop-count", "demuxer-cache-duration", "demuxer-cache-state/raw-input-rate",
  "current-tracks/video/dolby-vision-profile", "video-params/sig-peak", "video-target-params/sig-peak", "sub-hdr-peak",
  "image-subs-hdr-peak"];

/** The same values the macOS helper reports, read over the player's JSON IPC. Unavailable ones are left out. */
async function windowsProfileStats(player: Player, signal: AbortSignal): Promise<OverlayStats | null> {
  const ipc = player.windows?.ipc;
  if (!ipc) return null;
  const both = AbortSignal.any([signal, player.abort.signal]);
  const read = (name: string) => ipc.command(["get_property", name], 1000, both).then((reply) => reply.data, () => undefined);
  const stats: OverlayStats = {};
  await Promise.all([
    ...WINDOWS_STAT_STRINGS.map(async (name) => { const value = await read(name); if (typeof value === "string" && value) stats[name] = value; }),
    ...WINDOWS_STAT_NUMBERS.map(async (name) => { const value = await read(name); if (typeof value === "number" && Number.isFinite(value)) stats[name] = value; }),
    read("vo-passes").then((value) => { Object.assign(stats, summarizeVoPasses(value)); }),
  ]);
  return Object.keys(stats).length ? stats : null;
}

/** Keep paths and titles out of the profiler. Includes the hidden prewarmed player, which costs CPU while the library is idle. */
export function windowsProfilePlayers(): ProfilePlayer[] {
  const players = new Set(activePlayers);
  // Windows keeps its hidden player in prestartedPlayer; prewarmedPlayer is the macOS helper.
  if (prestartedPlayer) players.add(prestartedPlayer.player);
  return [...players].flatMap((player) => {
    const pid = player.windows?.pid;
    if (!pid || !isAlive(player)) return [];
    const playback = player.ended ? undefined : player.playback;
    const phase: ActivePlayback["status"] | "idle" = playback?.status ?? "idle";
    return [{
      pid, phase, launcherPid: player.proc.pid,
      getStats: playback?.controllable && phase !== "opening" ? async (signal: AbortSignal) => {
        const stats = await windowsProfileStats(player, signal);
        return player.playback === playback && !player.ended && isAlive(player) ? stats : null;
      } : undefined,
    }];
  });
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

/** Applies markers edited in the library to a movie that is playing now. */
export function refreshPlaybackMarkers(relPath: string): void {
  for (const player of activePlayers) {
    if (player.playback?.path !== relPath || !player.skip) continue;
    player.skip.setManualMarkers(getOverride(relPath)?.markers);
    player.playback.markers = player.skip.markers;
  }
}

export function renameActivePlayback(oldPath: string, newPath: string): void {
  for (const player of activePlayers) if (player.playback?.path === oldPath) player.playback.path = newPath;
}

export async function controlPlayback(id: string, action: PlaybackAction, positionSec?: number): Promise<{ ok: boolean; error?: string }> {
  hasActivePlayers();
  const player = [...activePlayers].find((player) => player.playback?.id === id && !player.ended);
  if (!player?.playback?.controllable) return { ok: false, error: "Player controls are not available" };

  // Skip and Up Next actions are the same on both platforms; the controller talks to the player.
  try {
    if (action === "skip-credits") return { ok: Boolean(player.skip?.openUpNext(false)) || Boolean(player.skip?.upNextVisible) };
    if (action === "mark-intro-end" || action === "mark-credits-start") {
      return markPlayback(player, action === "mark-intro-end" ? "intro-end" : "credits-start")
        ? { ok: true } : { ok: false, error: "The marker could not be set here" };
    }
    if (action === "finish") {
      await finishPlayback(player);
      return { ok: true };
    }
  } catch (err) {
    if (action === "finish" && !isAlive(player)) return { ok: true };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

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
  if (action === "focus") command = ["script-message", "lumex-native-restore"];
  else if (action === "toggle-pause") command = ["cycle", "pause"];
  else if (action === "stop") command = ["quit"];
  else if (action === "seek" && typeof positionSec === "number" && Number.isFinite(positionSec) && positionSec >= 0) {
    command = ["seek", Math.min(positionSec, player.playback.durationSec ?? positionSec), "absolute"];
  } else return { ok: false, error: "Invalid player control" };
  try {
    await sendPlayerCommand(player, command, action === "seek" ? { timeoutMs: FIRST_FRAME_TIMEOUT_MS } : undefined);
    if (action === "focus") focusPlayerWindow(playerPid(player));
    return { ok: true };
  }
  catch (err) {
    if (action === "stop" && !isAlive(player)) return { ok: true };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function stopAllPlayers(): void {
  shaderWarmup?.stop();
  discardPrestartedPlayer(true);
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
