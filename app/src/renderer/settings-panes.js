/**
 * Settings panes for this computer's connections and limits: Performance, TMDB, Cloud storage and
 * Cloud Sync. Saved keys and tokens never reach this window; it only gets their status.
 */
(() => {
"use strict";

const HARDWARE = { nvidia: "NVIDIA graphics card", apple: "Mac video hardware", other: "graphics hardware" };
const UPLOAD_MBPS = [5, 10, 15, 20, 30, 40, 50, 75, 100, 150, 200, 300, 500, 1000, 2500];

/** The line under Video conversion hardware. */
function describeHardware({ conversion }) {
  const downloads = conversion.downloads ? "" : " Converted downloads are not available.";
  if (conversion.uses !== "cpu" && conversion.uses !== "none") return `Uses the ${HARDWARE[conversion.uses]}.${downloads}`;
  return conversion.cpuReason === "chosen"
    ? `Uses the processor, which can be slow.${downloads}`
    : `No supported graphics hardware was found. Movies are shared in original quality. Lower qualities, TV limits and converted downloads are off.${downloads}`;
}

function describeTmdb({ source, saved, unreadable }) {
  if (source === "environment") {
    return { tone: "ok", title: "Key set outside Lumex", meta: `The TMDB_API_KEY environment variable sets it. Remove the variable to use a key saved here.${saved ? " The saved key is not used now." : ""}` };
  }
  if (unreadable) return { tone: "warn", title: "Key needed again", meta: "The saved key cannot be read on this computer. Paste it again." };
  if (source === "saved") return { tone: "ok", title: "Key saved", meta: "Paste another key to replace it." };
  return { tone: "", title: "No key yet", meta: "Playback works without one." };
}

function describeSync({ source, url, problem }) {
  if (problem) return { tone: "error", title: "Needs attention", meta: problem };
  if (source === "environment") {
    return { tone: "ok", title: "Set up outside Lumex", meta: `${url} is set by environment variables. Remove LUMEX_SYNC_URL and LUMEX_SYNC_TOKEN to change it here.` };
  }
  if (source === "file") return { tone: "ok", title: "Set up in a file", meta: `${url} comes from a settings file. A server saved here is used instead.` };
  if (source === "saved") return { tone: "ok", title: "Set up", meta: url };
  return { tone: "", title: "Not set up", meta: "Enter the address and token of your Lumex sync server." };
}

function describeCloud({ ok, error, remotes, status }) {
  const { current, next, source, restartRequired } = status;
  if (source === "environment") return `${current} is set by the LUMEX_REMOTE environment variable. Remove it to choose here.`;
  if (restartRequired) return `Quit and reopen Lumex to use ${next}. In use now: ${current}.`;
  if (!ok) return error || "rclone could not list your cloud storage.";
  if (!remotes.length) return "No encrypted remotes found. Create one with rclone, then check again.";
  return remotes.includes(current) ? `In use: ${current}` : `rclone has no encrypted remote named ${current}. Choose another one.`;
}

let initialized = false;

function init({ $, lumex, showToast }) {
  const dialog = $("settingsDialog");
  if (initialized || !dialog || typeof lumex?.getPerformanceSettings !== "function") return;
  initialized = true;

  const syncLabOn = () => !window.LumexLabs || window.LumexLabs.isEnabled("cloudSync");

  // Live regions are written only on change, so they do not repeat themselves.
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const setStatus = (prefix, { tone, title, meta }) => {
    for (const name of ["ok", "warn", "error"]) $(`${prefix}Dot`).classList.toggle(`is-${name}`, tone === name);
    setText($(`${prefix}Title`), title);
    setText($(`${prefix}Meta`), meta);
  };
  /** An error in its pane, or a toast when the user has left that pane. */
  const errorLine = (node, pane) => (text) => {
    node.textContent = text || "";
    node.hidden = !text;
    if (text && (!dialog.open || pane.hidden)) showToast(text, "err");
  };
  const setOptions = (select, options, value) => {
    const key = JSON.stringify(options);
    if (select.dataset.options !== key) {
      select.dataset.options = key;
      select.replaceChildren(...options.map(([id, label, disabled]) => {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = label;
        option.disabled = Boolean(disabled);
        return option;
      }));
    }
    select.value = value;
  };
  const onEnter = (input, run) => input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void run();
  });

  const usable = (node) => Boolean(node) && node !== document.body && !node.disabled && !node.closest("[hidden]");

  /** One action of a pane at a time. `render` disables its buttons meanwhile; focus is put back after. */
  function actions(render, fallback) {
    let busy = false;
    return {
      get busy() { return busy; },
      async run(button, label, action) {
        if (busy) return;
        busy = true;
        const text = button.textContent;
        const focused = document.activeElement;
        button.textContent = label;
        render();
        try {
          await action();
        } finally {
          busy = false;
          button.textContent = text;
          render();
          const now = document.activeElement;
          if (dialog.open && !usable(now)) (usable(focused) ? focused : fallback).focus();
        }
      },
    };
  }

  // ---------- Performance ----------

  const perfPane = $("settingsPanePerformance");
  const perfControls = {
    browserStreams: $("perfStreams"), conversions: $("perfConversions"), sharingMbps: $("perfUpload"), conversionMode: $("perfHardware"),
  };
  const perfError = errorLine($("perfError"), perfPane);
  let perfStatus = null;
  let perfTurn = 0;

  function renderPerformance() {
    if (!perfStatus) return;
    const { settings, automatic, ranges, conversion } = perfStatus;
    const numbers = (key, values, unit = "") => {
      const { min, max } = ranges[key];
      const own = settings[key] === "auto" ? [] : [settings[key]];
      const listed = [...new Set([...values, ...own])].filter((n) => n >= min && n <= max).sort((a, b) => a - b);
      setOptions(perfControls[key], [["auto", `Automatic (${automatic[key]}${unit})`], ...listed.map((n) => [String(n), `${n}${unit}`])], String(settings[key]));
    };
    const count = ({ min, max }) => Array.from({ length: max - min + 1 }, (_, i) => min + i);
    numbers("browserStreams", count(ranges.browserStreams));
    numbers("conversions", count(ranges.conversions));
    numbers("sharingMbps", UPLOAD_MBPS, " Mbps");
    setOptions(perfControls.conversionMode, [["auto", "Automatic"], ["hardware", "Graphics hardware"], ["cpu", "Processor only"]], settings.conversionMode);
    setText($("perfHardwareHint"), describeHardware({ conversion }));
    for (const select of Object.values(perfControls)) select.disabled = false;
  }

  /** Only the newest answer is shown, so a slow one cannot undo a later choice on screen. */
  async function loadPerformance() {
    const mine = ++perfTurn;
    perfError("");
    setText($("perfMessage"), "");
    try {
      const status = await lumex.getPerformanceSettings();
      if (mine !== perfTurn) return;
      perfStatus = status;
      renderPerformance();
    } catch {
      if (mine !== perfTurn) return;
      if (!perfStatus) setText($("perfHardwareHint"), "");
      perfError("Could not read these settings. Close Settings and open it again.");
    }
  }

  async function savePerformance(key, value) {
    const mine = ++perfTurn;
    perfError("");
    setText($("perfMessage"), "Saving…");
    try {
      const status = await lumex.setPerformanceSettings({ [key]: value });
      if (mine !== perfTurn) return;
      perfStatus = status;
      renderPerformance();
      setText($("perfMessage"), "Saved");
    } catch {
      // Show what is really saved, unless a later change is about to do that.
      if (mine === perfTurn) {
        await loadPerformance();
        renderPerformance();
      }
      perfError("Could not save this setting. Try again.");
    }
  }

  for (const [key, select] of Object.entries(perfControls)) {
    select.addEventListener("change", () => {
      const { value } = select;
      void savePerformance(key, key === "conversionMode" || value === "auto" ? value : Number(value));
    });
  }

  // ---------- TMDB ----------

  const tmdbPane = $("settingsPaneTmdb");
  const tmdbInput = $("tmdbKeyInput");
  const tmdbSaveBtn = $("tmdbKeySaveBtn");
  const tmdbRemoveBtn = $("tmdbKeyRemoveBtn");
  const tmdbError = errorLine($("tmdbKeyError"), tmdbPane);
  const tmdb = actions(renderTmdb, tmdbInput);
  let tmdbStatus = null;

  function renderTmdb() {
    const locked = tmdbStatus?.source === "environment";
    if (tmdbStatus) setStatus("tmdbKey", describeTmdb(tmdbStatus));
    tmdbInput.disabled = locked;
    tmdbInput.readOnly = tmdb.busy;
    tmdbSaveBtn.disabled = locked || tmdb.busy;
    tmdbRemoveBtn.hidden = !tmdbStatus?.saved;
    tmdbRemoveBtn.disabled = tmdb.busy;
  }

  async function loadTmdb() {
    if (tmdb.busy) return;
    tmdbError("");
    try {
      const status = await lumex.getTmdbKeyStatus();
      if (tmdb.busy) return;
      tmdbStatus = status;
    } catch {
      setStatus("tmdbKey", { tone: "error", title: "Could not check the key", meta: "Close Settings and open it again." });
      return;
    }
    renderTmdb();
  }

  const saveTmdb = () => tmdb.run(tmdbSaveBtn, "Checking…", async () => {
    tmdbError("");
    const key = tmdbInput.value.trim();
    try {
      const result = key ? await lumex.saveTmdbKey(key) : { ok: false, error: "Paste your key first." };
      if (result.status) tmdbStatus = result.status;
      if (!result.ok) {
        tmdbError(result.error);
        tmdbInput.focus();
        return;
      }
      tmdbInput.value = "";
      showToast("TMDB accepted the key. It is saved.", "ok");
    } catch {
      tmdbError("Could not save the key. Try again.");
    }
  });

  const removeTmdb = () => tmdb.run(tmdbRemoveBtn, "Removing…", async () => {
    tmdbError("");
    try {
      const result = await lumex.removeTmdbKey();
      tmdbStatus = result.status;
      if (result.ok) showToast("TMDB key removed", "ok");
      else tmdbError(result.error);
    } catch {
      tmdbError("Could not remove the key. Try again.");
    }
  });

  tmdbSaveBtn.addEventListener("click", () => void saveTmdb());
  tmdbRemoveBtn.addEventListener("click", () => void removeTmdb());
  onEnter(tmdbInput, saveTmdb);

  // ---------- Cloud storage ----------

  const cloudPane = $("settingsPaneCloud");
  const cloudSelect = $("cloudRemoteSelect");
  const cloudUseBtn = $("cloudRemoteUseBtn");
  const cloudRetryBtn = $("cloudRemoteRetryBtn");
  const cloudError = errorLine($("cloudRemoteError"), cloudPane);
  const cloud = actions(renderCloud, cloudSelect);
  let cloudList = null;
  /** What the user picked but has not confirmed with Use. */
  let cloudPick = "";
  let cloudTurn = 0;

  function renderCloud() {
    if (cloudList) {
      const { remotes, unsupported, status } = cloudList;
      const fixed = status.source === "environment";
      const known = remotes.includes(status.next);
      setText($("cloudRemoteHint"), describeCloud(cloudList));
      setText($("cloudRemoteUnsupported"), unsupported.length
        ? `Lumex cannot use these names: ${unsupported.join(", ")}. Rename them in rclone with letters, numbers, spaces, dots, dashes or underscores.` : "");
      if (!remotes.includes(cloudPick)) cloudPick = "";
      setOptions(cloudSelect, [...(known ? [] : [["", "Choose…", true]]), ...remotes.map((name) => [name, name])], cloudPick || (known ? status.next : ""));
      $("cloudRemotePick").hidden = fixed || !remotes.length;
      $("cloudRemoteRetry").hidden = fixed || remotes.length > 0;
    }
    cloudSelect.disabled = cloud.busy;
    cloudUseBtn.disabled = cloud.busy || !cloudSelect.value || cloudSelect.value === cloudList?.status.next;
    cloudRetryBtn.disabled = cloud.busy;
  }

  async function loadCloud() {
    const mine = ++cloudTurn;
    try {
      const list = await lumex.listCloudRemotes();
      if (mine !== cloudTurn) return;
      cloudList = list;
      renderCloud();
    } catch {
      if (mine !== cloudTurn) return;
      setText($("cloudRemoteHint"), "Could not list your cloud storage.");
      if (!cloudList?.remotes.length) $("cloudRemoteRetry").hidden = false;
    }
  }

  const chooseCloud = () => cloud.run(cloudUseBtn, "Checking…", async () => {
    const name = cloudSelect.value;
    cloudTurn += 1; // A list asked for earlier would show the old choice.
    cloudError("");
    try {
      const result = await lumex.chooseCloudRemote(name);
      if (cloudList) cloudList = { ...cloudList, status: result.status };
      if (!result.ok) {
        const hint = result.reason === "sync-connected" && !syncLabOn() ? " To do that, turn on Cloud Sync under Labs." : "";
        cloudError(`${result.error}${hint}`);
        return;
      }
      cloudPick = "";
      showToast(result.status.restartRequired ? `Saved. Quit and reopen Lumex to use ${result.status.next}.` : `Lumex uses ${result.status.next}`, "ok");
    } catch {
      cloudError("Could not save your choice. Try again.");
    }
  });

  cloudSelect.addEventListener("change", () => {
    cloudPick = cloudSelect.value;
    cloudError("");
    renderCloud();
  });
  cloudUseBtn.addEventListener("click", () => void chooseCloud());
  cloudRetryBtn.addEventListener("click", () => void cloud.run(cloudRetryBtn, "Checking…", loadCloud));

  // ---------- Cloud Sync ----------

  const syncPane = $("settingsPaneCloudSync");
  const syncUrl = $("syncUrlInput");
  const syncToken = $("syncTokenInput");
  const syncSaveBtn = $("syncSaveBtn");
  const syncTestBtn = $("syncTestBtn");
  const syncRemoveBtn = $("syncConnectionRemoveBtn");
  const syncError = errorLine($("syncConnectionError"), syncPane);
  const syncMessage = (text) => setText($("syncConnectionMessage"), text);
  const sync = actions(renderSync, syncUrl);
  let syncStatus = null;
  /** The address Lumex filled in. Anything else was typed and is left alone. */
  let filledUrl = "";

  function renderSync() {
    const locked = syncStatus?.source === "environment";
    if (syncStatus) {
      setStatus("syncConnection", describeSync(syncStatus));
      if (syncUrl.value === filledUrl) syncUrl.value = filledUrl = syncStatus.url;
      syncToken.placeholder = syncStatus.source === "saved" && !syncStatus.problem ? "Saved. Enter it again to change the server." : "";
    }
    for (const input of [syncUrl, syncToken]) {
      input.disabled = locked;
      input.readOnly = sync.busy;
    }
    syncSaveBtn.disabled = locked || sync.busy;
    syncTestBtn.disabled = sync.busy;
    syncRemoveBtn.hidden = !syncStatus?.saved;
    syncRemoveBtn.disabled = sync.busy;
  }

  async function loadSync() {
    if (sync.busy || !syncLabOn()) return;
    syncError("");
    syncMessage("");
    try {
      const status = await lumex.getSyncConnection();
      if (sync.busy) return;
      syncStatus = status;
    } catch {
      setStatus("syncConnection", { tone: "error", title: "Could not check the connection", meta: "Close Settings and open it again." });
      return;
    }
    renderSync();
  }

  const typedSync = () => ({ url: syncUrl.value.trim(), token: syncToken.value.trim() });
  /** With nothing new typed, Test checks the connection in use. The saved token never goes to another address. */
  const testsCurrent = ({ url, token }) => Boolean(syncStatus?.source) && !token && url === syncStatus.url;

  function showSyncFailure({ reason, error }, { url, token }) {
    syncError(error);
    if (syncUrl.disabled) return;
    (reason === "wrong-token" || (reason === "invalid" && url && !token) ? syncToken : syncUrl).focus();
  }

  const syncAction = (button, label, action) => () => sync.run(button, label, async () => {
    if (!syncLabOn()) return;
    syncError("");
    syncMessage("");
    try {
      await action();
    } catch {
      syncError("Something went wrong. Try again.");
    }
  });

  const testSync = syncAction(syncTestBtn, "Testing…", async () => {
    const typed = typedSync();
    const current = testsCurrent(typed);
    const result = await (current ? lumex.testSyncConnection() : lumex.testSyncConnection(typed));
    if (!result.ok) showSyncFailure(result, typed);
    else syncMessage(current ? "The connection works." : "The connection works. It is not saved yet.");
  });

  const saveSync = syncAction(syncSaveBtn, "Testing…", async () => {
    const typed = typedSync();
    const result = await lumex.saveSyncConnection(typed);
    syncStatus = result.status;
    if (!result.ok) {
      showSyncFailure(result, typed);
      return;
    }
    syncToken.value = "";
    syncUrl.value = filledUrl = result.status.url;
    showToast("Sync server saved", "ok");
  });

  const removeSync = syncAction(syncRemoveBtn, "Removing…", async () => {
    const result = await lumex.removeSyncConnection();
    syncStatus = result.status;
    if (!result.ok) {
      syncError(result.error);
      return;
    }
    syncToken.value = "";
    syncUrl.value = filledUrl;
    showToast("Sync server removed", "ok");
  });

  syncSaveBtn.addEventListener("click", () => void saveSync());
  syncTestBtn.addEventListener("click", () => void testSync());
  syncRemoveBtn.addEventListener("click", () => void removeSync());
  for (const input of [syncUrl, syncToken]) {
    input.addEventListener("input", () => syncMessage(""));
    onEnter(input, saveSync);
  }

  // ---------- showing ----------

  // Settings shows its panes itself, so watch for ours. Nothing is read or checked before that:
  // Performance tries the video encoder and Cloud storage starts rclone.
  const loaders = new Map([
    [perfPane, loadPerformance],
    [tmdbPane, loadTmdb],
    [cloudPane, () => { if (!cloud.busy) { cloudError(""); void loadCloud(); } }],
    [syncPane, loadSync],
  ]);
  let shown = null;
  const observer = new MutationObserver(() => {
    const now = dialog.open ? [...loaders.keys()].find((pane) => !pane.hidden) ?? null : null;
    if (now === shown) return;
    shown = now;
    if (now) void loaders.get(now)();
  });
  for (const node of [dialog, ...loaders.keys()]) observer.observe(node, { attributes: true, attributeFilter: ["hidden", "open"] });

  // Typed secrets and unsaved choices do not outlive the window.
  dialog.addEventListener("close", () => {
    tmdbInput.value = "";
    syncToken.value = "";
    syncUrl.value = filledUrl;
    cloudPick = "";
  });
}

window.LumexSettingsPanes = { init, describeHardware, describeTmdb, describeSync, describeCloud };
})();
