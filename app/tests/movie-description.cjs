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
config.getDescriptionCachePath = () => path.join(root, `description-${cacheFile}.json`);
test.beforeEach(() => { cacheFile++; });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { getMovieDescription } = require("../dist/main/media");

const sith = {
  id: 1895,
  title: "Star Wars: Episode III - Revenge of the Sith",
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
      return Response.json({ ...details, backdrop_path: "/fixture.jpg", overview: details.title, images });
    }
    return new Response(null, { status: 404 });
  });
  return requests;
}

test("matches the shorter title to the correct numbered film", async (t) => {
  const makingOf = { ...sith, id: 4, title: `The Making of ${sith.title}` };
  const requests = mockProviders(t, { movies: [makingOf, sith] });
  const movie = await getMovieDescription("Star Wars Revenge of the Sith", "2005");
  assert.equal(movie?.source, "TMDB");
  assert.equal(movie.backdropUrl, "https://image.tmdb.org/t/p/w1280/fixture.jpg");
  assert.deepEqual(requests, ["/3/search/movie", "/3/movie/1895"]);
});

test("preserves explicit episode numbers and release years", async (t) => {
  const requests = mockProviders(t, { movies: [sith] });
  assert.equal(await getMovieDescription("Star Wars Episode II Revenge of the Sith", "2005"), null);
  assert.equal(await getMovieDescription("Star Wars Revenge of the Sith", "2019"), null);
  assert.ok(requests.every((pathname) => !pathname.startsWith("/3/movie/")));
});

test("uses a verified IMDb ID when the providers list different titles", async (t) => {
  const movie = { id: 876, title: "An Alternate Title", release_date: "2020-06-05" };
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
  assert.ok(requests.includes("/3/find/tt1234567"));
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
const backdrop = (name, iso, vote_average, vote_count = 1) =>
  ({ file_path: `/${name}.jpg`, iso_639_1: iso, vote_average, vote_count });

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
  assert.deepEqual(names, ["b.jpg", "c.jpg", "a.jpg", "d.jpg", "e.jpg"]);
  assert.equal(description.backdropUrl, description.backdropUrls[0]);
});

test("a fetched description is written to the on-disk cache", async (t) => {
  const requests = mockProviders(t, { movies: [film2], details: film2, images: { backdrops: [backdrop("x", null, 5)] } });
  const first = await getMovieDescription("Second Backdrop Film", "2011");
  assert.deepEqual(first.backdropUrls, ["https://image.tmdb.org/t/p/w1280/x.jpg"]);
  assert.equal(requests.length, 2);
  const cached = JSON.parse(fs.readFileSync(config.getDescriptionCachePath(), "utf8"));
  assert.equal(Object.values(cached)[0].description.backdropUrls.length, 1);
});

test("a shared Railway description skips TMDB, and a malformed one is ignored", async (t) => {
  const requests = mockProviders(t, { movies: [sith] });
  const shared = {
    source: "TMDB", overview: "Shared", year: "2005", runtime: 100, genres: [], cast: [],
    backdropUrls: ["https://image.tmdb.org/t/p/w1280/r.jpg", "https://evil.example/x.jpg"],
  };
  t.mock.method(cloud, "lookupCloudDescription", async () => shared);
  const description = await getMovieDescription("Railway Hit", "2001");
  assert.equal(description.overview, "Shared");
  assert.deepEqual(description.backdropUrls, ["https://image.tmdb.org/t/p/w1280/r.jpg"]);
  assert.deepEqual(requests, []);
  t.mock.method(cloud, "lookupCloudDescription", async () => ({ ...shared, source: "other" }));
  await getMovieDescription("Railway Bad", "2001");
  assert.ok(requests.includes("/3/search/movie"));
});
