const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");

const main = path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist"), "main");
const tick = () => new Promise(setImmediate);

// Control completion independently of the clock so navigation can interrupt any job.
function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const warm = new Set();
  const state = { playing: false, backedOff: false };
  const names = ["B.mkv", "A.mkv", "A.en.srt", "C.mkv", "Resume.mkv", "Page.mkv", "Local.mkv", "Archived.mkv", "Show.S01E01.mkv"];
  const files = names.map((Path) => ({ Path, Name: Path }));
  const mocks = {
    "./store": {
      getLibrarySnapshot: () => ({ files }),
      getLocalLibraryEntry: (p) => p === "Local.mkv",
      getOverride: (p) => ({ favorite: p !== "Page.mkv", archived: p === "Archived.mkv" }),
    },
    "./config": { VIDEO_EXTS: new Set([".mkv"]) },
    "./cloud-sync": { getProgress: (p) => state.progress?.[p] ?? (p === "Resume.mkv" ? { positionSec: 120, durationSec: 600 } : null) },
    "./playback-memory": { prefetchMemoryPlan: () => ({ windowMiB: 48, continueCount: 1, favoriteCount: 2 }) },
    "./playback-trace": { tracePlayback() {} },
    "./player": { hasActivePlayers: () => state.playing },
    "./rclone": {
      isPlaybackBackedOff: () => state.backedOff,
      updatePrefetchPriorities: (continuing, favorites) => Object.assign(state, { continuing, favorites }),
      hasCachedPrefetchTarget: (p, start, bytes) => warm.has(p + ":" + bytes),
      prefetchPlaybackTarget: (p, options) => new Promise((resolve) => {
        calls.push({ path: p, ...options, finish(ok = true) {
          if (ok && !options.signal.aborted) {
            warm.add(p + ":" + options.windowBytes);
            warm.add(p + ":0");
          }
          resolve(ok);
        } });
        options.signal.addEventListener("abort", () => resolve(false));
      }),
    },
  };
  const filename = path.join(main, "playback-prefetch.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.require = (id) => mocks[id] ?? require(path.resolve(main, id));
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  t.after(() => instance.exports.resetPrefetchCoordinator());
  return { ...instance.exports, calls, state, warm, advance: (ms) => t.mock.timers.tick(ms) };
}

test("Continue Watching goes first, then compact Favorites without episodes, locals, duplicates or sidecars", async (t) => {
  const f = fixture(t);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.deepEqual([...f.state.continuing], ["Resume.mkv"]);
  assert.deepEqual([...f.state.favorites], ["A.mkv", "B.mkv", "C.mkv", "Resume.mkv"]);
  assert.equal(f.calls[0].startSec, 110);
  assert.equal(f.calls[0].windowBytes, 48 * 1024 ** 2);
  for (let i = 0; i < 3; i++) {
    f.calls[i].finish();
    await tick();
    f.advance(900);
  }
  assert.deepEqual(f.calls.map((c) => c.path), ["Resume.mkv", "A.mkv", "B.mkv"]);
  assert.deepEqual(f.calls.slice(1).map((c) => [c.windowBytes, c.sidecars]), [[0, []], [0, []]]);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls.length, 3, "reloading the library doesn't refetch warm titles");
  f.requestMoviePrefetch("A.mkv", "page");
  assert.equal(f.calls[3].windowBytes, 48 * 1024 ** 2);
  assert.deepEqual(f.calls[3].sidecars, ["A.en.srt"]);
});

test("a title stopped in its first seconds still counts as Continue Watching and preloads from the start", (t) => {
  const f = fixture(t);
  f.state.progress = { "Resume.mkv": { positionSec: 8.5, durationSec: 600 } };
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.deepEqual([...f.state.continuing], ["Resume.mkv"]);
  assert.equal(f.calls[0].path, "Resume.mkv");
  assert.equal(f.calls[0].startSec, 0);
  assert.equal(f.calls[0].windowBytes, 48 * 1024 ** 2, "a full window, not a compact Favorite header");
});

test("Play owns an in-flight page fill even when coverage already looks complete", (t) => {
  const f = fixture(t);
  f.requestMoviePrefetch("Page.mkv", "hover");
  f.requestMoviePrefetch("Page.mkv", "page");
  f.warm.add("Page.mkv:" + 48 * 1024 ** 2);
  f.requestMoviePrefetch("Page.mkv", "play");
  f.cancelSpeculativeMoviePrefetch("Page.mkv");
  f.cancelAllSpeculativePrefetches();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].signal.aborted, false);
});

test("Back preserves a loading Favorite and Play upgrades it to the full page window", async (t) => {
  const f = fixture(t);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  f.calls[0].finish();
  await tick();
  f.advance(900);
  const favorite = f.calls[1];
  f.requestMoviePrefetch("A.mkv", "page");
  f.cancelSpeculativeMoviePrefetch("A.mkv");
  f.requestMoviePrefetch("A.mkv", "play");
  f.cancelAllSpeculativePrefetches();
  assert.equal(favorite.signal.aborted, false);
  favorite.finish();
  await tick();
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].path, "A.mkv");
  assert.ok(f.calls[2].windowBytes > 0);
});

test("a page interrupting background work cannot strand the queue or start downloads during playback", async (t) => {
  const f = fixture(t);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  f.requestMoviePrefetch("Page.mkv", "page");
  assert.equal(f.calls[0].signal.aborted, true);
  f.cancelSpeculativeMoviePrefetch("Page.mkv");
  f.advance(900);
  assert.equal(f.calls[2].path, "A.mkv");
  f.requestMoviePrefetch("Page.mkv", "play");
  f.cancelAllSpeculativePrefetches();
  f.state.playing = true;
  f.calls[3].finish();
  await tick();
  f.scheduleContinueWatchingPrefetch();
  f.advance(60_000);
  assert.equal(f.calls.length, 4);
  f.state.playing = false;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls[4].path, "Resume.mkv");
  f.calls[4].finish();
  await tick();
  f.advance(900);
  assert.equal(f.calls[5].path, "A.mkv");
  f.state.backedOff = true;
  f.calls[5].finish(false);
  await tick();
  f.advance(60_000);
  assert.equal(f.calls.length, 6);
});

test("the last player closing retries only the still-open page after its dwell", async (t) => {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app.js"), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const page = { path: "A.mkv", isVideo: true };
  const ctx = vm.createContext({
    setTimeout, clearTimeout, activePlayback: [], livePlaybackKey: "Resume.mkv", moviePage: page,
    playbackPollInFlight: false, playbackPollTimer: 0, isQuitting: false, document: { hidden: true },
    moviePageMovie: () => ctx.moviePage, isLocalMovie: () => false, isMovieMissing: () => false,
    lumex: { getActivePlayback: async () => [], prefetchMovie: async (...args) => calls.push(args) },
    LumexShows: { onPlaybackSessions() {} }, renderMiniPlayer() {}, upNextPanel() {}, refreshMovieMarkers() {},
    $: () => ({ querySelector: () => null }), updatePlaybackIndicators() {},
  });
  vm.runInContext(source.slice(source.indexOf("const STREAM_PREWARM_INTERVAL_MS"), source.indexOf("function liveControllablePlayback")) +
    source.slice(source.indexOf("async function refreshPlayback()"), source.indexOf("async function sendPlaybackControl")), ctx);
  await ctx.refreshPlayback();
  t.mock.timers.tick(349);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [["A.mkv", "page"]]);
  ctx.livePlaybackKey = page.path;
  await ctx.refreshPlayback();
  t.mock.timers.tick(350);
  ctx.livePlaybackKey = "Resume.mkv";
  await ctx.refreshPlayback();
  ctx.moviePage = null;
  t.mock.timers.tick(350);
  assert.equal(calls.length, 1, "no re-fetch of the movie just played or a page already left");
});
