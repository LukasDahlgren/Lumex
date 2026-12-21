/**
 * Headless behavioral tests for Lumex Web Sharing detail-page HLS RAM preload and Play handoff.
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
      if (specifier.startsWith("/assets/app-ui/")) {
        const target = path.join(webShareRoot, "app-ui", specifier.slice("/assets/app-ui/".length));
        return { url: `${pathToFileURL(target).href}${parentQuery}`, shortCircuit: true };
      }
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

const MIB = 1024 * 1024;
const ORIGIN = "https://share.example.test";

const flushMicrotasks = async (rounds = 10) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function makeFakeClock() {
  let now = 10_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimer(id) {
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
        timers.delete(id);
        now = t.at;
        t.fn();
      }
      now = target;
    },
    pendingCount() {
      return timers.size;
    },
  };
}

function makeTextResponse(text, status = 200, url = "") {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: () => null },
    text: async () => text,
  };
}

function makeBytesResponse(size, fillByte = 1, { status = 200, url = "", stream = false, chunkSize = size } = {}) {
  const buf = new Uint8Array(size);
  buf.fill(fillByte & 0xff);
  const headers = {
    get(name) {
      return String(name || "").toLowerCase() === "content-length" ? String(size) : null;
    },
  };
  if (stream) {
    let offset = 0;
    return {
      ok: status >= 200 && status < 300,
      status,
      url,
      headers,
      body: {
        getReader() {
          return {
            async read() {
              if (offset >= buf.byteLength) return { done: true, value: undefined };
              const end = Math.min(buf.byteLength, offset + chunkSize);
              const slice = buf.slice(offset, end);
              offset = end;
              return { done: false, value: slice };
            },
            async cancel() {
              offset = buf.byteLength;
            },
          };
        },
      },
      arrayBuffer: async () => buf.buffer.slice(0),
    };
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers,
    arrayBuffer: async () => buf.buffer.slice(0),
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  '#EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS="avc1.640028,mp4a.40.2"',
  "a0-aac/index.m3u8?quality=720p",
  '#EXT-X-STREAM-INF:BANDWIDTH=25000000,CODECS="hvc1.1.6.L150,mp4a.40.2"',
  "a0-aac/index.m3u8",
  "",
].join("\n");

function buildMediaPlaylist(segCount = 10, segDuration = 6) {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${segDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    '#EXT-X-MAP:URI="init.mp4"',
  ];
  for (let i = 0; i < segCount; i += 1) {
    lines.push(`#EXTINF:${segDuration.toFixed(3)},`, `${i}.m4s`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

describe("Web Sharing detail-page preload policy & helpers", () => {
  test("selectDetailPreloadPolicy enforces 80 MiB desktop / 32 MiB mobile and disables constrained/save-data", async () => {
    const {
      selectDetailPreloadPolicy,
      DETAIL_PRELOAD_DESKTOP_BUDGET_BYTES,
      DETAIL_PRELOAD_MOBILE_BUDGET_BYTES,
    } = await loadWebShare("assets/detail-preload.js");
    const {
      DESKTOP_BUFFER_PROFILE,
      MOBILE_BUFFER_PROFILE,
      CONSTRAINED_BUFFER_PROFILE,
    } = await loadWebShare("assets/playback-buffer.js");

    const desktop = selectDetailPreloadPolicy(DESKTOP_BUFFER_PROFILE, { navigator: {} });
    assert.equal(desktop.enabled, true);
    assert.equal(desktop.budgetBytes, 80 * MIB);
    assert.equal(desktop.budgetBytes, DETAIL_PRELOAD_DESKTOP_BUDGET_BYTES);

    const mobile = selectDetailPreloadPolicy(MOBILE_BUFFER_PROFILE, { navigator: {} });
    assert.equal(mobile.enabled, true);
    assert.equal(mobile.budgetBytes, 32 * MIB);
    assert.equal(mobile.budgetBytes, DETAIL_PRELOAD_MOBILE_BUDGET_BYTES);

    const constrained = selectDetailPreloadPolicy(CONSTRAINED_BUFFER_PROFILE, { navigator: {} });
    assert.equal(constrained.enabled, false);
    assert.equal(constrained.budgetBytes, 0);
    assert.equal(constrained.reason, "constrained");

    const saveData = selectDetailPreloadPolicy(DESKTOP_BUFFER_PROFILE, { navigator: { connection: { saveData: true } } });
    assert.equal(saveData.enabled, false);
    assert.equal(saveData.budgetBytes, 0);
    assert.equal(saveData.reason, "save-data");
  });

  test("canonicalHlsKey strips stream token, normalizes query, and rejects cross-origin/non-HLS URLs", async () => {
    const { canonicalHlsKey } = await loadWebShare("assets/detail-preload.js");

    const k1 = canonicalHlsKey("/s/tok_aaa111/hls/m1/a0-aac/init.mp4?sound=flac&quality=original", undefined, undefined, ORIGIN);
    const k2 = canonicalHlsKey(`${ORIGIN}/s/tok_bbb222/hls/m1/a0-aac/init.mp4?quality=original&sound=flac`, undefined, undefined, ORIGIN);
    assert.equal(k1, k2);
    assert.equal(k1, "/hls/m1/a0-aac/init.mp4?quality=original&sound=flac|full");

    const kRange = canonicalHlsKey("/s/tok_aaa111/hls/m1/a0-aac/4.m4s", 100, 500, ORIGIN);
    assert.equal(kRange, "/hls/m1/a0-aac/4.m4s|100-500");

    assert.equal(canonicalHlsKey("https://evil.example/s/tok/hls/m1/a0-aac/0.m4s", undefined, undefined, ORIGIN), null);
    assert.equal(canonicalHlsKey("/s/tok/media/m1", undefined, undefined, ORIGIN), null);
    assert.equal(canonicalHlsKey("/s/tok/file/m1", undefined, undefined, ORIGIN), null);
  });

  test("playlist parsers pick highest-bandwidth VOD variant and locate exact resume segment", async () => {
    const {
      parseMasterPlaylist,
      parseMediaPlaylist,
      findStartSegmentIndex,
    } = await loadWebShare("assets/detail-preload.js");

    const masterUrl = "/s/tok1/hls/m1/master.m3u8?start=18.000&aacOnly=1";
    const variant = parseMasterPlaylist(SAMPLE_MASTER, masterUrl, ORIGIN);
    assert.ok(variant);
    assert.equal(variant.uri, "/s/tok1/hls/m1/a0-aac/index.m3u8");
    assert.equal(variant.bandwidth, 25000000);

    const media = parseMediaPlaylist(buildMediaPlaylist(10, 6), variant.uri, ORIGIN);
    assert.ok(media);
    assert.equal(media.initUrl, "/s/tok1/hls/m1/a0-aac/init.mp4");
    assert.equal(media.segments.length, 10);
    assert.equal(findStartSegmentIndex(media.segments, 0), 0);
    assert.equal(findStartSegmentIndex(media.segments, 18), 3); // seg 3 covers [18, 24)
    assert.equal(findStartSegmentIndex(media.segments, 22), 3);

    // Live playlist (no VOD / ENDLIST) is rejected.
    const live = parseMediaPlaylist("#EXTM3U\n#EXTINF:6.000,\n0.m4s\n", variant.uri, ORIGIN);
    assert.equal(live, null);
  });
});

describe("Web Sharing detail-page preload lifecycle & lease safety", () => {
  test("Play cancels a pending detail plan before it can take a second slot", async () => {
    const { createDetailPreloader, DETAIL_PRELOAD_DWELL_MS } = await loadWebShare("assets/detail-preload.js");
    const clock = makeFakeClock();
    const plan = makeDeferred();
    let tokens = 0;
    const preloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "desktop" }),
      capabilities: () => ({ authenticated: true, isBrowser: true, canPlay: true }),
      resolvePlan: () => plan.promise,
      acquireToken: async () => { tokens++; return null; },
      releaseToken: async () => {},
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, nowFn: clock.now,
    });
    preloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    assert.equal(preloader.claimForPlay("m1"), null);
    plan.resolve({ eligible: true, masterUrlForToken: () => "/master.m3u8" });
    await flushMicrotasks();
    assert.equal(tokens, 0);
  });

  test("installed hls.js takes parent-realm init and media bytes across a lease change", async () => {
    const Hls = require("hls.js");
    const vm = require("node:vm");
    const { createPreloadStore, createPreloadHandoff, canonicalHlsKey } = await loadWebShare("assets/detail-preload.js");
    const { createSegmentPrefetchController } = await loadWebShare("assets/segment-prefetch.js");
    const store = createPreloadStore({ movieId: "m1", budgetBytes: 1024 });
    const handoff = createPreloadHandoff(store, { baseOrigin: ORIGIN });
    const ctrl = createSegmentPrefetchController({ bufferProfile: { kind: "desktop" }, baseOrigin: ORIGIN });
    const fLoader = ctrl.createFragmentLoaderClass(handoff.createBaseLoaderClass(Hls.DefaultConfig.loader));
    const savedSelf = globalThis.self;
    globalThis.self = globalThis;
    const hls = new Hls({ autoStartLoad: false, fLoader });
    try {
      for (const [file, sn] of [["init.mp4", "initSegment"], ["1767.m4s", 1767]]) {
        const path = "/hls/m1/a0-aac/" + file;
        const key = canonicalHlsKey("/s/old" + path, undefined, undefined, ORIGIN);
        const data = vm.runInNewContext("new Uint8Array([5,6,7]).buffer");
        assert.ok(store.put({ key, data, sn, isInit: sn === "initSegment" }));
        const frag = { sn, type: "main", level: 0, url: ORIGIN + "/s/new" + path, stats: { retry: 0 }, tagList: [] };
        const { payload } = await hls.streamController.fragmentLoader.load(frag);
        assert.ok(payload instanceof ArrayBuffer);
        assert.deepEqual([...new Uint8Array(payload)], [5, 6, 7]);
        assert.equal(data.byteLength, 0);
      }
      assert.equal(handoff.getDiagnostics().mediaHits, 1);
      assert.equal(handoff.getDiagnostics().initHits, 1);
    } finally {
      ctrl.destroy();
      hls.destroy();
      if (savedSelf === undefined) delete globalThis.self;
      else globalThis.self = savedSelf;
    }
  });

  test("preloads init and resume segments up to bounded budget without starting oversized next segment, holds warm slot briefly then releases", async () => {
    const {
      createDetailPreloader,
      DETAIL_PRELOAD_DWELL_MS,
      DETAIL_PRELOAD_WARM_HOLD_MS,
    } = await loadWebShare("assets/detail-preload.js");
    const clock = makeFakeClock();
    const fetched = [];
    const releasedTokens = [];
    let tokenCalls = 0;

    // 32 MiB mobile budget; init = 1 KiB, each media segment = 12 MiB -> fits init + 2 segments (24 MiB),
    // skips 3rd (remaining ~8 MiB < 12 MiB * 0.85) without starting and aborting it.
    const preloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "mobile" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async (item) => ({
        eligible: true,
        startSec: 18,
        masterUrlForToken: (tok) => `/s/${tok}/hls/${item.id}/master.m3u8?start=18.000&aacOnly=1`,
      }),
      acquireToken: async () => {
        tokenCalls += 1;
        return { token: `tok_${tokenCalls}` };
      },
      releaseToken: async (tok) => {
        releasedTokens.push(tok);
      },
      fetchFn: async (url) => {
        fetched.push(url);
        if (url.includes("master.m3u8")) return makeTextResponse(SAMPLE_MASTER, 200, url);
        if (url.includes("index.m3u8")) return makeTextResponse(buildMediaPlaylist(10, 6), 200, url);
        if (url.includes("init.mp4")) return makeBytesResponse(1024, 7, { url });
        return makeBytesResponse(12 * MIB, 42, { url, stream: true, chunkSize: 4 * MIB });
      },
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    preloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS - 1);
    assert.equal(tokenCalls, 0, "must not acquire token before dwell");

    clock.advance(1);
    await flushMicrotasks(20);

    assert.equal(tokenCalls, 1);
    assert.deepEqual(fetched, [
      "/s/tok_1/hls/m1/master.m3u8?start=18.000&aacOnly=1",
      "/s/tok_1/hls/m1/a0-aac/index.m3u8",
      "/s/tok_1/hls/m1/a0-aac/init.mp4",
      "/s/tok_1/hls/m1/a0-aac/3.m4s",
      "/s/tok_1/hls/m1/a0-aac/4.m4s",
    ], "stops cleanly before requesting an oversized 3rd segment");

    const diag = preloader.getDiagnostics();
    assert.ok(diag);
    assert.equal(diag.budgetBytes, 32 * MIB);
    assert.equal(diag.cachedBytes, 1024 + 24 * MIB);
    assert.equal(diag.entries, 3, "init + 2 media segments stored");
    assert.deepEqual(releasedTokens, [], "keeps warm host session briefly for imminent Play handoff");

    // Once the short warm-hold grace expires, viewer playback slot is released while RAM segments remain claimable.
    clock.advance(DETAIL_PRELOAD_WARM_HOLD_MS);
    await flushMicrotasks();
    assert.deepEqual(releasedTokens, ["tok_1"], "viewer playback slot released once warm-hold grace expires");

    const handoff = preloader.claimForPlay("m1", 18);
    assert.ok(handoff);
    assert.equal(handoff.streamToken, null);
    assert.equal(handoff.store.cachedBytes, 1024 + 24 * MIB);
    assert.equal(preloader.activeMovieId, "");
  });

  test("Safari warm-only plan starts the host pipeline without keeping bytes, then hands the slot back", async () => {
    const { createDetailPreloader, DETAIL_PRELOAD_DWELL_MS, DETAIL_PRELOAD_WARM_HOLD_MS } = await loadWebShare("assets/detail-preload.js");
    const run = async (playDuringHold) => {
      const clock = makeFakeClock();
      const fetched = [];
      const cancelled = [];
      const released = [];
      let tokenCalls = 0;
      const preloader = createDetailPreloader({
        getBufferProfile: () => ({ kind: "mobile" }),
        capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
        resolvePlan: async (item) => ({
          eligible: true,
          warmOnly: true,
          startSec: 18,
          masterUrlForToken: (tok) => `/s/${tok}/hls/${item.id}/master.m3u8?start=18.000&aacOnly=1&quality=original`,
        }),
        acquireToken: async () => ({ token: `tok_${++tokenCalls}` }),
        releaseToken: async (tok) => { released.push(tok); },
        fetchFn: async (url) => {
          fetched.push(url);
          if (url.includes("master.m3u8")) return makeTextResponse(SAMPLE_MASTER, 200, url);
          if (url.includes("index.m3u8")) return makeTextResponse(buildMediaPlaylist(10, 6), 200, url);
          return {
            ok: true, status: 200, url,
            headers: { get: () => null },
            body: { cancel: async () => { cancelled.push(url); } },
            arrayBuffer: async () => { throw new Error("warm-only must not read bodies"); },
          };
        },
        baseOrigin: ORIGIN,
        nowFn: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      });
      preloader.detailOpened({ id: "m1", playable: true }, () => true);
      clock.advance(DETAIL_PRELOAD_DWELL_MS);
      await flushMicrotasks(20);
      assert.deepEqual(fetched, [
        "/s/tok_1/hls/m1/master.m3u8?start=18.000&aacOnly=1&quality=original",
        "/s/tok_1/hls/m1/a0-aac/index.m3u8",
        "/s/tok_1/hls/m1/a0-aac/init.mp4",
        "/s/tok_1/hls/m1/a0-aac/3.m4s",
      ], "init and the resume segment only");
      assert.deepEqual(cancelled, fetched.slice(2), "bodies dropped once the host answers");
      const diag = preloader.getDiagnostics();
      assert.equal(diag.cachedBytes, 0);
      assert.equal(diag.warmOnly, true);
      assert.equal(diag.warmed, true);
      assert.deepEqual(released, [], "holds the slot so the host keeps producing ahead");

      if (playDuringHold) {
        // Nothing to hand to the player: the slot goes back now, so the host parks the pipeline for Play's token.
        assert.equal(preloader.claimForPlay("m1", 18), null);
        await flushMicrotasks();
        assert.deepEqual(released, ["tok_1"]);
      } else {
        clock.advance(DETAIL_PRELOAD_WARM_HOLD_MS);
        await flushMicrotasks();
        assert.deepEqual(released, ["tok_1"]);
      }
    };
    await run(false);
    await run(true);
  });

  test("Play within warm-hold grace reuses the live stream token so the host keeps its warm HLS session", async () => {
    const {
      createDetailPreloader,
      DETAIL_PRELOAD_DWELL_MS,
      DETAIL_PRELOAD_WARM_HOLD_MS,
    } = await loadWebShare("assets/detail-preload.js");
    const clock = makeFakeClock();
    const releasedTokens = [];

    const preloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "mobile" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async (item) => ({
        eligible: true,
        startSec: 18,
        masterUrlForToken: (tok) => `/s/${tok}/hls/${item.id}/master.m3u8?start=18.000&aacOnly=1`,
      }),
      acquireToken: async () => ({ token: "tok_warm" }),
      releaseToken: async (tok) => { releasedTokens.push(tok); },
      fetchFn: async (url) => {
        if (url.includes("master.m3u8")) return makeTextResponse(SAMPLE_MASTER, 200, url);
        if (url.includes("index.m3u8")) return makeTextResponse(buildMediaPlaylist(10, 6), 200, url);
        if (url.includes("init.mp4")) return makeBytesResponse(1024, 7, { url });
        return makeBytesResponse(12 * MIB, 42, { url });
      },
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    preloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks(20);

    // User clicks Play 4 seconds after preload filled (< 8 s warm hold).
    clock.advance(Math.floor(DETAIL_PRELOAD_WARM_HOLD_MS / 2));
    const handoff = preloader.claimForPlay("m1", 18);
    assert.ok(handoff);
    assert.equal(handoff.streamToken, "tok_warm", "hands off live token so Play continues warm host session");
    assert.deepEqual(releasedTokens, []);

    // Advancing past the old warm-hold timer must NOT release the handed-off token.
    clock.advance(DETAIL_PRELOAD_WARM_HOLD_MS * 2);
    await flushMicrotasks();
    assert.deepEqual(releasedTokens, []);
  });

  test("preload handoff preserves real loadMs/ttfbMs/xferMs even when player iframe clock is younger than entry.loadMs", async () => {
    const {
      createPreloadStore,
      createPreloadHandoff,
      canonicalHlsKey,
    } = await loadWebShare("assets/detail-preload.js");
    const { createStreamStats } = await loadWebShare("assets/stream-stats.js");

    const store = createPreloadStore({ movieId: "m1", budgetBytes: 4 * MIB });
    const key = canonicalHlsKey("/s/tok1/hls/m1/a0-aac/1799.m4s", undefined, undefined, ORIGIN);
    store.put({
      key,
      isInit: false,
      sn: 1799,
      start: 4584.4,
      end: 4587.0,
      data: new Uint8Array(1024 * 1024).buffer,
      status: 200,
      ttfbMs: 1123.4,
      loadMs: 1666.0,
    });

    // Player iframe has only been alive for 189.3 ms (< 1666 ms loadMs).
    const handoff = createPreloadHandoff(store, { baseOrigin: ORIGIN, nowFn: () => 189.3 });
    const LoaderClass = handoff.createBaseLoaderClass(null);
    const loader = new LoaderClass({});
    const delivered = makeDeferred();
    loader.load(
      { url: "/s/tok1/hls/m1/a0-aac/1799.m4s", responseType: "arraybuffer", type: "media-fragment", frag: { sn: 1799 } },
      {},
      { onSuccess: (res, stats) => delivered.resolve({ res, stats }) },
    );
    const { stats } = await delivered.promise;
    assert.equal(Math.round((stats.loading.end - stats.loading.start) * 10) / 10, 1666);
    assert.equal(Math.round((stats.loading.first - stats.loading.start) * 10) / 10, 1123.4);
    assert.equal(Math.round((stats.loading.end - stats.loading.first) * 10) / 10, 542.6);

    // Feed into createStreamStats and verify xferMs is positive and loadMs is unclipped.
    const savedWindow = globalThis.window;
    globalThis.window = { setInterval: () => 1, clearInterval() {} };
    try {
      const video = { currentTime: 4586, buffered: { length: 0 }, addEventListener() {}, removeEventListener() {} };
      const streamStats = createStreamStats(video);
      streamStats.start({ delivery: "hls" });
      let onBuffered = null;
      const fakeHls = {
        on(ev, fn) { if (ev === "FRAG_BUFFERED") onBuffered = fn; },
        off() {},
      };
      streamStats.attachHls(fakeHls, { Events: { FRAG_BUFFERED: "FRAG_BUFFERED", ERROR: "ERROR", LEVEL_SWITCHED: "LEVEL_SWITCHED" } });
      stats.buffering.end = 215.5;
      onBuffered("FRAG_BUFFERED", {
        frag: { sn: 1799, type: "main", start: 4584.4, duration: 2.59, level: 1, stats },
        stats,
      });
      const fragRec = streamStats.records.find((r) => r.ev === "frag");
      assert.ok(fragRec);
      assert.equal(fragRec.ttfbMs, 1123.4);
      assert.equal(fragRec.xferMs, 542.6);
      assert.equal(fragRec.loadMs, 1666);
      assert.equal(fragRec.appendMs, 26.2);
      streamStats.stop();
    } finally {
      if (savedWindow === undefined) delete globalThis.window;
      else globalThis.window = savedWindow;
    }
  });

  test("releases viewer slot on hard max-duration cap and clears RAM on close/change/mismatch", async () => {
    const {
      createDetailPreloader,
      DETAIL_PRELOAD_DWELL_MS,
      DETAIL_PRELOAD_MAX_DURATION_MS,
    } = await loadWebShare("assets/detail-preload.js");
    const clock = makeFakeClock();
    const releasedTokens = [];
    const slowSeg = makeDeferred();

    const preloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "desktop" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async (item) => ({
        eligible: true,
        startSec: 120,
        masterUrlForToken: (tok) => `/s/${tok}/hls/${item.id}/master.m3u8?start=120.000&aacOnly=1`,
      }),
      acquireToken: async () => ({ token: "tok_slow" }),
      releaseToken: async (tok) => { releasedTokens.push(tok); },
      fetchFn: async (url, init) => {
        if (url.includes("master.m3u8")) return makeTextResponse(SAMPLE_MASTER, 200, url);
        if (url.includes("index.m3u8")) return makeTextResponse(buildMediaPlaylist(30, 6), 200, url);
        if (url.includes("init.mp4")) return makeBytesResponse(512, 1, { url });
        init?.signal?.addEventListener("abort", () => {
          slowSeg.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
        return slowSeg.promise;
      },
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    preloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks(12);

    assert.deepEqual(releasedTokens, [], "slot still held while segment is downloading");

    // Advance past max duration -> slot must be released so other viewers are never blocked indefinitely.
    clock.advance(DETAIL_PRELOAD_MAX_DURATION_MS);
    await flushMicrotasks(12);
    assert.deepEqual(releasedTokens, ["tok_slow"], "slot released when max duration cap fires");

    // Mismatched Play (Play from beginning = 0 when preloaded at 120) clears RAM and returns null.
    const mismatch = preloader.claimForPlay("m1", 0);
    assert.equal(mismatch, null);
    assert.equal(preloader.getDiagnostics(), null);
  });

  test("Play mid-preload reuses live stream token and coalesces in-flight segment with zero duplication", async () => {
    const {
      createDetailPreloader,
      createPreloadHandoff,
      DETAIL_PRELOAD_DWELL_MS,
    } = await loadWebShare("assets/detail-preload.js");
    const clock = makeFakeClock();
    const releasedTokens = [];
    const seg0Deferred = makeDeferred();

    const preloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "desktop" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async (item) => ({
        eligible: true,
        startSec: 0,
        masterUrlForToken: (tok) => `/s/${tok}/hls/${item.id}/master.m3u8?start=0.000&aacOnly=1`,
      }),
      acquireToken: async () => ({ token: "tok_live" }),
      releaseToken: async (tok) => { releasedTokens.push(tok); },
      fetchFn: async (url) => {
        if (url.includes("master.m3u8")) return makeTextResponse(SAMPLE_MASTER, 200, url);
        if (url.includes("index.m3u8")) return makeTextResponse(buildMediaPlaylist(5, 6), 200, url);
        if (url.includes("init.mp4")) return makeBytesResponse(512, 9, { url });
        if (url.includes("0.m4s")) return seg0Deferred.promise;
        return makeBytesResponse(1024, 2, { url });
      },
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    preloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks(12);

    // init.mp4 is cached, 0.m4s is still in-flight, and tok_live is still open.
    const claimed = preloader.claimForPlay("m1", 0);
    assert.ok(claimed);
    assert.equal(claimed.streamToken, "tok_live", "hands off live stream token without releasing it");
    assert.deepEqual(releasedTokens, []);

    const handoff = createPreloadHandoff(claimed.store, { baseOrigin: ORIGIN, nowFn: clock.now });
    let baseCalls = 0;
    class StubBaseLoader {
      constructor() { this.stats = { loading: {}, parsing: {}, buffering: {} }; }
      load() { baseCalls += 1; }
      abort() {}
      destroy() {}
    }
    const LoaderClass = handoff.createBaseLoaderClass(StubBaseLoader);

    // 1. Demand init.mp4 -> immediate cache hit, removed from store.
    const initLoader = new LoaderClass({});
    const initDone = makeDeferred();
    initLoader.load(
      { url: "/s/tok_live/hls/m1/a0-aac/init.mp4", responseType: "arraybuffer", type: "media-fragment", frag: { sn: "initSegment" } },
      {},
      { onSuccess: (res) => initDone.resolve(res) },
    );
    const initRes = await initDone.promise;
    assert.equal(initRes.data.byteLength, 512);
    assert.equal(claimed.store.cachedBytes, 0, "init moved out of store (zero duplication)");

    // 2. Demand 0.m4s while still in-flight -> coalesces with detail preload!
    const segLoader = new LoaderClass({});
    const segDone = makeDeferred();
    segLoader.load(
      { url: "/s/tok_live/hls/m1/a0-aac/0.m4s", responseType: "arraybuffer", type: "media-fragment", frag: { sn: 0 } },
      {},
      { onSuccess: (res) => segDone.resolve(res) },
    );
    seg0Deferred.resolve(makeBytesResponse(4096, 33, { url: "/s/tok_live/hls/m1/a0-aac/0.m4s" }));
    const segRes = await segDone.promise;
    assert.equal(segRes.data.byteLength, 4096);
    assert.equal(baseCalls, 0, "zero duplicate network requests");
    assert.equal(claimed.store.cachedBytes, 0, "coalesced segment delivered directly without storing duplicate");
    assert.equal(handoff.getDiagnostics().initHits, 1);
    assert.equal(handoff.getDiagnostics().coalesced, 1);
  });

  test("handoff moves remaining preloaded segments into segment-prefetch without re-downloading or duplicating RAM", async () => {
    const { createPreloadStore, createPreloadHandoff, canonicalHlsKey } = await loadWebShare("assets/detail-preload.js");
    const { createSegmentPrefetchController } = await loadWebShare("assets/segment-prefetch.js");

    const store = createPreloadStore({ movieId: "m1", startSec: 0, budgetBytes: 80 * MIB });
    const initBuf = new Uint8Array(512).fill(1).buffer;
    const seg0Buf = new Uint8Array(2 * MIB).fill(2).buffer;
    const seg1Buf = new Uint8Array(2 * MIB).fill(3).buffer;
    const seg2Buf = new Uint8Array(2 * MIB).fill(4).buffer;

    // Preloaded under tok_old
    store.put({ key: canonicalHlsKey("/s/tok_old/hls/m1/a0-aac/init.mp4", undefined, undefined, ORIGIN), isInit: true, sn: -1, start: 0, end: 0, data: initBuf });
    store.put({ key: canonicalHlsKey("/s/tok_old/hls/m1/a0-aac/0.m4s", undefined, undefined, ORIGIN), isInit: false, sn: 0, start: 0, end: 6, data: seg0Buf });
    store.put({ key: canonicalHlsKey("/s/tok_old/hls/m1/a0-aac/1.m4s", undefined, undefined, ORIGIN), isInit: false, sn: 1, start: 6, end: 12, data: seg1Buf });
    store.put({ key: canonicalHlsKey("/s/tok_old/hls/m1/a0-aac/2.m4s", undefined, undefined, ORIGIN), isInit: false, sn: 2, start: 12, end: 18, data: seg2Buf });
    assert.equal(store.cachedBytes, 512 + 6 * MIB);

    const networkUrls = [];
    const handoff = createPreloadHandoff(store, { baseOrigin: ORIGIN });
    const wrappedFetch = handoff.wrapFetch(async (url) => {
      networkUrls.push(url);
      return makeBytesResponse(2 * MIB, 9, { url });
    });

    // Now Play runs under tok_new!
    const video = {
      currentTime: 0,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 4,
      buffered: { length: 1, start: () => 0, end: () => 12 }, // MSE buffered seg 0 and seg 1 (0..12s)
      addEventListener() {},
      removeEventListener() {},
    };
    const prefetchClock = makeFakeClock();
    const prefetch = createSegmentPrefetchController({
      video,
      bufferProfile: { kind: "desktop" },
      fetchFn: wrappedFetch,
      baseOrigin: ORIGIN,
      nowFn: prefetchClock.now,
      setTimeoutFn: prefetchClock.setTimer,
      clearTimeoutFn: prefetchClock.clearTimer,
    });
    const fakeHls = {
      currentLevel: 0,
      loadLevel: 0,
      config: { maxBufferLength: 30 },
      levels: [{
        bitrate: 4_000_000,
        details: {
          live: false,
          fragments: [
            { sn: 0, level: 0, start: 0, duration: 6, url: "/s/tok_new/hls/m1/a0-aac/0.m4s" },
            { sn: 1, level: 0, start: 6, duration: 6, url: "/s/tok_new/hls/m1/a0-aac/1.m4s" },
            { sn: 2, level: 0, start: 12, duration: 6, url: "/s/tok_new/hls/m1/a0-aac/2.m4s" },
            { sn: 3, level: 0, start: 18, duration: 6, url: "/s/tok_new/hls/m1/a0-aac/3.m4s" },
          ],
        },
      }],
      on() {},
      off() {},
    };
    prefetch.attach(fakeHls, { Events: {} });
    prefetch.onLevelLoaded(0, fakeHls.levels[0].details);

    // First, hls.js takes init, seg 0, seg 1 via fLoader (under tok_new) -> zero network!
    const LoaderClass = prefetch.createFragmentLoaderClass(handoff.createBaseLoaderClass(null));
    for (const [url, sn] of [
      ["/s/tok_new/hls/m1/a0-aac/init.mp4", "initSegment"],
      ["/s/tok_new/hls/m1/a0-aac/0.m4s", 0],
      ["/s/tok_new/hls/m1/a0-aac/1.m4s", 1],
    ]) {
      const loader = new LoaderClass({});
      const done = makeDeferred();
      loader.load(
        { url, responseType: "arraybuffer", type: "media-fragment", frag: { sn, level: 0 } },
        {},
        { onSuccess: (res) => done.resolve(res) },
      );
      await done.promise;
    }

    // Only seg 2 remains in store (2 MiB).
    assert.equal(store.cachedBytes, 2 * MIB);
    assert.equal(handoff.getDiagnostics().initHits, 1);
    assert.equal(handoff.getDiagnostics().mediaHits, 2);

    // Now segment-prefetch pumps seg 2 (moved from store -> zero network!) and then seg 3 (from network).
    prefetchClock.advance(0);
    await flushMicrotasks(15);
    prefetchClock.advance(0);
    await flushMicrotasks(15);
    assert.equal(store.cachedBytes, 0, "seg 2 moved out of preload store");
    assert.equal(handoff.getDiagnostics().prefetchMoves, 1, "seg 2 moved to segment-prefetch with zero re-download");
    assert.deepEqual(networkUrls, ["/s/tok_new/hls/m1/a0-aac/3.m4s"], "only un-preloaded seg 3 hit the network");
    assert.equal(prefetch.getDiagnostics().cachedBytes, 4 * MIB, "seg 2 + seg 3 in active 256 MiB cache, zero duplication");
    prefetch.destroy();
  });

  test("disabled for direct/original/native HLS and handles 429 busy + 401 auth loss cleanly", async () => {
    const { createDetailPreloader, DETAIL_PRELOAD_DWELL_MS } = await loadWebShare("assets/detail-preload.js");
    const clock = makeFakeClock();
    let tokenCalls = 0;

    // 1. Direct/original/native HLS (resolvePlan returns eligible: false) -> never acquires stream token.
    const directPreloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "desktop" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async () => ({ eligible: false }),
      acquireToken: async () => { tokenCalls += 1; return { token: "nope" }; },
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    directPreloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks();
    assert.equal(tokenCalls, 0);

    // 2. 429 busy backs off quietly without throwing or hammering.
    let busyAttempts = 0;
    const busyPreloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "desktop" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async (item) => ({ eligible: true, startSec: 0, masterUrlForToken: (t) => `/s/${t}/hls/${item.id}/master.m3u8` }),
      acquireToken: async () => {
        busyAttempts += 1;
        const err = new Error("busy");
        err.status = 429;
        throw err;
      },
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    busyPreloader.detailOpened({ id: "m1", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks();
    assert.equal(busyAttempts, 1);

    // Opening another movie during cooldown does not hammer /api/stream.
    busyPreloader.detailOpened({ id: "m2", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks();
    assert.equal(busyAttempts, 1, "respects retry cooldown after 429 busy");

    // 3. 401 unauthorized notifies onAuthLost and clears.
    const authErrors = [];
    const authPreloader = createDetailPreloader({
      getBufferProfile: () => ({ kind: "desktop" }),
      capabilities: () => ({ authenticated: true, canPlay: true, isBrowser: true }),
      resolvePlan: async (item) => ({ eligible: true, startSec: 0, masterUrlForToken: (t) => `/s/${t}/hls/${item.id}/master.m3u8` }),
      acquireToken: async () => {
        const err = new Error("unauthenticated");
        err.status = 401;
        throw err;
      },
      onAuthLost: (err) => authErrors.push(err),
      baseOrigin: ORIGIN,
      nowFn: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    authPreloader.detailOpened({ id: "m3", playable: true }, () => true);
    clock.advance(DETAIL_PRELOAD_DWELL_MS);
    await flushMicrotasks();
    assert.equal(authErrors.length, 1);
    assert.equal(authErrors[0].status, 401);
  });
});
