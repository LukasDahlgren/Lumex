// The macOS menu bar sharing panel: its view of live activity, its action checks, and its window (headless).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");

const distMain = path.resolve(__dirname, "../dist/main");
const { buildSharingPanelState, parseSharingPanelAction } = require(path.join(distMain, "sharing-panel-state.js"));

const DUNE = "Movies/Dune.2021.mkv";
const activity = (over = {}) => ({
  generatedAt: 0, dlnaRunning: false, webRunning: false, clients: [],
  totals: { activeStreams: 0, bitsPerSecond: 0, bytesSent: 0, clientsOnline: 0 }, ...over,
});
const build = (over = {}) => buildSharingPanelState({
  activity: activity(over.activity), dlna: { status: "stopped", name: "Lumex", ...over.dlna },
  web: { running: false, urls: [], devices: [], ...over.web }, browserOn: Boolean(over.browserOn), busy: new Set(over.busy),
  movie: (p) => (p === DUNE ? { title: "Dune", resolution: "4K", hdr: "HDR10" } : null),
});
const browserStream = (over) => ({
  playbackId: "playback-1", sessionId: "s", movieId: "m", relPath: DUNE, delivery: "direct",
  startedAt: 0, lastActivityAt: 0, openRanges: 1, requests: 1, bytesSent: 1, sourceBytes: 1, bitsPerSecond: 5e6, ...over,
});

test("switches follow each service, and a change in flight is busy", () => {
  const s = build({ browserOn: true, busy: ["tv"], dlna: { status: "starting" }, web: { pairingCode: "123456" } });
  assert.deepEqual(s.switches, { browser: { on: true, busy: false }, tv: { on: false, busy: true }, dlna: { on: true, busy: true } });
  assert.equal(s.pairingCode, undefined, "no pairing code while TV access is off");
  assert.equal(build({ web: { running: true, pairingCode: "123456" } }).pairingCode, "123456");
  assert.equal(build({ dlna: { error: "No network" } }).switches.dlna.error, "No network");
});

test("browser streams carry the movie's format and say when the video is converted", () => {
  const { streams } = build({ activity: { browser: { streams: [
    browserStream({}),
    browserStream({ playbackId: "playback-2", delivery: "transcode", quality: "20mbps", status: "paused" }),
    browserStream({ playbackId: "playback-3", preloading: true }),
    browserStream({ playbackId: "playback-4", status: "ended" }),
  ] } } });
  assert.deepEqual(streams.map((s) => s.playbackId), ["playback-1", "playback-2"], "only what someone is watching");
  assert.deepEqual([streams[0].title, streams[0].resolution, streams[0].hdr, streams[0].target], ["Dune", "4K", "HDR10", undefined]);
  assert.deepEqual([streams[1].delivery, streams[1].target, streams[1].status], ["transcode", "20 Mbps", "Paused"]);
});

test("TVs and paired devices appear while they play, with the name they were given", () => {
  const client = (over) => ({ source: "web", key: "k", online: true, activeStreams: 0, bytesSent: 0, bitsPerSecond: 0, relPath: DUNE, ...over });
  const { streams } = build({
    dlna: { allowedIps: [{ ip: "192.168.1.9", label: "Bedroom", addedAt: "" }] },
    activity: { clients: [
      client({ key: "tv", name: "Living room", player: { status: "paused", positionSec: 5, durationSec: 100 }, delivery: "remux" }),
      client({ key: "idle", name: "Phone", player: { status: "idle", positionSec: 0 } }),
      client({ source: "dlna", key: "192.168.1.9", activeStreams: 1 }),
      client({ source: "dlna", key: "192.168.1.8", activeStreams: 1, userAgent: "SEC_HHP Samsung", relPath: "Movies/Heat.mkv" }),
    ] },
  });
  assert.deepEqual(streams.map((s) => [s.source, s.device, s.title, s.status]), [
    ["tv", "Living room", "Dune", "Paused"], ["dlna", "Bedroom", "Dune", "Streaming"], ["dlna", "Samsung TV", "Heat", "Streaming"],
  ]);
  assert.equal(streams[2].resolution, undefined, "an unprobed movie claims no format");
});

test("only well-formed panel actions are accepted", () => {
  for (const ok of [
    { type: "switch", name: "dlna", on: true }, { type: "stop-stream", playbackId: "playback-1" },
    { type: "answer-tv", ip: "192.168.1.9", decision: "block" }, { type: "quit" },
  ]) assert.deepEqual(parseSharingPanelAction({ ...ok, extra: 1 }), ok);
  for (const bad of [
    null, "quit", {}, { type: "switch", name: "gateway", on: true }, { type: "switch", name: "tv", on: "yes" },
    { type: "stop-stream", playbackId: "../x" }, { type: "answer-tv", ip: "192.168.1.9", decision: "remove" },
  ]) assert.equal(parseSharingPanelAction(bad), null);
});

function loadPanel(controller, remote = { hosts: [], sent: [] }) {
  const handlers = new Map();
  const windows = [];
  class BrowserWindow {
    constructor() {
      this.visible = false;
      this.events = {};
      this.sent = [];
      const url = require("node:url").pathToFileURL(path.resolve(distMain, "../renderer/sharing-panel.html")).href;
      this.webContents = {
        mainFrame: { url }, on() {}, setWindowOpenHandler() {}, send: (channel, state) => this.sent.push(state),
      };
      windows.push(this);
    }
    on(name, cb) { this.events[name] = cb; }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    show() { this.visible = true; }
    hide() { this.visible = false; this.events.hide(); }
    destroy() { this.events.closed(); }
    setPosition(x, y) { this.position = [x, y]; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    loadFile() { return Promise.resolve(); }
  }
  const mocks = {
    electron: {
      BrowserWindow,
      ipcMain: { handle: (name, cb) => handlers.set(name, cb), on: (name, cb) => handlers.set(name, cb) },
      screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }) },
    },
    "./dlna": { getDlnaState: () => ({ status: "stopped", name: "Lumex" }) },
    "./hdr": { movieHdr: () => null },
    "./ipc": { isAllowedRendererUrl: (url, file) => url.startsWith("file:") && url.endsWith(path.basename(file)) },
    "./media-title": {}, "./store": {},
    "./remote-control": { getRemoteHosts: () => remote.hosts, refreshRemoteHosts: async () => {}, sendRemoteAction: async (...args) => { remote.sent.push(args); return { ok: true }; } },
    "./sharing-dashboard": { getSharingActivity: () => activity() },
    "./web-share-host": { getWebShareHostState: () => ({ running: false, urls: [], devices: [] }), isWebShareViewerEnabled: () => false },
  };
  const file = path.join(distMain, "sharing-panel.js");
  const instance = new Module(file, module);
  instance.filename = file;
  instance.require = (request) => mocks[request] ?? (request.startsWith(".") ? require(path.resolve(distMain, request)) : require(request));
  instance._compile(fs.readFileSync(file, "utf8"), file);
  const deps = { getController: () => controller, openLumex() {}, openSharing() {}, quit() {} };
  return { ...instance.exports, handlers, windows, open: () => instance.exports.toggleSharingPanel({ x: 1400, y: 0, width: 24, height: 24 }, deps) };
}

test("the panel opens under the icon, and the click that blurs it does not reopen it", () => {
  const p = loadPanel({});
  try {
    p.open();
    assert.equal(p.windows[0].visible, true);
    assert.deepEqual(p.windows[0].position, [1440 - 340 - 8, 28], "kept inside the display");
    p.windows[0].events.blur();
    p.open();
    assert.equal(p.windows[0].visible, false);
  } finally {
    p.destroySharingPanel();
  }
});

test("only the panel's own page may act, and a failure comes back as a message", async () => {
  const calls = [];
  const p = loadPanel({
    setBrowserShareEnabled: async (on) => { calls.push(on); return { ok: false, message: "Set a password first." }; },
    setDlnaRunning: () => { throw new Error("Bad name."); },
  });
  try {
    p.open();
    const act = p.handlers.get("lumex-panel:act");
    const { webContents } = p.windows[0];
    const own = { sender: webContents, senderFrame: webContents.mainFrame };
    await assert.rejects(act({ sender: {}, senderFrame: webContents.mainFrame }, { type: "quit" }, ""), /Untrusted/);
    await assert.rejects(act({ sender: webContents, senderFrame: { url: "file:///sharing-panel.html" } }, { type: "quit" }, ""), /Untrusted/);
    assert.deepEqual(await act(own, { type: "switch", name: "browser", on: true }, ""), { ok: false, message: "Set a password first." });
    assert.deepEqual(calls, [true]);
    assert.deepEqual(await act(own, { type: "switch", name: "dlna", on: true }, ""), { ok: false, message: "Bad name." });
    assert.equal(p.windows[0].sent.at(-1).switches.dlna.busy, false, "a failed change releases its switch");
  } finally {
    p.destroySharingPanel();
  }
});

test("a click reaches the computer it was made for, never this one in its place", async () => {
  const local = [];
  const remote = { sent: [], hosts: [{
    deviceId: "pc", deviceName: "Windows PC", streams: [], bitsPerSecond: 0, results: [],
    switches: { browser: { on: true, busy: false }, tv: { on: false, busy: false }, dlna: { on: false, busy: false } },
  }] };
  const p = loadPanel({ setDlnaRunning: (on) => local.push(on) }, remote);
  try {
    p.open();
    const { webContents } = p.windows[0];
    const act = (action, computer) => p.handlers.get("lumex-panel:act")({ sender: webContents, senderFrame: webContents.mainFrame }, action, computer);
    const turnOn = { type: "switch", name: "dlna", on: true };
    await act({ type: "choose-computer", id: "pc" }, "");
    assert.equal(p.windows[0].sent.at(-1).switches.browser.on, true, "shows the other computer");
    await act(turnOn, "pc");
    assert.deepEqual([remote.sent, local], [[["pc", turnOn]], []]);
    remote.hosts = [];
    assert.equal((await act(turnOn, "pc")).ok, false);
    assert.deepEqual(local, [], "the other computer went away before the click");
  } finally {
    p.destroySharingPanel();
  }
});
