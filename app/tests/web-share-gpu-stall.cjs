// A GPU worker that stops responding (seen with the NVIDIA driver) is found and replaced, without a GPU.
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test, after } = require("node:test");
const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { watchGpuStages, startGpuPipeline, GpuStallError } = require(path.join(dist, "main/gpu-encode.js"));
const { WebShareHls } = require(path.join(dist, "main/web-share-hls.js"));
const { startWorker } = require(path.join(dist, "main/web-share-hls-workers.js"));
const { ConversionSlots } = require(path.join(dist, "main/conversion-slots.js"));

const exe = process.platform === "win32" ? ".exe" : "";
const ffmpeg = path.resolve(__dirname, `../resources-bin/ffmpeg${exe}`);
const ffprobe = path.resolve(__dirname, `../resources-bin/ffprobe${exe}`);
const haveFfmpeg = fs.existsSync(ffmpeg) && fs.existsSync(ffprobe);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-gpu-stall-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }));

let movie;
function movieFile() {
  if (movie) return movie;
  movie = path.join(tmpRoot, "movie.mkv");
  childProcess.execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "20", "-vf", "scale=1920:1080",
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a", "copy", movie], { windowsHide: true });
  return movie;
}

test("the stall watch only reports a worker that has input and room for output", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const seconds = (n) => { for (let i = 0; i < n; i += 1) t.mock.timers.tick(1000); };
  const watch = (over) => {
    const state = { bytes: 0, input: true, blocked: false, gone: false, ...over };
    const stalls = [];
    const stop = watchGpuStages([{ role: "GPU encoder", produced: () => state.bytes, hasInput: () => state.input,
      outputBlocked: () => state.blocked, exited: () => state.gone }], (role) => stalls.push(role));
    return { state, stalls, stop };
  };
  const starting = watch({});
  seconds(19);
  assert.deepEqual(starting.stalls, [], "opening CUDA may take a while");
  seconds(1);
  assert.deepEqual(starting.stalls, ["GPU encoder"]);
  seconds(60);
  assert.equal(starting.stalls.length, 1, "reported once");

  const slowSource = watch({ bytes: 10, input: false });
  const pausedViewer = watch({ bytes: 10, blocked: true });
  const finished = watch({ bytes: 10, gone: true });
  seconds(600);
  assert.deepEqual([slowSource, pausedViewer, finished].map((w) => w.stalls.length), [0, 0, 0]);

  pausedViewer.state.blocked = false;
  seconds(7);
  pausedViewer.state.bytes = 20;
  seconds(8);
  assert.equal(pausedViewer.stalls.length, 0, "progress starts the count again");
  seconds(1);
  assert.equal(pausedViewer.stalls.length, 1);

  const stopped = watch({});
  stopped.stop();
  seconds(60);
  assert.equal(stopped.stalls.length, 0);
});

/** Replaces the sandboxed FFmpeg workers with Node scripts, by role. */
function fakeWorkers(t, script) {
  const original = childProcess.spawn;
  const procs = [];
  t.mock.method(childProcess, "spawn", function (_command, args, options) {
    const proc = original.call(this, process.execPath, ["-e", script(args)], options);
    procs.push(proc);
    return proc;
  });
  return procs;
}
const ENDLESS = "const b=Buffer.alloc(65536);(function w(){while(process.stdout.write(b));process.stdout.once('drain',w)})()";
const COPY = "process.stdin.pipe(process.stdout)";
const FIRST_THEN_HANG = "process.stdin.once('data',()=>{process.stdin.pause();process.stdout.write('x')});setInterval(()=>{},1e6)";

const isGpu = (args) => args.includes("nvenc-args");
function zeroCopyPipeline(onStall) {
  return startGpuPipeline({ bin: process.execPath, signal: new AbortController().signal, decoder: "nvdec", zeroCopyGpu: true,
    sourceArgs: [], encoderArgs: ["nvenc-args"], muxerArgs: [], frameBytes: 1, maxFrames: 1, encodedBufferBytes: 65536, onStall });
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done) => { for (let i = 0; i < 400 && !done(); i += 1) await wait(25); assert.ok(done()); };

test("a hung GPU worker fails its pipeline and every process is stopped", { skip: process.platform !== "win32", timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const procs = fakeWorkers(t, (args) => isGpu(args) ? FIRST_THEN_HANG : procs.length === 0 ? ENDLESS : COPY);
  const stalls = [];
  const pipe = zeroCopyPipeline((error) => stalls.push(error));
  pipe.output.resume();
  pipe.input.on("error", () => {});
  await until(() => pipe.progress.encoded > 0 && pipe.progress.demuxed > 1024 * 1024);
  await wait(300);
  for (let i = 0; i < 10; i += 1) t.mock.timers.tick(1000);
  assert.equal(stalls.length, 1);
  assert.ok(stalls[0] instanceof GpuStallError && stalls[0].role === "GPU encoder");
  await Promise.allSettled(pipe.operations);
  assert.equal(pipe.failure(), stalls[0]);
  assert.ok(procs.length === 3 && procs.every((p) => p.exitCode !== null || p.signalCode !== null), "no worker is left");
  pipe.dispose();
});

test("a paused viewer does not look like a hung GPU worker", { skip: process.platform !== "win32", timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const procs = fakeWorkers(t, () => procs.length === 0 ? ENDLESS : COPY);
  const stalls = [];
  const pipe = zeroCopyPipeline((error) => stalls.push(error));
  pipe.input.on("error", () => {});
  let last = -1;
  await until(() => { const same = pipe.progress.encoded > 0 && pipe.progress.encoded === last; last = pipe.progress.encoded; return same; });
  await wait(500);
  for (let i = 0; i < 120; i += 1) t.mock.timers.tick(1000);
  assert.deepEqual(stalls, []);
  const before = pipe.progress.muxed;
  pipe.output.resume();
  await until(() => pipe.progress.muxed > before + 8 * 1024 * 1024);
  pipe.dispose();
  await Promise.allSettled(pipe.operations);
});

/** A Web Share host whose GPU worker sets are fakes: "hang" reports a stall, "ok" converts on the CPU. */
function stallingHost(t, plan, slots) {
  const file = movieFile();
  const started = [];
  const running = new Set();
  const host = new WebShareHls({
    openSource: async () => ({ size: fs.statSync(file).size, name: "movie.mkv", local: true,
      createStream: (start, end) => fs.createReadStream(file, { start, end }) }),
    ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: (bin, args) => ({ command: bin, args, env: process.env, cleanup() {} }),
    detectEncoder: async () => "hevc_nvenc", selectNvdec: async () => "nvdec",
    ...(slots ? { conversions: { slots, countedBy: "playback" } } : {}),
  });
  t.after(() => host.close());
  t.mock.method(host, "gpuWorkers", () => true);
  t.mock.method(host, "startGpuWorker", (moviePlan, _layout, variant, tc) => {
    const kind = plan[started.length] ?? "ok";
    started.push(`${kind}:${tc.hwDecode ?? "cpu"}`);
    let worker;
    if (kind === "ok") {
      worker = startWorker({ command: ffmpeg, args: host.segmentArgs(moviePlan, variant, { ...tc, encoder: "libx265", hwDecode: undefined }),
        env: process.env, cleanup() {} }, "segment");
    } else {
      let exit;
      const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
      proc.stdin.resume();
      worker = { proc, stderr: () => "", exited: new Promise((resolve) => { exit = resolve; }), kill: () => { setTimeout(() => exit(null), 50); },
        stalled: wait(100).then(() => { worker.kill(); return new GpuStallError("GPU encoder"); }) };
    }
    running.add(worker);
    void worker.exited.then(() => running.delete(worker));
    return worker;
  });
  return { host, started, running };
}
const query = new URLSearchParams("quality=720p");
async function readBody(result) {
  const chunks = [];
  for await (const chunk of result.body) chunks.push(chunk);
  return Buffer.concat(chunks);
}
const variantOf = async (host) => (await host.hls("m", "master.m3u8", query)).body.toString().split("\n").find((l) => l && !l.startsWith("#")).split("/")[0];

test("a stalled conversion is retried once as it was, then with CPU decoding, and gives its slot back", { skip: !haveFfmpeg, timeout: 30_000 }, async (t) => {
  const slots = new ConversionSlots(() => 1);
  // The first worker makes the init segment.
  const { host, started, running } = stallingHost(t, ["ok", "hang", "hang", "ok"], slots);
  const variant = await variantOf(host);
  const [segment, joined] = await Promise.all([0, 0].map(() => host.hls("m", `${variant}/0.m4s`, query, { client: "tab" }).then(readBody)));
  assert.equal(segment.toString("latin1", 4, 8), "moof");
  assert.deepEqual(joined, segment, "a second request for the same segment shares the recovery");
  assert.deepEqual(started, ["ok:nvdec", "hang:nvdec", "hang:nvdec", "ok:cpu"]);
  assert.equal(slots.active, 1, "one slot for the one conversion that runs");
  host.close();
  await until(() => running.size === 0 && slots.active === 0);
});

test("a conversion that keeps stalling fails instead of restarting forever", { skip: !haveFfmpeg, timeout: 30_000 }, async (t) => {
  const { host, started, running } = stallingHost(t, ["ok", "hang", "hang", "hang", "hang", "hang"]);
  const variant = await variantOf(host);
  await assert.rejects(host.hls("m", `${variant}/0.m4s`, query, { client: "tab" }), GpuStallError);
  assert.equal(started.length, 4, "three attempts after the init");
  await until(() => running.size === 0);
});

test("a stall while making the init segment is retried too", { skip: !haveFfmpeg, timeout: 30_000 }, async (t) => {
  const { host, started, running } = stallingHost(t, ["hang", "ok"]);
  assert.match(await variantOf(host), /^a0/);
  assert.deepEqual(started, ["hang:nvdec", "ok:nvdec"]);
  await until(() => running.size === 0);
  const twice = stallingHost(t, ["hang", "hang", "ok"]);
  await variantOf(twice.host);
  assert.deepEqual(twice.started, ["hang:nvdec", "hang:nvdec", "ok:cpu"]);
  const always = stallingHost(t, ["hang", "hang", "hang", "hang"]);
  await assert.rejects(variantOf(always.host), GpuStallError);
  assert.equal(always.started.length, 3);
});

test("TV Sharing answers a stalled request with a new worker set", { skip: process.platform !== "win32", timeout: 30_000 }, async (t) => {
  const live = require(path.join(dist, "main/live-transcode.js"));
  const gpuLive = require(path.join(dist, "main/gpu-live.js"));
  const nvdec = require(path.join(dist, "main/nvdec.js"));
  const { DlnaProxy } = require(path.join(dist, "main/dlna-proxy.js"));
  const file = fs.readFileSync(DEV_VIDEO_FIXTURE);
  const upstream = http.createServer((_req, res) => { res.writeHead(200, { "Content-Length": file.length }); res.end(file); });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const probe = { durationSec: 60, bitrateMbps: 50, videoCodec: "hevc", pixelFormat: "yuv420p10le", is10Bit: true, width: 3840, height: 2160,
    isHdr: true, hasDynamicHdr: false, frameRate: 24, frameRateRational: "24/1", audioCodec: "ac3", audioChannels: 6 };
  t.mock.method(live, "probeLiveMedia", async () => probe);
  t.mock.method(live, "selectLiveTranscodeEncoder", async () => "hevc_nvenc");
  t.mock.method(live, "liveBurnInCodecs", async () => new Set());
  t.mock.method(nvdec, "selectNvdecDecode", async () => "nvdec");
  const decoders = [];
  let hangs = 2;
  t.mock.method(gpuLive, "startDlnaGpuTranscode", (o) => {
    decoders.push(o.decoder);
    const proc = Object.create(gpuLive.LiveGpuTranscode.prototype);
    EventEmitter.call(proc);
    const stalls = hangs-- > 0;
    Object.assign(proc, { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, killed: false, diagnostics: () => "",
      nvdecStartupFailed: () => false, kill: () => { proc.killed = true; return true; } });
    proc.stdin.resume();
    setTimeout(() => {
      if (stalls) proc.stall = new GpuStallError("GPU encoder");
      else proc.stdout.end("converted");
      setTimeout(() => { proc.exitCode = stalls ? 1 : 0; proc.emit("close", proc.exitCode); }, 50);
    }, 50);
    return proc;
  });
  const slots = new ConversionSlots(() => 1);
  const proxy = new DlnaProxy({ bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.address().port, ffmpegBin: ffmpeg, ffprobeBin: ffprobe,
    disableSsdp: true, maxBitrateMbps: 10, maxResolution: 0, conversions: slots,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} } });
  const port = await proxy.start();
  t.after(() => proxy.stop());
  const response = await new Promise((resolve, reject) => http.get({ hostname: "127.0.0.1", port, path: "/r/Movies/Fixture.mp4", agent: false }, resolve).on("error", reject));
  assert.equal(response.statusCode, 200);
  assert.equal((await readBody({ body: response })).toString(), "converted");
  assert.deepEqual(decoders, ["nvdec", "nvdec", "cpu"]);
  await until(() => slots.active === 0);
});
