const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { TrackReviewStore, lookupSavedTracks, lostSubtitles, planTracks, reviewPolicy } = require(path.join(dist, "main/track-review.js"));
const { TrackLibrary } = require(path.join(dist, "main/track-library.js"));
const { MediaAiError } = require(path.join(dist, "main/media-ai-client.js"));
const { filterTracksForRemux } = require(path.join(dist, "main/track-policy.js"));

const file = (name, size = 1000) => ({ path: name, size, modTime: "2026-01-01T00:00:00Z" });
const audio = (ordinal, language, extra) => ({ ordinal, codec: "ac3", channels: 6, ...(language ? { language } : {}), ...extra });
const sub = (ordinal, language, extra) => ({ ordinal, codec: "subrip", ...(language ? { language } : {}), ...extra });
const clip = (positionSec = 15) => ({ positionSec, pcm: Buffer.alloc(320, 1) });
const unsure = (type, ordinal, extra) => ({ type, ordinal, guesses: [{ lang: "da", prob: 0.62 }, { lang: "nb", prob: 0.34 }],
  ...(type === "audio" ? { speechSeconds: 9, clips: [clip(15), clip(45)] } : { sampleLines: ["Hej"] }), ...extra });
const movie = (name, tracks, extra) => ({ ...file(name), title: name, durationSec: 100, overrides: { audio: {}, subtitles: {} }, tracks, ...extra });

function open(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const snippets = path.join(dir, "snippets");
  const load = () => new TrackReviewStore(path.join(dir, "review.json"), snippets);
  return { dir, load, store: load(), clips: () => fs.existsSync(snippets) ? fs.readdirSync(snippets) : [], snippets };
}

test("questions, clips and decisions survive a restart, and clips go away when they are settled", (t) => {
  const { store, load, clips, snippets } = open(t);
  const tracks = { audio: [audio(0, "eng"), audio(1)], subtitles: [] };
  const { id } = store.addReview(movie("A.mkv", tracks), [unsure("audio", 1)]);
  assert.equal(clips().length, 2);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(snippets, clips()[0])).mode & 0o077, 0);
  assert.equal(store.decide(id, "audio", 1, "da"), true);
  for (const [ordinal, decision] of [[0, "da"], [1, "fr"], [1, "__proto__"]]) assert.equal(store.decide(id, "audio", ordinal, decision), false);

  fs.writeFileSync(path.join(snippets, "00000000-0000-0000-0000-000000000000.wav"), "left by a crash");
  fs.writeFileSync(path.join(snippets, "mine.txt"), "not a clip");
  const again = load();
  assert.equal(again.review[0].entries[0].decision, "da");
  assert.equal(clips().length, 3, "only Lumex's own unused clip is swept");
  const wav = again.snippet(id, "audio", 1, 0);
  assert.deepEqual([wav.toString("latin1", 0, 4), wav.toString("latin1", 8, 12), wav.length], ["RIFF", "WAVE", 364]);
  for (const [who, type, ordinal, index] of [["x", "audio", 1, 0], [id, "sub", 1, 0], [id, "audio", 0, 0], [id, "audio", 1, 2], [id, "audio", 1, "../review.json"]]) {
    assert.equal(again.snippet(who, type, ordinal, index), undefined);
  }
  again.dropSnippets(id);
  assert.deepEqual([clips(), again.review[0].entries[0].decision], [["mine.txt"], "da"], "decisions stay until the clean succeeds");
});

test("the job worker sees what the app saved about a file, and removes nothing", (t) => {
  const { store, dir, clips, snippets } = open(t);
  const saved = path.join(dir, "review.json");
  const tracks = { audio: [audio(0, "eng"), audio(1)], subtitles: [] };
  const nothing = { hasReview: false, known: undefined, dismissed: false };
  assert.deepEqual(lookupSavedTracks(path.join(dir, "missing.json"), file("A.mkv")), nothing);
  const overrides = { audio: { 1: { lang: "sv", drop: false } }, subtitles: {} };
  store.addReview(movie("Review.mkv", tracks, { originalLanguage: "da", overrides }), [unsure("audio", 1)]);
  store.addReady({ ...file("Ready.mkv"), title: "Ready", originalLanguage: "sv", overrides, plan: { keep: [], drop: [], savedBytes: 0, labelsOnly: false } });
  const dismissed = store.addReview(movie("No.mkv", tracks), [unsure("audio", 1)]);
  store.dismiss(dismissed.id);
  const review = lookupSavedTracks(saved, file("Review.mkv"));
  assert.deepEqual([review.hasReview, review.known.originalLanguage, review.known.overrides, review.dismissed], [true, "da", overrides, false]);
  const ready = lookupSavedTracks(saved, file("Ready.mkv"));
  assert.deepEqual([ready.hasReview, ready.known.originalLanguage, ready.dismissed], [false, "sv", false]);
  assert.equal(lookupSavedTracks(saved, file("No.mkv")).dismissed, true);
  assert.deepEqual(lookupSavedTracks(saved, file("Review.mkv", 2000)), nothing, "another version of the file");

  const captured = "00000000-0000-0000-0000-000000000000.sup"; // Written by the worker, not yet known to the app.
  fs.writeFileSync(path.join(snippets, captured), "x");
  lookupSavedTracks(saved, file("Review.mkv"));
  assert.ok(clips().includes(captured));
});

test("a saved list cannot point at another file", (t) => {
  const { store, dir, load } = open(t);
  store.addReview(movie("A.mkv", { audio: [audio(0)], subtitles: [] }), [unsure("audio", 0)]);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "review.json"), "utf8"));
  saved.review[0].entries[0].snippets[0].filename = "../review.json";
  fs.writeFileSync(path.join(dir, "review.json"), JSON.stringify(saved));
  assert.equal(load().review.length, 0);
});

test("dismissing, deleting or replacing a movie removes its clips", (t) => {
  const { store, clips } = open(t);
  const tracks = { audio: [audio(0)], subtitles: [] };
  const first = store.addReview(movie("A.mkv", tracks), [unsure("audio", 0)]);
  store.dismiss(first.id);
  assert.deepEqual([clips(), store.isDismissed(file("A.mkv")), store.isDismissed(file("A.mkv", 2))], [[], true, false]);
  store.addReview(movie("B.mkv", tracks), [unsure("audio", 0)]);
  store.removed("B.mkv");
  store.addReview(movie("C.mkv", tracks), [unsure("audio", 0)]);
  store.prune([file("C.mkv", 2)]);
  assert.deepEqual([clips(), store.review.length], [[], 0]);
});

test("open questions follow a movie through a rename and a clean with new track numbers", (t) => {
  const { store, clips } = open(t);
  const tracks = { audio: [audio(0, "fre"), audio(1, "eng"), audio(2)], subtitles: [sub(0), sub(1)] };
  const { id } = store.addReview(movie("A.mkv", tracks), [unsure("audio", 0), unsure("audio", 2), unsure("sub", 1)]);
  store.decide(id, "audio", 2, "sv");
  store.renamed("A.mkv", "B.mkv");
  store.replaced(file("B.mkv"), file("B.mkv", 800), { audio: [tracks.audio[1], tracks.audio[2]], subtitles: [tracks.subtitles[1]] });
  const item = store.reviewFor(file("B.mkv", 800));
  assert.deepEqual(item.entries.map(({ type, ordinal, decision }) => [type, ordinal, decision]), [["audio", 1, "sv"], ["sub", 0, undefined]]);
  assert.deepEqual(item.tracks.audio.map(({ ordinal, language }) => [ordinal, language]), [[0, "eng"], [1, undefined]]);
  assert.equal(clips().length, 2, "the clips of a removed track go away");
  store.replaced(file("B.mkv", 800), file("B.mkv", 700), item.tracks, true);
  assert.deepEqual([store.review.length, clips()], [0, []]);
});

test("decisions become a track policy", () => {
  const tracks = { audio: [audio(0, "eng"), audio(1), audio(2), audio(3)], subtitles: [sub(0), sub(1)] };
  const entry = (type, ordinal, decision, extra) => ({ type, ordinal, reason: "language", guesses: [{ lang: "ko", prob: 0.7 }], decision, ...extra });
  const item = { tracks, overrides: { audio: { 3: { lang: "fr" } }, subtitles: {} },
    entries: [entry("audio", 1, "original"), entry("audio", 2, "delete"), entry("sub", 0, "sv", { forced: true }), entry("sub", 1, "delete")] };
  const { policy } = reviewPolicy(item);
  assert.equal(policy.originalLanguage, "ko", "a likely guess names the original the user pointed at");
  assert.deepEqual(policy.trackOverrides.audio, { 1: { drop: false, lang: "ko" }, 2: { drop: true }, 3: { lang: "fr" } });
  assert.deepEqual(policy.trackOverrides.subtitles, { 0: { drop: false, lang: "sv", forced: true }, 1: { drop: true } });
  const kept = filterTracksForRemux(tracks, policy);
  assert.deepEqual([kept.audio.map(({ ordinal }) => ordinal).sort(), kept.subtitles.map(({ ordinal }) => ordinal)], [[0, 1], [0]]);

  assert.match(reviewPolicy({ ...item, entries: [entry("audio", 1)] }).error, /every track/);
  const silent = { tracks: { audio: [audio(0)], subtitles: [] }, overrides: {}, entries: [entry("audio", 0, "delete")] };
  assert.match(reviewPolicy(silent).error, /at least one audio/);
});

test("a plan says what goes and stays, and a clean movie has none", () => {
  const streams = { audio: [audio(0, "eng"), audio(1, "fre")], subtitles: [sub(0, "swe"), sub(1, "ger")], duration: 1000 };
  const { plan, lost } = planTracks(streams, { originalLanguage: "en" });
  assert.deepEqual([plan.keep, plan.drop, lost], [["English · AC3 5.1", "Swedish"], ["French · AC3 5.1", "German"], []]);
  assert.equal(plan.savedBytes, 80_000_000);
  assert.equal(planTracks({ ...streams, audio: [streams.audio[0]], subtitles: [streams.subtitles[0]] }, { originalLanguage: "en" }).plan, undefined);
  const images = { ...streams, pgsSubtitles: [{ ordinal: 2, language: "dan", codec: "hdmv_pgs_subtitle" }] };
  const kept = planTracks(images, { originalLanguage: "en" });
  assert.deepEqual([kept.lost, kept.plan.keep.at(-1), kept.plan.savedBytes], [[], "Danish · PGS", 80_000_000], "pictures stay in the movie");
  const cleaned = { audio: [streams.audio[0]], subtitles: [], pgsSubtitles: [{ ordinal: 0, language: "dan", title: "Danish", codec: "hdmv_pgs_subtitle" }] };
  assert.equal(planTracks(cleaned, { originalLanguage: "en" }).plan, undefined, "a cleaned movie with pictures is done");
});

test("picture subtitles are never converted or lost; only ASS without a language needs the service", () => {
  const image = (ordinal, language) => ({ ordinal, codec: "hdmv_pgs_subtitle", ...(language ? { language } : {}) });
  const styled = (ordinal, language) => ({ ordinal, codec: "ass", ...(language ? { language } : {}) });
  const streams = { audio: [audio(0, "eng"), audio(1, "fre")], subtitles: [], duration: 1000,
    pgsSubtitles: [image(0, "eng"), image(1, "dan"), image(2, "fre")], assSubtitles: [styled(3, "swe"), styled(4)] };
  const { plan, lost, filtered } = planTracks(streams, { originalLanguage: "en" });
  assert.deepEqual([plan.convert, lost], [["2 ASS → SRT (Swedish, Unknown)"], ["Unknown · ASS"]]);
  assert.ok(plan.drop.some((label) => /French.*PGS/.test(label)) && !plan.drop.some((label) => /Danish|Swedish/.test(label)), plan.drop.join());
  assert.deepEqual([lostSubtitles(filtered), lostSubtitles(filtered, true)], [lost, []]);
  const local = planTracks({ ...streams, assSubtitles: [styled(3, "swe")] }, { originalLanguage: "en" });
  assert.deepEqual([local.lost, local.plan.convert], [[], ["1 ASS → SRT (Swedish)"]]);
});

// ---------- library ----------

function makeLibrary(t, movies, overrides = {}) {
  const world = open(t);
  const cleaned = [], probed = [], cleaning = new Set();
  const deps = {
    reviews: () => world.store,
    files: () => Object.keys(movies).map((name) => file(name)),
    title: (name) => name.replace(".mkv", ""),
    originalLanguage: async () => "en",
    probe: async ({ path: name }) => { probed.push(name); if (movies[name] instanceof Error) throw movies[name]; return { video: [], duration: 1000, subtitles: [], ...movies[name] }; },
    client: () => ({ health: async () => ({}) }),
    detect: async (_client, { path: name }) => ({ overrides: { audio: {}, subtitles: {} }, uncertain: [], failed: [], ...movies[name].found }),
    isWatching: () => false,
    cleaning: () => cleaning,
    clean: (request) => { cleaned.push(request); cleaning.add(request.file.path); },
    pollMs: 5,
    ...overrides,
  };
  return { ...world, library: new TrackLibrary(deps), cleaned, probed, cleaning };
}
const MOVIES = {
  "Clean.mkv": { audio: [audio(0, "eng")] },
  "Extra.mkv": { audio: [audio(0, "eng"), audio(1, "fre")] },
  "Named.mkv": { audio: [audio(0)], found: { overrides: { audio: { 0: { lang: "en" } }, subtitles: {} } } },
  "Unsure.mkv": { audio: [audio(0, "eng"), audio(1)], found: { uncertain: [unsure("audio", 1)] } },
  "Images.mkv": { audio: [audio(0, "eng"), audio(1, "fre")], pgsSubtitles: [{ ordinal: 0, language: "swe", codec: "hdmv_pgs_subtitle" }], assSubtitles: [{ ordinal: 1, codec: "ass" }] },
  "Broken.mkv": new Error("not a movie"),
};

test("a scan sorts movies, changes nothing, and does not check a known movie twice", async (t) => {
  const { library, store, cleaned, probed } = makeLibrary(t, MOVIES);
  await library.scan();
  const { scan, review, ready } = library.state();
  assert.deepEqual([scan.running, scan.done, scan.total], [false, 6, 6]);
  assert.deepEqual(scan.summary, { checked: 6, clean: 1, ready: 2, review: 1, held: [{ title: "Images", subtitles: ["Unknown · ASS"] }], waiting: 0,
    failed: [{ title: "Broken", error: "not a movie" }], cancelled: false });
  assert.deepEqual(ready.map(({ title, keep, drop }) => [title, keep, drop]),
    [["Extra", ["English · AC3 5.1"], ["French · AC3 5.1"]], ["Named", ["English · AC3 5.1"], []]]);
  const [entry] = review[0].entries;
  assert.deepEqual([review[0].title, entry.label, entry.guesses.map(({ name }) => name), entry.clips],
    ["Unsure", "Audio #2 · AC3 5.1", ["Danish", "Norwegian"], ["Clip 1 (2%)", "Clip 2 (5%)"]]);
  assert.equal(JSON.stringify(library.state()).includes(".wav"), false, "file names stay in the main process");
  assert.equal(cleaned.length, 0);

  store.decide(review[0].id, "audio", 1, "da");
  probed.length = 0;
  await library.scan();
  assert.deepEqual(probed, ["Images.mkv", "Broken.mkv"]);
  assert.equal(library.state().review[0].entries[0].decision, "da", "a second scan keeps answers");
  await library.scan("Clean.mkv");
  assert.equal(probed.at(-1), "Clean.mkv", "asking for one movie checks it again");
  await assert.rejects(library.scan("Missing.mkv"), /not in cloud/);
});

test("ready and decided movies are cleaned with their own version and languages", async (t) => {
  const { library, store, cleaned, clips } = makeLibrary(t, MOVIES);
  await library.scan();
  assert.equal(library.cleanReady("Named.mkv"), 1);
  assert.deepEqual(cleaned[0], { file: file("Named.mkv"), tracks: { originalLanguage: "en", trackOverrides: { audio: { 0: { lang: "en" } }, subtitles: {} } } });
  assert.equal(library.cleanReady(), 1, "a movie already being cleaned is not queued twice");
  assert.throws(() => library.cleanReady("Images.mkv"), /no longer ready/);
  const { id } = library.state().review[0];
  assert.throws(() => library.apply(id), /every track/);
  store.decide(id, "audio", 1, "delete");
  library.apply(id);
  assert.deepEqual([cleaned.at(-1).file.path, cleaned.at(-1).tracks.trackOverrides.audio[1]], ["Unsure.mkv", { drop: true }]);
  assert.deepEqual([clips(), library.state().review[0].cleaning], [[], true]);
});

test("with the service running, a movie with unnamed styled subtitles is offered for trimming", async (t) => {
  const { library, cleaned } = makeLibrary(t, MOVIES, { client: () => ({ health: async () => ({ ocrReady: true }) }) });
  await library.scan();
  const { scan, ready } = library.state();
  assert.deepEqual([scan.summary.held, scan.summary.ready], [[], 3]);
  assert.deepEqual(ready.find(({ title }) => title === "Images").convert, ["1 ASS → SRT (Unknown)"]);
  library.cleanReady("Images.mkv");
  assert.equal(cleaned[0].needsOcr, true, "the clean checks the service again before it changes anything");
});

test("plans from a version that turned pictures into text are made again", (t) => {
  const { store, load } = open(t);
  const ready = (name, convert) => ({ ...file(name), title: name, overrides: {}, plan: { keep: [], drop: ["x"], convert, savedBytes: 0, labelsOnly: false } });
  store.addReady(ready("Old.mkv", ["1 PGS → SRT via OCR (English)"]));
  store.addReady(ready("New.mkv", ["1 ASS → SRT (English)"]));
  assert.deepEqual(load().ready.map(({ title }) => title), ["New.mkv"]);
});

test("movies with unknown tracks wait for an offline service and are checked by the next scan", async (t) => {
  let online = false;
  const client = () => ({ health: async () => { if (!online) throw new MediaAiError("offline", "offline"); return {}; } });
  const { library } = makeLibrary(t, MOVIES, { client });
  await library.scan();
  const { summary } = library.state().scan;
  assert.deepEqual([summary.clean, summary.ready, summary.review, summary.waiting], [1, 1, 0, 2]);
  online = true;
  await library.scan();
  assert.deepEqual([library.state().scan.summary.waiting, library.state().review.length], [0, 1]);
});

test("a service that stops during a scan costs no further clips", async (t) => {
  let up = true;
  const asked = [];
  const unknown = { audio: [audio(0)] };
  const { library } = makeLibrary(t, { "A.mkv": unknown, "B.mkv": unknown, "C.mkv": unknown }, {
    client: () => ({ health: async () => { if (!up) throw new MediaAiError("gone", "offline"); return {}; } }),
    detect: async (_client, { path: name }) => {
      asked.push(name);
      up = false;
      return { overrides: { audio: {}, subtitles: {} }, uncertain: [], failed: [{ type: "audio", ordinal: 0, error: "gone" }] };
    },
  });
  await library.scan();
  assert.deepEqual([asked, library.state().scan.summary.waiting, library.state().scan.summary.failed], [["A.mkv"], 3, []]);
});

test("an answered track is not asked about again, even without a language", async (t) => {
  const tracks = { audio: [audio(0), audio(1), audio(2, "eng")], subtitles: [] };
  const guess = (prob) => [{ lang: "ko", prob }];
  const { library, store, cleaned, cleaning } = makeLibrary(t, { "A.mkv": { ...tracks, found: { uncertain: [unsure("audio", 0, { guesses: guess(0.6) }), unsure("audio", 1, { guesses: guess(0.3) })] } } },
    { originalLanguage: async () => undefined });
  await library.scan();
  const { id } = store.review[0];
  for (const ordinal of [0, 1]) store.decide(id, "audio", ordinal, "original");
  assert.equal(reviewPolicy(store.review[0]).policy.originalLanguage, "ko", "a weak guess does not cancel a likely one");
  for (const entry of store.review[0].entries) entry.guesses = guess(0.3);
  library.apply(id);
  cleaning.clear();
  const { trackOverrides } = cleaned[0].tracks;
  const kept = filterTracksForRemux(tracks, cleaned[0].tracks);
  assert.equal(kept.audio.length, 3);
  store.replaced(file("A.mkv"), file("A.mkv", 900), kept, true);
  assert.equal(store.recordWritten(file("A.mkv", 900), { title: "A" }, kept, [], trackOverrides), 0);
  assert.equal(store.isClean(file("A.mkv", 900)), true);
  assert.equal(store.recordWritten(file("A.mkv", 800), { title: "A" }, kept), 0);
  assert.equal(store.isClean(file("A.mkv", 800)), false, "an unknown track nobody was asked about is scanned again");
});

test("a scan waits while something plays, can be stopped, and runs once at a time", async (t) => {
  let watching = true;
  const { library, probed } = makeLibrary(t, MOVIES, { isWatching: () => watching });
  const first = library.scan();
  await assert.rejects(library.scan(), /already running/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual([probed.length, library.state().scan.running], [0, true]);
  library.cancel();
  await first;
  assert.deepEqual([library.state().scan.running, library.state().scan.summary.cancelled], [false, true]);
  watching = false;
  await library.scan();
  assert.equal(library.state().scan.summary.checked, 6);
});

test("other languages to keep drop outdated plans, and answers stay", async (t) => {
  let keepLanguages = { audio: ["en", "sv", "da"], subtitles: ["en"] };
  const { library, store, cleaned } = makeLibrary(t, MOVIES, { keepLanguages: () => keepLanguages });
  await library.scan();
  const change = (next) => { const before = keepLanguages; keepLanguages = next; library.languagesChanged(before, next); };
  assert.deepEqual([store.ready.some(({ path: name }) => name === "Extra.mkv"), store.isClean(file("Clean.mkv"))], [true, true]);

  change({ ...keepLanguages, audio: [...keepLanguages.audio, "fr"] });
  assert.deepEqual([store.ready.length, store.isClean(file("Clean.mkv")), store.review.length], [0, true, 1]);
  await library.scan("Extra.mkv");
  assert.equal(store.isClean(file("Extra.mkv")), true, "French audio is wanted now");
  store.decide(store.review[0].id, "audio", 1, "da");
  library.apply(store.review[0].id);
  assert.deepEqual(cleaned[0].tracks.keepLanguages, keepLanguages);

  change({ ...keepLanguages, audio: ["en"] });
  assert.equal(store.isClean(file("Extra.mkv")), false);
  await library.scan("Extra.mkv");
  library.cleanReady("Extra.mkv");
  assert.deepEqual(cleaned[1].tracks.keepLanguages, keepLanguages);
});

test("after a download, only audio outside the chosen languages may be the unknown original", (t) => {
  const { store } = open(t);
  const kept = filterTracksForRemux({ audio: [audio(0, "eng"), audio(1, "fre"), audio(2, "ger")], subtitles: [] });
  const ask = (keepLanguages) => {
    store.recordWritten(file("A.mkv"), { title: "A" }, kept, [], {}, keepLanguages);
    return store.review[0].entries.map(({ language }) => language);
  };
  assert.deepEqual(ask(), ["fr", "de"]);
  assert.deepEqual(ask({ audio: ["fr"], subtitles: [] }), ["en", "de"]);
});

test("changing the languages stops a scan before it saves a plan for the old ones", async (t) => {
  const { library, store } = makeLibrary(t, { "Extra.mkv": MOVIES["Extra.mkv"] }, {
    probe: async () => { library.languagesChanged({ audio: ["en"], subtitles: [] }, { audio: ["fr"], subtitles: [] }); return { video: [], duration: 1, subtitles: [], ...MOVIES["Extra.mkv"] }; },
  });
  await library.scan();
  assert.deepEqual([library.state().scan.summary.cancelled, store.ready.length], [true, 0]);
});
