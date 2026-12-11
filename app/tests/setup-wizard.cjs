// Setup wizard main-process logic with rclone stubbed. Never runs a real rclone or touches rclone.conf.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const distRoot = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const wizard = require(path.join(distRoot, "main/setup-wizard"));

const EMPTY_LIBRARY = { driveFiles: 0, localFiles: 0, syncedAt: null };

function fixture(t, { bin = "/opt/fake/rclone", responses = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-setup-test-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const deps = {
    dataDir: () => dataDir,
    platform: "darwin",
    remoteName: "movies-crypt",
    resolveRclone: () => bin,
    run: async (runBin, args, timeoutMs) => {
      calls.push({ bin: runBin, args, timeoutMs });
      const key = args[0] === "listremotes" ? "listremotes" : args[0];
      const res = typeof responses[key] === "function" ? responses[key](args) : responses[key];
      return { code: 0, stdout: "", stderr: "", timedOut: false, ...res };
    },
  };
  return { dataDir, calls, deps };
}

const LIST_WITH_CRYPT = { stdout: "cloud:        sftp\nmovies-crypt: crypt\n" };
const LIST_WITHOUT_CRYPT = { stdout: "cloud:        sftp\ngdrive:       drive\n" };

test("first run shows when nothing is set up and rclone is missing", async (t) => {
  const { deps, calls } = fixture(t, { bin: null });
  const state = await wizard.getSetupState(EMPTY_LIBRARY, deps);
  assert.equal(state.shouldShow, true);
  assert.equal(state.completed, false);
  assert.equal(state.remoteName, "movies-crypt");
  assert.equal(calls.length, 0);
});

test("first run shows when rclone exists but has no movies-crypt remote", async (t) => {
  const { deps } = fixture(t, { responses: { listremotes: LIST_WITHOUT_CRYPT } });
  assert.equal((await wizard.getSetupState(EMPTY_LIBRARY, deps)).shouldShow, true);
});

test("first run stays hidden for an existing remote, library, sync, or done flag", async (t) => {
  const { deps, calls } = fixture(t, { responses: { listremotes: LIST_WITH_CRYPT } });
  assert.equal((await wizard.getSetupState(EMPTY_LIBRARY, deps)).shouldShow, false);

  const noRemote = fixture(t, { responses: { listremotes: LIST_WITHOUT_CRYPT } });
  const before = noRemote.calls.length;
  for (const library of [
    { driveFiles: 3, localFiles: 0, syncedAt: null },
    { driveFiles: 0, localFiles: 1, syncedAt: null },
    { driveFiles: 0, localFiles: 0, syncedAt: "2026-12-01T00:00:00Z" },
  ]) {
    assert.equal((await wizard.getSetupState(library, noRemote.deps)).shouldShow, false);
  }
  // An existing library decides without spawning rclone.
  assert.equal(noRemote.calls.length, before);

  wizard.markSetupDone("skipped", noRemote.deps);
  const done = await wizard.getSetupState(EMPTY_LIBRARY, noRemote.deps);
  assert.equal(done.shouldShow, false);
  assert.equal(done.completed, true);
  assert.ok(done.completedAt);
  assert.ok(calls.length > 0);
});

test("a password-protected rclone config counts as already set up", async (t) => {
  const { deps } = fixture(t, {
    responses: { listremotes: { code: 1, stderr: "Failed to load config file: unable to decrypt configuration and not allowed to ask for password" } },
  });
  assert.equal((await wizard.getSetupState(EMPTY_LIBRARY, deps)).shouldShow, false);
});

test("setup-done flag is private, atomic, and only records known outcomes", async (t) => {
  const { deps, dataDir } = fixture(t);
  wizard.markSetupDone("cloud", deps);
  const file = path.join(dataDir, "setup-state.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).outcome, "cloud");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  wizard.markSetupDone("<script>", deps);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).outcome, "skipped");
  assert.deepEqual(fs.readdirSync(dataDir), ["setup-state.json"]);
  // A corrupt flag still means setup was seen.
  fs.writeFileSync(file, "{not json");
  assert.equal((await wizard.getSetupState(EMPTY_LIBRARY, deps)).shouldShow, false);
});

test("detectRclone reports the version and source, or missing", async (t) => {
  const { deps } = fixture(t, { responses: { version: { stdout: "rclone v1.70.3\n- os/version: darwin 15.0\n" } } });
  const info = await wizard.detectRclone(deps);
  assert.deepEqual(
    { found: info.found, version: info.version, source: info.source, path: info.path },
    { found: true, version: "v1.70.3", source: "system", path: "/opt/fake/rclone" },
  );

  const missing = fixture(t, { bin: null });
  assert.equal((await wizard.detectRclone(missing.deps)).found, false);

  const broken = fixture(t, { responses: { version: { code: 1, stderr: "exec format error" } } });
  const brokenInfo = await wizard.detectRclone(broken.deps);
  assert.equal(brokenInfo.found, false);
  assert.match(brokenInfo.error, /exec format error/);
});

test("detectRclone re-resolves rclone so a fresh install is picked up", async (t) => {
  const { deps } = fixture(t, { responses: { version: { stdout: "rclone v1.68.0" } } });
  const refreshes = [];
  deps.resolveRclone = (refresh) => { refreshes.push(refresh); return "/opt/fake/rclone"; };
  await wizard.detectRclone(deps);
  assert.deepEqual(refreshes, [true]);
});

test("rclone source classification covers bundled helpers on both platforms", () => {
  assert.equal(wizard.classifyRcloneSource("/Applications/Lumex.app/Contents/Frameworks/../Helpers/Lumex Drive.app/Contents/MacOS/Lumex Drive", "darwin"), "bundled");
  assert.equal(wizard.classifyRcloneSource("/opt/homebrew/bin/rclone", "darwin"), "system");
  assert.equal(wizard.classifyRcloneSource("C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\rclone.exe", "win32"), "system");
});

test("parseRemotes reads listremotes --long and the old short form", () => {
  assert.deepEqual(wizard.parseRemotes("cloud:        sftp\r\nmovies-crypt: crypt\nold:\n\n"), [
    { name: "cloud", type: "sftp" },
    { name: "movies-crypt", type: "crypt" },
    { name: "old", type: null },
  ]);
});

test("checkRemote finds the crypt remote and lists others without config values", async (t) => {
  const { deps, calls } = fixture(t, { responses: { listremotes: LIST_WITH_CRYPT } });
  const info = await wizard.checkRemote(deps);
  assert.equal(info.exists, true);
  assert.equal(info.isCrypt, true);
  assert.deepEqual(info.remotes, [{ name: "cloud:", type: "sftp" }, { name: "movies-crypt:", type: "crypt" }]);
  assert.deepEqual(calls[0].args, ["listremotes", "--long"]);

  const missing = fixture(t, { responses: { listremotes: LIST_WITHOUT_CRYPT } });
  const missingInfo = await wizard.checkRemote(missing.deps);
  assert.equal(missingInfo.exists, false);
  assert.equal(missingInfo.remotes.length, 2);
});

test("checkRemote honors a renamed remote (GMOVIE_REMOTE)", async (t) => {
  const { deps } = fixture(t, { responses: { listremotes: { stdout: "media:  crypt\n" } } });
  deps.remoteName = "media";
  const info = await wizard.checkRemote(deps);
  assert.equal(info.remoteName, "media");
  assert.equal(info.isCrypt, true);
});

test("testRemote succeeds with a cheap bounded top-level list", async (t) => {
  const { deps, calls } = fixture(t, { responses: { listremotes: LIST_WITH_CRYPT, lsf: { stdout: "Movies/\nfilm.mkv\n" } } });
  const result = await wizard.testRemote(deps);
  assert.equal(result.ok, true);
  assert.equal(result.entries, 2);
  const lsf = calls.find((call) => call.args[0] === "lsf");
  assert.deepEqual(lsf.args.slice(0, 4), ["lsf", "movies-crypt:", "--max-depth", "1"]);
  assert.ok(lsf.args.includes("--retries") && lsf.args.includes("--low-level-retries"));
  assert.ok(lsf.timeoutMs > 0 && lsf.timeoutMs <= 60_000);
});

test("testRemote explains missing rclone, missing remote, and non-crypt remotes before listing", async (t) => {
  const none = fixture(t, { bin: null });
  assert.equal((await wizard.testRemote(none.deps)).kind, "no-rclone");

  const missing = fixture(t, { responses: { listremotes: LIST_WITHOUT_CRYPT } });
  const missingResult = await wizard.testRemote(missing.deps);
  assert.equal(missingResult.kind, "remote-missing");
  assert.ok(!missing.calls.some((call) => call.args[0] === "lsf"));

  const plain = fixture(t, { responses: { listremotes: { stdout: "movies-crypt: drive\n" } } });
  const plainResult = await wizard.testRemote(plain.deps);
  assert.equal(plainResult.kind, "not-crypt");
  assert.ok(!plain.calls.some((call) => call.args[0] === "lsf"));
});

test("testRemote turns rclone failures into actionable errors", async (t) => {
  const cases = [
    ["directory not found", "directory-missing", /rclone mkdir movies-crypt:/],
    ["couldn't fetch token: oauth2: \"invalid_grant\"", "auth", /reconnect/],
    ["Failed to lsf: dial tcp: lookup example.invalid: no such host", "network", null],
    ["googleapi: Error 403: User Rate Limit Exceeded, rateLimitExceeded", "rate-limit", null],
    ["AccessDenied: Access Denied status code: 403", "permission", null],
    ["failed to decrypt filename: not a multiple of blocksize", "decrypt", /rclone config file/],
    ["Failed to create file system for \"movies-crypt:\": failed to make remote \"cloud:EncryptedMedia\" to wrap: didn't find section in config file (\"cloud\")", "base-missing", /rclone config/],
    ["something odd happened", "unknown", /rclone lsf movies-crypt:/],
  ];
  for (const [stderr, kind, command] of cases) {
    const { deps } = fixture(t, { responses: { listremotes: LIST_WITH_CRYPT, lsf: { code: 1, stderr } } });
    const result = await wizard.testRemote(deps);
    assert.equal(result.ok, false, stderr);
    assert.equal(result.kind, kind, stderr);
    assert.ok(result.message && result.hint, stderr);
    if (command) assert.match(result.commands.join("\n"), command, stderr);
  }

  // Real rclone (checked with v1.76) exits 0 when the crypt key is wrong and only prints NOTICEs.
  const wrongKey = fixture(t, { responses: { listremotes: LIST_WITH_CRYPT, lsf: { code: 0, stdout: "", stderr:
    "2026/12/11 13:42:35 NOTICE: 8s2ep8tbs1tuk020hatrotd9pk: Skipping undecryptable file name: bad PKCS#7 padding - too long\n" } } });
  const wrongKeyResult = await wizard.testRemote(wrongKey.deps);
  assert.equal(wrongKeyResult.ok, false);
  assert.equal(wrongKeyResult.kind, "decrypt");
  assert.match(wrongKeyResult.detail, /undecryptable/);

  const slow = fixture(t, { responses: { listremotes: LIST_WITH_CRYPT, lsf: { code: null, timedOut: true } } });
  assert.equal((await wizard.testRemote(slow.deps)).kind, "timeout");
});

test("error excerpts mask secret-looking values and stay short", () => {
  const masked = wizard.excerpt("password = abc123\npassword2: xyz\ntoken = {\"access_token\":\"t\"}\nsecret_access_key=K");
  assert.doesNotMatch(masked, /abc123|xyz|access_token|=K/);
  assert.ok(wizard.excerpt("x".repeat(5000)).length <= 601);
});

test("the wizard never creates, edits, or dumps rclone config", async (t) => {
  const { deps, calls } = fixture(t, {
    responses: { listremotes: LIST_WITH_CRYPT, lsf: { stdout: "" }, version: { stdout: "rclone v1.70.3" } },
  });
  await wizard.getSetupState(EMPTY_LIBRARY, deps);
  await wizard.detectRclone(deps);
  await wizard.checkRemote(deps);
  await wizard.testRemote(deps);
  const used = new Set(calls.map((call) => call.args[0]));
  assert.deepEqual([...used].sort(), ["listremotes", "lsf", "version"]);
  for (const call of calls) {
    assert.ok(!call.args.includes("config"), call.args.join(" "));
    assert.ok(!call.args.includes("show") && !call.args.includes("dump"), call.args.join(" "));
  }
});
