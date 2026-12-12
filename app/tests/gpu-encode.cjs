const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { rawFrameGate, gpuVideoGeometry, canEncodeRawNvenc, encodeWithGpu } = require(path.join(dist, "main/gpu-encode.js"));

test("GPU broker forwards only complete, bounded raw frames", async () => {
  const output = [];
  const gate = rawFrameGate(12, 2);
  await Promise.all([pipeline(Readable.from([Buffer.alloc(7, 1), Buffer.alloc(17, 2)]), gate),
    (async () => { for await (const chunk of gate) output.push(chunk); })()]);
  assert.equal(Buffer.concat(output).length, 24);
  await assert.rejects(pipeline(Readable.from([Buffer.alloc(13)]), rawFrameGate(12, 2), new (require("node:stream").Writable)({write(_c,_e,cb){cb();}})), /incomplete/);
  await assert.rejects(pipeline(Readable.from([Buffer.alloc(36)]), rawFrameGate(12, 2), new (require("node:stream").Writable)({write(_c,_e,cb){cb();}})), /frame limit/);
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
  const { windowsVideoDecodeArgs } = require(path.join(dist, "main/gpu-encode.js"));
  const v = { ordinal: 1, width: 3840, height: 2160, frameRate: 24, is10Bit: true, codec: "hevc", pixelFormat: "yuv420p10le" };
  const streams = { duration: 10, video: [v], audio: [], subtitles: [] };
  const quality = { resolution: "source", videoKbps: 30000 };
  const args = windowsVideoDecodeArgs(streams, quality, false, true);
  assert.deepEqual(args.slice(args.indexOf("-hwaccel:v:1"), args.indexOf("-map") + 2),
    ["-hwaccel:v:1", "cuda", "-hwaccel_output_format:v:1", "cuda", "-i", "pipe:0", "-map", "0:v:1"]);
  assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "pipe");
  assert.ok(args.includes("hwdownload,format=p010le,fps=24:start_time=0,pad=3840:2160"));
  assert.equal(args.at(-1), "rawvideo");
  const avc = { ...v, codec: "h264", is10Bit: false, pixelFormat: "yuv420p" };
  const scaled = windowsVideoDecodeArgs({ ...streams, video: [avc] }, { ...quality, resolution: "1080p" }, false, true);
  assert.ok(scaled.includes("hwdownload,format=nv12,fps=24:start_time=0,scale=1920:1080:flags=lanczos"));
  assert.equal(scaled[scaled.indexOf("-filter_threads") + 1], "3");
  for (const [q, local] of [[quality, true], [undefined, false], [undefined, true]]) {
    assert.throws(() => windowsVideoDecodeArgs(streams, q, local, true), /Unsupported hardware/);
    const cpu = windowsVideoDecodeArgs(streams, q, local, false);
    assert.ok(!cpu.includes("cuda"));
    assert.equal(cpu[cpu.indexOf("-threads") + 1], "0");
  }
  for (const change of [{ codec: "av1" }, { codec: "h264" }, { pixelFormat: "yuv422p10le" }, { width: 3839 }]) {
    assert.throws(() => windowsVideoDecodeArgs({ ...streams, video: [{ ...v, ...change }] }, quality, false, true),
      /Unsupported hardware/);
  }
});

test("NVDEC trial requires one exact raw frame, successful strict worker exit and a live caller", async t => {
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
    assert.equal(args[args.indexOf("-frames:v") + 1], "1");
    assert.equal(args.at(-1), "pipe:1");
    return { command: "sandbox", args: ["--remux", bin, ...args], cleanup: () => cleanups++ };
  });
  t.mock.method(require("node:child_process"), "spawn", (command, args, opts) => {
    assert.equal(command, "sandbox");
    assert.equal(args[0], "--remux");
    assert.deepEqual(opts.stdio, ["pipe", "pipe", "ignore"]);
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      kill() { killed++; } });
    proc.stdin.once("data", chunk => {
      assert.deepEqual(chunk, prefix);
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
  assert.equal(cleanups, 6);
});
