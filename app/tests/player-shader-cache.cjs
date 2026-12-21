"use strict";
// Headless: the saved shader cache and when the Windows player's warm-up runs. No player starts.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { test } = require("node:test");
const { fakeWindowsPlayer } = require("./helpers/fake-windows-player.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

function load(name, mocks) {
  const filename = path.join(dist, "main", name);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  instance.require = (request) => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  return instance.exports;
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-shader-cache-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = load("player-shader-cache.js", { "./config": { getDataDir: () => path.join(root, "data") } });
  const dir = (name, files) => {
    const target = path.join(root, name);
    fs.mkdirSync(target, { recursive: true });
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(target, file), text);
    return target;
  };
  return { root, cache, dir, saved: path.join(root, "data", "gpu-cache", "player-shaders") };
}

test("a warm-up's shaders are saved under their real names and copied to each player", (t) => {
  const { root, cache, dir, saved } = setup(t);
  assert.deepEqual(cache.stageShaderCache(path.join(root, "none")), [], "no cache, no option");
  // The sandbox keeps mpv from renaming its temporary files.
  const made = dir("made", { "shader_0b4137b4819f15b833a40a": "one", "shader_0db4d40abab2f755": "two", "shader_0db4d40abab2f755Zz09aa": "two" });
  assert.equal(cache.saveShaderCache(made, "key-1"), 2);
  assert.deepEqual(fs.readdirSync(saved).sort(), ["lumex-shader-cache.json", "shader_0b4137b4819f15b8", "shader_0db4d40abab2f755"]);
  assert.equal(cache.hasShaderCache("key-1"), true);
  assert.equal(cache.hasShaderCache("key-2"), false);

  const workspace = path.join(root, "workspace");
  const target = path.join(workspace, "tmp", "shaders");
  assert.deepEqual(cache.stageShaderCache(workspace), [`--gpu-shader-cache-dir=${target}`]);
  assert.deepEqual(fs.readdirSync(target).sort(), ["shader_0b4137b4819f15b8", "shader_0db4d40abab2f755"]);
  // What a player writes to its copy never reaches the saved cache.
  fs.writeFileSync(path.join(target, "shader_0b4137b4819f15b8"), "changed by a player");
  assert.equal(fs.readFileSync(path.join(saved, "shader_0b4137b4819f15b8"), "utf8"), "one");
});

test("unexpected content is neither saved nor staged, and the cache starts over after eight keys", (t) => {
  const { root, cache, dir, saved } = setup(t);
  const nested = dir("nested", { "shader_0b4137b4819f15b8": "one" });
  fs.mkdirSync(path.join(nested, "folder"));
  assert.equal(cache.saveShaderCache(nested, "key"), 0);
  assert.equal(cache.saveShaderCache(dir("empty", {}), "key"), 0);
  assert.equal(cache.hasShaderCache("key"), false);
  const made = dir("made", { "shader_0b4137b4819f15b8": "one" });
  for (let i = 0; i < 8; i += 1) {
    cache.trimShaderCache();
    assert.equal(cache.saveShaderCache(made, `key-${i}`), 1);
  }
  assert.equal(cache.hasShaderCache("key-0"), true);
  cache.trimShaderCache();
  assert.equal(fs.existsSync(saved), false);
  assert.deepEqual(cache.stageShaderCache(root), []);
});

test("the warm-up runs once per setup, stops for a movie and refreshes the waiting player", async (t) => {
  const { cache, dir } = setup(t);
  const fake = fakeWindowsPlayer(dist);
  const runs = [];
  const player = load("player.js", {
    "./player-shader-cache": { ...cache, shaderCacheKey: (_library, _clips, options, display) => JSON.stringify([options, display]) },
    "./windows-player": { ...fake.module, launchShaderWarmup(_bin, _library, _clips, options, onFinished) {
      const run = { options, onFinished, stopped: false };
      runs.push(run);
      return { stop: () => { run.stopped = true; } };
    } },
    "./player-focus": { focusPlayerWindow() {} },
    "./cloud-sync": { getProgress: () => null, recordPlayback: () => "session", savePlaybackProgress() {} },
  });
  t.after(() => { player.stopAllPlayers(); fake.cleanup(); });
  const made = dir("made", { "shader_0b4137b4819f15b8": "one" });

  player.prewarmWindowsPlayer();
  player.warmWindowsPlayerShaders("4K");
  player.warmWindowsPlayerShaders("4K");
  assert.equal(runs.length, 1, "one warm-up at a time");
  assert.equal(fake.players.length, 1);
  runs[0].onFinished(made);
  assert.equal(fake.players.length, 2, "the waiting player is replaced by one that has the shaders");
  assert.equal(fake.players[0].proc.killed, true);
  player.warmWindowsPlayerShaders("4K");
  assert.equal(runs.length, 1, "already saved");

  player.warmWindowsPlayerShaders("1440p");
  assert.equal(runs.length, 2, "another display needs its own");
  void player.launchPlayer("http://127.0.0.1:1/stream/movie.mkv", "movie.mkv", "Movie").catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs[1].stopped, true, "Play takes the GPU back");
  player.warmWindowsPlayerShaders("1440p");
  runs[1].onFinished(null);
  player.warmWindowsPlayerShaders("1440p");
  assert.equal(runs.length, 2, "nothing runs while a movie plays");
});

test("a failed warm-up is not repeated for the same setup", (t) => {
  const { cache } = setup(t);
  const fake = fakeWindowsPlayer(dist);
  let runs = 0;
  const player = load("player.js", {
    "./player-shader-cache": { ...cache, shaderCacheKey: () => "key" },
    "./windows-player": { ...fake.module, launchShaderWarmup(...args) { runs += 1; setImmediate(() => args[4](null)); return { stop() {} }; } },
    "./player-focus": { focusPlayerWindow() {} },
  });
  t.after(() => { player.stopAllPlayers(); fake.cleanup(); });
  player.warmWindowsPlayerShaders("4K");
  return new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
    player.warmWindowsPlayerShaders("4K");
    assert.equal(runs, 1);
  });
});
