/**
 * Headless tests for the Web Sharing MSE append slicer (append-slicer.js) and the QuotaExceeded
 * capacity check (playback-buffer.js). Zero windows, zero network.
 *
 * Background: Chrome splits each append's size across the streams of a muxed SourceBuffer by the
 * ratio currently buffered, so after a quiet, audio-heavy scene a large video segment is refused
 * even though little is buffered. Slicing appends keeps each estimate small.
 */
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { describe, test } = require("node:test");

const webShareRoot = path.resolve(__dirname, "..", "src", "web-share");
const loadWebShare = (rel) => import(pathToFileURL(path.join(webShareRoot, rel)).href);

/** A SourceBuffer stand-in: async updatestart/update/updateend like MSE, with listener order and stopImmediatePropagation. */
class FakeSourceBuffer {
  constructor({ refuse } = {}) {
    this.listeners = new Map();
    this.updating = false;
    this.appended = [];
    this.refuse = refuse || (() => null);
    this.aborts = 0;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    let stopped = false;
    const event = { type: ev.type, stopImmediatePropagation() { stopped = true; } };
    for (const fn of [...(this.listeners.get(ev.type) || [])]) {
      fn(event);
      if (stopped) break;
    }
    return true;
  }
  appendBuffer(data) {
    if (this.updating) throw Object.assign(new Error("InvalidStateError"), { name: "InvalidStateError" });
    const bytes = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
    const err = this.refuse(bytes, this.appended.length);
    if (err) throw err;
    this.updating = true;
    this.appended.push(bytes.byteLength);
    queueMicrotask(() => {
      this.dispatchEvent({ type: "updatestart" });
      this.dispatchEvent({ type: "update" });
      this.updating = false;
      this.dispatchEvent({ type: "updateend" });
    });
  }
  abort() { this.aborts += 1; }
}

function record(sb) {
  const events = [];
  for (const type of ["updatestart", "update", "updateend", "error"]) {
    sb.addEventListener(type, () => events.push(type));
  }
  return events;
}

const settle = async (n = 50) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
const quota = () => Object.assign(new Error("The SourceBuffer is full"), { name: "QuotaExceededError", code: 22 });

describe("Web Sharing: MSE append slicer", () => {
  test("appends at or under the slice size pass through untouched", async () => {
    const { sliceSourceBufferAppends } = await loadWebShare("assets/append-slicer.js");
    const sb = sliceSourceBufferAppends(new FakeSourceBuffer(), { sliceBytes: 1000 });
    const events = record(sb);
    sb.appendBuffer(new Uint8Array(1000));
    await settle();
    assert.deepEqual(sb.appended, [1000]);
    assert.deepEqual(events, ["updatestart", "update", "updateend"]);
  });

  test("a large append goes in as slices but the caller sees one updatestart/updateend", async () => {
    const { sliceSourceBufferAppends } = await loadWebShare("assets/append-slicer.js");
    const sb = sliceSourceBufferAppends(new FakeSourceBuffer(), { sliceBytes: 1000 });
    const events = record(sb);
    const data = new Uint8Array(3500);
    for (let i = 0; i < data.length; i += 1) data[i] = i & 0xff;
    sb.appendBuffer(data.buffer);
    await settle();
    assert.deepEqual(sb.appended, [1000, 1000, 1000, 500]);
    assert.deepEqual(events, ["updatestart", "update", "updateend"]);
    assert.equal(sb.updating, false);
  });

  test("a refused first slice throws to the caller like an unsliced append", async () => {
    const { sliceSourceBufferAppends } = await loadWebShare("assets/append-slicer.js");
    const sb = sliceSourceBufferAppends(new FakeSourceBuffer({ refuse: () => quota() }), { sliceBytes: 1000 });
    const events = record(sb);
    assert.throws(() => sb.appendBuffer(new Uint8Array(5000)), (err) => err.name === "QuotaExceededError");
    await settle();
    assert.deepEqual(events, []);
    // The next append starts clean.
    sb.refuse = () => null;
    sb.appendBuffer(new Uint8Array(500));
    await settle();
    assert.deepEqual(events, ["updatestart", "update", "updateend"]);
  });

  test("a refused later slice ends the append with error then updateend", async () => {
    const { sliceSourceBufferAppends, getAppendSliceStats } = await loadWebShare("assets/append-slicer.js");
    const before = getAppendSliceStats().continuationErrors;
    const fake = new FakeSourceBuffer({ refuse: (_b, n) => (n === 2 ? quota() : null) });
    const sb = sliceSourceBufferAppends(fake, { sliceBytes: 1000 });
    const events = record(sb);
    sb.appendBuffer(new Uint8Array(4000));
    await settle();
    assert.deepEqual(sb.appended, [1000, 1000]);
    // The half-appended segment's parser state is reset so the retry starts clean.
    assert.equal(fake.aborts, 1);
    assert.deepEqual(events, ["updatestart", "error", "updateend"]);
    assert.equal(getAppendSliceStats().continuationErrors, before + 1);
  });

  test("abort drops the remaining slices", async () => {
    const { sliceSourceBufferAppends } = await loadWebShare("assets/append-slicer.js");
    const fake = new FakeSourceBuffer();
    const sb = sliceSourceBufferAppends(fake, { sliceBytes: 1000 });
    const events = record(sb);
    sb.appendBuffer(new Uint8Array(3000));
    sb.abort();
    await settle();
    assert.equal(fake.aborts, 1);
    assert.deepEqual(sb.appended, [1000]);
    assert.deepEqual(events, ["updatestart", "update", "updateend"]);
  });

  test("installAppendSlicer patches addSourceBuffer once, for MediaSource and ManagedMediaSource", async () => {
    const { installAppendSlicer } = await loadWebShare("assets/append-slicer.js");
    let created = 0;
    class MS { addSourceBuffer() { created += 1; return new FakeSourceBuffer(); } }
    class MMS { addSourceBuffer() { created += 1; return new FakeSourceBuffer(); } }
    const win = { MediaSource: MS, ManagedMediaSource: MMS };
    assert.equal(installAppendSlicer(win, { sliceBytes: 1000 }), true);
    assert.equal(installAppendSlicer(win, { sliceBytes: 1000 }), true);
    for (const Ctor of [MS, MMS]) {
      const sb = new Ctor().addSourceBuffer('video/mp4; codecs="hvc1,fLaC"');
      const events = record(sb);
      sb.appendBuffer(new Uint8Array(2500));
      await settle();
      assert.deepEqual(sb.appended, [1000, 1000, 500]);
      assert.deepEqual(events, ["updatestart", "update", "updateend"]);
    }
    assert.equal(created, 2);
    assert.equal(installAppendSlicer({}), false);
  });
});

describe("Web Sharing: QuotaExceeded capacity check", () => {
  test("estimateBufferedBytes sums fragment rates over buffered ranges", async () => {
    const m = await loadWebShare("assets/playback-buffer.js");
    const rates = [
      { start: 52, end: 54, kbps: 2400 }, // 0.6 MB
      { start: 54, end: 56, kbps: 2400 },
      { start: 60, end: 62, kbps: 80_000 }, // not buffered
    ];
    assert.equal(m.estimateBufferedBytes(rates, [[52, 56]]), 1_200_000);
    assert.equal(m.estimateBufferedBytes(rates, [[53, 54]]), 300_000);
    assert.equal(m.estimateBufferedBytes(rates, [[70, 80]]), null);
    assert.equal(m.estimateBufferedBytes([], [[0, 1]]), null);
  });

  test("isCapacityQuotaError ignores refusals with little buffered, counts unknown as full", async () => {
    const m = await loadWebShare("assets/playback-buffer.js");
    // The logged Chrome case: ~2.3 MB buffered, 22.7 MB fragment refused, 90 MB budget.
    assert.equal(m.isCapacityQuotaError({ bufferedBytes: 2_300_000, fragBytes: 22_700_000, budgetBytes: 90_000_000 }), false);
    assert.equal(m.isCapacityQuotaError({ bufferedBytes: 50_000_000, fragBytes: 20_000_000, budgetBytes: 120_000_000 }), true);
    assert.equal(m.isCapacityQuotaError({ bufferedBytes: null, fragBytes: 1, budgetBytes: 120_000_000 }), true);
  });
});
