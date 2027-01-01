// Settings panes for Performance, TMDB, Cloud storage and Cloud Sync, run against the ids in
// index.html with a small stand-in DOM. Headless: no window, network or settings files.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const renderer = path.resolve(__dirname, "../src/renderer");
const html = fs.readFileSync(path.join(renderer, "index.html"), "utf8");
const source = fs.readFileSync(path.join(renderer, "settings-panes.js"), "utf8");
const PANES = ["settingsPanePerformance", "settingsPaneTmdb", "settingsPaneCloud", "settingsPaneCloudSync"];
const SECRET = "secret-value-0123456789";

const openTag = (id) => html.match(new RegExp(`<[a-z]+[^>]*\\sid="${id}"[^>]*>`))?.[0];
const paneHtml = (id) => html.slice(html.indexOf(`id="${id}"`)).split("</section>")[0];
const settle = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup({ lab = true, ...bridge } = {}) {
  const nodes = new Map();
  const observers = [];
  const toasts = [];
  const calls = [];
  const document = { body: {}, activeElement: null, createElement: () => ({}) };
  class Node {
    constructor(tag) {
      this.id = tag.match(/\sid="([^"]+)"/)[1];
      this.isSelect = tag.startsWith("<select");
      this.hidden = /\shidden[\s>]/.test(tag);
      this.disabled = /\sdisabled[\s>]/.test(tag);
      this.dataset = {};
      this.listeners = {};
      this.classes = new Set();
      this.classList = { toggle: (name, on) => (on ? this.classes.add(name) : this.classes.delete(name)) };
      this.textContent = "";
      this.options = [];
      this.current = "";
    }
    get value() { return this.current; }
    // A real select shows nothing when told a value it has no option for.
    set value(next) { this.current = this.isSelect && !this.options.some(({ value }) => value === next) ? "" : next; }
    replaceChildren(...options) { this.options = options; }
    closest() { return this.hidden ? this : null; }
    focus() { if (!this.disabled) document.activeElement = this; }
    addEventListener(type, run) { (this.listeners[type] ??= []).push(run); }
    fire(type, event = {}) { for (const run of this.listeners[type] ?? []) run({ preventDefault() {}, ...event }); }
  }
  const $ = (id) => {
    if (!nodes.has(id)) {
      const tag = openTag(id);
      assert.ok(tag, `index.html has no #${id}`);
      nodes.set(id, new Node(tag));
    }
    return nodes.get(id);
  };
  const lumex = { getPerformanceSettings: async () => perf(), ...bridge };
  for (const [name, run] of Object.entries(lumex)) lumex[name] = (...args) => { calls.push([name, ...args]); return run(...args); };
  const context = vm.createContext({
    window: { LumexLabs: { isEnabled: () => lab } }, document,
    MutationObserver: class { constructor(run) { observers.push(run); } observe() {} },
  });
  vm.runInContext(source, context);
  $("settingsDialog").open = false;
  context.window.LumexSettingsPanes.init({ $, lumex, showToast: (text, tone) => toasts.push([tone, text]) });
  const show = async (pane) => {
    for (const id of PANES) $(id).hidden = id !== pane;
    $("settingsDialog").open = true;
    observers.forEach((run) => run());
    await settle();
  };
  const click = async (id) => { assert.equal($(id).disabled, false, `${id} is disabled`); $(id).focus(); $(id).fire("click"); await settle(); };
  const pick = async (id, value) => { $(id).value = value; $(id).fire("change"); await settle(); };
  const labels = (id) => $(id).options.map(({ textContent }) => textContent);
  const close = () => { $("settingsDialog").open = false; $("settingsDialog").fire("close"); observers.forEach((run) => run()); };
  const sent = (name) => calls.filter(([called]) => called === name).map(([, ...args]) => JSON.parse(JSON.stringify(args)));
  return { $, show, click, pick, labels, close, calls, sent, toasts, document, api: context.window.LumexSettingsPanes };
}

const AUTO = { browserStreams: "auto", conversions: "auto", sharingMbps: "auto", conversionMode: "auto" };
const perf = (settings = {}, conversion = { uses: "nvidia", downloads: true, active: 0 }) => ({
  settings: { ...AUTO, ...settings },
  automatic: { browserStreams: 4, conversions: 3, browserConversions: 1, dlnaConversions: 2, sharingMbps: 500 },
  ranges: { browserStreams: { min: 1, max: 8 }, conversions: { min: 1, max: 8 }, sharingMbps: { min: 5, max: 2500 } },
  conversion,
});
const tmdb = (over = {}) => ({ configured: false, source: null, saved: false, unreadable: false, ...over });
const sync = (over = {}) => ({ enabled: true, configured: false, source: null, url: "", saved: false, problem: null, ...over });
const cloud = (over = {}) => ({ current: "movies-crypt", next: "movies-crypt", source: "default", restartRequired: false, ...over });

test("every new control is in Settings, has a label, and Cloud Sync follows its Lab", () => {
  for (const [tab, pane] of [["Performance", "performance"], ["Tmdb", "tmdb"], ["Cloud", "cloud"], ["CloudSync", "cloud-sync"]]) {
    assert.match(openTag(`settingsTab${tab}`), new RegExp(`aria-controls="settingsPane${tab}" data-settings-tab="${pane}"`));
    assert.match(openTag(`settingsPane${tab}`), new RegExp(`aria-labelledby="settingsTab${tab}" data-settings-pane="${pane}"`));
  }
  assert.match(openTag("settingsTabCloudSync"), /data-lab="cloudSync"/);
  // labs.js would show a pane marked like this on top of the open one.
  assert.doesNotMatch(openTag("settingsPaneCloudSync"), /data-lab/);
  for (const id of ["tmdbKeyInput", "syncUrlInput", "syncTokenInput"]) {
    assert.match(html, new RegExp(`<label class="field">\\s*<span>[^<]+</span>\\s*<input id="${id}"`), id);
  }
  for (const id of ["tmdbKeyInput", "syncTokenInput"]) assert.match(openTag(id), /type="password"/);
  for (const id of ["perfStreams", "perfConversions", "perfUpload", "perfHardware", "cloudRemoteSelect"]) assert.match(openTag(id), /aria-label(ledby)?="/, id);
  for (const id of ["tmdbKeyError", "syncConnectionError", "cloudRemoteError", "perfError"]) assert.match(openTag(id), /role="alert"/, id);
  // Every id a label or description points at exists.
  for (const pane of PANES) {
    for (const [, ids] of paneHtml(pane).matchAll(/aria-(?:labelledby|describedby)="([^"]+)"/g)) {
      for (const id of ids.split(" ")) assert.ok(openTag(id), id);
    }
    for (const [, attributes] of paneHtml(pane).matchAll(/<button([^>]*)>/g)) assert.match(attributes, /type="button"/);
  }
  assert.match(paneHtml("settingsPaneTmdb"), /href="https:\/\/www\.themoviedb\.org\/settings\/api" target="_blank"/);
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML|localStorage|console\./);
  assert.ok(html.indexOf("./settings-panes.js") < html.indexOf("./app.js"), "app.js starts it");
  assert.match(fs.readFileSync(path.join(renderer, "app.js"), "utf8"), /LumexSettingsPanes\?\.init\(/);
});

test("arrow keys in the Settings list skip the tabs of Labs that are off", () => {
  const code = fs.readFileSync(path.join(renderer, "tv-settings.js"), "utf8");
  const body = code.match(/\$\("settingsNav"\)\?\.addEventListener\("keydown", (\(event\) => \{[\s\S]*?\n {2}\})\);/)[1];
  const settingsTabs = ["cloud", "cloud-sync", "tmdb"].map((name) => ({ dataset: { settingsTab: name }, hidden: name === "cloud-sync" }));
  const press = (from, key) => {
    let shown = null;
    vm.runInNewContext(`(${body})(event)`, {
      settingsTabs, document: { activeElement: settingsTabs[from] }, showSettingsPane: (name) => { shown = name; }, event: { key, preventDefault() {} },
    });
    return shown;
  };
  assert.deepEqual([press(0, "ArrowDown"), press(2, "ArrowUp"), press(0, "ArrowUp"), press(0, "End"), press(2, "Home")], ["tmdb", "cloud", "tmdb", "tmdb", "cloud"]);
});

test("nothing is checked until its pane is shown", async () => {
  const ui = setup({ listCloudRemotes: async () => ({ ok: true, remotes: [], unsupported: [], status: cloud() }) });
  await settle();
  assert.deepEqual(ui.calls, []);
  await ui.show("settingsPaneCloud");
  assert.deepEqual(ui.calls, [["listCloudRemotes"]]);
  ui.close();
  await ui.show("settingsPaneCloud");
  assert.equal(ui.calls.length, 2, "checked again the next time");
});

test("performance limits start on Automatic and save the changed field only", async () => {
  let saved = {};
  const ui = setup({
    getPerformanceSettings: async () => perf(saved),
    setPerformanceSettings: async (patch) => { saved = { ...saved, ...patch }; return perf(saved); },
  });
  assert.equal(ui.$("perfStreams").disabled, true, "not before the limits are known");
  await ui.show("settingsPanePerformance");
  const controls = ["perfStreams", "perfConversions", "perfUpload", "perfHardware"];
  assert.deepEqual(controls.map((id) => [ui.$(id).value, ui.$(id).disabled]), controls.map(() => ["auto", false]));
  assert.deepEqual(ui.labels("perfStreams"), ["Automatic (4)", "1", "2", "3", "4", "5", "6", "7", "8"]);
  assert.equal(ui.labels("perfUpload")[0], "Automatic (500 Mbps)");
  assert.equal(ui.$("perfHardwareHint").textContent, "Uses the NVIDIA graphics card.");

  await ui.pick("perfStreams", "2");
  await ui.pick("perfUpload", "20");
  await ui.pick("perfHardware", "cpu");
  await ui.pick("perfStreams", "auto");
  assert.deepEqual(ui.sent("setPerformanceSettings"), [[{ browserStreams: 2 }], [{ sharingMbps: 20 }], [{ conversionMode: "cpu" }], [{ browserStreams: "auto" }]]);
  assert.equal(ui.$("perfMessage").textContent, "Saved");
});

test("a saved upload limit outside the list still shows", async () => {
  const ui = setup({ getPerformanceSettings: async () => perf({ sharingMbps: 35 }) });
  await ui.show("settingsPanePerformance");
  assert.equal(ui.$("perfUpload").value, "35");
  assert.ok(ui.labels("perfUpload").includes("35 Mbps"));
});

test("a slow answer cannot undo a later choice, and a failed save shows what is saved", async () => {
  const answers = [];
  const ui = setup({ setPerformanceSettings: () => { const next = deferred(); answers.push(next); return next.promise; } });
  await ui.show("settingsPanePerformance");
  await ui.pick("perfStreams", "2");
  assert.equal(ui.$("perfMessage").textContent, "Saving…");
  await ui.pick("perfConversions", "5");
  answers[0].resolve(perf({ browserStreams: 2 }));
  await settle();
  assert.equal(ui.$("perfConversions").value, "5");
  answers[1].resolve(perf({ browserStreams: 2, conversions: 5 }));
  await settle();
  assert.deepEqual([ui.$("perfStreams").value, ui.$("perfConversions").value], ["2", "5"]);

  await ui.pick("perfStreams", "8");
  answers[2].reject(new Error("Error invoking remote method"));
  await settle();
  assert.equal(ui.$("perfStreams").value, "auto", "read again from the computer");
  assert.deepEqual([ui.$("perfError").hidden, ui.$("perfError").textContent], [false, "Could not save this setting. Try again."]);
  assert.equal(ui.$("perfMessage").textContent, "");
});

test("a computer that converts on the processor says so", () => {
  const { describeHardware } = setup().api;
  const hint = (conversion) => describeHardware({ conversion });
  assert.match(hint({ uses: "none", cpuReason: "no-hardware", downloads: false }), /^No supported graphics hardware was found.*original quality.*Converted downloads are not available\.$/);
  assert.match(hint({ uses: "cpu", cpuReason: "chosen", downloads: false }), /^Uses the processor/);
  assert.equal(hint({ uses: "apple", downloads: true }), "Uses the Mac video hardware.");
});

test("a TMDB key is checked, cleared from the field and never shown", async () => {
  const check = deferred();
  const ui = setup({ getTmdbKeyStatus: async () => tmdb(), saveTmdbKey: () => check.promise });
  await ui.show("settingsPaneTmdb");
  assert.deepEqual([ui.$("tmdbKeyTitle").textContent, ui.$("tmdbKeyRemoveBtn").hidden], ["No key yet", true]);
  await ui.click("tmdbKeySaveBtn");
  assert.deepEqual([ui.$("tmdbKeyError").textContent, ui.sent("saveTmdbKey").length], ["Paste your key first.", 0]);

  ui.$("tmdbKeyInput").value = ` ${SECRET} `;
  await ui.click("tmdbKeySaveBtn");
  assert.deepEqual([ui.$("tmdbKeySaveBtn").textContent, ui.$("tmdbKeySaveBtn").disabled, ui.$("tmdbKeyInput").readOnly], ["Checking…", true, true]);
  ui.$("tmdbKeyInput").fire("keydown", { key: "Enter" });
  check.resolve({ ok: true, status: tmdb({ configured: true, source: "saved", saved: true }) });
  await settle();
  assert.deepEqual(ui.sent("saveTmdbKey"), [[SECRET]], "once");
  assert.deepEqual([ui.$("tmdbKeyInput").value, ui.$("tmdbKeyTitle").textContent, ui.$("tmdbKeyError").hidden], ["", "Key saved", true]);
  assert.equal(ui.$("tmdbKeySaveBtn").disabled, false);
  assert.deepEqual(ui.toasts, [["ok", "TMDB accepted the key. It is saved."]]);
});

test("a refused TMDB key keeps the field and says why", async () => {
  const ui = setup({ getTmdbKeyStatus: async () => tmdb(), saveTmdbKey: async () => ({ ok: false, reason: "wrong-key", error: "TMDB does not accept this key.", status: tmdb() }) });
  await ui.show("settingsPaneTmdb");
  ui.$("tmdbKeyInput").value = SECRET;
  ui.$("tmdbKeyInput").fire("keydown", { key: "Enter" });
  await settle();
  assert.deepEqual([ui.$("tmdbKeyError").hidden, ui.$("tmdbKeyError").textContent], [false, "TMDB does not accept this key."]);
  assert.equal(ui.$("tmdbKeyInput").value, SECRET);
  assert.equal(ui.document.activeElement, ui.$("tmdbKeyInput"));
  ui.close();
  assert.equal(ui.$("tmdbKeyInput").value, "", "a typed key does not outlive the window");
});

test("TMDB_API_KEY locks the field, and a saved key can be removed", async () => {
  let status = tmdb({ configured: true, source: "environment", saved: true });
  const ui = setup({ getTmdbKeyStatus: async () => status, removeTmdbKey: async () => ({ ok: true, status: (status = tmdb()) }) });
  await ui.show("settingsPaneTmdb");
  assert.match(ui.$("tmdbKeyMeta").textContent, /TMDB_API_KEY.*not used now/);
  assert.deepEqual([ui.$("tmdbKeyInput").disabled, ui.$("tmdbKeySaveBtn").disabled, ui.$("tmdbKeyRemoveBtn").hidden], [true, true, false]);
  await ui.click("tmdbKeyRemoveBtn");
  assert.deepEqual([ui.$("tmdbKeyTitle").textContent, ui.$("tmdbKeyRemoveBtn").hidden], ["No key yet", true]);
  assert.equal(ui.document.activeElement, ui.$("tmdbKeyInput"), "the pressed button is gone");
  assert.equal(ui.api.describeTmdb(tmdb({ saved: true, unreadable: true })).tone, "warn");
});

test("an encrypted remote is chosen with a button and used after a restart", async () => {
  let status = cloud();
  const ui = setup({
    listCloudRemotes: async () => ({ ok: true, remotes: ["movies-crypt", "other"], unsupported: ["ö"], status }),
    chooseCloudRemote: async (next) => ({ ok: true, status: (status = cloud({ next, source: "saved", restartRequired: next !== "movies-crypt" })) }),
  });
  await ui.show("settingsPaneCloud");
  assert.deepEqual([ui.$("cloudRemoteHint").textContent, ui.$("cloudRemoteSelect").value, ui.$("cloudRemoteUseBtn").disabled], ["In use: movies-crypt", "movies-crypt", true]);
  assert.match(ui.$("cloudRemoteUnsupported").textContent, /cannot use these names: ö\./);
  await ui.pick("cloudRemoteSelect", "other");
  assert.deepEqual(ui.sent("chooseCloudRemote"), [], "browsing the menu changes nothing");
  await ui.click("cloudRemoteUseBtn");
  assert.deepEqual(ui.sent("chooseCloudRemote"), [["other"]]);
  assert.equal(ui.$("cloudRemoteHint").textContent, "Quit and reopen Lumex to use other. In use now: movies-crypt.");
  assert.deepEqual([ui.$("cloudRemoteSelect").value, ui.$("cloudRemoteUseBtn").disabled], ["other", true]);
  await ui.pick("cloudRemoteSelect", "movies-crypt");
  await ui.click("cloudRemoteUseBtn");
  assert.equal(ui.$("cloudRemoteHint").textContent, "In use: movies-crypt", "and back before the restart");
});

test("a remote that sync blocks explains the way out while the Lab is off", async () => {
  const ui = setup({
    lab: false,
    listCloudRemotes: async () => ({ ok: true, remotes: ["other"], unsupported: [], status: cloud() }),
    chooseCloudRemote: async () => ({ ok: false, reason: "sync-connected", error: "Remove its connection first.", status: cloud() }),
  });
  await ui.show("settingsPaneCloud");
  assert.deepEqual([ui.$("cloudRemoteSelect").value, ui.labels("cloudRemoteSelect")], ["", ["Choose…", "other"]]);
  await ui.pick("cloudRemoteSelect", "other");
  await ui.click("cloudRemoteUseBtn");
  assert.equal(ui.$("cloudRemoteError").textContent, "Remove its connection first. To do that, turn on Cloud Sync under Labs.");
  assert.equal(ui.$("cloudRemoteSelect").value, "other", "the choice stays");
});

test("no rclone, no remotes and LUMEX_REMOTE each replace the picker", async () => {
  const answers = [
    { ok: false, remotes: [], unsupported: [], error: "rclone was not found.", status: cloud() },
    { ok: true, remotes: [], unsupported: [], status: cloud() },
    { ok: true, remotes: ["movies-crypt"], unsupported: [], status: cloud() },
  ];
  const ui = setup({ listCloudRemotes: async () => answers.shift() });
  const view = () => [ui.$("cloudRemoteHint").textContent, ui.$("cloudRemotePick").hidden, ui.$("cloudRemoteRetry").hidden];
  await ui.show("settingsPaneCloud");
  assert.deepEqual(view(), ["rclone was not found.", true, false]);
  await ui.click("cloudRemoteRetryBtn");
  assert.deepEqual(view(), ["No encrypted remotes found. Create one with rclone, then check again.", true, false]);
  await ui.click("cloudRemoteRetryBtn");
  assert.deepEqual(view(), ["In use: movies-crypt", false, true]);

  const fixed = setup({ listCloudRemotes: async () => ({ ok: true, remotes: ["a1", "b2"], unsupported: [], status: cloud({ current: "a1", next: "a1", source: "environment" }) }) });
  await fixed.show("settingsPaneCloud");
  assert.match(fixed.$("cloudRemoteHint").textContent, /LUMEX_REMOTE/);
  assert.equal(fixed.$("cloudRemotePick").hidden, true);
});

test("Cloud Sync tests what was typed, then saves it and forgets the token", async () => {
  const url = "https://sync.example.com";
  const ui = setup({
    getSyncConnection: async () => sync(), testSyncConnection: async () => ({ ok: true }),
    saveSyncConnection: async () => ({ ok: true, status: sync({ configured: true, source: "saved", url, saved: true }) }),
    removeSyncConnection: async () => ({ ok: true, status: sync() }),
  });
  await ui.show("settingsPaneCloudSync");
  assert.equal(ui.$("syncConnectionTitle").textContent, "Not set up");
  ui.$("syncUrlInput").value = `${url} `;
  ui.$("syncTokenInput").value = SECRET;
  await ui.click("syncTestBtn");
  assert.equal(ui.$("syncConnectionMessage").textContent, "The connection works. It is not saved yet.");
  await ui.click("syncSaveBtn");
  assert.deepEqual([ui.sent("testSyncConnection"), ui.sent("saveSyncConnection")], [[[{ url, token: SECRET }]], [[{ url, token: SECRET }]]]);
  assert.deepEqual([ui.$("syncUrlInput").value, ui.$("syncTokenInput").value, ui.$("syncConnectionMeta").textContent], [url, "", url]);

  await ui.click("syncTestBtn");
  assert.deepEqual(ui.sent("testSyncConnection").at(-1), [], "nothing new typed: the connection in use");
  assert.equal(ui.$("syncConnectionMessage").textContent, "The connection works.");
  ui.$("syncUrlInput").value = "https://other.example.com";
  await ui.click("syncTestBtn");
  assert.deepEqual(ui.sent("testSyncConnection").at(-1), [{ url: "https://other.example.com", token: "" }], "the saved token stays with its server");

  await ui.click("syncConnectionRemoveBtn");
  assert.deepEqual([ui.$("syncConnectionTitle").textContent, ui.$("syncUrlInput").value, ui.$("syncConnectionRemoveBtn").hidden], ["Not set up", "", true]);
  assert.equal(ui.document.activeElement, ui.$("syncUrlInput"));
});

test("a failed sync test or save is shown at the field to fix", async () => {
  const answers = [
    { ok: false, reason: "wrong-token", error: "The sync server does not accept this token." },
    { ok: false, reason: "unreachable", error: "Lumex could not reach the sync server." },
  ];
  const ui = setup({
    getSyncConnection: async () => sync(), testSyncConnection: async () => answers.shift(),
    saveSyncConnection: async () => ({ ok: false, reason: "restart-first", error: "Restart Lumex first.", status: sync() }),
  });
  await ui.show("settingsPaneCloudSync");
  ui.$("syncUrlInput").value = "https://sync.example.com";
  ui.$("syncTokenInput").value = SECRET;
  await ui.click("syncTestBtn");
  assert.deepEqual([ui.$("syncConnectionError").textContent, ui.document.activeElement], ["The sync server does not accept this token.", ui.$("syncTokenInput")]);
  await ui.click("syncTestBtn");
  assert.equal(ui.document.activeElement, ui.$("syncUrlInput"));
  await ui.click("syncSaveBtn");
  assert.deepEqual([ui.$("syncConnectionError").textContent, ui.$("syncTokenInput").value], ["Restart Lumex first.", SECRET]);
  ui.close();
  assert.deepEqual([ui.$("syncUrlInput").value, ui.$("syncTokenInput").value], ["", ""]);
});

test("environment variables lock the sync fields, and a turned-off Lab asks nothing", async () => {
  const ui = setup({ getSyncConnection: async () => sync({ configured: true, source: "environment", url: "https://env.example.com" }), testSyncConnection: async () => ({ ok: true }) });
  await ui.show("settingsPaneCloudSync");
  assert.match(ui.$("syncConnectionMeta").textContent, /LUMEX_SYNC_URL/);
  assert.deepEqual(["syncUrlInput", "syncTokenInput", "syncSaveBtn", "syncTestBtn"].map((id) => ui.$(id).disabled), [true, true, true, false]);
  await ui.click("syncTestBtn");
  assert.deepEqual(ui.sent("testSyncConnection"), [[]]);
  const { describeSync } = ui.api;
  assert.deepEqual([describeSync(sync({ source: "file" })).title, describeSync(sync({ source: "saved", problem: "Enter it again." })).meta], ["Set up in a file", "Enter it again."]);

  const off = setup({ lab: false, getSyncConnection: async () => assert.fail("the Lab is off") });
  await off.show("settingsPaneCloudSync");
  assert.deepEqual(off.calls, []);
});

test("a result that arrives after leaving the pane becomes a toast", async () => {
  const check = deferred();
  const ui = setup({ getTmdbKeyStatus: async () => tmdb(), saveTmdbKey: () => check.promise });
  await ui.show("settingsPaneTmdb");
  ui.$("tmdbKeyInput").value = SECRET;
  await ui.click("tmdbKeySaveBtn");
  ui.close();
  check.resolve({ ok: false, reason: "unreachable", error: "Lumex could not reach TMDB.", status: tmdb() });
  await settle();
  assert.deepEqual(ui.toasts, [["err", "Lumex could not reach TMDB."]]);
});

test("TV quality is set in the app, and browsers have no host quality limit", () => {
  const home = html.slice(html.indexOf('id="homeSharePanel"'), html.indexOf('id="shareWayAway"'));
  const away = html.slice(html.indexOf('id="awayShareBlock"'), html.indexOf('id="shareWayTv"'));
  const tvs = html.slice(html.indexOf('id="sharingDlnaPanel"'), html.indexOf('id="sharingDlnaPending"'));
  const shared = paneHtml("settingsPaneWebShare");
  const tvSettings = paneHtml("settingsPaneTv");
  assert.doesNotMatch(home, /Quality is chosen/);
  assert.doesNotMatch(away, /Quality is chosen/);
  assert.doesNotMatch(home, /BitrateSlider|ResolutionSelect/);
  assert.doesNotMatch(away, /BitrateSlider|ResolutionSelect/);
  assert.match(tvs, /TVs can't change quality\. Set it here/);
  assert.match(tvs, /id="sharingDlnaBitrateSlider"/);
  assert.match(tvs, /id="sharingDlnaResolutionSelect"/);
  assert.match(html, />Shared movies</);
  assert.doesNotMatch(html, /Quality &amp; filters/);
  assert.doesNotMatch(shared, /dlnaMaxBitrateSlider|dlnaMaxResolutionSelect|dlnaBurnSubtitlesCheck/);
  assert.match(tvSettings, /id="dlnaMaxBitrateSlider"/);
  assert.match(tvSettings, /id="dlnaMaxResolutionSelect"/);
  assert.match(tvSettings, /They play at the quality set here, because a TV can't change it/);
});

test("TVs waiting for approval are listed in Settings as well as on the main page", async () => {
  const code = fs.readFileSync(path.join(renderer, "tv-settings.js"), "utf8").replace(/\r\n/g, "\n");
  const body = code.slice(code.indexOf("function renderDlnaPendingBanner("), code.indexOf("function renderDlnaDeviceLists("));
  const node = () => ({
    children: [], hidden: true, textContent: "",
    appendChild(child) { this.children.push(child); },
    replaceChildren() { this.children = []; },
    addEventListener(type, run) { this[type] = run; },
  });
  const answers = [];
  const context = vm.createContext({
    document: { createElement: node }, showToast() {}, renderDlnaState() {},
    lumex: { respondDlnaDevice: async (...args) => { answers.push(args); return {}; } },
    dlnaApprovalBanner: node(), dlnaPendingList: node(), dlnaPendingSection: node(), dlnaPendingSettingsList: node(),
  });
  vm.runInContext(body, context);
  const pendingDevices = [{ ip: "192.168.1.9" }, { ip: "192.168.1.10" }];
  context.renderDlnaPendingBanner({ status: "running", pendingDevices });
  for (const [section, list] of [["dlnaApprovalBanner", "dlnaPendingList"], ["dlnaPendingSection", "dlnaPendingSettingsList"]]) {
    assert.equal(context[section].hidden, false);
    assert.deepEqual(context[list].children.map((row) => row.children[0].children[0].textContent), ["192.168.1.9", "192.168.1.10"]);
  }
  const buttons = context.dlnaPendingSettingsList.children[1].children[1].children;
  await buttons[1].click();
  assert.deepEqual(answers, [["192.168.1.10", "remember"]]);
  for (const state of [{ status: "running", pendingDevices: [] }, { status: "stopped", pendingDevices }]) {
    context.renderDlnaPendingBanner(state);
    assert.equal(context.dlnaPendingSection.hidden, true);
    assert.equal(context.dlnaPendingSettingsList.children.length, 0);
  }
});
