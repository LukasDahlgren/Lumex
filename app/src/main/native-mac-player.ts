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
import { isPictureValue, PICTURE_KEYS, readHighQualityVideo, type PictureSettings } from "./video-picture";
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
import { focusPlayerWindow } from "./player-focus";
import { tracePlayback } from "./playback-trace";
import { playbackMemoryPlan } from "./playback-memory";
import { sanitizeChapters, type ChapterEntry } from "./skip-markers";
import type { UpNextPlayerCard } from "./up-next";
import { isValidRemoteStreamQuality } from "./remote-host";
import { sanitizeRemoteConnection } from "./remote-connection";
import type { OverlayStats, OverlayTrack, RemotePlaybackConnection } from "../shared/types";

const MAX_RPC_BUFFER_BYTES = 256 * 1024;
const MAX_STRING_BYTES = 512;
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
const ALLOWED_EVENT_TYPES = new Set(["start-file", "file-loaded", "end-file", "quit-requested", "toggle-stats", "trace",
  "skip", "mark", "up-next-select", "up-next-dismiss", "up-next-close", "select-quality", "rename-track"]);
const ALLOWED_SKIP_KINDS = new Set(["intro", "credits", "up-next"]);
const ALLOWED_MARK_KINDS = new Set(["intro-end", "credits-start"]);
const UP_NEXT_ID_RE = /^[0-9]{1,2}$/;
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
  mediaTitle?: string;
  subScale?: number;
  subBrightness?: number;
  /** mpv sub-pos: 100 is the bottom of the picture, lower raises subtitles. */
  subPos?: number;
  /** Subtitle text color and dark box, from the player's subtitle settings. */
  subYellow?: boolean;
  subBackground?: boolean;
  brightness?: number;
  contrast?: number;
  gamma?: number;
  saturation?: number;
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
}

export type ValidatedHelperMessage =
  | { kind: "response"; id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }
  | { kind: "ready"; pid: number }
  | { kind: "event"; type: "start-file" | "file-loaded" | "end-file" | "quit-requested" | "toggle-stats"; reason?: string; error?: string }
  /** A line for --trace-playback: the player's hold timings and dropped frames. */
  | { kind: "event"; type: "trace"; detail: string }
  /** The viewer pressed Skip Intro / Skip Credits / Up Next (button or key). */
  | { kind: "event"; type: "skip"; skip: "intro" | "credits" | "up-next" }
  /** The viewer asked to set a marker at the current position. */
  | { kind: "event"; type: "mark"; mark: "intro-end" | "credits-start" }
  /** The viewer selected an item, dismissed (Esc), or clicked Close in the in-player Up Next row. */
  | { kind: "event"; type: "up-next-select"; id: string }
  | { kind: "event"; type: "up-next-dismiss" | "up-next-close" }
  | { kind: "event"; type: "select-quality"; quality: string }
  /** The viewer renamed an audio or subtitle track; an empty name restores the original label. */
  | { kind: "event"; type: "rename-track"; track: "audio" | "sub"; id: string; name: string }
  | { kind: "status"; status: HelperStatus }
  | { kind: "window-state"; state: HelperWindowState };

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
  for (const key of PICTURE_KEYS) {
    if (isPictureValue(raw[key])) status[key] = raw[key];
  }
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

function sanitizeWindowState(raw: unknown): HelperWindowState | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.boundsX !== "number" || !Number.isFinite(raw.boundsX) ||
    typeof raw.boundsY !== "number" || !Number.isFinite(raw.boundsY) ||
    typeof raw.boundsWidth !== "number" || !Number.isFinite(raw.boundsWidth) ||
    typeof raw.boundsHeight !== "number" || !Number.isFinite(raw.boundsHeight)
  ) {
    return null;
  }
  return {
    visible: Boolean(raw.visible),
    miniaturized: Boolean(raw.miniaturized),
    focused: Boolean(raw.focused),
    fullscreen: Boolean(raw.fullscreen),
    borderlessFullscreen: Boolean(raw.borderlessFullscreen),
    transitioning: Boolean(raw.transitioning),
    moving: Boolean(raw.moving),
    boundsX: Math.round(raw.boundsX),
    boundsY: Math.round(raw.boundsY),
    boundsWidth: Math.max(0, Math.round(raw.boundsWidth)),
    boundsHeight: Math.max(0, Math.round(raw.boundsHeight)),
  };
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
    if (type === "skip") {
      if (typeof params.kind !== "string" || !ALLOWED_SKIP_KINDS.has(params.kind)) return null;
      return { kind: "event", type: "skip", skip: params.kind as "intro" | "credits" | "up-next" };
    }
    if (type === "mark") {
      if (typeof params.kind !== "string" || !ALLOWED_MARK_KINDS.has(params.kind)) return null;
      return { kind: "event", type: "mark", mark: params.kind as "intro-end" | "credits-start" };
    }
    if (type === "up-next-select") {
      if (typeof params.id !== "string" || !UP_NEXT_ID_RE.test(params.id)) return null;
      return { kind: "event", type: "up-next-select", id: params.id };
    }
    if (type === "up-next-dismiss" || type === "up-next-close") return { kind: "event", type };
    if (type === "select-quality") {
      if (!isValidRemoteStreamQuality(params.quality)) return null;
      return { kind: "event", type: "select-quality", quality: params.quality };
    }
    if (type === "rename-track") {
      const { track, id, name } = params;
      if ((track !== "audio" && track !== "sub") || typeof id !== "string" || !/^[0-9]{1,6}$/.test(id) || typeof name !== "string") return null;
      return { kind: "event", type: "rename-track", track, id, name: name.slice(0, MAX_STRING_BYTES) };
    }
    return { kind: "event", type: type as "start-file" | "file-loaded" | "quit-requested" | "toggle-stats" };
  }

  if (method === "status") {
    const status = sanitizeStatus(params);
    if (!status) return null;
    return { kind: "status", status };
  }

  if (method === "window-state") {
    const state = sanitizeWindowState(params);
    if (!state) return null;
    return { kind: "window-state", state };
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
  private openingFocusPending = false;
  private readyResolvers: Array<() => void> = [];
  private readyRejectors: Array<(err: Error) => void> = [];
  private cleanedUp = false;
  private unrefRequested = false;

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
  /** The helper only resends tracks when they change; status updates without them keep this list. */
  private tracks: OverlayTrack[] = [];
  private lastSave = 0;
  private observer: NativeObserveCallbacks | null = null;

  constructor(socketPath: string, url: string, title: string, start: number, options?: { prewarm?: boolean; audioLanguage?: string; tracks?: InitialTracks }) {
    super();
    this.socketPath = socketPath;
    this.initialLoad = { url, title, start, audioLanguage: options?.audioLanguage ?? "en", ...options?.tracks };
    this.prewarmOnly = Boolean(options?.prewarm);
    this.watchIdle = this.prewarmOnly;
    const isLoopback = isLoopbackHttpUrl(url);
    const loopbackPort = extractLoopbackPort(url);
    if (isLoopback && !loopbackPort) throw new Error("Invalid playback proxy port");
    const localFilePath = !isLoopback && path.isAbsolute(url) ? canonicalizePath(url) : undefined;
    // Refuse a path the sandbox profile cannot express before creating anything on disk.
    if (localFilePath) sbplQuote(localFilePath);
    this.sandboxTempDir = createSandboxTempDir("lumex-player-home-");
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
      // Drain stderr so the helper never blocks on full pipe buffers.
      proc.stderr?.resume();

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
        // Dispatch the initial load before waking queued RPC callers so load always goes first.
        if (!this.prewarmOnly) {
          this.openingFocusPending = true;
          void this.sendRpcDirect("load", this.initialLoad, 5000).then(() => this.focusOpeningWindow(), () => {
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

    if (msg.kind === "event") {
      if (msg.type === "trace") {
        tracePlayback(msg.detail);
        return;
      }
      tracePlayback(`helper ${msg.type}${"reason" in msg && msg.reason ? ` (${msg.reason})` : ""}`);
      if (msg.type === "quit-requested") {
        this.emit("quit-requested");
      } else if (msg.type === "toggle-stats") {
        this.emit("toggle-stats");
      } else if (msg.type === "skip") {
        try { this.observer?.skip?.(msg.skip); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "mark") {
        try { this.observer?.mark?.(msg.mark); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "up-next-select") {
        try { this.observer?.upNextSelect?.(msg.id); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "up-next-dismiss") {
        try { this.observer?.upNextDismiss?.(); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "up-next-close") {
        try { this.observer?.upNextClose?.(); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "select-quality") {
        try { this.observer?.selectQuality?.(msg.quality); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "rename-track") {
        try { this.observer?.renameTrack?.(msg.track, msg.id, msg.name); } catch { /* UI must not interrupt playback. */ }
      } else if (msg.type === "start-file") {
        this.setWatchIdle(false);
        this.awaitingStartFile = false;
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
        this.ended = true;
        this.eof = msg.reason === "eof";
        this.saveObserverProgress(true, this.eof, true);
        this.notifyObserverState();
      }
      return;
    }

    if (msg.kind === "window-state") {
      if (this.openingFocusPending && msg.state.visible && msg.state.fullscreen && !msg.state.transitioning) {
        this.openingFocusPending = false;
        // Activation must originate in the foreground library, outside Seatbelt.
        focusPlayerWindow(this.pid);
        void this.focus().catch(() => {});
      }
      this.emit("window-state", msg.state);
      return;
    }

    if (msg.kind === "status") {
      if (this.awaitingStartFile) return;
      const s = msg.status;
      if (s.tracks) this.tracks = s.tracks;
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
    this.openingFocusPending = true;
    this.awaitingStartFile = true;
    this.loaded = false;
    this.ended = false;
    this.eof = false;
    this.finished = false;
    this.position = null;
    this.duration = null;
    await this.callRpc("load", { url, title, start, audioLanguage, ...tracks }, 5000, signal);
    this.focusOpeningWindow();
  }

  /**
   * A prewarmed helper may otherwise open behind the library, for example after the HDR prompt.
   * Activation must originate in the foreground library, outside Seatbelt, so Lumex does it as soon
   * as the helper accepts the movie. The window is activated again once it reaches fullscreen.
   */
  private focusOpeningWindow(): void {
    if (this.cleanedUp || this.killed) return;
    focusPlayerWindow(this.pid);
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

  async seekRelative(deltaSec: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("seekRelative", { deltaSec }, 3000, signal);
  }

  async setVolume(volume: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setVolume", { volume }, 3000, signal);
  }

  async setMute(mute: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setMute", { mute }, 3000, signal);
  }

  async toggleMute(signal?: AbortSignal): Promise<void> {
    await this.callRpc("toggleMute", {}, 3000, signal);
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

  /** Sets mpv's brightness, contrast, gamma and saturation (-100..100). */
  async setPicture(picture: PictureSettings, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setPicture", { ...picture }, 3000, signal);
  }

  /** Turns the fixed high-quality rendering options on, or back to mpv's defaults. */
  async setVideoQuality(high: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setVideoQuality", { high }, 3000, signal);
  }

  async setCursorHidden(hidden: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setCursorHidden", { hidden }, 1500, signal);
  }

  async getStats(signal?: AbortSignal): Promise<OverlayStats | null> {
    const res = await this.callRpc("getStats", {}, 3000, signal);
    return res as OverlayStats;
  }

  async minimize(signal?: AbortSignal): Promise<void> {
    await this.callRpc("minimize", {}, 3000, signal);
  }

  async moveWindow(dx: number, dy: number, signal?: AbortSignal): Promise<void> {
    await this.callRpc("moveWindow", { dx, dy }, 1000, signal);
  }

  async setAudioTrack(trackId: number | "no" | "auto", signal?: AbortSignal): Promise<void> {
    await this.callRpc("setAudioTrack", { trackId }, 3000, signal);
  }

  async setSubtitleTrack(trackId: number | "no" | "auto", signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSubtitleTrack", { trackId }, 3000, signal);
  }

  /** The tracks shown under a name the viewer gave them; every other track shows its own label. */
  async setTrackNames(names: readonly NamedTrack[], signal?: AbortSignal): Promise<void> {
    await this.callRpc("setTrackNames", { names: names.map(({ type, id, name }) => ({ type, id, name })) }, 3000, signal);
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
  async setSkipPrompt(kind: "intro" | "credits" | "up-next" | "notice" | "none", label = "", signal?: AbortSignal): Promise<void> {
    await this.callRpc("setSkipPrompt", { kind, label: label.slice(0, 80) }, 3000, signal);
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
    signal?: AbortSignal,
  ): Promise<void> {
    const params: Record<string, unknown> = { visible: payload.visible };
    if (payload.ended !== undefined) params.ended = payload.ended;
    if (payload.autoplaySec !== undefined) params.autoplaySec = Math.max(0, Math.min(30, Math.round(payload.autoplaySec)));
    if (payload.armEof !== undefined) params.armEof = payload.armEof;
    if (payload.items !== undefined) {
      params.items = payload.items.slice(0, 6).map((item) => ({
        id: item.id.slice(0, 16),
        kind: item.kind,
        title: item.title.slice(0, 100),
        subtitle: item.subtitle.slice(0, 80),
      }));
    }
    await this.callRpc("setUpNext", params, 3000, signal);
  }

  /** Sends one bounded base64 JPEG/PNG poster thumbnail for an Up Next item. */
  async setUpNextPoster(id: string, data: string, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setUpNextPoster", { id: id.slice(0, 16), data }, 3000, signal);
  }

  /** Enables or disables the in-player remote quality menu and sets the active quality value. */
  async setRemoteQuality(enabled: boolean, quality = "original", signal?: AbortSignal): Promise<void> {
    const safeQuality = isValidRemoteStreamQuality(quality) ? quality : "original";
    await this.callRpc("setRemoteQuality", { enabled, quality: safeQuality }, 3000, signal);
  }

  /** Shows the remote host's connection in Playback info; null removes it. Unknown numbers are left out. */
  async setRemoteConnection(state: RemotePlaybackConnection | null, signal?: AbortSignal): Promise<void> {
    const params: Record<string, unknown> = { visible: state !== null };
    if (state) {
      const { hostLabel, status, bitsPerSecond, latencyMs } = sanitizeRemoteConnection(state);
      Object.assign(params, { host: hostLabel, status });
      if (bitsPerSecond !== null) params.bitsPerSecond = bitsPerSecond;
      if (latencyMs !== null) params.latencyMs = latencyMs;
    }
    await this.callRpc("setRemoteConnection", params, 3000, signal);
  }

  async setFullscreen(fullscreen: boolean, signal?: AbortSignal): Promise<void> {
    await this.callRpc("setFullscreen", { fullscreen }, 3000, signal);
  }

  async stop(signal?: AbortSignal): Promise<void> {
    await this.callRpc("stop", {}, 3000, signal);
  }

  async quit(signal?: AbortSignal): Promise<void> {
    await this.callRpc("quit", {}, 3000, signal);
  }

  async getStatus(signal?: AbortSignal): Promise<HelperStatus> {
    const res = await this.callRpc("getStatus", {}, 3000, signal);
    // A reply always carries the full current list (absent means none), unlike notifications.
    const status = sanitizeStatus(res) || {};
    this.tracks = status.tracks ?? [];
    return status;
  }

  /** The last track list the helper reported. */
  get knownTracks(): OverlayTrack[] { return this.tracks.map((track) => ({ ...track })); }

  async getWindowState(signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    return await this.callRpc("getWindowState", {}, 3000, signal);
  }

  async focus(signal?: AbortSignal): Promise<void> {
    if (this.exitCode !== null || this.killed) return;
    await this.callRpc("focus", {}, 3000, signal);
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
    this.workerWatch?.();
    this.workerWatch = null;
    if (activeSession === this) activeSession = null;
    this.rejectAllPending(new Error("Native player session closed"));
    try { this.client?.destroy(); } catch { /* Ignore. */ }
    this.client = null;
    try { this.server.close(); } catch { /* Ignore. */ }
    try { fs.unlinkSync(this.socketPath); } catch { /* Ignore. */ }
    try { fs.rmSync(this.sandboxTempDir, { recursive: true, force: true }); } catch { /* Ignore. */ }
  }
}
