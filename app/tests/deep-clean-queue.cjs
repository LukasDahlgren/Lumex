const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Writable } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { createDeepCleanQueue } = require(path.join(dist, "main/deep-clean-queue.js"));

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await tick(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-dcq-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const readQueue = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** A run whose outcome the test controls. */
function controlledRuns() {
  const runs = [];
  return {
    runs,
    start(entry) {
      let resolve;
      const done = new Promise((r) => { resolve = r; });
      const run = { entry, jobId: `job-${runs.length}`, done, cancelled: false, resolve,
        async cancel() { run.cancelled = true; resolve({ status: "cancelled" }); return { ok: true }; } };
      runs.push(run);
      return run;
    },
  };
}

// ---- queue behavior ---------------------------------------------------------

test("queue persists across restart: order, failures and the idle setting survive; a running entry resumes", async (t) => {
  const file = path.join(tempDir(t), "queue.json");
  const first = controlledRuns();
  const queue = createDeepCleanQueue({ file, start: first.start });
  queue.setIdleOnly(true);
  queue.enqueue("A/One.mkv");
  queue.enqueue("Two.mkv");
  queue.enqueue("Three.mkv");
  await until(() => first.runs.length === 1, "first run");
  assert.deepEqual(queue.snapshot().entries.map((e) => [e.path, e.state]),
    [["A/One.mkv", "running"], ["Two.mkv", "queued"], ["Three.mkv", "queued"]]);
  // The app stops mid-run (not a user cancel).
  queue.shutdown();
  first.runs[0].resolve({ status: "interrupted" });
  await queue.idle();

  const second = controlledRuns();
  const restarted = createDeepCleanQueue({ file, start: second.start, canStart: () => true });
  assert.equal(restarted.snapshot().idleOnly, true);
  assert.deepEqual(restarted.snapshot().entries.map((e) => [e.path, e.state]),
    [["A/One.mkv", "queued"], ["Two.mkv", "queued"], ["Three.mkv", "queued"]]);
  restarted.pump();
  await until(() => second.runs.length === 1, "resumed run");
  assert.equal(second.runs[0].entry.path, "A/One.mkv");
  second.runs[0].resolve({ status: "done" });
  await until(() => second.runs.length === 2, "second movie after the first");
  assert.equal(second.runs[1].entry.path, "Two.mkv");
  restarted.shutdown();
  second.runs[1].resolve({ status: "interrupted" });
  await restarted.idle();
});

test("one movie runs at a time; failure is kept with its reason and does not block the next", async (t) => {
  const file = path.join(tempDir(t), "queue.json");
  const { runs, start } = controlledRuns();
  const queue = createDeepCleanQueue({ file, start });
  queue.enqueue("One.mkv");
  queue.enqueue("Two.mkv");
  assert.equal(queue.enqueue("One.mkv").entry.state, "running", "duplicates reuse the entry");
  await until(() => runs.length === 1, "first run");
  await tick(30);
  assert.equal(runs.length, 1, "the second movie waits");
  runs[0].resolve({ status: "failed", error: "Could not verify the cleaned movie." });
  await until(() => runs.length === 2, "second run");
  const [one, two] = queue.snapshot().entries;
  assert.deepEqual([one.state, one.error, two.state], ["failed", "Could not verify the cleaned movie.", "running"]);
  assert.equal(readQueue(file).entries[0].error, "Could not verify the cleaned movie.");
  assert.equal(queue.retry(one.id).ok, true);
  runs[1].resolve({ status: "done" });
  await until(() => runs.length === 3, "retry runs after the second movie");
  assert.equal(runs[2].entry.path, "One.mkv");
  assert.equal(queue.snapshot().entries.length, 1);
  runs[2].resolve({ status: "done" });
  await queue.idle();
  assert.deepEqual(queue.snapshot().entries, []);
});

test("reorder, cancel, idle-only gating and already-cleaned movies", async (t) => {
  const file = path.join(tempDir(t), "queue.json");
  const { runs, start } = controlledRuns();
  let playing = true;
  const done = new Set(["Done.mkv"]);
  const queue = createDeepCleanQueue({ file, start, canStart: () => !playing, isAlreadyDone: (p) => done.has(p) });
  queue.setIdleOnly(true);
  for (const name of ["A.mkv", "Done.mkv", "B.mkv", "C.mkv"]) queue.enqueue(name);
  await tick(30);
  assert.equal(runs.length, 0, "idle-only holds the queue while something plays");
  const id = (p) => queue.snapshot().entries.find((e) => e.path === p).id;
  assert.deepEqual(queue.snapshot().entries.map((e) => e.path), ["A.mkv", "B.mkv", "C.mkv"], "already-cleaned movies never join the queue");
  assert.equal(queue.move(id("C.mkv"), "top").ok, true);
  assert.equal(queue.move(id("B.mkv"), "up").ok, true);
  assert.deepEqual(queue.snapshot().entries.map((e) => e.path), ["C.mkv", "B.mkv", "A.mkv"]);
  assert.equal((await queue.cancel(id("A.mkv"))).ok, true);
  playing = false;
  queue.pump();
  await until(() => runs.length === 1, "run after playback stops");
  assert.deepEqual(queue.snapshot().entries.map((e) => e.path), ["C.mkv", "B.mkv"]);
  assert.equal(runs[0].entry.path, "C.mkv");
  // Cancelling the running entry stops its run and removes it.
  assert.equal((await queue.cancel(runs[0].entry.id)).ok, true);
  assert.equal(runs[0].cancelled, true);
  await until(() => runs.length === 2, "next after cancel");
  assert.equal(runs[1].entry.path, "B.mkv");
  assert.equal(queue.snapshot().entries.some((e) => e.path === "C.mkv"), false);
  queue.shutdown();
  runs[1].resolve({ status: "interrupted" });
  await queue.idle();
});

test("only a cleaner-shaped staging name next to the movie is ever trusted from disk", async (t) => {
  const file = path.join(tempDir(t), "queue.json");
  const good = ".lumex-clean-11111111-2222-3333-4444-555555555555.stage.mkv";
  fs.writeFileSync(file, JSON.stringify({ version: 1, idleOnly: false, entries: [
    { id: "aaaaaaaa", path: "Movie.mkv", state: "running", addedAt: 1, attempts: 1, stage: "Other.mkv" },
    { id: "bbbbbbbb", path: "Dir/Film.mkv", state: "running", addedAt: 1, attempts: 1, stage: `../${good}` },
    { id: "cccccccc", path: "Dir/Two.mkv", state: "running", addedAt: 1, attempts: 1, stage: good },
    { id: "dddddddd", path: "Dir/Three.mkv", state: "running", addedAt: 1, attempts: 1, stage: `Dir/${good}` },
    { id: "eeeeeeee", path: "Four.mkv", state: "running", addedAt: 1, attempts: 1, stage: ".lumex-clean-x.stage.mkv" },
  ] }));
  const queue = createDeepCleanQueue({ file, start: () => { throw new Error("not started"); } });
  assert.deepEqual(queue.orphanStages, [{ path: "Dir/Three.mkv", stage: `Dir/${good}` }]);
  assert.equal(queue.snapshot().entries.length, 5, "entries survive; only the untrusted stage names are dropped");
  queue.shutdown();
});

test("a staging object recorded before a crash is reported as an orphan, not kept", async (t) => {
  const file = path.join(tempDir(t), "queue.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, idleOnly: false, entries: [
    { id: "aaaaaaaa", path: "Movie.mkv", state: "running", addedAt: 1, attempts: 1, stage: ".lumex-clean-11111111-2222-3333-4444-555555555555.stage.mkv" },
    { id: "bbbbbbbb", path: "../escape.mkv", state: "queued", addedAt: 2, attempts: 0 },
  ] }));
  const queue = createDeepCleanQueue({ file, start: () => { throw new Error("not started"); } });
  assert.deepEqual(queue.orphanStages, [{ path: "Movie.mkv", stage: ".lumex-clean-11111111-2222-3333-4444-555555555555.stage.mkv" }]);
  assert.deepEqual(queue.snapshot().entries.map((e) => [e.path, e.state, e.stage]), [["Movie.mkv", "queued", undefined]]);
  queue.shutdown();
});

// ---- transfer + cloud cleaner, with a fake cloud -----------------------------

function loadIsolatedModule(filePath, mocks) {
  const mod = new Module(filePath, module);
  mod.filename = filePath;
  mod.paths = Module._nodeModulePaths(path.dirname(filePath));
  mod.require = (req) => (req in mocks ? mocks[req] : Module.prototype.require.call(mod, req));
  mod._compile(fs.readFileSync(filePath, "utf8"), filePath);
  return mod.exports;
}

const REMOTE = "movies-crypt:";
const MKV = Buffer.concat([Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"), Buffer.alloc(48, 7)]);

/** In-memory cloud, fake rclone processes and a stubbed sandbox remux. */
let nextId = 1; // Shared so objects from a "previous launch" never collide with new ones.
function createWorld(t, { cloud = new Map(), dataDir } = {}) {
  dataDir ||= tempDir(t);
  const stamp = (size) => ({ ID: `id-${nextId++}`, Size: size, ModTime: "2026-01-01T00:00:00Z", MimeType: "video/x-matroska" });
  const log = { remux: [], meta: [], deleted: [], moved: [], notifications: [], reads: [] };
  const behaviors = { deep: [], clean: [] };
  const strip = (remote) => remote.replace(REMOTE, "");

  const execFile = (file, args, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    const command = args[0];
    try {
      if (command === "deletefile") {
        const name = strip(args[1]);
        log.deleted.push(name);
        if (!cloud.has(name)) throw Object.assign(new Error("not found"), { code: 4 });
        cloud.delete(name);
      } else if (command === "moveto") {
        const [from, to] = [strip(args[1]), strip(args[2])];
        log.moved.push([from, to]);
        if (!cloud.has(from) || cloud.has(to)) throw new Error("move refused");
        cloud.set(to, cloud.get(from));
        cloud.delete(from);
      }
      done(null, "", "");
    } catch (error) { done(error); }
    return new EventEmitter();
  };

  // `rclone rcat` stages the object as bytes arrive.
  const spawn = (bin, args) => {
    const proc = new EventEmitter();
    const name = strip(args[1]);
    let size = 0;
    proc.pid = 4242;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({
      write(chunk, _enc, cb) { size += chunk.length; cloud.set(name, { ...(cloud.get(name) || stamp(0)), Size: size }); cb(); },
      final(cb) { cb(); setImmediate(() => { proc.exitCode = 0; proc.emit("exit", 0, null); proc.emit("close", 0, null); }); },
    });
    proc.kill = () => {
      proc.killed = true;
      proc.stdin.destroy();
      setImmediate(() => { proc.signalCode = "SIGTERM"; proc.emit("exit", null, "SIGTERM"); proc.emit("close", null, "SIGTERM"); });
      return true;
    };
    return proc;
  };

  const download = Buffer.from(Array.from({ length: 200 }, (_, i) => i));
  const bytesBody = (data) => new ReadableStream({
    start(controller) { for (let at = 0; at < data.length; at += 64) controller.enqueue(new Uint8Array(data.subarray(at, at + 64))); controller.close(); },
  });
  const body = (bytes) => new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes)); controller.close(); } });

  const mocks = {
    electron: { Notification: { isSupported: () => false } },
    "./tray": { resolveIconPath: () => null },
    "node:child_process": { execFile, spawn },
    "./config": {
      REMOTE,
      createRcloneEnv: () => ({}),
      findFfmpeg: () => "ffmpeg",
      findFreePort: async () => 50000,
      getDataDir: () => dataDir,
      getDeepCleanQueuePath: () => path.join(dataDir, "deep-clean-queue.json"),
      getMovieCopiesPath: () => path.join(dataDir, "movie-copies.json"),
      getCopySourcesDir: () => path.join(dataDir, "copy-sources"),
      getResolvedBins: () => ({ rclone: "rclone", ffprobe: "ffprobe", mpv: null }),
      utcNowIso: () => "2026-01-01T00:00:00.000Z",
    },
    "./rclone": {
      ensureStreamServer: async (rel) => ({ ok: true, url: `http://127.0.0.1:1/${encodeURIComponent(rel)}` }),
      fetchRcStats: async () => null,
      getStreamPid: () => null,
      markStreamDirty() {},
      normalizeSourceRemote: (r) => r,
      statSourceRemoteFile: async () => ({ status: "missing" }),
      verifyRemoteFile: async (rel) => (cloud.has(rel) ? { status: "ok", info: { Path: rel, Name: path.basename(rel), ...cloud.get(rel) } } : { status: "missing" }),
    },
    "./store": {
      getSanitizedDrivePaths: (deepOnly) => [...library.entries()].filter(([, m]) => m.sanitized && (!deepOnly || m.sanitized.mode === "reencode")).map(([p]) => p),
      migrateMetaCachePath() {},
      renameLibraryItem() {},
      renameOverridePath() {},
      setMetaEntry(key, meta) { log.meta.push([key, meta]); const rel = key.split("|")[0]; library.set(rel, { ...(library.get(rel) || {}), ...meta }); },
      upsertLibraryItem: (rel, opts) => ({ Path: rel, Name: path.basename(rel), Size: opts.size || 0, ModTime: opts.modTime || "", MimeType: opts.mimeType || "" }),
    },
    "./media": {
      parseFfprobeData: () => ({ duration: 10 }),
      runFfprobe: async () => JSON.stringify({ streams: [{ codec_type: "video" }], format: { duration: "10" } }),
      scheduleProbe() {},
    },
    "./cloud-sync": { renamePlayback() {} },
    "./player": { hasActivePlayers: () => false, renameActivePlayback() {} },
    "./url-pipe": {
      openUrlForRamPipe: async (url, filename) => ({ filename, contentLength: 200, body: bytesBody(download) }),
    },
    "./diagnostic-log": { diagnosticLog() {} },
    "./transfer-process": { setTransferProcessPaused: async () => {} },
    "./drive-activity": { recordDriveCounter() {} },
    "./remux": {
      async remuxToStream(input, consume, options) {
        log.remux.push({ deepClean: options.deepClean === true, filename: input.filename, ...(options.quality ? { quality: options.quality } : {}) });
        const behavior = (options.deepClean ? behaviors.deep : behaviors.clean).shift();
        await behavior?.(input, consume, options);
        if (!behavior || !behavior.consumed) await consume(body(options.deepClean ? 80 : 120), options.signal);
      },
    },
  };
  const library = new Map();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const rel = decodeURIComponent(String(url).split("/").pop());
    const file = cloud.get(rel);
    log.reads.push(rel);
    return new Response(body(file ? file.Size : 0), { status: 200, headers: { "content-length": String(file?.Size ?? 0) } });
  };
  t.after(() => { global.fetch = originalFetch; });

  mocks["./movie-copies"] = loadIsolatedModule(path.join(dist, "main/movie-copies.js"), mocks);
  mocks["./jobs-external"] = loadIsolatedModule(path.join(dist, "main/jobs-external.js"), mocks);
  mocks["./jobs-clean-recovery"] = loadIsolatedModule(path.join(dist, "main/jobs-clean-recovery.js"), mocks);
  const jobs = loadIsolatedModule(path.join(dist, "main/jobs.js"), mocks);
  t.after(() => { try { jobs.stopAllJobs(); } catch { /* already stopped */ } });
  const queueFile = path.join(dataDir, "deep-clean-queue.json");
  const finished = async (jobId) => until(async () => ["done", "error", "cancelled"].includes((await jobs.getMergedJobs())[jobId]?.status), `job ${jobId}`);
  const stages = () => [...cloud.keys()].filter((name) => name.includes(".lumex-"));
  return { download, copies: mocks["./movie-copies"], jobs, cloud, log, behaviors, library, queueFile, dataDir, stamp, finished, stages };
}

test("transfer cleans the container inline, marks Cleaned, then a queued Deep Clean swaps the movie recoverably", async (t) => {
  const world = createWorld(t);
  const { jobs, cloud, log, finished } = world;
  // A transfer asked for Deep Clean: the inline step must be the fast container clean only.
  const jobId = jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Movie.mp4", filename: "Movie.mp4", deepClean: true });
  await finished(jobId);
  assert.equal((await jobs.getMergedJobs())[jobId].status, "done");
  assert.equal(log.remux[0].deepClean, false, "downloads never deep clean inline");
  assert.equal(log.meta[0][1].sanitized.mode, "remux", "the movie is marked Cleaned");
  assert.equal(cloud.get("Movie.mkv").Size, 120);
  const containerClean = cloud.get("Movie.mkv");

  // The background Deep Clean was queued by the transfer and runs on its own.
  await until(() => log.remux.length === 2, "background Deep Clean");
  assert.equal(log.remux[1].deepClean, true);
  await until(() => log.meta.some(([, meta]) => meta.sanitized?.mode === "reencode"), "Deep Cleaned mark");
  await until(async () => (await jobs.getDeepCleanQueueState()).items.length === 0, "queue empty");
  assert.equal(cloud.get("Movie.mkv").Size, 80, "the re-encoded movie replaced the container-clean copy");
  assert.notEqual(cloud.get("Movie.mkv").ID, containerClean.ID);
  assert.deepEqual(world.stages(), [], "the stage and the retired original are gone");
  assert.deepEqual(readQueue(world.queueFile).entries, []);
});

test("a transfer makes the smaller copy from the original before Deep Clean replaces it", async (t) => {
  const { jobs, cloud, log, finished, copies, stages } = createWorld(t);
  await finished(jobs.enqueueCopyUrlJob({
    url: "https://downloads.example/Movie.mp4", filename: "Movie.mp4", dest: "Films", deepClean: true, copies: ["1080p"] }));
  await until(() => log.remux.length === 3, "copy, then Deep Clean");
  await until(async () => (await jobs.getDeepCleanQueueState()).items.length === 0, "queue empty");
  assert.deepEqual(log.remux.slice(1).map((run) => run.quality), [{ resolution: "1080p", videoKbps: 5000, mp4: true }, undefined]);
  const copy = "Films/.lumex-copy-1080p-Movie.mp4";
  assert.deepEqual(copies.getMovieCopies("Films/Movie.mkv").map(({ kind, path: file, size }) => [kind, file, size]), [["1080p", copy, 80]]);
  assert.deepEqual(stages(), [copy], "only the finished copy is left beside the movie");
  assert.ok(cloud.has("Films/Movie.mkv"));
  assert.match(jobs.enqueueMovieCopy("Films/Movie.mkv", "1080p").error, /already has/);
});

test("a movie replaced while its copy is being made gets no copy, and a failed copy can be retried", async (t) => {
  const cloud = new Map();
  const world = createWorld(t, { cloud });
  const { jobs, copies, stages, behaviors } = world;
  cloud.set("Movie.mkv", { ...world.stamp(120) });
  behaviors.deep.push(async () => { cloud.set("Movie.mkv", { ...world.stamp(130) }); });
  assert.equal(jobs.enqueueMovieCopy("Movie.mkv", "4k").ok, true);
  await until(async () => (await jobs.getDeepCleanQueueState()).items[0]?.state === "failed", "failed copy");
  const [item] = (await jobs.getDeepCleanQueueState()).items;
  assert.equal(item.copy, "4k");
  assert.match(item.error, /changed while/);
  assert.deepEqual([stages(), copies.getMovieCopies("Movie.mkv")], [[], []]);
  assert.equal(jobs.retryDeepClean(item.id).ok, true);
  await until(() => copies.getMovieCopies("Movie.mkv").length === 1, "copy after retry");
  assert.equal(cloud.get("Movie.mkv").Size, 130, "the movie itself is only read");
});

const gate = () => { let open; const opened = new Promise((resolve) => { open = resolve; }); return { open, opened }; };
const readAll = async (stream) => Buffer.from(await new Response(stream).arrayBuffer());
const tempFiles = (world) => fs.existsSync(path.join(world.dataDir, "copy-sources")) ? fs.readdirSync(path.join(world.dataDir, "copy-sources")) : [];
const idle = (world) => until(async () => (await world.jobs.getDeepCleanQueueState()).items.length === 0, "queue empty");

test("an upload makes its copies from the local file meanwhile, and only then deletes it", async (t) => {
  const world = createWorld(t);
  const { jobs, cloud, copies, log, behaviors, finished } = world;
  const file = path.join(world.dataDir, "Movie.mkv");
  fs.writeFileSync(file, world.download);
  const uploading = gate(), copying = gate();
  const read = [];
  behaviors.clean.push(() => uploading.opened);
  behaviors.deep.push(async (input) => { read.push(await readAll(input.body)); });
  behaviors.deep.push(async (input) => { read.push(await readAll(input.body)); await copying.opened; });
  const [jobId] = jobs.enqueueUploadFilesJobs({ paths: [file], move: true, copies: ["1080p", "4k"], deepClean: true });
  await until(() => log.remux.length === 2 && world.stages().length === 1, "the copy is uploaded before its movie");
  await tick(30);
  assert.deepEqual([...cloud.keys()], world.stages(), "nothing is published before the movie");
  const saved = readQueue(world.queueFile);
  assert.deepEqual([saved.entries, saved.copies], [[], undefined], "a restart does not look for a movie that never arrived");
  assert.deepEqual(saved.pendingStages, [{ path: "Movie.mkv", stage: world.stages()[0] }]);
  uploading.open();
  await finished(jobId);
  assert.match((await jobs.getMergedJobs())[jobId].log, /local file is deleted after/);
  await until(() => read.length === 2, "the second copy");
  assert.equal(copies.getMovieCopies("Movie.mkv").length, 1);
  assert.ok(fs.existsSync(file), "the file stays while a copy still needs it");
  assert.equal(readQueue(world.queueFile).copies.length, 1, "the rest is remembered now");
  copying.open();
  await idle(world);
  assert.equal(copies.getMovieCopies("Movie.mkv").length, 2);
  assert.equal(fs.existsSync(file), false);
  for (const data of read) assert.deepEqual(data, world.download);
  assert.deepEqual(log.reads, ["Movie.mkv"], "only Deep Clean read the movie back");
});

test("a failed upload leaves no copy behind and keeps the local file", async (t) => {
  const world = createWorld(t);
  const file = path.join(world.dataDir, "Movie.mkv");
  fs.writeFileSync(file, world.download);
  const uploading = gate();
  world.behaviors.clean.push(async () => { await uploading.opened; throw new Error("The upload broke."); });
  const [jobId] = world.jobs.enqueueUploadFilesJobs({ paths: [file], move: true, copies: ["1080p", "4k"] });
  await until(() => world.stages().length === 1, "the copy is waiting for its movie");
  uploading.open();
  await world.finished(jobId);
  await idle(world);
  await until(() => world.cloud.size === 0, "the copy is removed");
  assert.deepEqual(world.copies.getMovieCopies("Movie.mkv"), []);
  assert.ok(fs.existsSync(file));
});

test("cancelling a copy that waits for its movie leaves the upload alone", async (t) => {
  const world = createWorld(t);
  const file = path.join(world.dataDir, "Movie.mkv");
  fs.writeFileSync(file, world.download);
  const uploading = gate();
  world.behaviors.clean.push(() => uploading.opened);
  const [jobId] = world.jobs.enqueueUploadFilesJobs({ paths: [file], move: true, copies: ["1080p"] });
  await until(() => world.log.remux.length === 2 && world.stages().length === 1, "the copy");
  const [item] = (await world.jobs.getDeepCleanQueueState()).items;
  assert.equal((await world.jobs.cancelDeepClean(item.id)).ok, true);
  assert.deepEqual(world.stages(), []);
  uploading.open();
  await world.finished(jobId);
  await until(() => !fs.existsSync(file), "the uploaded file is deleted");
  assert.deepEqual([...world.cloud.keys()], ["Movie.mkv"], "the cancelled copy does not come back");
});

test("with temporary disk space, a download feeds its copy without a second download", async (t) => {
  const world = createWorld(t);
  const { jobs, log, behaviors, finished } = world;
  const request = { url: "https://downloads.example/Movie.mp4", filename: "Movie.mp4", copies: ["1080p"] };
  assert.equal((await jobs.getDeepCleanQueueState()).tempDisk, false, "off unless asked for");
  jobs.setMovieCopyTempDisk(true);
  assert.equal(readQueue(world.queueFile).tempDisk, true);
  const uploading = gate();
  let uploaded, copied, onDisk;
  behaviors.clean.push(async (input) => { uploaded = await readAll(input.body); await uploading.opened; });
  behaviors.deep.push(async (input) => {
    copied = await readAll(input.body);
    onDisk = fs.readFileSync(path.join(world.dataDir, "copy-sources", tempFiles(world)[0]));
  });
  const jobId = jobs.enqueueCopyUrlJob(request);
  await until(() => copied && world.stages().length === 1, "the copy is made during the transfer");
  assert.deepEqual(uploaded, world.download);
  assert.deepEqual(copied, world.download);
  assert.equal(onDisk.length, 200);
  assert.equal(onDisk.includes(world.download.subarray(0, 16)), false, "the temporary file is encrypted");
  uploading.open();
  await finished(jobId);
  await idle(world);
  assert.equal(world.copies.getMovieCopies("Movie.mkv").length, 1);
  assert.deepEqual([log.reads, tempFiles(world)], [[], []], "nothing read back, nothing left on disk");
});

test("a copy falls back to the cloud when its temporary file is incomplete", async (t) => {
  const world = createWorld(t);
  world.jobs.setMovieCopyTempDisk(true);
  // Stops reading early, as a restarted download would.
  world.behaviors.clean.push(async (input) => { await input.body.cancel(); });
  world.behaviors.deep.push(async (input) => { await readAll(input.body); });
  await world.finished(world.jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Movie.mp4", filename: "Movie.mp4", copies: ["1080p"] }));
  await until(() => world.copies.getMovieCopies("Movie.mkv").length === 1, "copy from the cloud");
  assert.deepEqual([world.log.reads, tempFiles(world)], [["Movie.mkv"], []]);
});

test("quitting removes the temporary file; the next launch makes the copy from the cloud", async (t) => {
  const cloud = new Map();
  const dataDir = tempDir(t);
  const first = createWorld(t, { cloud, dataDir });
  first.jobs.setMovieCopyTempDisk(true);
  first.behaviors.clean.push(async (input) => { await readAll(input.body); });
  first.behaviors.deep.push((input, consume, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  await first.finished(first.jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Movie.mp4", filename: "Movie.mp4", copies: ["1080p"] }));
  await until(() => first.log.remux.length === 2, "copy running");
  assert.equal(tempFiles(first).length, 1);
  first.jobs.stopAllJobs();
  await tick(30);
  assert.deepEqual(tempFiles(first), []);
  assert.deepEqual(readQueue(first.queueFile).copies.map((entry) => [entry.path, entry.copy, entry.state]), [["Movie.mkv", "1080p", "queued"]]);

  const leftover = path.join(dataDir, "copy-sources", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp");
  fs.writeFileSync(leftover, "left by a crash");
  const second = createWorld(t, { cloud, dataDir });
  second.jobs.startDeepCleanQueue();
  assert.equal(fs.existsSync(leftover), false);
  await until(() => second.copies.getMovieCopies("Movie.mkv").length === 1, "copy after the restart");
  assert.deepEqual(second.log.reads, ["Movie.mkv"]);
});

test("a temporary file is followed while it grows, and refused when the drive is too full", async (t) => {
  const { TempFileSource } = require(path.join(dist, "main/copy-sources.js"));
  const dir = path.join(tempDir(t), "copy-sources");
  await assert.rejects(TempFileSource.open(dir, "Movie.mkv", 2 ** 52, () => {}), /Not enough free disk space/);
  assert.deepEqual(fs.readdirSync(dir), []);

  const MiB = 1024 ** 2;
  const total = 66 * MiB;
  const problems = [];
  const source = await TempFileSource.open(dir, "Movie.mkv", total, (error) => problems.push(error));
  const block = require("node:crypto").randomBytes(MiB);
  const rest = gate();
  let sent = 0;
  const passed = readAll(source.tee(new ReadableStream({
    async pull(controller) {
      if (sent === 65) await rest.opened;
      if (sent === 66) return controller.close();
      sent += 1;
      controller.enqueue(new Uint8Array(block));
    },
  }, { highWaterMark: 0 })));
  const { body, contentLength } = await source.input(new AbortController().signal);
  assert.equal(contentLength, total);
  const copied = readAll(body);
  await until(() => Boolean(source.waiting()), "the reader catches up");
  rest.open();
  const [through, copy] = await Promise.all([passed, copied]);
  assert.equal(through.length, total);
  assert.ok(through.equals(copy));
  assert.ok(copy.subarray(65 * MiB).equals(block));
  const abort = new AbortController();
  const again = await source.input(abort.signal);
  abort.abort();
  await assert.rejects(readAll(again.body));
  assert.equal(source.usable(), true);
  source.release();
  source.release();
  await assert.rejects(source.input(new AbortController().signal), /gone/);
  await until(() => fs.readdirSync(dir).length === 0, "the file is removed");
  assert.deepEqual(problems, []);
});

test("a failed container clean uploads nothing and queues no Deep Clean", async (t) => {
  const world = createWorld(t);
  world.behaviors.clean.push(async () => { throw new Error("Sandboxed FFmpeg could not remux this video."); });
  const jobId = world.jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Bad.mp4", filename: "Bad.mp4", deepClean: true });
  await world.finished(jobId);
  assert.equal((await world.jobs.getMergedJobs())[jobId].status, "error");
  assert.deepEqual([...world.cloud.keys()], [], "nothing raw reaches the cloud");
  assert.equal(fs.existsSync(world.queueFile) ? readQueue(world.queueFile).entries.length : 0, 0);
});

test("a failed Deep Clean leaves the original intact, removes its staging and stays retryable", async (t) => {
  const cloud = new Map();
  const world = createWorld(t, { cloud });
  const original = { ...world.stamp(120) };
  cloud.set("Movie.mkv", original);
  world.behaviors.deep.push(async (input, consume, options) => {
    await consume(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(40)); c.close(); } }), options.signal);
    throw new Error("Sandboxed FFmpeg could not remux this video.");
  });
  world.behaviors.deep[0].consumed = true;
  assert.equal(world.jobs.enqueueDeepClean("Movie.mkv").ok, true);
  await until(async () => (await world.jobs.getDeepCleanQueueState()).items[0]?.state === "failed", "failed entry");
  const [item] = (await world.jobs.getDeepCleanQueueState()).items;
  assert.match(item.error, /could not remux/);
  assert.deepEqual(cloud.get("Movie.mkv"), original, "the original is untouched");
  assert.deepEqual(world.stages(), [], "the partial staging object was deleted");
  assert.ok(world.log.deleted.some((name) => name.includes(".lumex-clean-")));
  // Retrying uses the same entry and succeeds.
  assert.equal((await world.jobs.retryDeepClean(item.id)).ok, true);
  await until(() => world.log.meta.some(([, meta]) => meta.sanitized?.mode === "reencode"), "retry succeeded");
  assert.equal(cloud.get("Movie.mkv").Size, 80);
});

test("cancelling a running Deep Clean removes its staging and keeps the original", async (t) => {
  const cloud = new Map();
  const world = createWorld(t, { cloud });
  const original = { ...world.stamp(120) };
  cloud.set("Movie.mkv", original);
  let reached;
  const uploading = new Promise((resolve) => { reached = resolve; });
  world.behaviors.deep.push(async (input, consume, options) => {
    // Upload some bytes, then keep the stream open until the run is aborted.
    await consume(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(30));
        options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
        setTimeout(reached, 20);
      },
    }), options.signal);
  });
  world.behaviors.deep[0].consumed = true;
  world.jobs.enqueueDeepClean("Movie.mkv");
  await uploading;
  await until(() => world.stages().length === 1, "staging object while uploading");
  const [item] = (await world.jobs.getDeepCleanQueueState()).items;
  assert.equal(item.state, "running");
  assert.equal((await world.jobs.cancelDeepClean(item.id)).ok, true);
  assert.deepEqual((await world.jobs.getDeepCleanQueueState()).items, [], "the entry is removed");
  assert.deepEqual(world.stages(), [], "the hidden staging object is gone");
  assert.deepEqual(world.cloud.get("Movie.mkv"), original);
  assert.deepEqual(readQueue(world.queueFile).entries, []);
});

test("quitting mid-run keeps the Deep Clean queued; the next launch finishes it", async (t) => {
  const cloud = new Map();
  const dataDir = tempDir(t);
  const first = createWorld(t, { cloud, dataDir });
  cloud.set("Movie.mkv", { ...first.stamp(120) });
  first.behaviors.deep.push(async (input, consume, options) => {
    await consume(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(30));
        options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
      },
    }), options.signal);
  });
  first.behaviors.deep[0].consumed = true;
  first.jobs.enqueueDeepClean("Movie.mkv");
  await until(() => first.stages().length === 1, "upload in flight");
  assert.equal(first.jobs.hasActiveJobs(), false, "a background Deep Clean never holds up quit or update prompts");
  first.jobs.stopAllJobs(); // app quit
  await until(() => first.stages().length === 0, "staging removed on quit");
  assert.deepEqual(readQueue(first.queueFile).entries.map((e) => [e.path, e.state]), [["Movie.mkv", "queued"]]);

  const second = createWorld(t, { cloud, dataDir });
  second.jobs.startDeepCleanQueue();
  await until(() => second.log.meta.some(([, meta]) => meta.sanitized?.mode === "reencode"), "resumed Deep Clean");
  assert.equal(cloud.get("Movie.mkv").Size, 80);
  await until(async () => (await second.jobs.getDeepCleanQueueState()).items.length === 0, "queue drained");
});

test("startup never deletes a cloud object named by an untrusted stage field", async (t) => {
  const cloud = new Map();
  const world = createWorld(t, { cloud });
  cloud.set("Precious.mkv", { ...world.stamp(500) });
  fs.writeFileSync(world.queueFile, JSON.stringify({ version: 1, idleOnly: true, entries: [
    { id: "aaaaaaaa", path: "Missing.mkv", state: "running", addedAt: 1, attempts: 1, stage: "Precious.mkv" },
  ] }));
  world.jobs.startDeepCleanQueue();
  await until(async () => (await world.jobs.getDeepCleanQueueState()).items[0]?.state === "failed", "entry fails safely");
  assert.ok(cloud.has("Precious.mkv"), "an arbitrary object named in the queue file is left alone");
  assert.equal(world.log.deleted.includes("Precious.mkv"), false);
});

test("a crash leaves no orphan: a staging object recorded in the queue is deleted on startup", async (t) => {
  const cloud = new Map();
  const dataDir = tempDir(t);
  const world = createWorld(t, { cloud, dataDir });
  cloud.set(".lumex-clean-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.stage.mkv", { ...world.stamp(10) });
  fs.writeFileSync(world.queueFile, JSON.stringify({ version: 1, idleOnly: true, entries: [
    { id: "aaaaaaaa", path: "Movie.mkv", state: "running", addedAt: 1, attempts: 1, stage: ".lumex-clean-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.stage.mkv" },
  ] }));
  world.jobs.startDeepCleanQueue();
  await until(() => !cloud.has(".lumex-clean-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.stage.mkv"), "orphan removed");
  // The movie itself is gone, so the entry fails cleanly instead of touching anything.
  await until(async () => (await world.jobs.getDeepCleanQueueState()).items[0]?.state === "failed", "entry fails safely");
  assert.match((await world.jobs.getDeepCleanQueueState()).items[0].error, /not found/);
});
