// Subtitles in TV Sharing (DLNA) and Web Sharing: sidecar and embedded SRT for TVs (DIDL-Lite and
// CaptionInfo.sec), image subtitle burn-in arguments, and cloud Matroska subtitles in the browser.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { waitFor } = require("./helpers/wait-for.cjs");
const { Readable } = require("node:stream");
const { test, describe } = require("node:test");
const { buildMkv, buildSup } = require("./helpers/mkv-subtitles.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const proxyMod = require(path.join(dist, "main/dlna-proxy.js"));
const dlnaAccess = require(path.join(dist, "main/dlna-access.js"));
const dlnaDidl = require(path.join(dist, "main/dlna-didl.js"));
const transcode = require(path.join(dist, "main/live-transcode.js"));
const gpu = require(path.join(dist, "main/gpu-encode.js"));
const { sidecarSrtPaths } = require(path.join(dist, "main/sidecar-subtitles.js"));
const hls = require(path.join(dist, "main/web-share-hls.js"));

const movie = () => buildMkv({
  tracks: [
    { number: 2, codec: "S_TEXT/UTF8", language: "eng", default: false, forced: true },
    { number: 3, codec: "S_TEXT/UTF8", language: "eng", default: true },
    { number: 4, codec: "S_HDMV/PGS", language: "swe" },
  ],
  lines: [
    { track: 2, time: 1000, duration: 500, payload: Buffer.from("Forced") },
    { track: 3, time: 2000, duration: 1000, payload: Buffer.from("Full <i>line</i>") },
  ],
});

describe("TV Sharing subtitle routes and Browse results", () => {
  test("embedded subtitle URLs are classified and confined to video targets", () => {
    assert.deepEqual(dlnaAccess.classifyDlnaRequest("/dlna-subs/1.srt?path=Movies%2FM.mkv"), { kind: "subtitle-track", relPath: "Movies/M.mkv", ordinal: 1 });
    assert.equal(dlnaAccess.classifyDlnaRequest("/dlna-subs/1.srt?path=Movies%2FM.srt").kind, "invalid");
    assert.equal(dlnaAccess.classifyDlnaRequest("/dlna-subs/1.srt?path=..%2Fsecret.mkv").kind, "invalid");
    assert.equal(dlnaAccess.classifyDlnaRequest("/dlna-subs/999.srt?path=Movies%2FM.mkv").kind, "invalid");
    assert.equal(dlnaAccess.classifyDlnaRequest("/dlna-subs/1.srt").kind, "invalid");
    assert.equal(dlnaAccess.dlnaSubtitleTrackUrl("http://192.168.1.2:7879", "Movies/A B.mkv", 2), "http://192.168.1.2:7879/dlna-subs/2.srt?path=Movies%2FA%20B.mkv");
    assert.equal(dlnaDidl.dlnaMediaUrlPath("Movies/A B#1.mkv"), "/r/Movies/A%20B%231.mkv");
  });

  const didl = (base) => `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">` +
    `<item id="1"><dc:title>M.mkv</dc:title>` +
    `<res protocolInfo="http-get:*:video/x-matroska:*" size="1000">${base}/r/Movies/M.mkv</res>` +
    `<res protocolInfo="http-get:*:application/x-subrip:*">${base}/r/Movies/M.en.srt</res></item></DIDL-Lite>`;

  test("sidecar .srt becomes text/srt plus sec:CaptionInfoEx, and live rewriting leaves it alone", () => {
    const base = "http://192.168.1.2:7879";
    const out = dlnaDidl.rewriteDidlLiteXml(didl(base), base, undefined, () => ({ durationSec: 60 }), () => null);
    assert.match(out, /^<DIDL-Lite xmlns:sec="http:\/\/www\.sec\.co\.kr\/"/);
    assert.match(out, new RegExp(`<res protocolInfo="http-get:\\*:text/srt:\\*">${base}/r/Movies/M\\.en\\.srt</res>`));
    assert.match(out, /<res protocolInfo="http-get:\*:video\/mpeg:DLNA\.ORG_OP=10[^"]*" duration="0:01:00\.000">[^<]*M\.mkv<\/res>/);
    assert.match(out, new RegExp(`<sec:CaptionInfoEx sec:type="srt">${base}/r/Movies/M\\.en\\.srt</sec:CaptionInfoEx>`));
    assert.equal((out.match(/video\/mpeg/g) || []).length, 1, "only the movie is advertised as live MPEG-TS");
  });

  test("embedded tracks are added as resources and the chosen one is the caption", () => {
    const base = "http://192.168.1.2:7879";
    const out = dlnaDidl.rewriteDidlLiteXml(didl(base), base, undefined, undefined, (relPath, sidecars) => {
      assert.equal(relPath, "Movies/M.mkv");
      assert.deepEqual(sidecars, [`${base}/r/Movies/M.en.srt`]);
      return { extraUrls: [dlnaAccess.dlnaSubtitleTrackUrl(base, relPath, 1)], captionUrl: dlnaAccess.dlnaSubtitleTrackUrl(base, relPath, 1) };
    });
    assert.match(out, /<res protocolInfo="http-get:\*:text\/srt:\*">http:\/\/192\.168\.1\.2:7879\/dlna-subs\/1\.srt\?path=Movies%2FM\.mkv<\/res>/);
    assert.match(out, /<sec:CaptionInfoEx sec:type="srt">[^<]*\/dlna-subs\/1\.srt\?path=Movies%2FM\.mkv<\/sec:CaptionInfoEx>/);
  });

  test("the TV gets the default text track, then a sidecar, then a full track, never forced first", () => {
    const track = (ordinal, extra) => ({ ordinal, number: ordinal + 2, codecId: "S_TEXT/UTF8", kind: "text", default: false, forced: false, encrypted: false, ...extra });
    const index = (tracks) => ({ segmentData: 0, timestampScale: 1e6, tracks, cues: new Map(tracks.map((t) => [t.number, [{}]])) });
    assert.deepEqual(dlnaDidl.chooseDlnaCaption(index([track(0, { forced: true, default: true }), track(1, { default: true })]), ["x.srt"]), { kind: "embedded", ordinal: 1 });
    assert.deepEqual(dlnaDidl.chooseDlnaCaption(index([track(0, { forced: true }), track(1)]), ["x.srt"]), { kind: "sidecar", url: "x.srt" });
    assert.deepEqual(dlnaDidl.chooseDlnaCaption(index([track(0, { forced: true }), track(1)]), []), { kind: "embedded", ordinal: 1 });
    assert.deepEqual(dlnaDidl.chooseDlnaCaption(index([track(0, { forced: true })]), []), { kind: "embedded", ordinal: 0 });
    assert.equal(dlnaDidl.chooseDlnaCaption(null, []), null);
  });

  test("sidecar .srt files of shared movies join the shared set (any case, same folder only)", () => {
    const files = [
      { Path: "Movies/Heat (1995).mkv" }, { Path: "Movies/Heat (1995).en.srt" }, { Path: "Movies/heat (1995).SV.forced.SRT" },
      { Path: "Movies/Heat (1995).en.ass" }, { Path: "Other/Heat (1995).srt" }, { Path: "Movies/Heat (1995) Part 2.srt" },
    ];
    assert.deepEqual(sidecarSrtPaths(["Movies/Heat (1995).mkv"], files).sort(), ["Movies/Heat (1995).en.srt", "Movies/heat (1995).SV.forced.SRT"]);
    assert.deepEqual(sidecarSrtPaths([], files), []);
  });
});

test("subtitle reads stop when the TV leaves, and a TV that asks again continues from there", async (t) => {
  // Blocks far apart, so each line is its own upstream read.
  const lines = Array.from({ length: 24 }, (_, i) => [
    { track: 2, time: i * 1000 + 100, duration: 500, payload: Buffer.from(`Line ${i}`) },
    { track: 3, time: i * 1000 + 200, duration: 500, payload: Buffer.alloc(300 * 1024, 65) },
  ]).flat();
  const mkv = buildMkv({ tracks: [{ number: 2, codec: "S_TEXT/UTF8", default: true }, { number: 3, codec: "S_HDMV/PGS" }], lines });
  const held = [];
  let hold = false;
  let blockReads = 0;
  const upstream = http.createServer((req, res) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
    const send = () => {
      const part = mkv.subarray(Number(a), Number(b) + 1);
      res.writeHead(206, { "Content-Range": `bytes ${a}-${Number(a) + part.length - 1}/${mkv.length}`, "Content-Length": part.length });
      res.end(part);
    };
    // Not the file's size, header or index.
    if (Number(a) > 0 && Number(b) !== mkv.length - 1) blockReads += 1;
    if (hold && blockReads > 8) held.push(res);
    else send();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const proxy = new proxyMod.DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.address().port, disableSsdp: true,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
  });
  const port = await proxy.start();
  t.after(() => proxy.stop());
  const url = `http://127.0.0.1:${port}/dlna-subs/0.srt?path=Movies%2FM.mkv`;

  hold = true;
  const first = new AbortController();
  const second = new AbortController();
  const gone = [fetch(url, { signal: first.signal }), fetch(url, { signal: second.signal })].map((p) => assert.rejects(p));
  await waitFor(() => held.length === 4, "four reads to be waiting");
  first.abort();
  await gone[0];
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(held.every((res) => !res.destroyed), "another TV still waits for them");
  second.abort();
  await gone[1];
  await waitFor(() => held.every((res) => res.destroyed), "the reads to stop");
  assert.equal(blockReads, 12, "no new reads after the TV left");

  hold = false;
  const body = await (await fetch(url)).text();
  for (let i = 0; i < 24; i += 1) assert.match(body, new RegExp(`Line ${i}\\n`));
  assert.equal(blockReads, 12 + 16, "the eight lines already read are not read again");
  await (await fetch(url)).text();
  assert.equal(blockReads, 28, "a finished document is kept");
});

describe("TV Sharing image subtitle burn-in", () => {
  const probe = {
    durationSec: 100, bitrateMbps: 80, videoCodec: "hevc", pixelFormat: "yuv420p10le", is10Bit: true, width: 3840, height: 2160,
    isHdr: true, hasDynamicHdr: false, colorRange: "tv", audioCodec: "ac3", audioChannels: 6,
    subtitles: [
      { ordinal: 0, codec: "subrip", forced: false, default: true },
      { ordinal: 1, codec: "hdmv_pgs_subtitle", forced: false, default: true, width: 1920, height: 1080 },
      { ordinal: 2, codec: "hdmv_pgs_subtitle", forced: true, default: false },
    ],
  };

  test("the forced (else default) image track is burned only when the TV has no text subtitle", () => {
    assert.equal(transcode.chooseLiveBurnInSubtitle(probe, true), undefined);
    assert.equal(transcode.chooseLiveBurnInSubtitle(probe, false).ordinal, 2);
    const noForced = { ...probe, subtitles: probe.subtitles.slice(0, 2) };
    assert.equal(transcode.chooseLiveBurnInSubtitle(noForced, false).ordinal, 1);
    assert.equal(transcode.chooseLiveBurnInSubtitle({ ...probe, subtitles: [{ ordinal: 0, codec: "subrip", forced: true, default: true }] }, false), undefined);
  });

  test("source-size TV overlays use VideoToolbox copy-back only for eligible sources", () => {
    const build = (extra = {}) => transcode.buildLiveTranscodeArgs({
      maxBitrateMbps: 53, encoder: "hevc_videotoolbox", hwDecode: "videotoolbox",
      probe: { ...probe, ...extra }, burnSubtitle: probe.subtitles[1],
    });
    const args = build();
    assert.equal(args[args.indexOf("-hwaccel_output_format:v:0") + 1], "p010le");
    assert.ok(build({ pixelFormat: "yuv420p", is10Bit: false }).includes("nv12"));
    assert.ok(!build({ colorRange: "pc" }).includes("-hwaccel:v:0"));
    assert.ok(!build({ videoCodec: "vp9" }).includes("-hwaccel:v:0"));
    if (process.platform !== "darwin") return;
    const { launchRemuxTool } = require(path.join(dist, "main/remux-input.js"));
    const profile = a => {
      const launch = launchRemuxTool("/usr/bin/true", a);
      return launch.args[launch.args.indexOf("-p") + 1];
    };
    assert.match(profile(args), /coremedia\.videodecoder/);
    assert.doesNotMatch(profile(args.map(a => a.replace("eof_action=pass", "shortest=1"))), /videodecoder/);
    assert.doesNotMatch(profile(args.map(a => a === "p010le" ? "rgb24" : a)), /videodecoder/);
  });

  test("burning in overlays before scaling and turns GPU-surface decoding off", () => {
    for (const [encoder, hwDecode] of [["hevc_videotoolbox", "videotoolbox"], ["hevc_nvenc", "nvdec"], ["libx265", undefined]]) {
      const args = transcode.buildLiveTranscodeArgs({ maxBitrateMbps: 20, maxResolution: 1080, encoder, probe, startSec: 30, hwDecode, burnSubtitle: probe.subtitles[2] });
      const graph = args[args.indexOf("-filter_complex") + 1];
      assert.match(graph, /^\[0:s:2\]scale=w=3840:h=2160:force_original_aspect_ratio=decrease\[lumexsub\];\[0:v:0\]\[lumexsub\]overlay=x=\(W-w\)\/2:y=\(H-h\)\/2:eof_action=pass,scale=w='min\(iw,1920\)':h='min\(ih,1080\)'.*\[lumexv\]$/);
      assert.equal(args[args.indexOf("-map") + 1], "[lumexv]");
      assert.ok(!args.includes("-vf"), encoder);
      assert.ok(!args.some((a) => /^-hwaccel/.test(a)), `${encoder}: no hardware decoding while burning in`);
      assert.ok(args.includes("-sn"), "no subtitle stream in the output");
    }
    const plain = transcode.buildLiveTranscodeArgs({ maxBitrateMbps: 20, maxResolution: 0, encoder: "libx265", probe });
    assert.ok(!plain.includes("-filter_complex"));
    assert.equal(plain[plain.indexOf("-map") + 1], "0:v:0");
  });

  test("the Windows GPU decoder worker burns in on CPU frames only", () => {
    const geometry = { width: 1920, height: 1080, rate: "24000/1001", fps: 23.976, pixelFormat: "p010le", frameBytes: 1 };
    const burn = { ordinal: 2, width: 3840, height: 2160 };
    const cpu = gpu.rawDecodeArgs({ formats: "matroska", geometry, filter: "scale=1920:1080", nvdec: false, videoOrdinal: 0, live: true, burnSubtitle: burn });
    const graph = cpu[cpu.indexOf("-filter_complex") + 1];
    assert.match(graph, /^\[0:s:2\]scale=w=3840:h=2160:force_original_aspect_ratio=decrease\[lumexsub\];\[0:v:0\]\[lumexsub\]overlay=[^,]+,fps=24000\/1001:start_time=0,scale=1920:1080\[lumexv\]$/);
    assert.equal(cpu[cpu.indexOf("-map") + 1], "[lumexv]");
    assert.ok(!cpu.includes("-vf"));
    const nv = gpu.rawDecodeArgs({ formats: "matroska", geometry, filter: "", nvdec: true, videoOrdinal: 0, burnSubtitle: burn });
    assert.ok(!nv.includes("-filter_complex"), "the NVDEC worker never sees subtitles");
    const plain = gpu.rawDecodeArgs({ formats: "matroska", geometry, filter: "", nvdec: false, videoOrdinal: 3 });
    assert.deepEqual(plain.slice(plain.indexOf("-map"), plain.indexOf("-map") + 2), ["-map", "0:v:3"]);
  });
});

/** rclone-like upstream: `/r/<escaped path>` with byte ranges. */
async function mockRclone(files) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, range: req.headers.range });
    const rel = decodeURIComponent(new URL(req.url, "http://x").pathname.replace(/^\/r\//, ""));
    const data = files[rel];
    if (!data) { res.writeHead(404); res.end(); return; }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(data.length - 1, Number(m[2])) : data.length - 1;
      res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${data.length}`, "Content-Length": String(end - start + 1) });
      res.end(data.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { "Content-Length": String(data.length) });
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, requests };
}

function get(port, reqPath, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("TV Sharing serves embedded text tracks as SRT and names one in CaptionInfo.sec", async (t) => {
  const mkv = movie();
  const upstream = await mockRclone({ "Movies/M.mkv": mkv, "Movies/Other.mkv": mkv, "Movies/M.en.srt": Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nSide\n") });
  t.after(() => { upstream.server.closeAllConnections?.(); upstream.server.close(); });
  const proxy = new proxyMod.DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamHost: "127.0.0.1", upstreamPort: upstream.port, disableSsdp: true,
    singleMoviePath: "Movies/M.mkv", allowedPaths: new Set(["Movies/M.mkv", "Movies/M.en.srt"]),
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
  });
  const port = await proxy.start();
  t.after(() => proxy.stop());

  const head = await get(port, "/r/Movies/M.mkv", { "getCaptionInfo.sec": "1", Range: "bytes=0-" });
  assert.equal(head.status, 206);
  assert.equal(head.headers["captioninfo.sec"], `http://127.0.0.1:${port}/dlna-subs/1.srt?path=Movies%2FM.mkv`, "the default full track");
  const plain = await get(port, "/r/Movies/M.mkv", { Range: "bytes=0-15" });
  assert.equal(plain.headers["captioninfo.sec"], undefined, "only when the TV asks");

  const srt = await get(port, "/dlna-subs/1.srt?path=Movies%2FM.mkv");
  assert.equal(srt.status, 200);
  assert.equal(srt.headers["content-type"], "text/srt; charset=utf-8");
  assert.equal(srt.body.toString("utf8"), "﻿1\n00:00:02,000 --> 00:00:03,000\nFull <i>line</i>\n");
  assert.equal((await get(port, "/dlna-subs/0.srt?path=Movies%2FM.mkv")).body.toString("utf8"), "﻿1\n00:00:01,000 --> 00:00:01,500\nForced\n");
  assert.equal((await get(port, "/dlna-subs/2.srt?path=Movies%2FM.mkv")).status, 404, "PGS is never sent as text");
  assert.equal((await get(port, "/dlna-subs/0.srt?path=Movies%2FOther.mkv")).status, 403, "outside the shared set");
  assert.equal((await get(port, "/r/Movies/M.en.srt")).status, 200, "the movie's sidecar is shared with it");
  assert.ok(upstream.requests.filter((r) => r.url.includes("M.mkv")).every((r) => r.range), "subtitles never read the whole movie");
});

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((bin) => spawnSync(bin, ["-version"], { windowsHide: true }).status === 0);

test("Web Sharing offers a cloud movie's indexed text tracks and serves them as WebVTT", { skip: !hasFfmpeg && "ffmpeg is not installed", timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-websubs-"));
  const srt = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const forced = srt("f.srt", "1\n00:00:01,000 --> 00:00:01,500\nForced\n");
  const full = srt("e.srt", "1\n00:00:02,000 --> 00:00:03,000\nFull <i>line</i>\n");
  const file = path.join(dir, "M.mkv");
  // FFmpeg writing a seekable file cues every subtitle block, like mkvmerge.
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-t", "4", "-i", "testsrc=size=160x90:rate=25", "-i", forced, "-i", full,
    "-map", "0", "-map", "1", "-map", "2", "-c:v", "mpeg4", "-g", "25", "-c:s", "srt", "-disposition:s:0", "forced", "-disposition:s:1", "default", file], { windowsHide: true });
  assert.equal(made.status, 0, String(made.stderr));
  const mkv = fs.readFileSync(file);
  fs.rmSync(dir, { recursive: true, force: true });
  const reads = [];
  const host = new hls.WebShareHls({
    openSource: async (id) => id !== "drv" ? null : {
      size: mkv.length, name: "M.mkv", local: false, version: "v1",
      createStream: (start, end) => { reads.push([start, end]); return Readable.from([mkv.subarray(start, end + 1)]); },
    },
    ffmpegPath: "ffmpeg", ffprobePath: "ffprobe",
    launch: (bin, args) => ({ command: bin, args, env: process.env, cleanup() {} }),
  });
  try {
    const info = await host.movieInfo("drv");
    assert.deepEqual(info.subtitleTracks.map((s) => [s.id, s.available]), [["s0", true], ["s1", true]]);
    assert.equal(info.subtitleTracks[1].pageSeconds, 30);
    const before = reads.length;
    const silent = await host.subtitle("drv", "s1", { subtitlePage: 2 });
    assert.equal(silent.body.toString(), "WEBVTT\n");
    assert.equal(reads.length, before, "no media reads for an empty page");
    assert.match((await host.subtitle("drv", "s1", { subtitlePage: 0 })).body.toString(), /Full/);
    // Pages after a requested one are warmed in the background, so they are cached when asked for.
    let warmed = -1;
    let quietSince = 0;
    await waitFor(() => {
      if (reads.length !== warmed) { warmed = reads.length; quietSince = Date.now(); }
      return Date.now() - quietSince > 100;
    }, "background warming to finish");
    assert.equal((await host.subtitle("drv", "s1", { subtitlePage: 1 })).body.toString(), "WEBVTT\n");
    assert.equal(reads.length, warmed, "lookahead page served from cache");
    const res = await host.subtitle("drv", "s1");
    const chunks = [];
    for await (const c of Readable.from(res.body)) chunks.push(Buffer.from(c));
    assert.equal(Buffer.concat(chunks).toString(), "WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nFull <i>line</i>\n");
    assert.equal(await host.subtitle("drv", "s2"), null, "no such track");
    assert.ok(reads.every(([s, e]) => e - s <= 8 * 1024 * 1024), "bounded reads only");
  } finally {
    host.close();
  }
});

// Real FFmpeg through the proxy. macOS runs the bundled FFmpeg in the media sandbox, as the app does.
// Windows needs its native sandbox launcher, which the platform suites build.
// LUMEX_TEST_FFMPEG can name another FFmpeg (or a wrapper) for the proxy's transcode.
const bundledTool = (name) => process.platform === "darwin" ? path.resolve(__dirname, "../resources-bin", name) : name;
const proxyFfmpeg = process.env.LUMEX_TEST_FFMPEG || bundledTool("ffmpeg");
const burnSkip = !hasFfmpeg ? "ffmpeg is not installed"
  : process.platform === "win32" ? "needs the native media sandbox (covered by the hand checks)"
  : process.platform === "darwin" && !fs.existsSync(proxyFfmpeg) ? "the bundled FFmpeg is not built"
  : !/pgssub/.test(spawnSync(proxyFfmpeg, ["-hide_banner", "-decoders"], { encoding: "utf8" }).stdout) ? "this FFmpeg has no PGS decoder"
  : process.platform === "linux" && !process.env.LUMEX_TEST_FFMPEG && !/dolbyvision/.test(spawnSync("ffmpeg", ["-hide_banner", "-h", "encoder=libx265"], { encoding: "utf8" }).stdout)
    ? "this FFmpeg's libx265 predates -dolbyvision (set LUMEX_TEST_FFMPEG)" : false;

test("TV Sharing transcodes just to burn in a default PGS track, and the setting turns it off", { skip: burnSkip, timeout: 180_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-burn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = path.join(dir, "s.sup");
  fs.writeFileSync(sup, buildSup(320, 180, [[0.5, 2.5], [4, 6]]));
  const file = path.join(dir, "P.mkv");
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-t", "6", "-i", "testsrc=size=320x180:rate=25", "-i", sup,
    "-map", "0", "-map", "1", "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-c:s", "copy", "-disposition:s:0", "default", file], { windowsHide: true });
  assert.equal(made.status, 0, String(made.stderr));
  const mkv = fs.readFileSync(file);
  const upstream = await mockRclone({ "Movies/P.mkv": mkv });
  t.after(() => { upstream.server.closeAllConnections?.(); upstream.server.close(); });
  let burnOn = true;
  const proxy = new proxyMod.DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamHost: "127.0.0.1", upstreamPort: upstream.port, disableSsdp: true,
    ffmpegBin: proxyFfmpeg, ffprobeBin: bundledTool("ffprobe"), shouldBurnImageSubtitles: () => burnOn,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
  });
  const port = await proxy.start();
  t.after(() => proxy.stop());
  await transcode.liveBurnInCodecs(proxyFfmpeg);

  const live = await get(port, "/r/Movies/P.mkv");
  assert.equal(live.status, 200);
  assert.equal(live.headers["content-type"], "video/mpeg", "a live transcode, not the original file");
  const ts = path.join(dir, "out.ts");
  fs.writeFileSync(ts, live.body);
  // Inside the subtitle box (x 80..240, y 135..153) at 1.5 s the picture is white; at 3.2 s it is not.
  const whiteAt = (sec) => {
    const r = spawnSync("ffmpeg", ["-v", "error", "-i", ts, "-vf", `select=gte(t\\,${sec}),crop=150:12:85:138`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 1 << 20 });
    return r.stdout.length ? r.stdout.filter((b) => b > 225).length / r.stdout.length : 0;
  };
  assert.ok(whiteAt(1.5) > 0.9, "subtitle drawn while shown");
  assert.ok(whiteAt(3.2) < 0.5, "and gone after it ends");

  burnOn = false;
  const original = await get(port, "/r/Movies/P.mkv");
  assert.equal(original.status, 200);
  assert.ok(original.body.equals(mkv), "with the setting off the original file is sent");
});

test("capped Tizen stream burns the chosen PGS track into actual frames", { skip: !hasFfmpeg || process.platform !== "darwin", timeout: 60000 }, async t => {
  const bin = process.env.LUMEX_TEST_FFMPEG || path.resolve(__dirname, "../resources-bin/ffmpeg");
  if (!(await transcode.liveBurnInCodecs(bin)).has("hdmv_pgs_subtitle")) return t.skip("rebuild Mac FFmpeg for PGS");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-tv-pgs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = path.join(dir, "test.sup");
  fs.writeFileSync(sup, buildSup(320, 180, [[0.5, 2.5], [4, 5]]));
  const file = path.join(dir, "movie.mkv");
  const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-t", "6", "-i", "color=black:size=320x180:rate=25",
    "-i", sup, "-map", "0", "-map", "1", "-c:v", "libx264", "-g", "25", "-c:s", "copy", file]);
  assert.equal(made.status, 0, String(made.stderr));
  const host = new hls.WebShareHls({
    openSource: async () => ({ size: fs.statSync(file).size, name: "movie.mkv", local: true,
      createStream: (start, end) => fs.createReadStream(file, { start, end }) }),
    ffmpegPath: bin, ffprobePath: path.join(path.dirname(bin), "ffprobe"),
    getQualityCap: () => ({ maxBitrateMbps: 0.001 }),
  });
  t.after(() => host.close());
  const info = await host.movieInfo("movie");
  assert.equal(info.subtitleTracks[0].burnIn, true, JSON.stringify(info));
  assert.equal(await host.live("movie", new URLSearchParams("subtitle=s9"), false, {}), null);
  const stream = await host.live("movie", new URLSearchParams("subtitle=s0"), false, {});
  const chunks = [];
  for await (const chunk of stream.body) chunks.push(chunk);
  const ts = Buffer.concat(chunks);
  const brightness = sec => {
    const frame = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ss", String(sec), "-vf", "crop=150:12:85:138",
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"], { input: ts });
    assert.equal(frame.stdout.length, 1800, String(frame.stderr));
    return frame.stdout.reduce((sum, n) => sum + n, 0) / frame.stdout.length;
  };
  assert.ok(brightness(1.5) > 200);
  assert.ok(brightness(3.2) < 30);
});
