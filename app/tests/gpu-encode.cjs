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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-gpu-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "source.mkv");
  const sub = path.join(root, "sub.srt");
  fs.writeFileSync(sub, "1\n00:00:00,250 --> 00:00:01,250\nGPU subtitle fixture\n");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440", "-i", sub, "-t", "2", "-map", "0:v", "-map", "1:a", "-map", "1:a", "-map", "2:s",
    "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
    "-x265-params", "pools=none:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
    "-c:a", "aac", "-c:s", "srt", "-metadata:s:s:0", "language=eng", "-metadata", "title=must be removed", source],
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
    execFileSync(ffmpeg, ["-v", "error", "-xerror", "-ss", "1", "-i", output, "-frames:v", "1", "-f", "null", "-"], {windowsHide:true,timeout:10_000});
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
    { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, timeoutMs: 20_000, onEncoder: encoder => selected.push(encoder) });
  assert.deepEqual(selected, ["hevc_nvenc", "libx265"]);

  // The muxer opens video before audio/subtitles. A late first subtitle must not
  // deadlock the shared decoder against the GPU's encoded-video pipe.
  const delayed = path.join(root, "delayed-subtitle.mkv");
  fs.writeFileSync(sub, "1\n00:00:12,000 --> 00:00:13,000\nLate startup subtitle\n");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440", "-itsoffset", "4", "-f", "lavfi", "-i", "sine=frequency=880",
    "-i", sub, "-t", "16", "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt", delayed],
    { windowsHide: true, timeout: 15_000 });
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
