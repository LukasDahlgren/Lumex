// Test harness: fake clock, fake Lumex host on an ephemeral loopback port, gateway on another, temp state dir.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { buildConfig } from "../src/config.mjs";
import { createGateway } from "../src/gateway.mjs";
import { REVOKE_PATH, verifyContext, verifyRevoke } from "../src/proof.mjs";

export const HOST = "lumex.test.example";
export const ORIGIN = `https://${HOST}`;
export const EDGE_KEY = "edge-key-0123456789-abcdefghijklmnopqrstuvwxyz";
export const SERVICE_KEY = "service-key-0123456789-abcdefghijklmnopqrstuvwxyz";
export const MANAGEMENT_KEY = "management-key-0123456789-abcdefghijklmnopqrstuvwxyz";
export const PASSWORD = "correct horse battery staple";
export const CHEAP_ARGON2 = { memory: 8192, passes: 1, parallelism: 1, tagLength: 32, saltLength: 16 };

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lumex-gateway-test-"));
}

export function fakeClock(start = 1_800_000_000_000) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => { clock.t += ms; } };
  return clock;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** Fake host: verifies the service proof and records every request. */
export async function startFakeHost(clock) {
  const host = { requests: [], revokes: [], rejected: 0, open: new Set(), down: false };
  host.server = http.createServer((req, res) => {
    if (host.down) return req.socket.destroy();
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url === REVOKE_PATH) {
        const notice = verifyRevoke(SERVICE_KEY, req.headers, body, { nowMs: clock.now() });
        host.revokes.push(notice);
        res.writeHead(notice ? 204 : 403);
        return res.end();
      }
      const context = verifyContext(SERVICE_KEY, req.headers, { method: req.method, target: req.url, body, nowMs: clock.now() });
      if (!context) {
        host.rejected += 1;
        res.writeHead(403, { "content-type": "application/json" });
        return res.end('{"error":"forbidden"}');
      }
      host.requests.push({ method: req.method, url: req.url, headers: req.headers, body, context });
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html", "content-security-policy": "default-src 'self'", "x-frame-options": "SAMEORIGIN" });
        return res.end("<!doctype html><title>app</title>");
      }
      if (req.url === "/api/library") {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "evil=1", "x-private": "secret", location: "//evil.example" });
        return res.end('{"movies":[],"watchlist":[]}');
      }
      if (req.url.startsWith("/assets/") || /^\/api\/(?:poster|art)\//.test(req.url)) {
        const known = req.headers["if-none-match"] === '"v1"';
        res.writeHead(known ? 304 : 200, { "content-type": "image/png", "cache-control": "public, max-age=99", etag: '"v1"' });
        return res.end(known ? undefined : "bytes");
      }
      if (req.url === "/api/tracks" || req.url === "/api/prefetch") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"ok":true}');
      }
      if (req.url.startsWith("/api/favorite")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, ...JSON.parse(body) }));
      }
      if (req.url.endsWith("/media/cold")) return; // Hold headers until gateway timeout.
      if (/\/media\/slow$/.test(req.url)) {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": "100000000", "accept-ranges": "bytes" });
        res.write(Buffer.alloc(1024));
        host.open.add(res);
        const timer = setInterval(() => res.write(Buffer.alloc(1024)), 20);
        res.on("close", () => {
          clearInterval(timer);
          host.open.delete(res);
        });
        return undefined;
      }
      if (/\/(?:media|file)\//.test(req.url)) {
        const total = 1000;
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
        if (m) {
          const start = Number(m[1]);
          if (start >= total) {
            res.writeHead(416, { "content-range": `bytes */${total}` });
            return res.end();
          }
          const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          res.writeHead(206, {
            "content-type": "video/mp4", "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${total}`, "accept-ranges": "bytes",
          });
          return res.end(Buffer.alloc(end - start + 1));
        }
        res.writeHead(200, { "content-type": "video/mp4", "content-length": String(total), "accept-ranges": "bytes" });
        return res.end(req.method === "HEAD" ? undefined : Buffer.alloc(total));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"ok":true}');
    });
  });
  host.port = await listen(host.server);
  host.close = () => new Promise((r) => { host.server.closeAllConnections(); host.server.close(r); });
  return host;
}

/** Gateway on an ephemeral port in front of the fake host, with a configured password. */
export async function startHarness({ limits = {}, verifyPassword, setPassword = true, loginDir } = {}) {
  const clock = fakeClock();
  const fakeHost = await startFakeHost(clock);
  const stateDir = tempDir();
  const config = buildConfig({
    hosts: [HOST], edgeKey: EDGE_KEY, serviceKey: SERVICE_KEY, managementKey: MANAGEMENT_KEY,
    stateDir, listenPort: 0, managementPort: 0, backendPort: fakeHost.port, limits, argon2: CHEAP_ARGON2, loginDir,
  });
  const events = [];
  const gateway = createGateway({ config, now: clock.now, logger: (e) => events.push(e), verifyPassword });
  if (setPassword) await gateway.setPassword(PASSWORD);
  const server = http.createServer(gateway.handler);
  const port = await listen(server);
  const h = {
    clock, fakeHost, stateDir, config, gateway, server, port, events,
    async close() {
      gateway.stop();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await fakeHost.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
    request: (opts) => request(port, opts),
    async login({ rememberDevice = false, password = PASSWORD, jar = new Map(), headers = {} } = {}) {
      const page = await h.request({ path: "/login", jar });
      const csrf = /name="csrfToken" value="([^"]+)"/.exec(page.body)[1];
      const res = await h.request({
        method: "POST", path: "/login", jar, json: { password, rememberDevice },
        headers: { origin: ORIGIN, "x-lumex-csrf": csrf, ...headers },
      });
      return { res, jar, session: res.json && res.json.session };
    },
  };
  return h;
}

export function cookieHeader(jar) {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function updateJar(jar, setCookie) {
  for (const line of setCookie || []) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (/Max-Age=0/.test(line) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
}

/** HTTP request with edge headers by default. Returns { status, headers, body, json, setCookie }. */
export function request(port, { method = "GET", path: p = "/", headers = {}, jar, json, body, edge = true, abortAfterHeaders = false } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: HOST, ...(edge ? { "x-lumex-edge-key": EDGE_KEY, "x-forwarded-for": "203.0.113.5" } : {}), ...headers };
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      h["content-type"] ??= "application/json";
    }
    if (jar && jar.size && h.cookie === undefined) h.cookie = cookieHeader(jar);
    for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: h, agent: false }, (res) => {
      if (jar) updateJar(jar, res.headers["set-cookie"]);
      if (abortAfterHeaders) return resolve({ status: res.statusCode, headers: res.headers, res, req });
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, body: text, json: parsed, setCookie: res.headers["set-cookie"] || [] });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** Send raw bytes (for duplicate headers and malformed requests). Resolves with the raw response text. */
export function rawRequest(port, text) {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.end(text));
    const chunks = [];
    sock.on("data", (c) => chunks.push(c));
    sock.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
