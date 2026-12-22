// HTTP helpers for the Web Sharing server: host and client checks, ranges, cookies, static paths and responses.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WEB_SHARE_COOKIE } from "../shared/web-share-protocol";
import { normalizeClientIp, parseIpv4Octets } from "./lan-network";

const MAX_BODY_BYTES = 16 * 1024;

const TRUSTED_COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;

export const WEB_SHARE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  // The home page opens /player in a frame (see WEB_SHARE_PLAYER_CSP).
  "frame-src 'self'",
  "frame-ancestors 'none'",
  // No HTML or script sinks. The one policy loads the vendored hls.js (assets/hls-loader.js).
  "require-trusted-types-for 'script'",
  "trusted-types lumex-hls",
].join("; ");

/** Browser features no Lumex page uses. Fullscreen, autoplay, picture-in-picture and wake lock stay allowed. */
const WEB_SHARE_PERMISSIONS_POLICY = [
  "camera", "microphone", "geolocation", "payment", "usb", "serial", "hid", "bluetooth", "midi",
  "display-capture", "accelerometer", "gyroscope", "magnetometer", "publickey-credentials-get",
].map((feature) => `${feature}=()`).join(", ");

/** Tailscale's tailnet range (CGNAT 100.64.0.0/10). Web Sharing only; DLNA stays RFC 1918. */
export function isTailnetIpv4(raw: string | undefined): boolean {
  const octets = parseIpv4Octets(raw);
  return !!octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/**
 * Web Sharing client check: RFC 1918 IPv4, 127.0.0.1, or a Tailscale peer (so the phone can reach
 * the share off-site through the tailnet). Returns the normalized IPv4 or null.
 */
export function normalizeWebShareClientIp(raw: string | undefined): string | null {
  const lan = normalizeClientIp(raw);
  if (lan) return lan;
  if (typeof raw !== "string") return null;
  const ip = raw.trim().replace(/^::ffff:/i, "");
  return isTailnetIpv4(ip) ? ip : null;
}

/** Only RFC 1918 IPv4, 127.0.0.1 and Tailscale peers (incl. IPv4-mapped IPv6) may connect. */
export function isAllowedClient(remoteAddress: string | undefined): boolean {
  return normalizeWebShareClientIp(remoteAddress) !== null;
}

/** Validate and normalize an optional custom HTTPS domain (e.g. "lumex.lukasdahlgren.com"). */
export function normalizeCustomDomain(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!cleaned || cleaned.length > 253) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

/**
 * DNS-rebinding defence: the Host header must name this server by one of its bound IPs, localhost,
 * a single-label `*.local` mDNS name (with the actual port, implicit only for port 80), or the
 * configured custom HTTPS domain (implicit port, 443, or the actual port).
 */
export function isAllowedHost(
  hostHeader: string | undefined,
  bindAddress: string | readonly string[],
  port: number,
  customDomain?: string,
): boolean {
  if (typeof hostHeader !== "string" || !hostHeader || hostHeader.length > 255) return false;
  const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostHeader.trim().toLowerCase());
  if (!m) return false;
  const name = m[1];
  const explicitPort = m[2] !== undefined ? Number(m[2]) : undefined;
  const allowedDomain = normalizeCustomDomain(customDomain);
  if (allowedDomain && name === allowedDomain) {
    return explicitPort === undefined || explicitPort === 443 || explicitPort === port;
  }
  const hostPort = explicitPort ?? 80;
  if (hostPort !== port) return false;
  if (name === "localhost") return true;
  if (typeof bindAddress === "string" ? name === bindAddress : bindAddress.includes(name)) return true;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(name);
}

export type ByteRange =
  | { type: "full" }
  | { type: "partial"; start: number; end: number }
  | { type: "unsatisfiable" };

/**
 * Parse a single `bytes=` Range. Syntactically invalid, non-byte or multi-range headers are ignored
 * (full 200 response) as RFC 9110 allows; unsatisfiable ranges yield 416.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange {
  if (typeof header !== "string" || !header) return { type: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return { type: "full" };
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { type: "full" };
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0 || size <= 0) return { type: "unsatisfiable" };
    return { type: "partial", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= size) return { type: "unsatisfiable" };
  let end = size - 1;
  if (endStr) {
    const requested = Number(endStr);
    if (Number.isSafeInteger(requested)) {
      if (requested < start) return { type: "full" };
      end = Math.min(requested, size - 1);
    }
  }
  return { type: "partial", start, end };
}

/** Resolve a URL sub-path under root, rejecting traversal, dotfiles, encoded separators and NULs. */
export function resolveStaticPath(root: string, rawSubPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return null;
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) return null;
  }
  const full = path.resolve(root, ...segments);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return full;
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !out.has(k)) out.set(k, v);
  }
  return out;
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super(String(status));
  }
}

export function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader("Content-Security-Policy", WEB_SHARE_CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", WEB_SHARE_PERMISSIONS_POLICY);
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", data.length);
  res.end(data);
}

export function redirect(res: http.ServerResponse, location: string): void {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", 0);
  res.end();
}

export function writeEvent(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function endQuietly(res: http.ServerResponse): void {
  try {
    if (!res.writableEnded) res.end();
  } catch {
    res.destroy();
  }
}

export function buildCookie(credential: string, guest: boolean, secure = false): string {
  const parts = [`${WEB_SHARE_COOKIE}=${credential}`, "Path=/", "HttpOnly", "SameSite=Strict"];
  if (secure) parts.push("Secure");
  if (!guest) parts.push(`Max-Age=${TRUSTED_COOKIE_MAX_AGE_S}`);
  return parts.join("; ");
}

export function clearCookie(secure = false): string {
  return `${WEB_SHARE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}; Max-Age=0`;
}

export function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      reject(new HttpError(413, { error: "payload_too_large" }));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        done = true;
        req.resume();
        reject(new HttpError(413, { error: "payload_too_large" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, { error: "bad_request" }));
      }
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      reject(new HttpError(400, { error: "bad_request" }));
    });
  });
}

export function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
