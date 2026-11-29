const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function node() {
  const classes = new Set();
  const listeners = {};
  return { dataset: {}, textContent: "", innerHTML: "", value: "0", hidden: false, disabled: false,
    classList: { toggle(name, value) { if (value) classes.add(name); else classes.delete(name); }, contains: (name) => classes.has(name) },
    setAttribute(name, value) { this[name] = value; },
    addEventListener: (name, callback) => { listeners[name] = callback; },
    emit(name) { return listeners[name]?.({ target: this }); },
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
  get("movieList").querySelectorAll = () => [movieCard];
  const movie = { path: "Film.mkv", _parsed: { title: "Film" }, poster: "https://example.com/poster.jpg" };
  const calls = [];
  const context = vm.createContext({ document: { body }, $: get, ICONS: { film: "film", play: "play" },
    allMovies: [movie], activePlayback: [], selectedPlaybackId: null, playbackPollInFlight: false,
    playbackControlInFlight: false, playbackSeeking: false, playbackPollTimer: null, isQuitting: false,
    window: { _renderedMovies: [movie] }, setTimeout: () => 1, clearTimeout() {},
    escapeHtml: (value) => String(value), showToast() {},
  });
  context.gwatch = { getActivePlayback: async () => context.activePlayback, controlPlayback: async (...args) => { calls.push(args); return { ok: true }; } };
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app.js"), "utf8");
  vm.runInContext(source.slice(source.indexOf("function currentPlayback()"), source.indexOf("let playbackLaunchInFlight")), context);
  return { get, body, badge, movieCard, calls, context, update: (items) => { context.activePlayback = items; context.renderMiniPlayer(); context.updatePlaybackIndicators(); } };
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
  assert.equal(f.get("miniPlayerSeek").value, "65");
  f.update([session({ status: "paused" })]);
  assert.equal(f.badge.textContent, "Paused");
  assert.equal(f.get("miniPlayerPause")["aria-label"], "Resume");
  f.context.window._renderedMovies = [];
  f.update([session()]);
  assert.equal(f.get("miniPlayer").hidden, false, "filtering out the movie keeps its player available");
  f.update([]);
  assert.equal(f.get("miniPlayer").hidden, true);
  assert.equal(f.badge.hidden, true);
  assert.equal(f.body.classList.contains("has-mini-player"), false);
});

test("card switches sessions, preserves a dragged seek position, and sends controls to the selected session", async () => {
  const f = fixture();
  f.update([session(), session({ id: "two", path: "Second.mkv", title: "Second" })]);
  assert.equal(f.get("miniPlayerSessions").hidden, false);
  f.get("miniPlayerSessions").value = "one";
  f.get("miniPlayerSessions").emit("change");
  assert.equal(f.get("miniPlayerTitle").textContent, "Film");
  f.get("miniPlayerSeek").value = "150";
  f.get("miniPlayerSeek").emit("input");
  f.context.renderMiniPlayer();
  assert.equal(f.get("miniPlayerSeek").value, "150");
  assert.equal(f.get("miniPlayerElapsed").textContent, "2:30");
  f.get("miniPlayerSeek").emit("change");
  await new Promise(setImmediate);
  assert.deepEqual(f.calls[0], ["one", "seek", 150]);
  await f.get("miniPlayerPause").emit("click");
  assert.deepEqual(f.calls[1], ["one", "toggle-pause", undefined]);
  f.update([session({ controllable: false, status: "opening", durationSec: null })]);
  assert.equal(f.get("miniPlayerPause").disabled, true);
  assert.equal(f.get("miniPlayerSeek").disabled, true);
});
