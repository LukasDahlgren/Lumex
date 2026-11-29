const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const { Writable } = require("node:stream");
const path = require("node:path");

const {
  resolveStreamFilename,
  openUrlForRamPipe,
  pumpStreamWithRamBuffer,
} = require(path.join(__dirname, "..", "dist", "main", "url-pipe.js"));

test("resolveStreamFilename prefers explicit name, then Content-Disposition, then URL tail", () => {
  assert.equal(
    resolveStreamFilename("Custom.mkv", 'attachment; filename="Other.mkv"', "https://cdn.example/dl"),
    "Custom.mkv",
  );
  assert.equal(
    resolveStreamFilename("", 'attachment; filename="Movie.2024.2160p.mkv"', "https://cdn.example/dl"),
    "Movie.2024.2160p.mkv",
  );
  assert.equal(
    resolveStreamFilename("", "attachment; filename*=UTF-8''My%20Movie%204K.mkv", "https://cdn.example/dl"),
    "My Movie 4K.mkv",
  );
  assert.equal(
    resolveStreamFilename("", null, "https://cdn.example/files/Interstellar%20(2014).mkv?token=abc"),
    "Interstellar (2014).mkv",
  );
  assert.equal(
    resolveStreamFilename("../../evil/name.mkv", null, "https://cdn.example/dl"),
    "name.mkv",
  );
});

test("openUrlForRamPipe streams known Content-Length and falls back to null on chunked or error", async (t) => {
  const payload = crypto.randomBytes(256 * 1024);
  let seenCookie = "";
  let seenEncoding = "";

  const server = http.createServer((req, res) => {
    seenCookie = req.headers.cookie || "";
    seenEncoding = req.headers["accept-encoding"] || "";
    if (req.url === "/movie") {
      res.writeHead(200, {
        "Content-Length": String(payload.length),
        "Content-Disposition": 'attachment; filename="Sample.Movie.mkv"',
      });
      res.end(payload);
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "Transfer-Encoding": "chunked" });
      res.end(payload);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const ac = new AbortController();
  const opened = await openUrlForRamPipe(
    `http://127.0.0.1:${port}/movie`,
    "",
    "session=abc",
    ac.signal,
  );
  assert.ok(opened, "expected RAM pipe stream to open");
  assert.equal(opened.contentLength, payload.length);
  assert.equal(opened.filename, "Sample.Movie.mkv");
  assert.equal(seenCookie, "session=abc");
  assert.equal(seenEncoding, "identity");

  const chunks = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });

  const result = await pumpStreamWithRamBuffer(opened.body, sink, opened.contentLength, {
    maxBufferBytes: 2 * 1024 * 1024,
    signal: ac.signal,
  });
  assert.equal(result.bytesTransferred, payload.length);
  assert.deepEqual(Buffer.concat(chunks), payload);

  const chunked = await openUrlForRamPipe(`http://127.0.0.1:${port}/chunked`, "", "", ac.signal);
  assert.equal(chunked, null, "missing Content-Length should fall back to copyurl");

  const missing = await openUrlForRamPipe(`http://127.0.0.1:${port}/404`, "", "", ac.signal);
  assert.equal(missing, null, "non-200 status should fall back to copyurl");
});

test("pumpStreamWithRamBuffer buffers ahead while destination is blocked (full-duplex)", async () => {
  const chunkCount = 16;
  const chunkSize = 64 * 1024;
  const totalBytes = chunkCount * chunkSize;
  const sourceChunks = Array.from({ length: chunkCount }, () => crypto.randomBytes(chunkSize));

  let produced = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (produced < sourceChunks.length) {
        controller.enqueue(sourceChunks[produced]);
        produced += 1;
      } else {
        controller.close();
      }
    },
  });

  // Consumer stalls on the very first write until we release it, simulating an active Drive chunk upload.
  const received = [];
  let releaseFirstWrite = null;
  let firstWriteStarted = null;
  const firstWritePromise = new Promise((resolve) => {
    firstWriteStarted = resolve;
  });

  const sink = new Writable({
    highWaterMark: chunkSize,
    write(chunk, _enc, cb) {
      received.push(Buffer.from(chunk));
      if (received.length === 1) {
        firstWriteStarted();
        releaseFirstWrite = cb;
      } else {
        cb();
      }
    },
  });

  const pumpPromise = pumpStreamWithRamBuffer(body, sink, totalBytes, {
    maxBufferBytes: 2 * 1024 * 1024,
  });

  await firstWritePromise;
  // Give the producer microtasks a moment to read ahead while sink is stalled.
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(
    produced,
    chunkCount,
    "producer must keep reading ahead into RAM buffer while destination is blocked",
  );

  // Release the stalled consumer and verify every byte lands intact.
  releaseFirstWrite();
  const res = await pumpPromise;
  assert.equal(res.bytesTransferred, totalBytes);
  assert.deepEqual(Buffer.concat(received), Buffer.concat(sourceChunks));
});

test("pumpStreamWithRamBuffer rejects on truncated stream", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(1024, 1));
      controller.close();
    },
  });

  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });

  await assert.rejects(
    () => pumpStreamWithRamBuffer(body, sink, 4096),
    /Download ended early: received 1024 of 4096 bytes/,
  );
});
