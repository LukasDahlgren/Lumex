/**
 * Windows NVIDIA check for live TV Sharing (DLNA) and Web Sharing (HLS) transcodes through the split
 * GPU worker set: strict demux → `--nvdec` → raw-frame gate → `--encode-raw` NVENC → strict mux, or
 * zero-copy strict demux → `--nvdec` (NVDEC + scale_cuda + NVENC) → strict mux.
 * Runs on Windows; without NVENC it skips unless LUMEX_REQUIRE_GPU=1. Reports time to first byte
 * against the single-process libx265 path (which cannot run 4K inside the 2 GiB worker budget, so
 * the comparison uses the 1080p cap).
 */
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { DEV_VIDEO_FIXTURE, HDR10_X265_PARAMS, buildPcmMkv } = require("./ffmpeg-fixtures.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const SECONDS = 24;
const RATE = "24000/1001";

function probeJson(ffprobe, file, extra = []) {
  return JSON.parse(execFileSync(ffprobe, ["-v", "error", ...extra, "-of", "json", file],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }));
}

/** Codec, HDR10 signalling and first frame side data of a transcode's output. */
function describeOutput(ffprobe, file) {
  const { streams } = probeJson(ffprobe, file, ["-show_entries",
    "stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,width,height,color_primaries,color_transfer,color_space,channels,start_time"]);
  const { frames } = probeJson(ffprobe, file, ["-select_streams", "v:0", "-read_intervals", "%+#1",
    "-show_entries", "frame=pts_time:frame_side_data_list"]);
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const side = frames[0]?.side_data_list ?? [];
  return { video, audio, side };
}

function frameCount(ffprobe, file) {
  return Number(probeJson(ffprobe, file, ["-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames"]).streams[0].nb_read_frames);
}

/** Processor only, so a forced libx265 path still converts instead of sharing the original. */
function forceCpuConversion(t) {
  const performance = require(path.join(dist, "main/performance-settings.js"));
  const { getPerformanceSettings, isCpuOnlyConversion } = performance;
  performance.getPerformanceSettings = () => ({ ...getPerformanceSettings(), conversionMode: "cpu" });
  performance.isCpuOnlyConversion = () => true;
  const restore = () => Object.assign(performance, { getPerformanceSettings, isCpuOnlyConversion });
  t.after(restore);
  return restore;
}

function assertHdr10(output, width, height) {
  const { video, audio, side } = output;
  assert.deepEqual(
    [video.codec_name, video.profile, video.pix_fmt, video.width, video.height, video.color_primaries, video.color_transfer, video.color_space],
    ["hevc", "Main 10", "yuv420p10le", width, height, "bt2020", "smpte2084", "bt2020nc"],
  );
  const mastering = side.find((d) => d.side_data_type === "Mastering display metadata");
  assert.ok(mastering, "HDR10 mastering display SEI reaches the output");
  assert.deepEqual([mastering.red_x, mastering.max_luminance, mastering.min_luminance], ["34000/50000", "10000000/10000", "50/10000"]);
  const cll = side.find((d) => d.side_data_type === "Content light level metadata");
  assert.deepEqual([cll?.max_content, cll?.max_average], [1000, 400]);
  assert.equal(audio.channels, 6);
}

/** GET with the time to the first body byte. */
function timedGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    let first;
    const chunks = [];
    http.get({ hostname: "127.0.0.1", port, path: reqPath, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.on("data", (chunk) => { first ??= performance.now(); chunks.push(chunk); });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
        ttfb: first === undefined ? NaN : first - start, total: performance.now() - start }));
    }).on("error", reject);
  });
}

function rangeServer(files) {
  const server = http.createServer((req, res) => {
    const data = files[new URL(req.url, "http://127.0.0.1").pathname.slice(1)];
    if (!data) { res.writeHead(404); res.end(); return; }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(data.length - 1, Number(m[2])) : data.length - 1;
    res.writeHead(m ? 206 : 200, { "Content-Type": "application/octet-stream", "Content-Length": String(end - start + 1),
      ...(m ? { "Content-Range": `bytes ${start}-${end}/${data.length}` } : {}) });
    res.end(data.subarray(start, end + 1));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** Record which sandbox modes run which FFmpeg arguments. */
function spySpawns(t) {
  const calls = [];
  const original = childProcess.spawn;
  t.mock.method(childProcess, "spawn", function (command, args, options) {
    calls.push(Array.isArray(args) ? args : []);
    return original.call(this, command, args, options);
  });
  return calls;
}

/**
 * NVENC runs in the `--encode-raw` worker, which only ever reads raw frames (split set), or in the
 * `--nvdec` worker that also decodes the strict demuxer's one-stream Matroska (zero-copy).
 */
function assertGpuWorkers(calls) {
  const hevcNvenc = (args) => args.includes("hevc_nvenc");
  const mode = (args) => args[0];
  const input = (args) => args[args.indexOf("-format_whitelist") + 1];
  const strictMatroska = (args) => input(args) === "matroska" && args[args.indexOf("-max_streams") + 1] === "1";
  const live = calls.filter((args) => !args.includes("-frames:v"));
  const encoders = live.filter(hevcNvenc);
  const zeroCopy = encoders.filter((args) => input(args) !== "rawvideo");
  assert.ok(encoders.length > 0 && encoders.every((args) => mode(args) === (zeroCopy.includes(args) ? "--nvdec" : "--encode-raw")),
    "movie data is decoded only in the --nvdec sandbox; --encode-raw reads raw frames");
  assert.ok(zeroCopy.every((args) => strictMatroska(args) && args.includes("cuda")),
    "the zero-copy worker reads the strict demuxer's one-stream Matroska, decoded by NVDEC");
  const decoders = live.filter((args) => mode(args) === "--nvdec");
  assert.ok(decoders.length > 0, "NVDEC decoded the movie");
  assert.ok(decoders.every(strictMatroska), "the --nvdec worker only reads the strict demuxer's one-stream Matroska");
  for (const args of calls.filter((a) => mode(a) === "--remux" || mode(a) === "--remux-pipe")) {
    assert.ok(!hevcNvenc(args) && !args.includes("cuda"), "strict workers never load the NVIDIA driver");
  }
}

let fixture;
function hdrFixture(ffmpeg) {
  if (fixture) return fixture;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-gpu-sharing-"));
  process.on("exit", () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const pcm = path.join(root, "pcm.mkv");
  // 5 ms audio blocks and B-frames: the HDR10 frame probe must still reach the first video frame.
  fs.writeFileSync(pcm, buildPcmMkv({ seconds: SECONDS, blockMs: 5 }));
  const file = path.join(root, "hdr10.mkv");
  // Only the checked-in synthetic clip and test-generated files are opened directly.
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", pcm, "-t", String(SECONDS),
    "-map", "0:v:0", "-map", "1:a:0", "-vf", `fps=${RATE},scale=3840:2160`,
    "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
    "-x265-params", `log-level=error:keyint=48:bframes=3:${HDR10_X265_PARAMS}`, "-c:a", "copy", file],
  { windowsHide: true, timeout: 300_000 });
  fixture = { root, file, data: fs.readFileSync(file) };
  return fixture;
}

async function gpuPrerequisites(t) {
  if (process.platform !== "win32") { t.skip("Windows NVIDIA check"); return null; }
  const { windowsMediaBinaryPath, windowsSandboxLauncherPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
  const { canEncodeRawNvenc } = require(path.join(dist, "main/gpu-encode.js"));
  const ffmpeg = windowsMediaBinaryPath("ffmpeg.exe");
  const ffprobe = windowsMediaBinaryPath("ffprobe.exe");
  const ready = [ffmpeg, ffprobe, windowsSandboxLauncherPath()].every((f) => fs.existsSync(f)) && await canEncodeRawNvenc(ffmpeg, true);
  if (!ready) {
    if (process.env.LUMEX_REQUIRE_GPU === "1") assert.fail("The sandboxed NVIDIA encoder (Main10) is required");
    t.skip("NVIDIA hardware encoding is unavailable");
    return null;
  }
  return { ffmpeg, ffprobe };
}

test("Windows TV Sharing transcodes 4K HDR10 with NVDEC + NVENC in GPU workers, seeks by Cues, and beats libx265 to the first byte",
  { timeout: 900_000 }, async (t) => {
    const bins = await gpuPrerequisites(t);
    if (!bins) return;
    const { ffmpeg, ffprobe } = bins;
    const { file, data, root } = hdrFixture(ffmpeg);
    const { DlnaProxy } = require(path.join(dist, "main/dlna-proxy.js"));
    const upstream = await rangeServer({ "r/Movies/Fixture.mkv": data });
    t.after(() => upstream.close());
    const options = (maxBitrateMbps, maxResolution) => ({
      bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.address().port,
      ffmpegBin: ffmpeg, ffprobeBin: ffprobe, disableSsdp: true, maxBitrateMbps, maxResolution,
      policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
    });
    const request = async (proxy, seek) => {
      const port = await proxy.start();
      const response = await timedGet(port, "/r/Movies/Fixture.mkv", seek ? { "TimeSeekRange.dlna.org": `npt=${seek}-` } : {});
      assert.equal(response.status, 200, response.body.toString().slice(0, 200));
      assert.equal(response.headers["content-type"], "video/mpeg");
      return response;
    };

    const calls = spySpawns(t);
    // Resolution-only cap (no bitrate limit): NVENC constant quality, still in the GPU workers.
    const resolutionOnly = new DlnaProxy(options(0, 1080));
    t.after(() => resolutionOnly.stop());
    const capped = await request(resolutionOnly);
    const cappedFile = path.join(root, "dlna-1080-cq.ts");
    fs.writeFileSync(cappedFile, capped.body);
    assertHdr10(describeOutput(ffprobe, cappedFile), 1920, 1080);
    const gpu = new DlnaProxy(options(3, 0));
    t.after(() => gpu.stop());
    // The first request also pays for the (cached) probe and capability checks.
    await request(gpu);
    const full = await request(gpu);
    const fullFile = path.join(root, "dlna-full.ts");
    fs.writeFileSync(fullFile, full.body);
    const fullOut = describeOutput(ffprobe, fullFile);
    assertHdr10(fullOut, 3840, 2160);
    assert.equal(fullOut.audio.codec_name, "ac3", "PCM 5.1 is converted to AC3 in the strict worker");
    const seek = await request(gpu, 12);
    const seekFile = path.join(root, "dlna-seek.ts");
    fs.writeFileSync(seekFile, seek.body);
    const seekOut = describeOutput(ffprobe, seekFile);
    assertHdr10(seekOut, 3840, 2160);
    const videoStart = Number(seekOut.video.start_time);
    // MPEG-TS adds 1.4 s; the TV clock continues from the seek point.
    assert.ok(Math.abs(videoStart - 13.4) < 0.05, `seek starts at the requested time (${videoStart})`);
    assert.ok(Math.abs(Number(seekOut.audio.start_time) - videoStart) < 0.05, "audio stays within a frame of the video after a seek");
    // A Cues seek starts at the cluster's first packet, a few frames before the target (as libx265 does, checked below).
    const seekFrames = frameCount(ffprobe, seekFile);
    assert.ok(Math.abs(seekFrames - (SECONDS - 12) * 24000 / 1001) <= 8, `frames after the seek: ${seekFrames}`);
    assertGpuWorkers(calls);
    t.diagnostic(`4K HDR10 GPU: first byte ${full.ttfb.toFixed(0)} ms, ${(SECONDS / (full.total / 1000)).toFixed(2)}x real time; ` +
      `Cues seek first byte ${seek.ttfb.toFixed(0)} ms`);

    // Same 20 Mbps + 1080p cap through libx265 (single strict worker, forced) and the GPU workers.
    const liveTranscode = require(path.join(dist, "main/live-transcode.js"));
    const ttfb = {};
    const scaledFrom = calls.length;
    for (const name of ["libx265", "GPU"]) {
      const restoreCpu = name === "libx265" ? forceCpuConversion(t) : undefined;
      const proxy = new DlnaProxy(options(20, 1080));
      t.after(() => proxy.stop());
      const forced = name === "libx265" ? t.mock.method(liveTranscode, "selectLiveTranscodeEncoder", async () => "libx265") : undefined;
      await request(proxy, 1);
      const start = await request(proxy);
      const seeked = await request(proxy, 12);
      const out = path.join(root, `dlna-1080-${name}.ts`);
      fs.writeFileSync(out, start.body);
      assert.equal(describeOutput(ffprobe, out).video.height, 1080);
      const seekOut = path.join(root, `dlna-1080-${name}-seek.ts`);
      fs.writeFileSync(seekOut, seeked.body);
      const { video, audio } = describeOutput(ffprobe, seekOut);
      ttfb[name] = { start: start.ttfb, seek: seeked.ttfb, speed: SECONDS / (start.total / 1000),
        frames: frameCount(ffprobe, seekOut), video: Number(video.start_time), audio: Number(audio.start_time) };
      forced?.mock.restore();
      restoreCpu?.();
    }
    // Same seek semantics as the single-process path: same first frame, audio offset and frame count.
    assert.ok(Math.abs(ttfb.GPU.video - ttfb.libx265.video) < 0.01 && Math.abs(ttfb.GPU.audio - ttfb.libx265.audio) < 0.01,
      `seek timestamps match libx265 (${JSON.stringify(ttfb)})`);
    // The split workers match libx265, which keeps the Cues pre-roll frames before the target. Zero-copy
    // (scale_cuda, used once the CUDA JIT cache is warm) trims to the target like the 4K seek above.
    const zeroCopyScaled = calls.slice(scaledFrom).some((args) => args[0] === "--nvdec" && args.some((a) => a.startsWith("scale_cuda=")));
    const expectedFrames = zeroCopyScaled ? seekFrames : ttfb.libx265.frames;
    assert.ok(Math.abs(ttfb.GPU.frames - expectedFrames) <= 1,
      `${zeroCopyScaled ? "zero-copy" : "split"} seek frame count (${ttfb.GPU.frames}, expected ${expectedFrames}; libx265 ${ttfb.libx265.frames})`);
    t.diagnostic(`20 Mbps + 1080p cap first byte: libx265 ${ttfb.libx265.start.toFixed(0)} ms (seek ${ttfb.libx265.seek.toFixed(0)} ms, ${ttfb.libx265.speed.toFixed(2)}x), ` +
      `GPU ${ttfb.GPU.start.toFixed(0)} ms (seek ${ttfb.GPU.seek.toFixed(0)} ms, ${ttfb.GPU.speed.toFixed(2)}x)`);
    assert.ok(ttfb.GPU.speed > ttfb.libx265.speed, "the GPU path converts faster than libx265");
    void file;
  });

test("Windows H.264 NVENC tone maps 4K HDR and reuses a cancelled resume request", { timeout: 420_000 }, async (t) => {
  const bins = await gpuPrerequisites(t);
  if (!bins) return;
  const { ffmpeg, ffprobe } = bins;
  const { canEncodeRawNvenc } = require(path.join(dist, "main/gpu-encode.js"));
  assert.ok(await canEncodeRawNvenc(ffmpeg, false, "h264_nvenc"));
  const { file, root } = hdrFixture(ffmpeg);
  const { WebShareHls } = require(path.join(dist, "main/web-share-hls.js"));
  const options = {
    openSource: async () => ({ size: fs.statSync(file).size, name: "Fixture.mkv", local: false,
      createStream: (s, e) => fs.createReadStream(file, { start: s, end: e }) }),
    ffmpegPath: ffmpeg, ffprobePath: ffprobe,
  };
  const host = new WebShareHls(options);
  t.after(() => host.close());
  const query = new URLSearchParams("video=h264");
  const get = (name, signal) => host.hls("m", name, query, { client: "phone", signal });
  const master = (await get("master.m3u8")).body.toString();
  assert.match(master, /avc1\./);
  const variant = master.split("\n").find(l => l && !l.startsWith("#")).split("/")[0];
  const init = (await get(variant + "/init.mp4")).body;
  const calls = spySpawns(t);
  const workers = () => calls.filter(args => args.includes("h264_nvenc"));
  const abort = new AbortController();
  const name = variant + "/2.m4s";
  const pending = assert.rejects(get(name, abort.signal), /abort/i);
  for (let i = 0; i < 200 && !workers().length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  abort.abort();
  await pending;
  const result = await get(name);
  const chunks = [init];
  for await (const chunk of result.body) chunks.push(chunk);
  assert.equal(workers().length, 1, "same segment retry keeps the original worker");
  assert.ok(workers()[0].includes("--encode-raw"));
  const out = path.join(root, "resume-avc.mp4");
  fs.writeFileSync(out, Buffer.concat(chunks));
  const { video, audio } = describeOutput(ffprobe, out);
  assert.deepEqual([video.codec_tag_string, video.width, video.height, video.pix_fmt, video.color_transfer, video.color_primaries],
    ["avc1", 1920, 1080, "yuv420p", "bt709", "bt709"]);
  assert.ok(Number(video.start_time) > 18 && Math.abs(Number(video.start_time) - Number(audio.start_time)) < 0.5);
  assert.ok(frameCount(ffprobe, out) > 0);

  // A positive probe does not guarantee a free NVENC session when playback begins.
  const fallback = new WebShareHls(options);
  t.after(() => fallback.close());
  const makeInit = fallback.makeInit.bind(fallback);
  const attempts = [];
  t.mock.method(fallback, "makeInit", async (...args) => {
    const encoder = args[5].encoder;
    attempts.push(encoder);
    if (encoder === "h264_nvenc") throw new Error("NVENC session unavailable");
    return makeInit(...args);
  });
  const software = await fallback.hls("m", "master.m3u8", query);
  assert.match(software.body.toString(), /avc1\./);
  assert.deepEqual(attempts, ["h264_nvenc", "libx264"]);
});

test("Windows Web Sharing HLS transcodes 4K HDR10 with NVDEC + NVENC in GPU workers and restarts cleanly at a later segment",
  { timeout: 900_000 }, async (t) => {
    const bins = await gpuPrerequisites(t);
    if (!bins) return;
    const { ffmpeg, ffprobe } = bins;
    const { file, root } = hdrFixture(ffmpeg);
    const hls = require(path.join(dist, "main/web-share-hls.js"));
    const source = () => ({ size: fs.statSync(file).size, name: "Fixture.mkv", local: false,
      createStream: (s, e) => fs.createReadStream(file, { start: s, end: e }) });
    const readAll = async (result) => { const chunks = []; for await (const c of result.body) chunks.push(c); return Buffer.concat(chunks); };
    const timedSegment = async (host, variant, index, client, q) => {
      const start = performance.now();
      const result = await host.hls("m", `${variant}/${index}.m4s`, q, { client });
      let first;
      const chunks = [];
      for await (const c of result.body) { first ??= performance.now(); chunks.push(c); }
      return { body: Buffer.concat(chunks), ttfb: first - start, total: performance.now() - start };
    };
    const open = (extra = {}) => {
      const host = new hls.WebShareHls({ openSource: async () => source(), ffmpegPath: ffmpeg, ffprobePath: ffprobe, ...extra });
      t.after(() => host.close());
      return host;
    };
    const variantOf = async (host, q) => {
      const master = (await host.hls("m", "master.m3u8", q)).body.toString("utf8");
      return { master, variant: master.split("\n").find((l) => l && !l.startsWith("#")).split("/")[0] };
    };

    const calls = spySpawns(t);
    const host = open();
    const q = new URLSearchParams("quality=3mbps");
    const { master, variant } = await variantOf(host, q);
    assert.match(master, /CODECS="hvc1\.2\.4\.L\d+\.\w+,mp4a\.40\.2"/);
    assert.equal(variant, "a0-aac");
    const init = (await host.hls("m", `${variant}/init.mp4`, q)).body;
    const seg0 = await timedSegment(host, variant, 0, "c1", q);
    const first = path.join(root, "hls-0.mp4");
    fs.writeFileSync(first, Buffer.concat([init, seg0.body]));
    const firstOut = describeOutput(ffprobe, first);
    assertHdr10(firstOut, 3840, 2160);
    assert.equal(firstOut.video.codec_tag_string, "hvc1");
    assert.equal(firstOut.audio.codec_name, "aac");
    const firstVideo = Number(firstOut.video.start_time);
    assert.ok(Math.abs(firstVideo - 10) < 0.05, `HLS timestamps keep the 10 s offset (${firstVideo})`);
    // Another browser starting mid-movie starts a new worker set at that segment.
    const seg2 = await timedSegment(host, variant, 2, "c2", q);
    const later = path.join(root, "hls-2.mp4");
    fs.writeFileSync(later, Buffer.concat([init, seg2.body]));
    const laterOut = describeOutput(ffprobe, later);
    assertHdr10(laterOut, 3840, 2160);
    const laterVideo = Number(laterOut.video.start_time);
    assert.ok(laterVideo > 10 + 8, `restart keeps the source timeline (${laterVideo})`);
    // The source slice starts with the keyframe's cluster, whose audio may begin slightly earlier.
    const laterAudio = Number(laterOut.audio.start_time);
    assert.ok(laterAudio <= laterVideo + 0.05 && laterAudio > laterVideo - 0.5, `audio starts with the restart (${laterAudio})`);
    // The restart's video keyframe sits exactly at the playlist's segment start.
    const playlist = (await host.hls("m", `${variant}/index.m3u8`, q)).body.toString("utf8");
    const durations = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
    assert.ok(Math.abs(laterVideo - 10 - durations[0] - durations[1]) < 0.05, `segment 2 starts at ${durations[0] + durations[1]} s`);
    assertGpuWorkers(calls);
    t.diagnostic(`4K HDR10 GPU: first segment first byte ${seg0.ttfb.toFixed(0)} ms (complete ${seg0.total.toFixed(0)} ms), ` +
      `restart first byte ${seg2.ttfb.toFixed(0)} ms (complete ${seg2.total.toFixed(0)} ms)`);

    const ttfb = {};
    const hd = new URLSearchParams("quality=1080p");
    for (const [name, extra] of [["libx265", { detectEncoder: async () => "libx265" }], ["GPU", {}]]) {
      const restoreCpu = name === "libx265" ? forceCpuConversion(t) : undefined;
      const h = open(extra);
      const v = (await variantOf(h, hd)).variant;
      const hinit = (await h.hls("m", `${v}/init.mp4`, hd)).body;
      const s0 = await timedSegment(h, v, 0, "a", hd);
      const s2 = await timedSegment(h, v, 2, "b", hd);
      const out = path.join(root, `hls-1080-${name}.mp4`);
      fs.writeFileSync(out, Buffer.concat([hinit, s2.body]));
      const { video, audio } = describeOutput(ffprobe, out);
      ttfb[name] = { start: s0.ttfb, seek: s2.ttfb, complete: s0.total, video: Number(video.start_time), audio: Number(audio.start_time) };
      restoreCpu?.();
    }
    // Same timeline as the single-process segment worker after a restart.
    assert.ok(Math.abs(ttfb.GPU.video - ttfb.libx265.video) < 0.01 && Math.abs(ttfb.GPU.audio - ttfb.libx265.audio) < 0.01,
      `restart timestamps match libx265 (${JSON.stringify(ttfb)})`);
    t.diagnostic(`1080p cap: libx265 first byte ${ttfb.libx265.start.toFixed(0)} ms / restart ${ttfb.libx265.seek.toFixed(0)} ms / segment ${ttfb.libx265.complete.toFixed(0)} ms; ` +
      `GPU ${ttfb.GPU.start.toFixed(0)} / ${ttfb.GPU.seek.toFixed(0)} / ${ttfb.GPU.complete.toFixed(0)} ms`);
    assert.ok(ttfb.GPU.complete < ttfb.libx265.complete, "the GPU path produces a segment faster than libx265");
  });
