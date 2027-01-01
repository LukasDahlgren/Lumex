// The macOS menu bar sharing panel: its view of live activity, its action checks, and its window (headless).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const distMain = path.resolve(__dirname, "../dist/main");
const { buildPanelTransfers, buildSharingPanelState, parseSharingPanelAction } = require(path.join(distMain, "sharing-panel-state.js"));

const DUNE = "Movies/Dune.2021.mkv";
const activity = (over = {}) => ({
  generatedAt: 0, dlnaRunning: false, clients: [],
  totals: { activeStreams: 0, bitsPerSecond: 0, bytesSent: 0, clientsOnline: 0 }, ...over,
});
const build = (over = {}) => buildSharingPanelState({
  activity: activity(over.activity), dlna: { status: "stopped", name: "Lumex", ...over.dlna },
  web: { running: false, urls: [], devices: [], ...over.web }, browserOn: Boolean(over.browserOn), busy: new Set(over.busy),
  movie: (p) => (p === DUNE ? { title: "Dune", resolution: "4K", hdr: "HDR10", posterUrl: "https://img.test/dune.jpg" } : null),
  limit: { maxBitrateMbps: 20, maxResolution: 0 }, driveBitsPerSecond: 7e6,
  home: over.home, away: over.away, awayKind: over.awayKind,
});
const browserStream = (over) => ({
  playbackId: "playback-1", sessionId: "s", movieId: "m", relPath: DUNE, delivery: "direct",
  startedAt: 0, lastActivityAt: 0, openRanges: 1, requests: 1, bytesSent: 1, sourceBytes: 1, bitsPerSecond: 5e6, ...over,
});

test("switches follow each service, and a change in flight is busy", () => {
  const s = build({ browserOn: true, busy: ["browser"], dlna: { status: "starting" } });
  assert.deepEqual(s.switches, { browser: { on: true, busy: true }, tv: { on: false, busy: false }, dlna: { on: true, busy: true } },
    "the removed TV app's switch is still reported, always off, for older remotes");
  assert.equal(build({ dlna: { error: "No network" } }).switches.dlna.error, "No network");
});

test("At home and Away from home are reported beside the older Browser streaming switch", () => {
  const s = build({
    browserOn: true, busy: ["away"],
    home: { on: true }, away: { on: true, error: "Paused. Open Tailscale on this computer to continue." }, awayKind: "tailscale",
  });
  assert.deepEqual(s.home, { on: true, busy: false });
  assert.deepEqual(s.away, { on: true, busy: true, error: "Paused. Open Tailscale on this computer to continue." });
  assert.equal(s.awayKind, "tailscale");
  assert.equal(s.switches.browser.on, true, "older remotes still read the combined switch");
  const named = build({ activity: { browser: { limits: { maxTranscodes: 1 }, totals: { activeTranscodes: 0 }, streams: [browserStream({ deviceName: "Pixel" })] } } });
  assert.equal(named.streams[0].device, "Pixel");
});

test("the limit, health and public address describe this computer", () => {
  const idle = build({ browserOn: true });
  assert.deepEqual(idle.limit, { maxBitrateMbps: 20, maxResolution: 0 });
  assert.deepEqual(idle.health, { driveBitsPerSecond: 7e6, conversions: 0, maxConversions: 1 });
  assert.equal("publicUrl" in idle, false);
  const browser = { publicUrl: "https://lumex.example/", streams: [], limits: { maxTranscodes: 3 }, totals: { activeTranscodes: 2 } };
  const on = build({ browserOn: true, activity: { browser } });
  assert.deepEqual([on.publicUrl, on.health.conversions, on.health.maxConversions], ["https://lumex.example/", 2, 3]);
  assert.equal(build({ activity: { browser } }).publicUrl, undefined, "no address while browser access is off");
  assert.equal(build({ browserOn: true, activity: { browser: { ...browser, publicUrl: "http://lumex.example/" } } }).publicUrl, undefined);
});

test("browser streams carry the movie's format and say when the video is converted", () => {
  const { streams } = build({ activity: { browser: { limits: { maxTranscodes: 1 }, totals: { activeTranscodes: 1 }, streams: [
    browserStream({}),
    browserStream({ playbackId: "playback-2", delivery: "transcode", quality: "20mbps", status: "paused" }),
    browserStream({ playbackId: "playback-3", preloading: true }),
    browserStream({ playbackId: "playback-4", status: "ended" }),
  ] } } });
  assert.deepEqual(streams.map((s) => s.playbackId), ["playback-1", "playback-2"], "only what someone is watching");
  assert.deepEqual([streams[0].title, streams[0].resolution, streams[0].hdr, streams[0].posterUrl, streams[0].target], ["Dune", "4K", "HDR10", "https://img.test/dune.jpg", undefined]);
  assert.deepEqual([streams[1].delivery, streams[1].target, streams[1].status], ["transcode", "20 Mbps", "Paused"]);
});

test("TVs appear while they play, with the name they were given", () => {
  const client = (over) => ({ source: "dlna", key: "k", online: true, activeStreams: 0, bytesSent: 0, bitsPerSecond: 0, relPath: DUNE, ...over });
  const { streams } = build({
    dlna: { allowedIps: [{ ip: "192.168.1.9", label: "Bedroom", addedAt: "" }] },
    activity: { clients: [
      client({ key: "192.168.1.9", activeStreams: 1 }),
      client({ key: "192.168.1.8", activeStreams: 1, userAgent: "SEC_HHP Samsung", relPath: "Movies/Heat.mkv" }),
    ] },
  });
  assert.deepEqual(streams.map((s) => [s.source, s.device, s.title, s.status]), [
    ["dlna", "Bedroom", "Dune", "Streaming"], ["dlna", "Samsung TV", "Heat", "Streaming"],
  ]);
  assert.equal(streams[1].resolution, undefined, "an unprobed movie claims no format");
});

test("only well-formed panel actions are accepted", () => {
  for (const ok of [
    { type: "switch", name: "dlna", on: true }, { type: "switch", name: "home", on: true }, { type: "switch", name: "away", on: false },
    { type: "stop-stream", playbackId: "playback-1" },
    { type: "answer-tv", ip: "192.168.1.9", decision: "block" }, { type: "quit" },
    { type: "set-limit", maxBitrateMbps: 0, maxResolution: 1080 }, { type: "set-limit", maxBitrateMbps: 8, maxResolution: 0 },
    { type: "set-access-mode", mode: "tailscale" }, { type: "set-access-mode", mode: "public" },
    { type: "forget-host" }, { type: "copy-link" },
  ]) assert.deepEqual(parseSharingPanelAction({ ...ok, extra: 1 }), ok);
  for (const bad of [
    null, "quit", {}, { type: "switch", name: "gateway", on: true }, { type: "switch", name: "tv", on: "yes" },
    { type: "stop-stream", playbackId: "../x" }, { type: "answer-tv", ip: "192.168.1.9", decision: "remove" },
    { type: "answer-tv", ip: "8.8.8.8", decision: "block" },
    { type: "set-limit", maxBitrateMbps: 201, maxResolution: 0 }, { type: "set-limit", maxBitrateMbps: "20", maxResolution: 0 }, { type: "set-limit", maxBitrateMbps: 20 },
    { type: "set-access-mode", mode: "lan" }, { type: "set-access-mode", mode: true }, { type: "set-access-mode" },
  ]) assert.equal(parseSharingPanelAction(bad), null);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** `remote` can be changed while the panel runs: hosts, allowed, down, pendingTvs. */
function loadPanel(controller, remote = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-panel-"))) {
  const calls = { posters: [], sent: [], notices: [], copied: [], refreshes: [] };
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
  class Notification {
    static isSupported() { return true; }
    constructor({ body }) { this.body = body; }
    on(name, cb) { this[name] = cb; }
    show() { calls.notices.push(this); }
  }
  let listed = [];
  const mocks = {
    electron: {
      BrowserWindow, Notification, clipboard: { writeText: (text) => calls.copied.push(text) },
      ipcMain: { handle: (name, cb) => handlers.set(name, cb), on: (name, cb) => handlers.set(name, cb) },
      screen: Object.fromEntries(["getDisplayNearestPoint", "getPrimaryDisplay"].map((name) => [name, () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })])),
    },
    "./config": { getDataDir: () => dir },
    "./dlna": { getDlnaState: () => ({ status: "stopped", name: "Lumex", pendingDevices: remote.pendingTvs }), getDlnaSettings: () => ({}) },
    "./drive-activity": { getDriveActivity: () => ({ readPerSecond: 1000 }) },
    "./hdr": { movieHdr: () => null },
    "./ipc": { isAllowedRendererUrl: (url, file) => url.startsWith("file:") && url.endsWith(path.basename(file)) },
    "./jobs": {
      getMergedJobs: async () => remote.jobs ?? {},
      onJobsChanged: (cb) => {
        remote.notifyJobs = cb;
        return () => { if (remote.notifyJobs === cb) remote.notifyJobs = null; };
      },
    },
    "./media": {}, "./media-title": {}, "./up-next": { fetchUpNextPosterBase64: async (url) => { calls.posters.push(url); return url.includes("dune") ? "AA" : null; } }, "./store": {},
    "./remote-control": {
      getRemoteHosts: () => listed,
      refreshRemoteHosts: async (opts) => { calls.refreshes.push(opts?.watch !== false); if (remote.down) throw new Error("down"); listed = remote.hosts ?? []; },
      sendRemoteAction: async (...args) => { calls.sent.push(args); return remote.answer ?? { ok: true }; },
      getRemoteControlStatus: () => ({ available: true, allowed: Boolean(remote.allowed) }),
    },
    "./remote-host": {
      isRemoteHostEnabled: () => Boolean(remote.streaming),
    },
    "./tray": { resolveIconPath: () => null },
    "./sharing-dashboard": { getSharingActivity: () => activity() },
    "./home-share-service": {
      isBrowserSwitchOn: () => false,
      localSharingWays: () => ({ home: { on: false }, away: { on: false }, awayKind: "tailscale" }),
    },
  };
  const file = path.join(distMain, "sharing-panel.js");
  const instance = new Module(file, module);
  instance.filename = file;
  instance.require = (request) => mocks[request] ?? (request.startsWith(".") ? require(path.resolve(distMain, request)) : require(request));
  instance._compile(fs.readFileSync(file, "utf8"), file);
  const deps = {
    getController: () => controller, openLumex() {}, openSharing() {}, quit() {},
  };
  const act = (action, computer) => {
    const { webContents } = windows[0];
    return handlers.get("lumex-panel:act")({ sender: webContents, senderFrame: webContents.mainFrame }, action, computer);
  };
  return {
    ...instance.exports, ...calls, handlers, windows, dir, act, shown: () => windows[0].sent.at(-1),
    startWatch: () => instance.exports.startSharingPanelWatch(deps),
    open: async () => { instance.exports.toggleSharingPanel({ x: 1400, y: 0, width: 24, height: 24 }, deps); await settle(); },
  };
}

test("the panel opens under the icon, and the click that blurs it does not reopen it", async () => {
  const p = loadPanel({});
  try {
    await p.open();
    assert.equal(p.windows[0].visible, true);
    assert.deepEqual(p.windows[0].position, [1440 - 340 - 8, 28], "kept inside the display");
    p.windows[0].events.blur();
    await p.open();
    assert.equal(p.windows[0].visible, false);
  } finally {
    p.destroySharingPanel();
  }
});

test("only the panel's own page may act, and a failure comes back as a message", async () => {
  const calls = [];
  const p = loadPanel({
    setBrowserStreaming: async (on) => { calls.push(on); return { ok: false, message: "Set a password first." }; },
    setHomeShare: async (on) => { calls.push(["home", on]); return { ok: true }; },
    setAwayShare: async (on) => { calls.push(["away", on]); return { ok: false, message: "Needs Tailscale on this computer" }; },
    setDlnaRunning: () => { throw new Error("Bad name."); },
  });
  try {
    await p.open();
    const act = p.handlers.get("lumex-panel:act");
    const { webContents } = p.windows[0];
    const own = { sender: webContents, senderFrame: webContents.mainFrame };
    await assert.rejects(act({ sender: {}, senderFrame: webContents.mainFrame }, { type: "quit" }, ""), /Untrusted/);
    await assert.rejects(act({ sender: webContents, senderFrame: { url: "file:///sharing-panel.html" } }, { type: "quit" }, ""), /Untrusted/);
    assert.deepEqual(await act(own, { type: "switch", name: "browser", on: true }, ""), { ok: false, message: "Set a password first." });
    assert.deepEqual(calls, [true]);
    assert.deepEqual(await act(own, { type: "switch", name: "home", on: true }, ""), { ok: true });
    assert.deepEqual(await act(own, { type: "switch", name: "away", on: true }, ""), { ok: false, message: "Needs Tailscale on this computer" });
    assert.deepEqual(calls, [true, ["home", true], ["away", true]]);
    assert.deepEqual(await act(own, { type: "switch", name: "dlna", on: true }, ""), { ok: false, message: "Bad name." });
    assert.equal(p.windows[0].sent.at(-1).switches.dlna.busy, false, "a failed change releases its switch");
  } finally {
    p.destroySharingPanel();
  }
});

const pc = (over = {}) => ({
  deviceId: "pc", deviceName: "Windows PC", streams: [], bitsPerSecond: 0, results: [], pending: [],
  switches: { browser: { on: true, busy: false }, tv: { on: false, busy: false }, dlna: { on: false, busy: false } }, ...over,
});
const turnOn = { type: "switch", name: "dlna", on: true };

test("the host is shown by default, stays shown while offline, and can be switched to This Mac without snapping back", async () => {
  const local = [];
  const controller = { setDlnaRunning: (on) => local.push(on) };
  const remote = { hosts: [pc({ publicUrl: "https://lumex.example/" })] };
  const p = loadPanel(controller, remote);
  await p.open();
  try {
    assert.deepEqual(
      [p.shown().computer, p.shown().host.online, p.shown().switches.browser.on, p.shown().computers],
      ["pc", true, true, [{ id: "pc", name: "Windows PC", online: true }, { id: "", name: "This Mac" }]],
    );
    await p.act({ type: "copy-link" }, "pc");
    assert.deepEqual(p.copied, ["https://lumex.example/"]);
    assert.equal((await p.act({ type: "forget-host" }, "pc")).ok, false, "an online host would come straight back");
    await p.act(turnOn, "pc");
    assert.deepEqual([p.sent, local], [[["pc", turnOn]], []]);
    const limit = { type: "set-limit", maxBitrateMbps: 20, maxResolution: 0 };
    const twice = await Promise.all([p.act(limit, "pc"), p.act(limit, "pc")]);
    assert.deepEqual([twice.map((r) => r.ok), p.sent.length], [[true, false], 2], "no second send while the first is on its way");
  } finally {
    p.destroySharingPanel();
  }

  remote.hosts = [];
  const later = loadPanel(controller, remote, p.dir);
  await later.open();
  try {
    const { computer, host, switches, publicUrl, computers } = later.shown();
    assert.deepEqual([computer, host.name, host.online, typeof host.lastSeenAt, switches.browser.on, publicUrl], ["pc", "Windows PC", false, "number", false, undefined]);
    assert.deepEqual(computers, [{ id: "pc", name: "Windows PC", online: false }, { id: "", name: "This Mac" }]);
    assert.deepEqual(await later.act(turnOn, "pc"), { ok: false, message: "Windows PC is not reachable right now." });
    assert.deepEqual([later.sent, local], [[], []], "never this Mac in its place");

    // Switching to This Mac keeps Windows PC in the switcher and lets local controls work.
    assert.equal((await later.act({ type: "choose-computer", id: "" }, "pc")).ok, true);
    assert.deepEqual([later.shown().computer, later.shown().host], ["", undefined]);
    assert.deepEqual(later.shown().computers, [{ id: "pc", name: "Windows PC", online: false }, { id: "", name: "This Mac" }]);
    assert.equal((await later.act(turnOn, "")).ok, true);
    assert.deepEqual(local, [true]);

    // Switching back to the offline saved host works, and forgetting removes it.
    assert.equal((await later.act({ type: "choose-computer", id: "pc" }, "")).ok, true);
    assert.equal(later.shown().computer, "pc");
    assert.equal((await later.act({ type: "forget-host" }, "pc")).ok, true);
    assert.deepEqual([later.shown().computer, later.shown().host, later.shown().computers], ["", undefined, []]);
  } finally {
    later.destroySharingPanel();
  }
});

test("a few failed refreshes do not flicker, and a stale answer counts as offline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1e12 });
  const remote = { hosts: [pc()] };
  const p = loadPanel({}, remote);
  await p.open();
  try {
    remote.down = true;
    for (let i = 0; i < 5; i++) { t.mock.timers.tick(2000); await settle(); }
    assert.equal(p.shown().host.online, true);
    t.mock.timers.tick(25_000);
    assert.equal(p.shown().host.online, false);
  } finally {
    p.destroySharingPanel();
  }
});

test("a computer that allows control does not pick a host on its own, but can be given one", async () => {
  const p = loadPanel({}, { allowed: true, hosts: [pc(), pc({ deviceId: "nas", deviceName: "NAS" })] });
  await p.open();
  try {
    assert.deepEqual([p.shown().computer, p.shown().computers.map((c) => c.id)], ["", ["pc", "nas", ""]]);
    assert.equal((await p.act({ type: "choose-computer", id: "gone" }, "")).ok, false);
    await p.act({ type: "choose-computer", id: "nas" }, "");
    assert.equal(p.shown().host.name, "NAS");
    assert.equal((await p.act(turnOn, "pc")).ok, false, "drawn for the other host");
    assert.deepEqual(p.sent, []);
  } finally {
    p.destroySharingPanel();
  }
});

test("a TV is answered only while it asks", async () => {
  const answered = [];
  const remote = { pendingTvs: [{ ip: "192.168.1.9" }] };
  const p = loadPanel({ respondDlnaDevice: (...args) => answered.push(args) }, remote);
  await p.open();
  try {
    const answer = (ip) => p.act({ type: "answer-tv", ip, decision: "remember" }, "");
    assert.deepEqual(await answer("192.168.1.8"), { ok: false, message: "That TV is no longer asking." });
    assert.equal((await answer("192.168.1.9")).ok, true);
    assert.deepEqual(answered, [["192.168.1.9", "remember"]]);
  } finally {
    p.destroySharingPanel();
  }
});

test("a playing movie's poster is fetched once and given to the page as an image", async () => {
  const stream = (id, posterUrl) => ({ id, title: id, bitsPerSecond: 0, posterUrl });
  const p = loadPanel({}, { hosts: [pc({ streams: [stream("a", "https://img.test/dune.jpg"), stream("b", "https://img.test/gone.jpg"), stream("c")] })] });
  try {
    await p.open();
    assert.deepEqual(p.shown().streams.map((s) => s.poster), ["data:image/jpeg;base64,AA", undefined, undefined]);
    await p.act({ type: "choose-computer", id: "pc" }, "pc");
    assert.deepEqual(p.posters, ["https://img.test/dune.jpg", "https://img.test/gone.jpg"], "a failed one is not asked for every second");
  } finally {
    p.destroySharingPanel();
  }
});

test("a Mac that allows control can still pick the only host by hand and switch back", async () => {
  const p = loadPanel({}, { allowed: true, hosts: [pc()] });
  try {
    await p.open();
    assert.deepEqual([p.shown().computer, p.shown().computers], ["", [{ id: "pc", name: "Windows PC", online: true }, { id: "", name: "This Mac" }]]);
    await p.act({ type: "choose-computer", id: "pc" }, "");
    assert.deepEqual([p.shown().computer, p.shown().computers], ["pc", [{ id: "pc", name: "Windows PC", online: true }, { id: "", name: "This Mac" }]]);
    await p.act({ type: "choose-computer", id: "" }, "pc");
    assert.equal(p.shown().computer, "");
  } finally {
    p.destroySharingPanel();
  }
});

test("active local and synced transfers appear in panel state and update when jobs change", async () => {
  const built = buildPanelTransfers({
    done: { id: "done", url: "", filename: "Old.mkv", status: "done", log: "" },
    q: { id: "q", url: "", filename: "Queued.mkv", kind: "upload", status: "queued", startedAt: 10, log: "" },
    u: { id: "u", url: "https://cdn.example.com/file", filename: "", kind: "copyurl", status: "running", startedAt: 1, log: "Connecting..." },
    p: { id: "p", url: "", filename: "Paused.mkv", kind: "download", status: "paused", startedAt: 5, stats: { bytes: 50, totalBytes: 100, percentage: 50, speed: 999, eta: 10, name: null }, log: "" },
    r: { id: "r", url: "", filename: "Movies/Dune.2021.mkv", kind: "copyurl", status: "running", startedAt: 20, remote: true, deviceName: "Windows PC", stats: { bytes: 200, totalBytes: 1000, percentage: 20, speed: 12_500_000, eta: 185, name: null }, log: "" },
  });
  assert.deepEqual(built, [
    { id: "u", title: "Fetching name…", kind: "URL download", status: "running" },
    { id: "r", title: "Dune.2021", kind: "URL download", status: "running", percent: 20, bytesPerSecond: 12_500_000, etaSec: 185, deviceName: "Windows PC" },
    { id: "p", title: "Paused", kind: "Download", status: "paused", percent: 50 },
    { id: "q", title: "Queued", kind: "Upload", status: "queued" },
  ]);

  const remote = {
    jobs: {
      j1: { id: "j1", url: "", filename: "Arrival.2016.mkv", kind: "upload", status: "running", stats: { bytes: 1, totalBytes: 2, percentage: 50, speed: 10_485_760, eta: 45, name: null }, log: "" },
    },
  };
  const p = loadPanel({}, remote);
  try {
    await p.open();
    assert.deepEqual(p.shown().transfers, [
      { id: "j1", title: "Arrival.2016", kind: "Upload", status: "running", percent: 50, bytesPerSecond: 10_485_760, etaSec: 45 },
    ]);
    remote.jobs = {};
    remote.notifyJobs();
    await settle();
    assert.deepEqual(p.shown().transfers, []);
  } finally {
    p.destroySharingPanel();
  }
});

test("the closed panel checks quietly, and a notification opens it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1e12 });
  const remote = { hosts: [pc({ pending: [{ ip: "192.168.1.9", name: "Samsung TV" }] })] };
  const p = loadPanel({}, remote);
  try {
    p.startWatch();
    for (let i = 0; i < 3; i++) { t.mock.timers.tick(20_000); await settle(); }
    assert.deepEqual(p.refreshes, [false, false, false]);
    assert.deepEqual(p.notices.map((n) => n.body), ["Samsung TV wants to connect"]);
    p.notices[0].click();
    await settle();
    assert.equal(p.windows[0].visible, true);
    assert.equal(p.shown().host.online, true);
  } finally {
    p.destroySharingPanel();
  }
  const host = loadPanel({}, { allowed: true, hosts: [pc()] });
  host.startWatch();
  t.mock.timers.tick(60_000);
  assert.deepEqual(host.refreshes, [], "the host itself does not watch");
  host.destroySharingPanel();
});
