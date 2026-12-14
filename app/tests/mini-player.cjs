const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { moduleSource } = require("./helpers/renderer-app.cjs");

function node() {
  const classes = new Set();
  return { dataset: {}, textContent: "", innerHTML: "", hidden: false,
    classList: { toggle(name, value) { if (value) classes.add(name); else classes.delete(name); }, contains: (name) => classes.has(name) },
  };
}
function fixture() {
  const nodes = new Map();
  const get = (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const movieCard = node();
  movieCard.dataset.idx = "0";
  movieCard.querySelectorAll = () => [];
  // No poster frame, so the live pill and progress are left out (folders-ui covers them).
  movieCard.querySelector = () => null;
  get("movieList").querySelectorAll = () => [movieCard];
  const movie = { path: "Film.mkv", _parsed: { title: "Film" }, poster: "https://example.com/poster.jpg" };
  const context = vm.createContext({
    $: get, activePlayback: [], launchingMoviePath: null, host: { moviePage: null },
    // Launch-spinner scoping (playback.js keeps these at top level, outside the evaluated slice).
    launchScope: null, playbackLaunchInFlight: false, movieItemScope: () => "list",
    window: { _renderedMovies: [movie] },
  });
  const source = moduleSource("playback.js");
  vm.runInContext(source.slice(source.indexOf("function updatePlaybackIndicators()"), source.indexOf("function renderMiniPlayer()")), context);
  return { movieCard, context, update: (items) => { context.activePlayback = items; context.updatePlaybackIndicators(); } };
}
const session = (changes = {}) => ({ id: "one", path: "Film.mkv", title: "Film.mkv", status: "playing", positionSec: 65, durationSec: 7200, controllable: true, ...changes });

test("the poster stays highlighted until playback closes", () => {
  const f = fixture();
  f.update([session()]);
  assert.equal(f.movieCard.classList.contains("is-playing"), true);
  f.update([session({ status: "paused" })]);
  assert.equal(f.movieCard.classList.contains("is-playing"), true);
  f.update([]);
  assert.equal(f.movieCard.classList.contains("is-playing"), false);
});

test("the poster shows opening until playback starts", () => {
  const f = fixture();
  f.context.launchingMoviePath = "Film.mkv";
  f.update([]);
  assert.equal(f.movieCard.classList.contains("is-launching"), true);
  f.context.launchingMoviePath = null;
  f.update([session()]);
  assert.equal(f.movieCard.classList.contains("is-launching"), false);
});
