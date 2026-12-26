const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Module = require("node:module");
const vm = require("node:vm");
const { test } = require("node:test");
const { idleIpcModules } = require("./helpers/idle-ipc-modules.cjs");

const distRoot = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const queries = [];
const dialogs = [];
const settings = [];
let answers = [];
let displays = [];
const hdrPath = path.join(distRoot, "main/hdr.js");
const windowsModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(hdrPath, "utf8"), {
  exports: windowsModule.exports, module: windowsModule, process: { platform: "win32" }, Buffer,
  require: (request) => {
    if (request === "electron") return {
      shell: { openExternal: async (url) => settings.push(url) },
    };
    if (request === "./hdr-prompt") return { showHdrPrompt: async (_window, prompt) => {
      dialogs.push(prompt); return answers.shift() ?? prompt.cancelId;
    } };
    if (request === "./mac-hdr") return { macHdr: async () => null };
    if (request === "./windows-hdr") return { windowsHdr: async (_handle, target, mode) => {
      queries.push(mode ? `${target}:${mode}` : target);
      return displays.shift() ?? null;
    } };
    return require(request);
  },
}, { filename: hdrPath });
const { movieHdr, prepareHdrPlayback } = windowsModule.exports;

const off = { name: "HDR monitor", target: "123:0:1", supported: true, enabled: false };
const on = { ...off, enabled: true };
const window = { isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8) };
function reset(nextDisplays = [], nextAnswers = []) {
  queries.length = dialogs.length = settings.length = 0;
  displays = [...nextDisplays]; answers = [...nextAnswers];
}

test("HDR playback decisions", async (t) => {
  await t.test("uses probe metadata first and recognizes HDR release tags without treating 4K or 10-bit as HDR", () => {
    assert.equal(movieHdr("Film.HDR.mkv", { hdr: "SDR" }), null);
    assert.equal(movieHdr("Film.mkv", { hdr: "Dolby Vision" }), "Dolby Vision");
    for (const tag of ["HDR", "HDR10", "HDR10+", "HLG", "DV", "DoVi", "Dolby.Vision"]) {
      assert.equal(movieHdr(`Film.2026.${tag}.mkv`), tag.replace(".", " "));
    }
    for (const filename of ["Film.2160p.10bit.mkv", "Adventure.mkv", "Film.SDR.mkv"]) assert.equal(movieHdr(filename), null);
  });
  await t.test("SDR and already-enabled HDR start without a reminder or a settings change", async () => {
    reset([off]);
    assert.equal(await prepareHdrPlayback("Film.HDR.mkv", { hdr: "SDR" }, window), true);
    assert.deepEqual(queries, [undefined]);
    assert.equal(dialogs.length, 0);
    reset([on]);
    assert.equal(await prepareHdrPlayback("Film.mkv", null, window), true, "unprobed movies never guess SDR");
    assert.deepEqual(queries, []);
    reset([on]);
    assert.equal(await prepareHdrPlayback("Film.mkv", { hdr: "HDR10" }, window), true);
    assert.deepEqual(queries, [undefined]);
    assert.equal(dialogs.length, 0);
  });
  await t.test("probed SDR on an HDR display offers Disable HDR & play, Play anyway silences for the session, and failed disable falls back to settings", async () => {
    windowsModule.exports.resetSdrOnHdrWarning();
    reset([on], [2]);
    assert.equal(await prepareHdrPlayback("Film.mkv", { hdr: "SDR" }, window), false, "cancel stops playback");
    assert.equal(dialogs[0].format, "SDR");
    assert.equal(dialogs[0].buttons[0], "Disable HDR & play");
    assert.match(dialogs[0].detail, /HDR monitor/);
    // Disable HDR & play succeeds
    reset([on, off], [0]);
    assert.equal(await prepareHdrPlayback("Film.mkv", { hdr: "SDR" }, window), true);
    assert.deepEqual(queries, [undefined, `${on.target}:disable`]);
    assert.deepEqual(settings, []);
    // Failed disable falls back to Open display settings -> Ready to play?
    reset([on, on], [0, 0, 0]);
    assert.equal(await prepareHdrPlayback("Film.mkv", { hdr: "SDR" }, window), true);
    assert.match(dialogs[1].message, /didn't confirm/);
    assert.deepEqual(settings, ["ms-settings:display"]);
    assert.equal(dialogs[2].message, "Ready to play?");
    // Play anyway silences for the rest of the session
    reset([on], [1]);
    assert.equal(await prepareHdrPlayback("Film.mkv", { hdr: "SDR" }, window), true);
    assert.deepEqual(queries, [undefined], "Play anyway never changes HDR");
    reset([on]);
    assert.equal(await prepareHdrPlayback("Other.mkv", { hdr: "SDR" }, window), true);
    assert.deepEqual(dialogs, [], "acknowledged for the rest of the session");
    assert.deepEqual(queries, []);
    windowsModule.exports.resetSdrOnHdrWarning();
  });
  await t.test("SDR native output never prompts to enable display HDR", async () => {
    reset([off]);
    assert.equal(await prepareHdrPlayback("Film.HDR.mkv", { hdr: "HDR10" }, window, "sdr"), true);
    assert.deepEqual(queries, []);
    assert.deepEqual(dialogs, []);
    assert.deepEqual(settings, []);
  });
  await t.test("cancel and play anyway never change HDR", async () => {
    for (const [answer, expected] of [[2, false], [1, true]]) {
      reset([off], [answer]);
      assert.equal(await prepareHdrPlayback("Film.HDR.mkv", null, window), expected);
      assert.deepEqual(queries, [undefined]);
      assert.match(dialogs[0].detail, /HDR monitor/);
      assert.match(dialogs[0].detail, /another display/);
      assert.deepEqual(settings, []);
    }
  });
  await t.test("enables exactly the target shown in the prompt and checks the result", async () => {
    reset([off, on], [0]);
    assert.equal(await prepareHdrPlayback("Film.HDR.mkv", null, window), true);
    assert.deepEqual(queries, [undefined, off.target]);
    assert.deepEqual(settings, []);
  });
  await t.test("a failed enable offers a fallback and respects cancellation", async () => {
    reset([off, null], [0, 2]);
    assert.equal(await prepareHdrPlayback("Film.HDR.mkv", null, window), false);
    assert.match(dialogs[1].message, /didn't confirm/);
    assert.deepEqual(settings, []);
  });
  await t.test("unknown or unsupported displays offer settings and wait for the user before playing", async () => {
    for (const status of [null, { ...off, supported: false }]) {
      reset([status], [0, 1]);
      assert.equal(await prepareHdrPlayback("Film.HDR.mkv", null, window), false);
      assert.equal(dialogs[0].buttons[0], "Open display settings");
      assert.deepEqual(settings, ["ms-settings:display"]);
      assert.deepEqual(queries, [undefined]);
    }
    reset([null], [0, 0]);
    assert.equal(await prepareHdrPlayback("Film.HDR.mkv", null, window), true);
  });
});

test("Drive playback checks HDR before opening a movie stream or player and respects cancellation", async () => {
  const handlers = new Map();
  const events = [];
  let allowPlayback = false;
  let safeMedia = true;
  let onPlayerLoaded;
  let progress = null;
  let startPosition;
  let resumeChoice = 0;
  const prefetchStarts = [];
  let launchedSubtitles;
  let destroyed = false;
  const playbackWindow = { ...window, isDestroyed: () => destroyed, minimize: () => events.push("minimize") };
  const item = { Path: "Film.mkv", Name: "Film.mkv", Size: 100, ModTime: "v1" };
  const file = { path: item.Path, name: item.Name, meta: { hdr: "HDR10" }, isVideo: true };
  const idle = idleIpcModules();
  const mocks = {
    "./native-mac-player": { usesNativeMacPlayer: () => false },
    // The Windows broker checks the header on the bytes mpv reads; windows-media-broker.cjs covers it.
    "./windows-player": { usesWindowsPlayerSandbox: () => false, nativeWindowsPlayer: () => ({ executable: "fixture-player", library: "fixture-library" }) },
    "./media-safety": { assertMediaSource: async (url, name) => {
      events.push("header");
      assert.equal(url, "http://fixture/movie");
      assert.equal(name, item.Name);
      if (!safeMedia) throw new Error("File blocked: invalid video header");
    } },
    "./playback-trace": { tracePlayback: () => {}, markPlaybackRequested: () => {} },
    "./drive-request-trace": { traceDrivePlayConfirmed: () => {} },
    "./cloud-sync": { getProgress: () => progress },
    "./remote-host": idle["./remote-host"],
    "./windows-hdr": idle["./windows-hdr"],
    "./mac-hdr": idle["./mac-hdr"],
    "./playback-prefetch": { ...idle["./playback-prefetch"], requestMoviePrefetch: (_path, _priority, start) => prefetchStarts.push(start) },
    "./resume-position": require(path.join(distRoot, "main/resume-position.js")),
    "./hdr-prompt": { showHdrPrompt: async (_window, options) => {
      events.push("resume");
      assert.match(options.detail, /0:02:00/);
      return resumeChoice;
    } },
    electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler) } },
    "./config": { getResolvedBins: () => ({ rclone: null, ffprobe: null }) },
    "./store": { getLibrarySnapshot: () => ({ files: [item, { Path: "Film.en.srt", Name: "Film.en.srt", Size: 10 }, { Path: "Other.srt", Name: "Other.srt", Size: 10 }] }), getLocalLibraryEntry: () => null, upsertLibraryItem: () => item, getOverride: () => null },
    "./rclone": {
      verifyRemoteFile: async () => ({ status: "ok", info: item }),
      allowPlaybackPrefetch: () => {},
      // The server may start during the prompts; a movie URL is only requested after confirmation.
      ensureStreamServer: async (relPath) => {
        assert.equal(relPath, "");
        events.push("server");
        return { ok: true };
      },
      createPlayerStreams: () => ({
        register(relPath) {
          if (relPath !== item.Path) return `http://fixture/sub/${relPath}`;
          events.push("stream");
          return "http://fixture/movie";
        },
        release: () => events.push("release"),
      }),
    },
    "./sidecar-subtitles": require(path.join(distRoot, "main/sidecar-subtitles.js")),
    "./media": {
      buildLibraryFilePayload: () => ({ file }),
      getMovieAudioLanguage: async () => "fr",
      getPlaybackAudioLanguage: async () => "fr",
      resolveDisplay: (moviePath, name) => {
        assert.equal(moviePath, item.Path);
        assert.equal(name, item.Name);
        return { title: "Film" };
      },
    },
    "./hdr": { ...idle["./hdr"], prepareHdrPlayback: async (name, meta) => {
      events.push("hdr"); assert.equal(name, item.Name); assert.equal(meta.hdr, "HDR10"); return allowPlayback;
    } },
    "./web-share": { setWebShareStateListener() {} },
    "./web-share-host": { initWebShareTrust() {} },
    "../shared/web-share-protocol": { WEB_SHARE_IPC: { getState: "lumex:webShare:getState", setRunning: "lumex:webShare:setRunning", newPairingCode: "lumex:webShare:newPairingCode", revokeDevice: "lumex:webShare:revokeDevice", stateEvent: "lumex:webShare:state" } },
    "./player": { prestartWindowsPlayer: () => events.push("prestart"), discardPrestartedPlayer: () => events.push("discard"), launchPlayer: async (_url, _path, title, onLoaded, start, audioLanguage, subtitles, sourceCheck) => {
      launchedSubtitles = subtitles;
      // The player may start during the header check but gets the URL only once it passes.
      try { await sourceCheck; } catch (error) { return { ok: false, error: error.message }; }
      assert.equal(title, "Film");
      assert.equal(audioLanguage, "fr");
      onPlayerLoaded = onLoaded;
      startPosition = start;
      events.push("player");
      return { ok: true };
    } },
  };
  const mainDir = path.join(distRoot, "main");
  const ipcSubdir = path.join(mainDir, "ipc") + path.sep;
  const loaded = new Map();
  const loadCompiled = (targetFile) => {
    if (loaded.has(targetFile)) return loaded.get(targetFile);
    const mod = new Module(targetFile, module);
    mod.filename = targetFile;
    loaded.set(targetFile, mod.exports);
    mod.require = (request) => {
      if (request in mocks) return mocks[request];
      if (request.startsWith(".")) {
        const resolved = path.resolve(path.dirname(targetFile), request);
        const relFromMain = path.relative(mainDir, resolved).replace(/\\/g, "/");
        const mockKey = relFromMain.startsWith(".") ? relFromMain : `./${relFromMain}`;
        if (mockKey in mocks) return mocks[mockKey];
        const withExt = resolved.endsWith(".js") ? resolved : `${resolved}.js`;
        if (withExt.startsWith(ipcSubdir) && fs.existsSync(withExt)) return loadCompiled(withExt);
        return {};
      }
      return require(request);
    };
    mod._compile(fs.readFileSync(targetFile, "utf8"), targetFile);
    loaded.set(targetFile, mod.exports);
    return mod.exports;
  };
  loadCompiled(path.join(mainDir, "ipc.js")).registerIpcHandlers(() => playbackWindow);
  const play = handlers.get("lumex:playMovie");
  assert.equal((await play({ sender: { send: () => {} } }, item.Path)).cancelled, true);
  assert.deepEqual(events, ["prestart", "server", "hdr", "discard"]);
  assert.equal(onPlayerLoaded, undefined);
  events.length = 0; allowPlayback = true;
  assert.equal((await play({ sender: { send: () => {} } }, item.Path)).ok, true);
  assert.deepEqual(events, ["prestart", "server", "hdr", "server", "stream", "header", "player"]);
  events.length = 0; safeMedia = false;
  const blocked = await play({ sender: { send: () => {} } }, item.Path);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /File blocked/);
  assert.deepEqual(events, ["prestart", "server", "hdr", "server", "stream", "header", "release", "discard"], "invalid files lose their URLs and never reach the player");
  assert.equal(onPlayerLoaded, undefined, "Lumex stays open when mpv loads");
  events.length = 0; safeMedia = true;
  progress = { positionSec: 120, durationSec: 1000, watched: true };
  assert.equal((await play({ sender: { send: () => {} } }, item.Path)).ok, true);
  assert.deepEqual(events, ["prestart", "server", "resume", "hdr", "server", "stream", "header", "player"]);
  assert.equal(startPosition, 110, "the prompt shows the saved point; playback rewinds 10 s");
  // Sidecar subtitles come from the library snapshot and stream through the loopback proxy.
  assert.deepEqual(launchedSubtitles, [{ url: "http://fixture/sub/Film.en.srt", name: "Film.en.srt", title: "English", lang: "en" }]);
  prefetchStarts.length = 0;
  resumeChoice = 1;
  assert.equal((await play({ sender: { send: () => {} } }, item.Path)).ok, true);
  assert.equal(startPosition, 0);
  assert.deepEqual(prefetchStarts, [110, 0], "Start from beginning retargets the predicted resume prefetch");
});

function macFixture({ version = "24.0.0", failOpen = false, display = null } = {}) {
  const prompts = [];
  const links = [];
  const pending = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(hdrPath, "utf8"), {
    exports: module.exports, module, process: { platform: "darwin" },
    require: (request) => {
      if (request === "electron") return {
        shell: { openExternal: async (url) => {
          links.push(url);
          if (failOpen) throw new Error("Cannot open settings");
        } },
      };
      if (request === "./hdr-prompt") return { showHdrPrompt: (_window, prompt) => {
        prompts.push(prompt);
        return new Promise((resolve) => pending.push(resolve));
      } };
      if (request === "node:os") return { release: () => version };
      if (request === "./mac-hdr") return { macHdr: async () => display };
      if (request === "./windows-hdr") return { windowsHdr: () => { throw new Error("Mac must not query Windows HDR"); } };
      throw new Error(`Unexpected Mac dependency: ${request}`);
    },
  }, { filename: hdrPath });
  return { prepare: module.exports.prepareHdrPlayback, prompts, links, answer: (choice) => pending.shift()(choice) };
}

test("Mac reminder opens Displays and waits for explicit playback confirmation", async () => {
  const fixture = macFixture();
  let settled = false;
  const result = fixture.prepare("Film.mkv", { hdr: "HDR10" }, window).then((value) => { settled = true; return value; });
  await new Promise(setImmediate);
  assert.equal(fixture.prompts[0].buttons[0], "Open Displays settings");
  assert.match(fixture.prompts[0].detail, /external HDR display/);
  await new Promise(setImmediate);
  fixture.answer(0);
  await new Promise(setImmediate);
  assert.deepEqual(fixture.links, ["x-apple.systempreferences:com.apple.Displays-Settings.extension"]);
  assert.equal(fixture.prompts[1].message, "Ready to play?");
  assert.equal(settled, false, "Opening settings must not start playback");
  await new Promise(setImmediate);
  fixture.answer(0);
  assert.equal(await result, true);
});

test("Mac SDR bypasses the reminder; Play and Cancel do not open settings", async () => {
  const fixture = macFixture();
  assert.equal(await fixture.prepare("Film.HDR.mkv", { hdr: "SDR" }, null), true);
  assert.equal(fixture.prompts.length, 0);
  for (const [choice, expected] of [[1, true], [2, false]]) {
    const result = fixture.prepare("Film.HDR.mkv", null, window);
    await new Promise(setImmediate);
    fixture.answer(choice);
    assert.equal(await result, expected);
  }
  assert.deepEqual(fixture.links, []);
});

test("Mac supports cancellation after opening Displays settings", async () => {
  const fixture = macFixture();
  const result = fixture.prepare("Film.DV.mkv", null, window);
  await new Promise(setImmediate);
  fixture.answer(0);
  await new Promise(setImmediate);
  assert.deepEqual(fixture.links, ["x-apple.systempreferences:com.apple.Displays-Settings.extension"]);
  fixture.answer(1);
  assert.equal(await result, false);
});

test("Mac settings launch failure gives manual instructions and still allows cancellation", async () => {
  const fixture = macFixture({ failOpen: true });
  const result = fixture.prepare("Film.HDR.mkv", null, window);
  await new Promise(setImmediate);
  fixture.answer(0);
  await new Promise(setImmediate);
  assert.match(fixture.prompts[1].detail, /couldn't open Displays settings/);
  fixture.answer(1);
  assert.equal(await result, false);
});

test("Mac skips prompts for SDR, automatic built-in, and active HDR displays", async () => {
  for (const display of [
    { name: "SDR", supported: false, automatic: false, active: false },
    { name: "Built-in", supported: true, automatic: true, active: false },
    { name: "HDR", supported: true, automatic: false, active: true },
  ]) {
    const fixture = macFixture({ display });
    assert.equal(await fixture.prepare("Film.HDR.mkv", null, window), true);
    assert.equal(fixture.prompts.length, 0);
  }
});
test("Mac warns about probed SDR only on an external display with HDR switched on", async () => {
  for (const display of [
    { name: "Built-in", supported: true, automatic: true, active: true },
    { name: "SDR", supported: false, automatic: false, active: false },
    null,
  ]) {
    const fixture = macFixture({ display });
    assert.equal(await fixture.prepare("Film.mkv", { hdr: "SDR" }, window), true);
    assert.equal(fixture.prompts.length, 0);
  }
  const fixture = macFixture({ display: { name: "External HDR", supported: true, automatic: false, active: true } });
  const result = fixture.prepare("Film.mkv", { hdr: "SDR" }, window);
  await new Promise(setImmediate);
  assert.match(fixture.prompts[0].detail, /External HDR/);
  assert.equal(fixture.prompts[0].buttons[0], "Open Displays settings");
  fixture.answer(0);
  await new Promise(setImmediate);
  assert.deepEqual(fixture.links, ["x-apple.systempreferences:com.apple.Displays-Settings.extension"]);
  fixture.answer(0);
  assert.equal(await result, true);
});
test("Mac inactive external HDR display offers settings", async () => {
  const fixture = macFixture({ display: { name: "External HDR", supported: true, automatic: false, active: false } });
  const result = fixture.prepare("Film.HDR.mkv", null, window);
  await new Promise(setImmediate);
  assert.match(fixture.prompts[0].detail, /External HDR/);
  fixture.answer(2);
  assert.equal(await result, false);
});

test("Windows HDR status query caches results, deduplicates concurrent calls, and invalidates cleanly", async () => {
  const winHdrPath = path.join(distRoot, "main/windows-hdr.js");
  let spawns = 0;
  let pendingCallbacks = [];
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(winHdrPath, "utf8"), {
    exports: mod.exports, module: mod, process: { platform: "win32", env: { SystemRoot: "C:\\Windows" } }, Buffer, Date,
    require: (request) => {
      if (request === "node:child_process") return {
        execFile: (_bin, _args, _opts, cb) => {
          spawns += 1;
          pendingCallbacks.push(cb);
        },
      };
      if (request === "./playback-trace") return { tracePlayback: () => {} };
      if (request === "./windows-tools") return require(path.join(distRoot, "main/windows-tools.js"));
      return require(request);
    },
  }, { filename: winHdrPath });

  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(42n);
  // Concurrent calls share a single PowerShell invocation.
  const first = mod.exports.windowsHdr(handle);
  const second = mod.exports.windowsHdr(handle);
  assert.equal(spawns, 1, "concurrent queries deduplicate");
  pendingCallbacks.shift()(null, JSON.stringify({ name: "OLED", target: "1:0:2", supported: true, enabled: true }));
  assert.deepEqual({ ...(await first) }, { name: "OLED", target: "1:0:2", supported: true, enabled: true });
  assert.deepEqual({ ...(await second) }, { name: "OLED", target: "1:0:2", supported: true, enabled: true });

  // Cached hit returns immediately without spawning PowerShell.
  const cached = await mod.exports.windowsHdr(handle);
  assert.equal(spawns, 1);
  assert.equal(cached.enabled, true);

  // Invalidation forces a fresh check on the next query.
  mod.exports.invalidateWindowsHdrCache();
  const afterInvalidate = mod.exports.windowsHdr(handle);
  assert.equal(spawns, 2);
  pendingCallbacks.shift()(null, JSON.stringify({ name: "OLED", target: "1:0:2", supported: true, enabled: false }));
  assert.equal((await afterInvalidate).enabled, false);
});

test("Windows HDR cache serves stale enabled status while revalidating, blocks when off/cold, and guards hard invalidation", async () => {
  const winHdrPath = path.join(distRoot, "main/windows-hdr.js");
  let now = 1_000_000;
  let spawns = 0;
  const pendingCallbacks = [];
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(winHdrPath, "utf8"), {
    exports: mod.exports, module: mod, process: { platform: "win32", env: { SystemRoot: "C:\\Windows" } }, Buffer,
    Date: { now: () => now },
    require: (request) => {
      if (request === "node:child_process") return {
        execFile: (_bin, _args, _opts, cb) => {
          spawns += 1;
          pendingCallbacks.push(cb);
        },
      };
      if (request === "./playback-trace") return { tracePlayback: () => {} };
      if (request === "./windows-tools") return require(path.join(distRoot, "main/windows-tools.js"));
      return require(request);
    },
  }, { filename: winHdrPath });

  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(99n);
  const oledOn = JSON.stringify({ name: "OLED", target: "1:0:2", supported: true, enabled: true });
  const oledOff = JSON.stringify({ name: "OLED", target: "1:0:2", supported: true, enabled: false });
  const secondOff = JSON.stringify({ name: "Side monitor", target: "1:0:3", supported: false, enabled: false });

  // Focus on a cold cache warms it in the background.
  mod.exports.invalidateWindowsHdrCache(handle, { fromFocus: true });
  assert.equal(spawns, 1, "cold focus triggers background prewarm");
  pendingCallbacks.shift()(null, oledOn);
  await new Promise(setImmediate);

  // Focus after the minimum interval refreshes in the background without blocking an immediate HDR Play.
  now += 10_000;
  mod.exports.invalidateWindowsHdrCache(handle, { fromFocus: true });
  assert.equal(spawns, 2, "focus after 5 s starts background refresh");
  const playDuringFocusRefresh = await mod.exports.windowsHdr(handle, undefined, undefined, { allowStaleEnabled: true });
  assert.equal(playDuringFocusRefresh.enabled, true, "Play returns cached enabled status immediately");
  assert.equal(spawns, 2, "Play deduplicates with the in-flight focus refresh");
  pendingCallbacks.shift()(null, oledOn);
  await new Promise(setImmediate);

  // After the 30 s fresh TTL expires, HDR Play still returns cached enabled status immediately and revalidates.
  now += 120_000;
  const playAfterTtl = await mod.exports.windowsHdr(handle, undefined, undefined, { allowStaleEnabled: true });
  assert.equal(playAfterTtl.enabled, true, "stale enabled cache still avoids blocking Play");
  assert.equal(spawns, 3, "stale hit kicks off background revalidation");
  // Revalidation discovers HDR is now off; subsequent Play sees off and prompts.
  pendingCallbacks.shift()(null, oledOff);
  await new Promise(setImmediate);
  const afterRevalidate = await mod.exports.windowsHdr(handle, undefined, undefined, { allowStaleEnabled: true });
  assert.equal(afterRevalidate.enabled, false, "background revalidation updates cache to off");
  assert.equal(spawns, 3);

  // When cached status is off and stale (> 5 s), Play blocks on a fresh query rather than returning stale off.
  now += 10_000;
  let resolved = false;
  const playWhenStaleOff = mod.exports.windowsHdr(handle, undefined, undefined, { allowStaleEnabled: true }).then((value) => {
    resolved = true;
    return value;
  });
  await new Promise(setImmediate);
  assert.equal(resolved, false, "stale disabled status blocks Play to check current state");
  assert.equal(spawns, 4);
  pendingCallbacks.shift()(null, oledOn);
  assert.equal((await playWhenStaleOff).enabled, true);

  // Hard invalidation (display change / monitor move) drops the cache, starts a fresh query, and ignores late replies.
  now += 10_000;
  mod.exports.invalidateWindowsHdrCache(handle, { fromFocus: true });
  assert.equal(spawns, 5);
  const oldReply = pendingCallbacks.shift();
  mod.exports.invalidateWindowsHdrCache(handle);
  assert.equal(spawns, 6, "hard invalidation immediately prewarms the new display");
  const newReply = pendingCallbacks.shift();
  // Late reply from the pre-invalidation query must not repopulate the cache.
  oldReply(null, oledOn);
  await new Promise(setImmediate);
  let movedResolved = false;
  const playAfterMove = mod.exports.windowsHdr(handle, undefined, undefined, { allowStaleEnabled: true }).then((value) => {
    movedResolved = true;
    return value;
  });
  await new Promise(setImmediate);
  assert.equal(movedResolved, false, "Play blocks after hard invalidation until the new display responds");
  newReply(null, secondOff);
  assert.equal((await playAfterMove).name, "Side monitor");
  assert.equal((await playAfterMove).enabled, false);
});

test("macOS HDR status query caches results, deduplicates concurrent calls, and invalidates cleanly", async () => {
  const macHdrPath = path.join(distRoot, "main/mac-hdr.js");
  let spawns = 0;
  let pendingCallbacks = [];
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(macHdrPath, "utf8"), {
    exports: mod.exports, module: mod, process: { platform: "darwin" }, Date,
    require: (request) => {
      if (request === "node:child_process") return {
        execFile: (_bin, _args, _opts, cb) => {
          spawns += 1;
          pendingCallbacks.push(cb);
        },
      };
      if (request === "./playback-trace") return { tracePlayback: () => {} };
      if (request === "electron") return {
        screen: {
          getDisplayMatching: () => ({ id: 7 }),
          getPrimaryDisplay: () => ({ id: 7 }),
        },
      };
      return require(request);
    },
  }, { filename: macHdrPath });

  const win = { isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }) };
  const first = mod.exports.macHdr(win);
  const second = mod.exports.macHdr(win);
  assert.equal(spawns, 1, "concurrent macOS queries deduplicate");
  pendingCallbacks.shift()(null, JSON.stringify({ name: "Built-in Retina", supported: true, automatic: true, active: true }));
  assert.deepEqual({ ...(await first) }, { name: "Built-in Retina", supported: true, automatic: true, active: true });
  assert.deepEqual({ ...(await second) }, { name: "Built-in Retina", supported: true, automatic: true, active: true });

  const cached = await mod.exports.macHdr(win);
  assert.equal(spawns, 1, "cached macOS hit avoids osascript spawn");
  assert.equal(cached.active, true);

  mod.exports.invalidateMacHdrCache();
  const afterInvalidate = mod.exports.macHdr(win);
  assert.equal(spawns, 2);
  pendingCallbacks.shift()(null, JSON.stringify({ name: "Built-in Retina", supported: true, automatic: true, active: false }));
  assert.equal((await afterInvalidate).active, false);
});
