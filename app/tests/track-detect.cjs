const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { DEV_VIDEO_FIXTURE, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const main = (name) => require(path.join(dist, "main", name));
const detect = main("track-detect.js");
const { cloudTrackSource, localTrackSource, probeTrackSource } = main("track-source.js");
const { findFfmpeg, findFfprobe } = main("config.js");
const { isExactRange } = main("url-pipe.js");

const ffmpegBin = findFfmpeg();
const ffprobeBin = findFfprobe();
const canExtract = ffmpegBin && ffprobeBin && ["win32", "darwin"].includes(process.platform) &&
  / s16le /.test(execFileSync(ffmpegBin, ["-hide_banner", "-muxers"], { encoding: "utf8" }));

test("three clips are spread over the movie, and stay inside a short one", () => {
  assert.deepEqual(detect.clipPositions(6000), [900, 2700, 4200]);
  for (const length of [5, 20, 45, 90]) {
    const positions = detect.clipPositions(length);
    assert.ok(positions.length >= 1 && positions.every((start) => start >= 0 && start <= Math.max(0, length - 20)), String(length));
  }
});

test("only unknown tracks without another role are checked", () => {
  const audio = [{ ordinal: 0, language: "eng" }, { ordinal: 1 }, { ordinal: 2, language: "und" }, { ordinal: 3, commentary: true }, { ordinal: 4, title: "Swedish" }];
  assert.deepEqual(detect.unknownAudio({ audio }).map(({ ordinal }) => ordinal), [1, 2]);
  const subtitles = [{ ordinal: 0, language: "eng" }, { ordinal: 1, language: "eng" }, { ordinal: 2, language: "swe" }, { ordinal: 3 }];
  assert.deepEqual(detect.unknownSubtitles({ subtitles }).map(({ ordinal }) => ordinal), [3]);
  assert.deepEqual(detect.unclearSubtitleRoles({ subtitles }).map(({ ordinal }) => ordinal), [0, 1], "two English tracks without a role look the same");
});

test("clips are decoded in the sandbox arguments, without a network protocol", () => {
  for (const input of ["pipe", "fd"]) {
    const args = detect.buildPcmArgs({ ordinal: 2, input, startSec: 5, clipSec: 20 });
    const allowed = args[args.indexOf("-protocol_whitelist") + 1].split(",");
    assert.ok(allowed.every((protocol) => ["pipe", "fd"].includes(protocol)));
    assert.ok(args.includes("0:a:2") && args.includes("-format_whitelist"));
  }
});

test("a range answer counts only when it is exactly the range asked for", () => {
  assert.equal(isExactRange(206, "bytes 10-19/100", 10, 19, 100), true);
  for (const [status, header] of [[200, null], [200, "bytes 10-19/100"], [206, null], [206, "bytes 0-19/100"], [206, "bytes 10-20/100"], [206, "bytes 10-19/200"], [416, "bytes */100"]]) {
    assert.equal(isExactRange(status, header, 10, 19, 100), false, `${status} ${header}`);
  }
});

/** A 90 second movie with two unknown audio tracks and one unknown subtitle track. */
function makeMovie(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-detect-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const subs = path.join(dir, "subs.mkv"), movie = path.join(dir, "movie.mkv");
  fs.writeFileSync(subs, buildSubtitleMkv([{ codecId: "S_TEXT/UTF8", language: "und",
    cues: Array.from({ length: 80 }, (_, i) => ({ startMs: 1000 + i * 1000, durationMs: 900, text: `Jeg ved ikke, hvad du taler om ${i}.` })) }]));
  execFileSync(ffmpegBin, ["-nostdin", "-y", "-v", "error", "-stream_loop", "-1", "-i", DEV_VIDEO_FIXTURE, "-i", subs, "-t", "90",
    "-map", "0:v:0", "-map", "0:a:0", "-map", "0:a:0", "-map", "1:s:0", "-vf", "fps=12,scale=160:90", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-g", "12",
    "-pix_fmt", "yuv420p", "-c:a", "ac3", "-c:s", "copy", "-metadata:s:a", "language=und", movie], { windowsHide: true, timeout: 30_000 });
  return movie;
}

test("the sandbox makes speech clips from a local file and from piped cloud ranges", { skip: !canExtract && "Needs an FFmpeg build with s16le output", timeout: 60_000 }, async (t) => {
  const movie = makeMovie(t);
  const { size } = fs.statSync(movie);
  const handle = await fs.promises.open(movie, "r");
  t.after(() => handle.close());
  let read = 0;
  const piped = { size, name: "movie.mkv", local: false, createStream(start, end) { read += end - start + 1; return fs.createReadStream(movie, { start, end }); } };
  const answers = [
    { lang: "en", prob: 0.99, confident: true, topCandidates: [], speechSeconds: 40, perClip: [] },
    { lang: "da", prob: 0.62, confident: false, topCandidates: [{ lang: "da", prob: 0.62 }, { lang: "nb", prob: 0.34 }], speechSeconds: 12, perClip: [] },
  ];
  for (const source of [localTrackSource(movie, "movie.mkv", size, handle), piped]) {
    const signal = AbortSignal.timeout(50_000);
    const streams = await probeTrackSource(ffprobeBin, source, signal);
    assert.deepEqual([streams.audio.length, streams.subtitles.length], [2, 1]);
    const heard = [], lines = [];
    const found = await detect.detectUnknownTracks({
      ffmpegBin, source, streams, signal,
      client: {
        async detectAudioLanguage(clips) { heard.push(clips); return answers[heard.length - 1]; },
        async detectTextLanguage(sample) { lines.push(...sample); return { lang: "da", prob: 0.99, confident: true, topCandidates: [], forced: false, sdh: false }; },
      },
    });
    assert.deepEqual(found.failed, []);
    for (const clips of heard) {
      assert.equal(clips.length, 3);
      for (const { pcm } of clips) assert.ok(pcm.length > 15 * 32000 && pcm.length <= 20 * 32000 && pcm.some(Boolean), `${pcm.length} bytes of sound`);
    }
    assert.match(lines[0], /^Jeg ved ikke/);
    assert.equal(Object.values(found.overrides.audio)[0].lang, "en");
    assert.equal(found.overrides.subtitles[0].lang, "da");
    assert.deepEqual(found.uncertain.map(({ type, guesses, clips, speechSeconds }) => [type, guesses[0].lang, clips.length, speechSeconds]), [["audio", "da", 3, 12]]);
  }
  assert.ok(read > 0);
});

test("one failing track does not affect the others, and only the caller's abort rejects", { skip: !canExtract && "Needs an FFmpeg build with s16le output", timeout: 60_000 }, async (t) => {
  const movie = makeMovie(t);
  const { size } = fs.statSync(movie);
  const source = { size, name: "movie.mkv", local: false, createStream: (start, end) => fs.createReadStream(movie, { start, end }) };
  const streams = await probeTrackSource(ffprobeBin, source, AbortSignal.timeout(20_000));
  const abort = new AbortController();
  const client = {
    async detectAudioLanguage() { throw new Error("offline"); },
    async detectTextLanguage() { return { lang: "da", prob: 1, confident: true, topCandidates: [], forced: false, sdh: false }; },
  };
  const found = await detect.detectUnknownTracks({ ffmpegBin, source, streams, client, signal: abort.signal });
  assert.deepEqual([found.failed.map(({ type, ordinal }) => [type, ordinal]).sort(), found.overrides.subtitles[0].lang], [[["audio", 0], ["audio", 1]], "da"]);
  client.detectTextLanguage = async () => { abort.abort(new Error("cancelled")); throw new Error("late"); };
  await assert.rejects(detect.detectUnknownTracks({ ffmpegBin, source, streams, client, signal: abort.signal }), /cancelled/);
});

test("a transfer goes on with its tracks unchanged when the service is offline", async (t) => {
  const before = process.env.LUMEX_MEDIA_AI_URL;
  t.after(() => { if (before === undefined) delete process.env.LUMEX_MEDIA_AI_URL; else process.env.LUMEX_MEDIA_AI_URL = before; });
  main("labs.js").updateLabsSettings({ trackTools: true, localAi: true });
  const { detectBeforeTransfer } = main("track-service.js");
  const source = { ...cloudTrackSource("Movie.mkv", 100), createStream: () => assert.fail("nothing is read for an offline service") };
  const options = { source, ffmpegBin: "missing", ffprobeBin: "missing", signal: new AbortController().signal };
  for (const url of ["http://127.0.0.1:9", "http://example.com"]) {
    process.env.LUMEX_MEDIA_AI_URL = url;
    assert.equal(await detectBeforeTransfer(options), undefined);
  }
  await assert.rejects(detectBeforeTransfer({ ...options, signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/);
});
