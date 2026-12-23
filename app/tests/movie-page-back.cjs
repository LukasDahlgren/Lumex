"use strict";

// Back on a movie page opened from another movie page ("More like this", a sidebar transfer)
// returns to the page it came from before leaving for the library.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function fixture(movies) {
  const node = () => ({ classList: { add() {}, remove() {} }, hidden: true, disabled: true, focus() {} });
  const nodes = new Map();
  const mainPane = {
    scrollTop: 0,
    scrollLeft: 0,
    scrollTo(x, y) { this.scrollLeft = x; this.scrollTop = y; },
  };
  const context = vm.createContext({
    $: (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
    mainPane,
    allMovies: movies,
    moviePage: null,
    moviePageTrail: [],
    lastBack: { source: "", at: 0 },
    closed: 0,
    closeStoragePage() {},
    closeSharingPage() {},
    cancelHoverPrefetch() {},
    prewarmStreamFor() {},
    renderMoviePage() {},
    schedulePagePrefetch() {},
    isLocalMovie: () => true,
    refreshDriveThroughput() {},
    loadSimilarMovies() {},
    lumex: {},
    LumexShows: { showForMovie: () => null },
    clearTimeout,
    setTimeout,
    libraryScrollTop: () => mainPane.scrollTop,
    moviePageMovie(page) {
      if (page.discover) return page.discoverMovie;
      return movies.find((movie) => movie.path === page.path) || null;
    },
  });
  vm.runInContext(`function closeMoviePage() {
    if (!moviePage) return;
    mainPane.scrollTo(moviePage.libraryScrollX, moviePage.libraryScrollY);
    moviePage = null;
    moviePageTrail = [];
    closed++;
  }`, context);
  context.host = context;
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app/movie-page.js"), "utf8");
  const start = source.indexOf("function openMoviePage(");
  const end = source.indexOf("// Passive single-stream Drive speed");
  assert.ok(start > 0 && end > start, "openMoviePage .. moviePageBack slice not found");
  vm.runInContext(source.slice(start, end), context);
  return { context, mainPane };
}

const movies = [{ path: "A.mkv" }, { path: "B.mkv" }, { path: "C.mkv" }];

test("Back walks through pages opened from a movie page, then returns to the library", () => {
  const { context, mainPane } = fixture([...movies]);
  mainPane.scrollTop = 640;
  context.openMoviePage(movies[0], 3);
  mainPane.scrollTop = 900;
  context.openMoviePage(movies[1]);
  const discover = { id: 7, title: "Not owned" };
  context.openMoviePage({ path: "tmdb:7", discover }, -1, null, discover);
  assert.equal(context.moviePage.path, "tmdb:7");
  assert.equal(context.moviePage.returnIdx, 3, "pages opened from a page keep the library card");

  context.moviePageBack();
  assert.equal(context.moviePage.path, "B.mkv");
  context.moviePageBack();
  assert.equal(context.moviePage.path, "A.mkv");
  assert.equal(mainPane.scrollTop, 900, "the earlier page comes back at its scroll position");
  context.moviePageBack();
  assert.equal(context.moviePage, null);
  assert.equal(context.closed, 1);
  assert.equal(mainPane.scrollTop, 640, "the library comes back at its scroll position");
});

test("Back skips a remembered page whose movie is gone", () => {
  const library = [...movies];
  const { context } = fixture(library);
  context.openMoviePage(library[0]);
  context.openMoviePage(library[1]);
  context.openMoviePage(library[2]);
  library.splice(1, 1);
  context.moviePageBack();
  assert.equal(context.moviePage.path, "A.mkv");
});

test("returning to a page keeps the Back dedupe stamp; opening a new page clears it", () => {
  const { context } = fixture([...movies]);
  context.openMoviePage(movies[0]);
  context.openMoviePage(movies[1]);
  context.lastBack.at = 123;
  context.moviePageBack();
  assert.equal(context.lastBack.at, 123);
  context.openMoviePage(movies[2]);
  assert.equal(context.lastBack.at, -Infinity);
});

test("closing the page outright forgets the trail", () => {
  const { context } = fixture([...movies]);
  context.openMoviePage(movies[0]);
  context.openMoviePage(movies[1]);
  context.closeMoviePage();
  context.openMoviePage(movies[2]);
  context.moviePageBack();
  assert.equal(context.moviePage, null);
});
