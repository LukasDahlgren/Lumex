// Local TLS only. No router, public DNS, real account or Drive access.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import net from "node:net";
import { once } from "node:events";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { buildConfig } from "../../gateway/src/config.mjs";
import { startGateway } from "../../gateway/src/server.mjs";
import { signContext } from "../../gateway/src/proof.mjs";
import { CHEAP_ARGON2, EDGE_KEY, HOST, MANAGEMENT_KEY, ORIGIN, PASSWORD, SERVICE_KEY, request, tempDir } from "../../gateway/test/helpers.mjs";

const require = createRequire(import.meta.url);
const dist = process.env.LUMEX_TEST_DIST || path.resolve(import.meta.dirname, "../dist");
const main = name => require(path.join(dist, "main/web-share-" + name + ".js"));
const { listenViewer } = main("viewer-server");
const { createPlaybackLimiters } = main("playback-bandwidth");
const { prioritizePlayback } = require(path.join(dist, "main", "playback-bandwidth.js"));
const { createWebShareManagementClient } = main("management");
const pagesDir = path.join(dist, "web-share");
const movie = { id: "fixture", title: "Test", playable: true, delivery: "original", watched: true, resumeSec: 42 };
const media = Buffer.from("0123456789");
const open = async () => ({ size: media.length, contentType: "video/mp4",
  createStream: (first, last) => Readable.from([media.subarray(first, last + 1)]) });

async function stack(t) {
  const stateDir = tempDir();
  const cancelled = [];
  const handedOff = [];
  const progress = [];
  const played = [];
  const favorites = new Set();
  const watchlist = new Set();
  const host = await listenViewer({
    key: SERVICE_KEY, port: 0, pagesDir, limiters: createPlaybackLimiters(),
    setFavorite: (id, on) => { on ? favorites.add(id) : favorites.delete(id); return true; },
    setWatchlist: (id, on) => { on ? watchlist.add(id) : watchlist.delete(id); return true; },
    cancelClient: id => cancelled.push(id),
    handOffClient: (id, owner) => handedOff.push([id, owner]),
    onViewerProgress: (...args) => progress.push(args),
    onViewerPlayed: id => played.push(id),
    catalog: {
      library: async () => ({ movies: [{ ...movie, favorite: favorites.has(movie.id), inWatchlist: watchlist.has(movie.id) }], continueWatching: [movie.id], watchlist: [...watchlist] }),
      isShared: id => id === movie.id, isMoviePlayable: () => true,
      openMedia: open, openOriginal: open,
      copies: () => [{ kind: "1080p", size: media.length }],
      openCopy: async (id, kind) => kind === "1080p"
        ? { ...await open(), filename: 'Léon "The" Pro (1080p).mp4', version: "v1" } : null,
      openPoster: async () => ({ contentType: "image/png", data: Buffer.from("poster") }),
      openArt: async () => ({ contentType: "image/png", data: Buffer.from("art") }),
      streaming: {
        hls: async () => ({ contentType: "application/vnd.apple.mpegurl", body: Buffer.from("#EXTM3U") }),
        subtitle: async () => ({ contentType: "text/vtt", body: Buffer.from("WEBVTT") }),
      },
    },
  });
  t.after(() => { host.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  const config = buildConfig({ hosts: [HOST], stateDir, edgeKey: EDGE_KEY, serviceKey: SERVICE_KEY,
    managementKey: MANAGEMENT_KEY, loginDir: pagesDir, listenPort: 0, managementPort: 0,
    backendPort: host.port, argon2: CHEAP_ARGON2 });
  const gw = await startGateway(config);
  t.after(() => gw.close());
  const key = path.join(stateDir, "management-key.txt");
  fs.writeFileSync(key, MANAGEMENT_KEY, { mode: 0o600 });
  const management = createWebShareManagementClient({ port: gw.managementServer.address().port,
    env: { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: key } });
  assert.equal((await management.setPassword(PASSWORD)).ok, true);
  return { stateDir, host, management, port: gw.publicServer.address().port, cancelled, handedOff, progress, played };
}

async function login(send) {
  const page = await send({ path: "/login" });
  assert.equal(page.status, 200);
  const challenge = /name="csrfToken" value="([^"]+)"/.exec(page.body)[1];
  const result = await send({ path: "/login", method: "POST", headers: { origin: ORIGIN, "x-lumex-csrf": challenge },
    json: { password: PASSWORD, rememberDevice: true } });
  assert.equal(result.status, 200, result.body);
  return { origin: ORIGIN, "x-lumex-csrf": result.json.session.csrfToken };
}

test("a phone downloads a smaller copy through the gateway and can continue a paused download", async t => {
  const { port } = await stack(t);
  const jar = new Map();
  const send = (options) => request(port, { jar, path: "/api/download/fixture/1080p", ...options });
  assert.equal((await send({})).status, 401);
  await login(options => request(port, { jar, ...options }));
  // What a tapped link sends: a browser navigation.
  const whole = await send({ headers: { "sec-fetch-dest": "document" } });
  assert.deepEqual([whole.status, whole.body, whole.headers["content-type"]], [200, media.toString(), "video/mp4"]);
  assert.equal(whole.headers["content-disposition"],
    `attachment; filename="L_on _The_ Pro (1080p).mp4"; filename*=UTF-8''L%C3%A9on%20%22The%22%20Pro%20%281080p%29.mp4`);
  const { etag } = whole.headers;
  const rest = await send({ headers: { range: "bytes=4-", "if-range": etag } });
  assert.deepEqual([rest.status, rest.body, rest.headers["content-range"]], [206, "456789", "bytes 4-9/10"]);
  const replaced = await send({ headers: { range: "bytes=4-", "if-range": '"older"' } });
  assert.deepEqual([replaced.status, replaced.body], [200, media.toString()], "another version starts over");
  assert.equal((await send({ headers: { range: "bytes=99-" } })).status, 416);
  const head = await send({ method: "HEAD" });
  assert.deepEqual([head.status, head.headers["content-length"], head.body], [200, "10", ""]);
  assert.equal((await send({ path: "/api/download/fixture/4k" })).status, 404);
  assert.equal((await send({ path: "/api/download/other/1080p" })).status, 404);
  assert.equal((await send({ path: "/api/download/fixture/original" })).status, 404);
});

test("a browser keeps player files and posters, and asks again instead of downloading", async t => {
  const { port } = await stack(t);
  const jar = new Map();
  const send = (path, headers) => request(port, { jar, path, headers });
  await login(options => request(port, { jar, ...options }));
  for (const [path, rule] of [["/assets/app-ui/app.js", "private, no-cache"], ["/assets/fonts/Inter.ttf", "private, no-cache"],
    ["/api/poster/fixture", "private, max-age=3600"], ["/api/art/fixture/logo", "private, max-age=3600"]]) {
    const first = await send(path);
    assert.deepEqual([first.status, first.headers["cache-control"]], [200, rule], path);
    const again = await send(path, { "if-none-match": first.headers.etag });
    assert.deepEqual([again.status, again.body, again.headers["cache-control"]], [304, "", rule], path);
    assert.equal((await send(path, { "if-none-match": '"older"' })).status, 200, path);
  }
  for (const path of ["/", "/player", "/api/library", "/api/session", "/api/stream/fixture"]) {
    assert.equal((await send(path)).headers["cache-control"], "no-store", path);
  }
});

test("gateway, management and host enforce viewer ownership and revoke active playback", async t => {
  const { host, port, management, cancelled, handedOff, progress } = await stack(t);
  const jar = new Map();
  const send = options => request(port, { jar, ...options });
  assert.equal((await send({ path: "/api/library" })).status, 401);
  const headers = await login(send);
  const token = async () => (await send({ path: "/api/stream/fixture" })).json.token;
  const a = await token();
  const b = await token();
  assert.ok(a && b && a !== b);
  assert.ok(await token() && await token(), "four streams fit at once (maxStreams)");
  assert.equal((await send({ path: "/api/stream/fixture" })).status, 429);
  const second = new Map();
  await login(opts => request(port, { jar: second, ...opts }));
  const mediaPath = "/s/" + a + "/media/fixture";
  assert.equal((await send({ path: mediaPath, jar: second })).status, 403);
  const head = await send({ path: mediaPath, method: "HEAD", headers: { range: "bytes=2-5" } });
  assert.equal(head.status, 206);
  assert.equal(head.headers["content-length"], "4");
  assert.equal(head.body, "");
  const range = await send({ path: mediaPath, headers: { range: "bytes=2-5" } });
  assert.equal(range.status, 206);
  assert.equal(range.body, "2345");
  assert.equal((await send({ path: mediaPath, headers: { range: "bytes=999-" } })).status, 416);
  assert.equal((await send({ path: "/s/" + a + "/subs/fixture/s1.vtt" })).body, "WEBVTT");
  const playlist = id => send({ path: "/s/" + id + "/hls/fixture/master.m3u8?video=h264" });
  assert.equal((await playlist(a)).body, "#EXTM3U");
  assert.equal((await send({ path: "/s/" + a + "/hls/fixture/master.m3u8?video=h264", headers: {range: "bytes=0-"} })).status, 200);
  assert.equal((await send({ path: "/s/" + a + "/hls/fixture/master.m3u8?start=0.000&audio=a0&video=h264&videoReason=hdr" })).status, 200);
  assert.equal((await playlist(b)).status, 429);
  // Switching back to the original stream frees the single transcode slot; switching up again needs it.
  assert.equal((await send({ path: "/s/" + a + "/hls/fixture/master.m3u8?quality=original" })).status, 200);
  // Custom bitrate ceilings (e.g. 4K capped at 40 Mbps) also claim the single transcode slot.
  assert.equal((await send({ path: "/s/" + b + "/hls/fixture/master.m3u8?quality=40mbps" })).status, 200);
  assert.equal((await playlist(a)).status, 429);
  assert.equal((await send({ path: "/s/" + b + "/hls/fixture/master.m3u8?quality=original" })).status, 200);
  assert.equal((await playlist(b)).status, 200);
  assert.equal((await playlist(a)).status, 429);
  assert.equal((await send({ path: "/s/" + b + "/hls/fixture/master.m3u8?quality=auto" })).status, 200);
  assert.equal((await playlist(b)).status, 200);
  const file = "/s/" + b + "/file/fixture";
  assert.equal((await send({ path: file, method: "HEAD" })).status, 200);
  assert.equal((await playlist(a)).status, 429);
  assert.equal((await send({ path: file, headers: { range: "bytes=0-2" } })).status, 206);
  assert.ok(cancelled.includes(b));
  assert.equal((await playlist(a)).status, 200);
  const report = { token: a, stop: false, positionSec: 92, durationSec: 600, status: "paused" };
  const save = json => send({ path: "/api/playback", method: "POST", headers, json });
  assert.equal((await save({ ...report, movieId: "other" })).status, 400);
  assert.equal((await save({ ...report, positionSec: -1 })).status, 400);
  assert.equal((await save(report)).status, 200);
  assert.deepEqual(progress, [["fixture", a, 92, 600, "paused", false]]);
  for (const stop of [false, true]) {
    assert.equal((await send({ path: "/api/playback", method: "POST", headers, json: { token: a, stop } })).status, 200);
  }
  // An explicit release hands the pipeline to the same viewer session (the host keeps preload-sized ones).
  assert.ok(!cancelled.includes(a));
  assert.equal(handedOff.length, 1);
  assert.equal(handedOff[0][0], a);
  assert.match(handedOff[0][1], /\S/);
  assert.equal((await playlist(b)).status, 200);
  assert.ok(await token());
  assert.equal((await management.getManagementState(true)).sessions.length, 2);
  assert.ok((await management.revokeAll()).ok);
  for (let n = 0; n < 50 && !cancelled.includes(b); n++) await delay(10);
  assert.ok(cancelled.includes(b));
  assert.equal((await send({ path: "/api/library" })).status, 401);

  const target = "/api/favorite";
  const method = "POST";
  const body = JSON.stringify({ movieId: "fixture", on: true });
  const proof = signContext(SERVICE_KEY, { method, target, body,
    session: { sessionId: "a".repeat(32), profileId: "shared", role: "viewer" }, expiresAtMs: Date.now()+60000 }, Date.now()+1);
  const direct = (payload, signed) => request(host.port, { edge: false, method, path: target, body: payload,
    headers: { host: "127.0.0.1:" + host.port, "content-type": "application/json", ...signed } });
  assert.equal((await direct(body, {})).status, 403);
  assert.equal((await direct(body.replace("true","false"), proof)).status, 403);
  assert.equal((await direct(body, proof)).status, 200);
  assert.equal((await direct(body, proof)).status, 403);
});

test("viewer buffering gates downloads per token and only playing marks a movie played", async t => {
  const { host, port, management, cancelled, played } = await stack(t);
  const jar = new Map();
  const send = options => request(port, { jar, ...options });
  const headers = await login(send);
  const acquire = async () => {
    const result = await send({ path: "/api/stream/fixture" });
    assert.equal(result.status, 200);
    return result.json;
  };
  const report = async (token, fields) => {
    const response = await send({ path: "/api/playback", method: "POST", headers, json: { token, stop: false, ...fields } });
    assert.equal(response.status, 200);
  };
  const isDownloadHeld = async () => {
    let pulled = false;
    const body = new ReadableStream({ pull(controller) {
      pulled = true;
      controller.close();
    } }, { highWaterMark: 0 });
    const reader = prioritizePlayback(body, new AbortController().signal).getReader();
    const read = reader.read();
    await new Promise(resolve => setImmediate(resolve));
    await reader.cancel();
    await read;
    return !pulled;
  };

  const { token: a } = await acquire();
  const { token: b } = await acquire();
  assert.equal(await isDownloadHeld(), false);
  const started = token => host.snapshot().playbacks.find(p => p.playbackId === token).playerStarted;
  assert.equal(started(a), false, "a token nobody has played is a preload");
  assert.deepEqual(played, []);
  await report(a, { status: "buffering" });
  assert.equal(started(a), true, "the first player report turns it into a stream");
  assert.equal(started(b), false);
  await report(b, { status: "buffering", reportSeq: 1 });
  assert.equal(await isDownloadHeld(), true);
  assert.deepEqual(played, []);
  await report(a, { status: "playing" });
  await report(a, { status: "playing", positionSec: 1, durationSec: 10 });
  assert.deepEqual(played, ["fixture"]);
  assert.equal(await isDownloadHeld(), true);
  await report(b, { status: "paused", reportSeq: 3 });
  await report(b, { status: "buffering", reportSeq: 2 });
  assert.equal(await isDownloadHeld(), false);
  await report(a, { status: "buffering" });
  await report(a, { stop: true });
  assert.equal(await isDownloadHeld(), false);
  await report(b, { status: "buffering", reportSeq: 4 });
  assert.equal(host.stopPlayback(b), true);
  assert.equal(await isDownloadHeld(), false);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { token: c, idleTimeoutSec } = await acquire();
  const staleMs = idleTimeoutSec * 1000;
  await report(c, { status: "buffering" });
  t.mock.timers.tick(staleMs / 2);
  await report(c, { status: "buffering" });
  t.mock.timers.tick(staleMs / 2);
  assert.equal(await isDownloadHeld(), true);
  await report(c, {}); // Renew admission without refreshing the separate buffering timeout.
  t.mock.timers.tick(staleMs / 2);
  assert.equal(host.snapshot().playbacks.length, 1);
  assert.equal(await isDownloadHeld(), false);
  await report(c, { status: "buffering" });
  assert.equal(await isDownloadHeld(), true);
  t.mock.timers.reset();
  assert.ok((await management.revokeAll()).ok);
  for (let n = 0; n < 50 && !cancelled.includes(c); n++) await delay(10);
  assert.ok(cancelled.includes(c));
  assert.equal(await isDownloadHeld(), false);
});

const tlsAvailable = ["caddy", "openssl"].every(bin => spawnSync(bin, ["version"]).status === 0);
test("real Caddy TLS through the gateway to the browser listener", { skip: !tlsAvailable }, async t => {
  const { stateDir, port } = await stack(t);
  const key = path.join(stateDir, "key.pem");
  const cert = path.join(stateDir, "cert.pem");
  execFileSync("openssl", ["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
    "-nodes","-days","1","-subj","/CN="+HOST,"-addext","subjectAltName=DNS:"+HOST,"-keyout",key,"-out",cert], { stdio: "ignore" });
  const probe = net.createServer().listen(Number(process.env.LUMEX_TEST_HTTPS_PORT || 0), "127.0.0.1");
  await once(probe, "listening");
  const tlsPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn("caddy", ["run","--adapter","caddyfile","--config",
    path.resolve(import.meta.dirname, "../../deploy/windows/web-share/caddy/Caddyfile.staging.template")], {
    stdio: "ignore", env: { ...process.env, LUMEX_BIND_ADDRESS: "127.0.0.1", LUMEX_WEB_SHARE_HOST: HOST,
      LUMEX_HTTPS_PORT: String(tlsPort), LUMEX_GATEWAY_UPSTREAM: "127.0.0.1:" + port, LUMEX_EDGE_KEY: EDGE_KEY,
      LUMEX_TLS_CERT_FILE: cert, LUMEX_TLS_KEY_FILE: key, LUMEX_LOG_DIR: stateDir,
      XDG_DATA_HOME: stateDir, XDG_CONFIG_HOME: stateDir },
  });
  // Stop Caddy before stack() removes its state directory: hooks run in registration
  // order, and Windows cannot delete a directory while Caddy holds its access log open.
  try {
    const jar = new Map();
    const send = ({ path, method = "GET", headers = {}, json }) => new Promise((resolve, reject) => {
      const body = json && JSON.stringify(json);
      const req = https.request({ host: "127.0.0.1", port: tlsPort, servername: HOST, ca: fs.readFileSync(cert),
        method, path, agent: false, headers: { host: HOST, ...headers, cookie: [...jar.values()].join("; "),
          ...(body && { "content-type": "application/json", "content-length": Buffer.byteLength(body) }) } }, res => {
        for (const c of res.headers["set-cookie"] || []) {
          const name = c.split("=")[0];
          if (c.includes("Max-Age=0")) jar.delete(name);
          else jar.set(name, c.split(";")[0]);
        }
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, headers: res.headers, body: text,
            json: res.headers["content-type"]?.includes("json") ? JSON.parse(text) : null });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
    for (let i=0; i<100; i++) {
      try { await send({ path: "/" }); break; }
      catch (err) { if (err.code !== "ECONNREFUSED" || child.exitCode !== null || i === 99) throw err; await delay(30); }
    }
    const headers = await login(send);
    assert.equal((await send({path: "/"})).status, 200);
    assert.equal((await send({path: "/assets/app-ui/app.js"})).status, 200);
    // A module copied into the build but missing from the viewer allowlist breaks the entire player.
    const player = await send({ path: "/assets/player.js" });
    assert.equal(player.status, 200);
    const imports = [...player.body.matchAll(/\bfrom\s+["']((?:\.\/|\/assets\/)[^"']+\.js)["']/g)];
    assert.ok(imports.length > 0);
    for (const [, specifier] of imports) {
      const asset = new URL(specifier, ORIGIN + "/assets/player.js").pathname;
      assert.equal((await send({ path: asset })).status, 200, asset);
    }
    assert.equal((await send({path: "/player?movieId=fixture"})).headers["x-frame-options"], "SAMEORIGIN");
    assert.equal((await send({path: "/api/transfers"})).status, 404);
    assert.equal((await send({path: "/api/watchlist", method: "POST", headers, json: { movieId: "fixture", on: true } })).status, 200);
    const lib = (await send({path: "/api/library"})).json;
    assert.deepEqual(lib.watchlist, ["fixture"]);
    assert.equal(lib.movies[0].resumeSec, 42);
    assert.equal(lib.movies[0].watched, true);
    assert.deepEqual(lib.continueWatching, ["fixture"]);
    const { token } = (await send({path: "/api/stream/fixture"})).json;
    const stream = await send({path: "/s/" + token + "/file/fixture", headers: { range: "bytes=3-5" }});
    assert.equal(stream.status, 206);
    assert.equal(stream.body, "345");
    assert.equal((await send({ path: "/api/playback", method:"POST", headers, json:{ token, stop:true } })).status, 200);
  } finally {
    if (child.exitCode === null) { child.kill(); await once(child, "exit"); }
  }
});
