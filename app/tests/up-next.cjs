const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const {
  rankUpNext,
  findNextEpisode,
  buildUpNext,
  normalizeUpNextPosterUrl,
  sanitizeUpNextPosterBytes,
  fetchUpNextPosterBase64,
  MAX_POSTER_IPC_BYTES,
} = require(path.join(dist, "main/up-next.js"));
const { parseTime, formatTime, describe, summaryRows } = require(path.resolve(__dirname, "../src/renderer/skip-markers-ui.js"));

const NOW = Date.parse("2026-12-11T12:00:00Z");
const daysAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();
const movie = (name, extra = {}) => ({ path: `${name}.mkv`, isVideo: true, modTime: daysAgo(400), title: name, ...extra });
const episode = (show, season, ep, extra = {}) => ({
  path: `${show}/S${season}E${ep}.mkv`,
  isVideo: true,
  modTime: daysAgo(400),
  title: `${show} S${season}E${ep}`,
  episode: {
    show,
    showKey: extra.showKey || show.toLowerCase(),
    showYear: extra.showYear || "",
    season,
    episode: ep,
    ...(extra.episodeTitle ? { episodeTitle: extra.episodeTitle } : {}),
    source: "auto",
  },
  ...extra.movie,
});

test("suggestions leave out the current, watched, archived, missing and episode titles", () => {
  const current = movie("Current", { genres: ["Drama"] });
  const ranked = rankUpNext(current, [
    current,
    movie("Watched", { genres: ["Drama"], progress: { watched: true, positionSec: 0 } }),
    movie("Archived", { archived: true }),
    movie("Missing", { missingOnDrive: true }),
    movie("Folder.txt", { isVideo: false }),
    episode("Show", 1, 1),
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
  ], { folders, now: NOW, limit: 8 });
  assert.deepEqual(ranked.map((entry) => entry.title), ["Sequel", "Director", "Resume", "Recent", "Genre", "Old"]);
  assert.deepEqual(ranked.map((entry) => entry.reason), ["In Heist films", "Same director", "Continue watching", "Recently added", "crime", "Unwatched"]);
});

test("finished-but-unmarked progress does not count as Continue Watching, and ties prefer newer files", () => {
  const current = movie("Current");
  const ranked = rankUpNext(current, [
    movie("Older", { modTime: daysAgo(100) }),
    movie("AtCredits", { modTime: daysAgo(200), progress: { watched: false, positionSec: 5900, durationSec: 6000 } }),
    movie("Newer", { modTime: daysAgo(50) }),
  ], { now: NOW, limit: 2 });
  assert.deepEqual(ranked.map((entry) => entry.title), ["Newer", "Older"]);
});

test("next episode goes first ahead of movie suggestions and skips watched or special episodes", () => {
  const e1 = episode("Lost", 1, 1, { episodeTitle: "Pilot" });
  const e2 = episode("Lost", 1, 2, { episodeTitle: "Pilot Part 2", movie: { progress: { watched: true, positionSec: 0 } } });
  const e3 = episode("Lost", 1, 3, { episodeTitle: "Tabula Rasa" });
  const sp = episode("Lost", 0, 1, { episodeTitle: "Special" });
  const other = movie("Other", { modTime: daysAgo(2), year: "2025" });
  const movies = [sp, e3, e1, e2, other];

  assert.equal(findNextEpisode(e1, movies)?.path, e3.path);
  const cards = buildUpNext(e1, movies, { now: NOW, limit: 3 });
  assert.deepEqual(cards.map((card) => [card.kind, card.movie.path, card.title, card.subtitle]), [
    ["episode", e3.path, "S01E03 · Tabula Rasa", "Next episode"],
    ["movie", "Other.mkv", "Other", "2025 · Recently added"],
  ]);

  // Yearless episode joins the single yeared show of the same name.
  const dw1 = episode("Doctor Who", 1, 1, { showKey: "doctor who|2005", showYear: "2005" });
  const dw2 = episode("Doctor Who", 1, 2, { showKey: "doctor who", showYear: "" });
  assert.equal(findNextEpisode(dw1, [dw1, dw2])?.path, dw2.path);
});

test("poster URL normalization and byte sanitization enforce HTTPS and strict size bounds", async () => {
  assert.equal(
    normalizeUpNextPosterUrl("https://image.tmdb.org/t/p/w342/abc.jpg"),
    "https://image.tmdb.org/t/p/w185/abc.jpg",
  );
  assert.equal(normalizeUpNextPosterUrl("http://image.tmdb.org/t/p/w342/abc.jpg"), null);
  assert.equal(normalizeUpNextPosterUrl("file:///etc/passwd"), null);
  assert.equal(normalizeUpNextPosterUrl("javascript:alert(1)"), null);

  const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 0x11)]);
  const b64 = sanitizeUpNextPosterBytes(validJpeg, null);
  assert.equal(b64, validJpeg.toString("base64"));

  // Non-image bytes and oversized buffers are rejected.
  assert.equal(sanitizeUpNextPosterBytes(Buffer.from("<html>not an image</html>"), null), null);
  const tooBig = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(MAX_POSTER_IPC_BYTES + 100, 0x22)]);
  assert.equal(sanitizeUpNextPosterBytes(tooBig, null), null);

  // With nativeImage available, large posters are resized and re-encoded to bounded JPEG.
  const resizedBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(512, 0x33)]);
  let resizedTo = null;
  const fakeNativeImage = {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 500, height: 750 }),
      resize: (opts) => {
        resizedTo = opts;
        return { toJPEG: () => resizedBytes };
      },
      toJPEG: () => resizedBytes,
    }),
  };
  const fetched = await fetchUpNextPosterBase64("https://image.tmdb.org/t/p/w500/poster.jpg", {
    fetcher: async (url) => {
      assert.equal(url, "https://image.tmdb.org/t/p/w185/poster.jpg");
      return { ok: true, data: tooBig };
    },
    nativeImage: fakeNativeImage,
  });
  assert.equal(resizedTo.width, 160);
  assert.equal(fetched, resizedBytes.toString("base64"));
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
