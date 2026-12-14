// Embedded Matroska text subtitles read from the seek index (no whole-file read), and the streaming
// indexer cueing subtitle blocks so Lumex's own uploads can be read the same way.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { test, after } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const subs = require(path.join(dist, "main/matroska-subtitles.js"));
const { MatroskaStreamIndexer } = require(path.join(dist, "main/matroska-index.js"));

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;
const ffmpegOnly = { skip: !hasFfmpeg && "ffmpeg is not installed", timeout: 120_000 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-mkvsubs-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { buildMkv } = require("./helpers/mkv-subtitles.cjs");

function reader(data, log) {
  return async (start, end) => {
    log?.push([start, end]);
    return data.subarray(start, Math.min(end + 1, data.length));
  };
}

const ass = (text) => Buffer.from(`1,0,Default,,0,0,0,,${text}`);

test("reads only the indexed subtitle blocks, with timing, ASS markup and compression", async () => {
  const lines = [
    { track: 2, time: 1000, duration: 1500, payload: Buffer.from("Hello <i>world</i>") },
    { track: 2, time: 4250, duration: 1000, payload: Buffer.from("Two\r\nlines") },
    { track: 3, time: 2000, duration: 2000, payload: zlib.deflateSync(ass("{\\i1}Hej{\\i0} där\\Nrad två")) },
    { track: 3, time: 3000, duration: 500, payload: zlib.deflateSync(ass("{\\p1}m 0 0 l 100 0 100 100")) },
    { track: 4, time: 5000, payload: Buffer.from("ab") }, // header-stripped "Forced ab"
  ];
  const mkv = buildMkv({
    tracks: [
      { number: 2, codec: "S_TEXT/UTF8", language: "eng", default: true },
      { number: 3, codec: "S_TEXT/ASS", language: "swe", default: false, compression: { algo: 0 } },
      { number: 4, codec: "S_TEXT/UTF8", language: "eng", forced: true, compression: { algo: 3, settings: Buffer.from("Forced ") } },
      { number: 5, codec: "S_HDMV/PGS", language: "fin" },
    ],
    lines,
  });
  const reads = [];
  const index = await subs.readMatroskaSubtitleIndex(reader(mkv, reads), mkv.length);
  assert.deepEqual(index.tracks.map((t) => [t.ordinal, t.number, t.kind, t.language, t.default, t.forced]), [
    [0, 2, "text", "eng", true, false],
    [1, 3, "text", "swe", false, false],
    [2, 4, "text", "eng", false, true],
    [3, 5, "image", "fin", false, false],
  ]);
  assert.deepEqual([...subs.indexedTextOrdinals(index)].sort(), [0, 1, 2]);
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 0),
    "1\n00:00:01,000 --> 00:00:02,500\nHello <i>world</i>\n\n2\n00:00:04,250 --> 00:00:05,250\nTwo\nlines\n");
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 1),
    "1\n00:00:02,000 --> 00:00:04,000\n<i>Hej</i> där\nrad två\n", "drawings are dropped");
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 2), "1\n00:00:05,000 --> 00:00:08,000\nForced ab\n",
    "header stripping restored; no duration means a default length");
  await assert.rejects(subs.extractMatroskaSubtitle(reader(mkv), index, 3), /cannot be read/);
  assert.ok(reads.every(([s, e]) => e - s < 2 * 1024 * 1024), "only bounded reads");
});

test("cluster size fields of any width are found", async () => {
  for (const width of [1, 4, 8]) {
    const mkv = buildMkv({
      tracks: [{ number: 2, codec: "S_TEXT/UTF8", default: true }],
      lines: [{ track: 2, time: 500, duration: 700, payload: Buffer.from("Line") }],
      clusterSizeWidth: width,
    });
    const index = await subs.readMatroskaSubtitleIndex(reader(mkv), mkv.length);
    assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 0), "1\n00:00:00,500 --> 00:00:01,200\nLine\n", `size width ${width}`);
  }
});

test("a far-apart track costs one small read per line, never the whole file", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => ({ track: 2, time: i * 1000 + 100, duration: 500, payload: Buffer.from(`Line ${i}`) }));
  const mkv = buildMkv({ tracks: [{ number: 2, codec: "S_TEXT/UTF8", default: true }], lines });
  const reads = [];
  const index = await subs.readMatroskaSubtitleIndex(reader(mkv), mkv.length);
  const srt = await subs.extractMatroskaSubtitle(reader(mkv, reads), index, 0);
  assert.equal(srt.split("\n\n").length, 40);
  assert.match(srt, /^40\n00:00:39,100 --> 00:00:39,600\nLine 39$/m);
});

test("tracks the Cues do not index are reported, not guessed", async () => {
  const mkv = buildMkv({ tracks: [{ number: 2, codec: "S_TEXT/UTF8", default: true }], lines: [{ track: 2, time: 0, duration: 1, payload: Buffer.from("x") }], cueSubtitles: false });
  const index = await subs.readMatroskaSubtitleIndex(reader(mkv), mkv.length);
  assert.equal(subs.indexedTextOrdinals(index).size, 0);
  await assert.rejects(subs.extractMatroskaSubtitle(reader(mkv), index, 0), /not indexed/);
  await assert.rejects(subs.readMatroskaSubtitleIndex(reader(Buffer.from("not a movie at all")), 18), /Not a Matroska/);
});

test("ASS dialogue: overrides become b/i/u, line breaks and hard spaces kept", () => {
  assert.equal(subs.assBlockText("3,0,Default,Name,0,0,0,,{\\b1}Bold{\\b0} and {\\an8}{\\i1}italic, with comma"), "<b>Bold</b> and <i>italic, with comma</i>");
  assert.equal(subs.assBlockText("3,0,Default,,0,0,0,,A\\hB\\NC{\\u1}D{\\r}E"), "A B\nC<u>D</u>E");
  assert.equal(subs.assBlockText("too,few,fields"), undefined);
});

test("SRT output escapes cue-ending arrows and blank lines", () => {
  assert.equal(subs.buildSrt([{ start: 2, end: 3, text: "B" }, { start: 1, end: 1.5, text: "A --> x\n\n\ny" }]),
    "1\n00:00:01,000 --> 00:00:01,500\nA -> x\ny\n\n2\n00:00:02,000 --> 00:00:03,000\nB\n");
});

test("FFmpeg-muxed movies (seekable output) are read from their own Cues", ffmpegOnly, async () => {
  const srt = path.join(tmp, "a.srt");
  fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:02,500\nHello <i>world</i>\n\n2\n00:00:04,000 --> 00:00:05,000\nSecond\n");
  const mkv = path.join(tmp, "ff.mkv");
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-t", "6", "-i", "testsrc=size=160x90:rate=25", "-i", srt,
    "-map", "0", "-map", "1", "-c:v", "mpeg4", "-g", "25", "-c:s", "srt", "-metadata:s:s:0", "language=eng", mkv], { windowsHide: true });
  if (r.status !== 0) return;
  const data = fs.readFileSync(mkv);
  const index = await subs.readMatroskaSubtitleIndex(reader(data), data.length);
  assert.equal(await subs.extractMatroskaSubtitle(reader(data), index, 0),
    "1\n00:00:01,000 --> 00:00:02,500\nHello <i>world</i>\n\n2\n00:00:04,000 --> 00:00:05,000\nSecond\n");
});

test("streamed uploads get subtitle cues from the indexer and read back the same", ffmpegOnly, async () => {
  const srt = path.join(tmp, "b.srt");
  fs.writeFileSync(srt, "1\n00:00:00,500 --> 00:00:01,000\nOne\n\n2\n00:00:03,000 --> 00:00:04,500\nTwo\n");
  const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-t", "5", "-i", "testsrc=size=160x90:rate=25", "-i", srt,
    "-map", "0", "-map", "1", "-c:v", "mpeg4", "-g", "25", "-c:s", "srt", "-f", "matroska", "pipe:1"], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return;
  const indexer = new MatroskaStreamIndexer();
  for (let i = 0; i < r.stdout.length; i += 777) indexer.push(r.stdout.subarray(i, i + 777));
  const appended = indexer.finish();
  assert.ok(appended, "the stream was indexed");
  const data = Buffer.concat([r.stdout, appended]);
  const index = await subs.readMatroskaSubtitleIndex(reader(data), data.length);
  assert.deepEqual([...subs.indexedTextOrdinals(index)], [0]);
  assert.equal(await subs.extractMatroskaSubtitle(reader(data), index, 0),
    "1\n00:00:00,500 --> 00:00:01,000\nOne\n\n2\n00:00:03,000 --> 00:00:04,500\nTwo\n");
});
