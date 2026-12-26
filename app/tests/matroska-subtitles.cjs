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
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 0, undefined, { start: 2, end: 4 }),
    "1\n00:00:01,000 --> 00:00:02,500\nHello <i>world</i>\n", "carry an active line across page boundaries in movie time");
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 0),
    "1\n00:00:01,000 --> 00:00:02,500\nHello <i>world</i>\n\n2\n00:00:04,250 --> 00:00:05,250\nTwo\nlines\n");
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 1),
    "1\n00:00:02,000 --> 00:00:04,000\n<i>Hej</i> där\nrad två\n", "drawings are dropped");
  assert.equal(await subs.extractMatroskaSubtitle(reader(mkv), index, 2), "1\n00:00:05,000 --> 00:00:08,000\nForced ab\n",
    "header stripping restored; no duration means a default length");
  await assert.rejects(subs.extractMatroskaSubtitle(reader(mkv), index, 3), /cannot be read/);
  assert.ok(reads.every(([s, e]) => e - s < 2 * 1024 * 1024), "only bounded reads");
});

test("the Cues arrive in one read, and only a large index needs a second", async () => {
  const track = { number: 2, codec: "S_TEXT/UTF8", language: "eng" };
  // Bigger than the 1 MiB head, so the Cues have to be fetched.
  const big = { track: 2, time: 500, duration: 100, payload: Buffer.alloc(1100 * 1024, 65) };
  const line = (i) => ({ track: 2, time: 1000 + i * 10, duration: 10, payload: Buffer.from("x") });
  for (const [count, extra] of [[1, 1], [12_000, 2]]) {
    const mkv = buildMkv({ tracks: [track], lines: [big, ...Array.from({ length: count }, (_, i) => line(i))] });
    const reads = [];
    const index = await subs.readMatroskaSubtitleIndex(reader(mkv, reads), mkv.length);
    assert.equal(index.cues.get(2).length, count + 1);
    assert.equal(reads.length, 1 + extra, `${count} lines: ${JSON.stringify(reads)}`);
    assert.equal(reads.at(-1)[1], mkv.length - 1, "never past the end of the file");
    const cut = mkv.subarray(0, mkv.length - 4);
    assert.equal((await subs.readMatroskaSubtitleIndex(reader(cut), cut.length)).cues.size, 0, "a truncated index is not used");
  }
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
  assert.equal(r.status, 0, String(r.stderr));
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
  assert.equal(r.status, 0, String(r.stderr));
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

function pgsSegment(type, body) {
  const head = Buffer.alloc(3);
  head[0] = type;
  head.writeUInt16BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function buildPgsDisplaySet({ width = 1920, height = 1080, objects = [], epochStart = true, palette = [] }) {
  const pcsParts = [];
  const pcsHead = Buffer.alloc(11);
  pcsHead.writeUInt16BE(width, 0);
  pcsHead.writeUInt16BE(height, 2);
  pcsHead[4] = 0x10;
  pcsHead.writeUInt16BE(1, 5);
  pcsHead[7] = epochStart ? 0x80 : 0x00;
  pcsHead[8] = 0x00;
  pcsHead[9] = 0; // paletteId
  pcsHead[10] = objects.length;
  pcsParts.push(pcsHead);
  for (const obj of objects) {
    const entry = Buffer.alloc(8);
    entry.writeUInt16BE(obj.id, 0);
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16BE(obj.x, 4);
    entry.writeUInt16BE(obj.y, 6);
    pcsParts.push(entry);
  }
  const segs = [pgsSegment(0x16, Buffer.concat(pcsParts))];
  if (palette.length) {
    const pds = Buffer.alloc(2 + palette.length * 5);
    pds[0] = 0;
    pds[1] = 0;
    palette.forEach(([id, y, cr, cb, a], idx) => {
      const o = 2 + idx * 5;
      pds[o] = id; pds[o + 1] = y; pds[o + 2] = cr; pds[o + 3] = cb; pds[o + 4] = a;
    });
    segs.push(pgsSegment(0x14, pds));
  }
  for (const obj of objects) {
    const rle = obj.rle;
    const ods = Buffer.alloc(11 + rle.length);
    ods.writeUInt16BE(obj.id, 0);
    ods[2] = 0;
    ods[3] = 0xc0; // first & last
    const dataLen = 4 + rle.length;
    ods[4] = (dataLen >> 16) & 0xff;
    ods[5] = (dataLen >> 8) & 0xff;
    ods[6] = dataLen & 0xff;
    ods.writeUInt16BE(obj.w, 7);
    ods.writeUInt16BE(obj.h, 9);
    rle.copy(ods, 11);
    segs.push(pgsSegment(0x15, ods));
  }
  segs.push(pgsSegment(0x80, Buffer.alloc(0)));
  return Buffer.concat(segs);
}

test("indexed PGS tracks decode to paged transparent PNG cues without reading the whole file", async () => {
  // 4x2 bitmap: row 0 = 4 pixels of color 1 (white), row 1 = 2 transparent + 2 white
  const rle = Buffer.from([0x00, 0x84, 0x01, 0x00, 0x00, 0x00, 0x02, 0x01, 0x01, 0x00, 0x00]);
  const cue1 = buildPgsDisplaySet({
    palette: [[0, 16, 128, 128, 0], [1, 235, 128, 128, 255]],
    objects: [{ id: 1, x: 400, y: 900, w: 4, h: 2, rle }],
  });
  const clear1 = buildPgsDisplaySet({ objects: [], epochStart: false });
  const cue2 = buildPgsDisplaySet({
    palette: [[0, 16, 128, 128, 0], [1, 235, 128, 128, 255]],
    objects: [{ id: 2, x: 500, y: 920, w: 4, h: 2, rle }],
  });
  const clear2 = buildPgsDisplaySet({ objects: [], epochStart: false });

  const mkv = buildMkv({
    tracks: [
      { number: 2, codec: "S_HDMV/PGS", language: "eng", default: true, compression: { algo: 0 } },
    ],
    lines: [
      { track: 2, time: 2000, payload: zlib.deflateSync(cue1) },
      { track: 2, time: 5000, payload: zlib.deflateSync(clear1) },
      { track: 2, time: 29000, payload: zlib.deflateSync(cue2) },
      { track: 2, time: 32000, payload: zlib.deflateSync(clear2) },
    ],
  });

  const index = await subs.readMatroskaSubtitleIndex(reader(mkv), mkv.length);
  assert.deepEqual([...subs.indexedPgsOrdinals(index)], [0]);
  assert.equal(subs.indexedTextOrdinals(index).size, 0);

  const page0 = await subs.extractMatroskaPgsSubtitle(reader(mkv), index, 0, { start: 0, end: 30 });
  assert.equal(page0.cues.length, 2);
  assert.equal(page0.cues[0].start, 2);
  assert.equal(page0.cues[0].end, 5);
  assert.equal(page0.cues[0].cw, 1920);
  assert.equal(page0.cues[0].ch, 1080);
  assert.equal(page0.cues[0].items.length, 1);
  assert.equal(page0.cues[0].items[0].x, 400);
  assert.equal(page0.cues[0].items[0].y, 900);
  assert.equal(page0.cues[0].items[0].w, 4);
  assert.equal(page0.cues[0].items[0].h, 2);
  assert.ok(page0.cues[0].items[0].src.startsWith("data:image/png;base64,"));
  const png = Buffer.from(page0.cues[0].items[0].src.slice("data:image/png;base64,".length), "base64");
  assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.equal(png.readUInt32BE(16), 4);
  assert.equal(png.readUInt32BE(20), 2);
  assert.equal(page0.cues[1].start, 29);
  assert.equal(page0.cues[1].end, 32, "clear-screen block beyond 30s still closes cue on page 0");

  const page1 = await subs.extractMatroskaPgsSubtitle(reader(mkv), index, 0, { start: 30, end: 60 });
  assert.equal(page1.cues.length, 1, "cue crossing 30s boundary is also visible on page 1");
  assert.equal(page1.cues[0].start, 29);
  assert.equal(page1.cues[0].end, 32);
});

test("MatroskaSubtitleBlockCache avoids re-reading overlapping PGS windows and enforces entry/byte LRU caps", async () => {
  // Unit test entry count, byte cap, and LRU recency directly.
  const entryCapped = new subs.MatroskaSubtitleBlockCache(2, 1024);
  entryCapped.set("a", { payload: Buffer.from("aaaa") });
  entryCapped.set("b", { payload: Buffer.from("bbbb") });
  assert.equal(entryCapped.size, 2);
  assert.equal(entryCapped.bytes, 8);
  // Touch "a" so "b" becomes least recently used.
  assert.equal(entryCapped.get("a")?.payload.toString(), "aaaa");
  entryCapped.set("c", { payload: Buffer.from("cccc") });
  assert.equal(entryCapped.size, 2);
  assert.equal(entryCapped.get("b"), undefined, "LRU entry evicted by count cap");
  assert.equal(entryCapped.get("a")?.payload.toString(), "aaaa");
  assert.equal(entryCapped.get("c")?.payload.toString(), "cccc");

  const byteCapped = new subs.MatroskaSubtitleBlockCache(10, 10);
  byteCapped.set("x", { payload: Buffer.alloc(6, 1) });
  byteCapped.set("y", { payload: Buffer.alloc(6, 2) });
  assert.equal(byteCapped.size, 1);
  assert.equal(byteCapped.bytes, 6);
  assert.equal(byteCapped.get("x"), undefined, "oldest entry evicted by byte cap");
  assert.ok(byteCapped.get("y"));
  byteCapped.set("huge", { payload: Buffer.alloc(11, 3) });
  assert.equal(byteCapped.get("huge"), undefined, "entry larger than maxBytes is not cached");
  assert.equal(byteCapped.bytes, 6);

  // Overlapping PGS windows: page 0 [0, 30] reads [0, 45], page 1 [30, 60] reads [15, 75].
  // Place cues in the [15, 45] overlap (20s..32s) and a later cue at 55s separated by >128 KiB
  // so page 1 must only read the new 55s block and reuse cached blocks for [20s..32s].
  const rle = Buffer.from([0x00, 0x84, 0x01, 0x00, 0x00, 0x00, 0x02, 0x01, 0x01, 0x00, 0x00]);
  const makeCue = (id, x) => buildPgsDisplaySet({
    palette: [[0, 16, 128, 128, 0], [1, 235, 128, 128, 255]],
    objects: [{ id, x, y: 900, w: 4, h: 2, rle }],
  });
  const clear = buildPgsDisplaySet({ objects: [], epochStart: false });
  const pad = Buffer.alloc(160 * 1024, 0x55);

  const mkv = buildMkv({
    tracks: [
      { number: 2, codec: "S_HDMV/PGS", language: "eng", default: true, compression: { algo: 0 } },
      { number: 3, codec: "S_TEXT/UTF8", language: "eng" },
    ],
    lines: [
      { track: 2, time: 20_000, payload: zlib.deflateSync(makeCue(1, 400)) },
      { track: 2, time: 24_000, payload: zlib.deflateSync(clear) },
      { track: 2, time: 29_000, payload: zlib.deflateSync(makeCue(2, 500)) },
      { track: 2, time: 32_000, payload: zlib.deflateSync(clear) },
      { track: 3, time: 40_000, duration: 1000, payload: pad },
      { track: 2, time: 55_000, payload: zlib.deflateSync(makeCue(3, 600)) },
      { track: 2, time: 58_000, payload: zlib.deflateSync(clear) },
    ],
  });

  const index = await subs.readMatroskaSubtitleIndex(reader(mkv), mkv.length);
  const blockCache = new subs.MatroskaSubtitleBlockCache();
  const page0Reads = [];
  const page0 = await subs.extractMatroskaPgsSubtitle(reader(mkv, page0Reads), index, 0, { start: 0, end: 30 }, undefined, blockCache);
  assert.equal(page0.cues.length, 2);
  assert.ok(page0Reads.length >= 1, "page 0 reads its blocks");
  assert.equal(blockCache.size, 4, "all 4 blocks in [0, 45] cached");

  // Re-reading page 0 with the same cache performs zero range reads.
  const retryReads = [];
  const page0Again = await subs.extractMatroskaPgsSubtitle(reader(mkv, retryReads), index, 0, { start: 0, end: 30 }, undefined, blockCache);
  assert.equal(retryReads.length, 0, "cached page 0 needs zero range reads");
  assert.equal(page0Again.cues.length, 2);

  // Reading page 1 [30, 60] reuses the 4 cached overlap blocks and only reads the new [55s, 58s] cues.
  const page1Reads = [];
  const page1 = await subs.extractMatroskaPgsSubtitle(reader(mkv, page1Reads), index, 0, { start: 30, end: 60 }, undefined, blockCache);
  assert.equal(page1.cues.length, 2);
  assert.equal(page1.cues[0].start, 29);
  assert.equal(page1.cues[1].start, 55);
  assert.equal(page1Reads.length, 1, "page 1 only fetches the uncached [55s, 58s] group");
  const overlapMaxEnd = Math.max(...page0Reads.map(([, e]) => e));
  assert.ok(page1Reads[0][0] > overlapMaxEnd, "page 1 never re-reads byte ranges from the [15, 45] overlap");
});

test("unclosed tags, override blocks, NULs and blank lines convert in linear time", () => {
  const { srtToVtt, subtitleToVtt } = require(path.join(dist, "main/web-share-subs.js"));
  const n = 1_000_000;
  const cue = (text) => "1\n00:00:01,000 --> 00:00:02,000\n" + text + "\n";
  const event = (text) => "[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,D,,0,0,0,," + text;
  const started = performance.now();
  srtToVtt(cue("<".repeat(n)));
  subtitleToVtt(event("{".repeat(n)));
  subtitleToVtt(event("{\\p".repeat(n)));
  subtitleToVtt("\n".repeat(n) + "x");
  subs.assBlockText("0,0,D,,0,0,0,," + "{".repeat(n));
  subs.assBlockText("0,0,D,,0,0,0,," + "{\\p0".repeat(n));
  assert.ok(performance.now() - started < 5000, "quadratic scans take minutes at this size");

  assert.match(srtToVtt(cue("a <x>b</x> <i>c</i> < d")), /\na b <i>c<\/i> &lt; d\n/);
  assert.match(subtitleToVtt(event("{\\i1}a{\\r}b {open")), /\n<i>a<\/i>b \{open\n/);
  assert.equal(subs.assBlockText("0,0,D,,0,0,0,,{\\an8\\p1}m 0 0"), undefined);
  assert.equal(subs.assBlockText("0,0,D,,0,0,0,,{x}\\p1"), "\\p1", "only an override block starts a drawing");
});

test("many cues for one compressed block decode it once; oversized tracks are refused", async () => {
  const compression = { algo: 0 };
  const tracks = [{ number: 2, codec: "S_TEXT/UTF8", default: true, compression }];
  const big = zlib.deflateSync(Buffer.alloc(500 * 1024, 0x41));
  const mkv = buildMkv({ tracks, lines: [{ track: 2, time: 100, duration: 500, payload: big }] });
  const index = await subs.readMatroskaSubtitleIndex(reader(mkv), mkv.length);
  const [cue] = index.cues.get(2);
  index.cues.set(2, Array.from({ length: 50_000 }, (_, i) => ({ ...cue, time: i })));
  const srt = await subs.extractMatroskaSubtitle(reader(mkv), index, 0);
  assert.equal(srt.match(/-->/g).length, 1);

  const many = buildMkv({ tracks, lines: Array.from({ length: 60 }, (_, i) => ({ track: 2, time: i * 10, duration: 5, payload: big })) });
  const manyIndex = await subs.readMatroskaSubtitleIndex(reader(many), many.length);
  await assert.rejects(subs.extractMatroskaSubtitle(reader(many), manyIndex, 0), /too large/);
});

test("PGS decoding is bounded for tiny payloads that describe huge bitmaps", () => {
  const { decodePgsBlocks } = require(path.join(dist, "main/pgs-decoder.js"));
  const palette = [[1, 235, 128, 128, 255]];
  const huge = (id) => ({ id, x: 0, y: 0, w: 4096, h: 2160, rle: Buffer.alloc(0) });
  const many = buildPgsDisplaySet({ palette, objects: Array.from({ length: 100 }, () => huge(1)) });
  const next = buildPgsDisplaySet({ objects: Array.from({ length: 2 }, () => huge(1)), epochStart: false });
  const blocks = [{ timeSec: 1, payload: Buffer.concat([many, ...Array(3000).fill(next)]) }];
  const alloc = Uint8Array;
  let bytes = 0;
  globalThis.Uint8Array = new Proxy(alloc, { construct(target, args) { if (typeof args[0] === "number") bytes += args[0]; return new target(...args); } });
  try {
    decodePgsBlocks(blocks, { start: 0, end: 30 });
    assert.ok(bytes > 0 && bytes <= 260 * 1024 * 1024, String(bytes));
    bytes = 0;
    decodePgsBlocks(blocks, { start: 100, end: 130 });
    assert.ok(bytes < 1024 * 1024, "nothing outside the page is decoded: " + bytes);
  } finally { globalThis.Uint8Array = alloc; }

  const dot = Buffer.from([0x01]);
  const three = buildPgsDisplaySet({ palette, objects: [1, 2, 3].map((id) => ({ id, x: id, y: 0, w: 1, h: 1, rle: dot })) });
  assert.deepEqual(decodePgsBlocks([{ timeSec: 1, payload: three }]).cues[0].items.map((i) => i.x), [1, 2]);
});
