/** Manual Windows hardware check. A successful CPU fallback must not be reported as a successful NVDEC test. */
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const { DEV_VIDEO_FIXTURE, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");
const { windowsMediaBinaryPath, windowsSandboxLauncherPath } = require("../dist/main/windows-media-sandbox");
const { remuxToStaging } = require("../dist/main/remux");
const { canEncodeRawNvenc } = require("../dist/main/gpu-encode");
const { matroskaCuesOffset } = require("../dist/main/matroska");

const run = (bin, args) => execFileSync(bin, args, { windowsHide: true, timeout: 120_000, encoding: "utf8" });
const seconds = 8;
const fps = 24;
for (const codec of ["hevc", "h264"]) {
  const hdr = codec === "hevc";
  const resolution = hdr ? "source" : "1080p";
  test(`Windows NVDEC / NVENC · ${hdr ? "4K HEVC Main10 HDR" : "4K H.264 to 1080p"}`, {
    skip: process.platform !== "win32", timeout: 420_000,
  }, async t => {
    const ffmpegBin = windowsMediaBinaryPath("ffmpeg.exe");
    const ffprobeBin = windowsMediaBinaryPath("ffprobe.exe");
    for (const file of [ffmpegBin, ffprobeBin, windowsSandboxLauncherPath()]) {
      assert.ok(fs.existsSync(file), `Missing ${file}. Build the Windows sandbox and minimal FFmpeg first.`);
    }
    assert.match(run(ffmpegBin, ["-hide_banner", "-h", `decoder=${codec}`]), /Supported hardware devices:.*cuda/,
      "Rebuild the bundled Windows FFmpeg with NVDEC support.");
    assert.ok(await canEncodeRawNvenc(ffmpegBin), "The isolated NVENC encoder is unavailable.");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-nvdec-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const source = path.join(root, "fixture.mkv");
    const subtitles = path.join(root, "subtitles.mkv");
    fs.writeFileSync(subtitles, buildSubtitleMkv([{ codecId: "S_TEXT/UTF8", language: "eng",
      cues: [{ startMs: 200, durationMs: 1200, text: "NVDEC test" }] }]));
    // Only the checked-in synthetic clip and test-generated outputs are opened directly.
    run(ffmpegBin, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", subtitles,
      "-t", String(seconds), "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0",
      "-vf", `fps=${fps},scale=3840:2160`, "-threads:v", "4", "-preset", "ultrafast", "-crf", "14",
      ...(hdr ? ["-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-x265-params",
        "log-level=error:pools=4:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc"]
        : ["-c:v", "libx264", "-pix_fmt", "yuv420p"]),
      "-c:a", "copy", "-c:s", "copy", source]);
    const quality = { resolution, videoKbps: hdr ? 30000 : 6000, prioritizeSpeed: true };
    for (const streamed of [false, true]) {
      // The local descriptor has no download prefix and provides a CPU control.
      const file = streamed && fs.createReadStream(source);
      const input = file ? { body: Readable.toWeb(file, { strategy: { highWaterMark: 2, size: () => 1 } }),
        contentLength: fs.statSync(source).size } : { localPath: source };
      const output = path.join(root, streamed ? "download.mkv" : "control.mkv");
      const selected = [];
      const start = performance.now();
      await remuxToStaging({ filename: "fixture.mkv", ...input }, output, {
        ffmpegBin, ffprobeBin, quality, timeoutMs: 120_000,
        onDownloadDecoder: value => selected.push(value),
      });
      const elapsed = (performance.now() - start) / 1000;
      t.diagnostic(`${codec} ${resolution} | ${streamed ? "stream" : "control"} | ${selected[0]} + NVENC | ${elapsed.toFixed(2)}s | ${(seconds * fps / elapsed).toFixed(1)} fps | ${(seconds / elapsed).toFixed(2)}x including startup`);
      if (file) assert.equal(file.bytesRead, input.contentLength);
      const { streams, format } = JSON.parse(run(ffprobeBin,
        ["-v", "error", "-show_format", "-show_streams", "-of", "json", output]));
      assert.deepEqual(streams.map(s => s.codec_name), ["hevc", "aac", "subrip"]);
      const v = streams[0];
      assert.deepEqual([v.width, v.height, v.pix_fmt], hdr ? [3840, 2160, "yuv420p10le"] : [1920, 1080, "yuv420p"]);
      if (hdr) assert.deepEqual([v.color_primaries, v.color_transfer, v.color_space], ["bt2020", "smpte2084", "bt2020nc"]);
      assert.ok(Math.abs(Number(format.duration) - seconds) < 0.25);
      assert.ok(matroskaCuesOffset(fs.readFileSync(output)) > 0);
      run(ffmpegBin, ["-v", "error", "-xerror", "-ss", "7", "-i", output, "-frames:v", "1",
        "-c:v", "rawvideo", "-an", "-abort_on", "empty_output", "-f", "null", "-"]);
      assert.deepEqual(selected, [streamed ? "nvdec" : "cpu"],
        "NVDEC was not confirmed. CPU fallback can produce a valid file when the strict sandbox or driver blocks decoding.");
    }
  });
}
