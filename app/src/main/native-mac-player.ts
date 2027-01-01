import type { InitialTracks, NamedTrack } from "./movie-playback-settings";
import {
  watchMacWorkerMemory,
  type MacWorkerWatchHandle,
  MAC_WORKER_MEMORY_MIB,
  MAC_WORKER_CPU_PERCENT,
  MAC_WORKER_KERNEL_MEMORY_MIB,
} from "./mac-worker-limits";
import { isPlaybackVolume, readPlaybackVolume } from "./playback-volume";
import { isSubtitlePosition } from "./subtitle-position";
import { readHighQualityVideo } from "./video-picture";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  buildPlayerSandboxProfile,
  canonicalizePath,
  createSandboxTempDir,
  createSanitizedEnv,
  extractLoopbackPort,
  isLoopbackHttpUrl,
  sbplQuote,
  wrapMacSandbox,
} from "./sandbox";
import {
  getSharedNativeMacPlayerHost,
  type HostGeometry,
  type NativeMacPlayerHostEvent,
  type NativeMacPlayerHostEventListener,
  type NativeMacPlayerHostHandle,
} from "./native-mac-player-host";
import { diagnosticLog } from "./diagnostic-log";
import { tracePlayback } from "./playback-trace";
import { playbackMemoryPlan } from "./playback-memory";
import { sanitizeChapters, type ChapterEntry } from "./skip-markers";
import type { UpNextPlayerCard } from "./up-next";
import { isValidRemoteStreamQuality } from "./remote-host";
import { sanitizeRemoteConnection } from "./remote-connection";
import type { OverlayStats, OverlayTrack, RemotePlaybackConnection } from "../shared/types";

const MAX_RPC_BUFFER_BYTES = 256 * 1024;
const MAX_STRING_BYTES = 512;
/** How much of the helper's latest error output is kept for the log. */
const MAX_HELPER_OUTPUT_CHARS = 4096;
/** mpv can write the reason for a failure just after the event that reports it. */
const HELPER_OUTPUT_SETTLE_MS = 500;
/** A converted stream that ends further than this from the end of the movie has failed. */
const CONVERSION_END_SLACK_SEC = 30;
const MAC_PLAYER_BUNDLE_ID = "com.lukasdahlgren.lumex.player";
let cachedDarwinUserCacheDir: string | null | undefined;

/**
 * Verifies that `dir` is a real directory (not a symlink) directly under `expectedParent`, owned by
 * the current user with private 0700 permissions. Refuses any symlinked or tampered directory so a
 * compromised sandboxed player cannot widen its Seatbelt `(subpath ...)` grant on the next launch.
 */
export function verifyOwnedCacheDir(dir: string, expectedParent: string, expectedName: string): string | undefined {
  try {
    fs.mkdirSync(expectedParent, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return undefined;
      if ((stat.mode & 0o077) !== 0) {
        fs.chmodSync(dir, 0o700);
        const recheck = fs.lstatSync(dir);
        if (!recheck.isDirectory() || recheck.isSymbolicLink() || (recheck.mode & 0o077) !== 0) return undefined;
      }
    }
    const realParent = fs.realpathSync(expectedParent);
    const realDir = fs.realpathSync(dir);
    if (realDir !== path.join(realParent, expectedName)) return undefined;
    return realDir;
  } catch {
    return undefined;
  }
}

/** Resolves DARWIN_USER_CACHE_DIR asynchronously at app startup so player launch never blocks on getconf. */
export function prewarmDarwinMetalCacheDir(): void {
  if (process.platform !== "darwin" || cachedDarwinUserCacheDir !== undefined) return;
  execFile("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8", timeout: 2000 }, (err, stdout) => {
    if (cachedDarwinUserCacheDir !== undefined) return;
    const raw = !err && stdout ? stdout.trim() : "";
    cachedDarwinUserCacheDir = raw && path.isAbsolute(raw) ? raw : null;
  });
}

function resolveDarwinMetalCacheDir(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  if (cachedDarwinUserCacheDir === undefined) {
    try {
      const raw = execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], {
        encoding: "utf8",
        timeout: 500,
      }).trim();
      if (raw && path.isAbsolute(raw)) cachedDarwinUserCacheDir = raw;
    } catch {
      // Transient timeout/error: leave undefined so a later launch or async prewarm can succeed.
      return undefined;
    }
  }
  if (!cachedDarwinUserCacheDir) return undefined;
  return verifyOwnedCacheDir(
    path.join(cachedDarwinUserCacheDir, MAC_PLAYER_BUNDLE_ID),
    cachedDarwinUserCacheDir,
    MAC_PLAYER_BUNDLE_ID,
  );
}
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_EVENT_TYPES = new Set(["start-file", "file-loaded", "end-file", "trace"]);
const ALLOWED_END_REASONS = new Set(["eof", "stop", "quit", "error", "redirect", "unknown"]);

export interface HelperStatus {
  pid?: number;
  positionSec?: number;
  durationSec?: number;
  paused?: boolean;
  /** The helper's startup hold keeps the movie paused until it is fullscreen and buffered. */
  starting?: boolean;
  volume?: number;
  mute?: boolean;
  seekable?: boolean;
  fullscreen?: boolean;
  fullscreenTransition?: boolean;
  videoCovered?: boolean;
  seekLoading?: boolean;
  seekPending?: boolean;
  seekTarget?: number;
  videoAspect?: number;
  /** The movie is PQ or HLG; the host window then keeps sending the screen's HDR headroom. */
  videoHDR?: boolean;
  contextId?: number;
  mediaTitle?: string;
  subScale?: number;
  subBrightness?: number;
  /** mpv sub-pos: 100 is the bottom of the picture, lower raises subtitles. */
  subPos?: number;
  /** Subtitle text color and dark box, from the player's subtitle settings. */
  subYellow?: boolean;
  subBackground?: boolean;
  buffering?: boolean;
  bufferPercent?: number;
  cacheSeconds?: number;
  cacheEof?: boolean;
  audioTrack?: string;
  subtitleTrack?: string;
  tracks?: OverlayTrack[];
  /** mpv's chapter-list, parsed when the file opened (no extra reads). */
  chapters?: ChapterEntry[];
}

export interface HelperWindowState {
  visible: boolean;
  miniaturized: boolean;
  focused: boolean;
  fullscreen: boolean;
  borderlessFullscreen: boolean;
  transitioning: boolean;
  moving?: boolean;
  boundsX: number;
  boundsY: number;
  boundsWidth: number;
  boundsHeight: number;
  surfaceAttached?: boolean;
  contextId?: number;
}

export type ValidatedHelperMessage =
  | { kind: "response"; id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }
  | { kind: "ready"; pid: number }
  | { kind: "surface-ready"; contextId: number; width: number; height: number; scale: number }
  | { kind: "event"; type: "start-file" | "file-loaded" | "end-file"; reason?: string; error?: string }
  /** A line for --trace-playback: the player's hold timings and dropped frames. */
  | { kind: "event"; type: "trace"; detail: string }
  | { kind: "status"; status: HelperStatus };

export interface NativeObserveCallbacks {
  buffering?: (waiting: boolean) => void;
  cache?: (seconds: number | undefined, eof: boolean) => void;
  settings?: (status: HelperStatus) => void;
  volume?: (value: number) => void;
  ready?: () => void;
  loaded: () => void;
  chapters?: (chapters: ChapterEntry[]) => void;
  skip?: (kind: "intro" | "credits" | "up-next") => void;
  mark?: (kind: "intro-end" | "credits-start") => void;
  upNextSelect?: (id: string) => void;
  upNextDismiss?: () => void;
  upNextClose?: () => void;
  selectQuality?: (quality: string) => void;
  /** The remote host's converted stream failed at this position. The player waits for another load. */
  conversionFailed?: (error: string, positionSec: number) => void;
  renameTrack?: (type: "audio" | "sub", id: string, name: string) => void;
  progress: (position: number, duration: number | null, ended: boolean, final: boolean) => void;
  state?: (state: {
    positionSec: number;
    durationSec: number | null;
    paused: boolean;
    starting: boolean;
    connected: boolean;
    loaded: boolean;
    ended: boolean;
    eof?: boolean;
  }) => void;
}

export type SandboxScope =
  | { kind: "loopback"; port?: number }
  | { kind: "local"; canonicalPath: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 6) return true;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return true;
      if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) return true;
    }
  }
  return false;
}

function sanitizeTrackValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "no" || trimmed === "auto" || /^\d{1,6}$/.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function sanitizeTracks(raw: unknown): OverlayTrack[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: OverlayTrack[] = [];
  for (const item of raw.slice(0, 128)) {
    if (!isPlainObject(item)) continue;
    if (typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id < 0) continue;
    if (item.type !== "audio" && item.type !== "sub") continue;
    const track: OverlayTrack = { id: item.id, type: item.type };
    if (typeof item.title === "string" && item.title.trim()) track.title = item.title.slice(0, 160);
    if (typeof item.lang === "string" && item.lang.trim()) track.lang = item.lang.slice(0, 32);
    if (typeof item.codec === "string" && item.codec.trim()) track.codec = item.codec.slice(0, 48);
    if (typeof item.channels === "string" && item.channels.trim()) track.channels = item.channels.slice(0, 32);
    if (typeof item.selected === "boolean") track.selected = item.selected;
    if (typeof item.default === "boolean") track.default = item.default;
    if (typeof item.forced === "boolean") track.forced = item.forced;
    if (item.external === true) track.external = true;
    out.push(track);
  }
  return out;
}

function sanitizeStatus(raw: unknown): HelperStatus | null {
  if (!isPlainObject(raw)) return null;
  const status: HelperStatus = {};
  if (typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0) {
    status.pid = raw.pid;
  }
  if (typeof raw.positionSec === "number" && Number.isFinite(raw.positionSec) && raw.positionSec >= 0 && raw.positionSec <= 1e9) {
    status.positionSec = raw.positionSec;
  }
  if (typeof raw.durationSec === "number" && Number.isFinite(raw.durationSec) && raw.durationSec > 0 && raw.durationSec <= 1e9) {
    status.durationSec = raw.durationSec;
  }
  if (isPlaybackVolume(raw.volume)) status.volume = raw.volume;
  if (typeof raw.mute === "boolean") status.mute = raw.mute;
  if (typeof raw.seekable === "boolean") status.seekable = raw.seekable;
  if (typeof raw.paused === "boolean") {
    status.paused = raw.paused;
  }
  if (typeof raw.starting === "boolean") status.starting = raw.starting;
  if (typeof raw.fullscreen === "boolean") {
    status.fullscreen = raw.fullscreen;
  }
  if (typeof raw.fullscreenTransition === "boolean") status.fullscreenTransition = raw.fullscreenTransition;
  if (typeof raw.videoCovered === "boolean") status.videoCovered = raw.videoCovered;
  if (typeof raw.seekLoading === "boolean") status.seekLoading = raw.seekLoading;
  if (typeof raw.seekPending === "boolean") status.seekPending = raw.seekPending;
  if (typeof raw.seekTarget === "number" && Number.isFinite(raw.seekTarget) && raw.seekTarget >= 0 && raw.seekTarget <= 1e9) {
    status.seekTarget = raw.seekTarget;
  }
  if (typeof raw.videoAspect === "number" && Number.isFinite(raw.videoAspect) && raw.videoAspect >= 0.1 && raw.videoAspect <= 10) {
    status.videoAspect = raw.videoAspect;
  }
  if (typeof raw.videoHDR === "boolean") status.videoHDR = raw.videoHDR;
  if (typeof raw.contextId === "number" && Number.isSafeInteger(raw.contextId) && raw.contextId >= 1 && raw.contextId <= 0xffffffff) {
    status.contextId = raw.contextId;
  }
  if (typeof raw.mediaTitle === "string") status.mediaTitle = raw.mediaTitle.slice(0, MAX_STRING_BYTES);
  if (typeof raw.subScale === "number" && Number.isFinite(raw.subScale) && raw.subScale >= 0.25 && raw.subScale <= 4) {
    status.subScale = raw.subScale;
  }
  if (typeof raw.subBrightness === "number" && Number.isFinite(raw.subBrightness) && raw.subBrightness >= 10 && raw.subBrightness <= 500) {
    status.subBrightness = raw.subBrightness;
  }
  if (isSubtitlePosition(raw.subPos)) status.subPos = raw.subPos;
  if (typeof raw.subYellow === "boolean") status.subYellow = raw.subYellow;
  if (typeof raw.subBackground === "boolean") status.subBackground = raw.subBackground;
  if (typeof raw.buffering === "boolean") status.buffering = raw.buffering;
  if (typeof raw.cacheSeconds === "number" && Number.isFinite(raw.cacheSeconds)) status.cacheSeconds = raw.cacheSeconds;
  if (typeof raw.cacheEof === "boolean") status.cacheEof = raw.cacheEof;
  if (typeof raw.bufferPercent === "number" && Number.isFinite(raw.bufferPercent) && raw.bufferPercent >= 0 && raw.bufferPercent <= 100) {
    status.bufferPercent = Math.round(raw.bufferPercent);
  }
  const audioTrack = sanitizeTrackValue(raw.audioTrack);
  if (audioTrack !== undefined) status.audioTrack = audioTrack;
  const subtitleTrack = sanitizeTrackValue(raw.subtitleTrack);
  if (subtitleTrack !== undefined) status.subtitleTrack = subtitleTrack;
  const tracks = sanitizeTracks(raw.tracks);
  if (tracks !== undefined) status.tracks = tracks;
  if (Array.isArray(raw.chapters)) status.chapters = sanitizeChapters(raw.chapters).slice(0, 256);
  return status;
}

function sanitizePlainResult(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(key) || key.length > 64) continue;
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string") out[key] = value.slice(0, MAX_STRING_BYTES);
  }
  return out;
}

/** Validate any incoming JSON-RPC line from the sandboxed helper as untrusted data. */
export function validateHelperMessage(rawLine: string): ValidatedHelperMessage | null {
  if (typeof rawLine !== "string" || rawLine.length === 0 || Buffer.byteLength(rawLine, "utf8") > MAX_RPC_BUFFER_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || hasForbiddenKeys(parsed)) return null;
  if (parsed.jsonrpc !== "2.0") return null;

  // JSON-RPC Response
  if ("id" in parsed && parsed.id !== undefined) {
    const id = parsed.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
    if ("error" in parsed && parsed.error !== undefined) {
      if (!isPlainObject(parsed.error)) return null;
      const code = parsed.error.code;
      const message = parsed.error.message;
      if (typeof code !== "number" || !Number.isSafeInteger(code)) return null;
      const safeMsg = typeof message === "string" ? message.slice(0, MAX_STRING_BYTES) : "Helper error";
      return { kind: "response", id, error: { code, message: safeMsg } };
    }
    if ("result" in parsed && isPlainObject(parsed.result)) {
      return { kind: "response", id, result: sanitizePlainResult(parsed.result) };
    }
    return null;
  }

  // JSON-RPC Notification
  const method = parsed.method;
  const params = parsed.params;
  if (typeof method !== "string" || !isPlainObject(params)) return null;

  if (method === "ready") {
    if (typeof params.pid !== "number" || !Number.isSafeInteger(params.pid) || params.pid <= 0) return null;
    return { kind: "ready", pid: params.pid };
  }

  if (method === "surface-ready") {
    const { contextId, width, height, scale } = params;
    if (
      typeof contextId !== "number" || !Number.isSafeInteger(contextId) || contextId < 1 || contextId > 0xffffffff ||
      typeof width !== "number" || !Number.isFinite(width) || width < 1 || width > 16384 ||
      typeof height !== "number" || !Number.isFinite(height) || height < 1 || height > 16384 ||
      typeof scale !== "number" || !Number.isFinite(scale) || scale < 0.5 || scale > 4
    ) {
      return null;
    }
    return { kind: "surface-ready", contextId, width, height, scale };
  }

  if (method === "event") {
    const type = params.type;
    if (typeof type !== "string" || !ALLOWED_EVENT_TYPES.has(type)) return null;
    if (type === "end-file") {
      const reason = typeof params.reason === "string" && ALLOWED_END_REASONS.has(params.reason)
        ? params.reason
        : "unknown";
      const err = typeof params.error === "string" ? params.error.slice(0, MAX_STRING_BYTES) : undefined;
      return { kind: "event", type: "end-file", reason, ...(err ? { error: err } : {}) };
    }
    if (type === "trace") {
      if (typeof params.detail !== "string") return null;
      return { kind: "event", type: "trace", detail: params.detail.slice(0, MAX_STRING_BYTES) };
    }
    return { kind: "event", type: type as "start-file" | "file-loaded" };
  }

  if (method === "status") {
    const status = sanitizeStatus(params);
    if (!status) return null;
    return { kind: "status", status };
  }

  return null;
}

export function usesNativeMacPlayer(): boolean {
  return process.platform === "darwin" && Boolean(process.versions.electron);
}

export function nativeMacAssets(): string {
  const root = path.resolve(__dirname, "../..");
  return path.join(path.basename(root) === "app.asar" ? `${root}.unpacked` : root, "assets");
}

export function nativeMacPlayerPath(): string {
  const root = path.resolve(__dirname, "../..");
  const helpers = path.basename(root) === "app.asar"
    ? path.resolve(root, "../../Helpers")
    : path.join(root, "assets", "mac-native");
  return path.join(helpers, "Lumex Player.app", "Contents", "MacOS", "Lumex Player");
}

let activeSession: NativePlayerSession | null = null;
let hostOwnerSession: NativePlayerSession | null = null;

export function getActiveNativeSession(): NativePlayerSession | null {
  if (!activeSession || activeSession.exitCode !== null || activeSession.killed) return null;
  return activeSession;
}

export async function getActiveNativeWindowState(): Promise<Record<string, unknown> | null> {
  if (!activeSession || activeSession.exitCode !== null || activeSession.killed) return null;
  try {
    return await activeSession.getWindowState();
  } catch {
    return null;
  }
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Private player folders that still exist. Quitting ends Lumex before the helper reports its exit. */
const sessionTempDirs = new Set<string>();
let exitHooked = false;

function createSessionTempDir(): string {
  if (!exitHooked) {
    exitHooked = true;
    process.once("exit", removeSessionTempDirs);
  }
  const dir = createSandboxTempDir("lumex-player-home-");
  sessionTempDirs.add(dir);
  return dir;
}

function removeSessionTempDirs(): void {
  for (const dir of sessionTempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* macOS clears its temp folder later. */ }
  }
}

/** A quality the remote host converts (see urlForQuality in remote-host.ts). main.m tells them apart the same way. */
function isConvertedStream(url: string): boolean {
  return isLoopbackHttpUrl(url) && url.includes("/hls/master.m3u8");
}

/**
 * Out-of-process, Seatbelt-sandboxed macOS native libmpv player session.
 * Communicates strictly over a 0700 Unix domain socket using JSON-RPC 2.0.
 */
export class NativePlayerSession extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly sandboxScope: SandboxScope;
  /** The high-quality rendering preference the helper starts with. */
  readonly highQuality = readHighQualityVideo();

  private readonly socketPath: string;
  private readonly initialLoad: InitialTracks & { url: string; title: string; start: number; audioLanguage: string };
  private readonly prewarmOnly: boolean;
  private watchIdle: boolean;
  private workerWatch: MacWorkerWatchHandle | null = null;
  private readonly sandboxTempDir: string;
  private readonly server: net.Server;
  private client: net.Socket | null = null;
  private child: ChildProcess | null = null;
  private readBuffer = "";
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private ready = false;
  private readyResolvers: Array<() => void> = [];
  private readyRejectors: Array<(err: Error) => void> = [];
  private cleanedUp = false;
  private unrefRequested = false;

  // In-process macOS player host window (NSWindow + CALayerHost + NativeHUD inside Lumex.app).
  private readonly host: NativeMacPlayerHostHandle | null;
  private readonly hostListener: NativeMacPlayerHostEventListener;
  private ownsHostWindow = false;
  private latestGeometry: HostGeometry | null = null;
  private surfaceContextId = 0;
  private upNextArmedForEof = false;
  private statsInFlight = false;
  /** The latest load: whether the host converts it, and where it started. */
  private currentLoad: { converted: boolean; start: number };
  private helperOutput = "";

  // Tracked playback state for observers.
  private connected = false;
  private loaded = false;
  private awaitingStartFile = false;
  private ended = false;
  private eof = false;
  private finished = false;
  private paused = false;
  private starting = false;
  private position: number | null = null;
  private duration: number | null = null;
  private lastSave = 0;
  private observer: NativeObserveCallbacks | null = null;

  constructor(
    socketPath: string,
    url: string,
    title: string,
    start: number,
    options?: {
      prewarm?: boolean;
      audioLanguage?: string;
      tracks?: InitialTracks;
      host?: NativeMacPlayerHostHandle | null;
    },
  ) {
    super();
    this.socketPath = socketPath;
    this.currentLoad = { converted: isConvertedStream(url), start };
    this.initialLoad = { url, title, start, audioLanguage: options?.audioLanguage ?? "en", ...options?.tracks };
    this.prewarmOnly = Boolean(options?.prewarm);
    this.watchIdle = this.prewarmOnly;
    this.host = options && "host" in options ? (options.host ?? null) : getSharedNativeMacPlayerHost();
    this.hostListener = (event) => this.handleHostEvent(event);
    const isLoopback = isLoopbackHttpUrl(url);
    const loopbackPort = extractLoopbackPort(url);
    if (isLoopback && !loopbackPort) throw new Error("Invalid playback proxy port");
    const localFilePath = !isLoopback && path.isAbsolute(url) ? canonicalizePath(url) : undefined;
    // Refuse a path the sandbox profile cannot express before creating anything on disk.
    if (localFilePath) sbplQuote(localFilePath);
    this.sandboxTempDir = createSessionTempDir();
    this.sandboxScope = isLoopback
      ? { kind: "loopback", port: loopbackPort }
      : { kind: "local", canonicalPath: localFilePath || url };

    const socketDir = path.dirname(socketPath);
    if (process.platform !== "win32") {
      try { fs.chmodSync(socketDir, 0o700); } catch { /* Best effort. */ }
    }

    const assetsDir = nativeMacAssets();
    const helperBin = nativeMacPlayerPath();
    const helperContents = path.dirname(path.dirname(helperBin));
    // The smoke test runs in unpackaged Electron. No environment-controlled grants in releases.
    const requestedSnapshot = process.env.LUMEX_NATIVE_SMOKE_SNAPSHOT;
    const snapshotPath = requestedSnapshot && path.isAbsolute(requestedSnapshot) &&
      path.basename(path.resolve(__dirname, "../..")) !== "app.asar" && require("electron").app?.isPackaged === false
      ? requestedSnapshot : undefined;
    const cacheParent = path.join(os.homedir(), "Library", "Caches", "Lumex");
    const canonCacheDir = verifyOwnedCacheDir(path.join(cacheParent, "player-cache"), cacheParent, "player-cache");
    const verifiedShaderCacheDir = canonCacheDir
      ? verifyOwnedCacheDir(path.join(canonCacheDir, "shaders"), canonCacheDir, "shaders")
      : undefined;
    const metalCacheDir = resolveDarwinMetalCacheDir();

    const profile = buildPlayerSandboxProfile({
      executable: helperBin,
      socketDir,
      tempDir: this.sandboxTempDir,
      cacheDir: canonCacheDir,
      metalCacheDir,
      readOnlyDirs: [assetsDir, helperContents],
      localFilePath,
      allowLoopbackTcp: isLoopback,
      loopbackPort,
      snapshotPath,
    });

    const helperArgs = [
      "--ipc-socket",
      canonicalizePath(socketPath),
      "--resources",
      canonicalizePath(assetsDir),
      ...(snapshotPath ? ["--snapshot", canonicalizePath(snapshotPath)] : []),
    ];

    // lumex-sandbox ships next to the helper binary in the same signed bundle.
    const wrapped = wrapMacSandbox(helperBin, helperArgs, profile, { memoryMiB: MAC_WORKER_KERNEL_MEMORY_MIB.player },
      path.join(path.dirname(helperBin), "lumex-sandbox"));
    const volume = readPlaybackVolume();
    const env = createSanitizedEnv({
      homeDir: this.sandboxTempDir,
      tmpDir: this.sandboxTempDir,
    });

    const icdPath = canonicalizePath(path.join(helperContents, "Resources", "MoltenVK_icd.json"));
    env.VK_DRIVER_FILES = icdPath;
    env.VK_ICD_FILENAMES = icdPath;
    if (canonCacheDir) env.XDG_CACHE_HOME = canonCacheDir;
    if (verifiedShaderCacheDir) env.LUMEX_SHADER_CACHE_DIR = verifiedShaderCacheDir;

    if (volume !== undefined) env.GW_PLAYBACK_VOLUME = String(volume);
    env.LUMEX_HIGH_QUALITY_VIDEO = this.highQuality ? "1" : "0";
    const memory = playbackMemoryPlan();
    env.LUMEX_BUFFER_FORWARD_MIB = String(memory.forwardMiB);
    env.LUMEX_BUFFER_BACK_MIB = String(memory.backMiB);
    env.LUMEX_BUFFER_READAHEAD_SECS = String(memory.readaheadSecs);

    this.server = net.createServer((socket) => {
      if (this.client || this.cleanedUp) {
        socket.destroy();
        return;
      }
      this.client = socket;
      if (this.unrefRequested) socket.unref();
      this.connected = true;
      this.notifyObserverState();
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => this.handleIncomingChunk(chunk));
      socket.on("error", () => { /* Handled via close/exit. */ });
      socket.on("close", () => {
        this.connected = false;
        if (!this.ended) this.saveObserverProgress(true, false, true);
        this.notifyObserverState();
        this.rejectAllPending(new Error("Helper IPC disconnected"));
      });
    });

    this.server.once("error", (err) => {
      this.cleanup(1, null);
      this.emit("error", err);
    });

    if (!this.prewarmOnly) {
      this.openHostWindow(title, this.initialLoad.audioLanguage);
    }

    this.server.listen(socketPath, () => {
      if (this.cleanedUp) return;
      if (this.unrefRequested) this.server.unref();
      if (process.platform !== "win32") {
        try { fs.chmodSync(socketPath, 0o600); } catch { /* Best effort. */ }
      }
      let proc: ChildProcess;
      try {
        proc = spawn(wrapped.command, wrapped.args, {
          stdio: ["ignore", "ignore", "pipe"],
          env,
          windowsHide: true,
        });
      } catch (err) {
        this.cleanup(1, null);
        this.emit("error", err);
        return;
      }
      this.workerWatch = watchMacWorkerMemory(
        proc,
        MAC_WORKER_MEMORY_MIB.player,
        MAC_WORKER_CPU_PERCENT.player,
        { idle: this.watchIdle },
      );
      this.child = proc;
      this.pid = proc.pid;
      activeSession = this;
      if (this.unrefRequested) proc.unref();
      // Reading stderr also keeps the helper from blocking on a full pipe.
      proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        this.helperOutput = (this.helperOutput + chunk).slice(-MAX_HELPER_OUTPUT_CHARS);
      });
      // After "exit", once the last output is read.
      proc.once("close", (code, signal) => {
        if (!this.killed && (code || signal)) this.logHelperOutput();
      });

      proc.once("spawn", () => {
        this.pid = proc.pid;
        this.emit("spawn");
      });

      proc.once("error", (err) => {
        this.cleanup(1, null);
        this.emit("error", err);
      });

      proc.once("exit", (code, signal) => {
        this.exitCode = code ?? (signal ? 1 : 0);
        this.signalCode = signal;
        this.cleanup(this.exitCode, signal);
        this.emit("exit", this.exitCode, signal);
      });
    });
  }

  private waitUntilReady(timeoutMs = 15_000): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.cleanedUp) return Promise.reject(new Error("Native player session closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Lumex Player did not become ready"));
      }, timeoutMs);
      timer.unref();
      this.readyResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.readyRejectors.push((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private handleIncomingChunk(chunk: string): void {
    this.readBuffer += chunk;
    if (Buffer.byteLength(this.readBuffer, "utf8") > MAX_RPC_BUFFER_BYTES) {
      this.kill();
      return;
    }
    let newline: number;
    while ((newline = this.readBuffer.indexOf("\n")) >= 0) {
      const line = this.readBuffer.slice(0, newline);
      this.readBuffer = this.readBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      const msg = validateHelperMessage(line);
      if (!msg) continue;
      this.dispatchValidatedMessage(msg);
    }
  }

  private dispatchValidatedMessage(msg: ValidatedHelperMessage): void {
    if (msg.kind === "response") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`helper: ${msg.error.message}`));
      else entry.resolve(msg.result || {});
      return;
    }

    if (msg.kind === "ready") {
      if (!this.ready) {
        this.ready = true;
        // Dispatch geometry and the initial load before waking queued RPC callers so load always goes first.
        if (!this.prewarmOnly) {
          if (this.latestGeometry) {
            void this.sendRpcDirect("setSurfaceGeometry", { ...this.latestGeometry }, 3000).catch(() => {});
          }
          void this.sendRpcDirect("load", this.initialLoad, 5000).catch(() => {
            if (!this.cleanedUp) this.kill();
          });
        }
        const resolvers = this.readyResolvers.splice(0);
        this.readyRejectors.length = 0;
        for (const fn of resolvers) fn();
      }
      this.observer?.ready?.();
      this.notifyObserverState();
      return;
    }

    if (msg.kind === "surface-ready") {
      this.surfaceContextId = msg.contextId;
      if (this.ownsHostWindow && this.host) {
        this.host.attachSurface(msg.contextId, msg.width, msg.height, msg.scale);
      }
      return;
    }

    if (msg.kind === "event") {
      if (msg.type === "trace") {
        tracePlayback(msg.detail);
        return;
      }
      tracePlayback(`helper ${msg.type}${"reason" in msg && msg.reason ? ` (${msg.reason})` : ""}`);
      if (msg.type === "start-file") {
        this.setWatchIdle(false);
        this.awaitingStartFile = false;
        this.upNextArmedForEof = false;
        this.ended = false;
        this.eof = false;
        this.loaded = false;
        this.finished = false;
        this.position = null;
        this.duration = null;
        this.notifyObserverState();
      } else if (msg.type === "file-loaded") {
        if (this.awaitingStartFile) return;
        this.markObserverLoaded();
        this.notifyObserverState();
      } else if (msg.type === "end-file") {
        if (this.awaitingStartFile) return;
        if (msg.reason === "error" && this.currentLoad.converted) {
          this.failConversion(msg.error ?? "unknown error");
          return;
        }
        // FFmpeg skips segments the host does not deliver, so a lost stream looks like the end of the movie.
        if (msg.reason === "eof" && this.currentLoad.converted && this.position !== null && this.duration !== null &&
            this.duration - this.position > CONVERSION_END_SLACK_SEC) {
          this.failConversion("the stream ended early");
          return;
        }
        this.ended = true;
        this.eof = msg.reason === "eof";
        this.saveObserverProgress(true, this.eof, true);
        if (this.eof && !this.upNextArmedForEof && this.ownsHostWindow && this.host) {
          this.host.detachSurface();
          this.host.closeWindow();
        }
        this.notifyObserverState();
      }
      return;
    }

    if (msg.kind === "status") {
      if (this.awaitingStartFile) return;
      const s = msg.status;
      if (this.ownsHostWindow && this.host) {
        this.host.updateStatus(s as Record<string, unknown>);
      }
      if (s.chapters) {
        try { this.observer?.chapters?.(s.chapters); } catch { /* UI must not interrupt playback. */ }
      }
      if (s.positionSec !== undefined) {
        this.position = s.positionSec;
        this.markObserverLoaded();
        this.saveObserverProgress(false, false);
      }
      if (s.durationSec !== undefined) {
        this.duration = s.durationSec;
      }
      if (s.volume !== undefined) this.observer?.volume?.(s.volume);
      if (s.starting !== undefined) this.starting = s.starting;
      if (s.paused !== undefined) {
        this.paused = s.paused;
        if (this.paused) this.saveObserverProgress(true, false);
      }
      this.observer?.settings?.(s);
      if (s.buffering !== undefined) this.observer?.buffering?.(s.buffering);
      this.observer?.cache?.(s.cacheSeconds, s.cacheEof === true);
      this.emit("status", s);
      this.notifyObserverState();
    }
  }

  /** The helper stays open after this so the original can load in the same window. */
  private failConversion(error: string): void {
    const position = this.position ?? this.currentLoad.start;
    this.awaitingStartFile = true; // Ignore the failed stream's last events.
    setTimeout(() => this.logHelperOutput(), HELPER_OUTPUT_SETTLE_MS).unref();
    if (this.observer?.conversionFailed) this.observer.conversionFailed(error, position);
    else this.kill();
  }

  private logHelperOutput(): void {
    const output = this.helperOutput.trim();
    this.helperOutput = "";
    if (output) diagnosticLog("app", `[playback] ${new Date().toISOString()} player output:\n${output}`);
  }

  private openHostWindow(title: string, audioLanguage: string): void {
    if (!this.host || this.cleanedUp) return;
    if (hostOwnerSession && hostOwnerSession !== this) {
      hostOwnerSession.ownsHostWindow = false;
    }
    hostOwnerSession = this;
    this.ownsHostWindow = true;
    this.host.setEventListener(this.hostListener);
    this.host.openWindow({ title, fullscreen: true, audioLanguage });
  }

  private releaseHostWindow(): void {
    if (!this.ownsHostWindow) return;
    this.ownsHostWindow = false;
    if (hostOwnerSession === this) hostOwnerSession = null;
    if (!this.host) return;
    this.host.clearEventListener(this.hostListener);
    this.host.detachSurface();
    this.host.closeWindow();
  }

  private handleHostEvent(event: NativeMacPlayerHostEvent): void {
    if (this.cleanedUp || !this.ownsHostWindow) return;
    switch (event.type) {
      case "geometry-changed":
        this.latestGeometry = {
          width: event.width,
          height: event.height,
          scale: event.scale,
          screenX: event.screenX,
          screenY: event.screenY,
          fullscreen: event.fullscreen,
          headroom: event.headroom,
        };
        if (this.ready) {
          void this.sendRpcDirect("setSurfaceGeometry", { ...this.latestGeometry }, 3000).catch(() => {});
        }
        break;
      case "window-state":
        this.emit("window-state", event.state);
        break;
      case "close-requested":
        if (!this.ended) this.saveObserverProgress(true, false, true);
        this.releaseHostWindow();
        void this.quit().catch(() => { this.kill(); });
        break;
      case "request-stats":
        if (this.ready && !this.statsInFlight) {
          this.statsInFlight = true;
          void this.getStats()
            .then((stats) => {
              if (stats && this.ownsHostWindow && this.host) this.host.updateStats(stats);
            })
            .catch(() => {})
            .finally(() => { this.statsInFlight = false; });
        }
        break;
      case "toggle-pause":
        void this.togglePause().catch(() => {});
        break;
      case "set-paused":
        void this.pause(event.paused).catch(() => {});
        break;
      case "seek-relative":
        if (this.ready) void this.sendRpcDirect("seekRelative", { deltaSec: event.deltaSec }).catch(() => {});
        break;
      case "seek-keyframes":
        if (this.ready) void this.sendRpcDirect("seekKeyframes", { positionSec: event.positionSec }).catch(() => {});
        break;
      case "set-volume":
        if (this.ready) void this.sendRpcDirect("setVolume", { volume: event.volume }).catch(() => {});
        break;
      case "add-volume":
        if (this.ready) void this.sendRpcDirect("addVolume", { delta: event.delta }).catch(() => {});
        break;
      case "toggle-mute":
        if (this.ready) void this.sendRpcDirect("toggleMute", {}).catch(() => {});
        break;
      case "set-audio-track":
        void this.setAudioTrack(event.trackId).catch(() => {});
        break;
      case "set-subtitle-track":
        void this.setSubtitleTrack(event.trackId).catch(() => {});
        break;
      case "set-subtitle-appearance":
        void this.setSubtitleAppearance(event.yellow, event.background).catch(() => {});
        break;
      case "set-sub-scale":
        void this.setSubScale(event.scale).catch(() => {});
        break;
      case "set-sub-pos":
        void this.setSubPos(event.position).catch(() => {});
        break;
      case "set-sub-brightness":
        void this.setSubBrightness(event.brightness).catch(() => {});
        break;
      case "keypress":
        if (this.ready) void this.sendRpcDirect("keypress", { key: event.key }).catch(() => {});
        break;
      case "skip":
        try { this.observer?.skip?.(event.kind); } catch { /* UI must not interrupt playback. */ }
        break;
      case "mark":
        try { this.observer?.mark?.(event.kind); } catch { /* UI must not interrupt playback. */ }
        break;
      case "up-next-select":
        try { this.observer?.upNextSelect?.(event.id); } catch { /* UI must not interrupt playback. */ }
        break;
      case "up-next-dismiss":
        try { this.observer?.upNextDismiss?.(); } catch { /* UI must not interrupt playback. */ }
        break;
      case "up-next-close":
        try { this.observer?.upNextClose?.(); } catch { /* UI must not interrupt playback. */ }
        break;
      case "select-quality":
        try { this.observer?.selectQuality?.(event.quality); } catch { /* UI must not interrupt playback. */ }
        break;
      case "rename-track":
        try { this.observer?.renameTrack?.(event.track, event.id, event.name); } catch { /* UI must not interrupt playback. */ }
        break;
    }
  }

  private markObserverLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.observer?.loaded();
    } catch {
      /* Keep playback running if persistence fails. */
    }
  }

  private saveObserverProgress(force: boolean, isEof: boolean, final = false): void {
    if (this.position === null || (!force && Date.now() - this.lastSave < 10_000)) return;
    this.lastSave = Date.now();
    this.finished ||= isEof;
    try {
      this.observer?.progress(this.position, this.duration, this.finished, final);
    } catch {
      /* A disk error must not stop playback. */
    }
  }

  private notifyObserverState(): void {
    try {
      this.observer?.state?.({
        positionSec: this.position ?? 0,
        durationSec: this.duration,
        paused: this.paused,
        starting: this.starting,
        connected: this.connected,
        loaded: this.loaded,
        ended: this.ended,
        eof: this.eof,
      });
    } catch {
      /* UI must not interrupt playback. */
    }
  }

  observe(callbacks: NativeObserveCallbacks): () => void {
    this.observer = callbacks;
    // On a reused/prewarmed helper, ignore stale status and end-file events from the
    // previous movie until the new movie's start-file arrives.
    this.awaitingStartFile = this.ready;
    this.loaded = false;
    this.ended = false;
    this.eof = false;
    this.finished = false;
    this.position = null;
    this.duration = null;
    this.lastSave = 0;
    this.notifyObserverState();
    if (this.ready) {
      queueMicrotask(() => {
        if (this.observer === callbacks) callbacks.ready?.();
      });
    }
    return () => {
      if (this.observer === callbacks) {
        if (!this.ended) this.saveObserverProgress(true, false, true);
        this.observer = null;
      }
    };
  }

  private sendRpcDirect(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 3000,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(new Error("Helper RPC cancelled"));
    if (!this.client || this.client.destroyed || this.cleanedUp) {
      return Promise.reject(new Error("Helper IPC not connected"));
    }
    const id = this.nextRequestId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const abort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error("Helper RPC cancelled"));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", abort);
        reject(new Error(`Helper RPC '${method}' timed out`));
      }, timeoutMs);
      timer.unref();
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve: (res) => {
          signal?.removeEventListener("abort", abort);
          resolve(res);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", abort);
          reject(err);
        },
        timer,
      });
      this.client!.write(payload, (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            signal?.removeEventListener("abort", abort);
            reject(err);
          }
        }
      });
    });
  }

  private async callRpc(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 3000,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new Error("Helper RPC cancelled");
    await this.waitUntilReady(timeoutMs);
    return this.sendRpcDirect(method, params, timeoutMs, signal);
  }

  private setWatchIdle(idle: boolean): void {
    this.watchIdle = idle;
    this.workerWatch?.setIdle(idle);
  }

  async load(url: string, title: string, start: number, signal?: AbortSignal, audioLanguage = "en", tracks?: InitialTracks): Promise<void> {
    this.setWatchIdle(false);
    this.upNextArmedForEof = false;
    this.awaitingStartFile = true;
    this.currentLoad = { converted: isConvertedStream(url), start };
    this.loaded = false;
    this.ended = false;
    this.eof = false;
    this.finished = false;
    this.position = null;
    this.duration = null;
    this.openHostWindow(title, audioLanguage);
    if (this.latestGeometry) {
      try {
        await this.callRpc("setSurfaceGeometry", { ...this.latestGeometry }, 3000, signal);
      } catch {
        // load below will report any fatal IPC error.
      }
    }
    await this.callRpc("load", { url, title, start, audioLanguage, ...tracks }, 5000, signal);
    if (this.surfaceContextId > 0 && this.ownsHostWindow && this.host && this.latestGeometry) {
      this.host.attachSurface(
        this.surfaceContextId,
        this.latestGeometry.width,
        this.latestGeometry.height,
        this.latestGeometry.scale,
      );
    }
  }

  async play(signal?: AbortSignal): Promise<void> {
    await this.callRpc("play", {}, 3000, signal);
  }

  async pause(paused?: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("pause", paused === undefined ? {} : { paused }, 3000, signal);
  }

  async togglePause(signal?: AbortSignal): Promise<void> {
    await this.callRpc("togglePause", {}, 3000, signal);
  }

  async seek(positionSec: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("seek", { positionSec }, 3000, signal);
  }

  async setSubtitleAppearance(yellow: boolean, background: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSubtitleAppearance", { yellow, background }, 3000, signal);
  }

  async setSubPos(position: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSubPos", { position }, 3000, signal);
  }

  async setSubScale(scale: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSubScale", { scale }, 3000, signal);
  }

  async setSubBrightness(brightness: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSubBrightness", { brightness }, 3000, signal);
  }

  /** Turns the fixed high-quality rendering options on, or back to mpv's defaults. */
  async setVideoQuality(high: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setVideoQuality", { high }, 3000, signal);
  }

  async getStats(signal?: AbortSignal): Promise<OverlayStats | null> {
    const res = await this.callRpc("getStats", {}, 3000, signal);
    return res as OverlayStats;
  }

  async setAudioTrack(trackId: number | "no" | "auto", signal?: AbortSignal): Promise<void> {
    await this.callRpc("setAudioTrack", { trackId }, 3000, signal);
  }

  async setSubtitleTrack(trackId: number | "no" | "auto", signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSubtitleTrack", { trackId }, 3000, signal);
  }

  /** The tracks shown under a name the viewer gave them; every other track shows its own label. */
  async setTrackNames(names: readonly NamedTrack[], _signal?: AbortSignal): Promise<void> {
    if (this.ownsHostWindow) this.host?.setTrackNames(names);
  }

  /** Lets the startup hold end: the remembered tracks for this movie are restored. */
  async startupSettingsReady(signal?: AbortSignal): Promise<void> {
    await this.callRpc("startupSettingsReady", {}, 3000, signal);
  }

  /** Adds a sidecar subtitle from the loopback stream without selecting it. */
  async addSubtitle(url: string, title: string, lang?: string, signal?: AbortSignal): Promise<void> {
    await this.callRpc("addSubtitle", { url, title, ...(lang ? { lang } : {}) }, 3000, signal);
  }

  /** Shows Skip Intro / Skip Credits / Up Next or a short notice; "none" hides it. */
  async setSkipPrompt(kind: "intro" | "credits" | "up-next" | "notice" | "none", label = "", _signal?: AbortSignal): Promise<void> {
    if (this.ownsHostWindow) this.host?.setSkipPrompt(kind, label.slice(0, 80));
  }

  /** Shows or hides the in-player Up Next row (and optionally arms EOF stay-open). */
  async setUpNext(
    payload: {
      visible: boolean;
      ended?: boolean;
      autoplaySec?: number;
      armEof?: boolean;
      items?: UpNextPlayerCard[];
    },
    _signal?: AbortSignal,
  ): Promise<void> {
    if (payload.armEof !== undefined) this.upNextArmedForEof = payload.armEof;
    if (payload.visible) this.upNextArmedForEof = true;
    const sanitized: {
      visible: boolean;
      ended?: boolean;
      autoplaySec?: number;
      armEof?: boolean;
      items?: UpNextPlayerCard[];
    } = { visible: payload.visible };
    if (payload.ended !== undefined) sanitized.ended = payload.ended;
    if (payload.autoplaySec !== undefined) sanitized.autoplaySec = Math.max(0, Math.min(30, Math.round(payload.autoplaySec)));
    if (payload.armEof !== undefined) sanitized.armEof = payload.armEof;
    if (payload.items !== undefined) {
      sanitized.items = payload.items.slice(0, 6).map((item) => ({
        id: item.id.slice(0, 16),
        kind: item.kind,
        title: item.title.slice(0, 100),
        subtitle: item.subtitle.slice(0, 80),
      }));
    }
    if (this.ownsHostWindow) this.host?.setUpNext(sanitized);
  }

  /** Sends one bounded base64 JPEG/PNG poster thumbnail for an Up Next item. */
  async setUpNextPoster(id: string, data: string, _signal?: AbortSignal): Promise<void> {
    if (!this.ownsHostWindow || !this.host || !data) return;
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > 0 && bytes.length <= 64 * 1024) {
      this.host.setUpNextPoster(id.slice(0, 16), bytes);
    }
  }

  /** Enables or disables the in-player remote quality menu and sets the active quality value. */
  async setRemoteQuality(enabled: boolean, quality = "original", _signal?: AbortSignal): Promise<void> {
    const safeQuality = isValidRemoteStreamQuality(quality) ? quality : "original";
    if (this.ownsHostWindow) this.host?.setRemoteQuality(enabled, safeQuality);
  }

  /** Shows the remote host's connection in Playback info; null removes it. Unknown numbers are left out. */
  async setRemoteConnection(state: RemotePlaybackConnection | null, _signal?: AbortSignal): Promise<void> {
    if (!this.ownsHostWindow || !this.host) return;
    const params: Record<string, unknown> = { visible: state !== null };
    if (state) {
      const { hostLabel, status, bitsPerSecond, latencyMs } = sanitizeRemoteConnection(state);
      Object.assign(params, { host: hostLabel, status });
      if (bitsPerSecond !== null) params.bitsPerSecond = bitsPerSecond;
      if (latencyMs !== null) params.latencyMs = latencyMs;
    }
    this.host.setRemoteConnection(params);
  }

  async setFullscreen(fullscreen: boolean, _signal?: AbortSignal): Promise<void> {
    if (this.ownsHostWindow) this.host?.setFullscreen(fullscreen);
  }

  async stop(signal?: AbortSignal): Promise<void> {
    await this.callRpc("stop", {}, 3000, signal);
  }

  async quit(signal?: AbortSignal): Promise<void> {
    this.releaseHostWindow();
    await this.callRpc("quit", {}, 3000, signal);
  }

  async getStatus(signal?: AbortSignal): Promise<HelperStatus> {
    const res = await this.callRpc("getStatus", {}, 3000, signal);
    // A reply always carries the full current list (absent means none), unlike notifications.
    return sanitizeStatus(res) || {};
  }

  async getWindowState(_signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    if (!this.ownsHostWindow || !this.host) return null;
    return this.host.getWindowState();
  }

  async focus(_signal?: AbortSignal): Promise<void> {
    if (this.exitCode !== null || this.killed) return;
    if (this.ownsHostWindow) this.host?.focusWindow();
  }

  unref(): void {
    this.unrefRequested = true;
    this.child?.unref();
    this.server.unref();
    this.client?.unref();
  }

  kill(): boolean {
    if (this.exitCode !== null || this.killed) return false;
    this.killed = true;
    this.releaseHostWindow();
    const proc = this.child;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill("SIGKILL"); } catch { /* Already exited. */ }
        }
      }, 1000);
      killTimer.unref();
    } else {
      this.exitCode = 0;
      this.cleanup(0, null);
      this.emit("exit", 0, null);
    }
    return true;
  }

  private rejectAllPending(error: Error): void {
    const rejectors = this.readyRejectors.splice(0);
    this.readyResolvers.length = 0;
    for (const reject of rejectors) reject(error);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private cleanup(_code: number | null, _signal: NodeJS.Signals | null): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    this.releaseHostWindow();
    this.workerWatch?.();
    this.workerWatch = null;
    if (activeSession === this) activeSession = null;
    this.rejectAllPending(new Error("Native player session closed"));
    try { this.client?.destroy(); } catch { /* Ignore. */ }
    this.client = null;
    try { this.server.close(); } catch { /* Ignore. */ }
    try { fs.unlinkSync(this.socketPath); } catch { /* Ignore. */ }
    try {
      fs.rmSync(this.sandboxTempDir, { recursive: true, force: true });
      sessionTempDirs.delete(this.sandboxTempDir);
    } catch { /* Ignore. */ }
  }
}
