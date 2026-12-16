import { ChildProcess } from "child_process";
import * as http from "http";
import { MediaDenial, StreamErrors } from "../stream-errors";
import { REMOTE, STREAM_IDLE_GRACE_MS, encodeRemotePath, isDirectPlayback } from "../config";
import { isProcAlive } from "./process";

export interface PlaybackTarget {
  relPath: string;
  encodedName: string;
  /** Only player-issued URLs expire with their movie, including in-flight reads. */
  responses?: Set<http.ServerResponse>;
  /** Distinguishes movie vs sidecar targets for player-session URLs. */
  sessionKind?: "movie" | "subtitle";
}

export interface EnsureStreamResult {
  ok: boolean;
  error?: string;
  port: number;
  streamBase: string;
  url?: string;
}

export interface ActiveProxyRequest {
  path: string;
  backend: "vfs" | "direct";
  method: string;
  range: string;
}

const STREAM_BACKEND_AGENT_OPTIONS: http.AgentOptions = {
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 4,
  keepAliveMsecs: 15_000,
  scheduling: "lifo",
};

const BOUNDED_BACKEND_AGENT_OPTIONS: http.AgentOptions = {
  keepAlive: true,
  maxSockets: 6,
  maxFreeSockets: 4,
  keepAliveMsecs: 15_000,
  scheduling: "lifo",
};

let streamBackendAgentInstance: http.Agent | null = null;
let boundedBackendAgentInstance: http.Agent | null = null;

/** Dedicated bounded HTTP agent for playback streams, prefetch fills, and resumable reconnects. */
export function getStreamBackendAgent(): http.Agent {
  if (!streamBackendAgentInstance) {
    streamBackendAgentInstance = new http.Agent(STREAM_BACKEND_AGENT_OPTIONS);
  }
  return streamBackendAgentInstance;
}

/** Separate bounded HTTP agent for metadata/subtitle reads so bursts never starve active video playback. */
export function getBoundedBackendAgent(): http.Agent {
  if (!boundedBackendAgentInstance) {
    boundedBackendAgentInstance = new http.Agent(BOUNDED_BACKEND_AGENT_OPTIONS);
  }
  return boundedBackendAgentInstance;
}

/** Destroys all sockets on both backend agents so stopped/restarted rclone sockets never linger. */
export function destroyBackendAgents(): void {
  if (streamBackendAgentInstance) {
    streamBackendAgentInstance.destroy();
    streamBackendAgentInstance = null;
  }
  if (boundedBackendAgentInstance) {
    boundedBackendAgentInstance.destroy();
    boundedBackendAgentInstance = null;
  }
}

export const streamState = {
  streamErrors: new StreamErrors(),
  playbackStreamError: null as ((relPath: string, message: string) => void) | null,
  unindexedPlaybackListener: null as ((relPath: string) => void) | null,
  streamServerStartedListener: null as ((port: number) => void) | null,

  streamPort: 0,
  streamProxyServer: null as http.Server | null,
  streamProc: null as ChildProcess | null,
  streamPid: null as number | null,
  streamBackendPort: 0,
  streamRcdAddr: null as string | null,
  streamRcdAuthHeader: null as string | null,
  streamDirty: false,
  lastStreamActivityMs: 0,
  streamIdleGraceMs: STREAM_IDLE_GRACE_MS,

  activeProxyRequests: new Map<object, ActiveProxyRequest>(),
  streamRequestId: 0,
  playbackBackoff: null as { until: number; reason: MediaDenial["reason"] } | null,

  backendRestarts: [] as number[],
  backendRecovery: null as { abort: AbortController; done: Promise<boolean> } | null,
  activePlayersChecker: (() => false) as () => boolean,
  activeProbesChecker: (() => false) as () => boolean,
  recentPlaybackPaths: new Map<string, number>(),

  tokenToTarget: new Map<string, PlaybackTarget>(),
  pathToTokens: new Map<string, Set<string>>(),

  activePrefetchCounts: new Map<string, number>(),
  recentPrefetchUntil: new Map<string, number>(),
  activePrefetches: 0,

  /** Wired by stream-server.ts on module load to avoid circular imports. */
  ensureStreamServer: (async () => ({
    ok: false,
    error: "Stream server not initialized",
    port: 0,
    streamBase: "",
  })) as (relPath?: string, idleGraceSec?: number) => Promise<EnsureStreamResult>,
};

export function setPlaybackStreamErrorListener(listener: (relPath: string, message: string) => void): void {
  streamState.playbackStreamError = listener;
}

/** Called when a confirmed play turns out to be a Matroska file without a seek index. */
export function setUnindexedPlaybackListener(listener: (relPath: string) => void): void {
  streamState.unindexedPlaybackListener = listener;
}

/** Called with the playback proxy port each time the stream server starts, before rclone is ready. */
export function setStreamServerStartedListener(listener: (port: number) => void): void {
  streamState.streamServerStartedListener = listener;
}

export function setActiveProbesChecker(fn: () => boolean): void {
  streamState.activeProbesChecker = fn;
}

export function playbackBackoffError(): string | undefined {
  const now = Date.now();
  if (!streamState.playbackBackoff || now >= streamState.playbackBackoff.until) return undefined;
  const reason = streamState.playbackBackoff.reason === "drive-quota"
    ? "Your cloud storage provider refused a media download because its quota was exceeded."
    : "Your cloud storage provider limited media requests.";
  const minutes = Math.ceil((streamState.playbackBackoff.until - now) / 60_000);
  return `${reason} Try playback again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** True when a recent Drive/provider quota or rate-limit refusal has paused media reads globally. */
export function isPlaybackBackedOff(): boolean {
  return Boolean(playbackBackoffError());
}

export function backendPathFor(relPath: string): string {
  return !isDirectPlayback()
    ? `/${encodeRemotePath(relPath)}`
    : `/[${REMOTE}]/${encodeRemotePath(relPath)}`;
}

export function backendAvailable(): boolean {
  return Boolean(
    streamState.streamBackendPort &&
    streamState.streamRcdAuthHeader &&
    isProcAlive(streamState.streamProc)
  );
}

/** The running backend, after any rclone restart in progress; null when there is none. */
export async function awaitBackend(): Promise<{ port: number; authorization: string } | null> {
  const recovery = streamState.backendRecovery;
  if (recovery) await recovery.done;
  if (!backendAvailable()) return null;
  return { port: streamState.streamBackendPort, authorization: streamState.streamRcdAuthHeader! };
}

export function getStreamPort(): number {
  return streamState.streamPort;
}

/** Returns the playback proxy port only while the Lumex proxy server is actively listening. */
export function getLiveStreamPort(): number {
  return streamState.streamProxyServer?.listening && streamState.streamPort > 0 ? streamState.streamPort : 0;
}

export function getStreamPid(): number | null {
  return isStreamServerRunning() ? streamState.streamPid : null;
}

export function isStreamServerRunning(): boolean {
  return (
    isProcAlive(streamState.streamProc) &&
    streamState.streamBackendPort > 0 &&
    streamState.streamProxyServer !== null &&
    streamState.streamProxyServer.listening
  );
}

export function forgetBackend(): void {
  streamState.streamProc = null;
  streamState.streamPid = null;
  streamState.streamBackendPort = 0;
  streamState.streamRcdAddr = null;
  streamState.streamRcdAuthHeader = null;
  streamState.streamDirty = false;
  destroyBackendAgents();
}
