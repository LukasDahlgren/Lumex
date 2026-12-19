const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { matroskaDolbyVisionProfile } = require(path.join(dist, "main/matroska.js"));
const { ebmlElement } = require(path.join(dist, "main/matroska-index.js"));

const uint = (id, value) => ebmlElement(id, Buffer.from([value]));
const fourCc = (text) => ebmlElement(0x41e7, Buffer.from(text, "latin1"));
// DOVIDecoderConfigurationRecord: version 1.0, then profile << 1 | level high bit, and the rest.
const doviRecord = (profile) => ebmlElement(0x41ed, Buffer.from([1, 0, profile << 1, 0x10, 0, 0, 0, 0]));
const mapping = (type, profile) => ebmlElement(0x41e4, Buffer.concat([fourCc(type), doviRecord(profile)]));
const track = (type, ...extra) => ebmlElement(0xae, Buffer.concat([uint(0xd7, type === 1 ? 1 : 2), uint(0x83, type), ...extra]));

function file(tracks, { cut = 0, cluster = false } = {}) {
  const ebml = ebmlElement(0x1a45dfa3, ebmlElement(0x4282, Buffer.from("matroska")));
  const children = [ebmlElement(0x1549a966, Buffer.alloc(8))];
  if (cluster) children.push(ebmlElement(0x1f43b675, Buffer.alloc(4)));
  children.push(ebmlElement(0x1654ae6b, Buffer.concat(tracks)));
  const whole = Buffer.concat([ebml, ebmlElement(0x18538067, Buffer.concat(children))]);
  return cut ? whole.subarray(0, whole.length - cut) : whole;
}

test("reads the Dolby Vision profile of the first video track from its BlockAdditionMapping", () => {
  assert.equal(matroskaDolbyVisionProfile(file([track(1, mapping("dvcC", 7)), track(2)])), 7);
  assert.equal(matroskaDolbyVisionProfile(file([track(2), track(1, mapping("dvvC", 8))])), 8);
  assert.equal(matroskaDolbyVisionProfile(file([track(1, mapping("dvcC", 5))])), 5);
});

test("a fully read header without a record is not Dolby Vision", () => {
  assert.equal(matroskaDolbyVisionProfile(file([track(1), track(2)])), null);
  // Other block additions (HDR10+ ITU-T T.35 has its own type) are ignored.
  assert.equal(matroskaDolbyVisionProfile(file([track(1, mapping("itut", 7))])), null);
});

test("a cut-off or unexpected header gives no answer", () => {
  assert.equal(matroskaDolbyVisionProfile(file([track(1, mapping("dvcC", 7))], { cut: 3 })), undefined);
  assert.equal(matroskaDolbyVisionProfile(file([track(1, mapping("dvcC", 7))], { cluster: true })), undefined);
  assert.equal(matroskaDolbyVisionProfile(Buffer.from("not a matroska file")), undefined);
  assert.equal(matroskaDolbyVisionProfile(Buffer.alloc(0)), undefined);
});
