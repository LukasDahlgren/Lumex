/**
 * Headless tests for Lumex Web Sharing #6 (bounded forward buffering respecting browser quota
 * and mobile) and #8 (startup hold: first frame ready + 3 s buffered with timeout, short video,
 * resume, and user pause handling). Zero windows, zero network, zero Drive.
 */
const assert = require("node:assert/strict");
const moduleApi = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { describe, test } = require("node:test");

const webShareRoot = path.resolve(__dirname, "..", "src", "web-share");
const loadWebShare = (rel, query = "") => import(`${pathToFileURL(path.join(webShareRoot, rel)).href}${query}`);

if (typeof moduleApi.registerHooks === "function") {
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentQuery = context.parentURL && context.parentURL.includes("?run=")
        ? context.parentURL.slice(context.parentURL.indexOf("?run="))
        : "";
      if (specifier.startsWith("/assets/")) {
        const target = path.join(webShareRoot, "assets", specifier.slice("/assets/".length));
        return { url: `${pathToFileURL(target).href}${parentQuery}`, shortCircuit: true };
      }
      if (parentQuery && (specifier.startsWith("./") || specifier.startsWith("../"))) {
        const resolved = nextResolve(specifier, context);
        if (resolved.url.startsWith("file://") && !resolved.url.includes("?run=")) {
          return { ...resolved, url: `${resolved.url}${parentQuery}` };
        }
        return resolved;
      }
      return nextResolve(specifier, context);
    },
  });
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function makeTimeRanges(pairs) {
  return {
    length: pairs.length,
    start: (i) => pairs[i][0],
    end: (i) => pairs[i][1],
  };
}

function makeFakeClock() {
  let now = 10_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), interval: null });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextId++;
      const step = Math.max(1, Number(ms) || 1);
      timers.set(id, { fn, at: now + step, interval: step });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let soonest = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!soonest || t.at < soonest[1].at)) soonest = [id, t];
        }
        if (!soonest) break;
        const [id, t] = soonest;
        if (t.interval !== null) t.at += t.interval;
        else timers.delete(id);
        now = t.at;
        t.fn();
      }
      now = target;
    },
    clearAll() {
      timers.clear();
    },
  };
}

class FakeClassList {
  constructor(el) { this.el = el; }
  _set() { return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean)); }
  _write(s) { this.el.className = [...s].join(" "); }
  add(...n) { const s = this._set(); n.forEach((x) => s.add(x)); this._write(s); }
  remove(...n) { const s = this._set(); n.forEach((x) => s.delete(x)); this._write(s); }
  toggle(n, force) {
    const s = this._set();
    const on = force === undefined ? !s.has(n) : Boolean(force);
    if (on) s.add(n); else s.delete(n);
    this._write(s);
    return on;
  }
  contains(n) { return this._set().has(n); }
}

class FakeElement {
  constructor(tag, id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.attributes = {};
    this.style = {
      props: new Map(),
      setProperty(k, v) { this.props.set(k, String(v)); },
      getPropertyValue(k) { return this.props.get(k) || ""; },
    };
    this.className = "";
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.value = "";
    this.min = "0";
    this.max = "100";
    this.step = "1";
    this.textContent = "";
    this._listeners = new Map();
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.readyState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    this.volume = 1;
    this.muted = false;
    this.playbackRate = 1;
    this.preload = "metadata";
    this.src = "";
    this.buffered = makeTimeRanges([]);
    this.error = null;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.playCalls = 0;
    this.pauseCalls = 0;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  removeAttribute(k) { delete this.attributes[k]; if (k === "src") this.src = ""; }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const event = { target: this, preventDefault() {}, ...ev };
    for (const fn of [...(this._listeners.get(event.type) || [])]) fn(event);
  }
  click() { this.dispatchEvent({ type: "click" }); }
  appendChild(c) { this.children.push(c); return c; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  closest() { return null; }
  canPlayType() { return ""; }
  load() {}
  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

function makeFakeHlsClass() {
  const instances = [];
  class FakeHls {
    constructor(config) {
      this.config = { ...config };
      this.handlers = new Map();
      this.levels = [];
      this.currentLevel = -1;
      this.startLevel = -1;
      this.loadLevel = -1;
      this.attachedVideo = null;
      this.loadedUrl = null;
      this.destroyed = false;
      instances.push(this);
    }
    static isSupported() { return true; }
    on(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    off(ev, fn) {
      const list = this.handlers.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    emit(ev, data) {
      for (const fn of [...(this.handlers.get(ev) || [])]) fn(ev, data);
    }
    attachMedia(video) {
      this.attachedVideo = video;
      this.emit(FakeHls.Events.MEDIA_ATTACHED, {});
    }
    loadSource(url) { this.loadedUrl = url; }
    startLoad() {}
    recoverMediaError() {}
    destroy() { this.destroyed = true; }
  }
  FakeHls.Events = {
    MEDIA_ATTACHED: "hlsMediaAttached",
    MANIFEST_LOADED: "hlsManifestLoaded",
    MANIFEST_PARSED: "hlsManifestParsed",
    LEVEL_SWITCHED: "hlsLevelSwitched",
    FRAG_LOADED: "hlsFragLoaded",
    FRAG_BUFFERED: "hlsFragBuffered",
    ERROR: "hlsError",
  };
  FakeHls.ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
  return { FakeHls, instances };
}

function makeJsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

async function runPlayerHarness(runId, {
  search = "?movieId=m1",
  delivery = "hls",
  durationSec = 3600,
  bitrateKbps = 15000,
  userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0",
  deviceMemory = 8,
  saveData = false,
  withHls = false,
  nativeHls = false,
  sourceVideo = null,
  rejectCodec = false,
  supportsVideoReason = undefined,
  lossless = false,
  storage = null,
  legacyReports = null,
} = {}) {
  const clock = makeFakeClock();
  const byId = new Map();
  const ids = [
    ["playerStage", "main", true], ["videoEl", "video", false],
    ["subtitlePgsCanvas", "canvas", true], ["subtitleOverlay", "div", false], ["subtitleText", "div", true],
    ["infoPanel", "aside", true], ["infoClose", "button", false], ["infoRows", "dl", false],
    ["streamGraph", "canvas", false], ["streamLogCopy", "button", false], ["bufferingOverlay", "div", true],
    ["gestureOverlay", "div", true], ["gestureMovieTitle", "p", false], ["playFullscreenBtn", "button", false],
    ["errorOverlay", "div", true], ["errorTitle", "p", false], ["errorMessage", "p", false],
    ["retryBtn", "button", false], ["errorReadyBtn", "button", false], ["hudTop", "header", false],
    ["stopBtn", "button", false], ["hudCenterTransport", "div", false], ["backBtn", "button", false],
    ["playPauseBtn", "button", false], ["playPausePath", "path", false], ["forwardBtn", "button", false],
    ["hudBottom", "section", false], ["hudMovieTitle", "h1", false], ["hudMovieMeta", "span", false],
    ["muteBtn", "button", false], ["volumeWavesPath", "path", false], ["volumeRange", "input", false],
    ["audioWrap", "div", true], ["audioBtn", "button", false], ["audioMenu", "div", true], ["audioList", "div", false],
    ["subtitleWrap", "div", true], ["subtitleBtn", "button", false], ["subtitleMenu", "div", true],
    ["subtitleTracksView", "div", false], ["subtitleSettingsView", "div", true],
    ["subSettingsBtn", "button", false], ["subSettingsBack", "button", false], ["subtitleList", "div", false],
    ["subSize", "input", false], ["subSizeOut", "output", false],
    ["subBrightness", "input", false], ["subBrightnessOut", "output", false], ["subHeight", "input", false], ["subHeightOut", "output", false],
    ["qualityWrap", "div", true], ["qualityBtn", "button", false], ["qualityMenu", "div", true], ["qualityList", "div", false],
    ["infoBtn", "button", false], ["airplayBtn", "button", true], ["pipBtn", "button", true], ["rotateBtn", "button", true],
    ["fullscreenBtn", "button", false], ["fullscreenPath", "path", false], ["seekPreview", "output", true],
    ["elapsedLabel", "span", false], ["seekRange", "input", false], ["durationLabel", "span", false],
  ];
  for (const [id, tag, hidden] of ids) {
    const el = new FakeElement(tag, id);
    el.hidden = hidden;
    byId.set(id, el);
  }
  const docListeners = new Map();
  if (nativeHls) byId.get("videoEl").canPlayType = type => rejectCodec && type.includes("hvc1") ? "" : "probably";
  const doc = {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    head: new FakeElement("head"),
    hidden: false,
    title: "",
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const event = { target: doc.body, preventDefault() {}, ...ev };
      for (const fn of [...(docListeners.get(event.type) || [])]) fn(event);
    },
  };

  const hlsHarness = withHls ? makeFakeHlsClass() : null;
  const fakeWin = {
    location: { origin: "https://lumex.example", pathname: "/player", search, hash: "", replace() {}, reload() {} },
    parent: null,
    frameElement: null,
    innerWidth: /mobile|android|iphone/i.test(userAgent) ? 390 : 1440,
    innerHeight: /mobile|android|iphone/i.test(userAgent) ? 844 : 900,
    scrollTo() {},
    matchMedia: () => ({ matches: false }),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    setInterval: (fn, ms) => clock.setInterval(fn, ms),
    clearInterval: (id) => clock.clearInterval(id),
    addEventListener() {},
    removeEventListener() {},
    ...(hlsHarness ? { Hls: hlsHarness.FakeHls } : {}),
  };
  fakeWin.parent = fakeWin;

  const mockFetch = async (url, options) => {
    if (url === "/api/session") {
      return makeJsonResponse(200, {
        role: "viewer",
        supportsVideoReason,
        permissions: ["browse", "play"],
        csrfToken: "csrf-1",
        expiresAtMs: Date.now() + 3_600_000,
      });
    }
    if (url === "/api/library") {
      return makeJsonResponse(200, {
        movies: [{ id: "m1", title: "Test Movie", durationSec, delivery, playable: true }],
        watchlist: [],
      });
    }
    if (url === "/api/movie/m1") {
      return makeJsonResponse(200, {
        movieId: "m1",
        delivery,
        sourceVideo,
        audioTracks: [{ id: "a0", label: "English", codec: lossless ? "TrueHD" : "aac", lossless, delivered: "copy", default: true }],
        subtitleTracks: [],
        playback: { mode: delivery === "hls" ? "compatible" : "original", container: delivery === "hls" ? "MKV" : "MP4", videoCodec: "H.264", bitrateKbps },
      });
    }
    if (url === "/api/stream/m1") {
      return makeJsonResponse(200, { token: "tok-123", idleTimeoutSec: 600 });
    }
    if (url === "/api/playback") {
      if (legacyReports) {
        const report = JSON.parse(options.body);
        legacyReports.push(report);
        if ("reportSeq" in report) return makeJsonResponse(400, { error: "bad_request" });
      }
      return makeJsonResponse(200, { ok: true });
    }
    return makeJsonResponse(404, { ok: false, error: "not_found" });
  };
  fakeWin.fetch = mockFetch;

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    HTMLMediaElement: globalThis.HTMLMediaElement,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    performance: Object.getOwnPropertyDescriptor(globalThis, "performance"),
  };

  globalThis.window = fakeWin;
  globalThis.document = doc;
  globalThis.fetch = mockFetch;
  globalThis.localStorage = storage || { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.HTMLMediaElement = { HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: 4 };
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent, deviceMemory, connection: { saveData } },
    configurable: true,
  });
  Object.defineProperty(globalThis, "performance", {
    value: { now: () => clock.now() },
    configurable: true,
  });

  await loadWebShare("assets/player.js", `?run=${runId}`);
  await flushMicrotasks();

  return {
    clock,
    doc,
    byId,
    video: byId.get("videoEl"),
    hlsInstances: hlsHarness ? hlsHarness.instances : [],
    async cleanup() {
      await flushMicrotasks(4);
      clock.clearAll();
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.fetch = saved.fetch;
      globalThis.localStorage = saved.localStorage;
      globalThis.sessionStorage = saved.sessionStorage;
      globalThis.HTMLMediaElement = saved.HTMLMediaElement;
      if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
      else delete globalThis.navigator;
      if (saved.performance) Object.defineProperty(globalThis, "performance", saved.performance);
      else delete globalThis.performance;
    },
  };
}

describe("Web Sharing #6: bounded forward buffering (quota & mobile)", () => {
  test("detectBufferProfile distinguishes desktop, mobile, and constrained devices", async () => {
    const m = await loadWebShare("assets/playback-buffer.js");
    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130", deviceMemory: 8 },
      window: { innerWidth: 1920, matchMedia: () => ({ matches: false }) },
    }).kind, "desktop");

    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36", deviceMemory: 8 },
      window: { innerWidth: 412 },
    }).kind, "mobile");

    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", deviceMemory: 6 },
      window: { innerWidth: 390 },
    }).kind, "mobile");

    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0", userAgentData: { mobile: true }, deviceMemory: 8 },
      window: {},
    }).kind, "mobile");

    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0)", deviceMemory: 4 },
      window: { innerWidth: 1440 },
    }).kind, "mobile");

    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0)", deviceMemory: 8, connection: { saveData: true } },
      window: { innerWidth: 1440 },
    }).kind, "constrained");

    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0", deviceMemory: 2 },
      window: { innerWidth: 1440 },
    }).kind, "constrained");

    // Desktop touchscreen laptop (coarse pointer + wide viewport) stays desktop.
    assert.equal(m.detectBufferProfile({
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0)", deviceMemory: 16 },
      window: { innerWidth: 1440, matchMedia: () => ({ matches: true }) },
    }).kind, "desktop");
  });

  test("computeHlsBufferConfig bounds forward seconds by bitrate, byte budget, and profile", async () => {
    const m = await loadWebShare("assets/playback-buffer.js");

    // Desktop: 120 MB budget, 6 s back, [6..60] s ahead
    assert.deepEqual(m.computeHlsBufferConfig(m.DESKTOP_BUFFER_PROFILE, { bitrateBps: 8_000_000 }), {
      maxBufferLength: 60, maxMaxBufferLength: 60, maxBufferSize: 120_000_000, backBufferLength: 6,
    });
    assert.deepEqual(m.computeHlsBufferConfig(m.DESKTOP_BUFFER_PROFILE, { bitrateBps: 15_000_000 }), {
      maxBufferLength: 58, maxMaxBufferLength: 58, maxBufferSize: 120_000_000, backBufferLength: 6,
    });
    assert.deepEqual(m.computeHlsBufferConfig(m.DESKTOP_BUFFER_PROFILE, { bitrateBps: 75_000_000 }), {
      maxBufferLength: 6, maxMaxBufferLength: 6, maxBufferSize: 120_000_000, backBufferLength: 6,
    });
    assert.deepEqual(m.computeHlsBufferConfig(m.DESKTOP_BUFFER_PROFILE, { bitrateBps: 0 }), {
      maxBufferLength: 30, maxMaxBufferLength: 30, maxBufferSize: 120_000_000, backBufferLength: 6,
    });

    // Mobile: 45 MB budget, 4 s back, [6..25] s ahead
    assert.deepEqual(m.computeHlsBufferConfig(m.MOBILE_BUFFER_PROFILE, { bitrateBps: 8_000_000 }), {
      maxBufferLength: 25, maxMaxBufferLength: 25, maxBufferSize: 45_000_000, backBufferLength: 4,
    });
    assert.deepEqual(m.computeHlsBufferConfig(m.MOBILE_BUFFER_PROFILE, { bitrateBps: 15_000_000 }), {
      maxBufferLength: 20, maxMaxBufferLength: 20, maxBufferSize: 45_000_000, backBufferLength: 4,
    });

    assert.deepEqual(m.computeHlsBufferConfig(m.MOBILE_BUFFER_PROFILE, { bitrateBps: 75_000_000 }), {
      maxBufferLength: 4, maxMaxBufferLength: 4, maxBufferSize: 45_000_000, backBufferLength: 0,
    });

    // Constrained: 30 MB budget, 4 s back, [6..18] s ahead
    assert.deepEqual(m.computeHlsBufferConfig(m.CONSTRAINED_BUFFER_PROFILE, { bitrateBps: 8_000_000 }), {
      maxBufferLength: 18, maxMaxBufferLength: 18, maxBufferSize: 30_000_000, backBufferLength: 4,
    });

    // QuotaExceeded backoff shrinks budget down to minBudgetBytes floor
    let budget = m.DESKTOP_BUFFER_PROFILE.budgetBytes;
    budget = m.shrinkBudgetOnQuotaError(budget, m.DESKTOP_BUFFER_PROFILE);
    assert.equal(budget, 90_000_000);
    for (let i = 0; i < 10; i += 1) budget = m.shrinkBudgetOnQuotaError(budget, m.DESKTOP_BUFFER_PROFILE);
    assert.equal(budget, m.DESKTOP_BUFFER_PROFILE.minBudgetBytes);
  });

  test("player.js sizes HLS buffer for desktop & mobile and backs off on bufferFullError", async () => {
    const desk = await runPlayerHarness("buf-hls-desktop", { delivery: "hls", bitrateKbps: 15000, withHls: true });
    try {
      assert.equal(desk.hlsInstances.length, 1);
      const hls = desk.hlsInstances[0];
      assert.equal(hls.config.maxBufferSize, 120_000_000);
      assert.equal(hls.config.backBufferLength, 6);
      assert.equal(hls.config.maxBufferLength, 58);

      // High-bitrate 75 Mbps level shrinks forward buffer immediately to stay under quota.
      hls.levels = [{ bitrate: 75_000_000 }];
      hls.currentLevel = 0;
      hls.emit("hlsManifestParsed", { levels: hls.levels });
      assert.equal(hls.config.maxBufferLength, 6);

      // Non-fatal bufferFullError steps down byte budget (with cooldown).
      hls.levels = [{ bitrate: 20_000_000 }];
      hls.emit("hlsLevelSwitched", { level: 0 });
      assert.equal(hls.config.maxBufferLength, 42);
      hls.emit("hlsError", { fatal: false, details: "bufferFullError" });
      assert.equal(hls.config.maxBufferSize, 90_000_000);
      assert.equal(hls.config.maxBufferLength, 30);
      // Immediate repeat within cooldown is ignored; after cooldown it steps down again.
      hls.emit("hlsError", { fatal: false, details: "bufferFullError" });
      assert.equal(hls.config.maxBufferSize, 90_000_000);
      desk.clock.advance(2500);
      hls.emit("hlsError", { fatal: false, details: "bufferFullError" });
      assert.equal(hls.config.maxBufferSize, 67_500_000);
    } finally {
      await desk.cleanup();
    }

    // A QuotaExceeded with little buffered (Chrome's muxed-buffer estimate) keeps the budget, and the
    // full buffer comes back after 30 s without errors.
    const chrome = await runPlayerHarness("buf-hls-spurious-quota", { delivery: "hls", bitrateKbps: 15000, withHls: true });
    try {
      const hls = chrome.hlsInstances[0];
      hls.levels = [{ bitrate: 20_000_000 }];
      hls.currentLevel = 0;
      hls.emit("hlsLevelSwitched", { level: 0 });
      assert.equal(hls.config.maxBufferLength, 42);
      // Four quiet 2 s segments (~0.6 MB each) buffered at 52-60 s.
      for (let i = 0; i < 4; i += 1) {
        hls.emit("hlsFragLoaded", { frag: { type: "main", start: 52 + i * 2, duration: 2, stats: { loaded: 600_000 } } });
      }
      chrome.video.buffered = makeTimeRanges([[52, 60]]);
      // hls.js lowers maxMaxBufferLength itself before reporting the error.
      hls.config.maxMaxBufferLength = 3;
      hls.emit("hlsError", { fatal: false, details: "bufferFullError", frag: { stats: { loaded: 22_700_000 } } });
      assert.equal(hls.config.maxBufferSize, 120_000_000);
      chrome.clock.advance(31_000);
      hls.emit("hlsFragBuffered", { frag: { type: "main" } });
      assert.equal(hls.config.maxMaxBufferLength, 42);
      assert.equal(hls.config.maxBufferSize, 120_000_000);

      // A refusal with the buffer near its budget still shrinks it, and the restore undoes that later.
      chrome.video.buffered = makeTimeRanges([[0, 60]]);
      for (let i = 0; i < 30; i += 1) {
        hls.emit("hlsFragLoaded", { frag: { type: "main", start: i * 2, duration: 2, stats: { loaded: 4_000_000 } } });
      }
      hls.emit("hlsError", { fatal: false, details: "bufferFullError", frag: { stats: { loaded: 5_000_000 } } });
      assert.equal(hls.config.maxBufferSize, 90_000_000);
      chrome.clock.advance(31_000);
      hls.emit("hlsFragBuffered", { frag: { type: "main" } });
      assert.equal(hls.config.maxBufferSize, 120_000_000);
    } finally {
      await chrome.cleanup();
    }

    const mob = await runPlayerHarness("buf-hls-mobile", {
      delivery: "hls",
      bitrateKbps: 8000,
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36",
      withHls: true,
    });
    try {
      assert.equal(mob.hlsInstances.length, 1);
      const hls = mob.hlsInstances[0];
      assert.equal(hls.config.maxBufferSize, 45_000_000);
      assert.equal(hls.config.backBufferLength, 4);
      assert.equal(hls.config.maxBufferLength, 25);
    } finally {
      await mob.cleanup();
    }
  });
});

describe("Web Sharing #8: startup hold (first frame + 3 s buffered)", () => {
  // The harness screen is SDR: only a 1080p/720p choice converts HDR there.
  const pick1080p = async (h) => {
    h.byId.get("qualityList").children[2].click();
    await flushMicrotasks(24);
  };
  const reportedReason = () => window.lumexStreamStats.records.filter((r) => r.videoReason).at(-1)?.videoReason;
  for (const reason of ["canplaytype", "hdr"]) {
    test("iPhone reports the native HLS video selection reason " + reason, async () => {
      const h = await runPlayerHarness("probe-" + reason, {
        userAgent: "iPhone Safari/604.1", delivery: "hls", nativeHls: true, supportsVideoReason: true, rejectCodec: reason === "canplaytype",
        sourceVideo: { codec: "hevc", range: "PQ", height: 2160, is10Bit: true },
      });
      try {
        if (reason === "hdr") await pick1080p(h);
        const query = new URL(h.video.src, "https://example.test").searchParams;
        assert.equal(query.get("video"), "h264");
        assert.equal(query.get("videoReason"), reason);
        assert.equal(reportedReason(), reason);
      } finally { await h.cleanup(); }
    });
  }
  test("Auto keeps the 4K HDR source on an SDR screen", async () => {
    const h = await runPlayerHarness("auto-hdr-on-sdr", {
      userAgent: "iPhone Safari/604.1", delivery: "hls", nativeHls: true, supportsVideoReason: true,
      sourceVideo: { codec: "hevc", range: "PQ", height: 2160, is10Bit: true },
    });
    try {
      const query = new URL(h.video.src, "https://example.test").searchParams;
      assert.equal(query.has("video"), false);
      assert.equal(query.get("quality"), "original");
    } finally { await h.cleanup(); }
  });
  test("legacy gateways receive a playable master URL while the phone retains its fallback reason", async () => {
    const h = await runPlayerHarness("legacy-video-reason", {
      userAgent: "iPhone Safari/604.1", delivery: "hls", nativeHls: true,
      sourceVideo: { codec: "hevc", range: "PQ", height: 2160, is10Bit: true },
    });
    try {
      await pick1080p(h);
      const query = new URL(h.video.src, "https://example.test").searchParams;
      assert.equal(query.get("quality"), "1080p");
      assert.equal(query.get("video"), "h264");
      assert.equal(query.has("videoReason"), false);
      assert.equal(reportedReason(), "hdr");
    } finally { await h.cleanup(); }
  });

  for (const device of ["iPhone", "Macintosh"]) {
    test(device + " native HLS resumes with its own readiness threshold", async () => {
      const h = await runPlayerHarness("native-" + device, {
        search: "?movieId=m1&startSec=600", delivery: "hls", nativeHls: true,
        userAgent: "Mozilla/5.0 (" + device + ") Safari/604.1",
      });
      try {
        const v = h.video;
        v.duration = 3600;
        v.readyState = 4;
        v.seeking = true;
        v.buffered = makeTimeRanges([[599.2, 602.2]]);
        v.dispatchEvent({ type: "loadedmetadata" });
        assert.equal(v.currentTime, 600);
        assert.equal(v.playCalls, 0);
        v.seeking = false;
        v.readyState = 3;
        v.dispatchEvent({ type: "seeked" });
        assert.equal(v.playCalls, 0);
        v.readyState = 4;
        v.buffered = makeTimeRanges([[599.2, 600.9]]);
        v.dispatchEvent({ type: "canplaythrough" });
        assert.equal(v.playCalls, 0);
        v.buffered = makeTimeRanges([[599.2, 602.2]]);
        v.dispatchEvent({ type: "progress" });
        assert.equal(v.playCalls, device === "iPhone" ? 1 : 0);
        v.buffered = makeTimeRanges([[599.2, 603]]);
        v.dispatchEvent({ type: "progress" });
        assert.equal(v.playCalls, 1);
        v.dispatchEvent({ type: "playing" });
        assert.deepEqual(window.lumexStreamStats.records.slice(-3).map(r => r.ev),
          ["startup-ready", "play-request", "playing"]);
      } finally { await h.cleanup(); }
    });
  }

  test("iPhone Auto skips FLAC and Original remembers a rejected track across launches and preloads", async () => {
    const data = new Map();
    const storage = { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k) };
    const options = { delivery: "hls", nativeHls: true, lossless: true, storage, userAgent: "iPhone Safari/604.1" };
    const h = await runPlayerHarness("flac-fail", options);
    try {
      assert.doesNotMatch(h.video.src, /sound=flac/);
      assert.match(h.video.src, /aacOnly=1/);
      h.byId.get("qualityList").children[1].click(); // Original
      await flushMicrotasks(24);
      assert.match(h.video.src, /sound=flac/);
      h.video.error = { code: 3 };
      h.video.dispatchEvent({ type: "error" });
      await flushMicrotasks();
      assert.doesNotMatch(h.video.src, /sound=flac/);
      const m = await loadWebShare("assets/hls-choice.js");
      const env = m.mediaEnv(h.video);
      const info = { delivery: "hls", audioTracks: [{ id: "a0", lossless: true }] };
      const plan = async (quality, movieId) => (await m.planHlsPreload(info, { startSec: 0, quality, env, movieId })).query;
      assert.doesNotMatch(await plan("auto", "m2"), /sound=flac/);
      assert.doesNotMatch(await plan("original", "m1"), /sound=flac/);
      assert.match(await plan("original", "m2"), /sound=flac/);
      assert.equal(m.iphoneFlacFailed(env, "m1", "a1"), false);
    } finally { await h.cleanup(); }
    for (const device of ["iPhone", "Macintosh"]) {
      const replay = await runPlayerHarness("replay-" + device, { ...options, userAgent: device + " Safari/604.1" });
      try {
        assert.equal(window.lumexStreamStats.records[0].audio, device === "iPhone" ? "auto" : "flac");
        if (device === "iPhone") {
          replay.byId.get("qualityList").children[1].click();
          await flushMicrotasks(24);
          assert.doesNotMatch(replay.video.src, /sound=flac/);
        }
      } finally { await replay.cleanup(); }
    }
  });

  test("expired iPhone FLAC failures allow retry", async () => {
    const m = await loadWebShare("assets/hls-choice.js");
    const saved = globalThis.localStorage;
    const storage = new Map();
    globalThis.localStorage = {
      getItem: key => storage.get(key) ?? null,
      setItem: key => storage.set(key, String(Date.now() - 1)),
      removeItem: key => storage.delete(key),
    };
    try {
      const env = { iphoneHls: true };
      assert.equal(m.rememberIphoneFlacFailure(env, "m1", "a0"), true);
      assert.equal(m.iphoneFlacFailed(env, "m1", "a0"), false);
      assert.equal(storage.size, 0);
    } finally { globalThis.localStorage = saved; }
  });

  test("evaluateStartupReadiness handles normal, short video, resume, and unknown duration", async () => {
    const m = await loadWebShare("assets/playback-buffer.js");

    // Must have first frame (readyState >= 2) AND 3 s buffered.
    assert.equal(m.evaluateStartupReadiness({ readyState: 1, bufferedAhead: 5, duration: 120 }).ready, false);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 2.5, duration: 120 }).ready, false);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 3.0, duration: 120 }).ready, true);

    // Short video (< 3 s) releases once buffered to end.
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 1.0, duration: 2.0 }).ready, false);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 1.8, duration: 2.0 }).ready, true);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 0.2, duration: 0.2 }).ready, true);

    // Resume holds until pendingStartSec applied, not seeking, and playhead at resume target.
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 5, currentTime: 0, duration: 3600, pendingStartSec: 600, expectedStartSec: 600 }).ready, false);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 5, currentTime: 600, duration: 3600, seeking: true, expectedStartSec: 600 }).ready, false);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 5, currentTime: 0, duration: 3600, expectedStartSec: 600 }).ready, false);
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 3.0, currentTime: 600, duration: 3600, expectedStartSec: 600 }).ready, true);

    // Resume near end of video clamps required buffer to remaining duration.
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 1.3, currentTime: 118.5, duration: 120, expectedStartSec: 118.5 }).ready, true);
    // Out-of-range expectedStartSec clamps to duration.
    assert.equal(m.evaluateStartupReadiness({ readyState: 2, bufferedAhead: 0, currentTime: 120, duration: 120, expectedStartSec: 500 }).ready, true);
  });

  test("player.js holds HLS playback until first frame + 3 s buffered", async () => {
    const h = await runPlayerHarness("startup-hls-ready", { delivery: "hls", durationSec: 3600, withHls: true });
    try {
      const hls = h.hlsInstances[0];
      hls.levels = [{ bitrate: 15_000_000 }];
      hls.emit("hlsManifestParsed", { levels: hls.levels });
      assert.equal(h.video.playCalls, 0, "does not play immediately on MANIFEST_PARSED");

      // First frame ready, but only 2 s buffered -> still held.
      h.video.duration = 3600;
      h.video.readyState = 2;
      h.video.buffered = makeTimeRanges([[0, 2.0]]);
      h.video.dispatchEvent({ type: "loadeddata" });
      assert.equal(h.video.playCalls, 0, "still held with only 2 s buffered");

      // 3.2 s buffered -> FRAG_BUFFERED releases hold and starts playback.
      h.video.buffered = makeTimeRanges([[0, 3.2]]);
      hls.emit("hlsFragBuffered", {});
      assert.equal(h.video.playCalls, 1, "starts playback once first frame + 3 s buffered");
    } finally {
      await h.cleanup();
    }
  });

  test("seek hold: buffer wanted follows how long a segment takes to arrive", async () => {
    const m = await loadWebShare("assets/playback-buffer.js", "?run=seek-hold");
    const rates = (xferMs) => [0, 1, 2, 3].map((i) => ({ start: i * 2.5, end: i * 2.5 + 2.5, xferMs }));
    assert.equal(m.seekHoldBufferSec([]), 0);
    assert.equal(m.seekHoldBufferSec([{ start: 0, end: 2.5 }]), 0, "no timing, no wait");
    assert.equal(m.seekHoldBufferSec(rates(300)), 0, "fast connection");
    assert.ok(Math.abs(m.seekHoldBufferSec(rates(1500)) - 1.8) < 0.01);
    assert.equal(m.seekHoldBufferSec(rates(9000)), 3, "never asks for more than startup does");
    assert.equal(m.seekHoldBufferSec([...rates(9000), ...rates(300)]), 0, "only recent segments count");
  });

  /** Playing at 10 s through hls.js, with segments that took xferMs each. */
  async function playingHls(runId, xferMs) {
    const h = await runPlayerHarness(runId, { withHls: true });
    const hls = h.hlsInstances[0];
    hls.levels = [{ bitrate: 15_000_000 }];
    hls.emit("hlsManifestParsed", { levels: hls.levels });
    h.load = (start, ms = xferMs) => hls.emit("hlsFragLoaded", { frag: {
      type: "main", start, duration: 2.5, stats: { loaded: 5e6, loading: { start: 0, first: 20, end: 20 + ms } },
    } });
    for (const start of [0, 2.5, 5, 7.5, 10]) h.load(start);
    h.video.duration = 3600;
    h.video.readyState = 4;
    h.video.buffered = makeTimeRanges([[0, 12.5]]);
    hls.emit("hlsFragBuffered", {});
    h.video.currentTime = 10;
    h.video.dispatchEvent({ type: "playing" });
    assert.equal(h.video.playCalls, 1);
    h.seek = (to) => {
      const range = h.byId.get("seekRange");
      range.max = "3600";
      range.value = String(to);
      range.dispatchEvent({ type: "input" });
      range.dispatchEvent({ type: "change" });
      assert.equal(h.video.currentTime, to, "the seek was issued");
      h.video.seeking = true;
      h.video.readyState = 1;
      if (h.video.paused) h.video.dispatchEvent({ type: "pause" });
    };
    h.landed = (end) => {
      h.video.seeking = false;
      h.video.readyState = 4;
      h.video.buffered = makeTimeRanges([[h.video.currentTime - 2, end]]);
      hls.emit("hlsFragBuffered", {});
      h.video.dispatchEvent({ type: "seeked" });
    };
    h.buffered = (end) => {
      h.video.buffered = makeTimeRanges([[h.video.currentTime - 2, end]]);
      hls.emit("hlsFragBuffered", {});
    };
    return h;
  }

  test("player.js waits for the next segment after a seek on a slow connection, then plays", async () => {
    const h = await playingHls("seek-hold-slow", 1500);
    try {
      h.seek(1110);
      assert.equal(h.video.currentTime, 1110);
      assert.equal(h.video.paused, true);
      assert.equal(h.byId.get("bufferingOverlay").hidden, false, "shown as loading, not paused");
      h.landed(1110.3);
      assert.equal(h.video.playCalls, 1, "0.3 s would freeze straight away");
      h.buffered(1112.4);
      assert.equal(h.video.playCalls, 2);
      assert.equal(h.video.paused, false);
    } finally { await h.cleanup(); }
  });

  test("player.js never waits more than 2 s for extra buffer after a seek", async () => {
    const h = await playingHls("seek-hold-cap", 6000);
    try {
      h.seek(1110);
      h.clock.advance(3000);
      assert.equal(h.video.playCalls, 1, "no picture yet");
      h.landed(1110.3);
      h.clock.advance(1999);
      assert.equal(h.video.playCalls, 1);
      h.clock.advance(1);
      assert.equal(h.video.playCalls, 2);
    } finally { await h.cleanup(); }
  });

  test("player.js does not hold a seek on a fast connection, inside the buffer, or while paused", async () => {
    const fast = await playingHls("seek-hold-fast", 200);
    try {
      fast.seek(1110);
      assert.equal(fast.video.pauseCalls, 0);
    } finally { await fast.cleanup(); }
    const slow = await playingHls("seek-hold-skip", 1500);
    try {
      slow.seek(11);
      assert.equal(slow.video.pauseCalls, 0, "already buffered");
      slow.landed(12.5);
      slow.doc.dispatchEvent({ type: "keydown", key: " " });
      assert.equal(slow.video.paused, true);
      slow.seek(1110);
      slow.landed(1113);
      slow.clock.advance(10_000);
      assert.equal(slow.video.playCalls, 1, "a paused movie stays paused");
    } finally { await slow.cleanup(); }
  });

  test("pressing pause during a seek hold keeps the movie paused", async () => {
    const h = await playingHls("seek-hold-pause", 1500);
    try {
      h.seek(1110);
      h.doc.dispatchEvent({ type: "keydown", key: " " });
      h.landed(1113);
      h.clock.advance(10_000);
      assert.equal(h.video.playCalls, 1);
      assert.equal(h.byId.get("bufferingOverlay").hidden, true);
    } finally { await h.cleanup(); }
  });

  test("player.js releases short video without waiting for 3 s", async () => {
    const h = await runPlayerHarness("startup-short-direct", { userAgent: "Safari", nativeHls: true, durationSec: 2.0 });
    try {
      assert.equal(h.video.preload, "auto", "sets preload=auto so browser buffers while held");
      assert.equal(h.video.playCalls, 0);

      h.video.duration = 2.0;
      h.video.readyState = 2;
      h.video.buffered = makeTimeRanges([[0, 1.0]]);
      h.video.dispatchEvent({ type: "loadeddata" });
      assert.equal(h.video.playCalls, 0, "holds short video until buffered to tail");

      h.video.buffered = makeTimeRanges([[0, 1.9]]);
      h.video.dispatchEvent({ type: "progress" });
      assert.equal(h.video.playCalls, 1, "releases short video once full clip is buffered");
    } finally {
      await h.cleanup();
    }
  });

  test("player.js falls back to play() when startup hold times out", async () => {
    const h = await runPlayerHarness("startup-timeout", { userAgent: "Safari", nativeHls: true, durationSec: 3600 });
    try {
      assert.equal(h.video.playCalls, 0);
      h.clock.advance(7999);
      assert.equal(h.video.playCalls, 0, "does not fire before timeout");
      h.clock.advance(1);
      assert.equal(h.video.playCalls, 1, "timeout releases hold even if browser refused to preload");
    } finally {
      await h.cleanup();
    }
  });

  test("player.js waits for resume seek + 3 s at resume position before playing", async () => {
    const h = await runPlayerHarness("startup-resume", { search: "?movieId=m1&startSec=600", userAgent: "Safari", nativeHls: true, durationSec: 3600 });
    try {
      // Buffer at 0..10 before loadedmetadata must NOT trigger premature start.
      h.video.readyState = 2;
      h.video.buffered = makeTimeRanges([[0, 10]]);
      h.video.dispatchEvent({ type: "progress" });
      assert.equal(h.video.playCalls, 0, "holds while pendingStartSec has not been applied");

      // loadedmetadata seeks to 600; while seeking=true, still held.
      h.video.duration = 3600;
      h.video.seeking = true;
      h.video.dispatchEvent({ type: "loadedmetadata" });
      assert.equal(h.video.currentTime, 600);
      assert.equal(h.video.playCalls, 0, "holds while seeking to resume point");

      // seeked at 600 with only 1.5 s buffered -> still held.
      h.video.seeking = false;
      h.video.buffered = makeTimeRanges([[600, 601.5]]);
      h.video.dispatchEvent({ type: "seeked" });
      assert.equal(h.video.playCalls, 0, "holds until 3 s buffered at resume point");

      // 3.1 s buffered at 600 -> releases!
      h.video.buffered = makeTimeRanges([[600, 603.1]]);
      h.video.dispatchEvent({ type: "progress" });
      assert.equal(h.video.playCalls, 1, "plays once 3 s is buffered at resume position");
    } finally {
      await h.cleanup();
    }
  });

  test("older gateways get a bare lease and subsequent progress without repeated rejected requests", async () => {
    const reports = [];
    const h = await runPlayerHarness("legacy-gateway", { userAgent: "Safari", nativeHls: true, legacyReports: reports });
    try {
      assert.equal(reports[0].status, "buffering");
      assert.deepEqual(reports[1], { token: "tok-123", stop: false });
      h.video.duration = 3600;
      h.video.dispatchEvent({ type: "loadedmetadata" });
      h.video.currentTime = 42;
      h.video.dispatchEvent({ type: "playing" });
      await flushMicrotasks();
      assert.equal(reports.filter(r => "reportSeq" in r).length, 1);
      assert.deepEqual(reports.at(-1), { token: "tok-123", stop: false, positionSec: 42, durationSec: 3600, status: "playing" });
    } finally {
      await h.cleanup();
    }
  });

  test("user pause during startup hold cancels auto-start and stays paused until resumed", async () => {
    const h = await runPlayerHarness("startup-user-pause", { userAgent: "Safari", nativeHls: true, durationSec: 3600 });
    try {
      assert.equal(h.video.playCalls, 0);
      assert.equal(h.byId.get("bufferingOverlay").hidden, false, "loading spinner visible while holding");

      // User presses Space to pause while startup hold is waiting.
      h.doc.dispatchEvent({ type: "keydown", key: " ", metaKey: false, ctrlKey: false, altKey: false, repeat: false });
      assert.equal(h.byId.get("bufferingOverlay").hidden, true, "spinner hides when user pauses");

      // First frame + 5 s arrives AND timeout elapses -> must stay paused!
      h.video.duration = 3600;
      h.video.readyState = 4;
      h.video.buffered = makeTimeRanges([[0, 5]]);
      h.video.dispatchEvent({ type: "loadeddata" });
      h.video.dispatchEvent({ type: "progress" });
      h.clock.advance(10_000);
      assert.equal(h.video.playCalls, 0, "user pause suppresses both buffer release and timeout auto-play");

      // User presses Space again to resume -> plays immediately.
      h.doc.dispatchEvent({ type: "keydown", key: " ", metaKey: false, ctrlKey: false, altKey: false, repeat: false });
      assert.equal(h.video.playCalls, 1, "subsequent user play starts playback");
    } finally {
      await h.cleanup();
    }
  });
});
