const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const { rankUpNext, buildUpNext, registerNextEpisodeProvider } = require(path.resolve(__dirname, "../src/renderer/up-next.js"));
const { parseTime, formatTime, describe, summaryRows } = require(path.resolve(__dirname, "../src/renderer/skip-markers-ui.js"));

const NOW = Date.parse("2026-12-11T12:00:00Z");
const daysAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();
const movie = (name, extra = {}) => ({ path: `${name}.mkv`, isVideo: true, modTime: daysAgo(400), _parsed: { title: name }, ...extra });

test("suggestions leave out the current, watched, archived and missing titles", () => {
  const current = movie("Current", { genres: ["Drama"] });
  const ranked = rankUpNext(current, [
    current,
    movie("Watched", { genres: ["Drama"], progress: { watched: true, positionSec: 0 } }),
    movie("Archived", { archived: true }),
    movie("Missing", { missingOnDrive: true }),
    movie("Folder.txt", { isVideo: false }),
    movie("Plain"),
  ], { now: NOW });
  assert.deepEqual(ranked.map((entry) => entry.movie.path), ["Plain.mkv"]);
  assert.equal(ranked[0].reason, "Unwatched");
});

test("collection, then director, outrank Continue Watching, recently added and a shared genre", () => {
  const current = movie("Current", { genres: ["Drama", "Crime"], directors: ["Jane Doe"] });
  const folders = { a: { name: "Heist films", paths: ["Current.mkv", "Sequel.mkv"] }, b: { name: "Other", paths: ["Recent.mkv"] } };
  const ranked = rankUpNext(current, [
    movie("Recent", { modTime: daysAgo(1) }),
    movie("Genre", { genres: ["crime"] }),
    movie("Resume", { progress: { watched: false, positionSec: 600, durationSec: 6000 } }),
    movie("Director", { directors: ["jane doe"] }),
    movie("Sequel"),
    movie("Old"),
  ], { folders, now: NOW });
  assert.deepEqual(ranked.map((entry) => entry.movie._parsed.title), ["Sequel", "Director", "Resume", "Recent", "Genre", "Old"]);
  assert.deepEqual(ranked.map((entry) => entry.reason), ["In Heist films", "Same director", "Continue watching", "Recently added", "crime", "Unwatched"]);
});

test("finished-but-unmarked progress does not count as Continue Watching, and ties prefer newer files", () => {
  const current = movie("Current");
  const ranked = rankUpNext(current, [
    movie("Older", { modTime: daysAgo(100) }),
    movie("AtCredits", { modTime: daysAgo(200), progress: { watched: false, positionSec: 5900, durationSec: 6000 } }),
    movie("Newer", { modTime: daysAgo(50) }),
  ], { now: NOW, limit: 2 });
  assert.deepEqual(ranked.map((entry) => entry.movie._parsed.title), ["Newer", "Older"]);
});

test("a registered next-episode provider puts its card first and out of the suggestions", async () => {
  const current = movie("S01E01");
  const next = movie("S01E02");
  const movies = [current, next, movie("Other", { modTime: daysAgo(2) })];
  const seen = [];
  const remove = registerNextEpisodeProvider(({ current: playing, movies: library }) => {
    seen.push([playing.path, library.length]);
    return playing.path === "S01E01.mkv" ? { movie: next } : null;
  });
  const failing = registerNextEpisodeProvider(() => { throw new Error("provider bug"); });
  try {
    const cards = await buildUpNext(current, movies, { now: NOW, limit: 3 });
    assert.deepEqual(cards.map((card) => [card.kind, card.movie.path, card.reason]),
      [["episode", "S01E02.mkv", "Next episode"], ["movie", "Other.mkv", "Recently added"]]);
    assert.deepEqual(seen, [["S01E01.mkv", 3]]);
  } finally {
    remove();
    failing();
  }
  const plain = await buildUpNext(current, movies, { now: NOW });
  assert.equal(plain[0].kind, "movie");
  assert.throws(() => registerNextEpisodeProvider("nope"), TypeError);
});

test("marker times parse and format as h:mm:ss", () => {
  assert.equal(parseTime("1:32"), 92);
  assert.equal(parseTime("1:02:03"), 3723);
  assert.equal(parseTime(" 95 "), 95);
  assert.equal(parseTime(""), null);
  assert.equal(parseTime("1:75"), null);
  assert.equal(parseTime("abc"), null);
  assert.equal(formatTime(3723.9), "1:02:03");
  assert.equal(formatTime(92), "1:32");
});

test("the movie page shows live markers while playing, else the saved ones", () => {
  const saved = { path: "A.mkv", override: { markers: { introEnd: 90 } } };
  assert.deepEqual(describe(saved, null), { introEnd: { value: 90, source: "manual" }, creditsStart: null });
  const live = { markers: { introStart: 0, introEnd: 100, introSource: "chapters", creditsStart: 5000, creditsSource: "manual" } };
  assert.deepEqual(summaryRows(saved, live), [["Intro ends", "1:40 (from chapters)"], ["Credits start", "1:23:20"]]);
});
