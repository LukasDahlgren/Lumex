const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { test } = require("node:test");
const { fakeWindowsPlayer } = require("./helpers/fake-windows-player.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const turn = () => new Promise(setImmediate);
async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Fixture condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fixture(t, options = {}) {
  const records = [];
  const saves = [];
  const windowsPlayer = fakeWindowsPlayer(dist, {
    spawnError: options.spawnError,
    onCommand(command, record, request) {
      options.onCommand?.(command, record);
      if (options.tracks && command[0] === "get_property" && command[1] === "track-list") {
        record.pipe.reply(request, options.tracks);
        return true;
      }
      if (command[0] !== "loadfile") return false;
      // The movie loads; the reply is split across writes and follows unrelated output.
      record.event([
        "null", '{"event":"idle"}', '{"event":"start-file"}', '{"event":"file-loaded"}',
        '{"event":"property-change","name":"duration","data":300}',
        '{"event":"property-change","name":"playback-time","data":42}', "",
      ].join("\n"));
      const reply = JSON.stringify({ request_id: request.request_id, error: "success", data: true }) + "\n";
      record.event(reply.slice(0, 12));
      record.event(reply.slice(12));
      return true;
    },
  });
  const filename = path.join(dist, "main/player.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    ...(options.settings ? { "./movie-playback-settings": {
      ...require(path.join(dist, "main/movie-playback-settings.js")),
      readMoviePlaybackSettings: () => ({ ...options.settings }),
      saveMoviePlaybackSettings: (_, patch) => Object.assign(options.settings, patch),
    } } : {}),
    ...(options.native ? { "./native-mac-player": options.native } : {}),
    "./windows-player": options.native ? { usesWindowsPlayerSandbox: () => false } : windowsPlayer.module,
    "./player-focus": { focusPlayerWindow: (pid) => { options.onFocus?.(pid); } },
    "./cloud-sync": {
      getProgress: () => options.previous || null,
      recordPlayback: (...args) => { records.push(args); return "session"; },
      savePlaybackProgress: (...args) => saves.push(args),
    },
  };
  instance.require = (request) => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const player = instance.exports;
  const players = windowsPlayer.players;
  const loads = (record) => record.commands.filter((command) => command[0] === "loadfile").map((command) => command[1]);
  // A movie is ready once its loadfile has been answered and the player reports it loaded.
  const ready = (record) => until(() => loads(record).length > 0 && player.getActivePlayback()[0]?.controllable);
  t.after(() => {
    player.stopAllPlayers();
    windowsPlayer.cleanup();
  });
  return { player, players, records, saves, ready, loads };
}

test("playback buffers scale with installed RAM and stay within the player caps", () => {
  const { playbackMemoryPlan } = require(path.join(dist, "main/playback-memory.js"));
  const GiB = 1024 ** 3;
  assert.deepEqual(playbackMemoryPlan(8 * GiB, "win32"),
    { forwardMiB: 192, backMiB: 96, readaheadSecs: 30, windowsPlayerLimitMiB: 4096 });
  // Macs and PCs report a little less than the installed size.
  assert.equal(playbackMemoryPlan(15.8 * GiB, "win32").backMiB, 128);
  assert.equal(playbackMemoryPlan(31.8 * GiB, "win32").backMiB, 128);
  // Macs keep ample room in the 4 GiB player RSS budget beside the lean in-player buffers.
  const { MAC_WORKER_MEMORY_MIB } = require(path.join(dist, "main/mac-worker-limits.js"));
  for (const gib of [8, 16, 32, 64]) {
    const mac = playbackMemoryPlan(gib * GiB, "darwin");
    assert.ok(mac.forwardMiB + mac.backMiB + 1536 <= MAC_WORKER_MEMORY_MIB.player, `${gib} GB Mac`);
  }
  assert.equal(playbackMemoryPlan(15.8 * GiB, "darwin").backMiB, 128);
  assert.equal(playbackMemoryPlan(64 * GiB, "darwin").backMiB, 128);
  for (const gib of [8, 16, 32, 64]) {
    const plan = playbackMemoryPlan(gib * GiB, "win32");
    // The native players accept 192-1024 MiB ahead, 96-1024 MiB back, 30-120 s and a 4-6 GiB Windows cap.
    assert.ok(plan.forwardMiB >= 192 && plan.forwardMiB <= 1024);
    assert.ok(plan.backMiB >= 96 && plan.backMiB <= 1024);
    assert.ok(plan.readaheadSecs >= 30 && plan.readaheadSecs <= 120);
    assert.ok(plan.windowsPlayerLimitMiB >= 4096 && plan.windowsPlayerLimitMiB <= 6144);
    // Buffers leave at least 3 GiB of the Windows cap for decoding and video output.
    assert.ok(plan.windowsPlayerLimitMiB - plan.forwardMiB - plan.backMiB >= 3072);
  }
  const { prefetchMemoryPlan } = require(path.join(dist, "main/playback-memory.js"));
  assert.deepEqual(prefetchMemoryPlan(8 * GiB), { budgetMiB: 160, windowMiB: 64, continueCount: 1, favoriteCount: 2 });
  assert.deepEqual(prefetchMemoryPlan(15.8 * GiB), { budgetMiB: 384, windowMiB: 64, continueCount: 3, favoriteCount: 4 });
  assert.deepEqual(prefetchMemoryPlan(31.8 * GiB), { budgetMiB: 512, windowMiB: 64, continueCount: 3, favoriteCount: 6 });
});

test("starts no player until playback is requested", async (t) => {
  const f = fixture(t, { previous: { positionSec: 42, watched: false } });
  await turn();
  assert.equal(f.players.length, 0);
  const result = await f.player.launchPlayer("http://127.0.0.1:41234/stream/token/movie.mkv", "movie", "Movie");
  assert.equal(result.ok, true, result.error);
  assert.equal(f.players.length, 1);
  const { args } = f.players[0];
  assert.ok(!args.some((arg) => arg.includes("token")), "stream tokens stay out of argv");
  assert.deepEqual(f.loads(f.players[0]), ["http://127.0.0.1:41234/stream/token/movie.mkv"]);
  assert.ok(args.includes("--start=32"), "resume starts 10 s before the saved point");
  assert.ok(args.includes("--alang=en"));
  for (const option of ["config", "load-scripts", "ytdl", "access-references", "load-unsafe-playlists", "sub-auto", "audio-file-auto", "cover-art-auto"]) {
    assert.ok(args.includes(`--${option}=no`), option);
  }
  const memory = require(path.join(dist, "main/playback-memory.js")).playbackMemoryPlan();
  for (const option of ["--hwdec=auto-safe", "--cache=yes", "--cache-on-disk=no", `--cache-secs=${memory.readaheadSecs}`,
    `--demuxer-max-bytes=${memory.forwardMiB}MiB`, `--demuxer-max-back-bytes=${memory.backMiB}MiB`, "--demuxer-donate-buffer=no", "--stream-buffer-size=512KiB",
    `--demuxer-readahead-secs=${memory.readaheadSecs}`,
    "--demuxer-mkv-subtitle-preroll=yes", "--demuxer-mkv-subtitle-preroll-secs=4", "--demuxer-mkv-subtitle-preroll-secs-index=4", "--sub-font=Lumex Subtitles",
    "--secondary-sub-pos=100", "--secondary-sub-ass-override=scale"]) {
    assert.ok(args.includes(option), option);
  }
  // These apply after every seek and subtitle switch, not just start-up, and lengthen each stall.
  assert.ok(!args.some((arg) => arg.startsWith("--cache-pause-initial") || arg.startsWith("--cache-pause-wait")));
  assert.ok(args.some((arg) => arg.startsWith("--sub-fonts-dir=") && arg.endsWith(path.join("assets", "fonts"))));
  await f.ready(f.players[0]);
  assert.equal(f.players.length, 1, "no spare player is started");
  await until(() => f.records.length === 1);
});

test("reused player applies the next movie's audio language before loading", async (t) => {
  const f = fixture(t);
  const french = "http://127.0.0.1:41234/stream/token/french.mkv";
  const english = "http://127.0.0.1:41234/stream/token/english.mkv";
  assert.equal((await f.player.launchPlayer(french, "french", "French", undefined, 0, "fr")).ok, true);
  const proc = f.players[0];
  assert.ok(proc.args.includes("--alang=fr"));
  await f.ready(proc);
  assert.equal((await f.player.launchPlayer(english, "english", "English")).ok, true);
  assert.equal(f.players.length, 1);
  const load = proc.commands.findIndex((command) => command[0] === "loadfile" && command[1] === english);
  const before = proc.commands.slice(proc.commands.findIndex((command) => command[0] === "stop"), load);
  for (const command of [
    ["set_property", "options/alang", "en"],
    ["set_property", "options/aid", "auto"],
    ["set_property", "options/secondary-sid", "no"],
    ["set_property", "options/sid", "auto"],
    ["set_property", "options/sub-visibility", true],
    ["set_property", "options/secondary-sub-visibility", false],
    // Cleared before loading: the player holds the new movie paused until it can play smoothly.
    ["set_property", "pause", false],
    ["set_property", "user-data/lumex-settings-pending", true],
  ]) assert.ok(before.some((sent) => JSON.stringify(sent) === JSON.stringify(command)), JSON.stringify(command));
  assert.ok(!proc.commands.slice(load).some((command) => command[1] === "pause"), "nothing unpauses after loadfile");
  // The secondary slot is freed before sid=auto, which could otherwise pick the track it holds.
  const index = (name) => before.findIndex((sent) => sent[0] === "set_property" && sent[1] === name);
  assert.ok(index("options/secondary-sid") < index("options/sid"));
});

test("a reused player gets no URL until the header check passes, and a play from the start does not seek", async (t) => {
  const f = fixture(t);
  const resumed = "http://127.0.0.1:41234/stream/token/resumed.mkv";
  const blocked = "http://127.0.0.1:41234/stream/token/blocked.mkv";
  assert.equal((await f.player.launchPlayer(resumed, "resumed", "Resumed", undefined, 120)).ok, true);
  const proc = f.players[0];
  assert.ok(proc.args.includes("--start=120"));
  await f.ready(proc);
  const rejected = await f.player.launchPlayer(blocked, "blocked", "Blocked", undefined, 0, "en", [],
    Promise.reject(new Error("File blocked: invalid video header")));
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /File blocked/);
  assert.ok(!proc.commands.some((command) => command.includes(blocked)), "the blocked URL never reaches the player");
  assert.equal(f.players.length, 1);
  assert.equal((await f.player.launchPlayer(blocked, "blocked", "Blocked", undefined, 0, "en", [], Promise.resolve())).ok, true);
  const load = proc.commands.findIndex((command) => command[0] === "loadfile" && command[1] === blocked);
  assert.ok(load > 0);
  assert.ok(proc.commands.slice(0, load).some((command) => command[1] === "options/start" && command[2] === "none"),
    "a play from the start clears the previous resume position instead of seeking to 0");
});

test("stream ownership follows the movie through reuse, end-file and shutdown", async t => {
  const f = fixture(t);
  const released = [];
  const open = name => f.player.launchPlayer(`http://127.0.0.1:41234/stream/${name}`, name, name,
    undefined, 0, "en", [], undefined, () => released.push(name));
  assert.ok((await open("first")).ok);
  assert.deepEqual(released, []);
  assert.ok((await open("second")).ok);
  assert.equal(f.players.length, 1);
  assert.deepEqual(released, ["first"]);
  f.players[0].event({ event: "end-file", reason: "eof" });
  await until(() => released.length === 2);
  assert.ok((await open("third")).ok);
  f.player.stopAllPlayers();
  assert.deepEqual(released, ["first", "second", "third"]);
});

test("the macOS helper keeps URLs across a warm-load retry and retires them on reuse and exit", {
  skip: process.platform === "win32",
}, async t => {
  const sessions = [];
  const released = [];
  class Session extends require("node:events").EventEmitter {
    exitCode = null;
    signalCode = null;
    constructor() {
      super();
      this.pid = 100 + sessions.push(this);
      queueMicrotask(() => this.emit("spawn"));
    }
    unref() {}
    observe(observer) { this.observer = observer; observer.ready(); return () => {}; }
    async getStats() { return { "hwdec-current": "videotoolbox" }; }
    async setVideoQuality() {}
    async setSkipPrompt() {}
    async setUpNext() {}
    async setUpNextPoster() {}
    async stop() {}
    async load() { if (this === sessions[0]) throw new Error("warm load failed"); }
    kill() { this.exitCode = 0; this.emit("exit", 0, null); }
  }
  const { player } = fixture(t, { native: {
    usesNativeMacPlayer: () => true, nativeMacPlayerPath: () => process.execPath, NativePlayerSession: Session,
  } });
  const open = name => player.launchPlayer(`http://127.0.0.1:41234/stream/${name}`, name, name,
    undefined, 0, "en", [], Promise.resolve(), () => released.push(name));
  const first = await open("first");
  assert.ok(first.ok, first.error);
  assert.equal(sessions.length, 2);
  assert.deepEqual(released, []);
  const opening = player.macProfilePlayers()[0];
  assert.equal(opening.pid, sessions[1].pid);
  assert.equal(opening.phase, "opening");
  assert.equal(opening.getStats, undefined);
  sessions[1].observer.state({ positionSec: 1, durationSec: 90, paused: false, connected: true, loaded: true, ended: false });
  const playing = player.macProfilePlayers()[0];
  assert.equal(playing.phase, "playing");
  assert.deepEqual(await playing.getStats(), { "hwdec-current": "videotoolbox" });
  assert.ok((await open("second")).ok);
  assert.equal(await playing.getStats(), null, "stale statistics are discarded on player reuse");
  assert.equal(sessions.length, 2);
  assert.deepEqual(released, ["first"]);
  player.prewarmNativePlayer(41234);
  assert.equal(player.macProfilePlayers().find(p => p.pid === sessions[2].pid).phase, "idle");
  assert.ok((await open("third")).ok);
  assert.equal(sessions.length, 3);
  assert.deepEqual(released, ["first", "second"]);
  sessions[2].kill();
  assert.deepEqual(released, ["first", "second", "third"]);
});

test("macOS restoreSettings dispatches pre-track RPCs in parallel before startupSettingsReady", {
  skip: process.platform === "win32",
}, async t => {
  const started = [];
  const pending = [];
  let settingsReady = 0;
  let subTrack = null;
  const defer = (name, value) => new Promise((resolve) => {
    started.push(name);
    pending.push(() => resolve(value));
  });
  let activeSession = null;
  class Session extends require("node:events").EventEmitter {
    exitCode = null;
    signalCode = null;
    highQuality = false;
    constructor() {
      super();
      this.pid = 777;
      activeSession = this;
      queueMicrotask(() => this.emit("spawn"));
    }
    unref() {}
    observe(observer) { this.observer = observer; observer.ready(); return () => {}; }
    async focus() {}
    async setVideoQuality() {}
    async setSkipPrompt() {}
    async setUpNext() {}
    async setUpNextPoster() {}
    setSubtitleAppearance() { return defer("appearance"); }
    setSubScale() { return defer("scale"); }
    setSubPos() { return defer("pos"); }
    setSubBrightness() { return defer("brightness"); }
    getStatus() { return defer("status", { tracks: [{ id: 1, type: "audio", selected: true }, { id: 2, type: "sub", lang: "en" }] }); }
    async setSubtitleTrack(id) { subTrack = id; }
    async startupSettingsReady() { settingsReady++; }
    kill() { this.exitCode = 0; this.emit("exit", 0, null); }
  }
  const { player } = fixture(t, { native: {
    usesNativeMacPlayer: () => true, nativeMacPlayerPath: () => process.execPath, NativePlayerSession: Session,
  } });
  assert.ok((await player.launchPlayer("http://127.0.0.1:41234/stream/tok/movie.mkv", "movie", "Movie")).ok);
  await until(() => Boolean(activeSession?.observer));
  activeSession.observer.loaded();
  await until(() => started.length === 5);
  assert.deepEqual(started.sort(), ["appearance", "brightness", "pos", "scale", "status"],
    "all independent pre-track RPCs must be in flight simultaneously");
  assert.equal(settingsReady, 0);
  for (const finish of pending.splice(0)) finish();
  await until(() => settingsReady === 1);
  assert.equal(subTrack, "no", "a movie in a language the viewer understands starts without its full subtitles");
});

test("reports player spawn failure", async (t) => {
  const f = fixture(t, { spawnError: true });
  assert.equal((await f.player.launchPlayer("http://fixture/movie")).ok, false);
});

test("embedded track numbers are verified once and preselected on the same file before load", async t => {
  const settings = { audio: { id: 1, lang: "fr" }, subtitle: { id: 2, lang: "sv" } };
  const tracks = [{ type: "audio", id: 2, lang: "fr", selected: true }, { type: "sub", id: 4, lang: "sv", selected: true }];
  const f = fixture(t, { settings, tracks });
  const open = async version => {
    const result = await f.player.launchPlayer("movie.mkv", "movie", "Movie", undefined, 60, "en", [], undefined, undefined, version);
    assert.ok(result.ok, result.error);
    const proc = f.players.at(-1);
    await until(() => proc.commands.some(c => c[1] === "user-data/lumex-settings-pending" && c[2] === false));
    const commands = proc.commands.splice(0);
    const load = commands.findIndex(c => c[0] === "loadfile");
    assert.ok(load >= 0);
    assert.ok(!commands.some(c => ["seek", "drop-buffers"].includes(c[0])));
    return commands.slice(0, load).filter(c => ["options/sid", "options/aid"].includes(c[1])).map(c => c[2]);
  };
  assert.deepEqual(await open("v1"), []);
  assert.equal(settings.audio.version, "v1");
  assert.deepEqual(await open("v1"), ["2", "4"]);
  assert.deepEqual(await open("v2"), ["auto", "auto"]);
  assert.equal(settings.subtitle.version, "v2");
  f.player.stopAllPlayers();
  assert.deepEqual(await open("v2"), ["2", "4"]);
});

test("with nothing remembered, Lumex picks the tracks before the start and does not save them as a choice", async t => {
  const settings = {};
  const tracks = [
    { type: "audio", id: 1, lang: "eng", codec: "truehd", default: true, selected: true, forced: false },
    { type: "audio", id: 2, lang: "jpn", codec: "aac", "demux-channels": "stereo", forced: false },
    { type: "audio", id: 3, lang: "jpn", codec: "flac", "demux-channels": "5.1(side)", forced: false },
    { type: "sub", id: 1, lang: "eng", codec: "subrip", title: "Signs (Forced)", default: true, selected: true, forced: false },
    { type: "sub", id: 2, lang: "eng", codec: "subrip", "hearing-impaired": true, forced: false },
    { type: "sub", id: 3, lang: "eng", codec: "subrip", forced: false },
  ];
  const f = fixture(t, { settings, tracks });
  const open = async (language, sub, aid) => {
    const result = await f.player.launchPlayer("movie.mkv", "movie", "Movie", undefined, 0, language, [], undefined, undefined, "v1");
    assert.ok(result.ok, result.error);
    const proc = f.players.at(-1);
    const released = c => c[1] === "user-data/lumex-settings-pending" && c[2] === false;
    await until(() => proc.commands.some(released));
    await turn();
    const commands = proc.commands.splice(0);
    const before = commands.slice(0, commands.findIndex(released));
    assert.deepEqual(before.filter(c => c[0] === "script-message" && c[1] === "lumex-select-sub").map(c => c[2]), [sub]);
    assert.deepEqual(before.filter(c => c[0] === "set_property" && c[1] === "aid").map(c => c[2]), aid);
    for (const [name, data] of [["aid", aid[0] ?? "1"], ["user-data/lumex-sub", sub]]) proc.event({ event: "property-change", name, data });
    return proc;
  };
  await open("en", "1", []); // Forced only, and mpv already plays the right audio.
  const proc = await open("ja", "3", ["3"]);
  await new Promise(resolve => setTimeout(resolve, 1700)); // Past the track-memory grace period.
  proc.event({ event: "property-change", name: "sub-pos", data: 90 });
  await until(() => settings.subPos === 90);
  assert.ok(!settings.audio && !settings.subtitle, "automatic picks are not remembered");
  proc.event({ event: "property-change", name: "user-data/lumex-sub", data: "2" });
  await until(() => settings.subtitle);
  assert.equal(settings.subtitle.id, 2, "the viewer's own pick is");
});

test("a sidecar the viewer picks while others still load stays on", async t => {
  const subtitles = ["en", "sv"].map(lang => ({ url: `http://127.0.0.1:41234/stream/tok/Movie.${lang}.srt`, name: `Movie.${lang}.srt`, title: lang === "en" ? "English" : "Swedish", lang }));
  for (const viewerPicks of [true, false]) {
    const tracks = [{ type: "audio", id: 1, lang: "eng", codec: "ac3", selected: true }];
    let added = 0;
    const f = fixture(t, { settings: {}, tracks, onCommand(command, record) {
      if (command[0] !== "sub-add") return;
      added += 1;
      tracks.push({ type: "sub", id: added, lang: command[4], title: command[3], codec: "subrip", external: true });
      if (added === 1 && viewerPicks) record.event({ event: "property-change", name: "user-data/lumex-sub", data: "1" });
    } });
    assert.ok((await f.player.launchPlayer("http://127.0.0.1:41234/stream/tok/movie.mkv", "movie", "Movie", undefined, 0, "en", subtitles)).ok);
    const picks = () => f.players[0].commands.filter(c => c[1] === "lumex-select-sub").map(c => c[2]);
    await until(() => added === 2 && picks().length > 0);
    assert.deepEqual(picks(), [viewerPicks ? "auto" : "no"]);
    f.player.stopAllPlayers();
  }
});

test("track startup leaves sidecars and unknown file versions to post-load matching", () => {
  const { initialTracks, validMovieSettings } = require(path.join(dist, "main/movie-playback-settings.js"));
  const settings = validMovieSettings({ audio: { id: 2, version: "v1" }, subtitle: { id: 4, external: "Film.srt", version: "v1" } });
  assert.deepEqual(initialTracks(settings, "v1"), { aid: "2", sid: undefined });
  assert.deepEqual(initialTracks(settings), { aid: undefined, sid: undefined });
  assert.deepEqual(initialTracks({ subtitle: { off: true } }), { aid: undefined, sid: "no" });
});

const remoteLink = { hostLabel: "lumex.example.com", status: "connected", bitsPerSecond: 84e6, latencyMs: null };
const noProgress = () => {};

test("Windows: Playback info shows a remote movie's connection and clears it for the next local one", async t => {
  const f = fixture(t);
  let polls = 0;
  const open = (name, remote) => f.player.launchPlayer(`http://127.0.0.1:41234/stream/${name}`, name, name,
    undefined, 0, "en", [], undefined, undefined, undefined, remote ? noProgress : undefined, remote);
  const messages = () => f.players[0].commands.map((c, at) => ({ at, c })).filter(({ c }) => c[1] === "lumex-remote-connection");
  assert.ok((await open("local")).ok);
  await f.ready(f.players[0]);
  assert.equal(messages().length, 0, "a player that never showed a remote host gets nothing");
  // No quality choice: the connection does not depend on it.
  assert.ok((await open("remote", { connection: () => { polls++; return remoteLink; } })).ok);
  assert.deepEqual(messages().map(({ c }) => c.slice(2)), [["show", "lumex.example.com", "connected", "84000000", ""]]);
  const load = f.players[0].commands.findIndex(c => c[0] === "loadfile" && c[1].endsWith("/remote"));
  assert.ok(messages()[0].at < load, "the popup is right from the start");
  assert.ok((await open("next")).ok);
  assert.equal(f.players.length, 1);
  assert.deepEqual(messages().at(-1).c.slice(2), ["hide"]);
  const before = polls;
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(polls, before, "the previous movie is no longer polled");
  assert.equal(messages().length, 2);
  // A remote host that reports no connection works as before.
  assert.ok((await open("old-host", {})).ok);
  assert.deepEqual(messages().at(-1).c.slice(2), ["hide"]);
});

test("Windows: connection polling stops when the movie ends and when the player closes", async t => {
  const f = fixture(t);
  let polls = 0;
  const open = name => f.player.launchPlayer(`http://127.0.0.1:41234/stream/${name}`, name, name,
    undefined, 0, "en", [], undefined, undefined, undefined, noProgress, { connection: () => { polls++; return remoteLink; } });
  const quiet = async () => {
    const before = polls;
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(polls, before);
  };
  assert.ok((await open("first")).ok);
  await f.ready(f.players[0]);
  f.players[0].event({ event: "end-file", reason: "eof" });
  await until(() => f.player.getActivePlayback().length === 0);
  await quiet();
  assert.ok((await open("second")).ok);
  assert.equal(polls, 2);
  f.player.stopAllPlayers();
  await quiet();
});

test("macOS: a failing connection update never affects playback, and reuse clears it", {
  skip: process.platform === "win32",
}, async t => {
  const calls = [];
  class Session extends require("node:events").EventEmitter {
    exitCode = null;
    signalCode = null;
    constructor() { super(); this.pid = 778; queueMicrotask(() => this.emit("spawn")); }
    unref() {}
    observe(observer) { observer.ready(); return () => {}; }
    async setVideoQuality() {}
    async setSkipPrompt() {}
    async setUpNext() {}
    async setRemoteQuality(enabled) { calls.push(["quality", enabled]); }
    async setRemoteConnection(state) { calls.push(["connection", state]); if (state) throw new Error("Method not found"); }
    async stop() {}
    async load(url) { calls.push(["load", url.split("/").at(-1)]); }
    kill() { this.exitCode = 0; this.emit("exit", 0, null); }
  }
  const { player } = fixture(t, { native: {
    usesNativeMacPlayer: () => true, nativeMacPlayerPath: () => process.execPath, NativePlayerSession: Session,
  } });
  const open = (name, remote) => player.launchPlayer(`http://127.0.0.1:41234/stream/${name}`, name, name,
    undefined, 0, "en", [], undefined, undefined, undefined, remote ? noProgress : undefined, remote);
  assert.ok((await open("remote", { urlForQuality: () => null, connection: () => remoteLink })).ok);
  assert.deepEqual(calls.splice(0), [["quality", true], ["connection", remoteLink]]);
  assert.ok((await open("local")).ok);
  assert.deepEqual(calls, [["quality", false], ["connection", null], ["load", "local"]]);
});

test("macOS: a remote movie starts in the saved quality, or in original when the host can't convert it", {
  skip: process.platform === "win32",
}, async t => {
  const calls = [];
  const sessions = [];
  let failLoads = 0;
  class Session extends require("node:events").EventEmitter {
    exitCode = null;
    signalCode = null;
    constructor(_socket, url, _title, start) {
      super();
      this.pid = 779;
      sessions.push(this);
      calls.push(["spawn", url.split("/").at(-1), start]);
      queueMicrotask(() => this.emit("spawn"));
    }
    unref() {}
    observe(observer) { this.observer = observer; observer.ready(); return () => {}; }
    async focus() {}
    async setVideoQuality() {}
    async setSkipPrompt() {}
    async setUpNext() {}
    async startupSettingsReady() {}
    async setRemoteQuality(_enabled, quality) { calls.push(["menu", quality]); }
    async stop() {}
    async load(url, _title, start) {
      if (failLoads-- > 0) throw new Error("load failed");
      calls.push(["load", url.split("/").at(-1), start]);
    }
    kill() { this.exitCode = 0; this.emit("exit", 0, null); }
  }
  const { player } = fixture(t, { native: {
    usesNativeMacPlayer: () => true, nativeMacPlayerPath: () => process.execPath, NativePlayerSession: Session,
  } });
  const open = (remote, name = "original") => player.launchPlayer(`http://127.0.0.1:41234/stream/${name}`, "remote/a", "A",
    undefined, 60, "en", [], Promise.resolve(), () => calls.push(["released", name]), undefined, noProgress, remote);
  const remote = (ready, startQuality = "720p") => ({
    startQuality,
    urlForQuality: (quality, start) => quality === "original" ? "http://127.0.0.1:41234/stream/original" : `http://127.0.0.1:41234/stream/${quality}@${start}`,
    checkQuality: async (quality, start) => { calls.push(["check", quality, start]); return ready; },
    onQualityPicked: (quality) => picked.push(quality),
  });
  const picked = [];
  const take = () => calls.splice(0).filter(([what]) => what !== "spawn");

  assert.ok((await open(remote(true), "first")).ok);
  assert.deepEqual(take(), [["menu", "original"], ["check", "720p", 60], ["load", "720p@60", 60]]);
  sessions.at(-1).observer.loaded();
  assert.deepEqual(take(), [["menu", "720p"]], "the menu shows what plays");
  sessions.at(-1).observer.selectQuality("original");
  await until(() => calls.some(([what]) => what === "load"));
  assert.deepEqual(take(), [["menu", "original"], ["load", "original", 60]]);
  assert.deepEqual(picked, [], "a pick is not remembered before it plays");
  sessions.at(-1).observer.loaded();
  assert.deepEqual(picked, ["original"], "only a pick in the menu is remembered");
  failLoads = 1;
  sessions.at(-1).observer.selectQuality("1080p");
  await until(() => calls.filter(([what]) => what === "menu").length === 3);
  take();
  assert.deepEqual(picked, ["original"], "a switch that failed is not");
  failLoads = 0;

  // A converted stream that fails gives way to the original, in the same player and at the same place.
  sessions.at(-1).observer.selectQuality("720p");
  await until(() => calls.some(([what]) => what === "load"));
  take();
  const playing = sessions.length;
  sessions.at(-1).observer.conversionFailed("unrecognized file format", 90);
  await until(() => calls.some(([what]) => what === "load"));
  assert.deepEqual(take(), [["load", "original", 90]]);
  sessions.at(-1).observer.state({ positionSec: 90, durationSec: null, paused: false, connected: true, loaded: false, ended: true });
  assert.deepEqual(take(), [], "the streams stay open for the original");
  sessions.at(-1).observer.loaded();
  assert.deepEqual(take(), [["menu", "original"]]);
  assert.deepEqual(picked, ["original"], "a quality that never played is not remembered");
  assert.equal(sessions.length, playing);

  // The host still counts the previous movie's conversion until its streams are released.
  assert.ok((await open(remote(false))).ok);
  assert.deepEqual(take(), [["released", "first"], ["menu", "original"], ["check", "720p", 60], ["load", "original", 60]]);
  sessions.at(-1).observer.loaded();
  assert.deepEqual(take(), [["menu", "original"]]);

  for (const other of [remote(true, "original"), { ...remote(true), urlForQuality: undefined }]) {
    assert.ok((await open(other)).ok);
    assert.deepEqual(take().filter(([what]) => what === "check" || what === "load"), [["load", "original", 60]]);
  }

  // A player that fails to load is replaced; the new one starts the same way without asking again.
  failLoads = 1;
  assert.ok((await open(remote(true))).ok);
  assert.deepEqual(calls.splice(0).filter(([what]) => what === "check" || what === "spawn"), [["check", "720p", 60], ["spawn", "720p@60", 60]]);
  sessions.at(-1).observer.loaded();
  assert.deepEqual(take(), [["menu", "720p"]]);

  // Closing the player while the host is asked does not open it again.
  const spawned = sessions.length;
  const closed = await open({ ...remote(true), checkQuality: async () => { sessions.at(-1).kill(); return false; } });
  assert.deepEqual([closed.ok, closed.cancelled], [false, true]);
  assert.equal(sessions.length, spawned);
});

test("macOS: a converted quality gets the movie's own text subtitles, and switching keeps the chosen one", {
  skip: process.platform === "win32",
}, async t => {
  const original = [
    { id: 1, type: "audio", lang: "en", codec: "eac3" },
    { id: 2, type: "audio", lang: "sv", codec: "aac" },
    { id: 1, type: "sub", lang: "en", codec: "subrip" },
    { id: 2, type: "sub", lang: "sv", codec: "subrip" },
  ];
  const settings = { audio: { id: 2, lang: "sv", codec: "aac" } };
  let session;
  let ready = 0;
  class Session extends require("node:events").EventEmitter {
    exitCode = null;
    signalCode = null;
    pid = 780;
    tracks = original;
    added = [];
    sid = "no";
    constructor() { super(); session = this; queueMicrotask(() => this.emit("spawn")); }
    unref() {}
    observe(observer) { this.observer = observer; observer.ready(); return () => {}; }
    async load(url, _title, _start, _signal, _language, tracks) {
      this.initial = tracks;
      this.added = [];
      this.sid = "no";
      this.tracks = url.endsWith("original") ? original : [{ id: 1, type: "audio", codec: "aac", selected: true }];
      this.loads = (this.loads ?? 0) + 1;
    }
    async getStatus() { return { tracks: this.tracks }; }
    async addSubtitle(url, title, lang) {
      this.added.push(url);
      this.tracks = [...this.tracks, { id: this.tracks.filter((track) => track.type === "sub").length + 1, type: "sub", external: true, title, lang, codec: "subrip" }];
    }
    async setSubtitleTrack(id) { this.sid = String(id); }
    async setAudioTrack(id) { this.aid = id; }
    async startupSettingsReady() { ready++; }
    async focus() {} async setVideoQuality() {} async setSkipPrompt() {} async setUpNext() {} async setRemoteQuality() {}
    async setSubtitleAppearance() {} async setSubScale() {} async setSubPos() {} async setSubBrightness() {} async stop() {}
    kill() { this.exitCode = 0; this.emit("exit", 0, null); }
  }
  const { player } = fixture(t, { settings, native: {
    usesNativeMacPlayer: () => true, nativeMacPlayerPath: () => process.execPath, NativePlayerSession: Session,
  } });
  const base = "http://127.0.0.1:41234/stream/";
  const report = (sid) => session.observer.settings({ tracks: session.tracks, audioTrack: "1", subtitleTrack: sid });
  const loaded = async () => {
    const before = ready;
    session.observer.loaded();
    await until(() => ready > before);
    report(session.sid);
  };
  const pick = async (quality) => {
    const before = session.loads ?? 0;
    session.observer.selectQuality(quality);
    await until(() => (session.loads ?? 0) > before);
    await loaded();
  };
  const open = (startQuality) => player.launchPlayer(`${base}original`, "remote/a", "A", undefined, 60, "en",
    [{ url: `${base}danish.srt`, title: "Danish", name: "A.da.srt", lang: "da" }], Promise.resolve(), () => {}, undefined, noProgress, {
      startQuality,
      urlForQuality: (quality) => `${base}${quality}`,
      checkQuality: async () => true,
      embeddedSubtitles: [
        { url: `${base}s0.mks`, title: "English", lang: "en", forced: false, ordinal: 0, languageOrdinal: 0 },
        { url: `${base}s1.mks`, title: "Swedish", lang: "sv", forced: false, ordinal: 1, languageOrdinal: 0 },
      ],
    });
  assert.ok((await open("original")).ok);
  await loaded();
  assert.deepEqual(session.added, [`${base}danish.srt`], "the original has its own subtitles");
  // Changes count as the viewer's once the player has settled.
  const settled = () => new Promise((resolve) => setTimeout(resolve, 1600));
  await settled();
  report("2");
  assert.equal(settings.subtitle.lang, "sv");

  await pick("720p");
  assert.deepEqual(session.added, [`${base}danish.srt`, `${base}s0.mks`, `${base}s1.mks`]);
  assert.equal(session.sid, "3", "Swedish stays on");
  assert.equal(settings.subtitle.id, 2, "its number in the converted quality is not saved");
  await settled();
  report("2");
  assert.deepEqual([settings.subtitle.id, settings.subtitle.lang], [1, "en"]);
  assert.equal(settings.audio.id, 2, "the one converted audio track is not a choice");

  await pick("original");
  assert.equal(session.sid, "1", "English picked in 720p stays on");
  await settled();
  report("no");
  await pick("720p");
  assert.equal(session.sid, "no", "off stays off");

  // Opening in the remembered quality, with choices made in the original.
  settings.subtitle = { id: 2, lang: "sv", codec: "subrip", ordinal: 0 };
  session.aid = undefined;
  assert.ok((await open("720p")).ok);
  assert.deepEqual([session.initial?.aid, session.initial?.sid], [undefined, undefined], "the original's track numbers are not used");
  await loaded();
  assert.equal(session.sid, "3");
  assert.equal(session.aid, undefined, "the one audio track stays on");

  // Picking another quality while the subtitles are still being added starts over for the new one.
  const add = session.addSubtitle;
  let release;
  session.addSubtitle = function (...args) { return new Promise((resolve) => { release = resolve; }).then(() => add.apply(this, args)); };
  session.observer.selectQuality("480p");
  await until(() => session.tracks.length === 1);
  session.observer.loaded();
  await until(() => release);
  session.addSubtitle = add;
  await pick("original");
  const { sid } = session;
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(session.added.filter((url) => url.endsWith(".mks")).length, 0);
  assert.equal(session.sid, sid);
  assert.equal(sid, "2", "Swedish in the original");
});

test("Windows: a remote movie always starts in original", async t => {
  const f = fixture(t);
  const url = "http://127.0.0.1:41234/stream/original";
  const res = await f.player.launchPlayer(url, "remote/a", "A", undefined, 60, "en", [], undefined, undefined, undefined, noProgress,
    { startQuality: "720p", urlForQuality: () => "http://127.0.0.1:41234/stream/720p", checkQuality: () => assert.fail("not asked") });
  assert.ok(res.ok, res.error);
  assert.deepEqual(f.loads(f.players[0]), [url]);
});

test("macOS: restoring an active player focuses the in-process player host without external PID activation", async (t) => {
  const focusedPids = [];
  let focusRpcs = 0;
  let activeSession = null;
  class Session extends require("node:events").EventEmitter {
    exitCode = null;
    signalCode = null;
    highQuality = false;
    constructor() {
      super();
      this.pid = 888;
      activeSession = this;
      queueMicrotask(() => this.emit("spawn"));
    }
    unref() {}
    observe(observer) { this.observer = observer; observer.ready(); return () => {}; }
    async focus() { focusRpcs++; }
    async setVideoQuality() {}
    async setSkipPrompt() {}
    async setUpNext() {}
    async setUpNextPoster() {}
    async setSubtitleAppearance() {}
    async setSubScale() {}
    async setSubPos() {}
    async setSubBrightness() {}
    async getStatus() { return { tracks: [] }; }
    async setSubtitleTrack() {}
    async startupSettingsReady() {}
    kill() { this.exitCode = 0; this.emit("exit", 0, null); }
  }
  const { player } = fixture(t, {
    onFocus: (pid) => focusedPids.push(pid),
    native: {
      usesNativeMacPlayer: () => true, nativeMacPlayerPath: () => process.execPath, NativePlayerSession: Session,
    },
  });
  assert.ok((await player.launchPlayer("http://127.0.0.1:41234/stream/tok/movie.mkv", "movie", "Movie")).ok);
  await until(() => Boolean(activeSession?.observer));
  activeSession.observer.state({
    positionSec: 10, durationSec: 100, paused: false, starting: false, connected: true, loaded: true, ended: false,
  });
  await player.restoreActivePlayerWindows();
  assert.deepEqual(focusedPids, []);
  assert.equal(focusRpcs, 1);
});
