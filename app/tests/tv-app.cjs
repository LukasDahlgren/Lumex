// Samsung TV app (tv/tizen) and the Web Sharing paths it uses: bearer auth, CORS, standalone stream
// tokens, original-file streaming, shared track memory, plus a syntax check for old TV browsers.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { Readable } = require("node:stream");
const { test, after } = require("node:test");
const ts = require("typescript");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const { WebSharePairing } = require(path.join(distMain, "web-share-pairing.js"));
const ws = require(path.join(distMain, "web-share.js"));
const memory = require(path.join(distMain, "web-share-track-memory.js"));

const TV_DIR = path.resolve(__dirname, "../../tv/tizen");
const MEDIA = Buffer.alloc(1000, 7);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-tv-test-"));
const pagesDir = path.join(tmpRoot, "pages");
fs.mkdirSync(path.join(pagesDir, "assets"), { recursive: true });
for (const f of ["app.html", "player.html", "remote.html"]) fs.writeFileSync(path.join(pagesDir, f), "<!doctype html>");

after(async () => {
  await ws.stopWebShare({ silent: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function memoryStore() {
  const store = { data: null };
  store.load = () => (store.data ? JSON.parse(JSON.stringify(store.data)) : null);
  store.save = (d) => { store.data = JSON.parse(JSON.stringify(d)); };
  return store;
}

const savedTracks = [];
const movieInfo = {
  movieId: "movie1",
  delivery: "hls",
  audioTracks: [
    { id: "a0", label: "English · 7.1 · TrueHD Atmos", language: "eng", codec: "TrueHD Atmos", delivered: "aac", default: true },
    { id: "a1", label: "English · 5.1 · AC-3", language: "eng", codec: "AC-3", delivered: "copy" },
    { id: "a2", label: "Swedish · 5.1 · E-AC-3", language: "swe", codec: "E-AC-3", delivered: "copy" },
  ],
  subtitleTracks: [
    { id: "s0", label: "English", language: "eng", available: true },
    { id: "s1", label: "Swedish", language: "swe", available: true },
    { id: "sc0", label: "Sidecar", language: "eng", available: true },
  ],
  playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC Main 10" },
};

async function startServer(extra = {}) {
  const pairing = extra.pairing || new WebSharePairing({ hostId: "hostTVTVTVTVTVTVTVTVTVTV", store: memoryStore(), ipMaxAttempts: 1000 });
  const state = await ws.startWebShare({
    pagesDir,
    bindAddress: "127.0.0.1",
    port: 0,
    pairing,
    heartbeatMs: 1000,
    watchNetworkMs: false,
    async library() {
      return { movies: [{ id: "movie1", title: "Fixture", playable: true, delivery: "hls" }], continueWatching: [] };
    },
    async openMedia(id) {
      if (id !== "movie1") return null;
      return { size: MEDIA.length, contentType: "video/mp4", createStream: (s, e) => Readable.from([MEDIA.subarray(s, e + 1)]) };
    },
    async openOriginal(id) {
      if (id !== "movie1") return null;
      return { size: MEDIA.length, contentType: "video/x-matroska", createStream: (s, e) => Readable.from([MEDIA.subarray(s, e + 1)]) };
    },
    streaming: {
      async movieInfo() { return JSON.parse(JSON.stringify(movieInfo)); },
      async hls() { return null; },
      async subtitle() { return { contentType: "text/vtt; charset=utf-8", body: Buffer.from("WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n") }; },
    },
    readTrackMemory() { return { audio: { id: 3, lang: "swe", codec: "eac3", ordinal: 0 }, subtitle: { off: true } }; },
    saveTrackMemory(id, patch) { savedTracks.push({ id, patch }); return id === "movie1"; },
    ...extra,
  });
  assert.equal(state.running, true, state.error);
  return { port: state.port, pairing };
}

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

const TV_HEADERS = { Origin: "null", "Sec-Fetch-Site": "cross-site" };

async function pairTv(port) {
  const code = ws.getWebShareState().pairingCode;
  const res = await request(port, {
    method: "POST", reqPath: "/api/pair",
    headers: { ...TV_HEADERS, Authorization: "Bearer new" },
    body: { code, role: "player", deviceName: "Samsung TV" },
  });
  ws.newWebSharePairingCode();
  return res;
}

test("TV app pairs with a bearer credential: no cookie, CORS for its own origin", async () => {
  const { port } = await startServer();
  const res = await pairTv(port);
  assert.equal(res.status, 200, res.body.toString());
  assert.equal(res.headers["set-cookie"], undefined);
  assert.match(res.json.credential, /^[A-Za-z0-9._-]+$/);
  assert.equal(res.json.session.role, "player");
  assert.equal(res.headers["access-control-allow-origin"], "null");
  assert.equal(res.headers["access-control-allow-credentials"], undefined);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${res.json.credential}` };

  const lib = await request(port, { reqPath: "/api/library", headers: bearer });
  assert.equal(lib.status, 200);
  assert.equal(lib.headers["access-control-allow-origin"], "null");
  assert.equal(lib.headers["access-control-expose-headers"], "x-lumex-credential, X-Lumex-Start-Sec");

  // Preflight for API paths only.
  const pre = await request(port, { method: "OPTIONS", reqPath: "/api/library", headers: { Origin: "null", "Access-Control-Request-Headers": "authorization" } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers["access-control-allow-headers"], /authorization/);
  const prePage = await request(port, { method: "OPTIONS", reqPath: "/", headers: { Origin: "null" } });
  assert.equal(prePage.status, 405);

  // Bearer POSTs need no CSRF token (the credential is never ambient).
  const st = await request(port, {
    method: "POST", reqPath: "/api/state", headers: bearer,
    body: { sessionSeq: 1, movieId: "movie1", status: "paused", positionSec: 42, volume: 1, muted: false },
  });
  assert.equal(st.status, 200, st.body.toString());

  // A wrong bearer is just unpaired.
  const bad = await request(port, { reqPath: "/api/library", headers: { ...TV_HEADERS, Authorization: "Bearer lx1.nope.nope" } });
  assert.equal(bad.status, 401);
  await ws.stopWebShare({ silent: true });
});

test("browsers keep the cookie-only CSRF defences", async () => {
  const { port } = await startServer();
  const code = ws.getWebShareState().pairingCode;
  const evil = await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" },
    body: { code, role: "player", deviceName: "x" },
  });
  assert.equal(evil.status, 403);
  // A same-origin browser pair still gets an HttpOnly cookie and no credential in the body.
  const ok = await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
    body: { code, role: "player", deviceName: "Browser" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.credential, undefined);
  const cookie = ok.headers["set-cookie"][0].split(";")[0];
  assert.equal(ok.headers["access-control-allow-origin"], undefined);
  const noCsrf = await request(port, {
    method: "POST", reqPath: "/api/state", headers: { Cookie: cookie },
    body: { sessionSeq: 1, status: "idle", positionSec: 0, volume: 1, muted: false },
  });
  assert.equal(noCsrf.status, 403);
  // A token a cookie browser got is not standalone.
  ws.newWebSharePairingCode();
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: { Cookie: cookie } });
  const bare = await request(port, { reqPath: `/s/${tok.json.token}/media/movie1` });
  assert.equal(bare.status, 401);
  await ws.stopWebShare({ silent: true });
});

test("capped TV output stays under 65 Mbps across rolling seconds, including after a stall", async () => {
  const { paceTvStream } = require(path.join(distMain, "tv-stream-rate.js"));
  let now = 0;
  const abort = new AbortController();
  const data = Buffer.alloc(20_000_000, 0x47);
  const recent = [];
  let total = 0, peak = 0;
  for await (const part of paceTvStream(Readable.from([data]), 65, abort.signal, () => now,
    async ms => { now += ms + 0.5; })) {
    assert.ok(part.equals(data.subarray(total, total + part.length)));
    total += part.length;
    recent.push({ at: now, bytes: part.length });
    while (recent[0].at <= now - 1000) recent.shift();
    peak = Math.max(peak, recent.reduce((sum, p) => sum + p.bytes, 0));
    if (total === part.length) now += 3000;
  }
  assert.equal(total, data.length);
  assert.ok(peak * 8 <= 65e6 && peak * 8 > 62e6, String(peak));
  abort.abort();
  await assert.rejects(paceTvStream(Readable.from([data]), 65, abort.signal).next(), { name: "AbortError" });
});

test("capped TV output stays under 65 Mbps and avoids undershoot under 15.625 ms Windows timer ticks", async () => {
  const { paceTvStream } = require(path.join(distMain, "tv-stream-rate.js"));
  let now = 0;
  const abort = new AbortController();
  const data = Buffer.alloc(20_000_000, 0x47);
  const recent = [];
  let total = 0, peak = 0;
  for await (const part of paceTvStream(Readable.from([data]), 65, abort.signal, () => now,
    async ms => { now = Math.ceil((now + ms) / 15.625) * 15.625; }, 16)) {
    total += part.length;
    recent.push({ at: now, bytes: part.length });
    while (recent[0].at <= now - 1000) recent.shift();
    peak = Math.max(peak, recent.reduce((sum, p) => sum + p.bytes, 0));
    if (total === part.length) now += 3000;
  }
  assert.equal(total, data.length);
  assert.ok(peak * 8 <= 65e6 && peak * 8 > 62e6, String(peak));
});

test("TV live HTTP paces a prebuffered stream and counts every delivered byte", async () => {
  const data = Buffer.alloc(250000, 0x47);
  const { port } = await startServer({ streaming: {
    async live() { return { contentType: "video/mpeg", liveMaxMbps: 8, body: Readable.from([data]) }; },
  } });
  const paired = await pairTv(port);
  const headers = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers });
  const start = performance.now();
  const live = await request(port, { reqPath: `/s/${tok.json.token}/live/movie1.ts` });
  assert.ok(performance.now() - start >= 230);
  assert.ok(live.body.equals(data));
  const { sharingActivity } = require(path.join(distMain, "sharing-activity.js"));
  assert.equal(sharingActivity.snapshot().find(c => c.source === "web").bytesSent, data.length);
});

test("the TV's quality choice reaches movie info, the original file and the live prewarm", async () => {
  const seen = [];
  const { port } = await startServer({
    readTrackMemory: () => null,
    async openOriginal(id, quality) { seen.push(["file", quality]); return { size: MEDIA.length, contentType: "video/x-matroska", createStream: (a, b) => Readable.from([MEDIA.subarray(a, b + 1)]) }; },
    prefetch(id, reason, live) { seen.push(["prefetch", live]); },
    streaming: { async movieInfo(id, call) { seen.push(["info", call.quality]); return movieInfo; } },
  });
  const paired = await pairTv(port);
  const headers = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const info = (query) => request(port, { reqPath: "/api/movie/movie1" + query, headers });
  assert.equal((await info("")).json.quality, "auto");
  assert.equal((await info("?quality=40mbps")).json.quality, "40mbps");
  assert.equal((await info("?quality=4k")).status, 400);
  const { token } = (await request(port, { reqPath: "/api/stream/movie1", headers })).json;
  assert.equal((await request(port, { reqPath: `/s/${token}/file/movie1?quality=original` })).status, 200);
  const prefetch = (live) => request(port, { reqPath: "/api/prefetch", method: "POST", headers, body: { movieId: "movie1", live } });
  assert.equal((await prefetch({ start: 5, quality: "720p" })).status, 200);
  assert.equal((await prefetch({ start: 5, quality: 720 })).status, 400);
  assert.deepEqual(seen, [["info", "auto"], ["info", "40mbps"], ["file", "original"], ["prefetch", { start: 5, quality: "720p" }]]);
  await ws.stopWebShare({ silent: true });
});

test("TV live TS accepts HEAD and chunked GET only for the paired movie", async (t) => {
  const { sharingActivity } = require(path.join(distMain, "sharing-activity.js"));
  const activity = () => sharingActivity.snapshot().find(c => c.source === "web");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let duringPlayback;
  async function* packets() {
    yield Buffer.alloc(188, 0x47);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(25_000); // A single GET outlives the HLS segment idle timeout.
    yield Buffer.alloc(188, 0x47);
    await new Promise(resolve => setImmediate(resolve));
    duringPlayback = activity();
  }
  const calls = [];
  const { port } = await startServer({ streaming: {
    async live(id, query, head, call) {
      calls.push([id, query.get("audio"), head, !!call.client]);
      return { contentType: "video/mpeg", body: head ? Buffer.alloc(0) : Readable.from(packets()) };
    },
  } });
  const paired = await pairTv(port);
  const headers = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers });
  const reqPath = `/s/${tok.json.token}/live/movie1.ts?audio=a1`;
  assert.equal((await request(port, { reqPath, method: "HEAD" })).status, 200);
  const live = await request(port, { reqPath, headers: { Range: "bytes=0-" } });
  assert.equal(live.status, 200);
  assert.equal(live.headers["content-type"], "video/mpeg");
  assert.equal(live.headers["accept-ranges"], "none");
  assert.equal(live.body.length, 376);
  assert.equal(duringPlayback.bytesSent, 376);
  const rate = await request(port, { reqPath: "/api/stream-rate", headers });
  assert.deepEqual(rate.json, { bitsPerSecond: duringPlayback.bitsPerSecond });
  assert.equal(rate.headers["cache-control"], "no-store");
  assert.equal((await request(port, { reqPath: "/api/stream-rate" })).status, 401);
  assert.equal(duringPlayback.activeStreams, 1);
  assert.ok(duringPlayback.bitsPerSecond > 0);
  assert.equal(activity().activeStreams, 0);
  assert.equal((await request(port, { reqPath: reqPath.replace("movie1", "movie2") })).status, 403);
  assert.deepEqual(calls, [["movie1", "a1", true, true], ["movie1", "a1", false, true]]);
  const other = await pairTv(port);
  const otherRate = await request(port, { reqPath: "/api/stream-rate",
    headers: { ...TV_HEADERS, Authorization: `Bearer ${other.json.credential}` } });
  assert.deepEqual(otherRate.json, { bitsPerSecond: 0 });
});

test("AVPlay keeps its AAC preference on credential-free playlist requests", async () => {
  const { port } = await startServer({ streaming: {
    async movieInfo(id, call) {
      assert.equal(call.preferAac, true);
      return movieInfo;
    },
    async hls(id, path, query, call) {
      assert.equal(call.preferAac, true);
      return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from("#EXTM3U") };
    },
  } });
  const paired = await pairTv(port);
  const headers = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  assert.equal((await request(port, { reqPath: "/api/movie/movie1", headers })).status, 200);
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers });
  const master = await request(port, { reqPath: `/s/${tok.json.token}/hls/movie1/master.m3u8` });
  assert.equal(master.status, 200);
});

test("TV stream tokens work without a credential (AVPlay), for that movie only, until revoked", async () => {
  const { port, pairing } = await startServer();
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: bearer });
  assert.equal(tok.status, 200);
  const token = tok.json.token;

  const media = await request(port, { reqPath: `/s/${token}/media/movie1`, headers: { Range: "bytes=0-9" } });
  assert.equal(media.status, 206);
  assert.equal(media.body.length, 10);

  const file = await request(port, { reqPath: `/s/${token}/file/movie1`, headers: { Range: "bytes=10-19" } });
  assert.equal(file.status, 206);
  assert.equal(file.headers["content-type"], "video/x-matroska");

  const subs = await request(port, { reqPath: `/s/${token}/subs/movie1/s0.vtt`, headers: { Origin: "null" } });
  assert.equal(subs.status, 200);
  assert.equal(subs.headers["access-control-allow-origin"], "null");

  const other = await request(port, { reqPath: `/s/${token}/file/movie2` });
  assert.equal(other.status, 403);
  const forged = await request(port, { reqPath: `/s/${"A".repeat(32)}/file/movie1` });
  assert.equal(forged.status, 401);

  pairing.revoke(paired.json.session.deviceId);
  const revoked = await request(port, { reqPath: `/s/${token}/file/movie1` });
  assert.equal(revoked.status, 401);
  await ws.stopWebShare({ silent: true });
});

test("/file/ serves every container the host offers, including WMV", async () => {
  const { port } = await startServer({
    async openOriginal() { return { size: MEDIA.length, contentType: "video/x-ms-wmv", createStream: (s, e) => Readable.from([MEDIA.subarray(s, e + 1)]) }; },
  });
  const paired = await pairTv(port);
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` } });
  const file = await request(port, { reqPath: `/s/${tok.json.token}/file/movie1` });
  assert.equal(file.status, 200);
  assert.equal(file.headers["content-type"], "video/x-ms-wmv");
  await ws.stopWebShare({ silent: true });
});

test("TV app refreshes once per wake", () => {
  const source = fs.readFileSync(path.join(TV_DIR, "js/app.js"), "utf8");
  assert.equal(source.match(/addEventListener\("visibilitychange"/g).length, 1);
});

test("/file/ is absent unless the host provides originals", async () => {
  const { port } = await startServer({ openOriginal: undefined });
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: bearer });
  const file = await request(port, { reqPath: `/s/${tok.json.token}/file/movie1` });
  assert.equal(file.status, 404);
  await ws.stopWebShare({ silent: true });
});

const POSTER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const imageOpts = {
  async openPoster(id) { return id === "movie1" ? { contentType: "image/jpeg", data: POSTER } : null; },
  async openArt(id, kind) { return id === "movie1" && kind === "backdrop" ? { contentType: "image/png", data: POSTER } : null; },
};

test("image tokens: <img>-loadable poster and art URLs, cached, dying with the device", async () => {
  const { port, pairing } = await startServer(imageOpts);
  const unpaired = await request(port, { reqPath: "/api/session", headers: { ...TV_HEADERS, Authorization: "Bearer new" } });
  assert.equal(unpaired.status, 200);
  assert.equal(unpaired.json.paired, false);
  assert.equal(unpaired.json.imageToken, undefined, "no image token without pairing");

  const paired = await pairTv(port);
  assert.match(paired.json.session.imageToken, /^[A-Za-z0-9_-]{32}$/, "pairing returns the image token");
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const session = await request(port, { reqPath: "/api/session", headers: bearer });
  const token = session.json.imageToken;
  assert.equal(token, paired.json.session.imageToken, "stable per device, so cached URLs stay valid");
  const again = await request(port, { reqPath: "/api/session", headers: bearer });
  assert.equal(again.json.imageToken, token);

  // An <img> sends neither a credential nor an Origin.
  const poster = await request(port, { reqPath: `/i/${token}/poster/movie1` });
  assert.equal(poster.status, 200);
  assert.deepEqual(poster.body, POSTER);
  assert.equal(poster.headers["content-type"], "image/jpeg");
  assert.equal(poster.headers["cache-control"], "private, max-age=86400");
  assert.equal(poster.headers["cross-origin-resource-policy"], "cross-origin");
  const art = await request(port, { reqPath: `/i/${token}/art/movie1/backdrop`, headers: { Origin: "null" } });
  assert.equal(art.status, 200);
  assert.equal(art.headers["content-type"], "image/png");
  assert.equal(art.headers["cache-control"], "private, max-age=86400");
  assert.equal(art.headers["access-control-allow-origin"], "null", "CORS like the rest of the TV API");
  const pre = await request(port, { method: "OPTIONS", reqPath: `/i/${token}/poster/movie1`, headers: { Origin: "null" } });
  assert.equal(pre.status, 204);

  // Still only images the host has, and the old routes keep their shorter cache.
  assert.equal((await request(port, { reqPath: `/i/${token}/poster/movie2` })).status, 404);
  assert.equal((await request(port, { reqPath: `/i/${token}/art/movie1/logo` })).status, 404);
  assert.equal((await request(port, { reqPath: `/i/${token}/art/movie1/../../api/library` })).status, 404);
  assert.equal((await request(port, { reqPath: `/i/${token}/library` })).status, 404);
  const old = await request(port, { reqPath: "/api/poster/movie1", headers: bearer });
  assert.equal(old.status, 200);
  assert.equal(old.headers["cache-control"], "private, max-age=3600");

  // Wrong tokens.
  assert.equal((await request(port, { reqPath: `/i/${"A".repeat(32)}/poster/movie1` })).status, 401);
  assert.equal((await request(port, { reqPath: "/i/short/poster/movie1" })).status, 404);
  assert.equal((await request(port, { reqPath: `/i/${paired.json.credential}/poster/movie1` })).status, 404);

  // Unpairing (the device's own POST) and revoking both kill the token.
  const unpair = await request(port, { method: "POST", reqPath: "/api/unpair", headers: bearer, body: {} });
  assert.equal(unpair.status, 200);
  assert.equal((await request(port, { reqPath: `/i/${token}/poster/movie1` })).status, 401);

  const second = await pairTv(port);
  const token2 = second.json.session.imageToken;
  assert.notEqual(token2, token);
  assert.equal((await request(port, { reqPath: `/i/${token2}/art/movie1/backdrop` })).status, 200);
  pairing.revoke(second.json.session.deviceId);
  assert.equal((await request(port, { reqPath: `/i/${token2}/art/movie1/backdrop` })).status, 401);
  await ws.stopWebShare({ silent: true });
});

test("image tokens do not survive a sharing restart", async () => {
  const first = await startServer(imageOpts);
  const paired = await pairTv(first.port);
  const token = paired.json.session.imageToken;
  assert.equal((await request(first.port, { reqPath: `/i/${token}/poster/movie1` })).status, 200);
  await ws.stopWebShare({ silent: true });
  // Same pairing store: the TV stays paired, but image tokens lived only in the stopped server.
  const { port } = await startServer({ ...imageOpts, pairing: first.pairing });
  assert.equal((await request(port, { reqPath: `/i/${token}/poster/movie1` })).status, 401);
  const session = await request(port, { reqPath: "/api/session", headers: { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` } });
  assert.equal(session.json.paired, true);
  assert.match(session.json.imageToken, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(session.json.imageToken, token);
  assert.equal((await request(port, { reqPath: `/i/${session.json.imageToken}/poster/movie1` })).status, 200);
  await ws.stopWebShare({ silent: true });
});

test("track memory: movie info carries the remembered tracks and /api/tracks saves a choice", async () => {
  savedTracks.length = 0;
  const { port } = await startServer();
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const info = await request(port, { reqPath: "/api/movie/movie1", headers: bearer });
  assert.equal(info.status, 200);
  assert.deepEqual(info.json.remembered, { audioTrackId: "a2", subtitleTrackId: null });

  const save = await request(port, { method: "POST", reqPath: "/api/tracks", headers: bearer, body: { movieId: "movie1", audioTrackId: "a1", subtitleTrackId: "s1" } });
  assert.equal(save.status, 200, save.body.toString());
  assert.deepEqual(savedTracks[0].patch.audio, { id: 2, ordinal: 1, lang: "eng", codec: "ac3" });
  assert.deepEqual(savedTracks[0].patch.subtitle, { id: 2, ordinal: 0, lang: "swe", forced: false });

  const bad = await request(port, { method: "POST", reqPath: "/api/tracks", headers: bearer, body: { movieId: "movie1", audioTrackId: "../x" } });
  assert.equal(bad.status, 400);
  await ws.stopWebShare({ silent: true });
});

test("track memory maps desktop (mpv) choices to web track ids and back", () => {
  const tracks = movieInfo.audioTracks;
  // The desktop chose mpv aid 2 (the AC-3 track).
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 2, lang: "eng", codec: "ac3", ordinal: 1, title: "Surround" }), "a1");
  // The file changed order: matched by language and codec instead.
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 9, lang: "eng", codec: "ac3", ordinal: 1 }), "a1");
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 1, lang: "fin" }), undefined);
  assert.equal(memory.resolveWebTrack(movieInfo.subtitleTracks, "sub", { off: true }), null);
  assert.equal(memory.resolveWebTrack(movieInfo.subtitleTracks, "sub", { external: "Movie.en.srt" }), undefined);
  assert.equal(memory.describeWebTrack(movieInfo.subtitleTracks, "sub", "sc0"), undefined);
  // The desktop saves mpv's tags ("en-US", "sv"); the web tracks carry FFmpeg's ("eng", "swe").
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 2, lang: "en-US", codec: "ac3", ordinal: 1 }), "a1");
  assert.equal(memory.codecNameFromLabel("E-AC-3 Atmos"), "eac3");
  assert.equal(memory.codecNameFromLabel("DTS-HD MA"), "dts");
  for (const t of tracks) {
    const choice = memory.describeWebTrack(tracks, "audio", t.id);
    assert.equal(memory.resolveWebTrack(tracks, "audio", choice), t.id);
  }
});

test("track names from the desktop player replace the matching web labels", () => {
  const name = (type, track, text) => ({ key: "0".repeat(32), type, track, name: text, updatedAt: "2026-12-25T12:00:00Z" });
  const audio = memory.applyTrackNames(movieInfo.audioTracks, "audio", [
    name("audio", { id: 2, lang: "en-US", codec: "ac3", ordinal: 1 }, "Commentary"),
    name("audio", { id: 1, lang: "fin", ordinal: 0 }, "Not in this file"),
    name("sub", { id: 3, lang: "eng", ordinal: 0 }, "A subtitle"),
  ]);
  assert.deepEqual(audio.filter((t) => t.renamed).map((t) => [t.id, t.label]), [["a1", "Commentary"]]);
  assert.equal(movieInfo.audioTracks.some((t) => t.renamed), false, "the shared movie info must stay as it was");
  const subs = memory.applyTrackNames(movieInfo.subtitleTracks, "sub", [
    name("sub", { id: 2, lang: "sv", ordinal: 0 }, "Svenska"),
    name("sub", { id: 1, external: "Movie.en.srt" }, "Sidecar"),
    name("sub", { id: 1, lang: "eng", ordinal: 0 }, ""),
  ]);
  assert.deepEqual(subs.filter((t) => t.renamed).map((t) => [t.id, t.label]), [["s1", "Svenska"]]);
  // Playing from a remote host: its names arrive by the ids mpv uses. Its own labels are not names.
  assert.deepEqual(memory.hostTrackNames({ audioTracks: audio, subtitleTracks: subs }),
    [{ type: "audio", id: 2, name: "Commentary" }, { type: "sub", id: 2, name: "Svenska" }]);
  assert.deepEqual(memory.hostTrackNames(null), []);
});

// ---------- TV app sources ----------

const tvScripts = fs.readdirSync(path.join(TV_DIR, "js")).filter((f) => f.endsWith(".js"));

test("TV app scripts parse and avoid syntax and APIs newer than Chromium 47 (Tizen 3, 2017 TVs)", () => {
  const banned = [
    [ts.SyntaxKind.QuestionDotToken, "optional chaining"],
    [ts.SyntaxKind.QuestionQuestionToken, "??"],
    [ts.SyntaxKind.QuestionQuestionEqualsToken, "??="],
    [ts.SyntaxKind.BarBarEqualsToken, "||="],
    [ts.SyntaxKind.AmpersandAmpersandEqualsToken, "&&="],
    [ts.SyntaxKind.SpreadAssignment, "object spread"],
    [ts.SyntaxKind.ImportDeclaration, "import"],
    [ts.SyntaxKind.ExportDeclaration, "export"],
    [ts.SyntaxKind.PropertyDeclaration, "class fields"],
    [ts.SyntaxKind.PrivateIdentifier, "#private"],
    [ts.SyntaxKind.BigIntLiteral, "BigInt"],
    [ts.SyntaxKind.ForOfStatement, "for await"],
    [ts.SyntaxKind.AsyncKeyword, "async"],
    [ts.SyntaxKind.AwaitExpression, "await"],
    [ts.SyntaxKind.ClassDeclaration, "class (needs strict mode before Chromium 49)"],
    [ts.SyntaxKind.ObjectBindingPattern, "destructuring"],
    [ts.SyntaxKind.ArrayBindingPattern, "destructuring"],
    [ts.SyntaxKind.ArrowFunction, "arrow function (kept out for ES5-style TV code)"],
    [ts.SyntaxKind.TemplateExpression, "template literal"],
    [ts.SyntaxKind.NoSubstitutionTemplateLiteral, "template literal"],
  ];
  for (const file of tvScripts) {
    const text = fs.readFileSync(path.join(TV_DIR, "js", file), "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    assert.equal(sf.parseDiagnostics.length, 0, `${file}: ${sf.parseDiagnostics.map((d) => d.messageText).join("; ")}`);
    const visit = (node) => {
      for (const [kind, name] of banned) {
        if (node.kind === kind && !(kind === ts.SyntaxKind.ForOfStatement && !node.awaitModifier)) {
          assert.fail(`${file}: ${name} at ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
      }
      if (node.kind === ts.SyntaxKind.CatchClause && !node.variableDeclaration) {
        assert.fail(`${file}: catch without a binding at ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      if (ts.isVariableDeclarationList(node) && node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) {
        assert.fail(`${file}: let/const (needs strict mode before Chromium 49) at ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      if (ts.isParameter(node) && node.initializer) assert.fail(`${file}: default parameter (Chromium 49)`);
      if (node.kind === ts.SyntaxKind.NumericLiteral && node.getText(sf).includes("_")) assert.fail(`${file}: numeric separator`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const api of [/\.padStart\(/, /\.padEnd\(/, /\.finally\(/, /\.flat\(/, /\.flatMap\(/, /AbortController/, /Object\.fromEntries/, /\.replaceAll\(/, /\.at\(/, /structuredClone/, /Object\.(values|entries)\(/, /URLSearchParams/, /\.(append|prepend|before|after|replaceWith)\(/, /new ResizeObserver/]) {
      assert.doesNotMatch(code, api, `${file} uses ${api}`);
    }
  }
});

test("TV app CSS avoids properties newer than Chromium 47 (CSS variables are flattened when packaged)", async () => {
  const css = fs.readFileSync(path.join(TV_DIR, "css", "tv.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const re of [/(^|[\s;{])gap\s*:/m, /(^|[\s;{])inset\s*:/m, /aspect-ratio/, /clamp\(/, /display\s*:\s*grid/, /:focus-visible/, /\bdvh\b/, /#[0-9a-f]{8}\b/i, /:is\(|:where\(/, /display\s*:\s*contents/, /position\s*:\s*sticky/]) {
    assert.doesNotMatch(css, re, `tv.css uses ${re}`);
  }
  // Unprefixed filter arrived in Chromium 53.
  const filters = css.match(/(^|[\s;{])filter\s*:/gm) || [];
  const prefixed = css.match(/-webkit-filter\s*:/g) || [];
  assert.equal(prefixed.length, filters.length, "every filter: needs a -webkit-filter: next to it");

  const { pathToFileURL } = require("node:url");
  const { flattenCssVars } = await import(pathToFileURL(path.resolve(__dirname, "../scripts/tizen-css.mjs")).href);
  const flat = flattenCssVars(css);
  assert.doesNotMatch(flat, /var\(/, "packaged tv.css still uses var()");
  assert.doesNotMatch(flat, /--[\w-]+\s*:/, "packaged tv.css still defines custom properties");
  assert.match(flat, /border-color: #ededed;/, "var(--accent) became its value");
  assert.equal(flattenCssVars(":root{--a:1px;--b:var(--a)}\nx{margin:var(--b) var(--c, 2px)}"), "x{margin:1px 2px}");
});

test("TV app config.xml and index.html reference what the package needs", () => {
  const config = fs.readFileSync(path.join(TV_DIR, "config.xml"), "utf8");
  const pkg = /package="([^"]+)"/.exec(config)[1];
  assert.match(pkg, /^[A-Za-z0-9]{10}$/, "Tizen package ids are exactly 10 letters or digits");
  assert.match(config, new RegExp(`id="${pkg}\\.[A-Za-z0-9]+"`));
  assert.match(config, /privilege\/tv\.inputdevice/);
  assert.match(config, /privilege\/avplay/);
  assert.match(config, /developer\.samsung\.com\/privilege\/network\.public/, "reads the TV's own address");
  const html = fs.readFileSync(path.join(TV_DIR, "index.html"), "utf8");
  for (const file of tvScripts) assert.match(html, new RegExp(`src="js/${file}"`), `${file} is loaded`);
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const file of tvScripts) {
    const text = fs.readFileSync(path.join(TV_DIR, "js", file), "utf8");
    for (const m of text.matchAll(/\$\("([A-Za-z]+)"\)/g)) assert.ok(ids.has(m[1]), `${file}: #${m[1]} exists in index.html`);
  }
});

test("TV player: WebVTT parsing and time formatting", () => {
  const ctx = {
    window: { localStorage: { getItem: () => null, setItem() {} } },
    document: { addEventListener() {}, body: {} },
    WeakMap,
    console,
  };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  for (const f of ["api.js", "nav.js", "engine.js", "player.js"]) {
    vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", f), "utf8").replace(/\bwindow\.Lumex\b/g, "window.Lumex"), ctx, { filename: f });
  }
  const L = ctx.window.Lumex;
  const cues = L.player.parseVtt("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\n<i>Hello</i> &amp; bye\n\n00:03.000 --> 00:04.000 line:90%\nTwo\nlines\n");
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "Hello & bye");
  assert.equal(cues[0].start, 1);
  assert.equal(cues[0].end, 2.5);
  assert.equal(cues[1].text, "Two\nlines");
  assert.equal(L.player.fmt(3725), "1:02:05");
  assert.equal(L.player.fmt(65), "1:05");
  assert.equal(L.api.normalizeServer("192.168.1.20"), "http://192.168.1.20:47100");
  assert.equal(L.api.normalizeServer("http://Lumex.local:8080/x"), "http://lumex.local:8080");
  assert.equal(L.api.normalizeServer("bad host"), null);
  // Home network only: the Browser access domain and public addresses are refused, whatever the scheme or port.
  for (const outside of ["Lumex.Example.com", "https://lumex.example.com/", "http://lumex.example.com:47100", "8.8.8.8", "172.32.0.1", "100.108.87.46"]) {
    assert.equal(L.api.normalizeServer(outside), null, outside);
    assert.equal(L.api.isOutsideAddress(outside), true, outside);
  }
  for (const local of ["10.0.0.4", "172.20.1.2", "192.168.1.20:47100", "lumex.local", "mediapc"]) {
    assert.ok(L.api.normalizeServer(local), local);
    assert.equal(L.api.isOutsideAddress(local), false, local);
  }
  assert.equal(L.api.isOutsideAddress("bad host"), false);
  assert.equal(L.api.normalizeServer("lumex.local"), "http://lumex.local:47100");
});

// A tiny DOM for nav.js: [attr] selectors, fixed rects, and a count of layout reads.
function fakeNavDom() {
  const stats = { rects: 0 };
  class El {
    constructor(attrs, rect) {
      this.attrs = { ...attrs };
      this.rect = rect; // { left, top, width, height } or null for display:none
      this.children = [];
      this.parentNode = null;
      this.disabled = false;
      this.scrollLeft = 0;
      this.scrollTop = 0;
      this.tagName = "BUTTON";
    }
    add(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } return this; }
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); }
    getAttribute(n) { return this.hasAttribute(n) ? String(this.attrs[n]) : null; }
    matches(sel) { return this.hasAttribute(/^\[([\w-]+)\]$/.exec(sel)[1]); }
    closest(sel) { for (let e = this; e; e = e.parentNode) if (e.matches(sel)) return e; return null; }
    contains(o) { for (let e = o; e; e = e.parentNode) if (e === this) return true; return false; }
    querySelectorAll(sel) { const out = []; const walk = (e) => e.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); }); walk(this); return out; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    shown() { for (let e = this; e; e = e.parentNode) if (!e.rect) return false; return true; }
    get offsetParent() { return this.shown() ? this.parentNode || {} : null; }
    get className() { return this.attrs.class || ""; }
    get nextElementSibling() { const s = this.parentNode && this.parentNode.children; return s ? s[s.indexOf(this) + 1] || null : null; }
    get previousElementSibling() { const s = this.parentNode && this.parentNode.children; return s ? s[s.indexOf(this) - 1] || null : null; }
    get offsetTop() { return this.rect && this.parentNode && this.parentNode.rect ? this.rect.top - this.parentNode.rect.top : 0; }
    get offsetLeft() { return this.rect && this.parentNode && this.parentNode.rect ? this.rect.left - this.parentNode.rect.left : 0; }
    get offsetWidth() { return this.rect ? this.rect.width : 0; }
    get offsetHeight() { return this.rect ? this.rect.height : 0; }
    getBoundingClientRect() {
      stats.rects += 1;
      const r = this.shown() ? this.rect : { left: 0, top: 0, width: 0, height: 0 };
      return { ...r, right: r.left + r.width, bottom: r.top + r.height };
    }
    focus() { doc.activeElement = this; if (onFocus) onFocus(this); }
  }
  let onFocus = null;
  const body = new El({}, { left: 0, top: 0, width: 1920, height: 1080 });
  const doc = { body, activeElement: body, addEventListener() {} };
  const frames = [];
  const ctx = { document: doc, WeakMap, console };
  ctx.window = { requestAnimationFrame(fn) { frames.push(fn); }, matchMedia: null };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  vm.runInContext("var window = this.window;" + fs.readFileSync(path.join(TV_DIR, "js", "nav.js"), "utf8"), ctx, { filename: "nav.js" });
  ctx.window.Lumex.reducedMotion = true;
  /** Runs queued animation frames, `ms` apart, until none are left. */
  const flushFrames = (ms = 16) => {
    let t = 0;
    for (let guard = 0; frames.length && guard < 1000; guard += 1) {
      const batch = frames.splice(0);
      t += ms;
      for (const fn of batch) fn(t);
    }
  };
  const setOnFocus = (fn) => { onFocus = fn; };
  return { El, body, doc, stats, nav: ctx.window.Lumex.nav, L: ctx.window.Lumex, frames, flushFrames, setOnFocus };
}

test("TV nav: rows step in DOM order, Up/Down keep row memory, and a press measures only nearby rows", () => {
  const { El, body, doc, stats, nav } = fakeNavDom();
  const focusable = (id, left, top, w = 220, h = 330) => new El({ "data-focus": true, id }, { left, top, width: w, height: h });
  const tabs = new El({ "data-row": true }, { left: 80, top: 30, width: 900, height: 60 });
  ["home", "movies", "search"].forEach((t, i) => tabs.add(focusable("tab-" + t, 80 + i * 170, 30, 150, 60)));
  const shelves = new El({ "data-scroll-y": "0" }, { left: 0, top: 500, width: 1920, height: 580 });
  const rows = [];
  for (let r = 0; r < 8; r += 1) {
    const row = new El({ "data-row": true, "data-scroll-x": "80" }, { left: 0, top: 540 + r * 420, width: 1920, height: 360 });
    for (let i = 0; i < 30; i += 1) row.add(focusable(`r${r}c${i}`, 80 + i * 250, 554 + r * 420));
    rows.push(row);
    shelves.add(new El({ "data-anchor": true }, { left: 0, top: 500 + r * 420, width: 1920, height: 420 }).add(row));
  }
  rows[0].children[2].disabled = true;
  const hiddenView = new El({}, null);
  for (let i = 0; i < 50; i += 1) hiddenView.add(focusable("hidden" + i, 80 + (i % 7) * 250, 200));
  const screen = new El({}, { left: 0, top: 0, width: 1920, height: 1080 }).add(tabs, shelves, hiddenView);
  body.add(screen);
  nav.setScope(screen);
  const at = () => doc.activeElement.getAttribute("id");
  const press = (dir) => { stats.rects = 0; nav.move(dir); return at(); };

  assert.equal(press("down"), "tab-home", "nothing focused: the first visible focusable");
  assert.equal(press("down"), "r0c0");
  assert.equal(press("right"), "r0c1");
  assert.ok(stats.rects <= 2, `Right measured ${stats.rects} rects (0 to step by DOM siblings, 2 to scroll the row)`);
  assert.equal(press("right"), "r0c3", "a disabled card is skipped");
  assert.equal(press("down"), "r1c3");
  assert.ok(stats.rects < 70, `Down measured ${stats.rects} rects for 240 cards`);
  assert.equal(press("right"), "r1c4");
  assert.equal(press("up"), "r0c3", "Up returns to the row's last focused card");
  assert.equal(press("down"), "r1c4", "and so does Down");
  assert.equal(press("left"), "r1c3");
  nav.focus(rows[1].children[0]);
  assert.equal(press("left"), "r1c0", "Left at a row's start stays put");
  nav.focus(rows[1].children[29]);
  assert.equal(press("right"), "r1c29", "Right at a row's end stays put");
  nav.focus(rows[2].children[0]);
  assert.equal(press("up"), "r1c0", "memory (r1c29) is ignored while that card is scrolled out of its row");
  nav.focus(rows[0].children[0]);
  assert.equal(press("up"), "tab-home");
  assert.equal(press("up"), "tab-home", "nothing above the tabs");
});

test("TV nav: Up/Down skips a row with nothing focusable and still reaches loose buttons and grids", () => {
  const { El, body, doc, nav } = fakeNavDom();
  const focusable = (id, left, top, w = 220, h = 80) => new El({ "data-focus": true, id }, { left, top, width: w, height: h });
  // Movie page for an unplayable movie: the actions row only holds a message.
  const actions = new El({ "data-row": true }, { left: 80, top: 600, width: 1200, height: 80 }).add(new El({}, { left: 80, top: 600, width: 400, height: 40 }));
  const back = focusable("back", 80, 300);
  const similar = new El({ "data-row": true }, { left: 0, top: 800, width: 1920, height: 400 });
  for (let i = 0; i < 5; i += 1) similar.add(focusable("s" + i, 80 + i * 250, 820, 220, 330));
  // A wrapped grid of loose cards below: Down lands on the card right below.
  const grid = new El({}, { left: 0, top: 1300, width: 1920, height: 800 });
  for (let i = 0; i < 14; i += 1) grid.add(focusable("g" + i, 80 + (i % 7) * 250, 1300 + Math.floor(i / 7) * 374, 220, 330));
  const screen = new El({}, { left: 0, top: 0, width: 1920, height: 1080 }).add(back, actions, similar, grid);
  body.add(screen);
  nav.setScope(screen);
  nav.focus(similar.children[2]);
  nav.move("up");
  assert.equal(doc.activeElement.getAttribute("id"), "back");
  nav.move("down");
  assert.equal(doc.activeElement.getAttribute("id"), "s2", "the row remembers s2");
  nav.focus(similar.children[3]);
  nav.move("down");
  assert.equal(doc.activeElement.getAttribute("id"), "g3");
  nav.move("down");
  assert.equal(doc.activeElement.getAttribute("id"), "g10");
  nav.move("up");
  nav.move("up");
  assert.equal(doc.activeElement.getAttribute("id"), "s3", "back into the row at the remembered card");
});

function loadTvScripts(extra = {}) {
  const ctx = {
    window: { localStorage: { getItem: () => null, setItem() {} } },
    document: { addEventListener() {}, body: {}, getElementsByTagName: () => [] },
    WeakMap,
    console,
    ...extra,
  };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  for (const f of ["api.js", "nav.js", "engine.js", "player.js"]) {
    vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", f), "utf8"), ctx, { filename: f });
  }
  return ctx;
}

test("TV player: subtitle cue cursor matches a full scan, forwards, backwards and with overlaps", () => {
  const L = loadTvScripts().window.Lumex;
  const cues = [];
  for (let i = 0; i < 400; i += 1) cues.push({ start: i * 2, end: i * 2 + 1.5, text: "c" + i });
  cues.push({ start: 10, end: 300, text: "long" }); // overlaps many later cues
  cues.push({ start: 101, end: 101.2, text: "short" });
  cues.sort((a, b) => a.start - b.start);
  const scan = (sec) => cues.filter((c) => c.start <= sec && c.end > sec).map((c) => c.text);
  const cursor = L.player.cueCursor(cues);
  const times = [];
  for (let t = 0; t < 820; t += 0.25) times.push(t); // playback
  times.push(500, 12, 11.9, 101.1, 9.99, 10, 299.9, 300, 790, 0, 805, 1.6); // seeks both ways
  for (const t of times) assert.deepEqual(Array.from(cursor.lookup(t)), scan(t), "at " + t);
  assert.deepEqual(Array.from(L.player.cueCursor([]).lookup(5)), []);
  const vtt = L.player.parseVtt("WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nA\n\n00:00:02.000 --> 00:00:03.000\nB\n");
  assert.deepEqual(Array.from(L.player.cueCursor(vtt).lookup(2.5)), ["A", "B"]);
});

test("TV api: large art blob URLs are evicted and revoked, but never while shown", async () => {
  let n = 0;
  const revoked = [];
  const shown = new Set();
  const ctx = loadTvScripts({
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, blob: async () => ({}) }),
    URL: { createObjectURL: () => "blob:" + (n += 1), revokeObjectURL: (u) => revoked.push(u) },
    setTimeout,
    clearTimeout,
    Promise,
  });
  ctx.document.getElementsByTagName = () => Array.from(shown, (src) => ({ getAttribute: () => src }));
  ctx.window.localStorage.getItem = () => JSON.stringify({ server: "http://tv.local:47100", credential: "c" });
  // api.js read the config at load; reload it with a server configured.
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
  const api = ctx.window.Lumex.api;
  const first = await api.image("/api/art/m0/backdrop");
  shown.add(first);
  const second = await api.image("/api/art/m1/backdrop");
  for (let i = 2; i < 30; i += 1) await api.image("/api/art/m" + i + "/backdrop");
  assert.ok(!revoked.includes(first), "a URL still set as an img src is kept");
  assert.ok(revoked.includes(second), "older unused art is revoked");
  assert.equal(revoked.length, 30 - 20);
  assert.equal(await api.image("/api/art/m0/backdrop"), first, "kept entry stays cached");
  const again = await api.image("/api/art/m1/backdrop");
  assert.notEqual(again, second, "evicted entry is fetched again");
  const posters = [];
  for (let i = 0; i < 25; i += 1) posters.push(await api.image("/api/poster/p" + i));
  assert.ok(posters.every((u) => !revoked.includes(u)), "posters use a larger cap");
});

test("TV api: with an image token, posters and art are plain URLs (no fetch, no blob)", async () => {
  const calls = [];
  let created = 0;
  let sessionBody = { paired: true, hostName: "Lumex", role: "player", imageToken: "tok_en-123" };
  const ctx = loadTvScripts({
    fetch: async (url, init) => {
      calls.push(url);
      const json = url.endsWith("/api/session") ? sessionBody : url.endsWith("/api/library") ? { movies: [], continueWatching: [] } : null;
      return {
        ok: true, status: 200, headers: { get: () => null },
        text: async () => (json ? JSON.stringify(json) : ""), blob: async () => ({}),
      };
    },
    URL: { createObjectURL: () => "blob:" + (created += 1), revokeObjectURL() {} },
    setTimeout,
    clearTimeout,
    Promise,
  });
  ctx.window.localStorage.getItem = () => JSON.stringify({ server: "http://tv.local:47100", credential: "c" });
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
  const api = ctx.window.Lumex.api;
  assert.equal(api.imageUrl("/api/poster/m1"), null, "no token yet");

  // library() asks for the session alongside; an image requested meanwhile waits for the token.
  const lib = api.library();
  const early = await api.image("/api/poster/m1");
  await lib;
  assert.equal(early, "http://tv.local:47100/i/tok_en-123/poster/m1");
  assert.equal(created, 0, "no blob was fetched");
  assert.equal(api.imageUrl("/api/art/m1/backdrop"), "http://tv.local:47100/i/tok_en-123/art/m1/backdrop");
  assert.equal(await api.image("/api/art/m1/logo", true), "http://tv.local:47100/i/tok_en-123/art/m1/logo");
  assert.equal(api.imageUrl("/api/library"), null, "only posters and art");
  assert.equal(api.imageUrl("/elsewhere/api/poster/m1"), null);
  assert.ok(!calls.some((u) => u.includes("/api/poster/") || u.includes("/api/art/")), "images never went through fetch");

  // session() refreshes it; an unpaired answer drops it.
  sessionBody = { paired: true, hostName: "Lumex", imageToken: "fresh" };
  await api.session();
  assert.equal(api.imageUrl("/api/poster/m1"), "http://tv.local:47100/i/fresh/poster/m1");
  sessionBody = { paired: false, hostName: "Lumex" };
  await api.session();
  assert.equal(api.imageUrl("/api/poster/m1"), null);

  sessionBody = { paired: true, hostName: "Lumex", imageToken: "again" };
  await api.session();
  api.forget();
  assert.equal(api.imageUrl("/api/poster/m1"), null, "forget() clears the token");
});

test("TV api: a host without image tokens keeps the blob path", async () => {
  let created = 0;
  const ctx = loadTvScripts({
    fetch: async (url) => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => (url.endsWith("/api/session") ? JSON.stringify({ paired: true, hostName: "Old" }) : "{}"),
      blob: async () => ({}),
    }),
    URL: { createObjectURL: () => "blob:" + (created += 1), revokeObjectURL() {} },
    setTimeout,
    clearTimeout,
    Promise,
  });
  ctx.window.localStorage.getItem = () => JSON.stringify({ server: "http://tv.local:47100", credential: "c" });
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
  const api = ctx.window.Lumex.api;
  const lib = api.library();
  assert.equal(await api.image("/api/poster/m1"), "blob:1");
  await lib;
  assert.equal(api.imageUrl("/api/poster/m1"), null);
});

test("TV nav: poster grids jump by cached columns, shelves land by column, and nested rows still walk", () => {
  const { El, body, doc, stats, nav } = fakeNavDom();
  const focusable = (id, left, top, w = 220, h = 330) => new El({ "data-focus": true, id }, { left, top, width: w, height: h });
  const seg = new El({ "data-row": true }, { left: 80, top: 100, width: 600, height: 60 });
  seg.add(focusable("seg-a", 80, 100, 200, 60), focusable("seg-b", 300, 100, 200, 60));
  const pane = new El({ "data-scroll-y": "24" }, { left: 0, top: 200, width: 1920, height: 840 });
  const grid = new El({ class: "poster-grid" }, { left: 0, top: 200, width: 1920, height: 2000 });
  for (let i = 0; i < 17; i += 1) grid.add(focusable("g" + i, 80 + (i % 7) * 250, 224 + Math.floor(i / 7) * 374));
  pane.add(grid);
  // A HUD-like row: buttons wrapped in groups.
  const hud = new El({ "data-row": true }, { left: 0, top: 1000, width: 1920, height: 60 });
  const g1 = new El({}, { left: 0, top: 1000, width: 400, height: 60 }).add(focusable("h0", 0, 1000, 100, 60), focusable("h1", 150, 1000, 100, 60));
  const g2 = new El({}, { left: 1000, top: 1000, width: 400, height: 60 }).add(focusable("h2", 1000, 1000, 100, 60));
  hud.add(g1, g2);
  const screen = new El({}, { left: 0, top: 0, width: 1920, height: 1080 }).add(seg, pane, hud);
  body.add(screen);
  nav.setScope(screen);
  const at = () => doc.activeElement.getAttribute("id");
  const press = (dir) => { stats.rects = 0; nav.move(dir); return at(); };

  nav.focus(grid.children[2]);
  assert.equal(press("down"), "g9");
  assert.equal(grid.lumexCols, 7);
  assert.ok(stats.rects <= 2, `grid Down measured ${stats.rects} rects (only to scroll into view)`);
  assert.equal(press("down"), "g16", "the row below exists but is shorter: its last card");
  assert.equal(press("down"), "g16", "nothing below the last row");
  assert.equal(press("up"), "g9");
  assert.equal(press("up"), "g2");
  assert.equal(press("up"), "seg-b", "out of the grid by geometry (seg-b is nearest above g2)");
  nav.focus(grid.children[9]);
  assert.equal(press("right"), "g10", "Left/Right stay in the second row");
  assert.equal(press("left"), "g9");
  assert.equal(press("left"), "g8");
  assert.equal(press("left"), "g7");
  assert.equal(press("left"), "g7", "the row's first card: nowhere to go, not up into the row above");
  nav.focus(grid.children[13]);
  assert.equal(press("right"), "g13", "the row's last card does not wrap to the next row");
  nav.focus(grid.children[16]);
  assert.equal(press("right"), "g16", "the last card of a short row stays put");
  grid.children[9].disabled = true;
  nav.focus(grid.children[2]);
  assert.equal(press("down"), "g16", "a disabled card below falls back to geometry");

  nav.focus(g1.children[1]);
  assert.equal(press("right"), "h2", "siblings run out inside a group: the whole row decides");
  assert.equal(press("right"), "h2");
  assert.equal(press("left"), "h1");
});

test("TV nav: scrolling snaps under reduced motion, animates briefly otherwise, yields to app resets, and reports reveals", () => {
  const { El, body, doc, nav, L, frames, flushFrames, setOnFocus } = fakeNavDom();
  const focusable = (id, left, top) => new El({ "data-focus": true, id }, { left, top, width: 220, height: 330 });
  const shelves = new El({ "data-scroll-y": "0" }, { left: 0, top: 500, width: 1920, height: 580 });
  const rows = [];
  for (let r = 0; r < 3; r += 1) {
    const row = new El({ "data-row": true, "data-scroll-x": "80" }, { left: 0, top: 540 + r * 420, width: 1920, height: 360 });
    for (let i = 0; i < 20; i += 1) row.add(focusable(`r${r}c${i}`, 80 + i * 250, 554 + r * 420));
    rows.push(row);
    shelves.add(new El({ "data-anchor": true }, { left: 0, top: 500 + r * 420, width: 1920, height: 420 }).add(row));
  }
  body.add(new El({}, { left: 0, top: 0, width: 1920, height: 1080 }).add(shelves));
  nav.setScope(body.children[0]);
  const revealed = [];
  const off = nav.onReveal((el) => revealed.push(el.getAttribute("id")));

  nav.focus(rows[0].children[9]);
  assert.equal(rows[0].scrollLeft, 80 + 9 * 250 - 80, "reduced motion snaps at once");
  assert.equal(frames.length, 0, "and schedules no frames");
  assert.deepEqual(revealed, ["r0c9"]);

  L.reducedMotion = false; // Read on every reveal, so a runtime toggle applies.
  nav.focus(rows[1].children[0]);
  assert.equal(shelves.scrollTop, 0, "animated: not yet moved");
  assert.deepEqual(revealed, ["r0c9"], "listeners wait for the scroll to settle");
  flushFrames();
  assert.equal(shelves.scrollTop, 420);
  assert.deepEqual(revealed, ["r0c9", "r1c0"]);

  nav.focus(rows[2].children[0]);
  frames.splice(0).forEach((fn) => fn(16)); // The animation starts...
  frames.splice(0).forEach((fn) => fn(48)); // ...and runs a frame...
  const mid = shelves.scrollTop;
  // (The fake DOM's rects ignore scrolling, so the target here is 840 + the current 420.)
  assert.ok(mid > 420 && mid < 1260, `mid-animation at ${mid}`);
  shelves.scrollTop = 0; // ...then app.js resets the pane.
  flushFrames();
  assert.equal(shelves.scrollTop, 0, "the reset wins over the running animation");

  nav.move("right");
  flushFrames();
  assert.equal(at(doc), "r2c1");
  assert.equal(shelves.scrollTop, 840, "a stale shelf cache is not trusted after the pane moved");

  // Chromium 47 ignores focus({ preventScroll }) and nudges scrollers itself before the animation starts.
  setOnFocus((el) => {
    const row = el.closest("[data-row]");
    row.scrollLeft += 37;
    shelves.scrollTop += 11;
  });
  shelves.scrollTop = 0; // (The fake DOM's rects ignore scrolling, so start from the top.)
  nav.focus(rows[1].children[12]);
  flushFrames();
  assert.equal(rows[1].scrollLeft, 80 + 12 * 250 - 80, "the row still ends at the padded target");
  assert.equal(shelves.scrollTop, 420, "and the pane at the shelf's anchor");
  setOnFocus(null);
  off();
  const n = revealed.length;
  nav.focus(rows[2].children[2]);
  flushFrames();
  assert.equal(revealed.length, n, "unsubscribed");
});

function at(doc) {
  return doc.activeElement.getAttribute("id");
}

// ---------- Saved computers (multi-host) ----------

const PC = "http://192.168.1.20:47100";
const MAC = "http://192.168.1.30:47100";

/**
 * Loads api.js with a localStorage copy and a fetch routed per host. hosts[server] is a function
 * (path, init) -> { status, json, headers } or throws to simulate an unreachable computer.
 */
function loadMultiHostApi(stored, hosts, extra = {}) {
  let local = stored === undefined ? null : JSON.stringify(stored);
  const calls = [];
  const ctx = loadTvScripts({
    setTimeout,
    clearTimeout,
    Promise,
    URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    fetch: async (url, init = {}) => {
      const server = /^https?:\/\/[^/]+/.exec(url)[0];
      const reqPath = url.slice(server.length);
      const auth = init.headers && init.headers.Authorization;
      calls.push({ server, path: reqPath, auth });
      const handler = hosts[server];
      if (!handler) throw new TypeError("Failed to fetch");
      const out = await handler(reqPath, init, auth);
      const headers = out.headers || {};
      return {
        ok: (out.status || 200) < 400,
        status: out.status || 200,
        headers: { get: (k) => headers[k.toLowerCase()] || null },
        text: async () => JSON.stringify(out.json === undefined ? {} : out.json),
        blob: async () => ({}),
      };
    },
    ...extra,
  });
  ctx.window.localStorage.getItem = () => local;
  ctx.window.localStorage.setItem = (_, v) => { local = v; };
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
  return { api: ctx.window.Lumex.api, saved: () => JSON.parse(local), calls };
}

const paired = (hostName = "Lumex") => () => ({ json: { paired: true, role: "player", hostName, deviceName: "Samsung TV" } });
const down = () => { throw new TypeError("Failed to fetch"); };

test("TV hosts: a legacy single-host pairing migrates to the saved-computers list", () => {
  const { api, saved } = loadMultiHostApi({ server: PC, credential: "pc1", lastServer: PC, prefs: { directPlay: false } }, {});
  assert.equal(api.paired, true);
  assert.equal(api.server, PC);
  assert.equal(api.pref("directPlay", true), false, "prefs survive");
  const hosts = api.listHosts();
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].server, PC);
  assert.equal(hosts[0].active, true);
  assert.equal(hosts[0].label, "192.168.1.20:47100", "no computer name yet: the address");
  assert.equal(hosts[0].credential, undefined, "credentials stay inside api.js");
  api.setPref("x", 1);
  const s = saved();
  assert.equal(s.hosts.length, 1);
  assert.equal(s.hosts[0].credential, "pc1");
  assert.equal(s.activeServer, PC);
  assert.equal(s.server, PC, "top-level mirror of the active host for older builds");
  assert.equal(s.credential, "pc1");

  // Nothing saved yet: no hosts, not paired.
  const fresh = loadMultiHostApi(undefined, {}).api;
  assert.equal(fresh.paired, false);
  assert.deepEqual(Array.from(fresh.listHosts()), []);
});

test("TV hosts: pairing a second computer keeps the first; switch, rotate, remove and unpair stay per host", async () => {
  let pcCred = "pc1";
  const unpairCalls = [];
  const { api, saved, calls } = loadMultiHostApi({ server: PC, credential: "pc1" }, {
    [PC]: (p, init, auth) => {
      if (p === "/api/unpair") { unpairCalls.push({ server: PC, auth }); return { json: { ok: true } }; }
      if (p === "/api/library") {
        // The PC rotates its credential on this answer.
        const rotated = auth === "Bearer " + pcCred ? (pcCred = "pc2") : null;
        return { json: { movies: [] }, headers: rotated ? { "x-lumex-credential": rotated } : {} };
      }
      return paired("Lumex")();
    },
    [MAC]: (p, init, auth) => {
      if (p === "/api/pair") return { json: { ok: true, credential: "mac1", session: { paired: true, role: "player", hostName: "Studio Mac" } } };
      if (p === "/api/unpair") { unpairCalls.push({ server: MAC, auth }); return { json: { ok: true } }; }
      return paired("Studio Mac")();
    },
  });
  await api.pair(MAC, "123456", "Samsung TV");
  assert.equal(api.server, MAC, "the new computer becomes active");
  let hosts = api.listHosts();
  assert.deepEqual(Array.from(hosts, (h) => h.server), [MAC, PC]);
  assert.equal(hosts[0].label, "Studio Mac");
  assert.equal(hosts[1].label, "192.168.1.20:47100");
  assert.equal(saved().hosts.length, 2);

  assert.equal(api.selectHost(PC), true);
  assert.equal(api.server, PC);
  assert.equal(api.selectHost("http://nowhere:1"), false);

  // A rotated credential lands on the PC only.
  await api.library();
  const byServer = Object.fromEntries(saved().hosts.map((h) => [h.server, h.credential]));
  assert.deepEqual(byServer, { [PC]: "pc2", [MAC]: "mac1" });
  await api.library();
  assert.equal(calls.filter((c) => c.path === "/api/library").pop().auth, "Bearer pc2");

  // Removing the Mac leaves the PC paired and active.
  assert.equal(api.removeHost(MAC), true);
  assert.equal(api.server, PC);
  assert.deepEqual(Array.from(api.listHosts(), (h) => h.server), [PC]);

  // Pair the Mac again, then unpair it while the PC is active: only the Mac goes.
  await api.pair(MAC, "654321", "Samsung TV");
  api.selectHost(PC);
  await api.unpair(MAC);
  assert.deepEqual(unpairCalls.pop(), { server: MAC, auth: "Bearer mac1" }, "the Mac hears its own credential");
  assert.deepEqual(Array.from(api.listHosts(), (h) => h.server), [PC]);
  assert.equal(api.server, PC);

  // forget() drops only the active computer.
  await api.pair(MAC, "111111", "Samsung TV");
  api.forget();
  assert.deepEqual(Array.from(api.listHosts(), (h) => h.server), [PC]);
  assert.equal(api.paired, false, "no computer is active until one is picked");
  assert.equal(saved().credential, null);
});

test("TV hosts: findOnlineHost prefers the active computer and falls back to another one that is sharing", async () => {
  const stored = {
    hosts: [
      { id: PC, server: PC, name: "", credential: "pc", lastUsedAt: 2 },
      { id: MAC, server: MAC, name: "Studio Mac", credential: "mac", lastUsedAt: 1 },
      { id: "http://10.0.0.9:47100", server: "http://10.0.0.9:47100", name: "", credential: "old", lastUsedAt: 3 },
    ],
    activeServer: PC,
  };
  // Everyone answers: the active PC wins even though the Mac may answer first.
  let { api } = loadMultiHostApi(stored, {
    [PC]: async () => { await new Promise((r) => setTimeout(r, 20)); return paired()(); },
    [MAC]: paired("Studio Mac"),
    "http://10.0.0.9:47100": paired(),
  });
  let hit = await api.findOnlineHost();
  assert.equal(hit.host.server, PC);
  assert.equal(api.server, PC, "finding does not switch by itself");

  // PC is off and the 10.0.0.9 host no longer knows this TV: the Mac is picked, the stale pairing goes.
  const probes = [];
  ({ api } = loadMultiHostApi(stored, {
    [PC]: down,
    [MAC]: (p, init, auth) => { probes.push(auth); return paired("Studio Mac")(); },
    "http://10.0.0.9:47100": () => ({ json: { paired: false, hostName: "Lumex" } }),
  }));
  hit = await api.findOnlineHost();
  assert.equal(hit.host.server, MAC);
  assert.equal(hit.host.label, "Studio Mac");
  assert.equal(hit.session.paired, true);
  assert.deepEqual(probes, ["Bearer mac"], "each computer is asked with its own credential");
  assert.deepEqual(Array.from(api.listHosts(), (h) => h.server).sort(), [MAC, PC].sort());
  assert.equal(api.server, PC);
  api.selectHost(hit.host.server);
  assert.equal(api.server, MAC);

  // exclude skips one computer; nothing sharing resolves null.
  ({ api } = loadMultiHostApi(stored, { [PC]: down, [MAC]: down, "http://10.0.0.9:47100": down }));
  assert.equal(await api.findOnlineHost(), null);
  ({ api } = loadMultiHostApi(stored, { [PC]: paired(), [MAC]: down, "http://10.0.0.9:47100": down }));
  assert.equal(await api.findOnlineHost({ exclude: PC }), null);
});

test("TV hosts: a 401 names the computer that sent it, so a late answer cannot unpair the new one", async () => {
  const { api } = loadMultiHostApi(
    { hosts: [{ server: PC, credential: "pc" }, { server: MAC, credential: "mac" }], activeServer: PC },
    { [PC]: () => ({ status: 401, json: { error: "unpaired" } }), [MAC]: paired() }
  );
  const seen = [];
  api.onUnpaired((server) => seen.push(server));
  const pending = api.library().catch(() => null);
  api.selectHost(MAC);
  await pending;
  assert.deepEqual(seen, [PC]);
  // Probing another computer never reports it as the active one being unpaired.
  await api.checkHost(PC).catch(() => null);
  assert.deepEqual(seen, [PC]);
});

test("TV hosts: a legacy IndexedDB backup restores as a saved computer; an explicit empty list does not", async () => {
  let backup = { server: PC, credential: "trusted" };
  function req(result) { const r = { result }; queueMicrotask(() => r.onsuccess()); return r; }
  const store = { get: () => req(backup), put: (v) => { backup = JSON.parse(JSON.stringify(v)); } };
  const indexedDB = { open: () => req({ transaction: () => ({ objectStore: () => store }) }) };
  const ctxApi = (() => {
    let local = null;
    const ctx = loadTvScripts({ setTimeout, clearTimeout, Promise });
    ctx.window.indexedDB = indexedDB;
    ctx.window.localStorage.getItem = () => local;
    ctx.window.localStorage.setItem = (_, v) => { local = v; };
    vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
    return { api: ctx.window.Lumex.api, local: () => JSON.parse(local) };
  })();
  await ctxApi.api.restoreSettings();
  assert.equal(ctxApi.api.paired, true);
  assert.deepEqual(Array.from(ctxApi.api.listHosts(), (h) => h.server), [PC]);
  assert.equal(ctxApi.local().hosts[0].credential, "trusted");
  ctxApi.api.forget();
  assert.deepEqual(backup.hosts, [], "the backup forgets too");
  backup = { server: PC, credential: "trusted" };
  // localStorage now says "no computers" on purpose, so the old backup is not brought back.
  await ctxApi.api.restoreSettings();
  assert.equal(ctxApi.api.paired, false);
});

test("tv:package without --profile or --tv assembles dist/tizen with flattened CSS", () => {
  const { execFileSync } = require("node:child_process");
  execFileSync(process.execPath, [path.resolve(__dirname, "../scripts/build-tizen.mjs")], { cwd: path.resolve(__dirname, ".."), stdio: "pipe" });
  const out = path.resolve(__dirname, "../dist/tizen");
  const html = fs.readFileSync(path.join(out, "index.html"), "utf8");
  assert.match(html, /id="savedHostList"/);
  for (const f of tvScripts) assert.ok(fs.existsSync(path.join(out, "js", f)), `${f} packaged`);
  assert.doesNotMatch(fs.readFileSync(path.join(out, "css", "tv.css"), "utf8"), /var\(/);
});

// ----- Finding Lumex on the home network -----

/** A fake XMLHttpRequest that lists the network search in `scans`. Addresses without an answer stay silent, like an unused IP. */
function scanXhr(answers, scans) {
  return class {
    open(method, url) { this.scan = { method, url, server: /^https?:\/\/[^/]+/.exec(url)[0], headers: {}, state: "open" }; }
    setRequestHeader(k, v) { this.scan.headers[k] = v; }
    send() {
      const { scan } = this;
      const reqPath = scan.url.slice(scan.server.length);
      if (reqPath === "/api/session") scans.push(scan);
      const answer = answers[scan.server];
      if (!answer) return;
      setImmediate(() => {
        if (scan.state !== "open") return;
        scan.state = "done";
        this.readyState = 4;
        try {
          const out = answer(reqPath);
          this.status = 200;
          this.responseText = typeof out === "string" ? out : JSON.stringify(out);
        } catch {
          this.status = 0;
          return this.onerror && this.onerror();
        }
        if (this.onreadystatechange) this.onreadystatechange();
        if (this.onload) this.onload();
      });
    }
    abort() { if (this.scan.state === "open") this.scan.state = "aborted"; }
  };
}

const TV_IP = "192.168.1.30";
const lan = (n, net = "192.168.1") => `http://${net}.${n}:47100`;
const unpairedLumex = (hostName = "Lumex") => () => ({ paired: false, hostName, remoteOnly: true });

function discoverApi(stored, answers, tvIp) {
  const scans = [];
  const timers = new Map();
  let id = 0;
  const { api } = loadMultiHostApi(stored, {}, {
    XMLHttpRequest: scanXhr(answers, scans),
    setTimeout: (fn) => { timers.set(id += 1, fn); return id; },
    clearTimeout: (t) => { timers.delete(t); },
    window: { localStorage: {}, webapis: tvIp ? { network: { getIp: tvIp } } : undefined },
  });
  /** Lets answers arrive, then times out whatever is still silent. */
  const round = async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r));
    for (const [t, fn] of Array.from(timers)) if (timers.delete(t)) fn();
  };
  return { api, scans, round, timers };
}

test("TV discovery: asks the TV's own network, a limited number at a time, and reports only Lumex", async () => {
  const { api, scans, round, timers } = discoverApi({}, {
    [lan(1)]: () => "<html>router</html>",
    [lan(2)]: () => ({ paired: "yes" }),
    [lan(3)]: () => { throw new TypeError("refused"); },
    [lan(168)]: unpairedLumex("Living PC"),
  }, () => TV_IP);
  const found = [];
  let done = 0;
  api.discover(null, (h) => found.push({ ...h }), () => { done += 1; });
  assert.equal(scans.length, 32, "not all at once");
  for (let i = 0; i < 20 && !done; i += 1) {
    assert.ok(scans.filter((s) => s.state === "open").length <= 32);
    await round();
  }
  assert.equal(done, 1);
  assert.equal(timers.size, 0);
  assert.deepEqual(found, [{ server: lan(168), name: "Living PC", address: "192.168.1.168:47100" }]);
  assert.equal(scans.length, 253, "every address but the TV's own, once");
  assert.ok(!scans.some((s) => s.server === lan(30)));
  for (const s of scans) {
    assert.match(s.server, /^http:\/\/192\.168\.1\.\d+:47100$/);
    assert.deepEqual([s.method, s.url, s.headers], ["GET", s.server + "/api/session", {}]);
  }
});

test("TV discovery: likely addresses go first, saved computers are left out, and stopping aborts everything", async () => {
  const stored = { hosts: [{ server: lan(20), credential: "secret" }], activeServer: null, lastServer: lan(77) };
  const { api, scans, round, timers } = discoverApi(stored, { [lan(90)]: unpairedLumex() }, () => TV_IP);
  const events = [];
  const stop = api.discover(lan(90), () => events.push("found"), () => events.push("done"));
  assert.deepEqual(scans.slice(0, 3).map((s) => s.server), [lan(90), lan(77), lan(1)]);
  assert.ok(!scans.some((s) => s.server === lan(20)));
  stop();
  assert.ok(scans.every((s) => s.state === "aborted"));
  assert.equal(timers.size, 0);
  await round();
  assert.equal(scans.length, 32);
  assert.deepEqual(events, []);
});

test("TV discovery: without the TV's address it tries known networks and common ones, never a public one", async () => {
  const denied = () => { throw new Error("SecurityError"); };
  for (const tvIp of [undefined, denied, () => "", () => "0.0.0.0", () => "84.12.3.4", () => "127.0.0.1"]) {
    const { api, scans, round } = discoverApi({ hosts: [{ server: lan(20, "192.168.50"), credential: "x" }], lastServer: "???" }, {}, tvIp);
    let done = false;
    api.discover(null, () => {}, () => { done = true; });
    for (let i = 0; i < 60 && !done; i += 1) await round();
    assert.ok(done);
    const nets = Array.from(new Set(scans.map((s) => /^http:\/\/(\d+\.\d+\.\d+)\./.exec(s.server)[1])));
    assert.deepEqual(nets, ["192.168.50", "192.168.1", "192.168.0", "10.0.0"]);
  }
});

test("TV app: Setup finds the computer by itself, and choosing it asks for the code", async () => {
  const answers = {};
  const app = createMultiHostAppHarness({}, answers, TV_IP);
  await app.advance(10);
  assert.equal(app.byId("setup").hidden, false);
  assert.match(app.byId("foundTitle").textContent, /^Looking for Lumex/);
  assert.equal(app.doc.activeElement, app.byId("searchAgain"));
  // TV access is enabled only after the first search came up empty.
  await app.advance(13000);
  assert.equal(app.byId("foundHostList").children.length, 0);
  answers[lan(168)] = unpairedLumex();
  await app.advance(20000);
  const picks = app.byId("foundHostList").querySelectorAll("[data-server]");
  assert.deepEqual(picks.map((b) => b.getAttribute("data-server")), [lan(168)]);
  assert.deepEqual(picks[0].children.map((c) => c.textContent), ["Lumex", "192.168.1.168:47100"]);
  assert.equal(app.byId("foundTitle").textContent, "Found on your network");
  assert.equal(app.doc.activeElement, picks[0], "OK on the remote picks it");
  const searched = app.scans.length;
  await app.advance(60000);
  assert.equal(app.scans.length, searched, "it stops looking once found");

  picks[0].click();
  await app.advance(10);
  assert.equal(app.byId("stepCode").hidden, false);
  assert.equal(app.byId("stepServer").hidden, true);
  assert.deepEqual(app.requests.map((r) => [r.server, r.path, r.auth]), [[lan(168), "/api/session", "Bearer new"]]);
  answers[lan(168)] = (p, body) => {
    if (p !== "/api/pair") return sharingHost("Lumex", [])(p);
    assert.equal(body.code, "123456");
    return { ok: true, credential: "fresh", session: { paired: true, role: "player", hostName: "Lumex" } };
  };
  for (const d of "123456") app.pressKey("digit" + d);
  await app.advance(10);
  assert.equal(app.L.api.server, lan(168));
  assert.equal(app.byId("setup").hidden, true);
});

test("TV app: the search never moves focus off the address field, gives up, and can be started again", async () => {
  const answers = {};
  const app = createMultiHostAppHarness({}, answers, TV_IP);
  await app.advance(10);
  await app.advance(5 * 60000);
  assert.match(app.byId("foundTitle").textContent, /^No Lumex found/);
  assert.equal(app.scans.length, 2530, "ten rounds, then quiet");
  answers[lan(5)] = unpairedLumex();
  app.byId("searchAgain").click();
  app.byId("serverInput").focus();
  await app.advance(20000);
  assert.equal(app.byId("foundHostList").children.length, 1);
  assert.equal(app.doc.activeElement, app.byId("serverInput"));
});

test("TV app: a saved computer with a new address is offered but gets no old credential; leaving Setup stops the search", async () => {
  const moved = createMultiHostAppHarness({ hosts: [{ server: lan(20), credential: "secret" }], activeServer: lan(20) }, { [lan(44)]: unpairedLumex() }, TV_IP);
  await moved.advance(10);
  await moved.advance(20000);
  assert.deepEqual(moved.byId("foundHostList").querySelectorAll("[data-server]").map((b) => b.getAttribute("data-server")), [lan(44)]);
  moved.byId("foundHostList").querySelector("[data-server]").click();
  await moved.advance(10);
  assert.ok(moved.requests.filter((r) => r.server === lan(44)).every((r) => r.auth === "Bearer new"));

  const adding = createMultiHostAppHarness({ hosts: [{ server: PC, credential: "pc" }], activeServer: PC }, { [PC]: sharingHost("PC", []) }, TV_IP);
  await adding.advance(10);
  assert.equal(adding.scans.length, 0, "no search while connected");
  adding.byId("setAddHost").click();
  assert.equal(adding.scans.length, 32);
  adding.pressKey("back");
  await adding.advance(60000);
  assert.equal(adding.scans.length, 32);
  assert.ok(adding.scans.every((s) => s.state === "aborted"));
});

// Minimal DOM + fake-clock harness for app.js. `hostAnswers[server](path)` returns a JSON body, or throws
// to play a computer that is off. Recovered from the earlier preloading harness, routed per host.
function createMultiHostAppHarness(stored, hostAnswers, tvIp) {
  let now = 10000;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, at: now + Math.max(0, ms) });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const fakeSetInterval = () => nextTimerId++;
  const fakeClearInterval = () => {};
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
  };
  const advance = async (ms) => {
    const target = now + ms;
    while (true) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, t] of timers) {
        if (t.at <= target && t.at < nextAt) { nextAt = t.at; nextId = id; }
      }
      if (nextId === null) break;
      const t = timers.get(nextId);
      timers.delete(nextId);
      now = t.at;
      t.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  class ClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...cs) { cs.forEach((c) => c && this.set.add(c)); }
    remove(...cs) { cs.forEach((c) => this.set.delete(c)); }
    toggle(c, force) {
      const on = force === undefined ? !this.set.has(c) : Boolean(force);
      if (on) this.set.add(c); else this.set.delete(c);
      return on;
    }
    contains(c) { return this.set.has(c); }
    toString() { return Array.from(this.set).join(" "); }
  }

  function matchSingle(el, sel) {
    sel = sel.trim();
    if (!sel) return false;
    const idMatch = /^#([\w-]+)\s+(.+)$/.exec(sel);
    if (idMatch) {
      if (!matchSingle(el, idMatch[2])) return false;
      for (let p = el.parentNode; p; p = p.parentNode) if (p.id === idMatch[1]) return true;
      return false;
    }
    if (sel.startsWith("#")) return el.id === sel.slice(1);
    // Support compound selector like .card[data-id] or [data-tab="home"]
    const parts = sel.match(/(\.[\w-]+|\[[^\]]+\]|^[\w-]+)/g) || [];
    for (const part of parts) {
      if (part.startsWith(".")) {
        if (!el.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith("[")) {
        const m = /^\[([\w-]+)(?:(\^?=)"([^"]*)")?\]$/.exec(part);
        if (!m) return false;
        if (!el.hasAttribute(m[1])) return false;
        if (m[2] === "=" && el.getAttribute(m[1]) !== m[3]) return false;
        if (m[2] === "^=" && !String(el.getAttribute(m[1])).startsWith(m[3])) return false;
      } else {
        if (el.tagName.toLowerCase() !== part.toLowerCase()) return false;
      }
    }
    return parts.length > 0;
  }

  class Node {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attrs = {};
      this.children = [];
      this.parentNode = null;
      this.classList = new ClassList(this);
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.scrollTop = 0;
      this.textContent = "";
      this.listeners = [];
    }
    get childNodes() { return this.children; }
    get id() { return this.attrs.id || ""; }
    set id(v) { this.attrs.id = v; byId.set(v, this); }
    get className() { return this.classList.toString(); }
    set className(v) { this.classList.set = new Set(String(v || "").split(/\s+/).filter(Boolean)); }
    get innerHTML() { return this._html || ""; }
    set innerHTML(v) { this._html = String(v || ""); this.children = []; this.textContent = ""; }
    get offsetParent() {
      for (let e = this; e; e = e.parentNode) if (e.hidden) return null;
      return this.parentNode || {};
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === "id") byId.set(String(v), this);
      if (k === "class") this.className = v;
    }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
    removeAttribute(k) { delete this.attrs[k]; }
    appendChild(child) {
      if (child.tagName === "#FRAGMENT") {
        for (const c of child.children.slice()) this.appendChild(c);
        child.children = [];
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) { this.children.splice(i, 1); child.parentNode = null; }
      return child;
    }
    replaceChild(n, o) {
      const i = this.children.indexOf(o);
      if (i >= 0) { o.parentNode = null; n.parentNode = this; this.children[i] = n; }
      return o;
    }
    insertBefore(n, ref) {
      if (!ref) return this.appendChild(n);
      const i = this.children.indexOf(ref);
      if (i < 0) return this.appendChild(n);
      n.parentNode = this;
      this.children.splice(i, 0, n);
      return n;
    }
    contains(o) { for (let e = o; e; e = e.parentNode) if (e === this) return true; return false; }
    matches(sel) { return matchSingle(this, sel); }
    closest(sel) { for (let e = this; e; e = e.parentNode) if (e.matches(sel)) return e; return null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.tagName !== "#TEXT" && matchSingle(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }; }
    addEventListener(type, fn, capture = false) { this.listeners.push({ type, fn, capture: Boolean(capture) }); }
    dispatch(type, bubbles = true) {
      const chain = [];
      for (let e = this; e; e = e.parentNode) chain.push(e);
      const ev = { target: this, type };
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        for (const l of chain[i].listeners) if (l.type === type && l.capture) l.fn(ev);
      }
      for (const l of this.listeners) if (l.type === type && !l.capture) l.fn(ev);
      if (bubbles) {
        for (let i = 1; i < chain.length; i += 1) {
          for (const l of chain[i].listeners) if (l.type === type && !l.capture) l.fn(ev);
        }
      }
    }
    focus() {
      doc.activeElement = this;
      this.dispatch("focus", false);
    }
    click() {
      this.dispatch("click", true);
    }
  }

  const byId = new Map();
  const body = new Node("body");
  const make = (tag, attrs = {}, parent = body) => {
    const n = new Node(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "hidden") n.hidden = Boolean(v);
      else n.setAttribute(k, v);
    }
    if (parent) parent.appendChild(n);
    return n;
  };

  // Create screens and elements referenced by app.js and player.js
  const setup = make("section", { id: "setup", class: "screen", hidden: true });
  for (const id of ["stepServer", "stepCode", "savedHosts", "savedHostList", "setupLead", "foundTitle", "searchAgain", "foundHostList", "serverInput", "serverNext", "setupCancel", "codeBoxes", "pairBtn", "changeServer", "setupStatus"]) make("div", { id }, setup);

  const home = make("section", { id: "home", class: "screen", hidden: true });
  make("img", { id: "backdropA" }, home);
  make("img", { id: "backdropB" }, home);
  const tabs = make("nav", { class: "tabs" }, home);
  for (const t of ["home", "movies", "search", "settings"]) make("button", { "data-tab": t, "data-focus": "" }, tabs);
  make("button", { "data-action": "phone", "data-focus": "" }, tabs);
  make("div", { id: "clock" }, home);
  const viewHome = make("div", { id: "viewHome" }, home);
  for (const id of ["spotlight", "spotTitle", "spotMeta", "shelves"]) make("div", { id }, viewHome);
  const viewMovies = make("div", { id: "viewMovies", hidden: true }, home);
  for (const s of ["added", "title", "year", "rating"]) make("button", { "data-sort": s }, viewMovies);
  make("div", { id: "moviesPane" }, viewMovies);
  make("div", { id: "moviesGrid" }, viewMovies);
  const viewSearch = make("div", { id: "viewSearch", hidden: true }, home);
  for (const id of ["searchInput", "searchPane", "searchGrid", "searchEmpty"]) make("div", { id }, viewSearch);
  const viewSettings = make("div", { id: "viewSettings", hidden: true }, home);
  for (const id of ["setHosts", "setAddHost", "setDirect", "setFastUi", "setPhone", "setSubtitleSize", "setSubtitleColor", "setSubtitleBackground", "subtitlePreview"]) make("div", { id }, viewSettings);

  const detail = make("section", { id: "detail", class: "screen", hidden: true });
  for (const id of ["detailBackdropA", "detailBackdropB", "detailBackdropNav", "detailPane", "detailTitle", "detailGenres", "detailMeta", "detailOverview", "detailProgress", "detailProgressFill", "detailProgressText", "detailActions", "detailFacts", "detailSimilar"]) {
    make("div", { id }, detail);
  }

  const player = make("section", { id: "player", class: "screen", hidden: true });
  for (const id of ["subImage", "subText", "spinner", "hudTitle", "hudClock", "seekBar", "seekFill", "seekThumb", "seekBubble", "timeNow", "timeLeft", "hudControls", "hudBack", "hudPlay", "hudForward", "hudAudio", "hudSubs", "hudQuality", "hudInfo", "upNext", "upNextTitle", "upNextCount", "upNextBar", "upNextPlay", "upNextCancel", "hudMenu", "infoPanel", "infoBody", "playerError", "playerErrorText", "errRetry", "errBack"]) {
    make("div", { id }, player);
  }
  const phoneDialog = make("div", { id: "phoneDialog", hidden: true });
  for (const id of ["qrBox", "qrNote", "phoneDone"]) make("div", { id }, phoneDialog);
  const playDialog = make("div", { id: "playDialog", hidden: true });
  for (const id of ["playDialogTitle", "playDialogText", "playDialogResume", "playDialogRestart"]) make("div", { id }, playDialog);
  const banner = make("div", { id: "offlineBanner", hidden: true });
  make("strong", { id: "offlineTitle" }, banner);
  make("span", { id: "offlineHint" }, banner);
  make("div", { id: "toast", hidden: true });

  const doc = {
    body,
    hidden: false,
    activeElement: body,
    addEventListener() {},
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    createElement: (tag) => new Node(tag),
    createDocumentFragment: () => new Node("#FRAGMENT"),
    createTextNode: (text) => { const n = new Node("#TEXT"); n.textContent = text; return n; },
    getElementsByTagName: () => [],
  };

  let local = JSON.stringify(stored);
  const requests = [];
  const scans = [];
  const keyHandlers = [];
  let ssePush = null;
  const ctx = {
    window: {
      localStorage: {
        getItem: () => local,
        setItem: (_, v) => { local = v; },
      },
      navigator: { userAgent: "" },
    },
    navigator: { userAgent: "" },
    document: doc,
    TextDecoder,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    WeakMap,
    console,
    Date: Object.assign(function () { return new Date(now); }, { now: () => now }),
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    Promise,
    XMLHttpRequest: scanXhr(hostAnswers, scans),
    fetch: async (url, init = {}) => {
      const server = /^https?:\/\/[^/]+/.exec(url)[0];
      const reqPath = url.slice(server.length);
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ server, method: init.method || "GET", path: reqPath, auth: init.headers && init.headers.Authorization, body });
      const answer = hostAnswers[server];
      if (!answer) throw new TypeError("Failed to fetch");
      if (reqPath === "/api/events") {
        answer(reqPath); // Throws when the computer is off.
        const queue = [];
        let waiting = null;
        ssePush = (chunk) => {
          const value = Buffer.from(chunk, "utf8");
          if (waiting) {
            const resolve = waiting;
            waiting = null;
            resolve({ done: false, value });
          } else {
            queue.push(value);
          }
        };
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            getReader: () => ({
              read: () => (queue.length ? Promise.resolve({ done: false, value: queue.shift() }) : new Promise((r) => { waiting = r; })),
              cancel() {},
            }),
          },
        };
      }
      const json = await answer(reqPath, body);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(json), blob: async () => ({}) };
    },
  };
  if (tvIp) ctx.window.webapis = { network: { getIp: () => tvIp } };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  // Load api.js, then stub nav + engine, then load player.js and app.js
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
  ctx.window.Lumex.reducedMotion = true;
  ctx.window.Lumex.hasNativePlayer = () => false;
  ctx.window.Lumex.createEngine = () => ({
    open: () => Promise.resolve(),
    duration: () => 3600,
    play() {},
    pause() {},
    seek: () => Promise.resolve(true),
    selectAudio: () => true,
    suspend() {},
    restore: () => true,
    destroy() {},
  });
  ctx.window.Lumex.nav = {
    registerTvKeys() {},
    setScope() {},
    focus(el) { if (el && el.focus) el.focus(); },
    current() { return doc.activeElement; },
    onKey(fn) {
      keyHandlers.unshift(fn);
      return () => { const i = keyHandlers.indexOf(fn); if (i >= 0) keyHandlers.splice(i, 1); };
    },
    onReveal() {},
    move() {},
  };
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "player.js"), "utf8"), ctx, { filename: "player.js" });
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "app.js"), "utf8"), ctx, { filename: "app.js" });

  const pressKey = (name) => {
    for (const fn of keyHandlers.slice()) if (fn(name)) return true;
    return false;
  };
  const emitSse = (event, data) => {
    if (ssePush) ssePush(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  return { L: ctx.window.Lumex, doc, requests, scans, advance, pressKey, flushMicrotasks, emitSse, saved: () => JSON.parse(local), byId: (id) => byId.get(id) };
}

function sharingHost(name, movies) {
  return (p) => {
    if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: name };
    if (p === "/api/library") return { movies, continueWatching: [], watchlist: [] };
    return { ok: true };
  };
}

test("TV app: subtitle appearance previews and persists on the TV", async () => {
  const host = sharingHost("Mac", []);
  const app = createMultiHostAppHarness({ hosts: [{ server: PC, credential: "pc" }], activeServer: PC }, { [PC]: host });
  await app.advance(10);
  app.doc.querySelector('[data-tab="settings"]').click();
  const preview = app.byId("subtitlePreview");
  assert.equal(preview.style.fontSize, "46px");
  assert.equal(preview.classList.contains("has-background"), false);
  app.byId("setSubtitleSize").click();
  app.byId("setSubtitleColor").click();
  app.byId("setSubtitleBackground").click();
  assert.equal(preview.style.fontSize, "58px");
  assert.equal(preview.classList.contains("is-yellow"), true);
  assert.equal(preview.classList.contains("has-background"), true);

  const reopened = createMultiHostAppHarness(app.saved(), { [PC]: host });
  await reopened.advance(10);
  reopened.doc.querySelector('[data-tab="settings"]').click();
  assert.equal(reopened.byId("setSubtitleSize").textContent, "Large");
  assert.equal(reopened.byId("setSubtitleBackground").getAttribute("aria-checked"), "true");
  reopened.L.player.open({ id: "appearance-fixture", durationSec: 60 });
  assert.equal(reopened.byId("subText").style.fontSize, preview.style.fontSize);
  assert.equal(reopened.byId("subText").classList.contains("has-background"), true);
});

test("TV player: subtitle settings live under Settings in the Subtitles menu; position is per movie", async () => {
  const PC = "http://pc:47100";
  const info = (id) => ({
    movieId: id,
    delivery: "hls",
    audioTracks: [{ id: "a0", label: "English", codec: "ac3", delivered: "copy", default: true }],
    subtitleTracks: [{ id: "s0", label: "English", language: "eng", available: true }],
    playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC" },
  });
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [], continueWatching: [], watchlist: [] };
        if (p.startsWith("/api/movie/")) return info(p.slice("/api/movie/".length));
        if (p.startsWith("/api/stream/")) return { token: "tok" };
        return { ok: true };
      },
    }
  );
  await app.advance(10);
  const { L } = app;
  L.hasNativePlayer = () => true;
  L.createEngine = () => ({
    open: () => Promise.resolve(), duration: () => 600, play() {}, pause() {},
    seek: () => Promise.resolve(true), selectAudio: () => true, suspend() {}, restore: () => true, destroy() {},
  });
  const menu = app.byId("hudMenu");
  const items = () => menu.querySelectorAll(".menu-item");
  const valueOf = (label) => {
    const item = items().find((b) => b.children[0].textContent === label);
    return { item, value: item.querySelector(".menu-value").textContent };
  };
  const layer = app.byId("subText").parentNode;

  L.player.open({ id: "m1", title: "One", durationSec: 600 });
  await app.advance(10);
  app.byId("hudSubs").click();
  assert.equal(menu.hidden, false);
  menu.querySelector(".menu-head-btn").click();
  assert.deepEqual(items().map((b) => b.children[0].textContent), ["Size", "Text color", "Dark background", "Position"]);
  assert.equal(valueOf("Position").value, "Bottom");

  valueOf("Dark background").item.click();
  assert.equal(menu.hidden, false, "changing a setting keeps the menu open");
  assert.equal(valueOf("Dark background").value, "On");
  assert.equal(app.byId("subText").classList.contains("has-background"), true);
  valueOf("Size").item.lumexAdjust(1);
  assert.equal(valueOf("Size").value, "Large");
  assert.equal(app.byId("subText").style.fontSize, "58px");
  valueOf("Text color").item.click();
  assert.equal(app.byId("subText").classList.contains("is-yellow"), true);
  valueOf("Position").item.click();
  valueOf("Position").item.lumexAdjust(1);
  assert.equal(valueOf("Position").value, "10% up");
  assert.equal(layer.style.bottom, "198px");
  valueOf("Position").item.lumexAdjust(-1);
  assert.equal(valueOf("Position").value, "5% up");

  menu.querySelector(".menu-head-btn").click();
  assert.equal(items()[0].children[0].textContent, "Off", "Back returns to the track list");

  L.player.open({ id: "m2", title: "Two", durationSec: 600 });
  await app.advance(10);
  assert.equal(layer.style.bottom, "", "another movie starts at the bottom");
  assert.equal(app.byId("subText").style.fontSize, "58px", "size, color and background stay global");
  L.player.open({ id: "m1", title: "One", durationSec: 600 });
  await app.advance(10);
  assert.equal(layer.style.bottom, "144px", "the position comes back for the same movie");
  assert.deepEqual(app.saved().prefs.subtitlePositions, { m1: 5 });
});

test("TV player: Quality reopens once at the same spot, is remembered, and needs a host that supports it", async () => {
  const PC = "http://pc:47100";
  let fail = false;
  let supported = true;
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [], continueWatching: [], watchlist: [] };
        if (p.startsWith("/api/movie/")) {
          if (fail) throw new Error("down");
          const quality = /quality=(\w+)/.exec(p)?.[1] ?? "auto";
          const capped = { "20mbps": { maxBitrateMbps: 20 }, "720p": { maxBitrateMbps: 8, maxResolution: 720 } }[quality];
          return {
            movieId: "m1", delivery: "hls", ...(supported ? { quality } : {}),
            audioTracks: [{ id: "a0", label: "English", codec: "AC-3", delivered: "copy", default: true }, { id: "a1", label: "Swedish", codec: "AC-3", delivered: "copy" }],
            subtitleTracks: [{ id: "s0", label: "PGS", available: false, ...(capped ? { burnIn: true } : {}) }],
            playback: { mode: capped ? "transcoded" : "compatible", container: "MKV", videoCodec: "HEVC", ...(capped ? { capped } : {}) },
          };
        }
        if (p.startsWith("/api/stream/")) return { token: "tok" };
        return { ok: true };
      },
    }
  );
  await app.advance(10);
  const { L } = app;
  const opens = [];
  const toasts = [];
  let events;
  L.toast = (text) => toasts.push(text);
  L.hasNativePlayer = () => true;
  L.createEngine = (listener) => {
    events = listener;
    return {
      open: (url, at) => { opens.push([url.replace(PC + "/s/tok", ""), at]); return Promise.resolve(); }, duration: () => 600, play() {}, pause() {},
      seek: () => Promise.resolve(true), selectAudio: () => true, suspend() {}, restore: () => true, destroy() {},
    };
  };
  const items = () => app.byId("hudMenu").querySelectorAll(".menu-item");
  const label = (b) => b.children[0].textContent;
  const pick = async (name) => {
    app.byId("hudQuality").click();
    items().find((b) => label(b) === name).click();
    await app.advance(10);
  };
  const take = () => opens.splice(0);
  const movie = { id: "m1", title: "One", durationSec: 600 };

  L.player.open(movie);
  await app.advance(10);
  assert.deepEqual(take(), [["/file/m1", 0]]);
  assert.equal(app.byId("hudQuality").hidden, false);
  L.player.command({ type: "audio", trackId: "a1" });
  events.time(100);

  await pick("Original");
  assert.deepEqual(take(), [], "the same stream keeps playing");
  await pick("20 Mbps");
  assert.deepEqual(take(), [["/live/m1.ts?audio=a1&start=100.000&quality=20mbps", 0]]);
  app.byId("hudQuality").click();
  assert.deepEqual(items().filter((b) => b.classList.contains("is-on")).map(label), ["20 Mbps"]);

  L.player.command({ type: "subtitle", trackId: "s0" });
  await app.advance(10);
  assert.deepEqual(take(), [["/live/m1.ts?audio=a1&start=100.000&subtitle=s0&quality=20mbps", 0]]);
  await pick("720p");
  assert.deepEqual(take(), [["/live/m1.ts?audio=a1&start=100.000&subtitle=s0&quality=720p", 0]], "a drawn-in subtitle stays, in one restart");
  await pick("Original");
  assert.deepEqual(take(), [["/file/m1?quality=original", 100]]);
  assert.match(toasts.pop(), /Subtitles are off/);

  fail = true;
  await pick("20 Mbps");
  assert.deepEqual([take(), toasts.pop(), app.saved().prefs.quality], [[], "Could not change the quality.", "original"]);
  fail = false;

  await pick("20 Mbps");
  take();
  const info = await L.api.movie("m1");
  const spec = L.player.preprepareSpec(movie, info, "tok", 0);
  assert.equal(L.player.liveParams(movie, info, 0).quality, "20mbps");
  L.player.open(movie);
  await app.advance(10);
  assert.deepEqual(take(), [[spec.url.replace(PC + "/s/tok", ""), 0]], "Play opens the stream the movie page prepared");

  supported = false;
  L.api.clearMovieCache();
  L.player.open(movie);
  await app.advance(10);
  assert.equal(app.byId("hudQuality").hidden, true, "an older host");
  assert.doesNotMatch(take()[0][0], /quality/);
  L.player.close();
});

test("TV app: Home has the desktop's sections in the desktop's order", async () => {
  const movies = [
    { id: "m1", title: "Arrival", playable: true, addedAt: "2026-01-01", resumeSec: 600, durationSec: 7000 },
    { id: "m2", title: "Brazil", playable: true, addedAt: "2026-01-02", favorite: true, rating: 9 },
    { id: "m3", title: "Contact", playable: true, addedAt: "2026-01-03", inWatchlist: true, genres: ["Drama"] },
    { id: "m4", title: "Dune", playable: true, addedAt: "2026-01-04", genres: ["Drama"] },
    { id: "e1", title: "Pilot", playable: true, episode: { show: "Show", showKey: "show", season: 1, episode: 1 } },
  ];
  const host = (p) => {
    if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "Mac" };
    if (p === "/api/library") {
      return {
        movies,
        continueWatching: ["m1"],
        watchlist: ["m3"],
        homeShelves: [
          { id: "tonight", title: "Short enough for tonight", movieIds: ["m4", "m3"] },
          { id: "random", title: "Random picks for today", movieIds: ["m3", "gone"] },
        ],
      };
    }
    return { ok: true };
  };
  const app = createMultiHostAppHarness({ hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC }, { [PC]: host });
  await app.advance(10);
  const order = app.doc.querySelectorAll("#shelves [data-shelf]").map((el) => el.getAttribute("data-shelf"));
  assert.deepEqual(order, ["continue", "favorites", "watchlist", "shows", "shelf-tonight", "shelf-random"]);
  const titles = app.doc.querySelectorAll("#shelves .shelf-title").map((el) => el.textContent);
  assert.deepEqual(titles.slice(4), ["Short enough for tonight", "Random picks for today"]);
  const ids = app.doc.querySelector('[data-shelf="shelf-random"]').querySelectorAll("[data-id]").map((el) => el.getAttribute("data-id"));
  assert.deepEqual(ids, ["m3"], "ids the TV doesn't have are skipped");
});

test("TV app: launch skips a saved computer that is off and connects to the one that is sharing; Settings switches back", async () => {
  const PC_MOVIES = [{ id: "pc1", title: "From the PC", playable: true, addedAt: "2026-01-01", favorite: true }];
  const MAC_MOVIES = [{ id: "mac1", title: "From the Mac", playable: true, addedAt: "2026-01-01", favorite: true }];
  let pcOn = false;
  const pc = sharingHost("Lumex", PC_MOVIES);
  const hostAnswers = {
    [PC]: (p) => { if (!pcOn) throw new TypeError("Failed to fetch"); return pc(p); },
    [MAC]: sharingHost("Studio Mac", MAC_MOVIES),
  };
  const app = createMultiHostAppHarness({
    hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }, { server: MAC, credential: "mac", lastUsedAt: 1 }],
    activeServer: PC,
  }, hostAnswers);
  await app.advance(10);

  assert.equal(app.byId("home").hidden, false, "home, not Setup");
  assert.equal(app.saved().activeServer, MAC, "the Mac became the active computer");
  assert.ok(app.requests.some((r) => r.server === MAC && r.path === "/api/library" && r.auth === "Bearer mac"));
  assert.ok(app.requests.some((r) => r.server === MAC && r.path === "/api/events"), "events go to the Mac");
  assert.ok(app.doc.querySelector('#shelves [data-id="mac1"]'), "the Mac's library is shown");

  // Settings lists both; the PC row offers Switch.
  app.doc.querySelector('[data-tab="settings"]').click();
  const switchPc = app.byId("setHosts").querySelector('[data-host-action="switch"]');
  assert.equal(switchPc.getAttribute("data-server"), PC);
  assert.equal(app.byId("setHosts").querySelectorAll('[data-host-action="disconnect"]').length, 2);

  // The PC comes back on; Switch connects to it and shows its library.
  pcOn = true;
  app.requests.length = 0;
  switchPc.click();
  await app.advance(10);
  assert.equal(app.saved().activeServer, PC);
  assert.ok(app.doc.querySelector('#shelves [data-id="pc1"]'), "the PC's library replaced the Mac's");
  assert.ok(!app.doc.querySelector('#shelves [data-id="mac1"]'));
  assert.ok(app.requests.some((r) => r.server === PC && r.path === "/api/events"));
  assert.equal(app.saved().hosts.length, 2, "both computers stay paired");
});

test("TV app: with every saved computer off, Setup lists them and Disconnect keeps the others", async () => {
  const off = () => { throw new TypeError("Failed to fetch"); };
  const app = createMultiHostAppHarness({
    hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }, { server: MAC, credential: "mac", name: "Studio Mac", lastUsedAt: 1 }],
    activeServer: PC,
  }, { [PC]: off, [MAC]: off });
  await app.advance(10);
  assert.equal(app.byId("setup").hidden, false);
  assert.equal(app.byId("savedHosts").hidden, false);
  const buttons = app.byId("savedHostList").querySelectorAll("[data-server]");
  assert.deepEqual(buttons.map((b) => b.getAttribute("data-server")), [PC, MAC]);
  assert.match(app.byId("setupStatus").textContent, /None of your computers/);
  assert.equal(app.byId("serverInput").value, "", "the address field is for a new computer");
});

test("TV app: a computer saved under a web address is forgotten without contacting it, and Setup says why", async () => {
  const DOMAIN = "https://lumex.example.com";
  const contacted = [];
  const app = createMultiHostAppHarness({
    hosts: [{ server: DOMAIN, credential: "secret", lastUsedAt: 2 }], activeServer: DOMAIN, lastServer: DOMAIN, server: DOMAIN, credential: "secret",
  }, { [DOMAIN]: (path) => { contacted.push(path); return {}; } });
  await app.advance(10);
  assert.deepEqual(contacted, [], "the credential is never sent to the old address");
  assert.equal(app.byId("setup").hidden, false);
  assert.match(app.byId("setupStatus").textContent, /only connects on your home network.*pair again/);
  assert.equal(app.byId("serverInput").value, "");
  // Typing the domain again explains the same thing instead of "No Lumex at that address".
  app.byId("serverInput").value = "lumex.example.com";
  app.byId("serverNext").click();
  await app.flushMicrotasks();
  assert.match(app.byId("setupStatus").textContent, /not through a web address/);
  assert.deepEqual(contacted, []);
});

test("TV app: a home-network computer still connects when another was saved under a web address", async () => {
  const DOMAIN = "https://lumex.example.com";
  const app = createMultiHostAppHarness({
    hosts: [{ server: DOMAIN, credential: "old", lastUsedAt: 2 }, { server: PC, credential: "pc", lastUsedAt: 1 }], activeServer: DOMAIN,
  }, { [PC]: sharingHost("Living PC", []) });
  await app.advance(10);
  assert.equal(app.L.api.server, PC);
  assert.deepEqual(Array.from(app.L.api.listHosts(), (h) => h.server), [PC]);
});

test("TV Info refreshes live transfer rate only while visible", async () => {
  const host = sharingHost("Lumex", []);
  let polls = 0;
  const app = createMultiHostAppHarness({
    hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC,
  }, { [PC]: (path, body) => path === "/api/stream-rate" ? { bitsPerSecond: ++polls * 12500000 } : host(path, body) });
  await app.advance(10);
  const { L } = app;
  L.createEngine = () => ({ open: async () => {}, duration: () => 600, destroy() {} });
  L.api.movie = async () => ({ ...movieInfo, playback: { ...movieInfo.playback, bitrateKbps: 45000 } });
  L.api.streamToken = async () => ({ token: "tv" });
  L.player.open({ id: "movie1", title: "Test", durationSec: 600 }, 0);
  await app.flushMicrotasks();
  assert.equal(polls, 0);
  app.byId("hudInfo").click();
  await app.flushMicrotasks();
  const values = () => app.byId("infoBody").children.map(node => node.textContent);
  assert.ok(values().includes("45.0 Mbps"));
  assert.ok(values().includes("12.5 Mbps"));
  await app.advance(1000);
  assert.ok(values().includes("25.0 Mbps"));
  app.byId("hudInfo").click();
  await app.advance(2000);
  assert.equal(polls, 2);
});

test("capped AVPlay opens continuous TS, resumes on the host and falls back at movie time", async () => {
  const app = createMultiHostAppHarness({
    hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC,
  }, { [PC]: sharingHost("Lumex", []) });
  await app.advance(10);
  const { L } = app;
  const opens = [];
  let listener;
  L.hasNativePlayer = () => true;
  L.createEngine = (events) => {
    listener = events;
    return {
      open(url, at, opts) { opens.push([url, at, opts.adaptive]); return Promise.resolve(); },
      duration() { return 600; }, destroy() {},
    };
  };
  // Exercise the HTTP sanitizer before handing movie info to the real TV mode selector.
  const { port } = await startServer({
    readTrackMemory: () => null,
    streaming: {
      async movieInfo() {
        return { ...movieInfo, subtitleTracks: [
          { id: "s0", label: "English", available: true, pageSeconds: 30 },
          { id: "s1", label: "Swedish PGS", available: false, burnIn: true },
        ], playback: { ...movieInfo.playback, mode: "transcoded",
          capped: { maxBitrateMbps: 34, internal: "omit" } } };
      },
    },
  });
  const paired = await pairTv(port);
  const headers = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const response = await request(port, { reqPath: "/api/movie/movie1", headers });
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.playback.capped, { maxBitrateMbps: 34 });
  L.api.movie = async () => response.json;
  L.api.streamToken = async () => ({ token: "tv" });
  L.player.open({ id: "movie1", title: "Test", durationSec: 600 }, 50);
  await app.flushMicrotasks();
  assert.deepEqual(opens[0], [PC + "/s/tv/live/movie1.ts?audio=a0&start=50.000", 0, false]);
  const fetched = [];
  L.api.fetchText = async url => {
    fetched.push(url);
    return "WEBVTT\n\n00:00:49.000 --> 00:00:54.000\nFirst\n\n00:01:47.000 --> 00:01:51.000\nLater\n";
  };
  L.player.command({ type: "subtitle", trackId: "s0" });
  await app.flushMicrotasks();
  assert.equal(app.byId("subText").textContent, "First");
  assert.equal(app.byId("subText").hidden, false);
  assert.match(fetched[0], /s0\.vtt\?page=1$/);
  assert.match(fetched[1], /s0\.vtt\?page=2$/, "next page is fetched while the current one plays");
  L.player.command({ type: "seek", positionSec: 100 });
  await app.flushMicrotasks();
  assert.deepEqual(opens[1], [PC + "/s/tv/live/movie1.ts?audio=a0&start=100.000", 0, false]);
  listener.time(8);
  await app.flushMicrotasks();
  assert.ok(fetched.some(u => /s0\.vtt\?page=3$/.test(u)));
  assert.match(fetched.at(-1), /s0\.vtt\?page=4$/);
  assert.equal(app.byId("subText").textContent, "Later");
  L.player.command({ type: "subtitle", trackId: "s1" });
  await app.flushMicrotasks();
  assert.equal(app.byId("subText").hidden, true);
  assert.equal(opens[2][0], PC + "/s/tv/live/movie1.ts?audio=a0&start=108.000&subtitle=s1");
  L.player.command({ type: "subtitle", trackId: null });
  await app.flushMicrotasks();
  assert.equal(opens[3][0], PC + "/s/tv/live/movie1.ts?audio=a0&start=108.000");
  listener.ended();
  await app.flushMicrotasks();
  assert.deepEqual(opens[4], [PC + "/s/tv/hls/movie1/master.m3u8?audio=a0", 108, true]);
  L.player.close();
});

test("Web Sharing progress reporting flushes pause/end immediately and pushes live SSE progress to TV players", async () => {
  const reports = [];
  const { port } = await startServer({
    onProgress(movieId, positionSec, durationSec, meta) {
      reports.push({ movieId, positionSec, durationSec, meta });
    },
  });
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: bearer });
  assert.equal((await request(port, { reqPath: `/s/${tok.json.token}/file/movie1`, headers: { Range: "bytes=0-9" } })).status, 206);

  // Open SSE stream as the TV player to verify live cross-device progress push.
  const sseChunks = [];
  const sseReq = http.request({ hostname: "127.0.0.1", port, path: "/api/events", headers: { Host: `127.0.0.1:${port}`, ...bearer } });
  const sseReady = new Promise((resolve) => {
    sseReq.on("response", (res) => {
      res.on("data", (chunk) => sseChunks.push(chunk.toString("utf8")));
      resolve(res);
    });
  });
  sseReq.end();
  const sseRes = await sseReady;

  const postState = (body) => request(port, { method: "POST", reqPath: "/api/state", headers: bearer, body });
  await postState({ sessionSeq: 10, movieId: "movie1", status: "playing", positionSec: 100, durationSec: 3600, volume: 1, muted: false });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].meta.final, false);
  assert.equal(reports[0].meta.sessionSeq, 10);

  // Rapid playing updates are throttled, but pause flushes immediately with final: true.
  await postState({ sessionSeq: 10, movieId: "movie1", status: "playing", positionSec: 105, durationSec: 3600, volume: 1, muted: false });
  assert.equal(reports.length, 1);
  await postState({ sessionSeq: 10, movieId: "movie1", status: "paused", positionSec: 105, durationSec: 3600, volume: 1, muted: false });
  assert.equal(reports.length, 2);
  assert.equal(reports[1].meta.final, true);
  assert.equal(reports[1].positionSec, 105);

  // Seeking while paused immediately persists the new position (not throttled); duplicate pause is skipped.
  await postState({ sessionSeq: 10, movieId: "movie1", status: "paused", positionSec: 105.1, durationSec: 3600, volume: 1, muted: false });
  assert.equal(reports.length, 2);
  await postState({ sessionSeq: 10, movieId: "movie1", status: "paused", positionSec: 500, durationSec: 3600, volume: 1, muted: false });
  assert.equal(reports.length, 3);
  assert.equal(reports[2].positionSec, 500);
  assert.equal(reports[2].meta.final, true);

  // Ended always flushes with status: "ended" and final: true.
  await postState({ sessionSeq: 10, movieId: "movie1", status: "ended", positionSec: 3600, durationSec: 3600, volume: 1, muted: false });
  assert.equal(reports.length, 4);
  assert.equal(reports[3].meta.status, "ended");
  assert.equal(reports[3].meta.final, true);

  // Cross-device progress update broadcasts over SSE to the TV player.
  ws.broadcastWebShareProgress({
    updates: [{ movieId: "movie1", resumeSec: 742, durationSec: 3600, watched: false }],
    continueWatching: ["movie1"],
  });
  await new Promise((r) => setTimeout(r, 40));
  const rawSse = sseChunks.join("");
  assert.match(rawSse, /event: progress/);
  assert.match(rawSse, /"resumeSec":742/);

  sseRes.destroy();
  sseReq.destroy();
  await ws.stopWebShare({ silent: true });
});

test("TV player: resume rewinds 10s with anchor, ignores pre-seek 0, and flushes paused before idle/library", async () => {
  const movie = { id: "m1", title: "Arrival", durationSec: 7000, resumeSec: 1200, playable: true, addedAt: "2026-01-01" };
  const eventOrder = [];
  let savedResume = 1200;
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p, body) => {
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") {
          eventOrder.push("library:" + savedResume);
          return { movies: [{ ...movie, resumeSec: savedResume }], continueWatching: savedResume > 5 ? ["m1"] : [], watchlist: [] };
        }
        if (p === "/api/movie/m1") return { movieId: "m1", delivery: "original", audioTracks: [], subtitleTracks: [], playback: { mode: "original", container: "MP4", videoCodec: "H.264" } };
        if (p === "/api/stream/m1") return { token: "tok1" };
        if (p === "/api/state") {
          eventOrder.push(`state:${body.status}:${body.positionSec}`);
          if (body.status === "paused" || body.status === "playing") savedResume = body.positionSec;
          return { ok: true };
        }
        return { ok: true };
      },
    }
  );
  await app.advance(10);

  const { L } = app;
  const openedAt = [];
  let listener;
  L.createEngine = (events) => {
    listener = events;
    return {
      open(_url, startSec) { openedAt.push(startSec); return Promise.resolve(); },
      duration() { return 7000; },
      play() {},
      pause() {},
      seek: () => Promise.resolve(true),
      selectAudio: () => true,
      suspend() {},
      restore: () => true,
      destroy() {},
    };
  };

  // Click Continue Watching card -> resumes at 1200 - 10 = 1190s with anchor at 1200s.
  eventOrder.length = 0;
  const card = app.doc.querySelector('[data-shelf="continue"]').querySelector(".wide-card");
  card.focus();
  card.click();
  await app.flushMicrotasks();
  assert.deepEqual(openedAt, [1190], "resume starts 10s before saved point");

  // Early pre-seek 0 tick right after open is ignored.
  listener.time(0);
  // Playback reaches 1193s (inside the 10s rewind window) and user closes the player.
  listener.time(1193);
  L.player.close();
  assert.equal(app.byId("home").hidden, false, "Back restores the screen synchronously");
  assert.equal(app.doc.activeElement, card);
  await app.advance(300);

  // Paused state persisted anchored 1200 (not 1193), BEFORE idle and BEFORE library reload.
  const pausedIdx = eventOrder.indexOf("state:paused:1200");
  const idleIdx = eventOrder.indexOf("state:idle:0");
  const libIdx = eventOrder.indexOf("library:1200");
  assert.ok(pausedIdx >= 0, `expected anchored paused:1200 in ${JSON.stringify(eventOrder)}`);
  assert.ok(idleIdx > pausedIdx, `idle must follow paused in ${JSON.stringify(eventOrder)}`);
  assert.ok(libIdx > pausedIdx, `library reload must wait for paused flush in ${JSON.stringify(eventOrder)}`);

  // Replay uses the existing movie and token caches. A live delta avoids the fallback.
  const movieRequests = () => app.requests.filter((r) => r.path === "/api/movie/m1").length;
  const beforeReplay = movieRequests();
  app.doc.querySelector('[data-shelf="continue"]').querySelector(".wide-card").click();
  await app.flushMicrotasks();
  assert.equal(movieRequests(), beforeReplay);
  listener.time(1300);
  eventOrder.length = 0;
  L.player.close();
  app.emitSse("progress", { updates: [{ movieId: "m1", resumeSec: 1300, durationSec: 7000 }], continueWatching: ["m1"] });
  await app.advance(300);
  assert.ok(!eventOrder.some((event) => event.startsWith("library:")), "live progress avoids a library request");

  // Pure createResumeAnchor check: passing resumePoint releases anchor; seeking back before start releases anchor.
  const anchor = L.player.createResumeAnchor(1190, 1200);
  assert.equal(anchor.persist(1192, false), 1200);
  assert.equal(anchor.persist(1205, false), 1205);
  assert.equal(anchor.persist(1195, false), 1195);
});

test("TV app: live SSE progress event updates Continue Watching and Detail resume button without reload", async () => {
  const m1 = { id: "m1", title: "Dune", durationSec: 9000, playable: true, addedAt: "2026-01-01", favorite: true };
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    { [PC]: sharingHost("Mac", [m1]) }
  );
  await app.advance(10);

  assert.equal(app.doc.querySelector('[data-shelf="continue"]'), null, "no Continue Watching initially");

  // Another device pauses Dune at 25:00 (1500s) -> host pushes SSE progress event.
  app.emitSse("progress", {
    updates: [{ movieId: "m1", resumeSec: 1500, durationSec: 9000, watched: false }],
    continueWatching: ["m1"],
  });
  await app.flushMicrotasks();

  const cw = app.doc.querySelector('[data-shelf="continue"]');
  assert.ok(cw, "Continue Watching shelf appeared live");
  assert.ok(cw.querySelector('[data-id="m1"]'), "Dune is on Continue Watching");

  const btnText = (b) => b.textContent || b.children.map((c) => c.textContent || "").join("");

  // Open Detail screen -> single Play button + icon-only Watchlist & Favorite buttons.
  app.doc.querySelector('[data-shelf="favorites"]').querySelector('[data-id="m1"]').click();
  let buttons = app.byId("detailActions").querySelectorAll("button");
  let labels = buttons.map(btnText);
  assert.ok(labels.some((t) => /Play/.test(t)), `expected Play in ${JSON.stringify(labels)}`);
  assert.ok(!labels.some((t) => /Resume|Start over/.test(t)), `expected no inline Resume/Start over in ${JSON.stringify(labels)}`);
  const watchlistBtn = buttons.find((b) => b.getAttribute("data-action") === "watchlist");
  const favoriteBtn = buttons.find((b) => b.getAttribute("data-action") === "favorite");
  assert.ok(watchlistBtn && /<svg\b/.test(watchlistBtn.innerHTML), "Watchlist button uses SVG icon");
  assert.equal(watchlistBtn.getAttribute("aria-pressed"), "false");
  assert.ok(favoriteBtn && /<svg\b/.test(favoriteBtn.innerHTML), "Favorite button uses SVG icon");
  assert.equal(favoriteBtn.getAttribute("aria-pressed"), "true");

  // Clicking Play when there is a resume point opens the confirmation dialog with Resume 25:00 and Start over.
  buttons[0].click();
  assert.equal(app.byId("playDialog").hidden, false);
  assert.equal(app.byId("playDialogResume").textContent, "Resume 25:00");

  // Another device advances Dune to 40:00 (2400s) while TV is sitting on the Detail screen / dialog.
  app.emitSse("progress", {
    updates: [{ movieId: "m1", resumeSec: 2400, durationSec: 9000, watched: false }],
    continueWatching: ["m1"],
  });
  await app.flushMicrotasks();
  assert.equal(app.byId("playDialog").hidden, false);
  assert.equal(app.byId("playDialogResume").textContent, "Resume 40:00");
  assert.match(app.byId("detailProgressText").textContent, /1 h 50 min left/);

  // Pressing Back closes the confirmation dialog without closing the Detail screen.
  app.pressKey("back");
  assert.equal(app.byId("playDialog").hidden, true);
  assert.equal(app.byId("detail").hidden, false);
});

test("TV app: movie page rotates multiple backdrops and updates indicator dots", async () => {
  const m1 = {
    id: "m1",
    title: "Dune",
    year: 2021,
    durationSec: 9300,
    rating: 8.0,
    certification: "11",
    genres: ["Science Fiction", "Adventure"],
    badges: ["4K", "Dolby Vision"],
    director: "Denis Villeneuve",
    cast: ["Timothée Chalamet", "Rebecca Ferguson"],
    backdropUrl: "/api/art/m1/backdrop",
    backdropUrls: ["/api/art/m1/backdrop", "/api/art/m1/backdrop-1", "/api/art/m1/backdrop-2"],
    playable: true,
    addedAt: "2026-01-01",
    favorite: true,
  };
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    { [PC]: sharingHost("Mac", [m1]) }
  );
  await app.advance(10);

  app.doc.querySelector('[data-shelf="favorites"]').querySelector('[data-id="m1"]').click();
  const navEl = app.byId("detailBackdropNav");
  assert.equal(navEl.hidden, false);
  assert.equal(navEl.children.length, 3);
  assert.equal(navEl.children[0].classList.contains("is-active"), true);
  assert.equal(app.byId("detailGenres").textContent, "Science Fiction · Adventure");
  assert.match(app.byId("detailFacts").children.map((c) => c.textContent).join(" | "), /Directed by Denis Villeneuve.*Starring Timothée Chalamet/);

  // Advance 8s -> rotates to second backdrop and moves active dot.
  await app.advance(8000);
  assert.equal(navEl.children[0].classList.contains("is-active"), false);
  assert.equal(navEl.children[1].classList.contains("is-active"), true);

  // Advance another 8s -> rotates to third backdrop.
  await app.advance(8000);
  assert.equal(navEl.children[2].classList.contains("is-active"), true);
});

test("TV app: a focused Continue Watching card and an open movie page warm the same steps, and stop when left", async () => {
  const movie = (id) => ({ id, title: id, durationSec: 3600, resumeSec: 600, playable: true, addedAt: "2026-01-01", favorite: true });
  const movies = [movie("m1"), movie("m2")];
  const host = sharingHost("Mac", movies);
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    { [PC]: (p) => (p === "/api/library" ? { movies, continueWatching: ["m1", "m2"], watchlist: [] } : host(p)) }
  );
  await app.advance(10);
  const { L } = app;
  let log = [];
  let holdInfo = null;
  const note = (...parts) => { log.push(parts.join(" ")); };
  Object.assign(L.api, {
    prefetch: async (id, reason, extra) => note("prefetch", id, reason, ...(extra ? [`live@${extra.live.start}`] : [])),
    cancelPrefetch: async (id) => note("cancel", id),
    warmStreamToken: async (id) => { note("token", id); return { token: `t-${id}` }; },
    warmMovie: async (id) => { note("info", id); if (holdInfo) await holdInfo; return { id }; },
  });
  L.player.liveParams = (m, info, start) => ({ start, id: info.id });
  L.player.preprepareSpec = (m, info, token, start) => ({ url: `${info.id}?${token}`, startSec: start, opts: {} });
  L.preprepareAvplay = (url, start) => note("prepare", url, start);
  L.cancelPreprepareAvplay = () => note("unprepare");
  const card = (id) => app.doc.querySelector('[data-shelf="continue"]').querySelector(`[data-id="${id}"]`);
  const steps = (id, reason) => [`prefetch ${id} ${reason}`, `token ${id}`, `info ${id}`, `prefetch ${id} ${reason} live@600`, `prepare ${id}?t-${id} 600`];

  card("m1").focus();
  await app.advance(499);
  assert.deepEqual(log.filter((l) => l.startsWith("prefetch")), [], "nothing before the dwell time");
  log = [];
  await app.advance(1);
  assert.deepEqual(log, steps("m1", "hover"));

  // Moving on stops m1's work, and a late answer for m2 is ignored after it is left too.
  log = [];
  let release;
  holdInfo = new Promise((resolve) => { release = resolve; });
  card("m2").focus();
  assert.deepEqual(log, ["cancel m1", "unprepare"]);
  await app.advance(500);
  assert.deepEqual(log.slice(2), steps("m2", "hover").slice(0, 3));
  log = [];
  card("m1").focus();
  release();
  holdInfo = null;
  await app.advance(499);
  assert.deepEqual(log, ["cancel m2", "unprepare"]);

  log = [];
  app.doc.querySelector('[data-shelf="favorites"]').querySelector('[data-id="m2"]').click();
  await app.advance(349);
  log = [];
  await app.advance(1);
  assert.deepEqual(log, steps("m2", "page"));
  await app.advance(1000);
  assert.deepEqual(log, steps("m2", "page"), "the card's timer never fires behind the page");
});

test("TV player: PGS overlay renders transparent PNG cues without restarting stream or burning in", async () => {
  const movie = { id: "m1", title: "Oppenheimer", durationSec: 9000, playable: true, addedAt: "2026-01-01" };
  const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const fetched = [];
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        fetched.push(p);
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [movie], continueWatching: [], watchlist: [] };
        if (p === "/api/movie/m1") {
          return {
            movieId: "m1",
            delivery: "hls",
            audioTracks: [{ id: "a0", label: "English", codec: "ac3", delivered: "copy", default: true }],
            subtitleTracks: [
              { id: "s0", label: "English (PGS)", language: "eng", available: false, pgsOverlay: true, burnIn: true, pageSeconds: 30 },
            ],
            playback: { mode: "transcoded", container: "MKV", videoCodec: "HEVC", capped: { maxBitrateMbps: 35 } },
            remembered: { subtitleTrackId: "s0" },
          };
        }
        if (p === "/api/stream/m1") return { token: "tok1" };
        if (p === "/s/tok1/subs/m1/s0.pgs?page=0") {
          return {
            cues: [{ start: 2, end: 5, cw: 1920, ch: 1080, items: [{ x: 480, y: 900, w: 960, h: 108, src: samplePng }] }],
          };
        }
        if (p === "/s/tok1/subs/m1/s0.pgs?page=1") return { cues: [] };
        return { ok: true };
      },
    }
  );
  await app.advance(10);

  const { L } = app;
  const openedUrls = [];
  let listener;
  L.hasNativePlayer = () => true;
  L.createEngine = (events) => {
    listener = events;
    return {
      open(url) { openedUrls.push(url); return Promise.resolve(); },
      duration() { return 9000; },
      play() {},
      pause() {},
      seek: () => Promise.resolve(true),
      selectAudio: () => true,
      suspend() {},
      restore: () => true,
      destroy() {},
    };
  };

  L.player.open(movie);
  await app.advance(20);

  assert.equal(openedUrls.length, 1, "stream opened once");
  assert.ok(!openedUrls[0].includes("subtitle="), "pgsOverlay must not trigger burn-in query param");

  const subImage = app.byId("subImage");
  listener.time(3);
  await app.advance(20);
  assert.ok(fetched.includes("/s/tok1/subs/m1/s0.pgs?page=0"), "fetched page 0 of PGS overlay");
  assert.equal(subImage.hidden, false, "PGS overlay visible during active cue");
  assert.equal(subImage.children.length, 1, "rendered one PNG item");
  assert.equal(subImage.children[0].src, samplePng);
  assert.equal(subImage.children[0].style.left, "25.0000%");
  assert.equal(subImage.children[0].style.width, "50.0000%");

  listener.time(6);
  assert.equal(subImage.hidden, true, "PGS overlay hidden after cue ends");
});

test("TV player: defers overlay subtitles until playback has started", async () => {
  const PC = "http://pc:47100";
  const movie = { id: "m1", title: "Deferred Subs", year: 2024, playable: true, durationSec: 3600 };
  const fetched = [];
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        fetched.push(p);
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [movie], continueWatching: [], watchlist: [] };
        if (p === "/api/movie/m1") {
          return {
            movieId: "m1",
            delivery: "hls",
            audioTracks: [{ id: "a0", label: "English", codec: "ac3", delivered: "copy", default: true }],
            subtitleTracks: [
              { id: "s0", label: "English", language: "eng", available: true },
              { id: "s1", label: "Swedish (Burn)", language: "swe", available: false, burnIn: true },
            ],
            playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC" },
            remembered: { subtitleTrackId: "s0" },
          };
        }
        if (p === "/api/stream/m1") return { token: "tok1" };
        return { ok: true };
      },
    }
  );
  await app.advance(10);

  const { L } = app;
  L.api.fetchText = async (url) => {
    fetched.push(url);
    return "WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nHello\n";
  };
  let resolveOpen;
  let listener;
  L.hasNativePlayer = () => true;
  L.createEngine = (events) => {
    listener = events;
    return {
      open() { return new Promise((resolve) => { resolveOpen = resolve; }); },
      duration() { return 3600; },
      play() {},
      pause() {},
      seek: () => Promise.resolve(true),
      selectAudio: () => true,
      suspend() {},
      restore() { return true; },
      destroy() {},
    };
  };

  // liveParams / preprepareSpec must not throw on burnIn tracks when no player session is open.
  const burnInfo = {
    movieId: "m1",
    delivery: "hls",
    audioTracks: [{ id: "a0", label: "English", codec: "ac3", delivered: "copy", default: true }],
    subtitleTracks: [{ id: "s1", label: "Swedish", language: "swe", available: false, burnIn: true }],
    playback: { mode: "transcoded", container: "MKV", videoCodec: "HEVC", capped: { maxBitrateMbps: 20 } },
    remembered: { subtitleTrackId: "s1" },
  };
  assert.equal(L.player.liveParams(movie, burnInfo, 0).subtitle, "s1");

  L.player.open(movie);
  await app.advance(10);

  assert.equal(typeof resolveOpen, "function", "engine.open was called");
  assert.ok(!fetched.some((p) => p.includes("/subs/")), "overlay subtitles are not fetched before playback starts");
  assert.equal(app.byId("subText").hidden, true);

  resolveOpen();
  await app.advance(10);

  assert.ok(!fetched.some((p) => p.includes("/subs/")), "overlay subtitles wait for first playback tick");
  listener.time(2);
  await app.advance(10);

  assert.ok(fetched.some((p) => p.endsWith("/s/tok1/subs/m1/s0.vtt")), "overlay subtitles are fetched once playback ticks");
  assert.equal(app.byId("subText").hidden, false);
  assert.equal(app.byId("subText").textContent, "Hello");
});

test("TV api: headHeader reads response header via fetch or XMLHttpRequest and resolves null on failure", async () => {
  const fetchCalls = [];
  let fetchMode = "ok";
  const ctxFetch = loadTvScripts({
    fetch: async (url, init) => {
      fetchCalls.push({ url, method: init && init.method });
      if (fetchMode === "error") throw new TypeError("Failed to fetch");
      if (fetchMode === "404") return { ok: false, status: 404, headers: { get: () => "12.3" } };
      if (fetchMode === "missing") return { ok: true, status: 200, headers: { get: () => null } };
      if (fetchMode === "blank") return { ok: true, status: 200, headers: { get: () => "   " } };
      return { ok: true, status: 200, headers: { get: (name) => (name === "X-Lumex-Start-Sec" ? " 116.400 " : null) } };
    },
    setTimeout,
    clearTimeout,
    Promise,
  });
  const apiFetch = ctxFetch.window.Lumex.api;
  assert.equal(await apiFetch.headHeader("http://pc:47100/s/tok/live/m1.ts?start=120.000", "X-Lumex-Start-Sec", 1000), "116.400");
  assert.equal(fetchCalls[0].method, "HEAD");
  fetchMode = "missing";
  assert.equal(await apiFetch.headHeader("http://pc:47100/s/tok/live/m1.ts?start=120.000", "X-Lumex-Start-Sec", 1000), null);
  fetchMode = "blank";
  assert.equal(await apiFetch.headHeader("http://pc:47100/s/tok/live/m1.ts?start=120.000", "X-Lumex-Start-Sec", 1000), null);
  fetchMode = "404";
  assert.equal(await apiFetch.headHeader("http://pc:47100/s/tok/live/m1.ts?start=120.000", "X-Lumex-Start-Sec", 1000), null);
  fetchMode = "error";
  assert.equal(await apiFetch.headHeader("http://pc:47100/s/tok/live/m1.ts?start=120.000", "X-Lumex-Start-Sec", 1000), null);

  // XMLHttpRequest path (Samsung Tizen / Chromium 47)
  let xhrMode = "ok";
  const xhrCalls = [];
  function FakeXHR() {
    this.readyState = 0;
    this.status = 0;
    this.withCredentials = true;
  }
  FakeXHR.prototype.open = function (method, url) {
    xhrCalls.push({ method, url });
  };
  FakeXHR.prototype.getResponseHeader = function (name) {
    return name === "X-Lumex-Start-Sec" && xhrMode === "ok" ? " 42.250 " : null;
  };
  FakeXHR.prototype.abort = function () {};
  FakeXHR.prototype.send = function () {
    const self = this;
    setImmediate(() => {
      if (xhrMode === "error") {
        if (self.onerror) self.onerror();
        return;
      }
      self.readyState = 4;
      self.status = xhrMode === "500" ? 500 : 200;
      if (self.onreadystatechange) self.onreadystatechange();
    });
  };
  const ctxXhr = loadTvScripts({
    XMLHttpRequest: FakeXHR,
    setTimeout,
    clearTimeout,
    Promise,
  });
  const apiXhr = ctxXhr.window.Lumex.api;
  assert.equal(await apiXhr.headHeader("http://pc:47100/s/tok/live/m1.ts?start=50.000", "X-Lumex-Start-Sec", 1000), "42.250");
  assert.equal(xhrCalls[0].method, "HEAD");
  xhrMode = "500";
  assert.equal(await apiXhr.headHeader("http://pc:47100/s/tok/live/m1.ts?start=50.000", "X-Lumex-Start-Sec", 1000), null);
  xhrMode = "error";
  assert.equal(await apiXhr.headHeader("http://pc:47100/s/tok/live/m1.ts?start=50.000", "X-Lumex-Start-Sec", 1000), null);
});

test("TV player: uncapped live resume snaps offset via HEAD X-Lumex-Start-Sec and aligns subtitles and timeline", async () => {
  const movie = { id: "m1", title: "Uncapped MKV", year: 2024, playable: true, durationSec: 3600 };
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [movie], continueWatching: [], watchlist: [] };
        if (p === "/api/movie/m1") {
          return {
            movieId: "m1",
            delivery: "hls",
            audioTracks: [{ id: "a0", label: "English · TrueHD", language: "eng", codec: "TrueHD Atmos", delivered: "aac", default: true }],
            subtitleTracks: [{ id: "s0", label: "English", language: "eng", available: true }],
            playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC" },
          };
        }
        if (p === "/api/stream/m1") return { token: "tok1" };
        return { ok: true };
      },
    }
  );
  await app.advance(10);

  const { L } = app;
  const opens = [];
  const headCalls = [];
  let listener;
  L.hasNativePlayer = () => true;
  L.createEngine = (events) => {
    listener = events;
    return {
      open(url, at, opts) { opens.push({ url, at, opts }); return Promise.resolve(); },
      duration() { return 3600; },
      play() {},
      pause() {},
      seek: () => Promise.resolve(true),
      selectAudio: () => true,
      suspend() {},
      restore() { return true; },
      destroy() {},
    };
  };
  L.api.headHeader = async (url, headerName) => {
    headCalls.push({ url, headerName });
    if (url.includes("start=120.000")) return "116.400";
    if (url.includes("start=200.000")) return "195.200";
    return null;
  };
  L.api.fetchText = async () =>
    "WEBVTT\n\n00:01:58.000 --> 00:01:59.500\nSnapped cue\n\n00:02:01.500 --> 00:02:03.000\nUnsnapped cue\n";

  L.player.open(movie, 120);
  await app.flushMicrotasks();

  assert.equal(headCalls.length, 1, "uncapped live resume queries HEAD for keyframe offset");
  assert.equal(headCalls[0].headerName, "X-Lumex-Start-Sec");
  assert.equal(headCalls[0].url, PC + "/s/tok1/live/m1.ts?audio=a0&start=120.000");
  assert.equal(opens.length, 1);
  assert.equal(opens[0].url, PC + "/s/tok1/live/m1.ts?audio=a0&start=120.000", "keeps pre-prepare URL intact");
  assert.equal(opens[0].at, 0);
  assert.equal(opens[0].opts.adaptive, false);

  L.player.command({ type: "subtitle", trackId: "s0" });
  await app.flushMicrotasks();

  // Engine reports 2.0 s into the live stream -> 116.4 + 2.0 = 118.4 s (1:58), matching Snapped cue.
  listener.time(2);
  await app.flushMicrotasks();
  assert.equal(app.byId("timeNow").textContent, "1:58");
  assert.equal(app.byId("subText").textContent, "Snapped cue");
  assert.equal(app.byId("subText").hidden, false);

  // Seeking in uncapped live mode also snaps offset via HEAD.
  L.player.command({ type: "seek", positionSec: 200 });
  await app.flushMicrotasks();
  assert.equal(headCalls.length, 2);
  assert.equal(opens.length, 2);
  listener.time(1);
  await app.flushMicrotasks();
  assert.equal(app.byId("timeNow").textContent, "3:16"); // 195.2 + 1 = 196.2 -> 3:16
  L.player.close();
});

test("TV player: uncapped live at 0 and capped live resume skip HEAD completely", async () => {
  const movie = { id: "m1", title: "No HEAD Cases", year: 2024, playable: true, durationSec: 3600 };
  let capped = false;
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [movie], continueWatching: [], watchlist: [] };
        if (p === "/api/movie/m1") {
          return {
            movieId: "m1",
            delivery: "hls",
            audioTracks: [{ id: "a0", label: "English · TrueHD", language: "eng", codec: "TrueHD Atmos", delivered: "aac", default: true }],
            subtitleTracks: [],
            playback: capped
              ? { mode: "transcoded", container: "MKV", videoCodec: "HEVC", capped: { maxBitrateMbps: 20 } }
              : { mode: "compatible", container: "MKV", videoCodec: "HEVC" },
          };
        }
        if (p === "/api/stream/m1") return { token: "tok1" };
        return { ok: true };
      },
    }
  );
  await app.advance(10);

  const { L } = app;
  const opens = [];
  const headCalls = [];
  L.hasNativePlayer = () => true;
  L.createEngine = () => ({
    open(url, at, opts) { opens.push({ url, at, opts }); return Promise.resolve(); },
    duration() { return 3600; },
    play() {},
    pause() {},
    seek: () => Promise.resolve(true),
    selectAudio: () => true,
    suspend() {},
    restore() { return true; },
    destroy() {},
  });
  L.api.headHeader = async (url, headerName) => {
    headCalls.push({ url, headerName });
    return "0";
  };

  // Uncapped live start at 0 -> no HEAD.
  L.player.open(movie, 0);
  await app.flushMicrotasks();
  assert.equal(headCalls.length, 0, "start at 0 must not send HEAD");
  assert.equal(opens.length, 1);
  assert.equal(opens[0].url, PC + "/s/tok1/live/m1.ts?audio=a0&start=0.000");
  L.player.close();

  // Capped live resume at 80 -> no HEAD.
  capped = true;
  if (typeof L.api.clearMovieCache === "function") L.api.clearMovieCache();
  L.player.open(movie, 80);
  await app.flushMicrotasks();
  assert.equal(headCalls.length, 0, "capped live resume must not send HEAD");
  assert.equal(opens.length, 2);
  assert.equal(opens[1].url, PC + "/s/tok1/live/m1.ts?audio=a0&start=80.000");
  L.player.close();
});

test("TV player: uncapped live resume falls back cleanly when HEAD fails, omits header, or is superseded", async () => {
  const movie = { id: "m1", title: "Fallback MKV", year: 2024, playable: true, durationSec: 3600 };
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc", lastUsedAt: 2 }], activeServer: PC },
    {
      [PC]: (p) => {
        if (p === "/api/session") return { paired: true, role: "player", deviceName: "Samsung TV", hostName: "PC" };
        if (p === "/api/library") return { movies: [movie], continueWatching: [], watchlist: [] };
        if (p === "/api/movie/m1") {
          return {
            movieId: "m1",
            delivery: "hls",
            audioTracks: [{ id: "a0", label: "English · TrueHD", language: "eng", codec: "TrueHD Atmos", delivered: "aac", default: true }],
            subtitleTracks: [],
            playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC" },
          };
        }
        if (p === "/api/stream/m1") return { token: "tok1" };
        return { ok: true };
      },
    }
  );
  await app.advance(10);

  const { L } = app;
  const opens = [];
  let listener;
  L.hasNativePlayer = () => true;
  L.createEngine = (events) => {
    listener = events;
    return {
      open(url, at, opts) { opens.push({ url, at, opts }); return Promise.resolve(); },
      duration() { return 3600; },
      play() {},
      pause() {},
      seek: () => Promise.resolve(true),
      selectAudio: () => true,
      suspend() {},
      restore() { return true; },
      destroy() {},
    };
  };

  // Case 1: headHeader returns null (header absent / HTTP error)
  L.api.headHeader = async () => null;
  L.player.open(movie, 90);
  await app.flushMicrotasks();
  assert.equal(opens.length, 1);
  listener.time(3);
  await app.flushMicrotasks();
  assert.equal(app.byId("timeNow").textContent, "1:33", "falls back to requested startSec when header is null");

  // Case 2: headHeader rejects unexpectedly
  L.api.headHeader = async () => { throw new Error("boom"); };
  L.player.command({ type: "seek", positionSec: 150 });
  await app.flushMicrotasks();
  assert.equal(opens.length, 2);
  listener.time(2);
  await app.flushMicrotasks();
  assert.equal(app.byId("timeNow").textContent, "2:32", "falls back to requested startSec on rejection");

  // Case 3: stale HEAD resolution after close() does not open engine
  let resolveStale;
  L.api.headHeader = () => new Promise((r) => { resolveStale = r; });
  L.player.command({ type: "seek", positionSec: 210 });
  await app.flushMicrotasks();
  assert.equal(opens.length, 2, "engine.open waits for HEAD");
  L.player.close();
  resolveStale("206.000");
  await app.flushMicrotasks();
  assert.equal(opens.length, 2, "stale HEAD resolution after close must not open engine");
});

test("TV engine: claiming an in-flight preprepareAvplay resolves once prepareAsync finishes", async () => {
  let prepareSuccess = null;
  let playCalls = 0;
  let openCalls = 0;
  const avplay = {
    open() { openCalls += 1; },
    setListener() {},
    setDisplayRect() {},
    setDisplayMethod() {},
    setStreamingProperty() {},
    setBufferingParam() {},
    prepareAsync(onOk) { prepareSuccess = onOk; },
    play() { playCalls += 1; },
    stop() {},
    close() {},
    getDuration() { return 600000; },
    getCurrentTime() { return 0; },
  };
  const ctx = {
    window: { webapis: { avplay }, innerWidth: 1920, innerHeight: 1080 },
    document: { addEventListener() {}, getElementById() { return { classList: { add() {}, remove() {} } }; }, hidden: false },
    setTimeout,
    clearTimeout,
    Promise,
    Math,
    Error,
    Lumex: {},
  };
  ctx.window.Lumex = ctx.Lumex;
  vm.runInNewContext(fs.readFileSync(path.join(TV_DIR, "js", "engine.js"), "utf8"), ctx, { filename: "engine.js" });

  const url = "http://192.168.1.10:47100/s/tok/live/m1.ts?start=142.700";
  ctx.Lumex.preprepareAvplay(url, 0, { uhd: true });
  assert.equal(openCalls, 1);
  assert.equal(typeof prepareSuccess, "function");

  // User presses Play while AVPlay is still in prepareAsync ("preparing" state).
  const engine = ctx.Lumex.createEngine({
    time() {}, duration() {}, buffering() {}, playing() {}, paused() {}, ended() {}, error() {},
  });
  const openPromise = engine.open(url, 0, { uhd: true });
  // Now AVPlay finishes preparing; claiming must not have dropped the callback.
  prepareSuccess();
  await openPromise;
  assert.equal(openCalls, 1, "reused the pre-prepared AVPlay instance without reopening");
  assert.equal(playCalls, 1, "started playback once prepareAsync resolved");
});

test("Tizen deploy helper parses sdb devices and reconnects stale SDB targets", async () => {
  const { pathToFileURL } = require("node:url");
  const tizenLaunch = await import(pathToFileURL(path.resolve(__dirname, "../scripts/tizen-launch.mjs")).href);
  const { parseSdbDevice, prepareTvForInstall } = tizenLaunch;
  const serial = "192.168.1.213:26101";

  // Parsing edge cases.
  assert.deepEqual(
    parseSdbDevice(`List of devices attached\n${serial}\tdevice\tUE55MU6195\n`, serial),
    { serial, state: "device", target: "UE55MU6195", ready: true }
  );
  assert.deepEqual(
    parseSdbDevice(`List of devices attached\n${serial}\toffline\t<unknown>\n`, serial),
    { serial, state: "offline", target: "<unknown>", ready: false }
  );
  assert.deepEqual(
    parseSdbDevice(`List of devices attached\n${serial}\toffline\n`, serial),
    { serial, state: "offline", target: null, ready: false }
  );
  assert.deepEqual(
    parseSdbDevice(`List of devices attached\n${serial}\tdevice\t<unknown>\n`, serial),
    { serial, state: "device", target: "<unknown>", ready: false }
  );
  assert.equal(parseSdbDevice(`List of devices attached\n192.168.1.21:26101\tdevice\tOtherTV\n`, serial), null);

  // Scenario A: stale offline entry ("is already connected") -> disconnect + reconnect recovers.
  {
    const calls = [];
    let reconnected = false;
    const sdbRun = (args) => {
      calls.push(args.join(" "));
      if (args[0] === "connect") return reconnected ? `connected to ${serial}\n` : `${serial} is already connected\n`;
      if (args[0] === "disconnect") { reconnected = true; return `disconnected ${serial}\n`; }
      if (args[0] === "devices") {
        return reconnected
          ? `List of devices attached\n${serial}\tdevice\tUE55MU6195\n`
          : `List of devices attached\n${serial}\toffline\t<unknown>\n`;
      }
      if (args[4] === "applist") return "'Lumex'\t'LumexTvApp.Lumex'\n";
      if (args[4] === "kill") return "Pkgid: LumexTvApp is Terminated\nspend time for pkgcmd is [12]ms\n";
      throw new Error("unexpected: " + args.join(" "));
    };
    const target = prepareTvForInstall(sdbRun, serial, "LumexTvApp.Lumex");
    assert.equal(target, "UE55MU6195");
    assert.deepEqual(calls, [
      `connect ${serial}`,
      "devices",
      `disconnect ${serial}`,
      `connect ${serial}`,
      "devices",
      `-s ${serial} shell 0 applist`,
      `-s ${serial} shell 0 kill LumexTvApp`,
    ]);
  }

  // Scenario B: stale half-open socket reads "device" but shell fails with "error: target not found" -> reconnect + retry recovers.
  {
    const calls = [];
    let shellAttempts = 0;
    const sdbRun = (args) => {
      calls.push(args.join(" "));
      if (args[0] === "connect") return `${serial} is already connected\n`;
      if (args[0] === "disconnect") return `disconnected ${serial}\n`;
      if (args[0] === "devices") return `List of devices attached\n${serial}\tdevice\tUE55MU6195\n`;
      if (args[4] === "applist") {
        shellAttempts += 1;
        if (shellAttempts === 1) {
          const err = new Error("Command failed");
          err.status = 1;
          err.stderr = "error: target not found\n";
          throw err;
        }
        return "'Lumex'\t'LumexTvApp.Lumex'\n";
      }
      if (args[4] === "kill") return "Pkgid: LumexTvApp is already Terminated\n";
      throw new Error("unexpected: " + args.join(" "));
    };
    const target = prepareTvForInstall(sdbRun, serial, "LumexTvApp.Lumex");
    assert.equal(target, "UE55MU6195");
    assert.deepEqual(calls, [
      `connect ${serial}`,
      "devices",
      `-s ${serial} shell 0 applist`,
      `disconnect ${serial}`,
      `connect ${serial}`,
      "devices",
      `-s ${serial} shell 0 applist`,
      `-s ${serial} shell 0 kill LumexTvApp`,
    ]);
  }

  // Unreachable TV after reconnect reports a clear message instead of crashing with target not found.
  {
    const sdbRun = (args) => {
      if (args[0] === "connect") return `${serial} is already connected\n`;
      if (args[0] === "disconnect") return `disconnected ${serial}\n`;
      if (args[0] === "devices") return `List of devices attached\n${serial}\toffline\t<unknown>\n`;
      throw new Error("should not run shell when offline");
    };
    assert.throws(
      () => prepareTvForInstall(sdbRun, serial, "LumexTvApp.Lumex"),
      /showed up as "offline" \(<unknown>\) in "sdb devices".*sdb kill-server/
    );
  }
});


test("TV Up Next waits for episode readiness, cancels promptly, and hands warm media off", async () => {
  const first = { id: "ep1", title: "First", durationSec: 3600, playable: true };
  const next = { id: "ep2", title: "Next", durationSec: 3600, playable: true };
  let resolvePrefetch;
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc" }], activeServer: PC },
    { [PC]: (path, body) => {
      if (path === "/api/prefetch") {
        if (body.cancel) return { ok: true };
        return new Promise((resolve) => { resolvePrefetch = resolve; });
      }
      if (path.startsWith("/api/movie/")) return { delivery: "original", audioTracks: [], subtitleTracks: [] };
      if (path.startsWith("/api/stream/")) return { token: "token" };
      return sharingHost("PC", [first, next])(path);
    } }
  );
  await app.advance(10);
  let listener;
  let engines = 0;
  let warmCalls = 0;
  const warmMovie = app.L.api.warmMovie;
  app.L.api.warmMovie = (id) => {
    warmCalls += 1;
    return warmMovie(id);
  };
  const createEngine = app.L.createEngine;
  app.L.createEngine = (events) => {
    listener = events;
    engines += 1;
    return createEngine();
  };
  const prefetches = () => app.requests.filter((r) => r.path === "/api/prefetch" && r.body.movieId === next.id);
  const movieRequests = () => app.requests.filter((r) => r.path === "/api/movie/ep2");
  const openFirst = async () => {
    app.L.player.open(first, 0, null, (movie) => movie === first ? next : null);
    await app.flushMicrotasks();
    listener.time(3595);
    await app.flushMicrotasks();
  };

  await openFirst();
  assert.equal(app.byId("upNext").hidden, false);
  assert.equal(prefetches().length, 0);
  assert.equal(app.requests.filter((r) => r.path === "/api/stream/ep2").length, 1);
  listener.ended();
  await app.flushMicrotasks();
  assert.equal(prefetches()[0].body.reason, "episode");
  assert.equal(engines, 1);
  assert.equal(movieRequests().length, 0, "metadata waits for the RAM fill");
  app.byId("upNextCancel").click();
  await app.flushMicrotasks();
  assert.equal(prefetches()[1].body.cancel, true, "cancel arrives while the POST is pending");
  assert.equal(prefetches()[1].body.reason, "episode");
  assert.equal(prefetches()[1].server, PC);
  resolvePrefetch({ ok: true, ready: true });
  await app.flushMicrotasks();
  assert.equal(movieRequests().length, 0, "late readiness cannot warm an abandoned episode");

  await openFirst();
  listener.ended();
  await app.flushMicrotasks();
  resolvePrefetch({ ok: true, ready: false });
  await app.flushMicrotasks();
  assert.equal(movieRequests().length, 0, "a skipped fill cannot trigger metadata warming");

  const beforeClose = prefetches().length;
  app.L.player.close();
  await app.flushMicrotasks();
  assert.equal(prefetches().length, beforeClose, "a refused fill sends no cancellation");
  await openFirst();
  listener.ended();
  await app.flushMicrotasks();
  const oldListener = listener;
  const beforePlay = prefetches().length;
  app.byId("upNextPlay").click();
  await app.flushMicrotasks();
  assert.equal(app.L.player.movieId, next.id);
  assert.equal(engines, 4, "Play starts while the POST is pending");
  assert.equal(prefetches().length, beforePlay, "handoff sends no cancellation");
  resolvePrefetch({ ok: true, ready: true });
  await app.flushMicrotasks();
  oldListener.ended();
  assert.equal(warmCalls, 0, "handoff invalidates late readiness");
  assert.equal(engines, 4);
  assert.equal(movieRequests().length, 1);
  app.L.player.close();
  app.L.api.clearMovieCache();

  await openFirst();
  listener.ended();
  await app.flushMicrotasks();
  resolvePrefetch({ ok: true, ready: true });
  await app.flushMicrotasks();
  assert.equal(warmCalls, 1);
  assert.equal(movieRequests().length, 2, "readiness warms metadata during the countdown");
  const beforeWarmHandoff = prefetches().length;
  const tokensBeforeHandoff = app.requests.filter((r) => r.path === "/api/stream/ep2").length;
  app.byId("upNextPlay").click();
  await app.flushMicrotasks();
  assert.equal(app.L.player.movieId, next.id);
  assert.equal(engines, 6);
  assert.equal(prefetches().length, beforeWarmHandoff);
  assert.equal(movieRequests().length, 2, "Play reuses warmed metadata");
  assert.equal(app.requests.filter((r) => r.path === "/api/stream/ep2").length, tokensBeforeHandoff);
  app.L.player.close();
});


test("TV movie cache waits for pending track changes before replay", async () => {
  let track = "original";
  let release;
  const host = sharingHost("PC", []);
  const app = createMultiHostAppHarness(
    { hosts: [{ server: PC, credential: "pc" }], activeServer: PC },
    { [PC]: (path, body) => {
      if (path === "/api/movie/m1") return { audioTrackId: track };
      if (path === "/api/tracks") return new Promise((resolve) => {
        release = () => {
          track = body.audioTrackId;
          resolve({ ok: true });
        };
      });
      return host(path);
    } }
  );
  await app.advance(10);
  assert.equal((await app.L.api.movie("m1")).audioTrackId, "original");
  const save = app.L.api.saveTracks("m1", { audioTrackId: "alternate" });
  const replay = app.L.api.movie("m1");
  await app.flushMicrotasks();
  assert.equal(app.requests.filter((r) => r.path === "/api/movie/m1").length, 1);
  release();
  await save;
  assert.equal((await replay).audioTrackId, "alternate");
});
