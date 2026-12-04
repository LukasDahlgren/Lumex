const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

test("background sprites use a brokered movie stream and a sandboxed single-thread worker", {
  skip: !["win32", "darwin"].includes(process.platform), timeout: 60_000,
}, async (t) => {
  const config = require(path.join(dist, "main/config.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || config.findFfmpeg();
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || config.findFfprobe();
  if (!ffmpeg || !ffprobe) {
    if (process.env.LUMEX_REQUIRE_NATIVE_REMUX === "1") assert.fail("Native FFmpeg tools required");
    return t.skip("Native FFmpeg tools required");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-sprites-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "fixture.mkv");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=100",
    "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", source], { windowsHide: true, timeout: 10_000 });
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "Content-Length": fs.statSync(source).size });
    fs.createReadStream(source).pipe(res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const file = path.join(dist, "main/sprites.js");
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  const diagnostics = [];
  mod.require = id => {
    if (id === "./config") return { ...config, getDataDir: () => root, findFfmpeg: () => ffmpeg, findFfprobe: () => ffprobe };
    if (id === "./diagnostic-log") return { diagnosticLog: (_kind, message) => diagnostics.push(message) };
    if (id === "child_process") return { ...require("node:child_process"), spawn(...args) {
      const proc = require("node:child_process").spawn(...args);
      proc.stderr.on("data", chunk => diagnostics.push(chunk.toString()));
      return proc;
    } };
    return Module.prototype.require.call(mod, id);
  };
  mod._compile(fs.readFileSync(file, "utf8"), file);
  const sprites = mod.exports;
  const jpg = await sprites.generateSpriteSheet(`http://127.0.0.1:${server.address().port}/fixture.mkv`, "fixture.mkv");
  assert.ok(jpg, `Sandboxed previews should finish: ${diagnostics.join("\n")}`);
  assert.equal(requests, 1, "One sequential background read");
  const probe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_streams", "-of", "json", jpg], { encoding: "utf8", windowsHide: true }));
  assert.equal(probe.streams[0].width, sprites.SPRITE_COLS * sprites.SPRITE_TILE_W);
  assert.equal(probe.streams[0].height, sprites.SPRITE_ROWS * sprites.SPRITE_TILE_H);
  assert.equal(await sprites.generateSpriteSheet("https://example.com/fixture.mkv", "blocked.mkv"), null);
  assert.equal(requests, 1);
});
