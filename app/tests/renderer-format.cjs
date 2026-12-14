const assert = require("node:assert/strict");
const { test } = require("node:test");
const format = require("../src/renderer/app/format.js");

test("parseTitle strips release tags and keeps the year", () => {
  assert.deepEqual(format.parseTitle("The.Matrix.1999.2160p.UHD.BluRay.x265.mkv"), { title: "The Matrix", year: "1999" });
  assert.deepEqual(format.parseTitle("Heat (1995) REMASTERED.mkv"), { title: "Heat", year: "1995" });
  assert.deepEqual(format.parseTitle("Plain.mp4"), { title: "Plain", year: null });
});

test("sizes, speeds and durations format for display", () => {
  assert.equal(format.humanSize(512), "512 B");
  assert.equal(format.humanSize(1536), "1.50 KB");
  assert.equal(format.formatSpeed(0), "");
  assert.equal(format.formatSpeed(2048), "2.00 KB/s");
  assert.equal(format.formatTimeShort(3725), "1h 2m");
  assert.equal(format.formatDuration(5400), "1h 30m");
  assert.equal(format.formatResumeClock(65), "1:05");
});

test("resume points skip the start and the credits", () => {
  assert.equal(format.resumePosition({ positionSec: 3, durationSec: 6000 }), 0);
  assert.equal(format.resumePosition({ positionSec: 5990, durationSec: 6000 }), 0);
  assert.equal(format.resumePosition({ positionSec: 1200, durationSec: 6000 }), 1200);
  assert.equal(format.resumeStart({ positionSec: 1200, durationSec: 6000 }), 1190);
  assert.equal(format.playbackLabel({ progress: { positionSec: 1200, durationSec: 6000 } }), "Resume 20:00");
});

test("escapeHtml and safeImageUrl keep markup safe", () => {
  assert.equal(format.escapeHtml(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  assert.equal(format.safeImageUrl("javascript:alert(1)"), "");
  assert.equal(format.safeImageUrl(" https://img.example/p.jpg "), "https://img.example/p.jpg");
});
