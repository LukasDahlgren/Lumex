const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { buildSubtitleMkv, DEV_VIDEO_FIXTURE, supCues } = require("./ffmpeg-fixtures.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const main = (name) => require(path.join(dist, `main/${name}.js`));
const { sidecarPath, sanitizeSrt, isWantedLanguage, convertSubtitle, pictureTracksToConvert } = main("pgs-ocr");
const { findSidecarSubtitles } = main("sidecar-subtitles");
const { MAX_SUP_BYTES, SubtitleCapture, supSegments } = main("subtitle-capture");
const { extractMatroskaPgsSubtitle, indexedPgsOrdinals, readMatroskaPgsBlocks, readMatroskaSubtitleIndex } = main("matroska-subtitles");
const { MediaAiClient } = main("media-ai-client");
const { TrackReviewStore } = main("track-review");

const SUP = fs.readFileSync(path.resolve(__dirname, "../fixtures/subtitles-en.sup"));
const suffix = process.platform === "win32" ? ".exe" : "";
const bundled = (name) => path.resolve(__dirname, "../resources-bin", name + suffix);
const sandboxed = { skip: !["win32", "darwin"].includes(process.platform) || !fs.existsSync(bundled("ffmpeg")) ? "Needs the bundled FFmpeg" : false, timeout: 60_000 };
const pgs = (ordinal, language) => ({ ordinal, codec: "hdmv_pgs_subtitle", ...(language ? { language } : {}) });
const ass = (ordinal, language) => ({ ordinal, codec: "ass", ...(language ? { language } : {}) });

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-pgs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};
/** Capture files in memory. */
function memory() {
  const files = new Map();
  return { files, open: (extension) => {
    const filename = `${files.size}.${extension}`;
    files.set(filename, Buffer.alloc(0));
    return { filename, write: (data) => files.set(filename, Buffer.concat([files.get(filename), data])), close() {}, remove: () => files.delete(filename) };
  } };
}

test("a sidecar's name gives its language and role back", () => {
  const movie = "Films/The.Fellowship (2001).mkv";
  const cases = [
    [{ lang: "en", forced: false, sdh: false }, 1, "The.Fellowship (2001).en.srt"],
    [{ lang: "sv", forced: true, sdh: false }, 1, "The.Fellowship (2001).sv.forced.srt"],
    [{ lang: "da", forced: false, sdh: true }, 1, "The.Fellowship (2001).da.sdh.srt"],
    [{ lang: "en", forced: false, sdh: false }, 2, "The.Fellowship (2001).en.2.srt"],
    [{ lang: "en", forced: true, sdh: false }, 3, "The.Fellowship (2001).en.forced.3.srt"],
    [{ lang: "hi", forced: false, sdh: false }, 1, "The.Fellowship (2001).hi.srt"],
    [{ lang: "hi", forced: false, sdh: true }, 1, "The.Fellowship (2001).hi.sdh.srt"],
    [{ lang: "nor", forced: false, sdh: false }, 1, "The.Fellowship (2001).nb.srt"],
    [{ lang: "yue", forced: false, sdh: false }, 1, "The.Fellowship (2001).yue.srt"],
    [{ forced: false, sdh: false }, 1, "The.Fellowship (2001).srt"],
  ];
  const paths = cases.map(([tags, attempt, name]) => {
    const target = sidecarPath(movie, tags, attempt);
    assert.equal(target, `Films/${name}`);
    const [found] = findSidecarSubtitles(movie, [{ Path: target, Size: 10 }]);
    assert.deepEqual([found.lang, found.forced, found.hearingImpaired], [name.includes(".nb.") ? "nb" : tags.lang, tags.forced, tags.sdh], name);
    return { Path: target };
  });
  const titles = findSidecarSubtitles(movie, paths).map(({ title }) => title);
  assert.deepEqual([titles.length, new Set(titles).size], [cases.length, cases.length], "every file has its own title");
  assert.equal(sidecarPath("Movie.mkv", { lang: "en", forced: false, sdh: false }), "Movie.en.srt");
});

test("only timed text survives in an SRT file", () => {
  const dirty = "\uFEFF1\r\n00:00:01,000 --> 00:00:02.500 X1:0\r\nHej\u0000 \u0007då\u009b\r\n\r\nWEBVTT junk\r\n\r\n7\r\n00:00:03,000 --> 00:00:04,000\r\n\r\n\r\n3\r\n00:00:05,000 --> 00:00:06,000\r\na --> b\r\n";
  assert.equal(sanitizeSrt(dirty), "1\n00:00:01,000 --> 00:00:02,500\nHej då\n\n2\n00:00:05,000 --> 00:00:06,000\na -> b\n");
  assert.equal(sanitizeSrt("no subtitles"), undefined);
  const huge = sanitizeSrt("1\n00:00:01,000 --> 00:00:02,000\nabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz\n\n".repeat(120_000));
  assert.ok(Buffer.byteLength(huge) <= 8 * 1024 * 1024 && huge.endsWith("z\n"));
});

test("wanted languages follow the track policy", () => {
  assert.deepEqual(["en", "sv", "da", "ja", "fr", "nb"].map((lang) => isWantedLanguage(lang, "ja")), [true, true, true, true, false, false]);
  assert.deepEqual(["en", "fr"].map((lang) => isWantedLanguage(lang, "ja", { audio: ["en"], subtitles: ["fr"] })), [false, true]);
  assert.deepEqual([isWantedLanguage("yue", "zh"), isWantedLanguage("ja")], [true, false]);
});

test("the capture stream becomes the same .sup and plain SRT, however it is cut", () => {
  const styled = [
    { startMs: 1000, durationMs: 2000, text: "{\\an8\\i1}Hello{\\i0}\\Nthere" }, { startMs: 1000, durationMs: 2000, text: "{\\an8\\blur3}Hello\\Nthere" },
    { startMs: 4000, durationMs: 500, text: "{\\p1}m 0 0 l 100 0 100 100{\\p0}" }, { startMs: 5000, durationMs: 500, text: "{\\fs40\\c&HFF&}Bye" },
  ];
  const stream = buildSubtitleMkv([{ codecId: "S_HDMV/PGS", cues: supCues(SUP) }, { codecId: "S_TEXT/ASS", cues: styled }, { codecId: "S_HDMV/PGS", cues: [] }]);
  for (const size of [1, 777, stream.length]) {
    const { files, open } = memory();
    const capture = new SubtitleCapture([pgs(1, "eng"), ass(3, "eng"), pgs(4)], open);
    for (let at = 0; at < stream.length; at += size) capture.push(stream.subarray(at, at + size));
    const { saved, failed } = capture.end(true);
    assert.deepEqual([failed, saved.map(({ track }) => track.ordinal)], [[], [1, 3]], "a track without subtitles is not a failure");
    assert.deepEqual(files.get(saved[0].filename), SUP);
    assert.equal(files.get(saved[1].filename).toString(), "1\n00:00:01,000 --> 00:00:03,000\nHello\nthere\n\n2\n00:00:05,000 --> 00:00:05,500\nBye\n");
  }
});

test("damage, limits and a full disk cost only the subtitles", () => {
  const cues = supCues(SUP);
  const stream = buildSubtitleMkv([{ codecId: "S_HDMV/PGS", cues }, { codecId: "S_HDMV/PGS", cues }]);
  const run = (data, open, limit, complete = true) => {
    const capture = new SubtitleCapture([pgs(0), pgs(1)], open, limit);
    capture.push(data);
    return capture.end(complete);
  };
  for (const [data, limit, complete] of [[stream.subarray(0, stream.length - 5)], [stream.subarray(0, 60)], [Buffer.alloc(100)], [stream, 1000], [stream, undefined, false]]) {
    const { files, open } = memory();
    const { saved, failed } = run(data, open, limit, complete);
    assert.deepEqual([saved, failed.length, files.size], [[], 2, 0]);
  }
  const { files, open } = memory();
  let opened = 0;
  const full = (extension) => { if (opened++) return open(extension); throw new Error("ENOSPC"); };
  const { saved, failed } = run(stream, full);
  assert.deepEqual([saved.length, failed.map(({ error }) => error), files.size], [1, ["ENOSPC"], 1]);
  assert.ok(MAX_SUP_BYTES * 4 / 3 < 128 * 1024 * 1024, "the largest track still fits in one request");
});

test("one pass keeps picture subtitles in the movie, readable from its index, and saves styled ones next to it", sandboxed, async (t) => {
  const { remuxToStream } = main("remux");
  const dir = tempDir(t);
  const text = path.join(dir, "subs.mkv"), source = path.join(dir, "movie.mkv");
  // Offset the whole movie, so a shifted clock would show.
  const cues = supCues(SUP);
  fs.writeFileSync(text, buildSubtitleMkv([
    { codecId: "S_TEXT/UTF8", language: "eng", cues: cues.filter((_cue, i) => i % 2 === 0).map(({ startMs }) => ({ startMs, durationMs: 1000, text: "same time" })) },
    { codecId: "S_HDMV/PGS", language: "eng", compressed: true, cues },
    { codecId: "S_HDMV/PGS", language: "fre", cues },
    { codecId: "S_TEXT/ASS", language: "swe", cues: [{ startMs: 3000, durationMs: 1000, text: "{\\b1}Hej" }] },
    { codecId: "S_HDMV/PGS", cues: [{ startMs: 500_000, data: cues[0].data }] },
  ]));
  execFileSync(bundled("ffmpeg"), ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", text, "-map", "0:v:0", "-map", "0:a?", "-map", "1", "-c", "copy",
    "-t", "30", "-output_ts_offset", "7", source], { windowsHide: true });
  const store = new TrackReviewStore(path.join(dir, "review.json"), path.join(dir, "snippets"));
  const clean = path.join(dir, "clean.mkv");
  const size = fs.statSync(source).size;
  for (const input of [{ filename: "movie.mkv", localPath: source }, { filename: "movie.mkv", contentLength: size }]) {
    let capture, wanted;
    if (!input.localPath) input.body = require("node:stream").Readable.toWeb(fs.createReadStream(source));
    await remuxToStream(input, async (body) => fs.promises.writeFile(clean, body), {
      ffmpegBin: bundled("ffmpeg"), ffprobeBin: bundled("ffprobe"), originalLanguage: "en",
      captureSubtitles: (tracks) => { wanted = tracks; return capture = new SubtitleCapture(tracks, (extension) => store.createSubtitleFile(extension), store.subtitleBudget()); },
    });
    assert.deepEqual(wanted.map(({ ordinal }) => ordinal), [3], "only styled subtitles leave the movie");
    const probe = JSON.parse(execFileSync(bundled("ffprobe"), ["-v", "error", "-show_entries", "stream=codec_type,codec_name:stream_tags=language,title", "-of", "json", clean], { windowsHide: true }));
    assert.deepEqual(probe.streams.filter(({ codec_type }) => codec_type === "subtitle").map(({ codec_name, tags }) => [codec_name, tags?.language]),
      [["subrip", "eng"], ["hdmv_pgs_subtitle", "eng"], ["hdmv_pgs_subtitle", "eng"]], "text first, then pictures, without French");

    const { saved, failed } = capture.end(true);
    assert.deepEqual([failed, saved.map(({ track }) => track.ordinal)], [[], [3]]);
    const bytes = fs.readFileSync(clean);
    const read = async (start, end) => bytes.subarray(start, end + 1);
    const index = await readMatroskaSubtitleIndex(read, bytes.length);
    assert.deepEqual([...indexedPgsOrdinals(index)], [1], "the empty track does not fail the movie");
    const page = await extractMatroskaPgsSubtitle(read, index, 1, { start: 0, end: 40 });
    assert.equal(page.cues.length, 3, "Web Share can draw the pictures");
    const blocks = await readMatroskaPgsBlocks(read, index, 1, MAX_SUP_BYTES);
    await assert.rejects(readMatroskaPgsBlocks(read, index, 1, 1000), /too large/);
    await assert.rejects(readMatroskaPgsBlocks(read, index, 2, MAX_SUP_BYTES), /seek index/);
    const pictures = index.cues.get(index.tracks[1].number);
    const hole = pictures[2].clusterOffset;
    await assert.rejects(readMatroskaPgsBlocks(async (start, end) => {
      const part = Buffer.from(bytes.subarray(start, end + 1));
      if (hole >= start && hole <= end) part.fill(0, hole - start);
      return part;
    }, index, 1, MAX_SUP_BYTES), /could not be read/, "a missing picture is an error, not a gap");
    const files = [Buffer.concat(blocks.map(({ payload, timeSec }) => supSegments(payload, timeSec * 1000))), fs.readFileSync(path.join(dir, "snippets", saved[0].filename))];
    const times = (file) => supCues(file).filter((_cue, i) => i % 2 === 0).map(({ startMs }) => Math.round(startMs));
    assert.deepEqual(supCues(files[0]).map(({ data }) => data), cues.map(({ data }) => data), "zlib-compressed pictures arrive unpacked");
    const packets = JSON.parse(execFileSync(bundled("ffprobe"), ["-v", "error", "-select_streams", "s:0", "-show_entries", "packet=pts_time", "-of", "json", clean], { windowsHide: true })).packets;
    const inMovie = packets.map(({ pts_time }) => Math.round(Number(pts_time) * 1000));
    assert.equal(inMovie.length, 3);
    times(files[0]).forEach((ms, i) => assert.ok(Math.abs(ms - inMovie[i]) <= 100, `picture at ${ms} ms, same line in the movie at ${inMovie[i]} ms`));
    assert.match(files[1].toString(), /-->.*\nHej\n$/);
    store.removeSubtitleFiles(saved.map(({ filename }) => filename));
  }
  assert.deepEqual(fs.readdirSync(path.join(dir, "snippets")), []);
});

test("only picture subtitles without a text version are converted, one for each language and role", () => {
  const track = (ordinal, language, extra) => ({ ...pgs(ordinal, language), ...extra });
  const streams = { audio: [], subtitles: [{ ordinal: 0, language: "dan", codec: "subrip" }], pgsSubtitles: [
    track(1, "eng", { hearingImpaired: true }), track(2, "eng"), track(3, "eng"), track(4, "eng", { forced: true }), track(5, "dan"), track(6, "swe"), track(7, "fre"), track(8)] };
  const chosen = (sidecars) => pictureTracksToConvert(streams, sidecars, { originalLanguage: "en" }).map(({ ordinal }) => ordinal).sort();
  assert.deepEqual(chosen([]), [2, 4, 6, 8]);
  assert.deepEqual(chosen([{ lang: "en", forced: false }, { lang: "sv", forced: false }]), [4, 8]);
});

test("saved subtitles survive a restart and other cleans, and their files cannot be redirected", (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, "snippets"), json = path.join(dir, "review.json");
  const load = () => new TrackReviewStore(json, folder);
  const store = load();
  const file = store.createSubtitleFile("sup");
  file.write(SUP);
  file.close();
  store.createSubtitleFile("sup").close(); // Left by a crash.
  const cloud = (name, size = 1) => ({ path: name, size, modTime: "x" });
  const [id] = store.addSubtitles([{ path: "A.ts", title: "A", format: "pgs", filename: file.filename, ordinal: 1 }]);
  store.replaced(cloud("A.ts"), cloud("A.mkv", 2), { audio: [], subtitles: [] });
  store.markClean(cloud("A.mkv", 2));
  store.renamed("A.mkv", "B.mkv");
  const again = load();
  assert.deepEqual([again.subtitles[0].path, fs.readdirSync(folder)], ["B.mkv", [file.filename]]);
  assert.deepEqual(again.readSubtitle(id), SUP);
  again.prune([cloud("B.mkv", 3)]);
  assert.equal(again.subtitles.length, 1, "another version of the movie still needs them");
  const saved = JSON.parse(fs.readFileSync(json, "utf8"));
  saved.subtitles[0].filename = "../review.json";
  fs.writeFileSync(json, JSON.stringify(saved));
  assert.equal(load().subtitles.length, 0);
  again.prune([cloud("C.mkv")]);
  assert.deepEqual([again.subtitles.length, fs.readdirSync(folder)], [0, []]);
});

test("styled subtitles without a language are named from their text", async () => {
  const item = { id: "x", path: "A.mkv", title: "A", format: "ass", filename: "x.srt", ordinal: 0, state: "waiting", guesses: [], originalLanguage: "ja", durationSec: 100 };
  const srt = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHej\n");
  const answer = (lang, confident) => ({ detectTextLanguage: async (lines, track) => {
    assert.deepEqual([lines, track], [["Hej"], { totalCues: 1, durationSec: 100 }]);
    return { lang, confident, topCandidates: [{ lang, prob: 0.6 }], forced: true, sdh: false };
  } });
  assert.deepEqual((await convertSubtitle(item, srt, answer("sv", true))).tags, { lang: "sv", forced: true, sdh: false });
  assert.equal((await convertSubtitle(item, srt, answer("fr", true))).action, "drop");
  assert.equal((await convertSubtitle(item, srt, answer("fr", true), undefined, { audio: [], subtitles: ["fr"] })).tags.lang, "fr");
  assert.deepEqual(await convertSubtitle(item, srt, answer("da", false)), { action: "review", guesses: [{ lang: "da", prob: 0.6 }], sampleLines: ["Hej"] });
  assert.deepEqual((await convertSubtitle({ ...item, decision: "original" }, srt, {})).tags, { lang: "ja", forced: false, sdh: false });
});

test("the running service reads the pictures and the result is a valid sidecar", { timeout: 120_000 }, async (t) => {
  const client = new MediaAiClient(process.env.LUMEX_MEDIA_AI_URL || undefined);
  const health = await client.health().catch(() => undefined);
  if (!health?.ocrReady) return t.skip("The track AI service is not running");
  const item = { id: "x", path: "Films/Movie.mkv", title: "Movie", format: "pgs", filename: "x.sup", ordinal: 0, state: "waiting", guesses: [], originalLanguage: "ja", durationSec: 60 };
  const outcome = await convertSubtitle(item, SUP, client);
  assert.equal(outcome.action, "upload", JSON.stringify(outcome));
  assert.equal(outcome.tags.lang, "en");
  assert.match(outcome.srt, /^1\n00:00:02,000 --> 00:00:04,500\nWhere have you been all night\?\n/);
  assert.match(outcome.srt, /harbour/);
  const [sidecar] = findSidecarSubtitles(item.path, [{ Path: sidecarPath(item.path, outcome.tags) }]);
  assert.equal(sidecar.lang, "en");
});
