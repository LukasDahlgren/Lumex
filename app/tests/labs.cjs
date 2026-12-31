"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const renderer = path.resolve(__dirname, "../src/renderer");

const config = require(path.join(dist, "main/config.js"));
const labs = require(path.join(dist, "main/labs.js"));
const {
  LABS_FEATURE_KEYS,
  DEFAULT_LABS_SETTINGS,
  getLabsSettings,
  getLabsState,
  isLabEnabled,
  updateLabsSettings,
  setAllLabsEnabled,
  onLabsChanged,
  resetLabsCacheForTests,
} = labs;

function withTempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-labs-test-"));
  const origGetDataDir = config.getDataDir;
  config.getDataDir = () => dir;
  resetLabsCacheForTests();
  t.after(() => {
    config.getDataDir = origGetDataDir;
    resetLabsCacheForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function clearLabsEnv(t) {
  const envKeys = [
    "LUMEX_MEDIA_AI_URL",
    "LUMEX_SYNC_URL",
    "LUMEX_SYNC_TOKEN",
    "LUMEX_WEB_SHARE_DOMAIN",
    "LUMEX_GATEWAY_SERVICE_KEY_FILE",
    "LUMEX_LOCAL_CONTROL",
    "LUMEX_TRACE_DRIVE",
    "LUMEX_TRACE_PLAYBACK",
    "LUMEX_PROFILE_MAC",
    "LUMEX_PROFILE_WINDOWS",
  ];
  const saved = {};
  for (const key of envKeys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  t.after(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test("fresh install defaults all 7 Labs features to off", (t) => {
  clearLabsEnv(t);
  const dir = withTempDataDir(t);

  assert.equal(LABS_FEATURE_KEYS.length, 7);
  const state = getLabsState();
  assert.deepEqual(state.features, DEFAULT_LABS_SETTINGS);
  assert.deepEqual(state.migrated, []);
  for (const key of LABS_FEATURE_KEYS) {
    assert.equal(isLabEnabled(key), false, `${key} must be off on a fresh install`);
  }
  assert.equal(fs.existsSync(path.join(dir, "labs-settings.json")), false);
});

test("existing install migrates configured Labs features once and respects turning them off without deleting data", (t) => {
  clearLabsEnv(t);
  const dir = withTempDataDir(t);

  // Seed existing config/data files for several Labs features.
  const mediaAiFile = path.join(dir, "media-ai-settings.json");
  const remoteHostFile = path.join(dir, "remote-host.json");
  const syncFile = path.join(dir, ".lumex-sync.json");
  const trackReviewFile = path.join(dir, "track-review.json");
  const webShareSettingsFile = path.join(dir, "web-share-settings.json");
  const localControlFile = path.join(dir, "local-control.json");
  const trustFile = path.join(dir, "web-share-trust.json");
  const debugFile = path.join(dir, "mpv-debug-options.txt");

  fs.writeFileSync(mediaAiFile, JSON.stringify({ url: "http://127.0.0.1:8788" }));
  fs.writeFileSync(remoteHostFile, JSON.stringify({ url: "https://host.example.com", enabled: true }));
  fs.writeFileSync(syncFile, JSON.stringify({ url: "https://sync.example.com", token: "tok" }));
  fs.writeFileSync(trackReviewFile, JSON.stringify({ items: [{ id: "1", path: "Movie.mkv" }] }));
  fs.writeFileSync(webShareSettingsFile, JSON.stringify({ accessMode: "public", customDomain: "watch.example.com" }));
  fs.writeFileSync(localControlFile, JSON.stringify({ port: 12345 }));
  fs.writeFileSync(trustFile, JSON.stringify({ devices: [{ id: "tv-1" }] }));
  fs.writeFileSync(debugFile, "gpu-debug=yes\n");

  const migratedState = getLabsState();
  for (const key of LABS_FEATURE_KEYS) {
    assert.equal(migratedState.features[key], true, `expected ${key} to be migrated on`);
    assert.ok(migratedState.migrated.includes(key), `expected ${key} in migrated list`);
  }
  assert.equal(fs.existsSync(path.join(dir, "labs-settings.json")), true);

  // Turning a migrated feature off persists and survives reload, without deleting its files.
  updateLabsSettings({ localAi: false, remoteHost: false, cloudSync: false });
  resetLabsCacheForTests();
  const afterReload = getLabsSettings();
  assert.equal(afterReload.localAi, false);
  assert.equal(afterReload.remoteHost, false);
  assert.equal(afterReload.cloudSync, false);
  assert.equal(afterReload.publicGateway, true);

  // Underlying user data files must remain intact on disk.
  for (const file of [
    mediaAiFile,
    remoteHostFile,
    syncFile,
    trackReviewFile,
    webShareSettingsFile,
    localControlFile,
    trustFile,
    debugFile,
  ]) {
    assert.equal(fs.existsSync(file), true, `${path.basename(file)} must not be deleted`);
  }
});

test("Track Tools keeps the setting saved while it was called Deep Clean & Track Tools", (t) => {
  clearLabsEnv(t);
  const dir = withTempDataDir(t);
  const file = path.join(dir, "labs-settings.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, features: { deepCleanTools: true }, migrated: ["deepCleanTools"] }));
  assert.equal(isLabEnabled("trackTools"), true);
  assert.deepEqual(getLabsState().migrated, ["trackTools"]);
  updateLabsSettings({ trackTools: false });
  resetLabsCacheForTests();
  assert.equal(isLabEnabled("trackTools"), false);
  assert.equal("deepCleanTools" in JSON.parse(fs.readFileSync(file, "utf8")).features, false);
});

test("settings and trust data from the removed TV app load without errors and are left alone", (t) => {
  clearLabsEnv(t);
  const dir = withTempDataDir(t);
  const file = path.join(dir, "labs-settings.json");
  const trustFile = path.join(dir, "web-share-trust.json");
  const trust = JSON.stringify({ version: 1, hostId: "host", devices: [{ deviceId: "tv-1", name: "TV", role: "player" }] });
  fs.writeFileSync(file, JSON.stringify({ version: 1, features: { tizenTv: true, cloudSync: true }, migrated: ["tizenTv"] }));
  fs.writeFileSync(trustFile, trust);

  const state = getLabsState();
  assert.equal(state.features.cloudSync, true);
  assert.equal("tizenTv" in state.features, false);
  assert.deepEqual(state.migrated, []);
  updateLabsSettings({ cloudSync: false });
  resetLabsCacheForTests();
  assert.equal(isLabEnabled("cloudSync"), false);
  assert.equal(fs.readFileSync(trustFile, "utf8"), trust);
});

test("setAllLabsEnabled toggles all 7 features and notifies subscribers", (t) => {
  clearLabsEnv(t);
  withTempDataDir(t);

  const events = [];
  const off = onLabsChanged((next, prev, changed) => {
    events.push({ next, prev, changed });
  });
  t.after(off);

  const enabled = setAllLabsEnabled(true);
  for (const key of LABS_FEATURE_KEYS) {
    assert.equal(enabled.features[key], true);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].changed.length, 7);

  const disabled = setAllLabsEnabled(false);
  for (const key of LABS_FEATURE_KEYS) {
    assert.equal(disabled.features[key], false);
  }
  assert.equal(events.length, 2);
  assert.equal(events[1].changed.length, 7);
});

test("main-process modules enforce Labs gates when disabled", async (t) => {
  clearLabsEnv(t);
  const dir = withTempDataDir(t);

  // 1. Local AI
  const { setMediaAiUrl, createMediaAiClient } = require(path.join(dist, "main/media-ai-client.js"));
  assert.throws(() => setMediaAiUrl("http://127.0.0.1:9000"), /Settings → Labs/);
  assert.throws(() => createMediaAiClient(), /Settings → Labs/);

  // 2. Diagnostics
  const { isDriveTraceEnabled } = require(path.join(dist, "main/drive-trace.js"));
  const { isPlaybackTraceEnabled } = require(path.join(dist, "main/playback-trace.js"));
  const { macProfileEnabled } = require(path.join(dist, "main/mac-profile.js"));
  const { windowsProfileEnabled } = require(path.join(dist, "main/windows-profile.js"));
  process.env.LUMEX_TRACE_DRIVE = "1";
  process.env.LUMEX_TRACE_PLAYBACK = "1";
  assert.equal(isDriveTraceEnabled(), false);
  assert.equal(isPlaybackTraceEnabled(), false);
  assert.equal(macProfileEnabled("darwin", ["electron", ".", "--profile-mac"]), false);
  assert.equal(windowsProfileEnabled("win32", ["electron", ".", "--profile-windows"]), false);

  // 3. Remote Host
  const { getRemoteHostState, connectRemoteHost } = require(path.join(dist, "main/remote-host.js"));
  assert.equal(getRemoteHostState().enabled, false);
  assert.equal(getRemoteHostState().status, "off");
  const connectRes = await connectRemoteHost({ url: "https://host.example.com", password: "pw" });
  assert.equal(connectRes.ok, false);
  assert.match(connectRes.error, /Settings → Labs/);

  // 4. Cloud Sync (stays disabled for remote sync while local prefs remain intact)
  const { getSyncStatus, isSharedCacheEnabled } = {
    ...require(path.join(dist, "main/cloud-sync.js")),
    ...require(path.join(dist, "main/shared-cache.js")),
  };
  assert.equal(getSyncStatus().enabled, false);
  assert.equal(isSharedCacheEnabled(), false);

  // 5. External Local Control (does not start server or create file when disabled)
  const { startLocalControl, stopLocalControl } = require(path.join(dist, "main/local-control.js"));
  const controlFile = path.join(dir, "local-control-test.json");
  t.after(() => stopLocalControl());
  await startLocalControl({
    getSharing: () => ({ switches: { browser: { on: false, busy: false }, tv: { on: false, busy: false }, dlna: { on: false, busy: false } }, streams: [], bitsPerSecond: 0, pending: [] }),
    act: async () => ({ ok: true }),
  }, controlFile);
  assert.equal(fs.existsSync(controlFile), false);

  // 6. Public Web Share Gateway
  const { createWebShareManagementClient } = require(path.join(dist, "main/web-share-management.js"));
  const mgmt = createWebShareManagementClient({
    request: async () => ({ ok: true, status: 200, body: { accessMode: "public", gateway: { host: "watch.example.com" } } }),
  });
  const pubRes = await mgmt.setAccessMode("public");
  assert.equal(pubRes.ok, false);
  assert.match(pubRes.error, /Settings → Labs/);
});

test("Settings -> Labs UI has all 7 toggles, Enable all Labs, and renderer LumexLabs helper hides data-lab nodes", async () => {
  const html = fs.readFileSync(path.join(renderer, "index.html"), "utf8");
  assert.ok(html.includes('id="settingsTabLabs"'));
  assert.ok(html.includes('id="settingsPaneLabs"'));
  assert.ok(html.includes('id="labsEnableAllCheck"'));
  for (const key of LABS_FEATURE_KEYS) {
    assert.ok(html.includes(`data-lab-toggle="${key}"`), `missing toggle for ${key}`);
  }

  // Test renderer/app/labs.js in a minimal DOM sandbox.
  const nodes = [
    { getAttribute: (n) => (n === "data-lab" ? "localAi" : null), hidden: false },
    { getAttribute: (n) => (n === "data-lab" ? "trackTools,localAi" : null), hidden: false },
    { getAttribute: (n) => (n === "data-lab" ? "trackTools" : null), hidden: false },
  ];
  const toggledClasses = new Map();
  let current = { ...DEFAULT_LABS_SETTINGS };
  const doc = {
    body: { classList: { toggle: (cls, val) => toggledClasses.set(cls, val) } },
    querySelectorAll: (sel) => (sel === "[data-lab]" ? nodes : []),
    getElementById: () => null,
  };
  const win = {
    lumex: {
      getLabsSettings: async () => ({ features: { ...current }, migrated: [] }),
      updateLabsSettings: async (patch) => {
        current = { ...current, ...patch };
        return { features: { ...current }, migrated: [] };
      },
      setAllLabsEnabled: async (enabled) => {
        for (const k of LABS_FEATURE_KEYS) current[k] = Boolean(enabled);
        return { features: { ...current }, migrated: [] };
      },
      onLabsChanged: () => () => {},
    },
  };
  const ctx = vm.createContext({ window: win, document: doc });
  vm.runInContext(fs.readFileSync(path.join(renderer, "app/labs.js"), "utf8"), ctx);

  await win.LumexLabs.load();
  assert.deepEqual(nodes.map((n) => n.hidden), [true, true, true]);
  assert.equal(toggledClasses.get("lab-localAi"), false);

  await win.LumexLabs.set({ localAi: true });
  assert.deepEqual(nodes.map((n) => n.hidden), [false, false, true]);
  assert.equal(toggledClasses.get("lab-localAi"), true);

  await win.LumexLabs.setAll(true);
  assert.deepEqual(nodes.map((n) => n.hidden), [false, false, false]);

  await win.LumexLabs.setAll(false);
  assert.deepEqual(nodes.map((n) => n.hidden), [true, true, true]);
});
