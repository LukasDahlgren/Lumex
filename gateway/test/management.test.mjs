import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildConfig } from "../src/config.mjs";
import { startGateway } from "../src/server.mjs";
import { MANAGEMENT_KEY_HEADER } from "../src/management.mjs";
import { PasswordStore } from "../src/password.mjs";
import {
  CHEAP_ARGON2, EDGE_KEY, HOST, MANAGEMENT_KEY, ORIGIN, PASSWORD, SERVICE_KEY, request, startFakeHost, tempDir,
} from "./helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");

function manage(port, method, p, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, [MANAGEMENT_KEY_HEADER]: MANAGEMENT_KEY, ...headers };
    for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload) h["content-type"] = "application/json";
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

async function startReal() {
  const clock = { now: () => Date.now() };
  const fakeHost = await startFakeHost(clock);
  const stateDir = tempDir();
  const config = buildConfig({
    hosts: [HOST], edgeKey: EDGE_KEY, serviceKey: SERVICE_KEY, managementKey: MANAGEMENT_KEY, stateDir,
    listenPort: 0, managementPort: 0, backendPort: fakeHost.port, argon2: CHEAP_ARGON2,
  });
  const running = await startGateway(config);
  const port = running.publicServer.address().port;
  const mport = running.managementServer.address().port;
  const login = async (rememberDevice = false) => {
    const jar = new Map();
    const page = await request(port, { path: "/login", jar });
    const csrf = /name="csrfToken" value="([^"]+)"/.exec(page.body)[1];
    const res = await request(port, {
      method: "POST", path: "/login", jar, json: { password: PASSWORD, rememberDevice }, headers: { origin: ORIGIN, "x-lumex-csrf": csrf },
    });
    return { res, jar };
  };
  return {
    fakeHost, stateDir, running, port, mport, login,
    async close() {
      await running.close();
      await fakeHost.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

test("management: authenticated loopback channel sets the password, lists and revokes", async () => {
  const r = await startReal();
  try {
    const hostFor = {};
    assert.equal((await manage(r.mport, "GET", "/health", { headers: { host: "localhost" } })).status, 403, "wrong Host header is refused");
    assert.equal((await manage(r.mport, "GET", "/health", { headers: { host: "rebind.example" } })).status, 403);
    assert.equal((await manage(r.mport, "GET", "/health", { headers: { ...hostFor, [MANAGEMENT_KEY_HEADER]: null } })).status, 403);
    assert.equal((await manage(r.mport, "GET", "/health", { headers: { ...hostFor, origin: "http://127.0.0.1:0" } })).status, 403);
    assert.equal((await manage(r.mport, "GET", "/health", { headers: { ...hostFor, [MANAGEMENT_KEY_HEADER]: EDGE_KEY } })).status, 403);
    const health = await manage(r.mport, "GET", "/health", { headers: hostFor });
    assert.deepEqual(health.json, {
      ok: true, accessMode: "tailscale", host: HOST, passwordConfigured: false, sessions: 0, devices: 0,
    });
    const access = (body) => manage(r.mport, "POST", "/access", { headers: hostFor, body });
    assert.deepEqual((await access({ mode: "public" })).json, { ok: false, error: "password_required" });
    for (const body of [{}, { mode: "open" }, { mode: ["public"] }, { mode: "public", extra: 1 }]) assert.equal((await access(body)).status, 400);

    const weak = await manage(r.mport, "POST", "/password", { headers: hostFor, body: { password: "short" } });
    assert.deepEqual(weak.json, { ok: false, error: "weak_password", reason: "too_short" });
    assert.equal((await manage(r.mport, "POST", "/password", { headers: hostFor, body: { password: PASSWORD } })).status, 200);
    for (const mode of ["public", "tailscale"]) {
      assert.deepEqual((await access({ mode })).json, { ok: true, accessMode: mode });
      assert.equal((await manage(r.mport, "GET", "/health", { headers: hostFor })).json.accessMode, mode);
    }

    const a = await r.login(true);
    const b = await r.login(false);
    assert.equal(a.res.status, 200);
    const listed = await manage(r.mport, "GET", "/sessions", { headers: hostFor });
    assert.equal(listed.json.sessions.length, 2);
    assert.equal(listed.json.devices.length, 1);
    assert.equal(JSON.stringify(listed.json).includes(a.jar.get("__Host-lumex_session")), false, "no secrets in listings");

    const bSession = listed.json.sessions.find((s) => s.deviceId === null).sessionId;
    assert.equal((await manage(r.mport, "POST", "/sessions/revoke", { headers: hostFor, body: { sessionId: bSession } })).json.revoked, true);
    assert.equal((await request(r.port, { path: "/api/session", jar: b.jar })).status, 401);
    assert.equal((await request(r.port, { path: "/api/session", jar: a.jar })).status, 200);

    assert.equal((await manage(r.mport, "POST", "/password", { headers: hostFor, body: { password: "a different long passphrase" } })).status, 200);
    assert.equal((await request(r.port, { path: "/api/session", jar: a.jar })).status, 401, "password reset ends every session");
    assert.equal((await manage(r.mport, "GET", "/sessions", { headers: hostFor })).json.devices.length, 0);
    assert.equal((await r.login()).res.status, 401, "old password no longer works");
  } finally {
    await r.close();
  }
});

test("CLI: set-password reads stdin, refuses weak input and never echoes the password", () => {
  const dir = tempDir();
  try {
    const env = { ...process.env, LUMEX_GATEWAY_STATE_DIR: dir };
    const weak = spawnSync(process.execPath, [CLI, "set-password"], { input: "short\n", env, encoding: "utf8" });
    assert.equal(weak.status, 1);
    assert.match(weak.stderr, /too_short/);
    const ok = spawnSync(process.execPath, [CLI, "set-password"], { input: `${PASSWORD}\n`, env, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(`${ok.stdout}${ok.stderr}`.includes(PASSWORD), false);
    const store = new PasswordStore({ stateDir: dir });
    assert.equal(store.load(), true);
    const devices = JSON.parse(fs.readFileSync(path.join(dir, "devices.json"), "utf8"));
    assert.deepEqual(devices, { version: 1, epoch: store.epoch, devices: [] });
    const secret = spawnSync(process.execPath, [CLI, "generate-secret"], { encoding: "utf8" });
    assert.match(secret.stdout.trim(), /^[A-Za-z0-9_-]{48}$/);
    const bad = spawnSync(process.execPath, [CLI, "check-config"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    assert.equal(bad.status, 1, "missing configuration fails closed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a running gateway picks up a CLI password reset and ends sessions", async () => {
  const r = await startReal();
  try {
    await r.running.gateway.setPassword(PASSWORD);
    const a = await r.login(true);
    assert.equal(a.res.status, 200);
    const reset = spawnSync(process.execPath, [CLI, "set-password", "--state-dir", r.stateDir], {
      input: "a different long passphrase\n", encoding: "utf8",
    });
    assert.equal(reset.status, 0, reset.stderr);
    r.running.gateway.sweep();
    assert.equal((await request(r.port, { path: "/api/session", jar: a.jar })).status, 401);
    a.jar.delete("__Host-lumex_session");
    assert.equal((await request(r.port, { path: "/api/session", jar: a.jar })).status, 401, "remembered device is gone too");
  } finally {
    await r.close();
  }
});

test("startup announces a clean slate to the host", async () => {
  const r = await startReal();
  try {
    await new Promise((res) => setTimeout(res, 50));
    assert.ok(r.fakeHost.revokes.some((n) => n && n.all === true));
  } finally {
    await r.close();
  }
});

test("offline password reset after restoring both state files invalidates old devices", async () => {
  const r = await startReal();
  const recovered = tempDir();
  try {
    await r.running.gateway.setPassword(PASSWORD);
    const { jar } = await r.login(true);
    for (const name of ["password.json", "devices.json"]) {
      fs.copyFileSync(path.join(r.stateDir, name), path.join(recovered, name));
    }
    assert.ok(jar.get("__Host-lumex_remember"));
    const reset = spawnSync(process.execPath, [CLI, "set-password", "--state-dir", recovered], {
      input: "a different recovery passphrase\n", encoding: "utf8",
    });
    assert.equal(reset.status, 0, reset.stderr);
    const store = new PasswordStore({ stateDir: recovered });
    assert.equal(store.load(), true);
    assert.equal(await store.verify(PASSWORD), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(recovered, "devices.json"), "utf8")),
      { version: 1, epoch: store.epoch, devices: [] });
  } finally {
    await r.close();
    fs.rmSync(recovered, { recursive: true, force: true });
  }
});
