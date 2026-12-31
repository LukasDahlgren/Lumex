// Subtitles the job worker captured must reach the app, whatever stops in between: after a clean they
// can be the only copy. Uses temporary data folders only, and no worker process or cloud storage.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const dist = path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist"), "main");

const electronPath = require.resolve("electron");
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: {} };
process.env.LUMEX_FORCE_JOB_WORKER = "1";
delete process.env.LUMEX_REMOTE;

const BYTES = Buffer.from("captured subtitles");
const entry = (filename, extra) => ({ path: "Movie.mkv", title: "Movie", filename, ordinal: 1, format: "pgs", ...extra });

function dataFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-subtitle-handover-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/** A new start of the app. No worker runs, so it applies what a finished one left on disk. */
function start(dir, env = {}) {
  for (const key of Object.keys(require.cache)) if (key.startsWith(dist + path.sep)) delete require.cache[key];
  process.env.LUMEX_DATA_DIR = dir;
  Object.assign(process.env, env);
  const load = (name) => require(path.join(dist, `${name}.js`));
  try {
    load("config").getDataDir();
    return {
      load,
      log: () => new (load("job-worker-effects").WorkerEffectLog)(),
      pending: () => load("job-worker-effects").readPendingWorkerEffects(),
      connect: () => load("jobs").initJobWorker(),
      reviews: () => load("track-service").getTrackReviews(),
      snippets: load("config").getTrackSnippetsDir(),
      list: load("config").getTrackReviewPath(),
    };
  } finally {
    delete process.env.LUMEX_DATA_DIR;
    for (const name of Object.keys(env)) delete process.env[name];
  }
}

/** A finished capture where the worker, also an older one, leaves it. */
const capturesDir = (dir) => path.join(dir, "track-clips");
function capture(dir, extension = "sup", data = BYTES) {
  const filename = `${crypto.randomUUID()}.${extension}`;
  fs.mkdirSync(capturesDir(dir), { recursive: true });
  fs.writeFileSync(path.join(capturesDir(dir), filename), data);
  return filename;
}
const names = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

test("the app finds subtitles that the worker captured", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const filename = capture(dir);
  app.log().append({ type: "addSubtitles", entries: [entry(filename)] });
  await app.connect();
  const [item] = app.reviews().subtitles;
  assert.deepEqual(app.reviews().readSubtitle(item.id), BYTES);
  assert.deepEqual([names(app.snippets), names(capturesDir(dir)), app.pending()], [[filename], [], []]);
  assert.deepEqual(start(dir).reviews().readSubtitle(item.id), BYTES, "the startup sweep keeps it");
});

test("effects of the next worker are not mistaken for ones already applied", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  for (let i = 0; i < 3; i++) app.log().append({ type: "removeSubtitleFiles", filenames: [] });
  await app.connect();
  const filename = capture(dir);
  app.log().append({ type: "addSubtitles", entries: [entry(filename)] });
  await app.connect();
  assert.deepEqual(app.reviews().subtitles.map((item) => item.filename), [filename]);
});

test("a crash at any step of the handover, and a repeated effect, lose and double nothing", async (t) => {
  const steps = {
    "before the list is saved": () => {},
    "after the list is saved, before the move": (app, dir, filename) => {
      fs.writeFileSync(app.list, JSON.stringify({ version: 1, subtitles: [{ ...entry(filename), id: "x", state: "waiting", guesses: [] }] }));
    },
    "after the move, before the effect is confirmed": (app, dir, filename) => app.reviews().adoptSubtitles([entry(filename)]),
  };
  for (const [name, crashedAt] of Object.entries(steps)) {
    const dir = dataFolder(t);
    const filename = capture(dir);
    let app = start(dir);
    app.log().append({ type: "addSubtitles", entries: [entry(filename)] });
    crashedAt(app, dir, filename);
    app = start(dir);
    assert.equal(app.pending().length, 1);
    app.reviews(); // The startup sweep comes before the worker's effects.
    await app.connect();
    assert.deepEqual(app.reviews().subtitles.map((item) => item.filename), [filename], name);
    assert.deepEqual(app.reviews().readSubtitle(app.reviews().subtitles[0].id), BYTES, name);
    assert.deepEqual([names(app.snippets), names(capturesDir(dir))], [[filename], []], name);

    // Converted, and then the effect comes once more.
    app.reviews().removeSubtitle(app.reviews().subtitles[0].id);
    app.log().append({ type: "addSubtitles", entries: [entry(filename)] });
    app = start(dir);
    await app.connect();
    assert.deepEqual([app.reviews().subtitles, names(app.snippets)], [[], []], name);
  }
});

test("captures of a worker that is still busy survive the startup sweep and stay put", (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const { openSubtitleFile } = app.load("track-review");
  fs.mkdirSync(capturesDir(dir));
  const running = openSubtitleFile(capturesDir(dir), "sup");
  running.write(BYTES);
  const again = start(dir);
  again.reviews();
  running.write(BYTES);
  running.close();
  assert.deepEqual([names(capturesDir(dir)), names(app.snippets)], [[running.filename], []]);
  again.reviews().adoptSubtitles([entry(running.filename)]);
  assert.deepEqual(again.reviews().readSubtitle(again.reviews().subtitles[0].id), Buffer.concat([BYTES, BYTES]));
});

test("subtitles stranded by older versions come back, and unknown files are kept", async (t) => {
  for (const env of [{}, { LUMEX_REMOTE: "other" }]) {
    const dir = dataFolder(t);
    fs.writeFileSync(path.join(dir, "cloud-remote.json"), JSON.stringify({ version: 1, name: "movies-crypt", base: "movies-crypt" }));
    const [failed, waiting, unknown] = [capture(dir), capture(dir, "srt"), capture(dir)];
    fs.writeFileSync(path.join(capturesDir(dir), "mine.txt"), "x");
    let app = start(dir, env);
    assert.equal(path.basename(app.list) === "track-review.json", !env.LUMEX_REMOTE);
    fs.writeFileSync(app.list, JSON.stringify({ version: 1, subtitles: [
      { ...entry(failed), id: "a", state: "review", error: "ENOENT: no such file or directory, open 'x'", guesses: [{ lang: "en", prob: 1 }] },
      { ...entry(waiting, { format: "ass" }), id: "b", state: "waiting", guesses: [] },
    ] }));
    app = start(dir, env);
    const reviews = app.reviews();
    assert.deepEqual(reviews.subtitles.map(({ id, state, error }) => [id, state, error]), [["a", "waiting", undefined], ["b", "waiting", undefined]]);
    for (const id of ["a", "b"]) assert.deepEqual(reviews.readSubtitle(id), BYTES);
    assert.deepEqual(names(app.snippets), [failed, waiting].sort());
    assert.deepEqual(names(capturesDir(dir)), [unknown, "mine.txt"].sort());
  }
});

test("when the app cannot save its list, the capture and its effect stay for the next launch", async (t) => {
  const dir = dataFolder(t);
  let app = start(dir);
  const filename = capture(dir);
  app.log().append({ type: "streamDirty", relPath: "a.mkv" });
  app.log().append({ type: "addSubtitles", entries: [entry(filename)] });
  app.log().append({ type: "streamDirty", relPath: "b.mkv" });
  fs.mkdirSync(app.list); // A folder in the way: nothing can be written there.
  await app.connect();
  assert.deepEqual([names(app.snippets), names(capturesDir(dir))], [[], [filename]]);
  assert.deepEqual(app.pending().map(({ type }) => type), ["addSubtitles", "streamDirty"]);
  assert.deepEqual(app.reviews().readSubtitle(app.reviews().subtitles[0].id), BYTES, "it works until then");
  fs.rmdirSync(app.list);
  app = start(dir);
  await app.connect();
  assert.deepEqual([names(app.snippets), app.reviews().subtitles.length, app.pending()], [[filename], 1, []]);
});

test("a worker that cannot record its captures says so", (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const file = app.load("job-worker-effects").getWorkerEffectsPath();
  fs.mkdirSync(file);
  const log = app.log();
  assert.throws(() => log.append({ type: "addSubtitles", entries: [entry(capture(dir))] }));
  assert.deepEqual(log.pending(), []);
});

test("subtitles of a movie that was not replaced are dropped with their files", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const [undone, unfinished] = [capture(dir), capture(dir)];
  app.log().append({ type: "addSubtitles", entries: [entry(undone)] });
  app.log().append({ type: "removeSubtitleFiles", filenames: [undone, unfinished, "../cloud-remote.json", "mine.txt"] });
  fs.writeFileSync(path.join(capturesDir(dir), "mine.txt"), "x");
  fs.writeFileSync(path.join(dir, "cloud-remote.json"), "{}");
  await app.connect();
  assert.deepEqual([app.reviews().subtitles, names(app.snippets), names(capturesDir(dir))], [[], [], ["mine.txt"]]);
  assert.ok(fs.existsSync(path.join(dir, "cloud-remote.json")));
});

test("only real, well-named files are taken over", (t) => {
  const dir = dataFolder(t);
  const reviews = start(dir).reviews();
  const secret = path.join(dir, "secret");
  fs.writeFileSync(secret, "secret");
  const folder = `${crypto.randomUUID()}.sup`;
  fs.mkdirSync(path.join(capturesDir(dir), folder), { recursive: true });
  const link = `${crypto.randomUUID()}.sup`;
  try { fs.symlinkSync(secret, path.join(capturesDir(dir), link)); } catch { t.diagnostic("Links need a permission here; not checked"); }
  reviews.adoptSubtitles([entry("../secret"), entry(folder), entry(link)]);
  assert.deepEqual([reviews.subtitles, names(path.join(dir, "track-review-snippets"))], [[], []]);
});

test("the space limit counts each file once, wherever it is", async (t) => {
  const dir = dataFolder(t);
  const app = start(dir);
  const MB = 1024 ** 2;
  const { workerCaptureBudget } = app.load("track-review");
  const budget = () => workerCaptureBudget(app.list, app.snippets, capturesDir(dir)) / MB;
  // Pretend sizes: each byte is a megabyte, on a disk with room.
  const { lstatSync, statfsSync } = fs;
  t.after(() => Object.assign(fs, { lstatSync, statfsSync }));
  fs.lstatSync = (target, options) => {
    const stat = lstatSync(target, options);
    if (stat && /\.(?:sup|srt)$/.test(target)) stat.size *= MB;
    return stat;
  };
  fs.statfsSync = () => ({ bavail: 1024 ** 3, bsize: 4096 });
  const big = Buffer.alloc(1900);
  const [first, second] = [capture(dir, "sup", big), capture(dir, "sup", big)];
  assert.equal(budget(), 4096 - 3800, "waiting for the app");
  app.log().append({ type: "addSubtitles", entries: [entry(first), entry(second)] });
  await app.connect();
  assert.equal(budget(), 296, "taken over");
  assert.equal(app.reviews().subtitleBudget() / MB, 296, "the app counts the same");
  fs.copyFileSync(path.join(app.snippets, first), path.join(capturesDir(dir), first));
  assert.equal(budget(), 296, "in both folders");
  for (const { id } of [...app.reviews().subtitles]) app.reviews().removeSubtitle(id);
  assert.equal(budget(), 512, "converted, so there is room again");
});

test("a worker that numbers its effects from 1 again is heard", async (t) => {
  const net = require("node:net");
  const dir = dataFolder(t);
  const app = start(dir);
  const { JobWorkerClient } = app.load("job-worker-client");
  const runtime = app.load("job-worker-runtime");
  const applied = [];
  const client = new JobWorkerClient({ onSnapshot() {}, onApplyEffect: (effect) => applied.push(effect.relPath), getPlaybackState: () => ({ buffering: false }) });
  const statePath = runtime.getWorkerStatePath();
  for (const [token, effects] of [["one", [["a", 1], ["b", 9]]], ["two", [["c", 1]]]]) {
    const worker = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.write(JSON.stringify({
        type: "auth-ok", version: runtime.computeWorkerVersion(), pid: process.pid,
        snapshot: { version: "", draining: false, jobs: {}, activeCount: 0, hasRunningTransfers: false, hasActiveJobs: false, busyTransferPaths: [], cleaningPaths: [] },
        pendingEffects: effects.map(([relPath, seq]) => ({ type: "streamDirty", relPath, seq, createdAt: 0 })),
      }) + "\n"));
    });
    await new Promise((resolve) => worker.listen(0, "127.0.0.1", resolve));
    fs.writeFileSync(statePath, JSON.stringify({ version: "v", pid: process.pid, port: worker.address().port, token, startedAt: Date.now() }));
    assert.equal(await client.connectExisting(), true);
    client.dropSocket();
    worker.close();
  }
  assert.deepEqual(applied, ["a", "b", "c"]);
});
