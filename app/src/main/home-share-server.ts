/**
 * Browser streaming on the home network: the only Lumex server other devices at home can reach. A second one
 * listens on this computer's Tailscale address when the owner turns that on.
 *
 * It signs devices in (a code or a QR invite, see web-share-pairing.ts) and passes their requests on to the
 * viewer's private loopback channel (web-share-viewer-server.ts). The library and playback live there.
 * Plain HTTP: a home address cannot get a certificate that browsers trust. Tailscale encrypts its own traffic.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream";
import { WEB_SHARE_PERMISSIONS, WEB_SHARE_PROFILE_ID } from "../shared/web-share-browser";
import { WEB_SHARE_COOKIE, WEB_SHARE_CSRF_HEADER } from "../shared/web-share-protocol";
import { normalizeClientIp, subnetOf } from "./lan-network";
import {
  ASSET_CACHE_CONTROL, buildCookie, clearCookie, HttpError, parseCookies, readJsonBody, sendCacheable, sendJson, setSecurityHeaders,
} from "./web-share-http";
import type { AuthenticatedDevice, PairAttemptResult, WebSharePairing } from "./web-share-pairing";
import { checkViewerRequestShape, matchViewerRoute, type ViewerRoute } from "./web-share-viewer-policy";

const SESSION_MS = 24 * 60 * 60_000;
const UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;
const UPSTREAM_IDLE_TIMEOUT_MS = 120_000;
/** Original files, preloading by other apps and server-side downloads are for the Lumex desktop app. */
const APP_ONLY = new Set<ViewerRoute["kind"]>(["file", "media", "prefetch", "copyUrl"]);
const FORWARD_REQUEST_HEADERS = ["accept", "if-none-match"];
const FORWARD_RESPONSE_HEADERS = [
  "content-type", "content-length", "etag", "cache-control", "retry-after", "content-security-policy", "x-frame-options",
];
/** What the code page needs before anyone is signed in. */
const PUBLIC_FILES: Record<string, { file: string; type: string }> = {
  "/login": { file: "connect.html", type: "text/html; charset=utf-8" },
  "/assets/connect.js": { file: "assets/connect.js", type: "text/javascript" },
  "/assets/login.css": { file: "assets/login.css", type: "text/css" },
  "/assets/tokens.css": { file: "assets/tokens.css", type: "text/css" },
  "/assets/fonts/Inter.ttf": { file: "assets/fonts/Inter.ttf", type: "font/ttf" },
};

export interface HomeShareServerOptions {
  /** The address to listen on, never 0.0.0.0. */
  address: string;
  /** The address of a device that may connect, or null to drop the connection. */
  clientIp(raw: string | undefined): string | null;
  /** Added to the names of devices that connect here, such as " · Tailscale". */
  deviceSuffix?: string;
  /** Tried in order until one is free. */
  ports: readonly number[];
  pagesDir: string;
  pairing: WebSharePairing;
  viewer: { port: number; key: string; revokeSessions(ids: string[]): void };
  onPaired?(): void;
  /** Tests only: the address a request claims to come from. */
  clientAddress?(req: http.IncomingMessage): string | undefined;
}

export interface HomeShareServer {
  port: number;
  /** The `.local` name browsers may use besides the IP address. */
  setHostName(name: string | null): void;
  /** The device behind a viewer session, for showing who is watching. */
  deviceForSession(sessionId: string): string | undefined;
  close(): void;
}

/** "iPhone (Safari)". `touch` tells an iPad from a Mac: both claim to be a Mac. */
export function deviceNameFromUserAgent(userAgent: string | undefined, touch = false): string {
  const ua = userAgent || "";
  const device = /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) || (touch && /Macintosh/.test(ua)) ? "iPad"
    : /SMART-TV|SmartTV|Tizen|Web0S|webOS|BRAVIA|GoogleTV|Android TV/i.test(ua) ? "TV"
    : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet")
    : /Windows/.test(ua) ? "Windows PC"
    : /Macintosh/.test(ua) ? "Mac"
    : /CrOS/.test(ua) ? "Chromebook"
    : /Linux/.test(ua) ? "Linux computer"
    : "Device";
  const browser = /Edg(?:e|A|iOS)?\//.test(ua) ? "Edge"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /OPR\/|OPT\//.test(ua) ? "Opera"
    : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : "";
  return browser ? `${device} (${browser})` : device;
}

/** Only devices on the same home network as `address`. */
export function homeNetworkClientIp(address: string, netmask: string): HomeShareServerOptions["clientIp"] {
  const subnet = subnetOf(address, netmask);
  return (raw) => {
    const ip = normalizeClientIp(raw);
    return ip && subnet && subnetOf(ip, netmask) === subnet ? ip : null;
  };
}

const PAIR_STATUS: Record<Extract<PairAttemptResult, { ok: false }>["error"], number> = {
  invalid_code: 401, expired: 401, rate_limited: 429, bad_request: 400,
};

export async function startHomeShareServer(opts: HomeShareServerOptions): Promise<HomeShareServer> {
  const { pairing, viewer } = opts;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 128 });
  /** One viewer session per device, for as long as this server runs. */
  const sessions = new Map<string, string>();
  const open = new Map<string, Set<() => void>>();
  let hostName: string | null = null;
  let port = 0;

  const sessionFor = (deviceId: string): string => {
    let id = sessions.get(deviceId);
    if (!id) sessions.set(deviceId, id = crypto.randomBytes(16).toString("hex"));
    return id;
  };

  const stopRevoked = pairing.onRevoke((deviceId) => {
    const sessionId = sessions.get(deviceId);
    sessions.delete(deviceId);
    if (sessionId) viewer.revokeSessions([sessionId]);
    for (const abort of [...(open.get(deviceId) ?? [])]) abort();
  });

  function signedHeaders(method: string, target: string, body: Buffer | null, sessionId: string): Record<string, string> {
    const time = String(Date.now());
    const expires = String(Date.now() + SESSION_MS);
    const parts = ["lumex-gateway-v1", method, target, sessionId, WEB_SHARE_PROFILE_ID, "viewer", expires, time];
    const headers: Record<string, string> = {
      host: `127.0.0.1:${viewer.port}`,
      "x-lumex-gateway-session": sessionId,
      "x-lumex-gateway-profile": WEB_SHARE_PROFILE_ID,
      "x-lumex-gateway-role": "viewer",
      "x-lumex-gateway-expires": expires,
      "x-lumex-gateway-time": time,
    };
    if (body) {
      const nonce = crypto.randomBytes(16).toString("hex");
      parts.push(nonce, crypto.createHash("sha256").update(body).digest("hex"));
      headers["x-lumex-gateway-nonce"] = nonce;
      headers["content-type"] = "application/json";
      headers["content-length"] = String(body.length);
    }
    headers["x-lumex-gateway-proof"] = crypto.createHmac("sha256", viewer.key).update(parts.join("\n")).digest("base64url");
    return headers;
  }

  function forward(req: http.IncomingMessage, res: http.ServerResponse, device: AuthenticatedDevice, body: Buffer | null): void {
    const method = req.method!;
    const target = req.url!;
    const headers = signedHeaders(method, target, body, sessionFor(device.deviceId));
    for (const name of FORWARD_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string" && value.length <= 512) headers[name] = value;
    }
    const upstream = http.request({ host: "127.0.0.1", port: viewer.port, method, path: target, headers, agent });
    const aborts = open.get(device.deviceId) ?? new Set();
    open.set(device.deviceId, aborts);
    const abort = () => {
      upstream.destroy();
      res.destroy();
    };
    aborts.add(abort);
    res.on("close", () => {
      aborts.delete(abort);
      if (!aborts.size && open.get(device.deviceId) === aborts) open.delete(device.deviceId);
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.setTimeout(UPSTREAM_HEADERS_TIMEOUT_MS, () => upstream.destroy(new Error("The viewer did not answer")));
    upstream.on("error", () => {
      if (res.headersSent || res.destroyed) return void res.destroy();
      sendJson(res, 503, { ok: false, error: "unavailable" });
    });
    upstream.on("response", (reply) => {
      upstream.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => upstream.destroy(new Error("The viewer stopped sending")));
      for (const name of FORWARD_RESPONSE_HEADERS) {
        const value = reply.headers[name];
        if (typeof value === "string") res.setHeader(name, value);
      }
      // A reply that renews the cookie must not be replayed from a cache.
      if (res.hasHeader("set-cookie")) res.setHeader("Cache-Control", "no-store");
      res.writeHead(reply.statusCode || 502);
      pipeline(reply, res, () => {});
    });
    upstream.end(body ?? undefined);
  }

  async function pair(req: http.IncomingMessage, res: http.ServerResponse, ip: string, cookie: string | undefined): Promise<void> {
    const body = await readJsonBody(req) as { code?: unknown; invite?: unknown; touch?: unknown } | null;
    if (!body || typeof body !== "object") return sendJson(res, 400, { ok: false, error: "bad_request" });
    const deviceName = deviceNameFromUserAgent(req.headers["user-agent"], body.touch === true) + (opts.deviceSuffix ?? "");
    const result = body.invite !== undefined
      ? pairing.redeemInvite({ invite: body.invite, deviceName }, ip, cookie)
      : pairing.pair({ code: body.code, role: "player", deviceName }, ip, cookie);
    if (!result.ok) return sendJson(res, PAIR_STATUS[result.error], { ok: false, error: result.error });
    res.setHeader("Set-Cookie", buildCookie(result.credential, false));
    sendJson(res, 200, { ok: true });
    opts.onPaired?.();
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    setSecurityHeaders(res);
    const fail = (status: number, error: string) => sendJson(res, status, { ok: false, error });
    const ip = opts.clientIp(opts.clientAddress ? opts.clientAddress(req) : req.socket.remoteAddress);
    if (!ip) return void req.socket.destroy();
    // DNS rebinding: a web page elsewhere can point its own name at this computer, but not change the Host header.
    const host = String(req.headers.host || "").toLowerCase();
    if (host !== `${opts.address}:${port}` && !(hostName && host === `${hostName}:${port}`)) return fail(403, "forbidden");

    const method = req.method || "";
    const url = req.url || "";
    const sameOrigin = req.headers.origin === `http://${host}`;
    const cookie = parseCookies(req.headers.cookie).get(WEB_SHARE_COOKIE);
    const device = pairing.authenticate(cookie, ip, (credential) => res.setHeader("Set-Cookie", buildCookie(credential, false)));

    if (url === "/login" && method === "POST") {
      if (!sameOrigin) return fail(403, "forbidden");
      if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return fail(400, "bad_request");
      return pair(req, res, ip, cookie);
    }
    if (url === "/login" && method === "GET" && device) {
      // The empty fragment drops an unused QR invite from the address.
      return void res.writeHead(303, { Location: "/#", "Cache-Control": "no-store" }).end();
    }
    const publicFile = method === "GET" && Object.hasOwn(PUBLIC_FILES, url) ? PUBLIC_FILES[url] : null;
    if (publicFile) {
      return sendCacheable(req, res, publicFile.type, await fs.readFile(path.join(opts.pagesDir, publicFile.file)), ASSET_CACHE_CONTROL);
    }

    const csrfOk = sameOrigin && pairing.verifyCsrf(cookie, String(req.headers[WEB_SHARE_CSRF_HEADER] || ""));
    if (url === "/logout" && method === "POST") {
      if (device && !csrfOk) return fail(403, "forbidden");
      if (device) pairing.revoke(device.deviceId);
      res.setHeader("Set-Cookie", clearCookie());
      return sendJson(res, 200, { ok: true });
    }

    const match = matchViewerRoute(method, url);
    if (!match.ok) return fail(match.status, match.error);
    const { route } = match;
    if (APP_ONLY.has(route.kind)) return fail(403, "forbidden");
    if (!device) {
      if (route.kind !== "page") return fail(401, "unauthenticated");
      return void res.writeHead(303, { Location: "/login", "Cache-Control": "no-store" }).end();
    }
    // Some phones ask for byte ranges of whole playlists and segments. A full reply is a valid answer.
    delete req.headers.range;
    const shape = checkViewerRequestShape(route, req.headers);
    if (!shape.ok) return fail(shape.status, "bad_request");
    if (route.kind === "session") {
      return sendJson(res, 200, {
        role: "viewer",
        permissions: WEB_SHARE_PERMISSIONS.viewer,
        csrfToken: pairing.csrfTokenFor(cookie),
        expiresAtMs: Date.now() + SESSION_MS,
        supportsVideoReason: true,
        supportsPreload: true,
      });
    }
    let body: Buffer | null = null;
    if (route.body === "json") {
      if (!csrfOk) return fail(403, "forbidden");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer); // Content-Length is required and small.
      body = Buffer.concat(chunks);
      if (!pairing.getDevice(device.deviceId)) return fail(401, "unauthenticated"); // Removed meanwhile.
    }
    forward(req, res, device, body);
  }

  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 30_000, headersTimeout: 10_000, keepAliveTimeout: 5_000 }, (req, res) => {
    void handle(req, res).catch((err) => {
      if (res.destroyed) return;
      if (res.headersSent) return void res.destroy();
      if (err instanceof HttpError) return sendJson(res, err.status, { ok: false, ...(err.body as object) });
      sendJson(res, 503, { ok: false, error: "unavailable" });
    });
  });
  server.maxConnections = 256;
  server.maxHeadersCount = 64;

  const listen = (candidate: number) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(candidate, opts.address, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    for (const [i, candidate] of opts.ports.entries()) {
      try {
        await listen(candidate);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || i === opts.ports.length - 1) throw err;
      }
    }
  } catch (err) {
    stopRevoked();
    agent.destroy();
    throw err;
  }
  server.on("error", () => {});
  port = (server.address() as AddressInfo).port;

  return {
    port,
    setHostName(name) { hostName = name?.toLowerCase() ?? null; },
    deviceForSession(sessionId) {
      for (const [deviceId, id] of sessions) if (id === sessionId) return deviceId;
      return undefined;
    },
    close() {
      stopRevoked();
      server.close();
      server.closeAllConnections();
      if (sessions.size) viewer.revokeSessions([...sessions.values()]); // The viewer may stay open for the other address.
      agent.destroy();
    },
  };
}
