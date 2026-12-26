const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { createMpvPipe } = require("./helpers/fake-windows-player.cjs");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { SyncEngine } = require(path.join(dist, "main/sync-engine"));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-outbox-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("lumex-outbox-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}
function state(overrides = {}) {
  return { library: { version: 1, files: [], remote: "movies-crypt:", syncedAt: null, space: null },
    meta: {}, posters: {}, overrides, history: [], progress: {}, preferences: {} };
}
function engine(t, root, request, apply = () => {}) {
  const item = new SyncEngine({ filename: path.join(root, "outbox.json"), url: "http://localhost", token: "fixture",
    request, bootstrap: () => ({ library: { files: [] } }), apply });
  t.after(() => item.stop());
  return item;
}
const answer = (batch, snapshot = state()) => ({ ok: true, json: async () => ({ acknowledged: batch.operations.map((op) => op.id), state: snapshot }) });
const revisionMap = (changes = {}) => Object.assign(Object.fromEntries(
  ["library", "overrides", "meta", "posters", "preferences", "progress", "history"].map((key) => [key, "0"])), changes);
const partialAnswer = (batch, patch, revisions) => ({ ok: true, json: async () => ({
  acknowledged: batch.operations.map((op) => op.id), partial: true, state: patch, revisions,
}) });

test("unchanged Railway exchanges do not apply or request full snapshots", async (t) => {
  const root = fixture(t); const applied = []; let calls = 0;
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    assert.deepEqual(batch.revisions, calls ? revisionMap() : {});
    return partialAnswer(batch, calls++ ? {} : state(), revisionMap());
  }, (patch) => applied.push(patch));
  await item.flush(); await item.flush();
  assert.equal(applied.length, 1);
  assert.equal(item.getStatus().connected, true);
});

test("playback exchanges apply only changed domains and preserve other caches", async (t) => {
  const root = fixture(t); const applied = []; let calls = 0;
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    return calls++ ? partialAnswer(batch, { progress: { "Movie.mkv": { positionSec: 5 } }, history: [] },
      revisionMap({ progress: "1", history: "1" })) : partialAnswer(batch, state(), revisionMap());
  }, (patch) => applied.push(patch));
  await item.flush();
  item.enqueue("/api/progress", { path: "Movie.mkv", positionSec: 5 });
  await item.flush();
  assert.deepEqual(Object.keys(applied[1]).sort(), ["history", "progress"]);
  assert.equal(item.getStatus().pending, 0);
});

test("progress edits and returning to the library advance the idle sync timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const root = fixture(t);
  const batches = [];
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    batches.push(batch.operations);
    return answer(batch);
  });
  await item.flush();

  item.enqueue("/api/progress", { path: "Movie.mkv", positionSec: 120 });
  t.mock.timers.tick(749);
  assert.equal(batches.length, 1);
  t.mock.timers.tick(1);
  assert.equal(batches[1][0].payload.positionSec, 120);
  await item.flush();

  item.refreshOnFocus();
  t.mock.timers.tick(1000);
  assert.equal(batches.length, 2, "recent syncs are reused when focus bounces");
  item.refreshOnFocus();
  t.mock.timers.tick(1);
  assert.deepEqual(batches[2], [], "returning to the library pulls without waiting for the idle poll");
  await item.flush();
});

test("idle progress polls preserve other revisions and final saves send after an in-flight poll", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const root = fixture(t);
  const requests = [];
  const applied = [];
  let releasePoll;
  const item = engine(t, root, async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const call = requests.length;
    if (call === 2) await new Promise((resolve) => { releasePoll = resolve; });
    const snapshot = call === 1 ? state() : { progress: { "Movie.mkv": { positionSec: call === 2 ? 80 : 120 } } };
    const revisions = call === 2 ? { progress: "1" } : revisionMap({ progress: call === 1 ? "0" : "2" });
    return { ok: true, json: async () => ({ progressPolling: true, partial: true,
      acknowledged: request.operations.map((entry) => entry.id), state: snapshot, revisions }) };
  }, (patch) => applied.push(patch));
  await item.flush();
  t.mock.timers.tick(2000);
  assert.deepEqual(requests[1], { operations: [], revisions: { progress: "0" }, progressOnly: true });

  item.enqueue("/api/progress", { path: "Movie.mkv", positionSec: 120 }, true);
  releasePoll();
  await new Promise(setImmediate);
  assert.equal(applied.length, 1, "an older poll must not overwrite progress recorded while it was in flight");

  t.mock.timers.tick(1);
  assert.equal(requests[2].operations[0].payload.positionSec, 120);
  assert.deepEqual(requests[2].revisions, revisionMap({ progress: "1" }));
  await item.flush();
  assert.equal(applied.at(-1).progress["Movie.mkv"].positionSec, 120);
});

test("partial patches wait for in-flight local edits without losing earlier domains", async (t) => {
  const root = fixture(t); const applied = []; let release; let calls = 0;
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    if (calls++ === 0) {
      await new Promise((resolve) => { release = resolve; });
      return partialAnswer(batch, state(), revisionMap());
    }
    assert.deepEqual(batch.revisions, revisionMap());
    return partialAnswer(batch, { overrides: { "Movie.mkv": { title: "Newest edit" } } }, revisionMap({ overrides: "1" }));
  }, (patch) => applied.push(patch));
  const flight = item.flush();
  item.enqueue("/api/overrides", { path: "Movie.mkv", title: "Newest edit" });
  release(); await flight;
  assert.equal(applied.length, 0);
  await item.flush();
  assert.equal(applied.length, 1);
  assert.ok(applied[0].library);
  assert.equal(applied[0].overrides["Movie.mkv"].title, "Newest edit");
});

test("missing changed domains retain the outbox and revision tokens", async (t) => {
  const root = fixture(t); let calls = 0; let lastRequest;
  const item = engine(t, root, async (_url, options) => {
    const batch = lastRequest = JSON.parse(options.body);
    return calls++ ? partialAnswer(batch, {}, revisionMap({ overrides: "1" })) : partialAnswer(batch, state(), revisionMap());
  });
  await item.flush();
  item.enqueue("/api/overrides", { path: "Movie.mkv", title: "New" });
  await item.flush(); await item.flush();
  assert.equal(item.getStatus().pending, 1);
  assert.deepEqual(lastRequest.revisions, revisionMap());
  assert.match(item.getStatus().error, /Invalid cloud/);
});

test("offline edits survive process restart with the same mutation IDs", async (t) => {
  const root = fixture(t);
  const first = engine(t, root, async () => { throw Error("offline"); });
  first.enqueue("/api/overrides", { path: "Movie.mkv", archived: true });
  await first.flush(); first.stop();
  const before = JSON.parse(fs.readFileSync(path.join(root, "outbox.json")));
  assert.equal(before.pending.length, 2);
  let sent;
  const second = engine(t, root, async (_url, options) => { sent = JSON.parse(options.body); return answer(sent); });
  await second.flush();
  assert.deepEqual(sent.operations, before.pending);
  assert.equal(second.getStatus().pending, 0);
  assert.equal(second.getStatus().connected, true);
});

test("a lost response retries the exact batch without duplicating a play", async (t) => {
  const root = fixture(t);
  const receipts = new Set(); let plays = 0; let calls = 0;
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    for (const op of batch.operations) {
      if (!receipts.has(op.id) && op.endpoint === "/api/history/play") plays++;
      receipts.add(op.id);
    }
    if (++calls === 1) throw Error("response lost after commit");
    return answer(batch);
  });
  item.enqueue("/api/history/play", { path: "Movie.mkv" });
  await item.flush(); assert.equal(item.getStatus().pending, 2);
  await item.flush(); assert.equal(plays, 1); assert.equal(item.getStatus().pending, 0);
});

test("edits during an in-flight pull are not overwritten by its older snapshot", async (t) => {
  const root = fixture(t); let release; let applied = 0;
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    if (!release) await new Promise((resolve) => { release = resolve; });
    return answer(batch);
  }, () => applied++);
  const flight = item.flush();
  item.enqueue("/api/overrides", { path: "Movie.mkv", title: "Newest edit" });
  release(); await flight;
  assert.equal(applied, 0); assert.equal(item.getStatus().pending, 1);
  await item.flush(); assert.equal(applied, 1); assert.equal(item.getStatus().pending, 0);
});

test("HTTP failures and incomplete acknowledgements retain the outbox", async (t) => {
  const root = fixture(t); let mode = "http";
  const item = engine(t, root, async () => mode === "http" ? { ok: false, status: 401 }
    : { ok: true, json: async () => ({ acknowledged: [], state: state() }) });
  await item.flush(); assert.match(item.getStatus().error, /401/); assert.equal(item.getStatus().pending, 1);
  mode = "incomplete";
  await item.flush(); assert.equal(item.getStatus().pending, 1); assert.match(item.getStatus().error, /Invalid cloud/);
});

test("a damaged queue is never silently discarded", (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "outbox.json"), "{damaged");
  assert.throws(() => engine(t, root, async () => {}));
  assert.equal(fs.readFileSync(path.join(root, "outbox.json"), "utf8"), "{damaged");
});

test("store sync excludes local paths and emits field patches without cloud echo", (t) => {
  const root = fixture(t);
  const config = require(path.join(dist, "main/config"));
  config.getDataDir = () => root;
  for (const [getter, name] of [["getLibraryCachePath", "library-cache.json"], ["getLocalLibraryPath", "local-library.json"],
    ["getMetaCachePath", "media-cache.json"], ["getPosterCachePath", "poster-cache.json"], ["getOverridesPath", "media-overrides.json"]]) {
    config[getter] = () => path.join(root, name);
  }
  fs.writeFileSync(path.join(root, "media-cache.json"), "{}");
  const store = require(path.join(dist, "main/store"));
  const events = require(path.join(dist, "main/sync-events"));
  store.loadAllCaches();
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));
  store.upsertLibraryItem("Movie.mkv", { size: 123, modTime: "2026-11-29T00:00:00Z", mimeType: "video/x-matroska" });
  const afterInsert = sent.length;
  store.upsertLibraryItem("Movie.mkv", { size: 123, modTime: "2026-11-29T00:00:00Z", mimeType: "video/x-matroska" });
  assert.equal(sent.length, afterInsert, "playing an unchanged file must not queue a library mutation");
  store.upsertLibraryItem("Movie.mkv", { size: 123, modTime: "2026-11-29T01:00:00Z" });
  assert.equal(sent.length, afterInsert + 1);
  assert.equal(sent.at(-1).endpoint, "/api/library/upsert");
  store.updateOverride("Movie.mkv", () => ({ title: "Custom title" }));
  store.setMovieArchived("Movie.mkv", true);
  assert.deepEqual(sent.at(-1).payload, { path: "Movie.mkv", archived: true });
  store.setMovieArchived("Movie.mkv", false);
  assert.deepEqual(sent.at(-1).payload, { path: "Movie.mkv", archived: false });
  store.setMovieFavorite("Movie.mkv", true);
  assert.deepEqual(sent.at(-1).payload, { path: "Movie.mkv", favorite: true });
  store.setMovieFavorite("Movie.mkv", false);
  assert.deepEqual(sent.at(-1).payload, { path: "Movie.mkv", favorite: false });
  const count = sent.length;
  store.setMovieArchived("@local/device/Local.mkv", true);
  store.setMovieFavorite("@local/device/Local.mkv", true);
  store.setMetaEntry("@local/device/Local.mkv|10|2026", { duration: 5 });
  assert.equal(sent.length, count);
  const snapshot = state({ "Movie.mkv": { year: "2026", favorite: true } });
  store.applySharedState(snapshot);
  assert.equal(sent.length, count);
  assert.equal(store.getOverride("Movie.mkv").year, "2026");
  assert.equal(store.getOverride("Movie.mkv").favorite, true);
  assert.equal(store.getOverride("@local/device/Local.mkv").archived, true);
  assert.equal(store.getOverride("@local/device/Local.mkv").favorite, true);
  assert.ok(!JSON.stringify(store.getSharedState()).includes("@local/"));

  // The same overrides and posters in another order are not a change, so nothing reloads.
  const posters = { a: { posterUrl: "https://x/a.jpg", ts: 1 }, b: { posterUrl: "https://x/b.jpg", ts: 2 } };
  const two = { "Movie.mkv": { year: "2026", favorite: true }, "Other.mkv": { title: "Other" } };
  store.applySharedState({ ...state(two), posters });
  const reordered = {
    ...state({ "Other.mkv": two["Other.mkv"], "Movie.mkv": { favorite: true, year: "2026" } }),
    posters: { b: posters.b, a: posters.a },
  };
  assert.equal(store.applySharedState(reordered), false);
  assert.equal(store.applySharedState({ ...reordered, posters: { ...reordered.posters, a: { ...posters.a, ts: 3 } } }), true);

  // Skip markers sync with the override and are cleared with null.
  store.setMovieMarkers("Movie.mkv", { introEnd: 90, creditsStart: 5400, junk: 1 });
  assert.deepEqual(sent.at(-1).payload, { path: "Movie.mkv", markers: { introEnd: 90, creditsStart: 5400 } });
  assert.deepEqual(store.getOverride("Movie.mkv").markers, { introEnd: 90, creditsStart: 5400 });
  // A server without marker support keeps this device's markers through a pull...
  store.applySharedState(state({ "Movie.mkv": { year: "2026" } }), { overrideMarkers: false });
  assert.deepEqual(store.getOverride("Movie.mkv").markers, { introEnd: 90, creditsStart: 5400 });
  // ...while one that supports them is authoritative, and remote markers are sanitized.
  store.applySharedState(state({ "Movie.mkv": { year: "2026", markers: { introEnd: 80, creditsStart: "x" } } }));
  assert.deepEqual(store.getOverride("Movie.mkv").markers, { introEnd: 80 });
  store.applySharedState(state({ "Movie.mkv": { year: "2026" } }));
  assert.equal(store.getOverride("Movie.mkv").markers, undefined);
  store.setMovieMarkers("Movie.mkv", { introEnd: 70 });
  store.setMovieMarkers("Movie.mkv", null);
  assert.deepEqual(sent.at(-1).payload, { path: "Movie.mkv", markers: null });
});

test("sync engine hands server capabilities to apply", async (t) => {
  const root = fixture(t); const seen = []; let calls = 0;
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    const body = { acknowledged: batch.operations.map((op) => op.id), state: state() };
    if (calls++) body.features = ["override-media", "future-thing"];
    return { ok: true, json: async () => body };
  }, (_patch, features) => seen.push(features));
  await item.flush(); await item.flush();
  assert.deepEqual(seen, [{}, { overrideMedia: true }]);
});

test("media classifications sync as one value and survive servers that cannot store them", (t) => {
  const root = fixture(t);
  const config = require(path.join(dist, "main/config"));
  config.getDataDir = () => root;
  for (const [getter, name] of [["getLibraryCachePath", "library-cache.json"], ["getLocalLibraryPath", "local-library.json"],
    ["getMetaCachePath", "media-cache.json"], ["getPosterCachePath", "poster-cache.json"], ["getOverridesPath", "media-overrides.json"]]) {
    config[getter] = () => path.join(root, name);
  }
  fs.writeFileSync(path.join(root, "media-cache.json"), "{}");
  const store = require(path.join(dist, "main/store"));
  const events = require(path.join(dist, "main/sync-events"));
  store.loadAllCaches();
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));
  const episode = { kind: "episode", show: "Show", season: 1, episode: 2 };

  store.setMediaClassifications([{ path: "Show.S01E02.mkv", media: episode }]);
  assert.deepEqual(sent.at(-1), { endpoint: "/api/overrides", payload: { path: "Show.S01E02.mkv", media: episode } });
  store.setMediaClassifications([{ path: "Show.S01E02.mkv", media: { ...episode } }]);
  assert.equal(sent.length, 1, "an equal classification is not re-sent");
  store.setMovieFavorite("Show.S01E02.mkv", true);
  assert.deepEqual(sent.at(-1).payload, { path: "Show.S01E02.mkv", favorite: true }, "other edits do not resend media");
  store.setMediaClassifications([{ path: "Fake.S01E01.mkv", media: { kind: "movie" } }]);
  store.setMediaClassifications([{ path: "@local/device/Local.S01E01.mkv", media: episode }]);
  assert.throws(() => store.setMediaClassifications([{ path: "Bad.mkv", media: { kind: "episode", show: "" } }]));
  const count = sent.length;

  // An older server's snapshot has no media at all: local classifications must survive it.
  store.applySharedState(state({ "Show.S01E02.mkv": { favorite: true } }));
  assert.deepEqual(store.getOverride("Show.S01E02.mkv"), { favorite: true, media: episode });
  assert.deepEqual(store.getOverride("Fake.S01E01.mkv"), { media: { kind: "movie" } });
  assert.deepEqual(store.getOverride("@local/device/Local.S01E01.mkv"), { media: episode });
  assert.equal(sent.length, count, "an old server is never sent the values again");

  // The first snapshot from an upgraded server keeps and uploads values it is missing.
  const remoteEpisode = { kind: "episode", show: "Other", season: 3, episode: 4 };
  store.applySharedState(state({ "Show.S01E02.mkv": { favorite: true, media: remoteEpisode } }), { overrideMedia: true });
  assert.deepEqual(store.getOverride("Show.S01E02.mkv").media, remoteEpisode, "the server's value wins where it has one");
  assert.deepEqual(store.getOverride("Fake.S01E01.mkv"), { media: { kind: "movie" } });
  assert.deepEqual(sent.slice(count), [{ endpoint: "/api/overrides", payload: { path: "Fake.S01E01.mkv", media: { kind: "movie" } } }]);

  // After that upload the server is authoritative: a value cleared on another device stays cleared.
  store.applySharedState(state({ "Show.S01E02.mkv": { favorite: true } }), { overrideMedia: true });
  assert.deepEqual(store.getOverride("Show.S01E02.mkv"), { favorite: true });
  assert.equal(store.getOverride("Fake.S01E01.mkv"), null);
  assert.deepEqual(store.getOverride("@local/device/Local.S01E01.mkv"), { media: episode }, "local files never sync");
  // Invalid remote values are dropped, never applied.
  store.applySharedState(state({ "X.mkv": { media: { kind: "episode", show: "", season: 1, episode: 1 } } }), { overrideMedia: true });
  assert.equal(store.getOverride("X.mkv"), null);
  // Persisted across restarts.
  store.loadAllCaches();
  assert.deepEqual(store.getOverride("@local/device/Local.S01E01.mkv"), { media: episode });
});

test("a bulk classification is one durable outbox write and one override write, all or nothing", async (t) => {
  const root = fixture(t);
  const config = require(path.join(dist, "main/config"));
  config.getDataDir = () => root;
  config.getOverridesPath = () => path.join(root, "media-overrides.json");
  const store = require(path.join(dist, "main/store"));
  const events = require(path.join(dist, "main/sync-events"));
  store.loadAllCaches();
  let release;
  const batches = [];
  const item = engine(t, root, async (_url, options) => {
    const batch = JSON.parse(options.body);
    batches.push(batch.operations);
    if (batches.length === 2) await new Promise((resolve) => { release = resolve; });
    return answer(batch, state(store.getSharedState().overrides));
  });
  events.setSyncSink((...args) => item.enqueue(...args), (edits) => item.enqueueMany(edits));
  t.after(() => events.setSyncSink(null));
  await item.flush();

  const episode = (number) => ({ kind: "episode", show: "Show", season: 1, episode: number });
  store.setMediaClassifications([{ path: "First.mkv", media: { kind: "movie" } }]);
  const flight = item.flush();
  // Queued while an exchange is in flight: it must neither be dropped nor reordered.
  const entries = Array.from({ length: 150 }, (_, i) => ({ path: `E${i + 1}.mkv`, media: episode(i + 1) }));
  entries.push({ path: "@local/device/L.mkv", media: episode(1) }, { path: "E1.mkv", media: episode(900) });
  const writes = [];
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { writes.push(path.basename(to)); return rename(from, to); };
  try { store.setMediaClassifications(entries); } finally { fs.renameSync = rename; }
  assert.deepEqual(writes, ["outbox.json", "media-overrides.json"]);
  const saved = JSON.parse(fs.readFileSync(path.join(root, "outbox.json"), "utf8")).pending;
  assert.equal(saved.length, 152, "the edit in flight, 150 episodes and the repeated one, without the local file");
  assert.equal(saved.at(-1).payload.media.episode, 900);
  assert.equal(store.getOverride("E1.mkv").media.episode, 900, "the last entry for a movie wins");
  assert.equal(store.getOverride("@local/device/L.mkv").media.episode, 1);
  release();
  await flight;
  await item.flush();
  await item.flush();
  assert.deepEqual(batches.slice(2).flat().map((op) => op.id), saved.slice(1).map((op) => op.id));

  fs.renameSync = () => { throw new Error("disk full"); };
  try {
    assert.throws(() => store.setMediaClassifications([{ path: "E2.mkv", media: null }, { path: "E3.mkv", media: null }]), /disk full/);
  } finally { fs.renameSync = rename; }
  assert.equal(item.getStatus().pending, 0);
  assert.equal(store.getOverride("E2.mkv").media.episode, 2, "nothing changed here either");
  assert.throws(() => store.setMediaClassifications([{ path: "E2.mkv", media: null }, { path: "E3.mkv", media: { kind: "episode", show: "" } }]));
  assert.equal(store.getOverride("E2.mkv").media.episode, 2);
});

test("mpv IPC handles partial messages, pause and EOF without resetting completion", { timeout: 10_000 }, async (t) => {
  fixture(t);
  const { MpvInheritedIpc } = require(path.join(dist, "main/mpv-inherited-ipc"));
  let subscribed = false;
  const pipe = createMpvPipe((request, reply) => {
    reply.reply(request);
    if (subscribed) return;
    subscribed = true;
    // Every subscription is requested in one tick, so no reply lands inside the split event below.
    setImmediate(() => {
      reply.send('{"event":"start-file"}\n{"event":"file-loaded"}\n{"event":"property-change","name":"duration","data":100}\n{"event":"property-change","name":"playback-');
      setImmediate(() => reply.send('time","data":50}\n{"event":"property-change","name":"pause","data":true}\n{"event":"end-file","reason":"eof"}\n'));
    });
  });
  const ipc = new MpvInheritedIpc(pipe);
  let loaded = 0; const saves = [];
  const { observePlayback } = require(path.join(dist, "main/playback-ipc"));
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  const stop = observePlayback(ipc, { loaded: () => loaded++, progress: (position, duration, eof, final) => { saves.push({ position, duration, eof, final }); if (eof) end(); } });
  t.after(() => { stop(); ipc.close(); });
  await ended; stop();
  assert.equal(loaded, 1); assert.equal(saves.at(-1).position, 50); assert.equal(saves.at(-1).duration, 100);
  assert.equal(saves.at(-1).eof, true);
  assert.equal(saves.at(-1).final, true);
});

test("playback follows a rename and older players cannot overwrite a newer session", (t) => {
  const root = fixture(t);
  require(path.join(dist, "main/config")).getDataDir = () => root;
  const cloud = require(path.join(dist, "main/cloud-sync"));
  const first = cloud.recordPlayback("Original.mkv", "Movie");
  cloud.savePlaybackProgress("Original.mkv", first, 50, 1000);
  cloud.renamePlayback("Original.mkv", "Renamed.mkv");
  cloud.savePlaybackProgress("Original.mkv", first, 75, 1000);
  assert.equal(cloud.getProgress("Renamed.mkv").positionSec, 75);
  // Reusing the old filename refers to a new movie, not the renamed player.
  cloud.recordPlayback("Original.mkv", "Another movie");
  assert.equal(cloud.getProgress("Original.mkv").positionSec, 0);
  const newer = cloud.recordPlayback("Renamed.mkv", "Movie", 75);
  cloud.savePlaybackProgress("Renamed.mkv", newer, 500, 1000);
  cloud.savePlaybackProgress("Original.mkv", first, 80, 1000);
  assert.equal(cloud.getProgress("Renamed.mkv").positionSec, 500);
  cloud.deletePlayback("Renamed.mkv");
  cloud.savePlaybackProgress("Renamed.mkv", newer, 600, 1000);
  assert.equal(cloud.getProgress("Renamed.mkv"), null);
});

test("update installation is blocked while transfers are active", async () => {
  const autoUpdater = new EventEmitter();
  let installs = 0; autoUpdater.quitAndInstall = () => installs++;
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return { app: { getVersion: () => "test", isPackaged: true }, shell: {}, Notification: {} };
    if (request === "electron-updater") return { autoUpdater };
    if (request === "./tray" && parent?.filename.endsWith("updater.js")) return {};
    return original.call(this, request, parent, isMain);
  };
  try {
    const updater = require(path.join(dist, "main/updater"));
    updater.initAutoUpdater({ getMainWindow: () => null, canInstall: async () => false, beforeInstall: () => { throw Error("Must not stop jobs"); } });
    assert.equal((await updater.installUpdate()).ok, false);
    assert.equal(installs, 0);
    if (process.platform === "win32") assert.equal(autoUpdater.autoInstallOnAppQuit, false);
    updater.stopAutoUpdater();
  } finally { Module._load = original; }
});


test("manual watched choices persist without inventing playback and resist current player updates", (t) => {
  const root = fixture(t);
  require(path.join(dist, "main/config")).getDataDir = () => root;
  const events = require(path.join(dist, "main/sync-events"));
  const cloud = require(path.join(dist, "main/cloud-sync"));
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));
  const before = cloud.getHistory().length;
  const marked = cloud.setMovieWatched("Unplayed.mkv", true);
  assert.equal(marked.watched, true);
  assert.equal(marked.playCount, 0);
  assert.equal(marked.lastPlayedAt, undefined);
  assert.equal(cloud.getHistory().length, before);
  assert.equal(sent.at(-1).endpoint, "/api/progress/watched");
  const session = cloud.recordPlayback("Manual.mkv", "Movie");
  cloud.savePlaybackProgress("Manual.mkv", session, 400, 1000);
  cloud.setMovieWatched("Manual.mkv", true);
  cloud.savePlaybackProgress("Manual.mkv", session, 450, 1000);
  assert.equal(cloud.getProgress("Manual.mkv").watched, true);
  assert.equal(cloud.getProgress("Manual.mkv").positionSec, 400);
  cloud.setMovieWatched("Manual.mkv", false);
  assert.equal(cloud.getProgress("Manual.mkv").watched, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "watch-history.json"))).progress["Manual.mkv"].watched, false);
  const count = sent.length;
  cloud.setMovieWatched("@local/device/Test.mkv", true);
  assert.equal(sent.length, count, "local movies stay on device");
  events.setSyncSink(() => { throw new Error("queue failure"); });
  assert.throws(() => cloud.setMovieWatched("Manual.mkv", true), /queue failure/);
  assert.equal(cloud.getProgress("Manual.mkv").watched, false);
});

test("rewatching a completed movie keeps Watched and saves a resumable position", (t) => {
  const root = fixture(t);
  require(path.join(dist, "main/config")).getDataDir = () => root;
  const events = require(path.join(dist, "main/sync-events"));
  const cloud = require(path.join(dist, "main/cloud-sync"));
  const { getResumePoint: getResumePosition } = require(path.join(dist, "main/resume-position"));
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));

  const movie = "Rewatch.mkv";
  const first = cloud.recordPlayback(movie, "Rewatch");
  cloud.savePlaybackProgress(movie, first, 950, 1000);
  assert.equal(cloud.getProgress(movie).watched, true);
  assert.equal(getResumePosition(cloud.getProgress(movie)), 0);

  const second = cloud.recordPlayback(movie, "Rewatch");
  assert.equal(cloud.getProgress(movie).watched, true);
  cloud.savePlaybackProgress(movie, second, 120, 1000);
  cloud.savePlaybackProgress(movie, first, 1000, 1000, true);

  const saved = JSON.parse(fs.readFileSync(path.join(root, "watch-history.json"), "utf8")).progress[movie];
  assert.equal(saved.positionSec, 120);
  assert.equal(saved.watched, true);
  assert.equal(getResumePosition(saved), 120);
  assert.equal(saved.playCount, 2);
  assert.equal(sent.at(-1).endpoint, "/api/progress");
  assert.equal(sent.at(-1).payload.watched, true);

  cloud.savePlaybackProgress(movie, second, 900, 1000, true);
  assert.equal(getResumePosition(cloud.getProgress(movie)), 0);
  assert.equal(cloud.getHistory().find((item) => item.id === second).positionSec, 900);
  assert.equal(sent.at(-1).payload.historyPositionSec, 900);
});

test("resetMovieProgress clears saved timestamp, resists active session, and queues sync", (t) => {
  const root = fixture(t);
  require(path.join(dist, "main/config")).getDataDir = () => root;
  const events = require(path.join(dist, "main/sync-events"));
  const cloud = require(path.join(dist, "main/cloud-sync"));
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));

  cloud.setMovieWatched("Resume.mkv", true);
  const session = cloud.recordPlayback("Resume.mkv", "Resume Movie");
  cloud.savePlaybackProgress("Resume.mkv", session, 11, 1000);
  assert.equal(cloud.getProgress("Resume.mkv").positionSec, 11);

  const reset = cloud.resetMovieProgress("Resume.mkv");
  assert.equal(reset.positionSec, 0);
  assert.equal(reset.watched, true);
  assert.equal(reset.playCount, 1);
  assert.ok(reset.lastPlayedAt);
  assert.equal(sent.at(-1).endpoint, "/api/progress/reset");
  assert.equal(sent.at(-1).payload.path, "Resume.mkv");

  // Active session updates after reset must not restore the old timestamp.
  cloud.savePlaybackProgress("Resume.mkv", session, 25, 1000);
  assert.equal(cloud.getProgress("Resume.mkv").positionSec, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "watch-history.json"))).progress["Resume.mkv"].positionSec, 0);

  const count = sent.length;
  cloud.resetMovieProgress("@local/device/Local.mkv");
  assert.equal(sent.length, count, "local movies stay on device");
});

test("drive activity syncs to Railway idempotently and restores 24h totals after a fresh rebuild", async (t) => {
  const firstRoot = fixture(t);
  const rebuildRoot = fixture(t);
  const activity = require(path.join(dist, "main/drive-activity"));
  t.after(() => activity.stopDriveActivitySync());

  const receipts = new Set();
  const cloudBuckets = new Map();
  let dropNextResponse = false;

  const mockServer = async (url, options) => {
    assert.equal(url, "http://localhost/api/drive-activity/sync");
    assert.equal(options.headers.Authorization, "Bearer fixture");
    const body = JSON.parse(options.body);
    const acknowledged = [];
    for (const event of body.events) {
      if (!receipts.has(event.id)) {
        receipts.add(event.id);
        for (const bucket of event.buckets) {
          const existing = cloudBuckets.get(bucket.minute) || { minute: bucket.minute, read: 0, upload: 0 };
          existing.read += bucket.read;
          existing.upload += bucket.upload;
          cloudBuckets.set(bucket.minute, existing);
        }
      }
      acknowledged.push(event.id);
    }
    if (dropNextResponse) {
      dropNextResponse = false;
      throw new Error("connection lost after commit");
    }
    return { ok: true, json: async () => ({ acknowledged, buckets: [...cloudBuckets.values()] }) };
  };

  const outboxPath = path.join(firstRoot, "drive-activity-outbox.json");
  const historyPath = path.join(firstRoot, "drive-activity.json");
  activity.startDriveActivitySync({ url: "http://localhost", token: "fixture", filename: outboxPath, historyFilename: historyPath, request: mockServer });
  await activity.syncDriveActivityNow();

  const reader = {};
  const uploader = {};
  activity.recordDriveCounter("read", reader, 4096);
  activity.recordDriveCounter("upload", uploader, 8192);
  assert.equal(activity.getDriveActivity().read24h, 4096);
  assert.equal(activity.getDriveActivity().upload24h, 8192);

  // Drop the first response after the server commits; retry must keep the same ID and not double-count.
  dropNextResponse = true;
  await activity.syncDriveActivityNow();
  const queued = JSON.parse(fs.readFileSync(outboxPath, "utf8"));
  assert.equal(queued.length, 1);

  await activity.syncDriveActivityNow();
  assert.deepEqual(JSON.parse(fs.readFileSync(outboxPath, "utf8")), []);
  assert.equal(activity.getDriveActivity().read24h, 4096);
  assert.equal(activity.getDriveActivity().upload24h, 8192);

  // Simulate a clean rebuild / different data folder with no local drive-activity.json.
  activity.stopDriveActivitySync();
  const rebuildOutbox = path.join(rebuildRoot, "drive-activity-outbox.json");
  const rebuildHistory = path.join(rebuildRoot, "drive-activity.json");
  activity.startDriveActivitySync({ url: "http://localhost", token: "fixture", filename: rebuildOutbox, historyFilename: rebuildHistory, request: mockServer });
  await activity.syncDriveActivityNow();
  assert.equal(activity.getDriveActivity().read24h, 4096);
  assert.equal(activity.getDriveActivity().upload24h, 8192);
});

test("drive activity retries after a failure and keeps polling while idle", async (t) => {
  const root = fixture(t);
  const activity = require(path.join(dist, "main/drive-activity"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => activity.stopDriveActivitySync());
  let online = false;
  let calls = 0;
  const request = async () => {
    calls += 1;
    if (!online) throw new Error("offline");
    return { ok: true, json: async () => ({ acknowledged: [], buckets: [] }) };
  };
  const pass = async (ms) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
  };
  activity.startDriveActivitySync({
    url: "http://localhost", token: "fixture", request,
    filename: path.join(root, "outbox.json"), historyFilename: path.join(root, "history.json"),
  });
  await pass(0);
  assert.equal(calls, 1);
  online = true;
  await pass(30_000);
  assert.equal(calls, 2, "a failed sync is retried");
  await pass(60_000);
  assert.equal(calls, 3, "other devices' totals are fetched while idle");

  // Drive traffic waits for the next poll instead of posting every few seconds.
  activity.recordDriveCounter("read", {}, 1000);
  await pass(5_000);
  assert.equal(calls, 3);
  await pass(55_000);
  assert.equal(calls, 4);
});

test("AsyncSemaphore never runs more than its limit, even when a task starts as another ends", async () => {
  const { AsyncSemaphore } = require(path.join(dist, "main/async-semaphore"));
  const gate = new AsyncSemaphore(1);
  let running = 0;
  let most = 0;
  const task = async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise(setImmediate);
    running -= 1;
  };
  let late;
  const first = gate.run(task);
  const queued = gate.run(task);
  // Runs in the gap between the first task ending and the queued one starting.
  void first.then(() => { late = gate.run(task); });
  await first;
  await queued;
  await late;
  await gate.run(task);
  assert.equal(most, 1);
});

test("drive activity never drops bytes: offline backlog, pre-connect bytes, and restarts", async (t) => {
  const root = fixture(t);
  const activity = require(path.join(dist, "main/drive-activity"));
  const localFiles = { filename: path.join(root, "local-outbox.json"), historyFilename: path.join(root, "drive-activity.json") };
  activity.setDriveActivityLocalFiles(localFiles);
  t.after(() => {
    activity.stopDriveActivitySync();
    activity.setDriveActivityLocalFiles();
  });

  // A stale server snapshot is only a cache; local bytes must stack on it, not replace it.
  fs.writeFileSync(localFiles.historyFilename, JSON.stringify([{ minute: Math.floor(Date.now() / 60_000) * 60_000, read: 100, upload: 0 }]));

  // Bytes recorded before cloud sync connects are kept in a local outbox.
  const before = {};
  activity.recordDriveCounter("read", before, 1000);
  activity.flushDriveActivity();
  assert.equal(activity.getDriveActivity().read24h, 1100);
  assert.equal(JSON.parse(fs.readFileSync(localFiles.filename, "utf8")).length, 1);

  const receipts = new Set();
  const cloudBuckets = new Map();
  let online = false;
  let maxBatch = 0;
  const mockServer = async (_url, options) => {
    if (!online) throw new Error("offline");
    const body = JSON.parse(options.body);
    maxBatch = Math.max(maxBatch, body.events.length);
    for (const event of body.events) {
      if (receipts.has(event.id)) continue;
      receipts.add(event.id);
      for (const bucket of event.buckets) {
        const existing = cloudBuckets.get(bucket.minute) || { minute: bucket.minute, read: 0, upload: 0 };
        existing.read += bucket.read;
        existing.upload += bucket.upload;
        cloudBuckets.set(bucket.minute, existing);
      }
    }
    return { ok: true, json: async () => ({ acknowledged: body.events.map((e) => e.id), buckets: [...cloudBuckets.values()] }) };
  };

  const outboxPath = path.join(root, "drive-activity-outbox.json");
  const config = { url: "http://localhost", token: "fixture", filename: outboxPath, historyFilename: localFiles.historyFilename, request: mockServer };
  activity.startDriveActivitySync(config);
  assert.deepEqual(JSON.parse(fs.readFileSync(localFiles.filename, "utf8")), [], "local outbox handed to the cloud outbox");

  // Long offline stretch: far more flushes and failed syncs than the old 100-event cap.
  const reader = {};
  for (let i = 1; i <= 250; i++) {
    activity.recordDriveCounter("read", reader, i * 10);
    activity.flushDriveActivity();
    if (i % 2 === 0) await activity.syncDriveActivityNow();
  }
  assert.equal(activity.getDriveActivity().read24h, 100 + 1000 + 2500);

  // Restart while still offline: everything comes back from disk.
  activity.stopDriveActivitySync();
  activity.startDriveActivitySync(config);
  assert.equal(activity.getDriveActivity().read24h, 100 + 1000 + 2500);

  // Back online: the backlog drains in server-sized batches and the snapshot replaces the stale cache.
  online = true;
  for (let i = 0; i < 5; i++) await activity.syncDriveActivityNow();
  assert.ok(maxBatch <= 100);
  assert.deepEqual(JSON.parse(fs.readFileSync(outboxPath, "utf8")), []);
  assert.equal(activity.getDriveActivity().read24h, 1000 + 2500);
});

test("resume rewinds a little before the saved point and never below zero", () => {
  const { getResumePoint, getResumeStart, RESUME_REWIND_SEC } = require(path.join(dist, "main/resume-position"));
  const at = (positionSec, durationSec = 3600) => ({ positionSec, durationSec, watched: false, playCount: 1 });
  assert.equal(RESUME_REWIND_SEC, 10);
  assert.equal(getResumePoint(at(600)), 600);
  assert.equal(getResumeStart(at(600)), 590);
  assert.equal(getResumeStart(at(8)), 0, "a point inside the rewind window starts at 0, not below");
  assert.equal(getResumePoint(at(8)), 8);
  for (const position of [0, 4, 5, -3, NaN]) {
    assert.equal(getResumePoint(at(position)), 0, `barely started (${position})`);
    assert.equal(getResumeStart(at(position)), 0);
  }
  assert.equal(getResumeStart(null), 0);
  assert.equal(getResumeStart({ positionSec: 500, durationSec: null, watched: false, playCount: 1 }), 490,
    "an unknown duration still resumes and rewinds");
});

test("the credits window scales with duration for clips, episodes and films", () => {
  const { isPlaybackFinished, getResumePoint } = require(path.join(dist, "main/resume-position"));
  // One-minute clip: the minimum 5 s window.
  assert.equal(isPlaybackFinished(54, 60), false);
  assert.equal(isPlaybackFinished(55, 60), true);
  // 25-minute episode: 6% is 90 s.
  assert.equal(isPlaybackFinished(1500 - 91, 1500), false);
  assert.equal(isPlaybackFinished(1500 - 90, 1500), true);
  // Two-hour film: 6% is 432 s (7.2 min).
  assert.equal(isPlaybackFinished(7200 - 433, 7200), false);
  assert.equal(isPlaybackFinished(7200 - 432, 7200), true);
  // Four-hour file: capped at 8 minutes rather than 14.4.
  assert.equal(isPlaybackFinished(14400 - 481, 14400), false);
  assert.equal(isPlaybackFinished(14400 - 480, 14400), true);
  // Unknown or invalid durations never count as finished.
  for (const duration of [null, undefined, 0, -1, NaN, Infinity]) assert.equal(isPlaybackFinished(1e6, duration), false);
  assert.equal(getResumePoint({ positionSec: 7000, durationSec: 7200, watched: false, playCount: 1 }), 0);
  assert.equal(getResumePoint({ positionSec: 6500, durationSec: 7200, watched: false, playCount: 1 }), 6500);
});

test("closing in the credits marks the movie watched and offers no resume", (t) => {
  const root = fixture(t);
  require(path.join(dist, "main/config")).getDataDir = () => root;
  const cloud = require(path.join(dist, "main/cloud-sync"));
  const { getResumeStart } = require(path.join(dist, "main/resume-position"));
  const session = cloud.recordPlayback("Credits.mkv", "Credits");
  cloud.savePlaybackProgress("Credits.mkv", session, 7200 - 300, 7200, false, true);
  assert.equal(cloud.getProgress("Credits.mkv").watched, true);
  assert.equal(getResumeStart(cloud.getProgress("Credits.mkv")), 0);
  const early = cloud.recordPlayback("Early.mkv", "Early");
  cloud.savePlaybackProgress("Early.mkv", early, 3000, 7200, false, true);
  assert.equal(cloud.getProgress("Early.mkv").watched, false);
});

test("the resume anchor holds the saved point only inside the rewind window", () => {
  const { createResumeAnchor } = require(path.join(dist, "main/resume-position"));
  const resumedAnchor = createResumeAnchor(590, 600);
  const resumed = resumedAnchor.persist;
  assert.equal(resumed(589), 600, "mpv can land slightly before the requested start");
  assert.equal(resumed(599), 600);
  assert.equal(resumed(42, true), 42, "an EOF save is never rewritten");
  assert.equal(resumed(600), 600);
  assert.equal(resumed(595), 595, "after passing the point, seeking back saves the real position");
  const seekBackAnchor = createResumeAnchor(590, 600);
  const seekBack = seekBackAnchor.persist;
  assert.equal(seekBack(591), 600);
  assert.equal(seekBack(100), 100);
  assert.equal(seekBack(595), 595, "anchoring ends after seeking before the start");
  const unsettledAnchor = createResumeAnchor(590, 600);
  const unsettled = unsettledAnchor.persist;
  assert.equal(unsettled(0), 600, "a report from before the start seek settles keeps the point");
  assert.equal(unsettled(580), 600);
  assert.equal(unsettled(592), 600);
  assert.equal(unsettled(592, false), 600, "closing inside the window keeps the point");
  assert.equal(resumedAnchor.startPosition, 600, "the play event records the saved point");
  assert.equal(createResumeAnchor(0, 600).persist(3), 3, "starting over is not a resume");
  assert.equal(createResumeAnchor(0, 600).startPosition, 0);
  assert.equal(createResumeAnchor(0, 8).persist(3), 8, "a short point rewound to 0 is still a resume");
  assert.equal(createResumeAnchor(0, 0).persist(3), 3);
});

test("playback track memory and subtitle appearance sync without clobbering local display settings", (t) => {
  const root = fixture(t);
  require(path.join(dist, "main/config")).getDataDir = () => root;
  const events = require(path.join(dist, "main/sync-events"));
  const pb = require(path.join(dist, "main/movie-playback-settings"));
  const sub = require(path.join(dist, "main/subtitle-appearance"));
  const cloud = require(path.join(dist, "main/cloud-sync"));
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));

  // Local-only display settings and @local/ movies must not queue sync mutations.
  pb.saveMoviePlaybackSettings("Movie.mkv", { subBrightness: 300 });
  pb.saveMoviePlaybackSettings("@local/Local.mkv", { audio: { id: 2, lang: "jpn", ordinal: 0 } });
  assert.equal(sent.length, 0);

  // Saving audio/subtitle on a shared Drive path queues /api/playback-settings/tracks.
  pb.saveMoviePlaybackSettings("Movie.mkv", { audio: { id: 2, lang: "jpn", codec: "aac", ordinal: 0 } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, "/api/playback-settings/tracks");
  assert.equal(sent[0].payload.path, "Movie.mkv");
  assert.deepEqual(sent[0].payload.audio, { id: 2, lang: "jpn", codec: "aac", ordinal: 0 });
  assert.equal(sent[0].payload.subtitle, undefined);

  // Applying synced tracks merges without echoing or wiping local subBrightness / @local/ entries.
  const changed = pb.applySyncedPlaybackTracks({
    "Movie.mkv": { subtitle: { id: 3, lang: "eng", ordinal: 0 } },
    "@local/Local.mkv": { audio: { id: 1, lang: "eng", ordinal: 0 } },
  });
  assert.equal(changed, true);
  assert.equal(sent.length, 1, "applying synced tracks must not echo back to cloud");
  assert.deepEqual(pb.readMoviePlaybackSettings("Movie.mkv"), {
    subBrightness: 300,
    audio: { id: 2, lang: "jpn", codec: "aac", ordinal: 0 },
    subtitle: { id: 3, lang: "eng", ordinal: 0 },
  });
  assert.deepEqual(pb.readMoviePlaybackSettings("@local/Local.mkv").audio, { id: 2, lang: "jpn", ordinal: 0 });
  assert.deepEqual(pb.getPlaybackTracksSyncBootstrap(), {
    "Movie.mkv": {
      audio: { id: 2, lang: "jpn", codec: "aac", ordinal: 0 },
      subtitle: { id: 3, lang: "eng", ordinal: 0 },
    },
  });

  // Rename and delete follow the movie path locally.
  cloud.renamePlayback("Movie.mkv", "Renamed.mkv");
  assert.deepEqual(pb.readMoviePlaybackSettings("Movie.mkv"), {});
  assert.equal(pb.readMoviePlaybackSettings("Renamed.mkv").audio.lang, "jpn");
  cloud.deletePlayback("Renamed.mkv");
  assert.deepEqual(pb.readMoviePlaybackSettings("Renamed.mkv"), {});

  // Subtitle appearance queues sync on local save, and applies synced state without echo.
  sub.saveSubtitleAppearance({ scale: 1.25, yellow: true, background: false });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].endpoint, "/api/playback-settings/subtitle-appearance");
  assert.deepEqual(sent[1].payload, { scale: 1.25, yellow: true, background: false });
  assert.equal(sub.applySyncedSubtitleAppearance({ scale: 1.5, yellow: false, background: true }), true);
  assert.equal(sent.length, 2, "applying synced subtitle appearance must not echo back to cloud");
  assert.deepEqual(sub.readSubtitleAppearance(), { scale: 1.5, yellow: false, background: true });
});

test("SyncEngine gates playback-settings operations until the server advertises playbackSettings", async (t) => {
  const root = fixture(t);
  let serverSupportsPlayback = false;
  const receivedEndpoints = [];
  const applied = [];
  const item = new SyncEngine({
    filename: path.join(root, "outbox.json"),
    url: "http://localhost",
    token: "fixture",
    bootstrap: () => ({ library: { files: [] } }),
    playbackSettingsBootstrap: () => ({ tracks: { "Movie.mkv": { audio: { id: 2, lang: "jpn" } } } }),
    apply: (patch) => applied.push(patch),
    request: async (_url, options) => {
      const batch = JSON.parse(options.body);
      assert.equal(batch.includePlaybackSettings, true);
      for (const op of batch.operations) receivedEndpoints.push(op.endpoint);
      if (!serverSupportsPlayback) {
        return partialAnswer(batch, state(), revisionMap());
      }
      return partialAnswer(
        batch,
        {
          ...state(),
          playbackSettings: {
            tracks: { "Movie.mkv": { audio: { id: 2, lang: "jpn" } } },
            subtitleAppearance: { scale: 1.25, yellow: true, background: false },
          },
        },
        { ...revisionMap(), playbackSettings: "1" },
      );
    },
  });
  t.after(() => item.stop());

  // Initial sync against an older server: playbackSettings ops are held without failing normal sync.
  item.enqueue("/api/playback-settings/tracks", { path: "Movie.mkv", audio: { id: 2, lang: "jpn" } });
  await item.flush();
  assert.equal(item.getStatus().connected, true);
  assert.equal(receivedEndpoints.includes("/api/playback-settings/tracks"), false);
  assert.equal(item.getStatus().pending, 1);

  // Once the server is upgraded and returns playbackSettings, the client discovers support and flushes held ops.
  serverSupportsPlayback = true;
  await item.flush();
  await item.flush();
  assert.equal(receivedEndpoints.includes("/api/playback-settings/tracks"), true);
  assert.equal(item.getStatus().pending, 0);
  assert.equal(applied.at(-1).playbackSettings.tracks["Movie.mkv"].audio.lang, "jpn");
});

test("SyncEngine holds track names until the server knows them", async (t) => {
  const root = fixture(t);
  let features = ["playback-settings"];
  const received = [];
  const item = new SyncEngine({
    filename: path.join(root, "outbox.json"),
    url: "http://localhost",
    token: "fixture",
    bootstrap: () => ({ library: { files: [] } }),
    apply() {},
    request: async (_url, options) => {
      const batch = JSON.parse(options.body);
      for (const op of batch.operations) received.push(op.endpoint);
      const response = partialAnswer(batch, { ...state(), playbackSettings: { tracks: {} } }, { ...revisionMap(), playbackSettings: "1" });
      return { ...response, json: async () => ({ ...await response.json(), features }) };
    },
  });
  t.after(() => item.stop());
  item.enqueue("/api/playback-settings/track-names", { path: "Movie.mkv", name: "Commentary" });
  await item.flush();
  assert.deepEqual(received.filter((endpoint) => endpoint.endsWith("track-names")), []);
  assert.equal(item.getStatus().pending, 1);
  assert.equal(item.getStatus().connected, true, "an older server must not fail the rest of the sync");
  features = [...features, "track-names"];
  await item.flush();
  await item.flush();
  assert.deepEqual(received.filter((endpoint) => endpoint.endsWith("track-names")), ["/api/playback-settings/track-names"]);
});
