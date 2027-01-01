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

function setup(t, respond, sharing = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-control-"));
  const calls = [];
  const acted = [];
  t.after(() => {
    remote.stopRemoteControl();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  remote.registerRemoteControlHost({
    getSharing: () => ({ switches: { browser: off, tv: off, dlna: off }, streams: [], bitsPerSecond: 0, pending: [], ...sharing }),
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

test("the host runs the actions meant for a host only, and reports how each went", async (t) => {
  const answer = { type: "answer-tv", ip: "10.0.0.2", decision: "remember" };
  const limit = { type: "set-limit", maxBitrateMbps: 20, maxResolution: 1080 };
  const wake = { type: "wake", macs: ["3c:22:fb:01:0a:ff"] };
  const sent = [TURN_ON, { type: "quit" }, answer, limit, { type: "resume", path: "Movies/Dune.mkv" }, { ...limit, maxBitrateMbps: 7 }, wake, { type: "wake", macs: ["ff:ff:ff:ff:ff:ff"] }];
  const { acted, reports } = setup(t, (_route, _body, calls) => ({
    watched: true, commands: calls.length === 1 ? sent.map((action, i) => ({ id: String(i), action })) : [],
  }));
  await remote.setRemoteControlAllowed(true);
  await until(() => reports().length > 1);
  assert.deepEqual(acted, [TURN_ON, answer, limit, wake]);
  const { results } = reports()[1].body.state;
  const newer = "That computer needs a newer Lumex.";
  const own = "Set a password first.";
  assert.deepEqual(results.map((r) => [r.id, r.ok, r.message]), [own, newer, own, own, newer, newer, own, newer].map((m, i) => [String(i), false, m]));
});

test("a report carries what the panel needs, within the server's limits", async (t) => {
  const tv = (i, over) => ({ ip: `192.168.1.${i}`, name: "TV", ...over });
  const extras = {
    limit: { maxBitrateMbps: 20, maxResolution: 0 }, publicUrl: "https://lumex.example/",
    health: { driveBitsPerSecond: 5, conversions: 1, maxConversions: 1 }, macs: ["3c:22:fb:01:0a:ff"],
  };
  const { reports } = setup(t, () => ({}), {
    ...extras, pending: [tv(1, { name: "📺".repeat(150) }), { ip: "127.0.0.1", name: "TV" }, ...Array.from({ length: 30 }, (_, i) => tv(i + 2))],
  });
  await remote.setRemoteControlAllowed(true);
  const { switches, streams, bitsPerSecond, results, pending, ...sent } = reports()[0].body.state;
  assert.deepEqual(sent, extras);
  assert.deepEqual([pending.length, pending[0].name, pending[1]], [20, "📺".repeat(100), tv(2)]);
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

test("an action the sync server does not know asks for a server update", async (t) => {
  setup(t, () => ({ status: 422 }));
  await assert.rejects(remote.sendRemoteAction("mac", { type: "set-limit", maxBitrateMbps: 0, maxResolution: 720 }), /Update your sync server to do this/);
});

test("a quiet check does not watch, and a failed one keeps the last list", async (t) => {
  let status;
  const { calls } = setup(t, () => (status ? { status } : { hosts: [{ deviceId: "mac", state: {} }] }));
  await remote.refreshRemoteHosts({ watch: false });
  status = 500;
  await assert.rejects(remote.refreshRemoteHosts());
  assert.deepEqual(calls.map((c) => c.route), ["hosts?excludeDevice=pc&watch=false", "hosts?excludeDevice=pc"]);
  assert.deepEqual(remote.getRemoteHosts().map((h) => h.deviceId), ["mac"]);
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
      { id: "a", source: "browser", delivery: "direct", title: "Dune", bitsPerSecond: -5, posterUrl: "http://img.test/a.jpg", poster: "data:,x", extra: 1 }, { id: "b", source: "nope", delivery: "direct" }, null,
    ] } },
  ]);
  assert.equal(host.deviceName, "Another computer");
  assert.equal(host.switches.browser.on, false);
  assert.deepEqual(host.streams, [{ id: "a", source: "browser", delivery: "direct", title: "Dune", device: "", status: "", bitsPerSecond: 0 }]);
  assert.deepEqual(parseRemoteHosts("nope"), []);

  assert.deepEqual(host.pending, []);
  for (const key of ["limit", "health", "publicUrl", "macs", "home", "away", "awayKind"]) assert.equal(key in host, false, `${key} is unknown for an older host`);
  const parse = (state) => parseRemoteHosts([{ deviceId: "pc", state }])[0];
  const good = {
    pending: [{ ip: "172.16.0.9", name: "LG TV" }], limit: { maxBitrateMbps: 200, maxResolution: 720 },
    health: { driveBitsPerSecond: 5, conversions: 0, maxConversions: 1 }, publicUrl: "https://lumex.example/",
  };
  const pick = ({ pending, limit, health, publicUrl }) => ({ pending, limit, health, publicUrl });
  assert.deepEqual(pick(parse({ ...good, limit: { ...good.limit, extra: 1 } })), good);
  const none = { pending: [], limit: undefined, health: undefined, publicUrl: undefined };
  for (const bad of [
    { pending: [{ ip: "8.8.8.8" }, { ip: "10.0.0.256" }, null], limit: { maxBitrateMbps: 7, maxResolution: 0 }, health: { conversions: 1 }, publicUrl: "http://lumex.example/" },
    { pending: {}, limit: { maxBitrateMbps: 20, maxResolution: 480 }, health: "ok", publicUrl: "https://me:secret@lumex.example/" },
    { limit: { maxBitrateMbps: 8.5, maxResolution: 0 }, publicUrl: "https://lumex.example/" + "a".repeat(300) },
  ]) assert.deepEqual(pick(parse(bad)), none);

  // An older Lumex can still share to the removed TV app: its switch and streams stay readable, its pairing code is dropped.
  const older = parse({ pairingCode: "123456", switches: { tv: { on: true, busy: false } }, streams: [{ id: "t", source: "tv", delivery: "remux", title: "Dune" }] });
  assert.deepEqual([older.switches.tv.on, older.streams.map((s) => s.source), "pairingCode" in older], [true, ["tv"], false]);
});
