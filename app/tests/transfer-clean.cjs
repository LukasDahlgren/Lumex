const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Readable, Writable } = require("node:stream");
const { test } = require("node:test");
const { trackServiceMock } = require("./helpers/track-service.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { updateLabsSettings } = require(path.join(dist, "main/labs.js"));
updateLabsSettings({ trackTools: true });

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-transfer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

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
  const log = { remux: [], meta: [], deleted: [], moved: [], notifications: [], reads: [], languages: [], overrides: [], opened: 0, files: new Map(), ranges: 0 };
  const behaviors = { clean: [] };
  const strip = (remote) => remote.replace(REMOTE, "");

  const execFile = (file, args, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    const command = args[0];
    try {
      if (command === "deletefile") {
        const name = strip(args[1]);
        log.deleted.push(name);
        if (behaviors.offline) throw Object.assign(new Error("no network"), { code: 1 });
        if (!cloud.has(name)) throw Object.assign(new Error("not found"), { code: 4 });
        cloud.delete(name);
      } else if (command === "moveto") {
        const [from, to] = [strip(args[1]), strip(args[2])];
        log.moved.push([from, to]);
        if (!cloud.has(from) || cloud.has(to)) throw new Error("move refused");
        cloud.set(to, cloud.get(from));
        log.files.set(to, log.files.get(from));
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
    const chunks = [];
    proc.pid = 4242;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({
      write(chunk, _enc, cb) { size += chunk.length; chunks.push(chunk); log.files.set(name, Buffer.concat(chunks)); cloud.set(name, { ...(cloud.get(name) || stamp(0)), Size: size }); cb(); },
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
    "./track-service": trackServiceMock(dataDir, async (options) => behaviors.detect?.(options), async () => behaviors.ocr),
    "node:child_process": { execFile, spawn },
    "./config": {
      REMOTE,
      createRcloneEnv: () => ({}),
      findFfmpeg: () => "ffmpeg",
      findFreePort: async () => 50000,
      getDataDir: () => dataDir,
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
      getDriveLibraryEntry: (rel) => cloud.has(rel) ? { Path: rel, Name: path.basename(rel), ...cloud.get(rel) } : null,
      isSanitizedDriveEntry: (rel) => Boolean(library.get(rel)?.sanitized),
      getLibrarySnapshot: () => ({ files: [...cloud.keys()].filter((name) => !name.includes(".lumex-")).map((name) => ({ Path: name })) }),
      getSanitizedDrivePaths: () => [...library.entries()].filter(([, m]) => m.sanitized).map(([p]) => p),
      migrateMetaCachePath() {},
      renameLibraryItem() {},
      renameOverridePath() {},
      setMetaEntry(key, meta) { log.meta.push([key, meta]); const rel = key.split("|")[0]; library.set(rel, { ...(library.get(rel) || {}), ...meta }); },
      upsertLibraryItem: (rel, opts) => ({ Path: rel, Name: path.basename(rel), Size: opts.size || 0, ModTime: opts.modTime || "", MimeType: opts.mimeType || "" }),
    },
    "./media": {
      resolveDisplay: (rel) => ({ title: path.basename(rel, path.extname(rel)) }),
      findOriginalLanguage: async () => "ja",
      parseFfprobeData: () => ({ duration: 10 }),
      runFfprobe: async () => JSON.stringify({ streams: [{ codec_type: "video" }], format: { duration: "10" } }),
      scheduleProbe() {},
    },
    "./cloud-sync": { renamePlayback() {} },
    "./player": { renameActivePlayback() {} },
    "./url-pipe": {
      openUrlForRamPipe: async (url, filename) => {
        log.opened++;
        return behaviors.refuse?.(log.opened) ? null : { filename, contentLength: 200, body: bytesBody(download) };
      },
    },
    // Reads go straight to the fake cloud; nothing here starts ffprobe.
    "./track-source": {
      ...require(path.join(dist, "main/track-source.js")),
      probeTrackSource: async () => behaviors.probe,
      scatteredTrackSource: ({ Path: rel, Size: size }) => ({ size, name: rel, local: false, async createStream(start, end) {
        await behaviors.read?.(++log.ranges);
        return Readable.from([log.files.get(rel).subarray(start, end + 1)]);
      } }),
    },
    "./diagnostic-log": { diagnosticLog() {} },
    "./transfer-process": { setTransferProcessPaused: async () => {} },
    "./drive-activity": { recordDriveCounter() {} },
    "./remux": {
      async remuxToStream(input, consume, options) {
        log.languages.push(options.originalLanguage);
        log.overrides.push(options.trackOverrides);
        if (behaviors.kept) options.onTracks?.(behaviors.kept);
        log.remux.push(input.filename);
        const behavior = behaviors.clean.shift();
        await behavior?.(input, consume, options);
        if (!behavior || !behavior.consumed) await consume(body(120), options.signal);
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

  mocks["./retired-queue"] = loadIsolatedModule(path.join(dist, "main/retired-queue.js"), mocks);
  mocks["./jobs-external"] = loadIsolatedModule(path.join(dist, "main/jobs-external.js"), mocks);
  mocks["./jobs-clean-recovery"] = loadIsolatedModule(path.join(dist, "main/jobs-clean-recovery.js"), mocks);
  const jobs = loadIsolatedModule(path.join(dist, "main/job-engine.js"), mocks);
  t.after(() => { try { jobs.stopAllJobs(); } catch { /* already stopped */ } });
  const finished = async (jobId) => until(async () => ["done", "error", "cancelled"].includes((await jobs.getMergedJobs())[jobId]?.status), `job ${jobId}`);
  const stages = () => [...cloud.keys()].filter((name) => name.includes(".lumex-"));
  return { recovery: mocks["./jobs-clean-recovery"], reviews: mocks["./track-service"].getTrackReviews, download, jobs, cloud, log, behaviors, library, dataDir, stamp, finished, stages };
}

const MOVIE = { path: "Movie.mkv", size: 500, modTime: "2026-01-01T00:00:00Z" };
const readAll = async (stream) => Buffer.from(await new Response(stream).arrayBuffer());

test("a transfer is cleaned on its way to the cloud and marked Cleaned", async (t) => {
  const { jobs, cloud, log, finished, stages } = createWorld(t);
  const jobId = jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Movie.mp4", filename: "Movie.mp4", dest: "Films" });
  await finished(jobId);
  assert.equal((await jobs.getMergedJobs())[jobId].status, "done");
  assert.equal(log.meta[0][1].sanitized.mode, "remux");
  assert.deepEqual([[...cloud.keys()], log.remux.length, log.languages, stages()], [["Films/Movie.mkv"], 1, ["ja"], []]);
});

test("a failed clean of a transfer uploads nothing and keeps the local file", async (t) => {
  const world = createWorld(t);
  const file = path.join(world.dataDir, "Bad.mkv");
  fs.writeFileSync(file, world.download);
  const fail = async () => { throw new Error("Sandboxed FFmpeg could not remux this video."); };
  world.behaviors.clean.push(fail, fail);
  const jobIds = [
    world.jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Bad.mp4", filename: "Bad.mp4" }),
    ...world.jobs.enqueueUploadFilesJobs({ paths: [file], move: true }),
  ];
  for (const jobId of jobIds) {
    await world.finished(jobId);
    assert.equal((await world.jobs.getMergedJobs())[jobId].status, "error");
  }
  assert.deepEqual([...world.cloud.keys()], [], "nothing raw reaches the cloud");
  assert.ok(fs.existsSync(file));
});

test("cleaning a cloud movie swaps it; a failed or cancelled clean keeps the original", async (t) => {
  const world = createWorld(t);
  const { jobs, cloud, log, behaviors, finished, stages } = world;
  const original = world.stamp(500);
  cloud.set("Movie.mkv", original);
  const partly = (after) => Object.assign(async (_input, consume, options) => {
    await consume(after(options), options.signal);
    throw new Error("Sandboxed FFmpeg could not remux this video.");
  }, { consumed: true });

  behaviors.clean.push(partly(() => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(40)); c.close(); } })));
  const failed = jobs.enqueueCleanMovieJob("Movie.mkv");
  await finished(failed);
  assert.match((await jobs.getMergedJobs())[failed].log, /could not remux/);
  assert.ok(log.deleted.some((name) => name.includes(".lumex-clean-")));
  assert.deepEqual([cloud.get("Movie.mkv"), stages()], [original, []]);

  // Uploads some bytes, then stays open until the job is cancelled.
  behaviors.clean.push(partly(({ signal }) => new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(30)); signal.addEventListener("abort", () => c.error(signal.reason), { once: true }); },
  })));
  const cancelled = jobs.enqueueCleanMovieJob("Movie.mkv");
  await until(() => stages().length === 1, "staging object while uploading");
  await jobs.cancelJob(cancelled);
  await until(() => stages().length === 0, "staging object removed");
  assert.deepEqual(cloud.get("Movie.mkv"), original);

  const done = jobs.enqueueCleanMovieJob("Movie.mkv");
  await finished(done);
  assert.equal((await jobs.getMergedJobs())[done].status, "done");
  assert.equal(cloud.get("Movie.mkv").Size, 120);
  assert.deepEqual([[...cloud.keys()], log.meta.at(-1)[1].sanitized.mode], [["Movie.mkv"], "remux"]);
});

test("the old background queue is removed with its own unfinished uploads, and nothing else", async (t) => {
  const world = createWorld(t);
  const { cloud, dataDir, jobs } = world;
  const stage = (kind, digit, ext = "mkv") => `Films/.lumex-${kind}-${digit.repeat(8)}-bbbb-cccc-dddd-eeeeeeeeeeee.stage.${ext}`;
  const removed = [stage("clean", "a"), stage("copy", "b", "mp4"), stage("copy", "c", "mp4")];
  const kept = ["Films/Movie.mkv", "Films/Precious.mkv", stage("clean", "d"), "Other/.lumex-clean-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.stage.mkv"];
  for (const name of [...removed, ...kept]) cloud.set(name, world.stamp(10));
  const named = (name) => ({ path: "Films/Movie.mkv", stage: name });
  const file = (name) => path.join(dataDir, name);
  fs.writeFileSync(file("deep-clean-queue.json"), JSON.stringify({ version: 1,
    entries: [named(removed[0]), named(kept[1]), named(kept[2]), named(kept[3]), { path: "Films/Movie.mkv" }, null],
    copies: [named(removed[1])], pendingStages: [named(removed[2])] }));
  fs.writeFileSync(file("movie-copies.json"), "{}");
  fs.mkdirSync(file("copy-sources"));
  fs.writeFileSync(file("copy-sources/left.tmp"), "left by a crash");
  const { cleanJournalDir } = world.recovery;
  fs.mkdirSync(cleanJournalDir(), { recursive: true });
  const journal = path.join(cleanJournalDir(), "swap.json");

  // A stage named by a recovery journal may be the only copy of a movie, so an unreadable journal stops everything.
  fs.writeFileSync(journal, "{");
  jobs.startBackgroundWork();
  await tick(50);
  assert.deepEqual([world.log.deleted, fs.existsSync(file("deep-clean-queue.json"))], [[], true]);
  fs.writeFileSync(journal, JSON.stringify({ stage: kept[2] }));
  // Offline, the queue file stays: it is the only record of these uploads.
  world.behaviors.offline = true;
  jobs.startBackgroundWork();
  await until(() => world.log.deleted.length === 1, "a delete that fails");
  await tick(30);
  assert.deepEqual([cloud.size, fs.existsSync(file("deep-clean-queue.json"))], [removed.length + kept.length, true]);
  world.behaviors.offline = false;
  jobs.startBackgroundWork();
  await until(() => !fs.existsSync(file("copy-sources")), "old files removed");
  assert.deepEqual([...cloud.keys()], kept);
  assert.deepEqual(["deep-clean-queue.json", "movie-copies.json"].filter((name) => fs.existsSync(file(name))), []);
});

const streams = { video: [], audio: [
  { ordinal: 0, language: "fre", codec: "ac3", channels: 6 }, { ordinal: 1, language: "eng", codec: "ac3", channels: 6 },
  { ordinal: 2, codec: "ac3", channels: 6 },
], subtitles: [{ ordinal: 0, language: "eng", codec: "subrip" }], duration: 100 };
const keptTracks = { audio: [streams.audio[1], streams.audio[2]], subtitles: streams.subtitles, dropped: [{ type: "audio", ordinal: 0 }] };
const reviewStore = (world) => new (require(path.join(dist, "main/track-review.js")).TrackReviewStore)(
  path.join(world.dataDir, "track-review.json"), path.join(world.dataDir, "track-review-snippets"));

test("an upload uses the languages found before it, and asks about the rest by their new track numbers", async (t) => {
  const world = createWorld(t);
  const { jobs, log, behaviors, finished, cloud } = world;
  const file = path.join(world.dataDir, "Movie.mkv");
  fs.writeFileSync(file, world.download);
  behaviors.kept = keptTracks;
  behaviors.detect = async ({ source, originalLanguage }) => {
    assert.deepEqual([source.local, source.size, originalLanguage, log.remux.length], [true, world.download.length, "ja", 0], "checked before the transfer starts");
    return { streams, detection: {
      overrides: { audio: { 1: { lang: "en" } }, subtitles: {} }, failed: [],
      uncertain: [{ type: "audio", ordinal: 2, guesses: [{ lang: "da", prob: 0.6 }], speechSeconds: 9, clips: [{ positionSec: 15, pcm: Buffer.alloc(64) }] }],
    } };
  };
  const [jobId] = jobs.enqueueUploadFilesJobs({ paths: [file] });
  await finished(jobId);
  assert.match((await jobs.getMergedJobs())[jobId].log, /One track needs your review/);
  assert.deepEqual(log.overrides, [{ audio: { 1: { lang: "en" } }, subtitles: {} }]);
  const [item] = reviewStore(world).review;
  assert.deepEqual([item.path, item.size, item.title, item.originalLanguage], ["Movie.mkv", cloud.get("Movie.mkv").Size, "Movie", "ja"]);
  assert.deepEqual(item.entries.map(({ ordinal, guesses }) => [ordinal, guesses[0].lang]), [[1, "da"]]);
});

test("cleaning a scanned movie uses its choices, and refuses a changed file", async (t) => {
  const world = createWorld(t);
  const { jobs, cloud, log, behaviors, finished } = world;
  cloud.set("Movie.mkv", world.stamp(500));
  behaviors.detect = () => assert.fail("the scan already checked this movie");
  behaviors.kept = keptTracks;
  const tracks = { originalLanguage: "en", trackOverrides: { audio: { 2: { drop: true } }, subtitles: {} } };
  const changed = jobs.enqueueCleanMovieJob("Movie.mkv", { file: { ...MOVIE, size: 499 }, tracks });
  assert.deepEqual([...jobs.cleaningPaths()], ["Movie.mkv"]);
  await finished(changed);
  assert.match((await jobs.getMergedJobs())[changed].log, /changed after its tracks were checked/);
  assert.equal(log.remux.length, 0);
  const jobId = jobs.enqueueCleanMovieJob("Movie.mkv", { file: MOVIE, tracks });
  await finished(jobId);
  assert.equal((await jobs.getMergedJobs())[jobId].status, "done", (await jobs.getMergedJobs())[jobId].log);
  assert.deepEqual([log.languages, log.overrides], [["en"], [tracks.trackOverrides]]);
  assert.equal(jobs.cleaningPaths().size, 0);
});

test("a download that was closed for a track check is opened again, even when its server hesitates", async (t) => {
  const world = createWorld(t);
  const { jobs, log, behaviors, cloud, finished } = world;
  behaviors.detect = async ({ onStart }) => { await onStart(); return undefined; };
  behaviors.refuse = (attempt) => attempt === 2;
  const received = [];
  behaviors.clean.push(async (input) => { received.push(await readAll(input.body)); });
  const jobId = jobs.enqueueCopyUrlJob({ url: "https://downloads.example/Movie.mkv", filename: "Movie.mkv" });
  await finished(jobId);
  assert.equal((await jobs.getMergedJobs())[jobId].status, "done", (await jobs.getMergedJobs())[jobId].log);
  assert.equal(log.opened, 3);
  assert.deepEqual(received, [world.download], "the whole file, from its first byte");
  assert.ok(cloud.has("Movie.mkv"));
});

// ---- picture and styled subtitles of a cleaned movie -------------------------

const { buildSubtitleMkv, supCues } = require("./ffmpeg-fixtures.cjs");
const SUP = fs.readFileSync(path.resolve(__dirname, "../fixtures/subtitles-en.sup"));
const pgs = (ordinal, language, extra) => ({ ordinal, codec: "hdmv_pgs_subtitle", ...(language ? { language } : {}), ...extra });
const ass = (ordinal, language) => ({ ordinal, codec: "ass", ...(language ? { language } : {}) });
const srtOf = (text) => `1\n00:00:02,000 --> 00:00:04,500\n${text}\n`;
const guessed = (lang, confident, extra) => ({ lang, confident, confidence: 1, topCandidates: [{ lang, prob: 0.64 }, { lang: "nb", prob: 0.31 }], forced: false, sdh: false, ...extra });

const { buildMkv } = require("./helpers/mkv-subtitles.cjs");
/** A cleaned cloud movie that holds these picture subtitles. */
const withPictures = (world, tracks, sup = SUP) => {
  const bytes = buildMkv({
    tracks: tracks.map((_track, i) => ({ number: i + 2, codec: "S_HDMV/PGS" })),
    lines: tracks.flatMap((_track, i) => supCues(sup).map(({ startMs, data }) => ({ track: i + 2, time: Math.round(startMs), payload: data }))),
  });
  world.cloud.set("Movie.mkv", world.stamp(bytes.length));
  world.log.files.set("Movie.mkv", bytes);
  world.behaviors.probe = { video: [], audio: [], subtitles: [], pgsSubtitles: tracks, duration: 60 };
};

/** The remux writes these tracks to the capture pipe, as the sandboxed worker does. */
const capturing = (world, tracks, { complete = true } = {}) => {
  world.behaviors.kept = { ...keptTracks, pgsSubtitles: tracks.filter(({ codec }) => codec !== "ass"), assSubtitles: tracks.filter(({ codec }) => codec === "ass") };
  world.behaviors.clean.push(async (_input, _consume, options) => {
    const sink = options.captureSubtitles(tracks);
    const stream = buildSubtitleMkv(tracks.map(({ codec }) => codec === "ass"
      ? { codecId: "S_TEXT/ASS", cues: [{ startMs: 1000, durationMs: 2000, text: "{\\i1}Hej{\\i0}\\Nmed dig" }, { startMs: 4000, durationMs: 900, text: "{\\p1}m 0 0 l 9 9{\\p0}" }] }
      : { codecId: "S_HDMV/PGS", cues: supCues(SUP) }));
    for (let at = 0; at < stream.length; at += 1000) sink.push(stream.subarray(at, at + 1000));
    sink.end(complete);
  });
};
const savedFiles = (world) => { try { return fs.readdirSync(path.join(world.dataDir, "track-review-snippets")); } catch { return []; } };
const upload = async (world) => {
  const file = path.join(world.dataDir, "Movie.mkv");
  fs.writeFileSync(file, world.download);
  const [jobId] = world.jobs.enqueueUploadFilesJobs({ paths: [file] });
  await world.finished(jobId);
  return (await world.jobs.getMergedJobs())[jobId];
};
const subtitleJobs = async (world) => Object.values(await world.jobs.getMergedJobs()).filter(({ kind }) => kind === "subtitles");
const converted = (world) => until(async () => { const all = await subtitleJobs(world); return all.length && all.every(({ status }) => status !== "running"); }, "subtitle job");
const sidecars = (world) => [...world.cloud.keys()].filter((name) => name.endsWith(".srt")).sort();
const libraryFor = (world) => {
  const { TrackLibrary } = require(path.join(dist, "main/track-library.js"));
  return new TrackLibrary({ reviews: world.reviews, cleaning: () => new Set(), convertSubtitles: world.jobs.convertSavedSubtitles, subtitleProgress: world.jobs.subtitleProgress });
};

test("picture subtitles become text files when asked: tagged ones at once, unknown ones after a short sample", async (t) => {
  const world = createWorld(t);
  withPictures(world, [pgs(0, "eng"), pgs(1, "eng", { forced: true }), pgs(2), pgs(3)]);
  const asked = [];
  // Track 3 turns out Swedish SDH, track 4 French.
  world.behaviors.ocr = { ocrPgs: async ({ sup, durationSec, ...request }) => {
    assert.equal(durationSec, 60);
    assert.deepEqual(sup, SUP, "the service reads the same pictures the movie had");
    asked.push(request);
    const samples = asked.filter(({ maxCues }) => maxCues).length;
    const lang = request.maxCues ? (samples === 1 ? "sv" : "fr") : request.langHint;
    return { srt: srtOf(`Text in ${lang}`), lines: ["x"], cueCount: 900, detected: guessed(lang, true, { sdh: lang === "sv" }) };
  } };
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  await assert.rejects(world.jobs.convertPictureSubtitles("Movie.mkv"), /already being converted/);
  await until(() => sidecars(world).length === 3, "text files");
  await converted(world);
  assert.deepEqual(asked, [{ langHint: "en" }, { langHint: "en" }, { maxCues: 15 }, { langHint: "sv" }, { maxCues: 15 }], "French was dropped without reading all of it");
  assert.deepEqual(sidecars(world), ["Movie.en.forced.srt", "Movie.en.srt", "Movie.sv.sdh.srt"]);
  assert.equal(world.log.files.get("Movie.sv.sdh.srt").toString(), srtOf("Text in sv"));
  assert.deepEqual([savedFiles(world), world.stages(), reviewStore(world).subtitles], [[], [], []]);
  assert.equal(world.log.remux.length, 0, "the movie is not cleaned again");

  // Now that English has text, only what is missing would be read.
  withPictures(world, [pgs(0, "eng")]);
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  const answered = (pattern) => until(async () => (await subtitleJobs(world)).some(({ log }) => pattern.test(log)), String(pattern));
  await answered(/already have text subtitles\. Text files next to it: .*English/);
  withPictures(world, [pgs(0, "fre")]);
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  await answered(/none of the picture subtitles are in your languages/);
  withPictures(world, []);
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  await answered(/this movie has no picture subtitles\. Text files next to it/);
  await assert.rejects(world.jobs.convertPictureSubtitles("Gone.mkv"), /not in cloud/);
  world.behaviors.ocr = undefined;
  await assert.rejects(world.jobs.convertPictureSubtitles("Movie.mkv"), /offline/);
});

test("an upload never reads picture subtitles, and turns styled ones into text beside the user's own file", async (t) => {
  const world = createWorld(t);
  world.cloud.set("Movie.da.srt", world.stamp(9));
  world.behaviors.ocr = { ocrPgs: () => assert.fail("nobody asked for OCR") };
  capturing(world, [{ ordinal: 5, codec: "ass", language: "dan" }]);
  world.behaviors.kept.pgsSubtitles = [pgs(1, "eng"), pgs(2)];
  const job = await upload(world);
  assert.match(job.log, /One subtitle track is converted to text next/);
  await until(() => sidecars(world).length === 2, "text file");
  await converted(world);
  assert.deepEqual([sidecars(world), world.cloud.get("Movie.da.srt").Size], [["Movie.da.2.srt", "Movie.da.srt"], 9]);
  assert.equal(world.log.files.get("Movie.da.2.srt").toString(), "1\n00:00:01,000 --> 00:00:03,000\nHej\nmed dig\n");
  assert.deepEqual([savedFiles(world), world.log.remux.length], [[], 1], "the movie was read once");
});

test("a track is converted while the next one is still being read", async (t) => {
  const world = createWorld(t);
  world.behaviors.ocr = { ocrPgs: async ({ langHint }) => ({ srt: srtOf("Hi"), lines: ["Hi"], cueCount: 3, detected: guessed(langHint, true) }) };
  withPictures(world, [pgs(0, "eng"), pgs(1, "swe")]);
  let release;
  let held;
  world.behaviors.read = () => world.reviews().subtitles.length || held ? held ??= new Promise((resolve) => { release = resolve; }) : undefined;
  const jobId = await world.jobs.convertPictureSubtitles("Movie.mkv");
  await until(() => sidecars(world).length === 1, "the first text file");
  assert.deepEqual([sidecars(world), (await world.jobs.getMergedJobs())[jobId].status], [["Movie.en.srt"], "running"]);
  await until(() => release, "the second track");
  release();
  await until(() => sidecars(world).length === 2, "the second text file");
  await converted(world);
  assert.deepEqual([sidecars(world), savedFiles(world)], [["Movie.en.srt", "Movie.sv.srt"], []]);
});

test("a long track is converted in parts, never read twice", async (t) => {
  const world = createWorld(t);
  const { supSegments } = require(path.join(dist, "main/subtitle-capture.js"));
  const block = (i) => {
    const body = Buffer.from([7, 128, 4, 56, 16, 0, 0, i % 2 ? 0 : 0x80, 0, 0, i % 2 ? 0 : 1, ...(i % 2 ? [] : [0, 0, 0, 0, 0, 0, 0, 0])]);
    return supSegments(Buffer.concat([Buffer.from([0x16, 0, body.length]), body, Buffer.from([0x80, 0, 0])]), 200 * (i + 1));
  };
  withPictures(world, [pgs(0, "eng")], Buffer.concat(Array.from({ length: 200 }, (_, i) => block(i))));
  const parts = [];
  world.behaviors.ocr = {
    ocrPgs: async ({ sup }) => {
      const cues = supCues(sup).filter(({ data }) => data[3 + 10]);
      parts.push(cues.length);
      const time = (ms) => new Date(ms).toISOString().slice(11, 23).replace(".", ",");
      return { srt: cues.map(({ startMs }, i) => `${i + 1}\n${time(startMs)} --> ${time(startMs + 100)}\nAt ${Math.round(startMs)}\n\n`).join(""), lines: ["x"], cueCount: cues.length, detected: guessed("en", true) };
    },
    detectTextLanguage: async () => guessed("en", true),
  };
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  await until(() => sidecars(world).length === 1, "the text file");
  await converted(world);
  assert.deepEqual(parts, [40, 40, 20]);
  assert.equal(world.log.files.get("Movie.en.srt").toString().match(/^At /gm).length, 100);
  assert.deepEqual(savedFiles(world), []);
});

test("cancelling while pictures are read also stops the track being converted", async (t) => {
  const world = createWorld(t);
  let finishOcr;
  world.behaviors.ocr = { ocrPgs: () => new Promise((resolve) => { finishOcr = () => resolve({ srt: srtOf("Hi"), lines: ["Hi"], cueCount: 3, detected: guessed("en", true) }); }) };
  withPictures(world, [pgs(0, "eng"), pgs(1, "swe")]);
  let release;
  // The first track is already on disk when the second one is being read.
  world.behaviors.read = () => savedFiles(world).length ? new Promise((resolve) => { release = resolve; }) : undefined;
  const jobId = await world.jobs.convertPictureSubtitles("Movie.mkv");
  await until(() => release && finishOcr, "the second track");
  await world.jobs.cancelJob(jobId);
  release();
  await until(async () => (await subtitleJobs(world)).every(({ status }) => status === "cancelled"), "both jobs to stop");
  finishOcr();
  await until(() => savedFiles(world).length === 0, "the files to go");
  await tick(50);
  assert.deepEqual([world.reviews().subtitles, sidecars(world), (await subtitleJobs(world)).map(({ status }) => status)], [[], [], ["cancelled", "cancelled"]]);
});

test("pictures that cannot be read completely leave nothing behind", async (t) => {
  const world = createWorld(t);
  world.behaviors.ocr = { ocrPgs: () => assert.fail("there is nothing to read") };
  withPictures(world, [pgs(0, "eng")]);
  const bytes = world.log.files.get("Movie.mkv");
  const at = bytes.indexOf(supCues(SUP)[2].data) - 12;
  bytes.fill(0, at, at + 12);
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  await converted(world);
  const [job] = await subtitleJobs(world);
  assert.deepEqual([job.status, savedFiles(world), sidecars(world)], ["error", [], []], job.log);
});

test("an unclear track waits for the user, whose answer converts it without a new clean", async (t) => {
  const world = createWorld(t);
  withPictures(world, [pgs(0), pgs(1)]);
  const asked = [];
  world.behaviors.ocr = { ocrPgs: async ({ sup: _sup, durationSec: _length, ...request }) => {
    asked.push(request);
    return { srt: srtOf("Hej"), lines: ["Hej", "Hvad laver du?"], cueCount: 900, detected: guessed("da", false) };
  } };
  await world.jobs.convertPictureSubtitles("Movie.mkv");
  await until(() => world.reviews().subtitles.filter(({ state }) => state === "review").length === 2, "questions");
  await converted(world);
  await assert.rejects(world.jobs.convertPictureSubtitles("Movie.mkv"), /waiting for your answer/);
  assert.ok((await subtitleJobs(world)).every(({ log }) => /subtitle tracks? needs? your review/.test(log)));
  assert.equal(savedFiles(world).length, 2);
  const library = libraryFor(world);
  const { review } = library.state().subtitles;
  assert.deepEqual([review[0].title, review[0].label, review[0].badge, review[0].guesses, review[0].sampleLines],
    ["Movie", "Subtitle #1", "PGS OCR", [{ name: "Danish", prob: 0.64 }, { name: "Norwegian", prob: 0.31 }], ["Hej", "Hvad laver du?"]]);
  library.decideSubtitle(review[1].id, "delete");
  assert.equal(savedFiles(world).length, 1, "deleting takes effect at once");
  asked.length = 0;
  library.decideSubtitle(review[0].id, "original");
  assert.throws(() => library.decideSubtitle(review[0].id, "da"), /no longer in review/);
  await until(() => sidecars(world).length === 1, "text file");
  await converted(world);
  assert.deepEqual([asked, sidecars(world)], [[{ langHint: "ja" }], ["Movie.ja.srt"]]);
  assert.deepEqual([savedFiles(world), library.state().subtitles, world.log.remux.length], [[], { review: [], waiting: 0, running: undefined }, 0]);
});

test("without the service the subtitles stay saved, survive a restart, and are converted once it is back", async (t) => {
  const { MediaAiError } = require(path.join(dist, "main/media-ai-client.js"));
  const first = createWorld(t);
  withPictures(first, [pgs(0, "eng"), pgs(1, "swe")]);
  // It goes away between its health check and the first track.
  first.behaviors.ocr = { ocrPgs: async () => { throw new MediaAiError("gone", "offline"); } };
  await first.jobs.convertPictureSubtitles("Movie.mkv");
  await until(async () => (await subtitleJobs(first)).some(({ log }) => /went offline/.test(log)), "the outage");
  await until(() => savedFiles(first).length === 2, "both tracks");
  await converted(first);
  assert.deepEqual([savedFiles(first).length, sidecars(first), libraryFor(first).state().subtitles.waiting], [2, [], 2]);
  first.jobs.stopAllJobs();

  const second = createWorld(t, { cloud: first.cloud, dataDir: first.dataDir });
  second.behaviors.ocr = { ocrPgs: async ({ langHint }) => {
    if (langHint === "sv") throw new MediaAiError("too large", "rejected");
    return { srt: srtOf("Hi"), lines: ["Hi"], cueCount: 3, detected: guessed(langHint, true) };
  } };
  second.jobs.startBackgroundWork();
  await until(() => sidecars(second).length === 1, "resumed conversion");
  await converted(second);
  const { review, waiting } = libraryFor(second).state().subtitles;
  assert.deepEqual([sidecars(second), waiting, review.map(({ error, guesses }) => [error, guesses[0].name])], [["Movie.en.srt"], 0, [["too large", "Swedish"]]]);
  assert.equal(savedFiles(second).length, 1, "a track that failed is kept for another try");
  second.jobs.dropDeletedMovie("Movie.mkv");
  assert.deepEqual(savedFiles(second), [], "deleting the movie deletes it");
});

test("a trim never costs subtitles: it needs the service, and stops before replacing the movie when one cannot be saved", async (t) => {
  const world = createWorld(t);
  const { jobs, cloud } = world;
  cloud.set("Movie.mkv", world.stamp(500));
  const run = async () => {
    const jobId = jobs.enqueueCleanMovieJob("Movie.mkv", { file: MOVIE, tracks: { originalLanguage: "en" }, needsOcr: true });
    await world.finished(jobId);
    return (await jobs.getMergedJobs())[jobId];
  };
  assert.match((await run()).log, /offline.*Nothing was changed/);
  assert.equal(world.log.remux.length, 0);
  world.behaviors.ocr = { detectTextLanguage: async () => guessed("en", true) };
  capturing(world, [ass(1)], { complete: false });
  assert.match((await run()).log, /Could not save.*Nothing was changed/);
  assert.deepEqual([cloud.get("Movie.mkv").Size, savedFiles(world), world.stages()], [500, [], []]);
  capturing(world, [ass(1)]);
  assert.equal((await run()).status, "done");
  await until(() => sidecars(world).length === 1, "text file");
  await converted(world);
  assert.deepEqual([cloud.get("Movie.mkv").Size, sidecars(world), savedFiles(world)], [120, ["Movie.en.srt"], []]);
});

test("a source is deleted, or a movie replaced, only once every wanted subtitle is saved", async (t) => {
  for (const complete of [true, false]) {
    const world = createWorld(t);
    capturing(world, [ass(1)], { complete });
    const file = path.join(world.dataDir, "Movie.mkv");
    fs.writeFileSync(file, world.download);
    const [jobId] = world.jobs.enqueueUploadFilesJobs({ paths: [file], move: true });
    await world.finished(jobId);
    const job = (await world.jobs.getMergedJobs())[jobId];
    assert.equal(job.status, "done", job.log);
    assert.equal(fs.existsSync(file), !complete, job.log);
    if (!complete) assert.match(job.log, /could not be saved\. The original file was kept/);
    assert.equal(savedFiles(world).length, complete ? 1 : 0);
  }
  // The same holds for trims that need no service, and when the list itself cannot be written.
  for (const broken of [false, true]) {
    const world = createWorld(t);
    world.cloud.set("Movie.mkv", world.stamp(500));
    capturing(world, [{ ordinal: 1, codec: "ass", language: "dan" }], { complete: broken });
    if (broken) world.reviews().addSubtitles = () => { throw new Error("disk full"); };
    const jobId = world.jobs.enqueueCleanMovieJob("Movie.mkv",
      { file: MOVIE, tracks: { originalLanguage: "en" } });
    await world.finished(jobId);
    assert.match((await world.jobs.getMergedJobs())[jobId].log, /Could not save.*Nothing was changed/);
    assert.deepEqual([world.cloud.get("Movie.mkv").Size, savedFiles(world), world.stages()], [500, [], []]);
  }
});

test("the job worker hands its captures over, and stops when they cannot be recorded", async (t) => {
  for (const broken of [false, true]) {
    const world = createWorld(t);
    world.cloud.set("Movie.mkv", world.stamp(500));
    capturing(world, [{ ordinal: 1, codec: "ass", language: "dan" }], { complete: true });
    const store = world.reviews();
    const effects = [];
    world.jobs.configureJobEngineHost({
      emitEffect: (effect) => {
        if (broken && effect.type === "addSubtitles") throw new Error("disk full");
        effects.push(effect);
      },
      workerTrackMode: {
        lookupFile: () => ({ hasReview: false, dismissed: false }),
        createSubtitleFile: (extension) => store.createSubtitleFile(extension),
        subtitleBudget: () => 1024 ** 2,
      },
    });
    const jobId = world.jobs.enqueueCleanMovieJob("Movie.mkv", { file: MOVIE, tracks: { originalLanguage: "en" } });
    await world.finished(jobId);
    const kinds = effects.map(({ type }) => type);
    if (broken) {
      assert.match((await world.jobs.getMergedJobs())[jobId].log, /Could not save.*Nothing was changed/);
      assert.equal(world.cloud.get("Movie.mkv").Size, 500);
      assert.ok(!kinds.includes("removeSubtitleFiles"), "the capture is left behind, not deleted");
    } else {
      const [filename] = savedFiles(world);
      assert.equal(effects.find(({ type }) => type === "addSubtitles").entries[0].filename, filename);
      assert.ok(kinds.indexOf("convertSavedSubtitles") > kinds.indexOf("replaceTracks"), "conversion waits until the movie is in place");
    }
  }
});
