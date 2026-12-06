const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { Duplex, PassThrough } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { WindowsMediaBroker, matroskaCuesOffset } = require(path.join(dist, "main/windows-media-broker.js"));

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

async function openBroker(t, server, name) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { brokerSide, request } = createPipePair();
  const broker = new WindowsMediaBroker(brokerSide, () => {});
  t.after(async () => {
    broker.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  assert.equal((await request(0, 0, 0)).result, 0);
  await broker.ready;
  broker.select(`http://127.0.0.1:${server.address().port}/stream/tok123/${name}`);
  return { broker, request };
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
  await new Promise((resolve) => setTimeout(resolve, 50));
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
  const { broker, request } = await openBroker(t, server, "Movie.mkv");
  const base = `http://127.0.0.1:${server.address().port}/stream`;
  assert.throws(() => broker.addSubtitle("http://example.com/stream/tok/Movie.srt"), /Lumex stream/);
  const source = broker.addSubtitle(`${base}/sub1/Movie.en.srt`);
  const huge = broker.addSubtitle(`${base}/sub2/Movie.huge.srt`);
  assert.equal(source, "lumex://2");
  assert.equal(huge, "lumex://3");
  assert.equal(broker.addSubtitle(`${base}/sub1/Movie.en.srt`), source, "adding the same sidecar again reuses its source");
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
  broker.select(`${base}/tok456/Other.mkv`);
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
  const { broker, request } = await openBroker(t, server, "Movie.mkv");
  broker.subtitleDeadlineMs = 200;
  broker.addSubtitle(`http://127.0.0.1:${server.address().port}/stream/sub1/Movie.en.srt`);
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
  const broker = new WindowsMediaBroker(brokerSide, () => {});
  t.after(async () => {
    broker.close();
    await new Promise((resolve) => server.close(resolve));
  });

  assert.equal((await request(0, 0, 0)).result, 0);
  await broker.ready;

  const source = broker.select(`http://127.0.0.1:${port}/stream/tok123/Dune.mkv`);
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
