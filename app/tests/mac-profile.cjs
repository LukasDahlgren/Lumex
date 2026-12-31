const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { macProfileEnabled, startMacProfile, gpuUtilization } = require(path.join(dist, "main/mac-profile.js"));
const { updateLabsSettings } = require(path.join(dist, "main/labs.js"));
updateLabsSettings({ diagnostics: true });
const { tracePlayback, markPlaybackRequested } = require(path.join(dist, "main/playback-trace.js"));
const turn = () => new Promise(setImmediate);

test("only the exact macOS profiling flag enables the sampler", () => {
  assert.equal(macProfileEnabled("darwin", ["electron", ".", "--profile-mac"]), true);
  assert.equal(macProfileEnabled("darwin", ["--trace-playback", "--profile-mac=0"]), false);
  assert.equal(macProfileEnabled("win32", ["--profile-mac"]), false);
  assert.equal(macProfileEnabled("linux", ["--profile-mac"]), false);
  assert.deepEqual(gpuUtilization('"Device Utilization %"=0,"Renderer Utilization %"=90,"Device Utilization %"=43'), [0, 43]);
  assert.deepEqual(gpuUtilization('unavailable'), []);
});

function snapshot(pid = 42) {
  return { electron: [{ pid, type: "Browser", cpu: { idleWakeupsPerSecond: 7 } }],
    thermal: "nominal", onBattery: false, streamPid: null, players: [],
    driveReadBytesPerSec: 123, prefetchBytes: 456 };
}

test("two second profiling separates idle, playing and paused, filters data, and stops cleanly", async t => {
  const state = snapshot();
  const rows = [];
  let tick;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(global, "setInterval", (callback, ms) => {
    assert.equal(ms, 2000);
    tick = callback;
    return { unref() {} };
  });
  const calls = [];
  const read = async (command, args) => {
    if (command === "/usr/sbin/ioreg") return '"Device Utilization %"=20';
    assert.equal(command, "/bin/ps");
    calls.push(args.at(-1));
    return "42 1000 0:00.10\n44 3000 0:00.20\n43 2000 0:00." + (now >= 4000 ? "50" : "10");
  };
  const stop = startMacProfile(() => state, line => rows.push(JSON.parse(line)), read);
  t.after(stop);
  await turn();
  assert.equal(rows[1].phase, "idle");
  assert.equal(rows[1].cpuPct, null);
  assert.equal(rows[1].processes.length, 1);
  markPlaybackRequested();
  tracePlayback("Play requested");
  tracePlayback("stream GET /private/path/secret.mkv");
  now = 740;
  tracePlayback("player hold: startup released (ready) after 385ms; syncWait 122ms; cancels 1 (resize); buffer 10.1s");
  tracePlayback("frames dropped=3 decoder-dropped=2 delayed=1");
  const release = rows.find(row => row.event === "released");
  assert.equal(release.sincePlayMs, 740);
  assert.equal(release.holdMs, 385);
  assert.equal(release.renderWaitMs, 122);
  assert.equal(release.renderRestarts, 1);
  assert.equal(release.lastRestart, "resize");
  assert.equal(rows.at(-1).delayed, 1);
  state.streamPid = 44;
  state.players.push({ phase: "playing", pid: 43, getStats: async () => ({
    "hwdec-current": "videotoolbox", "frame-drop-count": 3, "video-format": "/private/secret.mkv",
    "video-target-params/gamma": "pq", "sub-hdr-peak": 164, "image-subs-hdr-peak": 164,
    "vo-passes-avg-ms": 6.12, "vo-passes-summary": "debanding:0.45ms, gamut map (perceptual):2.70ms",
    "media-title": "secret", "display-fps": "secret", "avsync": 0.003,
  }) });
  now = 2000;
  await tick();
  assert.equal(rows.at(-1).cpuPct, null, "new processes still need a baseline");
  now = 4000;
  await tick();
  const sample = rows.at(-1);
  assert.equal(sample.phase, "playing");
  assert.deepEqual(sample.systemGpuPct, [20]);
  assert.equal(sample.video["hwdec-current"], "videotoolbox");
  assert.equal(sample.video["video-target-params/gamma"], "pq");
  assert.equal(sample.video["image-subs-hdr-peak"], 164);
  assert.equal(sample.video["sub-hdr-peak"], 164);
  assert.equal(sample.video["vo-passes-avg-ms"], 6.12);
  assert.equal(sample.video["vo-passes-summary"], "debanding:0.45ms, gamut map (perceptual):2.70ms");
  assert.equal(sample.rssKiB, 6000);
  assert.equal(sample.cpuPct, 20);
  assert.equal(sample.processes[0].wakeupsPerSec, 7);
  assert.equal(sample.processes[1].role, "player");
  assert.equal(sample.driveReadBytesPerSec, 123);
  assert.equal(sample.prefetchBytes, 456);
  state.players[0].phase = "paused";
  state.players[0].getStats = async () => { throw Error("secret"); };
  now = 6000;
  await tick();
  assert.equal(rows.at(-1).video, null);
  assert.equal(rows.at(-1).missingStats, true);
  now = 8000;
  await tick();
  stop();
  const count = rows.length;
  await tick();
  tracePlayback("Play requested");
  stop();
  assert.equal(rows.length, count);
  assert.equal(rows.at(-1).event, "stop");
  const summaries = rows.filter(row => row.event === "summary");
  assert.deepEqual(summaries.map(row => row.phase), ["idle", "playing", "paused"]);
  assert.equal(summaries[1].meanCpuPct, 20);
  assert.equal(summaries[2].meanCpuPct, null, "a transition sample is not steady-state CPU");
  assert.doesNotMatch(JSON.stringify(rows), /secret/);
  assert.deepEqual(calls, ["42", "42,43,44", "42,43,44", "42,43,44", "42,43,44"]);
});

test("native stats and subtitle brightness share the libmpv event pump without a window", {
  skip: process.platform !== "darwin",
}, async t => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { resolveLibmpvPrefix } = await import("../scripts/build-mac-player.mjs");
  const { prefix } = resolveLibmpvPrefix();
  const fixture = path.resolve(__dirname, "../fixtures/development-60s.mp4");
  if (!fs.existsSync(fixture) || !fs.existsSync(path.join(prefix, "lib/libmpv.dylib"))) {
    return t.skip("Requires the local video fixture and macOS libmpv");
  }
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lumex-stats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, "stats");
  execFileSync("xcrun", ["clang", "-fobjc-arc", "-fblocks", "-framework", "Cocoa", "-framework", "QuartzCore",
    "-I" + prefix + "/include", "-L" + prefix + "/lib", "-lmpv", path.join(__dirname, "native-mac-stats.m"), "-o", binary]);
  execFileSync(binary, [fixture], { timeout: 10000 });
});

test("in-flight reads do not overlap or log after shutdown", async t => {
  let tick, finish;
  t.mock.method(global, "setInterval", cb => { tick = cb; return { unref() {} }; });
  const wait = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  const rows = [];
  const stop = startMacProfile(() => { calls++; return snapshot(); }, line => rows.push(JSON.parse(line)), () => wait);
  t.after(stop);
  await tick();
  assert.equal(calls, 1);
  stop();
  finish("");
  await turn();
  assert.deepEqual(rows.map(row => row.event), ["start", "stop"]);
});

test("real macOS sampler reads the current PID without a player or window", { skip: process.platform !== "darwin" }, async t => {
  const row = await new Promise(resolve => {
    const stop = startMacProfile(() => snapshot(process.pid), line => {
      const row = JSON.parse(line);
      if (row.event !== "start") resolve(row);
    });
    t.after(stop);
  });
  assert.equal(row.event, "sample");
  assert.ok(row.rssKiB > 0);
  assert.equal(row.processes[0].pid, process.pid);
  assert.ok(Array.isArray(row.systemGpuPct));
});
