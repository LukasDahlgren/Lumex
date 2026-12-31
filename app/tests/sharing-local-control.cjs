// Fleet's private connection to the running Lumex: who gets in, and what it may ask.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { startLocalControl, stopLocalControl } = require(path.join(dist, "main/local-control"));
const { updateLabsSettings } = require(path.join(dist, "main/labs"));
updateLabsSettings({ localControl: true });

const off = { on: false, busy: false };
const SHARING = { switches: { browser: off, tv: off, dlna: off }, streams: [], bitsPerSecond: 0, pending: [] };

async function setup(t, act = async () => ({ ok: true })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-local-control-"));
  const file = path.join(dir, "local-control.json");
  const acted = [];
  let sharing = SHARING;
  t.after(() => {
    stopLocalControl();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await startLocalControl({
    getSharing: () => sharing,
    act: async (action) => { acted.push(action); return act(action, (next) => { sharing = { ...sharing, ...next }; }); },
  }, file);
  const { port, key, pid } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(pid, process.pid);
  const ask = (method, route, { body, headers = {}, host = "127.0.0.1" } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: route, headers: { "x-lumex-control-key": key, ...headers }, agent: false }, (res) => {
      let raw = "";
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(raw) }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
  return { ask, acted, file, port };
}

test("only a program with this start's key gets in, and never a web page", async (t) => {
  const { ask, acted, port } = await setup(t);
  assert.deepEqual((await ask("GET", "/sharing")).data, SHARING);
  const on = { type: "switch", name: "dlna", on: true };
  for (const headers of [
    { "x-lumex-control-key": "" }, { "x-lumex-control-key": "x".repeat(43) }, { origin: "http://localhost:8788" }, { host: "evil.example" }, { host: `localhost:${port}` },
  ]) {
    assert.equal((await ask("GET", "/sharing", { headers })).status, 403, JSON.stringify(headers));
    assert.equal((await ask("POST", "/action", { headers, body: on })).status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(acted, []);
  const reply = await ask("GET", "/sharing");
  assert.equal(reply.headers["access-control-allow-origin"], undefined);
  assert.equal((await ask("GET", "/other")).status, 404);
});

test("it is not reachable from the network", async (t) => {
  const { ask } = await setup(t);
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === "IPv4" && !i.internal);
  if (!lan) return t.skip("no network");
  await assert.rejects(ask("GET", "/sharing", { host: lan.address }));
});

test("it runs the actions meant for a host, and answers with the result and the new state", async (t) => {
  const { ask, acted } = await setup(t, async (action, change) => {
    if (action.type === "answer-tv") return { ok: false, message: "That TV is no longer asking." };
    if (action.type === "stop-stream") throw new Error("Broken.");
    change({ limit: { maxBitrateMbps: action.maxBitrateMbps, maxResolution: action.maxResolution } });
    return { ok: true };
  });
  const act = async (body) => (await ask("POST", "/action", { body })).data;
  const limit = { type: "set-limit", maxBitrateMbps: 20, maxResolution: 0 };
  assert.deepEqual(await act(limit), { ok: true, state: { ...SHARING, limit: { maxBitrateMbps: 20, maxResolution: 0 } } });
  assert.equal((await act({ type: "answer-tv", ip: "192.168.1.9", decision: "remember" })).message, "That TV is no longer asking.");
  assert.equal((await act({ type: "stop-stream", playbackId: "abcdefgh" })).message, "Broken.");
  assert.equal(acted.length, 3);
  for (const bad of [{ type: "quit" }, { type: "open-lumex" }, { ...limit, maxBitrateMbps: 7 }, { type: "answer-tv", ip: "8.8.8.8", decision: "remember" }, "not json", `"${"x".repeat(5000)}"`]) {
    const { ok, message } = await act(bad);
    assert.equal(ok, false);
    assert.match(message, /doesn't know/);
  }
  assert.equal(acted.length, 3, "nothing else reaches Lumex");
});

test("closing Lumex removes the key, and the next start makes a new one", async (t) => {
  const { ask, file } = await setup(t);
  const before = JSON.parse(fs.readFileSync(file, "utf8")).key;
  stopLocalControl();
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(ask("GET", "/sharing"));
  await startLocalControl({ getSharing: () => SHARING, act: async () => ({ ok: true }) }, file);
  assert.notEqual(JSON.parse(fs.readFileSync(file, "utf8")).key, before);
});
