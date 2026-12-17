const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const header = Buffer.concat([Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"), Buffer.alloc(4096)]);
const options = { ffmpegBin: process.execPath, ffprobeBin: process.execPath, timeoutMs: 8000 };
const testOptions = { timeout: 12_000, skip: !["win32", "darwin"].includes(process.platform) && "Desktop remux platforms only" };

function remuxWorker({ failHardware = false } = {}) {
  const filename = path.join(dist, "main/remux.js");
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const attempts = [];
  const mocks = {
    "./live-transcode": { detectLiveVideoEncoder: async () => "hevc_nvenc" },
    "./remux-input": {
      ...require(path.join(dist, "main/remux-input.js")),
      probeRemuxStreams: async () => ({ duration: 2, video: [{ ordinal: 0, is10Bit: false }], audio: [], subtitles: [] }),
      launchRemuxTool(_bin, args) {
        const hardware = args.includes("hevc_nvenc");
        attempts.push(hardware ? "hardware" : "software");
        const worker = failHardware && hardware
          ? 'process.stdin.once("data", () => { process.stdout.write(header); process.exitCode = 1; process.stdin.destroy(); });'
          : 'process.stdout.write(header); process.stdin.pipe(process.stdout);';
        return { command: process.execPath, args: ["-e", `const header = Buffer.from('${header.toString("base64")}', 'base64'); ${worker}`], cleanup() {} };
      },
    },
  };
  mod.require = (id) => id in mocks ? mocks[id] : Module.prototype.require.call(mod, id);
  mod._compile(fs.readFileSync(filename, "utf8"), filename);
  return { ...mod.exports, attempts };
}

test("cleaned bytes reach the consumer before the source download completes", testOptions, async () => {
  const { remuxToStream } = remuxWorker();
  let release;
  const consuming = new Promise((resolve) => { release = resolve; });
  let ended = false;
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(Buffer.concat([header, Buffer.alloc(4 * 1024 * 1024)]));
      await consuming;
      controller.enqueue(Buffer.alloc(1024 * 1024));
      ended = true;
      controller.close();
    },
  });
  let received = 0;
  await remuxToStream({ filename: "source.mkv", body, contentLength: header.length + 5 * 1024 * 1024 }, async (output) => {
    const reader = output.getReader();
    const first = await reader.read();
    assert.equal(ended, false, "Upload must begin before EOF of the source");
    received += first.value.length;
    release();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
    }
  }, options);
  assert.equal(received, 2 * header.length + 5 * 1024 * 1024);
});

test("upload rejection stops the remux instead of retrying a failed upload", testOptions, async () => {
  const { remuxToStream, attempts } = remuxWorker();
  await assert.rejects(remuxToStream({ filename: "source.mkv", body: new Blob([header]).stream(), contentLength: header.length },
    async () => { throw new Error("upload rejected"); }, { ...options, deepClean: true }), /upload rejected/);
  assert.equal(attempts.length, 1);
});

test("streamed output is size-limited before acceptance", testOptions, async () => {
  const { remuxToStream } = remuxWorker();
  await assert.rejects(remuxToStream({ filename: "source.mkv", body: new Blob([header]).stream(), contentLength: header.length },
    async (output) => { for await (const _chunk of output) {} }, { ...options, maxOutputBytes: 1024 }), /size limit/);
});

test("cancelling an active upload stops both streaming directions", testOptions, async () => {
  const { remuxToStream } = remuxWorker();
  const controller = new AbortController();
  await assert.rejects(remuxToStream({ filename: "source.mkv", body: new Blob([header]).stream(), contentLength: header.length },
    async (output) => {
      const reader = output.getReader();
      await reader.read();
      controller.abort(new Error("cancelled fixture"));
      while (!(await reader.read()).done) {}
    }, { ...options, signal: controller.signal }), /cancelled fixture/);
});

test("a consumer that returns without draining output cannot succeed", testOptions, async () => {
  const { remuxToStream } = remuxWorker();
  await assert.rejects(remuxToStream({ filename: "source.mkv", body: new Blob([header]).stream(), contentLength: header.length },
    async () => {}, options), /did not consume/);
});

test("hardware failure aborts its consumer before starting a fresh software upload", testOptions, async () => {
  const { remuxToStream, attempts } = remuxWorker({ failHardware: true });
  const signals = [];
  let reopens = 0;
  let consumed = 0;
  const input = { filename: "source.mkv", body: new Blob([header]).stream(), contentLength: header.length,
    reopen: async () => { reopens++; return new Blob([header]).stream(); } };
  await remuxToStream(input, async (output, signal) => {
    if (signals.length) assert.equal(signals[0].aborted, true);
    signals.push(signal);
    for await (const chunk of output) consumed += chunk.length;
  }, { ...options, deepClean: true, softwareEncoderFallback: true });
  assert.deepEqual(attempts, ["hardware", "software"]);
  assert.equal(reopens, 1);
  assert.equal(signals.length, 2);
  assert.ok(consumed >= 2 * header.length);
});

test("without the test-only fallback, a hardware failure fails Deep Clean instead of starting a software encode", testOptions, async () => {
  const { remuxToStream, attempts } = remuxWorker({ failHardware: true });
  let reopens = 0;
  const input = { filename: "source.mkv", body: new Blob([header]).stream(), contentLength: header.length,
    reopen: async () => { reopens++; return new Blob([header]).stream(); } };
  await assert.rejects(remuxToStream(input, async (output) => { for await (const _chunk of output) {} },
    { ...options, deepClean: true }));
  assert.deepEqual(attempts, ["hardware"], "no software attempt may start");
  assert.equal(reopens, 0, "the source must not be downloaded again for a software attempt");
});
