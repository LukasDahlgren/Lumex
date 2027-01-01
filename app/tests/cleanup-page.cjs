const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const renderer = path.resolve(__dirname, "../src/renderer");
const ID = "00000000-0000-4000-8000-000000000001";

function handlers({ isLabEnabled = () => true } = {}) {
  const filename = path.join(dist, "main/ipc/tracks.js");
  const calls = [];
  const note = (name, result) => (...args) => { calls.push([name, ...args]); return result; };
  const mocks = {
    "../media-ai-client": {
      getMediaAiAddress: () => ({ url: "http://example.com", source: "environment", error: "Use an address on this computer." }),
      createMediaAiClient: () => assert.fail("a refused address is never contacted"),
      setMediaAiUrl() { throw new Error("Use an address on this computer."); },
    },
    "../track-library": { getTrackLibrary: () => ({ scan: async (...args) => { calls.push(["scan", ...args]); if (args[0] === "Busy.mkv") throw new Error("already running"); },
      cancel: note("cancel"), languagesChanged: note("languagesChanged"), apply: note("apply"), cleanReady: note("cleanReady", 2), convertSubtitles: note("convertSubtitles"), decideSubtitle: note("decideSubtitle"), state: () => ({}) }) },
    "../track-languages": { getTrackLanguagesState: () => ({ audio: ["en"], subtitles: [], available: [] }),
      setTrackLanguages(patch) { if (!Array.isArray(patch?.audio)) throw new Error("Choose languages from the list."); return { before: "old", after: "new" }; } },
    "../track-service": { getTrackReviews: () => ({ snippet: note("snippet", Buffer.from("RIFF")), decide: note("decide", true), dismiss: note("dismiss", true) }) },
    "../jobs": { convertPictureSubtitles: async (...args) => { calls.push(["convertPictures", ...args]); return "job"; } },
    "../title-fixer": { getTitleFixer: () => ({ scan: async (...args) => { calls.push(["titleScan", ...args]); },
      cancel: note("titleCancel"), apply: note("titleApply"), applyAllVerified: note("titleApplyAll", { applied: 3, failed: 0, errors: [] }), dismiss: note("titleDismiss", true), state: () => ({ scan: { running: false, done: 0, total: 0 }, apply: { running: false, done: 0, total: 0 }, review: [] }) }) },
    "../folders": { getFolders: () => ({}) },
    "../franchise-detector": { getFranchiseDetector: () => assert.fail("not used here") },
    "../diagnostic-log": { diagnosticLog() {} },
    "../labs": { isLabEnabled, labDisabledError: (k) => `${k} disabled` },
    "./shared": { errorMessage: (error) => error.message, sanitizeRelPath: (raw) => typeof raw === "string" && raw && !raw.split(/[\\/]/).includes("..") ? raw : null },
  };
  const mod = new Module(filename, module);
  mod.require = (id) => id in mocks ? mocks[id] : assert.fail(`unexpected ${id}`);
  mod._compile(fs.readFileSync(filename, "utf8"), filename);
  const found = {};
  mod.exports.registerTracksIpcHandlers({ handleTrusted: (channel, run) => { found[channel.replace("lumex:", "")] = (...args) => run({}, ...args); } });
  return { ipc: found, calls };
}

test("track requests from the window are validated before anything runs", async () => {
  const { ipc, calls } = handlers();
  for (const args of [[], ["../x", "audio", 0, 0], [ID, "video", 0, 0], [ID, "audio", -1, 0], [ID, "audio", 0, "../review.json"], [ID, "audio", 1.5, 0], [ID, "audio", 0, 1e9]]) {
    assert.equal(ipc.getTrackSnippet(...args), null);
  }
  for (const args of [[ID, "audio", 0, "fr"], [ID, "audio", 0], [ID, "audio", "0", "en"], [{}, "audio", 0, "en"]]) assert.equal(ipc.decideTrack(...args).ok, false);
  for (const args of [[ID, null], [ID, "fr"], [ID], ["../x", "en"], [{}, "delete"]]) assert.equal(ipc.decideSubtitle(...args).ok, false);
  for (const raw of ["../x.mkv", "@local/1/x.mkv", 7, {}]) {
    assert.equal((await ipc.scanTracks(raw)).ok, false);
    assert.equal(ipc.cleanReadyTracks(raw).ok, false);
    assert.equal((await ipc.convertPictureSubtitles(raw)).ok, false);
  }
  for (const raw of [undefined, "x", 3]) assert.deepEqual([ipc.applyTrackReview(raw).ok, ipc.dismissTrackReview(raw).ok], [false, false]);
  for (const raw of ["../x.mkv", 7, {}, [], ["../x.mkv"]]) assert.equal((await ipc.scanMessyTitles(raw)).ok, false);
  for (const raw of [undefined, "x", 3]) assert.deepEqual([(await ipc.applyTitleReview(raw)).ok, ipc.dismissTitleReview(raw).ok], [false, false]);
  assert.equal((await ipc.applyTitleReview(ID, -5)).ok, false);
  assert.equal((await ipc.applyTitleReview(ID, "603")).ok, false);
  assert.deepEqual(calls, []);

  assert.equal(ipc.getTrackSnippet(ID, "audio", 0, 2).toString(), "RIFF");
  assert.deepEqual([ipc.decideTrack(ID, "sub", 3, "sv"), ipc.decideTrack(ID, "sub", 3, null)], [{ ok: true }, { ok: true }]);
  assert.deepEqual([await ipc.scanTracks(), await ipc.scanTracks("Busy.mkv"), ipc.cleanReadyTracks("A.mkv")],
    [{ ok: true }, { ok: false, error: "already running" }, { ok: true, queued: 2 }]);
  assert.deepEqual(ipc.decideSubtitle(ID, "da"), { ok: true });
  assert.deepEqual([await ipc.scanMessyTitles(), await ipc.scanMessyTitles("@local/1/clip.mkv"), await ipc.scanMessyTitles(["a.mkv", "b.mkv"]), await ipc.applyTitleReview(ID, 603), await ipc.applyAllVerifiedTitles(), ipc.dismissTitleReview(ID)],
    [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: true, applied: 3 }, { ok: true }]);
  assert.equal((await ipc.convertPictureSubtitles()).ok, false, "never the whole library");
  assert.deepEqual(await ipc.convertPictureSubtitles("A.mkv"), { ok: true });
  assert.deepEqual(calls.at(-1), ["convertPictures", "A.mkv"]);
  assert.equal(calls.length, 14);
});

test("picture subtitles can be converted on a cleaned cloud movie, but not on a local or missing one", () => {
  const source = fs.readFileSync(path.join(renderer, "app/edit-modal.js"), "utf8");
  const check = source.match(/function canConvertSubtitles\(movie\) \{[\s\S]*?\n\}/)[0];
  const allowed = (movie, lab = true) => vm.runInNewContext(`${check}; canConvertSubtitles(movie)`, {
    movie, isLocalMovie: ({ source: from }) => from === "local", isMovieMissing: ({ missing }) => Boolean(missing), window: { LumexLabs: { isEnabled: () => lab } },
  });
  const cleaned = { isVideo: true, meta: { sanitized: { cleanedAt: "x" } } };
  assert.deepEqual([allowed(cleaned), allowed(cleaned, false), allowed({ ...cleaned, source: "local" }), allowed({ ...cleaned, missing: true })], [true, false, false, false]);
});

test("the languages to keep can be changed without any Lab, and a bad list changes nothing", () => {
  const { ipc, calls } = handlers({ isLabEnabled: () => false });
  assert.deepEqual(ipc.getTrackLanguages().audio, ["en"]);
  assert.equal(ipc.setTrackLanguages({ audio: "en" }).ok, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(ipc.setTrackLanguages({ audio: ["fr"] }), { ok: true });
  assert.deepEqual(calls, [["languagesChanged", "old", "new"]]);
});

test("a refused service address is shown and never contacted", async () => {
  const { ipc } = handlers();
  assert.deepEqual(await ipc.getMediaAiStatus(), { url: "http://example.com", source: "environment", online: false, error: "Use an address on this computer." });
  assert.equal(ipc.setMediaAiUrl("http://example.com").ok, false);
});

test("the Cleanup page plays clips from memory only and writes file text as text", () => {
  const source = fs.readFileSync(path.join(renderer, "cleanup-page.js"), "utf8");
  const html = fs.readFileSync(path.join(renderer, "index.html"), "utf8");
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML|\.style\b|eval\(/);
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /media-src blob:;/);
  assert.equal(csp.match(/blob:/g).length, 1);
  for (const [, id] of source.matchAll(/\$\("([\w-]+)"\)/g)) assert.ok(html.includes(`id="${id}"`), id);
});

test("track facts read naturally", () => {
  const context = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(renderer, "cleanup-page.js"), "utf8"), context);
  const { describeEntry, describeScan, formatSaving, countWaiting } = context.window.LumexCleanup;
  assert.equal(describeEntry({ type: "audio", reason: "language", guesses: [{ name: "Danish", prob: 0.62 }, { name: "Norwegian", prob: 0.34 }] }), "Danish 62% · Norwegian 34%");
  assert.equal(describeEntry({ type: "audio", reason: "language", guesses: [], speechSeconds: 0 }), "No speech heard in the clips");
  assert.equal(describeEntry({ type: "audio", reason: "original", language: "French", guesses: [] }), "French. Is this the original language?");
  assert.deepEqual([...describeScan("tracks", { running: true, done: 3, total: 9 })], ["Scanning", "3 of 9 · Waiting until nothing is playing"]);
  assert.deepEqual([...describeScan("names", { running: true, done: 3, total: 9 })], ["Scanning", "3 of 9"]);
  assert.deepEqual([...describeScan("tracks", { running: false, summary: { checked: 1, cancelled: false } }, "1 clean")], ["1 movie checked", "1 clean"]);
  assert.equal(describeScan("names", { running: false, summary: { checked: 2, cancelled: true } })[0], "Stopped after 2 files");
  assert.deepEqual({ ...countWaiting() }, { tracks: 0, names: 0, collections: 0 });
  assert.deepEqual({ ...countWaiting({ review: [{}, { cleaning: true }], subtitles: { review: [{}, {}] }, ready: [{}, { cleaning: true }] }, { review: [{}] }, { review: [] }) }, { tracks: 4, names: 1, collections: 0 });
  assert.deepEqual([formatSaving(0), formatSaving(1000), formatSaving(8e7), formatSaving(2.34e9)], ["", "about 1 MB", "about 80 MB", "about 2.3 GB"]);
});

test("every setting has a pane, a tab and a way to save", () => {
  const html = fs.readFileSync(path.join(renderer, "index.html"), "utf8");
  const settings = fs.readFileSync(path.join(renderer, "tv-settings.js"), "utf8");
  const names = (attribute) => [...html.matchAll(new RegExp(`${attribute}="([\\w-]+)"`, "g"))].map(([, name]) => name).sort();
  assert.deepEqual(names("data-settings-tab"), names("data-settings-pane"));
  // Text fields only save through their own button.
  for (const id of names("data-save-field")) assert.match(settings, new RegExp(`textField\\((\\$\\("${id}"\\)|${id}),`), id);
  // Links from other pages open these.
  for (const name of ["web-share", "tv", "discover", "local-ai"]) assert.ok(names("data-settings-tab").includes(name), name);
});
