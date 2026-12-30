// Public login gateway: Caddy → 127.0.0.1:47101 → authenticated proxy → host on 127.0.0.1:47102.
// Order per request: edge proof → host → credential headers → route allowlist → cookies → session → handler.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { pipeline } from "node:stream";
import { AccessPolicy } from "./access.mjs";
import { ConfigError } from "./config.mjs";
import { LOGIN_CSP, loadLoginBundle } from "./login-page.mjs";
import { PasswordStore } from "./password.mjs";
import { REVOKE_PATH, signContext, signRevoke } from "./proof.mjs";
import { classify } from "./routes.mjs";
import { RememberedDevices, SessionStore, VIEWER_PERMISSIONS, decodeDeviceName } from "./sessions.mjs";
import { LoginThrottle } from "./throttle.mjs";
import { PreloginChallenges, safeEqual } from "./tokens.mjs";

export const COOKIES = Object.freeze({
  session: "__Host-lumex_session",
  remember: "__Host-lumex_remember",
  prelogin: "__Host-lumex_prelogin",
  legacy: "lumex_device", // paired-device cookie of the legacy listener; never honored or forwarded here
});
export const EDGE_KEY_HEADER = "x-lumex-edge-key";
export const CSRF_HEADER = "x-lumex-csrf";
// Sent by a Lumex desktop app on POST /login: "desktop", and its percent-encoded computer name.
export const CLIENT_HEADER = "x-lumex-client";
export const DEVICE_NAME_HEADER = "x-lumex-device-name";

// Headers that must appear at most once. Duplicates make the request ambiguous between Caddy, gateway and host.
const SINGLE_HEADERS = new Set([
  "host", EDGE_KEY_HEADER, "x-forwarded-for", "origin", "content-type", "content-length", "transfer-encoding",
  CSRF_HEADER, "range", "if-range", "sec-fetch-site",
]);
const FORWARD_REQUEST_HEADERS = ["range", "if-range", "accept", "if-none-match", "if-modified-since"];
const FORWARD_RESPONSE_HEADERS = [
  "content-type", "content-length", "content-disposition", "content-range", "accept-ranges", "etag", "last-modified",
  "content-security-policy", "permissions-policy", "x-frame-options", "retry-after", "x-lumex-start-sec",
];
const RANGE_RE = /^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/;
const LOCATION_RE = /^\/(?!\/)[A-Za-z0-9._~\/?=&-]{0,512}$/;
const COOKIE_VALUE_RE = /^[A-Za-z0-9._-]{1,256}$/;
const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TRACK_ID_RE = /^[A-Za-z0-9_-]{1,32}$/; // track ids in app/src/main/web-share-viewer-policy.ts
const COPY_URL_MAX_BODY_BYTES = 16 * 1024;
const COPY_URL_KEYS = new Set(["url", "filename", "dest", "cookie", "deepClean", "copies", "folderId"]);
const COPY_KINDS = new Set(["1080p", "4k"]);

function cookie(name, value, maxAgeSec) {
  const parts = [`${name}=${value}`, "Path=/", "Secure", "HttpOnly", "SameSite=Strict"];
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  return parts.join("; ");
}

function clearCookie(name) {
  return cookie(name, "", 0);
}

function baseHeaders(res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

function sendJson(res, status, body, extra = {}) {
  if (res.headersSent) return void res.destroy();
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    ...extra,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  });
  res.end(data);
}

function sendBody(res, status, type, body, extra = {}) {
  const data = Buffer.from(body);
  res.writeHead(status, { ...extra, "Content-Type": type, "Content-Length": data.length });
  res.end(data);
}

function rejectEdge(res, status) {
  res.shouldKeepAlive = false;
  sendBody(res, status, "text/plain; charset=utf-8", status === 421 ? "misdirected" : "forbidden");
}

/** Parse Cookie headers. Returns null when one of our cookies is duplicated or malformed. */
export function parseCookies(header) {
  const out = new Map();
  if (header === undefined) return out;
  const ours = new Set(Object.values(COOKIES));
  for (const part of String(header).split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!ours.has(name)) continue;
    if (out.has(name) || (name !== COOKIES.legacy && !COOKIE_VALUE_RE.test(value))) return null;
    out.set(name, value);
  }
  return out;
}

function hasBody(req) {
  return req.headers["transfer-encoding"] !== undefined || (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0");
}

function isJsonType(req) {
  return /^application\/json(?:;\s*charset=utf-8)?$/i.test(String(req.headers["content-type"] || ""));
}

/** Read a bounded body. Resolves to a Buffer or null when it is too large or the stream fails. */
function readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const declared = req.headers["content-length"];
    if (declared !== undefined && !(/^\d{1,9}$/.test(declared) && Number(declared) <= maxBytes)) {
      req.resume();
      return resolve(null);
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks)));
    req.on("error", () => finish(null));
    req.on("aborted", () => finish(null));
  });
}

function parseExactJson(buf, keys) {
  if (!buf) return null;
  let value;
  try {
    value = JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) return null;
  return value;
}

function parseCopyUrlJson(buf) {
  if (!buf) return null;
  let value;
  try {
    value = JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  for (const key of Object.keys(value)) {
    if (!COPY_URL_KEYS.has(key)) return null;
  }
  if (typeof value.url !== "string") return null;
  const url = value.url.trim();
  if (!/^https?:\/\//i.test(url) || url.length > 8192 || /[\0\r\n]/.test(url)) return null;
  const out = { url };
  if (value.filename !== undefined) {
    if (typeof value.filename !== "string" || value.filename.length > 512 || /[\0/\\]/.test(value.filename)) return null;
    const filename = value.filename.trim();
    if (filename === "." || filename === "..") return null;
    if (filename) out.filename = filename;
  }
  if (value.dest !== undefined) {
    if (typeof value.dest !== "string" || value.dest.length > 512 || value.dest.includes("\0")) return null;
    const dest = value.dest.trim();
    if (dest) out.dest = dest;
  }
  if (value.cookie !== undefined) {
    if (typeof value.cookie !== "string" || value.cookie.length > 4096 || /[\0\r\n]/.test(value.cookie)) return null;
    const cookieVal = value.cookie.trim();
    if (cookieVal) out.cookie = cookieVal;
  }
  if (value.deepClean !== undefined) {
    if (typeof value.deepClean !== "boolean") return null;
    out.deepClean = value.deepClean;
  }
  if (value.copies !== undefined) {
    if (!Array.isArray(value.copies) || value.copies.length > COPY_KINDS.size) return null;
    const seen = new Set();
    for (const kind of value.copies) {
      if (typeof kind !== "string" || !COPY_KINDS.has(kind) || seen.has(kind)) return null;
      seen.add(kind);
    }
    if (seen.size) out.copies = [...seen];
  }
  if (value.folderId !== undefined) {
    if (typeof value.folderId !== "string" || value.folderId.length > 128 || value.folderId.includes("\0")) return null;
    const folderId = value.folderId.trim();
    if (folderId) out.folderId = folderId;
  }
  return out;
}

/** Batches session-end notices into one signed POST to the host. Best effort: the host must also expire leases. */
export function createHttpNotifier({ backend, serviceKey, now, timeoutMs, log, agent }) {
  let pending = null;
  let all = false;
  const send = (payload) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: backend.host,
      port: backend.port,
      method: "POST",
      path: REVOKE_PATH,
      agent,
      headers: {
        host: `${backend.host}:${backend.port}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...signRevoke(serviceKey, body, now()),
      },
      timeout: timeoutMs,
    });
    req.on("response", (r) => {
      r.resume();
      if (r.statusCode !== 204 && r.statusCode !== 200) log({ event: "revoke_notice_failed", status: r.statusCode });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => log({ event: "revoke_notice_failed" }));
    req.end(body);
  };
  const flush = () => {
    const payload = all ? { all: true } : { sessionIds: [...pending] };
    pending = null;
    all = false;
    send(payload);
  };
  return {
    revoke(sessionId) {
      if (!pending) {
        pending = new Set();
        queueMicrotask(flush);
      }
      pending.add(sessionId);
    },
    revokeAll() {
      if (!pending) {
        pending = new Set();
        queueMicrotask(flush);
      }
      all = true;
    },
  };
}

/**
 * Build the gateway. Options:
 *   config      from buildConfig/loadConfig
 *   now         clock (ms); injected in tests
 *   logger      fn(event object); never receives secrets, cookies, URLs or titles
 *   verifyPassword  optional override (tests); defaults to the Argon2id password store
 *   notifier    optional { revoke(sessionId), revokeAll() }
 */
export function createGateway({ config, now = () => Date.now(), logger = () => {}, verifyPassword, notifier } = {}) {
  const L = config.limits;
  const log = (e) => { try { logger({ ...e }); } catch { /* logging never breaks requests */ } };
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const passwords = new PasswordStore({ stateDir: config.stateDir, params: config.argon2, now });
  passwords.load();
  let passwordStamp = statStamp(passwords.file);
  const access = new AccessPolicy({ stateDir: config.stateDir });
  const devices = new RememberedDevices({
    stateDir: config.stateDir, now, rememberMs: L.rememberDeviceMs, graceMs: L.rememberGraceMs,
    maxDevices: L.maxRememberedDevices, getEpoch: () => passwords.epoch,
  });
  devices.load();
  const notify = notifier || createHttpNotifier({
    backend: config.backend, serviceKey: config.serviceKey, now, timeoutMs: L.notifyTimeoutMs, log, agent,
  });
  const open = new Map(); // sessionId -> Set<abort fn>
  const sessions = new SessionStore({
    now, idleMs: L.idleTimeoutMs, absoluteMs: L.absoluteTimeoutMs, maxSessions: L.maxSessions,
    onEnd(s, reason) {
      const aborts = open.get(s.sessionId);
      open.delete(s.sessionId);
      if (aborts) for (const abort of aborts) abort();
      notify.revoke(s.sessionId);
      log({ event: "session_end", reason });
    },
  });
  const throttle = new LoginThrottle({
    perSource: L.loginAttemptsPerSourcePerMinute, global: L.loginAttemptsGlobalPerMinute, windowMs: L.loginWindowMs,
    maxConcurrent: L.maxConcurrentPasswordChecks, maxSources: L.maxTrackedSources, now,
  });
  const prelogin = new PreloginChallenges({ ttlMs: L.preloginTtlMs, now });
  const verify = verifyPassword || ((pw) => passwords.verify(pw));
  let login;
  try {
    login = loadLoginBundle(config.loginDir);
  } catch (err) {
    throw new ConfigError(`login assets unusable: ${err && err.code ? err.code : err.message}`);
  }
  let passwordChangeBusy = false;

  function statStamp(file) {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return "missing";
    }
  }

  /** Pick up a password changed by the CLI while running. A new epoch ends every session and device. */
  function reloadPasswordIfChanged() {
    const stamp = statStamp(passwords.file);
    if (stamp === passwordStamp) return;
    passwordStamp = stamp;
    const before = passwords.epoch;
    passwords.load();
    if (passwords.epoch !== before) {
      sessions.revokeAll("password_reset");
      devices.load();
      log({ event: "password_reloaded" });
    }
  }

  function sweep() {
    reloadPasswordIfChanged();
    sessions.sweep();
  }

  // ----- edge -----

  function checkEdge(req) {
    const peer = req.socket.remoteAddress;
    if (peer !== "127.0.0.1" && peer !== "::ffff:127.0.0.1") return { ok: false, status: 403, why: "peer" };
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (SINGLE_HEADERS.has(name)) {
        if (seen.has(name)) return { ok: false, status: 400, why: "duplicate_header" };
        seen.add(name);
      }
      if (name.startsWith("x-lumex-gateway-")) return { ok: false, status: 403, why: "spoofed_context" };
    }
    const key = req.headers[EDGE_KEY_HEADER];
    if (typeof key !== "string" || !safeEqual(key, config.edgeKey)) return { ok: false, status: 403, why: "edge_key" };
    const xff = req.headers["x-forwarded-for"];
    const ip = typeof xff === "string" ? xff.trim() : "";
    if (!ip || ip.includes(",") || net.isIP(ip) === 0) return { ok: false, status: 403, why: "forwarded_for" };
    // An explicit default port names the same origin; any other port does not.
    const host = String(req.headers.host || "").toLowerCase().replace(/:443$/, "");
    if (!config.hosts.includes(host)) return { ok: false, status: 421, why: "host" };
    return { ok: true, ip, host, origin: `https://${host}` };
  }

  function sameOrigin(req, origin) {
    if (req.headers.origin !== origin) return false;
    const site = req.headers["sec-fetch-site"];
    return site === undefined || site === "same-origin";
  }

  // ----- sessions -----

  function browserSession(s) {
    return { role: s.role, permissions: [...VIEWER_PERMISSIONS], csrfToken: s.csrfToken, expiresAtMs: sessions.expiresAt(s), supportsVideoReason: true };
  }

  function setSessionCookie(res, token) {
    res.appendHeader("Set-Cookie", cookie(COOKIES.session, token));
  }

  function setRememberCookie(res, device) {
    const maxAgeMs = device.expiresAtMs === null ? L.appCookieMaxAgeMs : device.expiresAtMs - now();
    res.appendHeader("Set-Cookie", cookie(COOKIES.remember, device.cookie, maxAgeMs / 1000));
  }

  /**
   * Before restoring an app device, end its sessions that nothing uses any more. Ones with an open request or any
   * request inside the grace window stay: they may belong to a parallel restore or to a movie that is playing.
   * Returns false when the device is at its session cap and every session is serving a request.
   */
  function makeRoomForAppSession(deviceId) {
    const openCount = (s) => open.get(s.sessionId)?.size ?? 0;
    const lastUse = (s) => Math.max(s.lastSeenAtMs, s.lastActiveAtMs);
    const idle = sessions.liveForDevice(deviceId).filter((s) => !openCount(s)).sort((a, b) => lastUse(a) - lastUse(b));
    for (const s of idle) {
      const full = sessions.liveForDevice(deviceId).length >= L.maxSessionsPerAppDevice;
      if (full || now() - lastUse(s) > L.rememberGraceMs) sessions.end(s, "replaced");
    }
    return sessions.liveForDevice(deviceId).length < L.maxSessionsPerAppDevice;
  }

  /** Resolve the session cookie, or restore one from a remembered device (rotating a browser's credential). */
  function authenticate(cookies, res) {
    const token = cookies.get(COOKIES.session);
    const s = token !== undefined ? sessions.lookup(token) : null;
    if (s) {
      if (s.deviceId) devices.touch(s.deviceId);
      return s;
    }
    // Clear a dead session cookie only when the request stays signed out. On an authenticated response the clear
    // could arrive after a parallel response's new cookie and wipe it.
    const signedOut = () => {
      if (token !== undefined) res.appendHeader("Set-Cookie", clearCookie(COOKIES.session));
      return null;
    };
    const remembered = cookies.get(COOKIES.remember);
    if (remembered === undefined) return signedOut();
    const r = devices.redeem(remembered);
    if (!r.ok) {
      res.appendHeader("Set-Cookie", clearCookie(COOKIES.remember));
      if (r.reusedDeviceId) {
        sessions.revokeDevice(r.reusedDeviceId, "remember_reuse");
        log({ event: "remember_reuse_revoked" });
      }
      return signedOut();
    }
    if (r.cookie === null) {
      // Previous secret inside the grace window: a parallel request racing the rotation. Serve it from the session
      // that rotation just created rather than minting another; the browser keeps the cookies from that response.
      // Never mint a session from a rotated-out secret: after a restart or once the sibling ends, fail closed.
      // Keep the cookie: the parallel response that rotated it may still be setting the new secret.
      return sessions.latestForDevice(r.deviceId) || signedOut();
    }
    if (r.expiresAtMs === null) {
      // At the cap with every session busy: serve this request from the newest one rather than cutting a stream.
      if (!makeRoomForAppSession(r.deviceId)) return sessions.latestForDevice(r.deviceId);
    } else {
      // One live session per remembered browser: it lost its session cookie (closed, or the
      // cookie was cleared), so its earlier session is unreachable and would linger until idle expiry.
      sessions.revokeDevice(r.deviceId, "replaced");
    }
    const created = sessions.create({ deviceId: r.deviceId });
    if (!created) {
      log({ event: "session_limit" });
      return signedOut();
    }
    setSessionCookie(res, created.token);
    setRememberCookie(res, r);
    log({ event: "session_restored" });
    return created.session;
  }

  // ----- handlers -----

  async function handleLogin(req, res, ctx, cookies) {
    if (!sameOrigin(req, ctx.origin)) return sendJson(res, 403, { ok: false, error: "forbidden" });
    if (!isJsonType(req)) return sendJson(res, 400, { ok: false, error: "bad_request" });
    if (!prelogin.verify(cookies.get(COOKIES.prelogin), req.headers[CSRF_HEADER])) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }
    const body = parseExactJson(await readBody(req, L.maxLoginBodyBytes), ["password", "rememberDevice"]);
    if (!body || typeof body.password !== "string" || typeof body.rememberDevice !== "boolean"
      || body.password.length === 0 || [...body.password].length > L.maxPasswordChars) {
      return sendJson(res, 400, { ok: false, error: "bad_request" });
    }
    reloadPasswordIfChanged();
    if (!passwords.isConfigured()) return sendJson(res, 503, { ok: false, error: "unavailable" });
    const slot = throttle.tryAcquire(ctx.ip);
    if (!slot.ok) {
      log({ event: "login_throttled" });
      return sendJson(res, 429, { ok: false, error: "rate_limited", retryAfterSec: slot.retryAfterSec },
        { "Retry-After": String(slot.retryAfterSec) });
    }
    // A reset while Argon2 runs must not let the old password mint a session under the new epoch.
    const epoch = passwords.epoch;
    let good = false;
    try {
      good = await verify(body.password);
    } catch {
      log({ event: "login_error" });
      return sendJson(res, 503, { ok: false, error: "unavailable" });
    } finally {
      slot.release();
    }
    if (good) {
      reloadPasswordIfChanged();
      good = passwords.isConfigured() && passwords.epoch === epoch;
    }
    if (!good) {
      log({ event: "login_failed" });
      return sendJson(res, 401, { ok: false, error: "invalid_credentials" });
    }
    // Never keep a pre-existing session or remembered credential across a login (fixation).
    const old = sessions.lookup(cookies.get(COOKIES.session));
    if (old) sessions.end(old, "replaced");
    const oldDevice = devices.identify(cookies.get(COOKIES.remember));
    if (oldDevice) {
      devices.revoke(oldDevice);
      sessions.revokeDevice(oldDevice, "replaced");
    }
    let device = null;
    if (body.rememberDevice) {
      const app = req.headers[CLIENT_HEADER] === "desktop";
      device = devices.create({
        kind: app ? "app" : "browser",
        name: app ? decodeDeviceName(req.headers[DEVICE_NAME_HEADER]) : "",
        inUse: (id) => sessions.latestForDevice(id) !== null,
      });
    }
    const created = sessions.create({ deviceId: device ? device.deviceId : null });
    if (!created) {
      if (device) devices.revoke(device.deviceId);
      log({ event: "session_limit" });
      return sendJson(res, 503, { ok: false, error: "unavailable" });
    }
    setSessionCookie(res, created.token);
    if (device) setRememberCookie(res, device);
    else res.appendHeader("Set-Cookie", clearCookie(COOKIES.remember));
    res.appendHeader("Set-Cookie", clearCookie(COOKIES.prelogin));
    log({ event: "login_ok", remembered: Boolean(device) });
    return sendJson(res, 200, { ok: true, session: browserSession(created.session) });
  }

  function handleLogout(req, res, ctx, cookies) {
    if (!sameOrigin(req, ctx.origin) || hasBody(req)) return sendJson(res, 403, { ok: false, error: "forbidden" });
    const s = sessions.lookup(cookies.get(COOKIES.session));
    if (s && !safeEqual(String(req.headers[CSRF_HEADER] || ""), s.csrfToken)) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }
    if (s) {
      sessions.end(s, "logout");
      if (s.deviceId) {
        devices.revoke(s.deviceId);
        sessions.revokeDevice(s.deviceId, "logout");
      }
    }
    const deviceId = devices.identify(cookies.get(COOKIES.remember));
    if (deviceId) {
      devices.revoke(deviceId);
      sessions.revokeDevice(deviceId, "logout");
    }
    res.appendHeader("Set-Cookie", clearCookie(COOKIES.session));
    res.appendHeader("Set-Cookie", clearCookie(COOKIES.remember));
    return sendJson(res, 200, { ok: true });
  }

  function viewerIsListening() {
    return new Promise((resolve) => {
      const socket = net.createConnection(config.backend);
      const finish = (available) => {
        socket.destroy();
        resolve(available);
      };
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.setTimeout(1000, () => finish(false));
    });
  }

  function serveLoginPage(res) {
    const challenge = prelogin.issue();
    res.appendHeader("Set-Cookie", cookie(COOKIES.prelogin, challenge.cookieValue, L.preloginTtlMs / 1000));
    sendBody(res, 200, "text/html; charset=utf-8", login.html(challenge.token), { "Content-Security-Policy": LOGIN_CSP });
  }

  function proxy(req, res, c, s, body) {
    const head = req.method === "HEAD";
    const range = req.headers.range;
    if (range !== undefined && (c.route.kind !== "media" || !RANGE_RE.test(range))) {
      return sendJson(res, 400, { ok: false, error: "bad_request" });
    }
    const headers = {
      host: `${config.backend.host}:${config.backend.port}`,
      ...signContext(config.serviceKey, { method: req.method, target: c.target, body, session: s, expiresAtMs: sessions.expiresAt(s) }, now()),
    };
    for (const name of FORWARD_REQUEST_HEADERS) {
      const v = req.headers[name];
      if (typeof v === "string" && v.length <= 512) headers[name] = v;
    }
    // HLS uses complete, independently addressed resources. A full 200 is valid for
    // native players asking for a range. Only original media supports partial responses.
    if (c.target.startsWith("/s/") && !/^\/s\/[^/]+\/(?:file|media)\//.test(c.target)) {
      delete headers.range;
      delete headers["if-range"];
    }
    if (body) {
      headers["content-type"] = "application/json";
      headers["content-length"] = body.length;
    }
    let settled = false;
    const up = http.request({ host: config.backend.host, port: config.backend.port, method: req.method, path: c.target, headers, agent });
    const aborts = open.get(s.sessionId) || new Set();
    open.set(s.sessionId, aborts);
    const abort = () => {
      up.destroy();
      res.destroy();
    };
    aborts.add(abort);
    const cleanup = () => {
      aborts.delete(abort);
      if (!aborts.size && open.get(s.sessionId) === aborts) open.delete(s.sessionId);
    };
    res.on("close", () => {
      cleanup();
      if (!res.writableFinished) up.destroy();
    });
    up.setTimeout(L.upstreamHeadersTimeoutMs, () => up.destroy(new Error("upstream timeout")));
    up.on("error", () => {
      if (settled || res.destroyed) return void res.destroy();
      settled = true;
      log({ event: "upstream_unavailable" });
      sendJson(res, 503, { ok: false, error: "unavailable" });
    });
    up.on("response", (ur) => {
      settled = true;
      if (s.ended) {
        ur.destroy();
        return void res.destroy();
      }
      up.setTimeout(L.upstreamIdleTimeoutMs, () => up.destroy(new Error("upstream idle")));
      const out = {};
      for (const name of FORWARD_RESPONSE_HEADERS) {
        const v = ur.headers[name];
        if (typeof v === "string") out[name] = v;
      }
      const loc = ur.headers.location;
      if (typeof loc === "string" && LOCATION_RE.test(loc)) out.location = loc;
      if (!out["content-security-policy"] && !/^text\/html\b/i.test(out["content-type"] || "")) {
        out["content-security-policy"] = "default-src 'none'; frame-ancestors 'none'";
      }
      // A reply that renews a cookie is never kept: replaying a rotated remember cookie would revoke the device.
      if (c.route.cache && (ur.statusCode === 200 || ur.statusCode === 304) && !res.hasHeader("set-cookie")) {
        out["cache-control"] = c.route.cache;
      }
      res.writeHead(ur.statusCode || 502, out);
      if (head) {
        ur.resume();
        return void res.end();
      }
      if (c.route.kind === "media") {
        let last = now();
        ur.on("data", () => {
          const t = now();
          if (t - last >= L.mediaActivityIntervalMs) {
            last = t;
            sessions.touch(s);
          }
        });
      }
      pipeline(ur, res, () => {});
    });
    up.end(body || undefined);
  }

  async function handle(req, res) {
    baseHeaders(res);
    const ctx = checkEdge(req);
    if (!ctx.ok) {
      log({ event: "edge_rejected", reason: ctx.why });
      return rejectEdge(res, ctx.status);
    }
    // Same answer as when Browser access is off: strangers learn nothing, and apps keep their sign-in.
    if (!access.allows(ctx.ip)) {
      log({ event: "access_refused" });
      return sendJson(res, 503, { ok: false, error: "unavailable" });
    }
    if (req.headers.authorization !== undefined || req.headers["x-lumex-credential"] !== undefined) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }
    const c = classify(req.method, req.url, L.maxUrlLength);
    if (!c.ok) {
      if (c.allow) res.setHeader("Allow", c.allow.join(", "));
      return sendJson(res, c.status, { ok: false, error: c.error });
    }
    // Browsers always send Sec-Fetch-Dest over HTTPS and page scripts cannot remove it; the Lumex desktop
    // app does not send it. Original files and preloading are for that app: a browser only gets the host's HLS.
    if (req.headers["sec-fetch-dest"] !== undefined &&
        (c.path === "/api/prefetch" || c.path === "/api/copy-url" || /^\/s\/[^/]+\/(?:file|media)\//.test(c.path))) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }
    const kind = c.route.kind;
    const bodyAllowed = kind === "login" || kind === "api-post";
    if (!bodyAllowed && hasBody(req)) return sendJson(res, 400, { ok: false, error: "bad_request" });
    const cookies = parseCookies(req.headers.cookie);
    if (!cookies) return sendJson(res, 400, { ok: false, error: "bad_request" });
    if (cookies.has(COOKIES.legacy)) res.appendHeader("Set-Cookie", `${COOKIES.legacy}=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`);

    // Browser access owns the loopback viewer listener. Check it before issuing
    // a login challenge or redirecting a page request to sign in.
    if ((kind === "page" || kind === "login-page") && !(await viewerIsListening())) {
      return sendJson(res, 503, { ok: false, error: "unavailable" });
    }

    switch (kind) {
      case "login-asset": {
        const asset = login.assets.get(c.path);
        if (!asset) return sendJson(res, 404, { ok: false, error: "not_found" });
        const headers = { "Content-Security-Policy": LOGIN_CSP, "Cache-Control": c.route.cache, ETag: asset.etag };
        if (req.headers["if-none-match"] === asset.etag) return void res.writeHead(304, headers).end();
        return sendBody(res, 200, asset.type, asset.body, headers);
      }
      case "login-page":
        if (authenticate(cookies, res)) return sendBody(res, 303, "text/plain; charset=utf-8", "", { Location: "/" });
        return serveLoginPage(res);
      case "login":
        return handleLogin(req, res, ctx, cookies);
      case "logout":
        return handleLogout(req, res, ctx, cookies);
      default:
        break;
    }

    const s = authenticate(cookies, res);
    if (!s) {
      if (kind === "page") return sendBody(res, 303, "text/plain; charset=utf-8", "", { Location: "/login" });
      return sendJson(res, 401, { ok: false, error: "unauthenticated" });
    }
    if (kind === "session") return sendJson(res, 200, browserSession(s));
    let body = null;
    if (kind === "api-post") {
      if (!sameOrigin(req, ctx.origin) || !safeEqual(String(req.headers[CSRF_HEADER] || ""), s.csrfToken)) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      if (!isJsonType(req)) return sendJson(res, 400, { ok: false, error: "bad_request" });
      const lease = c.path === "/api/playback";
      const tracks = c.path === "/api/tracks";
      const prefetch = c.path === "/api/prefetch";
      const copyUrl = c.path === "/api/copy-url";
      const raw = await readBody(req, copyUrl ? Math.max(L.maxApiBodyBytes, COPY_URL_MAX_BODY_BYTES) : L.maxApiBodyBytes);
      if (copyUrl) {
        const parsedCopy = parseCopyUrlJson(raw);
        if (!parsedCopy) return sendJson(res, 400, { ok: false, error: "bad_request" });
        body = Buffer.from(JSON.stringify(parsedCopy));
      } else {
      const parsed = tracks
        ? parseExactJson(raw, ["movieId", "audioTrackId"]) ?? parseExactJson(raw, ["movieId", "subtitleTrackId"])
        : prefetch
        ? parseExactJson(raw, ["movieId", "reason"]) ?? parseExactJson(raw, ["movieId", "cancel"])
        : lease
        ? parseExactJson(raw, ["token", "stop"]) ?? parseExactJson(raw, ["token", "stop", "status"]) ??
          parseExactJson(raw, ["token", "stop", "status", "reportSeq"]) ??
          parseExactJson(raw, ["token", "stop", "positionSec", "durationSec", "status"]) ??
          parseExactJson(raw, ["token", "stop", "positionSec", "durationSec", "status", "reportSeq"])
        : parseExactJson(raw, ["movieId", "on"]);
      if (lease) {
        if (!parsed || typeof parsed.token !== "string" || !/^[\w-]{32}$/.test(parsed.token) || typeof parsed.stop !== "boolean") {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        if ("status" in parsed && !["buffering", "playing", "paused", "ended"].includes(parsed.status)) {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        if ("reportSeq" in parsed && (!Number.isSafeInteger(parsed.reportSeq) || parsed.reportSeq <= 0)) {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        if ("positionSec" in parsed && (!Number.isFinite(parsed.positionSec) || parsed.positionSec <= 0 ||
            parsed.positionSec > 604800 || !Number.isFinite(parsed.durationSec) || parsed.durationSec < 0 ||
            parsed.durationSec > 604800 || !["playing", "paused", "ended"].includes(parsed.status))) {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        body = Buffer.from(JSON.stringify(parsed));
      } else if (tracks) {
        const audio = parsed && "audioTrackId" in parsed;
        const id = audio ? parsed.audioTrackId : parsed?.subtitleTrackId;
        if (!parsed || typeof parsed.movieId !== "string" || !MOVIE_ID_RE.test(parsed.movieId) ||
            !(TRACK_ID_RE.test(typeof id === "string" ? id : "") || (!audio && id === null))) {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        body = Buffer.from(JSON.stringify(audio
          ? { movieId: parsed.movieId, audioTrackId: id }
          : { movieId: parsed.movieId, subtitleTrackId: id }));
      } else if (prefetch) {
        if (!parsed || typeof parsed.movieId !== "string" || !MOVIE_ID_RE.test(parsed.movieId) ||
            !("reason" in parsed ? ["page", "hover"].includes(parsed.reason) : parsed.cancel === true)) {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        body = Buffer.from(JSON.stringify("reason" in parsed
          ? { movieId: parsed.movieId, reason: parsed.reason }
          : { movieId: parsed.movieId, cancel: true }));
      } else {
        if (!parsed || typeof parsed.movieId !== "string" || !MOVIE_ID_RE.test(parsed.movieId) || typeof parsed.on !== "boolean") {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
        body = Buffer.from(JSON.stringify({ movieId: parsed.movieId, on: parsed.on }));
      }
      }
      if (s.ended) return sendJson(res, 401, { ok: false, error: "unauthenticated" });
    }
    if (c.route.activity) sessions.touch(s);
    return proxy(req, res, c, s, body);
  }

  let timer = null;
  return {
    sessions,
    devices,
    passwords,
    throttle,
    openCount: (sessionId) => (open.get(sessionId)?.size ?? 0),
    sweep,
    handler(req, res) {
      handle(req, res).catch(() => {
        log({ event: "internal_error" });
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: "unavailable" });
        else res.destroy();
      });
    },
    start() {
      notify.revokeAll(); // a fresh gateway holds no sessions; the host must drop any it still tracks
      timer = setInterval(sweep, L.sweepIntervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      sessions.revokeAll("shutdown");
      agent.destroy();
    },
    // Management operations (private loopback channel only).
    revokeSession(id) {
      const session = sessions.get(id);
      if (!session?.deviceId) return sessions.revoke(id, "revoked");
      devices.revoke(session.deviceId);
      sessions.revokeDevice(session.deviceId, "revoked");
      return true;
    },
    revokeDevice(deviceId) {
      const removed = devices.revoke(deviceId);
      sessions.revokeDevice(deviceId, "revoked");
      return removed;
    },
    /** End live sessions but keep remembered devices, so they can come back when the host does. */
    endAllSessions() {
      sessions.revokeAll("host_stopped");
    },
    revokeAll() {
      sessions.revokeAll("revoked");
      devices.revokeAll();
    },
    async setPassword(password) {
      if (passwordChangeBusy) {
        const err = new Error("busy");
        err.code = "busy";
        throw err;
      }
      passwordChangeBusy = true;
      try {
        await passwords.set(password);
        passwordStamp = statStamp(passwords.file);
        sessions.revokeAll("password_reset");
        devices.revokeAll();
        log({ event: "password_reset" });
      } finally {
        passwordChangeBusy = false;
      }
    },
    /** Throws code "password_required" when opening to the internet without a password. */
    setAccessMode(mode) {
      if (mode === "public" && !passwords.isConfigured()) {
        throw Object.assign(new Error("password required"), { code: "password_required" });
      }
      const closing = mode === "tailscale" && access.mode !== mode;
      try {
        access.set(mode);
      } finally {
        // An open stream would otherwise keep running for someone who is no longer allowed in.
        if (closing) sessions.revokeAll("access_changed");
      }
      log({ event: "access_mode", mode });
    },
    status() {
      return { accessMode: access.mode, host: config.hosts[0], passwordConfigured: passwords.isConfigured(), sessions: sessions.list().length, devices: devices.list().length };
    },
  };
}
