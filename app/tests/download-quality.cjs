const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { Readable, PassThrough } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");
const { moduleSource } = require("./helpers/renderer-app.cjs");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const main = name => path.join(dist, "main", name + ".js");
const { watchDownloadProgress } = require(main("download-progress"));
const { canScaleWithVideoToolbox, downloadOutputBudget } = require(main("download-quality"));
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
    assert.equal(args[args.indexOf("-filter_threads") + 1], w > outW ? "3" : "1");
    assert.ok(!args.includes("-prio_speed"));
    const geometry = gpuVideoGeometry(streams, quality);
    assert.deepEqual([geometry.width, geometry.height, geometry.frameBytes], [outW, outH, outW * outH * 3]);
    const { preferred: limit } = downloadOutputBudget(streams, hd);
    assert.ok(limit > 4.6e9 && limit < 5.5e9, "reserve output space based on selected rate and audio");
  }
});

test("A 64 GiB source can fit a constrained destination with a 36 GiB converted copy", async () => {
  const GiB = 1024 ** 3;
  const headroom = 256 * 1024 ** 2;
  const { minimum, preferred } = downloadOutputBudget({ duration: 9949, audio: [{ channels: 8 }, { channels: 6 }] },
    { ...keep, videoKbps: 30000 });
  let free = 43866820608n;
  const { reserveRemuxSpace } = isolated("remux-resources", {
    "node:fs/promises": { statfs: async () => ({ bavail: free, bsize: 1n }) },
  });
  const reserve = () => reserveRemuxSpace("downloads", 1, preferred, minimum);
  assert.ok(preferred + headroom > Number(free));
  await assert.rejects(reserveRemuxSpace("downloads", 1, preferred), /Not enough free disk space/);
  const job = await reserve();
  assert.ok(job.limit >= minimum && job.limit < preferred);
  assert.ok(job.limit + headroom < Number(free));
  await assert.rejects(reserve(), /Not enough free disk space/);
  free -= BigInt(36 * GiB);
  await job.check(BigInt(36 * GiB));
  await assert.rejects(job.check(BigInt(job.limit)), /size limit/);
  free = BigInt(headroom);
  await assert.rejects(job.check(BigInt(36 * GiB)), /Not enough free disk space/);
  job.release();
  free = BigInt(minimum + headroom - 1);
  await assert.rejects(reserve(), /need [\d.]+ GiB.*[\d.]+ GiB available/);
  free += 1n;
  const tight = await reserve();
  assert.equal(tight.limit, minimum);
  tight.release();
  free = BigInt(48e9);
  const roomy = await reserve();
  assert.equal(roomy.limit, preferred);
  roomy.release();
});

test("Only compatible downscales use native surfaces, with speed priority opt-in", () => {
  const video = { ordinal: 1, width: 3840, height: 1600, codec: "hevc", pixelFormat: "yuv420p10le", is10Bit: true };
  assert.ok(canScaleWithVideoToolbox(video, hd));
  assert.ok(!canScaleWithVideoToolbox(video, keep));
  for (const change of [{ width: 1920, height: 800 }, { width: 3839 }, { width: 8192 }, { sampleAspectRatio: 2 },
    { codec: "av1" }, { codec: "h264" }, { pixelFormat: "yuv422p10le" }, { pixelFormat: "yuv420p" }]) {
    assert.ok(!canScaleWithVideoToolbox({ ...video, ...change }, hd));
  }
  const opts = { streams: { video: [video], audio: [], subtitles: [] }, deepClean: true,
    encoder: "hevc_videotoolbox", localInput: false, toolLimit: 1234 };
  const args = buildRemuxArgs({ ...opts, quality: hd, videoToolboxScale: "enabled" });
  assert.ok(args.indexOf("-hwaccel:v:1") >= 0 && args.indexOf("-hwaccel:v:1") < args.indexOf("-i"));
  assert.ok(args.includes("videotoolbox_vld") && args.includes("scale_vt=1920:800"));
  assert.ok(!args.includes("-pix_fmt") && !args.includes("-prio_speed"));
  const fast = buildRemuxArgs({ ...opts, quality: { ...keep, prioritizeSpeed: true } });
  assert.equal(fast[fast.indexOf("-prio_speed") + 1], "1");
  if (process.platform !== "darwin") return;
  const { launchRemuxTool } = require(main("remux-input"));
  const profile = flags => {
    const launch = launchRemuxTool(config.findFfmpeg() || path.join(os.tmpdir(), "bin", "ffmpeg"), flags, 1234);
    return launch.args[launch.args.indexOf("-p") + 1];
  };
  assert.match(profile(args), /com\.apple\.coremedia\.videodecoder/);
  for (const flags of [fast, buildRemuxArgs(opts), args.filter(arg => arg !== "-vf"), args.filter(arg => arg !== "-c:v")]) {
    assert.doesNotMatch(profile(flags), /videodecoder/);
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
  const js = moduleSource("transfers.js");
  const details = vm.runInNewContext(js.slice(js.indexOf("function conversionDetails("), js.indexOf("function sidebarJobActions(")) + "\nsidebarJobDetails",
    { humanSize: String, formatTimeShort: s => s + "s", describeSourceTransfer: () => "", Date: { now: () => 25000 } });
  const job = { kind: "download", sourceBytes: 123, sourceStats: { complete: true, bytesRead: 123 },
    conversion: { fraction: 0.8, eta: 10, updatedAt: 24000 } };
  const display = () => details({ job, state: "running" });
  assert.equal(display().pct, 80);
  assert.equal(display().right, "~10s left");
  assert.equal(display().note, "");
  for (const [decoder, label] of [["nvdec", "NVDEC"], ["cpu", "CPU"], ["cpu-fallback", "CPU fallback"]]) {
    job.downloadDecoder = decoder;
    assert.equal(display().note, `${label} decoding · NVENC encoding`);
  }
  // A smaller copy in the background queue shows the same progress, not Deep Clean's share of bytes read.
  const copy = details({ source: "dc", state: "running", item: { copy: "1080p" }, type: { label: "1080p copy" },
    job: { ...job, status: "running", sourceStats: { bytesRead: 10 } } });
  assert.equal(copy.pct, 80);
  assert.equal(copy.right, "~10s left");
  job.conversion.updatedAt = 0;
  assert.equal(display().right, "");
});

function fakeOption(value, textContent = "") {
  const option = { value, textContent, dataset: {} };
  option.remove = () => { option.list.splice(option.list.indexOf(option), 1); };
  option.after = (next) => { next.list = option.list; option.list.splice(option.list.indexOf(option) + 1, 0, next); };
  return option;
}

function fakeSelect(values) {
  const options = values.map((value) => fakeOption(value));
  for (const option of options) option.list = options;
  let chosen = options[0];
  return {
    options, dataset: {},
    get selectedIndex() { return options.indexOf(chosen); },
    get value() { return options.includes(chosen) ? chosen.value : ""; },
    set value(value) { chosen = options.find((option) => option.value === value); },
    querySelectorAll: () => options.filter((option) => "copy" in option.dataset),
  };
}

test("Download dialog updates size, synchronizes precise input and slider, and resets to original", () => {
  const controls = { downloadMode: fakeSelect(["original", "source", "1080p"]) };
  const $ = id => controls[id] ??= { classList: { remove() {}, toggle() {} }, setAttribute() {}, dataset: {}, contains: () => false,
    get valueAsNumber() { return Number(this.value); }, get validity() { return { valid: this.valueAsNumber >= 0.5 && this.valueAsNumber <= 200 }; },
    showModal() {}, close() {} };
  const sent = [];
  const host = { appInfo: { platform: "darwin" }, driveThroughput: null, allMovies: [], queueItems: [] };
  let tick;
  const context = { $, host, escapeHtml: String, isRemoteMovie: () => false, document: {}, humanSize: String,
    Option: function (text, value) { return fakeOption(value, text); }, setInterval: fn => { tick = fn; return 1; }, clearInterval() {}, movieAverageBitrate: () => 80e6,
    getMetaVideoCodec: meta => meta.vcodec, refreshDriveThroughput() {}, startMovieDownload: (p, q) => sent.push([p, q]) };
  const js = moduleSource("download-dialog.js");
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
  host.driveThroughput = { bitsPerSecond: 400e6 };
  speed.oninput();
  assert.equal($("downloadSpeedBasis").textContent, "(measured)");
  assert.equal(speed.placeholder, "50");
  assert.equal(time.textContent, "24 min");
  const mode = $("downloadMode"), number = $("downloadMbps"), slider = $("downloadSlider");
  mode.value = "source"; mode.onchange();
  assert.equal($("downloadControls").hidden, false);
  assert.equal(time.textContent, "1h–1h 36m");
  const priority = $("downloadPrioritizeSpeed");
  assert.equal(priority.checked, false);
  priority.checked = true; priority.onchange();
  assert.equal(time.textContent, "37 min–1h");
  priority.checked = false; priority.onchange();
  for (const value of ["22.3", "0.5", "200", "22.3"]) {
    slider.value = value; slider.oninput();
    assert.equal(number.value, value);
  }
  assert.match($("downloadEstimate").textContent, /20242800000.*smaller/);
  mode.value = "1080p"; mode.onchange();
  assert.equal(slider.value, "22.3");
  assert.equal(time.textContent, "35 min–1h");
  speed.value = "40"; speed.oninput();
  assert.equal(time.textContent, "35 min–1h", "at 40 MB/s conversion takes longer than the transfer");
  speed.value = "5"; speed.oninput();
  assert.equal(time.textContent, "4h", "the original bytes set the network floor");
  number.value = "4.6"; number.oninput();
  assert.equal(slider.value, "4.6");
  assert.equal(time.textContent, "4h");
  submit();
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), [movie.path, hd]);
  open({ ...movie, meta: { ...movie.meta, width: 3840, height: 2160, vcodec: "HEVC" } });
  mode.value = "1080p"; mode.onchange();
  assert.equal(time.textContent, "24 min–40 min");
  priority.checked = true; priority.onchange();
  assert.equal(time.textContent, "24 min–30 min");
  submit();
  assert.deepEqual(JSON.parse(JSON.stringify(sent[1])), [movie.path, { ...hd, videoKbps: 6000, prioritizeSpeed: true }]);
  open(movie); submit();
  assert.ok(priority.disabled && !priority.checked);
  assert.deepEqual(sent[2], [movie.path, undefined]);
  // A copy that finishes while the dialog is open can be chosen right away.
  open({ ...movie, meta: { ...movie.meta, width: 3840, height: 2160 } });
  const rows = $("downloadCopyRows"), values = () => mode.options.map((option) => option.value);
  assert.match(rows.innerHTML, /data-copy-action="make" data-copy-kind="1080p"[^]*data-copy-kind="4k"/);
  host.queueItems = [{ id: "q", path: movie.path, copy: "1080p", state: "running", job: { conversion: { fraction: 0.42 } } }];
  $("downloadDialog").open = true; tick();
  assert.match(rows.innerHTML, /Converting · 42%[^]*data-copy-action="cancel" data-copy-kind="1080p"/);
  host.queueItems = [];
  host.allMovies = [{ ...movie, copies: [{ kind: "1080p", size: 4e9 }] }];
  tick();
  assert.deepEqual(values(), ["original", "copy:1080p", "source", "1080p"]);
  mode.value = "copy:1080p"; mode.onchange();
  assert.equal($("downloadControls").hidden, true);
  assert.equal($("downloadEstimate").textContent, "4000000000");
  submit();
  assert.deepEqual(JSON.parse(JSON.stringify(sent.pop())), [movie.path, { copy: "1080p" }]);
  host.allMovies = []; tick();
  assert.equal(mode.value, "original", "a deleted copy is no longer chosen");
  open({ ...movie, meta: { ...movie.meta, width: 1920, height: 1080 } });
  assert.doesNotMatch(rows.innerHTML, /data-copy-kind="4k"/);
  open({ ...movie, meta: {} });
  mode.value = "source"; mode.onchange();
  assert.match($("downloadEstimate").textContent, /per hour/);
  assert.equal(time.textContent, "24 min (download only)");
  assert.doesNotMatch($("downloadHint").textContent, /safety margin/);
  open({ ...movie, meta: { duration: 9949, audio: "TrueHD Atmos 7.1", audioTracks: 2 } });
  mode.value = "source"; mode.onchange();
  const { minimum } = downloadOutputBudget({ duration: 9949, audio: [{ channels: 8 }, { channels: 6 }] },
    { ...keep, videoKbps: 30000 });
  assert.ok($("downloadHint").textContent.includes(String(minimum + 256 * 1024 ** 2)));
  mode.value = "original"; mode.onchange();
  assert.doesNotMatch($("downloadHint").textContent, /safety margin/);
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

// Load a main module with mocks, including its split submodules (e.g. rclone/*.js import
// "../config"), so the mocks reach them and no test touches the real rclone config.
function isolated(name, mocks) {
  const filename = main(name);
  const baseDir = path.dirname(filename);
  const subDir = path.join(baseDir, path.basename(filename, ".js")) + path.sep;
  const loaded = new Map();
  const loadOne = target => {
    if (loaded.has(target)) return loaded.get(target);
    const mod = new Module(target, module);
    mod.filename = target;
    mod.paths = Module._nodeModulePaths(path.dirname(target));
    loaded.set(target, mod.exports);
    mod.require = id => {
      if (id in mocks) return mocks[id];
      if (id.startsWith(".")) {
        const resolved = path.resolve(path.dirname(target), id);
        const fromBase = "./" + path.relative(baseDir, resolved).replace(/\\/g, "/");
        if (fromBase in mocks) return mocks[fromBase];
        const js = resolved.endsWith(".js") ? resolved : `${resolved}.js`;
        if (js.startsWith(subDir) && fs.existsSync(js)) return loadOne(js);
      }
      return Module.prototype.require.call(mod, id);
    };
    mod._compile(fs.readFileSync(target, "utf8"), target);
    loaded.set(target, mod.exports);
    return mod.exports;
  };
  return loadOne(filename);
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
  const scoped = { ...config, getDataDir: () => root, REMOTE: "movies-crypt:",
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
  for (const quality of [{ ...keep, prioritizeSpeed: true }, hd, undefined]) {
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

test("Sandboxed VideoToolbox keeps 10-bit HEVC and reuses the same stream when the decoder is denied", {
  timeout: 60000, skip: process.platform !== "darwin" || process.env.LUMEX_TEST_VIDEOTOOLBOX !== "1",
}, async t => {
  const root = tempFolder(t);
  const input = path.join(root, "10bit.mkv");
  const ffmpegBin = config.findFfmpeg(), ffprobeBin = config.findFfprobe();
  execFileSync(ffmpegBin, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "3",
    "-vf", "fps=24,scale=3840:2160,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
    "-c:v", "hevc_videotoolbox", "-b:v", "20M", "-pix_fmt", "p010le",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-c:a", "copy", input]);
  const remuxInput = require(main("remux-input"));
  for (const denyDecoder of [false, true]) {
    const filters = [];
    // Simulate a constrained destination without filling the real disk. Keep
    // both the reservation code and the OS-sandboxed FFmpeg launch real.
    let free, reserved;
    const resources = isolated("remux-resources", {
      "node:fs/promises": { statfs: async () => ({ bavail: free, bsize: 1n }) },
    });
    const { remuxToStaging } = isolated("remux", { "./remux-resources": {
      ...resources,
      async reserveRemuxSpace(dir, dev, preferred, minimum) {
        assert.ok(minimum < preferred);
        free = BigInt(minimum + 256 * 1024 ** 2);
        const space = await resources.reserveRemuxSpace(dir, dev, preferred, minimum);
        reserved = space.limit;
        assert.equal(reserved, minimum);
        return space;
      },
    }, "./remux-input": {
      ...remuxInput,
      launchRemuxTool(bin, args, ...rest) {
        const launch = remuxInput.launchRemuxTool(bin, args, ...rest);
        if (!args.includes("-vf")) return launch;
        if (!args.includes("-frames:v")) {
          assert.equal(rest[0], reserved + 1024 ** 2);
          assert.equal(args[args.indexOf("-fs") + 1], String(rest[0]));
        }
        filters.push(args[args.indexOf("-vf") + 1]);
        const profile = launch.args.indexOf("-p") + 1;
        if (denyDecoder && args.includes("-frames:v")) {
          launch.args[profile] = launch.args[profile].replace('(allow mach-lookup (global-name "com.apple.coremedia.videodecoder"))', "");
        } else if (denyDecoder) {
          assert.doesNotMatch(launch.args[profile], /videodecoder/);
        }
        return launch;
      },
    } });
    const output = path.join(root, denyDecoder ? "fallback.mkv" : "native.mkv");
    const source = fs.createReadStream(input);
    await remuxToStaging({ filename: "10bit.mkv", contentLength: fs.statSync(input).size,
      body: Readable.toWeb(source, { strategy: { highWaterMark: 2, size: () => 1 } }) }, output,
    { ffmpegBin, ffprobeBin, quality: { ...hd, prioritizeSpeed: true } });
    assert.equal(source.bytesRead, fs.statSync(input).size);
    assert.deepEqual(filters, ["scale_vt=1920:1080", denyDecoder ? "scale=1920:1080:flags=lanczos" : "scale_vt=1920:1080"]);
    const video = JSON.parse(execFileSync(ffprobeBin, ["-v", "error", "-show_streams", "-of", "json", output])).streams[0];
    assert.deepEqual([video.width, video.height, video.pix_fmt, video.color_primaries, video.color_transfer, video.color_space],
      [1920, 1080, "yuv420p10le", "bt2020", "smpte2084", "bt2020nc"]);
  }
});

test("Original downloads are checked, marked as from the internet and never replace a file with a bad one", {
  timeout: 60000, skip: !config.findRclone() && "rclone is not installed",
}, async t => {
  const root = tempFolder(t);
  const encrypted = path.join(root, "encrypted"), out = path.join(root, "out");
  fs.mkdirSync(encrypted);
  fs.mkdirSync(out);
  const conf = path.join(root, "rclone.conf");
  const rcloneBin = config.findRclone();
  const run = args => execFileSync(rcloneBin, args, { windowsHide: true, timeout: 30000 });
  const password = run(["obscure", "local-test-only"]).toString().trim();
  fs.writeFileSync(conf, "[movies-crypt]\ntype = crypt\nremote = " + encrypted.replace(/\\/g, "/") + "\npassword = " + password + "\n");
  const scoped = { ...config, getDataDir: () => root, REMOTE: "movies-crypt:",
    createRcloneEnv: extra => config.createRcloneEnv({ ...extra, RCLONE_CONFIG: conf }) };
  const rclone = isolated("rclone", { "./config": scoped, "./store": { getPlaybackCacheLimitGiB: () => 0 } });
  t.after(() => rclone.stopStreamServer());
  const jobs = isolated("jobs", { "./config": scoped, "./rclone": rclone, "./tray": {},
    electron: { Notification: { isSupported: () => false } } });
  const good = Buffer.concat([Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"), Buffer.alloc(100_000, 7)]);
  const bad = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100_000, 7)]);
  for (const [name, data] of [["good.mkv", good], ["bad.mkv", bad]]) {
    const local = path.join(root, name);
    fs.writeFileSync(local, data);
    run(["--config", conf, "copyto", local, "movies-crypt:" + name]);
  }
  const download = async (name, target, size) => {
    const id = jobs.enqueueDownloadJob(name, target, size);
    await new Promise(resolve => jobs.setJobsChangeListener(active => { if (!active) resolve(); }));
    jobs.setJobsChangeListener(null);
    return (await jobs.getMergedJobs())[id];
  };
  const target = path.join(out, "movie.mkv");
  fs.writeFileSync(target, "previous file");
  const blocked = await download("bad.mkv", target, bad.length);
  assert.equal(blocked.status, "error");
  assert.match(blocked.log, /File blocked/);
  assert.equal(fs.readFileSync(target, "utf8"), "previous file");

  const saved = await download("good.mkv", target, good.length);
  assert.equal(saved.status, "done", saved.log);
  assert.deepEqual(fs.readFileSync(target), good);
  if (process.platform === "win32") assert.match(fs.readFileSync(target + ":Zone.Identifier", "utf8"), /ZoneId=3/);
  if (process.platform === "darwin") {
    assert.match(execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", target], { encoding: "utf8" }), /^0081;[0-9a-f]+;Lumex;/);
  }
  assert.deepEqual(fs.readdirSync(out), ["movie.mkv"], "no partial files remain");

  assert.throws(() => jobs.enqueueDownloadJob("movie.mkv.exe", path.join(out, "a.mkv")), /File blocked/);
  assert.throws(() => jobs.enqueueDownloadJob("good.mkv", path.join(out, "good.mkv.scr")), /File blocked/);
});
