// Choosing the computer to stream from: the order, falling back, moving back up, and waking the first choice.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { waitFor } = require("./helpers/wait-for.cjs");
const { RemoteHostPicker } = require("../dist/main/remote-host-auto");

const PC = "https://pc.example";
const MAC = "https://mac.example";
const PC_MACS = ["3c:22:fb:01:0a:ff"];
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in for RemoteHostManager: `up` holds the hosts that answer. */
function setup(t, { up = [], active = "", hosts = [PC, MAC], stored, timings, ...over } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-host-auto-"));
  const file = path.join(dir, "remote-host-auto.json");
  if (stored) fs.writeFileSync(file, JSON.stringify(stored));
  const world = {
    up: new Set(up), refuses: new Set(), forgotten: new Set(), busy: false, inUse: false, macs: [], wakeSent: true,
    active, status: active ? "connecting" : "off", lastSyncedAt: null, log: [], wakes: [], checks: 0,
  };
  const state = () => ({
    enabled: Boolean(world.active), url: world.active, status: world.status, connected: world.status === "connected",
    lastSyncedAt: world.lastSyncedAt,
    savedHosts: hosts.filter((url) => url !== world.active).map((url) => ({ url, hostLabel: url.slice(8), remembered: !world.forgotten.has(url), lastConnectedAt: null })),
  });
  const setStatus = (status) => {
    world.status = status;
    if (status === "connected") world.lastSyncedAt = "2026-01-01T00:00:00Z";
    picker.noteState(state());
  };
  const picker = new RemoteHostPicker({
    file: () => file,
    getState: state,
    check: async (url) => { world.checks += 1; return world.up.has(url); },
    connect: async (url) => {
      world.log.push(url);
      world.active = url;
      world.lastSyncedAt = null;
      setStatus("connecting");
      await settle(2);
      setStatus(world.up.has(url) && !world.refuses.has(url) ? "connected" : "signed-out");
    },
    disconnect: async () => {
      world.log.push("local");
      world.active = "";
      world.lastSyncedAt = null;
      setStatus("off");
    },
    isBusy: () => world.busy,
    isInUse: () => world.inUse,
    findMacs: async () => world.macs,
    wake: async (macs) => { world.wakes.push(macs); return world.wakeSent; },
    onChange: () => {},
    timings: { graceMs: 80, hurryMs: 5, checkMs: 10, idleMs: 15, hurryForMs: 40, skipMs: 100, wakeWithinMs: 200, wakeAgainMs: 10_000, ...timings },
    ...over,
  });
  t.after(() => { picker.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { world, picker, setStatus, saved: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("the first choice is used when it answers, without being asked to", async (t) => {
  const { world, picker } = setup(t, { up: [PC, MAC] });
  picker.start();
  await waitFor(() => world.status === "connected");
  await settle();
  assert.deepEqual(world.log, [PC]);
  assert.deepEqual(picker.view(), { enabled: true, order: [PC, MAC], wake: true, canWake: false });
});

test("the fallback is used while the first choice is away, and left again when it is back", async (t) => {
  const { world, picker } = setup(t, { up: [MAC] });
  picker.start();
  await waitFor(() => world.status === "connected");
  assert.equal(world.active, MAC);
  world.up.add(PC);
  await waitFor(() => world.active === PC && world.status === "connected");
  assert.deepEqual(world.log, [MAC, PC]);
});

test("this computer's own library is the last resort, until a host answers", async (t) => {
  const { world, picker, setStatus } = setup(t, { active: PC });
  picker.start();
  await settle();
  assert.deepEqual(world.log, [], "still connecting");
  setStatus("reconnecting");
  await waitFor(() => world.log.includes("local"));
  await settle();
  assert.deepEqual(world.log, ["local"]);
  world.up.add(MAC);
  await waitFor(() => world.active === MAC);
});

test("a short interruption does not switch, a long one does", async (t) => {
  const { world, picker, setStatus } = setup(t, { up: [PC, MAC] });
  picker.start();
  await waitFor(() => world.status === "connected");
  setStatus("reconnecting");
  await settle(30);
  setStatus("connected");
  await settle(120);
  assert.deepEqual(world.log, [PC]);
  world.up.delete(PC);
  setStatus("host-off");
  await waitFor(() => world.active === MAC && world.status === "connected");
  assert.deepEqual(world.log, [PC, MAC]);
});

test("nothing switches while a movie plays", async (t) => {
  const { world, picker, setStatus } = setup(t, { up: [MAC] });
  picker.start();
  await waitFor(() => world.status === "connected");
  world.busy = true;
  world.up.add(PC);
  setStatus("reconnecting");
  await settle(150);
  assert.deepEqual(world.log, [MAC]);
  world.busy = false;
  await waitFor(() => world.active === PC);
});

test("a movie started during the check stops the switch", async (t) => {
  let answer;
  const { world, picker } = setup(t, { check: () => new Promise((resolve) => { answer = resolve; }) });
  picker.start();
  await waitFor(() => answer);
  world.busy = true;
  answer(true);
  await settle();
  assert.deepEqual(world.log, []);
});

test("a host that needs its password or refuses the sign-in is passed over", async (t) => {
  const { world, picker } = setup(t, { up: [PC, MAC] });
  world.refuses.add(PC);
  picker.start();
  await waitFor(() => world.active === MAC && world.status === "connected");
  await settle(40);
  assert.deepEqual(world.log, [PC, MAC], "not tried again at once");

  const other = setup(t, { up: [PC, MAC] });
  other.world.forgotten.add(PC);
  other.picker.start();
  await waitFor(() => other.world.status === "connected");
  await settle();
  assert.deepEqual(other.world.log, [MAC]);
});

test("the order can be changed, new hosts go last, and forgotten ones leave", async (t) => {
  const hosts = [PC, MAC];
  const { world, picker, saved, setStatus } = setup(t, { up: [PC, MAC], hosts });
  picker.start();
  await waitFor(() => world.status === "connected");
  picker.set({ order: [MAC, "https://unknown.example"] });
  await waitFor(() => world.active === MAC && world.status === "connected");
  assert.deepEqual(saved().order, [MAC, PC]);
  hosts.push("https://new.example");
  setStatus("connected");
  assert.deepEqual(picker.view().order, [MAC, PC, "https://new.example"]);
  hosts.splice(hosts.indexOf(PC), 1);
  setStatus("connected");
  assert.deepEqual(saved().order, [MAC, "https://new.example"]);
});

test("choosing by hand ends the automatic choice, also across restarts", async (t) => {
  const { world, picker, saved } = setup(t, { up: [MAC] });
  picker.start();
  await waitFor(() => world.status === "connected");
  picker.chooseByHand();
  world.up.add(PC);
  await settle();
  assert.deepEqual(world.log, [MAC]);
  assert.equal(saved().enabled, false);
  const next = setup(t, { up: [PC], stored: saved() });
  next.picker.start();
  await settle();
  assert.deepEqual(next.world.log, []);
  next.picker.set({ enabled: true });
  await waitFor(() => next.world.active === PC);
});

test("the first choice is woken when Lumex is opened, once, and only then", async (t) => {
  const { world, picker, saved } = setup(t, { up: [PC] });
  world.macs = [{ url: PC, macs: PC_MACS }, { url: "https://stranger.example", macs: PC_MACS }];
  picker.start();
  await waitFor(() => picker.view().canWake);
  assert.deepEqual(saved().macs, { [PC]: PC_MACS });

  const next = setup(t, { up: [MAC], stored: saved() });
  next.picker.start();
  await waitFor(() => next.world.status === "connected");
  await settle();
  assert.deepEqual(next.world.wakes, [], "a computer that went to sleep is left alone");
  next.picker.noteUse();
  await waitFor(() => next.world.wakes.length);
  next.picker.noteUse();
  await settle();
  assert.deepEqual(next.world.wakes, [PC_MACS]);
  next.world.up.add(PC);
  await waitFor(() => next.world.active === PC);

  const off = setup(t, { stored: { ...saved(), wake: false } });
  off.picker.start();
  off.picker.noteUse();
  await settle();
  assert.deepEqual(off.world.wakes, []);
});

test("a wake-up nobody could send is tried again while Lumex was just opened", async (t) => {
  const { world, picker } = setup(t, { stored: { order: [PC, MAC], macs: { [PC]: PC_MACS } } });
  world.wakeSent = false;
  world.inUse = true;
  picker.start();
  await waitFor(() => world.wakes.length >= 2);
  world.wakeSent = true;
  await settle(30);
  const sent = world.wakes.length;
  await settle(30);
  assert.equal(world.wakes.length, sent);
});

test("looking again by hand says whether it woke the first choice", async (t) => {
  const { world, picker } = setup(t, { stored: { order: [PC, MAC], macs: { [PC]: PC_MACS } } });
  picker.start();
  await settle();
  assert.deepEqual(world.wakes, []);
  assert.equal(await picker.checkNow(), true);
  world.up.add(PC);
  assert.equal(await picker.checkNow(), false);
  assert.equal(world.active, PC);
});
