// Per-computer limits: automatic values, validation, the shared conversion slots, and how browsers
// and DLNA use them. Headless; no GPU, window or network beyond loopback.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test, describe, after, beforeEach } = require("node:test");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-limits-"));
process.env.LUMEX_DATA_DIR = dataDir;
const settingsFile = path.join(dataDir, "performance-settings.json");
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const load = (name) => require(path.join(dist, "main", `${name}.js`));
const { automaticLimits, hostCacheFillMbps, sourceMbpsFor } = load("performance-defaults");
const settings = load("performance-settings");
const limits = load("performance-limits");
const { ConversionSlots } = load("conversion-slots");
const { AggregateRateLimiter } = load("web-share-playback-bandwidth");
const { WebSharePlaybackAdmission } = load("web-share-playback-admission");
const { listenViewer } = load("web-share-viewer-server");
const { DlnaProxy } = load("dlna-proxy");
const { WebShareHls } = load("web-share-hls");
const config = load("config");
const { parsePerformancePatch } = require(path.join(dist, "shared/performance-settings.js"));

// Never try this computer's real encoder: every test says what is found.
let detected = "hevc_nvenc";
load("live-transcode").detectHardwareEncoder = async () => detected;
const ffmpeg = config.findFfmpeg();
if (!ffmpeg) config.findFfmpeg = () => "/fake/ffmpeg";

const GiB = 1024 ** 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe("automatic limits", () => {
  const auto = (encoder, cpuCount, gib, platform = "win32", arch = "x64") => {
    const { browserStreams, conversions, sharingMbps } = automaticLimits({ encoder, cpuCount, memoryBytes: gib * GiB, platform, arch });
    return [browserStreams, conversions, sharingMbps];
  };
  test("follow the encoder, processor and memory", () => {
    assert.deepEqual(auto("nvidia", 12, 31.9), [4, 1, 500], "NVIDIA PC with 32 GB");
    assert.deepEqual(auto("nvidia", 12, 15.8), [4, 1, 500]);
    assert.deepEqual(auto("nvidia", 12, 7.9), [3, 1, 500]);
    assert.deepEqual(auto("nvidia", 4, 15.8), [4, 1, 500]);
    assert.deepEqual(auto("none", 24, 63.8), [4, 1, 500], "CPU only, however fast");
    assert.deepEqual(auto("none", 4, 3.9), [2, 1, 500]);
    assert.deepEqual(auto("apple", 8, 8, "darwin", "arm64"), [4, 3, 500], "the smallest Apple silicon Mac keeps today's limits");
    assert.deepEqual(auto("none", 8, 16, "darwin", "arm64"), [4, 1, 500]);
    assert.deepEqual(auto("apple", 8, 16, "darwin", "x64"), [4, 2, 500]);
  });
  test("derived rates are unchanged on auto and shrink with the cap", () => {
    assert.deepEqual(hostCacheFillMbps(500), { opening: 100, resume: 300 });
    assert.deepEqual(hostCacheFillMbps(2500), { opening: 100, resume: 300 });
    assert.deepEqual(hostCacheFillMbps(50), { opening: 10, resume: 30 });
    assert.equal(sourceMbpsFor(20), 500, "a slow upload must not starve a conversion's input");
    assert.equal(sourceMbpsFor(900), 900);
  });
});

describe("saved settings", () => {
  beforeEach(() => { settings.savePerformanceSettings({ browserStreams: "auto", conversions: "auto", sharingMbps: "auto", conversionMode: "auto" }); });

  test("values are clamped and rounded, wrong kinds are refused", () => {
    assert.deepEqual(parsePerformancePatch({ browserStreams: 99, conversions: 0, sharingMbps: 20.4, conversionMode: "cpu", extra: 1 }),
      { patch: { browserStreams: 8, conversions: 1, sharingMbps: 20, conversionMode: "cpu" }, invalid: [] });
    for (const bad of [{ conversions: "3" }, { conversions: NaN }, { sharingMbps: null }, { conversionMode: "gpu" }, {}, null, [], "auto"]) {
      assert.throws(() => settings.savePerformanceSettings(bad), /Invalid performance setting/, JSON.stringify(bad));
    }
    assert.equal(settings.getPerformanceSettings().conversions, "auto", "a refused patch changes nothing");
  });
  test("damaged and other versions' files are tolerated field by field", () => {
    const read = (text) => {
      fs.writeFileSync(settingsFile, text);
      const fresh = cp.spawnSync(process.execPath, ["-e",
        `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(dist, "main/performance-settings.js"))}).getPerformanceSettings()))`],
      { encoding: "utf8", env: process.env });
      assert.equal(fresh.status, 0, fresh.stderr);
      return JSON.parse(fresh.stdout);
    };
    const auto = { browserStreams: "auto", conversions: "auto", sharingMbps: "auto", conversionMode: "auto" };
    for (const text of ["", "{", "null", "[]", "7", "{}"]) assert.deepEqual(read(text), auto, text);
    assert.deepEqual(read('{"browserStreams":"many","conversions":2,"sharingMbps":-4,"conversionMode":7}'),
      { ...auto, conversions: 2, sharingMbps: 5 });
    fs.writeFileSync(settingsFile, '{"future":{"a":1}}');
    settings.savePerformanceSettings({ conversions: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")).future, { a: 1 });
  });
  test("a failed save is reported", () => {
    const rename = fs.renameSync;
    fs.renameSync = () => { throw new Error("disk full"); };
    try { assert.throws(() => settings.savePerformanceSettings({ conversions: 4 }), /disk full/); } finally { fs.renameSync = rename; }
    assert.equal(settings.getPerformanceSettings().conversions, "auto");
  });
  test("a change reaches listeners and the shared slots at once", () => {
    const seen = [];
    const stop = limits.onPerformanceLimitsChanged((next) => seen.push(next));
    void limits.setPerformanceSettings({ conversions: 5, sharingMbps: 40 }).catch(() => {});
    assert.equal(limits.conversionSlots.limit, 5);
    assert.equal(seen[0].sharingMbps, 40);
    stop();
  });
  test("on auto browsers and DLNA get one conversion, and both up to the chosen number otherwise", async () => {
    const now = async (patch) => {
      const { limits: { conversions, browserConversions, dlnaConversions } } = await limits.setPerformanceSettings(patch);
      const slots = limits.conversionSlots;
      assert.deepEqual([slots.limit, slots.clientLimit("browser"), slots.clientLimit("dlna")], [conversions, browserConversions, dlnaConversions]);
      const { conversions: shown } = load("sharing-dashboard").getSharingActivity();
      assert.deepEqual([shown.max, shown.browserMax, shown.dlnaMax], [conversions, browserConversions, dlnaConversions]);
      return [browserConversions, dlnaConversions];
    };
    const auto = (computer) => automaticLimits({ platform: "win32", arch: "x64", cpuCount: 12, memoryBytes: 32 * GiB, ...computer });
    assert.deepEqual([auto({ encoder: "nvidia" }).conversions, auto({ encoder: "nvidia" }).dlnaConversions], [1, 1]);
    assert.equal(auto({ encoder: "none" }).dlnaConversions, 1, "never more than the total");
    const status = await limits.setPerformanceSettings({ conversions: "auto" });
    assert.deepEqual(await now({ conversions: "auto" }), [1, Math.min(1, status.automatic.conversions)]);
    assert.deepEqual(await now({ conversions: 3 }), [3, 3]);
    assert.deepEqual(await now({ browserStreams: 2 }), [2, 3], "never more browsers than there are streams");
    assert.deepEqual(await now({ browserStreams: "auto", conversions: 1 }), [1, 1]);
    await now({ conversions: "auto" });
  });
});

test("the status says what converts and why", async () => {
  const file = require.resolve(path.join(dist, "main/performance-limits.js"));
  const saved = require.cache[file];
  const fresh = (encoder) => {
    detected = encoder;
    delete require.cache[file];
    return require(file);
  };
  try {
    settings.savePerformanceSettings({ conversions: "auto" });
    let api = fresh("hevc_nvenc");
    assert.equal(api.currentPerformanceLimits().conversions, 1, "one until the encoder has been tried");
    let status = await api.setPerformanceSettings({ conversionMode: "auto", conversions: "auto", browserStreams: 2 });
    assert.deepEqual(status.conversion, { uses: "nvidia", downloads: true, active: 0 });
    assert.deepEqual([status.computer.hardware, status.limits.browserStreams, status.settings.browserStreams], ["nvidia", 2, 2]);
    assert.equal(status.limits.conversions, status.automatic.conversions);
    status = await api.setPerformanceSettings({ conversionMode: "cpu" });
    assert.deepEqual(status.conversion, { uses: "cpu", cpuReason: "chosen", downloads: false, active: 0 });
    assert.deepEqual([status.computer.hardware, status.limits.conversions], ["nvidia", 1], "CPU only gets the CPU's limit");
    api = fresh("libx265");
    status = await api.setPerformanceSettings({ conversionMode: "hardware" });
    assert.deepEqual(status.conversion, { uses: "none", cpuReason: "no-hardware", downloads: false, active: 0 });
    assert.deepEqual([status.computer.hardware, status.settings.conversionMode], ["none", "hardware"]);
    assert.doesNotThrow(() => structuredClone(status));
  } finally {
    require.cache[file] = saved;
    detected = "hevc_nvenc";
    settings.savePerformanceSettings({ browserStreams: "auto", conversionMode: "auto" });
  }
});

describe("conversion slots", () => {
  test("real playback takes spare slots only when no other is free", () => {
    let limit = 2;
    const slots = new ConversionSlots(() => limit);
    const taken = [];
    const preload = slots.acquire({ firm: false, onTaken: (by) => taken.push(by) });
    const first = slots.acquire({ firm: true });
    assert.deepEqual([taken.length, slots.active], [0, 1]);
    assert.equal(slots.acquire({ firm: false }), null, "a preload never takes a slot");
    const second = slots.acquire({ firm: true });
    assert.deepEqual(taken, ["other"]);
    assert.equal(slots.acquire({ firm: true }), null);
    preload.release(); // Already gone: must not free somebody else's slot.
    assert.equal(slots.acquire({ firm: true }), null);
    first.release();
    first.release();
    assert.ok(slots.acquire({ firm: true }));
    assert.equal(slots.acquire({ firm: true }), null, "a double release frees one slot");
    limit = 1;
    assert.equal(slots.active, 2, "lowering the limit ends nothing");
    second.release();
    assert.equal(slots.acquire({ firm: true }), null);
  });
  test("a yielded slot goes to its owner, also above a lowered limit", async () => {
    let limit = 2;
    const slots = new ConversionSlots(() => limit);
    const tv = slots.acquire({ firm: true, owner: "tv" });
    slots.acquire({ firm: true });
    limit = 1;
    tv.yield(10_000);
    assert.equal(slots.acquire({ firm: true, takesOver: "other tv" }), null, "it is reserved");
    assert.ok(slots.acquire({ firm: true, owner: "tv", takesOver: "tv" }));
    assert.equal(slots.active, 2);
  });
  test("a disconnected client's slot is reserved, then free; a preload's is free at once", async () => {
    const slots = new ConversionSlots(() => 1);
    const tv = slots.acquire({ firm: true, owner: "tv" });
    tv.yield(40);
    assert.equal(slots.acquire({ firm: true }), null, "nobody else cuts into a seek");
    assert.ok(slots.isSettling("browser"));
    const next = await slots.acquireWithin({ firm: true }, 5000, new AbortController().signal);
    assert.ok(next && !slots.isSettling("browser"));
    next.release();
    slots.acquire({ firm: false }).yield(10_000);
    assert.ok(slots.acquire({ firm: true }));
  });
  test("above a lowered limit real playback takes every spare slot it needs, or none", () => {
    let limit = 3;
    const slots = new ConversionSlots(() => limit);
    const firm = slots.acquire({ firm: true });
    const taken = [];
    for (const id of [1, 2]) slots.acquire({ firm: false, onTaken: () => taken.push(id) });
    limit = 1;
    assert.equal(slots.acquire({ firm: true }), null);
    assert.deepEqual(taken, []);
    firm.release();
    assert.ok(slots.acquire({ firm: true }));
    assert.deepEqual([taken, slots.holders.size], [[1, 2], 1]);
  });
  test("browsers have their own limit inside the shared one", () => {
    let browserLimit = 1;
    const slots = new ConversionSlots(() => 3, () => browserLimit);
    const taken = [];
    slots.acquire({ firm: false, client: "browser", onTaken: () => taken.push("preload") });
    assert.equal(slots.acquire({ firm: false, client: "browser" }), null);
    const browser = slots.acquire({ firm: true, client: "browser" });
    assert.deepEqual(taken, ["preload"], "a browser makes room among browsers, with two other slots free");
    assert.equal(slots.acquire({ firm: true, client: "browser" }), null);
    assert.ok(slots.acquire({ firm: true }) && slots.acquire({ firm: true }), "two TVs still fit, as before");
    assert.equal(slots.acquire({ firm: true }), null);
    browserLimit = 3;
    browser.release();
    assert.ok(slots.acquire({ firm: true, client: "browser" }));
    assert.equal(slots.acquire({ firm: true, client: "browser" }), null, "the shared limit still holds");
  });
  test("waiting ends with a freed slot, a raised limit, a timeout or an abort", async () => {
    let limit = 1;
    const slots = new ConversionSlots(() => limit);
    const never = new AbortController().signal;
    const held = slots.acquire({ firm: true });
    const waiting = slots.acquireWithin({ firm: true }, 5000, never);
    held.release();
    assert.ok(await waiting);
    assert.equal(await slots.acquireWithin({ firm: true }, 20, never), null);
    const raised = slots.acquireWithin({ firm: true }, 5000, never);
    limit = 2;
    slots.changed();
    assert.ok(await raised);
    const abort = new AbortController();
    const aborted = slots.acquireWithin({ firm: true }, 5000, abort.signal);
    abort.abort();
    assert.equal(await aborted, null);
    assert.equal(slots.active, 2);
  });
});

test("a rate limiter follows a changed rate", async () => {
  let now = 0;
  const waits = [];
  const limiter = new AggregateRateLimiter({ bytesPerSecond: 1000, burstBytes: 0, now: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
  await limiter.take(1000);
  limiter.setRate(500, 0);
  await limiter.take(1000);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(limiter.bytesPerSecond, 500);
  assert.throws(() => limiter.setRate(0), RangeError);
});

describe("browser playbacks", () => {
  const viewer = (id) => ({ sessionId: id, profileId: "shared", role: "viewer", expiresAtMs: Date.now() + 3_600_000 });
  function setup(limit, maxStreams = 4) {
    const slots = new ConversionSlots(() => limit);
    const admission = new WebSharePlaybackAdmission({ conversions: slots, config: { maxStreams } });
    const start = (id, playing) => {
      const { playbackId } = admission.tryAcquire(viewer(id), "m1", false);
      if (playing) admission.markPlayerStarted(playbackId);
      else admission.markPreload(playbackId);
      return { playbackId, convert: (on = true) => admission.setTranscode(viewer(id), playbackId, on).ok };
    };
    return { slots, admission, start };
  }

  test("a real play takes a preload's conversion but not its token", () => {
    const { slots, admission, start } = setup(1);
    const stopped = [];
    admission.onConversionTaken((id) => stopped.push(id));
    const preload = start("a", false);
    assert.ok(preload.convert());
    const { range } = admission.openRange(viewer("a"), preload.playbackId);
    const play = start("b", true);
    assert.ok(play.convert());
    assert.deepEqual(stopped, [preload.playbackId]);
    assert.ok(range.signal.aborted, "the preload's responses stop");
    assert.deepEqual([admission.stats().streams, admission.stats().transcodes, admission.stats().openRanges], [2, 1, 0]);
    assert.equal(preload.convert(), false, "it cannot take the slot back");
    admission.release("b", play.playbackId);
    assert.ok(preload.convert(), "the same token continues once there is room");
    admission.close();
    assert.equal(slots.active, 0);
    assert.ok(slots.acquire({ firm: true }), "nothing leaks");
  });
  test("a playing conversion holds through repeats and frees its slot on every way out", () => {
    const { slots, admission, start } = setup(1);
    const play = start("a", true);
    assert.ok(play.convert() && play.convert());
    assert.equal(slots.active, 1);
    assert.equal(start("b", true).convert(), false);
    assert.ok(play.convert(false));
    assert.equal(slots.active, 0);
    assert.ok(play.convert());
    admission.revokeSession("a");
    assert.equal(slots.active, 0);
  });
  test("a preload becomes firm when its player reports", () => {
    const { admission, start } = setup(1);
    const play = start("a", false);
    assert.ok(play.convert());
    admission.markPlayerStarted(play.playbackId);
    assert.equal(start("b", true).convert(), false);
    admission.markPreload(play.playbackId); // A late preload request.
    assert.equal(start("b", true).convert(), false, "real playback never becomes a preload again");
  });
  test("a playback that never says what it is cannot lose its conversion", () => {
    const { admission } = setup(1);
    const { playbackId } = admission.tryAcquire(viewer("old"), "m1", false);
    assert.ok(admission.setTranscode(viewer("old"), playbackId, true).ok);
    const other = admission.tryAcquire(viewer("b"), "m1", false).playbackId;
    admission.claim(other);
    assert.equal(admission.setTranscode(viewer("b"), other, true).error, "busy");
  });
  test("a hidden tab keeps its conversion while its token lives, and loses both together", () => {
    let now = 1_000;
    const timers = new Map();
    const slots = new ConversionSlots(() => 1);
    const admission = new WebSharePlaybackAdmission({
      conversions: slots, now: () => now,
      setTimer: (fn, ms) => { const key = {}; timers.set(key, { at: now + ms, fn }); return key; },
      clearTimer: (key) => timers.delete(key),
    });
    const advance = (ms) => {
      now += ms;
      for (const [key, { at, fn }] of [...timers]) if (at <= now && timers.delete(key)) fn();
    };
    const who = (id) => ({ ...viewer(id), expiresAtMs: 10_000_000 });
    const tab = admission.tryAcquire(who("a"), "m1", false).playbackId;
    admission.claim(tab);
    assert.ok(admission.setTranscode(who("a"), tab, true).ok);
    const other = admission.tryAcquire(who("b"), "m1", false).playbackId;
    admission.claim(other);
    advance(29_000);
    assert.ok(admission.renew(who("b"), other).ok);
    assert.equal(admission.setTranscode(who("b"), other, true).error, "busy", "no report for 29 s changes nothing");
    assert.ok(admission.renew(who("a"), tab).ok, "the tab comes back in time and plays on");
    advance(29_000);
    assert.equal(slots.active, 1);
    advance(1_001);
    assert.equal(admission.renew(who("a"), tab).error, "not_found", "the token itself ran out");
    assert.equal(slots.active, 0);
  });
  test("the reported maximum is what browsers can use", () => {
    const admission = new WebSharePlaybackAdmission({ conversions: new ConversionSlots(() => 3, () => 1), config: { maxStreams: 4 } });
    assert.equal(admission.snapshot().limits.maxTranscodes, 1);
  });
  test("a lower stream limit refuses new streams and leaves running ones their ranges", () => {
    const { admission, start } = setup(1, 4);
    const running = ["a", "b", "c"].map((id) => [id, start(id, true)]);
    admission.setMaxStreams(1);
    assert.equal(admission.tryAcquire(viewer("d"), "m1", false).error, "busy");
    for (const [id, { playbackId }] of running) {
      for (let i = 0; i < 3; i += 1) assert.ok(admission.openRange(viewer(id), playbackId).ok);
    }
    admission.setMaxStreams(6);
    assert.ok(admission.tryAcquire(viewer("d"), "m1", false).ok);
    assert.equal(admission.snapshot().limits.maxStreams, 6);
  });
});

/** The real browser listener with one conversion for browsers out of three, as on auto. */
async function browserListener(t, limit = 3) {
  const key = "k".repeat(40);
  const slots = new ConversionSlots(() => limit, () => 1);
  const cancelled = [];
  const host = await listenViewer({
    key, port: 0, limiters: {}, pagesDir: dataDir, maxStreams: 4, conversions: slots, cancelClient: (id) => cancelled.push(id),
    catalog: {
      isShared: () => true, isMoviePlayable: async () => true,
      streaming: { hls: async () => ({ contentType: "application/vnd.apple.mpegurl", body: Buffer.from("#EXTM3U") }) },
    },
  });
  t.after(() => host.close());
  const call = (sid, method, target, body) => new Promise((resolve, reject) => {
    const raw = body ? JSON.stringify(body) : "";
    const meta = { session: sid, profile: "shared", role: "viewer", expires: String(Date.now() + 3_600_000), time: String(Date.now()) };
    const signed = ["lumex-gateway-v1", method, target, meta.session, meta.profile, meta.role, meta.expires, meta.time];
    if (method === "POST") {
      meta.nonce = crypto.randomBytes(16).toString("hex");
      signed.push(meta.nonce, crypto.createHash("sha256").update(raw).digest("hex"));
    }
    meta.proof = crypto.createHmac("sha256", key).update(signed.join("\n")).digest("base64url");
    const headers = Object.fromEntries(Object.entries(meta).map(([name, value]) => [`x-lumex-gateway-${name}`, value]));
    if (raw) Object.assign(headers, { "content-type": "application/json", "content-length": Buffer.byteLength(raw) });
    const req = http.request({ host: "127.0.0.1", port: host.port, method, path: target, headers, agent: false }, async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, text });
    });
    req.on("error", reject);
    req.end(raw);
  });
  const movie = "a".repeat(16);
  const open = async (sid) => JSON.parse((await call(sid, "GET", `/api/stream/${movie}`)).text).token;
  const get = async (sid, token, target) => (await call(sid, "GET", `/s/${token}/hls/${movie}/${target}`)).status;
  const report = async (sid, body) => (await call(sid, "POST", "/api/playback", body)).status;
  return { host, slots, cancelled, open, get, report };
}
const [viewerA, viewerB] = ["1".repeat(32), "2".repeat(32)];

test("real playback takes a marked preload's conversion, and Play on the preload's own token keeps it", async (t) => {
  const { host, cancelled, open, get } = await browserListener(t);
  const preload = await open(viewerA);
  assert.equal(await get(viewerA, preload, "master.m3u8?quality=1080p&preload=1"), 200);
  assert.equal(await get(viewerA, preload, "a0-copy/0.m4s?quality=1080p"), 200);
  const player = await open(viewerB);
  assert.equal(await get(viewerB, player, "master.m3u8?quality=1080p"), 200, "no report needed first");
  assert.deepEqual(cancelled, [preload]);
  assert.equal(await get(viewerA, preload, "a0-copy/1.m4s?quality=1080p"), 429, "a preload does not get it back");
  assert.equal(host.stats().streams, 2);
  // Back to the original frees it. The next preload is continued by its own player.
  assert.equal(await get(viewerB, player, "master.m3u8?quality=original"), 200);
  assert.equal(await get(viewerA, preload, "master.m3u8?quality=1080p&preload=1"), 200);
  assert.equal(await get(viewerA, preload, "master.m3u8?quality=1080p"), 200);
  assert.equal(await get(viewerB, player, "master.m3u8?quality=1080p"), 429);
  assert.equal(await get(viewerA, preload, "master.m3u8?quality=720p"), 200, "a quality switch keeps the one slot");
  assert.equal(host.stats().transcodes, 1);
});

test("clients that know nothing of preload marks are never cut off", async (t) => {
  const { cancelled, open, get, report } = await browserListener(t);
  // Remote Host apps of every build: this playlist, then segments, and no report for up to 15 s.
  const desktop = await open(viewerA);
  assert.equal(await get(viewerA, desktop, "master.m3u8?quality=36mbps&start=120.500"), 200);
  const other = await open(viewerB);
  const attempts = async (what) => {
    assert.equal(await get(viewerB, other, "master.m3u8?quality=1080p"), 429, what);
    assert.equal(await get(viewerB, other, "master.m3u8?quality=1080p&preload=1"), 429, what);
  };
  await attempts("before its first segment");
  assert.equal(await get(viewerA, desktop, "a0-copy/20.m4s?quality=36mbps"), 200);
  await attempts("while it plays without a report");
  assert.equal(await report(viewerA, { token: desktop, stop: false }), 200); // Bare heartbeat, as the first players sent.
  assert.equal(await get(viewerA, desktop, "master.m3u8?quality=20mbps&start=300.000"), 200);
  await attempts("after a quality switch");
  for (const status of ["buffering", "playing", "paused"]) {
    assert.equal(await report(viewerA, { token: desktop, stop: false, status }), 200);
    await attempts(status);
  }
  assert.deepEqual(cancelled, []);
  // A page reload: the old page's stop, then a new token.
  assert.equal(await report(viewerA, { token: desktop, stop: true }), 200);
  assert.equal(await get(viewerA, await open(viewerA), "master.m3u8?quality=1080p"), 200);
});

test("a browser waits out a TV's seek instead of cutting it off or being refused", async (t) => {
  const { host, slots, open, get } = await browserListener(t, 1);
  const seek = { firm: true, owner: "dlna:tv", takesOver: "dlna:tv" };
  slots.acquire(seek).yield(400);
  const token = await open(viewerA);
  let status;
  const starting = get(viewerA, token, "master.m3u8?quality=1080p").then((answer) => { status = answer; });
  await sleep(150);
  assert.equal(status, undefined);
  const resumed = slots.acquire(seek);
  assert.ok(resumed, "the TV gets its slot back");
  await starting;
  assert.equal(status, 429);
  assert.equal(host.stats().rejectedBusy, 1, "one refused request counts once");
  resumed.yield(200);
  assert.equal(await get(viewerA, token, "master.m3u8?quality=1080p"), 200, "a TV that left makes room");
  assert.equal(host.stats().rejectedBusy, 1, "waiting is not a refusal");
});

describe("DLNA conversions", () => {
  const probe = { durationSec: 600, bitrateMbps: 60, videoCodec: "hevc", pixelFormat: "yuv420p", is10Bit: false, isHdr: false, width: 1920, height: 1080, audioCodec: "ac3", audioChannels: 6 };

  async function setup(t, limit, dlnaLimit) {
    settings.savePerformanceSettings({ conversionMode: "cpu" });
    const children = [];
    const spawn = cp.spawn;
    cp.spawn = (_command, args) => {
      const child = new EventEmitter();
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, exitCode: null, pid: 1, args });
      child.stdin.resume();
      child.finish = (code) => { child.stdout.end(); child.emit("close", code); };
      child.kill = () => {
        if (!child.killed) setTimeout(() => child.finish(null), 30);
        child.killed = true;
        return true;
      };
      children.push(child);
      setImmediate(() => child.stdout.write("video"));
      return child;
    };
    const upstream = http.createServer((_req, res) => { res.writeHead(200); res.write("movie"); });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const slots = new ConversionSlots(() => limit.value, () => dlnaLimit ?? limit.value);
    const proxy = new DlnaProxy({
      bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.address().port, disableSsdp: true, ffmpegBin: "/fake/ffmpeg", maxBitrateMbps: 20,
      conversions: slots, policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
    });
    proxy.burnCodecs = new Set();
    proxy.captionUrlFor = async () => null; // Would wait 8 s for a subtitle index the fake movie lacks.
    const server = http.createServer((req, res) => {
      const mode = req.headers["x-remux"] ? { kind: "remux", probe } : { kind: "transcode", probe };
      void proxy.serveFfmpegMedia(req, res, "/r/x", req.url.slice(1), mode);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      cp.spawn = spawn;
      await proxy.stop();
      for (const s of [server, upstream]) { s.closeAllConnections(); s.close(); }
      settings.savePerformanceSettings({ conversionMode: "auto" });
    });
    const get = (movie, headers = {}) => new Promise((resolve, reject) => {
      const req = http.get({ port: server.address().port, host: "127.0.0.1", path: `/${movie}`, headers, agent: false }, (res) => {
        res.resume();
        res.on("error", () => {});
        resolve({ status: res.statusCode, close: () => req.destroy() });
      });
      req.on("error", reject);
    });
    return { slots, proxy, children, get };
  }

  test("share one limit with browsers, and remuxes stay outside it", async (t) => {
    const { slots, get } = await setup(t, { value: 1 });
    const browser = slots.acquire({ firm: true });
    const refused = await get("a.mkv");
    assert.equal(refused.status, 503);
    const remux = await get("a.mkv", { "x-remux": "1" });
    assert.equal(remux.status, 200);
    browser.release();
    const tv = await get("a.mkv");
    assert.equal(tv.status, 200);
    assert.equal(slots.acquire({ firm: true }), null, "a browser waits for the TV too");
  });
  test("a seek works at a limit of one, before the old connection closes, and above a lowered limit", async (t) => {
    const limit = { value: 1 };
    const { slots, children, get } = await setup(t, limit);
    const first = await get("a.mkv");
    const seeking = get("a.mkv");
    await sleep(50);
    assert.equal(children.length, 1, "the seek waits for the old worker");
    first.close();
    const second = await seeking;
    assert.equal(second.status, 200);
    assert.equal(slots.active, 1);
    limit.value = 2;
    const other = await get("b.mkv");
    assert.equal(other.status, 200);
    limit.value = 1;
    second.close();
    assert.equal((await get("a.mkv")).status, 200);
    assert.equal(slots.active, 2);
  });
  test("stay at their own limit of two out of three, also through a seek", async (t) => {
    const { slots, children, get } = await setup(t, { value: 3 }, 2);
    const other = slots.acquire({ firm: true, client: "dlna", owner: "dlna:other tv" });
    const first = await get("a.mkv");
    assert.equal(first.status, 200);
    assert.equal((await get("b.mkv")).status, 503, "a third DLNA conversion, with one slot of the total free");
    const seeking = get("a.mkv");
    await sleep(50);
    assert.equal(children.length, 1, "the seek waits for its own old worker");
    first.close();
    const second = await seeking;
    assert.equal(second.status, 200);
    second.close();
    assert.equal((await get("a.mkv")).status, 200, "a seek after the old connection closed");
    assert.equal(slots.active, 2);
    assert.ok(slots.acquire({ firm: true, client: "browser" }), "the third slot is left for a browser");
    other.release();
  });
  test("neither a browser nor a preload takes a TV's slot, also in the gap of a seek", async (t) => {
    const { slots, get } = await setup(t, { value: 1 });
    const tv = await get("a.mkv");
    const refused = (what) => {
      assert.equal(slots.acquire({ firm: true, client: "browser" }), null, what);
      assert.equal(slots.acquire({ firm: false, client: "browser" }), null, what);
    };
    refused("while it plays");
    tv.close();
    await until(() => slots.active === 0, "the disconnect");
    refused("between two connections");
    assert.equal((await get("next.mkv")).status, 200, "the same TV, also for another movie");
  });
  test("every failure frees the slot", async (t) => {
    const { slots, proxy, children, get } = await setup(t, { value: 1 });
    assert.equal((await get("a.mkv")).status, 200);
    children[0].finish(1);
    await until(() => slots.active === 0, "a failed worker's slot");
    const fakeSpawn = cp.spawn;
    cp.spawn = () => { throw new Error("no sandbox"); };
    assert.equal((await get("a.mkv")).status, 502);
    cp.spawn = fakeSpawn;
    assert.equal(slots.active, 0);
    assert.equal((await get("a.mkv")).status, 200);
    await proxy.stop();
    assert.ok(slots.acquire({ firm: true }), "stopping sharing frees everything");
  });
});

describe("browser conversions", () => {
  const plan = {
    container: "MKV", durationSec: 600, bitrateKbps: 60_000, audio: [], subtitles: [], classification: { playable: true, delivery: "hls" },
    video: { codec: "hevc", pixelFormat: "yuv420p10le", is10Bit: true, width: 3840, height: 2160, colorTransfer: "smpte2084", hdr: "HDR10", frameRate: 24 },
  };

  test("CPU only picks software encoding and decoding, and a playing client keeps what it started with", async () => {
    settings.savePerformanceSettings({ conversionMode: "auto" });
    const gpu = load("gpu-encode");
    const check = gpu.canEncodeRawNvenc;
    let nvencChecks = 0;
    gpu.canEncodeRawNvenc = async () => { nvencChecks += 1; return false; };
    const host = new WebShareHls({ openSource: async () => null, detectEncoder: async () => "hevc_videotoolbox", detectToneMap: async () => true });
    try {
      const resolve = (choice) => host.resolveTranscode({}, plan, { quality: "1080p", video: "auto", ...choice });
      const before = host.pinConversion("tv", true);
      settings.savePerformanceSettings({ conversionMode: "cpu" });
      assert.equal(host.pinConversion("tv", false), before, "segments keep the encoder of their playlist");
      assert.equal((await resolve({ cpuOnly: before })).options.encoder, "hevc_videotoolbox");
      assert.equal(host.pinConversion("new", false), true);
      const cpu = await resolve({ cpuOnly: host.pinConversion("tv", true) });
      assert.deepEqual([cpu.options.encoder, cpu.options.hardwareDecode, cpu.options.hwDecode, cpu.options.gpu], ["libx265", undefined, undefined, undefined]);
      assert.equal(cpu.options.is10Bit, true, "HDR stays 10-bit");
      nvencChecks = 0;
      const avc = await resolve({ video: "h264", cpuOnly: true });
      assert.deepEqual([avc.options.encoder, avc.options.toneMap, nvencChecks], ["libx264", "PQ", 0]);
      const live = load("live-transcode");
      assert.equal(await live.detectLiveVideoEncoder("/fake/ffmpeg"), "libx265");
      assert.equal(await live.selectLiveTranscodeEncoder("/fake/ffmpeg", { is10Bit: true }, 20), "libx265", "DLNA with HDR");
    } finally {
      host.close();
      gpu.canEncodeRawNvenc = check;
      settings.savePerformanceSettings({ conversionMode: "auto" });
    }
  });

  test("Processor only converts a requested lower quality even when the call has no CPU pin", async () => {
    settings.savePerformanceSettings({ conversionMode: "cpu" });
    const host = new WebShareHls({
      openSource: async () => null, ffmpegPath: "/fake/ffmpeg",
      detectEncoder: async () => "libx265", detectToneMap: async () => true,
    });
    try {
      const resolve = (choice) => host.resolveTranscode({}, plan, { video: "auto", ...choice });
      for (const quality of ["1080p", "720p", "8mbps"]) {
        const converted = await resolve({ quality });
        assert.equal(converted?.options.encoder, "libx265", `${quality} converts on the processor`);
      }
      const avc = await resolve({ quality: "auto", video: "h264" });
      assert.equal(avc.options.encoder, "libx264", "a browser that cannot play the original still converts");
      settings.savePerformanceSettings({ conversionMode: "auto" });
      assert.equal(await resolve({ quality: "1080p" }), null, "Automatic without conversion hardware shares the original");
    } finally {
      host.close();
      settings.savePerformanceSettings({ conversionMode: "auto" });
    }
  });

  const ffprobe = config.findFfprobe();
  function converter(slots, countedBy, onEncoder) {
    const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");
    const file = path.join(dataDir, "movie.mkv");
    if (!fs.existsSync(file)) {
      const made = cp.spawnSync(ffmpeg, ["-v", "error", "-y", "-stream_loop", "3", "-i", DEV_VIDEO_FIXTURE, "-c", "copy", file]);
      assert.equal(made.status, 0, String(made.stderr));
    }
    return new WebShareHls({
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, conversions: { slots, countedBy },
      openSource: async () => ({ size: fs.statSync(file).size, name: "movie.mkv", local: true, createStream: (start, end) => fs.createReadStream(file, { start, end }) }),
      launch: (command, args) => {
        if (args.includes("libx264")) onEncoder?.();
        return { command, args, env: process.env, cleanup() {} };
      },
    });
  }
  test("browsers are offered lower qualities with conversion hardware or Processor only", {
    skip: (!ffmpeg || !ffprobe || process.platform === "darwin") && "needs FFmpeg outside the macOS sandbox", timeout: 60_000,
  }, async () => {
    try {
      for (const [conversionMode, encoder, qualities] of [["auto", "hevc_nvenc", true], ["auto", "libx265", false], ["cpu", "libx265", true]]) {
        detected = encoder;
        settings.savePerformanceSettings({ conversionMode });
        const host = converter(new ConversionSlots(() => 1), "playback");
        try {
          assert.deepEqual((await host.movieInfo("m")).conversion, { qualities, originalOnly: !qualities }, `${conversionMode}, ${encoder}`);
        } finally { host.close(); }
      }
    } finally {
      detected = "hevc_nvenc";
      settings.savePerformanceSettings({ conversionMode: "auto" });
    }
  });

  test("without an admission each client takes one slot and keeps it through a seek", {
    skip: (!ffmpeg || !ffprobe || process.platform === "darwin") && "needs FFmpeg outside the macOS sandbox", timeout: 60_000,
  }, async () => {
    let limit = 2;
    const slots = new ConversionSlots(() => limit);
    const host = converter(slots, "playback");
    const segment = async (client, index) => {
      const { body } = await host.hls("m", `a0-copy/${index}.m4s`, new URLSearchParams({ video: "h264" }), { client });
      for await (const _chunk of body);
    };
    try {
      await host.movieInfo("m");
      await segment("tv", 0);
      await segment("phone", 0);
      await assert.rejects(segment("tablet", 0), /No free video conversion/);
      limit = 1;
      await segment("tv", 20);
      assert.equal(slots.active, 2, "a seek works above a lowered limit and counts once");
      host.cancelClient("phone");
      host.cancelClient("tv");
      assert.equal(slots.active, 0);
      await segment("tablet", 0);
    } finally {
      host.close();
    }
  });
  test("a parked preload counts, gives way to others and is continued by its viewer at a limit of one", {
    skip: (!ffmpeg || !ffprobe || process.platform === "darwin") && "needs FFmpeg outside the macOS sandbox", timeout: 60_000,
  }, async () => {
    const slots = new ConversionSlots(() => 1);
    let encoders = 0;
    const host = converter(slots, "admission", () => { encoders += 1; });
    const query = new URLSearchParams({ video: "h264", start: "0" });
    const get = async (sub, client, owner) => {
      const { body } = await host.hls("m", sub, query, { client, owner });
      if (Buffer.isBuffer(body)) return body.toString();
      for await (const _chunk of body);
      return "";
    };
    try {
      const master = await get("master.m3u8", "a", "viewer");
      const variant = /^(\S+)\/index\.m3u8/m.exec(master)[1];
      await get(`${variant}/0.m4s`, "a", "viewer");
      const park = () => host.handOffClient("a", "viewer");
      park();
      assert.equal(slots.acquire({ firm: false }), null, "the parked encoder holds the slot");
      const before = encoders;
      // Play under the viewer's next token: admission takes the slot over, then the pipeline goes on.
      const play = slots.acquire({ firm: true, takesOver: "viewer" });
      await get("master.m3u8", "b", "viewer");
      await get(`${variant}/0.m4s`, "b", "viewer");
      assert.equal(encoders, before, "no second encoder");
      assert.equal([...host.sessions].length, 1);
      host.handOffClient("b", "viewer");
      assert.equal([...host.sessions].length, 0, "no slot for parking while the playback still holds it");
      play.release();
      await get("master.m3u8", "a", "viewer");
      await get(`${variant}/0.m4s`, "a", "viewer");
      park();
      assert.equal([...host.sessions].length, 1);
      assert.ok(slots.acquire({ firm: true }), "another viewer's Play takes it");
      assert.equal([...host.sessions].length, 0, "and its encoder stops");
    } finally {
      host.close();
    }
  });
});
