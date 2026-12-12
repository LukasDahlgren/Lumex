const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { Readable, PassThrough } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const main = name => path.join(dist, "main", name + ".js");
const { watchDownloadProgress } = require(main("download-progress"));
const { downloadOutputLimit } = require(main("download-quality"));
const { gpuVideoGeometry } = require(main("gpu-encode"));
const { buildRemuxArgs, writeIndexedDownload } = require(main("remux"));
const { matroskaCuesOffset } = require(main("matroska"));
const { DEV_VIDEO_FIXTURE, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");
const config = require(main("config"));

const keep = { resolution: "source", videoKbps: 22300 };
const hd = { resolution: "1080p", videoKbps: 4600 };
test("Custom downloads keep 4K or fit the same frame gate at 1080p without upscaling", () => {
  for (const [quality, w, h, outW, outH] of [
    [keep, 3840, 2160, 3840, 2160], [hd, 3840, 2160, 1920, 1080],
    [hd, 3840, 1600, 1920, 800], [hd, 1280, 720, 1280, 720], [hd, 639, 359, 640, 360],
  ]) {
    const streams = { duration: 7200, video: [{ ordinal: 0, width: w, height: h, frameRate: 24, is10Bit: true }],
      audio: [{ ordinal: 0, language: "eng", channels: 6 }], subtitles: [] };
    const args = buildRemuxArgs({ streams, quality, encoder: "hevc_videotoolbox", deepClean: true, localInput: false, toolLimit: 1234 });
    assert.equal(args[args.indexOf("-b:v") + 1], quality.videoKbps + "k");
    assert.ok(!args.includes("-q:v") && args.includes("p010le") && args.includes("language=eng"));
    assert.equal(args[args.indexOf("-vf") + 1], w > outW ? `scale=${outW}:${outH}:flags=lanczos` : `pad=${outW}:${outH}`);
    const geometry = gpuVideoGeometry(streams, quality);
    assert.deepEqual([geometry.width, geometry.height, geometry.frameBytes], [outW, outH, outW * outH * 3]);
    const limit = downloadOutputLimit(streams, hd);
    assert.ok(limit > 4.6e9 && limit < 5.5e9, "reserve output space based on selected rate and audio");
  }
});

test("Conversion ETA follows output time, ignoring diagnostics, duplicates, jumps and split lines", () => {
  const stderr = new PassThrough();
  const updates = [];
  let at = 0;
  watchDownloadProgress(stderr, 120, sample => updates.push(sample), () => at);
  stderr.write("metadata out_time_us=3199\nout_time_us=N/A\nout_time_us=1000");
  stderr.write("0000\r\n");
  assert.deepEqual(updates, [{ fraction: 10 / 120, eta: null, updatedAt: 0 }]);
  at = 10000;
  stderr.write("out_time_us=10000000\nout_time_us=4000000\nout_time_us=999999999\n");
  stderr.write("x".repeat(65536));
  stderr.write("out_time_us=20000000\nout_time_us=30000000\n");
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1], { fraction: 0.25, eta: 45, updatedAt: at });
  at = 80000;
  stderr.write("out_time_us=40000000\n");
  assert.equal(updates.at(-1).eta, null, "restart measurement after a long stall");
  at += 10000;
  stderr.write("out_time_us=50000000\n");
  assert.equal(updates.at(-1).eta, 70);
  stderr.end("out_time_us=120010000\n");
  assert.deepEqual(updates.at(-1), { fraction: 1, eta: null, updatedAt: at });
});

test("Transfer progress includes encoding after the network finishes and hides stale estimates", () => {
  const js = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app.js"), "utf8");
  const details = vm.runInNewContext(js.slice(js.indexOf("function sidebarJobDetails("), js.indexOf("function sidebarJobActions(")) + "\nsidebarJobDetails",
    { humanSize: String, formatTimeShort: s => s + "s", describeSourceTransfer: () => "", Date: { now: () => 25000 } });
  const job = { kind: "download", sourceBytes: 123, sourceStats: { complete: true, bytesRead: 123 },
    conversion: { fraction: 0.8, eta: 10, updatedAt: 24000 } };
  const display = () => details({ job, state: "running" });
  assert.equal(display().pct, 80);
  assert.equal(display().right, "~10s left");
  job.conversion.updatedAt = 0;
  assert.equal(display().right, "");
});

test("Download dialog updates size, synchronizes precise input and slider, and resets to original", () => {
  const js = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app.js"), "utf8");
  const controls = {};
  const $ = id => controls[id] ??= { classList: { remove() {}, toggle() {} }, setAttribute() {},
    get valueAsNumber() { return Number(this.value); }, get validity() { return { valid: this.valueAsNumber >= 0.5 && this.valueAsNumber <= 200 }; },
    showModal() {}, close() {} };
  const sent = [];
  const context = { $, humanSize: String, movieAverageBitrate: () => 80e6,
    driveThroughput: null, refreshDriveThroughput() {}, startMovieDownload: (p, q) => sent.push([p, q]) };
  const open = vm.runInNewContext(js.slice(js.indexOf("function downloadTimeEstimate("), js.indexOf("async function startMovieDownload(")) + "\ndownloadMovie",
    context);
  const movie = { path: "Film.mkv", size: 72e9, meta: { duration: 7200, audioTracks: 1 } };
  const submit = () => $("downloadForm").onsubmit({ preventDefault() {} });
  open(movie);
  assert.equal($("downloadControls").hidden, true);
  const speed = $("downloadCloudSpeed"), time = $("downloadTime");
  assert.equal($("downloadSpeedBasis").textContent, "(assumed)");
  assert.equal(speed.placeholder, "40");
  assert.equal(time.textContent, "30 min");
  context.driveThroughput = { bitsPerSecond: 400e6 };
  speed.oninput();
  assert.equal($("downloadSpeedBasis").textContent, "(measured)");
  assert.equal(speed.placeholder, "50");
  assert.equal(time.textContent, "24 min");
  const mode = $("downloadMode"), number = $("downloadMbps"), slider = $("downloadSlider");
  mode.value = "source"; mode.onchange();
  assert.equal($("downloadControls").hidden, false);
  assert.equal(time.textContent, "1h–1h 36m");
  for (const value of ["22.3", "0.5", "200", "22.3"]) {
    slider.value = value; slider.oninput();
    assert.equal(number.value, value);
  }
  assert.match($("downloadEstimate").textContent, /20242800000.*smaller/);
  mode.value = "1080p"; mode.onchange();
  assert.equal(slider.value, "22.3");
  assert.equal(time.textContent, "48 min–1h 20m");
  speed.value = "40"; speed.oninput();
  assert.equal(time.textContent, "48 min–1h 20m", "at 40 MB/s conversion takes longer than the transfer");
  speed.value = "5"; speed.oninput();
  assert.equal(time.textContent, "4h", "the original bytes set the network floor");
  number.value = "4.6"; number.oninput();
  assert.equal(slider.value, "4.6");
  assert.equal(time.textContent, "4h");
  submit();
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), [movie.path, hd]);
  open(movie); submit();
  assert.deepEqual(sent[1], [movie.path, undefined]);
  open({ ...movie, meta: {} });
  mode.value = "source"; mode.onchange();
  assert.match($("downloadEstimate").textContent, /per hour/);
  assert.equal(time.textContent, "24 min (download only)");
});

function tempFolder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-download-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test("Windows piped mux output becomes a locally seekable file with Cues in the header", async t => {
  const bin = config.findFfmpeg();
  if (!bin) return t.skip("FFmpeg unavailable");
  const data = execFileSync(bin, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "4", "-c", "copy", "-f", "matroska", "pipe:1"]);
  const dest = path.join(tempFolder(t), "indexed.mkv");
  const file = await fs.promises.open(dest, "wx+");
  try {
    await writeIndexedDownload(file, Readable.toWeb(Readable.from([data.subarray(0, 123), data.subarray(123)])), data.length + 65536);
  } finally { await file.close(); }
  const bytes = fs.readFileSync(dest);
  assert.equal(matroskaCuesOffset(bytes), data.length);
  assert.equal(bytes.readUInt32BE(data.length), 0x1c53bb6b);
});

function isolated(name, mocks) {
  const filename = main(name);
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod.require = id => id in mocks ? mocks[id] : Module.prototype.require.call(mod, id);
  mod._compile(fs.readFileSync(filename, "utf8"), filename);
  return mod.exports;
}

test("Custom download converts a local encrypted 4K fixture, preserving source and seekable tracks", {
  timeout: 120000, skip: process.env.LUMEX_TEST_VIDEOTOOLBOX !== "1" && process.env.LUMEX_REQUIRE_GPU !== "1",
}, async t => {
  const root = tempFolder(t);
  const encrypted = path.join(root, "encrypted");
  fs.mkdirSync(encrypted);
  const conf = path.join(root, "rclone.conf");
  const rcloneBin = config.findRclone(), ffmpeg = config.findFfmpeg(), ffprobe = config.findFfprobe();
  const run = (bin, args) => execFileSync(bin, args, { windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 ** 2 });
  const password = run(rcloneBin, ["obscure", "local-test-only"]).toString().trim();
  fs.writeFileSync(conf, `[movies-crypt]\ntype = crypt\nremote = ${encrypted.replace(/\\/g, "/")}\npassword = ${password}\n`);
  const scoped = { ...config, getDataDir: () => root, REMOTE: "movies-crypt:", isDirectPlayback: () => false,
    createRcloneEnv: extra => config.createRcloneEnv({ ...extra, RCLONE_CONFIG: conf }) };
  const rclone = isolated("rclone", { "./config": scoped, "./store": { getPlaybackCacheLimitGiB: () => 0 } });
  t.after(() => rclone.stopStreamServer());
  const jobs = isolated("jobs", { "./config": scoped, "./rclone": rclone, "./tray": {},
    electron: { Notification: { isSupported: () => false } } });
  const input = path.join(root, "fixture.mkv"), subs = path.join(root, "subs.mkv");
  fs.writeFileSync(subs, buildSubtitleMkv([{ codecId: "S_TEXT/UTF8", language: "eng",
    cues: [{ startMs: 250, durationMs: 1500, text: "Download test" }] }]));
  run(ffmpeg, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", subs, "-t", "5",
    "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0", "-metadata:s:a:0", "language=swe",
    "-vf", "fps=24,scale=3840:2160", "-c:v", "libx264", "-threads", "4", "-preset", "ultrafast", "-crf", "12",
    "-c:a", "copy", "-c:s", "copy", input]);
  const remote = "movies-crypt:fixture.mkv";
  run(rcloneBin, ["--config", conf, "copyto", input, remote]);
  const size = fs.statSync(input).size;
  for (const quality of [keep, hd, undefined]) {
    const output = path.join(root, (quality?.resolution || "original") + ".mkv");
    const id = jobs.enqueueDownloadJob("fixture.mkv", output, size, quality);
    await new Promise(resolve => jobs.setJobsChangeListener(active => { if (!active) resolve(); }));
    jobs.setJobsChangeListener(null);
    const job = (await jobs.getMergedJobs())[id];
    assert.equal(job.status, "done", job.log);
    if (!quality) {
      assert.deepEqual(fs.readFileSync(output), fs.readFileSync(input));
      continue;
    }
    assert.equal(job.savedBytes, fs.statSync(output).size);
    assert.equal(job.sourceStats.bytesRead, size);
    assert.ok(job.conversion?.fraction > 0.9, "worker reported muxed movie time");
    const { streams, format } = JSON.parse(run(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", output]));
    assert.deepEqual(streams.map(s => s.codec_name), ["hevc", "aac", "subrip"]);
    assert.equal(streams[0].height, quality === hd ? 1080 : 2160);
    assert.equal(streams[1].tags.language, "swe");
    assert.equal(streams[2].tags.language, "eng");
    assert.ok(Math.abs(Number(format.duration) - 5) < 0.2);
    assert.ok(matroskaCuesOffset(fs.readFileSync(output)) > 0);
    run(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-c:v", "rawvideo", "-an", "-f", "null", "-"]);
    run(ffmpeg, ["-v", "error", "-xerror", "-ss", "4", "-i", output, "-frames:v", "1", "-c:v", "rawvideo", "-an", "-abort_on", "empty_output", "-f", "null", "-"]);
  }
  const target = path.join(root, "existing.mkv");
  fs.writeFileSync(target, "previous file");
  const pending = jobs.enqueueDownloadJob("fixture.mkv", target, size, hd);
  const partialExists = () => fs.readdirSync(root).some(n => n.endsWith(".partial.mkv"));
  const waitUntil = async condition => {
    const end = Date.now() + 15000;
    while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(condition(), "expected download stage transition");
  };
  await waitUntil(partialExists);
  assert.equal((await jobs.cancelJob(pending)).status, "cancelled");
  await waitUntil(() => !partialExists());
  assert.equal(fs.readFileSync(target, "utf8"), "previous file");

  const changed = jobs.enqueueDownloadJob("fixture.mkv", target, size, hd);
  fs.writeFileSync(target, "replacement during conversion");
  await new Promise(resolve => jobs.setJobsChangeListener(active => { if (!active) resolve(); }));
  jobs.setJobsChangeListener(null);
  const failed = (await jobs.getMergedJobs())[changed];
  assert.equal(failed.status, "error");
  assert.match(failed.log, /destination changed/);
  assert.equal(fs.readFileSync(target, "utf8"), "replacement during conversion");
  assert.deepEqual(run(rcloneBin, ["--config", conf, "cat", remote]), fs.readFileSync(input));
  assert.equal(fs.readdirSync(root).some(n => n.includes(".partial")), false);
});
