/**
 * Headless tests for Lumex Web Sharing in-browser JS RAM-only HLS segment prefetch.
 * Zero windows, zero network, zero Drive.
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

const flushMicrotasks = async (rounds = 10) => {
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

function makeFakeClock(startMs = 10_000) {
  let now = startMs;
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

function makeVideoStub() {
  const listeners = new Map();
  return {
    currentTime: 0,
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    buffered: makeTimeRanges([[0, 12]]),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type });
    },
  };
}

const HLS_EVENTS = {
  LEVEL_LOADED: "hlsLevelLoaded",
  LEVEL_SWITCHING: "hlsLevelSwitching",
  LEVEL_SWITCHED: "hlsLevelSwitched",
  AUDIO_TRACK_SWITCHING: "hlsAudioTrackSwitching",
  AUDIO_TRACK_SWITCHED: "hlsAudioTrackSwitched",
  FRAG_BUFFERED: "hlsFragBuffered",
  ERROR: "hlsError",
};

function makeHlsStub({ maxBufferLength = 58, level = 0, bitrate = 15_000_000 } = {}) {
  const handlers = new Map();
  return {
    config: { maxBufferLength },
    currentLevel: level,
    loadLevel: level,
    levels: [{ bitrate, averageBitrate: bitrate }],
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    off(ev, fn) {
      const list = handlers.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit(ev, data) {
      for (const fn of [...(handlers.get(ev) || [])]) fn(ev, data);
    },
  };
}

function makeVodDetails(count, { level = 0, segDur = 4, live = false, token = "tok-secret-999" } = {}) {
  const fragments = [];
  for (let i = 0; i < count; i += 1) {
    fragments.push({
      sn: i,
      level,
      type: "main",
      start: i * segDur,
      duration: segDur,
      url: `https://lumex.example/s/${token}/hls/m1/seg-${i}.m4s`,
    });
  }
  return { live, fragments };
}

function makeBytes(size, fill = 7) {
  const buf = new Uint8Array(size);
  buf.fill(fill & 0xff);
  return buf.buffer;
}

function makeControlledFetch() {
  const requests = [];
  const fetchFn = (url, init = {}) => {
    let resolveRes;
    let rejectRes;
    const promise = new Promise((resolve, reject) => {
      resolveRes = resolve;
      rejectRes = reject;
    });
    const entry = {
      url,
      init,
      aborted: Boolean(init.signal && init.signal.aborted),
      resolve(res) { resolveRes(res); },
      reject(err) { rejectRes(err); },
    };
    if (init.signal) {
      init.signal.addEventListener("abort", () => {
        entry.aborted = true;
        const err = new Error("Aborted");
        err.name = "AbortError";
        rejectRes(err);
      });
    }
    requests.push(entry);
    return promise;
  };
  return { fetchFn, requests };
}

function makeFakeBaseLoaderClass(onLoad) {
  const instances = [];
  class FakeBaseLoader {
    constructor(config) {
      this.config = config;
      this.stats = {
        aborted: false,
        loaded: 0,
        retry: 0,
        total: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 },
      };
      this.aborted = false;
      this.destroyed = false;
      this.loadCalls = [];
      instances.push(this);
    }
    load(context, loaderConfig, callbacks) {
      if (this.stats.loading.start) {
        throw new Error("Loader can only be used once.");
      }
      this.stats.loading.start = 1;
      this.context = context;
      this.callbacks = callbacks;
      this.loadCalls.push({ context, loaderConfig, callbacks });
      if (onLoad) onLoad(this, context, loaderConfig, callbacks);
    }
    abort() {
      this.aborted = true;
      this.stats.aborted = true;
      if (this.callbacks && this.callbacks.onAbort) {
        this.callbacks.onAbort(this.stats, this.context, null);
      }
    }
    destroy() {
      this.destroyed = true;
    }
    getCacheAge() { return null; }
    getResponseHeader() { return null; }
  }
  return { FakeBaseLoader, instances };
}

function makeFragContext(frag) {
  return {
    type: "media-fragment",
    responseType: "arraybuffer",
    url: frag.url,
    frag,
    part: null,
    rangeStart: frag.byteRangeStartOffset || 0,
    rangeEnd: frag.byteRangeEndOffset || 0,
  };
}

describe("Web Sharing HLS RAM segment prefetch policy", () => {
  test("selectPrefetchPolicy sizes desktop (256 MiB), mobile (64 MiB), and disables constrained/save-data", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");

    const desk = pf.selectPrefetchPolicy(buf.DESKTOP_BUFFER_PROFILE, { navigator: { connection: { saveData: false } } });
    assert.equal(desk.enabled, true);
    assert.equal(desk.budgetBytes, 256 * 1024 * 1024);
    assert.equal(desk.profile, "desktop");

    const mob = pf.selectPrefetchPolicy(buf.MOBILE_BUFFER_PROFILE, { navigator: { connection: { saveData: false } } });
    assert.equal(mob.enabled, true);
    assert.equal(mob.budgetBytes, 64 * 1024 * 1024);
    assert.equal(mob.profile, "mobile");

    const constrained = pf.selectPrefetchPolicy(buf.CONSTRAINED_BUFFER_PROFILE, { navigator: {} });
    assert.equal(constrained.enabled, false);
    assert.equal(constrained.budgetBytes, 0);

    const saveData = pf.selectPrefetchPolicy(buf.DESKTOP_BUFFER_PROFILE, { navigator: { connection: { saveData: true } } });
    assert.equal(saveData.enabled, false);
    assert.equal(saveData.budgetBytes, 0);
    assert.equal(saveData.reason, "save-data");
  });
});

describe("Web Sharing HLS RAM segment prefetch controller & fLoader", () => {
  test("the installed hls.js fragment loader consumes a prefetched VOD segment without a second request", async () => {
    const Hls = require("hls.js");
    const { createSegmentPrefetchController } = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock();
    const vod = makeVodDetails(4);
    const bytes = new Uint8Array([10, 20, 30]);
    let requests = 0;
    const ctrl = createSegmentPrefetchController({
      video: makeVideoStub(), bufferProfile: { kind: "desktop" },
      baseOrigin: "https://lumex.example",
      setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout,
      fetchFn: async () => { requests++; return new Response(bytes); },
    });
    const savedSelf = globalThis.self;
    globalThis.self = globalThis;
    const hls = new Hls({ autoStartLoad: false, fLoader: ctrl.createFragmentLoaderClass() });
    try {
      ctrl.attach(hls, Hls);
      ctrl.onLevelLoaded(0, vod);
      clock.advance(0);
      await flushMicrotasks();
      assert.equal(ctrl.getDiagnostics().cachedSegments, 1);
      const frag = { ...vod.fragments[3], stats: { retry: 0 }, tagList: [] };
      const result = await hls.streamController.fragmentLoader.load(frag);
      assert.deepEqual(new Uint8Array(result.payload), bytes);
      assert.equal(frag.stats.loaded, bytes.length);
      assert.equal(ctrl.getDiagnostics().hits, 1);
      assert.equal(requests, 1);
    } finally {
      ctrl.destroy();
      hls.destroy();
      if (savedSelf === undefined) delete globalThis.self;
      else globalThis.self = savedSelf;
    }
  });

  test("waits for sufficient playable buffer, skips live playlists, and fetches one sequential low-priority VOD fragment at a time", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(20_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58 });
    const { fetchFn, requests } = makeControlledFetch();

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: { connection: { saveData: false } } },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    ctrl.attach(hls, { Events: HLS_EVENTS });

    // Live playlist must never prefetch.
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: makeVodDetails(10, { live: true }) });
    clock.advance(50);
    assert.equal(requests.length, 0, "does not prefetch live playlists");

    // VOD playlist with insufficient buffer (< 8 s) must not prefetch yet.
    const vod = makeVodDetails(10, { segDur: 4, live: false });
    video.buffered = makeTimeRanges([[0, 5]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(50);
    assert.equal(requests.length, 0, "waits for sufficient playable buffer");

    // Once buffer reaches 12 s (segments 0, 1, 2 buffered), next sequential fragment is sn=3.
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.FRAG_BUFFERED, {});
    clock.advance(10);
    assert.equal(requests.length, 1, "starts exactly one prefetch request");
    assert.equal(requests[0].url, vod.fragments[3].url);
    assert.equal(requests[0].init.priority, "low");
    assert.equal(requests[0].init.credentials, "same-origin");

    // Advancing clock while sn=3 is still in flight must NOT start a second concurrent fetch.
    clock.advance(500);
    hls.emit(HLS_EVENTS.FRAG_BUFFERED, {});
    clock.advance(50);
    assert.equal(requests.length, 1, "strictly one sequential request at a time");

    // Complete sn=3 -> sn=4 starts sequentially.
    clock.advance(200);
    requests[0].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => String(1024 * 1024) },
      arrayBuffer: async () => makeBytes(1024 * 1024, 3),
    });
    await flushMicrotasks();
    clock.advance(10);
    assert.equal(requests.length, 2, "starts next sequential fragment after previous finishes");
    assert.equal(requests[1].url, vod.fragments[4].url);

    ctrl.destroy();
    clock.clearAll();
  });

  test("scales playable buffer threshold down for high-bitrate streams with tight MSE maxBufferLength", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(20_000);
    const video = makeVideoStub();
    // 75 Mbps desktop caps MSE maxBufferLength to 6 s -> threshold scales to floor(6 * 0.75) = 4 s.
    const hls = makeHlsStub({ maxBufferLength: 6, bitrate: 75_000_000 });
    const { fetchFn, requests } = makeControlledFetch();

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    ctrl.attach(hls, { Events: HLS_EVENTS });
    const vod = makeVodDetails(6, { segDur: 4 });
    video.buffered = makeTimeRanges([[0, 4.2]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(10);
    assert.equal(requests.length, 1, "prefetch starts within tight 6 s MSE cap");
    assert.equal(requests[0].url, vod.fragments[1].url);

    ctrl.destroy();
    clock.clearAll();
  });

  test("fLoader serves RAM cache hits with anchored real timing (no ABR inflation) and supports abort before delivery", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(50_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58 });
    const { fetchFn, requests } = makeControlledFetch();
    const { FakeBaseLoader, instances: baseInstances } = makeFakeBaseLoaderClass();

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    const FLoader = ctrl.createFragmentLoaderClass(FakeBaseLoader);
    ctrl.attach(hls, { Events: HLS_EVENTS });

    const vod = makeVodDetails(8, { segDur: 4 });
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(0);
    assert.equal(requests.length, 1);

    // Simulate 120 ms TTFB and 400 ms total download for sn=3.
    const payload3 = makeBytes(512 * 1024, 33);
    clock.advance(120);
    requests[0].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => String(payload3.byteLength) },
      arrayBuffer: async () => {
        clock.advance(280);
        return payload3;
      },
    });
    await flushMicrotasks();

    // Advance 10 seconds before hls.js actually demands sn=3.
    clock.advance(10_000);
    assert.equal(ctrl.getDiagnostics().cachedSegments, 1);

    const loader = new FLoader({ loader: FakeBaseLoader });
    let hitResult = null;
    loader.load(makeFragContext(vod.fragments[3]), { timeout: 10000 }, {
      onSuccess(response, stats) { hitResult = { response, stats }; },
      onError() { assert.fail("unexpected onError"); },
      onTimeout() { assert.fail("unexpected onTimeout"); },
      onAbort() { assert.fail("unexpected onAbort"); },
    });
    await flushMicrotasks();

    assert.ok(hitResult, "cache hit delivered asynchronously");
    assert.equal(baseInstances[0].loadCalls.length, 0, "baseLoader was not invoked on cache hit");
    assert.equal(hitResult.response.data.byteLength, payload3.byteLength);
    // Timing must be anchored to now with real loadMs (400 ms) and ttfbMs (120 ms), NOT 0 ms!
    const now = clock.now();
    assert.equal(hitResult.stats.loading.end, now);
    assert.equal(hitResult.stats.loading.end - hitResult.stats.loading.start, 400);
    assert.equal(hitResult.stats.loading.first - hitResult.stats.loading.start, 120);
    assert.equal(ctrl.getDiagnostics().hits, 1);
    assert.equal(ctrl.getDiagnostics().cachedBytes, 0, "consumed segment released from RAM cache");

    // Now complete sn=4 prefetch and test synchronous abort() right after fLoader.load().
    assert.equal(requests.length, 2);
    const payload4 = makeBytes(256 * 1024, 44);
    requests[1].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[4].url,
      headers: { get: () => String(payload4.byteLength) },
      arrayBuffer: async () => payload4,
    });
    await flushMicrotasks();

    const loaderAbort = new FLoader({ loader: FakeBaseLoader });
    let aborted = false;
    let succeeded = false;
    loaderAbort.load(makeFragContext(vod.fragments[4]), { timeout: 10000 }, {
      onSuccess() { succeeded = true; },
      onError() { assert.fail("unexpected onError"); },
      onTimeout() { assert.fail("unexpected onTimeout"); },
      onAbort(stats) { aborted = stats.aborted === true; },
    });
    loaderAbort.abort();
    await flushMicrotasks();
    assert.equal(aborted, true, "onAbort called with stats.aborted=true");
    assert.equal(succeeded, false, "onSuccess suppressed after abort");

    ctrl.destroy();
    clock.clearAll();
  });

  test("coalesces in-flight prefetch when demand catches up and falls back safely on prefetch failure", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(30_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58 });
    const { fetchFn, requests } = makeControlledFetch();
    const fallbackBytes = makeBytes(128 * 1024, 99);
    const { FakeBaseLoader, instances: baseInstances } = makeFakeBaseLoaderClass((inst, ctx, _cfg, cbs) => {
      inst.stats.loaded = fallbackBytes.byteLength;
      inst.stats.total = fallbackBytes.byteLength;
      cbs.onSuccess({ url: ctx.url, data: fallbackBytes, code: 200 }, inst.stats, ctx, null);
    });

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    const FLoader = ctrl.createFragmentLoaderClass(FakeBaseLoader);
    ctrl.attach(hls, { Events: HLS_EVENTS });

    const vod = makeVodDetails(8, { segDur: 4 });
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, vod.fragments[3].url);

    // Demand catches up to sn=3 while it is still in flight -> coalesces, zero duplicate fetches!
    const loader1 = new FLoader({ loader: FakeBaseLoader });
    let coalescedRes = null;
    loader1.load(makeFragContext(vod.fragments[3]), { timeout: 10000 }, {
      onSuccess(res, stats) { coalescedRes = { res, stats }; },
      onError() { assert.fail("unexpected onError"); },
      onTimeout() { assert.fail("unexpected onTimeout"); },
      onAbort() { assert.fail("unexpected onAbort"); },
    });
    assert.equal(requests.length, 1, "no duplicate fetch when demand catches up");
    assert.equal(baseInstances[0].loadCalls.length, 0);
    assert.equal(ctrl.getDiagnostics().coalesced, 1);

    clock.advance(150);
    const payload3 = makeBytes(300 * 1024, 7);
    requests[0].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => String(payload3.byteLength) },
      arrayBuffer: async () => {
        clock.advance(100);
        return payload3;
      },
    });
    await flushMicrotasks();
    assert.ok(coalescedRes, "coalesced demand received data directly");
    assert.equal(coalescedRes.res.data.byteLength, payload3.byteLength);
    assert.equal(coalescedRes.stats.loading.end - coalescedRes.stats.loading.start, 250);
    assert.equal(ctrl.getDiagnostics().cachedSegments, 0, "coalesced segment handed off without caching");

    // Next prefetch (sn=4) starts; demand catches up, then prefetch fails with 500 -> falls back safely to baseLoader!
    clock.advance(10);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, vod.fragments[4].url);

    const loader2 = new FLoader({ loader: FakeBaseLoader });
    let fallbackRes = null;
    loader2.load(makeFragContext(vod.fragments[4]), { timeout: 10000 }, {
      onSuccess(res) { fallbackRes = res; },
      onError() { assert.fail("should fall back to baseLoader instead of failing"); },
      onTimeout() { assert.fail("unexpected onTimeout"); },
      onAbort() { assert.fail("unexpected onAbort"); },
    });

    requests[1].resolve({ ok: false, status: 500, headers: { get: () => null } });
    await flushMicrotasks();
    assert.ok(fallbackRes, "baseLoader fallback delivered the fragment");
    assert.equal(fallbackRes.data.byteLength, fallbackBytes.byteLength);
    assert.equal(baseInstances[1].loadCalls.length, 1);

    ctrl.destroy();
    clock.clearAll();
  });

  test("enforces RAM byte budget including in-flight data and streaming chunk overflow", async () => {
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(10_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58, bitrate: 8_000_000 }); // 4 s * 8 Mbps = 4 MB est
    const { fetchFn, requests } = makeControlledFetch();

    // Custom small profile (mobile-sized test via small budget override by using mobile profile + huge chunks).
    // Mobile budget is 64 MiB; send 40 MiB chunk1 + 30 MiB chunk2 (70 MiB > 64 MiB) via streaming reader.
    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: { kind: "mobile" },
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    ctrl.attach(hls, { Events: HLS_EVENTS });

    const vod = makeVodDetails(6, { segDur: 4 });
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(10);
    assert.equal(requests.length, 1);
    assert.ok(ctrl.getDiagnostics().inFlightBytes > 0, "tracks in-flight reserved bytes");

    let readerCancelled = false;
    let step = 0;
    const chunks = [new Uint8Array(40 * 1024 * 1024), new Uint8Array(30 * 1024 * 1024)];
    requests[0].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => null },
      body: {
        getReader() {
          return {
            async read() {
              if (step < chunks.length) return { done: false, value: chunks[step++] };
              return { done: true, value: undefined };
            },
            async cancel() { readerCancelled = true; },
          };
        },
      },
    });
    await flushMicrotasks();

    assert.equal(readerCancelled, true, "cancels stream reader when in-flight bytes exceed 64 MiB mobile cap");
    assert.equal(requests[0].aborted, true, "aborts request on budget overflow");
    video.emit("timeupdate");
    clock.advance(1000);
    assert.equal(requests.length, 1, "an oversized segment waits for foreground demand");
    assert.equal(ctrl.getDiagnostics().cachedBytes, 0);
    assert.equal(ctrl.getDiagnostics().inFlightBytes, 0);

    ctrl.destroy();
    clock.clearAll();
  });

  test("cleans up on seeks, level/track changes, pause, fatal errors, and respects 401/429 limits", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(10_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58 });
    const { fetchFn, requests } = makeControlledFetch();

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    ctrl.attach(hls, { Events: HLS_EVENTS });

    const vod = makeVodDetails(10, { segDur: 4 });
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(10);
    assert.equal(requests.length, 1);

    // Pause aborts in-flight prefetch and suspends scheduling.
    video.paused = true;
    video.emit("pause");
    assert.equal(requests[0].aborted, true, "pause aborts in-flight prefetch");
    clock.advance(500);
    assert.equal(requests.length, 1, "does not prefetch while paused");

    // Resume -> prefetches sn=3 and caches it.
    video.paused = false;
    video.emit("playing");
    clock.advance(10);
    assert.equal(requests.length, 2);
    requests[1].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => String(1024) },
      arrayBuffer: async () => makeBytes(1024, 1),
    });
    await flushMicrotasks();
    assert.equal(ctrl.getDiagnostics().cachedSegments, 1);

    // Distant seek clears cache and aborts any in-flight prefetch.
    clock.advance(10);
    assert.equal(requests.length, 3);
    video.currentTime = 300;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(requests[2].aborted, true, "distant seek aborts in-flight prefetch");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 0, "distant seek clears cached segments");
    assert.equal(ctrl.getDiagnostics().cachedBytes, 0);

    // Return to buffered range, complete seek, and verify level switch clears cache.
    video.currentTime = 0;
    video.seeking = false;
    video.emit("seeked");
    clock.advance(10);
    assert.equal(requests.length, 4);
    requests[3].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => String(1024) },
      arrayBuffer: async () => makeBytes(1024, 2),
    });
    await flushMicrotasks();
    assert.equal(ctrl.getDiagnostics().cachedSegments, 1);

    hls.currentLevel = 1;
    hls.emit(HLS_EVENTS.LEVEL_SWITCHED, { level: 1 });
    assert.equal(ctrl.getDiagnostics().cachedSegments, 0, "level switch clears old-level cache");

    // Load level 1 playlist, test 429 Retry-After backoff, then 401 permanent auth stop.
    const vod1 = makeVodDetails(8, { level: 1, segDur: 4 });
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 1, details: vod1 });
    clock.advance(10);
    const req429 = requests.at(-1);
    req429.resolve({
      ok: false,
      status: 429,
      headers: { get: (k) => (k.toLowerCase() === "retry-after" ? "20" : null) },
    });
    await flushMicrotasks();
    const countAfter429 = requests.length;
    clock.advance(19_000);
    assert.equal(requests.length, countAfter429, "respects Retry-After backoff on 429");
    clock.advance(2_000);
    assert.equal(requests.length, countAfter429 + 1, "retries after Retry-After window");

    // 401 disables prefetch permanently for this controller.
    requests.at(-1).resolve({ ok: false, status: 401, headers: { get: () => null } });
    await flushMicrotasks();
    assert.equal(ctrl.getDiagnostics().pausedReason, "auth");
    const countAfter401 = requests.length;
    clock.advance(120_000);
    hls.emit(HLS_EVENTS.FRAG_BUFFERED, {});
    clock.advance(100);
    assert.equal(requests.length, countAfter401, "stops prefetching after 401");

    ctrl.destroy();
    clock.clearAll();
  });

  test("preserves RAM cache and in-flight prefetch across two short skips (within MSE then into prefetched window) and reuses via fLoader", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(40_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 10, bitrate: 75_000_000 });
    const { fetchFn, requests } = makeControlledFetch();
    const { FakeBaseLoader, instances: baseInstances } = makeFakeBaseLoaderClass();

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    const FLoader = ctrl.createFragmentLoaderClass(FakeBaseLoader);
    ctrl.attach(hls, { Events: HLS_EVENTS });

    // Replicate user log scenario: playhead at 4551.1, MSE 7.6 s ahead ([4545, 4558.7]),
    // 10 prefetched segments sn 1789..1798 starting at 4558.7 (~2.55 s each) + sn 1799 in flight.
    const segDur = 2.55;
    const baseSn = 1789;
    const baseStart = 4558.7;
    const fragments = [];
    for (let i = 0; i < 12; i += 1) {
      const sn = baseSn + i;
      fragments.push({
        sn,
        level: 0,
        type: "main",
        start: Number((baseStart + i * segDur).toFixed(3)),
        duration: segDur,
        url: `https://lumex.example/s/tok-seek/hls/m1/seg-${sn}.m4s`,
      });
    }
    video.currentTime = 4551.1;
    video.buffered = makeTimeRanges([[4545.0, 4558.7]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: { live: false, fragments } });

    // Prefetch 10 segments (sn 1789..1798) into RAM cache and leave sn 1799 in flight.
    const segSize = 1024 * 1024;
    for (let i = 0; i < 10; i += 1) {
      clock.advance(10);
      assert.equal(requests.length, i + 1);
      assert.equal(requests[i].url, fragments[i].url);
      clock.advance(50);
      requests[i].resolve({
        ok: true,
        status: 200,
        url: fragments[i].url,
        headers: { get: () => String(segSize) },
        arrayBuffer: async () => makeBytes(segSize, (baseSn + i) & 0xff),
      });
      await flushMicrotasks();
    }
    clock.advance(10);
    assert.equal(requests.length, 11, "sn 1799 is in flight");
    assert.equal(requests[10].url, fragments[10].url);
    assert.equal(ctrl.getDiagnostics().cachedSegments, 10);
    assert.equal(ctrl.getDiagnostics().aborted, 0);

    // Skip 1: forward to 4556.5 (inside MSE [4545.0, 4558.7]).
    video.currentTime = 4556.5;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 10, "short skip inside MSE keeps all 10 cached fragments");
    assert.equal(requests[10].aborted, false, "short skip inside MSE keeps contiguous in-flight sn 1799");
    assert.equal(ctrl.getDiagnostics().aborted, 0);
    video.seeking = false;
    video.emit("seeked");
    clock.advance(10);
    assert.equal(requests.length, 11, "no duplicate network request after skip 1");

    // Skip 2: forward to 4562.9 (inside prefetched sn 1790 [4561.25, 4563.8], outside MSE).
    video.currentTime = 4562.9;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 9, "evicts only sn 1789 behind playhead, keeps sn 1790..1798");
    assert.equal(ctrl.getDiagnostics().evicted, 1);
    assert.equal(requests[10].aborted, false, "keeps contiguous in-flight sn 1799");
    assert.equal(ctrl.getDiagnostics().aborted, 0);

    // Demand catch-up through fLoader: sn 1790 is demanded while video.seeking is still true.
    const loadViaLoader = (frag) => new Promise((resolve, reject) => {
      const loader = new FLoader({ loader: FakeBaseLoader });
      loader.load(makeFragContext(frag), { timeout: 10000 }, {
        onSuccess(response, stats) { resolve({ response, stats }); },
        onError(err) { reject(new Error(`unexpected onError: ${JSON.stringify(err)}`)); },
        onTimeout() { reject(new Error("unexpected onTimeout")); },
        onAbort() { reject(new Error("unexpected onAbort")); },
      });
    });

    const hit1790 = await loadViaLoader(fragments[1]);
    assert.equal(new Uint8Array(hit1790.response.data)[0], (baseSn + 1) & 0xff);
    assert.equal(ctrl.getDiagnostics().hits, 1);

    // Browser finishes seeking after sn 1790 is appended; hls.js drains sn 1791..1798 from RAM cache.
    video.buffered = makeTimeRanges([[4561.25, 4563.8]]);
    video.seeking = false;
    video.emit("seeked");
    for (let i = 2; i < 10; i += 1) {
      const hit = await loadViaLoader(fragments[i]);
      assert.equal(new Uint8Array(hit.response.data)[0], (baseSn + i) & 0xff);
    }
    assert.equal(ctrl.getDiagnostics().hits, 9, "all 9 preserved fragments served from RAM cache");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 0);

    // Demand catches up to preserved in-flight sn 1799 -> coalesces with zero duplicate fetch!
    const coalescedPromise = loadViaLoader(fragments[10]);
    assert.equal(ctrl.getDiagnostics().coalesced, 1, "coalesced with preserved in-flight sn 1799");
    assert.equal(requests.length, 11, "still zero duplicate fetches");
    clock.advance(40);
    requests[10].resolve({
      ok: true,
      status: 200,
      url: fragments[10].url,
      headers: { get: () => String(segSize) },
      arrayBuffer: async () => makeBytes(segSize, (baseSn + 10) & 0xff),
    });
    const coalesced1799 = await coalescedPromise;
    assert.equal(new Uint8Array(coalesced1799.response.data)[0], (baseSn + 10) & 0xff);

    const totalBaseLoads = baseInstances.reduce((sum, inst) => sum + inst.loadCalls.length, 0);
    assert.equal(totalBaseLoads, 0, "baseLoader never invoked for preserved cache or coalesced in-flight");
    assert.equal(ctrl.getDiagnostics().misses, 0);

    ctrl.destroy();
    clock.clearAll();
  });

  test("caches a preserved in-flight prefetch if it finishes while seeking is still true", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(10_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58 });
    const { fetchFn, requests } = makeControlledFetch();
    const { FakeBaseLoader, instances: baseInstances } = makeFakeBaseLoaderClass();

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    const FLoader = ctrl.createFragmentLoaderClass(FakeBaseLoader);
    ctrl.attach(hls, { Events: HLS_EVENTS });

    const vod = makeVodDetails(8, { segDur: 4 });
    video.currentTime = 2;
    video.buffered = makeTimeRanges([[0, 12]]);
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });
    clock.advance(10);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, vod.fragments[3].url);

    // Seek directly into in-flight sn=3 ([12, 16]).
    video.currentTime = 13.5;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(requests[0].aborted, false, "in-flight sn=3 covering seek target is preserved");

    // In-flight sn=3 finishes BEFORE hls.js calls fLoader.load() and BEFORE seeked fires.
    clock.advance(80);
    requests[0].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[3].url,
      headers: { get: () => String(64 * 1024) },
      arrayBuffer: async () => makeBytes(64 * 1024, 77),
    });
    await flushMicrotasks();
    assert.equal(ctrl.getDiagnostics().cachedSegments, 1, "completed preserved in-flight stored in RAM cache while seeking");
    assert.equal(requests.length, 1, "does not start another prefetch while seeking is true");

    // hls.js demands sn=3 -> instant RAM cache hit!
    let hitData = null;
    const loader = new FLoader({ loader: FakeBaseLoader });
    loader.load(makeFragContext(vod.fragments[3]), { timeout: 10000 }, {
      onSuccess(res) { hitData = res.data; },
      onError() { assert.fail("unexpected onError"); },
      onTimeout() { assert.fail("unexpected onTimeout"); },
      onAbort() { assert.fail("unexpected onAbort"); },
    });
    await flushMicrotasks();
    assert.ok(hitData);
    assert.equal(new Uint8Array(hitData)[0], 77);
    assert.equal(baseInstances[0].loadCalls.length, 0);
    assert.equal(ctrl.getDiagnostics().hits, 1);

    ctrl.destroy();
    clock.clearAll();
  });

  test("handles distant forward/backward seeks cleanly and avoids stale high-water mark on backward seeks", async () => {
    const buf = await loadWebShare("assets/playback-buffer.js");
    const pf = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock(10_000);
    const video = makeVideoStub();
    const hls = makeHlsStub({ maxBufferLength: 58 });
    const { fetchFn, requests } = makeControlledFetch();
    const { FakeBaseLoader, instances: baseInstances } = makeFakeBaseLoaderClass((inst, ctx, _cfg, cbs) => {
      const data = makeBytes(64 * 1024, 1);
      inst.stats.loaded = data.byteLength;
      inst.stats.total = data.byteLength;
      cbs.onSuccess({ url: ctx.url, data, code: 200 }, inst.stats, ctx, null);
    });

    const ctrl = pf.createSegmentPrefetchController({
      video,
      bufferProfile: buf.DESKTOP_BUFFER_PROFILE,
      env: { navigator: {} },
      fetchFn,
      nowFn: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      baseOrigin: "https://lumex.example",
    });
    const FLoader = ctrl.createFragmentLoaderClass(FakeBaseLoader);
    ctrl.attach(hls, { Events: HLS_EVENTS });

    // 30 segments * 4 s = 120 s VOD.
    const vod = makeVodDetails(30, { segDur: 4 });
    video.currentTime = 42;
    video.buffered = makeTimeRanges([[36, 52]]); // sn 9..12 in MSE
    hls.emit(HLS_EVENTS.LEVEL_LOADED, { level: 0, details: vod });

    // Simulate previous playhead demand high-water at sn=12.
    const demandLoader = new FLoader({ loader: FakeBaseLoader });
    demandLoader.load(makeFragContext(vod.fragments[12]), { timeout: 10000 }, { onSuccess() {} });
    await flushMicrotasks();

    // Prefetch sn=13 ([52, 56]) into cache and start sn=14 ([56, 60]) in flight.
    clock.advance(10);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, vod.fragments[13].url);
    requests[0].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[13].url,
      headers: { get: () => String(64 * 1024) },
      arrayBuffer: async () => makeBytes(64 * 1024, 13),
    });
    await flushMicrotasks();
    clock.advance(10);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, vod.fragments[14].url);

    // 1. Short backward seek inside MSE ([36, 52]) to 38 s: preserves sn=13 and in-flight sn=14.
    video.currentTime = 38;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 1, "short backward seek inside MSE preserves ahead cache");
    assert.equal(requests[1].aborted, false, "short backward seek inside MSE preserves contiguous in-flight");
    video.seeking = false;
    video.emit("seeked");

    // 2. Distant backward seek to 4 s (outside MSE [36, 52] and cache [52, 56]):
    //    clears stale ahead cache, aborts in-flight sn=14, and resets high-water sn=12.
    video.currentTime = 4;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 0, "distant backward seek evicts far-ahead cache");
    assert.equal(requests[1].aborted, true, "distant backward seek aborts far-ahead in-flight");
    video.buffered = makeTimeRanges([[4, 16]]); // sn 1..3 now buffered at new earlier playhead
    video.seeking = false;
    video.emit("seeked");
    clock.advance(10);
    assert.equal(requests.length, 3, "resumes prefetching ahead of new earlier playhead");
    assert.equal(requests[2].url, vod.fragments[4].url, "picks sn=4 instead of being blocked by old sn=12 high-water mark");

    // Complete sn=4, start sn=5, then do a distant forward seek to 100 s -> clears everything.
    requests[2].resolve({
      ok: true,
      status: 200,
      url: vod.fragments[4].url,
      headers: { get: () => String(64 * 1024) },
      arrayBuffer: async () => makeBytes(64 * 1024, 4),
    });
    await flushMicrotasks();
    clock.advance(10);
    assert.equal(requests.length, 4);
    assert.equal(requests[3].url, vod.fragments[5].url);

    video.currentTime = 100;
    video.seeking = true;
    video.emit("seeking");
    assert.equal(ctrl.getDiagnostics().cachedSegments, 0, "distant forward seek clears cache");
    assert.equal(requests[3].aborted, true, "distant forward seek aborts in-flight prefetch");
    assert.ok(baseInstances.length >= 1);

    ctrl.destroy();
    clock.clearAll();
  });

  test("the installed hls.js fragment loader reuses preserved RAM cache across a nearby seek", async () => {
    const Hls = require("hls.js");
    const { createSegmentPrefetchController } = await loadWebShare("assets/segment-prefetch.js");
    const clock = makeFakeClock();
    const video = makeVideoStub();
    const vod = makeVodDetails(6, { segDur: 4 });
    const payloads = [null, null, null, new Uint8Array([31, 32, 33]), new Uint8Array([41, 42, 43])];
    let requests = 0;
    const ctrl = createSegmentPrefetchController({
      video,
      bufferProfile: { kind: "desktop" },
      baseOrigin: "https://lumex.example",
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
      fetchFn: async (url) => {
        requests += 1;
        const m = /seg-(\d+)\.m4s/.exec(url);
        const sn = m ? Number(m[1]) : 3;
        return new Response(payloads[sn] || new Uint8Array([99]));
      },
    });
    const savedSelf = globalThis.self;
    globalThis.self = globalThis;
    const hls = new Hls({ autoStartLoad: false, fLoader: ctrl.createFragmentLoaderClass() });
    try {
      ctrl.attach(hls, Hls);
      video.currentTime = 2;
      video.buffered = makeTimeRanges([[0, 12]]);
      ctrl.onLevelLoaded(0, vod);
      // Prefetch sn=3 ([12, 16]) and sn=4 ([16, 20]).
      clock.advance(0);
      await flushMicrotasks();
      clock.advance(0);
      await flushMicrotasks();
      assert.equal(ctrl.getDiagnostics().cachedSegments, 2);
      assert.equal(requests, 2);

      // Nearby seek into sn=4 ([16, 20]): sn=3 evicted, sn=4 preserved and consumed via real hls.js loader.
      video.currentTime = 17.5;
      video.seeking = true;
      video.emit("seeking");
      assert.equal(ctrl.getDiagnostics().cachedSegments, 1);

      const frag4 = { ...vod.fragments[4], stats: { retry: 0 }, tagList: [] };
      const result = await hls.streamController.fragmentLoader.load(frag4);
      assert.deepEqual(new Uint8Array(result.payload), payloads[4]);
      assert.equal(ctrl.getDiagnostics().hits, 1);
      assert.equal(requests, 2, "no duplicate network request after nearby seek");
    } finally {
      ctrl.destroy();
      hls.destroy();
      if (savedSelf === undefined) delete globalThis.self;
      else globalThis.self = savedSelf;
    }
  });
});

// ---------- player.js integration + stream log safety ----------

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
    this.style = { props: new Map(), setProperty(k, v) { this.props.set(k, String(v)); }, getPropertyValue(k) { return this.props.get(k) || ""; } };
    this.className = "";
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.value = "";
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
    this.playCalls = 0;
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
  appendChild(c) { this.children.push(c); return c; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  closest() { return null; }
  canPlayType() { return ""; }
  load() {}
  play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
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
  delivery = "hls",
  userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0",
  deviceMemory = 8,
  saveData = false,
  withHls = true,
} = {}) {
  const clock = makeFakeClock();
  const byId = new Map();
  const ids = [
    ["roleMismatchView", "main", true], ["playerStage", "main", true], ["videoEl", "video", false],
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
  const doc = {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    head: new FakeElement("head"),
    hidden: false,
    title: "",
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
  };

  const hlsInstances = [];
  const { FakeBaseLoader } = makeFakeBaseLoaderClass();
  class FakeHls {
    constructor(config) {
      this.config = { loader: FakeBaseLoader, ...config };
      this.handlers = new Map();
      this.levels = [];
      this.currentLevel = -1;
      this.startLevel = -1;
      this.loadLevel = -1;
      this.destroyed = false;
      hlsInstances.push(this);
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
    attachMedia() { this.emit(FakeHls.Events.MEDIA_ATTACHED, {}); }
    loadSource() {}
    startLoad() {}
    recoverMediaError() {}
    destroy() { this.destroyed = true; }
  }
  FakeHls.DefaultConfig = { loader: FakeBaseLoader };
  FakeHls.Events = {
    MEDIA_ATTACHED: "hlsMediaAttached",
    MANIFEST_LOADED: "hlsManifestLoaded",
    MANIFEST_PARSED: "hlsManifestParsed",
    LEVEL_LOADED: "hlsLevelLoaded",
    LEVEL_SWITCHING: "hlsLevelSwitching",
    LEVEL_SWITCHED: "hlsLevelSwitched",
    AUDIO_TRACK_SWITCHING: "hlsAudioTrackSwitching",
    AUDIO_TRACK_SWITCHED: "hlsAudioTrackSwitched",
    FRAG_LOADED: "hlsFragLoaded",
    FRAG_BUFFERED: "hlsFragBuffered",
    ERROR: "hlsError",
  };
  FakeHls.ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };

  const segmentRequests = [];
  const mockFetch = async (url, init) => {
    if (url === "/api/session") {
      return makeJsonResponse(200, { role: "viewer", permissions: ["browse", "play"], csrfToken: "csrf-1", expiresAtMs: Date.now() + 3_600_000 });
    }
    if (url === "/api/library") {
      return makeJsonResponse(200, { movies: [{ id: "m1", title: "Test Movie", durationSec: 3600, delivery, playable: true }], watchlist: [] });
    }
    if (url === "/api/movie/m1") {
      return makeJsonResponse(200, {
        movieId: "m1",
        delivery,
        audioTracks: [{ id: "a0", label: "English", codec: "aac", delivered: "copy", default: true }],
        subtitleTracks: [],
        playback: { mode: delivery === "hls" ? "compatible" : "original", container: "MKV", videoCodec: "H.264", bitrateKbps: 15000 },
      });
    }
    if (url === "/api/stream/m1") {
      return makeJsonResponse(200, { token: "tok-secret-123", idleTimeoutSec: 600 });
    }
    if (url === "/api/playback") {
      return makeJsonResponse(200, { ok: true });
    }
    if (String(url).includes("/s/tok-secret-123/hls/")) {
      segmentRequests.push({ url, init });
      const data = makeBytes(256 * 1024, 5);
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: () => String(data.byteLength) },
        arrayBuffer: async () => data,
      };
    }
    return makeJsonResponse(404, { ok: false, error: "not_found" });
  };

  const fakeWin = {
    location: { origin: "https://lumex.example", pathname: "/player", search: "?movieId=m1", hash: "", replace() {}, reload() {} },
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
    fetch: mockFetch,
    ...(withHls ? { Hls: FakeHls } : {}),
  };
  fakeWin.parent = fakeWin;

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
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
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
    win: fakeWin,
    video: byId.get("videoEl"),
    hlsInstances,
    segmentRequests,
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

describe("Web Sharing player.js integration & stream log diagnostics", () => {
  test("wires fLoader on desktop/mobile while preserving MSE budgets, disables on save-data, and logs diagnostics without URLs or tokens", async () => {
    const desk = await runPlayerHarness("pf-player-desktop", { delivery: "hls", saveData: false });
    try {
      assert.equal(desk.hlsInstances.length, 1);
      const hls = desk.hlsInstances[0];
      // MSE budgets preserved untouched
      assert.equal(hls.config.maxBufferSize, 120_000_000);
      assert.equal(hls.config.maxBufferLength, 58);
      assert.equal(hls.config.backBufferLength, 6);
      assert.equal(typeof hls.config.fLoader, "function", "desktop wires custom fLoader");

      // Simulate VOD playback past startup hold with 12 s buffered -> prefetch runs.
      const vod = makeVodDetails(6, { segDur: 4, token: "tok-secret-123" });
      hls.levels = [{ bitrate: 15_000_000, details: vod }];
      hls.currentLevel = 0;
      hls.emit("hlsManifestParsed", { levels: hls.levels });
      desk.video.duration = 3600;
      desk.video.readyState = 4;
      desk.video.buffered = makeTimeRanges([[0, 12]]);
      hls.emit("hlsFragBuffered", {});
      desk.video.dispatchEvent({ type: "playing" });
      hls.emit("hlsLevelLoaded", { level: 0, details: vod });
      desk.clock.advance(20);
      await flushMicrotasks();

      assert.ok(desk.segmentRequests.length >= 1, "prefetched next VOD segment");

      // Advance 1 s for streamStats sample, then check JSONL has prefetch counters and ZERO URLs/tokens.
      desk.clock.advance(1000);
      const jsonl = desk.win.lumexStreamStats.jsonl();
      assert.ok(!jsonl.includes("tok-secret-123"), "stream log must never contain stream token");
      assert.ok(!jsonl.includes("seg-3.m4s"), "stream log must never contain segment URLs");
      assert.ok(!jsonl.includes("https://"), "stream log must never contain URLs");
      const sampleLine = desk.win.lumexStreamStats.records.find((r) => r.ev === "sample");
      assert.ok(sampleLine, "recorded sample event");
      assert.equal(typeof sampleLine.pfMib, "number");
      assert.equal(typeof sampleLine.pfSegs, "number");
      assert.equal(typeof sampleLine.pfHits, "number");
    } finally {
      await desk.cleanup();
    }

    // Save-data disables fLoader completely.
    const constrained = await runPlayerHarness("pf-player-savedata", { delivery: "hls", saveData: true });
    try {
      assert.equal(constrained.hlsInstances.length, 1);
      assert.equal(constrained.hlsInstances[0].config.fLoader, undefined, "save-data disables fLoader");
      assert.equal(constrained.hlsInstances[0].config.maxBufferSize, 30_000_000);
    } finally {
      await constrained.cleanup();
    }

    // Original-only (MP4) movies are refused before anything loads: they do not instantiate hls.js or prefetch.
    const direct = await runPlayerHarness("pf-player-direct", { delivery: "original", withHls: false });
    try {
      assert.equal(direct.hlsInstances.length, 0);
      assert.equal(direct.segmentRequests.length, 0);
      assert.ok(!direct.video.src);
    } finally {
      await direct.cleanup();
    }
  });
});
