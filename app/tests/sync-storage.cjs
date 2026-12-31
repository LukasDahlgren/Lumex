// A computer whose cloud storage is not the one a sync server's library came from must not remove movies
// from that server. Temporary folders, a pretend server and a pretend rclone only.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const dist = path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist"), "main");

const electronPath = require.resolve("electron");
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: {} };
for (const name of ["LUMEX_SYNC_URL", "LUMEX_SYNC_TOKEN", "LUMEX_REMOTE", "PORTABLE_EXECUTABLE_DIR"]) delete process.env[name];
process.env.LUMEX_SHARED_CACHE = "0";
process.env.RCLONE_CONFIG = path.join(os.tmpdir(), "lumex-sync-storage-test-no-rclone.conf");

const URL_A = "https://sync.example.com";
const files = (prefix, count, extra = () => ({})) => Array.from({ length: count }, (_, i) => ({
  Path: `${prefix}/${prefix}${i}.mkv`, Name: `${prefix}${i}.mkv`, Size: 1000 + i, ModTime: "2026-01-01T00:00:00Z", MimeType: "", ...extra(i),
}));
const withIds = (drive) => (i) => ({ ID: `${drive}-${i}` });

/** The library rules of server/app.py. */
function server(t, library) {
  const state = { files: new Map(library.map((file) => [file.Path, file])), ops: [], offline: false, reads: 0 };
  const real = global.fetch;
  global.fetch = async (url, options) => {
    if (state.offline || !String(url).endsWith("/api/sync/exchange")) return new Response("{}", { status: 503 });
    const { operations } = JSON.parse(options.body);
    if (!operations.length) state.reads++;
    for (const { endpoint, payload } of operations) {
      state.ops.push(endpoint);
      if (endpoint === "/api/sync/migrate" && !state.files.size) for (const file of payload.library.files) state.files.set(file.Path, file);
      if (endpoint === "/api/library/upsert") state.files.set(payload.Path, payload);
      if (endpoint === "/api/library/reconcile") {
        for (const file of payload.files) state.files.set(file.Path, file);
        for (const gone of payload.removed) state.files.delete(gone);
      }
      if (endpoint === "/api/library/remove" || endpoint === "/api/movies/delete") state.files.delete(payload.path);
      if (endpoint === "/api/movies/rename" && state.files.has(payload.oldPath)) {
        const file = state.files.get(payload.oldPath);
        state.files.delete(payload.oldPath);
        state.files.set(payload.newPath, { ...file, Path: payload.newPath });
      }
    }
    return new Response(JSON.stringify({
      acknowledged: operations.map(({ id }) => id),
      state: {
        library: { version: 1, remote: "movies-crypt:", syncedAt: null, seededFromMeta: false, space: null, files: [...state.files.values()] },
        overrides: {}, meta: {}, posters: {}, preferences: {}, progress: {}, history: [],
      },
    }));
  };
  t.after(() => { global.fetch = real; });
  return state;
}

function dataFolder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-sync-storage-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dir = path.join(root, "data");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, ".lumex-sync.json"), JSON.stringify({ url: URL_A, token: "t" }));
  return dir;
}

let running;
/** Starts Lumex on `drive`, the files in its cloud storage. The returned computer is stopped by the next start. */
function start(t, dir, drive, env = {}) {
  running?.stopCloudSync();
  for (const key of Object.keys(require.cache)) if (key.startsWith(dist + path.sep)) delete require.cache[key];
  const load = (name) => require(path.join(dist, `${name}.js`));
  const vars = { SystemRoot: path.join(dir, "no-windows"), LUMEX_DATA_DIR: dir, ...env };
  const before = { ...process.env };
  Object.assign(process.env, vars);
  try {
    const config = load("config");
    config.getDataDir();
    config.REPO_ROOT = path.join(dir, "no-repo");
    config.getResolvedBins = () => ({ rclone: "rclone" });
  } finally {
    for (const name of Object.keys(vars)) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
  }
  const commands = [];
  load("rclone/process").runProcess = async (_bin, args) => {
    commands.push(args[0]);
    const done = (code, stdout = "", stderr = "") => ({ code, stdout, stderr, timedOut: false });
    const target = args.find((arg) => arg.startsWith("movies-crypt:") || arg.startsWith("other:"))?.replace(/^[^:]+:/, "");
    const at = drive.findIndex((file) => file.Path === target);
    if (args[0] === "about") return done(1);
    if (args.includes("--stat")) return at < 0 ? done(3, "", "object not found") : done(0, JSON.stringify({ ...drive[at], IsDir: false }));
    if (args[0] === "lsjson") return done(0, JSON.stringify(drive));
    if (args[0] === "deletefile") {
      if (at < 0) return done(4, "", "object not found");
      drive.splice(at, 1);
      return done(0);
    }
    return assert.fail(`unexpected rclone ${args[0]}`);
  };
  load("labs").updateLabsSettings({ cloudSync: true });
  load("store").loadAllCaches();
  const cloud = running = load("cloud-sync");
  cloud.startCloudSync(() => {});
  t.after(() => cloud.stopCloudSync());
  return {
    cloud, commands, store: load("store"), rclone: load("rclone"),
    sync: async () => { await cloud.syncNow(); await cloud.syncNow(); },
    refresh: async () => { await load("rclone").syncLibraryFromDrive(); await cloud.syncNow(); await cloud.syncNow(); },
    status: () => cloud.getSyncStatus(),
    paths: () => load("store").getLibrarySnapshot().files.map((file) => file.Path).sort(),
  };
}
const PAUSED = /^Sync is paused/;
const outboxes = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith("sync-outbox-")).map((name) => path.join(dir, name));

test("another storage never removes the server's movies, whichever way it got connected", async (t) => {
  const library = files("A", 30);
  const before = library.map((file) => file.Path).sort();
  const cases = {
    "a new computer that took over the server's library": { env: {} },
    "a restart before the refresh": { env: {}, restart: true },
    "two uploads of its own before the refresh": { env: {}, upload: true, restart: true },
    "LUMEX_REMOTE": { env: { LUMEX_REMOTE: "other" } },
    "environment variables for the server": { env: { LUMEX_SYNC_URL: URL_A, LUMEX_SYNC_TOKEN: "t" } },
    "a refresh while the server was offline": { env: {}, offline: true },
  };
  for (const [name, { env, restart, upload, offline }] of Object.entries(cases)) {
    const dir = dataFolder(t);
    const remote = server(t, library);
    // startCloudSync reads the server's address after start() has restored the environment.
    if (env.LUMEX_SYNC_URL) { Object.assign(process.env, env); fs.rmSync(path.join(dir, ".lumex-sync.json")); }
    remote.offline = Boolean(offline);
    const drive = files("B", 8);
    let pc = start(t, dir, drive, env);
    await pc.sync();
    if (!offline) assert.deepEqual(pc.paths(), before, name);
    if (upload) {
      for (const file of drive.slice(0, 2)) pc.store.upsertLibraryItem(file.Path, { size: file.Size });
      await pc.sync();
      assert.equal(remote.files.size, 32);
    }
    if (restart) { pc = start(t, dir, drive, env); await pc.sync(); }
    await pc.refresh();
    if (offline) { assert.doesNotMatch(pc.status().error, PAUSED); remote.offline = false; await pc.sync(); }
    assert.match(pc.status().error, PAUSED, name);
    assert.deepEqual([...remote.files.keys()].filter((entry) => entry.startsWith("A/")).sort(), before, name);
    assert.ok(!remote.ops.includes("/api/library/reconcile"), name);
    assert.deepEqual(pc.paths(), drive.map((file) => file.Path).sort(), "this computer shows its own storage");

    // Local work goes on, and nothing of it reaches the server, also after a restart.
    pc.cloud.recordPlayback("B/B0.mkv", "Film 0");
    assert.equal((await pc.rclone.deleteRemoteMovie("B/B1.mkv")).ok, true);
    const sent = remote.ops.length;
    const reads = remote.reads;
    await pc.sync();
    pc = start(t, dir, drive, env);
    await pc.sync();
    assert.match(pc.status().error, PAUSED, name);
    assert.equal(remote.ops.length, sent, name);
    assert.ok(remote.reads > reads);
    delete process.env.LUMEX_SYNC_URL; delete process.env.LUMEX_SYNC_TOKEN;
  }
});

test("before the first refresh, a delete reaches the server only for the server's own file", async (t) => {
  const library = files("A", 30);
  const remote = server(t, library);
  // The same path holds another file here; the rest is missing.
  const drive = [{ ...library[0], Size: 77 }, { ...library[1] }];
  const pc = start(t, dataFolder(t), drive);
  await pc.sync();
  for (const index of [0, 5]) {
    const result = await pc.rclone.deleteRemoteMovie(library[index].Path);
    assert.equal(result.ok, false);
    assert.match(result.error, /Sync Library from Cloud first/);
  }
  assert.match((await pc.rclone.renameRemoteMovie(library[0].Path, "New.mkv")).error, /Sync Library from Cloud first/);
  assert.match(await pc.rclone.sharedFileProblem(library[5].Path), /Sync Library from Cloud first/);
  assert.equal((await pc.rclone.deleteRemoteFolder("A", [{ path: library[0].Path, size: 77 }])).ok, false);
  assert.ok(!pc.commands.some((command) => ["deletefile", "moveto", "purge"].includes(command)), "nothing was deleted here either");
  assert.equal((await pc.rclone.deleteRemoteMovie(library[1].Path)).ok, true);
  await pc.sync();
  assert.equal(remote.files.size, 29);
  assert.ok(!remote.files.has(library[1].Path));
});

test("a computer's own uploads do not prove that it has the server's storage", async (t) => {
  for (const right of [false, true]) {
    const library = files("A", 3);
    const remote = server(t, library);
    const dir = dataFolder(t);
    const own = files("B", 4);
    const drive = [...(right ? library : []), ...own];
    let pc = start(t, dir, drive);
    await pc.sync();
    for (const file of own) pc.store.upsertLibraryItem(file.Path, { size: file.Size });
    await pc.sync();
    assert.equal(remote.files.size, 7);
    pc = start(t, dir, drive);
    await pc.sync();
    await pc.refresh();
    if (right) assert.equal(pc.status().error, null); else assert.match(pc.status().error, PAUSED);
    assert.equal(remote.files.size, 7);
  }
});

test("before the first refresh, a copied drive cannot delete the server's movies", async (t) => {
  const library = files("A", 4, withIds("a"));
  const remote = server(t, library);
  const drive = files("A", 4, withIds("copy"));
  const pc = start(t, dataFolder(t), drive);
  await pc.sync();
  assert.match((await pc.rclone.deleteRemoteMovie(library[0].Path)).error, /Sync Library from Cloud first/);
  const listed = await pc.rclone.listRemoteFolderFiles("A");
  const inside = listed.map((file) => ({ ...file, path: file.path.replace(/^A\/A\//, "A/") }));
  assert.match((await pc.rclone.deleteRemoteFolder("A", inside)).error, /Sync Library from Cloud first/);
  await pc.sync();
  assert.deepEqual([remote.files.size, drive.length], [4, 4]);
});

test("a second computer on the same storage keeps syncing, whatever it calls the remote", async (t) => {
  const library = files("A", 30, withIds("a"));
  const remote = server(t, library);
  const drive = library.map((file) => ({ ...file }));
  const dir = dataFolder(t);
  let pc = start(t, dir, drive, { LUMEX_REMOTE: "other" });
  await pc.sync();
  drive.splice(0, 3); // Deleted outside Lumex.
  await pc.refresh();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 27);
  assert.equal((await pc.rclone.deleteRemoteMovie(library[5].Path)).ok, true);
  await pc.sync();
  assert.equal(remote.files.size, 26);

  // Once matched, a large cleanup is ordinary too, and small changes cost no extra reading.
  pc = start(t, dir, drive, { LUMEX_REMOTE: "other" });
  await pc.sync();
  drive.splice(0, 20);
  await pc.refresh();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 6);
});

test("a copy of the library on another drive is another storage", async (t) => {
  const library = files("A", 30, withIds("a"));
  const remote = server(t, library);
  const pc = start(t, dataFolder(t), files("A", 20, withIds("copy")));
  await pc.sync();
  await pc.refresh();
  assert.match(pc.status().error, PAUSED);
  assert.equal(remote.files.size, 30);
});

test("an install from before the check keeps syncing without a new step", async (t) => {
  const library = files("A", 12);
  const remote = server(t, library);
  const dir = dataFolder(t);
  const drive = library.map((file) => ({ ...file }));
  let pc = start(t, dir, drive);
  await pc.sync();
  const [outbox] = outboxes(dir);
  const old = () => {
    const { storageVerified, ...saved } = JSON.parse(fs.readFileSync(outbox, "utf8"));
    fs.rmSync(path.join(dir, "sync-remotes.json"), { force: true });
    fs.writeFileSync(outbox, JSON.stringify(saved));
    return saved;
  };
  old();
  pc = start(t, dir, drive);
  await pc.sync();
  assert.equal((await pc.rclone.deleteRemoteMovie(library[0].Path)).ok, true);
  await pc.sync();
  assert.equal(remote.files.size, 11);
  drive.splice(0, 8);
  await pc.refresh();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 3);

  // A refresh of another storage that the old version left in the queue.
  for (const file of library) remote.files.set(file.Path, file);
  const saved = old();
  saved.pending = [{ id: "old", endpoint: "/api/library/reconcile", payload: { files: files("B", 4), removed: library.map((file) => file.Path) } }];
  fs.writeFileSync(outbox, JSON.stringify(saved));
  pc = start(t, dir, drive);
  await pc.sync();
  assert.match(pc.status().error, PAUSED);
  assert.equal(remote.files.size, 12);
});

test("a remote name that leads to another storage pauses sync until it is back", async (t) => {
  const library = files("A", 30);
  const remote = server(t, library);
  const drive = library.map((file) => ({ ...file }));
  const pc = start(t, dataFolder(t), drive);
  await pc.sync();
  await pc.refresh();
  assert.equal(pc.status().error, null);
  const right = drive.splice(0, drive.length); // An empty or wrong storage under the same name.
  await pc.refresh();
  assert.match(pc.status().error, PAUSED);
  assert.equal(remote.files.size, 30);
  const removals = remote.ops.filter((endpoint) => endpoint === "/api/library/reconcile").length;
  drive.push(...right);
  await pc.refresh();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 30);
  assert.equal(remote.ops.filter((endpoint) => endpoint === "/api/library/reconcile").length, removals + 1, "the wrong refresh is never sent");
  assert.equal(pc.paths().length, 30);
});

test("reconnecting to a server after switching storage waits for a comparison", async (t) => {
  const library = files("A", 30);
  const remote = server(t, library);
  const dir = dataFolder(t);
  const drive = library.map((file) => ({ ...file }));
  let pc = start(t, dir, drive);
  await pc.sync();
  await pc.refresh();

  const sent = remote.ops.length;
  pc = start(t, dir, files("B", 8), { LUMEX_REMOTE: "other" });
  assert.match(pc.status().error, /last used with another cloud storage/, "said at once");
  await pc.sync();
  assert.equal(remote.ops.length, sent);
  await pc.refresh();
  assert.match(pc.status().error, /does not hold the library/);

  // The first storage was matched before, so it goes on without a step.
  pc = start(t, dir, drive);
  await pc.sync();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 30);

  // The same storage under a new name needs one refresh.
  pc = start(t, dir, drive, { LUMEX_REMOTE: "renamed" });
  await pc.sync();
  assert.match(pc.status().error, PAUSED);
  await pc.refresh();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 30);
  const servers = JSON.parse(fs.readFileSync(path.join(dir, "sync-remotes.json"), "utf8"));
  assert.deepEqual(servers, { [createHash("sha256").update(URL_A).digest("hex").slice(0, 16)]: "renamed:" });
});

test("the first computer fills an empty server and its deletes sync", async (t) => {
  const remote = server(t, []);
  const drive = files("A", 3);
  const pc = start(t, dataFolder(t), drive);
  await pc.sync();
  await pc.refresh();
  assert.equal(remote.files.size, 3);
  drive.splice(0, 3);
  await pc.refresh();
  assert.equal(pc.status().error, null);
  assert.equal(remote.files.size, 0, "a small library can really be emptied");
});
