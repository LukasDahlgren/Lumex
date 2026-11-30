const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, "../dist");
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
    "./hdr": {}, "./hdr-prompt": {}, "./folders": {}, "./playback-trace": { tracePlayback() {} },
  });
  ipc.registerIpcHandlers(() => null, () => {});
  for (const argument of [undefined, false, true, "true", {}]) {
    const response = await handlers.get("gwatch:getLibrary")(null, argument);
    assert.equal(response.fromCache, true);
  }
  assert.equal(scans, 0);
  assert.equal((await handlers.get("gwatch:syncDrive")(null)).fromCache, false);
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
    "./playback-trace": { tracePlayback() {} },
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

test("Windows CLI cache misses never invoke rclone unless refresh is explicit", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-explicit-sync-"));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("gwatch-explicit-sync-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "windows", "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const filename of ["_gcommon.ps1", "gls.ps1"]) fs.copyFileSync(path.join(repo, "windows/bin", filename), path.join(bin, filename));
  const script = `
$ErrorActionPreference = 'Stop'
. (Join-Path $env:TEST_BIN '_gcommon.ps1')
$global:reads = 0
function rclone { $global:reads++; $global:LASTEXITCODE = 0; '[{"Path":"Movie.mkv","Size":100}]' }
$null = Pick-Movie -Query 'Movie'
if ($global:reads -ne 0) { throw 'Empty cache scanned Drive' }
Set-Content -LiteralPath (Get-LibraryCachePath) -Value 'broken json'
$null = Pick-Movie -Query 'Movie'
if ($global:reads -ne 0) { throw 'Corrupt cache scanned Drive' }
& (Join-Path $env:TEST_BIN 'gls.ps1')
if ($global:reads -ne 0) { throw 'Default gls scanned Drive' }
$result = Pick-Movie -Query 'Movie' -Refresh
if ($result -ne 'Movie.mkv' -or $global:reads -ne 1) { throw 'Explicit refresh did not scan exactly once' }
$null = Pick-Movie -Query 'Movie'
if ($global:reads -ne 1) { throw 'Cached lookup scanned Drive' }
& (Join-Path $env:TEST_BIN 'gls.ps1')
if ($global:reads -ne 1) { throw 'Cached gls scanned Drive' }
& (Join-Path $env:TEST_BIN 'gls.ps1') --refresh
if ($global:reads -ne 2) { throw 'Explicit gls refresh did not scan exactly once' }
`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 20_000, env: { ...process.env, TEST_BIN: bin },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
});

test("POSIX movie selection scans only with an explicit refresh", (t) => {
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
  if (!fs.existsSync(bash)) return t.skip("bash is not available");
  const script = `
source "$TEST_COMMON"
read_cached_movies() { return 0; }
sync_library_cache() { echo 'Unexpected automatic scan' >&2; return 99; }
if pick_movie Movie 0; then exit 10; fi
sync_library_cache() { printf '%s\\n' Movie.mkv; }
test "$(pick_movie Movie 1)" = Movie.mkv
read_cached_movies() { printf '%s\\n' Cached.mkv; }
test "$(pick_movie Cached 0)" = Cached.mkv
`;
  const result = spawnSync(bash, ["-c", script], {
    encoding: "utf8", windowsHide: true, timeout: 10_000,
    env: { ...process.env, TEST_COMMON: path.join(repo, "macos/bin/_gcommon.sh").replace(/\\/g, "/") },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.doesNotMatch(result.stderr, /Unexpected automatic scan/);
});

test("POSIX gls reads cache by default and refreshes only on request", (t) => {
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
  const python = process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || "", "Programs/Python/Python313/python.exe") : "/usr/bin/python3";
  if (!fs.existsSync(bash) || !fs.existsSync(python)) return t.skip("bash and Python are required");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-gls-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("gwatch-gls-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "macos", "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const filename of ["_gcommon.sh", "gls"]) fs.copyFileSync(path.join(repo, "macos/bin", filename), path.join(bin, filename));
  const script = `
set -e
python3() { "$TEST_PYTHON" "$@"; }
rclone() { echo call >>"$TEST_ROOT/reads"; printf '%s\\n' '[{"Path":"Shows/Movie.mkv","Size":100}]'; }
export -f python3 rclone
bash "$TEST_BIN/gls"
test ! -f "$TEST_ROOT/reads"
bash "$TEST_BIN/gls" --refresh
test "$(wc -l < "$TEST_ROOT/reads")" -eq 1
output="$(bash "$TEST_BIN/gls" Shows)"
[[ "$output" == *Shows/Movie.mkv* ]]
test "$(wc -l < "$TEST_ROOT/reads")" -eq 1
`;
  const result = spawnSync(bash, ["-c", script], {
    encoding: "utf8", windowsHide: true, timeout: 20_000,
    env: { ...process.env, TEST_BIN: bin.replace(/\\/g, "/"), TEST_ROOT: root.replace(/\\/g, "/"), TEST_PYTHON: python.replace(/\\/g, "/") },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
});
