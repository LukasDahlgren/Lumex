import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { DlnaPendingDevice } from "../shared/types";
import { VIDEO_EXTS, utcNowIso } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import {
  buildDlnaTranscodeArgs,
  detectDlnaVideoEncoder,
  parseDlnaTimeSeekSeconds,
  probeDlnaMedia,
  shouldTranscodeForBitrate,
  type DlnaMediaProbe,
} from "./dlna-transcode";
import { HEADER_BYTES, assertVideoHeader } from "./media-safety";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "SUBSCRIBE", "UNSUBSCRIBE"]);
const ALLOWED_SUBTITLE_EXTS = new Set([".srt"]);
const MAX_PENDING_DEVICES = 20;
const MAX_XML_REWRITE_BYTES = 10 * 1024 * 1024;
const SSDP_MULTICAST_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;

const UPNP_CONTROL_PATHS = new Set([
  "/",
  "/rootDesc.xml",
  "/ctl",
  "/evt",
  "/ContentDirectory.xml",
  "/ConnectionManager.xml",
  "/AVTransport.xml",
]);

export function isRfc1918Ipv4(address: string): boolean {
  const parts = address.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

/**
 * Normalize a socket remoteAddress (including IPv4-mapped IPv6 ::ffff:192.168.x.x).
 * Returns the IPv4 string if it is RFC 1918 private or 127.0.0.1, otherwise null.
 */
export function normalizeClientIp(raw: string | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let ip = raw.trim();
  if (/^::ffff:/i.test(ip)) {
    ip = ip.slice(7);
  }
  if (ip === "127.0.0.1") return ip;
  if (isRfc1918Ipv4(ip)) return ip;
  return null;
}

/**
 * Validate and normalize a relative Drive media path.
 * Rejects traversal, control chars, dotfiles, and empty segments.
 */
export function sanitizeMediaRelPath(raw: string): string | null {
  if (typeof raw !== "string" || !raw || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(raw)) {
    return null;
  }
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return null;
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      return null;
    }
  }
  return normalized;
}

export function isAllowedDlnaMediaPath(relPath: string): { allowed: boolean; isVideo: boolean; isSubtitle: boolean } {
  const clean = sanitizeMediaRelPath(relPath);
  if (!clean) return { allowed: false, isVideo: false, isSubtitle: false };
  const ext = path.extname(clean).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return { allowed: true, isVideo: true, isSubtitle: false };
  if (ALLOWED_SUBTITLE_EXTS.has(ext)) return { allowed: true, isVideo: false, isSubtitle: true };
  return { allowed: false, isVideo: false, isSubtitle: false };
}

function isUpnpControlPath(pathname: string): boolean {
  if (UPNP_CONTROL_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/static/")) {
    const clean = sanitizeMediaRelPath(pathname.slice("/static/".length));
    if (!clean) return false;
    const ext = path.extname(clean).toLowerCase();
    return ext === ".xml" || ext === ".png" || ext === ".jpg" || ext === ".jpeg";
  }
  return false;
}

/**
 * Extract the target media relative path from a DLNA HTTP request URL, if it is a media request.
 * Returns:
 * - { kind: "control" } for UPnP description/control/event/static endpoints
 * - { kind: "media", relPath } for media resource requests (/res?path=..., /res/<path>, or direct file path)
 * - { kind: "invalid" } for malformed URLs, traversal, dotfiles, or disallowed paths
 */
export function classifyDlnaRequest(rawUrl: string):
  | { kind: "control" }
  | { kind: "media"; relPath: string; isVideo: boolean; isSubtitle: boolean }
  | { kind: "invalid"; reason: string } {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return { kind: "invalid", reason: "Empty request URL" };
  }
  const rawPathPart = rawUrl.split("?")[0] || "";
  if (rawPathPart.includes("..") || /%2e%2e/i.test(rawPathPart) || rawPathPart.includes("\\")) {
    return { kind: "invalid", reason: "Path traversal rejected" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://localhost");
  } catch {
    return { kind: "invalid", reason: "Malformed request URL" };
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { kind: "invalid", reason: "Malformed URL encoding" };
  }

  if (decodedPathname.includes("\0") || decodedPathname.includes("..")) {
    return { kind: "invalid", reason: "Path traversal rejected" };
  }

  if (isUpnpControlPath(decodedPathname)) {
    return { kind: "control" };
  }

  // rclone serves media at /r/<escaped path>. Keep legacy /res forms supported.
  let candidatePath: string | null = null;
  if (decodedPathname.startsWith("/r/")) {
    candidatePath = decodedPathname.slice("/r/".length);
  } else if (decodedPathname === "/res") {
    const qPath = parsed.searchParams.get("path");
    if (!qPath) return { kind: "invalid", reason: "Missing media path parameter" };
    candidatePath = qPath;
  } else if (decodedPathname.startsWith("/res/")) {
    candidatePath = decodedPathname.slice("/res/".length);
  } else {
    candidatePath = decodedPathname.replace(/^\/+/, "");
  }

  const clean = sanitizeMediaRelPath(candidatePath);
  if (!clean) {
    return { kind: "invalid", reason: "Disallowed or hidden media path" };
  }
  const check = isAllowedDlnaMediaPath(clean);
  if (!check.allowed) {
    return { kind: "invalid", reason: "Disallowed file extension" };
  }
  return { kind: "media", relPath: clean, isVideo: check.isVideo, isSubtitle: check.isSubtitle };
}

function isRangeStartingAtZero(rangeHeader: string | undefined): boolean {
  if (!rangeHeader) return true;
  const m = /^bytes\s*=\s*(\d+)\s*-/i.exec(rangeHeader.trim());
  if (!m) return true;
  return Number(m[1]) === 0;
}

export interface DlnaAccessPolicy {
  isRequireApproval: () => boolean;
  isAllowedIp: (ip: string) => boolean;
  isBlockedIp: (ip: string) => boolean;
  onPendingDevice: (device: DlnaPendingDevice) => void;
  onActivity?: () => void;
  onActiveStreamsChange?: (count: number) => void;
}

export interface DlnaProxyOptions {
  bindHost: string;
  preferredPort: number;
  upstreamHost?: string;
  upstreamPort: number;
  singleMoviePath?: string;
  allowedPaths?: Set<string>;
  policy: DlnaAccessPolicy;
  disableSsdp?: boolean;
  deviceName?: string;
  maxBitrateMbps?: number;
  ffmpegBin?: string | null;
  ffprobeBin?: string | null;
}

export class DlnaProxy {
  private readonly bindHost: string;
  private readonly preferredPort: number;
  private readonly upstreamHost: string;
  private readonly upstreamPort: number;
  private readonly singleMoviePath?: string;
  private readonly allowedPaths?: Set<string>;
  private readonly policy: DlnaAccessPolicy;
  private readonly disableSsdp: boolean;
  private readonly deviceName: string;
  private readonly maxBitrateMbps: number;
  private readonly ffmpegBin: string | null;
  private readonly ffprobeBin: string | null;

  private server: http.Server | null = null;
  private ssdp: DlnaSsdpResponder | null = null;
  private boundPort = 0;
  private activeStreams = 0;
  private readonly pendingMap = new Map<string, DlnaPendingDevice>();
  private readonly verifiedMediaPaths = new Set<string>();
  private readonly inFlightPreflight = new Map<string, Promise<boolean>>();
  private readonly probeCache = new Map<string, DlnaMediaProbe | null>();
  private readonly inFlightProbes = new Map<string, Promise<DlnaMediaProbe | null>>();
  private readonly activeTranscodes = new Set<ChildProcess>();

  constructor(opts: DlnaProxyOptions) {
    this.bindHost = opts.bindHost;
    this.preferredPort = opts.preferredPort;
    this.upstreamHost = opts.upstreamHost || "127.0.0.1";
    this.upstreamPort = opts.upstreamPort;
    this.singleMoviePath = opts.singleMoviePath;
    this.allowedPaths = opts.allowedPaths;
    this.policy = opts.policy;
    this.disableSsdp = Boolean(opts.disableSsdp || process.env.GWATCH_DLNA_DISABLE_SSDP === "1");
    this.deviceName = opts.deviceName || "GWatch";
    this.maxBitrateMbps =
      typeof opts.maxBitrateMbps === "number" && Number.isFinite(opts.maxBitrateMbps) && opts.maxBitrateMbps > 0
        ? opts.maxBitrateMbps
        : 0;
    this.ffmpegBin = opts.ffmpegBin || null;
    this.ffprobeBin = opts.ffprobeBin || null;
  }

  getPort(): number {
    return this.boundPort;
  }

  getActiveStreams(): number {
    return this.activeStreams;
  }

  getPendingDevices(): DlnaPendingDevice[] {
    return Array.from(this.pendingMap.values()).map((d) => ({ ...d }));
  }

  removePendingDevice(ip: string): void {
    this.pendingMap.delete(ip);
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = srv;

    const listenOn = (port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          srv.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          srv.removeListener("error", onError);
          const addr = srv.address() as AddressInfo | null;
          resolve(addr ? addr.port : port);
        };
        srv.once("error", onError);
        srv.once("listening", onListening);
        srv.listen(port, this.bindHost);
      });

    try {
      this.boundPort = await listenOn(this.preferredPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" && this.preferredPort !== 0) {
        this.boundPort = await listenOn(0);
      } else {
        this.server = null;
        throw err;
      }
    }

    if (!this.disableSsdp) {
      const uuid = await this.discoverUpstreamUuid();
      this.ssdp = new DlnaSsdpResponder({
        lanIp: this.bindHost,
        proxyPort: this.boundPort,
        uuid,
        serverLabel: `GWatch/1.0 UPnP/1.0 ${this.deviceName}`,
      });
      this.ssdp.start();
    }

    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (this.ssdp) {
      this.ssdp.stop();
      this.ssdp = null;
    }
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    this.verifiedMediaPaths.clear();
    this.inFlightPreflight.clear();
    this.probeCache.clear();
    this.inFlightProbes.clear();
    for (const proc of this.activeTranscodes) {
      try {
        proc.kill();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.activeTranscodes.clear();
    this.pendingMap.clear();
    if (this.activeStreams !== 0) {
      this.activeStreams = 0;
      this.policy.onActiveStreamsChange?.(0);
    }
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private async discoverUpstreamUuid(): Promise<string> {
    try {
      const xml = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            hostname: this.upstreamHost,
            port: this.upstreamPort,
            path: "/rootDesc.xml",
            method: "GET",
            timeout: 2_000,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size <= 256 * 1024) chunks.push(chunk);
            });
            res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy(new Error("timeout"));
        });
        req.end();
      });
      const match = /<UDN>\s*uuid:([^<\s]+)\s*<\/UDN>/i.exec(xml);
      if (match?.[1]) return match[1];
    } catch {
      // Fallback to a consistent session UUID
    }
    return crypto.randomUUID();
  }

  private recordPendingDevice(ip: string, userAgent?: string): void {
    const now = utcNowIso();
    const existing = this.pendingMap.get(ip);
    if (existing) {
      existing.lastSeenAt = now;
      if (userAgent && !existing.userAgent) existing.userAgent = userAgent.slice(0, 200);
      this.policy.onPendingDevice({ ...existing });
      return;
    }
    if (this.pendingMap.size >= MAX_PENDING_DEVICES) {
      // Evict oldest lastSeenAt so a LAN flood cannot OOM
      let oldestKey: string | null = null;
      let oldestTime = "";
      for (const [k, v] of this.pendingMap.entries()) {
        if (!oldestKey || v.lastSeenAt < oldestTime) {
          oldestKey = k;
          oldestTime = v.lastSeenAt;
        }
      }
      if (oldestKey) this.pendingMap.delete(oldestKey);
    }
    const entry: DlnaPendingDevice = {
      ip,
      ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}),
      firstSeenAt: now,
      lastSeenAt: now,
    };
    this.pendingMap.set(ip, entry);
    this.policy.onPendingDevice({ ...entry });
  }

  private isHostAllowed(hostHeader: string | undefined): boolean {
    if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
    const h = hostHeader.trim().toLowerCase();
    const expectedLan = `${this.bindHost.toLowerCase()}:${this.boundPort}`;
    const expectedLoopback = `127.0.0.1:${this.boundPort}`;
    return h === expectedLan || h === expectedLoopback;
  }

  private async verifyMediaHeaderPreflight(reqUrl: string, relPath: string): Promise<boolean> {
    if (this.verifiedMediaPaths.has(relPath)) return true;
    const inflight = this.inFlightPreflight.get(relPath);
    if (inflight) return inflight;

    const promise = (async (): Promise<boolean> => {
      try {
        const prefix = await new Promise<Buffer>((resolve, reject) => {
          const upstreamReq = http.request(
            {
              hostname: this.upstreamHost,
              port: this.upstreamPort,
              path: reqUrl,
              method: "GET",
              headers: {
                Host: `${this.bindHost}:${this.boundPort}`,
                Range: `bytes=0-${HEADER_BYTES - 1}`,
                "Accept-Encoding": "identity",
              },
              timeout: 15_000,
            },
            (upstreamRes) => {
              const status = upstreamRes.statusCode || 500;
              if (status < 200 || status >= 300) {
                upstreamRes.resume();
                reject(new Error(`Upstream returned ${status}`));
                return;
              }
              const chunks: Buffer[] = [];
              let len = 0;
              upstreamRes.on("data", (chunk: Buffer) => {
                if (len < HEADER_BYTES) {
                  const needed = HEADER_BYTES - len;
                  chunks.push(chunk.length <= needed ? chunk : chunk.subarray(0, needed));
                  len += Math.min(chunk.length, needed);
                }
                if (len >= HEADER_BYTES) {
                  upstreamRes.destroy();
                  resolve(Buffer.concat(chunks, len));
                }
              });
              upstreamRes.on("end", () => resolve(Buffer.concat(chunks, len)));
              upstreamRes.on("error", reject);
            },
          );
          upstreamReq.on("error", reject);
          upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("Preflight timed out")));
          upstreamReq.end();
        });

        assertVideoHeader(prefix, relPath);
        this.verifiedMediaPaths.add(relPath);
        return true;
      } catch (err) {
        diagnosticLog("app", `[DLNA] Blocked media header for ${relPath}: ${(err as Error).message}`);
        return false;
      } finally {
        this.inFlightPreflight.delete(relPath);
      }
    })();

    this.inFlightPreflight.set(relPath, promise);
    return promise;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || "").toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }

    if (!this.isHostAllowed(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: invalid Host header");
      return;
    }

    const clientIp = normalizeClientIp(req.socket.remoteAddress);
    if (!clientIp) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: non-private client address");
      return;
    }

    // 127.0.0.1 is always permitted for local self-checks; LAN IPs go through approval policy.
    if (clientIp !== "127.0.0.1") {
      if (this.policy.isBlockedIp(clientIp)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: device is blocked");
        return;
      }
      if (this.policy.isRequireApproval() && !this.policy.isAllowedIp(clientIp)) {
        const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
        this.recordPendingDevice(clientIp, ua);
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: device pending approval in GWatch");
        return;
      }
    }

    const rawUrl = req.url || "/";
    const classified = classifyDlnaRequest(rawUrl);
    if (classified.kind === "invalid") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`Forbidden: ${classified.reason}`);
      return;
    }

    if (classified.kind === "media") {
      if (this.singleMoviePath && classified.relPath !== this.singleMoviePath) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: only the selected movie is shared");
        return;
      }
      if (this.allowedPaths && !this.allowedPaths.has(classified.relPath)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: movie is not in the shared set");
        return;
      }

      // For mid-file Range seeks on video files, ensure byte-0 header is verified first.
      if (method === "GET" && classified.isVideo && !isRangeStartingAtZero(req.headers.range)) {
        const ok = await this.verifyMediaHeaderPreflight(rawUrl, classified.relPath);
        if (!ok) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Forbidden: invalid video container header");
          return;
        }
      }

      if (
        (method === "GET" || method === "HEAD") &&
        classified.isVideo &&
        this.maxBitrateMbps > 0 &&
        this.ffmpegBin &&
        this.ffprobeBin
      ) {
        if (!this.verifiedMediaPaths.has(classified.relPath)) {
          const ok = await this.verifyMediaHeaderPreflight(rawUrl, classified.relPath);
          if (!ok) {
            res.writeHead(403, { "Content-Type": "text/plain" });
            res.end("Forbidden: invalid video container header");
            return;
          }
        }
        const probe = await this.getOrProbeMedia(rawUrl, classified.relPath);
        if (probe && shouldTranscodeForBitrate(probe, this.maxBitrateMbps)) {
          this.policy.onActivity?.();
          await this.serveTranscodedMedia(req, res, rawUrl, classified.relPath, probe);
          return;
        }
      }
    }

    this.policy.onActivity?.();
    this.forwardToUpstream(req, res, classified);
  }

  private getOrProbeMedia(rawUrl: string, relPath: string): Promise<DlnaMediaProbe | null> {
    if (this.probeCache.has(relPath)) {
      return Promise.resolve(this.probeCache.get(relPath) ?? null);
    }
    const existing = this.inFlightProbes.get(relPath);
    if (existing) return existing;

    const ffprobe = this.ffprobeBin;
    if (!ffprobe) return Promise.resolve(null);

    const upstreamUrl = `http://${this.upstreamHost}:${this.upstreamPort}${rawUrl}`;
    const task = probeDlnaMedia(ffprobe, upstreamUrl)
      .then((probe) => {
        this.probeCache.set(relPath, probe);
        return probe;
      })
      .finally(() => {
        this.inFlightProbes.delete(relPath);
      });
    this.inFlightProbes.set(relPath, task);
    return task;
  }

  private async serveTranscodedMedia(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawUrl: string,
    relPath: string,
    probe: DlnaMediaProbe,
  ): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const dlnaHeaders: http.OutgoingHttpHeaders = {
      "Content-Type": "video/x-matroska",
      "Accept-Ranges": "none",
      "transferMode.dlna.org": "Streaming",
      "contentFeatures.dlna.org": "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000",
    };

    if (method === "HEAD") {
      res.writeHead(200, dlnaHeaders);
      res.end();
      return;
    }

    const ffmpeg = this.ffmpegBin;
    if (!ffmpeg) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("ffmpeg unavailable");
      return;
    }

    const startSec = parseDlnaTimeSeekSeconds(req.headers["timeseekrange.dlna.org"]);
    const encoder = await detectDlnaVideoEncoder(ffmpeg);
    if (res.destroyed || res.writableEnded) return;

    const upstreamUrl = `http://${this.upstreamHost}:${this.upstreamPort}${rawUrl}`;
    const args = buildDlnaTranscodeArgs({
      upstreamUrl,
      maxBitrateMbps: this.maxBitrateMbps,
      encoder,
      probe,
      startSec,
    });

    diagnosticLog(
      "app",
      `[DLNA] Transcoding ${relPath} (${probe.bitrateMbps.toFixed(1)} Mbps -> <=${this.maxBitrateMbps} Mbps via ${encoder}, start=${startSec.toFixed(1)}s)`,
    );

    const proc = spawn(ffmpeg, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.activeTranscodes.add(proc);

    let streamTracked = false;
    const markStart = () => {
      if (streamTracked) return;
      streamTracked = true;
      this.activeStreams += 1;
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };
    const markEnd = () => {
      this.activeTranscodes.delete(proc);
      if (!streamTracked) return;
      streamTracked = false;
      this.activeStreams = Math.max(0, this.activeStreams - 1);
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };

    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    let headersSent = false;
    const ensureHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      markStart();
      if (!res.headersSent) {
        res.writeHead(200, dlnaHeaders);
      }
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      ensureHeaders();
      if (!res.writableEnded && !res.destroyed) {
        const ok = res.write(chunk);
        if (!ok) {
          proc.stdout?.pause();
          res.once("drain", () => proc.stdout?.resume());
        }
      }
    });

    proc.stdout?.on("end", () => {
      if (headersSent && !res.writableEnded) {
        res.end();
      }
    });

    proc.once("error", (err) => {
      diagnosticLog("app", `[DLNA] Transcode spawn error for ${relPath}: ${err.message}`);
      markEnd();
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Transcode failed");
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });

    proc.once("close", (code) => {
      markEnd();
      if (code && code !== 0 && !res.destroyed) {
        diagnosticLog("app", `[DLNA] Transcode exited with code ${code} for ${relPath}: ${stderrTail.trim()}`);
      }
      if (!headersSent && !res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Transcode failed");
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    res.on("close", () => {
      if (!proc.killed) {
        try {
          proc.kill();
        } catch {
          // Ignore kill errors
        }
      }
      markEnd();
    });
  }

  private forwardToUpstream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    classified: { kind: "control" } | { kind: "media"; relPath: string; isVideo: boolean; isSubtitle: boolean },
  ): void {
    const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    forwardHeaders.host = `${this.bindHost}:${this.boundPort}`;
    // Avoid compressed XML/media so rewriting & 4 KiB header inspection operate on raw bytes.
    if (classified.kind === "control" || (classified.kind === "media" && classified.isVideo)) {
      forwardHeaders["accept-encoding"] = "identity";
    }

    const method = (req.method || "GET").toUpperCase();
    const isMediaGet = classified.kind === "media" && method === "GET";
    const needsInlineHeaderCheck =
      isMediaGet &&
      classified.isVideo &&
      isRangeStartingAtZero(req.headers.range) &&
      !this.verifiedMediaPaths.has(classified.relPath);

    let streamTracked = false;
    const markStreamStart = () => {
      if (streamTracked || !isMediaGet) return;
      streamTracked = true;
      this.activeStreams += 1;
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };
    const markStreamEnd = () => {
      if (!streamTracked) return;
      streamTracked = false;
      this.activeStreams = Math.max(0, this.activeStreams - 1);
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };

    const upstreamReq = http.request(
      {
        hostname: this.upstreamHost,
        port: this.upstreamPort,
        path: req.url || "/",
        method,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode || 502;
        const contentType = String(upstreamRes.headers["content-type"] || "").toLowerCase();
        const isXmlOrSoap =
          classified.kind === "control" &&
          (contentType.includes("xml") || contentType.includes("text/"));

        if (isXmlOrSoap) {
          const chunks: Buffer[] = [];
          let total = 0;
          upstreamRes.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total <= MAX_XML_REWRITE_BYTES) {
              chunks.push(chunk);
            }
          });
          upstreamRes.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            const rewritten = rawBody
              .replaceAll(`${this.upstreamHost}:${this.upstreamPort}`, `${this.bindHost}:${this.boundPort}`)
              .replaceAll(`127.0.0.1:${this.upstreamPort}`, `${this.bindHost}:${this.boundPort}`)
              .replaceAll(`localhost:${this.upstreamPort}`, `${this.bindHost}:${this.boundPort}`);
            const outBuf = Buffer.from(rewritten, "utf8");
            const outHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = String(outBuf.length);
            if (!res.headersSent) {
              res.writeHead(statusCode, outHeaders);
            }
            res.end(outBuf);
          });
          upstreamRes.on("error", () => {
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain" });
              res.end("Bad Gateway");
            } else {
              res.destroy();
            }
          });
          return;
        }

        if (needsInlineHeaderCheck && statusCode >= 200 && statusCode < 300 && classified.kind === "media") {
          const buffered: Buffer[] = [];
          let bufferedLen = 0;
          let inspected = false;

          const finishInspection = () => {
            if (inspected) return;
            inspected = true;
            const prefix = Buffer.concat(buffered, Math.min(bufferedLen, HEADER_BYTES));
            try {
              assertVideoHeader(prefix, classified.relPath);
              this.verifiedMediaPaths.add(classified.relPath);
            } catch (err) {
              diagnosticLog("app", `[DLNA] Blocked media header for ${classified.relPath}: ${(err as Error).message}`);
              upstreamRes.destroy();
              if (!res.headersSent) {
                res.writeHead(403, { "Content-Type": "text/plain" });
                res.end("Forbidden: invalid video container header");
              }
              return;
            }

            markStreamStart();
            if (!res.headersSent) {
              res.writeHead(statusCode, upstreamRes.headers);
            }
            for (const chunk of buffered) {
              res.write(chunk);
            }
            buffered.length = 0;
            upstreamRes.pipe(res);
          };

          upstreamRes.on("data", (chunk: Buffer) => {
            if (inspected) return;
            buffered.push(chunk);
            bufferedLen += chunk.length;
            if (bufferedLen >= HEADER_BYTES) {
              upstreamRes.pause();
              finishInspection();
              upstreamRes.resume();
            }
          });
          upstreamRes.on("end", () => {
            if (!inspected) {
              finishInspection();
              if (!res.writableEnded) res.end();
            }
            markStreamEnd();
          });
          upstreamRes.on("close", markStreamEnd);
          upstreamRes.on("error", () => {
            markStreamEnd();
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain" });
              res.end("Bad Gateway");
            } else {
              res.destroy();
            }
          });
          res.on("close", () => {
            upstreamRes.destroy();
            markStreamEnd();
          });
          return;
        }

        // Standard streaming pass-through
        markStreamStart();
        if (!res.headersSent) {
          res.writeHead(statusCode, upstreamRes.headers);
        }
        upstreamRes.pipe(res);
        upstreamRes.on("end", markStreamEnd);
        upstreamRes.on("close", markStreamEnd);
        upstreamRes.on("error", () => {
          markStreamEnd();
          res.destroy();
        });
        res.on("close", () => {
          upstreamRes.destroy();
          markStreamEnd();
        });
      },
    );

    upstreamReq.on("error", () => {
      markStreamEnd();
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
      } else {
        res.destroy();
      }
    });

    req.on("close", () => {
      if (!req.complete) {
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  }
}

interface SsdpOptions {
  lanIp: string;
  proxyPort: number;
  uuid: string;
  serverLabel: string;
}

const SSDP_SEARCH_TARGETS = [
  "upnp:rootdevice",
  "urn:schemas-upnp-org:device:MediaServer:1",
  "urn:schemas-upnp-org:service:ContentDirectory:1",
  "urn:schemas-upnp-org:service:ConnectionManager:1",
];

class DlnaSsdpResponder {
  private readonly opts: SsdpOptions;
  private socket: dgram.Socket | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(opts: SsdpOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.socket || this.stopped) return;
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = sock;

      sock.on("error", (err) => {
        diagnosticLog("app", `[DLNA][SSDP] UDP socket error (continuing without SSDP): ${err.message}`);
        this.closeSocket();
      });

      sock.on("message", (msg, rinfo) => {
        this.handleMessage(msg.toString("utf8"), rinfo);
      });

      sock.bind(SSDP_PORT, () => {
        if (this.stopped || !this.socket) return;
        try {
          sock.setMulticastInterface(this.opts.lanIp);
          sock.addMembership(SSDP_MULTICAST_ADDR, this.opts.lanIp);
          sock.setMulticastTTL(4);
        } catch (err) {
          diagnosticLog("app", `[DLNA][SSDP] Multicast setup warning: ${(err as Error).message}`);
        }
        this.sendNotify("ssdp:alive");
        this.announceTimer = setInterval(() => this.sendNotify("ssdp:alive"), 60_000);
        this.announceTimer.unref();
      });
    } catch (err) {
      diagnosticLog("app", `[DLNA][SSDP] Failed to start SSDP responder: ${(err as Error).message}`);
      this.closeSocket();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.socket) {
      try {
        this.sendNotify("ssdp:byebye");
      } catch {
        // Best-effort byebye
      }
      this.closeSocket();
    }
  }

  private closeSocket(): void {
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        // Ignore close error
      }
    }
  }

  private locationUrl(): string {
    return `http://${this.opts.lanIp}:${this.opts.proxyPort}/rootDesc.xml`;
  }

  private usnFor(target: string): string {
    if (target === `uuid:${this.opts.uuid}`) return target;
    return `uuid:${this.opts.uuid}::${target}`;
  }

  private sendNotify(nts: "ssdp:alive" | "ssdp:byebye"): void {
    if (!this.socket) return;
    const targets = [`uuid:${this.opts.uuid}`, ...SSDP_SEARCH_TARGETS];
    for (const nt of targets) {
      const lines = [
        "NOTIFY * HTTP/1.1",
        `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
        `NT: ${nt}`,
        `NTS: ${nts}`,
        `USN: ${this.usnFor(nt)}`,
        ...(nts === "ssdp:alive"
          ? [
              `LOCATION: ${this.locationUrl()}`,
              "CACHE-CONTROL: max-age=1800",
              `SERVER: ${this.opts.serverLabel}`,
            ]
          : []),
        "",
        "",
      ];
      const payload = Buffer.from(lines.join("\r\n"), "utf8");
      try {
        this.socket.send(payload, 0, payload.length, SSDP_PORT, SSDP_MULTICAST_ADDR);
      } catch {
        // Ignore transient UDP send errors
      }
    }
  }

  private handleMessage(raw: string, rinfo: dgram.RemoteInfo): void {
    if (!this.socket || !raw.startsWith("M-SEARCH ")) return;
    if (!normalizeClientIp(rinfo.address)) return;
    const stMatch = /^ST:\s*(.+)$/im.exec(raw);
    if (!stMatch) return;
    const st = stMatch[1].trim();
    const uuidTarget = `uuid:${this.opts.uuid}`;
    const matchedTargets =
      st === "ssdp:all"
        ? [uuidTarget, ...SSDP_SEARCH_TARGETS]
        : st === uuidTarget || SSDP_SEARCH_TARGETS.includes(st)
          ? [st]
          : [];

    for (const target of matchedTargets) {
      const lines = [
        "HTTP/1.1 200 OK",
        "CACHE-CONTROL: max-age=1800",
        `DATE: ${new Date().toUTCString()}`,
        "EXT:",
        `LOCATION: ${this.locationUrl()}`,
        `SERVER: ${this.opts.serverLabel}`,
        `ST: ${target}`,
        `USN: ${this.usnFor(target)}`,
        "",
        "",
      ];
      const payload = Buffer.from(lines.join("\r\n"), "utf8");
      try {
        this.socket.send(payload, 0, payload.length, rinfo.port, rinfo.address);
      } catch {
        // Ignore transient UDP send errors
      }
    }
  }
}
