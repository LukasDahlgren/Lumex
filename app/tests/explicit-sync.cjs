const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const repo = path.resolve(__dirname, "../..");

function loadModule(filename, mocks) {
  const exports = {};
  const requireFromModule = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    exports, require: (name) => name in mocks ? mocks[name] : requireFromModule(name),
    Buffer, setTimeout, clearTimeout, setInterval, clearInterval, process,
  }, { filename });
  return exports;
}

test("library reads cannot request a Drive scan through a legacy refresh flag", async () => {
  const handlers = new Map();
  const snapshot = { files: [], syncedAt: null, space: null };
  let scans = 0;
  const ipc = loadModule(path.join(dist, "main/ipc.js"), {
    electron: { ipcMain: { handle: (name, fn) => handlers.set(name, fn) } },
    "./config": { getResolvedBins: () => ({}), REMOTE: "fixture:" },
    "./store": { getLibrarySnapshot: () => snapshot, getLocalLibraryItemsWithStatus: () => [] },
    "./media": { getPendingProbeCount: () => 0, getPendingPosterCount: () => 0 },
    "./rclone": { syncLibraryFromDrive: async () => { scans++; return snapshot; }, getStreamPort: () => 0, isStreamServerRunning: () => false },
    "./cloud-sync": {}, "./jobs": {}, "./updater": {}, "./player": {},
    "./hdr": {}, "./hdr-prompt": {}, "./folders": {}, "./playback-trace": { tracePlayback() {}, markPlaybackRequested() {} },
  });
  ipc.registerIpcHandlers(() => null, () => {});
  for (const argument of [undefined, false, true, "true", {}]) {
    const response = await handlers.get("lumex:getLibrary")(null, argument);
    assert.equal(response.fromCache, true);
  }
  assert.equal(scans, 0);
  assert.equal((await handlers.get("lumex:syncDrive")(null)).fromCache, false);
  assert.equal(scans, 1);
});

test("concurrent explicit scans share one operation and a later request can retry", async () => {
  const commands = [];
  let fail = false;
  const api = loadModule(path.join(dist, "main/rclone.js"), {
    child_process: { spawn: (_bin, args) => {
      commands.push(args[0]);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(args[0] === "lsjson" ? "[]" : "{}"));
        proc.emit("close", fail ? 1 : 0);
      });
      return proc;
    } },
    "./config": { getResolvedBins: () => ({ rclone: "mock" }), utcNowIso: () => "fixture" },
    "./sync-events": {},
    "./drive-trace": { traceDrive() {} },
    "./diagnostic-log": { diagnosticLog() {} },
    "./playback-trace": { tracePlayback() {}, markPlaybackRequested() {} },
    "./store": { setLibrarySnapshot: (files) => ({ files }) },
  });
  const first = api.syncLibraryFromDrive();
  assert.equal(api.syncLibraryFromDrive(), first);
  await first;
  assert.deepEqual(commands, ["lsjson", "about"]);
  fail = true;
  await assert.rejects(api.syncLibraryFromDrive());
  fail = false;
  await api.syncLibraryFromDrive();
  assert.deepEqual(commands, ["lsjson", "about", "lsjson", "lsjson", "about"]);
});
