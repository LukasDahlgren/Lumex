// Private management channel on its own loopback port (never proxied by Caddy). Every request needs
// x-lumex-management-key, the exact loopback Host, and no browser Origin (blocks DNS rebinding and CSRF).
import { ACCESS_MODES } from "./access.mjs";
import { safeEqual } from "./tokens.mjs";

export const MANAGEMENT_KEY_HEADER = "x-lumex-management-key";
const MAX_BODY = 4096;

function send(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(v && typeof v === "object" && !Array.isArray(v) ? v : null);
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

export function createManagementHandler({ config, gateway }) {
  async function handle(req, res) {
    const expectedHost = `127.0.0.1:${req.socket.localPort}`;
    const peer = req.socket.remoteAddress;
    if (peer !== "127.0.0.1" && peer !== "::ffff:127.0.0.1") return send(res, 403, { ok: false, error: "forbidden" });
    if (req.headers.host !== expectedHost || req.headers.origin !== undefined || req.headers.cookie !== undefined) {
      return send(res, 403, { ok: false, error: "forbidden" });
    }
    const key = req.headers[MANAGEMENT_KEY_HEADER];
    if (typeof key !== "string" || !safeEqual(key, config.managementKey)) return send(res, 403, { ok: false, error: "forbidden" });
    const route = `${req.method} ${req.url}`;
    if (route === "GET /health") return send(res, 200, { ok: true, ...gateway.status() });
    if (route === "GET /sessions") {
      return send(res, 200, { ok: true, sessions: gateway.sessions.list(), devices: gateway.devices.list() });
    }
    if (req.method !== "POST") return send(res, 404, { ok: false, error: "not_found" });
    const body = await readJson(req);
    if (!body) return send(res, 400, { ok: false, error: "bad_request" });
    switch (req.url) {
      case "/sessions/revoke":
        if (typeof body.sessionId !== "string") return send(res, 400, { ok: false, error: "bad_request" });
        return send(res, 200, { ok: true, revoked: gateway.revokeSession(body.sessionId) });
      case "/devices/revoke":
        if (typeof body.deviceId !== "string") return send(res, 400, { ok: false, error: "bad_request" });
        return send(res, 200, { ok: true, revoked: gateway.revokeDevice(body.deviceId) });
      case "/sessions/end-all":
        gateway.endAllSessions();
        return send(res, 200, { ok: true });
      case "/revoke-all":
        gateway.revokeAll();
        return send(res, 200, { ok: true });
      case "/access":
        if (!ACCESS_MODES.includes(body.mode) || Object.keys(body).length !== 1) {
          return send(res, 400, { ok: false, error: "bad_request" });
        }
        try {
          gateway.setAccessMode(body.mode);
          return send(res, 200, { ok: true, accessMode: body.mode });
        } catch (err) {
          if (err && err.code === "password_required") return send(res, 409, { ok: false, error: "password_required" });
          return send(res, 500, { ok: false, error: "unavailable" });
        }
      case "/password":
        if (typeof body.password !== "string" || Object.keys(body).length !== 1) {
          return send(res, 400, { ok: false, error: "bad_request" });
        }
        try {
          await gateway.setPassword(body.password);
          return send(res, 200, { ok: true });
        } catch (err) {
          if (err && err.code === "busy") return send(res, 409, { ok: false, error: "busy" });
          if (err && typeof err.code === "string") return send(res, 400, { ok: false, error: "weak_password", reason: err.code });
          return send(res, 500, { ok: false, error: "unavailable" });
        }
      default:
        return send(res, 404, { ok: false, error: "not_found" });
    }
  }
  return (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { ok: false, error: "unavailable" });
      else res.destroy();
    });
  };
}
