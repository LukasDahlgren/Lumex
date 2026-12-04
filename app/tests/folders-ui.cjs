// Run with Electron via npm run test:folders-ui. No real IPC, media, network or app data.
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const root = process.env.LUMEX_FOLDER_TEST_ROOT;
assert.ok(root && path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("lumex-folder-ui-test-"));
process.on("uncaughtException", (error) => { console.error(error); app.exit(1); });
app.setPath("userData", root);
app.disableHardwareAcceleration();
const folders = {};
const dayMs = 24 * 60 * 60 * 1000;
const fixtureNow = Date.now();
const movies = ["Arrival.2016.mkv", "Dune.2021.mkv", "Interstellar.2014.mkv"].map((name, index) => ({
  path: name, name, size: 123456789, isVideo: true, source: "drive", posterPending: false, meta: { resolution: "4K", hdr: "HDR10" },
  modTime: new Date(fixtureNow - [4, 6, 1][index] * dayMs).toISOString(),
}));
movies[1].meta.sanitized = { version: 1, mode: "remux", cleanedAt: "2026-11-29T00:00:00Z" };
movies[2].meta.sanitized = { version: 1, mode: "reencode", cleanedAt: "2026-11-29T00:00:00Z" };
const folderResult = (id) => ({ ok: true, id, folders });
let testDlnaSettings = { name: "Fixture TV", deepCleanedOnly: false };
let testCacheLimit = process.platform === "darwin" ? 0 : 10;
let copiedText = "";
let playbackRequests = 0;
let watchedFixturePosition = 0;
const cleanRequests = [];
const methods = {
  getLibrary: () => ({ files: movies, hasMpv: true, syncedAt: "2026-11-29T00:00:00Z" }),
  getJobs: () => ({}), getActivePlayback: () => [], getSpace: () => ({}),
  getDriveActivity: () => ({ readPerSecond: 5 * 1024 ** 2, uploadPerSecond: 0, read24h: 8 * 1024 ** 3, upload24h: 2 * 1024 ** 3 }),
  getAppInfo: () => ({ version: "test", platform: process.platform, rcloneBin: "fixture", mpvBin: "fixture" }),
  getDlnaState: () => ({ status: "stopped" }),
  getDlnaSettings: () => testDlnaSettings,
  updateDlnaSettings: (patch) => (testDlnaSettings = { ...testDlnaSettings, ...patch }),
  setPreferences: (patch) => patch,
  ensureStream: (moviePath) => ({ ok: true, url: `http://fixture/${moviePath}` }),
  copyText: (value) => { copiedText = value; },
  cleanMovie: (...args) => { cleanRequests.push(args); return { ok: true }; },
  playMovie: () => { playbackRequests += 1; return { ok: true }; },
  archiveMovie: (moviePath, archived) => {
    movies.find((movie) => movie.path === moviePath).archived = archived;
    return { ok: true, archived };
  },
  setMovieWatched: (moviePath, watched) => {
    const movie = movies.find((movie) => movie.path === moviePath);
    movie.progress = { positionSec: watchedFixturePosition, durationSec: 1000, playCount: 0, watched };
    return { ok: true, progress: movie.progress };
  },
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
contextBridge.exposeInMainWorld('lumex', {
  ...Object.fromEntries(${JSON.stringify(Object.keys(methods))}.map(name =>
    [name, (...args) => ipcRenderer.invoke('test:call', name, args)])),
  onDlnaState: (callback) => ipcRenderer.on('test:dlna-state', (_event, state) => callback(state)),
});`, "utf8");
ipcMain.handle("test:call", (_event, name, args) => {
  assert.ok(Object.hasOwn(methods, name), `Forbidden operation: ${name}`);
  return methods[name](...args);
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1250, height: 920, webPreferences: { preload, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (_event, level, message) => { if (level >= 3 && !message.includes("ERR_FILE_NOT_FOUND")) errors.push(message); });
  const run = (code) => win.webContents.executeJavaScript(code).catch((error) => {
    console.error("Renderer check failed:", code, errors);
    throw error;
  });
  const until = async (code) => {
    const start = Date.now();
    while (!(typeof code === "function" ? await code() : await run(code))) {
      if (Date.now() - start > 4000) throw new Error(`Timed out: ${code}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const input = (id, value) => run(`document.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)}`);
  const submit = (id) => run(`document.getElementById(${JSON.stringify(id)}).requestSubmit()`);
  const context = (selector = ".movie-card") => run(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: innerWidth - 2, clientY: innerHeight - 2 }))`);
  const key = (value) => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(value)}, bubbles: true, cancelable: true }))`);
  try {
    const rendererDir = path.join(root, "renderer");
    fs.cpSync(path.resolve(__dirname, "../src/renderer"), rendererDir, { recursive: true });
    const rendererScript = path.join(rendererDir, "app.js");
    fs.writeFileSync(rendererScript, fs.readFileSync(rendererScript, "utf8").replace(/\}\)\(\);\s*$/, "window.testRenderJobBody = renderJobBody;\n})();\n"));
    fs.copyFileSync(path.resolve(__dirname, "../build/icons/icon.png"), path.join(rendererDir, "icon.png"));
    await win.loadFile(path.join(rendererDir, "index.html"));
    await until("document.querySelectorAll('.movie-card').length === 3");
    const sourceSizeJob = { status: "running", sourceBytes: 64 * 1024 ** 3, log: "Remuxing and uploading..." };
    assert.match(await run(`window.testRenderJobBody(${JSON.stringify(sourceSizeJob)})`), /Source size: 64/);
    const streamingSizeJob = { ...sourceSizeJob, stats: { bytes: 1024 ** 2, totalBytes: null, percentage: null, speed: 1024 ** 2, eta: null } };
    const streamingSizeHtml = await run(`window.testRenderJobBody(${JSON.stringify(streamingSizeJob)})`);
    assert.match(streamingSizeHtml, /Source size: 64/);
    assert.match(streamingSizeHtml, /streamed/);
    assert.doesNotMatch(streamingSizeHtml, /job-pct/);
    assert.equal(await run("document.querySelector('[data-sidebar-filter=recent] .chip-count').textContent"), "2");
    await click('[data-sidebar-filter="recent"]');
    assert.deepEqual(await run("window._renderedMovies.map(movie => movie.path)"), [movies[2].path, movies[0].path]);
    await click('[data-folder-id=""]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await click('[data-sidebar-filter="favorites"]');
    assert.match(await run("document.getElementById('movieList').textContent"), /No favorites yet/);
    await click('[data-folder-id=""]');
    await context();
    await click('[data-context-action="favorite"]');
    assert.ok(await run("document.querySelector('.movie-card .card-favorite-mark')"));
    assert.equal(await run("document.querySelector('[data-sidebar-filter=favorites] .chip-count').textContent"), "1");
    await click('[data-sidebar-filter="favorites"]');
    assert.deepEqual(await run("window._renderedMovies.map(movie => movie.path)"), [movies[0].path]);
    await context();
    assert.equal(await run("document.querySelector('[data-context-action=favorite]').getAttribute('aria-label')"), "Remove from Favorites");
    await click('[data-context-action="favorite"]');
    assert.match(await run("document.getElementById('movieList').textContent"), /No favorites yet/);
    await click('[data-folder-id=""]');
    await until("!document.getElementById('driveActivity').hidden");
    assert.equal(await run("document.getElementById('driveActivityDetails').hidden"), true, "Drive activity details should be hidden by default");
    await click("#driveActivityToggle");
    assert.equal(await run("document.getElementById('driveActivityDetails').hidden"), false);
    assert.equal(await run("document.getElementById('driveRate').textContent"), "Cloud ↓ 5.00 MB/s  ↑ 0 B/s");
    assert.equal(await run("document.getElementById('driveTotal').textContent"), "24h ↓ 8.00 GB  ↑ 2.00 GB");
    assert.equal(await run(`(() => {
      const meter = document.getElementById('driveActivity').getBoundingClientRect();
      const version = document.getElementById('versionBtn').getBoundingClientRect();
      return meter.left >= version.right && meter.top < version.bottom && meter.bottom > version.top;
    })()`), true, "Drive activity should sit beside the version");
    await click('[data-sidebar-filter="unwatched"]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await context();
    await click('[data-context-action="watched"]');
    await until("document.querySelectorAll('.movie-card').length === 2");
    assert.ok(await run("document.querySelector('.movie-context-menu [data-context-action=watched].is-watched')"), "watched button stays open and turns green");
    assert.equal(await run("document.querySelector('[data-context-action=watched]').getAttribute('aria-pressed')"), "true");
    await key("Escape");
    assert.equal(await run("document.querySelector('[data-sidebar-filter=unwatched] .chip-count').textContent"), "2");
    await click('[data-filter="all"]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    assert.ok(await run("document.querySelector('.movie-card .card-watched-mark')"));
    await context();
    assert.match(await run("document.querySelector('[data-context-action=watched]').getAttribute('aria-label')"), /Mark as not watched/);
    await click('[data-context-action="watched"]');
    await until("!document.querySelector('.movie-card .card-watched-mark')");
    assert.equal(await run("document.querySelector('[data-context-action=watched]').classList.contains('is-watched')"), false);
    await key("Escape");
    assert.equal(await run("document.querySelector('[data-sidebar-filter=unwatched] .chip-count').textContent"), "3");
    await click('[data-sidebar-filter="unwatched"]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await click('[data-filter="all"]');
    await click("#toggleAddBtn");
    await click("#addModeSelect");
    await click('[data-add-mode="local"]');
    await click("#addModeSelect");
    await until("getComputedStyle(document.getElementById('addDrawer')).opacity === '1'");
    assert.deepEqual(await run(`Array.from(document.querySelectorAll('#addModeOptions button'), button => {
      const { left, width, bottom } = button.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, bottom - 2)?.closest('button')?.dataset.addMode;
    })`), ["url", "local", "upload", "cloud"], "All add modes should be clickable when Keep Local is selected");
    await click('[data-add-mode="upload"]');
    assert.equal(await run("document.getElementById('addPaneUpload').hidden"), false);
    for (const prefix of ["url", "upload", "cloudImport"]) {
      assert.deepEqual(await run(`[document.getElementById('${prefix}RemuxCheck').checked, document.getElementById('${prefix}SpritesCheck').checked]`), [false, false]);
      await click(`#${prefix}DeepCleanCheck`);
      assert.deepEqual(await run(`[document.getElementById('${prefix}RemuxCheck').checked, document.getElementById('${prefix}RemuxCheck').disabled]`), [true, true]);
      await click(`#${prefix}DeepCleanCheck`);
      await click(`#${prefix}RemuxCheck`);
    }
    await click("#uploadOptionsToggle");
    if (process.env.LUMEX_UI_SNAPSHOT) {
      win.showInactive();
      await new Promise(resolve => setTimeout(resolve, 500));
      fs.writeFileSync(process.env.LUMEX_UI_SNAPSHOT, (await win.webContents.capturePage()).toPNG());
      win.hide();
    }

    await click("#closeAddBtn");
    assert.equal(await run("document.querySelectorAll('.card-scrim button:not([data-action=play])').length"), 0);
    await context();
    assert.deepEqual(await run("[...document.querySelectorAll('.movie-context-menu [role=menuitem]')].map(el => el.dataset.contextAction)"), ["folders", "watched", "favorite", "share-tv", "copy", "edit", "details", "archive", "delete"]);
    assert.equal(await run("getComputedStyle(document.querySelector('.movie-card')).cursor"), "default");
    const bounds = await run(`(() => {
      const { left, top, right, bottom } = document.querySelector('.movie-context-menu').getBoundingClientRect();
      return { left, top, right, bottom, width: innerWidth, height: innerHeight };
    })()`);
    assert.ok(bounds.right <= bounds.width - 7 && bounds.bottom <= bounds.height - 7 &&
      bounds.left >= 8 && bounds.top >= 8, `Menu should fit the viewport: ${JSON.stringify(bounds)}`);
    await key("End");
    assert.equal(await run("document.activeElement.dataset.contextAction"), "delete");
    await key("ArrowDown");
    assert.equal(await run("document.activeElement.dataset.contextAction"), "folders");
    await key("Escape");
    assert.equal(await run("document.querySelector('.movie-context-menu')"), null);
    assert.equal(await run("document.activeElement.classList.contains('movie-card')"), true);
    await key("ContextMenu");
    const poster = ".movie-card[data-idx='1'] .card-poster";
    await run(`document.querySelector(${JSON.stringify(poster)}).dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, cancelable:true, button:0}))`);
    await click(poster);
    assert.equal(await run("document.querySelector('.movie-context-menu')"), null);
    assert.equal(await run("document.querySelectorAll('.movie-card.selected').length"), 0, "clicking outside clears the context movie highlight");
    assert.equal(await run("document.activeElement.closest('.movie-card')"), null, "clicking outside does not leave the poster focused");
    assert.equal(playbackRequests, 0, "the dismissal click does not start playback");
    await click(poster);
    await until(() => playbackRequests === 1);
    assert.equal(playbackRequests, 1, "the next click starts playback");
    await run("document.getElementById('sortSelect').dispatchEvent(new Event('change', {bubbles:true}))");
    assert.equal(await run("document.querySelectorAll('.movie-card.selected').length"), 0, "the dismissed highlight stays cleared after rendering");
    await context();
    await click('[data-context-action="copy"]');
    await until("document.querySelector('.toast')?.textContent.includes('copied')");
    assert.equal(copiedText, "http://fixture/Arrival.2016.mkv");
    await context();
    await click('[data-context-action="details"]');
    assert.equal(await run("document.querySelector('.movie-details-dialog')?.open"), true);
    await click('.movie-details-dialog [aria-label="Close details"]');
    await until("!document.querySelector('.movie-details-dialog')");
    await context();
    await click('[data-context-action="edit"]');
    await click("#editCleanBtn");
    assert.equal(await run("document.querySelector('[data-clean-deep]').checked"), false);
    await click("[data-clean-cancel]");
    await until("!document.querySelector('.movie-clean-dialog')");
    assert.deepEqual(cleanRequests, []);
    await context();
    await click('[data-context-action="edit"]');
    await click("#editCleanBtn");
    await click("[data-clean-deep]");
    await click("[data-clean-confirm]");
    await until("!document.querySelector('.movie-clean-dialog')");
    assert.deepEqual(cleanRequests, [["Arrival.2016.mkv", true]]);
    await context(".movie-card[data-idx='1']");
    await click('[data-context-action="details"]');
    await click("[data-detail-clean]");
    assert.equal(await run("document.querySelector('[data-clean-deep]:checked:disabled') !== null"), true);
    await click("[data-clean-confirm]");
    await until("!document.querySelector('.movie-clean-dialog')");
    assert.deepEqual(cleanRequests.at(-1), ["Dune.2021.mkv", true]);
    await context(".movie-card[data-idx='2']");
    await click('[data-context-action="edit"]');
    assert.equal(await run("document.getElementById('editCleanBtn').hidden"), true);
    await click("#closeEditModalBtn");
    await context(".movie-card[data-idx='2']");
    await click('[data-context-action="details"]');
    assert.match(await run("document.querySelector('.movie-details-dialog .movie-specs').textContent"), /Deep Cleaned/);
    await click('.movie-details-dialog button[aria-label="Close details"]');
    await key("Escape");
    await context();
    await click('[data-context-action="edit"]');
    assert.equal(await run("document.getElementById('editModalBackdrop').classList.contains('open')"), true);
    assert.equal(await run("document.getElementById('editMovieTitle').textContent"), "Arrival");
    assert.equal(await run("document.getElementById('editMovieYear').textContent"), "2016");
    assert.equal(await run("document.getElementById('editPosterPreview').getBoundingClientRect().width > 100"), true);
    assert.equal(await run("document.getElementById('editMovieFooter').hidden"), true);
    for (const [id, trigger] of [["editPosterFields", "#editPosterToggle"], ["editFilenameFields", "#editFilenameToggle"]]) {
      assert.equal(await run(`document.getElementById('${id}').getBoundingClientRect().height`), 0);
      await click(trigger);
      assert.equal(await run(`document.getElementById('${id}').contains(document.activeElement)`), true);
      await click(trigger);
    }
    assert.equal(await run("document.getElementById('editDisplayFields').hidden"), true);
    await click("#editMovieYear");
    assert.equal(await run("document.activeElement.id"), "editYearInput");
    await click("#editMovieTitle");
    assert.equal(await run("document.activeElement.id"), "editTitleInput");
    await input("editTitleInput", "Arrival (test)");
    await run("document.activeElement.dispatchEvent(new Event('input'))");
    assert.equal(await run("document.getElementById('editMovieTitle').textContent"), "Arrival (test)");
    assert.equal(await run("document.getElementById('editMovieFooter').hidden"), false);
    win.setSize(520, 390);
    await until("innerWidth <= 520");
    assert.equal(await run(`(() => {
      const body = document.querySelector('.edit-movie-modal .modal-body');
      const footer = document.getElementById('editMovieFooter');
      return body.scrollWidth === body.clientWidth && body.scrollHeight > body.clientHeight &&
        footer.getBoundingClientRect().bottom <= innerHeight;
    })()`), true, "The edit dialog scrolls while the save controls remain reachable");
    win.setSize(1250, 920);
    await until("innerWidth > 1000");
    await click("#resetDisplayBtn");
    assert.equal(await run("document.getElementById('editMovieTitle').textContent"), "Arrival");
    assert.equal(await run("document.getElementById('editMovieFooter').hidden"), true);
    await input("editTitleInput", "Arrival (test)");
    await run("document.getElementById('editTitleInput').dispatchEvent(new Event('input'))");
    await click("#cancelEditBtn");
    await context();
    await click('[data-context-action="delete"]');
    assert.equal(await run("document.getElementById('deleteModalBackdrop').classList.contains('open')"), true);
    assert.match(await run("document.getElementById('deleteTargetName').textContent"), /Arrival/);
    await click("#cancelDeleteBtn");
    await context();
    await click('[data-context-action="archive"]');
    await until("document.querySelectorAll('.movie-card').length === 2");
    assert.equal(await run("document.getElementById('sidebarMoreItems').hidden"), true, "Archived section should be collapsed by default");
    await click("#sidebarMoreToggle");
    assert.equal(await run("document.getElementById('sidebarMoreItems').hidden"), false);
    await click('[data-sidebar-filter="archived"]');
    await context();
    assert.equal(await run("document.querySelector('[data-context-action=archive]').textContent.trim()"), "Restore from archive");
    await click('[data-context-action="archive"]');
    await until("document.querySelectorAll('.movie-card').length === 3");
    await click('[data-filter="all"]');
    await until("document.querySelectorAll('.movie-card').length === 3");
    await click("[data-new-folder]");
    await input("folderNameInput", "Weekend");
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(await run("document.getElementById('activeFolderName').textContent"), "Weekend");
    assert.match(await run("document.getElementById('movieList').textContent"), /This folder is empty/);
    const id = Object.keys(folders)[0];
    assert.ok(await run(`(() => {
      const plus = document.querySelector('[data-new-folder] svg').getBoundingClientRect();
      const count = document.querySelector('[data-folder-id="${id}"] .chip-count').getBoundingClientRect();
      return Math.abs(plus.left + plus.width / 2 - count.left - count.width / 2) <= 1;
    })()`), "Folders plus icon should align with the single-digit folder counts");
    await click("#folderAddMoviesBtn");
    await click('#folderChoices input[data-key="Arrival.2016.mkv"]');
    await click('#folderChoices input[data-key="Dune.2021.mkv"]');
    await submit("folderPickerForm");
    await until("!document.getElementById('folderPicker').open");
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 2);
    assert.deepEqual(folders[id].paths.sort(), ["Arrival.2016.mkv", "Dune.2021.mkv"]);

    await context();
    watchedFixturePosition = 120;
    await click('[data-context-action="watched"]');
    await key("Escape");
    await click("#viewListBtn");
    assert.match(await run("document.querySelector('.movie-row').textContent"), /Watched/);
    assert.match(await run("document.querySelector('.movie-row').textContent"), /Resume 2:00/);
    await context(".movie-row");
    await click('[data-context-action="watched"]');
    await key("Escape");
    await click("#viewGridBtn");
    await click("#folderRenameBtn");
    await input("folderNameInput", "Watch next");
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(folders[id].name, "Watch next");
    // Add a movie to a second folder from its context menu.
    await context();
    await click('[data-context-action="folders"]');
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
    if (process.env.LUMEX_FOLDER_SCREENSHOT) {
      await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      fs.writeFileSync(process.env.LUMEX_FOLDER_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
    }

    // Exercise the real Settings form while IPC remains confined to test data.
    await click("#settingsBtn");
    await until("document.getElementById('settingsDialog').open");
    await click("#dlnaDeepCleanedOnlyCheck");
    await submit("settingsForm");
    await until("!document.getElementById('settingsDialog').open");
    assert.equal(testDlnaSettings.deepCleanedOnly, true);
    await click("#settingsBtn");
    await until("document.getElementById('settingsDialog').open");
    assert.equal(await run("document.getElementById('dlnaDeepCleanedOnlyCheck').checked"), true);
    await click("#settingsCancelBtn");
    win.webContents.send("test:dlna-state", { status: "running", name: "Fixture TV", mode: "deep-cleaned-only" });
    await until("document.getElementById('dlnaStatusPill').textContent === 'Deep Cleaned only'");
    assert.equal(await run("document.getElementById('dlnaStatusPill').hidden"), false);
    assert.equal(await run("document.getElementById('dlnaStatusPill').textContent"), "Deep Cleaned only");
    win.webContents.send("test:dlna-state", { status: "stopped" });
    await until("document.getElementById('dlnaStatusPill').hidden");

    await click("#folderDeleteBtn");
    assert.equal(await run("document.getElementById('folderNameField').hidden"), true);
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(folders[id], undefined);
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    assert.deepEqual(folders[secondId].paths, ["Arrival.2016.mkv"]);
    assert.equal(movies.length, 3);
    await context();
    await click('[data-context-action="favorite"]');
    await win.loadFile(path.join(rendererDir, "index.html"));
    await until("document.querySelectorAll('.movie-card .card-favorite-mark').length === 1");
    await click('[data-sidebar-filter="favorites"]');
    assert.deepEqual(await run("window._renderedMovies.map(movie => movie.path)"), [movies[0].path]);
    assert.deepEqual(errors, []);
    console.log("Poster context menu and folder UI passed: action routing, archive/restore, delete confirmation, keyboard, dismissal, viewport edges, folders, watched filters and marking, favorites, search, list/grid, and safe deletion.");
  } finally { win.destroy(); }
}).then(() => app.exit(0)).catch((error) => { console.error(error); app.exit(1); });
