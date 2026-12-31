const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { windowsProfileEnabled, startWindowsProfile, aggregateGpu, createWindowsProbe } = require(path.join(dist, "main/windows-profile.js"));
const { updateLabsSettings } = require(path.join(dist, "main/labs.js"));
updateLabsSettings({ diagnostics: true });
const { summarizeVoPasses } = require(path.join(dist, "main/profile-sampler.js"));
const { tracePlayback, markPlaybackRequested } = require(path.join(dist, "main/playback-trace.js"));
const turn = () => new Promise(setImmediate);

test("only the exact Windows profiling flag enables the sampler", () => {
  assert.equal(windowsProfileEnabled("win32", ["electron", ".", "--dev-playback", "--profile-windows"]), true);
  assert.equal(windowsProfileEnabled("win32", ["--profile-windows=0"]), false);
  assert.equal(windowsProfileEnabled("win32", ["--profile-mac"]), false);
  assert.equal(windowsProfileEnabled("darwin", ["--profile-windows"]), false);
});

test("GPU use is the busiest engine per process and per adapter", () => {
  const { perPid, adapters } = aggregateGpu([
    [10, "0x0_0xA_0_0", "3D", 30], [10, "0x0_0xA_0_0", "3D", 5], [10, "0x0_0xA_0_3", "VideoDecode", 50],
    [11, "0x0_0xA_0_0", "3D", 40], [12, "0x0_0xB_0_0", "3D", 7],
    [13, "../secret", "3D", 99], [14, "0x0_0xA_0_0", "<script>", 99], ["15", "0x0_0xA_0_0", "3D", 1], [16, "0x0_0xA_0_0", "3D", -1],
  ]);
  assert.deepEqual(perPid.get(10), { gpuPct: 50, gpuEngines: { "3D": 35, VideoDecode: 50 } });
  assert.equal(perPid.get(11).gpuPct, 40);
  assert.deepEqual([...perPid.keys()].sort(), [10, 11, 12]);
  assert.deepEqual(adapters, [75, 7], "3D on adapter A is 30 + 5 + 40");
  assert.deepEqual(aggregateGpu(undefined), { perPid: new Map(), adapters: [] });
});

test("vo-passes keeps the macOS summary format and drops unsafe characters", () => {
  const stats = summarizeVoPasses({ fresh: [
    { desc: "scale (ewa_lanczossharp)", avg: 4_000_000 },
    { desc: "C:\\private\\secret.mkv <x>", avg: 1_000_000 },
    { desc: "debanding", last: 500_000 },
    { desc: "skipped", avg: "nope" },
  ], redraw: [{ desc: "ignored", avg: 9e9 }] });
  assert.equal(stats["vo-passes-avg-ms"], 5.5);
  assert.equal(stats["vo-passes-summary"], "scale (ewa_lanczossharp):4.00ms, C:privatesecret.mkv x:1.00ms, debanding:0.50ms");
  assert.deepEqual(summarizeVoPasses(null), {});
  assert.deepEqual(summarizeVoPasses({ fresh: [] }), {});
});

function reply(seq, { cpu = 0, gpu, switches = 0, extra = [] } = {}) {
  return JSON.stringify({ seq, processes: [
    { pid: 42, kind: "app", cpuMs: 1000 + cpu, wsKiB: 2000, privateWsKiB: 900, privateKiB: 1500, threads: 9, ctxSwitches: 100 + switches },
    { pid: 43, kind: "app", cpuMs: 500 + cpu * 2, wsKiB: 4000, privateWsKiB: 3000, privateKiB: 3500, threads: 30, ctxSwitches: 50 },
    { pid: 7, kind: "dwm", cpuMs: 9000 + cpu, wsKiB: 100000, privateWsKiB: 1, privateKiB: 1, threads: 20, ctxSwitches: 10 + switches },
    { pid: 99, kind: "self", cpuMs: 30, wsKiB: 50000, privateWsKiB: 1, privateKiB: 1, threads: 12, ctxSwitches: 1 },
    { pid: 500, kind: "app", cpuMs: 1, wsKiB: 1, privateWsKiB: 1, privateKiB: 1, threads: 1, ctxSwitches: 1 },
    ...extra,
  ], ...(gpu ? { gpu } : {}) });
}

test("the probe rates context switches and dwm, and ignores stale or unrequested replies", async () => {
  let now = 0;
  const replies = [];
  const probe = createWindowsProbe(async (line) => {
    assert.match(line, /^\d+\|[\d,]+$/);
    return replies.shift()(Number(line.split("|")[0]));
  }, () => now);
  replies.push(seq => reply(seq));
  const first = await probe([42, 43]);
  assert.deepEqual([...first.processes.keys()], [42, 43], "PIDs Lumex did not ask about stay out");
  assert.equal(first.processes.get(42).rssKiB, 2000);
  assert.equal(first.processes.get(42).extra.ctxSwitchesPerSec, null);
  assert.equal(first.processes.get(42).extra.gpuPct, null, "no GPU delta on the first reply");
  assert.equal(first.system.dwm.cpuPct, null);
  now = 2000;
  replies.push(seq => reply(seq, { cpu: 200, switches: 400, gpu: [[43, "0x0_0xA_0_0", "3D", 12.5], [7, "0x0_0xA_0_0", "3D", 2]] }));
  const second = await probe([42, 43]);
  assert.equal(second.at, 2000);
  assert.equal(second.processes.get(42).extra.ctxSwitchesPerSec, 200);
  assert.equal(second.processes.get(42).extra.gpuPct, 0);
  assert.equal(second.processes.get(43).extra.gpuPct, 12.5);
  assert.deepEqual(second.processes.get(43).extra.gpuEngines, { "3D": 12.5 });
  assert.deepEqual(second.system.dwm, { cpuPct: 10, ctxSwitchesPerSec: 200, rssKiB: 100000, gpuPct: 2 });
  assert.equal(second.system.profilerCpuPct, 0);
  assert.deepEqual(second.system.systemGpuPct, [14.5]);
  now = 4000;
  replies.push(seq => reply(seq - 1));
  const stale = await probe([42]);
  assert.equal(stale.processes.size, 0, "a late reply to an earlier request is not used");
  replies.push(() => "not json");
  assert.equal((await probe([42])).processes.size, 0);
});

test("two second Windows profiling logs players, launchers and stats without paths", async t => {
  let tick;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(global, "setInterval", (callback, ms) => {
    assert.equal(ms, 2000);
    tick = callback;
    return { unref() {} };
  });
  const rows = [];
  const requested = [];
  let cpu = 0;
  const state = { electron: [{ pid: 42, type: "Browser", cpu: {} }], players: [], streamPid: null,
    thermal: "unknown", onBattery: false, driveReadBytesPerSec: 1, prefetchBytes: 2 };
  const stop = startWindowsProfile(() => state, line => rows.push(JSON.parse(line)), async (line) => {
    const [seq, pids] = line.split("|");
    requested.push(pids);
    return JSON.stringify({ seq: Number(seq), processes: pids.split(",").map(pid => ({
      pid: Number(pid), kind: "app", cpuMs: Number(pid) === 43 ? 100 + cpu : 100, wsKiB: 1000, privateWsKiB: 1, privateKiB: 1, threads: 1, ctxSwitches: 1,
    })) });
  });
  t.after(stop);
  await turn();
  assert.equal(rows[1].phase, "idle");
  state.players.push({ pid: 43, launcherPid: 44, phase: "playing", getStats: async () => ({
    "hwdec-current": "d3d11va", "video-format": "C:\\Users\\secret.mkv", "vo-passes-avg-ms": 3.2,
  }) });
  markPlaybackRequested();
  tracePlayback("Play requested");
  tracePlayback("player hold: startup released (ready) after 410ms; frame drawn 90ms after first playback-restart; buffer 3.4s");
  const release = rows.find(row => row.event === "released");
  assert.equal(release.holdMs, 410);
  assert.equal(release.frameDrawAfterRestartMs, 90);
  assert.equal(release.bufferSec, 3.4);
  now = 2000;
  await tick();
  now = 4000;
  cpu = 400;
  await tick();
  const sample = rows.at(-1);
  assert.deepEqual(sample.processes.map(p => p.role), ["Browser", "player", "player-launcher"]);
  assert.equal(sample.processes[1].cpuPct, 20);
  assert.equal(sample.cpuPct, 20);
  assert.equal(sample.rssKiB, 3000);
  assert.equal(sample.video["hwdec-current"], "d3d11va");
  assert.equal(sample.video["vo-passes-avg-ms"], 3.2);
  stop();
  assert.equal(rows.at(-1).event, "stop");
  assert.deepEqual(requested, ["42", "42,43,44", "42,43,44"]);
  assert.doesNotMatch(JSON.stringify(rows), /secret/);
});

test("real Windows probe reads this process, dwm and the probe itself", { skip: process.platform !== "win32", timeout: 60_000 }, async t => {
  const rows = [];
  await new Promise(resolve => {
    const stop = startWindowsProfile(() => ({ electron: [{ pid: process.pid, type: "Browser", cpu: {} }], players: [], streamPid: null,
      thermal: "unknown", onBattery: false, driveReadBytesPerSec: 0, prefetchBytes: 0 }), line => {
      const row = JSON.parse(line);
      if (row.event !== "sample") return;
      rows.push(row);
      if (rows.length === 2) { stop(); resolve(); }
    });
    t.after(stop);
  });
  const row = rows.at(-1);
  assert.equal(row.processes[0].pid, process.pid);
  assert.ok(row.processes[0].rssKiB > 0);
  assert.ok(row.processes[0].cpuPct !== null);
  assert.ok(row.processes[0].threads > 0);
  assert.ok(Array.isArray(row.systemGpuPct));
  assert.ok(row.dwm && row.dwm.rssKiB > 0);
});
