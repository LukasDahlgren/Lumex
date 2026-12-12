const assert = require("node:assert/strict");
const { test } = require("node:test");
const shelves = require("../src/renderer/home-shelves.js");

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 11, 20, 0, 0).getTime();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

let counter = 0;
function movie(fields = {}) {
  counter += 1;
  const path = fields.path || `Movies/Movie ${counter}.mkv`;
  return {
    path,
    name: path.split("/").pop(),
    isVideo: true,
    archived: false,
    favorite: false,
    modTime: iso(400 * DAY),
    meta: { resolution: "1080p", hdr: "SDR", duration: 120 * 60 },
    progress: null,
    _parsed: { title: path.replace(/^.*\/|\.mkv$/g, ""), year: "2020" },
    ...fields,
  };
}
const watched = (daysAgo) => ({ watched: true, positionSec: 0, playCount: 1, lastPlayedAt: iso(daysAgo * DAY) });
const ids = (list) => list.map((s) => s.id);
const only = (id, extra = {}) => ({ settings: { order: [id], hidden: shelves.SHELF_IDS.filter((x) => x !== id) }, now: NOW, ...extra });

test("isShelfMovie keeps playable movies and leaves out archived, missing, non-video and episode items", () => {
  assert.equal(shelves.isShelfMovie(movie()), true);
  assert.equal(shelves.isShelfMovie(movie({ kind: "movie" })), true);
  assert.equal(shelves.isShelfMovie(movie({ kind: "episode" })), false);
  assert.equal(shelves.isShelfMovie(movie({ archived: true })), false);
  assert.equal(shelves.isShelfMovie(movie({ missingOnDisk: true })), false);
  assert.equal(shelves.isShelfMovie(movie({ isVideo: false })), false);
  assert.equal(shelves.isShelfMovie(null), false);
});

test("runtime prefers the probed file, then TMDB minutes, then the player's duration", () => {
  assert.equal(shelves.runtimeMinutes(movie({ meta: { duration: 5400 }, facets: { runtimeMin: 200 } })), 90);
  assert.equal(shelves.runtimeMinutes(movie({ meta: null, facets: { runtimeMin: 95 } })), 95);
  assert.equal(shelves.runtimeMinutes(movie({ meta: null, progress: { positionSec: 0, durationSec: 4800 } })), 80);
  assert.equal(shelves.runtimeMinutes(movie({ meta: null })), 0);
});

test("short enough for tonight: unstarted movies between 40 and 100 minutes, needs three", () => {
  const short = [85, 95, 100].map((min) => movie({ meta: { duration: min * 60 } }));
  const items = [
    ...short,
    movie({ meta: { duration: 101 * 60 } }),
    movie({ meta: { duration: 12 * 60 } }), // an extra or a short, not a movie night
    movie({ meta: { duration: 90 * 60 }, progress: { positionSec: 600, durationSec: 5400 } }), // in progress
    movie({ meta: { duration: 90 * 60 }, progress: watched(10) }),
  ];
  const [shelf] = shelves.buildHomeShelves(items, only("tonight"));
  assert.equal(shelf.id, "tonight");
  assert.deepEqual(new Set(shelf.items.map((m) => m.path)), new Set(short.map((m) => m.path)));
  assert.deepEqual(shelves.buildHomeShelves(items.slice(1), only("tonight")), [], "two items is below the threshold");
});

test("Spotlight's 4K HDR theme ranks Dolby Vision first, then HDR10+, and skips SDR 4K and HDR 1080p", () => {
  const hdr10 = movie({ meta: { resolution: "4K", hdr: "HDR10", duration: 7000 } });
  const dv = movie({ meta: { resolution: "4K", hdr: "DV + HDR10", duration: 7000 } });
  const plus = movie({ meta: { resolution: "4K", hdr: "HDR10+", duration: 7000 } });
  // No year, so 4K HDR is the only theme that fills.
  const noYear = (m) => ({ ...m, _parsed: { title: m._parsed.title, year: null } });
  const items = [hdr10, dv, plus,
    movie({ meta: { resolution: "4K", hdr: "SDR" } }),
    movie({ meta: { resolution: "1080p", hdr: "HDR10" } }),
    movie({ meta: { resolution: "4K", hdr: "Dolby Vision" }, progress: watched(3) })].map(noYear);
  const [shelf] = shelves.buildHomeShelves(items, only("spotlight"));
  assert.equal(shelf.spotlight, "premium");
  assert.deepEqual(shelf.items.map((m) => m.path), [dv.path, plus.path, hdr10.path]);
});

test("Spotlight moves to the next theme every hour and stays put within the hour", () => {
  const items = [
    ...Array.from({ length: 3 }, () => movie({ facets: { directors: ["Agnès Varda"], genres: [] }, _parsed: { title: "x", year: null } })),
    ...Array.from({ length: 3 }, () => movie({ facets: { directors: [], genres: ["Western"] }, _parsed: { title: "y", year: null } })),
    ...Array.from({ length: 3 }, () => movie({ _parsed: { title: "z", year: "1994" } })),
    ...Array.from({ length: 3 }, () => movie({ meta: { resolution: "1080p", hdr: "SDR", duration: 170 * 60 }, _parsed: { title: "e", year: null } })),
    ...Array.from({ length: 3 }, () => movie({ meta: { resolution: "4K", hdr: "HDR10", duration: 100 * 60 }, _parsed: { title: "p", year: null } })),
  ];
  const HOUR = 60 * 60 * 1000;
  const themeAt = (now) => shelves.buildHomeShelves(items, only("spotlight", { now }))[0].spotlight;
  const themes = Array.from({ length: 5 }, (_, i) => themeAt(NOW + i * HOUR));
  assert.deepEqual([...new Set(themes.map((t) => t.split(":")[0]))].sort(), ["decade", "director", "epic", "genre", "premium"]);
  assert.equal(themeAt(NOW + 59 * 60 * 1000), themes[0], "same theme for the rest of the hour");
  assert.equal(themeAt(NOW + 5 * HOUR), themes[0], "and the cycle repeats");
  const titles = Array.from({ length: 5 }, (_, i) => shelves.buildHomeShelves(items, only("spotlight", { now: NOW + i * HOUR }))[0].title);
  for (const t of ["Directed by Agnès Varda", "Western picks", "From the 1990s"]) assert.ok(titles.includes(t), `${t} in ${titles}`);
});

test("saved settings for the old 4K HDR shelf carry over to Spotlight", () => {
  const normalized = shelves.normalizeShelfSettings({ order: ["premium", "recent"], hidden: ["premium"] });
  assert.deepEqual(normalized.order.slice(0, 2), ["spotlight", "recent"]);
  assert.deepEqual(normalized.hidden, ["spotlight"]);
});

test("recently added is newest first within 45 days and leaves out watched movies", () => {
  const a = movie({ modTime: iso(1 * DAY) });
  const b = movie({ modTime: iso(10 * DAY) });
  const c = movie({ modTime: iso(44 * DAY) });
  const items = [c, a, b, movie({ modTime: iso(60 * DAY) }), movie({ modTime: iso(2 * DAY), progress: watched(1) })];
  const [shelf] = shelves.buildHomeShelves(items, only("recent"));
  assert.deepEqual(shelf.items.map((m) => m.path), [a.path, b.path, c.path]);
});

test("highly rated uses saved ratings only, best first, and skips started movies", () => {
  const items = [
    movie({ facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 7.4 } }),
    movie({ facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 8.9 } }),
    movie({ facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 7.0 } }),
    movie({ facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 6.9 } }),
    movie({ facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 9.5 }, progress: { positionSec: 100, durationSec: 7000 } }),
    movie(),
  ];
  const [shelf] = shelves.buildHomeShelves(items, only("rated"));
  assert.deepEqual(shelf.items.map((m) => m.facets.imdbRating), [8.9, 7.4, 7.0]);
});

test("watch again: replayed or well-rated movies not played in six months, longest ago first", () => {
  const replayed = movie({ progress: { ...watched(400), playCount: 3 } });
  const rated = movie({ progress: watched(900), facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 8.1 } });
  const both = movie({ progress: { ...watched(200), playCount: 2 }, facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 7.6 } });
  const items = [replayed, rated, both,
    movie({ progress: { ...watched(20), playCount: 4 } }), // seen recently
    movie({ progress: watched(400) }), // once, unrated
    movie({ progress: watched(400), facets: { genres: [], directors: [], runtimeMin: 0, imdbRating: 7.4 } }),
    movie({ favorite: true, progress: { positionSec: 0, playCount: 2, watched: false } })];
  const [shelf] = shelves.buildHomeShelves(items, only("rewatch"));
  assert.equal(shelf.title, "Watch again");
  assert.deepEqual(shelf.items.map((m) => m.path), [rated.path, replayed.path, both.path]);
});

test("favorites passed as exclusions keep a favorite out of every generated shelf", () => {
  const favs = Array.from({ length: 4 }, () => movie({ favorite: true, progress: { ...watched(400), playCount: 2 } }));
  const others = Array.from({ length: 3 }, () => movie({ progress: { ...watched(400), playCount: 2 } }));
  const items = [...favs, ...others];
  const all = shelves.buildHomeShelves(items, only("rewatch"));
  assert.equal(all[0].items.length, 7);
  assert.deepEqual(shelves.buildHomeShelves(items, only("rewatch", { exclude: favs })), [], "mostly repeats Favorites, so it is dropped");
  const more = [...items, movie({ progress: { ...watched(500), playCount: 2 } })];
  const [shelf] = shelves.buildHomeShelves(more, only("rewatch", { exclude: favs }));
  assert.ok(shelf.items.every((m) => !m.favorite));
});

test("forgotten: added over a year ago and never started, oldest first", () => {
  const a = movie({ modTime: iso(800 * DAY) });
  const b = movie({ modTime: iso(500 * DAY) });
  const c = movie({ modTime: iso(366 * DAY) });
  const items = [b, c, a,
    movie({ modTime: iso(300 * DAY) }),
    movie({ modTime: iso(900 * DAY), progress: { positionSec: 0, playCount: 1, lastPlayedAt: iso(500 * DAY), watched: false } })];
  const [shelf] = shelves.buildHomeShelves(items, only("forgotten"));
  assert.deepEqual(shelf.items.map((m) => m.path), [a.path, b.path, c.path]);
});

test("because you watched: same director beats shared genres, single weak genre matches are ignored", () => {
  const facets = (genres, directors = []) => ({ genres, directors, runtimeMin: 0 });
  const seed = movie({ path: "Movies/Heat.mkv", facets: facets(["Crime", "Thriller", "Drama"], ["Michael Mann"]), progress: watched(2) });
  const sameDirector = movie({ facets: facets(["Action"], ["Michael Mann"]) });
  const threeGenres = movie({ facets: facets(["Crime", "Thriller", "Drama"]) });
  const twoGenres = movie({ facets: facets(["Crime", "Thriller"]) });
  const oneGenre = movie({ facets: facets(["Drama", "Romance"]) });
  const items = [seed, oneGenre, twoGenres, threeGenres, sameDirector];
  const [shelf] = shelves.buildHomeShelves(items, only("because"));
  assert.equal(shelf.title, "Because you watched Heat");
  assert.equal(shelf.seedPath, seed.path);
  assert.deepEqual(shelf.items.map((m) => m.path), [sameDirector.path, threeGenres.path, twoGenres.path]);
});

test("because you watched falls through to an earlier finished movie when the latest has no relatives", () => {
  const facets = (genres) => ({ genres, directors: [], runtimeMin: 0 });
  const latest = movie({ path: "Movies/Lonely.mkv", facets: facets(["Documentary"]), progress: watched(1) });
  const earlier = movie({ path: "Movies/Alien.mkv", facets: facets(["Horror", "Sci-Fi"]), progress: watched(5) });
  const items = [latest, earlier, ...[1, 2, 3].map(() => movie({ facets: facets(["Horror", "Sci-Fi"]) }))];
  const [shelf] = shelves.buildHomeShelves(items, only("because"));
  assert.equal(shelf.title, "Because you watched Alien");
});

test("a title appears in at most one shelf, and excluded paths (Continue Watching) never appear", () => {
  const items = Array.from({ length: 20 }, (_, i) => movie({
    modTime: iso((i + 1) * DAY),
    meta: { resolution: "4K", hdr: "Dolby Vision", duration: 90 * 60 },
  }));
  const exclude = [items[0].path];
  // Identical items make every shelf rank alike, so allow overlap to get many shelves to compare.
  const result = shelves.buildHomeShelves(items, { now: NOW, exclude, maxItems: 6, maxOverlap: 1 });
  const seen = new Map();
  for (const shelf of result) {
    for (const m of shelf.items) {
      assert.ok(!seen.has(m.path), `${m.path} is in both ${seen.get(m.path)} and ${shelf.id}`);
      assert.notEqual(m.path, items[0].path);
      seen.set(m.path, shelf.id);
    }
  }
  assert.ok(result.length >= 3, `expected several shelves, got ${ids(result)}`);
});

test("a shelf that mostly repeats the shelves above it is dropped, not thinned", () => {
  // Four movies that are short and the newest: Tonight takes them, so New in your library would
  // only have the three long leftovers it doesn't share. Its top items mostly repeat, so it goes.
  const shared = Array.from({ length: 4 }, () => movie({ modTime: iso(1 * DAY), meta: { resolution: "1080p", hdr: "SDR", duration: 90 * 60 } }));
  const extra = Array.from({ length: 3 }, () => movie({ modTime: iso(5 * DAY), meta: { resolution: "1080p", hdr: "SDR", duration: 150 * 60 } }));
  const settings = { order: ["tonight", "recent"], hidden: shelves.SHELF_IDS.filter((x) => !["tonight", "recent"].includes(x)) };
  const result = shelves.buildHomeShelves([...shared, ...extra], { now: NOW, settings, maxItems: 7 });
  assert.deepEqual(ids(result), ["tonight"]);
  // With a lower overlap tolerance turned off, the leftovers form their own shelf.
  const lenient = shelves.buildHomeShelves([...shared, ...extra], { now: NOW, settings, maxItems: 7, maxOverlap: 1 });
  assert.deepEqual(ids(lenient), ["tonight", "recent"]);
  assert.equal(lenient[1].items.length, 3);
});

test("settings order and hide shelves, and unknown or missing ids are normalized", () => {
  const items = Array.from({ length: 10 }, (_, i) => movie({ modTime: iso((i + 1) * DAY), meta: { resolution: "4K", hdr: "HDR10", duration: 90 * 60 } }));
  const result = shelves.buildHomeShelves(items, { now: NOW, maxItems: 3, settings: { order: ["recent", "spotlight"], hidden: ["tonight", "random"] } });
  assert.deepEqual(ids(result).slice(0, 2), ["recent", "spotlight"]);
  assert.ok(!ids(result).includes("tonight"));
  const normalized = shelves.normalizeShelfSettings({ order: ["random", "bogus", "random", "recent"], hidden: ["bogus", "rated", "rated"] });
  assert.deepEqual(normalized.order.slice(0, 2), ["random", "recent"]);
  assert.deepEqual([...normalized.order].sort(), [...shelves.SHELF_IDS].sort());
  assert.deepEqual(normalized.hidden, ["rated"]);
  assert.deepEqual(shelves.normalizeShelfSettings(null).order, shelves.SHELF_IDS);
  assert.deepEqual(shelves.buildHomeShelves(items, { now: NOW, settings: { hidden: shelves.SHELF_IDS } }), []);
});

test("random picks are stable for a day, change the next day, and survive library additions", () => {
  const items = Array.from({ length: 40 }, () => movie());
  const pick = (list, now) => shelves.buildHomeShelves(list, only("random", { now }))[0].items.map((m) => m.path);
  const morning = pick(items, NOW - 10 * 60 * 60 * 1000);
  const evening = pick(items, NOW + 3 * 60 * 60 * 1000);
  assert.equal(morning.length, shelves.DEFAULTS.randomItems);
  assert.deepEqual(morning, evening, "same local day, same picks");
  assert.notDeepEqual(pick(items, NOW + DAY), morning, "the next day brings new picks");
  // Adding a movie only shows up if it outranks today's picks; it never reshuffles the rest.
  const added = movie();
  const withAdded = pick([...items, added], NOW);
  assert.deepEqual(withAdded.filter((p) => p !== added.path), morning.slice(0, withAdded.filter((p) => p !== added.path).length));
  assert.equal(shelves.localDayKey(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("rankSuggestions is reusable on its own: similar first, then best-quality fill, never the seed or started titles", () => {
  const facets = (genres, directors = []) => ({ genres, directors, runtimeMin: 0 });
  const seed = movie({ facets: facets(["Sci-Fi", "Adventure"], ["Denis Villeneuve"]) });
  const similar = movie({ facets: facets(["Sci-Fi", "Adventure"]) });
  const dv = movie({ meta: { resolution: "4K", hdr: "Dolby Vision", duration: 7000 } });
  const plain = movie();
  const started = movie({ facets: facets(["Sci-Fi"], ["Denis Villeneuve"]), progress: { positionSec: 300, durationSec: 7000 } });
  const episode = movie({ kind: "episode", facets: facets(["Sci-Fi", "Adventure"]) });
  const result = shelves.rankSuggestions([seed, plain, dv, similar, started, episode], seed, { limit: 3 });
  assert.deepEqual(result.map((m) => m.path), [similar.path, dv.path, plain.path]);
  assert.deepEqual(shelves.rankSuggestions([seed, plain, similar], seed, { fill: false }).map((m) => m.path), [similar.path]);
});

test("memo recomputes only when the library, day, settings, or exclusions change, and returns current objects", () => {
  const memo = shelves.createShelfMemo();
  const items = Array.from({ length: 10 }, (_, i) => movie({ modTime: iso((i + 1) * DAY), meta: { resolution: "4K", hdr: "HDR10", duration: 90 * 60 } }));
  const first = memo(items, { now: NOW });
  memo(items.slice(), { now: NOW + 60 * 1000 });
  assert.equal(memo.stats().computeCount, 1, "a new array with the same items and same day reuses the result");

  // A reload hands over equal but new objects; the cached shelves resolve to them.
  const reloaded = items.map((m) => ({ ...m }));
  const again = memo(reloaded, { now: NOW });
  assert.equal(memo.stats().computeCount, 1);
  assert.equal(again[0].items[0], reloaded.find((m) => m.path === first[0].items[0].path));

  // A position tick on a movie that is already in progress changes nothing a shelf reads.
  reloaded[2].progress = { positionSec: 600, durationSec: 5400, playCount: 1, lastPlayedAt: iso(60 * 1000), watched: false };
  memo(reloaded, { now: NOW });
  assert.equal(memo.stats().computeCount, 2, "starting a movie is a real change");
  reloaded[2].progress = { ...reloaded[2].progress, positionSec: 640, lastPlayedAt: iso(0) };
  memo(reloaded, { now: NOW });
  assert.equal(memo.stats().computeCount, 2, "progress saves during playback reuse the result");

  // Watch state is mutated in place in the app, so the fingerprint must notice it.
  reloaded[0].progress = watched(0);
  memo(reloaded, { now: NOW });
  assert.equal(memo.stats().computeCount, 3);
  memo(reloaded, { now: NOW + DAY });
  assert.equal(memo.stats().computeCount, 4);
  memo(reloaded, { now: NOW + DAY, settings: { hidden: ["random"] } });
  assert.equal(memo.stats().computeCount, 5);
  memo(reloaded, { now: NOW + DAY, settings: { hidden: ["random"] }, exclude: [reloaded[1].path] });
  assert.equal(memo.stats().computeCount, 6);
});

test("thousands of items build quickly and the memo makes repeat renders cheap", () => {
  const genres = ["Action", "Drama", "Comedy", "Horror", "Sci-Fi", "Crime", "Thriller", "Romance"];
  const items = Array.from({ length: 6000 }, (_, i) => movie({
    modTime: iso((i % 900) * DAY),
    meta: { resolution: i % 4 ? "1080p" : "4K", hdr: i % 3 ? "SDR" : "HDR10", duration: (70 + (i % 90)) * 60 },
    progress: i % 7 === 0 ? watched(i % 400) : null,
    favorite: i % 11 === 0,
    facets: { genres: [genres[i % 8], genres[(i * 3) % 8]], directors: [`Director ${i % 300}`], runtimeMin: 0, imdbRating: 5 + (i % 50) / 10 },
  }));
  const memo = shelves.createShelfMemo();
  let t = process.hrtime.bigint();
  const result = memo(items, { now: NOW });
  const coldMs = Number(process.hrtime.bigint() - t) / 1e6;
  t = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) memo(items, { now: NOW });
  const warmMs = Number(process.hrtime.bigint() - t) / 1e6 / 20;
  assert.equal(shelves.SHELF_IDS.length, result.length, `all shelves fill on a big library: ${ids(result)}`);
  assert.equal(memo.stats().computeCount, 1);
  assert.ok(coldMs < 500, `cold build took ${coldMs.toFixed(1)} ms`);
  assert.ok(warmMs < coldMs, `memo hit (${warmMs.toFixed(2)} ms) should beat a rebuild (${coldMs.toFixed(1)} ms)`);
});
