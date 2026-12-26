const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { mediaCache } = require("./helpers/media-cache.cjs");
const { waitFor } = require("./helpers/wait-for.cjs");
const { after, test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { MatroskaStreamIndexer, appendMatroskaIndex, reserveMatroskaIndex } = require(path.join(dist, "main/matroska-index.js"));
const { reservedCuesOffset } = require(path.join(dist, "main/remux.js"));
const {
  matroskaAppendedCues,
  matroskaCuesOffset,
  matroskaCueForTime,
  matroskaElementTotalSize,
  matroskaIndexLayout,
  matroskaOffsetForTime,
  patchMatroskaIndex,
} = require(path.join(dist, "main/matroska.js"));
const { PlaybackRangeCache } = require(path.join(dist, "main/playback-range-cache.js"));

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;
const ffmpegOnly = { skip: !hasFfmpeg && "ffmpeg is not installed", timeout: 120_000 };

function vint(data, offset, keepMarker) {
  const first = data[offset];
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) { mask >>= 1; length += 1; }
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i += 1) value = value * 256 + data[offset + i];
  return { value, length };
}

function* children(data, start, end) {
  for (let offset = start; offset < end;) {
    const id = vint(data, offset, true);
    const size = vint(data, offset + id.length, false);
    const body = offset + id.length + size.length;
    yield { id: id.value, offset, body, end: body + size.value };
    offset = body + size.value;
  }
}

const uint = (data, element) => data.subarray(element.body, element.end).reduce((total, byte) => total * 256 + byte, 0);

/** The cue points of the Cues element at `offset`, checking each one lands on a Cluster. */
function readCues(data, offset, segmentData) {
  const [cues] = children(data, offset, data.length);
  assert.equal(cues.id, 0x1c53bb6b, "a Cues element");
  const points = [];
  for (const point of children(data, cues.body, cues.end)) {
    if (point.id !== 0xbb) continue; // FFmpeg's own Cues start with a CRC-32.
    let time;
    let track;
    let position;
    for (const field of children(data, point.body, point.end)) {
      if (field.id === 0xb3) time = uint(data, field);
      if (field.id !== 0xb7) continue;
      for (const value of children(data, field.body, field.end)) {
        if (value.id === 0xf7) track = uint(data, value);
        if (value.id === 0xf1) position = uint(data, value);
      }
    }
    assert.equal(data.readUInt32BE(segmentData + position), 0x1f43b675, `cue at ${time} points at a Cluster`);
    points.push([time, track]);
  }
  return points;
}

test("reuses the Cues index across lookups with equivalent headers", () => {
  const head = Buffer.from("1a45dfa38018538067ff", "hex");
  const videoHead = Buffer.concat([head, Buffer.from("1654ae6b88ae86d78102838101", "hex")]);
  const point = (time, position) => Buffer.from([
    0xbb, 0x93, 0xb3, 0x81, time,
    0xb7, 0x86, 0xf7, 0x81, 1, 0xf1, 0x81, position,
    0xb7, 0x86, 0xf7, 0x81, 2, 0xf1, 0x81, position + 1,
  ]);
  const body = Buffer.concat([
    point(20, 40),
    point(10, 30),
    point(10, 60),
    Buffer.from("bb83b38105bbff", "hex"), // Missing position, then a malformed point.
  ]);
  const bytes = Buffer.concat([Buffer.from([0x1c, 0x53, 0xbb, 0x6b, 0x80 | body.length]), body]);
  let reads = 0;
  const cues = new Proxy(bytes, {
    get(buffer, property) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads++;
      return Reflect.get(buffer, property);
    },
  });
  assert.deepEqual(matroskaCueForTime(head, cues, 0), { offset: 40, timeSec: 0.01 });
  assert.ok(reads > 0);
  reads = 0;
  assert.deepEqual(matroskaCueForTime(Buffer.from(head), cues, 0.01), { offset: 70, timeSec: 0.01 });
  assert.deepEqual(matroskaCueForTime(head, cues, 2), { offset: 50, timeSec: 0.02 });
  assert.equal(matroskaCueForTime(head, cues, NaN), undefined);
  assert.equal(reads, 0);
  assert.deepEqual(matroskaCueForTime(videoHead, cues, 0.01), { offset: 71, timeSec: 0.01 });
  assert.ok(reads > 0);
});

let remuxed;

/** A short generated clip remuxed to a seekable file and, as uploads do, to a pipe. Encoded once for the whole file. */
function remuxedFixture() {
  remuxed ??= remuxFixture();
  return { seekable: Buffer.from(remuxed.seekable), piped: Buffer.from(remuxed.piped) };
}

function remuxFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-mkv-index-"));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, "source.mkv");
  const file = path.join(tmp, "file.mkv");
  const run = (args, options = {}) => {
    const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options });
    assert.equal(result.status, 0, String(result.stderr));
    return result.stdout;
  };
  run(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "30", "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-pix_fmt", "yuv420p", "-c:a", "aac", source]);
  const copy = ["-i", source, "-map", "0", "-c", "copy", "-cluster_time_limit", "1000"];
  run([...copy, "-f", "matroska", file]);
  const piped = run([...copy, "-flush_packets", "1", "-f", "matroska", "pipe:1"], { encoding: "buffer" });
  return { seekable: fs.readFileSync(file), piped };
}

function cuesOf(seekable) {
  const offset = matroskaCuesOffset(seekable.subarray(0, 64 * 1024));
  assert.ok(offset, "FFmpeg indexed the seekable file");
  return readCues(seekable, offset, 52);
}

function indexed(piped, chunkSize = 65_521) {
  const indexer = new MatroskaStreamIndexer();
  for (let i = 0; i < piped.length; i += chunkSize) indexer.push(piped.subarray(i, i + chunkSize));
  const trailer = indexer.finish();
  assert.ok(trailer, "a trailer for the streamed file");
  return Buffer.concat([piped, trailer]);
}

test("streamed Matroska gets the same Cues FFmpeg writes to a seekable file", ffmpegOnly, (t) => {
  const { seekable, piped } = remuxedFixture();
  assert.equal(matroskaIndexLayout(piped.subarray(0, 64 * 1024), false) !== null, true, "the pipe output has no index");
  const withIndex = indexed(piped);
  const layout = matroskaIndexLayout(withIndex.subarray(0, 64 * 1024), false);
  const tailStart = withIndex.length - 16 * 1024;
  const cues = matroskaAppendedCues(withIndex.subarray(tailStart), tailStart, layout.segmentData);
  assert.equal(cues, piped.length - layout.segmentData, "the trailing SeekHead names the appended Cues");
  const expected = cuesOf(seekable);
  assert.ok(expected.length >= 10);
  assert.deepEqual(readCues(withIndex, layout.segmentData + cues, layout.segmentData), expected);
  // Chunk boundaries must not change the result.
  assert.ok(indexed(piped, 7).equals(withIndex));
});

test("the patched header names the appended Cues without moving any other byte", ffmpegOnly, (t) => {
  const { seekable, piped } = remuxedFixture();
  const withIndex = indexed(piped);
  const head = Buffer.from(withIndex.subarray(0, 64 * 1024));
  const layout = matroskaIndexLayout(head, false);
  const tailStart = withIndex.length - 16 * 1024;
  const cues = matroskaAppendedCues(withIndex.subarray(tailStart), tailStart, layout.segmentData);
  assert.equal(patchMatroskaIndex(head, layout, cues, withIndex.length), true);
  assert.equal(matroskaIndexLayout(head, false), null, "the patched header is indexed");
  assert.equal(matroskaCuesOffset(head), layout.segmentData + cues);
  assert.ok(head.subarray(layout.spanEnd).equals(withIndex.subarray(layout.spanEnd, head.length)));
  const patched = Buffer.concat([head, withIndex.subarray(head.length)]);
  const [, segment] = children(patched, 0, patched.length);
  assert.equal(segment.end, patched.length, "the Segment states its real size");
  assert.deepEqual(readCues(patched, matroskaCuesOffset(head), layout.segmentData), cuesOf(seekable));
});

test("files that are already indexed, or are not Matroska, pass through unchanged", ffmpegOnly, async (t) => {
  const { seekable } = remuxedFixture();
  const pass = async (data) => {
    const chunks = [];
    const body = new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } });
    for await (const chunk of appendMatroskaIndex(body)) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  assert.ok((await pass(seekable)).equals(seekable));
  const garbage = Buffer.concat([Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"), Buffer.alloc(4096)]);
  assert.ok((await pass(garbage)).equals(garbage));
});

/** Streams `data` through reserveMatroskaIndex in `chunkSize` pieces. */
async function reserve(data, cuesAt, chunkSize = 65_521) {
  let outcome;
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < data.length; i += chunkSize) controller.enqueue(data.subarray(i, i + chunkSize));
      controller.close();
    },
  });
  const chunks = [];
  for await (const chunk of reserveMatroskaIndex(body, cuesAt, (result, filler) => { outcome = { result, filler }; })) chunks.push(chunk);
  return { output: Buffer.concat(chunks), outcome, largest: chunks.reduce((max, chunk) => Math.max(max, chunk.length), 0) };
}

test("a streamed upload names its Cues from the header at a reserved position, behind a Void", ffmpegOnly, async (t) => {
  const { seekable, piped } = remuxedFixture();
  for (const gap of [0, 2, 9, 3 * 1024 * 1024 + 5]) {
    const cuesAt = piped.length + gap;
    const { output, outcome, largest } = await reserve(piped, cuesAt, gap === 9 ? 4093 : 65_521);
    assert.deepEqual(outcome, { result: "reserved", filler: gap });
    assert.ok(largest <= 1024 * 1024 + 65_521, "the filler streams in bounded chunks");
    const head = output.subarray(0, 64 * 1024);
    assert.equal(matroskaCuesOffset(head), cuesAt, "the header's SeekHead names the reserved Cues");
    const layout = matroskaIndexLayout(Buffer.from(piped.subarray(0, 64 * 1024)), false);
    assert.ok(output.subarray(layout.spanEnd, piped.length).equals(piped.subarray(layout.spanEnd)), "no media byte moved");
    if (gap) {
      const [filler] = children(output, piped.length, cuesAt);
      assert.equal(filler.id, 0xec, "a Void fills the gap");
      assert.equal(filler.end, cuesAt);
    }
    assert.deepEqual(readCues(output, cuesAt, layout.segmentData), cuesOf(seekable));
    const [, segment] = children(output, 0, 64);
    assert.equal(output[segment.offset + 4], 0x01, "the Segment keeps its unknown size");
    assert.equal(matroskaAppendedCues(output.subarray(output.length - 16 * 1024), output.length - 16 * 1024, layout.segmentData), undefined,
      "no trailing SeekHead");
  }
});

test("a movie that outgrows its reserved position appends its Cues and still plays", ffmpegOnly, async (t) => {
  const { seekable, piped } = remuxedFixture();
  for (const cuesAt of [piped.length + 1, piped.length - 4096]) {
    const { output, outcome } = await reserve(piped, cuesAt);
    assert.deepEqual(outcome, { result: "appended", filler: 0 });
    assert.equal(matroskaCuesOffset(output.subarray(0, 64 * 1024)), cuesAt, "the header kept the reserved position");
    const layout = matroskaIndexLayout(Buffer.from(piped.subarray(0, 64 * 1024)), false);
    const tailStart = output.length - 16 * 1024;
    const cues = matroskaAppendedCues(output.subarray(tailStart), tailStart, layout.segmentData);
    assert.equal(cues, piped.length - layout.segmentData, "the Cues were appended after the media");
    assert.deepEqual(readCues(output, layout.segmentData + cues, layout.segmentData), cuesOf(seekable));
  }
});

test("indexed files and non-Matroska data pass through the reservation unchanged", ffmpegOnly, async (t) => {
  const { seekable } = remuxedFixture();
  const garbage = Buffer.concat([Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"), Buffer.alloc(4096)]);
  for (const data of [seekable, garbage, Buffer.from("not a video")]) {
    const { output, outcome } = await reserve(data, data.length + 1024 * 1024, 1000);
    assert.ok(output.equals(data));
    assert.equal(outcome.result, "unindexed");
  }
});

test("the reserved position covers a real remux with a margin", ffmpegOnly, (t) => {
  const { piped } = remuxedFixture();
  const streams = { duration: 30, video: [{ ordinal: 0, is10Bit: false, frameRate: 24 }], audio: [{ ordinal: 0, codec: "aac" }], subtitles: [] };
  // The fixture's source is about as big as its remux.
  const cuesAt = reservedCuesOffset(streams, piped.length);
  assert.ok(cuesAt > piped.length);
  assert.ok(cuesAt - piped.length < 2 * 1024 * 1024, `filler stays small: ${cuesAt - piped.length}`);
  // TrueHD's 1200 packets per second get room for their block headers.
  const trueHd = reservedCuesOffset({ ...streams, duration: 7200, audio: [{ ordinal: 0, codec: "truehd" }] }, 60 * 1024 ** 3);
  const margin = trueHd - 60 * 1024 ** 3;
  assert.ok(margin > 40 * 1024 ** 2 && margin < 300 * 1024 ** 2, `2-hour TrueHD margin: ${margin}`);
  assert.equal(reservedCuesOffset({ ...streams, duration: undefined }, 1000), undefined);
});

/** Serves `data` with ranges and records each request, like the rclone backend. */
async function backend(t, data) {
  const ranges = [];
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    const start = Number(match[1]);
    const end = match[2] ? Math.min(data.length - 1, Number(match[2])) : data.length - 1;
    ranges.push(req.headers.range);
    res.writeHead(206, { "Content-Type": "video/x-matroska", "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${data.length}`, "Accept-Ranges": "bytes" });
    res.end(data.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const open = (start, end) => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.address().port, headers: { Range: `bytes=${start}-${end ?? ""}` } }, resolve)
      .on("error", reject);
  });
  return { open, ranges };
}

/** Read through a real HTTP response. Tests can release a delayed cache hit once Play has arrived. */
async function readRange(t, cache, start, end, onRequest) {
  const server = http.createServer((_req, res) => {
    void cache.serve(res, start, end).then(handled => {
      if (!handled) { res.writeHead(502); res.end(); }
    });
    onRequest?.();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 206);
  return Buffer.from(await response.arrayBuffer());
}

function readHead(t, cache, length) {
  return readRange(t, cache, 0, length - 1);
}

test("the playback proxy points a streamed upload's header at its appended Cues", ffmpegOnly, async (t) => {
  const { seekable, piped } = remuxedFixture();
  const withIndex = indexed(piped);
  const { open, ranges } = await backend(t, withIndex);
  let unindexed = false;
  const cache = new PlaybackRangeCache(open, "movie.mkv", () => { unindexed = true; });
  t.after(() => cache.dispose());
  const head = await readHead(t, cache, 64 * 1024);
  assert.equal(unindexed, false);
  const offset = matroskaCuesOffset(head);
  assert.equal(offset, piped.length, "mpv sees a SeekHead entry for the Cues");
  assert.deepEqual(readCues(withIndex, offset, 52), cuesOf(seekable));
  assert.ok(ranges.includes(`bytes=${withIndex.length - 16 * 1024}-${withIndex.length - 1}`), "read the end of the file");
});

test("the playback proxy reports a streamed file that has no index and serves it unchanged", ffmpegOnly, async (t) => {
  const { piped } = remuxedFixture();
  const { open } = await backend(t, piped);
  let reports = 0;
  const cache = new PlaybackRangeCache(open, "movie.mkv", () => { reports += 1; });
  t.after(() => cache.dispose());
  const head = await readHead(t, cache, 64 * 1024);
  assert.equal(reports, 1);
  assert.ok(head.equals(piped.subarray(0, 64 * 1024)));
  // A later play is served from the cached head, and must be reported again.
  await readHead(t, cache, 4096);
  assert.equal(reports, 2);
});

test("an indexed file is served without reading its end first", ffmpegOnly, async (t) => {
  const { seekable } = remuxedFixture();
  const { open, ranges } = await backend(t, seekable);
  const cache = new PlaybackRangeCache(open, "movie.mkv", () => assert.fail("indexed files are not reported"));
  t.after(() => cache.dispose());
  const head = await readHead(t, cache, 64 * 1024);
  assert.ok(head.equals(seekable.subarray(0, 64 * 1024)));
  assert.equal(ranges[0], "bytes=0-");
  assert.ok(!ranges.some(range => range === `bytes=${seekable.length - 16 * 1024}-${seekable.length - 1}`));
});

test("the playback proxy serves a reserved index without reading the end of the file", ffmpegOnly, async (t) => {
  const { piped } = remuxedFixture();
  const reserved = (await reserve(piped, piped.length + 4096)).output;
  const { open, ranges } = await backend(t, reserved);
  const cache = new PlaybackRangeCache(open, "movie.mkv", () => assert.fail("a reserved index is not reported"));
  t.after(() => cache.dispose());
  const head = await readHead(t, cache, 64 * 1024);
  assert.ok(head.equals(reserved.subarray(0, 64 * 1024)), "the header is served as uploaded");
  assert.equal(matroskaCuesOffset(head), piped.length + 4096);
  assert.ok(!ranges.some(range => range === `bytes=${reserved.length - 16 * 1024}-${reserved.length - 1}`));
});

test("matroskaOffsetForTime resolves resume clusters and PlaybackRangeCache prefetches them into RAM", ffmpegOnly, async (t) => {
  const { seekable } = remuxedFixture();
  const cuesOffset = matroskaCuesOffset(seekable.subarray(0, 64 * 1024));
  assert.ok(cuesOffset, "fixture has Cues");
  const cuesSize = matroskaElementTotalSize(seekable.subarray(cuesOffset), 0x1c53bb6b);
  assert.ok(cuesSize && cuesSize > 16, "Cues element size is parsed");
  const clusterOffset = matroskaOffsetForTime(seekable.subarray(0, 64 * 1024), seekable.subarray(cuesOffset, cuesOffset + cuesSize), 15);
  assert.ok(clusterOffset && clusterOffset > 0 && clusterOffset < cuesOffset, "resolved a mid-file Cluster offset");
  assert.equal(seekable.readUInt32BE(clusterOffset), 0x1f43b675, "resolved offset points directly at a Cluster");

  // Use a 64 KiB head cap so the 30 s FFmpeg fixture exercises all three separate RAM regions:
  // header (0..64 KiB), Matroska Cues near EOF, and a distinct mid-file resume Cluster window.
  const { open, ranges } = await backend(t, seekable);
  const cache = new PlaybackRangeCache(open, "movie.mkv", undefined, undefined, 64 * 1024);
  t.after(() => cache.dispose());
  const stored = new Map();
  const shared = mediaCache({
    size: seekable.length,
    read: async (kind, offset) => stored.get(kind + offset),
    write: (kind, offset, data) => stored.set(kind + offset, Buffer.from(data)),
  });
  const ok = await cache.prefetch({ startSec: 20, windowBytes: 512 * 1024, shared });
  assert.equal(ok, true);
  assert.equal(ranges.length, 3, `expected bounded header, Cues, and resume window requests; got ${JSON.stringify(ranges)}`);
  assert.ok(ranges.every((range) => /^bytes=\d+-\d+$/.test(range)), `all prefetch ranges must be bounded: ${JSON.stringify(ranges)}`);
  assert.ok(cache.memoryBytes() > 64 * 1024 && cache.memoryBytes() <= seekable.length);

  // Serving header, Cues, and the resume cluster now hit RAM with zero new backend requests.
  ranges.length = 0;
  const server = http.createServer((req, res) => {
    const start = Number(new URL(req.url, "http://127.0.0.1").searchParams.get("start") || 0);
    const endParam = new URL(req.url, "http://127.0.0.1").searchParams.get("end");
    const end = endParam !== null ? Number(endParam) : undefined;
    void cache.serve(res, start, end);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headBody = Buffer.from(await (await fetch(`${base}/?start=0&end=4095`)).arrayBuffer());
  assert.ok(headBody.equals(seekable.subarray(0, 4096)));
  const cuesBody = Buffer.from(await (await fetch(`${base}/?start=${cuesOffset}&end=${cuesOffset + cuesSize - 1}`)).arrayBuffer());
  assert.ok(cuesBody.equals(seekable.subarray(cuesOffset, cuesOffset + cuesSize)));
  const resumeBody = Buffer.from(await (await fetch(`${base}/?start=${clusterOffset}&end=${Math.min(seekable.length - 1, clusterOffset + 4095)}`)).arrayBuffer());
  assert.ok(resumeBody.equals(seekable.subarray(clusterOffset, Math.min(seekable.length, clusterOffset + 4096))));
  assert.deepEqual(ranges, [], "header, Cues, and resume cluster served purely from RAM");
  assert.ok(stored.has("resume" + clusterOffset));
  const next = new PlaybackRangeCache(open, "movie.mkv", undefined, undefined, 64 * 1024);
  t.after(() => next.dispose());
  const resumeGate = Promise.withResolvers();
  const restoring = next.prefetch({ startSec: 20, windowBytes: 512 * 1024, shared: mediaCache({
    ...shared,
    read: async (kind, offset) => {
      if (kind === "resume") await resumeGate.promise;
      return stored.get(kind + offset);
    },
  }) });
  assert.deepEqual(await readHead(t, next, 4096), headBody);
  assert.deepEqual(await readRange(t, next, clusterOffset, clusterOffset + 4095, resumeGate.resolve), resumeBody);
  assert.ok(await restoring);
  assert.ok(next.hasCachedTarget(20, 512 * 1024));
  assert.deepEqual(ranges, [], "new session reused header, index and resume window");
  assert.equal(await next.prefetch({ startSec: 8, windowBytes: 512 * 1024, shared }), true);
  assert.equal(ranges.length, 1, "moving the resume point only requires the new window");
});

// Pause an upstream range after a known prefix, with a real HTTP reader on the player side.
async function stalledWindow(t) {
  const head = 64 * 1024;
  const data = Buffer.alloc(4 * head);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const ranges = [];
  let release;
  const open = async (start, end) => {
    ranges.push([start, end]);
    const response = new (require("node:stream").PassThrough)();
    response.statusCode = 206;
    response.headers = { "content-range": `bytes ${start}-${end}/${data.length}` };
    if (start === head) {
      response.write(data.subarray(start, 2 * head));
      release = () => response.end(data.subarray(2 * head, end + 1));
    } else {
      response.end(data.subarray(start, end + 1));
    }
    return response;
  };
  const cache = new PlaybackRangeCache(open, "movie.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  const abort = new AbortController();
  const target = { startSec: 0, windowBytes: data.length };
  const pending = cache.prefetch({ ...target, signal: abort.signal });
  await new Promise(setImmediate);
  assert.equal(typeof release, "function");
  assert.equal(cache.hasCachedTarget(0, data.length), false, "allocated capacity is not downloaded data");
  return { cache, head, data, ranges, release, pending, abort, target };
}

test("a player can read an unfinished window immediately, with no second upstream request", { timeout: 5000 }, async (t) => {
  const { cache, head, data, ranges, release, pending } = await stalledWindow(t);
  const bytes = await readHead(t, cache, head * 2);
  assert.deepEqual(bytes, data.subarray(0, head * 2));
  release();
  assert.equal(await pending, true);
  assert.deepEqual(await readHead(t, cache, data.length), data);
  assert.deepEqual(ranges, [[0, head - 1], [head, data.length - 1]]);
});

test("after navigation and backend idle, a partial page window resumes at its first missing byte", { timeout: 5000 }, async (t) => {
  const { cache, head, data, ranges, pending, abort, target } = await stalledWindow(t);
  abort.abort();
  assert.equal(await pending, false);
  assert.equal(cache.memoryBytes(), head * 2, "short visits retain just the received prefix");
  cache.detachBackendStreams();
  assert.equal(await cache.prefetch(target), true);
  assert.equal(cache.hasCachedTarget(0, data.length), true);
  assert.deepEqual(await readHead(t, cache, data.length), data);
  assert.deepEqual(ranges, [[0, head - 1], [head, data.length - 1], [head * 2, data.length - 1]]);
});

test("compact Favorite prefetch bounds appended Cues and survives idle media eviction", ffmpegOnly, async (t) => {
  const { piped } = remuxedFixture();
  const { open, ranges } = await backend(t, indexed(piped));
  const cache = new PlaybackRangeCache(open, "movie.mkv", undefined, undefined, 64 * 1024);
  t.after(() => cache.dispose());
  assert.equal(await cache.prefetch({ startSec: 0, windowBytes: 0 }), true);
  assert.equal(ranges.length, 3, "header, trailing SeekHead and Cues only");
  assert.ok(ranges.every(range => /^bytes=\d+-\d+$/.test(range)), ranges.join(", "));
  const compact = cache.memoryBytes();
  assert.equal(await cache.prefetch({ startSec: 0, windowBytes: 512 * 1024 }), true);
  assert.equal(ranges.length, 4, "page adds just the media window");
  cache.detachBackendStreams();
  assert.ok(cache.evictMediaWindows() > 0);
  assert.equal(cache.memoryBytes(), compact);
  assert.equal(cache.hasCachedTarget(0, 0), true);
  assert.equal(cache.hasCachedTarget(0, 512 * 1024), false);
});

test("immediate Play joins shared header and start reads instead of racing them on Drive", { timeout: 5000 }, async (t) => {
  const head = 64 * 1024;
  const data = Buffer.alloc(5 * head, 23);
  const cachedLength = 4 * head;
  const { open, ranges } = await backend(t, data);
  const objects = new Map();
  const shared = mediaCache({
    size: data.length,
    read: async kind => objects.get(kind),
    write: (kind, _offset, bytes) => objects.set(kind, Buffer.from(bytes)),
  });
  const target = { startSec: 0, windowBytes: cachedLength, shared };
  const cold = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  assert.ok(await cold.prefetch(target));
  cold.dispose();
  ranges.length = 0;

  const cache = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  const reads = [], writes = [];
  const gates = { index: Promise.withResolvers(), start: Promise.withResolvers() };
  shared.read = async kind => {
    reads.push(kind);
    await gates[kind].promise;
    return objects.get(kind);
  };
  shared.write = kind => writes.push(kind);
  const prefetch = cache.prefetch(target);
  await new Promise(setImmediate);
  assert.deepEqual(reads, ["index", "start"], "the start window is looked up alongside the header, not after it");
  // The macOS 4 KiB safety check arrives before the bucket returns the header.
  assert.deepEqual(await readRange(t, cache, 0, 4095, gates.index.resolve), data.subarray(0, 4096));
  // mpv opens the movie while the encrypted window is still being authenticated.
  assert.deepEqual(await readRange(t, cache, 0, cachedLength - 1, gates.start.resolve), data.subarray(0, cachedLength));
  assert.ok(await prefetch);
  assert.deepEqual(ranges, [], "Play must not refetch the shared bytes");
  assert.deepEqual(reads, ["index", "start"]);
  assert.deepEqual(writes, [], "a hit must not overwrite the shared header");

  // The Windows broker can open the stream directly without a separate 4 KiB check.
  const direct = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => direct.dispose());
  gates.index = Promise.withResolvers();
  const directPrefetch = direct.prefetch(target);
  assert.deepEqual(await readRange(t, direct, 0, undefined, gates.index.resolve), data);
  assert.ok(await directPrefetch);
  assert.deepEqual(ranges, [`bytes=${cachedLength}-`], "streaming starts at the first uncached byte");
});

test("a stalled shared header falls back to one bounded provider fill for Play", { timeout: 5000 }, async (t) => {
  const data = Buffer.alloc(128 * 1024, 43);
  const { open, ranges } = await backend(t, data);
  const cache = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, 64 * 1024);
  t.after(() => cache.dispose());
  let pending;
  const prefetch = cache.prefetch({ startSec: 0, windowBytes: 0, shared: mediaCache({
    size: data.length,
    read(_kind, _offset, _max, signal) { pending = signal; return new Promise(() => {}); },
  }) });
  assert.deepEqual(await readHead(t, cache, 4096), data.subarray(0, 4096));
  assert.ok(pending.aborted);
  assert.ok(await prefetch);
  assert.deepEqual(ranges, ["bytes=0-65535"]);
});

/** Stores a cold prefetch's header and start window, then serves them back as streamed records. */
async function sharedStartFixture(t, head) {
  const data = Buffer.from(Array.from({ length: 6 * head }, (_, i) => i % 251));
  const cachedLength = 4 * head;
  const { open, ranges } = await backend(t, data);
  const objects = new Map();
  const writes = [];
  const shared = mediaCache({
    size: data.length,
    read: async kind => objects.get(kind),
    write: (kind, _offset, bytes) => { writes.push(kind); objects.set(kind, Buffer.from(bytes)); },
  });
  const target = { startSec: 0, windowBytes: cachedLength, shared };
  const cold = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  assert.ok(await cold.prefetch(target));
  cold.dispose();
  ranges.length = 0;
  writes.length = 0;
  return { data, cachedLength, open, ranges, objects, writes, shared, target };
}

test("cold Play streams a shared start window record by record instead of waiting for all of it", { timeout: 5000 }, async (t) => {
  const head = 64 * 1024;
  const { data, cachedLength, open, ranges, objects, writes, shared, target } = await sharedStartFixture(t, head);
  const gate = Promise.withResolvers();
  let released = 0;
  shared.stream = async (kind) => {
    const body = objects.get(kind);
    return { length: body.length, records: (async function* () {
      for (let i = 0; i < body.length; i += head) {
        if (i > 0) await gate.promise;
        released = i + head;
        yield body.subarray(i, i + head);
      }
    })() };
  };
  const cache = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  const prefetch = cache.prefetch(target);
  const server = http.createServer((_req, res) => { void cache.serve(res, 0, cachedLength - 1); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  let earlyBytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    parts.push(next.value);
    total += next.value.length;
    // Play already has media past the header while only the first shared record exists.
    if (total > head && released === head) {
      earlyBytes = total;
      gate.resolve();
    }
  }
  assert.ok(earlyBytes > head, "the player was fed before the rest of the object arrived");
  assert.deepEqual(Buffer.concat(parts), data.subarray(0, cachedLength));
  assert.ok(await prefetch);
  assert.deepEqual(ranges, [], "no Drive reads for a complete shared hit");
  assert.deepEqual(writes, [], "a hit is not uploaded again");
});

test("a tampered shared record keeps the verified prefix and Drive resumes at the first missing byte", { timeout: 5000 }, async (t) => {
  const head = 64 * 1024;
  const { data, cachedLength, open, ranges, objects, writes, shared, target } = await sharedStartFixture(t, head);
  shared.stream = async (kind) => {
    const body = objects.get(kind);
    return { length: body.length, records: (async function* () {
      yield body.subarray(0, head);
      throw new Error("authentication failed");
    })() };
  };
  const cache = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  assert.ok(await cache.prefetch(target));
  assert.deepEqual(ranges, [`bytes=${2 * head}-${cachedLength - 1}`]);
  assert.deepEqual(writes, [], "a topped-up hit is not uploaded again");
  assert.deepEqual(await readRange(t, cache, 0, cachedLength - 1), data.subarray(0, cachedLength));
  assert.equal(ranges.length, 1);
});

test("start and resume windows are one fixed size on every RAM tier, so a stored window is a whole hit everywhere", () => {
  const { prefetchMemoryPlan, PREFETCH_WINDOW_MiB } = require(path.join(dist, "main/playback-memory.js"));
  const GiB = 1024 ** 3;
  for (const total of [8 * GiB, 15.8 * GiB, 31.8 * GiB, 64 * GiB]) {
    assert.equal(prefetchMemoryPlan(total).windowMiB, PREFETCH_WINDOW_MiB);
  }
  // Must fit in one shared object (80 MiB less the sync server's margin) so it is never truncated.
  assert.ok(PREFETCH_WINDOW_MiB * 1024 ** 2 <= 80 * 1024 ** 2 - 64 * 1024);
});

test("a shorter stored window is topped up from Drive once, re-stored at full size, then hits with no Drive reads", { timeout: 5000 }, async (t) => {
  const head = 64 * 1024;
  const { data, cachedLength, open, ranges, objects, writes, shared, target } = await sharedStartFixture(t, head);
  // An older build stored a smaller window.
  const short = 3 * head - 16 * 1024;
  objects.set("start", objects.get("start").subarray(0, short));
  shared.read = async kind => objects.get(kind);
  const topped = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => topped.dispose());
  assert.ok(await topped.prefetch({ ...target, windowBytes: cachedLength }));
  assert.deepEqual(ranges, [`bytes=${head + short}-${cachedLength - 1}`], "only the missing bytes come from Drive");
  assert.deepEqual(writes, ["start"], "the full window replaces the short object once");
  assert.equal(objects.get("start").length, cachedLength - head);
  ranges.length = 0;
  writes.length = 0;
  const next = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => next.dispose());
  assert.ok(await next.prefetch(target));
  assert.deepEqual(await readRange(t, next, 0, cachedLength - 1), data.subarray(0, cachedLength));
  assert.deepEqual(ranges, [], "a full stored window needs no Drive top-up");
  assert.deepEqual(writes, []);
});

test("a startup seek back to the cached start reuses the continuation the closed range already requested", { timeout: 10_000 }, async (t) => {
  const head = 64 * 1024;
  const data = Buffer.from(Array.from({ length: 8 * head }, (_, i) => i % 251));
  const cachedLength = 4 * head;
  const { open: rawOpen, ranges } = await backend(t, data);
  const gate = Promise.withResolvers();
  const open = async (start, end) => {
    if (start === cachedLength && end === undefined) await gate.promise; // Drive is slow to answer.
    return rawOpen(start, end);
  };
  const cache = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  assert.ok(await cache.prefetch({ startSec: 0, windowBytes: cachedLength }));
  ranges.length = 0;

  // Range #1 reads the whole cached start, takes the continuation, then mpv seeks and closes it.
  let closed;
  const closedOnce = new Promise(resolve => { closed = resolve; });
  const first = http.createServer((_req, res) => {
    res.once("close", closed);
    void cache.serve(res, 0);
  });
  await new Promise(resolve => first.listen(0, "127.0.0.1", resolve));
  t.after(() => first.close());
  const abort = new AbortController();
  const response = await fetch(`http://127.0.0.1:${first.address().port}/`, { signal: abort.signal });
  const reader = response.body.getReader();
  for (let total = 0; total < cachedLength;) total += (await reader.read()).value.length;
  abort.abort();
  await closedOnce;
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 100));

  // Range #2 from the start window's first byte reads past the window into the same continuation.
  const all = await (async () => {
    const server = http.createServer((_req, res) => { void cache.serve(res, head); });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return Buffer.from(await (await fetch(`http://127.0.0.1:${server.address().port}/`)).arrayBuffer());
  })();
  assert.deepEqual(all, data.subarray(head));
  assert.deepEqual(ranges.filter(range => range === `bytes=${cachedLength}-`), [`bytes=${cachedLength}-`],
    "one Drive GET for the continuation after the cached start");
});

test("prepareContinuation opens the resume continuation before the player seeks and reuses it without double-requesting", ffmpegOnly, async (t) => {
  const { seekable } = remuxedFixture();
  const cuesOffset = matroskaCuesOffset(seekable.subarray(0, 64 * 1024));
  const cuesSize = matroskaElementTotalSize(seekable.subarray(cuesOffset), 0x1c53bb6b);
  const startSec = 20;
  const clusterOffset = matroskaOffsetForTime(seekable.subarray(0, 64 * 1024), seekable.subarray(cuesOffset, cuesOffset + cuesSize), startSec - 5);
  const resumeOffset = matroskaOffsetForTime(seekable.subarray(0, 64 * 1024), seekable.subarray(cuesOffset, cuesOffset + cuesSize), startSec);
  const windowBytes = Math.min(256 * 1024, Math.max(64 * 1024, Math.floor((seekable.length - clusterOffset) / 2)));
  assert.ok(clusterOffset + windowBytes < seekable.length, "resume window ends before EOF");

  const { open, ranges } = await backend(t, seekable);
  const cache = new PlaybackRangeCache(open, "movie.mkv", undefined, undefined, 64 * 1024);
  t.after(() => cache.dispose());
  assert.equal(await cache.prefetch({ startSec, windowBytes }), true);
  ranges.length = 0;

  // Confirmed Play pre-opens the continuation right after the resume window before mpv seeks.
  const continuationOffset = clusterOffset + windowBytes;
  assert.equal(cache.prepareContinuation(startSec), true);
  assert.equal(cache.prepareContinuation(startSec), false, "second prepareContinuation must not double-request");
  await waitFor(() => ranges.length, "the continuation request");
  assert.deepEqual(ranges, [`bytes=${continuationOffset}-`], "continuation started before the player read the resume window");

  // mpv reads the resume window open-ended and streams straight into the held continuation.
  const readStart = resumeOffset >= clusterOffset && resumeOffset < continuationOffset ? resumeOffset : clusterOffset;
  const body = await readRange(t, cache, readStart, undefined);
  assert.ok(body.equals(seekable.subarray(readStart)), "resume window + held continuation are byte-identical");
  assert.deepEqual(ranges, [`bytes=${continuationOffset}-`], "no duplicate upstream GET for the continuation");

  // Starting from 0 when only a resume window is cached does not pre-open the resume continuation.
  ranges.length = 0;
  assert.equal(cache.prepareContinuation(0), false);
  assert.deepEqual(ranges, []);
});

test("streamFromWindow opens the continuation immediately on open-ended reads, not on closed or unconfirmed reads, and drops it on cold seek", { timeout: 10_000 }, async (t) => {
  const head = 64 * 1024;
  const data = Buffer.alloc(12 * head);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13 + 7) % 251;
  const cachedLength = 6 * head;
  const opened = [];
  const destroyed = [];
  const { PassThrough } = require("node:stream");
  const open = async (start, end) => {
    opened.push([start, end]);
    const response = new PassThrough();
    response.statusCode = 206;
    const actualEnd = end ?? data.length - 1;
    response.headers = { "content-range": `bytes ${start}-${actualEnd}/${data.length}` };
    response.once("close", () => destroyed.push([start, end]));
    response.end(data.subarray(start, actualEnd + 1));
    return response;
  };
  const cache = new PlaybackRangeCache(open, "fixture.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  assert.equal(await cache.prefetch({ startSec: 0, windowBytes: cachedLength }), true);
  opened.length = 0;
  destroyed.length = 0;

  // Closed range and unconfirmed open-ended reads never pre-open a continuation.
  assert.deepEqual(await readRange(t, cache, head, head + 4095), data.subarray(head, head + 4096));
  const pausedRes = (onFirstWrite) => {
    const res = new PassThrough({ highWaterMark: 1 });
    res.writeHead = () => res;
    res.flushHeaders = () => {};
    const origWrite = res.write.bind(res);
    let wrote = false;
    res.write = (chunk) => {
      if (!wrote) {
        wrote = true;
        onFirstWrite(res, chunk);
      }
      return origWrite(chunk);
    };
    return res;
  };
  let openedOnUnconfirmedFirstWrite;
  await cache.serve(pausedRes((res) => {
    openedOnUnconfirmedFirstWrite = [...opened];
    res.destroy();
  }), head, undefined, false);
  assert.deepEqual(openedOnUnconfirmedFirstWrite, [], "unconfirmed reads must not pre-open continuations");
  assert.deepEqual(opened, [], "closed and unconfirmed reads must not pre-open continuations");

  // Confirmed open-ended read of the start window opens the continuation before the first chunk is even written.
  let openedOnConfirmedFirstWrite;
  let firstChunkLength = 0;
  await cache.serve(pausedRes((res, chunk) => {
    openedOnConfirmedFirstWrite = [...opened];
    firstChunkLength = chunk.length;
    res.destroy();
  }), head, undefined, true);
  assert.ok(firstChunkLength > 0 && firstChunkLength < cachedLength - head);
  assert.deepEqual(openedOnConfirmedFirstWrite, [[cachedLength, undefined]],
    "continuation opened immediately before draining the window");
  await new Promise(resolve => setTimeout(resolve, 30));

  // A cold seek outside the window drops the unused parked continuation cleanly.
  const coldStart = 9 * head;
  const coldBody = await readRange(t, cache, coldStart, undefined);
  assert.ok(coldBody.equals(data.subarray(coldStart)));
  assert.ok(destroyed.some(([s, e]) => s === cachedLength && e === undefined), "parked continuation was destroyed on cold seek");
});

test("repeat seeks reuse forwarded bytes beyond preloaded data, including ring wrap and eviction", async t => {
  const MiB = 1024 ** 2;
  const data = require("node:crypto").randomBytes(22 * MiB + 131);
  const { open, ranges } = await backend(t, data);
  const cache = new PlaybackRangeCache(open, "movie.mp4");
  t.after(() => cache.dispose());
  assert.equal(await cache.prefetch({ startSec: 0, windowBytes: 5 * MiB }), true);
  assert.ok((await readRange(t, cache, 0)).equals(data));
  assert.equal(cache.memoryBytes(), 21 * MiB);
  ranges.length = 0;
  const start = 16 * MiB - 131;
  assert.ok((await readRange(t, cache, start, start + 300)).equals(data.subarray(start, start + 301)));
  assert.ok((await readRange(t, cache, 20 * MiB)).equals(data.subarray(20 * MiB)));
  assert.deepEqual(ranges, [], "no extra provider reads");
  assert.equal(cache.evictMediaWindows(), 17 * MiB);
  assert.equal(cache.memoryBytes(), 4 * MiB);
  assert.ok((await readRange(t, cache, 20 * MiB)).equals(data.subarray(20 * MiB)));
  assert.deepEqual(ranges, [`bytes=${20 * MiB}-`]);
});

test("repeat reads can cross the preload boundary without reopening the same provider range", async t => {
  const head = 64 * 1024;
  const data = require("node:crypto").randomBytes(12 * head);
  const { open, ranges } = await backend(t, data);
  const cache = new PlaybackRangeCache(open, "movie.mp4", undefined, undefined, head);
  t.after(() => cache.dispose());
  assert.ok(await cache.prefetch({ startSec: 0, windowBytes: 4 * head }));
  assert.ok((await readRange(t, cache, head)).equals(data.subarray(head)));
  ranges.length = 0;
  assert.ok((await readRange(t, cache, 3 * head)).equals(data.subarray(3 * head)));
  assert.deepEqual(ranges, []);
});

test("dense Cues keep correct late and early results beyond the retained index limit", () => {
  const { ebmlElement } = require(path.join(dist, "main/matroska-index.js"));
  const head = Buffer.from("1a45dfa38018538067ff", "hex");
  const point = (time, pos) => Buffer.from([0xbb, 0x88, 0xb3, 0x81, time, 0xb7, 0x83, 0xf1, 0x81, pos]);
  const cues = ebmlElement(0x1c53bb6b, Buffer.concat([...Array(33000).fill(point(20, 40)), point(10, 30), point(30, 70)]));
  assert.equal(matroskaOffsetForTime(head, cues, 0), 40);
  assert.equal(matroskaOffsetForTime(head, cues, 1), 80);
});
