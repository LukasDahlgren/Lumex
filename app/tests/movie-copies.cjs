const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { test } = require("node:test");
const { DEV_VIDEO_FIXTURE, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");

const dist = path.resolve(__dirname, "../dist");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-copies-"));
const load = (name) => require(path.join(dist, "main", name));
const config = load("config.js");
config.getMovieCopiesPath = () => path.join(dataDir, "movie-copies.json");
const copies = load("movie-copies.js");
const { flattenFragmentedMp4 } = load("mp4-flatten.js");
const { MP4_PIPE_ARGS } = load("download-quality.js");
const ffmpeg = process.env.LUMEX_TEST_FFMPEG || config.findFfmpeg();
const ffprobe = process.env.LUMEX_TEST_FFPROBE || config.findFfprobe();
const opts = { windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 };
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));

const flatten = async (data, chunkSize) => {
  const chunks = function* () { for (let at = 0; at < data.length; at += chunkSize) yield new Uint8Array(data.subarray(at, at + chunkSize)); };
  const out = [];
  for await (const chunk of flattenFragmentedMp4(Readable.toWeb(Readable.from(chunks())))) out.push(chunk);
  return Buffer.concat(out);
};
const probe = (file, ...args) => JSON.parse(execFileSync(ffprobe, ["-v", "error", ...args, "-of", "json", file], { ...opts, encoding: "utf8" }));
const topBoxes = (data) => {
  const out = [];
  for (let at = 0; at < data.length;) {
    const size = data.readUInt32BE(at) === 1 ? Number(data.readBigUInt64BE(at + 8)) : data.readUInt32BE(at);
    out.push(data.toString("latin1", at + 4, at + 8));
    at += size;
  }
  return out;
};
const needsTextEncoder = () => assert.match(execFileSync(ffmpeg, ["-hide_banner", "-encoders"], { ...opts, encoding: "utf8" }), / mov_text /,
  "This FFmpeg is too old for smaller copies: run npm run build:win-ffmpeg or npm run build:mac-ffmpeg");
const subtitles = (file) => {
  fs.writeFileSync(file, buildSubtitleMkv([{ codecId: "S_TEXT/UTF8", language: "eng", cues: [
    { startMs: 1500, durationMs: 1000, text: "First line" }, { startMs: 7000, durationMs: 1000, text: "Second line" },
  ] }]));
  return file;
};

test("fragmented MP4 becomes an ordinary one with the same samples", { skip: !ffmpeg || !ffprobe }, async () => {
  needsTextEncoder();
  const sub = subtitles(path.join(dataDir, "sub.mkv"));
  const fragmented = execFileSync(ffmpeg, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", sub, "-t", "10",
    "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0", "-vf", "scale=320:-2",
    "-c:v", "libx264", "-preset", "veryfast", "-bf", "3", "-g", "48", "-c:a", "aac", "-ac", "2", "-c:s", "mov_text",
    ...MP4_PIPE_ARGS, "pipe:1"], opts);
  const before = path.join(dataDir, "before.mp4");
  fs.writeFileSync(before, fragmented);
  const whole = await flatten(fragmented, 64 * 1024);
  assert.deepEqual(await flatten(fragmented, 7), whole, "the result does not depend on how the bytes arrive");
  const after = path.join(dataDir, "after.mp4");
  fs.writeFileSync(after, whole);

  const layout = topBoxes(whole);
  assert.equal(layout[0], "ftyp");
  assert.equal(layout.at(-1), "moov");
  assert.ok(layout.slice(1, -1).every((type) => type === "mdat"));

  const packets = (file, stream) => probe(file, "-select_streams", stream, "-show_packets", "-show_data_hash", "md5").packets
    .map(({ pts, dts, size, flags, data_hash }) => ({ pts, dts, size, flags, data_hash }));
  for (const stream of ["v", "a"]) {
    const expected = packets(before, stream);
    assert.ok(expected.length > 100 && expected[0].data_hash);
    assert.deepEqual(packets(after, stream), expected);
  }
  const srt = (file) => execFileSync(ffmpeg, ["-v", "error", "-i", file, "-map", "0:s:0", "-f", "srt", "-"], { ...opts, encoding: "utf8" });
  assert.match(srt(after), /00:00:01,5\d\d --> 00:00:02,5\d\d\r?\nFirst line[^]*00:00:07,\d+ --> 00:00:08,\d+\r?\nSecond line/);
  const duration = Number(probe(after, "-show_format").format.duration);
  assert.ok(Math.abs(duration - 10) < 0.2, `duration ${duration}`);
});

test("a cut-off or damaged conversion is refused", { skip: !ffmpeg }, async () => {
  const fragmented = execFileSync(ffmpeg, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "3", "-map", "0:v:0", "-vf", "scale=320:-2",
    "-c:v", "libx264", "-preset", "ultrafast", ...MP4_PIPE_ARGS, "pipe:1"], opts);
  const lastMdat = fragmented.lastIndexOf("mdat");
  await assert.rejects(flatten(fragmented.subarray(0, lastMdat + 100), 4096), /incomplete/);
  await assert.rejects(flatten(fragmented.subarray(0, 20), 4096), /incomplete/);
  await assert.rejects(flatten(Buffer.alloc(64), 64), /Invalid MP4/);
});

test("copies are matched to their movie and never become library entries", () => {
  const movie = "Films/Some Movie (2020).mp4";
  const file = copies.movieCopyPath(movie, "1080p");
  assert.equal(file, "Films/.lumex-copy-1080p-Some Movie (2020).mp4");
  assert.equal(copies.movieCopyPath("Movie.mkv", "4k"), ".lumex-copy-4k-Movie.mp4");
  assert.ok(copies.isMovieCopyPath(file));
  assert.ok(!copies.isMovieCopyPath(movie));

  copies.setMovieCopies([{ path: copies.movieCopyPath(movie, "4k"), size: 20, modTime: "b" }, { path: file, size: 10, modTime: "a" },
    { path: "Films/Other.mp4", size: 5, modTime: "" }, { path: ".lumex-copy-4k-Empty.mp4", size: 0, modTime: "" }]);
  assert.deepEqual(copies.getMovieCopies(movie).map((copy) => [copy.kind, copy.size]), [["1080p", 10], ["4k", 20]]);
  assert.equal(copies.getMovieCopies("Films/Some Movie (2020).mkv").length, 2, "cleaning to .mkv keeps the copies");
  assert.equal(copies.getMovieCopies("Some Movie (2020).mp4").length, 0, "another folder's movie is another movie");
  copies.addMovieCopy({ path: file, size: 11, modTime: "c" });
  copies.forgetMovieCopy(copies.movieCopyPath(movie, "4k"));
  assert.deepEqual(JSON.parse(fs.readFileSync(config.getMovieCopiesPath(), "utf8")), [{ kind: "1080p", path: file, size: 11, modTime: "c" }]);

  const store = load("store.js");
  assert.ok(store.isLumexTempPath("Films/.lumex-copy-123e4567-e89b-42d3-a456-426614174000.stage.mp4"));
  assert.ok(!store.isLumexTempPath(file), "a finished copy is not leftover working data");
  const listed = (Path) => store.normalizeLibraryItem({ Path, Name: path.basename(Path), Size: 1, ModTime: "x" });
  assert.equal(listed(movie).Path, movie);
  assert.equal(listed(file), null);
});

test("copy quality stays below the movie's own and refuses pointless 4K", () => {
  const streams = (width, height) => ({ duration: 7200, video: [{ width, height }], audio: [], subtitles: [] });
  const size = (kbps) => kbps * 1000 / 8 * 7200;
  const fit = (kind, bytes, video) => copies.fitMovieCopyQuality(copies.movieCopyQuality(kind), video, bytes).videoKbps;
  assert.equal(fit("4k", size(80_000), streams(3840, 2160)), 15_000);
  assert.equal(fit("1080p", size(80_000), streams(3840, 2160)), 5000);
  assert.equal(fit("1080p", size(4000), streams(1920, 1080)), 3000);
  assert.throws(() => fit("4k", size(20_000), streams(1920, 1080)), /not 4K/);
  assert.deepEqual(copies.parseMovieCopyKinds(["4k", "8k", "1080p", "4k"]), ["1080p", "4k"]);
  assert.deepEqual(copies.parseMovieCopyKinds("4k"), []);
  assert.equal(load("download-quality.js").parseDownloadQuality({ resolution: "1080p", videoKbps: 5000, mp4: true }).mp4, undefined);
});

test("common film and TV frame rates can be converted on the GPU", () => {
  const { gpuVideoGeometry } = load("gpu-encode.js");
  const rate = (frameRate) => gpuVideoGeometry({ duration: 60, audio: [], subtitles: [],
    video: [{ ordinal: 0, codec: "hevc", width: 3840, height: 2160, is10Bit: true, frameRate, sampleAspectRatio: 1 }] },
  copies.movieCopyQuality("1080p"))?.rate;
  assert.deepEqual([24000 / 1001, 23.976, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60, 12.5, 61].map(rate),
    ["24000/1001", "24000/1001", "24", "25", "30000/1001", "30", "50", "60000/1001", "60", "12500/1000", undefined]);
});

test("only Dolby Vision without a normal HDR picture is marked as unconvertible", () => {
  const { validateRemuxStreams } = load("remux-input.js");
  const only = (...side_data_list) => validateRemuxStreams([{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160, side_data_list }])
    .video[0].dolbyVisionOnly === true;
  assert.equal(only({ dv_profile: 5, dv_bl_signal_compatibility_id: 0 }), true);
  assert.equal(only({ dv_profile: 8, dv_bl_signal_compatibility_id: 1 }), false);
  assert.equal(only({ dv_profile: 7, dv_bl_signal_compatibility_id: 6 }), false);
  assert.equal(only({}), false);
});

test("queued copies survive a restart in order, out of reach of versions that only know Deep Clean", async () => {
  const { createDeepCleanQueue, isCleanStageFor } = load("deep-clean-queue.js");
  const file = path.join(dataDir, "queue.json");
  const options = { file, canStart: () => false, start: () => { throw new Error("must not start"); } };
  const queue = createDeepCleanQueue(options);
  queue.setIdleOnly(true);
  queue.enqueue("A.mkv", "1080p");
  queue.enqueue("A.mkv");
  queue.enqueue("A.mkv", "4k");
  queue.enqueue("A.mkv", "1080p");
  const seen = (q) => q.snapshot().entries.map((entry) => `${entry.path}:${entry.copy ?? "clean"}`);
  assert.deepEqual(seen(queue), ["A.mkv:1080p", "A.mkv:clean", "A.mkv:4k"]);
  queue.shutdown();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).entries.length, 1);
  const again = createDeepCleanQueue(options);
  assert.deepEqual(seen(again), ["A.mkv:1080p", "A.mkv:clean", "A.mkv:4k"]);
  again.renamePath("A.mkv", "B.mkv");
  assert.deepEqual(seen(again), ["B.mkv:1080p", "B.mkv:clean", "B.mkv:4k"]);
  again.removePath("B.mkv");
  assert.deepEqual(seen(again), []);
  again.shutdown();
  const id = "123e4567-e89b-42d3-a456-426614174000";
  assert.ok(isCleanStageFor("F/A.mkv", `F/.lumex-copy-${id}.stage.mp4`));
  assert.ok(!isCleanStageFor("F/A.mkv", "F/.lumex-copy-1080p-A.mp4"), "a finished copy is never cleaned up as a stage");
});

test("Windows makes a seekable HEVC phone copy with stereo sound and subtitles", {
  skip: process.platform !== "win32" || !ffmpeg || !ffprobe, timeout: 120_000,
}, async (t) => {
  if (!await load("gpu-encode.js").canEncodeRawNvenc(ffmpeg)) return t.skip("NVIDIA hardware encoding is unavailable");
  needsTextEncoder();
  const source = path.join(dataDir, "source.mkv");
  execFileSync(ffmpeg, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", subtitles(path.join(dataDir, "phone.mkv")), "-t", "10",
    "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0", "-vf", "scale=2560:1440", "-r", "24000/1001", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "20M",
    "-c:a", "ac3", "-ac", "6", "-c:s", "copy", "-metadata:s:s:0", "language=eng", source], opts);
  const output = path.join(dataDir, "phone.mp4");
  const progress = [];
  await load("remux.js").remuxToStream(
    { filename: "source.mkv", body: Readable.toWeb(fs.createReadStream(source)), contentLength: fs.statSync(source).size },
    (body, signal) => pipeline(Readable.fromWeb(body), fs.createWriteStream(output), { signal }),
    { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, quality: copies.movieCopyQuality("1080p"), onConversion: (p) => progress.push(p) });
  const { streams, format } = probe(output, "-show_streams", "-show_format");
  const [video, audio, text] = streams;
  assert.deepEqual([video.codec_name, video.codec_tag_string, video.width, video.height], ["hevc", "hvc1", 1920, 1080]);
  const [frames, seconds] = video.avg_frame_rate.split("/").map(Number);
  assert.ok(Math.abs(frames / seconds - 24000 / 1001) < 0.1, video.avg_frame_rate);
  assert.deepEqual([audio.codec_name, audio.channels], ["aac", 2]);
  assert.deepEqual([text.codec_name, text.tags.language], ["mov_text", "eng"]);
  assert.ok(Math.abs(Number(format.duration) - 10) < 0.3, format.duration);
  const layout = topBoxes(fs.readFileSync(output));
  assert.deepEqual([layout[0], layout.at(-1), layout.includes("moof")], ["ftyp", "moov", false]);
  execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-map", "0", "-c:s", "srt", "-f", "matroska", path.join(dataDir, "check.mkv"), "-y"], opts);
  assert.match(execFileSync(ffmpeg, ["-v", "error", "-i", output, "-map", "0:s:0", "-f", "srt", "-"], { ...opts, encoding: "utf8" }),
    /00:00:01,5\d\d --> 00:00:02,5\d\d\r?\nFirst line[^]*00:00:07,\d+ --> 00:00:08,\d+\r?\nSecond line/);

  // Copies of a movie on this computer: an MP4 with its index at the end cannot be streamed.
  const { localFileSource } = load("copy-sources.js");
  const local = path.join(dataDir, "local.mp4");
  execFileSync(ffmpeg, ["-v", "error", "-i", source, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", local], opts);
  assert.equal(topBoxes(fs.readFileSync(local)).at(-1), "moov");
  for (const file of [local, source]) {
    const copy = path.join(dataDir, `from-${path.basename(file)}.mp4`);
    const input = await localFileSource(file, path.basename(file), fs.statSync(file).size, () => true).input(new AbortController().signal);
    await load("remux.js").remuxToStream(input,
      (body, signal) => pipeline(Readable.fromWeb(body), fs.createWriteStream(copy), { signal }),
      { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, quality: copies.movieCopyQuality("1080p") });
    const made = probe(copy, "-show_streams", "-show_format");
    assert.deepEqual(made.streams.slice(0, 2).map((stream) => stream.codec_name), ["hevc", "aac"]);
    assert.ok(Math.abs(Number(made.format.duration) - 10) < 0.3, made.format.duration);
  }

  // MP4 needs increasing timestamps on every audio track, also one that starts later than the others.
  for (const late of ["0.3", "4"]) {
    const uneven = path.join(dataDir, "uneven.mkv");
    execFileSync(ffmpeg, ["-v", "error", "-i", source, "-itsoffset", late, "-i", source, "-map", "0:v:0", "-map", "0:a:0", "-map", "1:a:0",
      "-map", "0:s:0", "-c", "copy", "-t", "10", "-y", uneven], opts);
    const copy = path.join(dataDir, "uneven.mp4");
    await load("remux.js").remuxToStream(
      { filename: "uneven.mkv", body: Readable.toWeb(fs.createReadStream(uneven)), contentLength: fs.statSync(uneven).size },
      (body, signal) => pipeline(Readable.fromWeb(body), fs.createWriteStream(copy), { signal }),
      { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, quality: copies.movieCopyQuality("1080p") });
    assert.deepEqual(probe(copy, "-show_streams").streams.map((stream) => stream.codec_name), ["hevc", "aac", "aac", "mov_text"]);
  }
});
