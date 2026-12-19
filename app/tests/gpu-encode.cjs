const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable, Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { pipeValidatedRawFrames, gpuVideoGeometry, canEncodeRawNvenc, encodeWithGpu } = require(path.join(dist, "main/gpu-encode.js"));

test("GPU broker forwards only complete, bounded raw frames", async () => {
  const output = [];
  const forward = chunks => pipeValidatedRawFrames(Readable.from(chunks), new Writable({
    write(chunk, _encoding, done) {
      setImmediate(() => {
        output.push(Buffer.from(chunk));
        done();
      });
    },
  }), 12, 3, new AbortController().signal);
  const chunks = [Buffer.alloc(7, 1), Buffer.alloc(17, 2), Buffer.alloc(12, 3)];
  await forward(chunks);
  assert.deepEqual(output.map(frame => frame.length), [12, 12, 12]);
  assert.deepEqual(Buffer.concat(output), Buffer.concat(chunks));
  await assert.rejects(forward([]), /empty/);
  await assert.rejects(forward([Buffer.alloc(13)]), /incomplete/);
  await assert.rejects(forward([Buffer.alloc(48)]), /frame limit/);
});

test("GPU geometry requires supported dimensions and frame rates", () => {
  const streams = { duration: 10, video: [{ width: 3840, height: 2160, frameRate: 24, is10Bit: true }], audio: [], subtitles: [] };
  assert.equal(gpuVideoGeometry(streams).frameBytes, 3840 * 2160 * 3);
  assert.equal(gpuVideoGeometry({ ...streams, video: [{ ...streams.video[0], sampleAspectRatio: 2 }] }), null);
  assert.equal(gpuVideoGeometry({ ...streams, video: [{ ...streams.video[0], frameRate: 240 }] }), null);
});

/** Streamed output must end with the Cues Lumex appends, since FFmpeg cannot index a pipe. */
function assertAppendedCues(file) {
  const { matroskaAppendedCues, matroskaIndexLayout } = require(path.join(dist, "main/matroska.js"));
  const data = fs.readFileSync(file);
  const layout = matroskaIndexLayout(data.subarray(0, 64 * 1024), true);
  assert.ok(layout, "streamed Matroska has an unknown-size Segment without Cues in its header");
  const tailStart = Math.max(0, data.length - 16 * 1024);
  const cues = matroskaAppendedCues(data.subarray(tailStart), tailStart, layout.segmentData);
  assert.ok(cues !== undefined, "the streamed upload ends with a SeekHead that names appended Cues");
  assert.equal(data.readUInt32BE(layout.segmentData + cues), 0x1c53bb6b);
}

test("Windows isolated GPU Deep Clean preserves HDR, audio, subtitles and finishes streamed output", {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const config = require(path.join(dist, "main/config.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || config.findFfmpeg();
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || config.findFfprobe();
  if (!ffmpeg || !ffprobe || !await canEncodeRawNvenc(ffmpeg)) {
    if (process.env.LUMEX_REQUIRE_GPU === "1") assert.fail("A working isolated NVIDIA encoder is required");
    return t.skip("NVIDIA hardware encoding is unavailable");
  }
  const { DEV_VIDEO_FIXTURE, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-gpu-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "source.mkv");
  const subMkv = path.join(root, "sub.mkv");
  fs.writeFileSync(subMkv, buildSubtitleMkv([
    { codecId: "S_TEXT/UTF8", language: "eng", cues: [{ startMs: 250, durationMs: 1000, text: "GPU subtitle fixture" }] },
  ]));
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", subMkv, "-t", "2",
    "-map", "0:v:0", "-map", "0:a:0", "-map", "0:a:0", "-map", "1:s:0",
    "-vf", "fps=24,scale=320:180",
    "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
    "-x265-params", "pools=none:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
    "-c:a", "aac", "-c:s", "copy", "-metadata:s:s:0", "language=eng", "-metadata", "title=must be removed", source],
    { windowsHide: true, timeout: 15_000 });
  const handle = await fs.promises.open(source, "r");
  const { probeRemuxStreams } = require(path.join(dist, "main/remux-input.js"));
  const streams = await probeRemuxStreams(ffprobe, handle, AbortSignal.timeout(10_000));
  await handle.close();
  const { remuxToStream } = require(path.join(dist, "main/remux.js"));
  for (const local of [true, false]) {
    const output = path.join(root, `${local ? "local" : "stream"}.mkv`);
    const input = local ? { localPath: source } : { body: Readable.toWeb(fs.createReadStream(source)), contentLength: fs.statSync(source).size };
    const selected = [];
    await remuxToStream({ filename: "source.mkv", ...input }, async (body, signal) => {
      await pipeline(Readable.fromWeb(body), fs.createWriteStream(output), { signal });
    }, { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, timeoutMs: 20_000, onEncoder: encoder => selected.push(encoder) });
    assert.deepEqual(selected, ["hevc_nvenc"]);
    assertAppendedCues(output);
    const result = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", output], {encoding:"utf8", windowsHide:true}));
    assert.deepEqual(result.streams.map(s => s.codec_type), ["video", "audio", "audio", "subtitle"]);
    assert.equal(result.streams[0].codec_name, "hevc");
    assert.equal(result.streams[0].pix_fmt, "yuv420p10le");
    assert.equal(result.streams[0].color_transfer, "smpte2084");
    assert.equal(result.streams[0].color_primaries, "bt2020");
    assert.equal(result.streams[3].tags.language, "eng");
    assert.equal(result.format.tags.title, undefined);
    assert.ok(Number(result.format.duration) >= 1.9 && Number(result.format.duration) < 2.2);
    const text = execFileSync(ffmpeg, ["-v", "error", "-i", output, "-map", "0:s:0", "-f", "srt", "pipe:1"], {encoding:"utf8", windowsHide:true});
    assert.match(text, /GPU subtitle fixture/);
    execFileSync(ffmpeg, ["-v", "error", "-xerror", "-ss", "1", "-i", output, "-frames:v", "1", "-c:v", "rawvideo", "-an", "-f", "null", "-"], {windowsHide:true,timeout:10_000});
  }
  await assert.rejects(encodeWithGpu({ bin: ffmpeg, streams, body: Readable.toWeb(fs.createReadStream(source)),
    inputBytes: fs.statSync(source).size, outputLimit: 512, signal: AbortSignal.timeout(15_000),
    consume: async body => { for await (const _chunk of body) {} },
  }), /size limit/);
  const cancelled = new AbortController();
  await assert.rejects(encodeWithGpu({ bin: ffmpeg, streams, body: Readable.toWeb(fs.createReadStream(source)),
    inputBytes: fs.statSync(source).size, outputLimit: 64 * 1024 * 1024, signal: cancelled.signal,
    consume: async body => {
      const reader = body.getReader();
      await reader.read();
      cancelled.abort(new Error("cancel GPU fixture"));
      while (!(await reader.read()).done) {}
    },
  }), /cancel GPU fixture/);

  // Force a real worker failure after the hardware probe, with the strict decoder/muxer still running.
  const Module = require("node:module");
  const gpuFile = path.join(dist, "main/gpu-encode.js");
  const failedGpu = new Module(gpuFile, module);
  failedGpu.filename = gpuFile;
  failedGpu.paths = Module._nodeModulePaths(path.dirname(gpuFile));
  failedGpu.require = id => id === "node:child_process" ? {
    ...require("node:child_process"),
    spawn(bin, args, options) {
      if (args[0] === "--encode-raw") return require("node:child_process").spawn(process.execPath,
        ["-e", 'process.stdin.resume(); setTimeout(() => process.exit(1), 100);'], options);
      return require("node:child_process").spawn(bin, args, options);
    },
  } : Module.prototype.require.call(failedGpu, id);
  failedGpu._compile(fs.readFileSync(gpuFile, "utf8"), gpuFile);
  const remuxFile = path.join(dist, "main/remux.js");
  const remux = new Module(remuxFile, module);
  remux.filename = remuxFile;
  remux.paths = Module._nodeModulePaths(path.dirname(remuxFile));
  remux.require = id => id === "./gpu-encode" ? { ...failedGpu.exports, canEncodeRawNvenc: async () => true }
    : Module.prototype.require.call(remux, id);
  remux._compile(fs.readFileSync(remuxFile, "utf8"), remuxFile);
  const selected = [];
  const recovered = path.join(root, "software-retry.mkv");
  await remux.exports.remuxToStaging({ filename: "source.mkv", localPath: source }, recovered,
    { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, softwareEncoderFallback: true, timeoutMs: 20_000, onEncoder: encoder => selected.push(encoder) });
  assert.deepEqual(selected, ["hevc_nvenc", "libx265"]);
  // Production (no softwareEncoderFallback) must fail instead of retrying in software.
  selected.length = 0;
  const noRetry = path.join(root, "no-retry.mkv");
  await assert.rejects(remux.exports.remuxToStaging({ filename: "source.mkv", localPath: source }, noRetry,
    { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, timeoutMs: 20_000, onEncoder: encoder => selected.push(encoder) }),
  /stays Cleaned/);
  assert.deepEqual(selected, ["hevc_nvenc"]);
  assert.equal(fs.existsSync(noRetry), false);

  // The muxer opens video before audio/subtitles. A late first subtitle must not
  // deadlock the shared decoder against the GPU's encoded-video pipe.
  const delayed = path.join(root, "delayed-subtitle.mkv");
  fs.writeFileSync(subMkv, buildSubtitleMkv([
    { codecId: "S_TEXT/UTF8", cues: [{ startMs: 12000, durationMs: 1000, text: "Late startup subtitle" }] },
  ]));
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE,
    "-itsoffset", "4", "-i", DEV_VIDEO_FIXTURE,
    "-i", subMkv, "-t", "16", "-map", "0:v:0", "-map", "0:a:0", "-map", "1:a:0", "-map", "2:s:0",
    "-vf", "fps=24,scale=640:360",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "copy", delayed],
    { windowsHide: true, timeout: 25_000 });
  const delayedOutput = path.join(root, "delayed-output.mkv");
  const delayedEncoders = [];
  await remuxToStream({ filename: "delayed.mkv", body: Readable.toWeb(fs.createReadStream(delayed)), contentLength: fs.statSync(delayed).size },
    async (body, signal) => pipeline(Readable.fromWeb(body), fs.createWriteStream(delayedOutput), { signal }),
    { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, timeoutMs: 20_000, onEncoder: encoder => delayedEncoders.push(encoder) });
  assert.deepEqual(delayedEncoders, ["hevc_nvenc"]);
  const delayedProbe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-count_packets", "-show_streams", "-of", "json", delayedOutput],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
  assert.equal(Number(delayedProbe.streams[0].nb_read_packets), 16 * 24, "Every video frame must reach the final muxer");
  assert.ok(Number(delayedProbe.streams[2].start_time) > 3.9 && Number(delayedProbe.streams[2].start_time) < 4.2,
    "Delayed audio must retain its source timing");
  assert.match(execFileSync(ffmpeg, ["-v", "error", "-i", delayedOutput, "-map", "0:s:0", "-f", "srt", "pipe:1"],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 }), /00:00:12[,.]\d+ --> 00:00:13[,.]\d+[\s\S]*Late startup subtitle/);
});

test("Windows custom downloads request NVDEC only on the primary supported stream and require hardware frames", () => {
  const { windowsVideoDecodeArgs, windowsVideoDemuxArgs } = require(path.join(dist, "main/gpu-encode.js"));
  const { REMUX_FORMATS } = require(path.join(dist, "main/remux-input.js"));
  const v = { ordinal: 1, width: 3840, height: 2160, frameRate: 24, is10Bit: true, codec: "hevc", pixelFormat: "yuv420p10le" };
  const streams = { duration: 10, video: [v], audio: [], subtitles: [] };
  const quality = { resolution: "source", videoKbps: 30000 };
  // The strict demuxer parses the movie and copies only the selected video stream into Matroska.
  const demux = windowsVideoDemuxArgs(streams, quality);
  assert.equal(demux[demux.indexOf("-format_whitelist") + 1], REMUX_FORMATS);
  assert.deepEqual(demux.slice(demux.indexOf("-i"), demux.indexOf("-c:v") + 2),
    ["-i", "pipe:0", "-map", "0:v:1", "-an", "-sn", "-c:v", "copy"]);
  assert.ok(!demux.includes("cuda"));
  assert.equal(demux.at(-1), "matroska");
  // The --nvdec worker reads only that one-stream Matroska, never the movie's own container.
  const args = windowsVideoDecodeArgs(streams, quality, false, true);
  assert.deepEqual(args.slice(args.indexOf("-hwaccel:v:0"), args.indexOf("-map") + 2),
    ["-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda", "-i", "pipe:0", "-map", "0:v:0"]);
  assert.equal(args[args.indexOf("-format_whitelist") + 1], "matroska");
  assert.equal(args[args.indexOf("-max_streams") + 1], "1");
  assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "pipe");
  assert.ok(args.includes("hwdownload,format=p010le,fps=24:start_time=0,pad=3840:2160"));
  assert.equal(args.at(-1), "rawvideo");
  const avc = { ...v, codec: "h264", is10Bit: false, pixelFormat: "yuv420p" };
  const scaled = windowsVideoDecodeArgs({ ...streams, video: [avc] }, { ...quality, resolution: "1080p" }, false, true);
  assert.ok(scaled.includes("hwdownload,format=nv12,fps=24:start_time=0,scale=1920:1080:flags=lanczos"));
  assert.equal(scaled[scaled.indexOf("-filter_threads") + 1], "3");
  for (const [q, local] of [[quality, true], [undefined, false], [undefined, true]]) {
    assert.throws(() => windowsVideoDecodeArgs(streams, q, local, true), /Unsupported hardware/);
    if (!local) assert.throws(() => windowsVideoDemuxArgs(streams, q), /Unsupported hardware/);
    const cpu = windowsVideoDecodeArgs(streams, q, local, false);
    assert.ok(!cpu.includes("cuda"));
    assert.equal(cpu[cpu.indexOf("-format_whitelist") + 1], REMUX_FORMATS);
    assert.equal(cpu[cpu.indexOf("-map") + 1], "0:v:1");
    assert.equal(cpu[cpu.indexOf("-threads") + 1], "0");
  }
  for (const change of [{ codec: "av1" }, { codec: "h264" }, { pixelFormat: "yuv422p10le" }, { width: 3839 }]) {
    assert.throws(() => windowsVideoDecodeArgs({ ...streams, video: [{ ...v, ...change }] }, quality, false, true),
      /Unsupported hardware/);
  }
});

test("NVDEC trial runs strict demux -> --nvdec decode and requires one exact raw frame, a successful exit and a live caller", async t => {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const { tryNvdec } = require(path.join(dist, "main/gpu-encode.js"));
  const input = require(path.join(dist, "main/remux-input.js"));
  const video = { ordinal: 0, width: 256, height: 128, frameRate: 24, is10Bit: false, codec: "h264", pixelFormat: "yuv420p" };
  const streams = { duration: 5, video: [video], audio: [], subtitles: [] };
  const frame = gpuVideoGeometry(streams).frameBytes;
  const prefix = Buffer.from("bounded");
  const quality = { resolution: "1080p", videoKbps: 5000 };
  const controller = new AbortController();
  let bytes, code, killed = 0, cleanups = 0, cancel = false;
  t.mock.method(input, "launchRemuxTool", (bin, args) => {
    assert.ok(!args.includes("cuda"), "the strict demuxer never loads CUDA");
    assert.equal(args[args.indexOf("-c:v") + 1], "copy");
    assert.equal(args.at(-1), "pipe:1");
    return { command: "sandbox", args: ["--remux", bin, ...args], cleanup: () => cleanups++ };
  });
  t.mock.method(input, "launchNvdecTool", (bin, args) => {
    assert.equal(args[args.indexOf("-frames:v") + 1], "1");
    assert.equal(args[args.indexOf("-format_whitelist") + 1], "matroska");
    assert.equal(args.at(-1), "pipe:1");
    return { command: "sandbox", args: ["--nvdec", bin, ...args], cleanup: () => cleanups++ };
  });
  t.mock.method(require("node:child_process"), "spawn", (command, args, opts) => {
    assert.equal(command, "sandbox");
    assert.deepEqual(opts.stdio, ["pipe", "pipe", "ignore"]);
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      exitCode: null, signalCode: null, kill() { if (args[0] === "--nvdec") killed++; } });
    if (args[0] === "--remux") {
      // Demuxer: forward the probe prefix as its "video-only Matroska".
      proc.stdin.once("data", chunk => {
        assert.deepEqual(chunk, prefix);
        proc.stdout.end(Buffer.from("demuxed"));
      });
      return proc;
    }
    assert.equal(args[0], "--nvdec");
    proc.stdin.once("data", chunk => {
      assert.deepEqual(chunk, Buffer.from("demuxed"));
      queueMicrotask(() => {
        if (cancel) controller.abort(new Error("cancel trial"));
        proc.stdout.write(Buffer.alloc(10));
        proc.stdout.end(Buffer.alloc(bytes - 10));
        proc.emit("close", code);
      });
    });
    return proc;
  });
  const trial = () => tryNvdec("ffmpeg", prefix, streams, quality, controller.signal);
  for (const [length, status, expected] of [[frame, 0, true], [frame - 1, 0, false], [frame + 1, 0, false],
    [frame, 125, false], [frame, null, false]]) {
    bytes = length;
    code = status;
    assert.equal(await trial(), expected);
  }
  assert.equal(killed, 1);
  assert.equal(await tryNvdec("ffmpeg", Buffer.alloc(input.PROBE_PREFIX_BYTES + 1), streams, quality, controller.signal), false);
  cancel = true;
  await assert.rejects(trial(), /cancel trial/);
  assert.equal(cleanups, 12);
});

test("live sharing GPU plan: square-pixel ≤60 fps video only, exact frame rate, decoder-side scaling", () => {
  const { liveGpuVideoPlan } = require(path.join(dist, "main/gpu-live.js"));
  const uhd = { width: 3840, height: 2160, is10Bit: true, frameRate: 23.976, frameRateRational: "24000/1001", sampleAspectRatio: 1, colorRange: "tv" };
  assert.deepEqual(liveGpuVideoPlan(uhd, 0, "lanczos"), {
    geometry: { width: 3840, height: 2160, fps: 24000 / 1001, rate: "24000/1001", pixelFormat: "p010le", frameBytes: 3840 * 2160 * 3 },
    filter: "",
  });
  assert.deepEqual(liveGpuVideoPlan({ ...uhd, is10Bit: false }, 1080, "fast_bilinear"), {
    geometry: { width: 1920, height: 1080, fps: 24000 / 1001, rate: "24000/1001", pixelFormat: "nv12", frameBytes: 1920 * 1080 * 1.5 },
    filter: "scale=1920:1080:flags=fast_bilinear:in_range=tv:out_range=tv",
  });
  // Without a rational the NTSC rates are still exact.
  assert.equal(liveGpuVideoPlan({ ...uhd, frameRateRational: undefined, frameRate: 29.97 }, 0, "lanczos").geometry.rate, "30000/1001");
  for (const change of [{ sampleAspectRatio: 4 / 3 }, { width: 7680, height: 4320 }, { frameRateRational: "120/1" }, { width: 3839 },
    { frameRate: undefined, frameRateRational: undefined }, { width: 0 }]) {
    assert.equal(liveGpuVideoPlan({ ...uhd, ...change }, 0, "lanczos"), null, JSON.stringify(change));
  }
});

test("HDR10 mastering display and content light level come only from validated first-frame side data", () => {
  const { hdr10MetadataFromProbeFrames, hdr10MetadataFromSideData } = require(path.join(dist, "main/hdr10-metadata.js"));
  const mastering = { side_data_type: "Mastering display metadata", red_x: "34000/50000", red_y: "16000/50000",
    green_x: "13250/50000", green_y: "34500/50000", blue_x: "7500/50000", blue_y: "3000/50000",
    white_point_x: "15635/50000", white_point_y: "16450/50000", min_luminance: "50/10000", max_luminance: "10000000/10000" };
  const cll = { side_data_type: "Content light level metadata", max_content: 1000, max_average: 400 };
  assert.deepEqual(hdr10MetadataFromProbeFrames([{ media_type: "audio" }, { media_type: "video", side_data_list: [mastering, cll] }]), {
    masteringDisplay: "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50)",
    contentLight: "1000,400",
  });
  assert.equal(hdr10MetadataFromSideData([{ ...mastering, red_x: "2/1" }, { ...cll, max_content: 70000 }]), undefined);
  assert.equal(hdr10MetadataFromSideData([{ ...mastering, max_luminance: "x;-y" }]), undefined);
  assert.equal(hdr10MetadataFromProbeFrames(undefined), undefined);
});

/** Start a live GPU transcode with fake workers; return each worker's sandbox mode and FFmpeg args. */
function captureLiveWorkers(t, start) {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const sandbox = require(path.join(dist, "main/windows-media-sandbox.js"));
  const input = require(path.join(dist, "main/remux-input.js"));
  const workers = [];
  const fake = (mode) => (bin, args) => ({ command: "sandbox", args: [mode, bin, ...args], env: {}, cleanup() {} });
  t.mock.method(input, "launchRemuxTool", fake("--remux"));
  t.mock.method(input, "launchNvdecTool", fake("--nvdec"));
  t.mock.method(sandbox, "prepareWindowsMediaSandbox", fake("--raw"));
  t.mock.method(require("node:child_process"), "spawn", (_command, args, opts) => {
    const stdio = opts.stdio.map((kind) => kind === "pipe" ? new PassThrough() : null);
    const proc = Object.assign(new EventEmitter(), { stdin: stdio[0], stdout: stdio[1], stderr: stdio[2], stdio,
      exitCode: null, signalCode: null, kill() { proc.signalCode = "SIGKILL"; proc.emit("exit", null, "SIGKILL"); proc.emit("close", null, "SIGKILL"); } });
    opts.signal?.addEventListener("abort", () => proc.kill(), { once: true });
    workers.push({ mode: args[0], args: args.slice(args.indexOf("ffmpeg") + 1), stdio: opts.stdio.length });
    return proc;
  });
  const transcode = start();
  transcode.kill();
  return workers;
}

const HDR_PROBE = { durationSec: 600, bitrateMbps: 60, videoCodec: "hevc", pixelFormat: "yuv420p10le", is10Bit: true, isHdr: true,
  hasDynamicHdr: false, width: 3840, height: 2160, colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc",
  colorRange: "tv", frameRate: 24000 / 1001, frameRateRational: "24000/1001", sampleAspectRatio: 1,
  hdr10: { masteringDisplay: "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50)", contentLight: "1000,400" },
  audioCodec: "dts", audioChannels: 6 };

test("Windows TV Sharing GPU transcode: strict demux + AC3 sidecar, --nvdec video only, raw NVENC with HDR10, strict MPEG-TS mux", (t) => {
  const live = require(path.join(dist, "main/gpu-live.js"));
  const video = live.liveGpuVideoPlan(live.liveVideoFromDlnaProbe(HDR_PROBE), 1080, "lanczos");
  const workers = captureLiveWorkers(t, () => live.startDlnaGpuTranscode({
    bin: "ffmpeg", probe: HDR_PROBE, video, decoder: "nvdec", maxBitrateMbps: 40, startSec: 2.5, outputTsOffsetSec: 602.5 }));
  assert.deepEqual(workers.map((w) => [w.mode, w.stdio]), [["--remux-pipe", 4], ["--nvdec", 3], ["--encode-raw", 3], ["--remux-pipe", 4]]);
  const [demux, nvdec, encoder, muxer] = workers.map((w) => w.args);
  // Strict demuxer: the movie, video copy on pipe:1, DTS -> AC3 5.1 trimmed to the seek on pipe:3.
  assert.equal(demux[demux.indexOf("-format_whitelist") + 1], "matroska,webm,mov,avi,asf,mpegts");
  assert.ok(!demux.includes("-xerror") && !demux.includes("-copyts") && !demux.includes("cuda"));
  assert.deepEqual(demux.slice(demux.indexOf("-map"), demux.indexOf("pipe:1") + 1),
    ["-map", "0:v:0", "-an", "-sn", "-c:v", "copy", "-map_metadata", "-1", "-map_chapters", "-1",
      "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:1"]);
  assert.deepEqual(demux.slice(demux.indexOf("pipe:1") + 1), ["-map", "0:a:0", "-ss", "2.500", "-c:a", "ac3", "-ac", "6", "-b:a", "640k",
    "-vn", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1", "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:3"]);
  // NVDEC worker: only that one-stream Matroska, hardware frames required, frame grid from the seek, scaled before the pipe.
  assert.deepEqual(nvdec.slice(nvdec.indexOf("-max_streams"), nvdec.indexOf("-i") + 2), ["-max_streams", "1", "-threads", "1", "-copyts",
    "-protocol_whitelist", "pipe", "-format_whitelist", "matroska", "-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda", "-i", "pipe:0"]);
  assert.equal(nvdec[nvdec.indexOf("-vf") + 1], "hwdownload,format=p010le,fps=24000/1001:start_time=2.5,scale=1920:1080:flags=lanczos:in_range=tv:out_range=tv");
  assert.deepEqual(nvdec.slice(-7), ["-threads:v", "1", "-fps_mode:v", "passthrough", "-f", "rawvideo", "pipe:1"]);
  // NVENC worker: raw frames only, HDR10 SEI from input options, VUI tags, no B-frames.
  assert.deepEqual(encoder.slice(encoder.indexOf("-protocol_whitelist"), encoder.indexOf("-i") + 2), ["-protocol_whitelist", "pipe",
    "-format_whitelist", "rawvideo", "-f", "rawvideo", "-pixel_format", "p010le", "-video_size", "1920x1080", "-framerate", "24000/1001",
    "-mastering_display", HDR_PROBE.hdr10.masteringDisplay, "-content_light", "1000,400", "-i", "pipe:0"]);
  assert.deepEqual(encoder.slice(encoder.indexOf("-i") + 2, encoder.indexOf("-map_metadata")), ["-map", "0:v:0",
    "-vf", "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv", "-filter_threads", "1",
    "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-b:v", "32M", "-maxrate", "40M", "-bufsize", "80M", "-g", "48",
    "-bf", "0", "-surfaces", "8", "-rc-lookahead", "0", "-profile:v", "main10", "-pix_fmt", "p010le",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv"]);
  // Strict muxer: our own Matroska inputs, TV clock continues at the seek point.
  assert.ok(muxer.includes("-copyts") && !muxer.includes("-itsoffset"));
  assert.deepEqual(muxer.slice(muxer.indexOf("-map")), ["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-map_metadata", "-1",
    "-map_chapters", "-1", "-flush_packets", "1", "-output_ts_offset", "602.500", "-f", "mpegts", "pipe:1"]);
  assert.deepEqual(muxer.filter((a) => a === "-format_whitelist").length, 2);
});

test("Windows TV Sharing unscaled NVDEC GPU transcode uses 3-worker zero-copy CUDA->NVENC with -tier high above 40 Mbps", (t) => {
  const live = require(path.join(dist, "main/gpu-live.js"));
  const video = live.liveGpuVideoPlan(live.liveVideoFromDlnaProbe(HDR_PROBE), 0, "lanczos");
  const workers = captureLiveWorkers(t, () => live.startDlnaGpuTranscode({
    bin: "ffmpeg", probe: HDR_PROBE, video, decoder: "nvdec", maxBitrateMbps: 66, pacedCeiling: true, startSec: 2.5, outputTsOffsetSec: 602.5 }));
  assert.deepEqual(workers.map((w) => [w.mode, w.stdio]), [["--remux-pipe", 4], ["--encode-raw", 3], ["--remux-pipe", 4]]);
  const [demux, gpu, muxer] = workers.map((w) => w.args);
  assert.equal(demux[demux.indexOf("-format_whitelist") + 1], "matroska,webm,mov,avi,asf,mpegts");
  assert.ok(!demux.includes("cuda"));
  assert.deepEqual(gpu.slice(gpu.indexOf("-protocol_whitelist"), gpu.indexOf("-i") + 2), ["-protocol_whitelist", "pipe",
    "-format_whitelist", "matroska", "-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda", "-i", "pipe:0"]);
  assert.deepEqual(gpu.slice(gpu.indexOf("-i") + 2, gpu.indexOf("-map_metadata")), ["-ss", "2.500", "-map", "0:v:0", "-an", "-sn",
    "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-b:v", "53M", "-maxrate", "59M", "-bufsize", "118M",
    "-g", "48", "-bf", "0", "-surfaces", "8", "-rc-lookahead", "0", "-profile:v", "main10", "-tier", "high",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv"]);
  assert.ok(!gpu.includes("-pix_fmt") && !gpu.includes("hwdownload"));
  assert.deepEqual(muxer.slice(muxer.indexOf("-map")), ["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-map_metadata", "-1",
    "-map_chapters", "-1", "-flush_packets", "1", "-output_ts_offset", "602.500", "-f", "mpegts", "pipe:1"]);
});

test("Windows Web Sharing GPU transcode keeps source timestamps: CPU decode from the segment keyframe, muxer offsets the NVENC video", (t) => {
  const hls = require(path.join(dist, "main/web-share-hls.js"));
  const live = require(path.join(dist, "main/gpu-live.js"));
  const source = { ...live.liveVideoFromDlnaProbe(HDR_PROBE), hdr10: undefined, is10Bit: false, colorPrimaries: undefined, colorTransfer: undefined, colorSpace: undefined };
  const gpu = live.liveGpuVideoPlan(source, 0, "fast_bilinear");
  const workers = captureLiveWorkers(t, () => hls.startHlsGpuTranscode({ bin: "ffmpeg", video: source,
    transcode: { encoder: "hevc_nvenc", maxBitrateMbps: 0, maxResolution: 0, scale: false, is10Bit: false, gpu },
    audio: { ordinal: 1, mode: "aac", aacChannels: 6 }, startSec: 48.048, durationSec: 600 }));
  assert.deepEqual(workers.map((w) => [w.mode, w.stdio]), [["--remux-pipe", 4], ["--encode-raw", 3], ["--remux-pipe", 4]]);
  const [decoder, encoder, muxer] = workers.map((w) => w.args);
  assert.deepEqual(decoder.slice(decoder.indexOf("-copyts"), decoder.indexOf("-i") + 2), ["-copyts", "-protocol_whitelist", "pipe",
    "-format_whitelist", "matroska,webm", "-f", "matroska", "-i", "pipe:0"]);
  assert.equal(decoder[decoder.indexOf("-vf") + 1], "fps=24000/1001:start_time=48.048");
  assert.equal(decoder[decoder.indexOf("-threads") + 1], "0");
  assert.deepEqual(decoder.slice(decoder.indexOf("pipe:1") + 1, decoder.indexOf("-vn")), ["-map", "0:a:1", "-c:a", "aac", "-ac", "6", "-b:a", "384k"]);
  assert.ok(!encoder.includes("-mastering_display"));
  assert.deepEqual(encoder.slice(encoder.indexOf("-rc"), encoder.indexOf("-g")), ["-rc", "vbr", "-cq", "23", "-b:v", "0"]);
  assert.deepEqual(encoder.slice(encoder.indexOf("-profile:v"), encoder.indexOf("-profile:v") + 4), ["-profile:v", "main", "-pix_fmt", "nv12"]);
  assert.deepEqual(muxer.slice(muxer.indexOf("-itsoffset"), muxer.indexOf("-itsoffset") + 4), ["-itsoffset", "48.048000", "-i", "pipe:0"]);
  assert.deepEqual(muxer.slice(muxer.indexOf("-tag:v")), ["-tag:v", "hvc1", "-avoid_negative_ts", "disabled", "-output_ts_offset", "10",
    "-video_track_timescale", "90000", "-use_editlist", "0", "-movflags",
    "frag_keyframe+empty_moov+default_base_moof+frag_discont+delay_moov+write_colr+skip_trailer", "-frag_duration", "1000000", "-f", "mp4", "pipe:1"]);
});

test("Windows Web Sharing HLS: unscaled NVDEC transcode is zero-copy CUDA->NVENC with copyts, HDR tags and IDR at segment boundaries", (t) => {
  const hls = require(path.join(dist, "main/web-share-hls.js"));
  const live = require(path.join(dist, "main/gpu-live.js"));
  const source = live.liveVideoFromDlnaProbe(HDR_PROBE);
  const gpu = live.liveGpuVideoPlan(source, 0, "fast_bilinear");
  assert.equal(gpu.filter, "");
  const transcode = { encoder: "hevc_nvenc", maxBitrateMbps: 50, maxResolution: 0, scale: false, is10Bit: true, hwDecode: "nvdec", gpu };
  assert.equal(hls.hlsGpuZeroCopy(transcode), true);
  const workers = captureLiveWorkers(t, () => hls.startHlsGpuTranscode({ bin: "ffmpeg", video: source, transcode,
    audio: { ordinal: 0, mode: "aac", aacChannels: 6 }, startSec: 48.048, durationSec: 600, boundaries: [0, 42.042, 48.048, 53.887, 60.06] }));
  // Strict demuxer -> one zero-copy GPU worker -> strict muxer: no NVDEC raw-frame worker, no frames through Node.
  assert.deepEqual(workers.map((w) => [w.mode, w.stdio]), [["--remux-pipe", 4], ["--encode-raw", 3], ["--remux-pipe", 4]]);
  const [demux, gpuArgs, muxer] = workers.map((w) => w.args);
  assert.ok(demux.includes("-copyts") && !demux.includes("cuda"), "the demuxer keeps source timestamps and never touches CUDA");
  assert.deepEqual(gpuArgs.slice(gpuArgs.indexOf("-copyts"), gpuArgs.indexOf("-i") + 2), ["-copyts", "-protocol_whitelist", "pipe",
    "-format_whitelist", "matroska", "-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda", "-i", "pipe:0"]);
  assert.deepEqual(gpuArgs.slice(gpuArgs.indexOf("-i") + 2, gpuArgs.indexOf("-c:v")), ["-ss", "48.048", "-map", "0:v:0", "-an", "-sn",
    "-vf", "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv", "-filter_threads", "1",
    // Next boundaries relative to the segment start, a few ms early so the boundary frame itself is the IDR.
    "-force_key_frames:v", "5.835,12.008", "-forced-idr", "1"]);
  assert.deepEqual(gpuArgs.slice(gpuArgs.indexOf("-c:v"), gpuArgs.indexOf("-map_metadata")), ["-c:v", "hevc_nvenc", "-preset", "p4",
    "-tune", "hq", "-rc", "vbr", "-b:v", "40M", "-maxrate", "50M", "-bufsize", "100M", "-g", "48", "-bf", "0", "-surfaces", "8",
    "-rc-lookahead", "0", "-profile:v", "main10", "-tier", "high",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv"]);
  assert.ok(!gpuArgs.includes("-pix_fmt") && !gpuArgs.join(" ").includes("hwdownload"));
  // Muxer: video back on the source clock, hvc1 fMP4 with the HLS offset.
  assert.deepEqual(muxer.slice(muxer.indexOf("-itsoffset"), muxer.indexOf("-itsoffset") + 4), ["-itsoffset", "48.048000", "-i", "pipe:0"]);
  assert.deepEqual(muxer.slice(muxer.indexOf("-tag:v"), muxer.indexOf("-tag:v") + 2), ["-tag:v", "hvc1"]);
  assert.ok(muxer.includes("-copyts") && muxer.includes("1:a:0"));
});

test("Windows Web Sharing HLS: scaled or CPU-decoded NVENC transcodes keep the raw-frame path, with IDR at segment boundaries", (t) => {
  const hls = require(path.join(dist, "main/web-share-hls.js"));
  const live = require(path.join(dist, "main/gpu-live.js"));
  const source = live.liveVideoFromDlnaProbe(HDR_PROBE);
  const scaled = live.liveGpuVideoPlan(source, 1080, "fast_bilinear");
  const unscaled = live.liveGpuVideoPlan(source, 0, "fast_bilinear");
  const base = { encoder: "hevc_nvenc", maxBitrateMbps: 20, maxResolution: 1080, scale: true, is10Bit: true };
  assert.equal(hls.hlsGpuZeroCopy({ ...base, hwDecode: "nvdec", gpu: scaled }), false, "a scale filter needs the raw path");
  assert.equal(hls.hlsGpuZeroCopy({ ...base, gpu: unscaled }), false, "CPU decode needs the raw path");

  const scaledWorkers = captureLiveWorkers(t, () => hls.startHlsGpuTranscode({ bin: "ffmpeg", video: source,
    transcode: { ...base, hwDecode: "nvdec", gpu: scaled }, startSec: 10, durationSec: 600, boundaries: [0, 10, 15.5] }));
  // (A second capture in one test re-mocks the launcher, so compare modes without the pipe suffix.)
  const modes = (workers) => workers.map((w) => w.mode.replace(/-pipe$/, ""));
  assert.deepEqual(modes(scaledWorkers), ["--remux", "--nvdec", "--encode-raw", "--remux"]);
  const encoder = scaledWorkers[2].args;
  assert.ok(encoder.includes("rawvideo") && !encoder.includes("cuda"));
  assert.deepEqual(encoder.slice(encoder.indexOf("-force_key_frames:v"), encoder.indexOf("-force_key_frames:v") + 4),
    ["-force_key_frames:v", "5.496", "-forced-idr", "1"]);

  const cpuWorkers = captureLiveWorkers(t, () => hls.startHlsGpuTranscode({ bin: "ffmpeg", video: source,
    transcode: { ...base, scale: false, maxResolution: 0, gpu: unscaled }, startSec: 0, durationSec: 600 }));
  assert.deepEqual(modes(cpuWorkers), ["--remux", "--encode-raw", "--remux"]);
  assert.ok(cpuWorkers[1].args.includes("rawvideo") && !cpuWorkers[1].args.includes("-force_key_frames:v"),
    "without boundaries only the regular GOP applies");
});

test("CUDA scaling retains Main10, HDR and planned IDRs only with a capable binary", (t) => {
  const live = require(path.join(dist, "main/gpu-live.js"));
  const transcode = require(path.join(dist, "main/live-transcode.js"));
  const hls = require(path.join(dist, "main/web-share-hls.js"));
  t.mock.method(transcode, "hasLiveCudaScale", bin => bin === "capable");
  const gpu = live.liveGpuVideoPlan(HDR_PROBE, 1080, "fast_bilinear");
  const boundaries = Array.from({length: 2401}, (_, i) => i * 2);
  const build = bin => hls.hlsGpuTranscodeOptions({bin, video: HDR_PROBE, startSec: 0, boundaries,
    transcode: {encoder: "hevc_nvenc", hwDecode: "nvdec", maxBitrateMbps: 15, gpu}});
  assert.equal(build("missing").zeroCopyGpu, false);
  const {zeroCopyGpu, encoderArgs: args} = build("capable");
  assert.equal(zeroCopyGpu, true);
  assert.match(args[args.indexOf("-vf") + 1], /^scale_cuda=1920:1080:format=p010le:interp_algo=bilinear,setparams=.*smpte2084/);
  assert.ok(args.includes("main10") && !args.includes("rawvideo"));
  assert.equal(args[args.indexOf("-force_key_frames:v") + 1].split(",").length, 2400);
});
