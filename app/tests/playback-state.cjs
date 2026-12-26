const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const { test } = require("node:test");
const { createMpvPipe, fakeWindowsPlayer } = require("./helpers/fake-windows-player.cjs");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

function fixture(t, saved = null, upNextItems = []) {
  const commands = [];
  const windowsPlayer = fakeWindowsPlayer(dist, { onCommand: (command, record) => { commands.push({ record, command }); } });
  t.after(windowsPlayer.cleanup);
  const recorded = [];
  const saves = [];
  const observers = [];
  const focused = [];
  const filename = path.join(dist, "main/player.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    "./windows-player": windowsPlayer.module,
    "./player-focus": { focusPlayerWindow: (pid) => focused.push(pid) },
    "./cloud-sync": {
      getProgress: () => saved && { ...saved },
      recordPlayback: (_path, _title, position) => { recorded.push(position); return "session"; },
      savePlaybackProgress: (_path, _session, position, _duration, ended, final) => saves.push({ position, ended, final }),
    },
    "./up-next": {
      buildUpNextItemsForPath: () => upNextItems,
      toPlayerUpNextCards: (items) => items.map(({ id, kind, title, subtitle }) => ({ id, kind, title, subtitle })),
      fetchUpNextPosterBase64: async () => null,
    },
    "./playback-ipc": { observePlayback: (_ipc, callbacks) => {
      observers.push(callbacks);
      queueMicrotask(() => callbacks.ready?.());
      return () => {};
    } },
  };
  instance.require = (request) => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
  vm.runInThisContext(Module.wrap(fs.readFileSync(filename, "utf8")), { filename })(instance.exports, instance.require, instance, filename, path.dirname(filename));
  const player = instance.exports;
  t.after(() => player.stopAllPlayers());
  const state = (index, changes = {}) => observers[index].state({ positionSec: 42, durationSec: 300, loaded: true, connected: true, paused: false, ended: false, ...changes });
  const processes = { get length() { return windowsPlayer.players.length; } };
  const proc = (index) => windowsPlayer.players[index].proc;
  return { player, processes, proc, observers, commands, state, focused, recorded, saves };
}

test("live sessions track opening, play, pause, rename, EOF and process exit", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.player.getActivePlayback(), []);
  assert.equal((await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film")).ok, true);
  const opening = f.player.getActivePlayback()[0];
  assert.equal(opening.status, "opening");
  assert.equal(opening.controllable, false);
  f.state(0);
  const playing = f.player.getActivePlayback()[0];
  assert.equal(playing.status, "playing");
  assert.equal(playing.positionSec, 42);
  assert.equal(playing.durationSec, 300);
  playing.status = "paused";
  assert.equal(f.player.getActivePlayback()[0].status, "playing", "IPC snapshots must not mutate main state");
  f.state(0, { paused: true });
  assert.equal(f.player.getActivePlayback()[0].status, "paused");
  f.player.renameActivePlayback("Film.mkv", "Renamed.mkv");
  assert.equal(f.player.getActivePlayback()[0].path, "Renamed.mkv");
  f.state(0, { ended: true });
  assert.deepEqual(f.player.getActivePlayback(), []);
  const second = await f.player.launchPlayer("Second.mkv", "Second.mkv");
  assert.equal(second.ok, true);
  assert.equal(f.processes.length, 1);
  assert.equal(f.player.getActivePlayback()[0].path, "Second.mkv");
  f.proc(0).kill();
  assert.deepEqual(f.player.getActivePlayback(), []);
});

test("cold playback hands over the window once the movie loads, with window errors isolated", async (t) => {
  const f = fixture(t);
  let loaded = 0;
  await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film", () => { loaded++; throw new Error("Window closed"); });
  assert.equal(loaded, 0, "spawning the process must not minimize before loading");
  f.observers[0].loaded();
  f.observers[0].loaded();
  assert.equal(loaded, 1);
});

test("controls target the current movie after player reuse and reject stale or disconnected requests", async (t) => {
  const f = fixture(t);
  await f.player.launchPlayer("First.mkv", "First.mkv");
  const [first] = f.player.getActivePlayback();
  f.state(0);
  assert.equal((await f.player.launchPlayer("Second.mkv", "Second.mkv")).ok, true);
  const [second] = f.player.getActivePlayback();
  assert.equal(f.player.getActivePlayback().length, 1);
  assert.notEqual(second.id, first.id);
  assert.equal((await f.player.controlPlayback(first.id, "toggle-pause")).ok, false);
  assert.equal((await f.player.controlPlayback(second.id, "toggle-pause")).ok, false);
  f.commands.length = 0;
  f.state(1);
  assert.equal((await f.player.controlPlayback(second.id, "toggle-pause")).ok, true);
  assert.equal((await f.player.controlPlayback(second.id, "seek", 9999)).ok, true);
  assert.equal((await f.player.controlPlayback(second.id, "stop")).ok, true);
  assert.deepEqual(f.commands.map((item) => item.command), [["cycle", "pause"], ["seek", 300, "absolute"], ["quit"]]);
  assert.equal(new Set(f.commands.map((item) => item.record)).size, 1);
  for (const [id, action, position] of [["missing", "stop"], [second.id, "seek", -1], [second.id, "seek", NaN], [second.id, "seek", "10"], [second.id, "arbitrary"]]) {
    assert.equal((await f.player.controlPlayback(id, action, position)).ok, false);
  }
  f.state(1, { connected: false });
  assert.equal(f.player.getActivePlayback()[0].controllable, false);
  assert.equal((await f.player.controlPlayback(second.id, "stop")).ok, false);
  f.proc(0).kill();
  assert.equal((await f.player.controlPlayback(second.id, "stop")).ok, false);
});

test("mpv property events report live pause, resume, EOF and disconnection", { timeout: 10000 }, async (t) => {
  const { MpvInheritedIpc } = require(path.join(dist, "main/mpv-inherited-ipc"));
  const pipe = createMpvPipe((request, reply) => reply.reply(request));
  const ipc = new MpvInheritedIpc(pipe);
  const states = [];
  const { observePlayback } = require(path.join(dist, "main/playback-ipc"));
  const stop = observePlayback(ipc, { loaded() {}, progress() {}, state: (state) => states.push(state) });
  t.after(() => { stop(); ipc.close(); });
  async function event(value, predicate) {
    pipe.send(value);
    const deadline = Date.now() + 1000;
    while (!predicate(states.at(-1))) {
      if (Date.now() > deadline) throw new Error("Live playback state did not arrive");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  await event({ event: "start-file" }, (state) => state?.loaded === false);
  await event({ event: "file-loaded" }, (state) => state?.loaded === true);
  await event({ event: "property-change", name: "playback-time", data: 70 }, (state) => state?.positionSec === 70);
  await event({ event: "property-change", name: "duration", data: 300 }, (state) => state?.durationSec === 300);
  await event({ event: "property-change", name: "pause", data: true }, (state) => state?.paused === true);
  await event({ event: "property-change", name: "pause", data: false }, (state) => state?.paused === false);
  assert.equal(states.at(-1).connected, true);
  await event({ event: "end-file", reason: "eof" }, (state) => state?.ended === true);
  ipc.close();
  assert.equal(states.at(-1).connected, false);
  assert.equal(states.at(-1).ended, true);
});

test("reopening restores only the active movie without launching or resuming playback", async (t) => {
  const f = fixture(t);
  await f.player.restoreActivePlayerWindows();
  assert.equal(f.processes.length, 0);
  await f.player.launchPlayer("Film.mkv", "Film.mkv");
  f.commands.length = 0;
  await f.player.restoreActivePlayerWindows();
  assert.deepEqual(f.commands, []);
  f.state(0, { paused: true });
  await f.player.restoreActivePlayerWindows();
  assert.equal(f.processes.length, 1);
  assert.deepEqual(f.commands.map((item) => item.command), [["script-message", "lumex-native-restore"]]);
  assert.equal(f.player.getActivePlayback()[0].status, "paused");
  assert.deepEqual(f.focused, [f.proc(0).pid]);
  f.commands.length = 0;
  f.state(0, { ended: true });
  await f.player.restoreActivePlayerWindows();
  assert.deepEqual(f.commands, []);
});

test("a rewound resume keeps the saved point until playback passes it", async (t) => {
  const f = fixture(t, { positionSec: 600, durationSec: 3600, watched: false, playCount: 1 });
  assert.equal((await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film")).ok, true);
  assert.equal(f.player.getActivePlayback()[0].positionSec, 590, "playback starts 10 s before the saved point");
  const observer = f.observers[0];
  observer.loaded();
  assert.deepEqual(f.recorded, [600], "the play event must not move the saved point back");
  // Closing two seconds in, inside the rewind window, keeps the original point.
  observer.progress(592, 3600, false, true);
  assert.equal(f.saves.at(-1).position, 600);
  // Once playback passes the saved point, positions are saved as they are.
  observer.progress(605, 3600, false, false);
  observer.progress(595, 3600, false, true);
  assert.deepEqual(f.saves.slice(1).map((save) => save.position), [605, 595]);
});

test("seeking back before a rewound start saves the real position", async (t) => {
  const f = fixture(t, { positionSec: 600, durationSec: 3600, watched: false, playCount: 1 });
  await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film");
  f.observers[0].loaded();
  f.observers[0].progress(0, 3600, false, false);
  assert.equal(f.saves.at(-1).position, 600, "a report before the start seek settles is not a seek");
  f.observers[0].progress(592, 3600, false, false);
  f.observers[0].progress(120, 3600, false, true);
  assert.equal(f.saves.at(-1).position, 120);
});

test("a start chosen away from the saved point is not anchored", async (t) => {
  const f = fixture(t, { positionSec: 600, durationSec: 3600, watched: false, playCount: 1 });
  await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film", undefined, 0);
  f.observers[0].loaded();
  assert.deepEqual(f.recorded, [0]);
  f.observers[0].progress(3, 3600, false, true);
  assert.equal(f.saves.at(-1).position, 3);
});

test("credits from chapters open the in-player Up Next row, selection validates IDs, and closing marks watched", async (t) => {
  const items = [
    { id: "0", path: "Next.mkv", kind: "episode", title: "S01E02 · Next", subtitle: "Next episode", posterUrl: null },
    { id: "1", path: "Other.mkv", kind: "movie", title: "Other", subtitle: "2025 · Unwatched", posterUrl: null },
  ];
  const f = fixture(t, null, items);
  const chosen = [];
  f.player.setPlayerWindowHandlers({ onPlayUpNext: (relPath) => { chosen.push(relPath); } });
  await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film");
  f.observers[0].loaded();
  f.observers[0].chapters([{ title: "Story", time: 0 }, { title: "End Credits", time: 250 }]);
  f.state(0, { positionSec: 200 });
  const [playing] = f.player.getActivePlayback();
  assert.deepEqual(playing.markers, { creditsStart: 250, creditsSource: "chapters" });
  f.commands.length = 0;
  f.state(0, { positionSec: 252 });
  assert.deepEqual(f.commands.map((item) => item.command), [["script-message", "lumex-skip-prompt", "credits", "Skip Credits"]]);
  assert.equal((await f.player.controlPlayback(playing.id, "skip-credits")).ok, true);
  assert.deepEqual(f.commands.at(-1).command, [
    "script-message", "lumex-up-next", "show", "0", "0", "2",
    "0", "episode", "S01E02 · Next", "Next episode",
    "1", "movie", "Other", "2025 · Unwatched",
  ]);
  // Unknown IDs from the player are rejected; a valid opaque ID routes to main's mapped path.
  f.observers[0].upNextSelect("99");
  assert.deepEqual(chosen, []);
  f.observers[0].upNextSelect("0");
  assert.deepEqual(chosen, ["Next.mkv"]);
  // Closing from Up Next marks the movie finished on its final save.
  assert.equal((await f.player.controlPlayback(playing.id, "finish")).ok, true);
  // Startup settings may still be on their way, so quit need not be the very last command.
  assert.equal(f.commands.filter((item) => item.command[0] === "quit").length, 1);
  f.observers[0].progress(255, 300, false, true);
  assert.deepEqual(f.saves.at(-1), { position: 255, ended: true, final: true });
});

test("mpv client-messages validate Up Next selection, dismiss, close, and EOF reason", { timeout: 10000 }, async (t) => {
  const { MpvInheritedIpc } = require(path.join(dist, "main/mpv-inherited-ipc"));
  const pipe = createMpvPipe((request, reply) => reply.reply(request));
  const ipc = new MpvInheritedIpc(pipe);
  const events = [];
  const states = [];
  const { observePlayback } = require(path.join(dist, "main/playback-ipc"));
  const stop = observePlayback(ipc, {
    loaded() {}, progress() {},
    state: (s) => states.push(s),
    upNextSelect: (id) => events.push(["select", id]),
    upNextDismiss: () => events.push(["dismiss"]),
    upNextClose: () => events.push(["close"]),
  });
  t.after(() => { stop(); ipc.close(); });
  pipe.send({ event: "start-file" });
  pipe.send({ event: "file-loaded" });
  pipe.send({ event: "client-message", args: ["lumex-up-next-select", "1"] });
  pipe.send({ event: "client-message", args: ["lumex-up-next-select", "../evil.mkv"] });
  pipe.send({ event: "client-message", args: ["lumex-up-next-select", "999"] });
  pipe.send({ event: "client-message", args: ["lumex-up-next-dismiss"] });
  pipe.send({ event: "client-message", args: ["lumex-up-next-close"] });
  pipe.send({ event: "end-file", reason: "eof" });
  const deadline = Date.now() + 1000;
  while (states.at(-1)?.ended !== true) {
    if (Date.now() > deadline) throw new Error("EOF did not arrive");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(events, [["select", "1"], ["dismiss"], ["close"]]);
  assert.equal(states.at(-1).eof, true);
});

test("stopping before the credits keeps the resume point", async (t) => {
  const f = fixture(t);
  await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film");
  f.observers[0].loaded();
  f.state(0, { positionSec: 100 });
  const [playing] = f.player.getActivePlayback();
  assert.equal((await f.player.controlPlayback(playing.id, "finish")).ok, true);
  f.observers[0].progress(100, 300, false, true);
  assert.deepEqual(f.saves.at(-1), { position: 100, ended: false, final: true });
});

test("only the lead episode warms in credits and it yields to playback", async t => {
  const f = fixture(t, null, [{ id: "0", path: "Next.mkv", kind: "episode" }]);
  const events = [];
  f.player.setPlayerWindowHandlers({ onPreloadEpisode(path) { events.push(path); return () => events.push("cancel"); } });
  await f.player.launchPlayer("http://127.0.0.1:41234/stream/token/episode.mkv", "Episode.mkv");
  f.observers[0].chapters([{ title: "Story", time: 0 }, { title: "End Credits", time: 250 }]);
  f.observers[0].cache(2, false);
  f.state(0, { positionSec: 252 });
  assert.deepEqual(events, []);
  f.observers[0].cache(10, false);
  f.state(0, { positionSec: 253 });
  assert.deepEqual(events, ["Next.mkv"]);
  f.observers[0].buffering(true);
  assert.deepEqual(events, ["Next.mkv", "cancel"]);
  f.state(0, { positionSec: 100 });
  f.observers[0].buffering(false);
  assert.equal(events.length, 2);
});

test("a track renamed in the player is saved for the movie and sent back to the player", async (t) => {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "player-track-names-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = require(path.join(dist, "main/config"));
  const getDataDir = config.getDataDir;
  config.getDataDir = () => dir;
  t.after(() => { config.getDataDir = getDataDir; });
  const settings = require(path.join(dist, "main/movie-playback-settings"));
  const f = fixture(t);
  await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film");
  const [observer] = f.observers;
  const tracks = [{ id: 1, type: "audio", lang: "eng" }, { id: 1, type: "sub" }];
  const sent = () => f.commands.map((item) => item.command).filter((command) => command[1] === "lumex-track-names");
  observer.loaded();
  observer.settings({ tracks });
  assert.deepEqual(sent(), [], "a movie without names needs no message");
  observer.renameTrack("sub", "1", " Svenska ");
  assert.deepEqual(sent(), [["script-message", "lumex-track-names", "sub", "1", "Svenska"]]);
  assert.equal(settings.readMoviePlaybackSettings("Film.mkv").trackNames[0].name, "Svenska");
  // Renamed on another computer while the movie plays here.
  const [entry] = settings.readMoviePlaybackSettings("Film.mkv").trackNames;
  settings.applySyncedTrackNames({ "Film.mkv": [{ ...entry, name: "Swedish", updatedAt: new Date(Date.parse(entry.updatedAt) + 1).toISOString() }] });
  assert.deepEqual(sent().at(-1).slice(2), ["sub", "1", "Swedish"]);
  observer.renameTrack("sub", "1", "");
  assert.deepEqual(sent().at(-1), ["script-message", "lumex-track-names"]);
});
