// Web Sharing pass 2: HLS playlists, delivery classification, codec/HDR labels, route security,
// command parsing, and (when an FFmpeg binary is available) a real MKV -> fMP4 HLS round trip.
// Runs against compiled output: LUMEX_DIST_MAIN (dir containing web-share.js) or ../dist/main.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test, describe, after } = require("node:test");

// A private build dir outside app/ cannot resolve app/node_modules (electron) on its own.
const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const ws = require(path.join(distMain, "web-share.js"));
const matroska = require(path.join(distMain, "web-share-hls-matroska.js"));
const ffmpegArgs = require(path.join(distMain, "web-share-hls-ffmpeg-args.js"));
const playlists = require(path.join(distMain, "web-share-hls-playlist.js"));
const sanitize = require(path.join(distMain, "web-share-sanitize.js"));
const { WebSharePairing } = require(path.join(distMain, "web-share-pairing.js"));
const hls = require(path.join(distMain, "web-share-hls.js"));
const info = require(path.join(distMain, "web-share-media-info.js"));
const nvdec = require(path.join(distMain, "nvdec.js"));
const subs = require(path.join(distMain, "web-share-subs.js"));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-hls-"));
after(async () => {
  await ws.stopWebShare({ silent: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------- playlist generation from cues ----------

describe("segment plan and playlists", () => {
  // Keyframe clusters every 2 s, ~100 kB apart; Segment data starts at byte 52, first cluster at 800.
  const cues = [];
  for (let t = 0; t < 60; t += 2) cues.push({ time: t, track: 1, clusterPosition: 748 + t * 50_000, relativePosition: 3 });
  const base = { cues, segmentData: 52, videoTracks: new Set([1]), firstCluster: 800, mediaEnd: 3_100_000, durationSec: 60 };

  test("boundaries sit on keyframe clusters and cover the whole movie", () => {
    const segs = playlists.buildSegmentPlan(base);
    assert.equal(segs[0].start, 0);
    assert.equal(segs[0].byteStart, 800);
    for (let i = 0; i < segs.length; i += 1) {
      const s = segs[i];
      assert.equal(s.index, i);
      if (i > 0) {
        assert.ok(cues.some((c) => c.time === s.start && 52 + c.clusterPosition === s.byteStart), `segment ${i} starts at a cue`);
        assert.equal(s.byteStart, segs[i - 1].byteEnd, "byte ranges are contiguous");
        assert.ok(Math.abs(segs[i - 1].start + segs[i - 1].duration - s.start) < 1e-9, "times are contiguous");
      }
      assert.ok(s.duration >= 4 - 1e-9 && s.duration <= 6, `segment ${i} is 4-6 s (${s.duration})`);
    }
    const last = segs[segs.length - 1];
    assert.equal(last.byteEnd, 3_100_000);
    assert.ok(Math.abs(last.start + last.duration - 60) < 1e-9);
  });

  test("short tail is merged and unusable cues are skipped", () => {
    // Boundaries carry the keyframe's CueTime ticks so the slicer can find the block.
    const withTicks = playlists.buildSegmentPlan({ ...base, cues: cues.map((c) => ({ ...c, ticks: c.time * 1000 })) });
    assert.equal(withTicks[0].startTicks, undefined);
    assert.equal(withTicks[1].startTicks, withTicks[1].start * 1000);
    const segs = playlists.buildSegmentPlan({ ...base, durationSec: 56.5 });
    const last = segs[segs.length - 1];
    assert.ok(last.duration >= 1, "no tail shorter than 1 s");
    // Audio-track cues are ignored when video cues exist; out-of-order positions are dropped.
    const mixed = [...cues, { time: 5, track: 2, clusterPosition: 100 }, { time: 9, track: 1, clusterPosition: 10 }];
    const segs3 = playlists.buildSegmentPlan({ ...base, cues: mixed });
    assert.deepEqual(segs3.map((s) => s.start), playlists.buildSegmentPlan(base).map((s) => s.start));
  });

  test("long keyframe intervals give one segment per keyframe", () => {
    const sparse = [0, 10, 20, 30].map((t) => ({ time: t, track: 1, clusterPosition: 748 + t * 100_000 }));
    const segs = playlists.buildSegmentPlan({ ...base, cues: sparse, durationSec: 40 });
    assert.deepEqual(segs.map((s) => s.start), [0, 10, 20, 30]);
    assert.equal(playlists.targetDuration(segs), 10);
  });

  test("media playlist: target duration, map, durations and end list", () => {
    const segs = playlists.buildSegmentPlan(base);
    const text = playlists.buildMediaPlaylist(segs);
    const lines = text.trim().split("\n");
    assert.equal(lines[0], "#EXTM3U");
    assert.ok(lines.includes("#EXT-X-PLAYLIST-TYPE:VOD"));
    assert.ok(lines.includes('#EXT-X-MAP:URI="init.mp4"'));
    assert.equal(lines[lines.length - 1], "#EXT-X-ENDLIST");
    const target = Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)[1]);
    const durations = [...text.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
    assert.equal(durations.length, segs.length);
    for (const d of durations) assert.ok(Math.round(d) <= target, "EXTINF rounds to <= TARGETDURATION");
    assert.ok(Math.abs(durations.reduce((a, b) => a + b, 0) - 60) < 0.01);
    const uris = lines.filter((l) => !l.startsWith("#"));
    assert.deepEqual(uris, segs.map((s) => `${s.index}.m4s`));
    for (const u of uris) assert.ok(playlists.isValidHlsSubPath(`a0-copy/${u}`));
  });

  test("master playlist names only host paths with codecs and video range", () => {
    const text = playlists.buildMasterPlaylist([
      { path: "a1-copy/index.m3u8", codecs: "hvc1.2.4.L153.B0,ec-3", bandwidth: 3e7, averageBandwidth: 2e7, width: 3840, height: 2160, frameRate: 23.976, videoRange: "PQ" },
      { path: "a1-aac/index.m3u8", codecs: "hvc1.2.4.L153.B0,mp4a.40.2", bandwidth: 3e7 },
    ]);
    assert.match(text, /#EXT-X-STREAM-INF:BANDWIDTH=30000000,AVERAGE-BANDWIDTH=20000000,CODECS="hvc1\.2\.4\.L153\.B0,ec-3",RESOLUTION=3840x2160,FRAME-RATE=23\.976,VIDEO-RANGE=PQ\na1-copy\/index\.m3u8/);
    assert.doesNotMatch(text, /https?:|\/\/|drive|rclone/i);
  });

  test("Matroska cue parsing reads time, track, cluster and relative position", () => {
    const el = (id, body) => {
      const idBuf = Buffer.from(id.toString(16).padStart(id > 0xffffff ? 8 : id > 0xffff ? 6 : id > 0xff ? 4 : 2, "0"), "hex");
      return Buffer.concat([idBuf, Buffer.from([0x80 | body.length]), body]);
    };
    const u = (n) => Buffer.from([n >> 8, n & 0xff]);
    const point = (t, track, pos, rel) => el(0xbb, Buffer.concat([el(0xb3, u(t)), el(0xb7, Buffer.concat([el(0xf7, Buffer.from([track])), el(0xf1, u(pos)), el(0xf0, Buffer.from([rel]))]))]));
    const body = Buffer.concat([point(0, 1, 100, 3), point(2000, 1, 900, 3)]);
    const cuesBuf = Buffer.concat([Buffer.from([0x1c, 0x53, 0xbb, 0x6b, 0x80 | body.length]), body]);
    assert.deepEqual(matroska.parseMatroskaCues(cuesBuf, 1_000_000), [
      { time: 0, ticks: 0, track: 1, clusterPosition: 100, relativePosition: 3 },
      { time: 2, ticks: 2000, track: 1, clusterPosition: 900, relativePosition: 3 },
    ]);
  });

  test("HLS path grammar accepts only host-generated names", () => {
    assert.deepEqual(playlists.parseHlsPath("master.m3u8"), { kind: "master" });
    assert.deepEqual(playlists.parseHlsPath("a2-aac/index.m3u8"), { kind: "playlist", variant: { audioOrdinal: 2, mode: "aac" } });
    assert.deepEqual(playlists.parseHlsPath("noaudio/init.mp4"), { kind: "init", variant: { audioOrdinal: null, mode: "none" } });
    assert.deepEqual(playlists.parseHlsPath("a0-copy/17.m4s"), { kind: "segment", variant: { audioOrdinal: 0, mode: "copy" }, index: 17 });
    assert.deepEqual(playlists.parseHlsPath("a1-flac/3.m4s"), { kind: "segment", variant: { audioOrdinal: 1, mode: "flac" }, index: 3 });
    for (const bad of ["../master.m3u8", "a0-copy/../init.mp4", "a0-opus/1.m4s", "a0-FLAC/1.m4s", "a0-copy/1.ts", "a0-copy/-1.m4s",
      "a999-copy/1.m4s", "a0-copy/1.m4s?x", "a0-copy//1.m4s", "A0-copy/1.m4s", "a0-copy/1234567.m4s", "x/master.m3u8"]) {
      assert.equal(playlists.parseHlsPath(bad), null, bad);
    }
  });
});

// ---------- classification, codec and HDR labels ----------

describe("delivery classification", () => {
  const table = [
    [{ name: "A.mkv" }, { playable: true, delivery: "hls" }],
    [{ name: "A.webm" }, { playable: true, delivery: "hls" }],
    [{ name: "A.mp4" }, { playable: true, delivery: "original" }],
    [{ name: "A.m4v", meta: { vcodec: "HEVC" } }, { playable: true, delivery: "original" }],
    [{ name: "A.mkv", meta: { vcodec: "H.264" } }, { playable: true, delivery: "hls" }],
    [{ name: "A.mkv", meta: { vcodec: "AV1" } }, { playable: true, delivery: "hls" }],
    [{ name: "A.mkv", meta: { vcodec: "VC-1" } }, { playable: false, reason: /VC-1/ }],
    [{ name: "A.mkv", meta: { vcodec: "MPEG-2" } }, { playable: false, reason: /MPEG-2/ }],
    [{ name: "A.mp4", meta: { vcodec: "MPEG4" } }, { playable: false, reason: /codec/ }],
    [{ name: "A.avi" }, { playable: false, reason: /AVI/ }],
    [{ name: "A.ts", meta: { vcodec: "H.264" } }, { playable: false, reason: /MPEG-TS/ }],
    [{ name: "A.mkv", meta: { error: true, vcodec: "VC-1" } }, { playable: true, delivery: "hls" }],
  ];
  for (const [input, want] of table) {
    test(`${input.name} ${input.meta ? JSON.stringify(input.meta) : "(no probe)"}`, () => {
      const got = info.classifyWebShareMovie(input);
      assert.equal(got.playable, want.playable);
      if (want.delivery) assert.equal(got.delivery, want.delivery);
      else assert.equal(got.delivery, undefined);
      if (want.reason) assert.match(got.unplayableReason, want.reason);
    });
  }

  test("badges from cached meta", () => {
    assert.deepEqual(info.classifyWebShareMovie({ name: "A.mkv", meta: { vcodec: "HEVC", width: 3840, height: 2160, hdr: "DV + HDR10", audioChannels: 8, audio: "TrueHD Atmos 7.1" } }).badges,
      ["4K", "Dolby Vision", "7.1", "Atmos"]);
    assert.deepEqual(info.classifyWebShareMovie({ name: "A.mkv", meta: { resolution: "4K", hdr: "HDR10", audioChannels: 6 } }).badges, ["4K", "HDR10", "5.1"]);
    assert.deepEqual(info.classifyWebShareMovie({ name: "A.mkv", meta: { width: 1920, height: 800, hdr: "SDR", audioChannels: 2 } }).badges, ["1080p"]);
  });
});

const hdr10Hevc = {
  index: 0, codec_type: "video", codec_name: "hevc", profile: "Main 10", width: 3840, height: 2160, pix_fmt: "yuv420p10le",
  avg_frame_rate: "24000/1001", color_primaries: "bt2020", color_transfer: "smpte2084", color_space: "bt2020nc",
  side_data_list: [{ side_data_type: "Mastering display metadata" }, { side_data_type: "Content light level metadata" }],
};
const truehd = { codec_type: "audio", codec_name: "truehd", profile: "Dolby TrueHD + Dolby Atmos", channels: 8, tags: { language: "eng" }, disposition: { default: 1 } };
const eac3 = { codec_type: "audio", codec_name: "eac3", channels: 6, tags: { language: "swe", title: "Swedish dub" } };
const aac = { codec_type: "audio", codec_name: "aac", profile: "LC", channels: 2, tags: { language: "eng", title: "Commentary" } };
const srt = { codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" }, disposition: { default: 0, forced: 1 } };
const pgs = { codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "swe" } };
const ass = { codec_type: "subtitle", codec_name: "ass", tags: { language: "jpn" } };

describe("movie plan from ffprobe JSON", () => {
  test("4K HDR10 HEVC MKV with TrueHD, E-AC-3 and AAC", () => {
    const plan = info.buildMoviePlan({
      streams: [hdr10Hevc, truehd, eac3, aac, srt, pgs, ass],
      format: { duration: "7200.5", bit_rate: "60000000" },
    }, { name: "Movie.mkv", size: 54e9, local: true });
    assert.equal(plan.classification.playable, true);
    assert.equal(plan.classification.delivery, "hls");
    assert.deepEqual(plan.classification.badges, ["4K", "HDR10", "7.1", "Atmos"]);
    assert.equal(plan.video.label, "HEVC Main 10");
    assert.equal(plan.video.hdr, "HDR10");
    assert.equal(plan.video.videoRange, "PQ");
    assert.equal(plan.video.frameRate, 23.976);
    const [a0, a1, a2] = plan.audio;
    assert.deepEqual([a0.id, a0.delivered, a0.variants, a0.aacChannels, a0.default], ["a0", "aac", ["aac"], 6, true]);
    assert.equal(a0.label, "English · 7.1 · TrueHD Atmos");
    assert.deepEqual([a1.delivered, a1.variants, a1.label], ["copy", ["copy", "aac"], "Swedish · 5.1 · E-AC-3 · Swedish dub"]);
    assert.deepEqual([a2.delivered, a2.variants, a2.label], ["copy", ["copy"], "English · Stereo · AAC · Commentary"]);
    const [s0, s1, s2] = plan.subtitles;
    assert.deepEqual([s0.id, s0.available, s0.forced, s0.language], ["s0", true, true, "eng"]);
    assert.equal(s1.available, false);
    assert.match(s1.label, /PGS/);
    assert.equal(s2.available, false);
    const pb = info.playbackInfoFor(plan, "a0");
    assert.equal(pb.mode, "compatible");
    assert.equal(pb.hdr, "HDR10");
    assert.equal(pb.width, 3840);
    assert.equal(pb.bitrateKbps, 60000);
    assert.match(pb.reason, /MKV repackaged to HLS/);
    assert.match(pb.reason, /TrueHD Atmos 7\.1 converted to AAC 5\.1 \(Atmos not preserved\)/);
  });

  test("cloud movies list text subtitles as unavailable (extraction would read the whole file)", () => {
    const plan = info.buildMoviePlan({ streams: [hdr10Hevc, srt], format: { duration: "10" } }, { name: "M.mkv", size: 1e9, local: false });
    assert.equal(plan.subtitles[0].available, false);
  });

  test("HDR is read from signaling, never guessed", () => {
    const v = (extra) => ({ codec_type: "video", codec_name: "hevc", width: 1920, height: 1080, ...extra });
    assert.equal(info.hdrLabel(v({ color_transfer: "arib-std-b67", pix_fmt: "yuv420p10le" })), "HLG");
    assert.equal(info.hdrLabel(v({ color_transfer: "bt709", pix_fmt: "yuv420p10le" })), "SDR");
    assert.equal(info.hdrLabel(v({ pix_fmt: "yuv420p" })), "SDR");
    assert.equal(info.hdrLabel(v({ pix_fmt: "yuv420p10le" })), undefined, "10-bit without signaling is unknown");
    assert.equal(info.hdrLabel(v({ pix_fmt: "yuv420p10le", color_transfer: "smpte2084", side_data_list: [{ side_data_type: "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)" }] })), "HDR10+");
  });

  test("Dolby Vision profiles: 8.1/7 play their base layer, 5 is not playable", () => {
    const dv = (profile, compat) => ({ ...hdr10Hevc, side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: profile, dv_level: 6, dv_bl_signal_compatibility_id: compat, rpu_present_flag: 1, bl_present_flag: 1, el_present_flag: profile === 7 ? 1 : 0 }] });
    const p81 = info.buildMoviePlan({ streams: [dv(8, 1), aac], format: { duration: "100" } }, { name: "M.mkv", size: 1, local: true });
    assert.equal(p81.classification.playable, true);
    assert.equal(p81.video.hdr, "Dolby Vision");
    assert.match(info.playbackInfoFor(p81).reason, /profile 8\.1 delivered as its HDR10 base layer/);
    assert.ok(p81.classification.badges.includes("Dolby Vision"));
    const p84 = info.buildMoviePlan({ streams: [{ ...dv(8, 4), color_transfer: "arib-std-b67" }], format: { duration: "100" } }, { name: "M.mkv", size: 1, local: true });
    assert.match(info.playbackInfoFor(p84).reason, /HLG base layer/);
    const p7 = info.buildMoviePlan({ streams: [dv(7, 6)], format: { duration: "100" } }, { name: "M.mkv", size: 1, local: true });
    assert.equal(p7.classification.playable, true);
    const p5 = info.buildMoviePlan({ streams: [{ ...dv(5, 0), color_transfer: undefined }], format: { duration: "100" } }, { name: "M.mkv", size: 1, local: true });
    assert.equal(p5.classification.playable, false);
    assert.match(p5.classification.unplayableReason, /profile 5/);
  });

  test("VC-1 and MPEG-2 MKVs are not playable; MP4 is original", () => {
    for (const codec of ["vc1", "mpeg2video"]) {
      const p = info.buildMoviePlan({ streams: [{ codec_type: "video", codec_name: codec, width: 1920, height: 1080, pix_fmt: "yuv420p" }], format: { duration: "10" } }, { name: "M.mkv", size: 1, local: true });
      assert.equal(p.classification.playable, false);
      assert.match(p.classification.unplayableReason, codec === "vc1" ? /VC-1/ : /MPEG-2/);
    }
    const mp4 = info.buildMoviePlan({ streams: [{ codec_type: "video", codec_name: "h264", profile: "High", width: 1280, height: 720, pix_fmt: "yuv420p" }, aac], format: { duration: "10" } }, { name: "M.mp4", size: 1, local: false });
    assert.equal(mp4.classification.delivery, "original");
    assert.equal(info.playbackInfoFor(mp4).mode, "original");
    assert.equal(info.playbackInfoFor(mp4).videoCodec, "H.264 High");
  });
});

describe("subtitles", () => {
  test("SRT to WebVTT", () => {
    const vtt = subs.srtToVtt("﻿1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>Hello</i> <font color=\"red\">there</font>\r\nA --> B & C\r\n\r\n2\n00:01:02,05 --> 00:01:04,100\n\n3\n00:02:00,000 --> 00:02:01,000\n<script>x</script>\n");
    assert.equal(vtt, "WEBVTT\n\n00:00:01.500 --> 00:00:03.000\n<i>Hello</i> there\nA -&gt; B &amp; C\n\n00:02:00.000 --> 00:02:01.000\nx\n");
  });

  test("WebVTT short MM:SS.mmm timestamps and ASS/SSA sidecars convert to WebVTT", () => {
    const vttShort = subs.subtitleToVtt("WEBVTT\n\nNOTE ignore me\n\n01:02.500 --> 01:04.250 align:middle\n<i>Short</i> time\n");
    assert.equal(vttShort, "WEBVTT\n\n00:01:02.500 --> 00:01:04.250\n<i>Short</i> time\n");

    const ass = [
      "[Script Info]",
      "Title: Test",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:01.50,0:00:03.25,Default,,0,0,0,,{\\i1}Hello{\\i0}\\NWorld & <b>friends</b>",
      "Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 100{\\p0}",
    ].join("\n");
    assert.equal(
      subs.subtitleToVtt(ass),
      "WEBVTT\n\n00:00:01.500 --> 00:00:03.250\n<i>Hello</i>\nWorld &amp; <b>friends</b>\n",
    );
  });

  test("subtitle cache is bounded", () => {
    const cache = new subs.SubtitleCache(100);
    cache.set("a", "x".repeat(60));
    cache.set("b", "y".repeat(60));
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b").length, 60);
    cache.set("huge", "z".repeat(200));
    assert.equal(cache.get("huge"), undefined);
    assert.ok(cache.size <= 100);
  });
});

describe("sidecar subtitles and quality query", () => {
  test("sidecar .srt is served as cached WebVTT without probing the movie (cloud source)", async () => {
    let reads = 0;
    let opens = 0;
    const host = new hls.WebShareHls({
      openSource: async (id) => {
        opens += 1;
        // A Drive movie: never streamed for a sidecar request.
        return id === "drv" ? { size: 10, name: "m.mkv", local: false, version: "v1", createStream: () => { throw new Error("movie bytes read"); } } : null;
      },
      ffmpegPath: "/nonexistent/ffmpeg", ffprobePath: "/nonexistent/ffprobe",
      listSidecarSubtitles: async (id) => id !== "drv" ? [] : [
        { id: "sc0", label: "English", language: "en", readText: async () => { reads += 1; return "1\n00:00:01,000 --> 00:00:02,000\nHi <i>there</i>\n"; } },
        { id: "sc0", label: "Duplicate", readText: async () => "" },
        { id: "s1", label: "Bad id", readText: async () => "" },
        { id: "sc1", label: "Broken", readText: async () => { throw new Error("/private/path/secret.srt"); } },
        { id: "sc2", label: "Huge", readText: async () => "x".repeat(9 * 1024 * 1024) },
      ],
    });
    try {
      const vtt = (await readAll(await host.subtitle("drv", "sc0"))).toString();
      assert.equal(vtt, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi <i>there</i>\n");
      const again = await host.subtitle("drv", "sc0");
      assert.equal(again.contentType, "text/vtt; charset=utf-8");
      assert.equal(reads, 1, "converted VTT is cached");
      assert.equal(await host.subtitle("drv", "sc9"), null, "unknown sidecar");
      assert.equal(await host.subtitle("other", "sc0"), null, "unshared movie");
      await assert.rejects(host.subtitle("drv", "sc1"), (err) => !/private/.test(err.message));
      await assert.rejects(host.subtitle("drv", "sc2"), /Could not read subtitles/);
      assert.ok(opens >= 1);
      assert.ok(playlists.isValidTrackId("sc0") && playlists.isValidTrackId("sc12") && !playlists.isValidTrackId("sc123") && !playlists.isValidTrackId("sx1"));
    } finally {
      host.close();
    }
  });

  test("?quality= parsing and propagation into media playlist URIs", () => {
    assert.equal(playlists.parseQuality(null), "auto");
    assert.equal(playlists.parseQuality(""), "auto");
    for (const q of ["auto", "original", "1080p", "720p", "2mbps", "40mbps", "100mbps"]) assert.equal(playlists.parseQuality(q), q);
    for (const bad of ["4k", "0mbps", "1mbps", "101mbps", "04mbps", "40.5mbps", "40m"]) assert.equal(playlists.parseQuality(bad), null, bad);
    assert.equal(playlists.parseCustomBitrateMbps("40mbps"), 40);
    assert.equal(playlists.parseCustomBitrateMbps("1080p"), null);
    const segs = [{ index: 0, duration: 5 }, { index: 1, duration: 4 }];
    const plain = playlists.buildMediaPlaylist(segs);
    assert.match(plain, /URI="init\.mp4"/);
    assert.match(plain, /^0\.m4s$/m);
    const capped = playlists.buildMediaPlaylist(segs, "?quality=720p");
    assert.match(capped, /URI="init\.mp4\?quality=720p"/);
    assert.match(capped, /^0\.m4s\?quality=720p$/m);
    assert.match(capped, /^1\.m4s\?quality=720p$/m);
    const custom = playlists.buildMediaPlaylist(segs, playlists.streamQuery({ quality: "40mbps", video: "auto" }));
    assert.match(custom, /URI="init\.mp4\?quality=40mbps"/);
    assert.match(custom, /^0\.m4s\?quality=40mbps$/m);

    // Custom bitrate keeps source resolution (scale=false) and only transcodes sources above the ceiling.
    const host = new hls.WebShareHls({ openSource: async () => null });
    try {
      const highPlan = { video: { height: 2160 }, bitrateKbps: 84_000 };
      const lowPlan = { video: { height: 2160 }, bitrateKbps: 25_000 };
      const cap = host.activeCapDecision(highPlan, "40mbps");
      assert.deepEqual(cap, {
        maxBitrateMbps: 40,
        configuredBitrateMbps: 40,
        overBitrate: true,
        maxResolution: 0,
        scale: false,
        capKey: "tc-40-0",
      });
      assert.equal(host.activeCapDecision(lowPlan, "40mbps"), null);
    } finally {
      host.close();
    }
  });
});

// ---------- H.264 fallback and HDR -> SDR tone mapping ----------

describe("lossless audio (?sound=flac)", () => {
  const valueOf = (args, flag) => args[args.indexOf(flag) + 1];
  const plan = (streams) => info.buildMoviePlan({ streams: [hdr10Hevc, ...streams], format: { duration: "100" } }, { name: "M.mkv", size: 1, local: true });

  test("lossless sources and Opus are marked for FLAC; other lossy ones are not", () => {
    const dts = (profile) => ({ codec_type: "audio", codec_name: "dts", profile, channels: 6 });
    const p = plan([truehd, eac3, aac, dts("DTS-HD MA"), dts("DTS-HD MA + DTS:X"), dts("DTS"), dts("DTS-HD HRA"),
      { codec_type: "audio", codec_name: "flac", channels: 2 }, { codec_type: "audio", codec_name: "pcm_s24le", channels: 6 },
      { codec_type: "audio", codec_name: "opus", channels: 2 }]);
    assert.deepEqual(p.audio.map((a) => Boolean(a.lossless)), [true, false, false, true, true, false, false, true, true, true]);
    // The normal variants are unchanged: FLAC is only ever asked for.
    assert.deepEqual(p.audio[0].variants, ["aac"]);
  });

  test("streams outside the upload limits are not playable", () => {
    const build = (v, a = {}) => info.buildMoviePlan({ streams: [
      { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "24/1", ...v },
      { codec_type: "audio", codec_name: "aac", channels: 2, ...a },
    ] }, { name: "A.mkv", local: false }).classification;
    assert.equal(build({}).delivery, "hls");
    for (const bad of [build({ width: 16384 }), build({ height: 8640 }), build({ avg_frame_rate: "1000/1" }), build({}, { channels: 64 })]) {
      assert.equal(bad.playable, false);
      assert.equal(bad.delivery, undefined);
      assert.ok(bad.unplayableReason);
    }
  });

  test("?sound= parsing", () => {
    assert.equal(playlists.parseAudioFormat(null), "auto");
    assert.equal(playlists.parseAudioFormat(""), "auto");
    assert.equal(playlists.parseAudioFormat("auto"), "auto");
    assert.equal(playlists.parseAudioFormat("flac"), "flac");
    assert.equal(playlists.parseAudioFormat("FLAC"), null);
    assert.equal(playlists.parseAudioFormat("alac"), null);
  });

  test("FLAC keeps every channel (at most 8) and the source bit depth; codec string fLaC", () => {
    const args = (channels) => ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc", audio: { ordinal: 0, mode: "flac", aacChannels: 6, channels } });
    const eight = args(8);
    assert.equal(valueOf(eight, "-c:a"), "flac");
    assert.ok(!eight.includes("-ac"), "no downmix");
    assert.ok(!eight.includes("-sample_fmt"), "no bit depth change");
    assert.equal(valueOf(args(10), "-ac"), "8");
    assert.equal(valueOf(eight, "-c:v"), "copy");
    const ffargs = require(path.join(distMain, "web-share-hls-ffmpeg-args.js"));
    const p = plan([truehd]);
    assert.equal(ffargs.audioCodecString(p.audio[0], "flac"), "fLaC");
    assert.deepEqual(ffargs.hlsAudioCodecArgs({ ordinal: 0, mode: "aac", aacChannels: 6 }), ["-c:a", "aac", "-ac", "6", "-b:a", "384k"]);
    assert.deepEqual(ffargs.hlsAudioCodecArgs({ ordinal: 0, mode: "copy", aacChannels: 2 }), ["-c:a", "copy"]);
  });

  test("Playback information names FLAC only when the host can send it", () => {
    const p = plan([truehd]);
    assert.match(info.playbackInfoFor(p, "a0").reason, /converted to AAC 5\.1/);
    const reason = info.playbackInfoFor(p, "a0", { flac: true }).reason;
    assert.match(reason, /TrueHD Atmos sent as lossless FLAC 7\.1 \(Atmos objects not preserved\) where the browser supports it, otherwise AAC 5\.1/);
  });

  test("FLAC encoder detection reads -encoders output", () => {
    const flac = require(path.join(distMain, "flac-support.js"));
    assert.equal(flac.hasFlacEncoder(" A....D flac                 FLAC (Free Lossless Audio Codec)\n"), true);
    assert.equal(flac.hasFlacEncoder(" A....D aac                  AAC (Advanced Audio Coding)\n V....D flacish   x\n"), false);
    assert.equal(flac.hasFlacEncoder(""), false);
  });
});

describe("H.264 fallback (?video=h264)", () => {
  const tonemap = require(path.join(distMain, "hdr-tonemap.js"));
  const valueOf = (args, flag) => args[args.indexOf(flag) + 1];
  const hdr = {
    maxBitrateMbps: 12, maxResolution: 1080, scale: true, is10Bit: true,
    colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc", colorRange: "tv",
  };

  test("?video= parsing and propagation next to ?quality=", () => {
    assert.equal(playlists.parseVideoFormat(null), "auto");
    assert.equal(playlists.parseVideoFormat(""), "auto");
    assert.equal(playlists.parseVideoFormat("auto"), "auto");
    assert.equal(playlists.parseVideoFormat("h264"), "h264");
    assert.equal(playlists.parseVideoFormat("hevc"), null);
    assert.equal(playlists.parseVideoFormat("H264"), null);
    assert.equal(playlists.streamQuery({ quality: "auto", video: "auto" }), "");
    assert.equal(playlists.streamQuery({ quality: "720p", video: "auto" }), "?quality=720p");
    assert.equal(playlists.streamQuery({ quality: "auto", video: "h264" }), "?video=h264");
    assert.equal(playlists.streamQuery({ quality: "720p", video: "h264" }), "?quality=720p&video=h264");
    const playlist = playlists.buildMediaPlaylist([{ index: 0, duration: 5 }], playlists.streamQuery({ quality: "1080p", video: "h264" }));
    assert.match(playlist, /URI="init\.mp4\?quality=1080p&video=h264"/);
    assert.match(playlist, /^0\.m4s\?quality=1080p&video=h264$/m);
  });

  test("libx264 with PQ tone mapping: software only, 8-bit BT.709, avc1", () => {
    const args = ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc", audio: { ordinal: 0, mode: "aac", aacChannels: 2 }, transcode: { ...hdr, encoder: "libx264", toneMap: "PQ" } });
    assert.equal(valueOf(args, "-c:v"), "libx264");
    assert.equal(valueOf(args, "-profile:v"), "high");
    assert.equal(valueOf(args, "-pix_fmt"), "yuv420p");
    assert.equal(valueOf(args, "-tag:v"), "avc1");
    assert.equal(valueOf(args, "-maxrate"), "12M");
    for (const flag of ["-hwaccel:v:0", "-hwaccel"]) assert.equal(args.includes(flag), false, `${flag}: libx264 never uses hardware decode`);
    const vf = valueOf(args, "-vf");
    assert.match(vf, /^scale=w='min\(iw,1920\)':h='min\(ih,1080\)'.*in_color_matrix=bt2020:in_range=tv/);
    assert.match(vf, /format=gbrp16le,lutrgb=.*,colorchannelmixer=rr=1\.6605.*,lutrgb=.*,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv$/);
    assert.equal(valueOf(args, "-color_trc"), "bt709");
    assert.equal(valueOf(args, "-color_primaries"), "bt709");
    assert.equal(valueOf(args, "-colorspace"), "bt709");
    assert.equal(args.filter((a) => a === "-color_trc").length, 1, "source HDR tags are not written");
    for (const flag of ["-copyts", "-output_ts_offset", "-g"]) assert.ok(args.includes(flag), flag);
  });

  test("libx264 without tone mapping keeps source color tags and the plain scaler", () => {
    const args = ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc", transcode: { ...hdr, encoder: "libx264" } });
    assert.equal(valueOf(args, "-tag:v"), "avc1");
    assert.doesNotMatch(valueOf(args, "-vf"), /lutrgb/);
    assert.equal(valueOf(args, "-color_trc"), "smpte2084");
    const sdr = ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc", transcode: { ...hdr, encoder: "libx264", scale: false, colorTransfer: "bt709", colorPrimaries: "bt709", colorSpace: "bt709" } });
    assert.equal(sdr.includes("-vf"), false);
    assert.equal(valueOf(sdr, "-pix_fmt"), "yuv420p", "10-bit SDR sources drop to 8 bits for browsers");
  });

  test("HEVC transcodes keep hvc1", () => {
    const args = ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc", transcode: { ...hdr, encoder: "libx265" } });
    assert.equal(valueOf(args, "-tag:v"), "hvc1");
  });

  test("tone-map helpers: transfer detection, HLG curve, filter availability parsing", () => {
    assert.equal(tonemap.hdrTransferOf({ videoRange: "PQ" }), "PQ");
    assert.equal(tonemap.hdrTransferOf({ colorTransfer: "arib-std-b67" }), "HLG");
    assert.equal(tonemap.hdrTransferOf({ videoRange: "SDR", colorTransfer: "bt709" }), undefined);
    assert.equal(tonemap.hdrTransferOf(undefined), undefined);
    const hlg = tonemap.hdrToSdrFilters({ transfer: "HLG", colorRange: "pc" });
    assert.match(hlg[0], /^scale=flags=bicubic:in_color_matrix=bt2020:in_range=pc:out_range=pc$/);
    assert.match(hlg[2], /exp\(\(ld\(0\)-0\.55991073\)\/0\.17883277\)/);
    // No ";" (filtergraph separator) or unquoted "," inside the lutrgb expressions.
    for (const f of hlg) if (f.startsWith("lutrgb")) assert.doesNotMatch(f, /;/);
    const listing = [
      "Filters:",
      "  T.. = Timeline support",
      " ... colorchannelmixer V->V       Adjust colors by mixing color channels.",
      " T.C lutrgb            V->V       Compute and apply a lookup table to the RGB input video.",
      " ..C scale             V->V       Scale the input video size and/or convert the image format.",
      " .. setparams         V->V       Force frame color properties.",
      " ... format            V->V       Convert the input video to one of the specified pixel formats.",
    ].join("\r\n");
    assert.equal(tonemap.hasToneMapFilters(listing), true, "CRLF output (Windows) parses");
    assert.equal(tonemap.hasToneMapFilters(listing.replace(/setparams/, "setpts")), false);
    assert.equal(tonemap.hasToneMapFilters(listing.replace(/lutrgb/, "lutyuv")), false);
  });

  test("movieInfo exposes the source video the browser needs to choose", async () => {
    // Structural check on a plan; the FFmpeg round trip below covers real files.
    const plan = info.buildMoviePlan({ streams: [hdr10Hevc], format: { duration: "60" } }, { name: "Movie.mkv", size: 1e9, local: true });
    assert.equal(plan.video.codec, "hevc");
    assert.equal(plan.video.videoRange, "PQ");
    assert.equal(plan.video.is10Bit, true);
  });
});

// ---------- commands and player state ----------

describe("pass 2 commands and state", () => {
  const screenId = "screenAAAAAAAAAAAAAAAA";
  test("audio and subtitle commands", () => {
    assert.deepEqual(sanitize.parseCommand({ type: "audio", screenId, trackId: "a1" }), { type: "audio", screenId, trackId: "a1" });
    assert.deepEqual(sanitize.parseCommand({ type: "subtitle", screenId, trackId: null }), { type: "subtitle", screenId, trackId: null });
    assert.deepEqual(sanitize.parseCommand({ type: "subtitle", screenId, trackId: "s0" }), { type: "subtitle", screenId, trackId: "s0" });
    for (const bad of [
      { type: "audio", screenId }, { type: "audio", screenId, trackId: "../a" }, { type: "audio", screenId, trackId: 1 },
      { type: "subtitle", screenId }, { type: "subtitle", screenId, trackId: "s 1" },
      { type: "audio", screenId: "x", trackId: "a1" },
    ]) assert.equal(sanitize.parseCommand(bad), null, JSON.stringify(bad));
  });

  test("player state carries track ids", () => {
    const base = { sessionSeq: 1, status: "playing", positionSec: 5, volume: 1, muted: false };
    const st = sanitize.parsePlayerState({ ...base, audioTrackId: "a2", subtitleTrackId: null }, screenId);
    assert.equal(st.audioTrackId, "a2");
    assert.equal(st.subtitleTrackId, null);
    assert.equal(sanitize.parsePlayerState({ ...base, subtitleTrackId: "s1" }, screenId).subtitleTrackId, "s1");
    assert.equal(sanitize.parsePlayerState({ ...base, audioTrackId: "<x>" }, screenId), null);
    assert.equal(sanitize.parsePlayerState({ ...base, subtitleTrackId: 3 }, screenId), null);
  });

  test("library sanitizer passes pass 2 fields and drops junk", () => {
    const lib = sanitize.sanitizeLibrary({
      movies: [
        { id: "m1", title: "A", playable: true, delivery: "hls", badges: ["4K", "HDR10", 5, "x".repeat(50)], overview: "Story", drivePath: "secret" },
        { id: "m2", title: "B", playable: false, delivery: "hls", unplayableReason: "Unsupported video codec (VC-1)" },
        { id: "m3", title: "C", playable: true, delivery: "rtsp" },
      ],
      continueWatching: [],
    });
    assert.deepEqual(lib.movies[0], { id: "m1", title: "A", playable: true, delivery: "hls", overview: "Story", badges: ["4K", "HDR10", "x".repeat(20)] });
    assert.deepEqual(lib.movies[1], { id: "m2", title: "B", playable: false, unplayableReason: "Unsupported video codec (VC-1)" });
    assert.equal(lib.movies[2].delivery, undefined);
  });
});

// ---------- route security ----------

const HOST_A = "hostAAAAAAAAAAAAAAAAAAAA";

function request(port, { method = "GET", reqPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1", port, path: reqPath, method,
      headers: { Host: `127.0.0.1:${port}`, ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(buf.toString("utf8")); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function pairDevice(port, role, deviceName = `${role} device`) {
  const code = ws.getWebShareState().pairingCode;
  const res = await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
    body: { code, role, deviceName },
  });
  assert.equal(res.status, 200, res.body.toString());
  ws.newWebSharePairingCode();
  return { cookie: res.headers["set-cookie"][0].split(";")[0], deviceId: res.json.session.deviceId };
}

describe("pass 2 routes", () => {
  const calls = [];
  let shared = true;
  const streaming = {
    async movieInfo(id, call) {
      calls.push(["info", id, call.client]);
      if (!shared || id !== "movie1") return null;
      return {
        movieId: "evil", delivery: "hls", sourceUrl: "http://127.0.0.1:5572/secret",
        audioTracks: [{ id: "a0", label: "English", codec: "TrueHD", delivered: "aac", channels: 8, path: "/Drive/x" }, { id: "../x", label: "bad", codec: "x", delivered: "copy" }],
        subtitleTracks: [{ id: "s0", label: "English", available: true, language: "eng" }],
        playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC Main 10", hdr: "HDR10", width: 3840, drivePath: "x" },
      };
    },
    async hls(id, subPath, query, call) {
      calls.push(["hls", id, subPath, query.get("audio"), call.client]);
      if (!shared || id !== "movie1") return null;
      if (subPath === "boom.m3u8") throw new Error("ffmpeg failed reading /Users/secret/Drive/Movie.mkv");
      if (subPath === "bad.mp4") return { contentType: "text/html", body: Buffer.from("<script>") };
      if (subPath.endsWith(".m4s")) return { contentType: "video/mp4", body: Readable.from([Buffer.from("moofmdat")]) };
      return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from("#EXTM3U\n") };
    },
    async subtitle(id, trackId, call) {
      calls.push(["subs", id, trackId, call.client]);
      if (!shared || id !== "movie1" || trackId !== "s0") return null;
      return { contentType: "text/vtt; charset=utf-8", body: Buffer.from("WEBVTT\n") };
    },
  };
  let port;
  let player;
  let remote;
  let token;
  const S = (reqPath) => `/s/${token}${reqPath}`;

  test("setup", async () => {
    const pagesDir = path.join(tmpRoot, "pages");
    fs.mkdirSync(pagesDir, { recursive: true });
    for (const f of ["app.html", "player.html", "remote.html"]) fs.writeFileSync(path.join(pagesDir, f), "<!doctype html>");
    const pairing = new WebSharePairing({ hostId: HOST_A, store: { load: () => null, save() {} }, ipMaxAttempts: 1000 });
    const state = await ws.startWebShare({
      pagesDir, bindAddress: "127.0.0.1", port: 0, pairing, watchNetworkMs: false,
      async library() { return { movies: [{ id: "movie1", title: "M", playable: true, delivery: "hls" }], continueWatching: [] }; },
      async openMedia() { return null; },
      streaming,
    });
    assert.equal(state.running, true, state.error);
    port = state.port;
    player = await pairDevice(port, "player");
    remote = await pairDevice(port, "remote");
    const issued = await request(port, { reqPath: "/api/stream/movie1", headers: { Cookie: player.cookie } });
    assert.equal(issued.status, 200);
    token = JSON.parse(issued.body.toString()).token;
  });

  test("HLS and subtitles need a stream token issued to this player for this movie", async () => {
    assert.equal((await request(port, { reqPath: "/api/stream/movie1" })).status, 401);
    assert.equal((await request(port, { reqPath: "/api/stream/movie1", headers: { Cookie: remote.cookie } })).status, 403);
    const other = await pairDevice(port, "player", "Other screen");
    for (const reqPath of ["/hls/movie1/master.m3u8", "/subs/movie1/s0.vtt"]) {
      const bare = await request(port, { reqPath, headers: { Cookie: player.cookie } });
      assert.equal(bare.status, 403, `${reqPath} without a token`);
      assert.equal(JSON.parse(bare.body.toString()).error, "stream_token");
      const forged = await request(port, { reqPath: `/s/${"A".repeat(32)}${reqPath}`, headers: { Cookie: player.cookie } });
      assert.equal(forged.status, 403, `${reqPath} with an unknown token`);
      const foreign = await request(port, { reqPath: S(reqPath), headers: { Cookie: other.cookie } });
      assert.equal(foreign.status, 403, `${reqPath} with another device's token`);
    }
  });

  test("CSP allows hls.js blob workers and MSE, nothing broader", async () => {
    const res = await request(port, { reqPath: "/api/session" });
    const csp = res.headers["content-security-policy"];
    assert.doesNotMatch(csp, /worker-src/);
    assert.match(csp, /require-trusted-types-for 'script'; trusted-types lumex-hls$/);
    assert.match(csp, /media-src 'self' blob:/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe-eval|unsafe-inline|\*/);
  });

  test("HLS and subtitles need a paired player", async () => {
    for (const reqPath of [S("/hls/movie1/master.m3u8?audio=a0"), S("/hls/movie1/a0-copy/3.m4s"), S("/subs/movie1/s0.vtt")]) {
      assert.equal((await request(port, { reqPath })).status, 401, reqPath);
      assert.equal((await request(port, { reqPath, headers: { Cookie: remote.cookie } })).status, 403, reqPath);
      const ok = await request(port, { reqPath, headers: { Cookie: player.cookie } });
      assert.equal(ok.status, 200, reqPath);
      assert.equal(ok.headers["cache-control"], "no-store");
    }
    const seg = await request(port, { reqPath: S("/hls/movie1/a0-copy/3.m4s"), headers: { Cookie: player.cookie } });
    assert.equal(seg.headers["content-type"], "video/mp4");
    assert.equal(seg.body.toString(), "moofmdat");
    const master = calls.find((c) => c[0] === "hls" && c[2] === "master.m3u8");
    assert.deepEqual(master, ["hls", "movie1", "master.m3u8", "a0", player.deviceId]);
    assert.equal((await request(port, { method: "HEAD", reqPath: S("/hls/movie1/master.m3u8"), headers: { Cookie: player.cookie } })).status, 405);
  });

  test("traversal and malformed paths never reach the pipeline", async () => {
    const before = calls.length;
    for (const reqPath of [
      S("/hls/movie1/../../etc/passwd"), S("/hls/movie1/%2e%2e/master.m3u8"), S("/hls/movie1/a0-copy/..%2f..%2fx.m4s"),
      S("/hls/movie1/a/b/c.m4s"), S("/hls/movie1/master.m3u8/"), S("/hls/movie1/"), S("/hls/movie1"), S("/hls/../movie1/master.m3u8"),
      S("/hls/mo%20vie/master.m3u8"), S("/hls/movie1/x.exe"), S("/hls/movie1/.hidden.m3u8"), S("/hls/movie1/a0-copy/1.m4s%00"),
      S("/subs/movie1/../s0.vtt"), S("/subs/movie1/s0.srt"), S("/subs/movie1/s0;rm.vtt"), S("/subs/movie1/%2e%2e.vtt"), S("/subs/movie1/s0.vtt/x"),
      S("/subs/") + "m".repeat(129) + "/s0.vtt",
    ]) {
      const res = await request(port, { reqPath, headers: { Cookie: player.cookie } });
      assert.ok([400, 404].includes(res.status), `${reqPath} -> ${res.status}`);
    }
    assert.equal(calls.length, before, "no pipeline calls for rejected paths");
  });

  test("unknown or unshared movie and bad tracks are 404; failures do not leak details", async () => {
    assert.equal((await request(port, { reqPath: S("/hls/movie2/master.m3u8"), headers: { Cookie: player.cookie } })).status, 403, "token is bound to its movie");
    assert.equal((await request(port, { reqPath: "/api/stream/movie2", headers: { Cookie: player.cookie } })).status, 404, "no token for unshared movies");
    assert.equal((await request(port, { reqPath: S("/subs/movie1/s9.vtt"), headers: { Cookie: player.cookie } })).status, 404);
    const boom = await request(port, { reqPath: S("/hls/movie1/boom.m3u8"), headers: { Cookie: player.cookie } });
    assert.equal(boom.status, 502);
    assert.doesNotMatch(boom.body.toString(), /secret|Drive|ffmpeg/);
    assert.equal((await request(port, { reqPath: S("/hls/movie1/bad.mp4"), headers: { Cookie: player.cookie } })).status, 500);
    shared = false;
    assert.equal((await request(port, { reqPath: S("/hls/movie1/master.m3u8"), headers: { Cookie: player.cookie } })).status, 404, "share rechecked per request");
    assert.equal((await request(port, { reqPath: "/api/movie/movie1", headers: { Cookie: player.cookie } })).status, 404);
    shared = true;
  });

  test("movie info: any paired role, sanitized", async () => {
    assert.equal((await request(port, { reqPath: "/api/movie/movie1" })).status, 401);
    const res = await request(port, { reqPath: "/api/movie/movie1", headers: { Cookie: remote.cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.json.movieId, "movie1");
    assert.doesNotMatch(res.body.toString(), /secret|Drive|5572|drivePath|sourceUrl/);
    assert.deepEqual(res.json.audioTracks, [{ id: "a0", label: "English", codec: "TrueHD", delivered: "aac", channels: 8 }]);
    assert.deepEqual(res.json.playback, { mode: "compatible", container: "MKV", videoCodec: "HEVC Main 10", width: 3840, hdr: "HDR10" });
    assert.equal((await request(port, { reqPath: "/api/movie/..%2fx", headers: { Cookie: remote.cookie } })).status, 404);
  });

  test("audio command is relayed to an online player only from a paired device", async () => {
    const res = await request(port, { method: "POST", reqPath: "/api/command", headers: { Cookie: remote.cookie, Origin: `http://127.0.0.1:${port}` }, body: { type: "audio", screenId: player.deviceId, trackId: "a1" } });
    assert.equal(res.status, 403, "no CSRF token");
  });

  test("teardown", async () => {
    await ws.stopWebShare({ silent: true });
  });
});

describe("VideoToolbox decode for capped transcodes", () => {
  const { launchRemuxTool } = require(path.join(distMain, "remux-input.js"));
  const hdrTranscode = {
    maxBitrateMbps: 20, maxResolution: 0, scale: false, is10Bit: true,
    colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc", colorRange: "tv",
    width: 3840, height: 2160, hardwareDecode: true,
  };
  const segmentArgs = (transcode) => ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc", audio: { ordinal: 0, mode: "aac", aacChannels: 6 }, transcode });
  const valueOf = (args, flag) => args[args.indexOf(flag) + 1];

  test("plan carries the pixel format the gate needs", () => {
    const plan = info.buildMoviePlan({ streams: [hdr10Hevc], format: { duration: "60" } }, { name: "Movie.mkv", size: 1e9, local: true });
    assert.equal(plan.video.pixelFormat, "yuv420p10le");
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox(plan.video), true);
  });

  test("gate: HEVC 8/10-bit and 8-bit H.264 4:2:0 with known even sizes only", () => {
    const ok = { codec: "hevc", pixelFormat: "yuv420p10le", width: 3840, height: 2160 };
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox(ok), true);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, pixelFormat: "yuv420p" }), true);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, codec: "h264", pixelFormat: "yuv420p", width: 1920, height: 1080 }), true);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, codec: "h264" }), false, "10-bit H.264 has no VideoToolbox decoder");
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, pixelFormat: "yuv422p10le" }), false);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, codec: "av1" }), false);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, pixelFormat: undefined }), false);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, width: undefined }), false);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, width: 3839 }), false);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, width: 7680, height: 4320 }), false);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, colorRange: "pc" }), false, "full range keeps the software scaler");
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox({ ...ok, colorRange: "tv" }), true);
    assert.equal(ffmpegArgs.canDecodeWithVideoToolbox(undefined), false);
  });

  test("hevc_videotoolbox decodes on the media engine before -i and keeps HDR10 Main10 tags", () => {
    const args = segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox" });
    const input = args.indexOf("-i");
    assert.ok(args.indexOf("-hwaccel:v:0") >= 0 && args.indexOf("-hwaccel:v:0") < input, "hwaccel is an input option");
    assert.equal(valueOf(args, "-hwaccel:v:0"), "videotoolbox");
    assert.ok(args.indexOf("-hwaccel_output_format:v:0") < input);
    assert.equal(valueOf(args, "-hwaccel_output_format:v:0"), "videotoolbox_vld");
    assert.equal(valueOf(args, "-vf"), "scale_vt=3840:2160", "no cap: scale_vt keeps the source size");
    assert.equal(args.includes("-pix_fmt"), false, "VideoToolbox surfaces feed the encoder directly");
    assert.equal(valueOf(args, "-profile:v"), "main10");
    assert.equal(valueOf(args, "-color_trc"), "smpte2084");
    assert.equal(valueOf(args, "-color_primaries"), "bt2020");
    assert.equal(valueOf(args, "-colorspace"), "bt2020nc");
    // Seeking/restart behaviour is untouched.
    for (const flag of ["-copyts", "-output_ts_offset", "-tag:v"]) assert.ok(args.includes(flag), flag);
    assert.equal(args.includes("-ss"), false);
  });

  test("a resolution cap scales on the media engine to the same size the software filter picks", () => {
    const args = segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox", maxResolution: 1080, scale: true, width: 3840, height: 1600 });
    assert.equal(valueOf(args, "-vf"), "scale_vt=1920:800");
    assert.deepEqual(ffmpegArgs.cappedVideoSize(3840, 2160, 1080), { width: 1920, height: 1080 });
    assert.deepEqual(ffmpegArgs.cappedVideoSize(3840, 2160, 720), { width: 1280, height: 720 });
    // Values checked against FFmpeg 9.1 scale=...:force_original_aspect_ratio=decrease:force_divisible_by=2.
    assert.deepEqual(ffmpegArgs.cappedVideoSize(3840, 1600, 720), { width: 1280, height: 534 });
    assert.deepEqual(ffmpegArgs.cappedVideoSize(4096, 2160, 1080), { width: 1920, height: 1012 });
    assert.deepEqual(ffmpegArgs.cappedVideoSize(3840, 1614, 1080), { width: 1920, height: 808 });
    assert.deepEqual(ffmpegArgs.cappedVideoSize(1920, 1088, 1080), { width: 1906, height: 1080 });
    assert.deepEqual(ffmpegArgs.cappedVideoSize(3000, 1700, 720), { width: 1270, height: 720 });
  });

  test("the macOS sandbox grants the VideoToolbox decoder for exactly these args", { skip: process.platform !== "darwin" && "Seatbelt profile is macOS-only" }, () => {
    const profileOf = (args) => {
      const launch = launchRemuxTool("/usr/bin/true", args);
      return launch.args[launch.args.indexOf("-p") + 1];
    };
    assert.match(profileOf(segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox" })), /com\.apple\.coremedia\.videodecoder/);
    assert.match(profileOf(segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox", maxResolution: 720, scale: true })), /com\.apple\.coremedia\.videodecoder/);
    assert.doesNotMatch(profileOf(segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox", hardwareDecode: false })), /videodecoder/);
  });

  test("no hardware decode for other encoders, ungated sources, or stream copy", () => {
    for (const encoder of ["libx265", "hevc_nvenc", "hevc_qsv", "hevc_amf"]) {
      const args = segmentArgs({ ...hdrTranscode, encoder });
      assert.equal(args.some((a) => a.startsWith("-hwaccel")), false, encoder);
      assert.equal(args.some((a) => a.startsWith("scale_vt")), false, encoder);
    }
    const nvenc = segmentArgs({ ...hdrTranscode, encoder: "hevc_nvenc", maxResolution: 1080, scale: true });
    assert.match(valueOf(nvenc, "-vf"), /^scale=w='min\(iw,1920\)':h='min\(ih,1080\)'.*flags=fast_bilinear:in_range=tv:out_range=tv$/);
    assert.equal(valueOf(nvenc, "-pix_fmt"), "p010le");

    const software = segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox", hardwareDecode: false, maxResolution: 1080, scale: true });
    assert.equal(software.some((a) => a.startsWith("-hwaccel")), false);
    assert.match(valueOf(software, "-vf"), /flags=fast_bilinear/);
    assert.equal(valueOf(software, "-pix_fmt"), "p010le");
    const noSize = segmentArgs({ ...hdrTranscode, encoder: "hevc_videotoolbox", width: undefined });
    assert.equal(noSize.some((a) => a.startsWith("-hwaccel")), false, "scale_vt needs the source size");

    const copy = ffmpegArgs.buildSegmentArgs({ videoCodec: "hevc" });
    assert.equal(copy.some((a) => a.startsWith("-hwaccel")), false);
    assert.equal(valueOf(copy, "-c:v"), "copy");
  });
});

describe("NVDEC decode for Windows hevc_nvenc transcodes", () => {
  const segmentArgs = (transcode) => ffmpegArgs.buildSegmentArgs({
    videoCodec: "hevc",
    audio: { ordinal: 0, mode: "aac", aacChannels: 6 },
    transcode,
  });
  const valueOf = (args, flag) => args[args.indexOf(flag) + 1];

  test("hevc_nvenc with hwDecode=nvdec places nvdecInputArgs before -i and uses nv12 (8-bit) or p010le (10-bit)", () => {
    const sdr = segmentArgs({
      encoder: "hevc_nvenc", maxBitrateMbps: 15, maxResolution: 0, scale: false, is10Bit: false, hwDecode: "nvdec",
    });
    const sdrInput = sdr.indexOf("-i");
    assert.ok(sdrInput > 0);
    assert.deepEqual(sdr.slice(sdrInput - 4, sdrInput), nvdec.nvdecInputArgs(0), "nvdecInputArgs(0) directly before -i");
    assert.equal(sdr[sdrInput + 1], "pipe:0");
    assert.equal(valueOf(sdr, "-c:v"), "hevc_nvenc");
    assert.equal(valueOf(sdr, "-profile:v"), "main");
    assert.equal(valueOf(sdr, "-pix_fmt"), "nv12");
    assert.equal(sdr.includes("-vf"), false, "no scaling filter when scale=false");

    const sdrScaled = segmentArgs({
      encoder: "hevc_nvenc", maxBitrateMbps: 8, maxResolution: 1080, scale: true, is10Bit: false,
      colorRange: "tv", hwDecode: "nvdec",
    });
    assert.deepEqual(sdrScaled.slice(sdrScaled.indexOf("-i") - 4, sdrScaled.indexOf("-i")), nvdec.nvdecInputArgs(0));
    assert.equal(valueOf(sdrScaled, "-pix_fmt"), "nv12");
    assert.match(valueOf(sdrScaled, "-vf"), /^scale=w='min\(iw,1920\)':h='min\(ih,1080\)'.*flags=fast_bilinear:in_range=tv:out_range=tv$/);

    const hdr = segmentArgs({
      encoder: "hevc_nvenc", maxBitrateMbps: 20, maxResolution: 0, scale: false, is10Bit: true,
      colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc", colorRange: "tv",
      hwDecode: "nvdec",
    });
    assert.deepEqual(hdr.slice(hdr.indexOf("-i") - 4, hdr.indexOf("-i")), nvdec.nvdecInputArgs(0));
    assert.equal(valueOf(hdr, "-profile:v"), "main10");
    assert.equal(valueOf(hdr, "-pix_fmt"), "p010le");
    assert.equal(valueOf(hdr, "-color_primaries"), "bt2020");
    assert.equal(valueOf(hdr, "-color_trc"), "smpte2084");
    assert.equal(valueOf(hdr, "-colorspace"), "bt2020nc");
    assert.equal(valueOf(hdr, "-color_range"), "tv");
    assert.equal(hdr.includes("-vf"), false);

    const hdrScaled = segmentArgs({
      encoder: "hevc_nvenc", maxBitrateMbps: 15, maxResolution: 1080, scale: true, is10Bit: true,
      colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc", colorRange: "tv",
      hwDecode: "nvdec",
    });
    assert.deepEqual(hdrScaled.slice(hdrScaled.indexOf("-i") - 4, hdrScaled.indexOf("-i")), nvdec.nvdecInputArgs(0));
    assert.equal(valueOf(hdrScaled, "-pix_fmt"), "p010le");
    assert.match(valueOf(hdrScaled, "-vf"), /^scale=w='min\(iw,1920\)':h='min\(ih,1080\)'.*flags=fast_bilinear:in_range=tv:out_range=tv$/);
    assert.equal(valueOf(hdrScaled, "-color_trc"), "smpte2084");

    // Without hwDecode, 8-bit hevc_nvenc keeps yuv420p and no -hwaccel.
    const cpuNvenc = segmentArgs({
      encoder: "hevc_nvenc", maxBitrateMbps: 15, maxResolution: 0, scale: false, is10Bit: false,
    });
    assert.equal(cpuNvenc.some((a) => a.startsWith("-hwaccel")), false);
    assert.equal(valueOf(cpuNvenc, "-pix_fmt"), "yuv420p");
  });

  test("hwDecode=nvdec is ignored for non-hevc_nvenc encoders", () => {
    for (const encoder of ["libx265", "hevc_videotoolbox", "hevc_qsv", "hevc_amf"]) {
      const args = segmentArgs({
        encoder, maxBitrateMbps: 15, maxResolution: 1080, scale: true, is10Bit: false,
        width: 3840, height: 2160, hwDecode: "nvdec",
      });
      assert.equal(args.some((a) => a.startsWith("-hwaccel")), false, encoder);
      assert.equal(args.includes("cuda"), false, encoder);
      assert.equal(args.includes("nv12"), false, encoder);
    }
    // VideoToolbox hardwareDecode continues to take precedence cleanly when encoder is hevc_videotoolbox.
    const vt = segmentArgs({
      encoder: "hevc_videotoolbox", maxBitrateMbps: 15, maxResolution: 1080, scale: true, is10Bit: true,
      width: 3840, height: 2160, hardwareDecode: true, hwDecode: "nvdec",
    });
    assert.equal(valueOf(vt, "-hwaccel:v:0"), "videotoolbox");
    assert.equal(vt.includes("cuda"), false);
  });
});

// ---------- integration: real FFmpeg ----------

function findBin(name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const candidates = [process.env[`LUMEX_${name.toUpperCase()}_BIN`], path.resolve(__dirname, "../resources-bin", exe)];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return null;
}

const ffmpeg = findBin("ffmpeg");
const ffprobe = findBin("ffprobe");
const fixture = path.resolve(__dirname, "../fixtures/development-60s.mp4");
const canIntegrate = Boolean(ffmpeg && ffprobe && fs.existsSync(fixture));

test("Samsung network-only rate control preserves the average target and leaves other routes unchanged", () => {
  const { buildLiveTranscodeArgs } = require(path.join(distMain, "live-transcode.js"));
  const opts = { probe: { width: 3840, height: 2160, videoCodec: "hevc", audioCodec: "aac", audioChannels: 2 },
    encoder: "hevc_videotoolbox", maxBitrateMbps: 65 };
  const normal = buildLiveTranscodeArgs(opts);
  assert.equal(normal[normal.indexOf("-maxrate") + 1], "65M");
  const paced = buildLiveTranscodeArgs({ ...opts, networkOnly: true });
  assert.equal(paced[paced.indexOf("-b:v") + 1], "52M");
  assert.ok(!paced.includes("-maxrate") && !paced.includes("-bufsize"));
  for (const change of [{ encoder: "hevc_nvenc" }, { maxBitrateMbps: 0 }]) {
    assert.deepEqual(buildLiveTranscodeArgs({ ...opts, ...change, networkOnly: true }),
      buildLiveTranscodeArgs({ ...opts, ...change }));
  }
});

function localSource(file) {
  const size = fs.statSync(file).size;
  return { size, name: path.basename(file), local: true, createStream: (s, e) => fs.createReadStream(file, { start: s, end: e }) };
}

// The default launcher is the real media sandbox (Seatbelt on macOS). Elsewhere (Windows CI without
// the built sandbox launcher) run FFmpeg directly so the pipeline logic is still covered.
function testLaunch() {
  if (process.platform === "darwin") return undefined;
  return (bin, args) => ({ command: bin, args, env: process.env, cleanup() {} });
}

async function readAll(result) {
  if (Buffer.isBuffer(result.body)) return result.body;
  const chunks = [];
  for await (const c of result.body) chunks.push(c);
  return Buffer.concat(chunks);
}

function probePackets(file) {
  const r = spawnSync(ffprobe, ["-v", "error", "-show_entries", "packet=stream_index,pts_time,dts_time,duration_time,flags", "-of", "json", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).packets;
}

async function roundTrip(t, file, opts) {
  const hlsHost = new hls.WebShareHls({
    openSource: async (id) => (id === "fx" ? (opts.source ?? localSource(file)) : null),
    ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(),
    ...(opts.detectFlac ? { detectFlac: opts.detectFlac } : {}),
  });
  try {
    const movie = await hlsHost.movieInfo("fx");
    assert.equal(movie.delivery, "hls");
    if (opts.onInfo) opts.onInfo(movie);
    if (opts.variants.includes("a0-copy") && opts.variants.includes("a0-aac")) {
      const tv = { preferAac: true };
      assert.equal((await hlsHost.movieInfo("fx", tv)).audioTracks[0].delivered, "aac");
      const tvMaster = (await readAll(await hlsHost.hls("fx", "master.m3u8", new URLSearchParams("audio=a0"), tv))).toString();
      assert.match(tvMaster, /mp4a\.40\.2/);
      assert.match(tvMaster, /^a0-aac\/index\.m3u8$/m);
      assert.doesNotMatch(tvMaster, /a0-copy|ac-3|ec-3/);
      assert.equal((await hlsHost.movieInfo("fx")).audioTracks[0].delivered, "copy");
    }
    const master = (await readAll(await hlsHost.hls("fx", "master.m3u8", new URLSearchParams(opts.masterQuery || "")))).toString();
    const variants = [...master.matchAll(/^(a\d+-(?:copy|aac|flac)|noaudio)\/index\.m3u8$/gm)].map((m) => m[1]);
    assert.deepEqual(variants, opts.variants.slice(0, 1));
    assert.match(master, opts.codecs);
    const out = {};
    for (const variant of opts.variants) {
      const playlist = (await readAll(await hlsHost.hls("fx", `${variant}/index.m3u8`, new URLSearchParams()))).toString();
      const segs = [...playlist.matchAll(/^(\d+)\.m4s$/gm)].map((m) => Number(m[1]));
      const durations = [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
      assert.ok(segs.length >= 3, "several segments");
      const init = await readAll(await hlsHost.hls("fx", `${variant}/init.mp4`, new URLSearchParams()));
      assert.equal(init.toString("latin1", 4, 8), "ftyp");
      const parts = [init];
      for (const n of segs) {
        const seg = await readAll(await hlsHost.hls("fx", `${variant}/${n}.m4s`, new URLSearchParams(), { client: "dev" }));
        assert.equal(seg.toString("latin1", 4, 8), "moof", `segment ${n} starts with a fragment`);
        assert.ok(!seg.includes(Buffer.from("moov")), "segments carry no moov");
        parts.push(seg);
      }
      const joined = path.join(tmpRoot, `${path.basename(file)}-${variant}.mp4`);
      fs.writeFileSync(joined, Buffer.concat(parts));
      const packets = probePackets(joined);
      const video = packets.filter((p) => p.stream_index === 0);
      const audio = packets.filter((p) => p.stream_index === 1);
      // Video: every source frame arrives once, in decode order, and every segment starts on a keyframe.
      const dts = video.map((p) => Number(p.dts_time));
      for (let i = 1; i < dts.length; i += 1) assert.ok(dts[i] > dts[i - 1], `video dts increases at ${i}`);
      assert.equal(video.length, opts.frames, "no lost or duplicated frames");
      let boundary = 0;
      for (let i = 0; i < segs.length; i += 1) {
        const startPts = ffmpegArgs.HLS_TIMESTAMP_OFFSET_SEC + boundary;
        const first = video.find((p) => Math.abs(Number(p.pts_time) - startPts) < 0.002);
        assert.ok(first && first.flags.startsWith("K"), `segment ${i} begins with a keyframe at ${startPts}`);
        boundary += durations[i];
      }
      // Audio: contiguous (copy: exact; AAC: per-segment priming overlaps are bounded).
      let maxGap = 0;
      for (let i = 1; i < audio.length; i += 1) {
        const gap = Number(audio[i].pts_time) - (Number(audio[i - 1].pts_time) + Number(audio[i - 1].duration_time));
        maxGap = Math.max(maxGap, Math.abs(gap));
      }
      out[variant] = { maxGap, audio: audio.length };
      if (variant.endsWith("-copy")) assert.ok(maxGap < 0.001, `copied audio is contiguous (${maxGap})`);
      else assert.ok(maxGap < (opts.maxAacGap ?? 0.05), `converted audio boundary error stays below 50 ms (${maxGap})`);
      const lastVideo = video[video.length - 1];
      assert.ok(Math.abs(Number(lastVideo.pts_time) - ffmpegArgs.HLS_TIMESTAMP_OFFSET_SEC - opts.duration) < 0.5, "duration matches the source");
    }
    t.diagnostic(JSON.stringify(out));
    // Out-of-range segment and unknown audio track are rejected.
    assert.equal(await hlsHost.hls("fx", `${variants[0]}/9999.m4s`, new URLSearchParams()), null);
    assert.equal(await hlsHost.hls("fx", "master.m3u8", new URLSearchParams("audio=a9")), null);
    assert.equal(await hlsHost.hls("fx", "master.m3u8", new URLSearchParams("sound=opus")), null);
    // FLAC variants exist only for lossless tracks on a host whose FFmpeg can encode FLAC.
    // A default AAC playlist can still have an opt-in FLAC path on a capable host.
    const flacInit = await hlsHost.hls("fx", "a0-flac/init.mp4", new URLSearchParams());
    if (movie.audioTracks[0]?.lossless) assert.equal(flacInit?.contentType, "video/mp4");
    else assert.equal(flacInit, null);
    assert.equal(await hlsHost.hls("nope", "master.m3u8", new URLSearchParams()), null);
  } finally {
    hlsHost.close();
  }
}

describe("FFmpeg build identity for stored results", () => {
  const { toolBuildIdentity } = require(path.join(distMain, "web-share-hls-tool-id.js"));
  const dir = path.join(tmpRoot, "tool-id");
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const write = (bytes, name = `tool-${n += 1}`) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  };
  const copy = (from, mtime) => {
    const to = path.join(dir, `copy-${n += 1}`, path.basename(from));
    fs.mkdirSync(path.dirname(to));
    fs.copyFileSync(from, to);
    fs.utimesSync(to, mtime, mtime);
    return to;
  };

  /** A thin 64-bit Mach-O: one segment, LC_UUID (unless uuid is null), and a code signature after the code. */
  function machO(uuid, signature = Buffer.alloc(64, 0xaa)) {
    const code = Buffer.alloc(4096, 0x90);
    const seg = Buffer.alloc(72);
    seg.writeUInt32LE(0x19, 0);
    seg.writeUInt32LE(72, 4);
    seg.write("__LINKEDIT", 8);
    seg.writeBigUInt64LE(BigInt(code.length + signature.length), 48);
    const cmds = [seg];
    if (uuid !== null) {
      const lc = Buffer.alloc(24);
      lc.writeUInt32LE(0x1b, 0);
      lc.writeUInt32LE(24, 4);
      Buffer.from(uuid, "hex").copy(lc, 8);
      cmds.push(lc);
    }
    const sig = Buffer.alloc(16);
    sig.writeUInt32LE(0x1d, 0);
    sig.writeUInt32LE(16, 4);
    cmds.push(sig);
    const body = Buffer.concat(cmds);
    const header = Buffer.alloc(32);
    header.writeUInt32LE(0xfeedfacf, 0);
    header.writeUInt32LE(0x0100000c, 4); // arm64
    header.writeUInt32LE(2, 12);
    header.writeUInt32LE(cmds.length, 16);
    header.writeUInt32LE(body.length, 20);
    sig.writeUInt32LE(32 + body.length + code.length, 8);
    sig.writeUInt32LE(signature.length, 12);
    return Buffer.concat([header, Buffer.concat(cmds), code, signature]);
  }

  /** A PE32+ (x64) image; `cert` is appended as its Authenticode certificate table. */
  function pe({ checksum = 0, cert, codeByte = 0x90 } = {}) {
    const lfanew = 0x80;
    const opt = lfanew + 24;
    const image = Buffer.alloc(0x400 + 2048, 0);
    image.write("MZ", 0, "latin1");
    image.writeUInt32LE(lfanew, 0x3c);
    image.writeUInt32BE(0x50450000, lfanew);
    image.writeUInt16LE(0x8664, lfanew + 4);
    image.writeUInt16LE(112 + 16 * 8, lfanew + 20);
    image.writeUInt16LE(0x20b, opt);
    image.writeUInt32LE(checksum, opt + 64);
    image.writeUInt32LE(16, opt + 108);
    image.fill(codeByte, 0x400);
    if (!cert) return image;
    image.writeUInt32LE(image.length, opt + 112 + 4 * 8);
    image.writeUInt32LE(cert.length, opt + 112 + 4 * 8 + 4);
    return Buffer.concat([image, cert]);
  }

  test("the bundled tools keep their identity when copied elsewhere, dated anew or re-signed", { skip: ffmpeg && ffprobe ? false : "ffmpeg/ffprobe missing" }, async (t) => {
    const probeId = await toolBuildIdentity(ffprobe);
    assert.match(probeId ?? "", process.platform === "win32" ? /^pe:8664:[0-9a-f]{64}$/ : /^macho:\d+\.\d+:[0-9a-f]{32}$/);
    assert.equal(await toolBuildIdentity(copy(ffprobe, new Date("2001-02-03T04:05:06Z"))), probeId);
    assert.notEqual(await toolBuildIdentity(ffmpeg), probeId, "another build is another identity");
    if (process.platform !== "darwin") return t.diagnostic("re-signing is checked on macOS");
    const resigned = copy(ffprobe, new Date());
    const sign = spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime", "--identifier", "lumex.test", resigned]);
    assert.equal(sign.status, 0, String(sign.stderr));
    assert.notDeepEqual(fs.readFileSync(resigned), fs.readFileSync(ffprobe), "signing changed the bytes");
    assert.equal(await toolBuildIdentity(resigned), probeId);
  });

  test("Mach-O: the linker's UUID decides, the signature, path and date do not", async () => {
    const a = "0123456789abcdef0123456789abcdef";
    const id = await toolBuildIdentity(write(machO(a)));
    assert.equal(id, `macho:${0x0100000c}.0:${a}`);
    assert.equal(await toolBuildIdentity(write(machO(a, Buffer.alloc(200, 0x55)))), id, "re-signed");
    assert.equal(await toolBuildIdentity(copy(write(machO(a)), new Date("2010-01-01"))), id);
    assert.notEqual(await toolBuildIdentity(write(machO("f123456789abcdef0123456789abcdef"))), id, "a different build");
    assert.equal(await toolBuildIdentity(write(machO(null))), undefined, "no UUID: unknown");
    assert.equal(await toolBuildIdentity(write(machO("00000000000000000000000000000000"))), undefined);
    const broken = machO(a);
    broken.writeUInt32LE(0xffffff, 20); // sizeofcmds past the end of the file
    assert.equal(await toolBuildIdentity(write(broken)), undefined);
  });

  test("Mach-O universal binaries name every slice", async () => {
    const x64 = machO("11111111111111111111111111111111");
    x64.writeUInt32LE(0x01000007, 4);
    const arm = machO("22222222222222222222222222222222");
    const fat = Buffer.alloc(0x1000);
    fat.writeUInt32BE(0xcafebabe, 0);
    fat.writeUInt32BE(2, 4);
    fat.writeUInt32BE(0x01000007, 8);
    fat.writeUInt32BE(0x1000, 16);
    fat.writeUInt32BE(x64.length, 20);
    fat.writeUInt32BE(0x0100000c, 28);
    fat.writeUInt32BE(0x1000 + x64.length, 36);
    fat.writeUInt32BE(arm.length, 40);
    assert.equal(await toolBuildIdentity(write(Buffer.concat([fat, x64, arm]))),
      `macho:${0x01000007}.0:${"1".repeat(32)},${0x0100000c}.0:${"2".repeat(32)}`);
  });

  test("PE: the Authenticode signature, CheckSum, path and date do not count; any other byte does", async () => {
    const unsigned = await toolBuildIdentity(write(pe()));
    assert.match(unsigned, /^pe:8664:[0-9a-f]{64}$/);
    const signed = await toolBuildIdentity(write(pe({ checksum: 0x1234, cert: Buffer.alloc(512, 0x31) })));
    assert.equal(signed, unsigned, "signing an unsigned build");
    assert.equal(await toolBuildIdentity(write(pe({ checksum: 0x9999, cert: Buffer.alloc(1024, 0x32) }))), unsigned, "re-signed");
    assert.equal(await toolBuildIdentity(copy(write(pe()), new Date("2010-01-01"))), unsigned);
    assert.notEqual(await toolBuildIdentity(write(pe({ codeByte: 0xcc }))), unsigned, "a different build");
    const outside = pe({ cert: Buffer.alloc(64) });
    outside.writeUInt32LE(1 << 30, 0x80 + 24 + 112 + 4 * 8);
    assert.equal(await toolBuildIdentity(write(outside)), undefined, "a certificate table outside the file");
  });

  test("a build replaced at the same path is read again; unreadable or unknown files have no identity", async () => {
    const file = write(machO("33333333333333333333333333333333"), "replaced");
    assert.match(await toolBuildIdentity(file), /3{32}$/);
    assert.equal(await toolBuildIdentity(file), await toolBuildIdentity(file));
    fs.writeFileSync(file, machO("44444444444444444444444444444444"));
    fs.utimesSync(file, new Date("2020-01-01"), new Date("2020-01-01"));
    assert.match(await toolBuildIdentity(file), /4{32}$/);
    assert.equal(await toolBuildIdentity(path.join(dir, "missing")), undefined);
    assert.equal(await toolBuildIdentity(dir), undefined);
    assert.equal(await toolBuildIdentity(write("#!/bin/sh\nexec ffprobe \"$@\"\n".padEnd(200))), undefined);
  });
});

describe("FFmpeg integration", { skip: canIntegrate ? false : "ffmpeg/ffprobe or fixture missing" }, () => {
  test("H.264 + AAC MKV (copy) round-trips into contiguous fMP4 HLS", async (t) => {
    const mkv = path.join(tmpRoot, "fixture.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));
    const frames = probePackets(mkv).filter((p) => p.stream_index === 0).length;
    await roundTrip(t, mkv, { variants: ["a0-copy"], codecs: /CODECS="avc1\.64[0-9A-F]{4},mp4a\.40\.2"/, frames, duration: 60 });
  });

  // Cleaned uploads are FFmpeg's piped Matroska (unknown-size Segment, no Cues) plus Lumex's index:
  // appended after the last cluster, or reserved behind a Void filler that segments must not read.
  async function pipedMkv(transform) {
    const { spawn } = require("node:child_process");
    const { Readable: R } = require("node:stream");
    const proc = spawn(ffmpeg, ["-v", "error", "-i", fixture, "-c", "copy", "-metadata", "DURATION=60.000000000", "-f", "matroska", "pipe:1"], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = [];
    for await (const c of transform(R.toWeb(proc.stdout))) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
  }
  const indexMod = () => require(path.join(distMain, "matroska-index.js"));

  test("Lumex upload with appended Cues", async (t) => {
    const file = path.join(tmpRoot, "appended.mkv");
    fs.writeFileSync(file, await pipedMkv((body) => indexMod().appendMatroskaIndex(body)));
    const frames = probePackets(fixture).filter((p) => p.stream_index === 0).length;
    await roundTrip(t, file, { variants: ["a0-copy"], codecs: /avc1/, frames, duration: 60 });
  });

  test("Lumex upload with reserved Cues behind a Void filler", async (t) => {
    const file = path.join(tmpRoot, "reserved.mkv");
    let outcome;
    const size = fs.statSync(fixture).size;
    fs.writeFileSync(file, await pipedMkv((body) => indexMod().reserveMatroskaIndex(body, size + 8 * 1024 * 1024, (o, filler) => { outcome = { o, filler }; })));
    assert.equal(outcome.o, "reserved");
    assert.ok(outcome.filler > 4 * 1024 * 1024, `filler ${outcome.filler}`);
    // Count bytes the worker inputs read: the filler must not be streamed.
    let read = 0;
    const src = localSource(file);
    // Count what segment and init workers read (the probe prefix at offset 0 is a fixed 8 MiB).
    const counting = { ...src, createStream: (s, e) => { const st = src.createStream(s, e); if (s > 0) st.on("data", (c) => { read += c.length; }); return st; } };
    const frames = probePackets(fixture).filter((p) => p.stream_index === 0).length;
    await roundTrip(t, file, { variants: ["a0-copy"], codecs: /avc1/, frames, duration: 60, source: counting });
    assert.ok(read < size * 1.5, `filler not read (${read} bytes read for a ${size} byte movie, ${outcome.filler} byte filler)`);
  });

  test("TrueHD converted to AAC per segment (boundary error measured)", async (t) => {
    const file = path.join(tmpRoot, "truehd.mkv");
    const args = ["-v", "error", "-y", "-i", fixture, "-t", "30", "-c:v", "copy", "-c:a", "truehd", "-strict", "-2", "-ac", "2", file];
    if (![ffmpeg, "ffmpeg"].some((bin) => spawnSync(bin, args).status === 0)) return t.skip("no FFmpeg with a TrueHD encoder for the fixture");
    const frames = probePackets(file).filter((p) => p.stream_index === 0).length;
    await roundTrip(t, file, { variants: ["a0-aac"], codecs: /mp4a\.40\.2/, frames, duration: 30, maxAacGap: 0.05 });
  });

  test("TrueHD 5.1 24-bit sent as lossless FLAC with every channel (?sound=flac)", async (t) => {
    const file = path.join(tmpRoot, "truehd-51.mkv");
    const args = ["-v", "error", "-y", "-i", fixture, "-t", "30", "-c:v", "copy", "-af", "pan=5.1(side)|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0,aformat=sample_fmts=s32",
      "-c:a", "truehd", "-strict", "-2", file];
    if (![ffmpeg, "ffmpeg"].some((bin) => spawnSync(bin, args).status === 0)) return t.skip("no FFmpeg with a TrueHD encoder for the fixture");
    const hasFlac = require(path.join(distMain, "flac-support.js")).hasFlacEncoder(spawnSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout || "");
    if (!hasFlac) return t.skip("this FFmpeg has no FLAC encoder (rebuild the bundled FFmpeg)");
    const frames = probePackets(file).filter((p) => p.stream_index === 0).length;
    let lossless;
    await roundTrip(t, file, {
      variants: ["a0-flac"], codecs: /CODECS="avc1\.[0-9A-F]+,fLaC"/, frames, duration: 30, masterQuery: "sound=flac",
      onInfo: (movie) => { lossless = movie.audioTracks[0].lossless; },
    });
    assert.equal(lossless, true);
    const joined = path.join(tmpRoot, "truehd-51.mkv-a0-flac.mp4");
    const pr = spawnSync(ffprobe, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name,channels,bits_per_raw_sample", "-of", "json", joined], { encoding: "utf8" });
    const stream = JSON.parse(pr.stdout).streams[0];
    assert.deepEqual([stream.codec_name, stream.channels, Number(stream.bits_per_raw_sample)], ["flac", 6, 24]);
    // Lossless: the decoded PCM is bit-identical to the decoded TrueHD, across every segment boundary.
    const pcmMd5 = (f) => spawnSync(ffmpeg, ["-v", "error", "-i", f, "-map", "0:a", "-c:a", "pcm_s32le", "-f", "md5", "-"], { encoding: "utf8" }).stdout.trim();
    assert.equal(pcmMd5(joined), pcmMd5(file));
    // Without a FLAC encoder the track is not offered as lossless and ?sound=flac keeps the AAC path.
    await roundTrip(t, file, {
      variants: ["a0-aac"], codecs: /mp4a\.40\.2/, frames, duration: 30, masterQuery: "sound=flac", detectFlac: async () => false,
      onInfo: (movie) => { lossless = movie.audioTracks[0].lossless; },
    });
    assert.equal(lossless, undefined);
  });

  test("a released preload's pipeline is continued by the same viewer's next token", async () => {
    const mkv = path.join(tmpRoot, "handoff.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));
    let workers = 0;
    const base = testLaunch();
    // macOS runs the real sandbox launcher, which cannot be wrapped here: worker counts are checked elsewhere.
    const launch = base ? (bin, args) => {
      if (args.includes("pipe:1") && args.includes("-movflags")) workers += 1;
      return base(bin, args);
    } : undefined;
    const counted = Boolean(base);
    const host = new hls.WebShareHls({ openSource: async () => localSource(mkv), ffmpegPath: ffmpeg, ffprobePath: ffprobe, ...(launch ? { launch } : {}) });
    try {
      await host.movieInfo("fx");
      await readAll(await host.hls("fx", "master.m3u8", new URLSearchParams(), { client: "tok-a", owner: "viewer-1" }));
      // Detail preload: segments 2-3 under token A, then the token is released.
      for (const n of [2, 3]) await readAll(await host.hls("fx", `a0-copy/${n}.m4s`, new URLSearchParams(), { client: "tok-a", owner: "viewer-1" }));
      const afterPreload = workers;
      if (counted) assert.ok(afterPreload >= 1, "the preload started a pipeline");
      host.handOffClient("tok-a", "viewer-1");
      // Another viewer cannot take it over.
      await readAll(await host.hls("fx", "a0-copy/4.m4s", new URLSearchParams(), { client: "tok-x", owner: "viewer-2" }));
      if (counted) assert.equal(workers, afterPreload + 1, "a different owner starts its own pipeline");
      // Play under token B of the same viewer continues the preload's run.
      const seg = await readAll(await host.hls("fx", "a0-copy/4.m4s", new URLSearchParams(), { client: "tok-b", owner: "viewer-1" }));
      assert.equal(seg.toString("latin1", 4, 8), "moof");
      if (counted) assert.equal(workers, afterPreload + 1, "no new pipeline for the handed-off continuation");
    } finally {
      host.close();
    }
  });

  test("cold cloud movieInfo shares the Matroska probe and Cues ranges", async (t) => {
    const srt = path.join(tmpRoot, "inspection.srt");
    const mkv = path.join(tmpRoot, "inspection.mkv");
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:02,500\nHello\n");
    const args = ["-v", "error", "-y", "-stream_loop", "3", "-i", fixture, "-i", srt,
      "-map", "0", "-map", "1", "-c", "copy", "-c:s", "srt", mkv];
    if (![ffmpeg, "ffmpeg"].some((bin) => spawnSync(bin, args).status === 0)) {
      return t.skip("no FFmpeg with an SRT demuxer to build the subtitle fixture");
    }
    const source = localSource(mkv);
    const reads = [];
    let version = "1";
    const host = new hls.WebShareHls({
      openSource: async () => ({
        ...source, local: false, version,
        createStream(start, end) {
          reads.push([start, end]);
          return source.createStream(start, end);
        },
      }),
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(),
    });
    try {
      const probeBytes = 8 * 1024 * 1024;
      for (const currentVersion of ["1", "2"]) {
        version = currentVersion;
        reads.length = 0;
        const movie = await host.movieInfo("fx");
        assert.equal(movie.delivery, "hls");
        assert.doesNotMatch(movie.playback.reason ?? "", /Cannot stream/);
        assert.equal(movie.subtitleTracks[0].available, true);
        assert.equal(movie.subtitleTracks[0].pageSeconds, 30);
        assert.equal(reads.length, 2, JSON.stringify(reads));
        const [prefix, cues] = reads;
        assert.deepEqual(prefix, [0, probeBytes - 1]);
        assert.ok(cues[0] >= probeBytes, "Cues must be outside the probe prefix");
        await host.movieInfo("fx");
        assert.equal(reads.length, 2, "warm inspection performs no source reads");
      }
    } finally {
      host.close();
    }
  });

  test("shared inspection and init replace the workers when they arrive first, and never hold up a start", async () => {
    const mkv = path.join(tmpRoot, "derived.mkv");
    assert.equal(spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]).status, 0);
    const base = localSource(mkv);
    const prefixEnd = Math.min(base.size, 8 * 1024 * 1024) - 1;
    const stored = new Map();
    let workers = [];
    let prefixReads = [];
    // stall: the probe's prefix read opens but never answers, like a Drive range that is not in RAM.
    const run = async (readShared, { stall = false } = {}) => {
      const writes = [];
      workers = [];
      prefixReads = [];
      const host = new hls.WebShareHls({
        openSource: async () => ({
          ...base, local: false,
          createStream(start, end, signal) {
            if (start !== 0 || end !== prefixEnd) return base.createStream(start, end);
            prefixReads.push(signal);
            if (!stall) return base.createStream(start, end);
            return new Promise((resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
          },
          derived: { read: async () => undefined, readShared, write: (name, data) => { writes.push(name); stored.set(name, data); } },
        }),
        ffmpegPath: ffmpeg, ffprobePath: ffprobe,
        launch: (command, args) => { workers.push(command); return { command, args, env: process.env, cleanup() {} }; },
      });
      try {
        await readAll(await host.hls("fx", "master.m3u8", new URLSearchParams()));
        return { init: await readAll(await host.hls("fx", "a0-copy/init.mp4", new URLSearchParams())), writes };
      } finally {
        host.close();
      }
    };
    const made = await run(() => new Promise(() => {}));
    assert.deepEqual(workers, [ffprobe, ffmpeg]);
    assert.deepEqual(made.writes.map((name) => name.split("|")[0]).sort(), ["init", "probe"], "a lookup that never answers is not waited for");
    assert.equal(prefixReads.length, 1, "a missing result reads the prefix once");
    const hit = await run(async (name) => stored.get(name));
    assert.ok(hit.init.equals(made.init));
    assert.deepEqual(hit.writes, []);
    // The init is not held up for its lookup, so FFmpeg may start and is then stopped.
    assert.ok(!workers.includes(ffprobe), "an inspection that arrived during the header read starts no worker");
    // A shared result ends the wait for a prefix that never answers, and stops that read.
    const late = await Promise.race([
      run(async (name) => stored.get(name), { stall: true }),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
    ]);
    assert.notEqual(late, "timeout", "a shared result does not wait for the prefix");
    assert.ok(late.init.equals(made.init));
    assert.ok(!workers.includes(ffprobe));
    assert.equal(prefixReads.length, 1);
    assert.equal(prefixReads[0]?.aborted, true, "the abandoned prefix read was stopped");
    for (const bad of [async () => { throw new Error("offline"); }, async () => Buffer.from("not a result"), async () => Buffer.from("null")]) {
      const again = await run(bad);
      assert.ok(again.init.equals(made.init));
      assert.equal(again.writes.length, 2, "an unusable result is made again");
      assert.equal(prefixReads.length, 1);
      assert.equal(prefixReads[0]?.aborted, false);
    }
  });

  test("cloud movieInfo: a shared probe stops the prefix read; a miss reads it once and checks the header first", async () => {
    const mkv = path.join(tmpRoot, "shared-prefix.mkv");
    // With a text subtitle track the index readers read the head and Cues too (when an FFmpeg can mux it).
    const srt = path.join(tmpRoot, "shared-prefix.srt");
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:02,500\nHello\n");
    const withSubs = [ffmpeg, "ffmpeg"].some((bin) => spawnSync(bin, ["-v", "error", "-y", "-stream_loop", "3", "-i", fixture, "-i", srt,
      "-map", "0", "-map", "1", "-c", "copy", "-c:s", "srt", mkv]).status === 0);
    if (!withSubs) assert.equal(spawnSync(ffmpeg, ["-v", "error", "-y", "-stream_loop", "3", "-i", fixture, "-c", "copy", mkv]).status, 0);
    const stored = new Map();
    const inspect = async ({ readShared, file = mkv, stall = false }) => {
      const reads = [];
      const prefixStreams = [];
      const workers = [];
      const writes = [];
      const local = localSource(file);
      const prefixEnd = Math.min(local.size, 8 * 1024 * 1024) - 1;
      const host = new hls.WebShareHls({
        openSource: async () => ({
          ...local, name: "movie.mkv", local: false,
          createStream(start, end, signal) {
            reads.push([start, end]);
            // The stream opens but its bytes never come.
            const stream = stall && start === 0 && end === prefixEnd ? new Readable({ read() {} }) : local.createStream(start, end);
            if (start === 0 && end === prefixEnd) prefixStreams.push({ stream, signal });
            return stream;
          },
          derived: { read: async () => undefined, readShared, write: (name, data) => { writes.push(name); stored.set(name, data); } },
        }),
        ffmpegPath: ffmpeg, ffprobePath: ffprobe,
        launch: (command, args) => { workers.push(command); return { command, args, env: process.env, cleanup() {} }; },
      });
      try {
        const movie = await Promise.race([
          host.movieInfo("fx").catch((err) => ({ err })),
          new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
        ]);
        await new Promise((resolve) => setImmediate(resolve));
        return { movie, reads, prefixStreams, workers, writes };
      } finally {
        host.close();
      }
    };
    const made = await inspect({ readShared: async () => undefined });
    assert.equal(made.movie.delivery, "hls");
    assert.equal(made.prefixStreams.length, 1, "a miss reads the prefix once");
    assert.deepEqual(made.workers, [ffprobe]);
    assert.ok(made.writes.some((name) => name.startsWith("probe|")));
    assert.equal(made.reads.filter(([start]) => start === 0).length, 1);

    const hit = await inspect({ readShared: async (name) => stored.get(name), stall: true });
    assert.notEqual(hit.movie, "timeout", "a shared result does not wait for a prefix that never answers");
    assert.deepEqual(hit.movie.audioTracks, made.movie.audioTracks);
    assert.deepEqual(hit.workers, []);
    assert.equal(hit.prefixStreams.length, 1);
    assert.equal(hit.prefixStreams[0].stream.destroyed, true, "the abandoned prefix read was stopped, not left downloading");
    assert.deepEqual(hit.movie.subtitleTracks, made.movie.subtitleTracks);
    const keys = hit.reads.map(([start, end]) => `${start}-${end}`);
    assert.equal(new Set(keys).size, keys.length, `no range is read twice: ${keys}`);
    assert.ok(hit.reads.filter(([start]) => start === 0).length <= 2, "besides the stopped prefix, at most the index head starts at 0");
    if (withSubs) assert.ok(hit.reads.length > 1, "the index readers ran");

    // Without a usable shared result, nothing is parsed before the header passes.
    const notVideo = path.join(tmpRoot, "not-a-video.mkv");
    fs.writeFileSync(notVideo, Buffer.alloc(64 * 1024, 0x41));
    for (const readShared of [async () => undefined, async () => { throw new Error("offline"); }, async () => Buffer.from("[]"), () => new Promise(() => {})]) {
      const blocked = await inspect({ readShared, file: notVideo });
      assert.match(blocked.movie.err?.message ?? "", /File blocked/);
      assert.equal(blocked.prefixStreams.length, 1);
      assert.deepEqual(blocked.workers, [], "no parser saw the bytes");
    }
  });

  test("text subtitles extract to WebVTT; cancelled segments free their worker slots", async (t) => {
    const srtFile = path.join(tmpRoot, "subs.srt");
    fs.writeFileSync(srtFile, "1\n00:00:01,000 --> 00:00:02,500\nHello <i>world</i>\n\n2\n00:00:30,000 --> 00:00:31,000\nSecond\n");
    const mkv = path.join(tmpRoot, "subbed.mkv");
    // The bundled FFmpeg has no SRT demuxer; any FFmpeg on PATH can build this fixture instead.
    const muxArgs = ["-v", "error", "-y", "-i", fixture, "-i", srtFile, "-map", "0", "-map", "1", "-c", "copy", "-c:s", "srt", "-metadata:s:s:0", "language=eng", mkv];
    const made = [ffmpeg, "ffmpeg"].some((bin) => spawnSync(bin, muxArgs).status === 0);
    if (!made) return t.skip("no FFmpeg with an SRT demuxer to build the subtitle fixture");
    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "fx" ? localSource(mkv) : null),
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(), maxConcurrentWorkers: 1,
    });
    try {
      const movie = await host.movieInfo("fx");
      assert.deepEqual(movie.subtitleTracks, [{ id: "s0", label: "English", available: true, language: "eng" }]);
      const vtt = (await readAll(await host.subtitle("fx", "s0"))).toString();
      assert.equal(vtt, "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHello <i>world</i>\n\n00:00:30.000 --> 00:00:31.000\nSecond\n");
      assert.equal(await host.subtitle("fx", "s1"), null);
      assert.equal(await host.subtitle("fx", "a0"), null);
      // With one worker slot, an abandoned request must not block the next one.
      await readAll(await host.hls("fx", "master.m3u8", new URLSearchParams()));
      for (let i = 0; i < 3; i += 1) {
        const abort = new AbortController();
        const pending = host.hls("fx", "a0-copy/5.m4s", new URLSearchParams(), { signal: abort.signal, client: "dev" });
        abort.abort();
        await assert.rejects(pending, { name: "AbortError" });
      }
      // A seek supersedes the same client's far-away request.
      const far = await host.hls("fx", "a0-copy/1.m4s", new URLSearchParams(), { client: "dev" });
      const near = await host.hls("fx", "a0-copy/9.m4s", new URLSearchParams(), { client: "dev" });
      assert.equal((await readAll(near)).toString("latin1", 4, 8), "moof");
      assert.ok(far.body.destroyed, "the stale segment was cancelled");
    } finally {
      host.close();
    }
  });

  test("a cancelled first copy segment keeps its pipeline for the retry, then expires; a seek ends it at once", async () => {
    const mkv = path.join(tmpRoot, "startup-retry.mkv");
    assert.equal(spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]).status, 0);
    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "fx" ? localSource(mkv) : null),
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(), maxConcurrentWorkers: 1,
    });
    const query = new URLSearchParams();
    const sessions = host["sessions"];
    const cancelFirst = async (index) => {
      const abort = new AbortController();
      const pending = host.hls("fx", `a0-copy/${index}.m4s`, query, { signal: abort.signal, client: "dev" });
      const rejected = assert.rejects(pending, { name: "AbortError" });
      const deadline = Date.now() + 5000;
      // Cancel once the request waits on its pipeline, before the worker's first fragment.
      while (![...sessions].some((s) => s.startIndex === index && !s.isIdle()) && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const session = [...sessions].find((s) => s.startIndex === index);
      assert.ok(session, "the request started a pipeline");
      abort.abort();
      await rejected;
      return session;
    };
    try {
      await readAll(await host.hls("fx", "master.m3u8", query));
      const first = await cancelFirst(3);
      const retry = await readAll(await host.hls("fx", "a0-copy/3.m4s", query, { client: "dev" }));
      assert.equal(retry.toString("latin1", 4, 8), "moof");
      assert.ok(sessions.size === 1 && sessions.has(first), "the retry joined the running pipeline");

      const second = await cancelFirst(0);
      assert.ok(sessions.has(second));
      await readAll(await host.hls("fx", "a0-copy/9.m4s", query, { client: "dev" }));
      assert.equal(sessions.has(second), false, "a seek does not wait for the retry window");

      const third = await cancelFirst(1);
      const deadline = Date.now() + 5000;
      while (sessions.has(third) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(sessions.size, 0, "an abandoned start is dropped after the retry window");
    } finally {
      host.close();
    }
  });

  test("a separate short-worker pool keeps probes from evicting another viewer's idle session", async () => {
    const mkv = path.join(tmpRoot, "pool.mkv");
    assert.equal(spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]).status, 0);
    const other = path.join(tmpRoot, "pool-other.mkv");
    fs.copyFileSync(mkv, other);
    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "fx" ? localSource(mkv) : id === "other" ? localSource(other) : null),
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(), maxConcurrentWorkers: 1, maxShortWorkers: 1,
    });
    try {
      await readAll(await host.hls("fx", "master.m3u8", new URLSearchParams()));
      await readAll(await host.hls("fx", "a0-copy/0.m4s", new URLSearchParams(), { client: "viewer-a" }));
      const sessions = host["sessions"];
      assert.equal(sessions.size, 1);
      const [session] = sessions;
      assert.ok(session.holdingSlots && session.isIdle(), "the stream is between segments");
      await host.movieInfo("other"); // a third viewer opens a different title
      assert.equal(sessions.size, 1, "probing did not evict the playback session");
      assert.ok(sessions.has(session));
    } finally {
      host.close();
    }
  });

  test("HEVC 10-bit HDR10 with B-frames + AC-3 (copy and AAC variants)", async (t) => {
    const mkv = path.join(tmpRoot, "hevc.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-t", "20", "-c:v", "libx265", "-preset", "ultrafast",
      "-x265-params", "keyint=48:min-keyint=48:bframes=3:log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
      "-pix_fmt", "yuv420p10le", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc",
      "-c:a", "ac3", "-ac", "2", mkv]);
    if (r.status !== 0) return t.skip("this FFmpeg cannot encode the HEVC/AC-3 fixture");
    const frames = probePackets(mkv).filter((p) => p.stream_index === 0).length;
    await roundTrip(t, mkv, { variants: ["a0-copy", "a0-aac"], codecs: /CODECS="hvc1\.2\.4\.L\d+\.[0-9A-F.]+,ac-3"[^\n]*VIDEO-RANGE=PQ/, frames, duration: 20 });
    // HDR signaling survives repackaging: check the decoded first frame, not just boxes.
    const joined = path.join(tmpRoot, "hevc.mkv-a0-copy.mp4");
    const fr = spawnSync(ffprobe, ["-v", "error", "-read_intervals", "%+#1", "-select_streams", "v", "-show_entries", "frame=color_transfer,color_primaries:stream=codec_tag_string", "-of", "json", joined], { encoding: "utf8" });
    const parsed = JSON.parse(fr.stdout);
    assert.equal(parsed.streams[0].codec_tag_string, "hvc1");
    assert.equal(parsed.frames[0].color_transfer, "smpte2084");
    assert.equal(parsed.frames[0].color_primaries, "bt2020");
  });

  test("TV Sharing cap produces continuous MPEG-TS and HEVC HLS with the selected audio", async (t) => {
    const args = ffmpegArgs.buildSegmentArgs({
      videoCodec: "hevc",
      audio: { ordinal: 0, mode: "copy", aacChannels: 2 },
      transcode: {
        encoder: "hevc_videotoolbox",
        maxBitrateMbps: 15,
        maxResolution: 1080,
        scale: true,
        is10Bit: true,
        colorPrimaries: "bt2020",
        colorTransfer: "smpte2084",
        colorSpace: "bt2020nc",
      },
    });
    assert.ok(args.includes("hevc_videotoolbox"));
    assert.ok(args.includes("hvc1"));
    assert.ok(args.includes("-vf") && args[args.indexOf("-vf") + 1].includes("min(ih,1080)"));
    assert.ok(args.includes("-maxrate") && args[args.indexOf("-maxrate") + 1] === "15M");

    const mkv = path.join(tmpRoot, "downsample-1080p.mkv");
    const r = spawnSync(ffmpeg, [
      "-v", "error", "-y", "-i", fixture, "-t", "10",
      "-map", "0:v:0", "-map", "0:a:0", "-map", "0:a:0",
      "-vf", "scale=1920:1080", "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a:0", "copy", "-c:a:1", "ac3", mkv,
    ]);
    if (r.status !== 0) return t.skip("could not build 1080p fixture");

    const { defaultLaunch } = require(path.join(distMain, "web-share-hls-workers.js"));
    const liveArgs = [];
    const host = new hls.WebShareHls({
      launch(bin, args, kind, nvdec) {
        if (args.includes("mpegts")) liveArgs.push(args);
        return defaultLaunch(bin, args, kind, nvdec);
      },
      openSource: async (id) => (id === "ds" ? localSource(mkv) : null),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      getQualityCap: () => ({ maxBitrateMbps: 8, maxResolution: 720 }),
    });
    try {
      const info = await host.movieInfo("ds");
      assert.equal(info.playback.mode, "transcoded");
      assert.equal(info.playback.deliveredVideoCodec, "HEVC");
      assert.match(info.playback.reason, /720p/);
      assert.deepEqual(info.playback.capped, { maxBitrateMbps: 8, maxResolution: 720 });
      assert.equal(await host.overQualityCap("ds"), true);
      assert.equal(await host.overQualityCap("missing"), false);

      for (const start of [0, 5]) {
        const query = new URLSearchParams("audio=a1&start=" + start);
        const live = await host.live("ds", query, false, { client: "tv" });
        assert.equal(live.contentType, "video/mpeg");
        assert.equal(live.liveMaxMbps, 8);
        const args = liveArgs.shift();
        if (process.platform === "darwin") {
          assert.ok(args?.includes("hevc_videotoolbox"), "exercise the default macOS live encoder");
          assert.equal(args[args.indexOf("-b:v") + 1], "6M");
          assert.ok(!args.includes("-maxrate") && !args.includes("-bufsize"));
        }
        const bytes = await readAll(live);
        assert.equal(bytes[0], 0x47);
        assert.equal(bytes.length % 188, 0);
        const file = path.join(tmpRoot, "live-" + start + ".ts");
        fs.writeFileSync(file, bytes);
        const check = spawnSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_name,width,height,duration", "-of", "json", file], { encoding: "utf8" });
        assert.equal(check.status, 0, check.stderr);
        const [video, audio] = JSON.parse(check.stdout).streams;
        assert.equal(video.codec_name, "hevc");
        assert.equal(video.height, 720);
        assert.equal(audio.codec_name, "ac3");
        assert.ok(Math.abs(Number(video.duration) - (10 - start)) < 0.3, check.stdout);
        assert.ok(Math.abs(Number(audio.duration) - Number(video.duration)) < 0.3, check.stdout);
      }
      assert.equal(await host.live("ds", new URLSearchParams("audio=a9"), false, {}), null);
      assert.equal(await host.live("ds", new URLSearchParams("start=-1"), false, {}), null);

      const master = (await host.hls("ds", "master.m3u8", new URLSearchParams())).body.toString("utf8");
      assert.match(master, /CODECS="hvc1\./);
      assert.match(master, /RESOLUTION=1280x720/);

      const init = (await host.hls("ds", "a0-copy/init.mp4", new URLSearchParams())).body;
      const seg0 = await readAll(await host.hls("ds", "a0-copy/0.m4s", new URLSearchParams(), { client: "dev" }));
      assert.equal(seg0.toString("latin1", 4, 8), "moof");
      const seg1 = await readAll(await host.hls("ds", "a0-copy/1.m4s", new URLSearchParams(), { client: "dev" }));
      assert.equal(seg1.toString("latin1", 4, 8), "moof");
      const joined = path.join(tmpRoot, "downsample-out.mp4");
      fs.writeFileSync(joined, Buffer.concat([init, seg0, seg1]));
      const probe = JSON.parse(
        spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,codec_tag_string,width,height", "-of", "json", joined], { encoding: "utf8" }).stdout,
      );
      assert.equal(probe.streams[0].codec_name, "hevc");
      assert.equal(probe.streams[0].codec_tag_string, "hvc1");
      assert.equal(probe.streams[0].height, 720);
    } finally {
      host.close();
    }
  });

  test("?video=h264: HEVC 10-bit HDR10 becomes 8-bit SDR H.264 (tone-mapped, capped at 1080p)", async (t) => {
    const mkv = path.join(tmpRoot, "h264-fallback-hdr.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-t", "7", "-vf", "scale=2560:1440", "-c:v", "libx265", "-preset", "ultrafast",
      "-x265-params", "keyint=48:min-keyint=48:log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
      "-pix_fmt", "yuv420p10le", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-c:a", "copy", mkv]);
    if (r.status !== 0) return t.skip("this FFmpeg cannot encode the HEVC fixture");
    const filters = spawnSync(ffmpeg, ["-hide_banner", "-filters"], { encoding: "utf8" }).stdout || "";
    const tonemap = require(path.join(distMain, "hdr-tonemap.js"));
    if (!tonemap.hasToneMapFilters(filters)) return t.skip("this FFmpeg lacks a required tone-mapping filter");
    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "hx" ? localSource(mkv) : null),
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(),
      detectToneMap: async () => true,
    });
    const q = new URLSearchParams("video=h264");
    try {
      const movie = await host.movieInfo("hx");
      assert.deepEqual(
        { codec: movie.sourceVideo.codec, is10Bit: movie.sourceVideo.is10Bit, range: movie.sourceVideo.range, height: movie.sourceVideo.height },
        { codec: "hevc", is10Bit: true, range: "PQ", height: 1440 },
      );
      const master = (await host.hls("hx", "master.m3u8", q)).body.toString("utf8");
      assert.match(master, /CODECS="avc1\.64[0-9A-F]{4},mp4a\.40\.2"/);
      assert.match(master, /RESOLUTION=1920x1080/);
      assert.match(master, /VIDEO-RANGE=SDR/);
      assert.match(master, /^a0-copy\/index\.m3u8\?video=h264$/m);
      const playlist = (await host.hls("hx", "a0-copy/index.m3u8", q)).body.toString("utf8");
      assert.match(playlist, /^0\.m4s\?video=h264$/m);
      // Unknown formats are refused rather than silently served as HEVC.
      assert.equal(await host.hls("hx", "master.m3u8", new URLSearchParams("video=vp9")), null);
      // The default stream is still the HEVC copy.
      assert.match((await host.hls("hx", "master.m3u8", new URLSearchParams())).body.toString("utf8"), /CODECS="hvc1\./);

      const init = (await host.hls("hx", "a0-copy/init.mp4", q)).body;
      const seg0 = await readAll(await host.hls("hx", "a0-copy/0.m4s", q, { client: "dev" }));
      const seg1 = await readAll(await host.hls("hx", "a0-copy/1.m4s", q, { client: "dev" }));
      assert.equal(seg0.toString("latin1", 4, 8), "moof");
      const joined = path.join(tmpRoot, "h264-fallback-out.mp4");
      fs.writeFileSync(joined, Buffer.concat([init, seg0, seg1]));
      const probe = JSON.parse(spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1",
        "-show_entries", "stream=codec_name,codec_tag_string,profile,pix_fmt,height:frame=color_transfer,color_primaries",
        "-of", "json", joined], { encoding: "utf8" }).stdout);
      assert.equal(probe.streams[0].codec_name, "h264");
      assert.equal(probe.streams[0].codec_tag_string, "avc1");
      assert.equal(probe.streams[0].profile, "High");
      assert.equal(probe.streams[0].pix_fmt, "yuv420p");
      assert.equal(probe.streams[0].height, 1080);
      assert.equal(probe.frames[0].color_transfer, "bt709");
      assert.equal(probe.frames[0].color_primaries, "bt709");
      // Tone mapping keeps a normal picture: mean luma of the first frame within SDR video range.
      // Read the Y plane directly because the minimal build omits signalstats and metadata.
      const pixels = 1920 * 1080;
      const frame = spawnSync(ffmpeg, ["-v", "error", "-i", joined, "-frames:v", "1", "-pix_fmt", "yuv420p",
        "-f", "rawvideo", "pipe:1"], { maxBuffer: pixels * 2 });
      assert.equal(frame.status, 0, frame.stderr?.toString());
      assert.equal(frame.stdout.length, pixels * 3 / 2);
      const yavg = frame.stdout.subarray(0, pixels).reduce((sum, y) => sum + y, 0) / pixels;
      assert.ok(yavg > 16 && yavg < 235, `mean luma ${yavg}`);
    } finally {
      host.close();
    }
  });

  test("VideoToolbox decode runs in the worker sandbox and falls back to software when rejected", { skip: process.platform !== "darwin" && "VideoToolbox is macOS-only" }, async (t) => {
    const { launchRemuxTool } = require(path.join(distMain, "remux-input.js"));
    const mkv = path.join(tmpRoot, "vt-decode-1080p.mkv");
    const r = spawnSync(ffmpeg, [
      "-v", "error", "-y", "-i", fixture, "-t", "6",
      "-vf", "scale=1920:1080", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48", "-c:a", "copy", mkv,
    ]);
    if (r.status !== 0) return t.skip("could not build 1080p fixture");
    const probeEnc = spawnSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" });
    if (!/hevc_videotoolbox/.test(probeEnc.stdout)) return t.skip("this FFmpeg has no hevc_videotoolbox");

    const run = async (rejectHardware) => {
      const launches = [];
      const host = new hls.WebShareHls({
        openSource: async (id) => (id === "vt" ? localSource(mkv) : null),
        ffmpegPath: ffmpeg, ffprobePath: ffprobe,
        detectEncoder: async () => "hevc_videotoolbox",
        getQualityCap: () => ({ maxBitrateMbps: 8, maxResolution: 720 }),
        launch: (bin, args, kind) => {
          const hw = args.includes("-hwaccel:v:0");
          if (kind === "segment") launches.push(hw);
          // Simulate VideoToolbox rejecting the stream (no init segment, non-zero exit).
          if (hw && rejectHardware) return { command: "/usr/bin/false", args: [], env: process.env, cleanup() {} };
          return kind === "segment" ? launchRemuxTool(bin, args) : launchRemuxTool(bin, args, undefined, 60);
        },
      });
      try {
        const master = (await host.hls("vt", "master.m3u8", new URLSearchParams())).body.toString("utf8");
        assert.match(master, /CODECS="hvc1\./);
        const init = (await host.hls("vt", "a0-copy/init.mp4", new URLSearchParams())).body;
        const seg0 = await readAll(await host.hls("vt", "a0-copy/0.m4s", new URLSearchParams(), { client: "dev" }));
        const joined = path.join(tmpRoot, `vt-decode-${rejectHardware}.mp4`);
        fs.writeFileSync(joined, Buffer.concat([init, seg0]));
        const probe = JSON.parse(spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "json", joined], { encoding: "utf8" }).stdout);
        assert.deepEqual(probe.streams[0], { codec_name: "hevc", width: 1280, height: 720 });
        // A seek from another client starts a fresh worker mid-file.
        const playlist = (await host.hls("vt", "a0-copy/index.m3u8", new URLSearchParams())).body.toString("utf8");
        const last = Math.max(...[...playlist.matchAll(/^(\d+)\.m4s$/gm)].map((m) => Number(m[1])));
        assert.ok(last >= 1, "fixture has more than one segment");
        const before = launches.length;
        const later = await readAll(await host.hls("vt", `a0-copy/${last}.m4s`, new URLSearchParams(), { client: "seek" }));
        assert.equal(later.toString("latin1", 4, 8), "moof");
        assert.equal(launches.length, before + 1, "the seek started its own worker");
        const seekJoined = path.join(tmpRoot, `vt-decode-seek-${rejectHardware}.mp4`);
        fs.writeFileSync(seekJoined, Buffer.concat([init, later]));
        const seekProbe = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames,height", "-of", "json", seekJoined], { encoding: "utf8" });
        const seekStream = JSON.parse(seekProbe.stdout).streams[0];
        assert.equal(seekStream.height, 720);
        assert.ok(Number(seekStream.nb_read_frames) > 0, "the later segment decodes after the init");
        return launches;
      } finally {
        host.close();
      }
    };

    const accelerated = await run(false);
    assert.ok(accelerated.length > 0 && accelerated.every(Boolean), "every segment worker decoded with VideoToolbox (no fallback)");
    const fallback = await run(true);
    const firstHw = fallback.indexOf(true);
    assert.equal(firstHw, 0, "VideoToolbox was tried first");
    assert.equal(fallback.slice(firstHw + 1).includes(true), false, "after a rejection the movie stays on software decode");
  });

  test("NVDEC startup failure falls back cleanly to CPU decode for init and segment workers", async (t) => {
    const mkv = path.join(tmpRoot, "nvdec-fallback-1080p.mkv");
    const r = spawnSync(ffmpeg, [
      "-v", "error", "-y", "-i", fixture, "-t", "6",
      "-vf", "scale=1920:1080", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48", "-c:a", "copy", mkv,
    ]);
    if (r.status !== 0) return t.skip("could not build 1080p fixture");

    const rewriteNvencToLibx265 = (args) => {
      const out = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "-c:v" && args[i + 1] === "hevc_nvenc") {
          out.push("-c:v", "libx265", "-preset", "ultrafast");
          i += 1;
          continue;
        }
        if (["-preset", "-tune", "-rc", "-profile:v"].includes(args[i])) {
          i += 1;
          continue;
        }
        if (args[i] === "-threads:v:0" || args[i] === "-hwaccel:v:0") {
          i += 1;
          continue;
        }
        if (args[i] === "-pix_fmt" && args[i + 1] === "nv12") {
          out.push("-pix_fmt", "yuv420p");
          i += 1;
          continue;
        }
        out.push(args[i]);
      }
      return out;
    };

    const failScript = (stderrMsg) => ({
      command: process.execPath,
      args: ["-e", `process.stderr.write(${JSON.stringify(stderrMsg)}); process.exit(1);`],
      env: process.env,
      cleanup() {},
    });

    // 1. Failure during init falls back to CPU decode and caches the failure.
    nvdec.resetNvdecTrialsForTests();
    try {
      const launches = [];
      const host = new hls.WebShareHls({
        openSource: async (id) => (id === "nv1" ? localSource(mkv) : null),
        ffmpegPath: ffmpeg,
        ffprobePath: ffprobe,
        detectEncoder: async () => "hevc_nvenc",
        selectNvdec: async (_bin, encoder, source) => (nvdec.isNvdecCandidate(encoder, source) ? "nvdec" : undefined),
        getQualityCap: () => ({ maxBitrateMbps: 8, maxResolution: 720 }),
        launch: (bin, args, kind) => {
          if (kind !== "segment") return { command: bin, args, env: process.env, cleanup() {} };
          const hasNvdec = args.includes("-hwaccel:v:0") && args[args.indexOf("-hwaccel:v:0") + 1] === "cuda";
          const pixFmt = args[args.indexOf("-pix_fmt") + 1];
          launches.push({ hasNvdec, pixFmt });
          if (hasNvdec) return failScript("Cannot load libcuda.so.1\nDevice creation failed: -12\n");
          return { command: bin, args: rewriteNvencToLibx265(args), env: process.env, cleanup() {} };
        },
      });
      try {
        const init = (await host.hls("nv1", "a0-copy/init.mp4", new URLSearchParams())).body;
        assert.equal(init.toString("latin1", 4, 8), "ftyp");
        const seg0 = await readAll(await host.hls("nv1", "a0-copy/0.m4s", new URLSearchParams(), { client: "dev" }));
        assert.equal(seg0.toString("latin1", 4, 8), "moof");
        assert.equal(launches[0].hasNvdec, true, "NVDEC tried first");
        assert.equal(launches[0].pixFmt, "nv12", "NVDEC 8-bit uses nv12");
        assert.equal(launches.slice(1).some((l) => l.hasNvdec), false, "subsequent retries stay on CPU decode");
        assert.equal(launches[1].pixFmt, "yuv420p", "CPU fallback uses yuv420p");
      } finally {
        host.close();
      }
      // reportNvdecStartupFailure poisoned the shared nvdec trial cache for this (bin, codec, bit depth).
      assert.equal(await nvdec.canDecodeWithNvdec(ffmpeg, { codec: "h264", is10Bit: false, pixelFormat: "yuv420p", width: 1920, height: 1080 }), false);
    } finally {
      nvdec.resetNvdecTrialsForTests();
    }

    // 2. Failure during a segment worker's startup (after init succeeded) also falls back cleanly to CPU decode.
    try {
      const launches = [];
      let segmentCalls = 0;
      const host = new hls.WebShareHls({
        openSource: async (id) => (id === "nv2" ? localSource(mkv) : null),
        ffmpegPath: ffmpeg,
        ffprobePath: ffprobe,
        detectEncoder: async () => "hevc_nvenc",
        selectNvdec: async (_bin, encoder, source) => (nvdec.isNvdecCandidate(encoder, source) ? "nvdec" : undefined),
        getQualityCap: () => ({ maxBitrateMbps: 8, maxResolution: 720 }),
        launch: (bin, args, kind) => {
          if (kind !== "segment") return { command: bin, args, env: process.env, cleanup() {} };
          segmentCalls += 1;
          const hasNvdec = args.includes("-hwaccel:v:0") && args[args.indexOf("-hwaccel:v:0") + 1] === "cuda";
          launches.push(hasNvdec);
          // Let the first launch (init) succeed, fail the second launch (segment 0) with a CUDA startup error.
          if (segmentCalls === 2 && hasNvdec) return failScript("Failed to initialise CUDA hwaccel\n");
          return { command: bin, args: rewriteNvencToLibx265(args), env: process.env, cleanup() {} };
        },
      });
      try {
        const init = (await host.hls("nv2", "a0-copy/init.mp4", new URLSearchParams())).body;
        assert.equal(init.toString("latin1", 4, 8), "ftyp");
        const seg0 = await readAll(await host.hls("nv2", "a0-copy/0.m4s", new URLSearchParams(), { client: "dev" }));
        assert.equal(seg0.toString("latin1", 4, 8), "moof");
        assert.deepEqual(launches, [true, true, false], "init=nvdec, segment failed on nvdec, retried on CPU");
      } finally {
        host.close();
      }
    } finally {
      nvdec.resetNvdecTrialsForTests();
    }

    // 3. Failure during a live MPEG-TS worker's startup transparently falls back to CPU decode on the same output stream.
    try {
      const launches = [];
      const host = new hls.WebShareHls({
        openSource: async (id) => (id === "nv3" ? localSource(mkv) : null),
        ffmpegPath: ffmpeg,
        ffprobePath: ffprobe,
        detectEncoder: async () => "hevc_nvenc",
        selectNvdec: async (_bin, encoder, source) => (nvdec.isNvdecCandidate(encoder, source) ? "nvdec" : undefined),
        getQualityCap: () => ({ maxBitrateMbps: 8, maxResolution: 720 }),
        launch: (bin, args, kind) => {
          if (kind !== "segment") return { command: bin, args, env: process.env, cleanup() {} };
          const hasNvdec = args.includes("-hwaccel:v:0") && args[args.indexOf("-hwaccel:v:0") + 1] === "cuda";
          launches.push(hasNvdec);
          if (hasNvdec) return failScript("Failed to initialise CUDA hwaccel\n");
          return { command: bin, args: rewriteNvencToLibx265(args), env: process.env, cleanup() {} };
        },
      });
      try {
        const res = await host.live("nv3", new URLSearchParams("start=0"), false, { client: "tv-nvdec" });
        assert.equal(res?.contentType, "video/mpeg");
        const bytes = await readAll(res);
        assert.ok(bytes.length > 188 && bytes[0] === 0x47, "live MPEG-TS fallback produced valid TS packets");
        assert.deepEqual(launches, [true, false], "live tried NVDEC, then transparently fell back to CPU");
      } finally {
        host.close();
      }
      assert.equal(await nvdec.canDecodeWithNvdec(ffmpeg, { codec: "h264", is10Bit: false, pixelFormat: "yuv420p", width: 1920, height: 1080 }), false);
    } finally {
      nvdec.resetNvdecTrialsForTests();
    }
  });

  test("?quality= overrides the host cap: original/below-cap copy video (HLS and live MPEG-TS), 720p transcodes; sidecars listed", async (t) => {
    const mkv = path.join(tmpRoot, "quality-1080p.mkv");
    const r = spawnSync(ffmpeg, [
      "-v", "error", "-y", "-i", fixture, "-t", "10",
      "-vf", "scale=1920:1080", "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a", "copy", mkv,
    ]);
    if (r.status !== 0) return t.skip("could not build 1080p fixture");
    let cap = { maxBitrateMbps: 8, maxResolution: 720 };
    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "q" ? localSource(mkv) : null),
      ffmpegPath: ffmpeg, ffprobePath: ffprobe, launch: testLaunch(),
      // Host cap starts at 720p; per-browser choices override it.
      getQualityCap: () => cap,
      listSidecarSubtitles: async () => [{ id: "sc0", label: "English (SRT)", language: "en", readText: async () => "1\n00:00:01,000 --> 00:00:02,000\nHi\n" }],
    });
    try {
      const movie = await host.movieInfo("q");
      assert.deepEqual(movie.subtitleTracks.at(-1), { id: "sc0", label: "English (SRT)", available: true, language: "en" });

      const auto = (await host.hls("q", "master.m3u8", new URLSearchParams())).body.toString("utf8");
      assert.match(auto, /CODECS="hvc1\./);
      assert.match(auto, /^a0-copy\/index\.m3u8$/m, "auto keeps the legacy URIs");

      const original = (await host.hls("q", "master.m3u8", new URLSearchParams("quality=original"))).body.toString("utf8");
      assert.match(original, /CODECS="avc1\./, "original copies video without transcoding");
      assert.match(original, /RESOLUTION=1920x1080/);
      assert.match(original, /^a0-copy\/index\.m3u8\?quality=original$/m);

      const hd = (await host.hls("q", "master.m3u8", new URLSearchParams("quality=1080p"))).body.toString("utf8");
      assert.match(hd, /CODECS="avc1\./, "a light 1080p source is under the 1080p/15 Mbps preset");
      assert.match(hd, /RESOLUTION=1920x1080/);
      assert.match(hd, /^a0-copy\/index\.m3u8\?quality=1080p$/m);

      const sd = (await host.hls("q", "master.m3u8", new URLSearchParams("audio=a0&quality=720p"))).body.toString("utf8");
      assert.match(sd, /CODECS="hvc1\./);
      assert.match(sd, /RESOLUTION=1280x720/);
      assert.match(sd, /^a0-copy\/index\.m3u8\?quality=720p$/m);
      const playlist = (await host.hls("q", "a0-copy/index.m3u8", new URLSearchParams("quality=720p"))).body.toString("utf8");
      assert.match(playlist, /URI="init\.mp4\?quality=720p"/);
      assert.match(playlist, /^0\.m4s\?quality=720p$/m);
      assert.equal(await host.hls("q", "master.m3u8", new URLSearchParams("quality=4k")), null);

      const decodeHeight = async (quality) => {
        const q = new URLSearchParams(quality ? `quality=${quality}` : "");
        const init = (await host.hls("q", "a0-copy/init.mp4", q)).body;
        const seg0 = await readAll(await host.hls("q", "a0-copy/0.m4s", q, { client: `dev-${quality}` }));
        const joined = path.join(tmpRoot, `quality-${quality}.mp4`);
        fs.writeFileSync(joined, Buffer.concat([init, seg0]));
        const out = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,height", "-of", "json", joined], { encoding: "utf8" });
        return JSON.parse(out.stdout).streams[0];
      };
      assert.deepEqual(await decodeHeight("original"), { codec_name: "h264", height: 1080 });
      assert.deepEqual(await decodeHeight("720p"), { codec_name: "hevc", height: 720 });

      // The TV app's own choice replaces the host cap, in the info, the original file and the live stream.
      assert.deepEqual((await host.movieInfo("q", { quality: "720p" })).playback.capped, { maxBitrateMbps: 8, maxResolution: 720 });
      assert.equal((await host.movieInfo("q", { quality: "original" })).playback.capped, undefined);
      assert.equal(await host.overQualityCap("q", "original"), false);
      const tvLive = async (query) => {
        const res = await host.live("q", new URLSearchParams(query), false, { client: "tv-quality" });
        const file = path.join(tmpRoot, "tv-quality.ts");
        fs.writeFileSync(file, await readAll(res));
        const out = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,height", "-of", "json", file], { encoding: "utf8" });
        const { codec_name, height } = JSON.parse(out.stdout).streams[0];
        return [codec_name, height, res.liveMaxMbps];
      };
      assert.deepEqual(await tvLive("start=0&quality=original"), ["h264", 1080, undefined], "Original ignores the host cap");
      cap = { maxBitrateMbps: 0, maxResolution: 0 };
      host.prewarmLive("q", { start: 0 }, "tv-quality");
      assert.deepEqual(await tvLive("start=0&quality=720p"), ["hevc", 720, 8], "720p converts and paces without a host cap or its prewarm");
      assert.equal(await host.live("q", new URLSearchParams("quality=4k"), true, {}), null);

      cap = { maxBitrateMbps: movie.playback.bitrateKbps / 1000 * 0.99, maxResolution: 0 };
      assert.equal(await host.overQualityCap("q"), true, "even a 1% excess triggers conversion");

      // Bitrate cap above the movie's bitrate (100 Mbps) and uncapped (0) stay in stream-copy mode
      // (no video transcode), allow Direct Play, and serve /live/*.ts as a video-copy MPEG-TS remux.
      for (const nextCap of [{ maxBitrateMbps: 100, maxResolution: 0 }, { maxBitrateMbps: 0, maxResolution: 0 }]) {
        cap = nextCap;
        const belowInfo = await host.movieInfo("q");
        assert.notEqual(belowInfo.playback.mode, "transcoded");
        assert.equal(belowInfo.playback.capped, undefined);
        assert.equal(await host.overQualityCap("q"), false);
        const liveHead = await host.live("q", new URLSearchParams("start=0"), true, { client: "tv" });
        assert.equal(liveHead?.contentType, "video/mpeg");
      }

      // Verify /live/*.ts on a below-cap movie copies video (-c:v copy) without pacing it to the cap.
      cap = { maxBitrateMbps: 100, maxResolution: 0 };
      const liveRes = await host.live("q", new URLSearchParams("start=0"), false, { client: "tv-remux" });
      assert.equal(liveRes?.contentType, "video/mpeg");
      assert.equal(liveRes?.liveMaxMbps, undefined, "below-cap video copy is not throttled by the transcode pacer");
      const tsBytes = await readAll(liveRes);
      const tsFile = path.join(tmpRoot, "uncapped-live.ts");
      fs.writeFileSync(tsFile, tsBytes);
      const tsProbe = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,height", "-of", "json", tsFile], { encoding: "utf8" });
      assert.deepEqual(JSON.parse(tsProbe.stdout).streams[0], { codec_name: "h264", height: 1080 });

      const vtt = (await readAll(await host.subtitle("q", "sc0"))).toString();
      assert.equal(vtt, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n");
    } finally {
      host.close();
    }
  });

  test("continuous session reuses one stream and one worker sequentially, restarts on seek, and cleans up on close()", async () => {
    const mkv = path.join(tmpRoot, "continuous.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));

    const { launchRemuxTool } = require(path.join(distMain, "remux-input.js"));
    const baseSrc = localSource(mkv);
    let streamCalls = 0;
    let segmentLaunches = 0;
    let activeStreams = [];
    let liveWorkers = 0;
    let workerClosed = 0;

    const trackedSource = {
      ...baseSrc,
      createStream(start, end) {
        streamCalls += 1;
        const st = baseSrc.createStream(start, end);
        activeStreams.push(st);
        return st;
      },
    };

    const trackedLaunch = (bin, args, kind) => {
      if (kind === "segment") {
        segmentLaunches += 1;
        liveWorkers += 1;
      }
      const inner = process.platform === "darwin"
        ? launchRemuxTool(bin, args)
        : { command: bin, args, env: process.env, cleanup() {} };
      return {
        ...inner,
        cleanup() {
          inner.cleanup();
          if (kind === "segment") {
            liveWorkers -= 1;
            workerClosed += 1;
          }
        },
      };
    };

    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "c1" ? trackedSource : null),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      launch: trackedLaunch,
      maxWorkersPerMovie: 1,
    });

    try {
      // Warm up probe, layout, playlist, and init before measuring segment playback.
      const playlist = (await readAll(await host.hls("c1", "a0-copy/index.m3u8", new URLSearchParams()))).toString();
      const segIndices = [...playlist.matchAll(/^(\d+)\.m4s$/gm)].map((m) => Number(m[1]));
      assert.ok(segIndices.length >= 10, `expected >= 10 segments, got ${segIndices.length}`);
      await readAll(await host.hls("c1", "a0-copy/init.mp4", new URLSearchParams()));

      streamCalls = 0;
      segmentLaunches = 0;
      activeStreams = [];

      // 1. Sequential playback (0, 1, 2) reuses 1 createStream call and 1 FFmpeg worker.
      for (const n of [0, 1, 2]) {
        const buf = await readAll(await host.hls("c1", `a0-copy/${n}.m4s`, new URLSearchParams(), { client: "dev" }));
        assert.equal(buf.toString("latin1", 4, 8), "moof", `segment ${n} starts with moof`);
        assert.ok(!buf.includes(Buffer.from("moov")), `segment ${n} has no moov`);
      }
      assert.equal(streamCalls, 1, "sequential 0/1/2 reuses one continuous source stream");
      assert.equal(segmentLaunches, 1, "sequential 0/1/2 reuses one warm FFmpeg worker");
      const firstSourceStream = activeStreams[0];

      // 2. Seeking far ahead (to segment 9) tears down the old session and opens a fresh one.
      const seg9 = await readAll(await host.hls("c1", "a0-copy/9.m4s", new URLSearchParams(), { client: "dev" }));
      assert.equal(seg9.toString("latin1", 4, 8), "moof");
      assert.equal(streamCalls, 2, "seek opens one new source stream");
      assert.equal(segmentLaunches, 2, "seek spawns one new FFmpeg worker");
      assert.ok(firstSourceStream.destroyed, "old source stream destroyed on seek");

      // Sequential playback after the seek (segment 10) reuses the new continuous session.
      const seg10 = await readAll(await host.hls("c1", "a0-copy/10.m4s", new URLSearchParams(), { client: "dev" }));
      assert.equal(seg10.toString("latin1", 4, 8), "moof");
      assert.equal(streamCalls, 2, "segment 10 reuses post-seek source stream");
      assert.equal(segmentLaunches, 2, "segment 10 reuses post-seek FFmpeg worker");

      // 3. Anonymous (no client id) sequential playback also reuses one continuous session.
      const anonStartStreams = streamCalls;
      const anonStartLaunches = segmentLaunches;
      for (const n of [0, 1, 2]) {
        const buf = await readAll(await host.hls("c1", `a0-copy/${n}.m4s`, new URLSearchParams()));
        assert.equal(buf.toString("latin1", 4, 8), "moof");
      }
      assert.equal(streamCalls - anonStartStreams, 1, "anonymous sequential playback reuses one source stream");
      assert.equal(segmentLaunches - anonStartLaunches, 1, "anonymous sequential playback reuses one worker");

      // 4. close() terminates active continuous sessions and destroys open streams/workers.
      const pendingStream = await host.hls("c1", "a0-copy/3.m4s", new URLSearchParams(), { client: "dev" });
      const activeSourceBeforeClose = activeStreams[activeStreams.length - 1];
      const closedBefore = workerClosed;
      host.close();
      assert.ok(pendingStream.body.destroyed, "active consumer stream destroyed on close()");
      assert.ok(activeSourceBeforeClose.destroyed, "active source stream destroyed on close()");

      // Wait briefly for killed worker processes to emit close and invoke cleanup().
      const deadline = Date.now() + 3000;
      while (liveWorkers > 0 && Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 25));
      }
      assert.equal(liveWorkers, 0, "all segment workers terminated and cleaned up after close()");
      assert.ok(workerClosed > closedBefore, "worker cleanup ran on close()");
    } finally {
      host.close();
    }
  });

  test("HLS audio switches reuse cloud input and return to the previous worker", async () => {
    const mkv = path.join(tmpRoot, "continuous-two-audio.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-map", "0:v:0",
      "-map", "0:a:0", "-map", "0:a:0", "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));
    const { launchRemuxTool } = require(path.join(distMain, "remux-input.js"));
    const calls = [];
    const base = localSource(mkv);
    const source = {
      ...base,
      local: false,
      createStream(start, end) {
        calls.push([start, end]);
        return base.createStream(start, end);
      },
    };
    let workers = 0;
    const host = new hls.WebShareHls({
      openSource: async () => source,
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      launch(bin, args, kind) {
        if (kind === "segment") workers += 1;
        return process.platform === "darwin" ? launchRemuxTool(bin, args)
          : { command: bin, args, env: process.env, cleanup() {} };
      },
    });
    const client = { client: "audio-switch" };
    const fetch = async (name, query) => readAll(await host.hls("fx", name, new URLSearchParams(query), client));
    try {
      await fetch("a0-copy/index.m3u8");
      calls.length = 0;
      assert.equal((await fetch("a0-copy/0.m4s")).toString("latin1", 4, 8), "moof");
      assert.equal(calls.length, 1);
      assert.equal((await fetch("a1-copy/0.m4s")).toString("latin1", 4, 8), "moof");
      assert.ok(calls.slice(1).every(([start]) => start > calls[0][0]), "audio switch starts from cached bytes");
      assert.equal(workers, 2);
      assert.equal((await fetch("a0-copy/1.m4s", "quality=original")).toString("latin1", 4, 8), "moof");
      assert.equal(workers, 2, "returning to the previous audio and equivalent copy quality keeps its pipeline");
    } finally {
      host.close();
    }
  });

  test("live() evicts prior active and concurrent in-flight live streams for the same client", async () => {
    const mkv = path.join(tmpRoot, "live-evict.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));

    const { launchRemuxTool } = require(path.join(distMain, "remux-input.js"));
    const baseSrc = localSource(mkv);
    const createdStreams = [];
    let liveWorkers = 0;

    const trackedSource = {
      ...baseSrc,
      createStream(start, end) {
        const st = baseSrc.createStream(start, end);
        createdStreams.push(st);
        return st;
      },
    };

    const trackedLaunch = (bin, args, kind) => {
      if (kind === "segment") liveWorkers += 1;
      const inner = process.platform === "darwin"
        ? launchRemuxTool(bin, args)
        : { command: bin, args, env: process.env, cleanup() {} };
      return {
        ...inner,
        cleanup() {
          inner.cleanup();
          if (kind === "segment") liveWorkers -= 1;
        },
      };
    };

    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "ev1" ? trackedSource : null),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      launch: trackedLaunch,
      getQualityCap: () => ({ maxBitrateMbps: 10, maxResolution: 0 }),
    });

    try {
      await host.movieInfo("ev1");

      // 1. Two concurrent live() calls for the same client: the first is aborted before spawning a duplicate worker.
      const firstCall = host.live("ev1", new URLSearchParams("start=5"), false, { client: "tv1" });
      const secondCall = host.live("ev1", new URLSearchParams("start=5"), false, { client: "tv1" });
      await assert.rejects(firstCall, (err) => err && err.name === "AbortError");
      const second = await secondCall;
      assert.ok(second && second.body);
      assert.equal(liveWorkers, 1, "only one live FFmpeg worker runs after concurrent duplicate open");

      // 2. A subsequent live() call for the same client destroys the previous active live stream and kills its worker.
      const third = await host.live("ev1", new URLSearchParams("start=10"), false, { client: "tv1" });
      assert.ok(third && third.body);
      assert.ok(second.body.destroyed, "previous active live stream destroyed when client opens a new live stream");
      const waitOne = Date.now() + 3000;
      while (liveWorkers > 1 && Date.now() < waitOne) await new Promise((res) => setTimeout(res, 25));
      assert.equal(liveWorkers, 1, "previous live worker exited promptly");

      // 3. A HEAD request never evicts the active live stream.
      const headRes = await host.live("ev1", new URLSearchParams("start=10"), true, { client: "tv1" });
      assert.equal(headRes?.contentType, "video/mpeg");
      assert.equal(third.body.destroyed, false, "HEAD must not destroy the active live stream");

      // Drain a chunk from the surviving live stream to verify it is healthy.
      const firstChunk = await new Promise((resolve, reject) => {
        third.body.once("data", resolve);
        third.body.once("error", reject);
        third.body.once("end", () => reject(new Error("ended without data")));
      });
      assert.ok(firstChunk.length > 0);
      third.body.destroy();

      const waitZero = Date.now() + 3000;
      while (liveWorkers > 0 && Date.now() < waitZero) await new Promise((res) => setTimeout(res, 25));
      assert.equal(liveWorkers, 0, "all live workers exited cleanly");

      // 4. Claiming a prewarmed live stream while its spawn is still in flight reuses that exact worker
      // instead of orphaning it and spawning a second FFmpeg.
      let totalLaunches = 0;
      const countingHost = new hls.WebShareHls({
        openSource: async (id) => (id === "pw1" ? trackedSource : null),
        ffmpegPath: ffmpeg,
        ffprobePath: ffprobe,
        launch: (bin, args, kind) => {
          if (kind === "segment") totalLaunches += 1;
          return trackedLaunch(bin, args, kind);
        },
        getQualityCap: () => ({ maxBitrateMbps: 10, maxResolution: 0 }),
      });
      try {
        await countingHost.movieInfo("pw1");
        totalLaunches = 0;
        countingHost.prewarmLive("pw1", { start: 5 }, "tv1");
        // Immediately call live() before prewarmLive()'s async spawnLiveStream resolves.
        const claimed = await countingHost.live("pw1", new URLSearchParams("start=5"), false, { client: "tv1" });
        assert.ok(claimed && claimed.body);
        assert.equal(totalLaunches, 1, "claiming in-flight prewarm must reuse the single prewarmed FFmpeg worker");
        assert.equal(liveWorkers, 1, "no orphaned prewarm worker left running");
        const chunk = await new Promise((resolve, reject) => {
          claimed.body.once("data", resolve);
          claimed.body.once("error", reject);
          claimed.body.once("end", () => reject(new Error("ended without data")));
        });
        assert.ok(chunk.length > 0);
        claimed.body.destroy();
        const waitPw = Date.now() + 3000;
        while (liveWorkers > 0 && Date.now() < waitPw) await new Promise((res) => setTimeout(res, 25));
        assert.equal(liveWorkers, 0, "claimed prewarm worker exited cleanly on destroy");
      } finally {
        countingHost.close();
      }
    } finally {
      host.close();
    }
  });

  test("live() uncapped resume snaps to keyframe without -ss, capped resume keeps -ss, and prewarm matches snapped start", async () => {
    const mkv = path.join(tmpRoot, "live-resume-snap.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));

    const { launchRemuxTool } = require(path.join(distMain, "remux-input.js"));
    const baseSrc = localSource(mkv);
    const layout = await matroska.readMatroskaLayout(baseSrc, 60);
    assert.ok(layout.segments.length >= 2, "fixture must have at least 2 segments");
    const seg1 = layout.segments[1];
    assert.ok(seg1.start > 0 && seg1.duration > 2, `unexpected seg1: ${JSON.stringify(seg1)}`);
    const midStart = Number((seg1.start + 1.5).toFixed(3));
    const expectedSnap = seg1.start.toFixed(3);
    const expectedMid = midStart.toFixed(3);

    const launchedArgs = [];
    let liveWorkers = 0;
    let cap = { maxBitrateMbps: 0, maxResolution: 0 };

    const trackedLaunch = (bin, args, kind) => {
      if (kind === "segment") {
        launchedArgs.push(args.slice());
        liveWorkers += 1;
      }
      const inner = process.platform === "darwin"
        ? launchRemuxTool(bin, args)
        : { command: bin, args, env: process.env, cleanup() {} };
      return {
        ...inner,
        cleanup() {
          inner.cleanup();
          if (kind === "segment") liveWorkers -= 1;
        },
      };
    };

    const waitWorkersZero = async () => {
      const deadline = Date.now() + 3000;
      while (liveWorkers > 0 && Date.now() < deadline) await new Promise((res) => setTimeout(res, 25));
      assert.equal(liveWorkers, 0, "all live workers exited cleanly");
    };

    const host = new hls.WebShareHls({
      openSource: async (id) => (id === "snap1" ? baseSrc : null),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      launch: trackedLaunch,
      getQualityCap: () => cap,
    });

    try {
      await host.movieInfo("snap1");

      // 1. Uncapped (-c:v copy) live resume: HEAD & GET report seg.start in X-Lumex-Start-Sec, and GET omits -ss.
      const uncappedHead = await host.live("snap1", new URLSearchParams(`start=${expectedMid}`), true, { client: "tv1" });
      assert.equal(uncappedHead?.contentType, "video/mpeg");
      assert.equal(uncappedHead?.headers?.["X-Lumex-Start-Sec"], expectedSnap);

      launchedArgs.length = 0;
      const uncappedGet = await host.live("snap1", new URLSearchParams(`start=${expectedMid}`), false, { client: "tv1" });
      assert.equal(uncappedGet?.contentType, "video/mpeg");
      assert.equal(uncappedGet?.headers?.["X-Lumex-Start-Sec"], expectedSnap);
      assert.equal(launchedArgs.length, 1);
      assert.equal(launchedArgs[0].includes("-ss"), false, `uncapped -c:v copy resume must omit -ss: ${launchedArgs[0].join(" ")}`);
      assert.ok(launchedArgs[0].includes("-c:v") && launchedArgs[0][launchedArgs[0].indexOf("-c:v") + 1] === "copy");
      uncappedGet.body.destroy();
      await waitWorkersZero();

      // 2. Capped transcoded live resume: HEAD & GET report requested start in X-Lumex-Start-Sec, and GET passes -ss.
      cap = { maxBitrateMbps: 0.05, maxResolution: 0 };
      const cappedHead = await host.live("snap1", new URLSearchParams(`start=${expectedMid}`), true, { client: "tv1" });
      assert.equal(cappedHead?.contentType, "video/mpeg");
      assert.equal(cappedHead?.headers?.["X-Lumex-Start-Sec"], expectedMid);

      launchedArgs.length = 0;
      const cappedGet = await host.live("snap1", new URLSearchParams(`start=${expectedMid}`), false, { client: "tv1" });
      assert.equal(cappedGet?.contentType, "video/mpeg");
      assert.equal(cappedGet?.headers?.["X-Lumex-Start-Sec"], expectedMid);
      assert.equal(launchedArgs.length, 1);
      const ssIdx = launchedArgs[0].indexOf("-ss");
      assert.ok(ssIdx >= 0, `capped transcoded resume must pass -ss: ${launchedArgs[0].join(" ")}`);
      assert.equal(launchedArgs[0][ssIdx + 1], (midStart - seg1.start).toFixed(3));
      cappedGet.body.destroy();
      await waitWorkersZero();

      // 3. Prewarmed uncapped live stream started at midStart matches a subsequent live() call with snapped start.
      cap = { maxBitrateMbps: 0, maxResolution: 0 };
      launchedArgs.length = 0;
      host.prewarmLive("snap1", { start: midStart }, "tv1");
      // Wait for prewarmLive to resolve layout & launch its single worker.
      const waitPrewarm = Date.now() + 3000;
      while (launchedArgs.length === 0 && Date.now() < waitPrewarm) await new Promise((res) => setTimeout(res, 15));
      assert.equal(launchedArgs.length, 1, "prewarm launched one worker");

      const claimed = await host.live("snap1", new URLSearchParams(`start=${expectedSnap}`), false, { client: "tv1" });
      assert.ok(claimed && claimed.body);
      assert.equal(claimed.headers?.["X-Lumex-Start-Sec"], expectedSnap);
      assert.equal(launchedArgs.length, 1, "claiming prewarm with snapped start must reuse the single worker");
      claimed.body.destroy();
      await waitWorkersZero();
    } finally {
      host.close();
    }
  });

  test("browser HLS prewarm: page only, warms copy movies without a pipeline, claims on match, discards on mismatch/cancel/TTL", async () => {
    const mkv = path.join(tmpRoot, "hls-prewarm.mkv");
    const r = spawnSync(ffmpeg, ["-v", "error", "-y", "-i", fixture, "-c", "copy", mkv]);
    assert.equal(r.status, 0, String(r.stderr));
    const baseSrc = localSource(mkv);
    const layout = await matroska.readMatroskaLayout(baseSrc, 60);
    assert.ok(layout.segments.length >= 8, "fixture must have at least 8 segments");
    const lastSeg = layout.segments[layout.segments.length - 1];
    const sessionEnd = Math.min(layout.size, lastSeg.byteEnd) - 1;
    const isSegmentStart = (start) => layout.segments.some((sg) => sg.byteStart === start);

    // Session pipelines read to the end of the file; init reads stop inside the first segment.
    const streams = [];
    let launches = 0;
    const trackedSource = {
      ...baseSrc,
      createStream(start, end) {
        const st = baseSrc.createStream(start, end);
        streams.push({ start, end, st, session: end === sessionEnd && isSegmentStart(start) });
        return st;
      },
    };
    const sessionStreams = () => streams.filter((s) => s.session);
    const liveSessionStreams = () => sessionStreams().filter((s) => !s.st.destroyed);
    const launcher = testLaunch();
    const { defaultLaunch } = require(path.join(distMain, "web-share-hls-workers.js"));
    const makeHost = (extra = {}) => new hls.WebShareHls({
      openSource: async (id) => (id === "pw" ? trackedSource : null),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      launch(bin, args, kind, nvdec) {
        if (kind === "segment") launches += 1;
        return launcher ? launcher(bin, args, kind, nvdec) : defaultLaunch(bin, args, kind, nvdec);
      },
      ...extra,
    });
    const waitFor = async (cond, label, ms = 8000) => {
      const deadline = Date.now() + ms;
      while (!cond() && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
      assert.ok(cond(), label);
    };
    const reset = () => { streams.length = 0; launches = 0; };
    const h264 = new URLSearchParams("video=h264");
    const firstVariant = async (host, query) => {
      const master = (await readAll(await host.hls("pw", "master.m3u8", query, { client: "web1" }))).toString("utf8");
      const line = master.split("\n").find((l) => l && !l.startsWith("#"));
      return line.slice(0, line.indexOf("/"));
    };
    const segmentData = async (host, variant, index, query, client = "web1") => {
      const res = await host.hls("pw", `${variant}/${index}.m4s`, query, { client });
      const body = await readAll(res);
      assert.ok(body.length > 0, `segment ${index} has data`);
    };

    const host = makeHost();
    try {
      // Warm probe + index once so the counts below are about prewarm work only.
      await host.movieInfo("pw");
      const variant = await firstVariant(host, new URLSearchParams());
      for (const raw of ["-1", "86401", "NaN", "1e2", "1&start=2", ""]) {
        assert.equal(await host.hls("pw", "master.m3u8", new URLSearchParams("start=" + raw)), null);
      }
      const resumed = await host.hls("pw", "master.m3u8", new URLSearchParams("start=12.25"));
      assert.match(resumed.body.toString(), /#EXT-X-START:TIME-OFFSET=12.250,PRECISE=YES/);
      const entry = host.entry("pw", trackedSource);
      const plan = await entry.plan.promise;
      const bitrate = plan.bitrateKbps;
      plan.bitrateKbps = 75000;
      const beforeAuto = launches;
      const auto = (await host.hls("pw", "master.m3u8", new URLSearchParams())).body.toString();
      assert.equal(auto.match(/#EXT-X-STREAM-INF/g).length, 2);
      assert.match(auto, /quality=1080p&video=h264/);
      assert.match(auto, /AVERAGE-BANDWIDTH=10000000,CODECS="avc1\.64002a/);
      const high = await host.hls("pw", variant + "/index.m3u8", new URLSearchParams());
      const low = await host.hls("pw", variant + "/index.m3u8", new URLSearchParams("quality=1080p&video=h264"));
      assert.deepEqual(high.body.toString().match(/#EXTINF:.*/g), low.body.toString().match(/#EXTINF:.*/g));
      assert.equal(launches, beforeAuto, "listing a lower rendition does not start an encoder");
      const original = (await host.hls("pw", "master.m3u8", new URLSearchParams("quality=original"))).body.toString();
      assert.equal(original.match(/#EXT-X-STREAM-INF/g).length, 1);
      plan.bitrateKbps = bitrate;

      // 1. Hover never prewarms; neither does a call without a client.
      reset();
      host.prewarmHls("pw", { video: "h264" }, "web1", "hover");
      host.prewarmHls("pw", { video: "h264" }, undefined, "page");
      await new Promise((res) => setTimeout(res, 300));
      assert.equal(launches, 0, "hover / anonymous prewarm launches nothing");
      assert.equal(streams.length, 0);

      // 2. Copy movie (no cap, no h264): warms the init and codec string, starts no pipeline.
      const copyHost = makeHost();
      try {
        reset();
        copyHost.prewarmHls("pw", { start: 20 }, "web1", "page");
        await waitFor(() => launches === 1, "copy prewarm made the init once");
        await new Promise((res) => setTimeout(res, 300));
        assert.equal(launches, 1);
        assert.equal(sessionStreams().length, 0, "copy prewarm starts no continuous pipeline");
        const before = launches;
        await firstVariant(copyHost, new URLSearchParams());
        assert.equal(launches, before, "master after a copy prewarm reuses the warmed init");
      } finally {
        copyHost.close();
      }

      // 3. Transcode, claim on match: one pipeline at the resume segment, reused by Play.
      reset();
      const k = 4;
      host.prewarmHls("pw", { start: layout.segments[k].start + 1, video: "h264" }, "web1", "page");
      await waitFor(() => sessionStreams().length === 1, "prewarm started one pipeline");
      assert.equal(sessionStreams()[0].start, layout.segments[k].byteStart, "pipeline starts at the resume segment");
      await firstVariant(host, h264);
      const init = (await host.hls("pw", variant + "/init.mp4", h264)).body;
      assert.deepEqual((await host.hls("pw", variant + "/init.mp4", h264)).body, init);
      assert.equal(launches, 1, "prewarm supplies init and segments from the same encode");
      await segmentData(host, variant, k, h264);
      await segmentData(host, variant, k + 1, h264);
      assert.equal(sessionStreams().length, 1, "Play claimed the prewarmed pipeline");
      // A page prefetch for the movie this client is playing does not start a second pipeline.
      host.prewarmHls("pw", { start: 0, video: "h264" }, "web1", "page");
      await new Promise((res) => setTimeout(res, 200));
      assert.equal(sessionStreams().length, 1, "no prewarm while the client is playing this movie");

      // 4. Mismatch (a later segment outside the window) discards the prewarm and starts fresh.
      host.close();
      reset();
      host.prewarmHls("pw", { start: 0, video: "h264" }, "web1", "page");
      await waitFor(() => sessionStreams().length === 1, "prewarm at 0 started");
      await segmentData(host, variant, 7, h264);
      assert.equal(sessionStreams().length, 2);
      assert.ok(sessionStreams()[0].st.destroyed, "mismatched prewarm pipeline was discarded");

      // 5. An early segment (Safari before its resume seek) keeps the prewarm; the resume segment claims it.
      host.close();
      reset();
      host.prewarmHls("pw", { start: layout.segments[6].start, video: "h264" }, "web1", "page");
      await waitFor(() => sessionStreams().length === 1, "prewarm at 6 started");
      const prewarmStream = sessionStreams()[0];
      await segmentData(host, variant, 0, h264);
      assert.equal(prewarmStream.st.destroyed, false, "early segment request kept the prewarm");
      await segmentData(host, variant, 6, h264);
      assert.equal(sessionStreams().length, 2, "resume segment reused the prewarm instead of a third pipeline");
      assert.equal(prewarmStream.st.destroyed, false);
      await waitFor(() => sessionStreams()[1].st.destroyed, "the early-segment pipeline was dropped on claim");

      // 6. Cancel discards an unclaimed prewarm (and only for that client).
      host.close();
      reset();
      host.prewarmHls("pw", { start: 0, video: "h264" }, "web1", "page");
      await waitFor(() => sessionStreams().length === 1, "prewarm for cancel started");
      host.cancelPrewarmHls("pw", "other-client");
      await new Promise((res) => setTimeout(res, 100));
      assert.equal(liveSessionStreams().length, 1, "another client's cancel leaves it");
      host.cancelPrewarmHls("pw", "web1");
      await waitFor(() => liveSessionStreams().length === 0, "cancel discarded the prewarm");

      // 6b. A transcoded master with a start position starts the one pipeline Play uses, init included.
      host.close();
      const cold = makeHost();
      try {
        await cold.movieInfo("pw");
        // A quality cap only applies below the source bitrate.
        (await cold.entry("pw", trackedSource).plan.promise).bitrateKbps = 75000;
        reset();
        const at = (index, extra = "") => new URLSearchParams(`start=${layout.segments[index].start.toFixed(3)}&video=h264${extra}`);
        await firstVariant(cold, at(4));
        assert.equal(sessionStreams().length, 1, "the master started the pipeline");
        assert.equal(sessionStreams()[0].start, layout.segments[4].byteStart, "at the requested position");
        await cold.hls("pw", variant + "/init.mp4", h264, { client: "web1" });
        await segmentData(cold, variant, 4, h264);
        assert.equal(launches, 1, "master, init and first segment share one encoder run");

        // Quality switch: the new pipeline starts with its master although the old one still exists.
        const capped = new URLSearchParams("video=h264&quality=3mbps");
        await firstVariant(cold, at(5, "&quality=3mbps"));
        assert.equal(launches, 2);
        await segmentData(cold, variant, 5, capped);
        assert.equal(launches, 2, "the switch started one encoder, not two");

        // Reloading the same quality in reach of the running pipeline starts nothing.
        await firstVariant(cold, at(6, "&quality=3mbps"));
        assert.equal(launches, 2, "a reload keeps the running pipeline");

        // A page prewarm that already covers the position is kept by the master.
        cold.close();
        reset();
        cold.prewarmHls("pw", { start: layout.segments[3].start + 0.5, video: "h264" }, "web1", "page");
        await firstVariant(cold, at(3));
        await segmentData(cold, variant, 3, h264);
        assert.equal(sessionStreams().length, 1, "the master kept the page prewarm");

        // Anonymous requests and masters without a position keep the old behaviour.
        cold.close();
        reset();
        await cold.hls("pw", "master.m3u8", at(4));
        await cold.hls("pw", "master.m3u8", h264, { client: "web1" });
        assert.equal(sessionStreams().length, 0);
      } finally {
        cold.close();
      }
      // One worker slot: the previous quality gives way, and the switch still needs one encoder.
      const single = makeHost({ maxConcurrentWorkers: 1, maxShortWorkers: 1 });
      try {
        await single.movieInfo("pw");
        (await single.entry("pw", trackedSource).plan.promise).bitrateKbps = 75000;
        await firstVariant(single, new URLSearchParams("start=0&video=h264"));
        await segmentData(single, variant, 0, h264);
        reset();
        await firstVariant(single, new URLSearchParams("start=0&video=h264&quality=3mbps"));
        await segmentData(single, variant, 0, new URLSearchParams("video=h264&quality=3mbps"));
        assert.equal(launches, 1);
      } finally {
        single.close();
      }

      // Spare worker slots: the previous transcode still stops before the new quality starts.
      const roomy = makeHost({ maxConcurrentWorkers: 6, maxWorkersPerMovie: 6, maxShortWorkers: 2 });
      try {
        await roomy.movieInfo("pw");
        (await roomy.entry("pw", trackedSource).plan.promise).bitrateKbps = 75000;
        await firstVariant(roomy, new URLSearchParams("start=0&video=h264"));
        await segmentData(roomy, variant, 0, h264);
        const [previous] = roomy.sessions;
        assert.ok(previous && previous.capKey !== "copy");
        await firstVariant(roomy, new URLSearchParams("start=0&video=h264&quality=3mbps"));
        assert.ok(!roomy.sessions.has(previous), "the previous transcode stopped");
        assert.equal(roomy.sessions.size, 1);
      } finally {
        roomy.close();
      }

      // 7. Play while the prewarm is still in flight joins it instead of starting a second pipeline.
      host.close();
      reset();
      host.prewarmHls("pw", { start: layout.segments[2].start, video: "h264" }, "web1", "page");
      await segmentData(host, variant, 2, h264);
      assert.equal(sessionStreams().length, 1, "in-flight prewarm was claimed");
    } finally {
      host.close();
    }

    // 8. TTL: an unclaimed prewarm goes away on its own; an identical repeat only refreshes it.
    const ttlHost = makeHost({ prewarmTtlMs: 400 });
    try {
      await ttlHost.movieInfo("pw");
      reset();
      ttlHost.prewarmHls("pw", { start: 0, video: "h264" }, "web1", "page");
      await waitFor(() => sessionStreams().length === 1, "ttl prewarm started");
      await new Promise((res) => setTimeout(res, 250));
      ttlHost.prewarmHls("pw", { start: 0, video: "h264" }, "web1", "page");
      await new Promise((res) => setTimeout(res, 250));
      assert.equal(sessionStreams().length, 1, "identical repeat reused the prewarm");
      assert.equal(liveSessionStreams().length, 1, "repeat refreshed the TTL");
      await waitFor(() => liveSessionStreams().length === 0, "TTL discarded the unclaimed prewarm", 3000);
    } finally {
      ttlHost.close();
    }
  });
});

test("Windows NVENC HLS picks zero-copy CUDA->NVENC only for unscaled NVDEC transcodes, and forces IDR at segment boundaries", () => {
  const live = require(path.join(distMain, "gpu-live.js"));
  const source = { width: 3840, height: 2160, is10Bit: true, frameRate: 24, frameRateRational: "24/1", sampleAspectRatio: 1,
    colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc", colorRange: "tv" };
  const unscaled = live.liveGpuVideoPlan(source, 0, "fast_bilinear");
  const scaled = live.liveGpuVideoPlan(source, 1080, "fast_bilinear");
  const tc = { encoder: "hevc_nvenc", maxBitrateMbps: 50, maxResolution: 0, scale: false, is10Bit: true };
  const boundaries = [0, 4.5, 9.5, 14.25];
  const build = (transcode, startSec = 4.5) => hls.hlsGpuTranscodeOptions({ bin: "ffmpeg", video: source, transcode, startSec, durationSec: 60, boundaries });

  const zc = build({ ...tc, hwDecode: "nvdec", gpu: unscaled });
  assert.equal(zc.zeroCopyGpu, true);
  assert.equal(zc.decoder, "nvdec");
  assert.ok(zc.encoderArgs.includes("cuda") && zc.encoderArgs.includes("-copyts") && !zc.encoderArgs.includes("rawvideo"));
  assert.deepEqual(zc.encoderArgs.slice(zc.encoderArgs.indexOf("-force_key_frames:v"), zc.encoderArgs.indexOf("-force_key_frames:v") + 4),
    ["-force_key_frames:v", "4.996,9.746", "-forced-idr", "1"]);
  assert.ok(zc.encoderArgs.some((a) => a.startsWith("setparams=color_primaries=bt2020:color_trc=smpte2084")), "HDR tags without a CPU filter");
  assert.ok(zc.muxerArgs.includes("hvc1") && zc.muxerArgs.includes("-itsoffset"));

  for (const [label, transcode] of [
    ["scaled", { ...tc, scale: true, maxResolution: 1080, hwDecode: "nvdec", gpu: scaled }],
    ["CPU decode", { ...tc, gpu: unscaled }],
  ]) {
    const raw = build(transcode);
    assert.equal(raw.zeroCopyGpu, false, label);
    assert.ok(raw.encoderArgs.includes("rawvideo") && !raw.encoderArgs.includes("cuda"), label);
    assert.ok(raw.encoderArgs.includes("-force_key_frames:v"), label);
  }
  // Boundaries at or before the start never become keyframe times; none left means GOP-only.
  const tail = build({ ...tc, hwDecode: "nvdec", gpu: unscaled }, 14.25);
  assert.equal(tail.encoderArgs.includes("-force_key_frames:v"), false);
});

test("BlockSlicer switches to zero-copy cluster passthrough after the first cluster and stops at non-Cluster elements", async () => {
  const ebmlVint = (n) => {
    assert.ok(n < 0x7f, "test helper supports sizes < 127");
    return Buffer.from([0x80 | n]);
  };
  const makeEl = (idBytes, body) => Buffer.concat([Buffer.from(idBytes), ebmlVint(body.length), body]);
  const makeSimpleBlock = (track, relMs, key, payload) => {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x80 | track;
    hdr.writeInt16BE(relMs, 1);
    hdr[3] = key ? 0x80 : 0x00;
    return makeEl([0xa3], Buffer.concat([hdr, payload]));
  };
  const makeCluster = (tsMs, blocks) => {
    const tsBody = Buffer.alloc(2);
    tsBody.writeUInt16BE(tsMs, 0);
    const tsEl = makeEl([0xe7], tsBody);
    return makeEl([0x1f, 0x43, 0xb6, 0x75], Buffer.concat([tsEl, ...blocks]));
  };

  // Cluster 0: one skipped frame (t=1000) and one kept keyframe (t=2000).
  const c0 = makeCluster(1000, [
    makeSimpleBlock(1, 0, true, Buffer.from("skip-me")),
    makeSimpleBlock(1, 1000, true, Buffer.from("keep-first")),
  ]);
  // Cluster 1 & 2: subsequent clusters that should pass through verbatim without re-wrapping.
  const c1 = makeCluster(3000, [makeSimpleBlock(1, 0, true, Buffer.from("cluster-1-payload"))]);
  const c2 = makeCluster(4000, [makeSimpleBlock(1, 0, false, Buffer.from("cluster-2-payload"))]);
  // Trailing Void element (0xec) after media clusters — must stop reading and never be emitted.
  const trailingVoid = makeEl([0xec], Buffer.from("trailing-void-never-emitted"));
  const streamBytes = Buffer.concat([c0, c1, c2, trailingVoid]);

  let ended = false;
  const slicer = new matroska.BlockSlicer({
    videoTracks: new Set([1]),
    startTicks: 2000,
    onEnd: () => { ended = true; },
  });

  const outChunks = [];
  const done = new Promise((resolve, reject) => {
    slicer.on("data", (c) => outChunks.push(c));
    slicer.once("end", resolve);
    slicer.once("error", reject);
  });

  // Feed in tiny 7-byte chunks to exercise mid-header and mid-passthrough boundary splits.
  for (let i = 0; i < streamBytes.length; i += 7) {
    slicer.write(streamBytes.subarray(i, Math.min(i + 7, streamBytes.length)));
  }
  slicer.end();
  await done;

  const out = Buffer.concat(outChunks);
  assert.equal(ended, true, "onEnd called when hitting trailing Void");
  assert.equal(out.includes(Buffer.from("skip-me")), false, "blocks before startTicks skipped");
  assert.equal(out.includes(Buffer.from("keep-first")), true, "starting keyframe emitted");
  assert.equal(out.includes(c1), true, "Cluster 1 forwarded verbatim in passthrough mode");
  assert.equal(out.includes(c2), true, "Cluster 2 forwarded verbatim in passthrough mode");
  assert.equal(out.includes(Buffer.from("trailing-void")), false, "trailing non-Cluster element not emitted");
});

describe("subtitle range read keep-alive, priority, concurrency cap, and serialized lookahead", () => {
  const workers = require(path.join(distMain, "web-share-hls-workers.js"));
  const { buildMkv } = require("./helpers/mkv-subtitles.cjs");

  test("readRange lets exact bounded streams end naturally without destroy(), and destroys oversized streams", async () => {
    // 1. Exact bounded stream (HTTP 206): emits exact bytes then EOF -> destroy() must NOT be called.
    let exactDestroyed = false;
    const exactStream = new Readable({
      autoDestroy: false,
      read() {
        this.push(Buffer.from("01234"));
        this.push(Buffer.from("56789"));
        this.push(null);
      },
    });
    const origExactDestroy = exactStream.destroy.bind(exactStream);
    exactStream.destroy = (...args) => {
      exactDestroyed = true;
      return origExactDestroy(...args);
    };
    const exactBuf = await workers.readRange(
      { size: 10, name: "a.mkv", local: false, createStream: () => exactStream },
      0,
      9,
    );
    assert.equal(exactBuf.toString(), "0123456789");
    assert.equal(exactStream.readableEnded, true, "exact stream reached natural EOF");
    assert.equal(exactDestroyed, false, "exact stream was not destroyed mid-flight");

    // 2. Single oversized chunk: sliced to want and destroyed.
    let oversizedDestroyed = false;
    const oversizedStream = new Readable({
      autoDestroy: false,
      read() {
        this.push(Buffer.from("0123456789EXTRA"));
      },
    });
    const origOverDestroy = oversizedStream.destroy.bind(oversizedStream);
    oversizedStream.destroy = (...args) => {
      oversizedDestroyed = true;
      return origOverDestroy(...args);
    };
    const overBuf = await workers.readRange(
      { size: 15, name: "a.mkv", local: false, createStream: () => oversizedStream },
      0,
      9,
    );
    assert.equal(overBuf.toString(), "0123456789");
    assert.equal(oversizedDestroyed, true, "oversized chunk stream is destroyed");

    // 3. Exact first chunk followed by unexpected extra chunk (e.g. 200 full-file fallback): destroyed.
    let fallbackDestroyed = false;
    let chunkIndex = 0;
    const fallbackStream = new Readable({
      autoDestroy: false,
      read() {
        chunkIndex += 1;
        if (chunkIndex === 1) this.push(Buffer.from("0123456789"));
        else this.push(Buffer.from("UNEXPECTED"));
      },
    });
    const origFbDestroy = fallbackStream.destroy.bind(fallbackStream);
    fallbackStream.destroy = (...args) => {
      fallbackDestroyed = true;
      return origFbDestroy(...args);
    };
    const fbBuf = await workers.readRange(
      { size: 20, name: "a.mkv", local: false, createStream: () => fallbackStream },
      0,
      9,
    );
    assert.equal(fbBuf.toString(), "0123456789");
    assert.equal(fallbackDestroyed, true, "unexpected trailing chunk triggers destroy()");
  });

  test("foreground subtitle page runs before lookahead, lookahead is capped at 1 page ahead, and concurrent reads stay <= 4", async () => {
    // Build a cloud MKV with indexed text cues across pages 0..4, each separated by >128 KiB
    // so every cue forces its own range read and we can observe exact read ordering and concurrency.
    const pad = Buffer.alloc(160 * 1024, 0x20);
    const lines = [
      // Page 0 (0-30s): 3 spaced cues
      { track: 2, time: 1_000, duration: 1000, payload: Buffer.from("P0-A") },
      { track: 3, time: 2_000, duration: 1000, payload: pad },
      { track: 2, time: 10_000, duration: 1000, payload: Buffer.from("P0-B") },
      { track: 3, time: 11_000, duration: 1000, payload: pad },
      { track: 2, time: 20_000, duration: 1000, payload: Buffer.from("P0-C") },
      { track: 3, time: 25_000, duration: 1000, payload: pad },
      // Page 1 (30-60s): 3 spaced cues
      { track: 2, time: 35_000, duration: 1000, payload: Buffer.from("P1-A") },
      { track: 3, time: 36_000, duration: 1000, payload: pad },
      { track: 2, time: 45_000, duration: 1000, payload: Buffer.from("P1-B") },
      { track: 3, time: 46_000, duration: 1000, payload: pad },
      { track: 2, time: 55_000, duration: 1000, payload: Buffer.from("P1-C") },
      { track: 3, time: 56_000, duration: 1000, payload: pad },
      // Page 2 (60-90s): 1 cue (must NOT be read by page 0's lookahead since SUBTITLE_PAGES_AHEAD = 1)
      { track: 2, time: 70_000, duration: 1000, payload: Buffer.from("P2-A") },
      { track: 3, time: 75_000, duration: 1000, payload: pad },
      // Page 3 (90-120s): 3 spaced cues
      { track: 2, time: 95_000, duration: 1000, payload: Buffer.from("P3-A") },
      { track: 3, time: 96_000, duration: 1000, payload: pad },
      { track: 2, time: 105_000, duration: 1000, payload: Buffer.from("P3-B") },
      { track: 3, time: 106_000, duration: 1000, payload: pad },
      { track: 2, time: 115_000, duration: 1000, payload: Buffer.from("P3-C") },
    ];
    const mkv = buildMkv({
      tracks: [
        { number: 2, codec: "S_TEXT/UTF8", language: "eng", default: true },
        { number: 3, codec: "S_TEXT/UTF8", language: "swe" },
      ],
      lines,
    });

    // Find byte offsets of each page's cues so we can verify which page each createStream belongs to.
    const page1Offset = mkv.indexOf(Buffer.from("P1-A"));
    const page2Offset = mkv.indexOf(Buffer.from("P2-A"));
    assert.ok(page1Offset > 0 && page2Offset > page1Offset);

    let activeReads = 0;
    let maxActiveReads = 0;
    const readEvents = [];
    const timeline = [];
    let delayMs = 0;

    const fakeProbeJson = JSON.stringify({
      streams: [
        { index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p" },
        { index: 1, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" }, disposition: { default: 1 } },
        { index: 2, codec_type: "subtitle", codec_name: "subrip", tags: { language: "swe" } },
      ],
      format: { duration: "120" },
    });

    const host = new hls.WebShareHls({
      openSource: async (id) => id !== "m" ? null : {
        size: mkv.length,
        name: "M.mkv",
        local: false,
        version: "v1",
        createStream(start, end) {
          activeReads += 1;
          if (activeReads > maxActiveReads) maxActiveReads = activeReads;
          readEvents.push({ start, end });
          timeline.push({ kind: "start", start, end });
          const slice = mkv.subarray(start, Math.min(end + 1, mkv.length));
          const delay = delayMs;
          let pushed = false;
          const st = new Readable({
            read() {
              if (pushed) return;
              pushed = true;
              const emit = () => {
                this.push(slice);
                this.push(null);
              };
              if (delay > 0) setTimeout(emit, delay);
              else emit();
            },
          });
          let decremented = false;
          const done = () => {
            if (decremented) return;
            decremented = true;
            activeReads -= 1;
            timeline.push({ kind: "end", start, end });
          };
          st.once("end", done);
          st.once("close", done);
          return st;
        },
      },
      ffmpegPath: process.execPath,
      ffprobePath: process.execPath,
      launch: (_bin, _args, kind) => {
        if (kind === "probe") {
          return {
            command: process.execPath,
            args: ["-e", `process.stdout.write(${JSON.stringify(fakeProbeJson)})`],
            env: process.env,
            cleanup() {},
          };
        }
        throw new Error(`unexpected worker kind: ${kind}`);
      },
    });

    try {
      // Warm up movieInfo (probe + subtitle index) before measuring subtitle page reads.
      const movieInfo = await host.movieInfo("m");
      assert.equal(movieInfo.subtitleTracks[0].available, true);
      assert.equal(movieInfo.subtitleTracks[0].pageSeconds, 30);

      readEvents.length = 0;
      timeline.length = 0;
      activeReads = 0;
      maxActiveReads = 0;
      delayMs = 20;

      // 1. Request foreground page 0: all page 0 reads must finish before lookahead page 1 starts.
      const res0 = await host.subtitle("m", "s0", { subtitlePage: 0 });
      const vtt0 = res0.body.toString("utf8");
      assert.match(vtt0, /P0-A/);
      assert.match(vtt0, /P0-C/);

      // Wait for serialized background lookahead (page 1 only) to finish.
      await new Promise((r) => setTimeout(r, 150));
      const lastPage0End = timeline.reduce((idx, ev, i) => (ev.kind === "end" && ev.end < page1Offset ? i : idx), -1);
      const firstPage1Start = timeline.findIndex((ev) => ev.kind === "start" && ev.end >= page1Offset);
      assert.ok(lastPage0End >= 0, "page 0 performed range reads");
      assert.ok(firstPage1Start > lastPage0End, "page 1 lookahead starts only after all foreground page 0 reads finish");
      const readsAfterLookahead = readEvents.slice();
      assert.equal(
        readsAfterLookahead.some((r) => r.start <= page1Offset && r.end >= page1Offset),
        true,
        "lookahead warmed page 1 after page 0 settled",
      );
      assert.equal(
        readsAfterLookahead.some((r) => r.end >= page2Offset),
        false,
        "lookahead stops at 1 page ahead (page 2 is not fetched)",
      );

      // Page 1 is now cached (zero new reads needed to serve it, and triggers lookahead for page 2).
      const beforePage1 = readEvents.length;
      const res1 = await host.subtitle("m", "s0", { subtitlePage: 1 });
      assert.match(res1.body.toString("utf8"), /P1-A/);
      // Give lookahead for page 2 a moment to complete.
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(readEvents.length >= beforePage1);

      // 2. Concurrent subtitle requests across pages/tracks stay globally capped at <= 4 in-flight reads.
      maxActiveReads = 0;
      const [res3, resFullS1] = await Promise.all([
        host.subtitle("m", "s0", { subtitlePage: 3 }),
        host.subtitle("m", "s1", { subtitlePage: 0 }),
      ]);
      assert.match(res3.body.toString("utf8"), /P3-C/);
      assert.ok(resFullS1.body.toString("utf8").startsWith("WEBVTT"));
      assert.ok(maxActiveReads <= 4, `expected global subtitle read concurrency <= 4, got ${maxActiveReads}`);
    } finally {
      host.close();
    }
  });
});

test("high bitrate plans use the same short video cues for every variant", () => {
  const cues = Array.from({length: 10800}, (_, time) => ({time, ticks: time * 1000, clusterPosition: time * 1e6, track: 1}));
  const input = {cues, segmentData: 0, firstCluster: 0, mediaEnd: 10800 * 9e6, durationSec: 10800};
  const plan = playlists.buildSegmentPlan(input);
  assert.equal(plan.length, 5400);
  assert.deepEqual(plan, playlists.buildSegmentPlan({...input, cues: [...cues].reverse()}));
  assert.ok(plan.every((s, i) => s.start === 2 * i && s.byteStart === cues[2 * i].clusterPosition));
  assert.equal(playlists.buildSegmentPlan({...input, mediaEnd: 10800 * 2e6}).length, 2700);
  assert.equal(playlists.buildSegmentPlan({...input, cues: [cues[0], cues[25]]})[0].duration, 25);
});

test("continuous init observation captures split ftyp/moov once before fragments and bounds incomplete prefixes", () => {
  const {observeSessionInit} = require(path.join(distMain, "web-share-hls-session.js"));
  const box = type => Buffer.from("\x00\x00\x00\x08" + type, "binary");
  const stream = new Readable({read() {}});
  const seen = [];
  observeSessionInit(stream, init => seen.push(init));
  const init = Buffer.concat([box("ftyp"), box("moov")]);
  stream.emit("data", init.subarray(0, 10));
  assert.equal(seen.length, 0);
  stream.emit("data", Buffer.concat([init.subarray(10), box("moof")]));
  assert.deepEqual(seen, [init]);
  assert.equal(stream.listenerCount("data"), 0);
  observeSessionInit(stream, () => assert.fail());
  stream.emit("data", Buffer.alloc(4 * 1024 * 1024));
  assert.equal(stream.listenerCount("data"), 0);
});

test("worker pressure evicts a parked rendition before another viewer's current stream", () => {
  const host = new hls.WebShareHls({ openSource: async () => null });
  const dropped = [];
  function add(name, isParked, idle) {
    host.sessions.add({ holdingSlots: true, isParked, isIdle: () => idle, destroy: () => dropped.push(name) });
  }
  add("current", false, true);
  add("draining", true, false);
  add("spare", true, true);
  try {
    assert.equal(host.evictIdleSession(), true);
    assert.deepEqual(dropped, ["spare"]);
  } finally {
    host.close();
  }
});

test("HLS source cache replays overlapping input and requests only missing ranges", async () => {
  const { Readable } = require("node:stream");
  const { HlsSourceCache } = require(path.join(distMain, "web-share-hls-source-cache.js"));
  const cache = new HlsSourceCache();
  const bytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
  const calls = [];
  const source = {
    local: false,
    createStream(start, end) {
      calls.push([start, end]);
      return Readable.from([bytes.subarray(start, end + 1)]);
    },
  };
  const entry = { key: "movie-v1" };
  const read = async (version, start, end) => {
    const body = await cache.open(version, source, start, end);
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  };
  assert.equal(await read(entry, 10, 15), "abcdef");
  assert.equal(await read(entry, 6, 18), "6789abcdefghi");
  assert.deepEqual(calls, [[10, 15], [6, 9], [16, 18]]);
  assert.equal(await read(entry, 9, 17), "9abcdefgh");
  assert.equal(calls.length, 3);
  assert.equal(await read({ key: "movie-v2" }, 10, 15), "abcdef");
  entry.closed = true;
  cache.forget(entry);
  assert.equal(await read({ key: entry.key }, 10, 15), "abcdef");
  assert.deepEqual(calls.slice(3), [[10, 15], [10, 15]]);
});

test("HLS source cache stays bounded and keeps the requested segment through read-ahead", async () => {
  const { Readable } = require("node:stream");
  const { HlsSourceCache } = require(path.join(distMain, "web-share-hls-source-cache.js"));
  const cache = new HlsSourceCache();
  const MiB = 1024 * 1024;
  const entry = { key: "movie", sourcePlayhead: 0 };
  const calls = [];
  const source = {
    local: false,
    createStream(start, end) {
      calls.push([start, end]);
      return Readable.from((function* () {
        for (let offset = start; offset <= end; offset += MiB) {
          yield Buffer.alloc(Math.min(MiB, end - offset + 1), 0x7d);
        }
      })());
    },
  };
  const read = async (start, end) => {
    let length = 0;
    for await (const chunk of cache.open(entry, source, start, end)) {
      assert.equal(chunk[0], 0x7d);
      length += chunk.length;
    }
    assert.equal(length, end - start + 1);
  };
  await read(0, 25 * MiB - 1);
  assert.equal([...cache.pages.values()].reduce((sum, page) => sum + page.data.length, 0), 16 * MiB);
  await read(0, MiB - 1);
  await read(24 * MiB, 25 * MiB - 1);
  assert.equal(calls.length, 1);
  await read(8 * MiB, 9 * MiB - 1);
  assert.deepEqual(calls[1], [8 * MiB, 9 * MiB - 1]);
});

test("closing HLS cached input aborts a pending upstream open", async () => {
  const { once } = require("node:events");
  const { HlsSourceCache } = require(path.join(distMain, "web-share-hls-source-cache.js"));
  const cache = new HlsSourceCache();
  let upstream;
  let markOpened;
  const opened = new Promise((resolve) => { markOpened = resolve; });
  const body = cache.open({ key: "movie" }, {
    local: false,
    createStream(_start, _end, signal) {
      upstream = signal;
      markOpened();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  }, 0, 10);
  await opened;
  const closed = once(body, "close");
  body.destroy();
  await closed;
  assert.equal(upstream.aborted, true);
});

test("short HLS sessions expand seek tolerance and renew GPU IDR coverage before exhaustion", () => {
  const {ContinuousHlsSession} = require(path.join(distMain, "web-share-hls-session.js"));
  const layout = {segments: Array.from({length: 5400}, (_, i) => ({start: i * 2, duration: 2}))};
  const session = new ContinuousHlsSession({startIndex: 0, layout, startGpu() {}});
  assert.equal(session.canServe(4), true);
  assert.equal(session.canServe(5), false);
  session.highestRequested = 2398;
  assert.equal(session.canServe(2399), true);
  assert.equal(session.canServe(2400), false);
  const resumed = new ContinuousHlsSession({startIndex: 2400, layout, startGpu() {}});
  assert.equal(resumed.canServe(2400), true);
});

test("a playing phone's quiet gap between bursts keeps the pipeline; abandoned and parked ones still close", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const {ContinuousHlsSession} = require(path.join(distMain, "web-share-hls-session.js"));
  const layout = {segments: Array.from({length: 100}, (_, i) => ({start: i * 2, duration: 2}))};
  const closed = [];
  const make = (name) => new ContinuousHlsSession({startIndex: 0, layout, onDispose: (_session, reason) => closed.push(`${name}:${reason}`)});

  const playing = make("playing");
  playing.adopt("viewer"); // Idle from here: no open response and no waiting request.
  t.mock.timers.tick(95_000);
  assert.deepEqual(closed, [], "a gap as long as a phone's whole buffer does not restart FFmpeg");
  playing.adopt("viewer"); // The next burst restarts the clock.
  t.mock.timers.tick(95_000);
  assert.deepEqual(closed, []);
  t.mock.timers.tick(25_000);
  assert.deepEqual(closed, ["playing:idle"], "an abandoned session still closes");

  closed.length = 0;
  make("parked").park();
  t.mock.timers.tick(8000);
  assert.deepEqual(closed, ["parked:idle"], "a spare rendition gives up its worker quickly");
});

describe("shared probe, init and subtitle work stops when every requester leaves", () => {
  const { SharedWork } = require(path.join(distMain, "web-share-hls-workers.js"));

  test("SharedWork aborts only after the last signalled caller leaves, never when pinned", async () => {
    const started = [];
    const make = () => new SharedWork((signal) => {
      const box = { signal };
      started.push(box);
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const work = make();
    work.promise.catch(() => {});
    const a = new AbortController();
    const b = new AbortController();
    const ja = work.join(a.signal);
    const jb = work.join(b.signal);
    a.abort();
    await assert.rejects(ja, { name: "AbortError" });
    assert.equal(started[0].signal.aborted, false, "one caller still waits");
    b.abort();
    await assert.rejects(jb, { name: "AbortError" });
    assert.equal(started[0].signal.aborted, true, "the last caller left");

    const pinned = make();
    pinned.promise.catch(() => {});
    pinned.join();
    const c = new AbortController();
    const jc = pinned.join(c.signal);
    c.abort();
    await assert.rejects(jc, { name: "AbortError" });
    assert.equal(started[1].signal.aborted, false, "a caller without a signal keeps it running");
  });

  test("an abandoned probe stops its source read and is not cached", async () => {
    const streams = [];
    const host = new hls.WebShareHls({
      ffprobePath: "/nonexistent/ffprobe",
      openSource: async (id) => id !== "slow" ? null : {
        size: 4096, name: "slow.mkv", local: true,
        createStream: () => {
          const stream = new Readable({ read() {} }); // never answers
          streams.push(stream);
          return stream;
        },
      },
    });
    try {
      const abort = new AbortController();
      const pending = host.movieInfo("slow", { signal: abort.signal });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(streams.length, 1, "the probe is reading the prefix");
      abort.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await new Promise((r) => setImmediate(r));
      assert.equal(streams[0].destroyed, true, "the prefix read stopped");
      assert.equal(host["movies"].has("slow"), false, "an abandoned probe is not cached");
    } finally {
      host.close();
    }
  });
});
