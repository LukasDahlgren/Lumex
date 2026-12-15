// Host Sharing dashboard tracker: byte totals, rate window, stream lifecycle (headless).
const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const { SharingActivityTracker, RATE_WINDOW_MS, CLIENT_TTL_MS, DLNA_STREAM_CONFIRM_MS } = require(path.join(distMain, "sharing-activity.js"));

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t };
  return c;
}

test("counts bytes and averages throughput over the rate window", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  const s = tracker.startStream({ source: "dlna", clientKey: "192.168.1.50", ip: "192.168.1.50", relPath: "Movies/A.mkv", delivery: "direct" });
  // 1 MB per second for 5 seconds.
  for (let i = 0; i < 5; i += 1) {
    s.addBytes(1_000_000);
    c.t += 1000;
  }
  let [client] = tracker.snapshot();
  assert.equal(client.bytesSent, 5_000_000);
  assert.equal(client.activeStreams, 1);
  assert.equal(client.relPath, "Movies/A.mkv");
  assert.equal(client.delivery, "direct");
  assert.ok(client.bitsPerSecond >= 6_000_000 && client.bitsPerSecond <= 8_000_000, String(client.bitsPerSecond));

  // Rate decays to zero once the window passes with no bytes; the total stays.
  c.t += RATE_WINDOW_MS + 1000;
  [client] = tracker.snapshot();
  assert.equal(client.bitsPerSecond, 0);
  assert.equal(client.bytesSent, 5_000_000);

  s.end();
  s.end(); // idempotent
  s.addBytes(123); // ignored after end
  [client] = tracker.snapshot();
  assert.equal(client.activeStreams, 0);
  assert.equal(client.bytesSent, 5_000_000);
  assert.equal(client.relPath, "Movies/A.mkv", "keeps the last streamed item");
});

test("overlapping range requests from one TV are one client; newest stream is shown", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  const a = tracker.startStream({ source: "dlna", clientKey: "10.0.0.9", relPath: "A.mkv", delivery: "direct" });
  c.t += 2000;
  const b = tracker.startStream({ source: "dlna", clientKey: "10.0.0.9", relPath: "B.mkv", delivery: "transcode" });
  c.t += DLNA_STREAM_CONFIRM_MS;
  a.addBytes(10);
  b.addBytes(20);
  const snap = tracker.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].activeStreams, 2);
  assert.equal(snap[0].bytesSent, 30);
  assert.equal(snap[0].relPath, "B.mkv");
  assert.equal(snap[0].delivery, "transcode");
  assert.equal(snap[0].streamingSince, 1_000_000);
});

test("sources are separate, clearSource forgets one, idle clients expire", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  tracker.touch("dlna", "10.0.0.2", { ip: "10.0.0.2", userAgent: "Samsung" });
  tracker.touch("web", "dev1", { ip: "10.0.0.3" });
  assert.equal(tracker.snapshot().length, 2);
  tracker.clearSource("web");
  assert.deepEqual(tracker.snapshot().map((x) => x.source), ["dlna"]);
  c.t += CLIENT_TTL_MS + 1;
  assert.equal(tracker.snapshot().length, 0);

  // A client with an open stream never expires.
  const s = tracker.startStream({ source: "web", clientKey: "dev2", movieId: "m1" });
  c.t += CLIENT_TTL_MS * 2;
  assert.equal(tracker.snapshot().length, 1);
  s.end();
});

test("DLNA browse probes are not shown as streaming or as the current title", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  const ip = "192.168.1.60";

  // Highlighting titles: the TV reads each file's header/index over short range requests.
  for (const relPath of ["Movies/A.mkv", "Movies/B.mkv", "Movies/C.mkv"]) {
    const probe = tracker.startStream({ source: "dlna", clientKey: ip, relPath, delivery: "direct" });
    probe.addBytes(256 * 1024);
    let [client] = tracker.snapshot();
    assert.equal(client.activeStreams, 0, "an open probe is not playback yet");
    assert.equal(client.streamingSince, undefined);
    assert.equal(client.relPath, undefined, "a probe does not name a title");
    c.t += 800;
    probe.end();
    [client] = tracker.snapshot();
    assert.equal(client.activeStreams, 0);
    assert.equal(client.relPath, undefined);
  }
  let [client] = tracker.snapshot();
  assert.equal(client.bytesSent, 3 * 256 * 1024, "probe bytes still count toward the total");
  assert.ok(client.bitsPerSecond > 0, "probe bytes still count toward throughput");

  // Pressing play: a long-lived stream is promoted and named.
  const play = tracker.startStream({ source: "dlna", clientKey: ip, relPath: "Movies/D.mkv", delivery: "transcode" });
  const playStart = c.t;
  c.t += DLNA_STREAM_CONFIRM_MS - 1;
  [client] = tracker.snapshot();
  assert.equal(client.activeStreams, 0);
  c.t += 1;
  [client] = tracker.snapshot();
  assert.equal(client.activeStreams, 1);
  assert.equal(client.streamingSince, playStart);
  assert.equal(client.relPath, "Movies/D.mkv");
  assert.equal(client.delivery, "transcode");

  // A probe of another title while playing does not replace the shown title.
  const probe = tracker.startStream({ source: "dlna", clientKey: ip, relPath: "Movies/E.mkv", delivery: "direct" });
  [client] = tracker.snapshot();
  assert.equal(client.activeStreams, 1);
  assert.equal(client.relPath, "Movies/D.mkv");
  probe.end();

  // After playback stops, the played title stays as the last one.
  c.t += 60_000;
  play.end();
  [client] = tracker.snapshot();
  assert.equal(client.activeStreams, 0);
  assert.equal(client.relPath, "Movies/D.mkv");
});

test("a DLNA stream that lasted long enough is remembered even if never snapshotted while open", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  const s = tracker.startStream({ source: "dlna", clientKey: "10.0.0.7", relPath: "Movies/F.mkv", delivery: "direct" });
  c.t += DLNA_STREAM_CONFIRM_MS + 1000;
  s.end();
  const [client] = tracker.snapshot();
  assert.equal(client.relPath, "Movies/F.mkv");
});

test("Web Sharing streams count immediately", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  tracker.startStream({ source: "web", clientKey: "dev1", movieId: "m1", delivery: "direct" });
  const [client] = tracker.snapshot();
  assert.equal(client.activeStreams, 1);
  assert.equal(client.movieId, "m1");
});

test("hasActiveStreams ignores unconfirmed DLNA probes and tracks confirmed DLNA and Web streams", () => {
  const c = clock();
  const tracker = new SharingActivityTracker(c.now);
  assert.equal(tracker.hasActiveStreams(), false);

  // Unconfirmed DLNA probe does not count until confirmed.
  const dlna = tracker.startStream({ source: "dlna", clientKey: "192.168.1.50", relPath: "Movies/A.mkv", delivery: "direct" });
  assert.equal(tracker.hasActiveStreams(), false);
  c.t += DLNA_STREAM_CONFIRM_MS - 1;
  assert.equal(tracker.hasActiveStreams(), false);
  c.t += 1;
  assert.equal(tracker.hasActiveStreams(), true);
  dlna.end();
  assert.equal(tracker.hasActiveStreams(), false);

  // Web Sharing stream counts immediately and clears when ended.
  const web = tracker.startStream({ source: "web", clientKey: "dev1", movieId: "m1", delivery: "direct" });
  assert.equal(tracker.hasActiveStreams(), true);
  web.end();
  assert.equal(tracker.hasActiveStreams(), false);
});
