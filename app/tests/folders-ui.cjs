// Run with Electron via npm run test:folders-ui. No real IPC, media, network or app data.
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const root = process.env.GWATCH_FOLDER_TEST_ROOT;
assert.ok(root && path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("gwatch-folder-ui-test-"));
process.on("uncaughtException", (error) => { console.error(error); app.exit(1); });
app.setPath("userData", root);
app.disableHardwareAcceleration();
const folders = {};
const movies = ["Arrival.2016.mkv", "Dune.2021.mkv", "Interstellar.2014.mkv"].map((name) => ({
  path: name, name, size: 123456789, isVideo: true, source: "drive", posterPending: false, meta: { resolution: "4K", hdr: "HDR10" },
}));
const folderResult = (id) => ({ ok: true, id, folders });
const methods = {
  getLibrary: () => ({ files: movies, hasMpv: true, syncedAt: "2026-11-29T00:00:00Z" }),
  getJobs: () => ({}), getActivePlayback: () => [], getSpace: () => ({}),
  getAppInfo: () => ({ version: "test", platform: "win32", rcloneBin: "fixture", mpvBin: "fixture" }),
  setPreferences: (patch) => patch,
  getCloudState: () => ({ folders, preferences: {}, sync: { enabled: true, connected: true, pending: 0 } }),
  createFolder: (name) => { const id = randomUUID(); folders[id] = { name, paths: [] }; return folderResult(id); },
  renameFolder: (id, name) => { folders[id].name = name; return folderResult(); },
  deleteFolder: (id) => { delete folders[id]; return folderResult(); },
  setFolderMembership: (id, moviePath, included) => {
    folders[id].paths = included ? [...new Set([...folders[id].paths, moviePath])] : folders[id].paths.filter((p) => p !== moviePath);
    return folderResult();
  },
};
const preload = path.join(root, "preload.cjs");
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('gwatch', Object.fromEntries(${JSON.stringify(Object.keys(methods))}.map(name =>
  [name, (...args) => ipcRenderer.invoke('test:call', name, args)])));`, "utf8");
ipcMain.handle("test:call", (_event, name, args) => {
  assert.ok(Object.hasOwn(methods, name), `Forbidden operation: ${name}`);
  return methods[name](...args);
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1250, height: 920, webPreferences: { preload, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (_event, level, message) => { if (level >= 3 && !message.includes("ERR_FILE_NOT_FOUND")) errors.push(message); });
  const run = (code) => win.webContents.executeJavaScript(code);
  const until = async (code) => {
    const start = Date.now();
    while (!await run(code)) {
      if (Date.now() - start > 4000) throw new Error(`Timed out: ${code}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const input = (id, value) => run(`document.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)}`);
  const submit = (id) => run(`document.getElementById(${JSON.stringify(id)}).requestSubmit()`);
  try {
    const rendererDir = path.join(root, "renderer");
    fs.cpSync(path.resolve(__dirname, "../src/renderer"), rendererDir, { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, "../../ui/icon.png"), path.join(rendererDir, "icon.png"));
    await win.loadFile(path.join(rendererDir, "index.html"));
    await until("document.querySelectorAll('.movie-card').length === 3");
    await click("[data-new-folder]");
    await input("folderNameInput", "Weekend");
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(await run("document.getElementById('activeFolderName').textContent"), "Weekend");
    assert.match(await run("document.getElementById('movieList').textContent"), /This folder is empty/);
    const id = Object.keys(folders)[0];
    await click("#folderAddMoviesBtn");
    await click('#folderChoices input[data-key="Arrival.2016.mkv"]');
    await click('#folderChoices input[data-key="Dune.2021.mkv"]');
    await submit("folderPickerForm");
    await until("!document.getElementById('folderPicker').open");
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 2);
    assert.deepEqual(folders[id].paths.sort(), ["Arrival.2016.mkv", "Dune.2021.mkv"]);

    await click("#folderRenameBtn");
    await input("folderNameInput", "Watch next");
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(folders[id].name, "Watch next");
    // Add a movie to a second folder from its own folder button.
    await click('.movie-card [data-action="folders"]');
    await input("folderPickerNewName", "Favorites");
    await click("#folderPickerCreateBtn");
    await until("document.querySelectorAll('#folderChoices input').length === 2");
    await submit("folderPickerForm");
    await until("!document.getElementById('folderPicker').open");
    const secondId = Object.keys(folders).find((key) => key !== id);
    assert.deepEqual(folders[secondId].paths, ["Arrival.2016.mkv"]);
    assert.ok(folders[id].paths.includes("Arrival.2016.mkv"));

    await click('[data-folder-id=""]');
    await input("searchInput", "Watch next");
    await run("document.getElementById('searchInput').dispatchEvent(new Event('input', {bubbles:true}))");
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 2, "search matches folder names");
    await click(`[data-folder-id="${id}"]`);
    await click("#viewListBtn");
    assert.equal(await run("document.querySelectorAll('.movie-row [data-action=folders]').length"), 2);
    await click("#viewGridBtn");
    await click("#folderAddMoviesBtn");
    // Searching the picker must keep checked movies that are currently hidden.
    await input("folderPickerSearch", "Dune");
    await run("document.getElementById('folderPickerSearch').dispatchEvent(new Event('input', {bubbles:true}))");
    assert.equal(await run("document.querySelectorAll('.folder-choice:not([hidden])').length"), 1);
    await click('#folderChoices input[data-key="Dune.2021.mkv"]');
    await submit("folderPickerForm");
    await until("!document.getElementById('folderPicker').open");
    assert.deepEqual(folders[id].paths, ["Arrival.2016.mkv"]);
    if (process.env.GWATCH_FOLDER_SCREENSHOT) {
      await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      fs.writeFileSync(process.env.GWATCH_FOLDER_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
    }

    await click("#folderDeleteBtn");
    assert.equal(await run("document.getElementById('folderNameField').hidden"), true);
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(folders[id], undefined);
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    assert.deepEqual(folders[secondId].paths, ["Arrival.2016.mkv"]);
    assert.equal(movies.length, 3);
    assert.deepEqual(errors, []);
    console.log("Folder UI passed: create, browse, rename, multi-folder membership, batch selection, search, list/grid, and safe deletion.");
  } finally { win.destroy(); }
}).then(() => app.exit(0)).catch((error) => { console.error(error); app.exit(1); });
