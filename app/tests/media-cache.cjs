const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { Writable } = require("node:stream");
const { test } = require("node:test");
const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, "../dist");

test("metadata reuses Railway and persists exact-version results without cloud media reads", { timeout: 10000 }, async (t) => {
  const mkvHeader = Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex");
  const mockStreamServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "video/x-matroska", "Content-Length": mkvHeader.length });
    res.end(mkvHeader);
  });
  await new Promise((resolve) => mockStreamServer.listen(0, "127.0.0.1", resolve));
  const mockStreamPort = mockStreamServer.address().port;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-meta-test-"));
  const config = require(path.join(dist, "main/config"));
  config.getDataDir = () => root;
  for (const [getter, filename] of [
    ["getLibraryCachePath", "library-cache.json"], ["getLocalLibraryPath", "local-library.json"],
    ["getMetaCachePath", "media-cache.json"], ["getPosterCachePath", "poster-cache.json"],
    ["getOverridesPath", "media-overrides.json"],
  ]) config[getter] = () => path.join(root, filename);
  fs.writeFileSync(config.getMetaCachePath(), "{}");
  config.getResolvedBins = () => ({ ffprobe: "fixture-ffprobe", rclone: null, mpv: null });
  const store = require(path.join(dist, "main/store"));
  const events = require(path.join(dist, "main/sync-events"));
  const writes = [];
  events.setSyncSink((endpoint, payload) => writes.push({ endpoint, payload }));
  store.loadAllCaches();

  let lookup = async () => ({ status: "missing" });
  let lookups = 0;
  let streams = 0;
  let probes = 0;
  let probeSucceeds = true;
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === path.join(dist, "main/media.js")) {
      if (request === "./media-safety") return {
        ...require(path.join(dist, "main/media-safety")), assertMediaSource: async () => {},
      };
      if (request === "./cloud-sync") return { lookupCloudMeta: (...args) => { lookups++; return lookup(...args); } };
      if (request === "./rclone") return {
        setActiveProbesChecker() {}, getStreamPort: () => mockStreamPort,
        ensureStreamServer: async () => { streams++; return { ok: true, port: mockStreamPort }; },
      };
      if (request === "child_process") return { spawn() {
        probes++;
        const proc = new EventEmitter();
        proc.stdin = new Writable({ write(_chunk, _enc, cb) { cb(); } });
        proc.stdout = new EventEmitter();
        proc.kill = () => { throw new Error("Tests must not terminate a process"); };
        queueMicrotask(() => {
          if (probeSucceeds) proc.stdout.emit("data", Buffer.from(JSON.stringify({
            streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160, color_transfer: "smpte2084" }],
            format: { duration: "100" },
          })));
          proc.emit("close", probeSucceeds ? 0 : 1);
        });
        return proc;
      } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const media = require(path.join(dist, "main/media"));
  Module._load = originalLoad;
  t.after(() => {
    mockStreamServer.closeAllConnections();
    mockStreamServer.close();
    Module._load = originalLoad;
    events.setSyncSink(null);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("gwatch-meta-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function settled() {
    const deadline = Date.now() + 3000;
    while (media.getPendingProbeCount() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(media.getPendingProbeCount(), 0);
  }

  await t.test("Railway hit is persisted, not echoed, and reused after cache reload", async () => {
    const key = "Movie.mkv|100|version1";
    lookup = async () => ({ status: "found", meta: { hdr: "Dolby Vision", duration: 100 } });
    media.scheduleProbe(key, "Movie.mkv");
    await settled();
    assert.equal(store.lookupMetaCached(key).hdr, "Dolby Vision");
    assert.equal(probes, 0);
    assert.equal(streams, 0);
    assert.equal(writes.length, 0);
    store.loadAllCaches();
    media.scheduleProbe(key, "Movie.mkv");
    await settled();
    assert.equal(lookups, 1);
    assert.equal(store.lookupMetaCached("Movie.mkv|100|version2", "Movie.mkv", 100), null);
  });

  await t.test("one confirmed Railway miss probes only that file and deduplicates concurrent requests", async () => {
    const key = "Second.mkv|200|version1";
    lookup = async () => ({ status: "missing" });
    media.scheduleProbe(key, "Second.mkv");
    media.scheduleProbe(key, "Second.mkv");
    await settled();
    assert.equal(probes, 1);
    assert.equal(streams, 1);
    assert.equal(store.lookupMetaCached(key).hdr, "HDR10");
    assert.deepEqual(writes.map((item) => item.endpoint), ["/api/meta"]);
    media.scheduleProbe(key, "Second.mkv");
    await settled();
    assert.equal(probes, 1);
  });

  await t.test("unavailable Railway never falls back to media reads and cooldown survives pulls/reloads", async () => {
    const key = "Offline.mkv|300|version1";
    lookup = async () => ({ status: "unavailable" });
    media.scheduleProbe(key, "Offline.mkv");
    await settled();
    const before = lookups;
    store.applySharedState({ library: { version: 1, files: [{ Path: "Offline.mkv", Name: "Offline.mkv", Size: 300, ModTime: "version1", MimeType: "" }] }, meta: {} });
    store.loadAllCaches();
    media.scheduleProbe(key, "Offline.mkv");
    await settled();
    assert.equal(lookups, before);
    assert.equal(probes, 1);
    assert.equal(store.lookupMetaCached(key).error, "cloud-unavailable");
    store.setMetaEntry(key, { error: "cloud-unavailable", probedAt: Date.now() - 60_001 });
    lookup = async () => ({ status: "found", meta: { hdr: "HLG" } });
    media.scheduleProbe(key, "Offline.mkv");
    await settled();
    assert.equal(store.lookupMetaCached(key).hdr, "HLG");
    assert.equal(probes, 1);
  });

  await t.test("cache arriving during lookup wins and progress-only state does not erase it", async () => {
    const key = "Race.mkv|400|version1";
    lookup = async () => {
      store.setMetaEntry(key, { hdr: "HDR10+" }, true, false);
      return { status: "missing" };
    };
    media.scheduleProbe(key, "Race.mkv");
    await settled();
    store.applySharedState({ progress: {} });
    assert.equal(store.lookupMetaCached(key).hdr, "HDR10+");
    assert.equal(probes, 1);
  });

  await t.test("queued probes recheck caches after waiting for a slot", async () => {
    const releases = [];
    lookup = () => new Promise((resolve) => releases.push(() => resolve({ status: "found", meta: { hdr: "SDR" } })));
    for (let i = 0; i < 6; i++) media.scheduleProbe(`Queued${i}.mkv|500|v1`, `Queued${i}.mkv`);
    assert.equal(releases.length, 5);
    const before = lookups;
    store.setMetaEntry("Queued5.mkv|500|v1", { hdr: "HLG" }, true, false);
    releases.forEach((release) => release());
    await settled();
    assert.equal(lookups, before);
    assert.equal(probes, 1);
  });

  await t.test("failed probes persist backoff and can retry on a later request", async () => {
    const key = "Failed.mkv|600|v1";
    lookup = async () => ({ status: "missing" });
    probeSucceeds = false;
    media.scheduleProbe(key, "Failed.mkv");
    await settled();
    assert.equal(probes, 2);
    assert.equal(key in store.getSharedState().meta, false);
    store.loadAllCaches();
    media.scheduleProbe(key, "Failed.mkv");
    await settled();
    assert.equal(probes, 2);
    store.setMetaEntry(key, { error: true, probedAt: Date.now() - 3_600_001 });
    probeSucceeds = true;
    media.scheduleProbe(key, "Failed.mkv");
    await settled();
    assert.equal(probes, 3);
    assert.equal(store.lookupMetaCached(key).hdr, "HDR10");
  });

  await t.test("local probing does not consult Railway or start a remote stream", async () => {
    const beforeLookups = lookups;
    const beforeStreams = streams;
    media.scheduleLocalProbe("@local/movie.mkv|10|v1", "fixture-local.mkv");
    await settled();
    assert.equal(lookups, beforeLookups);
    assert.equal(streams, beforeStreams);
    assert.equal(store.lookupMetaCached("@local/movie.mkv|10|v1").hdr, "HDR10");
  });

  await t.test("a successful move publishes source metadata under the exact uploaded version", async () => {
    const sourcePath = path.join(root, "Moved.mkv");
    const relPath = "Test/Moved.mkv";
    const modTime = "2024-01-02T03:04:05.123Z";
    fs.writeFileSync(sourcePath, Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"));
    fs.utimesSync(sourcePath, new Date(modTime), new Date(modTime));
    const size = fs.statSync(sourcePath).size;
    const key = `${relPath}|${size}|${modTime}`;
    const before = { probes, lookups, streams };
    const steps = [];
    config.getResolvedBins = () => ({ ffprobe: "fixture-ffprobe", rclone: "fixture-rclone", mpv: null });
    Module._load = function (request, parent, isMain) {
      if (parent?.filename === path.join(dist, "main/jobs.js")) {
        if (request === "./tray") return {};
        if (request === "./rclone") return {
          async verifyRemoteFile(remotePath) {
            steps.push(["stat", remotePath]);
            return { info: { Size: size, ModTime: modTime, MimeType: "" } };
          },
          markStreamDirty() {},
        };
        if (request === "node:child_process") return {
          ...originalLoad.call(this, request, parent, isMain),
          spawn(bin, args) {
            steps.push([bin, args[0]]);
            const proc = new EventEmitter();
            proc.stdin = new Writable({
              write(_chunk, _enc, cb) { cb(); },
              final(cb) {
                steps.push(["source probes at move", probes - before.probes]);
                cb();
                queueMicrotask(() => proc.emit("close", 0));
              },
            });
            return proc;
          },
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    const jobs = require(path.join(dist, "main/jobs"));
    Module._load = originalLoad;
    jobs.enqueueUploadFilesJobs({ paths: [sourcePath], dest: "Test", move: true });
    await new Promise((resolve) => jobs.setJobsChangeListener((active) => {
      if (!active && steps.some(([step]) => step === "stat")) resolve();
    }));
    jobs.setJobsChangeListener(null);

    assert.deepEqual(steps, [["fixture-rclone", "rcat"], ["source probes at move", 1], ["stat", relPath]]);
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(lookups, before.lookups);
    assert.equal(streams, before.streams);
    assert.equal(store.getLibrarySnapshot().files.find((item) => item.Path === relPath).ModTime, modTime);
    assert.equal(store.lookupMetaCached(key).hdr, "HDR10");
    assert.equal(store.lookupMetaCached(key).width, 3840);
    assert.equal(writes.filter(({ endpoint, payload }) => endpoint === "/api/meta" && payload.cacheKey === key).length, 1);
  });
});

test("metadata lookup distinguishes missing records from unavailable and older servers", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-meta-http-test-"));
  const config = require(path.join(dist, "main/config"));
  config.getDataDir = () => root;
  const oldUrl = process.env.GWATCH_SYNC_URL;
  const oldToken = process.env.GWATCH_SYNC_TOKEN;
  const oldFetch = global.fetch;
  const originalLoad = Module._load;
  process.env.GWATCH_SYNC_URL = "http://127.0.0.1:1";
  process.env.GWATCH_SYNC_TOKEN = "fixture";
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === path.join(dist, "main/cloud-sync.js") && request === "./sync-engine") {
      return { SyncEngine: class { start() {} stop() {} enqueue() {} } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const cloud = require(path.join(dist, "main/cloud-sync"));
  Module._load = originalLoad;
  cloud.startCloudSync(() => {});
  t.after(() => {
    cloud.stopCloudSync();
    Module._load = originalLoad;
    global.fetch = oldFetch;
    if (oldUrl === undefined) delete process.env.GWATCH_SYNC_URL; else process.env.GWATCH_SYNC_URL = oldUrl;
    if (oldToken === undefined) delete process.env.GWATCH_SYNC_TOKEN; else process.env.GWATCH_SYNC_TOKEN = oldToken;
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("gwatch-meta-http-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  let response = { ok: true, json: async () => ({ meta: null }) };
  global.fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:1/api/meta/lookup?cacheKey=Movie.mkv%7C100%7Cv1");
    assert.equal(options.headers.Authorization, "Bearer fixture");
    return response;
  };
  const key = "Movie.mkv|100|v1";
  assert.deepEqual(await cloud.lookupCloudMeta(key), { status: "missing" });
  response = { ok: true, json: async () => ({ meta: { hdr: "HDR10" } }) };
  assert.deepEqual(await cloud.lookupCloudMeta(key), { status: "found", meta: { hdr: "HDR10" } });
  for (const status of [404, 405, 401, 500]) {
    response = { ok: false, status };
    assert.deepEqual(await cloud.lookupCloudMeta(key), { status: "unavailable" });
  }
  response = { ok: true, json: async () => ({ unexpected: "response" }) };
  assert.deepEqual(await cloud.lookupCloudMeta(key), { status: "unavailable" });
  global.fetch = async () => { throw new Error("offline"); };
  assert.deepEqual(await cloud.lookupCloudMeta(key), { status: "unavailable" });
});
