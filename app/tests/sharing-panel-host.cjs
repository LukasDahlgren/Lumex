// The host the menu bar panel remembers, and what it notifies about while closed. Clock and file are the test's own.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { HostMemory, HostWatch } = require(path.resolve(__dirname, "../dist/main/sharing-panel-host.js"));

const PC = { deviceId: "pc", deviceName: "Windows PC" };
const NAS = { deviceId: "nas", deviceName: "NAS" };

function memoryAt(file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lumex-host-")), "sharing-panel.json")) {
  const clock = { now: 1e12 };
  return { file, clock, memory: new HostMemory(file, () => clock.now), onDisk: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("the first host is adopted and then kept over any other", () => {
  const { file, memory } = memoryAt();
  memory.noteRefresh([PC, NAS], false);
  assert.equal(memory.host, null, "this computer is probably the host itself");
  memory.noteRefresh([PC, NAS], true);
  memory.noteRefresh([NAS], true);
  assert.equal(memory.host.hostId, "pc");
  assert.equal(memoryAt(file).memory.host.hostId, "pc", "also after a restart");
  memory.forget();
  assert.equal(memoryAt(file).memory.host, null);
  memory.noteRefresh([], true);
  assert.equal(memory.host, null);
});

test("switching to This Mac persists across refreshes and restarts without forgetting the host", () => {
  const { file, memory } = memoryAt();
  memory.noteRefresh([PC], true);
  assert.equal(memory.activeHost.hostId, "pc");

  memory.chooseLocal();
  assert.equal(memory.preferLocal, true);
  assert.equal(memory.activeHost, null);
  assert.equal(memory.host.hostId, "pc", "remote host stays remembered for the switcher");

  // Coming back online or restarting must not snap back to the remote host.
  memory.noteRefresh([PC], true);
  assert.equal(memory.activeHost, null);
  const reloaded = memoryAt(file).memory;
  assert.equal(reloaded.preferLocal, true);
  assert.equal(reloaded.activeHost, null);
  assert.equal(reloaded.host.hostId, "pc");

  // Selecting the saved host again restores it (even when offline).
  reloaded.selectSaved();
  assert.equal(reloaded.preferLocal, false);
  assert.equal(reloaded.activeHost.hostId, "pc");
});

test("last seen is current in memory and written about once a minute", () => {
  const { clock, memory, onDisk } = memoryAt();
  memory.noteRefresh([PC], true);
  clock.now += 2000;
  memory.noteRefresh([PC], true);
  assert.deepEqual([memory.host.lastSeenAt, onDisk().lastSeenAt], [1e12 + 2000, 1e12]);
  clock.now += 60_000;
  memory.noteRefresh([PC], true);
  assert.equal(onDisk().lastSeenAt, clock.now);
  memory.noteRefresh([{ ...PC, deviceName: "Den PC" }], true);
  assert.equal(onDisk().hostName, "Den PC", "a new name is saved at once");
  clock.now += 29_000;
  assert.equal(memory.isFresh(), true);
  clock.now += 1000;
  assert.equal(memory.isFresh(), false);
});

function watcher() {
  let now = 1e12;
  const watch = new HostWatch(() => now);
  const check = (over = {}, showing = false) => watch.check({ id: "pc", name: "PC", listed: true, pending: [], ...over }, showing);
  /** One check after `seconds`. */
  return { check, after: (seconds, over, showing) => { now += seconds * 1000; return check(over, showing); } };
}
const GONE = { listed: false };
const TV = { pending: [{ ip: "192.168.1.9", name: "Samsung TV" }] };

test("a TV is announced once, again only after it left, and never while the panel shows it", () => {
  const w = watcher();
  assert.deepEqual(w.check(TV), ["Samsung TV wants to connect"]);
  assert.deepEqual(w.after(20, TV), []);
  assert.deepEqual(w.after(20, GONE), []);
  assert.deepEqual(w.after(20, TV), [], "the host dropped off, the TV never left");
  w.after(20);
  assert.deepEqual(w.after(20, TV, true), []);
  assert.deepEqual(w.after(20, TV), [], "seen in the panel");
});

test("a host is announced as offline once, after a minute away", () => {
  const w = watcher();
  for (let i = 0; i < 5; i++) assert.deepEqual(w.after(20, GONE), [], "never seen online");
  w.after(20);
  const notices = [20, 20, 20, 20, 20, 20].map((s) => w.after(s, GONE).length);
  assert.deepEqual(notices, [0, 0, 0, 1, 0, 0]);
  assert.deepEqual(w.after(20), [], "no notice when it is back");
});

test("sleep and an unreachable sync server do not count as the host being away", () => {
  const w = watcher();
  w.check();
  assert.deepEqual(w.after(8 * 3600, GONE), [], "first answer after sleep");
  assert.deepEqual(w.after(20), []);
  w.after(20, GONE);
  assert.deepEqual(w.after(300, GONE), [], "failed checks in between");
  assert.deepEqual([20, 20, 20].map((s) => w.after(s, GONE).length), [0, 0, 1], "a full minute of answers");
});

test("another host starts from nothing", () => {
  const w = watcher();
  w.check();
  for (let i = 0; i < 5; i++) assert.deepEqual(w.after(20, { ...GONE, id: "nas" }), []);
});
