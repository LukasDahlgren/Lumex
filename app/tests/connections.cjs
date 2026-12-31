// TMDB key, sync connection and cloud storage name set in the app. Uses temporary data folders, fake
// encryption and local servers only: never TMDB, a real sync server, rclone or the user's own files.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const dist = path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist"), "main");

// The real package downloads its binary when it is missing.
const electronPath = require.resolve("electron");
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: {} };

const OWN_ENV = ["TMDB_API_KEY", "LUMEX_SYNC_URL", "LUMEX_SYNC_TOKEN", "LUMEX_REMOTE", "PORTABLE_EXECUTABLE_DIR"];
for (const name of OWN_ENV) delete process.env[name];
// The shared cache derives its key with rclone and the user's rclone.conf.
process.env.LUMEX_SHARED_CACHE = "0";
process.env.RCLONE_CONFIG = path.join(os.tmpdir(), "lumex-connections-test-no-rclone.conf");
const V3 = "0123456789abcdef0123456789abcdef";
const V4 = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(60)}.sig_nature-1`;

/** Reversible and recognisable, so a test can see that the plain text is not on disk. */
const secrets = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from([...plain].reverse().join("")).toString("base64"),
  decrypt: (encoded) => [...Buffer.from(encoded, "base64").toString()].reverse().join(""),
};
const locked = { ...secrets, decrypt: () => { throw new Error("locked"); } };

function dataFolder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-connections-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dir = path.join(root, "data");
  fs.mkdirSync(dir);
  return dir;
}

/** Loads the main process modules as a new start of Lumex would. */
function start(dataDir, env = {}) {
  for (const key of Object.keys(require.cache)) if (key.startsWith(dist + path.sep)) delete require.cache[key];
  const before = { ...process.env };
  // Without SystemRoot's reg.exe, a TMDB key in this computer's Windows settings is not found.
  Object.assign(process.env, { SystemRoot: path.join(dataDir, "no-windows"), LUMEX_DATA_DIR: dataDir }, env);
  try {
    const config = require(path.join(dist, "config.js"));
    config.getDataDir();
    config.REPO_ROOT = path.join(dataDir, "no-repo"); // A developer's checkout can hold a real sync file.
    return new Proxy({}, { get: (_target, name) => require(path.join(dist, `${name}.js`)) });
  } finally {
    for (const name of ["SystemRoot", "LUMEX_DATA_DIR", ...Object.keys(env)]) {
      if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  }
}

const json = (status, body) => new Response(JSON.stringify(body), { status });
const accepts = async () => json(200, { images: {} });

test("a TMDB key is checked, stored encrypted and never returned", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const file = path.join(dir, "tmdb-key.json");
  const key = app["tmdb-key"];
  assert.deepEqual(key.getTmdbKeyStatus(), { configured: false, source: null, saved: false, unreadable: false });

  const fails = async (value, request, reason, store = secrets) => {
    const result = await key.saveTmdbKey(value, { secrets: store, request });
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason, result.error);
    assert.ok(!JSON.stringify(result).includes(V3), "a failure must not repeat the key");
    assert.equal(fs.existsSync(file), false);
    assert.equal(app.config.getTmdbApiKey(), "");
  };
  const never = async () => assert.fail("no request expected");
  for (const bad of [undefined, null, {}, "", "short", `${V3}&x=1`, `${V3}\r\nX-Header: 1`, "a".repeat(3000)]) await fails(bad, never, "invalid");
  await fails(V3, never, "encryption-unavailable", { ...secrets, isAvailable: () => false });
  await fails(V3, async () => json(401, { status_code: 7 }), "wrong-key");
  await fails(V3, async () => json(429, {}), "unreachable");
  await fails(V3, async () => json(503, {}), "unreachable");
  await fails(V3, async () => new Response("<html>Sign in to Wi-Fi</html>"), "unreachable");
  await fails(V3, async (url) => { throw new Error(`failed: ${url}`); }, "unreachable");

  const requests = [];
  const request = async (url, options) => { requests.push([new URL(url), options.headers]); return json(200, { images: {} }); };
  for (const value of [` ${V3} `, V4]) {
    const result = await key.saveTmdbKey(value, { secrets, request });
    assert.deepEqual(result, { ok: true, status: { configured: true, source: "saved", saved: true, unreadable: false } });
    assert.equal(app.config.getTmdbApiKey(), value.trim());
    assert.ok(!fs.readFileSync(file, "utf8").includes(value.trim()));
  }
  assert.equal(requests[0][0].origin, "https://api.themoviedb.org");
  assert.equal(requests[0][0].searchParams.get("api_key"), V3);
  assert.equal(requests[0][1].Authorization, undefined);
  assert.equal(requests[1][0].search, "", "a v4 token must not be in the URL");
  assert.equal(requests[1][1].Authorization, `Bearer ${V4}`);

  const next = start(dir);
  next["tmdb-key"].loadSavedTmdbKey(secrets);
  assert.equal(next.config.getTmdbApiKey(), V4);

  const other = start(dir);
  other["tmdb-key"].loadSavedTmdbKey(locked);
  assert.deepEqual(other["tmdb-key"].getTmdbKeyStatus(), { configured: false, source: null, saved: true, unreadable: true });
  assert.ok(fs.existsSync(file), "an unreadable key is kept");

  assert.deepEqual(other["tmdb-key"].removeTmdbKey().status, { configured: false, source: null, saved: false, unreadable: false });
  assert.equal(fs.existsSync(file), false);
  assert.equal(other["tmdb-key"].removeTmdbKey().ok, true);
});

test("TMDB_API_KEY wins over a saved key", async (t) => {
  const dir = dataFolder(t);
  await start(dir)["tmdb-key"].saveTmdbKey(V3, { secrets, request: accepts });
  const app = start(dir, { TMDB_API_KEY: V4 });
  app["tmdb-key"].loadSavedTmdbKey({ ...secrets, decrypt: () => assert.fail("protected storage must be left alone") });
  assert.equal(app.config.getTmdbApiKey(), V4);
  assert.deepEqual(app["tmdb-key"].getTmdbKeyStatus(), { configured: true, source: "environment", saved: true, unreadable: false });
  assert.equal((await app["tmdb-key"].saveTmdbKey(V3, { secrets, request: accepts })).reason, "environment");
  const removed = app["tmdb-key"].removeTmdbKey();
  assert.equal(removed.status.source, "environment");
  assert.equal(app.config.getTmdbApiKey(), V4);
});

test("a new TMDB key takes effect without a restart", async (t) => {
  const app = start(dataFolder(t));
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  const tmdb = [];
  global.fetch = async (url) => {
    if (new URL(url).hostname === "api.themoviedb.org") tmdb.push(new URL(url));
    return json(200, { results: [], images: {} });
  };
  const store = app.store;
  const { schedulePoster } = app.media;
  store.setPosterEntry("film|2020", { posterUrl: null, ts: Math.floor(Date.now() / 1000) });
  assert.equal(schedulePoster("film|2020", "Film", "2020"), false, "a fresh miss waits");
  await app["media-descriptions"].getMovieDescription("Film", "2020");
  assert.equal(tmdb.length, 0);
  assert.equal(app.discover.getWatchlistWithStatus().hasTmdbKey, false);

  await app["tmdb-key"].saveTmdbKey(V3, { secrets, request: accepts });
  assert.equal(app.discover.getWatchlistWithStatus().hasTmdbKey, true);
  assert.equal((await app.discover.getDiscoverSuggestions()).hasTmdbKey, true);
  await app["media-descriptions"].getMovieDescription("Film", "2020");
  assert.ok(tmdb.some((url) => url.searchParams.get("api_key") === V3), "the remembered miss is looked up again");
  assert.equal(schedulePoster("film|2020", "Film", "2020"), true, "a miss from before the key is retried");
  while (app.media.getPendingPosterCount()) await new Promise((resolve) => setTimeout(resolve, 5)); // Still on the fake network.

  app["tmdb-key"].removeTmdbKey();
  assert.equal(app.discover.getWatchlistWithStatus().hasTmdbKey, false);
  await assert.rejects(app["tmdb-client"].getTmdbJson("search/movie", { query: "Film" }), /not configured/);
});

test("the job worker gets the current TMDB key on connect and on change", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const { JobWorkerClient } = app["job-worker-client"];
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      for (const line of chunk.split("\n").filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.type === "auth") {
          socket.write(JSON.stringify({ type: "auth-ok", version: app["job-worker-runtime"].computeWorkerVersion(), pid: 1, snapshot: { jobs: {}, activeCount: 0 }, pendingEffects: [] }) + "\n");
        } else {
          if (message.method === "setTmdbKey") received.push(message.params.key);
          socket.write(JSON.stringify({ type: "res", id: message.id, ok: false, error: "Unknown worker RPC method" }) + "\n");
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  fs.writeFileSync(path.join(dir, "job-worker-state.json"), JSON.stringify({ pid: 1, port: server.address().port, token: "t", version: "v", startedAt: 1 }));
  let key = "first";
  const client = new JobWorkerClient({ onSnapshot() {}, onApplyEffect() {}, getPlaybackState: () => ({ buffering: false }), getTmdbKey: () => key });
  t.after(() => client.disconnect());
  assert.equal(await client.connectExisting(), true);
  key = "";
  client.pushTmdbKey();
  for (let i = 0; i < 100 && received.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(received, ["first", ""]);

  app.config.setSavedTmdbKey("old");
  app.config.usePushedTmdbKey("");
  assert.equal(app.config.getTmdbApiKey(), "", "in the worker the app's answer replaces everything");
});

/** A sync server that knows one token and records what it was asked. */
async function syncServer(t, token, overrides = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const route = req.url.split("?")[0];
    requests.push({ method: req.method, route, auth: req.headers.authorization });
    const answer = (status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    req.resume();
    if (overrides[route]) return answer(...overrides[route]);
    if (route === "/health") return answer(200, { ok: true, db: "ok" });
    if (req.headers.authorization !== `Bearer ${token}`) return answer(401, { detail: "Invalid token" });
    if (route === "/api/meta/lookup") return answer(200, { meta: null });
    return answer(500, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function withLab(app) {
  app.labs.updateLabsSettings({ cloudSync: true });
  return app;
}

test("testing a sync server tells the failures apart and only reads", async (t) => {
  const app = withLab(start(dataFolder(t)));
  const { testSyncConnection } = app["sync-connection"];
  const good = await syncServer(t, "right");
  assert.deepEqual(await testSyncConnection({ url: `${good.url}/`, token: " right " }), { ok: true });
  assert.equal((await testSyncConnection({ url: good.url, token: "wrong" })).reason, "wrong-token");
  assert.ok(good.requests.every(({ method }) => method === "GET"));
  assert.ok(good.requests.filter(({ route }) => route === "/health").every(({ auth }) => auth === undefined));

  const cases = [
    [{ "/health": [404, "<html>"] }, "not-lumex"],
    [{ "/health": [200, "<html>hello</html>"] }, "not-lumex"],
    [{ "/health": [200, { status: "up" }] }, "not-lumex"],
    [{ "/health": [200, "x".repeat(200_000)] }, "not-lumex"],
    [{ "/health": [302, "", { Location: good.url }] }, "not-lumex"],
    [{ "/health": [500, {}] }, "server-error"],
    [{ "/api/meta/lookup": [503, {}] }, "server-error"],
    [{ "/api/meta/lookup": [404, {}] }, "not-lumex"],
  ];
  for (const [overrides, reason] of cases) {
    const other = await syncServer(t, "right", overrides);
    assert.equal((await testSyncConnection({ url: other.url, token: "right" })).reason, reason, JSON.stringify(overrides).slice(0, 80));
    if (overrides["/health"]) assert.ok(other.requests.every(({ auth }) => auth === undefined), "the token goes only to a Lumex server");
  }
  assert.equal((await testSyncConnection({ url: "http://127.0.0.1:1", token: "right" })).reason, "unreachable");
  for (const url of ["", "sync.example.com", "http://sync.example.com", "ftp://localhost", "https://me:pw@sync.example.com", "https://sync.example.com/?a=1", {}, "https://a b"]) {
    const request = async () => assert.fail("no request expected");
    assert.equal((await testSyncConnection({ url, token: "right" }, { request })).reason, "invalid", String(url));
    assert.equal((await testSyncConnection({ url: "https://sync.example.com", token: "a\nb" }, { request })).reason, "invalid");
  }
  assert.equal((await testSyncConnection()).reason, "invalid", "nothing is set up");
  app.labs.updateLabsSettings({ cloudSync: false });
  assert.equal((await testSyncConnection({ url: good.url, token: "right" })).reason, "lab-disabled");
});

test("the sync connection comes from the environment, then the app, then a file", async (t) => {
  const dir = dataFolder(t);
  const app = withLab(start(dir));
  const sync = app["sync-connection"];
  const server = await syncServer(t, "app-token");
  const file = path.join(dir, ".lumex-sync.json");
  const written = '{ "url": "https://file.example.com/", "token": "file-token" }';
  assert.equal(sync.getSyncConnectionStatus(secrets).source, null);
  fs.writeFileSync(file, written);
  assert.deepEqual(sync.getSyncConnectionStatus(secrets), { enabled: true, configured: true, source: "file", url: "https://file.example.com", saved: false, problem: null });

  assert.equal((await sync.saveSyncConnection({ url: server.url, token: "nope" }, { secrets })).reason, "wrong-token");
  assert.equal((await sync.saveSyncConnection({ url: server.url, token: "app-token" }, { secrets: { ...secrets, isAvailable: () => false } })).reason, "encryption-unavailable");
  assert.equal(sync.getSyncConnectionStatus(secrets).source, "file");
  const saved = await sync.saveSyncConnection({ url: server.url, token: "app-token" }, { secrets });
  assert.deepEqual(saved, { ok: true, status: { enabled: true, configured: true, source: "saved", url: server.url, saved: true, problem: null } });
  assert.ok(!JSON.stringify(saved).includes("app-token"));
  assert.ok(!fs.readFileSync(path.join(dir, "sync-connection.json"), "utf8").includes("app-token"));
  assert.equal(sync.resolveSyncConnection(secrets).token, "app-token");

  const unreadable = withLab(start(dir))["sync-connection"];
  const status = unreadable.getSyncConnectionStatus(locked);
  assert.equal(status.source, "saved");
  assert.equal(status.configured, false);
  assert.match(status.problem, /Enter it again/, "it must not fall back to the file's server");

  t.after(() => { delete process.env.LUMEX_SYNC_URL; delete process.env.LUMEX_SYNC_TOKEN; });
  Object.assign(process.env, { LUMEX_SYNC_URL: "https://env.example.com", LUMEX_SYNC_TOKEN: "env-token" });
  assert.equal(sync.resolveSyncConnection(secrets).token, "env-token");
  assert.equal((await sync.saveSyncConnection({ url: server.url, token: "app-token" }, { secrets })).reason, "environment");
  delete process.env.LUMEX_SYNC_URL; delete process.env.LUMEX_SYNC_TOKEN;

  assert.equal(sync.removeSyncConnection().status.source, "file");
  assert.equal(fs.readFileSync(file, "utf8"), written, "the user's file is never changed");
});

test("a changed sync connection replaces the running one everywhere", async (t) => {
  const dir = dataFolder(t);
  const app = withLab(start(dir));
  const cloud = app["cloud-sync"];
  const realFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options) => { requests.push([new URL(url).hostname, options.headers.Authorization]); return json(503, {}); };
  t.after(() => { cloud.stopCloudSync(); global.fetch = realFetch; });
  const file = path.join(dir, ".lumex-sync.json");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  fs.writeFileSync(file, '{ "url": "https://one.example.com", "token": "one" }');
  cloud.startCloudSync(() => {});
  app["playback-diagnostics"].recordStreamFailure({ path: "a.mkv", status: 500, reason: "unknown", backend: "vfs", method: "GET", range: "" });
  await settle();
  assert.equal(cloud.getSyncStatus().enabled, true);
  assert.ok(requests.length && requests.every(([host, auth]) => host === "one.example.com" && auth === "Bearer one"));

  requests.length = 0;
  fs.writeFileSync(file, '{ "url": "https://two.example.com", "token": "two" }');
  cloud.startCloudSync();
  await cloud.syncNow();
  await settle();
  assert.ok(requests.length && requests.every(([host, auth]) => host === "two.example.com" && auth === "Bearer two"), JSON.stringify(requests));

  fs.writeFileSync(file, '{ "url": "http://insecure.example.com", "token": "x" }');
  cloud.startCloudSync();
  assert.match(cloud.getSyncStatus().error, /HTTPS/);
  requests.length = 0;
  fs.rmSync(file);
  cloud.startCloudSync();
  await cloud.syncNow();
  await settle();
  assert.deepEqual(requests, [], "a removed connection is silent");
  assert.equal(cloud.getSyncStatus().enabled, false);
  app["sync-events"].queueSync("/api/overrides", { path: "a.mkv" }); // The error state no longer blocks edits.
});

test("an answer from a replaced sync server changes nothing", async (t) => {
  const dir = dataFolder(t);
  const { SyncEngine } = start(dir)["sync-engine"];
  const filename = path.join(dir, "outbox.json");
  let answer;
  const engine = new SyncEngine({
    filename, url: "https://old.example.com", token: "t", bootstrap: () => ({}), apply: () => assert.fail("old state applied"),
    request: (_url, options) => new Promise((resolve) => {
      const { operations } = JSON.parse(options.body);
      answer = () => resolve(json(200, { acknowledged: operations.map(({ id }) => id),
        state: { library: { files: [] }, overrides: {}, meta: {}, posters: {}, preferences: {}, progress: {}, history: [] } }));
    }),
  });
  const before = fs.readFileSync(filename, "utf8");
  const flight = engine.flush();
  engine.stop();
  answer();
  await flight;
  assert.equal(fs.readFileSync(filename, "utf8"), before, "the edits stay queued");
});

test("IPC applies a saved change once and never returns a secret", async () => {
  const file = path.join(dist, "ipc", "connections.js");
  const applied = [];
  const sent = [];
  let ok = true;
  const answer = (status) => async () => (ok ? { ok: true, status } : { ok: false, reason: "invalid", error: "No.", status });
  const mocks = {
    "../cloud-sync": { startCloudSync: () => applied.push("sync"), getSyncStatus: () => ({ error: null }) },
    "../cloud-remote": { chooseCloudRemote: answer({ next: "b" }), listCloudRemotes: async () => ({ ok: true }) },
    "../sync-connection": { getSyncConnectionStatus: () => ({}), testSyncConnection: async () => ({ ok: true }),
      saveSyncConnection: answer({ source: "saved" }), removeSyncConnection: () => ({ ok: true, status: { source: null } }) },
    "../tmdb-key": { getTmdbKeyStatus: () => ({}), saveTmdbKey: answer({ configured: true }), removeTmdbKey: () => ({ ok: true, status: { configured: false } }) },
  };
  const module_ = { exports: {} };
  new Function("module", "exports", "require", fs.readFileSync(file, "utf8"))(module_, module_.exports, (name) => mocks[name]);
  const handlers = {};
  const webContents = { send: (...args) => sent.push(args) };
  module_.exports.registerConnectionIpcHandlers({
    handleTrusted: (channel, handler) => { handlers[channel.replace("lumex:", "")] = (...args) => handler(null, ...args); },
    getMainWindow: () => ({ isDestroyed: () => false, webContents }),
  });
  const results = [
    await handlers.saveTmdbKey(V3), await handlers.removeTmdbKey(),
    await handlers.saveSyncConnection({ url: "https://sync.example.com", token: "secret-token" }), await handlers.removeSyncConnection(),
  ];
  assert.deepEqual(applied, ["sync", "sync"]);
  const reload = ["lumex:cloud-state", { reload: true }];
  assert.deepEqual(sent, [["lumex:tmdb-key-changed", { configured: true }], reload, ["lumex:tmdb-key-changed", { configured: false }], reload, reload, reload]);
  assert.doesNotMatch(JSON.stringify([results, sent]), new RegExp(`${V3}|secret-token`));

  ok = false;
  applied.length = sent.length = 0;
  await handlers.saveTmdbKey("x");
  await handlers.saveSyncConnection({});
  await handlers.testSyncConnection({});
  await handlers.chooseCloudRemote("b");
  assert.deepEqual([applied, sent], [[], []], "a refused change restarts nothing");
});

const rclone = (stdout, calls = []) => ({
  resolveRclone: () => "/fake/rclone",
  run: async (_bin, args) => { calls.push(args); return { code: 0, stdout, stderr: "", timedOut: false }; },
});
const REMOTES = "gdrive: drive\nmovies-crypt: crypt\nmy media: crypt\nodd+name: crypt\nX: crypt\n";

test("only an existing encrypted remote with a safe name can be chosen", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const { chooseCloudRemote, listCloudRemotes } = app["cloud-remote"];
  const calls = [];
  const deps = rclone(REMOTES, calls);
  const status = { current: "movies-crypt", next: "movies-crypt", source: "default", restartRequired: false };
  assert.deepEqual(await listCloudRemotes(deps), { ok: true, remotes: ["movies-crypt", "my media"], unsupported: ["odd+name", "X"], status });
  for (const bad of [undefined, 5, {}, "", "X", "-config", "my media:", "a,b", "a:b", "a'b", 'a"b', "a/b", "a\nb", " my media", "my media ", "a".repeat(200)]) {
    assert.equal((await chooseCloudRemote(bad, deps)).reason, "invalid", String(bad));
  }
  assert.equal((await chooseCloudRemote("gdrive", deps)).reason, "not-found", "not encrypted");
  assert.equal((await chooseCloudRemote("missing", deps)).reason, "not-found");
  const broken = { resolveRclone: () => "/fake/rclone", run: async () => ({ code: 1, stdout: "", stderr: "no such host", timedOut: false }) };
  assert.equal((await chooseCloudRemote("my media", broken)).reason, "rclone");
  assert.deepEqual(await chooseCloudRemote("movies-crypt", deps), { ok: true, status });
  assert.equal(fs.existsSync(path.join(dir, "cloud-remote.json")), false, "choosing the default changes nothing");
  assert.ok(calls.every((args) => args.join(" ") === "listremotes --long"), "rclone's settings are never read");

  fs.writeFileSync(path.join(dir, ".lumex-sync.json"), '{ "url": "https://sync.example.com", "token": "t" }');
  assert.equal((await chooseCloudRemote("my media", deps)).reason, "sync-connected");
  fs.rmSync(path.join(dir, ".lumex-sync.json"));

  const fromEnv = start(dir, { LUMEX_REMOTE: "other:" })["cloud-remote"];
  assert.deepEqual(fromEnv.getCloudRemoteStatus(), { current: "other", next: "other", source: "environment", restartRequired: false });
  assert.equal((await fromEnv.chooseCloudRemote("my media", deps)).reason, "environment");
});

test("each cloud remote keeps its own library across switches", async (t) => {
  const dir = dataFolder(t);
  const deps = rclone(REMOTES);
  const choose = async (app, name) => assert.deepEqual((await app["cloud-remote"].chooseCloudRemote(name, deps)).ok, true);
  const movie = { Path: "Old/Film.mkv", Name: "Film.mkv", Size: 5, ModTime: "2026-01-01T00:00:00Z", MimeType: "" };

  const first = start(dir);
  first.store.loadAllCaches();
  first.store.setLibrarySnapshot([movie], null, "2026-01-02T00:00:00Z");
  first.store.setMetaEntry(`${movie.Path}|5|${movie.ModTime}`, { hdr: "SDR" });
  const libraryFile = first.config.getLibraryCachePath();
  assert.equal(path.basename(libraryFile), "library-cache.json", "existing installs keep their files");
  // Everything else that names files in the old storage: reviews, unfinished replacements and the job worker.
  const boundPaths = ({ config, ...app }) => [
    config.getTrackReviewPath(), config.getTrackSnippetsDir(), config.getTitleReviewPath(), config.getFranchiseReviewPath(),
    app.recovery.cleanJournalDir(), app.runtime.getWorkerStatePath(), app.effects.getWorkerEffectsPath(),
  ];
  const parts = (app) => ({ config: app.config, recovery: app["jobs-clean-recovery"], runtime: app["job-worker-runtime"], effects: app["job-worker-effects"] });
  const firstPaths = boundPaths(parts(first));
  await choose(first, "my media");
  assert.deepEqual(first["cloud-remote"].getCloudRemoteStatus(), { current: "movies-crypt", next: "my media", source: "default", restartRequired: true });
  assert.equal(first.config.getLibraryCachePath(), libraryFile, "the running app stays on the old remote");
  first.labs.updateLabsSettings({ cloudSync: true });
  assert.equal((await first["sync-connection"].saveSyncConnection({ url: "https://sync.example.com", token: "t" },
    { secrets, request: async () => assert.fail("no request expected") })).reason, "restart-first");
  const saved = fs.readFileSync(libraryFile, "utf8");

  const second = start(dir);
  assert.equal(second.config.REMOTE, "my media:");
  second.store.loadAllCaches();
  assert.deepEqual(second.store.getLibrarySnapshot().files, [], "saved details must not bring back the old library");
  const other = { ...movie, Path: "New/Other.mkv", Name: "Other.mkv" };
  second.store.setLibrarySnapshot([other], null, "2026-01-03T00:00:00Z");
  assert.equal(fs.readFileSync(libraryFile, "utf8"), saved, "the old library is untouched");
  boundPaths(parts(second)).forEach((file, i) => assert.notEqual(file, firstPaths[i]));
  await choose(second, "movies-crypt");

  const third = start(dir);
  third.store.loadAllCaches();
  assert.equal(third.config.REMOTE, "movies-crypt:");
  assert.deepEqual(third.store.getLibrarySnapshot().files, [movie]);
  await choose(third, "my media");
  const fourth = start(dir);
  fourth.store.loadAllCaches();
  assert.deepEqual(fourth.store.getLibrarySnapshot().files, [other]);
  assert.equal(start(dir, { LUMEX_REMOTE: "movies-crypt" }).config.getLibraryCachePath(), libraryFile);

  fs.writeFileSync(path.join(dir, "cloud-remote.json"), '{ "name": "x,y", "base": "movies-crypt" }');
  assert.equal(start(dir).config.REMOTE, "movies-crypt:", "an edited file is checked again");
});

test("choosing the remote that LUMEX_REMOTE named keeps its library", async (t) => {
  const dir = dataFolder(t);
  const movie = { Path: "Film.mkv", Name: "Film.mkv", Size: 5, ModTime: "2026-01-01T00:00:00Z", MimeType: "" };
  const before = start(dir, { LUMEX_REMOTE: "my media" });
  before.store.loadAllCaches();
  before.store.setLibrarySnapshot([movie], null, "2026-01-02T00:00:00Z");
  const file = before.config.getLibraryCachePath();

  const without = start(dir);
  without.store.loadAllCaches();
  assert.equal(without.config.REMOTE, "movies-crypt:");
  // Sync holds this same library, so it does not stand in the way.
  fs.writeFileSync(path.join(dir, ".lumex-sync.json"), '{ "url": "https://sync.example.com", "token": "t" }');
  assert.equal((await without["cloud-remote"].chooseCloudRemote("my media", rclone(REMOTES))).ok, true);

  const after = start(dir);
  after.store.loadAllCaches();
  assert.equal(after.config.REMOTE, "my media:");
  assert.equal(after.config.getLibraryCachePath(), file);
  assert.deepEqual(after.store.getLibrarySnapshot().files, [movie]);
});
