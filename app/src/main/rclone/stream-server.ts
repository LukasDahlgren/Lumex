import { spawn, ChildProcess } from "child_process";
import * as crypto from "crypto";
import { diagnosticLog } from "../diagnostic-log";
import { BACKEND_LOST_MESSAGE, MediaDenial, StreamErrors } from "../stream-errors";
import { recordStreamFailure } from "../playback-diagnostics";
import { tracePlayback } from "../playback-trace";
import { traceDrive, isDriveTraceEnabled } from "../drive-trace";
import { createDriveRequestTrace, isDriveRequestTraceEnabled } from "../drive-request-trace";
import {
  REMOTE,
  STREAM_IDLE_GRACE_MS,
  buildVfsPlaybackArgs,
  findFreePort,
  getResolvedBins,
  isDirectPlayback,
} from "../config";
import { isProcAlive, probeTcpConnect, safeRcloneEnv, sleep, terminateProc } from "./process";
import {
  EnsureStreamResult,
  destroyBackendAgents,
  forgetBackend,
  isStreamServerRunning,
  playbackBackoffError,
  streamState,
} from "./state";
import { detachRangeCacheStreams, disposeRangeCache } from "./prefetch";
import {
  clearPlaybackTargets,
  countOpenProxySockets,
  registerPlaybackTarget,
  revokePlaybackTarget,
  startPlaybackProxyServer,
} from "./proxy";

const MEDIA_DENIAL_BACKOFF_MS = 5 * 60 * 1000;

// If rclone exits while a movie plays, the playback proxy stays up on the same port and a new rclone
// is started behind it. Requests made meanwhile wait for it, and a response cut off mid-body is
// resumed at the next byte (playback-resume.ts), so the player sees a pause rather than an error.
/** Waits before each restart attempt of one outage. */
const BACKEND_RESTART_DELAYS_MS = [0, 500, 1500, 3000];
/**
 * The whole outage, including each new rclone's start-up. The Windows media broker drops a
 * request that has no response headers after 20 s, and the first range after a restart still
 * has to reach the provider within that.
 */
const BACKEND_RESTART_BUDGET_MS = 10_000;
/** rclone exiting more often than this is not transient; playback stops with an error instead. */
const MAX_BACKEND_RESTARTS = 3;
const BACKEND_RESTART_WINDOW_MS = 10 * 60 * 1000;
/** Paths requested this recently are told when the stream cannot be restored. */
const RECENT_PLAYBACK_MS = 2 * 60 * 1000;

let startingPromise: Promise<EnsureStreamResult> | null = null;
let streamStartup: AbortController | null = null;
let idleWatchdogTimer: NodeJS.Timeout | null = null;
let idleWatchdogTicking = false;

interface StreamBackend {
  proc: ChildProcess;
  port: number;
  rcdAddr: string;
  authHeader: string;
}

function pausePlaybackOnMediaDenial(denial: MediaDenial, backend: "vfs" | "direct"): void {
  const requests = [...streamState.activeProxyRequests.values()];
  const context = requests.find(request => request.path === denial.path && request.method === "GET");
  const recentUntil = streamState.recentPrefetchUntil.get(denial.path);
  const isPrefetching = (streamState.activePrefetchCounts.get(denial.path) ?? 0) > 0 ||
    (recentUntil !== undefined && recentUntil > Date.now());
  if (!context && !streamState.pathToTokens.has(denial.path) && !isPrefetching) return;
  streamState.playbackBackoff = { until: Date.now() + MEDIA_DENIAL_BACKOFF_MS, reason: denial.reason };
  stopStreamServer();
  recordStreamFailure({
    path: denial.path, backend, method: "GET", range: context?.range ?? "",
    status: denial.status, reason: denial.reason,
  });
  const message = playbackBackoffError();
  if (message) {
    for (const path of new Set([denial.path, ...requests.map(request => request.path)])) {
      streamState.playbackStreamError?.(path, message);
    }
  }
}

async function forgetStreamCache(): Promise<void> {
  if (!streamState.streamRcdAddr || !streamState.streamRcdAuthHeader) return;
  try {
    const endpoint = !isDirectPlayback() ? "vfs/forget" : "fscache/clear";
    await fetch(`http://${streamState.streamRcdAddr}/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: streamState.streamRcdAuthHeader,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Best-effort cache invalidation
  }
}

/**
 * The playback proxy stays on one loopback port for the app's lifetime, even while rclone is
 * stopped, so the macOS player helper (whose sandbox allows only that port) can start before rclone.
 * It answers 503 while no backend runs. Idle, it is only a listening socket.
 */
async function ensurePlaybackProxy(): Promise<number> {
  if (streamState.streamProxyServer?.listening) return streamState.streamPort;
  const { server, port } = await startPlaybackProxyServer(streamState.streamPort);
  if (streamState.streamProxyServer?.listening) {
    server.close();
    return streamState.streamPort;
  }
  server.once("close", () => { if (streamState.streamProxyServer === server) streamState.streamProxyServer = null; });
  streamState.streamProxyServer = server;
  streamState.streamPort = port;
  return port;
}

/** Ends every proxied request; the proxy itself keeps listening. */
function dropProxyConnections(): void {
  try {
    streamState.streamProxyServer?.closeAllConnections();
  } catch {
    // Ignore
  }
}

/** Stops rclone when idle while keeping completed RAM caches alive until eviction or invalidation. */
function stopIdleStreamBackend(): void {
  streamStartup?.abort();
  streamState.backendRecovery?.abort.abort();
  streamState.backendRecovery = null;
  const proc = streamState.streamProc;
  forgetBackend();
  streamState.tokenToTarget.clear();
  streamState.pathToTokens.clear();
  streamState.recentPlaybackPaths.clear();
  detachRangeCacheStreams();
  dropProxyConnections();
  destroyBackendAgents();
  if (proc) {
    terminateProc(proc);
  }
}

/** Stops rclone. The playback proxy keeps its port; `closePlaybackProxy` releases it at quit. */
export function stopStreamServer(): void {
  streamStartup?.abort();
  streamState.backendRecovery?.abort.abort();
  streamState.backendRecovery = null;
  const proc = streamState.streamProc;
  forgetBackend();
  resetPlaybackStream();
  destroyBackendAgents();
  if (proc) {
    terminateProc(proc);
  }
}

/** Forgets every playback URL and ends proxied requests. The proxy keeps its port. */
function resetPlaybackStream(): void {
  clearPlaybackTargets();
  streamState.recentPlaybackPaths.clear();
  dropProxyConnections();
}

export function closePlaybackProxy(): void {
  const proxy = streamState.streamProxyServer;
  streamState.streamProxyServer = null;
  if (!proxy) return;
  try {
    proxy.close();
    proxy.closeAllConnections();
  } catch {
    // Ignore
  }
}

function onBackendExit(proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
  // A deliberate stop or a replaced backend clears streamProc first.
  if (streamState.streamProc !== proc) return;
  diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream exited unexpectedly code=${code ?? "null"} signal=${signal ?? "null"}`);
  forgetBackend();
  // A restart attempt that dies is retried by the restart loop itself.
  if (streamState.backendRecovery) return;
  // rclone exited while starting; ensureStreamServer reports it.
  if (streamStartup) return;
  const playing = streamState.activeProxyRequests.size > 0 || streamState.activePlayersChecker();
  if (!playing || playbackBackoffError()) {
    resetPlaybackStream();
    return;
  }
  const now = Date.now();
  streamState.backendRestarts = streamState.backendRestarts.filter(at => now - at < BACKEND_RESTART_WINDOW_MS);
  if (streamState.backendRestarts.length >= MAX_BACKEND_RESTARTS) {
    failPlaybackRecovery(`rclone exited ${streamState.backendRestarts.length + 1} times within ${BACKEND_RESTART_WINDOW_MS / 60_000} minutes`);
    return;
  }
  streamState.backendRestarts.push(now);
  startBackendRecovery();
}

/** Tells the player(s) the stream is gone, then drops their connections. */
function failPlaybackRecovery(detail: string): void {
  diagnosticLog("app", `[playback] ${new Date().toISOString()} could not restore the rclone stream: ${detail}`);
  const now = Date.now();
  const paths = new Set<string>();
  for (const request of streamState.activeProxyRequests.values()) paths.add(request.path);
  for (const [path, at] of streamState.recentPlaybackPaths) if (now - at < RECENT_PLAYBACK_MS) paths.add(path);
  const backend = !isDirectPlayback() ? "vfs" as const : "direct" as const;
  // Report before closing connections so playback stops with this message, not a truncated file.
  for (const path of paths) {
    recordStreamFailure({ path, backend, method: "GET", range: "", status: 503, reason: "backend-unavailable" });
    streamState.playbackStreamError?.(path, BACKEND_LOST_MESSAGE);
  }
  resetPlaybackStream();
}

/** Starts a new rclone behind the running proxy, keeping its port and playback URLs. */
function startBackendRecovery(): void {
  const abort = new AbortController();
  const started = performance.now();
  const done = (async (): Promise<boolean> => {
    const rcloneBin = getResolvedBins().rclone;
    if (!rcloneBin) return false;
    for (let attempt = 0; attempt < BACKEND_RESTART_DELAYS_MS.length; attempt += 1) {
      await sleep(BACKEND_RESTART_DELAYS_MS[attempt]);
      if (abort.signal.aborted || playbackBackoffError()) return false;
      const remaining = BACKEND_RESTART_BUDGET_MS - (performance.now() - started);
      if (remaining <= 0) return false;
      try {
        const backend = await launchBackend(rcloneBin, abort.signal, remaining);
        if (abort.signal.aborted) {
          terminateProc(backend.proc);
          return false;
        }
        installBackend(backend);
        diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream restarted after ${Math.round(performance.now() - started)}ms (attempt ${attempt + 1})`);
        return true;
      } catch (err) {
        if (abort.signal.aborted) return false;
        diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream restart attempt ${attempt + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return false;
  })().catch(() => false).then((ok) => {
    if (streamState.backendRecovery?.abort !== abort) return ok;
    streamState.backendRecovery = null;
    if (!ok && !abort.signal.aborted) {
      if (playbackBackoffError()) resetPlaybackStream();
      else failPlaybackRecovery(`rclone could not be restarted within ${BACKEND_RESTART_BUDGET_MS / 1000} s`);
    }
    return ok;
  });
  streamState.backendRecovery = { abort, done };
}

export function markStreamDirty(relPath = ""): void {
  if (relPath) {
    revokePlaybackTarget(relPath);
  } else {
    disposeRangeCache();
  }
  if (isStreamServerRunning()) {
    streamState.streamDirty = true;
    void forgetStreamCache();
  }
}

function installBackend(backend: StreamBackend): void {
  streamState.streamProc = backend.proc;
  streamState.streamPid = backend.proc.pid ?? null;
  streamState.streamBackendPort = backend.port;
  streamState.streamRcdAddr = backend.rcdAddr;
  streamState.streamRcdAuthHeader = backend.authHeader;
  streamState.streamDirty = false;
  streamState.lastStreamActivityMs = Date.now();
}

/** Spawns rclone's playback backend and resolves once it accepts connections. */
async function launchBackend(
  rcloneBin: string,
  signal: AbortSignal,
  readyTimeoutMs: number,
  startupMs: () => number = () => 0,
): Promise<StreamBackend> {
  const useVfs = !isDirectPlayback();
  const backendPort = await findFreePort(0);
  const backendAddr = `127.0.0.1:${backendPort}`;
  let rcdPort = backendPort;
  if (useVfs) {
    do {
      rcdPort = await findFreePort(0);
    } while (rcdPort === backendPort);
  }
  signal.throwIfAborted();
  const rcdAddr = `127.0.0.1:${rcdPort}`;
  const rcUser = "lumex";
  const rcPass = crypto.randomBytes(24).toString("hex");
  const rcAuthHeader = `Basic ${Buffer.from(`${rcUser}:${rcPass}`).toString("base64")}`;

  streamState.streamErrors = new StreamErrors(denial => {
    if (streamState.streamProc === proc) pausePlaybackOnMediaDenial(denial, useVfs ? "vfs" : "direct");
  });
  const backendErrors = streamState.streamErrors;
  traceDrive(useVfs ? "rclone:vfs-start" : "rclone:rcd-start", backendAddr);
  const requestTrace = isDriveRequestTraceEnabled()
    ? createDriveRequestTrace(line => backendErrors.push(line))
    : null;

  const env = safeRcloneEnv({
    RCLONE_RC_USER: rcUser,
    RCLONE_RC_PASS: rcPass,
    ...(requestTrace ? { RCLONE_LOG_SYSTEMD: "false" } : {}),
    // rclone 1.70.3 ignores the newer option when supplied via the environment.
    ...(useVfs ? { RCLONE_USER: rcUser, RCLONE_PASS: rcPass, RCLONE_VFS_HANDLE_CACHING: "0" } : {}),
  });
  if (useVfs) {
    // Playback flags own these values. In particular rclone can reuse the
    // environment's cache mode when the flag is set to its default, "off".
    for (const key of Object.keys(env)) {
      if (/^RCLONE_VFS_CACHE_(MODE|MAX_SIZE|MAX_AGE)$/i.test(key)) delete env[key];
    }
  }

  const proc = spawn(
    rcloneBin,
    [
      ...(useVfs
        ? ["serve", "http", REMOTE, "--addr", backendAddr, "--rc", "--read-only",
            "--dir-cache-time", "30m", "--poll-interval", "0",
            ...buildVfsPlaybackArgs()]
        : ["rcd", "--rc-serve", "--buffer-size", "16M"]),
      "--use-json-log",
      // Direct serving logs object-open failures at DEBUG before returning HTTP 404.
      "--log-level", useVfs && !requestTrace ? "INFO" : "DEBUG",
      ...(requestTrace ? ["--dump", "headers", "--dump-bodies=false", "--log-file", "",
        "--syslog=false"] : []),
      "--rc-addr",
      rcdAddr,
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env,
    }
  );
  streamState.streamProc = proc;
  tracePlayback(`rclone ${useVfs ? "serve http" : "rcd"} spawned after ${startupMs()}ms`);

  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("data", (chunk: string) => {
    if (requestTrace) {
      requestTrace.push(chunk);
    } else {
      backendErrors.push(chunk);
      if (isDriveTraceEnabled()) {
        diagnosticLog("app-rclone", chunk);
      } else {
        for (const line of chunk.split(/\r?\n/)) {
          if (/"level":"(?:error|critical)"/i.test(line) || /\b(?:ERROR|CRITICAL)\s*:/.test(line)) {
            diagnosticLog("app", `[rclone] ${line.slice(0, 512)}`);
          }
        }
      }
    }
  });

  const spawnState: { error: Error | null } = { error: null };
  proc.once("error", (err) => {
    spawnState.error = err;
    diagnosticLog("app", `[playback] ${new Date().toISOString()} rclone stream error: ${err.message}`);
  });
  proc.once("exit", (code, exitSignal) => onBackendExit(proc, code, exitSignal));

  const readyBy = performance.now() + readyTimeoutMs;
  for (let i = 0; ; i += 1) {
    if (spawnState.error) {
      if (streamState.streamProc === proc) streamState.streamProc = null;
      throw spawnState.error;
    }
    if (!isProcAlive(proc)) throw new Error("rclone rcd exited unexpectedly");
    if (signal.aborted) {
      terminateProc(proc);
      signal.throwIfAborted();
    }
    if (await probeTcpConnect("127.0.0.1", backendPort, 200)) {
      tracePlayback(`rclone backend accepting connections after ${startupMs()}ms (${i + 1} probes)`);
      break;
    }
    if (performance.now() >= readyBy) {
      terminateProc(proc);
      throw new Error("Timed out starting local rclone stream server");
    }
    await sleep(100);
  }
  return { proc, port: backendPort, rcdAddr, authHeader: rcAuthHeader };
}

export async function ensureStreamServer(
  relPath = "",
  idleGraceSec = 60
): Promise<EnsureStreamResult> {
  const backoffError = playbackBackoffError();
  if (backoffError) return { ok: false, error: backoffError, port: 0, streamBase: "" };
  const requestedGraceMs = Math.max(1000, idleGraceSec * 1000);
  streamState.lastStreamActivityMs = Date.now();

  // rclone is restarting behind the running proxy: keep its port rather than start a second one.
  if (streamState.backendRecovery) {
    tracePlayback("waiting for the rclone stream to restart");
    await streamState.backendRecovery.done;
    const error = playbackBackoffError();
    if (error) return { ok: false, error, port: 0, streamBase: "" };
  }

  if (isStreamServerRunning()) {
    tracePlayback("stream server already running");
    streamState.streamIdleGraceMs = Math.max(streamState.streamIdleGraceMs, requestedGraceMs);
    if (streamState.streamDirty) {
      await forgetStreamCache();
      streamState.streamDirty = false;
      const error = playbackBackoffError();
      if (error) return { ok: false, error, port: 0, streamBase: "" };
    }
    const url = relPath ? registerPlaybackTarget(relPath) ?? undefined : undefined;
    return {
      ok: true,
      port: streamState.streamPort,
      streamBase: `http://127.0.0.1:${streamState.streamPort}`,
      ...(url ? { url } : {}),
    };
  }

  if (startingPromise) {
    tracePlayback("waiting for stream server that is already starting");
    const started = await startingPromise;
    if (!started.ok) return started;
    const error = playbackBackoffError();
    if (error) return { ok: false, error, port: 0, streamBase: "" };
    const url = relPath ? registerPlaybackTarget(relPath) ?? undefined : undefined;
    return {
      ...started,
      ...(url ? { url } : {}),
    };
  }

  const startup = new AbortController();
  streamStartup = startup;
  startingPromise = (async (): Promise<EnsureStreamResult> => {
    try {
      const rcloneBin = getResolvedBins().rclone;
      if (!rcloneBin) {
        return {
          ok: false,
          error: "rclone was not found. Install rclone and ensure it is in your PATH.",
          port: 0,
          streamBase: "",
        };
      }

      const startupStarted = performance.now();
      const startupMs = () => Math.round(performance.now() - startupStarted);
      let proxyPort: number;
      try {
        proxyPort = await ensurePlaybackProxy();
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), port: 0, streamBase: "" };
      }
      tracePlayback(`playback proxy listening on its port after ${startupMs()}ms`);
      // The macOS helper can start now, while rclone starts.
      streamState.streamServerStartedListener?.(proxyPort);

      let backend: StreamBackend;
      try {
        backend = await launchBackend(rcloneBin, startup.signal, 30_000, startupMs);
      } catch (err) {
        if (startup.signal.aborted) throw err;
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          port: 0,
          streamBase: "",
        };
      }
      const proc = backend.proc;

      startup.signal.throwIfAborted();
      if (!isProcAlive(proc)) throw new Error("rclone stream startup was interrupted");
      if (!streamState.streamProxyServer?.listening || streamState.streamPort !== proxyPort) {
        if (streamState.streamProc === proc) streamState.streamProc = null;
        terminateProc(proc);
        return { ok: false, error: "The local playback proxy stopped", port: 0, streamBase: "" };
      }

      tracePlayback(`rclone backend ready behind playback proxy after ${startupMs()}ms`);
      installBackend(backend);
      streamState.streamIdleGraceMs = requestedGraceMs;

      const url = relPath ? registerPlaybackTarget(relPath) ?? undefined : undefined;
      return {
        ok: true,
        port: streamState.streamPort,
        streamBase: `http://127.0.0.1:${streamState.streamPort}`,
        ...(url ? { url } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: msg,
        port: 0,
        streamBase: "",
      };
    } finally {
      streamStartup = null;
      startingPromise = null;
    }
  })();

  return startingPromise;
}

export async function hasActiveStreamConnections(): Promise<boolean> {
  if (!streamState.streamPort || !isStreamServerRunning()) {
    return false;
  }
  if (streamState.activeProxyRequests.size > 0) {
    return true;
  }

  // Every player (including the direct-playback route) reaches rclone through this proxy, so its
  // own socket set replaces polling lsof/netstat. An idle keep-alive socket still counts, as an
  // ESTABLISHED row did before; a player that exits closes it.
  return countOpenProxySockets() > 0;
}

export function startStreamIdleWatchdog(
  hasActivePlayersFn: () => boolean,
  hasActiveProbesFn?: () => boolean
): void {
  stopStreamIdleWatchdog();
  streamState.activePlayersChecker = hasActivePlayersFn;
  idleWatchdogTimer = setInterval(() => {
    if (idleWatchdogTicking || !isStreamServerRunning()) return;
    idleWatchdogTicking = true;
    void (async () => {
      try {
        const probing = streamState.activeProbesChecker() || (hasActiveProbesFn ? hasActiveProbesFn() : false);
        const players = hasActivePlayersFn();
        const prefetching = streamState.activePrefetches > 0;
        const conns = players || probing || prefetching ? false : await hasActiveStreamConnections();

        if (players || probing || prefetching || conns) {
          streamState.lastStreamActivityMs = Date.now();
          streamState.streamIdleGraceMs = STREAM_IDLE_GRACE_MS;
          return;
        }

        const idleForMs = Date.now() - streamState.lastStreamActivityMs;
        if (idleForMs >= streamState.streamIdleGraceMs) {
          stopIdleStreamBackend();
        }
      } finally {
        idleWatchdogTicking = false;
      }
    })();
  }, 5000);
  idleWatchdogTimer.unref();
}

export function stopStreamIdleWatchdog(): void {
  if (idleWatchdogTimer) {
    clearInterval(idleWatchdogTimer);
    idleWatchdogTimer = null;
  }
  idleWatchdogTicking = false;
}

streamState.ensureStreamServer = ensureStreamServer;
