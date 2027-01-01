// Conversion policy: original sharing on every computer, conversion only on NVIDIA or Apple silicon
// unless the owner chose Processor only.
const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { decideConversion, sharingConversionOffer } = require(path.join(dist, "main", "conversion-policy.js"));

const hd = { width: 1920, height: 1080, hdr: false };
const uhd = { width: 3840, height: 2160, hdr: true };
const dvd = { width: 720, height: 480, hdr: false };

test("without conversion hardware Automatic shares the original and refuses downloads", () => {
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "quality", source: uhd }).path, "copy");
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "tv-limit", source: uhd }).path, "copy");
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "download", source: hd }).path, "refuse");
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "burn-in", source: uhd }).path, "copy");
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "burn-in", source: dvd }).path, "cpu");
  assert.deepEqual(sharingConversionOffer("auto", "none"), { qualities: false, originalOnly: true });
});

test("a browser that cannot play the original may use the CPU only for small SDR sources", () => {
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "h264", source: hd }).path, "cpu");
  assert.equal(decideConversion({ mode: "auto", hardware: "none", need: "h264", source: uhd }).path, "refuse");
});

test("supported hardware converts, and Graphics hardware never uses the CPU", () => {
  assert.equal(decideConversion({ mode: "auto", hardware: "nvidia", need: "quality", source: uhd }).path, "hardware");
  assert.equal(decideConversion({ mode: "auto", hardware: "apple", need: "h264", source: uhd }).path, "cpu");
  assert.equal(decideConversion({ mode: "hardware", hardware: "apple", need: "h264", source: uhd }).path, "refuse");
  assert.equal(decideConversion({ mode: "hardware", hardware: "none", need: "h264", source: hd }).path, "refuse");
  assert.equal(decideConversion({ mode: "hardware", hardware: "nvidia", need: "quality", source: uhd }).path, "hardware");
  assert.equal(decideConversion({ mode: "auto", hardware: "nvidia", need: "h264", source: uhd }).path, "hardware");
  assert.equal(decideConversion({ mode: "hardware", hardware: "nvidia", need: "h264", source: uhd }).path, "hardware");
  assert.deepEqual(sharingConversionOffer("auto", "nvidia"), { qualities: true, originalOnly: false });
});

test("Processor only allows live CPU conversion and still refuses downloads", () => {
  const cpu = decideConversion({ mode: "cpu", hardware: "none", need: "quality", source: uhd });
  assert.equal(cpu.path, "cpu");
  assert.equal(cpu.maxHeight, 1080);
  assert.equal(decideConversion({ mode: "cpu", hardware: "nvidia", need: "download", source: hd }).path, "refuse");
  assert.deepEqual(sharingConversionOffer("cpu", "none"), { qualities: true, originalOnly: false });
});
