const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const {
  detectEpisode, resolveEpisode, sanitizeMediaClassification, parseSeasonFolder, splitShowYear, makeShowKey, formatEpisodeCode,
} = require(path.join(dist, "shared/episodes"));

const pick = (info) => info && {
  show: info.show, season: info.season, episode: info.episode,
  ...(info.episodeEnd ? { episodeEnd: info.episodeEnd } : {}),
  ...(info.episodeTitle ? { episodeTitle: info.episodeTitle } : {}),
  ...(info.airDate ? { airDate: info.airDate } : {}),
};

test("SxxEyy markers in release names", () => {
  assert.deepEqual(pick(detectEpisode("Breaking.Bad.S01E02.Cats.in.the.Bag.1080p.BluRay.x264-GROUP.mkv")),
    { show: "Breaking Bad", season: 1, episode: 2, episodeTitle: "Cats in the Bag" });
  assert.deepEqual(pick(detectEpisode("the.office.us.s1e2.720p.mkv")), { show: "the office us", season: 1, episode: 2 });
  assert.deepEqual(pick(detectEpisode("Show Name - S03 E07 - Title.mp4")), { show: "Show Name", season: 3, episode: 7, episodeTitle: "Title" });
  assert.deepEqual(pick(detectEpisode("Show.Name.S03.E07.mkv")), { show: "Show Name", season: 3, episode: 7 });
  assert.deepEqual(pick(detectEpisode("[HorribleSubs] Some Anime - S01E05 [1080p].mkv")), { show: "Some Anime", season: 1, episode: 5 });
});

test("multi-episode files", () => {
  assert.deepEqual(pick(detectEpisode("Lost.S01E01-E02.Pilot.mkv")), { show: "Lost", season: 1, episode: 1, episodeEnd: 2, episodeTitle: "Pilot" });
  assert.deepEqual(pick(detectEpisode("Lost.S01E01E02.mkv")), { show: "Lost", season: 1, episode: 1, episodeEnd: 2 });
  assert.deepEqual(pick(detectEpisode("Lost.S01E01-02.720p.mkv")), { show: "Lost", season: 1, episode: 1, episodeEnd: 2 });
  assert.deepEqual(pick(detectEpisode("Show.S02E05-E06-E07.mkv")), { show: "Show", season: 2, episode: 5, episodeEnd: 7 });
  // A range that runs backwards is not a range.
  assert.equal(detectEpisode("Show.S02E05-E03.mkv").episodeEnd, undefined);
  // A resolution after a dash is not an episode range.
  assert.equal(detectEpisode("Show.S01E01-1080p.mkv").episodeEnd, undefined);
});

test("NxNN markers need a title or folder context", () => {
  assert.deepEqual(pick(detectEpisode("Friends 1x02 The One with the Sonogram.avi")),
    { show: "Friends", season: 1, episode: 2, episodeTitle: "The One with the Sonogram" });
  assert.deepEqual(pick(detectEpisode("Friends.10x17-18.mkv")), { show: "Friends", season: 10, episode: 17, episodeEnd: 18 });
  assert.deepEqual(pick(detectEpisode("TV/Friends/1x03.mkv")), { show: "Friends", season: 1, episode: 3 });
  assert.equal(detectEpisode("1x03.mkv"), null);
});

test("wordy Season/Episode names", () => {
  assert.deepEqual(pick(detectEpisode("Show Name Season 1 Episode 2.mkv")), { show: "Show Name", season: 1, episode: 2 });
  assert.deepEqual(pick(detectEpisode("Show Name - Season 02 Ep 10 - Finale.mkv")), { show: "Show Name", season: 2, episode: 10, episodeTitle: "Finale" });
});

test("folder layouts on both separators", () => {
  const expected = { show: "Show Name", season: 1, episode: 2 };
  assert.deepEqual(pick(detectEpisode("Show Name/Season 1/Episode 2.mkv")), expected);
  assert.deepEqual(pick(detectEpisode("Show Name\\Season 1\\Episode 2.mkv")), expected);
  assert.deepEqual(pick(detectEpisode("C:\\Users\\me\\Videos\\Show Name\\Season 01\\Episode 02.mkv")), expected);
  assert.deepEqual(pick(detectEpisode("/Volumes/Media/TV/Show Name/Season 01/Episode 02.mkv")), expected);
  assert.deepEqual(pick(detectEpisode("Show Name/Season 01/02 - The Second One.mkv")),
    { ...expected, episodeTitle: "The Second One" });
  assert.deepEqual(pick(detectEpisode("Show Name/S01/E02.mkv")), expected);
  // A season folder with a dotted release folder for the show.
  assert.deepEqual(pick(detectEpisode("Show.Name.2019/Season 1/03.mkv")), { show: "Show Name", season: 1, episode: 3 });
  // A file name with its own marker uses the folder only when the name has no show title.
  assert.deepEqual(pick(detectEpisode("Show Name/Season 2/S02E04.mkv")), { show: "Show Name", season: 2, episode: 4 });
  assert.deepEqual(pick(detectEpisode("TV Shows/Show Name/Season 2/S02E04.mkv")), { show: "Show Name", season: 2, episode: 4 });
  // Generic library folders never become show names.
  assert.equal(detectEpisode("TV/Season 1/S01E02.mkv"), null);
  assert.equal(detectEpisode("Season 1/03.mkv"), null);
});

test("specials are season 0", () => {
  assert.deepEqual(pick(detectEpisode("Doctor.Who.2005.S00E01.The.Christmas.Invasion.mkv")),
    { show: "Doctor Who", season: 0, episode: 1, episodeTitle: "The Christmas Invasion" });
  assert.deepEqual(pick(detectEpisode("Doctor Who/Specials/Episode 3.mkv")), { show: "Doctor Who", season: 0, episode: 3 });
  assert.equal(parseSeasonFolder("Specials"), 0);
  assert.equal(parseSeasonFolder("Season 0"), 0);
  assert.equal(parseSeasonFolder("Season 12"), 12);
  assert.equal(parseSeasonFolder("S03"), 3);
  assert.equal(parseSeasonFolder("Season of the Witch"), null);
  assert.equal(parseSeasonFolder("Seasons"), null);
});

test("show year and grouping key", () => {
  const a = detectEpisode("Doctor.Who.2005.S01E01.mkv");
  const b = detectEpisode("Doctor Who (2005)/Season 1/Doctor Who - 1x02 - The End of the World.mkv");
  assert.equal(a.show, "Doctor Who");
  assert.equal(a.showYear, "2005");
  assert.equal(a.showKey, b.showKey);
  assert.notEqual(a.showKey, detectEpisode("Doctor.Who.1963.S01E01.mkv").showKey);
  assert.equal(makeShowKey("The Office"), makeShowKey("office"));
  assert.equal(makeShowKey("Law & Order"), makeShowKey("Law and Order"));
  assert.deepEqual(splitShowYear("Doctor Who (2005)"), { name: "Doctor Who", year: "2005" });
  assert.deepEqual(splitShowYear("1923"), { name: "1923", year: "" });
});

test("date-based episodes", () => {
  assert.deepEqual(pick(detectEpisode("The.Daily.Show.2024.03.15.Guest.Name.720p.WEB.mkv")),
    { show: "The Daily Show", season: 2024, episode: 315, episodeTitle: "Guest Name", airDate: "2024-03-15" });
  assert.deepEqual(pick(detectEpisode("Late Show/Late Show 2023-11-02.mkv")),
    { show: "Late Show", season: 2023, episode: 1102, airDate: "2023-11-02" });
  // Impossible dates are not episodes.
  assert.equal(detectEpisode("Show.2024.02.30.mkv"), null);
  assert.equal(detectEpisode("Show.2024.13.01.mkv"), null);
  assert.equal(formatEpisodeCode({ season: 2024, episode: 315, airDate: "2024-03-15" }), "2024-03-15");
});

test("ordinary movies are never episodes", () => {
  const movies = [
    "2001.A.Space.Odyssey.1968.2160p.UHD.BluRay.x265.mkv",
    "Blade.Runner.2049.2017.1080p.BluRay.x264.DTS-HD.MA.7.1.mkv",
    "Ocean's 11 (2001).mkv",
    "Ocean's.Eleven.2001.1080p.mkv",
    "Apollo 13 (1995).mp4",
    "1917.2019.2160p.WEB-DL.DDP5.1.Atmos.HEVC.mkv",
    "Se7en.1995.REMASTERED.1080p.BluRay.mkv",
    "Star Wars Episode IV - A New Hope (1977).mkv",
    "Star.Wars.Episode.5.The.Empire.Strikes.Back.1980.mkv",
    "John Wick Chapter 3 - Parabellum (2019).mkv",
    "10x10 (2018).mkv",
    "Season of the Witch (2011).mkv",
    "Movie.Name.2010.1920x1080.mkv",
    "Movie.Name.2010.AAC2.0x264.mkv",
    "Mission.Impossible.2.2000.mkv",
    "21.Jump.Street.2012.mkv",
    "The.Hateful.Eight.2015.70mm.mkv",
    "Fantastic.4.2015.mkv",
    "Movies/Oceans 12 (2004)/Oceans 12 (2004).mkv",
    "Movies/1917 (2019)/1917.2019.mkv",
    "Collection/Part 2 (2011).mkv",
    "Godzilla x Kong The New Empire 2024.mkv",
    "Alien.Romulus.2024.1080p.mkv",
    "Movie.2024.03.mkv",
    "Movie.Sample.S01E01.mkv",
    "@local/3f9a1c2b7d4e5f60/Inception.2010.mkv",
  ];
  for (const name of movies) assert.equal(detectEpisode(name), null, name);
});

test("manual classification wins over detection", () => {
  const file = "Breaking.Bad.S01E02.mkv";
  assert.equal(resolveEpisode(file, { kind: "movie" }), null);
  const manual = resolveEpisode("Some Movie (2010).mkv", { kind: "episode", show: "My Show", season: 2, episode: 5, episodeTitle: "Five" });
  assert.deepEqual(pick(manual), { show: "My Show", season: 2, episode: 5, episodeTitle: "Five" });
  assert.equal(manual.source, "manual");
  const auto = resolveEpisode(file, null);
  assert.equal(auto.source, "auto");
  // An invalid override is ignored, so detection still applies.
  assert.equal(resolveEpisode(file, { kind: "episode", show: "", season: 1, episode: 1 }).source, "auto");
});

test("classification sanitizer drops invalid values", () => {
  assert.deepEqual(sanitizeMediaClassification({ kind: "movie", show: "x" }), { kind: "movie" });
  assert.equal(sanitizeMediaClassification({ kind: "episode", show: "S", season: -1, episode: 1 }), null);
  assert.equal(sanitizeMediaClassification({ kind: "episode", show: "S", season: 1.5, episode: 1 }), null);
  assert.equal(sanitizeMediaClassification({ kind: "episode", show: "  ", season: 1, episode: 1 }), null);
  assert.equal(sanitizeMediaClassification({ kind: "show" }), null);
  assert.equal(sanitizeMediaClassification(["movie"]), null);
  assert.equal(sanitizeMediaClassification(null), null);
  assert.deepEqual(sanitizeMediaClassification({ kind: "episode", show: " A\u0000B ", season: "2", episode: 3, episodeEnd: 2, showYear: "nope", extra: 1 }),
    { kind: "episode", show: "A B", season: 2, episode: 3 });
  assert.deepEqual(sanitizeMediaClassification({ kind: "episode", show: "A", season: 1, episode: 3, episodeEnd: 4, episodeTitle: "T", showYear: "2005" }),
    { kind: "episode", show: "A", season: 1, episode: 3, episodeEnd: 4, episodeTitle: "T", showYear: "2005" });
});
