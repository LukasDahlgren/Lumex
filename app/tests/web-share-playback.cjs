// Public Web Share playback admission, bandwidth limits and cleanup. Headless: a temp-file fixture
// and a test-local loopback HTTP server; no app, gateway or window starts.
// Runs against compiled output: LUMEX_TEST_DIST (dir containing main/) or LUMEX_DIST_MAIN or ../dist.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable, Writable } = require("node:stream");
const { test, describe, after } = require("node:test");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const {
  WebSharePlaybackAdmission,
  PlaybackAdmissionError,
} = require(path.join(distMain, "web-share-playback-admission.js"));
const {
  AggregateRateLimiter,
  createPlaybackLimiters,
  mbpsToBytesPerSecond,
  throttlePlayback,
} = require(path.join(distMain, "web-share-playback-bandwidth.js"));
const { deliverPlaybackRange, PlaybackWorkLimiter } = require(path.join(distMain, "web-share-playback-stream.js"));
const { parseByteRange } = require(path.join(distMain, "web-share-http.js"));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-playback-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

// ---------- helpers ----------

function fakeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
    get pending() {
      return timers.size;
    },
  };
}

const HOUR = 3_600_000;
function session(id, clock, extra = {}) {
  return { sessionId: id, profileId: "shared", role: "viewer", expiresAtMs: clock.now() + HOUR, ...extra };
}

// Two slots keep the busy cases short; the shipped default has its own test.
function admission(clock, opts = {}) {
  return new WebSharePlaybackAdmission({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, config: { maxStreams: 2 }, ...opts });
}

/** Lazily generated source that records how many bytes were actually read from it. */
function countingSource(total, chunk = 16 * 1024) {
  let produced = 0;
  const stream = new Readable({
    highWaterMark: chunk,
    read() {
      if (produced >= total) return void this.push(null);
      const n = Math.min(chunk, total - produced);
      produced += n;
      this.push(Buffer.alloc(n, produced & 0xff));
    },
  });
  return { stream, read: () => produced };
}

function sink() {
  let bytes = 0;
  const stream = new Writable({
    write(chunk, _enc, cb) {
      bytes += chunk.length;
      cb();
    },
  });
  return { stream, bytes: () => bytes };
}

const tick = () => new Promise((r) => setImmediate(r));

// ---------- admission ----------

describe("playback admission", () => {
  test("by default four playbacks fit, one of them transcoding; a fifth is busy", () => {
    const clock = fakeClock();
    const a = admission(clock, { config: undefined });
    const acquire = (id, transcode) => a.tryAcquire(session(id, clock), "m", transcode);
    assert.equal(acquire("s1", true).ok, true);
    assert.equal(acquire("s2", true).error, "busy", "only one transcode");
    for (const id of ["s2", "s3", "s4"]) assert.equal(acquire(id, false).ok, true);
    assert.equal(acquire("s5", false).error, "busy");
    a.close();
  });

  test("two playbacks on the shared profile succeed; a third is busy and does not interrupt them", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s1 = session("s1", clock);
    const s2 = session("s2", clock);
    const s3 = session("s3", clock);
    const p1 = await a.acquire(s1, "m1", false);
    const p2 = await a.acquire(s2, "m1", false);
    assert.ok(p1.ok && p2.ok);
    assert.notEqual(p1.playbackId, p2.playbackId);
    const third = await a.acquire(s3, "m2", false);
    assert.equal(third.ok, false);
    assert.equal(third.error, "busy");
    assert.ok(Number.isInteger(third.retryAfterSec) && third.retryAfterSec >= 1);
    // Browsing (no acquire) needs no slot; existing streams keep working.
    assert.equal(a.renew(s1, p1.playbackId).ok, true);
    assert.equal(a.renew(s1, p1.playbackId).signal.aborted, false);
    assert.equal(a.renew(s2, p2.playbackId).signal.aborted, false);
    assert.equal(a.stats().streams, 2);
    assert.equal(a.stats().rejectedBusy, 1);
  });

  test("concurrent acquires reserve atomically", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const results = await Promise.all(["a", "b", "c", "d"].map((id) => a.acquire(session(id, clock), "m", false)));
    assert.equal(results.filter((r) => r.ok).length, 2);
    assert.equal(results.filter((r) => !r.ok && r.error === "busy").length, 2);
  });

  test("at most one transcode, without blocking a free original stream slot", () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s1 = session("s1", clock);
    const s2 = session("s2", clock);
    const t1 = a.tryAcquire(s1, "m1", true);
    assert.equal(t1.ok, true);
    const t2 = a.tryAcquire(s2, "m2", true);
    assert.deepEqual([t2.ok, t2.error], [false, "busy"]);
    assert.equal(a.stats().streams, 1, "a refused transcode reserves nothing");
    const o2 = a.tryAcquire(s2, "m2", false);
    assert.equal(o2.ok, true);
    assert.deepEqual(a.stats(), { ...a.stats(), streams: 2, transcodes: 1 });

    // Quality change: upgrading the original is refused while the transcode slot is held, and the
    // original keeps its stream slot. Downgrading the transcode frees the slot for the other.
    const up = a.setTranscode(s2, o2.playbackId, true);
    assert.deepEqual([up.ok, up.error], [false, "busy"]);
    assert.equal(a.renew(s2, o2.playbackId).transcode, false);
    assert.equal(a.setTranscode(s1, t1.playbackId, false).ok, true);
    assert.equal(a.setTranscode(s2, o2.playbackId, true).ok, true);
    assert.equal(a.stats().transcodes, 1);
    assert.equal(a.stats().streams, 2);
  });

  test("release is idempotent, owner-scoped and never underflows the caps", () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s1 = session("s1", clock);
    const s2 = session("s2", clock);
    const p1 = a.tryAcquire(s1, "m", true);
    a.release("s2", p1.playbackId);
    a.release("s1", "unknown");
    assert.equal(a.stats().streams, 1, "another session cannot release this playback");
    assert.equal(a.renew(s2, p1.playbackId).error, "not_found", "nor renew or use it");
    assert.equal(a.openRange(s2, p1.playbackId).error, "not_found");
    a.release("s1", p1.playbackId);
    a.release("s1", p1.playbackId);
    assert.deepEqual([a.stats().streams, a.stats().transcodes], [0, 0]);
    const again = ["x", "y", "z"].map((id) => a.tryAcquire(session(id, clock), "m", false));
    assert.equal(again.filter((r) => r.ok).length, 2);
    assert.equal(a.tryAcquire(s2, "m", true).ok, false);
  });

  test("an open response holds the lease; the countdown starts when the last one closes", () => {
    const clock = fakeClock();
    const a = admission(clock);
    const ended = [];
    a.onPlaybackEnd((e) => ended.push(e));
    const s1 = session("s1", clock);
    const s2 = session("s2", clock);
    const idle = a.tryAcquire(s1, "m1", false);
    const paused = a.tryAcquire(s2, "m2", true);
    const idleSignal = a.renew(s1, idle.playbackId).signal;
    const range = a.openRange(s2, paused.playbackId, "m2").range;
    // Five minutes with the connection open and no bytes moving (paused or buffered ahead).
    clock.advance(5 * 60_000);
    assert.equal(idleSignal.aborted, true, "a playback with no request and no open response lost its lease");
    assert.deepEqual(ended.map((e) => [e.playbackId, e.reason]), [[idle.playbackId, "lease"]]);
    assert.equal(a.renew(s1, idle.playbackId).error, "not_found");
    assert.equal(range.signal.aborted, false, "an open response is not gateway loss");
    assert.equal(a.stats().streams, 1);

    // Gateway loss closes the loopback connection: the slot frees one lease after the close.
    range.close();
    clock.advance(29_999);
    assert.equal(a.stats().streams, 1);
    clock.advance(1);
    assert.deepEqual([a.stats().streams, a.stats().transcodes, a.stats().openRanges], [0, 0, 0]);
    assert.equal(ended.at(-1).reason, "lease");
    assert.equal(ended.at(-1).transcode, true);
    assert.equal(clock.pending, 0, "no timers left behind");
  });

  test("explicit renewals (requests or a heartbeat) extend the lease", () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s1 = session("s1", clock);
    const p = a.tryAcquire(s1, "m", false);
    for (let i = 0; i < 5; i++) {
      clock.advance(25_000);
      assert.equal(a.renew(s1, p.playbackId, "m").ok, true);
    }
    assert.equal(a.renew(s1, p.playbackId, "other").error, "not_found", "playback is bound to its title");
    clock.advance(30_001);
    assert.equal(a.renew(s1, p.playbackId).error, "not_found");
  });

  test("revocation ends every playback of the session and blocks re-acquire", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const ended = [];
    a.onPlaybackEnd((e) => ended.push(e.reason));
    a.onPlaybackEnd(() => { throw new Error("a broken hook must not leak a slot"); });
    const s1 = session("s1", clock);
    const s2 = session("s2", clock);
    const p1 = a.tryAcquire(s1, "m1", true);
    const p2 = a.tryAcquire(s1, "m2", false);
    const range = a.openRange(s1, p1.playbackId).range;
    const signal = a.renew(s1, p2.playbackId).signal;
    a.revokeSession("s1");
    a.revokeSession("s1");
    assert.equal(range.signal.aborted, true);
    assert.equal(signal.aborted, true);
    assert.deepEqual(ended, ["revoked", "revoked"]);
    assert.deepEqual([a.stats().streams, a.stats().transcodes, a.stats().openRanges, a.stats().sessions], [0, 0, 0, 0]);
    // A request that was already in flight cannot take a slot back.
    await assert.rejects(a.acquire(s1, "m1", false), (err) => err instanceof PlaybackAdmissionError && err.code === "forbidden");
    assert.equal(a.tryAcquire({ ...s1, expiresAtMs: clock.now() + 2 * HOUR }, "m1", false).error, "forbidden");
    assert.equal(a.tryAcquire(s2, "m1", true).ok, true, "other sessions are unaffected");
  });

  test("session expiry cuts open playbacks; a refreshed expiry moves the deadline", () => {
    const clock = fakeClock();
    const a = admission(clock);
    const ended = [];
    a.onPlaybackEnd((e) => ended.push(e.reason));
    const s1 = session("s1", clock, { expiresAtMs: clock.now() + 60_000 });
    const p = a.tryAcquire(s1, "m", false);
    const range = a.openRange(s1, p.playbackId).range;
    clock.advance(20_000);
    range.addDeliveredBytes(1);
    // The gateway slides idle expiry on activity and passes the new value with each request.
    const refreshed = { ...s1, expiresAtMs: clock.now() + 60_000 };
    assert.equal(a.renew(refreshed, p.playbackId).ok, true);
    for (let i = 0; i < 3; i++) {
      clock.advance(15_000);
      range.addDeliveredBytes(1);
    }
    assert.equal(range.signal.aborted, false, "old deadline no longer applies");
    clock.advance(15_000);
    assert.equal(range.signal.aborted, true);
    assert.deepEqual(ended, ["expired"]);
    assert.equal(a.stats().streams, 0);
    // Expiry is not revocation: a re-authenticated context for the same session may play again.
    assert.equal(a.tryAcquire({ ...s1, expiresAtMs: clock.now() + HOUR }, "m", false).ok, true);
  });

  test("rejects expired, non-viewer and malformed requests, and everything after close", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    assert.equal(a.tryAcquire(session("s", clock, { expiresAtMs: clock.now() }), "m", false).error, "unauthenticated");
    assert.equal(a.tryAcquire(session("s", clock, { role: "admin" }), "m", false).error, "forbidden");
    assert.equal(a.tryAcquire(session("", clock), "m", false).error, "unauthenticated");
    assert.equal(a.tryAcquire(session("s", clock), "", false).error, "bad_request");
    assert.equal(a.tryAcquire(session("s", clock), "m", "yes").error, "bad_request");
    assert.equal(a.stats().streams, 0);
    const s = session("s", clock);
    const p = a.tryAcquire(s, "m", true);
    a.close();
    assert.equal(a.renew(s, p.playbackId).ok, false);
    assert.deepEqual([a.stats().streams, a.stats().transcodes], [0, 0]);
    await assert.rejects(a.acquire(s, "m", false), PlaybackAdmissionError);
    assert.equal(clock.pending, 0);
  });

  test("ranges reuse the playback slot; seeks evict the oldest range; total ranges are capped", () => {
    const clock = fakeClock();
    const a = admission(clock, { maxRangesPerPlayback: 2, maxRangesTotal: 3 });
    const s1 = session("s1", clock);
    const s2 = session("s2", clock);
    const p1 = a.tryAcquire(s1, "m1", false);
    const p2 = a.tryAcquire(s2, "m2", false);
    const r1 = a.openRange(s1, p1.playbackId, "m1").range;
    const r2 = a.openRange(s1, p1.playbackId, "m1").range;
    const r3 = a.openRange(s1, p1.playbackId, "m1").range;
    assert.equal(r1.signal.aborted, true, "the oldest range of a seeking playback is superseded");
    assert.equal(r2.signal.aborted || r3.signal.aborted, false);
    assert.equal(a.stats().streams, 2);
    const q1 = a.openRange(s2, p2.playbackId).range;
    const over = a.openRange(s2, p2.playbackId);
    assert.deepEqual([over.ok, over.error], [false, "busy"]);
    assert.equal(a.openRange(s1, p1.playbackId, "m2").error, "not_found");
    for (const r of [r1, r2, r3, q1]) {
      r.close();
      r.close();
    }
    assert.equal(a.stats().openRanges, 0);
    r2.addSourceBytes(10);
    r2.addDeliveredBytes(10);
    assert.equal(a.meters("s1", p1.playbackId).requests, 3);
    assert.equal(a.meters("s2", p1.playbackId), null);
  });
});

// ---------- bandwidth ----------

describe("aggregate bandwidth", () => {
  test("Mbps conversion matches the 500 Mbps default", () => {
    assert.equal(mbpsToBytesPerSecond(500), 62_500_000);
    assert.equal(createPlaybackLimiters().egress.bytesPerSecond, 62_500_000);
    assert.equal(createPlaybackLimiters().source, undefined);
    assert.equal(createPlaybackLimiters({ sourceMbps: 80 }).source.bytesPerSecond, 10_000_000);
  });

  test("two concurrent streams share one cap and finish together", async () => {
    const rate = 2 * 1024 * 1024;
    const limiters = { egress: new AggregateRateLimiter({ bytesPerSecond: rate, burstBytes: 64 * 1024 }) };
    const size = 1024 * 1024;
    const started = performance.now();
    const finished = [];
    await Promise.all([0, 1].map(async (i) => {
      const out = sink();
      const src = countingSource(size);
      await require("node:stream/promises").pipeline(throttlePlayback(src.stream, { limiters }), out.stream);
      assert.equal(out.bytes(), size);
      finished[i] = performance.now() - started;
    }));
    const elapsed = performance.now() - started;
    const floor = ((2 * size - 64 * 1024) / rate) * 1000;
    assert.ok(elapsed >= floor * 0.9, `2 MiB at 2 MiB/s took ${elapsed.toFixed(0)} ms (floor ${floor.toFixed(0)} ms)`);
    assert.ok(Math.abs(finished[0] - finished[1]) < 250, `streams interleave fairly: ${finished.map((n) => n.toFixed(0))}`);
  });

  test("default delivery uses 256 KiB pieces while retaining small reservations on slow links", async () => {
    for (const [rate, size] of [[40 * 1024 * 1024, 256 * 1024], [256 * 1024, 64 * 1024]]) {
      const egress = new AggregateRateLimiter({ bytesPerSecond: rate, sleep: async () => {} });
      const pieces = [];
      const out = new Writable({ write(c, _e, cb) { pieces.push(c.length); cb(); } });
      const src = Readable.from([Buffer.alloc(2 * size + 7)]);
      await require("node:stream/promises").pipeline(throttlePlayback(src, { limiters: { egress } }), out);
      assert.deepEqual(pieces, [size, size, 7]);
      assert.equal(egress.reservedBytes, 2 * size + 7);
    }
  });

  test("oversized source chunks are split and do not hang", async () => {
    const limiters = { egress: new AggregateRateLimiter({ bytesPerSecond: 64 * 1024 * 1024, burstBytes: 1024 }) };
    const big = crypto.randomBytes(3 * 1024 * 1024 + 7);
    const pieces = [];
    const out = new Writable({ write(c, _e, cb) { pieces.push(c); cb(); } });
    await require("node:stream/promises").pipeline(throttlePlayback(Readable.from([big]), { limiters, chunkBytes: 64 * 1024 }), out);
    assert.ok(pieces.every((p) => p.length <= 64 * 1024));
    assert.ok(Buffer.concat(pieces).equals(big));
  });

  test("an aborted wait rejects promptly and returns its reservation", async () => {
    const limiter = new AggregateRateLimiter({ bytesPerSecond: 1024, burstBytes: 0 });
    const ctl = new AbortController();
    const t0 = performance.now();
    const pending = limiter.take(1024 * 1024, ctl.signal);
    setTimeout(() => ctl.abort(), 20);
    await assert.rejects(pending, { name: "AbortError" });
    assert.ok(performance.now() - t0 < 500);
    assert.equal(limiter.reservedBytes, 0);
    // The refunded time lets the next small read through without the 17-minute wait.
    const t1 = performance.now();
    await limiter.take(10);
    assert.ok(performance.now() - t1 < 200);
  });

  test("source-only throttling (HLS input) works without an egress limiter", async () => {
    const limiters = { source: new AggregateRateLimiter({ bytesPerSecond: 64 * 1024 * 1024 }) };
    const out = sink();
    await require("node:stream/promises").pipeline(throttlePlayback(countingSource(300 * 1024).stream, { limiters }), out.stream);
    assert.equal(out.bytes(), 300 * 1024);
    assert.equal(limiters.source.reservedBytes, 300 * 1024);
  });

  test("a separate source budget throttles reads before delivery", async () => {
    const limiters = {
      egress: new AggregateRateLimiter({ bytesPerSecond: 64 * 1024 * 1024 }),
      source: new AggregateRateLimiter({ bytesPerSecond: 1024 * 1024, burstBytes: 16 * 1024 }),
    };
    const t0 = performance.now();
    const out = sink();
    await require("node:stream/promises").pipeline(throttlePlayback(countingSource(512 * 1024).stream, { limiters }), out.stream);
    assert.equal(out.bytes(), 512 * 1024);
    assert.ok(performance.now() - t0 >= 400, "512 KiB at 1 MiB/s source budget");
  });
});

// ---------- delivery, cleanup and HTTP ranges ----------

describe("delivery and cleanup", () => {
  test("a paused client keeps source reads bounded, and release frees everything", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s = session("s", clock);
    const p = a.tryAcquire(s, "m", false);
    const range = a.openRange(s, p.playbackId).range;
    const src = countingSource(256 * 1024 * 1024);
    let destroyed = false;
    src.stream.on("close", () => { destroyed = true; });
    const stuck = new Writable({ highWaterMark: 16 * 1024, write() { /* never drains */ } });
    const limiters = { egress: new AggregateRateLimiter({ bytesPerSecond: 1e12 }) };
    const done = deliverPlaybackRange({ range, open: () => src.stream, destination: stuck, limiters });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(src.read() < 1024 * 1024, `read ${src.read()} bytes for a client that accepted none`);
    a.release("s", p.playbackId);
    assert.equal(await done, "aborted");
    await tick();
    assert.equal(destroyed, true);
    assert.equal(stuck.destroyed, true);
    assert.deepEqual([a.stats().streams, a.stats().openRanges], [0, 0]);
  });

  test("a client disconnect before the source opens still closes the range", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s = session("s", clock);
    const p = a.tryAcquire(s, "m", false);
    const range = a.openRange(s, p.playbackId).range;
    const dest = sink().stream;
    let opened = null;
    const done = deliverPlaybackRange({
      range,
      destination: dest,
      limiters: createPlaybackLimiters(),
      open: () => new Promise((resolve) => setTimeout(() => resolve((opened = countingSource(1024)).stream), 30)),
    });
    dest.destroy();
    assert.equal(await done, "aborted");
    assert.equal(opened.stream.destroyed, true);
    assert.equal(a.stats().openRanges, 0);
    assert.equal(a.stats().streams, 1, "a dropped range does not end the playback");
  });

  test("a source that fails to open leaves the response for the caller", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s = session("s", clock);
    const p = a.tryAcquire(s, "m", false);
    const range = a.openRange(s, p.playbackId).range;
    const dest = sink().stream;
    const outcome = await deliverPlaybackRange({ range, destination: dest, limiters: createPlaybackLimiters(), open: async () => { throw new Error("gone"); } });
    assert.equal(outcome, "failed");
    assert.equal(dest.destroyed, false);
    assert.equal(a.stats().openRanges, 0);
  });

  test("onDone reports delivered bytes and timing once", async () => {
    const clock = fakeClock();
    const a = admission(clock);
    const s = session("s", clock);
    const p = a.tryAcquire(s, "m", false);
    const range = a.openRange(s, p.playbackId).range;
    const out = sink();
    const reports = [];
    const body = Buffer.alloc(200 * 1024, 7);
    const outcome = await deliverPlaybackRange({
      range, destination: out.stream, limiters: createPlaybackLimiters(),
      open: () => Readable.from([body]),
      onDone: (stats) => reports.push(stats),
    });
    assert.equal(outcome, "complete");
    assert.equal(reports.length, 1);
    assert.equal(reports[0].outcome, "complete");
    assert.equal(reports[0].bytes, body.length);
    assert.ok(reports[0].sendMs >= 0 && reports[0].openMs >= 0 && reports[0].limiterMs >= 0);
  });

  describe("loopback HTTP fixture", () => {
    const fixture = path.join(tmpRoot, "fixture.mkv");
    const bytes = crypto.randomBytes(3 * 1024 * 1024 + 123);
    fs.writeFileSync(fixture, bytes);
    const clock = fakeClock(Date.now());
    let a;
    let limiters;
    const opened = new Set();
    const sessions = new Map();
    let server;
    let base;

    // Stand-in for Phase 3 wiring: gateway context from a test header, playbackId in the path.
    async function handler(req, res) {
      const sess = sessions.get(req.headers["x-test-session"]);
      const [, playbackId, movieId] = req.url.split("/");
      const range = parseByteRange(req.headers.range, bytes.length);
      if (range.type === "unsatisfiable") {
        res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` });
        return void res.end();
      }
      const start = range.type === "partial" ? range.start : 0;
      const end = range.type === "partial" ? range.end : bytes.length - 1;
      if (req.method === "HEAD") {
        if (!a.renew(sess, playbackId, movieId).ok) return void res.writeHead(404).end();
        res.writeHead(range.type === "partial" ? 206 : 200, { "Content-Length": end - start + 1, "Accept-Ranges": "bytes" });
        return void res.end();
      }
      const admitted = a.openRange(sess, playbackId, movieId);
      if (!admitted.ok) {
        res.writeHead(admitted.error === "busy" ? 503 : 404, admitted.error === "busy" ? { "Retry-After": String(admitted.retryAfterSec) } : {});
        return void res.end();
      }
      res.writeHead(range.type === "partial" ? 206 : 200, {
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
        ...(range.type === "partial" ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}),
      });
      await deliverPlaybackRange({
        range: admitted.range,
        destination: res,
        limiters,
        open: () => {
          const s = fs.createReadStream(fixture, { start, end, highWaterMark: 64 * 1024 });
          opened.add(s);
          return s;
        },
      });
    }

    function get(sessionId, urlPath, headers = {}, method = "GET") {
      return new Promise((resolve, reject) => {
        const req = http.request(`${base}${urlPath}`, { method, headers: { "x-test-session": sessionId, ...headers } }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          const settle = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: res.complete });
          res.on("end", settle);
          res.on("close", settle);
          res.on("error", settle);
        });
        req.on("error", reject);
        req.end();
      });
    }

    test("setup", async () => {
      a = admission(clock);
      limiters = createPlaybackLimiters();
      server = http.createServer((req, res) => { handler(req, res).catch(() => res.destroy()); });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => server?.close());

    test("two fixture streams with concurrent ranges and HEAD use exactly two slots", async () => {
      sessions.set("s1", session("s1", clock));
      sessions.set("s2", session("s2", clock));
      const p1 = a.tryAcquire(sessions.get("s1"), "movie-a", false).playbackId;
      const p2 = a.tryAcquire(sessions.get("s2"), "movie-a", true).playbackId;
      assert.ok(p1 && p2);
      const requests = [
        get("s1", `/${p1}/movie-a`, { Range: "bytes=0-99999" }),
        get("s1", `/${p1}/movie-a`, { Range: "bytes=2000000-" }),
        get("s2", `/${p2}/movie-a`, { Range: "bytes=-5000" }),
        get("s2", `/${p2}/movie-a`),
      ];
      const head = await get("s1", `/${p1}/movie-a`, { Range: "bytes=10-19" }, "HEAD");
      assert.equal(head.status, 206);
      assert.equal(head.headers["content-length"], "10");
      const [r1, r2, r3, r4] = await Promise.all(requests);
      assert.equal(r1.status, 206);
      assert.ok(r1.body.equals(bytes.subarray(0, 100000)));
      assert.equal(r2.headers["content-range"], `bytes 2000000-${bytes.length - 1}/${bytes.length}`);
      assert.ok(r2.body.equals(bytes.subarray(2000000)));
      assert.ok(r3.body.equals(bytes.subarray(bytes.length - 5000)));
      assert.equal(r4.status, 200);
      assert.ok(r4.body.equals(bytes));
      assert.equal((await get("s1", `/${p1}/movie-a`, { Range: `bytes=${bytes.length}-` })).status, 416);
      assert.equal((await get("s2", `/${p1}/movie-a`, { Range: "bytes=0-1" })).status, 404, "playbackId is session-bound");

      // A third browser is refused without disturbing the two playbacks.
      sessions.set("s3", session("s3", clock));
      assert.equal(a.tryAcquire(sessions.get("s3"), "movie-b", false).error, "busy");
      const stats = a.stats();
      assert.deepEqual([stats.streams, stats.transcodes, stats.openRanges], [2, 1, 0]);
      assert.equal(stats.totals.deliveredBytes, 100000 + (bytes.length - 2000000) + 5000 + bytes.length);
      assert.equal(stats.totals.sourceBytes, stats.totals.deliveredBytes);
      assert.ok([...opened].every((s) => s.destroyed || s.closed), "every file handle closed");
      a.release("s1", p1);
      a.release("s2", p2);
    });

    test("revocation cuts an open response and closes its file", async () => {
      limiters = { egress: new AggregateRateLimiter({ bytesPerSecond: 256 * 1024, burstBytes: 64 * 1024 }) };
      opened.clear();
      sessions.set("s4", session("s4", clock));
      const p = a.tryAcquire(sessions.get("s4"), "movie-a", false).playbackId;
      const pending = get("s4", `/${p}/movie-a`).then(
        (r) => ({ ok: true, length: r.body.length }),
        (err) => ({ ok: false, err }),
      );
      while (a.stats().openRanges === 0) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 50));
      a.revokeSession("s4");
      const result = await pending;
      assert.ok(!result.ok || result.length < bytes.length, "the response did not complete after revocation");
      await new Promise((r) => setTimeout(r, 20));
      assert.ok([...opened].every((s) => s.destroyed), "file stream destroyed");
      assert.deepEqual([a.stats().streams, a.stats().openRanges], [0, 0]);
      assert.equal(a.tryAcquire(sessions.get("s4"), "movie-a", false).error, "forbidden");
      limiters = createPlaybackLimiters();
    });

    test("repeated seeking keeps at most the per-playback range cap open", async () => {
      limiters = { egress: new AggregateRateLimiter({ bytesPerSecond: 128 * 1024, burstBytes: 64 * 1024 }) };
      sessions.set("s5", session("s5", clock));
      const p = a.tryAcquire(sessions.get("s5"), "movie-a", false).playbackId;
      const results = [];
      for (let i = 0; i < 8; i++) {
        results.push(get("s5", `/${p}/movie-a`, { Range: `bytes=${i * 300000}-` }).catch(() => null));
        while (a.stats().openRanges < Math.min(i + 1, 3)) await new Promise((r) => setTimeout(r, 2));
        assert.ok(a.stats().openRanges <= 3);
      }
      a.release("s5", p);
      await Promise.all(results);
      assert.deepEqual([a.stats().streams, a.stats().openRanges], [0, 0]);
      limiters = createPlaybackLimiters();
    });
  });
});

describe("work limiter", () => {
  test("rejects early per session and globally, and releases once", async () => {
    const limiter = new PlaybackWorkLimiter({ perKey: 1, total: 2 });
    const a1 = limiter.tryEnter("a");
    assert.ok(a1);
    assert.equal(limiter.tryEnter("a"), null);
    const b1 = limiter.tryEnter("b");
    assert.ok(b1);
    assert.equal(limiter.tryEnter("c"), null);
    a1();
    a1();
    assert.equal(limiter.size, 1);
    assert.deepEqual(await limiter.run("c", async () => 7), { value: 7 });
    assert.equal(await limiter.run("b", async () => assert.fail("must not run")), null);
    b1();
    assert.equal(limiter.size, 0);
  });
});

describe("HLS cleanup hook", () => {
  test("cancelClient drops only that client's sessions and live work", () => {
    const { WebShareHls } = require(path.join(distMain, "web-share-hls.js"));
    const hls = new WebShareHls({ openSource: async () => null, ffmpegPath: null, ffprobePath: null, detectEncoder: async () => "libx264" });
    const dropped = [];
    const fakeSession = (client) => ({ client, movieId: "m", isPrewarm: false, destroy: () => dropped.push(client) });
    hls.sessions.add(fakeSession("p1"));
    hls.sessions.add(fakeSession("p2"));
    const live1 = new AbortController();
    const live2 = new AbortController();
    hls.activeClientLive.set("p1", live1);
    hls.activeClientLive.set("p2", live2);
    hls.cancelClient("p1");
    hls.cancelClient("");
    assert.deepEqual(dropped, ["p1"]);
    assert.equal(live1.signal.aborted, true);
    assert.equal(live2.signal.aborted, false);
    assert.equal(hls.sessions.size, 1);
    hls.close();
  });

  test("handOffClient parks a preload-sized session for its owner and drops longer ones", () => {
    const { WebShareHls, HANDOFF_IDLE_MS } = require(path.join(distMain, "web-share-hls.js"));
    const { HANDOFF_MAX_SEGMENTS } = require(path.join(distMain, "web-share-hls-session.js"));
    const hls = new WebShareHls({ openSource: async () => null, ffmpegPath: null, ffprobePath: null, detectEncoder: async () => "libx264" });
    const events = [];
    const fakeSession = (client, requestedSegments, isPrewarm = false) => ({
      client, movieId: "m", isPrewarm, requestedSegments,
      destroy: () => events.push(`drop:${client}`),
      handOff: (owner, ms) => events.push(`handoff:${client}:${owner}:${ms}`),
    });
    hls.sessions.add(fakeSession("preload", 4));
    hls.sessions.add(fakeSession("watched", HANDOFF_MAX_SEGMENTS + 1));
    hls.sessions.add(fakeSession("prewarm", 1, true));
    hls.sessions.add(fakeSession("other", 4));
    for (const c of ["preload", "watched", "prewarm"]) hls.handOffClient(c, "viewer-1");
    assert.deepEqual(events, [`handoff:preload:viewer-1:${HANDOFF_IDLE_MS}`, "drop:watched", "drop:prewarm"]);
    // Without an owner it is a plain cancel.
    hls.handOffClient("other", "");
    assert.deepEqual(events.slice(3), ["drop:other"]);
    hls.close();
  });
});

test("Drive metering: HLS output is not counted as source bytes; HLS inputs add to the totals", async () => {
  const clock = fakeClock();
  const a = admission(clock);
  const s = session("meter", clock);
  const playbackId = a.tryAcquire(s, "movie-a", true).playbackId;
  const sink = () => new Writable({ write(_c, _e, cb) { cb(); } });

  const hls = a.openRange(s, playbackId, "movie-a");
  assert.equal(await deliverPlaybackRange({ range: hls.range, destination: sink(), limiters: {}, meterSource: false,
    open: () => Readable.from([Buffer.alloc(1000)]) }), "complete");
  hls.range.close();
  let { totals } = a.stats();
  assert.deepEqual([totals.sourceBytes, totals.deliveredBytes], [0, 1000], "transcoded output is not Drive input");

  a.addSourceBytes(6000); // what FFmpeg actually read from Drive
  const direct = a.openRange(s, playbackId, "movie-a");
  await deliverPlaybackRange({ range: direct.range, destination: sink(), limiters: {},
    open: () => Readable.from([Buffer.alloc(500)]) });
  direct.range.close();
  ({ totals } = a.stats());
  assert.deepEqual([totals.sourceBytes, totals.deliveredBytes], [6500, 1500]);
  a.release("meter", playbackId);
});
