#!/usr/bin/env node
/**
 * Mock login gateway for Phase 2 Windows hosting offline validation & private staging.
 *
 * Contract enforced:
 *   - Listens strictly on loopback (default 127.0.0.1:47101).
 *   - Exposes host-only loopback GET /healthz (blocked externally by Caddy).
 *   - Requires X-Lumex-Edge-Key matching LUMEX_EDGE_KEY on all proxied routes.
 *   - Requires single-peer X-Forwarded-For from Caddy.
 *   - Allows anonymous access ONLY to GET /login, POST /login, and minimal login assets.
 *   - Validates __Host-lumex_session cookie + X-Lumex-Csrf before forwarding to
 *     the Lumex host backend (default 127.0.0.1:47102) with a SEPARATE X-Lumex-Service-Key.
 *   - NEVER forwards browser Cookie, Authorization, X-Lumex-Edge-Key, or X-Lumex-Csrf to Lumex.
 *   - Fails closed with 503 unavailable when the Lumex host backend is offline.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const SESSION_COOKIE_NAME = "__Host-lumex_session";
const PRELOGIN_CSRF = "staging-prelogin-csrf-token";

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(header) {
  const map = new Map();
  if (typeof header !== "string") return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !map.has(k)) map.set(k, v);
  }
  return map;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function readRawBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        req.destroy();
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createMockGateway({
  host = "127.0.0.1",
  port = 47101,
  edgeKey,
  backendUrl = "http://127.0.0.1:47102",
  backendServiceKey,
  stagingPassword = "staging-only-passphrase-20plus-chars",
} = {}) {
  if (!edgeKey || edgeKey.length < 16) {
    throw new Error("createMockGateway requires edgeKey (min 16 chars)");
  }
  if (!backendServiceKey || backendServiceKey.length < 16) {
    throw new Error("createMockGateway requires backendServiceKey (min 16 chars)");
  }
  if (edgeKey === backendServiceKey) {
    throw new Error("edgeKey and backendServiceKey must be distinct credentials");
  }

  const parsedBackend = new URL(backendUrl);
  if (!["127.0.0.1", "localhost", "::1"].includes(parsedBackend.hostname)) {
    throw new Error(`Refusing non-loopback backendUrl: ${backendUrl}`);
  }

  const sessions = new Map();
  const receivedRequests = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`);

    // Host-only loopback health check (not exposed via Caddy).
    if (req.method === "GET" && url.pathname === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        service: "lumex-mock-gateway",
        activeSessions: sessions.size,
      });
    }

    // Host-only emergency revocation endpoint (not exposed via Caddy).
    if (req.method === "POST" && url.pathname === "/_internal/revoke-all") {
      const revoked = sessions.size;
      sessions.clear();
      return sendJson(res, 200, { ok: true, revoked });
    }

    const record = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: { ...req.headers },
      rawHeaders: [...req.rawHeaders],
    };
    receivedRequests.push(record);

    // 1. Authenticate Caddy -> Gateway edge boundary via X-Lumex-Edge-Key.
    const providedEdgeKey = req.headers["x-lumex-edge-key"];
    if (typeof providedEdgeKey !== "string" || !timingSafeEqualStr(providedEdgeKey, edgeKey)) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }

    // 2. Require a single-peer X-Forwarded-For header injected by Caddy.
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff !== "string" || !xff.trim() || xff.includes(",")) {
      return sendJson(res, 400, { ok: false, error: "bad_request" });
    }

    // 3. Anonymous login routes handled directly by gateway (zero Lumex calls).
    if (req.method === "GET" && url.pathname === "/login") {
      const html = `<!doctype html><html><body data-csrf="${PRELOGIN_CSRF}">Lumex Login</body></html>`;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(Buffer.byteLength(html)),
      });
      return res.end(html);
    }

    if (req.method === "GET" && url.pathname === "/assets/login.css") {
      const css = "body{background:#0b0c10;color:#fff;}";
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(Buffer.byteLength(css)),
      });
      return res.end(css);
    }

    if (req.method === "POST" && url.pathname === "/login") {
      if (req.headers["x-lumex-csrf"] !== PRELOGIN_CSRF) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      try {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString("utf8"));
        if (typeof body.password !== "string" || !timingSafeEqualStr(body.password, stagingPassword)) {
          return sendJson(res, 401, { ok: false, error: "invalid_credentials" });
        }
        const token = crypto.randomBytes(24).toString("base64url");
        const sessionId = crypto.randomBytes(12).toString("hex");
        const csrfToken = crypto.randomBytes(16).toString("base64url");
        const expiresAtMs = Date.now() + 30 * 60_000;
        const session = { sessionId, profileId: "shared", role: "viewer", csrfToken, expiresAtMs };
        sessions.set(token, session);
        return sendJson(
          res,
          200,
          {
            ok: true,
            session: {
              role: "viewer",
              permissions: ["browse", "play", "editFavorites", "editWatchlist"],
              csrfToken,
              expiresAtMs,
            },
          },
          {
            "Set-Cookie": `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict`,
          },
        );
      } catch {
        return sendJson(res, 400, { ok: false, error: "bad_request" });
      }
    }

    // 4. All remaining routes require a valid gateway session cookie.
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies.get(SESSION_COOKIE_NAME);
    const session = cookieToken ? sessions.get(cookieToken) : null;
    if (!session || session.expiresAtMs <= Date.now()) {
      return sendJson(res, 401, { ok: false, error: "unauthenticated" });
    }

    if (req.method === "POST" && url.pathname === "/logout") {
      if (req.headers["x-lumex-csrf"] !== session.csrfToken) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      sessions.delete(cookieToken);
      return sendJson(
        res,
        200,
        { ok: true },
        {
          "Set-Cookie": `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
        },
      );
    }

    if (req.method === "GET" && url.pathname === "/api/session") {
      return sendJson(res, 200, {
        role: session.role,
        permissions: ["browse", "play", "editFavorites", "editWatchlist"],
        csrfToken: session.csrfToken,
        expiresAtMs: session.expiresAtMs,
      });
    }

    if (req.method === "POST") {
      if (req.headers["x-lumex-csrf"] !== session.csrfToken) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
    }

    // 5. Rebuild upstream headers strictly from an allowlist and attach service auth + session context.
    const upstreamHeaders = {
      "x-lumex-service-key": backendServiceKey,
      "x-lumex-session-id": session.sessionId,
      "x-lumex-profile-id": session.profileId,
      "x-lumex-role": session.role,
      "x-lumex-session-expires": String(session.expiresAtMs),
    };
    for (const allowed of ["range", "accept", "accept-encoding", "if-none-match", "content-type", "content-length"]) {
      if (req.headers[allowed] !== undefined) {
        upstreamHeaders[allowed] = req.headers[allowed];
      }
    }

    const upstreamReq = http.request(
      {
        hostname: parsedBackend.hostname,
        port: Number(parsedBackend.port || 80),
        method: req.method,
        path: req.url,
        headers: upstreamHeaders,
      },
      (upstreamRes) => {
        const respHeaders = { ...upstreamRes.headers };
        delete respHeaders["server"];
        res.writeHead(upstreamRes.statusCode || 502, respHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 503, { ok: false, error: "unavailable" });
      } else {
        res.destroy();
      }
    });

    if (req.method === "POST") {
      req.pipe(upstreamReq);
    } else {
      upstreamReq.end();
    }
  });

  return {
    server,
    receivedRequests,
    preloginCsrf: PRELOGIN_CSRF,
    stagingPassword,
    clearSessions: () => sessions.clear(),
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      return { host: addr.address, port: addr.port };
    },
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = process.env.LUMEX_GATEWAY_HOST || "127.0.0.1";
  const port = Number(process.env.LUMEX_GATEWAY_PORT || 47101);
  const edgeKey = process.env.LUMEX_EDGE_KEY || "";
  const backendUrl = process.env.LUMEX_BACKEND_URL || "http://127.0.0.1:47102";
  let backendServiceKey = process.env.LUMEX_BACKEND_SERVICE_KEY || "";
  if (!backendServiceKey && process.env.LUMEX_BACKEND_SERVICE_KEY_FILE) {
    backendServiceKey = fs.readFileSync(process.env.LUMEX_BACKEND_SERVICE_KEY_FILE, "utf8").trim();
  }
  const gw = createMockGateway({ host, port, edgeKey, backendUrl, backendServiceKey });
  const bound = await gw.start();
  console.log(`Mock Lumex gateway listening on http://${bound.host}:${bound.port} -> ${backendUrl}`);
}
