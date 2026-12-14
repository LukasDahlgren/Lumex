const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const {
  classifyChapterTitle, detectChapterMarkers, resolveSkipMarkers, sanitizeSkipMarkers, skipPromptAt,
} = require(path.join(dist, "main/skip-markers.js"));
const { PlaybackSkipController } = require(path.join(dist, "main/playback-skip.js"));

test("chapter names are classified case-insensitively in several languages", () => {
  for (const title of ["Intro", "OPENING", "Opening Credits", "OP", "op2", "Vorspann", "Förtexter", "Générique de début",
    "Title Sequence", "オープニング"]) {
    assert.equal(classifyChapterTitle(title), "intro", title);
  }
  for (const title of ["Recap", "Previously on...", "Rückblick", "Tidigare i serien"]) {
    assert.equal(classifyChapterTitle(title), "recap", title);
  }
  for (const title of ["Credits", "End Credits", "ED", "ed 1", "Outro", "Eftertexter", "Abspann", "Générique de fin",
    "Créditos finales", "Titoli di coda", "エンディング", "Closing Credits"]) {
    assert.equal(classifyChapterTitle(title), "credits", title);
  }
  for (const title of ["Chapter 1", "Ed's Story", "Operation Overlord", "The End", "Introducing Mr. Smith", "", null, 42, "Edited"]) {
    assert.equal(classifyChapterTitle(title), null, String(title));
  }
});

test("intro and credits come from named chapters near the start and end", () => {
  const duration = 3000;
  const markers = detectChapterMarkers([
    { title: "Cold open", time: 0 },
    { title: "Recap", time: 60 },
    { title: "Opening", time: 120 },
    { title: "Part 1", time: 210 },
    { title: "Part 2", time: 1500 },
    { title: "End Credits", time: 2850 },
  ], duration);
  assert.deepEqual(markers, { introStart: 60, introEnd: 210, creditsStart: 2850 });
});

test("generic, early credits, or implausible chapters give no markers", () => {
  assert.deepEqual(detectChapterMarkers([{ title: "Chapter 1", time: 0 }, { title: "Chapter 2", time: 600 }], 3600), {});
  // A "Credits" chapter right at the start is the opening credits.
  assert.deepEqual(detectChapterMarkers([{ title: "Credits", time: 0 }, { title: "Story", time: 90 }], 3600),
    { introStart: 0, introEnd: 90 });
  // Credits in the middle of the film are not the end credits; an intro an hour in is not an intro.
  assert.deepEqual(detectChapterMarkers([
    { title: "Start", time: 0 }, { title: "Credits", time: 1800 }, { title: "Intro", time: 3000 }, { title: "More", time: 3100 },
  ], 7200), {});
  // An intro longer than ten minutes is more likely a mislabelled chapter.
  assert.deepEqual(detectChapterMarkers([{ title: "Intro", time: 0 }, { title: "Act 1", time: 900 }], 7200), {});
  // Without a duration credits cannot be placed, but the intro can.
  assert.deepEqual(detectChapterMarkers([{ title: "Intro", time: 10 }, { title: "Act 1", time: 70 }, { title: "Credits", time: 5000 }], null),
    { introStart: 10, introEnd: 70 });
});

test("manual markers override detected ones field by field", () => {
  const auto = { introStart: 30, introEnd: 90, creditsStart: 2800 };
  assert.deepEqual(resolveSkipMarkers(null, auto, 3000),
    { introStart: 30, introEnd: 90, introSource: "chapters", creditsStart: 2800, creditsSource: "chapters" });
  // A manual intro end keeps the detected start when it lies before it.
  assert.deepEqual(resolveSkipMarkers({ introEnd: 100 }, auto, 3000),
    { introStart: 30, introEnd: 100, introSource: "manual", creditsStart: 2800, creditsSource: "chapters" });
  assert.deepEqual(resolveSkipMarkers({ introEnd: 20 }, auto, 3000),
    { introStart: 0, introEnd: 20, introSource: "manual", creditsStart: 2800, creditsSource: "chapters" });
  assert.deepEqual(resolveSkipMarkers({ creditsStart: 2700 }, auto, 3000).creditsStart, 2700);
  assert.equal(resolveSkipMarkers({ creditsStart: 2700 }, auto, 3000).creditsSource, "manual");
  // Markers past the end are dropped; credits inside the intro lose to it.
  assert.deepEqual(resolveSkipMarkers({ creditsStart: 4000 }, {}, 3000), {});
  assert.deepEqual(resolveSkipMarkers({ introEnd: 300, creditsStart: 200 }, {}, 3000),
    { introStart: 0, introEnd: 300, introSource: "manual" });
});

test("stored markers are sanitized", () => {
  assert.equal(sanitizeSkipMarkers(null), null);
  assert.equal(sanitizeSkipMarkers({ introEnd: "12" }), null);
  assert.deepEqual(sanitizeSkipMarkers({ introStart: 50, introEnd: 40, creditsStart: Infinity }), { introEnd: 40 });
  assert.deepEqual(sanitizeSkipMarkers({ introEnd: 61.23456, creditsStart: 2000, extra: true }), { introEnd: 61.235, creditsStart: 2000 });
});

test("prompts: intro inside its range, credits only with a marker, Up Next near the end", () => {
  const markers = resolveSkipMarkers(null, { introStart: 60, introEnd: 120, creditsStart: 2800 }, 3000);
  assert.equal(skipPromptAt(30, markers, 3000), null);
  assert.deepEqual(skipPromptAt(60, markers, 3000), { kind: "intro", target: 120 });
  assert.equal(skipPromptAt(119.5, markers, 3000), null);
  assert.deepEqual(skipPromptAt(2800, markers, 3000), { kind: "credits" });
  // No credits marker: never guess credits, only an Up Next prompt in the last ~2%.
  const none = resolveSkipMarkers(null, {}, 6000);
  assert.equal(skipPromptAt(5000, none, 6000), null);
  assert.deepEqual(skipPromptAt(5900, none, 6000), { kind: "up-next" });
  // Short clips get no Up Next.
  assert.equal(skipPromptAt(295, none, 300), null);
});

const SAMPLE_MOVIES = [
  { id: "0", kind: "movie", title: "Sequel", subtitle: "2024 · Same director" },
  { id: "1", kind: "movie", title: "Other", subtitle: "Recently added" },
];
const SAMPLE_EPISODE = [
  { id: "0", kind: "episode", title: "S01E02 · Next", subtitle: "Next episode" },
  { id: "1", kind: "movie", title: "Other", subtitle: "Unwatched" },
];

function controllerFixture(options = {}) {
  const calls = [];
  const adapter = {
    showPrompt: (prompt) => calls.push(["prompt", prompt]),
    seek: (position) => calls.push(["seek", position]),
    showUpNext: (state) => calls.push(["up-next", state]),
  };
  const upNextChanges = [];
  let preheats = 0;
  const controller = new PlaybackSkipController(adapter, {
    resolveUpNext: () => SAMPLE_MOVIES,
    autoUpNextDelayMs: 20,
    noticeMs: 20,
    onUpNextPreheat: () => { preheats += 1; },
    onUpNextChange: (state) => upNextChanges.push(state),
    ...options,
  });
  const at = (positionSec, extra = {}) => controller.update({ positionSec, durationSec: 3000, loaded: true, ended: false, ...extra });
  return { calls, controller, at, upNextChanges, preheats: () => preheats };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the controller offers Skip Intro and seeks to the intro end", () => {
  const f = controllerFixture();
  f.controller.setChapters([{ title: "Intro", time: 0 }, { title: "Story", time: 90 }], 3000);
  // The first update clears any pill a reused player still shows; nothing is offered during the hold.
  f.at(5, { starting: true });
  assert.deepEqual(f.calls, [["prompt", null]]);
  f.at(5);
  assert.deepEqual(f.calls.at(-1), ["prompt", { kind: "intro", label: "Skip Intro" }]);
  assert.equal(f.controller.requestSkip("credits"), false);
  assert.equal(f.controller.requestSkip("intro"), true);
  assert.deepEqual(f.calls.at(-1), ["seek", 90]);
  f.at(90);
  assert.deepEqual(f.calls.at(-1), ["prompt", null]);
  f.controller.dispose();
});

test("playing into the credits opens the Up Next row once; a seek past them only shows the button", async () => {
  const f = controllerFixture();
  f.controller.setManualMarkers({ creditsStart: 2800 });
  f.at(2700);
  f.at(2900); // A seek: no auto-open.
  assert.deepEqual(f.calls.at(-1), ["prompt", { kind: "credits", label: "Skip Credits" }]);
  assert.equal(f.preheats(), 1);
  await wait(40);
  assert.equal(f.controller.upNextVisible, false);
  f.at(2799);
  f.at(2800.5);
  await wait(40);
  assert.equal(f.controller.upNextVisible, true);
  assert.equal(f.controller.reachedCredits, true);
  assert.deepEqual(f.upNextChanges.at(-1), { items: SAMPLE_MOVIES, ended: false, autoplaySec: 0 });
  assert.deepEqual(f.controller.dismissUpNext(), { dismissed: true, wasEnded: false });
  assert.equal(f.upNextChanges.at(-1), null);
  // After dismissing during credits, the credits prompt and automatic open stay away until EOF.
  f.at(2799);
  f.at(2800.5);
  await wait(40);
  assert.equal(f.controller.upNextVisible, false);
  assert.notDeepEqual(f.calls.at(-1), ["prompt", { kind: "credits", label: "Skip Credits" }]);
  f.controller.dispose();
});

test("EOF keeps the Up Next row with autoplay countdown for a next episode only", () => {
  const movieFlow = controllerFixture({ resolveUpNext: () => SAMPLE_MOVIES });
  movieFlow.at(2990);
  movieFlow.at(3000, { ended: true, eof: true });
  assert.equal(movieFlow.controller.upNextVisible, true);
  assert.deepEqual(movieFlow.calls.at(-1), ["up-next", { items: SAMPLE_MOVIES, ended: true, autoplaySec: 0 }]);
  assert.deepEqual(movieFlow.controller.dismissUpNext(), { dismissed: true, wasEnded: true });
  movieFlow.controller.dispose();

  const epFlow = controllerFixture({ resolveUpNext: () => SAMPLE_EPISODE, autoplaySec: 10 });
  epFlow.at(2990);
  epFlow.at(3000, { ended: true, eof: true });
  assert.deepEqual(epFlow.calls.at(-1), ["up-next", { items: SAMPLE_EPISODE, ended: true, autoplaySec: 10 }]);
  // Non-EOF end (e.g. stop/switch) hides the row instead of reopening it.
  epFlow.at(3000, { ended: true, eof: false });
  assert.equal(epFlow.controller.upNextVisible, false);
  assert.deepEqual(epFlow.calls.at(-1), ["up-next", null]);
  epFlow.controller.dispose();
});

test("Skip Credits opens Up Next immediately and a manual marker shows a notice", async () => {
  const f = controllerFixture();
  f.at(1000);
  assert.equal(f.controller.markHere("credits-start")?.creditsStart, 1000);
  assert.deepEqual(f.calls.at(-1), ["prompt", { kind: "notice", label: "Credits start at 16:40" }]);
  assert.equal(f.controller.markers.creditsSource, "manual");
  await wait(40);
  assert.deepEqual(f.calls.at(-1), ["prompt", { kind: "credits", label: "Skip Credits" }]);
  assert.equal(f.controller.requestSkip("credits"), true);
  assert.deepEqual(f.calls.at(-1), ["up-next", { items: SAMPLE_MOVIES, ended: false, autoplaySec: 0 }]);
  f.controller.dispose();

  const empty = controllerFixture({ resolveUpNext: () => [] });
  empty.controller.setManualMarkers({ creditsStart: 2800 });
  empty.at(2850);
  assert.equal(empty.controller.requestSkip("credits"), true);
  assert.equal(empty.controller.upNextVisible, false);
  assert.deepEqual(empty.calls.at(-1), ["prompt", { kind: "notice", label: "Nothing unwatched to suggest" }]);
  empty.controller.dispose();
});
