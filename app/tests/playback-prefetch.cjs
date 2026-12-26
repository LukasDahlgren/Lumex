const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { moduleSource } = require("./helpers/renderer-app.cjs");

const main = path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist"), "main");
const tick = () => new Promise(setImmediate);

// Control completion independently of the clock so navigation can interrupt any job.
function fixture(t, opts = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const warm = new Set();
  const state = { playing: false, backedOff: false, playStarts: [], playStartsCleared: 0 };
  const names = ["B.mkv", "A.mkv", "A.en.srt", "C.mkv", "Resume.mkv", "Page.mkv", "Local.mkv", "Archived.mkv", "Show.S01E01.mkv"];
  const files = names.map((Path, i) => ({ Path, Name: Path, Size: 1000 + i, ModTime: "2026-12-01T00:00:00Z" }));
  const mocks = {
    "./store": {
      getLibrarySnapshot: () => ({ files }),
      getLocalLibraryEntry: (p) => p === "Local.mkv",
      getLocalLibraryItemsWithStatus: () => [],
      getOverride: (p) => state.overrides?.[p] ?? ({ favorite: p !== "Page.mkv", archived: p === "Archived.mkv" }),
    },
    "./config": { VIDEO_EXTS: new Set([".mkv"]), ...(opts.dataDir ? { getDataDir: () => opts.dataDir } : {}) },
    "./cloud-sync": { getProgress: (p) => state.progress?.[p] ?? (p === "Resume.mkv" ? { positionSec: 120, durationSec: 600 } : null) },
    "./playback-memory": { prefetchMemoryPlan: () => ({ windowMiB: 48, continueCount: 1, favoriteCount: 2 }) },
    "./playback-trace": { tracePlayback() {} },
    "./shared-cache": { isSharedCacheEnabled: () => Boolean(state.shared) },
    "./sharing-activity": { sharingActivity: { hasActiveStreams: () => Boolean(state.sharingActive) } },
    "./player": { hasActivePlayers: () => state.playing },
    "./rclone": {
      isPlaybackBackedOff: () => state.backedOff,
      updatePrefetchPriorities: (continuing, favorites) => Object.assign(state, { continuing, favorites }),
      hasCachedPrefetchTarget: (p, start, bytes) => warm.has(p + ":" + bytes),
      notePlayPrefetchStart: (p, startSec) => { state.playStarts.push([p, startSec]); },
      takeCacheServed: () => state.served ?? { bytes: 0, fromDrive: true },
      clearPendingPlayStart: () => { state.playStartsCleared += 1; },
      seedPlaybackTarget: (p, options) => new Promise((resolve) => {
        calls.push({ path: p, seed: true, ...options, finish(result = "stored") { resolve(result); } });
        options.signal.addEventListener("abort", () => resolve("skipped"));
      }),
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
  instance.require = (id) => mocks[id] ?? (id.startsWith(".") ? require(path.resolve(main, id)) : require(id));
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  t.after(() => instance.exports.resetPrefetchCoordinator());
  return { ...instance.exports, calls, state, warm, files, advance: (ms) => t.mock.timers.tick(ms) };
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
  const source = moduleSource("playback.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const page = { path: "A.mkv", isVideo: true };
  const ctx = vm.createContext({
    setTimeout, clearTimeout, activePlayback: [], livePlaybackKey: "Resume.mkv", moviePage: page,
    host: { get moviePage() { return ctx.moviePage; }, isQuitting: false },
    playbackPollInFlight: false, playbackPollTimer: 0, document: { hidden: true },
    moviePageMovie: () => ctx.moviePage, isLocalMovie: () => false, isMovieMissing: () => false,
    lumex: { getActivePlayback: async () => [], prefetchMovie: async (...args) => calls.push(args) },
    LumexShows: { onPlaybackSessions() {} }, renderMiniPlayer() {}, refreshMovieMarkers() {},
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

test("after Continue Watching and Favorites, other movies are seeded into the shared cache and yield to everything", async (t) => {
  const f = fixture(t);
  f.state.shared = true;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  const next = async (result) => {
    f.calls.at(-1).finish(result);
    await tick();
    f.advance(900);
  };
  for (let i = 0; i < 3; i++) await next();
  assert.deepEqual(f.calls.map((c) => [c.path, Boolean(c.seed)]),
    [["Resume.mkv", false], ["A.mkv", false], ["B.mkv", false], ["B.mkv", true]],
    "seeds start after Continue Watching and Favorites");
  assert.equal(f.calls[3].windowBytes, 48 * 1024 ** 2);
  await next("present");
  assert.equal(f.calls[4].path, "A.mkv");
  f.requestMoviePrefetch("C.mkv", "hover");
  assert.equal(f.calls[4].signal.aborted, true, "a hover interrupts a seed");
  assert.equal(f.calls[5].path, "C.mkv");
  await next();
  assert.deepEqual(f.calls.slice(6).map((c) => [c.path, c.seed]), [["C.mkv", true]]);
  await next();
  await next();
  await next();
  assert.deepEqual(f.calls.slice(6).map((c) => c.path), ["C.mkv", "Page.mkv", "A.mkv"],
    "the interrupted seed runs again; locals, archived titles and episodes are never seeded");
  const count = f.calls.length;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls.length, count, "stored or present movies are not seeded twice in a session");
});

test("a full shared cache ends seeding until the queue is rebuilt", async (t) => {
  const f = fixture(t);
  f.state.shared = true;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  for (let i = 0; i < 3; i++) {
    f.calls.at(-1).finish();
    await tick();
    f.advance(900);
  }
  assert.equal(f.calls.at(-1).seed, true);
  f.calls.at(-1).finish("full");
  await tick();
  f.advance(10_000);
  assert.equal(f.calls.filter((c) => c.seed).length, 1, "the other movies are not looked up");
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls.filter((c) => c.seed).length, 2, "a rebuilt queue checks again");
});

test("no seeding without a shared cache", async (t) => {
  const f = fixture(t);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  for (let i = 0; i < 3; i++) {
    f.calls[i].finish();
    await tick();
    f.advance(900);
  }
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => !c.seed));
});

test("a page or Play on the movie being seeded replaces the seed with a normal preload", async (t) => {
  const f = fixture(t);
  f.state.shared = true;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  for (let i = 0; i < 3; i++) {
    f.calls[i].finish();
    await tick();
    f.advance(900);
  }
  f.calls[3].finish("present");
  await tick();
  f.advance(900);
  const seed = f.calls[4];
  assert.deepEqual([seed.path, seed.seed], ["A.mkv", true]);
  f.requestMoviePrefetch("A.mkv", "page");
  assert.equal(seed.signal.aborted, true);
  const page = f.calls[5];
  assert.equal(page.seed, undefined);
  assert.deepEqual(page.sidecars, ["A.en.srt"]);
});

test("speculative prefetches pause while a Web Sharing / TV stream is active", async (t) => {
  const f = fixture(t);
  f.state.sharingActive = true;
  f.requestMoviePrefetch("Page.mkv", "hover");
  f.requestMoviePrefetch("Page.mkv", "page");
  f.scheduleContinueWatchingPrefetch();
  f.advance(10_000);
  assert.equal(f.calls.length, 0, "speculative prefetches wait while sharing is streaming");

  // Confirmed desktop Play is still allowed.
  f.requestMoviePrefetch("Page.mkv", "play");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "Page.mkv");
  f.calls[0].finish();
  await tick();

  // Once the sharing stream ends, speculative prefetches work again.
  f.state.sharingActive = false;
  f.requestMoviePrefetch("A.mkv", "page");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].path, "A.mkv");
});

test("persisted seed cache skips already-seeded movies across restarts and re-seeds on version change or TTL", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-seed-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fixture(t, { dataDir: dir });
  f.state.shared = true;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  const next = async (result = "present") => {
    f.calls.at(-1).finish(result);
    await tick();
    f.advance(900);
  };
  // Continue Watching (1) + Favorites (2) + Seeds (B, A, C, Page = 4).
  for (let i = 0; i < 3; i++) await next();
  for (let i = 0; i < 4; i++) await next("present");
  // Flush debounced seed cache write.
  f.advance(2000);
  assert.equal(f.calls.filter((c) => c.seed).length, 4);

  // Simulate relaunch: reset in-memory session state, keep persisted disk cache.
  f.resetPrefetchCoordinator();
  f.warm.clear();
  f.calls.length = 0;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  for (let i = 0; i < 3; i++) await next();
  assert.equal(f.calls.filter((c) => c.seed).length, 0, "persisted seeds are skipped on relaunch");

  // Mutating a movie's Size forces re-seeding only that movie.
  f.files.find((item) => item.Path === "Page.mkv").Size += 1;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.deepEqual(f.calls.filter((c) => c.seed).map((c) => c.path), ["Page.mkv"]);
  await next("stored");
  f.advance(2000);

  // The bucket may have evicted them since: the marks hold for a day, then are checked again.
  const relaunch = async (ms) => {
    f.resetPrefetchCoordinator();
    f.warm.clear();
    f.advance(ms);
    f.calls.length = 0;
    f.scheduleContinueWatchingPrefetch();
    f.advance(1500);
    for (let i = 0; i < 3; i++) await next();
    return f.calls.filter((c) => c.seed).length;
  };
  assert.equal(await relaunch(24 * 60 * 60 * 1000 - 60_000), 0, "seeds within the last day are trusted");
  assert.equal(await relaunch(120_000), 1, "expired seeds are checked again after a day");
});

test("an app left running checks its in-memory seed marks again after a day", async (t) => {
  const f = fixture(t);
  f.state.shared = true;
  const seeds = async () => {
    f.calls.length = 0;
    f.scheduleContinueWatchingPrefetch();
    f.advance(1500);
    for (let i = 0; i < 10 && f.calls.length; i++) {
      const call = f.calls.at(-1);
      if (call.done) break;
      call.done = true;
      call.finish(call.seed ? "present" : true);
      await tick();
      f.advance(900);
    }
    return f.calls.filter((c) => c.seed).map((c) => c.path);
  };
  assert.deepEqual(await seeds(), ["B.mkv", "A.mkv", "C.mkv", "Page.mkv"]);
  assert.deepEqual(await seeds(), [], "marked this session");
  f.advance(24 * 60 * 60 * 1000 - 60_000);
  assert.deepEqual(await seeds(), [], "still within a day");
  f.advance(120_000);
  assert.deepEqual(await seeds(), ["B.mkv", "A.mkv", "C.mkv", "Page.mkv"], "checked again after a day");
});

test("background library seeding pauses on battery power while Continue Watching and Favorites still run", async (t) => {
  const f = fixture(t);
  f.state.shared = true;
  let onBattery = true;
  f.setPrefetchBatteryCheck(() => onBattery);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  for (let i = 0; i < 3; i++) {
    f.calls[i].finish();
    await tick();
    f.advance(900);
  }
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => !c.seed), "no seed checks run on battery");

  // Plugging back into AC allows seeding to proceed on the next schedule.
  onBattery = false;
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[3].seed, true);
});

test("Play records its start offset even when the window is already warm, updates on Start from beginning, and clears on cancel", (t) => {
  const f = fixture(t);
  f.warm.add("Resume.mkv:" + 48 * 1024 ** 2);
  f.requestMoviePrefetch("Resume.mkv", "page");
  assert.deepEqual(f.state.playStarts, [], "speculative prefetches do not record a Play start");
  f.requestMoviePrefetch("Resume.mkv", "play");
  assert.deepEqual(f.state.playStarts, [["Resume.mkv", 110]], "warm resume Play still records startSec for early continuation");
  f.requestMoviePrefetch("Resume.mkv", "play", 0);
  assert.deepEqual(f.state.playStarts, [["Resume.mkv", 110], ["Resume.mkv", 0]], "Start from beginning overrides the predicted resume offset");
  f.cancelAllSpeculativePrefetches(false);
  assert.equal(f.state.playStartsCleared, 0);
  f.cancelAllSpeculativePrefetches(true);
  assert.equal(f.state.playStartsCleared, 1);
});

test("a missing Continue Watching window gets another chance after a different movie closes", async t => {
  const f = fixture(t);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  const first = f.calls[0];
  first.finish();
  await tick();
  f.cancelAllSpeculativePrefetches();
  f.warm.delete(first.path + ":" + first.windowBytes);
  f.advance(60_000);
  f.noteMoviePlayed(first.path);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls.filter(c => c.windowBytes).length, 1, "no immediate refill of the movie just closed");
  f.cancelAllSpeculativePrefetches();
  f.noteMoviePlayed("Page.mkv");
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.equal(f.calls.at(-1).path, first.path);
  assert.equal(f.calls.at(-1).windowBytes, first.windowBytes);
  assert.equal(f.calls.at(-1).startSec, 110);
});

test("credits may preload one episode during playback, yielding to sharing, cancellation and Play", t => {
  const f = fixture(t);
  f.state.playing = true;
  f.state.sharingActive = true;
  f.prefetchNextEpisode("Show.S01E01.mkv");
  f.state.sharingActive = false;
  f.requestMoviePrefetch("Page.mkv", "hover");
  assert.equal(f.calls.length, 0);
  const cancel = f.prefetchNextEpisode("Show.S01E01.mkv");
  assert.ok(f.calls[0].windowBytes);
  cancel();
  assert.ok(f.calls[0].signal.aborted);
  f.advance(31_000);
  const stop = f.prefetchNextEpisode("Show.S01E01.mkv");
  f.requestMoviePrefetch("Show.S01E01.mkv", "play");
  stop();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].signal.aborted, false, "Play owns the matching in-flight job");
});

test("TV episode prefetch is bounded, starts at zero and respects playback and speculation guards", t => {
  const f = fixture(t);
  const episode = "Show.S01E01.mkv";
  f.state.progress = { [episode]: { positionSec: 120, durationSec: 600 } };
  const prefetch = () => f.requestMoviePrefetch(episode, "tv-episode");
  for (const guard of ["playing", "sharingActive", "backedOff"]) {
    f.state[guard] = true;
    prefetch();
    assert.equal(f.calls.length, 0, guard);
    f.state[guard] = false;
  }
  prefetch();
  const [job] = f.calls;
  assert.equal(job.windowBytes, 8 * 1024 ** 2);
  assert.equal(job.startSec, 0);
  assert.equal(job.memoryOnly, true);
  assert.equal(job.nextEpisode, false);
  assert.deepEqual(job.sidecars, []);
  f.cancelSpeculativeMoviePrefetch(episode);
  assert.equal(job.signal.aborted, true);
  prefetch();
  assert.equal(f.calls.length, 1, "same-episode cooldown applies after cancellation");
  f.advance(31_000);
  prefetch();
  f.requestMoviePrefetch(episode, "play", 0);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[1].signal.aborted, true);
  assert.equal(f.calls[2].windowBytes, 48 * 1024 ** 2);
});

test("TV episode readiness follows only its own RAM job", async (t) => {
  const f = fixture(t);
  const episode = "Show.S01E01.mkv";
  assert.equal(await f.requestMoviePrefetch("missing.mkv", "tv-episode"), false);

  f.requestMoviePrefetch("Page.mkv", "page");
  assert.equal(await f.requestMoviePrefetch("Page.mkv", "tv-episode"), false);
  f.cancelTvEpisodePrefetch("Page.mkv");
  assert.equal(f.calls[0].signal.aborted, false);
  f.calls[0].finish();
  await tick();

  const ready = f.requestMoviePrefetch(episode, "tv-episode");
  assert.equal(f.requestMoviePrefetch(episode, "tv-episode"), ready);
  f.calls[1].finish();
  assert.equal(await ready, true);
  assert.equal(await f.requestMoviePrefetch(episode, "tv-episode"), true);

  const cancelled = f.requestMoviePrefetch("C.mkv", "tv-episode");
  f.cancelTvEpisodePrefetch(episode);
  assert.equal(f.calls[2].signal.aborted, false);
  f.cancelTvEpisodePrefetch("C.mkv");
  assert.equal(await cancelled, false);
  assert.equal(f.calls[2].signal.aborted, true);
});

test("preloads served by this device's disk or the shared cache do not use up the speculative Drive allowance", async (t) => {
  const started = async (served) => {
    const f = fixture(t);
    f.state.served = served;
    let count = 0;
    for (let i = 0; i < 20; i += 1) {
      f.requestMoviePrefetch("Page.mkv", "page");
      const call = f.calls.at(-1);
      if (f.calls.length > count && call.windowBytes > 0) count += 1;
      call?.finish();
      await tick();
      f.warm.clear();
      f.calls.length = count;
      f.advance(30_001);
    }
    f.resetPrefetchCoordinator();
    t.mock.timers.reset();
    return count;
  };
  // Each page is charged 48 MiB of window plus 12 MiB of header and seek index.
  assert.equal(await started(undefined), 8, "Drive reads stop at the byte allowance");
  assert.equal(await started({ bytes: 52 * 1024 * 1024, fromDrive: false }), 20, "nothing read from Drive costs nothing");
  // A window that fell back to Drive partway keeps its start and the bytes Drive may have sent.
  assert.equal(await started({ bytes: 40 * 1024 * 1024, fromDrive: true }), 12, "the start cap applies, not the byte cap");
  assert.equal(await started({ bytes: 20 * 1024 * 1024, fromDrive: true }), 12);
  assert.equal(await started({ bytes: 10 * 1024 * 1024, fromDrive: true }), 10, "only the cached bytes are refunded");
  // Not a byte threshold: a bucket index and Cues can outweigh the window while Drive sent its end,
  // and a full bucket window falls short of it when the header was already in RAM.
  assert.equal(await started({ bytes: 52 * 1024 * 1024, fromDrive: true }), 12);
  assert.equal(await started({ bytes: 40 * 1024 * 1024, fromDrive: false }), 20);
});

const MiB = 1024 ** 2;
const showFixture = (t, episodes) => {
  const f = fixture(t);
  f.files.length = 0;
  f.state.progress = {};
  f.state.overrides = {};
  for (const [Path, progress, override = {}] of episodes) {
    f.files.push({ Path, Name: Path, Size: 1, ModTime: "2026-12-01T00:00:00Z" });
    if (progress) f.state.progress[Path] = progress;
    f.state.overrides[Path] = override;
  }
  return f;
};
const watched = (lastPlayedAt) => ({ positionSec: 0, watched: true, lastPlayedAt });

test("the next episode of a started show preloads, after anything in Continue Watching", async (t) => {
  const episodes = [
    ["Show.S01E10.mkv", null],
    ["Show.S01E09.mkv", null],
    ["Show.S01E08.mkv", watched("2026-12-20")],
    ["Show.S00E01.mkv", null],
    ["Unplayed.S01E01.mkv", null],
  ];
  const partway = showFixture(t, [...episodes, ["Other.S01E01.mkv", { positionSec: 200, durationSec: 3000, lastPlayedAt: "2026-12-10" }]]);
  partway.scheduleContinueWatchingPrefetch();
  assert.deepEqual([...partway.state.continuing], ["Other.S01E01.mkv"]);
  t.mock.timers.reset();
  const f = showFixture(t, episodes);
  f.scheduleContinueWatchingPrefetch();
  f.advance(1500);
  assert.deepEqual([...f.state.continuing], ["Show.S01E09.mkv"]);
  assert.deepEqual([f.calls[0].path, f.calls[0].startSec, f.calls[0].windowBytes], ["Show.S01E09.mkv", 0, 48 * MiB]);
});

test("Continue Watching prefers a show's resumable episode and skips watched, archived and local ones", (t) => {
  const resume = showFixture(t, [
    ["Show.S01E01.mkv", { positionSec: 200, durationSec: 3000, lastPlayedAt: "2026-12-10" }],
    ["Show.S01E02.mkv", { positionSec: 300, durationSec: 3000, lastPlayedAt: "2026-12-11" }],
    ["Show.S01E03.mkv", null],
  ]);
  resume.scheduleContinueWatchingPrefetch();
  assert.deepEqual([...resume.state.continuing], ["Show.S01E02.mkv"]);
  t.mock.timers.reset();
  const skip = showFixture(t, [
    ["Show.S01E01.mkv", watched("2026-12-10")],
    ["Show.S01E02.mkv", { watched: true }],
    ["Show.S01E03.mkv", null, { archived: true }],
    ["Show.S01E04.mkv", null],
  ]);
  skip.scheduleContinueWatchingPrefetch();
  assert.deepEqual([...skip.state.continuing], ["Show.S01E04.mkv"]);
  // Marked watched before the queue got to it.
  skip.state.progress["Show.S01E04.mkv"] = watched("2026-12-21");
  skip.advance(1500);
  assert.equal(skip.calls.length, 0);
});

test("pointing at an episode loads its header, or the full window when it resumes partway", async (t) => {
  const f = showFixture(t, [
    ["Show.S01E01.mkv", null],
    ["Show.S01E02.mkv", { positionSec: 200, durationSec: 3000, lastPlayedAt: "2026-12-10" }],
  ]);
  f.requestMoviePrefetch("Show.S01E01.mkv", "peek");
  assert.deepEqual([f.calls[0].windowBytes, f.calls[0].sidecars], [0, []]);
  f.requestMoviePrefetch("Show.S01E01.mkv", "play");
  f.calls[0].finish();
  await tick();
  assert.equal(f.calls[1].windowBytes, 48 * MiB, "Play goes on to the full window");
  f.calls[1].finish();
  await tick();
  f.requestMoviePrefetch("Show.S01E02.mkv", "peek");
  assert.equal(f.calls[2].windowBytes, 48 * MiB);
});

test("a pointed-at episode waits for the show's own preload, and only the last one runs", async (t) => {
  const f = showFixture(t, [["Show.S01E01.mkv"], ["Show.S01E02.mkv"], ["Show.S01E03.mkv"]]);
  f.requestMoviePrefetch("Show.S01E01.mkv", "page");
  f.requestMoviePrefetch("Show.S01E02.mkv", "peek");
  f.requestMoviePrefetch("Show.S01E03.mkv", "peek");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].signal.aborted, false);
  f.calls[0].finish();
  await tick();
  assert.deepEqual(f.calls.map((call) => call.path), ["Show.S01E01.mkv", "Show.S01E03.mkv"]);
});

test("browsing episodes always leaves room for the one the show will play", async (t) => {
  const f = showFixture(t, Array.from({ length: 21 }, (_, i) => [`Show.S01E${String(i + 1).padStart(2, "0")}.mkv`]));
  for (let i = 1; i <= 20; i++) {
    f.requestMoviePrefetch(f.files[i].Path, "peek");
    f.calls.at(-1).finish();
    await tick();
  }
  assert.equal(f.calls.length, 11);
  f.requestMoviePrefetch(f.files[0].Path, "page");
  assert.deepEqual([f.calls.at(-1).path, f.calls.at(-1).windowBytes], [f.files[0].Path, 48 * MiB]);
});

test("an open show preloads its Play episode after the dwell, once, and cancels when left right away", (t) => {
  const vm = require("node:vm");
  const source = moduleSource("playback.js");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const calls = [];
  const ctx = vm.createContext({
    setTimeout, clearTimeout, Date, isLocalMovie: (m) => Boolean(m.local), isMovieMissing: () => false,
    lumex: { prefetchMovie: async (...args) => calls.push(args), cancelMoviePrefetch: async (p) => calls.push(["cancel", p]), prewarmStream: async () => {} },
  });
  vm.runInContext(source.slice(source.indexOf("const STREAM_PREWARM_INTERVAL_MS"), source.indexOf("function liveControllablePlayback")), ctx);
  const episode = (path, extra) => ({ path, isVideo: true, ...extra });
  ctx.syncShowPrefetch(episode("E1"));
  ctx.syncShowPrefetch(episode("E1"));
  t.mock.timers.tick(350);
  ctx.syncShowPrefetch(episode("E1"));
  t.mock.timers.tick(350);
  assert.deepEqual(calls, [["E1", "page"]]);
  ctx.syncShowPrefetch(null);
  assert.deepEqual(calls.splice(0), [["E1", "page"], ["cancel", "E1"]]);
  ctx.syncShowPrefetch(episode("E2"));
  t.mock.timers.tick(2000);
  ctx.syncShowPrefetch(null);
  assert.deepEqual(calls.splice(0), [["E2", "page"]], "a real visit keeps what it loaded");
  ctx.syncShowPrefetch(episode("E3", { local: true }));
  t.mock.timers.tick(2000);
  assert.deepEqual(calls, []);
});
