const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { forgetRclone, freshRclone } = require("./helpers/fresh-rclone.cjs");
const { waitFor } = require("./helpers/wait-for.cjs");
const { Duplex, PassThrough } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { WindowsMediaBroker } = require(path.join(dist, "main/windows-media-broker.js"));
const { matroskaCuesOffset } = require(path.join(dist, "main/matroska.js"));

function createPipePair() {
  const toBroker = new PassThrough();
  const fromBroker = new PassThrough();
  const brokerSide = new Duplex({
    read() {},
    write(chunk, encoding, cb) { fromBroker.write(chunk, encoding, cb); },
    final(cb) { fromBroker.end(cb); },
  });
  toBroker.on("data", (chunk) => brokerSide.push(chunk));
  toBroker.on("end", () => brokerSide.push(null));
  brokerSide.on("close", () => { toBroker.destroy(); fromBroker.destroy(); });

  let pending = Buffer.alloc(0);
  const waiters = [];
  const flush = () => {
    while (waiters.length && pending.length >= waiters[0].size) {
      const { size, resolve } = waiters.shift();
      const out = pending.subarray(0, size);
      pending = pending.subarray(size);
      resolve(out);
    }
  };
  fromBroker.on("data", (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    flush();
  });
  const readExact = (size) => new Promise((resolve, reject) => {
    if (pending.length >= size) {
      const out = pending.subarray(0, size);
      pending = pending.subarray(size);
      resolve(out);
      return;
    }
    const onClose = () => reject(new Error("Broker pipe closed"));
    fromBroker.once("close", onClose);
    waiters.push({
      size,
      resolve: (buf) => { fromBroker.off("close", onClose); resolve(buf); },
    });
  });

  const request = async (id, length, offset) => {
    const req = Buffer.alloc(16);
    req.writeUInt32LE(id, 0);
    req.writeUInt32LE(length, 4);
    req.writeBigUInt64LE(BigInt(offset), 8);
    toBroker.write(req);
    const header = await readExact(8);
    const result = Number(header.readBigInt64LE(0));
    if (length === 0 || result <= 0) return { result, data: Buffer.alloc(0) };
    return { result, data: await readExact(result) };
  };

  return { brokerSide, request };
}

function mkvPayload(size) {
  const payload = Buffer.alloc(size);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  // EBML signature and a "matroska" DocType, as the header check requires.
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...Buffer.from("matroska")]).copy(payload);
  return payload;
}

function rangeServer(payload, ranges) {
  return http.createServer((req, res) => {
    const start = Number(/^bytes=(\d+)-$/.exec(String(req.headers.range || ""))[1]);
    ranges.push(start);
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
      "Content-Length": String(payload.length - start),
    });
    res.end(payload.subarray(start));
  });
}

function createTestStreamAuth(server) {
  const permitted = new Map();
  const allow = (url, kind = "movie") => {
    permitted.set(url, kind);
    return url;
  };
  const revoke = (url) => permitted.delete(url);
  return {
    allow,
    revoke,
    auth: {
      getProxyPort: () => (server.listening ? server.address().port : 0),
      isPermittedStream: (url, kind) => {
        const expected = permitted.get(url);
        return expected === "any" || expected === kind;
      },
    },
  };
}

async function openBroker(t, server, name) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { brokerSide, request } = createPipePair();
  const streamAuth = createTestStreamAuth(server);
  const broker = new WindowsMediaBroker(brokerSide, () => {}, streamAuth.auth);
  t.after(async () => {
    broker.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  assert.equal((await request(0, 0, 0)).result, 0);
  await broker.ready;
  const movieUrl = streamAuth.allow(`http://127.0.0.1:${server.address().port}/stream/tok123/${name}`, "movie");
  broker.select(movieUrl);
  return { broker, request, streamAuth, movieUrl };
}

test("WindowsMediaBroker serves returns to the file start without new range requests", async (t) => {
  const payload = mkvPayload(8 * 1024 * 1024);
  const ranges = [];
  const { request } = await openBroker(t, rangeServer(payload, ranges), "Dune.mkv");
  assert.equal((await request(1, 0, 0)).result, payload.length);
  const head = await request(1, 65536, 0);
  assert.ok(head.data.equals(payload.subarray(0, head.result)));
  // mpv reads the index near the end, then returns to an earlier offset and continues.
  const indexOffset = payload.length - 4096;
  const index = await request(1, 4096, indexOffset);
  assert.ok(index.data.equals(payload.subarray(indexOffset, indexOffset + index.result)));
  let offset = 1000;
  while (offset < head.result + 200_000) {
    const next = await request(1, 65536, offset);
    assert.ok(next.result > 0);
    assert.ok(next.data.equals(payload.subarray(offset, offset + next.result)), `bytes at ${offset}`);
    offset += next.result;
  }
  assert.deepEqual(ranges, [0, indexOffset]);
});

function mkvWithSeekHead(size, cuesOffset) {
  const payload = mkvPayload(size);
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, ...Buffer.from("matroska")]);
  const segment = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const segmentData = ebml.length + segment.length;
  const position = Buffer.alloc(8);
  position.writeBigUInt64BE(BigInt(cuesOffset - segmentData));
  const seek = Buffer.from([0x4d, 0xbb, 0x92, 0x53, 0xab, 0x84, 0x1c, 0x53, 0xbb, 0x6b, 0x53, 0xac, 0x88, ...position]);
  const seekHead = Buffer.from([0x11, 0x4d, 0x9b, 0x74, 0x80 | seek.length, ...seek]);
  Buffer.concat([ebml, segment, seekHead]).copy(payload);
  return payload;
}

test("matroskaCuesOffset reads the Cues position from the SeekHead and ignores other data", () => {
  const cues = 8 * 1024 * 1024 - 4096;
  assert.equal(matroskaCuesOffset(mkvWithSeekHead(8 * 1024 * 1024, cues).subarray(0, 4096)), cues);
  assert.equal(matroskaCuesOffset(mkvPayload(4096)), undefined);
  assert.equal(matroskaCuesOffset(Buffer.alloc(4096, 0x41)), undefined);
  assert.equal(matroskaCuesOffset(Buffer.alloc(0)), undefined);
});

test("WindowsMediaBroker requests the Matroska index while the header is still being read", async (t) => {
  const cues = 8 * 1024 * 1024 - 4096;
  const payload = mkvWithSeekHead(8 * 1024 * 1024, cues);
  const ranges = [];
  const { request } = await openBroker(t, rangeServer(payload, ranges), "Dune.mkv");
  assert.equal((await request(1, 0, 0)).result, payload.length);
  const head = await request(1, 65536, 0);
  assert.ok(head.data.equals(payload.subarray(0, head.result)));
  await waitFor(() => ranges.length > 1, "the index request");
  assert.deepEqual(ranges, [0, cues], "the index range is requested before mpv asks for it");
  const index = await request(1, 4096, cues);
  assert.ok(index.data.equals(payload.subarray(cues, cues + index.result)));
  const back = await request(1, 65536, 1000);
  assert.ok(back.data.equals(payload.subarray(1000, 1000 + back.result)));
  assert.deepEqual(ranges, [0, cues]);
});

test("WindowsMediaBroker rejects a remote file whose header is not a video", async (t) => {
  const payload = Buffer.alloc(64 * 1024, 0x41);
  const ranges = [];
  const { broker, request } = await openBroker(t, rangeServer(payload, ranges), "Fake.mkv");
  const rejected = [];
  broker.onSourceRejected = (message) => rejected.push(message);
  assert.equal((await request(1, 0, 0)).result, payload.length);
  assert.equal((await request(1, 65536, 0)).result, -1);
  assert.equal((await request(1, 65536, 0)).result, -1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0], /File blocked/);
});

test("WindowsMediaBroker serves sidecar subtitles from memory until the movie is released", async (t) => {
  const movie = mkvPayload(64 * 1024);
  const subtitle = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHello\n");
  const requested = [];
  const server = http.createServer((req, res) => {
    requested.push(req.url);
    const start = Number(/^bytes=(\d+)-$/.exec(String(req.headers.range || ""))[1]);
    const body = req.url.endsWith(".srt") ? (req.url.includes("huge") ? Buffer.alloc(9 * 1024 * 1024, 0x41) : subtitle) : movie;
    res.writeHead(206, { "Content-Range": `bytes ${start}-${body.length - 1}/${body.length}`, "Content-Length": String(body.length - start) });
    res.end(body.subarray(start));
  });
  const { broker, request, streamAuth } = await openBroker(t, server, "Movie.mkv");
  const base = `http://127.0.0.1:${server.address().port}/stream`;
  assert.throws(() => broker.addSubtitle("http://example.com/stream/tok/Movie.srt"), /Lumex stream/);
  const sub1 = streamAuth.allow(`${base}/sub1/Movie.en.srt`, "subtitle");
  const sub2 = streamAuth.allow(`${base}/sub2/Movie.huge.srt`, "subtitle");
  const source = broker.addSubtitle(sub1);
  const huge = broker.addSubtitle(sub2);
  assert.equal(source, "lumex://2");
  assert.equal(huge, "lumex://3");
  assert.equal(broker.addSubtitle(sub1), source, "adding the same sidecar again reuses its source");
  // A text file is not checked as a video header.
  assert.equal((await request(2, 0, 0)).result, subtitle.length);
  const all = await request(2, 65536, 0);
  assert.ok(all.data.equals(subtitle));
  const tail = await request(2, 4, subtitle.length - 4);
  assert.ok(tail.data.equals(subtitle.subarray(-4)));
  assert.equal((await request(2, 16, subtitle.length)).result, 0);
  assert.equal((await request(3, 0, 0)).result, -1, "an oversized file is refused");
  assert.equal(requested.filter((url) => url.endsWith("Movie.en.srt")).length, 1, "the subtitle is read once");
  // The movie is unaffected, and choosing another movie releases its subtitles.
  assert.equal((await request(1, 0, 0)).result, movie.length);
  broker.select(streamAuth.allow(`${base}/tok456/Other.mkv`, "movie"));
  assert.equal((await request(2, 0, 0)).result, -1);
});

test("WindowsMediaBroker ends a stalled subtitle download on a deadline and keeps the movie readable", async (t) => {
  const movie = mkvPayload(64 * 1024);
  const server = http.createServer((req, res) => {
    const start = Number(/^bytes=(\d+)-$/.exec(String(req.headers.range || ""))[1]);
    if (req.url.endsWith(".srt")) {
      // Headers, then nothing: the body never arrives.
      res.writeHead(206, { "Content-Range": "bytes 0-99/100", "Content-Length": "100" });
      res.write("1\n");
      return;
    }
    res.writeHead(206, { "Content-Range": `bytes ${start}-${movie.length - 1}/${movie.length}`, "Content-Length": String(movie.length - start) });
    res.end(movie.subarray(start));
  });
  const { broker, request, streamAuth } = await openBroker(t, server, "Movie.mkv");
  broker.subtitleDeadlineMs = 200;
  broker.addSubtitle(streamAuth.allow(`http://127.0.0.1:${server.address().port}/stream/sub1/Movie.en.srt`, "subtitle"));
  const started = Date.now();
  assert.equal((await request(2, 0, 0)).result, -1);
  assert.ok(Date.now() - started < 5000, "the stalled read ended on the deadline");
  assert.equal((await request(1, 0, 0)).result, movie.length);
  const head = await request(1, 4096, 0);
  assert.ok(head.data.equals(movie.subarray(0, 4096)));
});

test("WindowsMediaBroker reopens a dropped remote range stream after pause", async (t) => {
  const payload = mkvPayload(32 * 1024);

  const ranges = [];
  let dropFirstResponse = null;
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-$/.exec(String(req.headers.range || ""));
    assert.ok(match, `unexpected Range header: ${req.headers.range}`);
    const start = Number(match[1]);
    ranges.push(start);
    const end = payload.length - 1;
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${payload.length}`,
      "Content-Length": String(payload.length - start),
    });
    if (ranges.length === 1) {
      // Send only the first 4 KiB, then let the test drop the connection (simulating a long pause).
      res.write(payload.subarray(start, start + 4096));
      dropFirstResponse = () => res.destroy();
      return;
    }
    res.end(payload.subarray(start));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const { brokerSide, request } = createPipePair();
  const streamAuth = createTestStreamAuth(server);
  const broker = new WindowsMediaBroker(brokerSide, () => {}, streamAuth.auth);
  t.after(async () => {
    broker.close();
    await new Promise((resolve) => server.close(resolve));
  });

  assert.equal((await request(0, 0, 0)).result, 0);
  await broker.ready;

  const source = broker.select(streamAuth.allow(`http://127.0.0.1:${port}/stream/tok123/Dune.mkv`, "movie"));
  assert.equal(source, "lumex://1");

  const size = await request(1, 0, 0);
  assert.equal(size.result, payload.length);

  const first = await request(1, 4096, 0);
  assert.equal(first.result, 4096);
  assert.ok(first.data.equals(payload.subarray(0, 4096)));

  // Simulate upstream dropping the idle connection while mpv is paused.
  assert.ok(dropFirstResponse);
  dropFirstResponse();
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Resuming playback should transparently reopen at offset 4096 instead of returning -1.
  const second = await request(1, 4096, 4096);
  assert.equal(second.result, 4096);
  assert.ok(second.data.equals(payload.subarray(4096, 8192)));
  assert.deepEqual(ranges, [0, 4096]);
});

test("launchWindowsPlayer stages bundled fonts into the sandbox workspace and rewrites --sub-fonts-dir", {
  skip: process.platform !== "win32" && "Windows player launcher unit test",
}, (t) => {
  const { EventEmitter } = require("node:events");
  const fs = require("node:fs");
  const Module = require("node:module");
  const os = require("node:os");
  const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-win-player-assets-"));
  const fontsDir = path.join(assetsDir, "fonts");
  fs.mkdirSync(fontsDir, { recursive: true });
  fs.writeFileSync(path.join(fontsDir, "Inter.ttf"), "font-fixture");
  fs.writeFileSync(path.join(fontsDir, "OFL.txt"), "license");
  const fakeBin = path.join(assetsDir, "player.exe");
  const fakeLib = path.join(assetsDir, "libmpv-2.dll");
  fs.writeFileSync(fakeBin, "");
  fs.writeFileSync(fakeLib, "");
  const workspaces = [];
  t.after(() => {
    for (const dir of [assetsDir, ...workspaces]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const spawned = [];
  const filename = path.join(dist, "main/windows-player.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    "node:child_process": {
      spawn: (command, args, options) => {
        spawned.push({ command, args, options });
        const proc = new EventEmitter();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.stdio = [null, proc.stdout, proc.stderr, new PassThrough(), new PassThrough()];
        proc.kill = () => true;
        return proc;
      },
    },
    "./windows-media-sandbox": {
      windowsMediaBinaryPath: () => fakeBin,
      windowsSandboxLauncherPath: () => fakeBin,
      prepareWindowsMediaSandbox: (tool, args) => {
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-win-player-ws-"));
        workspaces.push(workspace);
        return { command: fakeBin, workspace, args: [String(process.pid), workspace, tool, ...args], env: {}, cleanup: () => {} };
      },
    },
  };
  instance.require = (id) => id in mocks ? mocks[id] : Module.prototype.require.call(instance, id);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const mod = instance.exports;

  const session = mod.launchWindowsPlayer(fakeBin, [`--sub-fonts-dir=${fontsDir}`, "--idle=yes"], fakeLib, assetsDir);
  assert.equal(spawned[0].args[0], "--native-player-stream");
  const workspace = spawned[0].args[4];
  assert.equal(fs.existsSync(path.join(workspace, "fonts", "Inter.ttf")), true);
  assert.equal(fs.existsSync(path.join(workspace, "fonts", "OFL.txt")), false);
  assert.ok(spawned[0].args.includes(`--sub-fonts-dir=${path.join(workspace, "fonts")}`));
  session.ipc.close();
  session.broker.close();
});

test("WindowsMediaBroker fails closed on wrong ports, unpermitted targets, kind swaps, and post-revocation range opens", async (t) => {
  const payload = mkvPayload(64 * 1024);
  const ranges = [];
  const server = rangeServer(payload, ranges);
  const otherServer = http.createServer((_req, res) => { res.writeHead(200).end("other-service"); });
  await new Promise((resolve) => otherServer.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    otherServer.closeAllConnections();
    await new Promise((resolve) => otherServer.close(resolve));
  });

  const { broker, request, streamAuth, movieUrl } = await openBroker(t, server, "Dune.mkv");
  const livePort = server.address().port;
  const otherPort = otherServer.address().port;
  const subUrl = streamAuth.allow(`http://127.0.0.1:${livePort}/stream/sub1/Dune.en.srt`, "subtitle");

  // Wrong loopback port (even with valid /stream/ path syntax) is rejected for movies and sidecars.
  assert.throws(() => broker.validate(`http://127.0.0.1:${otherPort}/stream/tok123/Dune.mkv`), /Lumex stream/);
  assert.throws(() => broker.select(`http://127.0.0.1:${otherPort}/stream/tok123/Dune.mkv`), /Lumex stream/);
  assert.throws(() => broker.addSubtitle(`http://127.0.0.1:${otherPort}/stream/sub1/Dune.en.srt`), /Lumex stream/);

  // Unregistered token, query/fragment/credentials, traversal, localhost alias, and HTTPS are rejected.
  assert.throws(() => broker.validate(`http://127.0.0.1:${livePort}/stream/unregistered/Dune.mkv`), /Lumex stream/);
  assert.throws(() => broker.addSubtitle(`http://127.0.0.1:${livePort}/stream/unregistered/Dune.en.srt`), /Lumex stream/);
  assert.throws(() => broker.validate(`${movieUrl}?extra=1`), /Lumex stream/);
  assert.throws(() => broker.validate(`${movieUrl}#frag`), /Lumex stream/);
  assert.throws(() => broker.validate(`http://user:pass@127.0.0.1:${livePort}/stream/tok123/Dune.mkv`), /Lumex stream/);
  assert.throws(() => broker.validate(`http://localhost:${livePort}/stream/tok123/Dune.mkv`), /Lumex stream/);
  assert.throws(() => broker.validate(`https://127.0.0.1:${livePort}/stream/tok123/Dune.mkv`), /Lumex stream/);
  assert.throws(() => broker.validate(`http://127.0.0.1:${livePort}/stream/tok123/sub/Dune.mkv`), /Lumex stream/);

  // Kind mismatch: movie token cannot bypass video header check as subtitle, and subtitle cannot be selected as movie.
  assert.throws(() => broker.addSubtitle(movieUrl), /Lumex stream/);
  assert.throws(() => broker.select(movieUrl.replace("Dune.mkv", "Other.mkv")), /Lumex stream/);
  assert.throws(() => broker.select(subUrl), /Lumex stream/);

  // Local Windows paths still validate even without touching the stream proxy.
  broker.validate("C:\\Movies\\Local.mkv");

  // Open initial range, then revoke the stream target and confirm a new range open fails closed without hitting the server.
  assert.equal((await request(1, 0, 0)).result, payload.length);
  const head = await request(1, 4096, 0);
  assert.equal(head.result, 4096);
  const opensBeforeRevoke = ranges.length;
  streamAuth.revoke(movieUrl);
  assert.equal((await request(1, 4096, 32768)).result, -1, "revoked stream cannot open a new range");
  assert.equal(ranges.length, opensBeforeRevoke, "revoked stream made no HTTP request");
});

test("WindowsMediaBroker integrates with live rclone proxy state while preserving prewarming and local playback", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const { EventEmitter } = require("node:events");
  const childProcess = require("node:child_process");

  const movie = mkvPayload(64 * 1024);
  const subtitle = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHello from Lumex\n");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-broker-rclone-"));
  const fakeRclone = path.join(tmp, "rclone");
  fs.writeFileSync(fakeRclone, "");
  const prevRclone = process.env.LUMEX_RCLONE_BIN;
  const prevDataDir = process.env.LUMEX_DATA_DIR;
  process.env.LUMEX_RCLONE_BIN = fakeRclone;
  process.env.LUMEX_DATA_DIR = tmp;

  const backend = http.createServer((req, res) => {
    const body = req.url.endsWith(".srt") ? subtitle : movie;
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ""));
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(body.length - 1, Number(match[2])) : body.length - 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${body.length}`,
        "Content-Length": String(end - start + 1),
      });
      res.end(req.method === "HEAD" ? undefined : body.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { "Content-Length": String(body.length) });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));

  const children = [];
  const origSpawn = childProcess.spawn;
  childProcess.spawn = (_bin, args) => {
    const addrIndex = args.indexOf("--addr");
    const addr = addrIndex >= 0 ? args[addrIndex + 1] : "";
    const [, portStr] = addr.split(":");
    const child = new EventEmitter();
    child.pid = 77777;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const forwarder = http.createServer((req, res) => {
      const proxyReq = http.request({
        hostname: "127.0.0.1",
        port: backend.address().port,
        method: req.method,
        path: req.url,
        headers: { range: req.headers.range || "" },
      }, (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      });
      proxyReq.on("error", () => res.destroy());
      proxyReq.end();
    });
    forwarder.listen(Number(portStr), "127.0.0.1");
    child.kill = () => {
      if (child.exitCode !== null) return true;
      child.killed = true;
      child.exitCode = 0;
      forwarder.closeAllConnections();
      forwarder.close();
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      return true;
    };
    children.push(child);
    return child;
  };

  const brokerPath = path.join(dist, "main/windows-media-broker.js");
  delete require.cache[require.resolve(brokerPath)];
  const rclone = freshRclone(path.join(dist, "main"));
  const { WindowsMediaBroker: LiveBroker } = require(brokerPath);

  const { brokerSide, request } = createPipePair();
  // Prewarm BEFORE the stream server starts (live proxy port is 0).
  const broker = new LiveBroker(brokerSide, () => {});
  t.after(async () => {
    broker.close();
    rclone.stopStreamServer();
    rclone.closePlaybackProxy();
    for (const child of children) child.kill();
    childProcess.spawn = origSpawn;
    if (prevRclone === undefined) delete process.env.LUMEX_RCLONE_BIN; else process.env.LUMEX_RCLONE_BIN = prevRclone;
    if (prevDataDir === undefined) delete process.env.LUMEX_DATA_DIR; else process.env.LUMEX_DATA_DIR = prevDataDir;
    forgetRclone(path.join(dist, "main"));
    delete require.cache[require.resolve(brokerPath)];
    backend.closeAllConnections();
    await new Promise((resolve) => backend.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Handshake succeeds during prewarming while the proxy is inactive, and local paths still validate.
  assert.equal(rclone.getLiveStreamPort(), 0);
  assert.equal((await request(0, 0, 0)).result, 0);
  await broker.ready;
  broker.validate("C:\\Videos\\LocalMovie.mkv");
  assert.throws(() => broker.select("http://127.0.0.1:41234/stream/fake/Movie.mkv"), /Lumex stream/);

  // Start the real playback proxy and register both a copied link and a player session.
  const copiedLink = await rclone.ensureStreamServer("Movie.mkv", 10);
  assert.equal(copiedLink.ok, true, copiedLink.error);
  const livePort = rclone.getLiveStreamPort();
  assert.ok(livePort > 0);
  assert.throws(() => broker.select(copiedLink.url), /Lumex stream/, "copied link is not a player-session stream");

  const streams = rclone.createPlayerStreams();
  t.after(() => streams.release());
  assert.equal(streams.register("Movie.mkv"), null, "untyped session URLs cannot be issued");
  const movieUrl = streams.register("Movie.mkv", "movie");
  const subUrl = streams.register("Movie.en.srt", "subtitle");
  assert.ok(movieUrl && subUrl);

  assert.equal(broker.select(movieUrl), "lumex://1");
  assert.equal(broker.addSubtitle(subUrl), "lumex://2");
  assert.throws(() => broker.addSubtitle(movieUrl), /Lumex stream/);
  assert.throws(() => broker.select(movieUrl.replace("Movie.mkv", "Other.mkv")), /Lumex stream/);
  assert.throws(() => broker.select(subUrl), /Lumex stream/);
  assert.throws(
    () => broker.validate(movieUrl.replace(`:${livePort}/`, `:${livePort === 65535 ? 65534 : livePort + 1}/`)),
    /Lumex stream/,
  );

  // Real bytes stream through the live Lumex proxy into the broker.
  assert.equal((await request(1, 0, 0)).result, movie.length);
  const movieHead = await request(1, 4096, 0);
  assert.ok(movieHead.data.equals(movie.subarray(0, 4096)));
  assert.equal((await request(2, 0, 0)).result, subtitle.length);
  const subBody = await request(2, 4096, 0);
  assert.ok(subBody.data.equals(subtitle));

  // Releasing player streams immediately revokes authorization in the broker.
  streams.release();
  assert.throws(() => broker.select(movieUrl), /Lumex stream/);
  assert.throws(() => broker.addSubtitle(subUrl), /Lumex stream/);

  // Closing the proxy drops getLiveStreamPort() back to 0.
  rclone.closePlaybackProxy();
  assert.equal(rclone.getLiveStreamPort(), 0);
});
