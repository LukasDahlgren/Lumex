// Artwork for movies added while sharing runs (headless, no network).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const load = (name) => require(path.join(distMain, name));
const { createSharedArtworkFiller } = load("web-share-artwork.js");

function fakeSource(overrides = {}) {
  const log = [];
  const known = new Set(["old"]);
  const source = {
    library: ["old"],
    active: true,
    isActive: () => source.active,
    entries: () => [...source.library],
    needsLookup: (entry) => !known.has(entry),
    async lookup(entry) { log.push(`lookup ${entry}`); known.add(entry); },
    async downloadArt(entries) { if (entries.length) log.push(`art ${entries}`); },
    async downloadPosters(entries) { if (entries.length) log.push(`posters ${entries}`); },
    ...overrides,
  };
  return { source, log, known };
}

test("a movie added while sharing gets its details, then art, then its poster", async () => {
  const { source, log } = fakeSource();
  const fill = createSharedArtworkFiller(source);
  await fill();
  assert.deepEqual(log.splice(0), ["art old", "posters old"]);
  source.library.push("new");
  await fill();
  const forNew = log.filter((line) => !line.endsWith("old"));
  assert.deepEqual(forNew, ["lookup new", "art new", "posters new"]);
});

test("a movie that finishes during a pass is picked up by one more pass", async () => {
  const { source, log, known } = fakeSource();
  source.library = ["first"];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  source.lookup = async (entry) => { log.push(`lookup ${entry}`); if (entry === "first") await gate; known.add(entry); };
  const fill = createSharedArtworkFiller(source);
  const run = fill();
  source.library.push("second");
  void fill();
  void fill();
  release();
  await run;
  assert.deepEqual(log.filter((line) => line.startsWith("lookup")), ["lookup first", "lookup second"]);
});

test("a failed lookup does not stop the pass, and nothing is looked up once sharing stops", async () => {
  const failed = fakeSource({ async lookup() { throw new Error("offline"); } });
  failed.source.library = ["new"];
  await createSharedArtworkFiller(failed.source)();
  assert.deepEqual(failed.log, ["art new", "posters new"]);

  const stopped = fakeSource();
  stopped.source.library = ["new"];
  stopped.source.active = false;
  await createSharedArtworkFiller(stopped.source)();
  assert.deepEqual(stopped.log, []);
});

test("a finished transfer fetches artwork with only browser access running", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-artwork-"));
  const keyFile = path.join(tmp, "key.txt");
  fs.writeFileSync(keyFile, "k".repeat(64));
  const previousKey = process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE;
  process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE = keyFile;
  const host = load("web-share-host.js");
  const store = load("store.js");
  const jobs = load("jobs.js");
  const media = load("media.js");
  const viewerServer = load("web-share-viewer-server.js");
  t.after(() => {
    host.closeWebShareViewerNow();
    host.invalidateSharedEntriesCache();
    if (previousKey === undefined) delete process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE;
    else process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE = previousKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const files = [];
  let merged = {};
  let jobListener = null;
  const lookedUp = [];
  t.mock.method(viewerServer, "createViewer", () => ({ openChannel: async () => ({ port: 1, revokeSessions() {}, close() {} }), close() {}, recordSourceBytes() {}, setMaxStreams() {}, stopPlayback: () => false }));
  t.mock.method(store, "getLibrarySnapshot", () => ({ version: 1, files }));
  t.mock.method(store, "getLocalLibraryItemsWithStatus", () => []);
  t.mock.method(store, "getDlnaSettings", () => ({}));
  t.mock.method(jobs, "getMergedJobs", async () => merged);
  t.mock.method(jobs, "onJobsChanged", (listener) => { jobListener = listener; return () => { jobListener = null; }; });
  t.mock.method(media, "fetchMissingMetadata", async (relPath) => { lookedUp.push(relPath); });
  host.invalidateSharedEntriesCache();

  merged = { job1: { id: "job1", status: "running" } };
  await host.setWebShareViewerEnabled(true);
  assert.ok(jobListener, "browser access alone follows transfers");
  await new Promise(setImmediate);
  assert.deepEqual(lookedUp, []);

  files.push({ Path: "Heat.1995.mkv", Name: "Heat.1995.mkv", Size: 1, MimeType: "video/x-matroska", ModTime: "2026-01-01T00:00:00Z" });
  merged = { job1: { id: "job1", status: "done" } };
  jobListener();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(lookedUp, ["Heat.1995.mkv"]);

  host.closeWebShareViewerNow();
  assert.equal(jobListener, null, "stops following transfers when sharing ends");
});

test("the renderer reloads a remote library after a transfer until every poster is there", async () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app/transfers.js"), "utf8");
  const start = source.indexOf("function remoteArtworkMissing");
  const body = source.slice(start, source.indexOf("async function pollJobs", start));
  const run = async (posterAfter, enabled = true) => {
    const timers = [];
    let loads = 0;
    const movie = { source: "remote", poster: null };
    const context = {
      REMOTE_ARTWORK_RELOAD_MS: 35_000, REMOTE_ARTWORK_RELOADS: 3, remoteArtworkTimer: 0,
      host: { isQuitting: false, remoteHostState: { enabled }, allMovies: [movie] },
      clearTimeout() {}, setTimeout: (fn) => timers.push(fn),
      loadLibrary: async (_refresh, opts) => { assert.equal(opts.artworkReload, true, "its own reloads never start another round"); loads += 1; if (loads >= posterAfter) movie.poster = "http://127.0.0.1/p"; },
    };
    vm.runInNewContext(`${body}\nfollowRemoteArtwork();`, context);
    while (timers.length) await timers.shift()();
    return loads;
  };
  assert.equal(await run(2), 2);
  assert.equal(await run(Infinity), 3, "gives up on a movie without a poster");
  assert.equal(await run(1, false), 0);
});
