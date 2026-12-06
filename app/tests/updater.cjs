const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const source = fs.readFileSync(path.join(dist, "main/updater.js"), "utf8");

const completeAssets = ["latest.yml", "Lumex-1.0.11-win-x64-setup.exe"];

function fixture(t, options = {}) {
  const cfg = {
    tag: "v1.0.10",
    assets: completeAssets,
    httpStatus: 200,
    checkError: undefined,
    normal: false,
    windowsStore: false,
    ...options,
  };
  const states = [];
  const openedUrls = [];
  const intervals = [];
  const autoUpdater = new EventEmitter();
  let requests = 0;
  let updateChecks = 0;
  autoUpdater.setFeedURL = () => {};
  autoUpdater.checkForUpdates = async () => {
    updateChecks++;
    autoUpdater.emit("checking-for-update");
    if (cfg.normal) {
      autoUpdater.emit("update-available", { version: cfg.tag.replace(/^v/i, "") });
      return;
    }
    const err = cfg.checkError || Object.assign(new Error("Cannot find latest.yml in the release"), {
      code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
    });
    autoUpdater.emit("error", err);
    throw err;
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, process: { platform: "win32", windowsStore: cfg.windowsStore, env: { LUMEX_GH_TOKEN: "fixture" } },
    require(name) {
      if (name === "electron") return {
        app: { getVersion: () => "1.0.10", isPackaged: true },
        Notification: { isSupported: () => false }, shell: { openExternal: async (url) => openedUrls.push(url) },
      };
      if (name === "electron-updater") return { autoUpdater };
      if (name === "./config") return {};
      if (name === "./tray") return {};
      return require(name);
    },
    async fetch() {
      requests++;
      if (cfg.fetchHook) return cfg.fetchHook();
      return { status: cfg.httpStatus, ok: cfg.httpStatus === 200, json: async () => ({ tag_name: cfg.tag, assets: cfg.assets.map((name) => ({ name })) }) };
    },
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval(fn, ms) {
      const handle = setInterval(fn, ms);
      intervals.push({ fn, ms, handle });
      return handle;
    },
    clearInterval,
  }, { filename: "updater.js" });
  const updater = module.exports;
  updater.initAutoUpdater({
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (_, state) => states.push(state) } }),
    beforeInstall: () => { throw new Error("Must not install during a check"); },
  });
  t.after(() => updater.stopAutoUpdater());
  return { updater, autoUpdater, cfg, states, openedUrls, intervals, requests: () => requests, updateChecks: () => updateChecks };
}

test("Store builds leave updates to Microsoft Store", async (t) => {
  const { updater, openedUrls, requests, updateChecks } = fixture(t, { windowsStore: true });
  assert.equal((await updater.checkForUpdates()).canAutoInstall, false);
  assert.deepEqual(openedUrls, []);
  assert.equal((await updater.checkForUpdates(true)).message, "Updates are managed by Microsoft Store.");
  assert.deepEqual(openedUrls, ["ms-windows-store://downloadsandupdates"]);
  assert.equal(requests(), 0);
  assert.equal(updateChecks(), 0);
});

test("the current release reports up to date before requesting update metadata", async (t) => {
  const { updater, states, requests, updateChecks } = fixture(t, { assets: [] });
  const state = await updater.checkForUpdates(true);
  assert.equal(state.status, "not-available");
  assert.equal(state.message, "Lumex v1.0.10 is up to date.");
  assert.equal(state.latestVersion, "1.0.10");
  assert.equal(state.manual, true);
  assert.equal(requests(), 1);
  assert.equal(updateChecks(), 0);
  assert.ok(states.every((state) => state.status !== "error"));
});

for (const assets of [[], ["latest-mac.yml", "Lumex-1.0.11-mac-arm64.dmg"], [completeAssets[0]], [completeAssets[1]]]) {
  test(`an unfinished Windows release reports up to date: ${JSON.stringify(assets)}`, async (t) => {
    const { updater, states, updateChecks } = fixture(t, { tag: "v1.0.11", assets });
    const state = await updater.checkForUpdates(true);
    assert.equal(state.status, "not-available");
    assert.equal(state.latestVersion, "1.0.10");
    assert.equal(state.message, "Lumex v1.0.10 is up to date.");
    assert.equal(updateChecks(), 0);
    assert.ok(states.every((state) => state.status !== "error" && state.status !== "available"));
  });
}

test("missing metadata during publication never flashes an error", async (t) => {
  const { updater, states, updateChecks } = fixture(t, { tag: "v1.0.11" });
  assert.equal((await updater.checkForUpdates(true)).status, "not-available");
  assert.equal(updateChecks(), 1);
  assert.ok(states.every((state) => state.status !== "error"));
});

for (const options of [{ httpStatus: 404 }, { httpStatus: 500 }, { tag: "" }, { tag: "invalid" }]) {
  test(`an unverified release never claims the app is up to date: ${JSON.stringify(options)}`, async (t) => {
    const { updater } = fixture(t, options);
    assert.equal((await updater.checkForUpdates(true)).status, "error");
  });
}

test("unrelated updater errors remain errors", async (t) => {
  const { updater, requests } = fixture(t, { tag: "v1.0.11", checkError: new Error("Connection failed") });
  assert.equal((await updater.checkForUpdates(true)).status, "error");
  assert.equal(requests(), 1);
});

test("a ready newer Windows release waits for the download action", async (t) => {
  const { updater, autoUpdater, requests, updateChecks } = fixture(t, { tag: "v1.0.11", normal: true });
  const state = await updater.checkForUpdates(true);
  assert.equal(state.status, "available");
  assert.equal(state.latestVersion, "1.0.11");
  assert.equal(state.canAutoInstall, true);
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.disableDifferentialDownload, true);
  assert.equal(autoUpdater.disableWebInstaller, true);
  assert.equal(requests(), 1);
  assert.equal(updateChecks(), 1);
});

test("checks preserve download progress and the ready-to-restart state", async (t) => {
  const { updater, autoUpdater, requests } = fixture(t, { tag: "v1.0.11", normal: true });
  autoUpdater.downloadUpdate = async () => {
    assert.equal(updater.getUpdateState().status, "downloading");
    autoUpdater.emit("download-progress", { percent: 40 });
    const during = await updater.checkForUpdates();
    assert.equal(during.status, "downloading");
    assert.equal(during.percent, 40);
    autoUpdater.emit("update-downloaded", { version: "1.0.11" });
  };

  await updater.checkForUpdates();
  assert.equal((await updater.downloadUpdate()).ok, true);
  assert.equal((await updater.checkForUpdates()).status, "downloaded");
  assert.equal(requests(), 1);
});

test("a failed download restores the download action for retry", async (t) => {
  const { updater, autoUpdater } = fixture(t, { tag: "v1.0.11", normal: true });
  autoUpdater.downloadUpdate = async () => {
    const err = new Error("Connection failed");
    autoUpdater.emit("error", err);
    throw err;
  };

  await updater.checkForUpdates();
  const result = await updater.downloadUpdate();
  assert.equal(result.ok, false);
  assert.match(result.error, /Connection failed/);
  assert.equal(updater.getUpdateState().status, "available");
});

test("background checks also treat an unfinished build as up to date", async (t) => {
  const { updater } = fixture(t, { tag: "v1.0.11", assets: [] });
  const state = await updater.checkForUpdates(false);
  assert.equal(state.status, "not-available");
  assert.equal(state.manual, false);
});

test("periodic 10-minute poll surfaces newly published updates automatically", async (t) => {
  const { updater, cfg, intervals } = fixture(t, { tag: "v1.0.10", normal: true });
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 10 * 60 * 1000);

  assert.equal((await updater.checkForUpdates(false)).status, "not-available");

  cfg.tag = "v1.0.11";
  intervals[0].fn();
  await new Promise((resolve) => setImmediate(resolve));

  const state = updater.getUpdateState();
  assert.equal(state.status, "available");
  assert.equal(state.latestVersion, "1.0.11");
});

test("background re-checks keep an offered update visible without flickering or clearing on error", async (t) => {
  const { updater, cfg, states } = fixture(t, { tag: "v1.0.11", normal: true });
  await updater.checkForUpdates(false);
  assert.equal(updater.getUpdateState().status, "available");

  states.length = 0;
  await updater.checkForUpdates(false);
  assert.equal(updater.getUpdateState().status, "available");
  assert.ok(states.every((s) => s.status !== "checking" && s.status !== "error"));

  // Transient network failure during a background re-check preserves the offered update.
  states.length = 0;
  cfg.httpStatus = 500;
  const afterFailure = await updater.checkForUpdates(false);
  assert.equal(afterFailure.status, "available");
  assert.equal(afterFailure.latestVersion, "1.0.11");
  assert.ok(states.every((s) => s.status !== "checking" && s.status !== "error"));
});

test("downloadUpdate waits for an in-flight background re-check before downloading", async (t) => {
  const { updater, autoUpdater, cfg } = fixture(t, { tag: "v1.0.11", normal: true });
  await updater.checkForUpdates(false);
  assert.equal(updater.getUpdateState().status, "available");

  let releaseFetch;
  let fetchStarted;
  const fetchReady = new Promise((resolve) => { fetchStarted = resolve; });
  cfg.fetchHook = () => new Promise((resolve) => {
    fetchStarted();
    releaseFetch = () => resolve({
      status: 200,
      ok: true,
      json: async () => ({ tag_name: "v1.0.11", assets: completeAssets.map((name) => ({ name })) }),
    });
  });

  let downloaded = false;
  autoUpdater.downloadUpdate = async () => {
    downloaded = true;
    autoUpdater.emit("update-downloaded", { version: "1.0.11" });
  };

  const recheckPromise = updater.checkForUpdates(false);
  await fetchReady;
  const downloadPromise = updater.downloadUpdate();
  assert.equal(downloaded, false);

  releaseFetch();
  await recheckPromise;
  const result = await downloadPromise;
  assert.equal(result.ok, true);
  assert.equal(downloaded, true);
  assert.equal(updater.getUpdateState().status, "downloaded");
});
