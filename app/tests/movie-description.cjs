const assert = require("node:assert/strict");
const { test } = require("node:test");

process.env.TMDB_API_KEY = "fixture-key";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const config = require("../dist/main/config");
const cloud = require("../dist/main/cloud-sync");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-description-test-"));
let cacheFile = 0;
// Every test gets an empty on-disk cache so one test's lookup never answers another's.
config.getAddedShowsPath = () => path.join(root, "added-shows.json");
config.getEpisodeTitlesPath = () => path.join(root, "episode-titles.json");
config.getDescriptionCachePath = () => path.join(root, `description-${cacheFile}.json`);
test.beforeEach(() => { cacheFile++; });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { getMovieDescription, searchPosters } = require("../dist/main/media");
const { findOriginalLanguage, getMovieAudioLanguage } = require("../dist/main/media-descriptions");
const { ART_VERSION, sanitizeDescription } = require("../dist/main/description-cache");

const sith = {
  id: 1895,
  title: "Star Wars: Episode III - Revenge of the Sith",
  original_title: "Star Wars: Episode III - Revenge of the Sith",
  release_date: "2005-05-17",
};

function mockProviders(t, { movies = [], imdb = [], found = [], details = sith, images } = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.hostname === "v3.sg.media-imdb.com") return Response.json({ d: imdb });
    if (url.pathname === "/3/search/movie") return Response.json({ results: movies });
    if (url.pathname.startsWith("/3/find/")) return Response.json({ movie_results: found });
    if (url.pathname === `/3/movie/${details.id}`) {
      return Response.json({ backdrop_path: "/fixture.jpg", ...details, overview: details.title, images });
    }
    return new Response(null, { status: 404 });
  });
  return requests;
}

test("matches the shorter title to the correct numbered film", async (t) => {
  const makingOfTitle = `The Making of ${sith.title}`;
  const makingOf = { ...sith, id: 4, title: makingOfTitle, original_title: makingOfTitle };
  const requests = mockProviders(t, { movies: [makingOf, sith] });
  const movie = await getMovieDescription("Star Wars Revenge of the Sith", "2005");
  assert.equal(movie?.source, "TMDB");
  assert.equal(movie.originalTitle, sith.original_title);
  assert.equal(movie.backdropUrl, "https://image.tmdb.org/t/p/w1280/fixture.jpg");
  assert.equal(movie.cardBackdropUrl, "https://image.tmdb.org/t/p/w780/fixture.jpg",
    "the only backdrop serves both the card and the hero");
  assert.equal(movie.logoUrl, "");
  assert.deepEqual(requests, ["/3/search/movie", "/3/movie/1895"]);
});

test("preserves explicit episode numbers and release years", async (t) => {
  const requests = mockProviders(t, { movies: [sith] });
  assert.equal(await getMovieDescription("Star Wars Episode II Revenge of the Sith", "2005"), null);
  assert.equal(await getMovieDescription("Star Wars Revenge of the Sith", "2019"), null);
  assert.ok(requests.every((pathname) => !pathname.startsWith("/3/movie/")));
});

test("uses a verified IMDb ID when the providers list different titles", async (t) => {
  const movie = { id: 876, title: "An Alternate Title", original_title: "Le film d’Amélie", release_date: "2020-06-05" };
  const requests = mockProviders(t, {
    movies: [movie],
    found: [movie],
    details: movie,
    imdb: [{
      id: "tt1234567", l: "Amélie's Film & Friends", y: 2020, qid: "movie",
      i: { imageUrl: "https://example.com/poster.jpg" },
    }],
  });
  const description = await getMovieDescription("Amelies Film and Friends", "2020");
  assert.equal(description?.source, "TMDB");
  assert.equal(description.overview, movie.title);
  assert.equal(description.originalTitle, movie.original_title);
  assert.ok(requests.includes("/3/find/tt1234567"));
});

test("poster search labels TMDB artwork with the original title", async (t) => {
  mockProviders(t, { movies: [{
    id: 876, title: "The Original Story", original_title: "L’histoire originale",
    poster_path: "/fixture.jpg", release_date: "2020-06-05",
  }] });
  const [poster] = await searchPosters("The Original Story", "2020");
  assert.equal(poster.title, "L’histoire originale");
});

test("leaves ambiguous shortened titles unresolved", async (t) => {
  mockProviders(t, {
    movies: [
      { ...sith, id: 10, title: "Series Part I - The Return" },
      { ...sith, id: 11, title: "Series Part II - The Return" },
    ],
  });
  assert.equal(await getMovieDescription("Series The Return", ""), null);
});

test("matches a title with an omitted article", async (t) => {
  const movie = { id: 120, title: "The Lord of the Rings: The Fellowship of the Ring", release_date: "2001-12-18" };
  mockProviders(t, { movies: [movie], details: movie });
  const description = await getMovieDescription("The Lord of the Rings Fellowship of the Ring", "");
  assert.equal(description?.year, "2001");
});

test("uses the existing IMDb poster to distinguish films with the same title", async (t) => {
  const title = "Whiplash";
  const film = { id: 244786, title, release_date: "2014-10-10" };
  const earlier = { id: 145725, title, release_date: "2013-01-18" };
  const filmPoster = "https://m.media-amazon.com/images/M/MV5Bfeature@";
  const earlierPoster = "https://m.media-amazon.com/images/M/MV5Bearlier@";
  const requests = mockProviders(t, {
    movies: [earlier, film],
    found: [film],
    details: film,
    imdb: [
      { id: "tt2582802", l: title, y: 2014, qid: "movie", i: { imageUrl: `${filmPoster}._V1_.jpg` } },
      { id: "tt2654430", l: title, y: 2013, qid: "movie", i: { imageUrl: `${earlierPoster}._V1_.jpg` } },
    ],
  });
  assert.equal(await getMovieDescription(title, ""), null);
  const description = await getMovieDescription(title, "", `${filmPoster}._V1_UX360_.jpg`);
  assert.equal(description?.year, "2014");
  assert.ok(requests.includes("/3/find/tt2582802"));
});

test("recognizes a numbered display title from its selected TMDB poster", async (t) => {
  const movie = { id: 438631, title: "Dune", release_date: "2021-09-15", poster_path: "/dune.jpg" };
  const requests = mockProviders(t, { movies: [movie], details: movie });
  const description = await getMovieDescription("Dune Part One", "", "https://image.tmdb.org/t/p/w342/dune.jpg");
  assert.equal(description?.year, "2021");
  assert.deepEqual(requests, ["/3/search/movie", "/3/movie/438631"]);
});

const film = { id: 777, title: "Backdrop Film", release_date: "2010-01-01" };
const film2 = { id: 778, title: "Second Backdrop Film", release_date: "2011-01-01" };
const backdrop = (name, iso, vote_average, vote_count = 1, width = 1280, height = 720) =>
  ({ file_path: `/${name}.jpg`, iso_639_1: iso, vote_average, vote_count, width, height, aspect_ratio: width / height });
const logo = (name, iso, vote_average, vote_count = 1, ext = "png") =>
  ({ file_path: `/${name}.${ext}`, iso_639_1: iso, vote_average, vote_count, width: 500, height: 200 });
const card = (name) => `https://image.tmdb.org/t/p/w780/${name}.jpg`;
const hero = (name) => `https://image.tmdb.org/t/p/w1280/${name}.jpg`;

test("keeps the five best backdrops, textless art first", async (t) => {
  mockProviders(t, {
    movies: [film], details: film,
    images: { backdrops: [
      backdrop("text-high", "en", 9),
      backdrop("a", null, 5),
      backdrop("b", null, 7),
      backdrop("c", null, 6),
      backdrop("d", null, 4),
      backdrop("e", null, 3),
      backdrop("f", null, 2),
      backdrop("a", null, 5),
      { file_path: "/../bad", iso_639_1: null, vote_average: 10 },
    ] },
  });
  const description = await getMovieDescription("Backdrop Film", "2010");
  const names = description.backdropUrls.map((url) => url.split("/").pop());
  // "b" is the card image, so the hero starts with the next best textless backdrop.
  assert.equal(description.cardBackdropUrl, card("b"));
  assert.deepEqual(names, ["c.jpg", "a.jpg", "d.jpg", "e.jpg", "f.jpg"]);
  assert.equal(description.backdropUrl, description.backdropUrls[0]);
});

test("the card takes the most-voted textless backdrop over TMDB's main one, and the hero leaves it out", async (t) => {
  const mainFilm = { id: 780, title: "Main Art Film", release_date: "2014-01-01" };
  mockProviders(t, {
    movies: [mainFilm],
    details: { ...mainFilm, backdrop_path: "/main.jpg" },
    images: { backdrops: [
      backdrop("rare-perfect", null, 10, 1, 3840, 2160),
      backdrop("main", null, 5.4, 12, 1920, 1080),
      backdrop("scene", null, 5.2, 40, 1920, 1080),
    ] },
  });
  const description = await getMovieDescription("Main Art Film", "2014");
  assert.equal(description.cardBackdropUrl, card("scene"));
  assert.deepEqual(description.backdropUrls, [hero("rare-perfect"), hero("main")]);
});

test("the card ranks textless art by vote count, then the average, ignoring size", async (t) => {
  const rankedFilm = { id: 781, title: "Ranked Art Film", release_date: "2015-01-01" };
  mockProviders(t, {
    movies: [rankedFilm],
    details: { ...rankedFilm, backdrop_path: "/titled.jpg" },
    images: { backdrops: [
      backdrop("titled", "en", 9, 900, 3840, 2160),
      backdrop("one-vote-ten", null, 10, 1, 3840, 2160),
      backdrop("key-art", null, 5.6, 30, 3840, 2160),
      backdrop("small-low", null, 5, 90, 1280, 720),
      backdrop("small-high", null, 6, 90, 1280, 720),
    ] },
  });
  const description = await getMovieDescription("Ranked Art Film", "2015");
  assert.equal(description.cardBackdropUrl, card("small-high"));
  assert.ok(!description.backdropUrls.includes(hero("small-high")));
  assert.equal(description.backdropUrls.length, 4);
});

test("only titled backdrops: the card falls back to TMDB's main backdrop", async (t) => {
  const titledFilm = { id: 782, title: "Titled Art Film", release_date: "2016-01-01" };
  mockProviders(t, {
    movies: [titledFilm],
    details: { ...titledFilm, backdrop_path: "/titled-main.jpg" },
    images: { backdrops: [backdrop("titled-other", "en", 9, 90), backdrop("titled-main", "en", 5, 3)] },
  });
  assert.equal((await getMovieDescription("Titled Art Film", "2016")).cardBackdropUrl, card("titled-main"));
});

test("the logo prefers English, then the original language or textless, PNG before SVG, then votes", async (t) => {
  let lookups = 0;
  const pick = async (logos) => {
    // A distinct film per lookup keeps the in-memory description cache out of the way.
    const logoFilm = { id: 900 + ++lookups, title: `Logo Film ${lookups}`, release_date: "2012-01-01", original_language: "fr" };
    t.mock.restoreAll();
    mockProviders(t, { movies: [logoFilm], details: logoFilm, images: { backdrops: [backdrop("only", null, 5)], logos } });
    return (await getMovieDescription(logoFilm.title, "2012")).logoUrl;
  };
  const logoUrl = (name, ext = "png") => `https://image.tmdb.org/t/p/w500/${name}.${ext}`;
  assert.equal(await pick([
    logo("fr-popular", "fr", 9, 50),
    logo("en-svg", "en", 9, 50, "svg"),
    logo("en-one-ten", "en", 10, 1),
    logo("en-key", "en", 5.5, 20),
    logo("neutral", null, 9, 80),
  ]), logoUrl("en-key"));
  assert.equal(await pick([logo("neutral", null, 5, 3), logo("fr", "fr", 5, 2), logo("bad", "fr", 9, 90, "jpg")]),
    logoUrl("fr"));
  assert.equal(await pick([logo("svg-only", "en", 5, 2, "svg")]), logoUrl("svg-only", "svg"));
  assert.equal(await pick([{ file_path: "/../bad.png", iso_639_1: "en", vote_count: 9 }]), "");
});

test("a fetched description is written to the on-disk cache", async (t) => {
  const details = {
    ...film2,
    original_title: "Le deuxième film",
    credits: {
      cast: [{ name: "Cast Name", character: "Character" }, { name: "Photo Name", character: "Lead", profile_path: "/face.jpg" }],
      crew: [
        { name: "Director Name", job: "Director" },
        { name: "Writer Name", job: "Screenplay" },
        { name: "Writer Name", job: "Story" },
      ],
    },
    release_dates: { results: [
      { iso_3166_1: "US", release_dates: [{ type: 3, certification: "R" }] },
      { iso_3166_1: "SE", release_dates: [{ type: 4, certification: "15" }, { type: 3, certification: "11" }] },
    ] },
    imdb_id: "tt1234567", original_language: "fr",
    production_companies: [{ name: "Fixture Studio" }],
  };
  const requests = mockProviders(t, { movies: [film2], details, images: { backdrops: [backdrop("x", null, 5)] } });
  const first = await getMovieDescription("Second Backdrop Film", "2011");
  assert.deepEqual(first.backdropUrls, ["https://image.tmdb.org/t/p/w1280/x.jpg"],
    "a single backdrop stays in the hero even though it is also the card image");
  assert.equal(first.cardBackdropUrl, card("x"));
  assert.equal(requests.length, 2);
  const cached = JSON.parse(fs.readFileSync(config.getDescriptionCachePath(), "utf8"));
  assert.equal(Object.values(cached)[0].description.backdropUrls.length, 1);
  assert.equal(Object.values(cached)[0].description.cardBackdropUrl, card("x"));
  assert.equal(Object.values(cached)[0].description.logoUrl, "");
  assert.equal(Object.values(cached)[0].description.imdbId, "tt1234567");
  assert.equal(Object.values(cached)[0].description.originalTitle, details.original_title);
  assert.deepEqual(Object.values(cached)[0].description.details, {
    directors: ["Director Name"], writers: ["Writer Name"],
    roles: [
      { name: "Cast Name", character: "Character" },
      { name: "Photo Name", character: "Lead", photoUrl: "https://image.tmdb.org/t/p/w185/face.jpg" },
    ],
    releaseDate: film2.release_date, swedishCertification: "11",
    studios: ["Fixture Studio"], originalLanguage: "fr",
  });
  assert.equal(await getMovieAudioLanguage("Second Backdrop Film", "2011"), "fr");
  assert.equal(requests.length, 2, "audio preference uses the existing description cache");
});

test("audio defaults to English when the movie has no original language metadata", async (t) => {
  mockProviders(t);
  assert.equal(await getMovieAudioLanguage("Unknown audio language", ""), "en");
});

test("choosing tracks to keep never guesses the original language", async (t) => {
  mockProviders(t);
  assert.equal(await findOriginalLanguage("Movies/Unknown original language.mkv"), undefined);
  assert.equal(await findOriginalLanguage("Movies/Second Backdrop Film (2011).mkv"), "fr");
});

test("a shared Railway description skips TMDB, and a malformed one is ignored", async (t) => {
  const requests = mockProviders(t, { movies: [sith] });
  const shared = {
    source: "TMDB", tmdbId: 1895, overview: "Shared", year: "2005", runtime: 100, genres: [], cast: [],
    backdropUrls: ["https://image.tmdb.org/t/p/w1280/r.jpg", "https://evil.example/x.jpg"],
    details: { directors: ["Fixture Director"] },
    imdbId: "tt1234567",
    originalTitle: "Le titre original",
    cardBackdropUrl: "https://image.tmdb.org/t/p/w780/card.jpg",
    logoUrl: "https://image.tmdb.org/t/p/w500/logo.png",
    artVersion: ART_VERSION,
  };
  t.mock.method(cloud, "lookupCloudDescription", async () => shared);
  const description = await getMovieDescription("Railway Hit", "2001");
  assert.equal(description.overview, "Shared");
  assert.equal(description.originalTitle, "Le titre original");
  assert.deepEqual(description.details.directors, ["Fixture Director"]);
  assert.equal(description.imdbId, "tt1234567");
  assert.deepEqual(description.backdropUrls, ["https://image.tmdb.org/t/p/w1280/r.jpg"]);
  assert.equal(description.cardBackdropUrl, shared.cardBackdropUrl);
  assert.equal(description.logoUrl, shared.logoUrl);
  assert.deepEqual(requests, []);
  t.mock.method(cloud, "lookupCloudDescription", async () => ({
    ...shared, originalTitle: undefined, title: "The English Title",
  }));
  const legacy = await getMovieDescription("Railway Legacy", "2001");
  assert.equal(legacy.overview, "Shared", "a failed refresh preserves existing descriptions");
  assert.equal(legacy.originalTitle, undefined);
  assert.equal(legacy.title, undefined);
  assert.ok(requests.includes("/3/search/movie"));
  requests.length = 0;
  t.mock.method(cloud, "lookupCloudDescription", async () => ({ ...shared, source: "other" }));
  await getMovieDescription("Railway Bad", "2001");
  assert.ok(requests.includes("/3/search/movie"));
});

test("a shared description from before card art is refreshed from TMDB", async (t) => {
  const legacyFilm = { id: 779, title: "Legacy Card Film", release_date: "2013-01-01" };
  const requests = mockProviders(t, { movies: [legacyFilm], details: legacyFilm });
  t.mock.method(cloud, "lookupCloudDescription", async () => ({
    source: "TMDB", overview: "Old", year: "2010", runtime: 0, genres: [], cast: [], backdropUrls: [],
    originalTitle: "Legacy Card Film", details: {}, imdbId: null,
  }));
  const description = await getMovieDescription("Legacy Card Film", "2013");
  assert.ok(requests.includes("/3/movie/779"));
  assert.equal(description.cardBackdropUrl, card("fixture"));
  const cached = Object.values(JSON.parse(fs.readFileSync(config.getDescriptionCachePath(), "utf8")))[0].description;
  assert.equal(cached.cardBackdropUrl, card("fixture"), "the refreshed entry is complete on disk");
});

test("a description cached under older art-ranking rules is refreshed from TMDB", async (t) => {
  const staleFilm = { id: 783, title: "Stale Art Film", release_date: "2017-01-01" };
  const requests = mockProviders(t, { movies: [staleFilm], details: staleFilm });
  t.mock.method(cloud, "lookupCloudDescription", async () => ({
    source: "TMDB", overview: "Old", year: "2017", runtime: 0, genres: [], cast: [], backdropUrls: [],
    originalTitle: "Stale Art Film", details: {}, imdbId: null,
    cardBackdropUrl: "https://image.tmdb.org/t/p/w780/old-pick.jpg", logoUrl: "",
  }));
  const description = await getMovieDescription("Stale Art Film", "2017");
  assert.ok(requests.includes("/3/movie/783"));
  assert.equal(description.cardBackdropUrl, card("fixture"));
  assert.equal(description.artVersion, ART_VERSION);
});

test("sanitizeDescription accepts only strict TMDB card and logo URLs", () => {
  const base = { source: "TMDB", overview: "", year: "2010", runtime: 0, genres: [], cast: [], backdropUrls: [] };
  const clean = (fields) => sanitizeDescription({ ...base, ...fields });
  const accepted = clean({
    cardBackdropUrl: "https://image.tmdb.org/t/p/w780/card.jpg",
    logoUrl: "https://image.tmdb.org/t/p/w500/logo.png",
  });
  assert.equal(accepted.cardBackdropUrl, "https://image.tmdb.org/t/p/w780/card.jpg");
  assert.equal(accepted.logoUrl, "https://image.tmdb.org/t/p/w500/logo.png");
  assert.equal(clean({ logoUrl: "https://image.tmdb.org/t/p/w500/logo.svg" }).logoUrl,
    "https://image.tmdb.org/t/p/w500/logo.svg");
  const none = clean({ cardBackdropUrl: "", logoUrl: "" });
  assert.equal(none.cardBackdropUrl, "", "an empty URL records that TMDB has no card art");
  assert.equal(none.logoUrl, "");
  const legacy = clean({});
  assert.ok(!("cardBackdropUrl" in legacy) && !("logoUrl" in legacy));
  for (const cardBackdropUrl of [
    "https://image.tmdb.org/t/p/w1280/card.jpg",
    "https://image.tmdb.org/t/p/w500/card.jpg",
    "http://image.tmdb.org/t/p/w780/card.jpg",
    "https://evil.example/t/p/w780/card.jpg",
    "https://image.tmdb.org.evil.example/t/p/w780/card.jpg",
    "https://image.tmdb.org/t/p/w780/../card.jpg",
    "https://image.tmdb.org/t/p/w780/card.jpg?x=1",
    42,
  ]) {
    assert.ok(!("cardBackdropUrl" in clean({ cardBackdropUrl })), String(cardBackdropUrl));
  }
  for (const logoUrl of [
    "https://image.tmdb.org/t/p/w780/logo.png",
    "https://image.tmdb.org/t/p/original/logo.png",
    "https://image.tmdb.org/t/p/w500/logo.jpg",
    "https://image.tmdb.org/t/p/w500/../logo.png",
    "javascript:alert(1)//logo.png",
    null,
  ]) {
    assert.ok(!("logoUrl" in clean({ logoUrl })), String(logoUrl));
  }
});

test("the library payload carries cached card art so Home cards skip the lookup", async (t) => {
  const film = { id: 790, title: "Card Payload Film", original_title: "Card Payload Film", release_date: "2014-01-01" };
  const requests = mockProviders(t, { movies: [film], details: film });
  const { makePosterKey, resolveMoviePoster } = require("../dist/main/media");
  const { setPosterEntry } = require("../dist/main/store");
  // A settled "no poster" entry, so resolving the card does not start a poster search.
  setPosterEntry(makePosterKey("Card Payload Film", "2014"), { posterUrl: null, ts: Math.floor(Date.now() / 1000) }, false);
  const file = "Card Payload Film (2014).mkv";
  assert.equal(resolveMoviePoster(file, file, true).cardArt, undefined, "no art before the description is cached");
  await getMovieDescription("Card Payload Film", "2014");
  assert.deepEqual(resolveMoviePoster(file, file, true).cardArt, {
    title: "Card Payload Film", year: "2014", poster: "", backdrop: card("fixture"), logo: "",
  });
  assert.equal(resolveMoviePoster(file, file, false).cardArt, undefined, "only videos carry card art");
  assert.deepEqual(requests, ["/3/search/movie", "/3/movie/790"]);
});

test("a cached movie description without a TMDB ID is refreshed once so More like this can use it", async (t) => {
  const film = { id: 4242, title: "Idless Film", release_date: "2012-01-01" };
  const requests = mockProviders(t, { movies: [film], details: film });
  t.mock.method(cloud, "lookupCloudDescription", async () => ({
    source: "TMDB", overview: "Old", year: "2012", runtime: 0, genres: [], cast: [], backdropUrls: [],
    details: { directors: [] }, imdbId: "tt7654321", originalTitle: "Idless Film",
    cardBackdropUrl: "", logoUrl: "", artVersion: ART_VERSION,
  }));
  const description = await getMovieDescription("Idless Film", "2012");
  assert.equal(description.tmdbId, 4242);
  assert.ok(requests.includes("/3/search/movie"));
});

test("the show episode guide covers every regular season and skips specials", async (t) => {
  const { getShowEpisodes } = require("../dist/main/media");
  const appended = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/3/search/tv") return Response.json({ results: [{ id: 77001, name: "Guide Show" }] });
    if (url.pathname !== "/3/tv/77001") return new Response(null, { status: 404 });
    const append = url.searchParams.get("append_to_response");
    if (!append) return Response.json({ seasons: Array.from({ length: 13 }, (_, i) => ({ season_number: i })) });
    appended.push(append);
    return Response.json(Object.fromEntries(append.split(",").map((key) => [key, { episodes: [
      { episode_number: 1, name: " Pilot ", air_date: "2020-01-02", runtime: 40, overview: " A start. ", still_path: "/still.jpg" },
      { episode_number: 2, name: null, air_date: null, runtime: null, still_path: "bad path" },
      { episode_number: "bad" },
    ] }])));
  });
  const guide = await getShowEpisodes("Guide Show");
  assert.equal(appended.length, 2);
  assert.equal(guide.episodes.length, 24);
  assert.deepEqual(guide.episodes[0], { season: 1, episode: 1, title: "Pilot", airDate: "2020-01-02", runtime: 2400,
    overview: "A start.", stillUrl: "https://image.tmdb.org/t/p/w500/still.jpg" });
  assert.deepEqual(guide.episodes.at(-1), { season: 12, episode: 2, title: "", airDate: "", runtime: 0, overview: "", stillUrl: "" });
  assert.equal(await getShowEpisodes("Unknown Show"), null);

  const { episodeForPath } = require("../dist/main/media-title");
  assert.equal(episodeForPath("Guide.Show.S01E01.1080p.mkv").episodeTitle, "Pilot", "learned titles reach every surface");
  assert.equal(episodeForPath("Guide.Show.S01E01.Real.Name.1080p.mkv").episodeTitle, "Real Name");
  assert.equal(episodeForPath("Guide.Show.S01E02.1080p.mkv").episodeTitle, undefined);
});

test("TV search results carry the library's show key, and added shows are saved and removed", async (t) => {
  const { searchTmdbShows } = require("../dist/main/media");
  const { getAddedShows, setShowAdded } = require("../dist/main/added-shows");
  t.mock.method(globalThis, "fetch", async (input) => {
    assert.equal(new URL(input).pathname, "/3/search/tv");
    return Response.json({ results: [
      { id: 83867, name: "The Fixture Show", original_name: "Fixture", first_air_date: "2022-09-21", poster_path: "/p.jpg", vote_count: 900 },
      { id: 0, name: "Broken" },
    ] });
  });
  const [show, ...rest] = await searchTmdbShows("fixture show");
  assert.equal(rest.length, 0);
  assert.deepEqual([show.kind, show.showKey, show.year, show.wellKnown], ["show", "fixture show|2022", "2022", true]);

  assert.deepEqual(getAddedShows(), []);
  const entry = { tmdbId: show.id, title: show.title, year: show.year, posterUrl: show.posterUrl };
  setShowAdded(entry, true);
  setShowAdded(entry, true);
  assert.equal(getAddedShows().length, 1);
  assert.equal(getAddedShows()[0].showKey, show.showKey);
  assert.throws(() => setShowAdded({ title: "No id" }, true));
  setShowAdded(entry, false);
  assert.deepEqual(getAddedShows(), []);
});
