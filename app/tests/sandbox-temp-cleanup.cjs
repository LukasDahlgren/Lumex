const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const sandboxModule = path.join(dist, "main/windows-media-sandbox.js");

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-temp-cleanup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Runs `script` in its own process, with `root` as its temp folder. */
function run(root, script) {
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
    env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root, LUMEX_DATA_DIR: path.join(root, "data") },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function folder(root, name, ageMs = 0) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
  fs.writeFileSync(path.join(dir, "media-tool.exe"), "x");
  const time = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, time, time);
  return dir;
}

const probes = (root) => fs.readdirSync(root).filter((name) => name.startsWith("lumex-probe-"));

for (const [name, cleanup] of [["during an unfinished cleanup", "s.cleanup();"], ["before cleanup starts", ""]]) {
  test(`exiting ${name} leaves no media sandbox workspace`, (t) => {
    const root = tempRoot(t);
    const workspace = run(root, `
      const s = require(${JSON.stringify(sandboxModule)}).prepareWindowsMediaSandbox(process.execPath, []);
      require("node:fs").writeFileSync(require("node:path").join(s.workspace, "media-tool.exe"), "x");
      require("node:fs").writeSync(1, s.workspace);
      ${cleanup}
      process.exit(0);`);
    assert.match(path.basename(workspace), /^lumex-probe-\d+-/);
    assert.deepEqual(probes(root), []);
  });
}

test("the startup sweep removes only abandoned media sandbox workspaces", async (t) => {
  const root = tempRoot(t);
  const { sweepStaleWindowsWorkspaces } = require(sandboxModule);
  const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;
  const day = 24 * 60 * 60 * 1000;
  folder(root, `lumex-probe-${dead}-AAAAAA`);
  folder(root, `lumex-probe-${dead}-BBBBBB.stale`);
  const outside = folder(root, "outside");
  const kept = [
    `lumex-probe-${process.ppid}-CCCCCC`, // Its owner still runs.
    "lumex-probe-DDDDDD", // An older build may still use it.
    "lumex-probe-safety-EEEEEE", // Not a workspace.
  ];
  for (const name of kept) folder(root, name);
  // Windows junctions need no privilege; elsewhere the type is ignored.
  fs.symlinkSync(outside, path.join(root, `lumex-probe-${dead}-FFFFFF`), "junction");

  assert.equal(await sweepStaleWindowsWorkspaces(root), 2);
  assert.deepEqual(probes(root).sort(), [...kept, `lumex-probe-${dead}-FFFFFF`].sort());
  assert.ok(fs.existsSync(path.join(outside, "media-tool.exe")), "a link's target is untouched");

  // Without an owner in the name, age decides. The clock moves because a creation time cannot be set.
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 2 * day);
  assert.equal(await sweepStaleWindowsWorkspaces(root), 1);
  assert.ok(!fs.existsSync(path.join(root, "lumex-probe-DDDDDD")));
});

test("the sweep leaves a folder whole while a program runs from it", {
  skip: process.platform !== "win32" && "Windows file locking",
}, async (t) => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const root = tempRoot(t);
  const { sweepStaleWindowsWorkspaces } = require(sandboxModule);
  const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;
  const dir = folder(root, `lumex-probe-${dead}-AAAAAA`);
  const tool = path.join(dir, "media-tool.exe");
  fs.copyFileSync(process.execPath, tool);
  const proc = spawn(tool, ["-e", "console.log('up'); setTimeout(() => {}, 30000)"], { cwd: dir, windowsHide: true });
  await once(proc.stdout, "data");
  try {
    assert.equal(await sweepStaleWindowsWorkspaces(root), 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["media-tool.exe", "tmp"]);
  } finally {
    const closed = once(proc, "close");
    proc.kill();
    await closed;
  }
  assert.equal(await sweepStaleWindowsWorkspaces(root), 1);
});

test("quitting before the Mac player reports its exit leaves no private folder", {
  skip: process.platform !== "darwin" && "macOS native player",
}, (t) => {
  const root = tempRoot(t);
  const left = run(root, `
    const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
    const { EventEmitter } = require("node:events");
    cp.spawn = () => Object.assign(new EventEmitter(), { pid: 0, exitCode: null, signalCode: null, stderr: null, kill() {}, unref() {} });
    const { NativePlayerSession } = require(${JSON.stringify(path.join(dist, "main/native-mac-player.js"))});
    const dir = fs.mkdtempSync("/tmp/gw-test-");
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    const session = new NativePlayerSession(path.join(dir, "s"), "http://127.0.0.1:41234/stream/t/m.mp4", "Movie", 0);
    session.on("error", (error) => { throw error; });
    const homes = () => fs.readdirSync(${JSON.stringify(root)}).filter((name) => name.startsWith("lumex-player-home-")).length;
    setTimeout(() => { session.kill(); fs.writeSync(1, String(homes())); process.exit(0); }, 200);`);
  assert.equal(left, "1", "the folder still exists when Lumex quits");
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith("lumex-player-home-")), []);
});
