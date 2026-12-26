const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { test } = require("node:test");
const { idleIpcModules } = require("./helpers/idle-ipc-modules.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

/** Loads a built main-process file with some of its imports replaced. `fallback` answers the rest. */
function load(file, mocks, fallback) {
  const filename = path.join(dist, "main", file);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  instance.require = (request) => mocks[request] ?? (fallback && request.startsWith(".") ? fallback : Module.prototype.require.call(instance, request));
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  return instance.exports;
}

test("the saved start quality is validated when written and read", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-stream-quality-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { getStreamQuality, setStreamQuality } = load("stream-quality.js", { "./config": { getDataDir: () => dir } });
  assert.equal(getStreamQuality(), "original");
  for (const quality of ["1080p", "720p", "2mbps", "100mbps", "original"]) {
    setStreamQuality(quality);
    assert.equal(getStreamQuality(), quality);
  }
  setStreamQuality("720p");
  for (const bad of ["", "auto", "1mbps", "101mbps", "480p", null, undefined]) assert.throws(() => setStreamQuality(bad));
  assert.equal(getStreamQuality(), "720p");
  for (const saved of ['{"quality":"9000p"}', '{"quality":7}', "null", "broken"]) {
    fs.writeFileSync(path.join(dir, "stream-quality.json"), saved);
    assert.equal(getStreamQuality(), "original", saved);
  }
});

function playback({ mac = true, launched = { ok: true } } = {}) {
  const log = [];
  const noop = () => {};
  const { parseRemoteMovieId } = require(path.join(dist, "main/remote-host.js"));
  const { playMovieFromUpNext } = load("ipc/playback.js", {
    "../resume-position": require(path.join(dist, "main/resume-position.js")),
    "./shared": { sanitizeRelPath: (p) => p, playerBin: () => "player", errorMessage: String },
    "../native-mac-player": { usesNativeMacPlayer: () => mac },
    "../stream-quality": { getStreamQuality: () => "720p", setStreamQuality: (quality) => log.push(["saved", quality]) },
    "../playback-trace": { markPlaybackRequested: noop, tracePlayback: noop },
    "../playback-prefetch": idleIpcModules()["./playback-prefetch"],
    "../remote-host": {
      parseRemoteMovieId,
      getCachedRemoteMovie: () => ({ title: "Dune" }),
      fetchRemoteMovieInfo: async () => null,
      createRemotePlayerStreams: async (_id, _info, quality) => {
        log.push(["streams", quality]);
        return { ok: true, streams: { url: "url", filename: "Dune.mkv", subtitles: [], startQuality: quality, release: () => log.push("release") } };
      },
    },
    "../media-safety": { assertMediaSource: async () => {} },
    "../windows-player": { usesWindowsPlayerSandbox: () => false },
    "../player": { launchPlayer: async (...args) => { log.push(["launch", args[11].startQuality]); p.pick = args[11].onQualityPicked; return launched; } },
    "../media": { getPlaybackAudioLanguage: async () => "en" },
    "../config": { getResolvedBins: () => ({}) },
    "../web-share-track-memory": { hostTrackNames: () => [] },
  }, {});
  const p = { log, play: () => playMovieFromUpNext("remote/a", () => null) };
  return p;
}

test("a remote movie starts in the saved quality, on the macOS player only", async () => {
  const p = playback();
  assert.equal((await p.play()).ok, true);
  assert.deepEqual(p.log, [["streams", "720p"], ["launch", "720p"]]);
  p.pick("20mbps");
  assert.deepEqual(p.log.at(-1), ["saved", "20mbps"], "a pick in the player is for the next movies too");
  const other = playback({ mac: false });
  await other.play();
  assert.deepEqual(other.log.at(-1), ["launch", "original"]);
});

test("a failed or closed play releases the stream", async () => {
  const failed = playback({ launched: { ok: false, error: "nope" } });
  assert.equal((await failed.play()).error, "nope");
  assert.equal(failed.log.at(-1), "release");
  assert.deepEqual(await playback({ launched: { ok: false, cancelled: true } }).play(), { ok: false, cancelled: true });
});
