import * as crypto from "crypto";
import * as http from "http";
import * as net from "net";
import { PassThrough, type Readable } from "stream";
import { diagnosticLog } from "../diagnostic-log";
import { recordStreamFailure } from "../playback-diagnostics";
import { tracePlayback } from "../playback-trace";
import { STREAM_RECONNECT_DELAYS_MS, pipeResumable, responseSpan } from "../playback-resume";
import { traceDrive, isDriveTraceEnabled } from "../drive-trace";
import { encodeRemotePath } from "../config";
import { normalizePlaybackRelPath } from "./process";
import {
  awaitBackend,
  backendAvailable,
  backendPathFor,
  getBoundedBackendAgent,
  getLiveStreamPort,
  getStreamBackendAgent,
  playbackBackoffError,
  streamState,
} from "./state";
import {
  allowPlaybackPrefetch,
  disposeRangeCache,
  dropParkedRangeContinuations,
  getCachedSidecar,
  hasRangeCache,
  isConfirmedPlayback,
  openBackendRange,
  rangeCacheFor,
  usesRangeCache,
} from "./prefetch";

export function registerPlaybackTarget(
  relPath: string,
  session?: Set<string>,
  sessionKind?: "movie" | "subtitle",
): string | null {
  if (!streamState.streamPort) return null;
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return null;

  // Copied links, probes and cleaning jobs can outlive a player, even for the same path.
  const tokens = streamState.pathToTokens.get(clean) ?? new Set<string>();
  let token = session ? undefined : [...tokens].find(key => !streamState.tokenToTarget.get(key)?.responses);
  const basename = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
  const encodedName = encodeRemotePath(basename);
  if (!token) {
    token = crypto.randomBytes(18).toString("base64url");
    tokens.add(token);
    streamState.pathToTokens.set(clean, tokens);
    session?.add(token);
    streamState.tokenToTarget.set(token, {
      relPath: clean,
      encodedName,
      responses: session ? new Set() : undefined,
      sessionKind,
    });
  }
  return `http://127.0.0.1:${streamState.streamPort}/stream/${token}/${encodedName}`;
}

function revokeToken(token: string): void {
  const target = streamState.tokenToTarget.get(token);
  if (!target) return;
  streamState.tokenToTarget.delete(token);
  const tokens = streamState.pathToTokens.get(target.relPath);
  tokens?.delete(token);
  if (!tokens?.size) streamState.pathToTokens.delete(target.relPath);
  target.responses?.forEach(response => response.destroy());
  if (!tokens?.size) dropParkedRangeContinuations(target.relPath);
}

/** Fresh URLs for one play, independent of concurrent launches and the RAM cache. */
export function createPlayerStreams() {
  const tokens = new Set<string>();
  let released = false;
  return {
    register: (relPath: string, kind: "movie" | "subtitle") =>
      released || (kind !== "movie" && kind !== "subtitle") ? null : registerPlaybackTarget(relPath, tokens, kind),
    release: () => {
      released = true;
      tokens.forEach(revokeToken);
      tokens.clear();
    },
  };
}

/**
 * Verifies from live trusted proxy state that `url` targets the currently listening
 * Lumex loopback proxy port and an actively registered player-session stream target.
 */
export function isPermittedPlaybackStreamUrl(url: string, kind: "movie" | "subtitle"): boolean {
  const port = getLiveStreamPort();
  if (!port) return false;
  // The broker receives the original URL from registerPlaybackTarget. Require an exact match.
  const prefix = `http://127.0.0.1:${port}/stream/`;
  if (!url.startsWith(prefix)) return false;
  const separator = url.indexOf("/", prefix.length);
  if (separator < 0) return false;
  const target = streamState.tokenToTarget.get(url.slice(prefix.length, separator));
  return !!target?.responses && target.sessionKind === kind && target.encodedName === url.slice(separator + 1);
}

const IN_PROCESS_STREAM_HWM = 256 * 1024;

class InProcessPlaybackResponse extends PassThrough {
  statusCode = 0;
  headersSent = false;
  headers: http.OutgoingHttpHeaders = {};
  private onHeaders?: (statusCode: number, headers: http.OutgoingHttpHeaders) => void;

  constructor(
    highWaterMark: number,
    onHeaders: (statusCode: number, headers: http.OutgoingHttpHeaders) => void,
  ) {
    super({ highWaterMark });
    this.onHeaders = onHeaders;
  }

  writeHead(statusCode: number, headers?: http.OutgoingHttpHeaders): this {
    if (this.headersSent) return this;
    this.statusCode = statusCode;
    this.headers = headers ? { ...headers } : {};
    this.headersSent = true;
    const cb = this.onHeaders;
    this.onHeaders = undefined;
    cb?.(statusCode, this.headers);
    return this;
  }

  flushHeaders(): void {
    // No-op: writeHead notifies the in-process caller immediately.
  }
}

const activeInProcessStreams = new Map<InProcessPlaybackResponse, string>();

export function revokePlaybackTarget(relPath: string): void {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return;
  streamState.pathToTokens.get(clean)?.forEach(revokeToken);
  for (const [stream, path] of [...activeInProcessStreams]) {
    if (path === clean) stream.destroy();
  }
  disposeRangeCache(clean);
}

export function clearPlaybackTargets(): void {
  streamState.tokenToTarget.clear();
  streamState.pathToTokens.clear();
  for (const stream of [...activeInProcessStreams.keys()]) {
    stream.destroy();
  }
  disposeRangeCache();
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (!port || typeof hostHeader !== "string") return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function handlePlaybackProxyRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const boundPort = req.socket?.localPort || streamState.streamPort;
  if (!isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
    res.end("Method Not Allowed");
    return;
  }

  const rawPath = (req.url || "/").split("?", 1)[0];
  const match = /^\/stream\/([A-Za-z0-9_-]+)(?:\/([^/]+))?$/.exec(rawPath);
  if (!match) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }

  const token = match[1];
  const requestedName = match[2];
  const target = streamState.tokenToTarget.get(token);
  if (!target) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }

  if (requestedName !== undefined && requestedName !== target.encodedName) {
    try {
      const decodedReq = decodeURIComponent(requestedName);
      const decodedExpected = decodeURIComponent(target.encodedName);
      if (decodedReq !== decodedExpected) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }
  }

  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
  servePlaybackRequest({
    relPath: target.relPath,
    method,
    rangeHeader,
    requestHeaders: req.headers,
    res,
    target,
  });
}

interface ServePlaybackOptions {
  relPath: string;
  method: "GET" | "HEAD";
  rangeHeader: string;
  requestHeaders?: http.IncomingHttpHeaders;
  res: http.ServerResponse;
  target?: { relPath: string; encodedName: string; responses?: Set<http.ServerResponse> };
  onRelease?: () => void;
  readOnlyCache?: boolean;
}

function servePlaybackRequest(params: ServePlaybackOptions): void {
  const { relPath, method, rangeHeader, requestHeaders, res, target, onRelease, readOnlyCache } = params;
  const failureContext = { path: relPath, backend: "vfs" as const, method, range: rangeHeader };
  if (!streamState.backendRecovery && !backendAvailable()) {
    recordStreamFailure({ ...failureContext, status: 503, reason: "backend-unavailable" });
    res.writeHead(503, { "Content-Type": "text/plain" });
    if (!res.destroyed) res.end("Stream backend unavailable");
    onRelease?.();
    return;
  }

  streamState.lastStreamActivityMs = Date.now();
  streamState.recentPlaybackPaths.set(relPath, Date.now());
  streamState.activeProxyRequests.set(res, failureContext);
  target?.responses?.add(res);
  const traceEnabled = isDriveTraceEnabled();
  const requestId = traceEnabled ? ++streamState.streamRequestId : 0;
  const requestStarted = performance.now();
  const requestDetail = `${method} ${relPath}${rangeHeader ? ` range=${rangeHeader}` : ""}`;
  const errorLog = streamState.streamErrors;
  const upstreamPath = backendPathFor(relPath);
  let forwardedBytes = 0;
  const release = () => {
    target?.responses?.delete(res);
    onRelease?.();
    if (!streamState.activeProxyRequests.delete(res)) return;
    streamState.lastStreamActivityMs = Date.now();
    if (traceEnabled) {
      const outcome = res.writableFinished ? "finished" : "closed";
      traceDrive("stream:end", `${requestDetail} id=${requestId} ${outcome} bytes=${forwardedBytes} elapsedMs=${Math.round(performance.now() - requestStarted)}`);
    }
  };
  res.once("close", release);
  res.once("finish", release);

  let connectFailures = 0;
  // Set once the body is handed to the resumer, which then owns every upstream failure.
  let resuming = false;
  const forwardToBackend = async (): Promise<void> => {
    // During an rclone restart this waits for the new backend instead of failing the request.
    const backend = await awaitBackend();
    if (res.destroyed) return;
    if (!backend) {
      recordStreamFailure({ ...failureContext, status: 503, reason: "backend-unavailable" });
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(503, { "Content-Type": "text/plain" });
        if (!res.destroyed) res.end("Stream backend unavailable");
      }
      return;
    }
    const upstreamHeaders: http.OutgoingHttpHeaders = {
      Authorization: backend.authorization,
    };
    if (requestHeaders) {
      for (const h of ["range", "if-range", "if-modified-since", "if-none-match"]) {
        const val = requestHeaders[h];
        if (val !== undefined) {
          upstreamHeaders[h] = val;
        }
      }
    } else if (rangeHeader) {
      upstreamHeaders.range = rangeHeader;
    }

    if (traceEnabled) traceDrive("stream:req", `${requestDetail} id=${requestId}`);
    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port: backend.port,
        method,
        path: upstreamPath,
        headers: upstreamHeaders,
        agent: readOnlyCache ? getBoundedBackendAgent() : getStreamBackendAgent(),
      },
      (upstreamRes) => {
        const responseMs = Math.round(performance.now() - requestStarted);
        tracePlayback(`stream ${method}${rangeHeader ? ` ${rangeHeader}` : ""} response: ${responseMs}ms (HTTP ${upstreamRes.statusCode})`);
        if (responseMs >= 3000) {
          diagnosticLog("app", `[playback] ${new Date().toISOString()} slow stream response (${responseMs}ms, HTTP ${upstreamRes.statusCode}): ${requestDetail}`);
        }
        if (method === "GET") upstreamRes.once("data", () => {
          const firstByteMs = Math.round(performance.now() - requestStarted);
          tracePlayback(`stream first bytes: ${firstByteMs}ms`);
          if (firstByteMs >= 3000 && firstByteMs - responseMs >= 1000) {
            diagnosticLog("app", `[playback] ${new Date().toISOString()} slow stream first bytes (${firstByteMs}ms): ${requestDetail}`);
          }
        });
        if ((upstreamRes.statusCode || 502) >= 400) {
          const status = upstreamRes.statusCode || 502;
          // stderr and HTTP arrive on separate pipes; allow the error line to catch up.
          setTimeout(() => {
            if (streamState.streamErrors === errorLog && playbackBackoffError()) return;
            recordStreamFailure({ ...failureContext, status, reason: errorLog.reason(relPath) });
            streamState.playbackStreamError?.(relPath, errorLog.message(relPath, status));
          }, 100).unref();
        }
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const h of [
          "content-type",
          "content-length",
          "content-range",
          "accept-ranges",
          "last-modified",
          "etag",
          "cache-control",
          "content-disposition",
        ]) {
          const val = upstreamRes.headers[h];
          if (val !== undefined) {
            outHeaders[h] = val;
          }
        }
        res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        if (res.destroyed) {
          upstreamRes.resume();
          upstreamRes.destroy();
          return;
        }
        const span = method === "GET" ? responseSpan(upstreamRes) : undefined;
        if (method === "HEAD") {
          upstreamRes.resume();
          res.end();
        } else if (span) {
          resuming = true;
          pipeResumable({
            res,
            response: upstreamRes,
            ...span,
            reopen: (from) => openBackendRange(
              relPath,
              from,
              span.end === span.total - 1 ? undefined : span.end,
              readOnlyCache ? { bounded: true } : undefined,
            ),
            canRetry: () => !playbackBackoffError(),
            onBytes: traceEnabled ? (bytes) => { forwardedBytes += bytes; } : undefined,
            onReconnect: (from, attempt, reason) => diagnosticLog("app",
              `[playback] ${new Date().toISOString()} resuming stream at byte ${from} (attempt ${attempt}, ${reason}): ${requestDetail}`),
            onGiveUp: (from, reason) => {
              diagnosticLog("app", `[playback] ${new Date().toISOString()} could not resume stream at byte ${from} (${reason}): ${requestDetail}`);
              recordStreamFailure({ ...failureContext, status: 502, reason: "backend-connection" });
            },
          });
        } else {
          if (traceEnabled) upstreamRes.on("data", (chunk: Buffer) => { forwardedBytes += chunk.length; });
          upstreamRes.once("aborted", () => {
            diagnosticLog("app", `[playback] ${new Date().toISOString()} upstream stream aborted: ${requestDetail}`);
            res.destroy();
          });
          upstreamRes.pipe(res);
        }
      }
    );

    upstreamReq.on("error", (err) => {
      if (resuming || res.destroyed || (streamState.streamErrors === errorLog && playbackBackoffError())) return;
      // rclone closing its port as it exits: wait, then ask again (by then a restart is under way).
      if (!res.headersSent && connectFailures < STREAM_RECONNECT_DELAYS_MS.length) {
        const delay = STREAM_RECONNECT_DELAYS_MS[connectFailures];
        connectFailures += 1;
        diagnosticLog("app", `[playback] ${new Date().toISOString()} upstream stream error (${err.message}), retrying in ${delay}ms: ${requestDetail}`);
        setTimeout(() => { if (!res.destroyed) void forwardToBackend(); }, delay);
        return;
      }
      diagnosticLog("app", `[playback] ${new Date().toISOString()} upstream stream error (${err.message}): ${requestDetail}`);
      recordStreamFailure({ ...failureContext, status: 502, reason: "backend-connection" });
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        if (!res.destroyed) res.end("Bad Gateway");
      } else {
        res.destroy();
      }
    });

    res.once("close", () => {
      if (!res.writableFinished && !resuming) {
        upstreamReq.destroy();
      }
    });

    upstreamReq.end();
  };

  // Serve cached sidecar subtitles straight from memory (zero Drive round-trip).
  const cachedSidecar = getCachedSidecar(relPath);
  const conditional = requestHeaders
    ? ["if-range", "if-modified-since", "if-none-match"].some(h => requestHeaders[h] !== undefined)
    : false;
  if (cachedSidecar && !conditional) {
    const data = cachedSidecar.data;
    const sidecarRange = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (sidecarRange) {
      const start = Number(sidecarRange[1]);
      const end = sidecarRange[2] ? Math.min(data.length - 1, Number(sidecarRange[2])) : data.length - 1;
      if (Number.isSafeInteger(start) && start < data.length && end >= start) {
        res.writeHead(206, {
          "content-type": cachedSidecar.contentType,
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${data.length}`,
          "content-length": String(end - start + 1),
        });
        if (res.destroyed) return;
        tracePlayback(`stream cache: serving sidecar ${relPath} bytes=${start}-${end} from memory`);
        if (method === "HEAD") res.end();
        else res.end(data.subarray(start, end + 1));
        return;
      }
    } else {
      res.writeHead(200, {
        "content-type": cachedSidecar.contentType,
        "accept-ranges": "bytes",
        "content-length": String(data.length),
      });
      if (res.destroyed) return;
      tracePlayback(`stream cache: serving sidecar ${relPath} from memory`);
      if (method === "HEAD") res.end();
      else res.end(data);
      return;
    }
  }

  // A plain single range can come from the in-memory start of the file, Cues, or cached media window.
  // Only confirmed playback may open cold-seek captures and held continuations; other valid tokens
  // (e.g. probes or copied URLs) and read-only cache callers can read already-cached slices without
  // allocating new fills or prefetching.
  const range = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
  if (method === "GET" && range && !conditional && (readOnlyCache ? hasRangeCache(relPath) : usesRangeCache(relPath))) {
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : undefined;
    if (Number.isSafeInteger(start) && (end === undefined || (Number.isSafeInteger(end) && end >= start))) {
      const confirmed = !readOnlyCache && isConfirmedPlayback(relPath);
      if (confirmed) allowPlaybackPrefetch(relPath);
      void rangeCacheFor(target ?? { relPath, encodedName: "" }).serve(res, start, end, confirmed).then(
        handled => { if (!handled && !res.destroyed && !res.headersSent) void forwardToBackend(); },
        () => { if (res.headersSent) res.destroy(); else if (!res.destroyed) void forwardToBackend(); },
      );
      return;
    }
  }
  void forwardToBackend();
}

export interface OpenPlaybackRangeOptions {
  /** Expected total file size; allows a 200 response when requesting [0, size - 1]. */
  size?: number;
  /** Accept a 200 full-file response even when requesting a partial prefix range. */
  allowFullResponse?: boolean;
  /** PassThrough highWaterMark in bytes (default 256 KiB). */
  highWaterMark?: number;
  /** Optional abort signal to cancel header wait or destroy the stream. */
  signal?: AbortSignal;
  /** Serve from already-cached RAM when present without starting fills/prefetch; use bounded backend agent on miss. */
  readOnlyCache?: boolean;
}

/**
 * Opens a Drive playback range (or full file when `start` is undefined) directly in-process
 * through the playback proxy's range cache, sidecar cache, and resumable backend reader,
 * avoiding a loopback TCP double-hop through `127.0.0.1:<streamPort>`.
 */
export function openPlaybackRangeStream(
  relPath: string,
  start?: number,
  end?: number,
  options: OpenPlaybackRangeOptions = {},
): Promise<Readable> {
  const clean = normalizePlaybackRelPath(relPath);
  if (!clean) return Promise.reject(new Error("Invalid playback path"));
  if (options.signal?.aborted) return Promise.reject(new Error("Stream request aborted"));
  const backoff = playbackBackoffError();
  if (backoff) return Promise.reject(new Error(backoff));
  let rangeHeader = "";
  if (start !== undefined) {
    if (!Number.isSafeInteger(start) || start < 0) {
      return Promise.reject(new Error("Invalid playback range start"));
    }
    if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) {
      return Promise.reject(new Error("Invalid playback range end"));
    }
    rangeHeader = `bytes=${start}-${end ?? ""}`;
  }

  return new Promise<Readable>((resolve, reject) => {
    let settled = false;
    const highWaterMark = options.highWaterMark && options.highWaterMark > 0
      ? options.highWaterMark
      : IN_PROCESS_STREAM_HWM;

    const onAbort = () => {
      if (!settled) {
        settled = true;
        res.on("error", () => {});
        res.destroy();
        reject(new Error("Stream request aborted"));
      } else {
        res.destroy();
      }
    };

    const res = new InProcessPlaybackResponse(highWaterMark, (statusCode) => {
      if (settled) return;
      const fullRangeRequested = start === 0 && (
        end === undefined || (options.size !== undefined && end === options.size - 1)
      );
      const ok = start === undefined
        ? statusCode === 200
        : statusCode === 206 || (statusCode === 200 && (options.allowFullResponse || fullRangeRequested));
      settled = true;
      if (!ok) {
        options.signal?.removeEventListener("abort", onAbort);
        res.on("error", () => {});
        res.destroy();
        reject(new Error(`Stream returned ${statusCode}`));
        return;
      }
      resolve(res);
    });

    activeInProcessStreams.set(res, clean);
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    res.once("close", () => {
      options.signal?.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(new Error("Stream closed before headers"));
      }
    });

    servePlaybackRequest({
      relPath: clean,
      method: "GET",
      rangeHeader,
      res: res as unknown as http.ServerResponse,
      readOnlyCache: options.readOnlyCache,
      onRelease: () => {
        activeInProcessStreams.delete(res);
      },
    });
  });
}

/** Open client sockets on the playback proxy (players keep these alive between range requests). */
const proxySockets = new WeakMap<http.Server, Set<net.Socket>>();

function trackProxySockets(server: http.Server): void {
  const sockets = new Set<net.Socket>();
  proxySockets.set(server, sockets);
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
}

/** Counts proxy sockets still able to carry a request; half-closed or destroyed ones do not count. */
export function countOpenProxySockets(server: http.Server | null = streamState.streamProxyServer): number {
  const sockets = server ? proxySockets.get(server) : undefined;
  if (!sockets) return 0;
  let open = 0;
  for (const socket of sockets) {
    if (socket.destroyed || !socket.readable || !socket.writable) {
      sockets.delete(socket);
      continue;
    }
    open += 1;
  }
  return open;
}

export function startPlaybackProxyServer(preferredPort: number): Promise<{ server: http.Server; port: number }> {
  const tryListen = (port: number): Promise<{ server: http.Server; port: number }> =>
    new Promise((resolve, reject) => {
      const server = http.createServer(handlePlaybackProxyRequest);
      trackProxySockets(server);
      server.once("error", (err) => {
        reject(err);
      });
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        const boundPort = addr && typeof addr === "object" ? addr.port : 0;
        if (!boundPort) {
          server.close();
          reject(new Error("Failed to bind local playback proxy port"));
          return;
        }
        server.unref();
        resolve({ server, port: boundPort });
      });
    });

  if (preferredPort > 0) {
    return tryListen(preferredPort).catch(() => tryListen(0));
  }
  return tryListen(0);
}
