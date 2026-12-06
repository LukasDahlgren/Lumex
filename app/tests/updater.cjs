const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const source = fs.readFileSync(path.join(dist, "main/updater.js"), "utf8");

const completeAssets = ["latest.yml", "Lumex-1.0.11-win-x64-setup.exe"];

function fixture(t, { tag = "v1.0.10", assets = completeAssets, httpStatus = 200, checkError, normal = false, windowsStore = false } = {}) {
  const states = [];
  const openedUrls = [];
  const autoUpdater = new EventEmitter();
  let requests = 0;
  let updateChecks = 0;
  autoUpdater.setFeedURL = () => {};
  autoUpdater.checkForUpdates = async () => {
    updateChecks++;
    autoUpdater.emit("checking-for-update");
    if (normal) {
      autoUpdater.emit("update-available", { version: "1.0.11" });
      return;
    }
    const err = checkError || Object.assign(new Error("Cannot find latest.yml in the release"), {
      code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
    });
    autoUpdater.emit("error", err);
    throw err;
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, process: { platform: "win32", windowsStore, env: { LUMEX_GH_TOKEN: "fixture" } },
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
      return { status: httpStatus, ok: httpStatus === 200, json: async () => ({ tag_name: tag, assets: assets.map((name) => ({ name })) }) };
    },
    AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval,
  }, { filename: "updater.js" });
  const updater = module.exports;
  updater.initAutoUpdater({
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (_, state) => states.push(state) } }),
    beforeInstall: () => { throw new Error("Must not install during a check"); },
  });
  t.after(() => updater.stopAutoUpdater());
  return { updater, autoUpdater, states, openedUrls, requests: () => requests, updateChecks: () => updateChecks };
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
