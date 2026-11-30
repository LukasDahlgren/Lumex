const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function node() {
  const classes = new Set();
  return { dataset: {}, textContent: "", innerHTML: "", hidden: false,
    classList: { toggle(name, value) { if (value) classes.add(name); else classes.delete(name); }, contains: (name) => classes.has(name) },
  };
}
function fixture() {
  const nodes = new Map();
  const get = (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const body = node();
  const badge = node();
  const movieCard = node();
  movieCard.dataset.idx = "0";
  movieCard.querySelector = () => badge;
  movieCard.querySelectorAll = () => [];
  get("movieList").querySelectorAll = () => [movieCard];
  const movie = { path: "Film.mkv", _parsed: { title: "Film" }, poster: "https://example.com/poster.jpg" };
  const context = vm.createContext({ document: { body }, $: get, ICONS: { film: "film" },
    allMovies: [movie], activePlayback: [], selectedPlaybackId: null, launchingMoviePath: null,
    window: { _renderedMovies: [movie] }, escapeHtml: (value) => String(value),
  });
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app.js"), "utf8");
  vm.runInContext(source.slice(source.indexOf("function currentPlayback()"), source.indexOf("async function refreshPlayback()")), context);
  return { get, body, badge, movieCard, context, update: (items) => { context.activePlayback = items; context.renderMiniPlayer(); context.updatePlaybackIndicators(); } };
}
const session = (changes = {}) => ({ id: "one", path: "Film.mkv", title: "Film.mkv", status: "playing", positionSec: 65, durationSec: 7200, controllable: true, ...changes });

test("poster and bottom card follow live state and clear when playback closes", () => {
  const f = fixture();
  f.update([session()]);
  assert.equal(f.get("miniPlayer").hidden, false);
  assert.equal(f.get("miniPlayerTitle").textContent, "Film");
  assert.equal(f.badge.textContent, "Now playing");
  assert.equal(f.movieCard.classList.contains("is-playing"), true);
  assert.equal(f.get("miniPlayerElapsed").textContent, "1:05");
  assert.equal(f.get("miniPlayerDuration").textContent, "2:00:00");
  f.update([session({ status: "paused" })]);
  assert.equal(f.badge.textContent, "Paused");
  assert.equal(f.get("miniPlayerStatus").textContent, "Paused");
  f.context.window._renderedMovies = [];
  f.update([session()]);
  assert.equal(f.get("miniPlayer").hidden, false, "filtering out the movie keeps its player available");
  f.update([]);
  assert.equal(f.get("miniPlayer").hidden, true);
  assert.equal(f.badge.hidden, true);
  assert.equal(f.body.classList.contains("has-mini-player"), false);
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
