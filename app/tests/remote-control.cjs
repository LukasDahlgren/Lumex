// Sharing control between the owner's computers: the opt-in, commands on the host, and the panel's side.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const remote = require(path.join(dist, "main/remote-control"));
const { parseRemoteHosts } = require(path.join(dist, "main/sharing-panel-state"));

const off = { on: false, busy: false };
const TURN_ON = { type: "switch", name: "browser", on: true };

function setup(t, respond) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-control-"));
  const calls = [];
  const acted = [];
  t.after(() => {
    remote.stopRemoteControl();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  remote.registerRemoteControlHost({
    getSharing: () => ({ switches: { browser: off, tv: off, dlna: off }, streams: [], bitsPerSecond: 0 }),
    act: async (action) => { acted.push(action); return { ok: false, message: "Set a password first." }; },
  });
  remote.startRemoteControl({
    url: "https://sync.test", token: "secret", deviceId: "pc", deviceName: "Windows PC", settingsFile: path.join(dir, "remote-control.json"),
    request: async (url, init) => {
      const route = url.replace("https://sync.test/api/remote-control/", "");
      const body = init.body && JSON.parse(init.body);
      assert.equal(init.headers.Authorization, "Bearer secret");
      calls.push({ route, body });
      const reply = respond(route, body, calls) ?? {};
      return { ok: !reply.status, status: reply.status ?? 200, json: async () => reply };
    },
  });
  return { calls, acted, reports: () => calls.filter((c) => c.route === "report") };
}

const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), "timed out");
};

test("a computer reports nothing until its owner allows control, and leaves the list when that ends", async (t) => {
  const { calls } = setup(t, () => ({ watched: false, commands: [] }));
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls, []);
  assert.deepEqual(remote.getRemoteControlStatus(), { available: true, allowed: false });
  await assert.rejects(remote.setRemoteControlAllowed("yes"));
  assert.deepEqual(await remote.setRemoteControlAllowed(true), { available: true, allowed: true });
  assert.equal(calls[0].route, "report");
  assert.deepEqual(await remote.setRemoteControlAllowed(false), { available: true, allowed: false });
  assert.deepEqual(calls.at(-1), { route: "remove", body: { deviceId: "pc" } });
});

test("the host runs switch and stop commands only, and reports how each went", async (t) => {
  const { acted, reports } = setup(t, (_route, _body, calls) => ({
    watched: true,
    commands: calls.length === 1 ? [{ id: "one", action: TURN_ON }, { id: "two", action: { type: "quit" } }, { id: "three", action: { type: "answer-tv", ip: "10.0.0.2", decision: "remember" } }] : [],
  }));
  await remote.setRemoteControlAllowed(true);
  await until(() => reports().length > 1);
  assert.deepEqual(acted, [TURN_ON]);
  assert.deepEqual(reports()[1].body.state.results.map((r) => [r.id, r.ok]), [["one", false], ["two", false], ["three", false]]);
  assert.equal(reports()[1].body.state.results[0].message, "Set a password first.");
});

test("commands that arrive as the owner turns control off are not run", async (t) => {
  const { acted, calls } = setup(t, (route) => (route === "report" ? { commands: [{ id: "late", action: TURN_ON }] } : {}));
  const allowing = remote.setRemoteControlAllowed(true);
  await remote.setRemoteControlAllowed(false);
  await allowing;
  assert.deepEqual(acted, []);
  assert.equal(calls.at(-1).route, "remove", "a report already on its way is undone");
});

test("an older sync server is named as the problem", async (t) => {
  setup(t, () => ({ status: 404 }));
  assert.match((await remote.setRemoteControlAllowed(true)).problem, /Update your sync server/);
});

test("the panel waits for the other computer's own answer", async (t) => {
  let answered = false;
  const { calls } = setup(t, (route) => {
    if (route === "command") { answered = true; return { id: "cmd" }; }
    return { hosts: [{ deviceId: "mac", deviceName: "Mac", state: { switches: { browser: { on: true } }, results: answered ? [{ id: "cmd", ok: true }] : [] } }] };
  });
  assert.deepEqual(await remote.sendRemoteAction("mac", TURN_ON), { ok: true });
  assert.deepEqual(calls[0], { route: "command", body: { deviceId: "mac", action: TURN_ON } });
  assert.equal(remote.getRemoteHosts()[0].switches.browser.on, true);
});

test("what the server says about other computers is reduced to known fields", () => {
  const [host] = parseRemoteHosts([
    { deviceId: "../x", state: {} },
    { deviceId: "pc", deviceName: "", state: { switches: { browser: { on: "yes" } }, streams: [
      { id: "a", source: "browser", delivery: "direct", title: "Dune", bitsPerSecond: -5, extra: 1 }, { id: "b", source: "nope", delivery: "direct" }, null,
    ] } },
  ]);
  assert.equal(host.deviceName, "Another computer");
  assert.equal(host.switches.browser.on, false);
  assert.deepEqual(host.streams, [{ id: "a", source: "browser", delivery: "direct", title: "Dune", device: "", status: "", bitsPerSecond: 0 }]);
  assert.deepEqual(parseRemoteHosts("nope"), []);
});
