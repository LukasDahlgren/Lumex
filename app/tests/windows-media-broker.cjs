const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { Duplex, PassThrough } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { WindowsMediaBroker } = require(path.join(dist, "main/windows-media-broker.js"));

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

test("WindowsMediaBroker reopens a dropped remote range stream after pause", async (t) => {
  const payload = Buffer.alloc(32 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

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
