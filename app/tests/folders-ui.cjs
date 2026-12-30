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
Object.assign(movies[1].meta, {
  hdr: "DV + HDR10", audio: "TrueHD Atmos 7.1", vcodec: "HEVC",
  audioTracks: 3, subtitleTracks: 2,
  sanitized: { version: 1, mode: "remux", cleanedAt: "2026-11-29T00:00:00Z" },
});
movies[2].meta.sanitized = { version: 1, mode: "reencode", cleanedAt: "2026-11-29T00:00:00Z" };
const folderResult = (id) => ({ ok: true, id, folders });
let testJobs = {};
let testPlayback = [];
let testDeepCleanQueue = { items: [], idleOnly: false };
let testDlnaSettings = { name: "Fixture TV", deepCleanedOnly: false };
let testCacheLimit = process.platform === "darwin" ? 0 : 10;
let copiedText = "";
let playbackRequests = 0;
let watchedFixturePosition = 0;
const cleanRequests = [];
let testSpace = {};
const tempUpload = ".lumex-ingest-0f8fad5b-d9cb-469f-a165-70867728950e.partial";
let storageEntries = [
  ...movies.map((movie) => ({ path: movie.path, name: movie.name, size: movie.size, modTime: movie.modTime, isDir: false, lumexTemp: false })),
  { path: "Extras", name: "Extras", size: 0, modTime: "2026-11-01T00:00:00Z", isDir: true, lumexTemp: false },
  { path: "Extras/Behind.the.Scenes.mkv", name: "Behind.the.Scenes.mkv", size: 4 * 1024 ** 3, modTime: "2026-11-02T00:00:00Z", isDir: false, lumexTemp: false },
  { path: "Extras/notes.txt", name: "notes.txt", size: 2048, modTime: "2026-11-03T00:00:00Z", isDir: false, lumexTemp: false },
  { path: tempUpload, name: tempUpload, size: 9 * 1024 ** 3, modTime: "2026-11-04T00:00:00Z", isDir: false, lumexTemp: true },
];
const storageDeleteRequests = [];
const copyRequests = [];
const backdropUrls = [1, 2, 3].map((index) => `https://fixture.invalid/backdrop-${index}.png`);
const methods = {
  getLibrary: () => ({ files: movies, hasMpv: true, syncedAt: "2026-11-29T00:00:00Z" }),
  getMovieDescription: (title) => title === "Dune" ? {
    source: "TMDB", originalTitle: "Dune: Part One", backdropUrls,
    overview: "A young heir travels to a desert planet. His family takes charge of mining operations in a place where water is scarce and rival houses have competing plans. The landscape, its people, and their resources force him to reconsider what he knows about his family's role. The full synopsis ends here.",
    year: "2021", runtime: 9300, genres: ["Science Fiction"], cast: ["Rebecca Ferguson"],
    imdbId: "tt1160419",
    details: {
      directors: ["Denis Villeneuve"], writers: ["Jon Spaihts"],
      roles: [{ name: "Rebecca Ferguson", character: "Lady Jessica (voice)", photoUrl: "https://fixture.invalid/ferguson.jpg" }, { name: "Oscar Isaac", character: "Duke Leto" }],
      releaseDate: "2021-09-15", swedishCertification: "11",
      studios: ["Legendary Pictures"], originalLanguage: "en",
    },
  } : null,
  getImdbRating: (titleId) => titleId === "tt1160419" ? 8.0 : null,
  getJobs: () => testJobs, getDeepCleanQueue: () => testDeepCleanQueue, getActivePlayback: () => testPlayback, getSpace: () => testSpace,
  listStorage: () => ({ ok: true, entries: storageEntries }),
  deleteStorage: (paths, permanent) => {
    storageDeleteRequests.push([paths, permanent]);
    const inside = (entry, p) => entry.path === p || entry.path.startsWith(`${p}/`);
    const removedFiles = storageEntries.filter((entry) => !entry.isDir && paths.some((p) => inside(entry, p))).map((entry) => entry.path);
    const results = paths.map((p) => ({ path: p, ok: true, isDir: storageEntries.find((entry) => entry.path === p)?.isDir || false }));
    storageEntries = storageEntries.filter((entry) => !paths.some((p) => inside(entry, p)));
    return { ok: true, results, removedFiles };
  },
  getDriveActivity: () => ({ readPerSecond: 5 * 1024 ** 2, uploadPerSecond: 0, read24h: 8 * 1024 ** 3, upload24h: 2 * 1024 ** 3 }),
  getAppInfo: () => ({ version: "test", platform: process.platform, rcloneBin: "fixture", mpvBin: "fixture" }),
  getDlnaState: () => ({ status: "stopped" }),
  setDlnaRunning: () => { throw new Error("The Share to TV dialog must confirm before starting sharing"); },
  getDlnaSettings: () => testDlnaSettings,
  updateDlnaSettings: (patch) => (testDlnaSettings = { ...testDlnaSettings, ...patch }),
  setPreferences: (patch) => patch,
  ensureStream: (moviePath) => ({ ok: true, url: `http://fixture/${moviePath}` }),
  copyText: (value) => { copiedText = value; },
  copyUrl: (req) => { copyRequests.push(req); return { ok: true, jobId: "fixture" }; },
  cleanMovie: (...args) => { cleanRequests.push(args); return { ok: true }; },
  playMovie: () => { playbackRequests += 1; return { ok: true }; },
  archiveMovie: (moviePath, archived) => {
    movies.find((movie) => movie.path === moviePath).archived = archived;
    return { ok: true, archived };
  },
  setMovieFavorite: (moviePath, favorite) => {
    const movie = movies.find((entry) => entry.path === moviePath);
    movie.favorite = favorite;
    movie.override = { ...(movie.override || {}), ...(favorite ? { favorite: true } : {}) };
    if (!favorite) delete movie.override.favorite;
    if (!Object.keys(movie.override).length) movie.override = null;
    return { ok: true, favorite, override: movie.override };
  },
  setMovieWatched: (moviePath, watched) => {
    const movie = movies.find((movie) => movie.path === moviePath);
    movie.progress = { positionSec: watchedFixturePosition, durationSec: 1000, playCount: 0, watched };
    return { ok: true, progress: movie.progress };
  },
  resetMovieProgress: (moviePath) => {
    const movie = movies.find((entry) => entry.path === moviePath);
    movie.progress = { ...(movie.progress || {}), positionSec: 0 };
    return { ok: true, progress: movie.progress };
  },
  getCloudState: () => ({
    folders,
    preferences: { homeShelves: { order: [], hidden: ["because", "tonight", "premium", "recent", "rated", "rewatch", "forgotten", "random"] } },
    sync: { enabled: true, connected: true, pending: 0 },
  }),
  createFolder: (name) => { const id = randomUUID(); folders[id] = { name, paths: [] }; return folderResult(id); },
  renameFolder: (id, name) => { folders[id].name = name; return folderResult(); },
  deleteFolder: (id) => { delete folders[id]; return folderResult(); },
  restoreFolder: (name, paths) => { const id = randomUUID(); folders[id] = { name, paths: [...paths] }; return folderResult(id); },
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
  onNavigateBack: (callback) => ipcRenderer.on('lumex:navigate-back', () => callback()),
  onCloudState: (callback) => ipcRenderer.on('test:cloud-state', () => callback()),
  onUpdateState: (callback) => ipcRenderer.on('lumex:update-state', (_event, state) => callback(state)),
});`, "utf8");
ipcMain.handle("test:call", (_event, name, args) => {
  assert.ok(Object.hasOwn(methods, name), `Forbidden operation: ${name}`);
  return methods[name](...args);
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1250, height: 920, webPreferences: { preload, backgroundThrottling: false } });
  const backdropImage = fs.readFileSync(path.resolve(__dirname, "../build/icons/icon.png"));
  win.webContents.session.protocol.handle("https", ({ url }) => backdropUrls.includes(url)
    ? new Response(backdropImage, { headers: { "content-type": "image/png" } })
    : new Response(null, { status: 404 }));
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
  const closePage = async () => {
    if (await run("document.getElementById('editModalBackdrop').classList.contains('open')")) await click("#closeEditModalBtn");
    if (!(await run("document.getElementById('moviePage').hidden"))) await click("#moviePageBack");
  };
  const openPageOptions = async (selector = ".movie-card") => {
    await closePage();
    await click(`${selector} .card-poster`);
    await until("!document.getElementById('moviePage').hidden");
    await click("#moviePageOptionsButton");
  };
  const pageAction = async (action, selector) => {
    await openPageOptions(selector);
    await click(`#moviePageOptions [data-page-action="${action}"]`);
  };
  const key = (value) => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(value)}, bubbles: true, cancelable: true }))`);
  try {
    const rendererDir = path.join(root, "renderer");
    fs.cpSync(path.resolve(__dirname, "../src/renderer"), rendererDir, { recursive: true });
    const rendererScript = path.join(rendererDir, "app.js");
    fs.writeFileSync(rendererScript, fs.readFileSync(rendererScript, "utf8").replace(/\}\)\(\);\s*$/, "window.testSidebarJobDetails = (job) => sidebarJobDetails(buildSidebarJobs([job], [])[0]);\nwindow.testPollJobs = pollJobs;\nwindow.testLoadLibrary = loadLibrary;\n})();\n"));
    fs.copyFileSync(path.resolve(__dirname, "../build/icons/icon.png"), path.join(rendererDir, "icon.png"));
    await win.loadFile(path.join(rendererDir, "index.html"));
    await until("document.querySelectorAll('.movie-card').length === 3");
    // Keep an image pending without a network request. Clipping it must stop
    // the actual pseudo-element animation, even before the image settles.
    await run(`(() => {
      const strip = document.createElement("div");
      strip.id = "shimmerTest";
      strip.style.cssText = "width:100px;height:150px;overflow:auto";
      strip.innerHTML = '<div class="card-poster"><img class="poster-img" loading="lazy"></div><div style="height:300px"></div>';
      document.getElementById("movieList").prepend(strip);
    })()`);
    const shimmering = `getComputedStyle(document.querySelector("#shimmerTest .card-poster"), "::after").animationName === "shimmer"`;
    const motion = await run("matchMedia('(prefers-reduced-motion: no-preference)').matches");
    await until("document.querySelector('#shimmerTest img').classList.contains('poster-visible')");
    assert.equal(await run(shimmering), motion);
    await run("document.getElementById('shimmerTest').scrollTop = 260");
    await until(`!(${shimmering})`);
    await run("document.getElementById('shimmerTest').scrollTop = 0");
    if (motion) await until(shimmering);
    await run("document.querySelector('#shimmerTest img').dispatchEvent(new Event('load'))");
    assert.equal(await run(shimmering), false);
    await run("document.getElementById('shimmerTest').remove()");
    const sourceSizeJob = { id: "size", status: "running", sourceBytes: 64 * 1024 ** 3, log: "Remuxing and uploading..." };
    assert.match((await run(`window.testSidebarJobDetails(${JSON.stringify(sourceSizeJob)})`)).size, /Source 64/);
    const streamingSizeJob = { ...sourceSizeJob, stats: { bytes: 1024 ** 2, totalBytes: null, percentage: null, speed: 1024 ** 2, eta: null } };
    const streamingDetails = await run(`window.testSidebarJobDetails(${JSON.stringify(streamingSizeJob)})`);
    assert.match(streamingDetails.size, /source 64/);
    assert.match(streamingDetails.size, /streamed/);
    assert.equal(streamingDetails.pct, null, "A streaming upload without a known total has no percentage");

    // Jobs live at the bottom of the sidebar: the first job is a full card, the rest are rows (three visible).
    assert.equal(await run("document.getElementById('sidebarJobs').hidden"), true, "No jobs hides the sidebar jobs area");
    const gb = 1024 ** 3;
    testJobs = {
      a: { id: "a", status: "queued", kind: "upload", localPath: "C:/Movies/Arrival.2016.mkv", filename: "Arrival.2016.mkv", sourceBytes: 6 * gb, log: "" },
      b: { id: "b", status: "paused", canPause: true, kind: "copyurl", url: "https://fixture.invalid/i.mkv", filename: "Interstellar.2014.mkv", log: "",
        stats: { bytes: 8 * gb, totalBytes: 24 * gb, percentage: 34, speed: 0, eta: null, exact: true } },
      c: { id: "c", status: "running", canPause: true, kind: "upload", localPath: "C:/Movies/Dune.2021.mkv", filename: "Dune.2021.mkv", log: "",
        stats: { bytes: 1.9 * gb, totalBytes: 3.1 * gb, percentage: 62, speed: 48 * 1024 ** 2, eta: 190, exact: true } },
    };
    testDeepCleanQueue = { idleOnly: false, items: [
      { id: "dc1", path: "Heat.1995.mkv", state: "failed", error: "ffmpeg exited with code 1." },
      { id: "dc2", path: "Oppenheimer.2023.mkv", state: "queued" },
    ] };
    await run("window.testPollJobs()");
    await until("!document.getElementById('sidebarJobs').hidden");
    assert.match(await run("document.querySelector('#sidebarJobCard .sidebar-job-name').textContent"), /Dune/, "The running job is selected first");
    const cardText = await run("document.getElementById('sidebarJobCard').textContent");
    for (const part of ["Upload", "62%", "48", "left", " of "]) assert.ok(cardText.includes(part), `Job card shows ${part}: ${cardText}`);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#sidebarJobCard [data-sj-action]'), b => b.dataset.sjAction)"), ["pause", "stop"]);
    assert.equal(await run("document.querySelectorAll('#sidebarJobRows .sidebar-job-row').length"), 4);
    // A long name scrolls instead of being cut off, and survives a poll without restarting.
    testJobs.c.filename = testJobs.c.localPath = "Star.Wars.Episode.IX.The.Rise.of.Skywalker.2019.2160p.mkv";
    await run("window.testPollJobs()");
    await until("document.querySelector('#sidebarJobCard .sidebar-job-name').classList.contains('is-overflowing')");
    await run("window.__nameText = document.querySelector('#sidebarJobCard .sidebar-job-name .sidebar-job-marquee-text')");
    testJobs.c.stats = { ...testJobs.c.stats, bytes: 2 * gb, percentage: 65 };
    await run("window.testPollJobs()");
    assert.equal(await run("window.__nameText === document.querySelector('#sidebarJobCard .sidebar-job-name .sidebar-job-marquee-text')"), true, "Polling keeps the scrolling name mounted");
    assert.match(await run("document.querySelector('#sidebarJobCard [data-sj-size]').textContent"), /^2\.00 GB of/);
    // The card opens a movie page for an upload that has no library entry yet, with live progress in place of library actions.
    await click("#sidebarJobCard [data-sj-open]");
    await until("!document.getElementById('moviePage').hidden && document.getElementById('moviePageTransfer')");
    assert.match(await run("document.getElementById('moviePageTitle').textContent"), /Star Wars/);
    assert.match(await run("document.getElementById('moviePageTransfer').textContent"), /Uploading[\s\S]*65%/);
    assert.equal(await run("Boolean(document.getElementById('moviePageOptionsButton') || document.querySelector('[data-page-action=favorite], [data-page-action=play]'))"), false);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#moviePageTransfer [data-sj-action]'), b => b.dataset.sjAction)"), ["pause", "stop"]);
    await run("window.__transferFill = document.querySelector('#moviePageTransfer .job-progress-fill')");
    testJobs.c.stats = { ...testJobs.c.stats, bytes: 2.2 * gb, percentage: 71 };
    await run("window.testPollJobs()");
    assert.equal(await run("window.__transferFill === document.querySelector('#moviePageTransfer .job-progress-fill') && window.__transferFill.style.width"), "71%", "Polling patches the page's bar in place");
    // When the upload lands, the same page becomes the library movie's page.
    const uploadedTitle = await run("document.getElementById('moviePageTitle').textContent");
    movies.push({ path: testJobs.c.filename, name: testJobs.c.filename, size: 3 * gb, isVideo: true, source: "drive", posterPending: false, meta: {} });
    testJobs.c = { ...testJobs.c, status: "done" };
    await run("window.testPollJobs()");
    await until("!document.getElementById('moviePageTransfer') && document.getElementById('moviePageOptionsButton')");
    assert.equal(await run("document.getElementById('moviePageTitle').textContent"), uploadedTitle);
    await click("#moviePageBack");
    await until("document.getElementById('moviePage').hidden");
    movies.pop();
    await run("window.testLoadLibrary(false)");
    // A transfer page closes when its job is dismissed without producing a movie.
    testJobs.c = { ...testJobs.c, filename: "Tenet.2020.mkv", localPath: "C:/Movies/Tenet.2020.mkv", status: "error", stats: null, log: "rclone exited with code 1" };
    await run("window.testPollJobs()");
    assert.equal(await run("document.getElementById('sidebarJobCard').dataset.key"), "job:c", "The picked job stays selected after it fails");
    await click("#sidebarJobCard [data-sj-open]");
    await until("document.getElementById('moviePageTransfer')?.querySelector('[data-sj-action=remove]')");
    delete testJobs.c;
    await run("window.testPollJobs()");
    await until("document.getElementById('moviePage').hidden");
    testJobs.c = { id: "c", status: "running", canPause: true, kind: "upload", localPath: testJobs.a.localPath.replace("Arrival.2016", "Dune.2021"), filename: "Dune.2021.mkv", log: "",
      stats: { bytes: 2 * gb, totalBytes: 3.1 * gb, percentage: 65, speed: 48 * 1024 ** 2, eta: 190, exact: true } };
    await run("window.testPollJobs()");
    // A streamed job with no known total shows its time left when folded into a row, never 0%.
    testJobs.s = { id: "s", status: "running", kind: "copyurl", url: "https://fixture.invalid/b.mkv", filename: "The.Brutalist.2024.mkv", log: "", sourceBytes: 80 * gb,
      stats: { bytes: 350 * 1024 ** 2, totalBytes: null, percentage: 0, speed: 24 * 1024 ** 2, eta: 3543, etaEstimated: true } };
    await run("window.testPollJobs()");
    assert.equal(await run("document.querySelector('#sidebarJobRows [data-sj-select=\"job:s\"] .sidebar-job-row-status').textContent"), "Import · ~59m left");
    delete testJobs.s;
    assert.equal(await run("(() => { const rows = document.getElementById('sidebarJobRows'); return rows.scrollHeight > rows.clientHeight && rows.clientHeight < 100; })()"), true, "Rows past three scroll");
    await click("#sidebarJobRows [data-sj-select='dc:dc1']");
    assert.match(await run("document.querySelector('#sidebarJobCard .sidebar-job-name').textContent"), /Heat/);
    assert.match(await run("document.getElementById('sidebarJobCard').textContent"), /original movie is unchanged/);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#sidebarJobCard [data-sj-action]'), b => b.dataset.sjAction)"), ["retry", "remove"]);
    await run("window.testPollJobs()");
    assert.match(await run("document.querySelector('#sidebarJobCard .sidebar-job-name').textContent"), /Heat/, "A picked job stays selected across polls");
    testJobs = {};
    testDeepCleanQueue = { items: [], idleOnly: false };
    await run("window.testPollJobs()");
    assert.equal(await run("document.getElementById('sidebarJobs').hidden"), true);
    assert.equal(await run("document.querySelector('[data-folder-id=\"\"] .sidebar-item-label').textContent"), "Home");
    assert.equal(await run("document.getElementById('topControlsStrip').hidden"), true, "Home hides the top controls strip");
    assert.equal(await run("Boolean(document.querySelector('[data-home-row=all] .home-section-head #sortSelect'))"), true, "Sort lives on the All Movies row on Home");
    assert.equal(await run("Boolean(document.querySelector('[data-home-row=all] .home-section-head #homeFilterSelect'))"), true, "Filter lives on the All Movies row on Home");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#movieList [data-home-row]'), el => el.dataset.homeRow)"), ["all"]);
    assert.equal(await run("document.querySelector('[data-sidebar-filter=recent] .chip-count').textContent"), "2");
    await click('[data-sidebar-filter="recent"]');
    assert.equal(await run("document.getElementById('topControlsStrip').hidden"), true, "Non-Home views move controls into the header");
    assert.equal(await run("Boolean(document.querySelector('#headerControlsSlot #sortSelect'))"), true, "Sort sits beside Sync on non-Home views");
    assert.equal(await run("document.getElementById('pageTitle').textContent"), "Recently Added");
    assert.deepEqual(await run("window._renderedMovies.map(movie => movie.path)"), [movies[2].path, movies[0].path]);
    await click('[data-folder-id=""]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await click('[data-sidebar-filter="favorites"]');
    assert.match(await run("document.getElementById('movieList').textContent"), /No favorites yet/);
    // Mouse Back retraces the sidebar route, then stops at Home.
    const activeSidebarItem = "document.querySelector('#folderNav .sidebar-item.active')?.dataset.sidebarFilter ?? 'home'";
    await click('[data-sidebar-filter="recent"]');
    await click('[data-sidebar-filter="favorites"]');
    const mouseBack = "document.body.dispatchEvent(new MouseEvent('auxclick', { button: 3, bubbles: true, cancelable: true }))";
    await run(mouseBack);
    assert.equal(await run(activeSidebarItem), "recent");
    // Windows echoes the same press as a native app-command; it must not step back twice.
    win.webContents.send("lumex:navigate-back");
    await run("new Promise(resolve => setTimeout(resolve, 50))");
    assert.equal(await run(activeSidebarItem), "recent");
    await run(mouseBack);
    assert.equal(await run(activeSidebarItem), "favorites");
    await run(mouseBack);
    assert.equal(await run(activeSidebarItem), "home");
    await run(mouseBack);
    assert.equal(await run(activeSidebarItem), "home");
    // A two-finger touchpad swipe right arrives as negative deltaX wheel events.
    const swipe = (dx, dy = 0) => run(`(async () => {
      for (let i = 0; i < 5; i++) document.getElementById('movieList').dispatchEvent(new WheelEvent('wheel', { deltaX: ${dx}, deltaY: ${dy}, bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 300));
    })()`);
    await click('[data-sidebar-filter="recent"]');
    await click('[data-sidebar-filter="favorites"]');
    await swipe(-20, -60);
    assert.equal(await run(activeSidebarItem), "favorites", "a mostly vertical scroll is not a swipe");
    await swipe(-40);
    assert.equal(await run(activeSidebarItem), "recent");
    await swipe(40);
    assert.equal(await run(activeSidebarItem), "recent", "swiping left does not go back");
    await swipe(-40);
    assert.equal(await run(activeSidebarItem), "home");
    // A search started from Home is something to go back from too.
    const typeSearch = (text) => run(`(() => {
      const input = document.getElementById('searchInput');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input'));
    })()`);
    await typeSearch("a");
    await swipe(-40);
    assert.equal(await run("document.getElementById('searchInput').value"), "", "swiping back from a Home search clears it");
    assert.equal(await run(activeSidebarItem), "home");
    await click('[data-sidebar-filter="favorites"]');
    await typeSearch("a");
    await swipe(-40);
    assert.equal(await run("document.getElementById('searchInput').value"), "", "swiping back from a search clears it");
    assert.equal(await run(activeSidebarItem), "favorites", "swiping back from a search returns to the page it started on");
    await swipe(-40);
    assert.equal(await run(activeSidebarItem), "home");
    await click('[data-folder-id=""]');
    await context();
    await click('[data-context-action="favorite"]');
    await until("document.querySelector('.movie-context-menu [data-context-action=favorite]')?.getAttribute('aria-checked') === 'true'");
    await key("Escape");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#movieList [data-home-row]'), el => el.dataset.homeRow)"), ["favorites", "all"]);
    assert.equal(await run("document.querySelectorAll('[data-home-row=favorites] .movie-card').length"), 1);
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), 3);
    // Home shelves use 16:9 landscape cards; All Movies keeps posters.
    assert.equal(await run("document.querySelectorAll('[data-home-row=favorites] .movie-card.is-landscape').length"), 1);
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card.is-landscape').length"), 0);
    assert.equal(await run(`(() => {
      const box = document.querySelector('[data-home-row=favorites] .card-poster').getBoundingClientRect();
      return Math.abs(box.width / box.height - 16 / 9) < 0.03;
    })()`), true, "Shelf card artwork is 16:9");
    // Arrival has no TMDB description: the card falls back to its text title, never an empty frame.
    await until("document.querySelector('[data-home-row=favorites] .card-art-title-text')?.textContent === 'Arrival'");
    assert.equal(await run("document.querySelector('[data-home-row=favorites] .card-art').classList.contains('is-loading')"), false);
    assert.equal(await run("Boolean(document.querySelector('[data-home-row=favorites] .card-art-backdrop'))"), false);
    assert.equal(await run("document.querySelector('.movie-card .card-status')"), null, "cards keep favorite, watched, and resolution marks off the art");
    assert.equal(await run("document.querySelector('[data-sidebar-filter=favorites] .chip-count').textContent"), "1");
    assert.equal(await run("getComputedStyle(document.getElementById('homeFilterMenu')).display"), "none", "Filter menu is hidden by default");
    assert.equal(await run("getComputedStyle(document.getElementById('sortSelectMenu')).display"), "none", "Sort menu is hidden by default");
    await click("#homeFilterTrigger");
    assert.equal(await run("document.getElementById('homeFilterMenu').hidden"), false, "Clicking Filter trigger opens custom dropdown menu");
    assert.equal(await run("getComputedStyle(document.getElementById('homeFilterMenu')).display"), "flex", "Opened Filter menu is visible");
    assert.equal(await run("document.getElementById('homeFilterTrigger').getAttribute('aria-expanded')"), "true");
    await click('#homeFilterMenu [data-value="watched"]');
    assert.equal(await run("document.getElementById('homeFilterMenu').hidden"), true, "Selecting a filter option closes the custom menu");
    assert.equal(await run("getComputedStyle(document.getElementById('homeFilterMenu')).display"), "none", "Closed Filter menu is hidden");
    assert.equal(await run("document.getElementById('homeFilterSelect').value"), "watched");
    assert.equal(await run("document.getElementById('homeFilterTriggerText').textContent"), "Watched");
    assert.equal(await run("document.querySelectorAll('[data-home-row=favorites] .movie-card').length"), 1, "Home filter does not filter the Favorites row");
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), 0, "Home filter filters the All Movies row");
    assert.equal(await run("document.getElementById('homeFilterChip').hidden"), false, "An active filter shows the chip");
    await click('[data-action="clear-filter"]');
    assert.equal(await run("document.getElementById('homeFilterTriggerText').textContent"), "All", "Resetting home filter updates the custom trigger label");
    assert.equal(await run("document.getElementById('homeFilterChip').hidden"), true, "Clearing the filter hides the chip");
    assert.equal(await run("localStorage.getItem('lumex.homeFilter')"), "all", "Clearing the filter persists All");
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), 3);
    await click("#sortSelectTrigger");
    assert.equal(await run("document.getElementById('sortSelectMenu').hidden"), false, "Clicking Sort trigger opens custom dropdown menu");
    await click('#sortSelectMenu [data-value="recent"]');
    assert.equal(await run("document.getElementById('sortSelectMenu').hidden"), true);
    assert.equal(await run("document.getElementById('sortSelect').value"), "recent");
    assert.equal(await run("document.getElementById('sortSelectTriggerText').textContent"), "Newest");
    await click("#sortSelectTrigger");
    await click('#sortSelectMenu [data-value="title"]');
    assert.equal(await run("document.getElementById('sortSelectTriggerText').textContent"), "Title");
    await click('[data-sidebar-filter="favorites"]');
    assert.deepEqual(await run("window._renderedMovies.map(movie => movie.path)"), [movies[0].path]);
    await context();
    assert.equal(await run("document.querySelector('[data-context-action=favorite]').getAttribute('aria-label')"), "Remove from Favorites");
    await click('[data-context-action="favorite"]');
    await until("document.querySelector('.movie-context-menu [data-context-action=favorite]')?.getAttribute('aria-checked') === 'false'");
    await key("Escape");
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
      const stats = document.getElementById('statsBar').getBoundingClientRect();
      return meter.left >= stats.right && meter.top < stats.bottom && meter.bottom > stats.top;
    })()`), true, "Drive activity should sit beside the library stats");
    assert.equal(await run(`(() => {
      const version = document.getElementById('versionBtn');
      if (version.hidden || !version.closest('.sidebar-footer')) return false;
      const v = version.getBoundingClientRect();
      const settings = document.getElementById('settingsBtn').getBoundingClientRect();
      const sidebar = document.getElementById('sidebar').getBoundingClientRect();
      return v.left >= settings.right && v.top < settings.bottom && v.bottom > settings.top && sidebar.right - v.right < 24;
    })()`), true, "Version should sit at the bottom right of the sidebar, beside Settings");
    win.webContents.send("lumex:update-state", { status: "available", currentVersion: "1.0.0", latestVersion: "1.0.1", canAutoInstall: true, manual: false });
    await until("document.getElementById('versionBtn').classList.contains('has-update')");
    assert.deepEqual(await run(`({
      labelHidden: document.getElementById('versionLabel').hasAttribute('hidden'),
      dlHidden: document.getElementById('updateDownloadIcon').hasAttribute('hidden'),
      restartHidden: document.getElementById('updateRestartIcon').hasAttribute('hidden'),
      progressHidden: document.getElementById('updateProgress').hasAttribute('hidden'),
    })`), { labelHidden: true, dlHidden: false, restartHidden: true, progressHidden: true });
    win.webContents.send("lumex:update-state", { status: "downloading", currentVersion: "1.0.0", latestVersion: "1.0.1", percent: 42, canAutoInstall: true, manual: false });
    await until("document.getElementById('updateProgress').textContent === '42%'");
    assert.deepEqual(await run(`({
      labelHidden: document.getElementById('versionLabel').hasAttribute('hidden'),
      dlHidden: document.getElementById('updateDownloadIcon').hasAttribute('hidden'),
      restartHidden: document.getElementById('updateRestartIcon').hasAttribute('hidden'),
      progressHidden: document.getElementById('updateProgress').hasAttribute('hidden'),
      disabled: document.getElementById('versionBtn').disabled,
    })`), { labelHidden: true, dlHidden: true, restartHidden: true, progressHidden: false, disabled: true });
    win.webContents.send("lumex:update-state", { status: "downloaded", currentVersion: "1.0.0", latestVersion: "1.0.1", percent: 100, canAutoInstall: true, manual: false });
    await until("!document.getElementById('updateRestartIcon').hasAttribute('hidden')");
    assert.deepEqual(await run(`({
      labelHidden: document.getElementById('versionLabel').hasAttribute('hidden'),
      dlHidden: document.getElementById('updateDownloadIcon').hasAttribute('hidden'),
      restartHidden: document.getElementById('updateRestartIcon').hasAttribute('hidden'),
      progressHidden: document.getElementById('updateProgress').hasAttribute('hidden'),
      disabled: document.getElementById('versionBtn').disabled,
    })`), { labelHidden: true, dlHidden: true, restartHidden: false, progressHidden: true, disabled: false });
    win.webContents.send("lumex:update-state", { status: "not-available", currentVersion: "1.0.0", latestVersion: "1.0.0", canAutoInstall: true, manual: false });
    await until("!document.getElementById('versionBtn').classList.contains('has-update')");
    assert.equal(await run("document.getElementById('versionLabel').hasAttribute('hidden')"), false);
    await click('[data-sidebar-filter="unwatched"]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await context();
    await click('[data-context-action="watched"]');
    await until("document.querySelectorAll('.movie-card').length === 2");
    // List toggles save in place: the menu stays open and shows the new state.
    assert.equal(await run("document.querySelector('.movie-context-menu [data-context-action=watched]')?.getAttribute('aria-checked')"), "true");
    await key("Escape");
    assert.equal(await run("document.querySelector('.movie-context-menu')"), null);
    assert.equal(await run("document.querySelector('[data-sidebar-filter=unwatched] .chip-count').textContent"), "2");
    await click('[data-folder-id=""]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await context();
    assert.match(await run("document.querySelector('[data-context-action=watched]').getAttribute('aria-label')"), /Mark as not watched/);
    await click('[data-context-action="watched"]');
    await until("document.querySelector('[data-sidebar-filter=unwatched] .chip-count').textContent === '3'");
    await key("Escape");
    assert.equal(await run("document.querySelector('[data-sidebar-filter=unwatched] .chip-count').textContent"), "3");
    await click('[data-sidebar-filter="unwatched"]');
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 3);
    await click('[data-folder-id=""]');
    await click("#toggleAddBtn");
    await until("document.getElementById('addMovieDialog').matches(':modal')");
    assert.equal(await run("getComputedStyle(document.querySelector('.main-pane')).overflowY"), "hidden");
    assert.equal(await run("document.activeElement.id"), "urlInput");
    assert.deepEqual(await run("Array.from(document.getElementById('addModeSelect').options, option => option.value)"), ["url", "local", "upload", "cloud"]);
    async function selectAddMode(mode) {
      await click("#addModeTrigger");
      await until("document.getElementById('addModeTrigger').getAttribute('aria-expanded') === 'true'");
      await click(`#addModeMenu [role="option"][data-value="${mode}"]`);
      await until("document.getElementById('addModeTrigger').getAttribute('aria-expanded') === 'false'");
    }
    const modeHeights = {};
    modeHeights.url = await run("Math.round(document.getElementById('addMovieDialog').getBoundingClientRect().height)");
    await selectAddMode("local");
    assert.equal(await run("document.getElementById('addPaneLocal').hidden"), false);
    modeHeights.local = await run("Math.round(document.getElementById('addMovieDialog').getBoundingClientRect().height)");
    await click("#addModeTrigger");
    await until("document.getElementById('addModeMenu').hidden === false");
    await key("Escape");
    assert.equal(await run("document.getElementById('addModeMenu').hidden"), true, "Escape closes the custom dropdown first");
    assert.equal(await run("document.getElementById('addMovieDialog').open"), true, "Escape with open dropdown keeps dialog open");
    await click("#cancelAddBtn");
    assert.equal(await run("document.getElementById('addMovieDialog').open"), false);
    assert.equal(await run("getComputedStyle(document.querySelector('.main-pane')).overflowY"), "auto");
    assert.equal(await run("document.activeElement.id"), "toggleAddBtn");
    await click("#toggleAddBtn");
    await selectAddMode("cloud");
    assert.equal(await run("document.getElementById('addPaneCloud').hidden"), false);
    modeHeights.cloud = await run("Math.round(document.getElementById('addMovieDialog').getBoundingClientRect().height)");
    await selectAddMode("upload");
    assert.equal(await run("document.getElementById('addPaneUpload').hidden"), false);
    modeHeights.upload = await run("Math.round(document.getElementById('addMovieDialog').getBoundingClientRect().height)");
    const heightSpan = Math.max(...Object.values(modeHeights)) - Math.min(...Object.values(modeHeights));
    assert.ok(heightSpan <= 4, `Add Movie dialog height should stay consistent across modes, got ${JSON.stringify(modeHeights)}`);
    for (const [mode, prefix, toggle] of [
      ["url", "url", "transferOptionsToggle"],
      ["cloud", "cloudImport", "cloudImportOptionsToggle"],
      ["upload", "upload", "uploadOptionsToggle"],
    ]) {
      await selectAddMode(mode);
      await click(`#${toggle}`);
      assert.equal(await run(`document.getElementById('${toggle}').getAttribute('aria-expanded')`), "true");
      assert.equal(await run(`document.getElementById('${prefix}RemuxCheck')`), null);
      assert.equal(await run(`document.getElementById('${prefix}DeepCleanCheck').checked`), false);
      await click(`#${prefix}DeepCleanCheck`);
      assert.equal(await run(`document.getElementById('${prefix}DeepCleanCheck').checked`), true);
      await click(`#${prefix}DeepCleanCheck`);
      assert.equal(await run(`document.getElementById('${prefix}DeepCleanCheck').checked`), false);
    }
    await selectAddMode("url");
    assert.equal(await run("document.getElementById('transferOptions').inert"), false, "open transfer options are interactive");
    assert.equal(await run("document.getElementById('destInput').value"), "");
    assert.equal(await run("document.getElementById('destTriggerText').textContent"), "Top level");
    await click("#addPaneUrl [data-new-folder-btn]");
    assert.equal(await run("document.activeElement.matches('#addPaneUrl [data-new-folder-input]')"), true);
    await key("Escape");
    assert.equal(await run("document.getElementById('addMovieDialog').open"), true, "Escape cancels new folder before closing the dialog");
    assert.equal(await run("document.querySelector('#addPaneUrl [data-new-folder-form]').hidden"), true);
    await click("#addPaneUrl [data-new-folder-btn]");
    await run("document.activeElement.value = '..'");
    await key("Enter");
    assert.equal(await run("document.getElementById('destInput').value"), "", "invalid folder names are rejected");
    await run("document.activeElement.value = 'Sci-Fi'");
    await key("Enter");
    assert.equal(await run("document.getElementById('destInput').value"), "Sci-Fi");
    await click("#destTrigger");
    await until("document.getElementById('destMenu').hidden === false");
    assert.deepEqual(await run("[...document.querySelectorAll('#destMenu [role=option]')].map(o => o.dataset.value)"), ["", "Sci-Fi"]);
    await click('#destMenu [role="option"][data-value=""]');
    assert.equal(await run("document.getElementById('destInput').value"), "");
    assert.ok(await run("[...document.querySelectorAll('#uploadDestMenu [role=option]')].some(o => o.dataset.value === 'Sci-Fi')"), "new folders are shared across panes");
    await click("#destTrigger");
    await click('#destMenu [role="option"][data-value="Sci-Fi"]');
    // The footer picker adds the finished movie to one of the app's own folders.
    assert.equal(await run("document.getElementById('addFolderTriggerText').textContent"), "No folder");
    await click(".add-folder-picker [data-new-folder-btn]");
    assert.equal(await run("document.activeElement.matches('.add-folder-picker [data-new-folder-input]')"), true);
    await run("document.activeElement.value = 'Weekend picks'");
    await key("Enter");
    await until("document.getElementById('addFolderInput').value !== ''");
    const addFolderId = await run("document.getElementById('addFolderInput').value");
    assert.equal(folders[addFolderId]?.name, "Weekend picks");
    assert.equal(await run("document.getElementById('addFolderTriggerText').textContent"), "Weekend picks");
    await click("#addFolderTrigger");
    assert.deepEqual(await run("[...document.querySelectorAll('#addFolderMenu [role=option]')].map(o => o.dataset.value)"), ["", addFolderId]);
    await key("Escape");
    if (process.env.LUMEX_UI_SNAPSHOT) {
      win.showInactive();
      await new Promise(resolve => setTimeout(resolve, 500));
      fs.writeFileSync(process.env.LUMEX_UI_SNAPSHOT, (await win.webContents.capturePage()).toPNG());
      win.hide();
    }
    await click("#transferOptionsToggle");
    assert.equal(await run("document.getElementById('transferOptions').inert"), true, "collapsed transfer options leave the tab order");
    await run("document.getElementById('urlInput').value = 'https://fixture.invalid/Movie.2020.mkv'");
    await click("#startCopyBtn");
    await until(() => copyRequests.length === 1);
    assert.equal(copyRequests[0].folderId, addFolderId, "Stream to Cloud sends the chosen app folder");
    assert.equal(copyRequests[0].dest, "Sci-Fi", "and the chosen Drive location");
    await until("document.getElementById('addMovieDialog').open === false");
    // Remove the fixture folder so the later folder tests start from an empty sidebar.
    delete folders[addFolderId];
    win.webContents.send("test:cloud-state");
    await until(`!document.querySelector('[data-folder-id="${addFolderId}"]')`);

    assert.equal(await run("document.querySelectorAll('.card-scrim button:not([data-action=play])').length"), 0);
    await context();
    assert.deepEqual(await run("[...document.querySelectorAll('.movie-context-menu [data-context-action]')].map(el => el.dataset.contextAction)"), ["play", "watched", "favorite", "watchlist", "open-page"]);
    assert.equal(await run("getComputedStyle(document.querySelector('.movie-card')).cursor"), "default");
    const bounds = await run(`(() => {
      const { left, top, right, bottom } = document.querySelector('.movie-context-menu').getBoundingClientRect();
      return { left, top, right, bottom, width: innerWidth, height: innerHeight };
    })()`);
    assert.ok(bounds.right <= bounds.width - 7 && bounds.bottom <= bounds.height - 7 &&
      bounds.left >= 8 && bounds.top >= 8, `Menu should fit the viewport: ${JSON.stringify(bounds)}`);
    await key("End");
    assert.equal(await run("document.activeElement.dataset.contextAction"), "watchlist");
    await key("ArrowDown");
    assert.equal(await run("document.activeElement.dataset.contextAction"), "play");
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
    const opening = await run(`(async () => {
      document.querySelector(${JSON.stringify(poster)}).click();
      const content = document.getElementById('moviePageContent');
      const hero = content.querySelector('.movie-page-hero');
      const reservesBackdrop = hero.classList.contains('has-backdrop') && !hero.querySelector('.movie-page-backdrop');
      const [animation] = content.getAnimations();
      if (!animation) return { reservesBackdrop, entrance: null };
      const transforms = animation.effect.getKeyframes().map(frame => frame.transform);
      await animation.finished;
      // Pushed in from the right, matching the exit ghost.
      const from = new DOMMatrixReadOnly(transforms[0]);
      const entrance = from.m41 > 0 && from.m42 === 0 && transforms[1] === "none";
      return { reservesBackdrop, entrance };
    })()`);
    assert.equal(opening.reservesBackdrop, true, "reserve the backdrop layout before metadata arrives");
    assert.equal(opening.entrance, await run("matchMedia('(prefers-reduced-motion: reduce)').matches")
      ? null : true);
    await until("document.querySelector('.movie-page-synopsis')?.textContent.includes('desert planet')");
    const activeBackdrop = "document.querySelector('.movie-page-backdrop.is-active')?.src";
    await until("document.querySelector('.movie-page-backdrop.is-active')?.naturalWidth > 0");
    const firstOpeningBackdrop = await run(activeBackdrop);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('.movie-page-backdrop'), (img) => img.src).sort()"), backdropUrls);
    assert.equal(await run("document.getElementById('moviePageTitle').textContent"), "Dune: Part One");
    assert.ok(await run(`(() => {
      const back = document.querySelector('.sidebar-brand #moviePageBack');
      const heroBack = document.querySelector('.movie-page-hero .movie-page-back-button');
      if (document.body.classList.contains("platform-darwin")) {
        const hero = document.querySelector('.movie-page-hero').getBoundingClientRect();
        const box = heroBack.getBoundingClientRect();
        return getComputedStyle(back).visibility === "hidden" && box.width === 34 &&
          box.left > hero.left && box.left < hero.left + 64 && box.top > hero.top && box.top < hero.top + 64;
      }
      const logo = document.querySelector('.sidebar-brand img');
      return !back.disabled && !heroBack.getClientRects().length &&
        back.querySelector("svg").getBoundingClientRect().width === 16 &&
        back.getBoundingClientRect().right <= logo.getBoundingClientRect().left;
    })()`), "macOS shows Back on the hero artwork; other platforms keep it in the sidebar");
    assert.ok(await run(`(() => {
      const pane = document.querySelector(".main-pane");
      const box = pane.getBoundingClientRect();
      const hero = document.querySelector(".movie-page-hero").getBoundingClientRect();
      const near = (a, b) => Math.abs(a - b) <= 1;
      return !document.querySelector(".container > header").getClientRects().length &&
        !document.getElementById("movieList").getClientRects().length &&
        near(hero.top, box.top + pane.clientTop) && near(hero.left, box.left + pane.clientLeft) &&
        near(hero.right, box.left + pane.clientLeft + pane.clientWidth);
    })()`), "movie details fill the main pane while the library toolbar is hidden");
    await until("document.querySelector('.movie-page-facts').textContent.startsWith('★')");
    assert.equal(await run("document.querySelector('.movie-page-facts').textContent"), "★ 8.0 IMDb · 2021 · 2h 35m · 11 · 4K · ",
      "the hero facts lead with the IMDb rating and show the age rating");
    await until(`document.querySelector('.movie-page-facts img[alt="Dolby Vision"]')?.naturalWidth > 0`);
    assert.ok(await run(`(() => {
      const label = document.querySelector(".movie-page-facts .movie-page-uhd");
      return label.textContent === "4K" &&
        getComputedStyle(label).color === "rgb(164, 198, 231)" &&
        getComputedStyle(label).backgroundColor === "rgba(0, 0, 0, 0)";
    })()`));
    const synopsisMore = '[data-page-action="toggle-synopsis"]';
    assert.equal(await run("document.getElementById('moviePageSynopsis').textContent.endsWith('…')"), true);
    await click(synopsisMore);
    assert.equal(await run(activeBackdrop), firstOpeningBackdrop);
    assert.equal(await run("document.getElementById('moviePageSynopsis').textContent.endsWith('The full synopsis ends here.')"), true);
    assert.equal(await run(`document.querySelector(${JSON.stringify(synopsisMore)}).getAttribute("aria-expanded")`), "true");
    await click(synopsisMore);
    assert.equal(await run("document.getElementById('moviePageSynopsis').textContent.endsWith('…')"), true);
    assert.equal(playbackRequests, 0, "opening a movie page only loads metadata");
    assert.deepEqual(await run(`[...document.querySelector(".movie-page-hero-actions").children].map(el => el.dataset.pageAction || el.tagName)`), [
      "play", "favorite", "watchlist", "share-tv", "BUTTON",
    ]);
    assert.ok(await run(`document.querySelector('.movie-page-hero').nextElementSibling.matches('.movie-page-about')`));
    await until("Boolean(document.querySelector('.movie-page-about .movie-about-rating'))");
    const about = await run("document.querySelector('.movie-page-about').textContent");
    for (const value of ["Denis Villeneuve", "Rebecca Ferguson", "Lady Jessica", "IMDb rating", "8.0", "Legendary Pictures"]) {
      assert.ok(about.includes(value), `About the movie should contain ${value}`);
    }
    assert.deepEqual(await run(`[...document.querySelectorAll(".movie-cast-person")].map((person) => [
      person.querySelector(".movie-cast-link").dataset.person,
      person.querySelector(".movie-cast-role")?.textContent || "",
      person.querySelector(".movie-cast-note")?.textContent || "",
      Boolean(person.querySelector(".movie-cast-photo img")),
      person.querySelector(".movie-cast-initials").textContent,
    ])`), [
      ["Rebecca Ferguson", "Lady Jessica", "voice", true, "RF"],
      ["Oscar Isaac", "Duke Leto", "", false, "OI"],
    ], "cast shows photos when TMDB has them, initials otherwise, and voice credits as a tag");
    assert.ok(await run(`(() => {
      const pane = document.querySelector(".main-pane");
      pane.scrollTo(0, 0);
      const details = document.querySelector(".movie-page-file-details");
      return details.previousElementSibling.contains(document.querySelector(".movie-page-about")) &&
        details.getBoundingClientRect().top >= pane.getBoundingClientRect().bottom - 2;
    })()`), "File details follows About the movie below the first screen");
    assert.deepEqual(await run(`(() => {
      const toggle = document.getElementById("moviePageDetailsTitle");
      return [toggle.getAttribute("aria-expanded"), document.getElementById("moviePageFileSpecs").hidden,
        toggle.querySelector(".movie-page-file-summary").textContent.includes("TrueHD Atmos 7.1"),
        /Released|Genres/.test(document.querySelector(".movie-page-file-details").textContent)];
    })()`), ["false", true, true, false], "File details starts collapsed to a format summary without movie facts");
    await click("#moviePageOptionsButton");
    assert.ok(await run(`(() => {
      const button = document.getElementById("moviePageOptionsButton").getBoundingClientRect();
      const menu = document.getElementById("moviePageOptions");
      const bounds = menu.getBoundingClientRect();
      const row = document.querySelector(".movie-page-hero-actions");
      return menu.matches(":popover-open") && row.contains(document.getElementById("moviePageOptionsButton")) &&
        (bounds.bottom < button.top || bounds.top > button.bottom) &&
        bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth;
    })()`), "the menu opens from the ⋯ button in the hero action row, fully on-screen");
    await key("Escape");
    assert.equal(await run("document.getElementById('moviePageOptions').matches(':popover-open')"), false);
    assert.equal(await run("document.activeElement.id"), "moviePageOptionsButton");
    await click("#moviePageOptionsButton");
    await click('#moviePageOptions [data-page-action="copy"]');
    await until(() => copiedText === "http://fixture/Dune.2021.mkv");
    assert.equal(await run("document.getElementById('moviePageOptions').matches(':popover-open')"), false);
    await click("#moviePageOptionsButton");
    await click('#moviePageOptions [data-page-action="folders"]');
    assert.ok(await run("document.getElementById('folderPicker').open"));
    await click('[data-close-folder-dialog="folderPicker"]');
    await click('[data-page-action="share-tv"]');
    await until("document.getElementById('dlnaShareDialog').open");
    assert.match(await run("document.getElementById('dlnaShareMovieTitle').textContent"), /Dune/);
    await click("#dlnaShareCancelBtn");
    assert.ok(await run(`(() => {
      const button = document.querySelector('[data-page-action="favorite"]');
      return button.textContent.trim() === "" && button.getAttribute("aria-label") === "Favorite" &&
        button.offsetWidth === button.offsetHeight;
    })()`));
    const starColor = () => run(`getComputedStyle(document.querySelector('[data-page-action="favorite"] svg')).color`);
    const deselectedStar = await starColor();
    assert.equal(deselectedStar, await run(`getComputedStyle(document.querySelector('[data-page-action="share-tv"]')).color`));
    await click('[data-page-action="favorite"]');
    await until("document.querySelector('[data-page-action=favorite]').getAttribute('aria-pressed') === 'true'");
    assert.notEqual(await starColor(), deselectedStar);
    assert.equal(await run(`getComputedStyle(document.querySelector('[data-page-action="favorite"] svg')).fill`), await starColor());
    await click('[data-page-action="favorite"]');
    await until("document.querySelector('[data-page-action=favorite]').getAttribute('aria-pressed') === 'false'");
    assert.equal(await starColor(), deselectedStar);
    await click("#moviePageOptionsButton");
    await click('#moviePageOptions [data-page-action="details"]');
    await until("document.activeElement.id === 'moviePageDetailsTitle'");
    const fileDetails = await run(`[...document.querySelectorAll(".movie-page-file-details dt")]
      .map(label => [label.textContent, label.nextElementSibling.textContent])`);
    const fields = Object.fromEntries(fileDetails);
    assert.equal(fields["Dynamic range"], "DV + HDR10");
    assert.equal(fields["Audio format"], "TrueHD Atmos 7.1");
    assert.equal(fields["Video codec"], "HEVC");
    assert.equal(fields["Subtitle tracks"], "2");
    assert.equal(fields.Location, "Dune.2021.mkv");
    await until("document.querySelector('.movie-page-file-details').getBoundingClientRect().top < innerHeight");
    // Only the pane scrolls; the clipped document must stay put under the window controls.
    assert.equal(await run("document.scrollingElement.scrollTop + document.body.scrollTop"), 0);
    await click("#moviePageOptionsButton");
    assert.equal(await run("document.querySelector('#moviePageOptions [data-page-action=\"classify\"]')?.textContent.trim()"), "Movie or TV episode…");
    assert.deepEqual(await run(`[...document.querySelectorAll('#moviePageOptions [data-page-action="archive"], #moviePageOptions [data-page-action="delete"]')]
      .map(button => button.textContent.trim())`), ["Archive", "Delete from cloud storage"]);
    await click('#moviePageOptions [data-page-action="delete"]');
    assert.ok(await run("document.getElementById('deleteModalBackdrop').classList.contains('open')"));
    await click("#cancelDeleteBtn");
    await click("#moviePageOptionsButton");
    await click('#moviePageOptions [data-page-action="edit"]');
    assert.ok(await run("document.getElementById('editModalBackdrop').classList.contains('open')"));
    assert.equal(await run("document.getElementById('editTitleInput').value"), "Dune");
    await run("document.getElementById('editModalBackdrop').dispatchEvent(new MouseEvent('auxclick', { button: 3, bubbles: true, cancelable: true }))");
    assert.equal(await run("document.getElementById('moviePage').hidden"), false);
    await click("#closeEditModalBtn");
    assert.equal(await run("document.activeElement.id"), "moviePageOptionsButton");
    await click('[data-page-action="play"]');
    await until(() => playbackRequests === 1);
    await key("Escape");
    assert.equal(await run("document.getElementById('moviePage').hidden"), true);
    assert.equal(await run("document.activeElement.dataset.idx"), "1");
    assert.equal(await run("document.activeElement.querySelector('.poster-fallback-title').textContent.trim()"), "Dune: Part One");
    await key("Enter");
    await until("document.getElementById('moviePageTitle').textContent === 'Dune: Part One'");
    await until(activeBackdrop);
    const reopenedBackdrop = await run(activeBackdrop);
    assert.notEqual(reopenedBackdrop, firstOpeningBackdrop);
    await key("ArrowRight");
    assert.notEqual(await run(activeBackdrop), reopenedBackdrop);
    await key("ArrowLeft");
    assert.equal(await run(activeBackdrop), reopenedBackdrop);
    assert.equal(playbackRequests, 1, "Enter opens details without starting playback");
    await click("#moviePageBack");
    assert.equal(await run("document.getElementById('moviePageBack').disabled"), true);
    assert.ok(await run("document.querySelector('.container > header').getClientRects().length"));
    await key("Enter");
    await run("document.getElementById('moviePage').dispatchEvent(new MouseEvent('auxclick', { button: 3, bubbles: true, cancelable: true }))");
    assert.equal(await run("document.getElementById('moviePage').hidden"), true);
    assert.equal(await run("document.activeElement.dataset.idx"), "1");
    await key("Enter");
    win.webContents.send("lumex:navigate-back");
    await until("document.getElementById('moviePage').hidden");
    await run("document.getElementById('sortSelect').dispatchEvent(new Event('change', {bubbles:true}))");
    assert.equal(await run("document.querySelectorAll('.movie-card.selected').length"), 0, "the dismissed highlight stays cleared after rendering");
    await pageAction("details");
    await until("document.activeElement.id === 'moviePageDetailsTitle'");
    assert.equal(await run("document.getElementById('moviePageTitle').textContent"), "Arrival");
    await until("document.querySelector('.movie-page-hero:not(.has-backdrop)')");
    await until(`document.querySelector('.movie-page-facts img[alt="HDR"]')?.naturalWidth > 0`);
    await click("#moviePageBack");
    await pageAction("edit");
    await click("#editCleanBtn");
    assert.equal(await run("document.querySelector('[data-clean-deep]').checked"), false);
    await click("[data-clean-cancel]");
    await until("!document.querySelector('.movie-clean-dialog')");
    assert.deepEqual(cleanRequests, []);
    await pageAction("edit");
    await click("#editCleanBtn");
    await click("[data-clean-deep]");
    await click("[data-clean-confirm]");
    await until("!document.querySelector('.movie-clean-dialog')");
    assert.deepEqual(cleanRequests, [["Arrival.2016.mkv", true]]);
    await pageAction("details", ".movie-card[data-idx='1']");
    await click('.movie-page-file-details [data-page-action="edit"]');
    await click("#editCleanBtn");
    assert.equal(await run("document.querySelector('[data-clean-deep]:checked:disabled') !== null"), true);
    await click("[data-clean-confirm]");
    await until("!document.querySelector('.movie-clean-dialog')");
    assert.deepEqual(cleanRequests.at(-1), ["Dune.2021.mkv", true]);
    await click("#closeEditModalBtn");
    await click("#moviePageBack");
    await pageAction("edit", ".movie-card[data-idx='2']");
    assert.equal(await run("document.getElementById('editCleanBtn').hidden"), true);
    await click("#closeEditModalBtn");
    await pageAction("details", ".movie-card[data-idx='2']");
    assert.match(await run("document.querySelector('.movie-page-file-details').textContent"), /Deep Cleaned/);
    await click("#moviePageBack");
    await pageAction("edit");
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
    await pageAction("delete");
    assert.equal(await run("document.getElementById('deleteModalBackdrop').classList.contains('open')"), true);
    assert.match(await run("document.getElementById('deleteTargetName').textContent"), /Arrival/);
    await click("#cancelDeleteBtn");
    await pageAction("archive");
    await closePage();
    await until("document.querySelectorAll('.movie-card').length === 2");
    assert.equal(await run("document.getElementById('sidebarMore').hidden"), false, "More menu should be visible once a movie is archived");
    assert.equal(await run("Boolean(document.querySelector('#folderNav > .sidebar-sharing-group > #sharingNavBtn'))"), true, "Sharing should be a visible sidebar item, not folded into More");
    assert.equal(await run("Boolean(document.querySelector('#sharingPage #sharingToggleBtn'))"), true, "Start/Stop Sharing should live on the Sharing page");
    assert.equal(await run("document.getElementById('sidebarMoreItems').hidden"), true, "More section should be collapsed by default");
    await click("#sidebarMoreToggle");
    assert.equal(await run("document.getElementById('sidebarMoreItems').hidden"), false);
    await click('[data-sidebar-filter="archived"]');
    await openPageOptions();
    assert.equal(await run("document.querySelector('#moviePageOptions [data-page-action=archive]').textContent.trim()"), "Restore from archive");
    await click('#moviePageOptions [data-page-action="archive"]');
    await closePage();
    await until("document.querySelectorAll('.movie-card').length === 3");
    await click('[data-folder-id=""]');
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
    await until("document.querySelector('.movie-context-menu [data-context-action=watched]')?.getAttribute('aria-checked') === 'true'");
    await key("Escape");
    await click(".movie-card .card-poster");
    await until("document.querySelector('[data-page-action=watched]')?.getAttribute('aria-pressed') === 'true'");
    assert.match(await run("document.querySelector('[data-page-action=play]').textContent"), /Resume 2:00/);
    assert.doesNotMatch(await run("document.querySelector('.movie-page-facts').textContent"), /Watched/);
    await click('[data-page-action="watched"]');
    await until("document.querySelector('[data-page-action=watched]').getAttribute('aria-pressed') === 'false'");
    await click("#moviePageBack");
    await click("#folderRenameBtn");
    await input("folderNameInput", "Watch next");
    await submit("folderEditorForm");
    await until("!document.getElementById('folderEditor').open");
    assert.equal(folders[id].name, "Watch next");
    // Add a movie to a second folder from its context menu.
    await pageAction("folders");
    await input("folderPickerNewName", "Favorites");
    await click("#folderPickerCreateBtn");
    await until("document.querySelectorAll('#folderChoices input').length === 2");
    await submit("folderPickerForm");
    await until("!document.getElementById('folderPicker').open");
    await closePage();
    const secondId = Object.keys(folders).find((key) => key !== id);
    assert.deepEqual(folders[secondId].paths, ["Arrival.2016.mkv"]);
    assert.ok(folders[id].paths.includes("Arrival.2016.mkv"));

    await click('[data-folder-id=""]');
    await input("searchInput", "Watch next");
    await run("document.getElementById('searchInput').dispatchEvent(new Event('input', {bubbles:true}))");
    assert.equal(await run("document.querySelectorAll('.movie-card').length"), 2, "search matches folder names");
    await click(`[data-folder-id="${id}"]`);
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

    // Narrow windows fold the sidebar away and reopen it as an overlay.
    win.setSize(880, 920);
    // Wait for the viewport itself: the class can be left over from the earlier 520px step.
    await until("innerWidth < 960 && document.body.classList.contains('sidebar-collapsed')");
    assert.equal(await run("document.getElementById('sidebar').inert"), true);
    if (process.env.LUMEX_SIDEBAR_SCREENSHOT_DIR) {
      await run("document.body.classList.add('sidebar-instant'); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      fs.writeFileSync(path.join(process.env.LUMEX_SIDEBAR_SCREENSHOT_DIR, "collapsed.png"), (await win.webContents.capturePage()).toPNG());
    }
    await click("#sidebarOpenBtn");
    if (process.env.LUMEX_SIDEBAR_SCREENSHOT_DIR) {
      await run("document.body.classList.add('sidebar-instant'); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      fs.writeFileSync(path.join(process.env.LUMEX_SIDEBAR_SCREENSHOT_DIR, "open.png"), (await win.webContents.capturePage()).toPNG());
    }
    assert.equal(await run("document.body.classList.contains('sidebar-open') && !document.getElementById('sidebar').inert"), true);
    assert.equal(await run("document.getElementById('sidebar').contains(document.activeElement)"), true, "opening the sidebar moves focus into it");
    await key("Escape");
    assert.equal(await run("document.body.classList.contains('sidebar-open')"), false);
    assert.equal(await run("document.activeElement.id"), "sidebarOpenBtn", "closing returns focus to the toggle");
    await key("/");
    assert.equal(await run("document.body.classList.contains('sidebar-open') && document.activeElement.id"), "searchInput", "/ opens the sidebar to search");
    await click("#sidebarScrim");
    assert.equal(await run("document.body.classList.contains('sidebar-open')"), false);
    win.setSize(1250, 920);
    await until("innerWidth >= 960 && !document.body.classList.contains('sidebar-collapsed')");
    assert.equal(await run("document.getElementById('sidebar').inert"), false);

    // Exercise the real Settings form while IPC remains confined to test data.
    await click("#settingsBtn");
    await until("document.getElementById('settingsDialog').open");
    await click("#dlnaDeepCleanedOnlyCheck");
    for (let i = 0; i < 50 && !testDlnaSettings.deepCleanedOnly; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(testDlnaSettings.deepCleanedOnly, true, "a switch saves at once");
    await click("#settingsCloseBtn");
    await until("!document.getElementById('settingsDialog').open");
    await click("#settingsBtn");
    await until("document.getElementById('settingsDialog').open");
    assert.equal(await run("document.getElementById('dlnaDeepCleanedOnlyCheck').checked"), true);
    await click("#settingsCloseBtn");
    win.webContents.send("test:dlna-state", { status: "running", name: "Fixture TV", mode: "deep-cleaned-only" });
    await until("document.getElementById('sharingDlnaToggleBtn').classList.contains('is-running')");
    assert.match(await run("document.getElementById('sharingDlnaToggleBtn').title"), /Deep Cleaned only/);
    win.webContents.send("test:dlna-state", { status: "stopped" });
    await until("!document.getElementById('sharingDlnaToggleBtn').classList.contains('is-running')");

    // Deleting a folder asks for confirmation; once confirmed, the toast also offers Undo.
    const deletedFolder = structuredClone(folders[id]);
    await click("#folderDeleteBtn");
    await until("document.getElementById('folderEditor').open");
    assert.equal(await run("document.getElementById('folderEditorHeading').textContent"), "Delete folder?");
    assert.ok(folders[id], "nothing is deleted before confirming");
    await click("#folderEditorSaveBtn");
    await until(`!document.querySelector('[data-folder-id="${id}"]')`);
    assert.equal(await run("document.getElementById('folderEditor').open"), false);
    assert.equal(folders[id], undefined);
    assert.equal(await run("document.getElementById('toastAction').hidden"), false);
    assert.equal(await run("document.getElementById('toastAction').textContent"), "Undo");
    await click("#toastAction");
    await until("document.getElementById('activeFolderName').textContent === " + JSON.stringify(deletedFolder.name));
    const restoredId = Object.keys(folders).find((key) => key !== secondId);
    assert.notEqual(restoredId, id, "the cloud tombstones the old ID, so the folder returns under a new one");
    assert.deepEqual(folders[restoredId], deletedFolder);
    assert.equal(await run("document.getElementById('toastAction').hidden"), true, "the result toast offers no second undo");
    await click("#folderDeleteBtn");
    await until("document.getElementById('folderEditor').open");
    await click("#folderEditorSaveBtn");
    await until(`!document.querySelector('[data-folder-id="${restoredId}"]')`);
    assert.equal(folders[restoredId], undefined);
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), 3);
    assert.deepEqual(folders[secondId].paths, ["Arrival.2016.mkv"]);
    assert.equal(movies.length, 3);
    // Undo reverts the favorite through the same setter; the result toast has no further Undo.
    await context("[data-home-row=all] .movie-card");
    await click('[data-context-action="favorite"]');
    await until("document.querySelector('[data-home-row=favorites]')");
    const undoFavoritePath = movies.find((m) => m.favorite)?.path;
    assert.ok(undoFavoritePath);
    assert.equal(await run("document.getElementById('toastAction').textContent"), "Undo");
    await click("#toastAction");
    await until("!document.querySelector('[data-home-row=favorites]')");
    assert.equal(movies.find((m) => m.path === undoFavoritePath).favorite, false);
    assert.equal(await run("document.getElementById('toastAction').hidden"), true);
    // The A hotkey archives the selected movie and offers Undo; keys on the Undo button stay with it.
    await run("document.activeElement.blur()");
    await key("ArrowDown");
    const archivePath = await run("window._renderedMovies[Number(document.querySelector('#movieList .selected[data-idx]').dataset.idx)].path");
    const archiveTarget = movies.find((m) => m.path === archivePath);
    await key("a");
    await until(() => archiveTarget.archived === true);
    assert.match(await run("document.getElementById('toastText').textContent"), /^Archived /);
    await run("document.getElementById('toastAction').focus()");
    await key("a");
    assert.equal(archiveTarget.archived, true, "A on the Undo button must not toggle the selected movie");
    await click("#toastAction");
    await until(() => archiveTarget.archived === false);
    await until("/^Restored /.test(document.getElementById('toastText').textContent)");
    assert.notEqual(await run("document.activeElement.id"), "toastAction", "focus leaves the hidden Undo button");
    await context("[data-home-row=all] .movie-card");
    await click('[data-context-action="favorite"]');
    await win.loadFile(path.join(rendererDir, "index.html"));
    await until("document.querySelectorAll('[data-home-row=favorites] .movie-card').length === 1");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#movieList [data-home-row]'), el => el.dataset.homeRow)"), ["continue", "favorites", "all"]);
    assert.equal(await run("document.getElementById('ambientGlow').getAnimations({ subtree: true }).some(a => a.effect.getTiming().iterations === Infinity)"),
      false, "Home's background glow must stay still between artwork changes");
    assert.equal(await run("document.querySelectorAll('[data-home-row=continue] .movie-card').length"), 1);
    assert.equal(await run("document.querySelectorAll('[data-home-row=favorites] .movie-card').length"), 1);
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), 3);
    // Library posters carry no text below the art; a partly watched movie shows a progress bar.
    assert.equal(await run("document.querySelectorAll('#movieList .movie-card:not(.is-landscape) .card-meta').length"), 0);
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .card-poster-progress').length"), 1);
    assert.equal(await run("document.querySelectorAll('#movieList .card-reset-btn').length"), 0, "resume resets live in menus, not on cards");
    // A movie open in the player is marked on every card, with the player's position in place of the saved one.
    const livePath = await run("window._renderedMovies[Number(document.querySelector('[data-home-row=continue] .movie-card').dataset.idx)].path");
    testPlayback = [{ id: "live", path: livePath, title: "Live", status: "playing", controllable: true, positionSec: 400, durationSec: 1000 }];
    await until("document.querySelectorAll('.movie-card.is-playing').length === 3 && document.querySelectorAll('.movie-card.is-playing:not(.is-landscape) .card-live-pill').length === document.querySelectorAll('.movie-card.is-playing:not(.is-landscape)').length && !document.querySelector('.movie-card.is-landscape .card-live-pill')");
    assert.equal(await run("document.querySelector('[data-home-row=continue] .card-live-label').textContent"), "Playing");
    assert.equal(await run("document.querySelector('[data-home-row=continue] .card-art-live .card-art-meta').textContent"), "· 10m left");
    assert.equal(await run("getComputedStyle(document.querySelector('[data-home-row=continue] .card-art-overlay > .card-art-row')).display"), "none", "the saved row hides while playing");
    assert.equal(await run("document.querySelector('[data-home-row=all] .is-playing .card-live-progress > span').style.width"), "40%");
    testPlayback = [{ ...testPlayback[0], status: "paused", positionSec: 700 }];
    await until("document.querySelector('[data-home-row=continue] .card-art-live .card-art-meta')?.textContent === '· 5m left'");
    assert.equal(await run("document.querySelector('[data-home-row=continue] .card-live-label').textContent"), "Paused");
    testPlayback = [];
    await until("!document.querySelector('.card-live-pill, .card-art-live, .card-live-progress, .movie-card.is-playing')");
    assert.equal(await run("getComputedStyle(document.querySelector('[data-home-row=continue] .card-art-overlay > .card-art-row')).display"), "flex");
    await context("[data-home-row=favorites] .movie-card");
    assert.equal(await run("document.querySelector('[data-context-action=remove-continue]')"), null, "only Continue Watching offers removal");
    await key("Escape");
    await context("[data-home-row=continue] .movie-card");
    await click('[data-context-action="remove-continue"]');
    await until("!document.querySelector('[data-home-row=continue]')");
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .card-poster-progress').length"), 0);
    await click('[data-sidebar-filter="favorites"]');
    assert.deepEqual(await run("window._renderedMovies.map(movie => movie.path)"), [movies[0].path]);

    for (let index = 0; index < 36; index++) {
      const name = `Scroll Fixture ${String(index).padStart(2, "0")}.2021.mkv`;
      movies.push({ ...movies[0], path: name, name, progress: undefined });
    }
    await win.loadFile(path.join(rendererDir, "index.html"));
    await until(`document.querySelectorAll('[data-home-row=all] .movie-card').length === ${movies.length}`);
    for (const offset of [0, 97]) {
      const position = await run(`(() => {
        const pane = document.querySelector('.main-pane');
        pane.scrollTo(0, pane.scrollHeight - pane.clientHeight - ${offset});
        const poster = [...document.querySelectorAll('.card-poster')]
          .find((element) => element.getBoundingClientRect().top >= 0);
        const top = pane.scrollTop;
        const index = poster.closest('.movie-card').dataset.idx;
        poster.click();
        return { top, index };
      })()`);
      assert.ok(position.top > 0, "the fixture library must scroll");
      assert.equal(await run("document.querySelector('.main-pane').scrollTop"), 0, "the movie page starts at the top");
      if (offset === 0) {
        await click("#moviePageBack");
      } else {
        win.webContents.send("lumex:navigate-back");
      }
      await until("document.getElementById('moviePage').hidden");
      assert.equal(await run("document.querySelector('.main-pane').scrollTop"), position.top, "Back restores the exact library scroll position");
      assert.equal(await run("document.activeElement.dataset.idx"), position.index);
    }

    // Sidebar Lumex logo and text link to Home.
    assert.equal(await run("getComputedStyle(document.getElementById('sidebarHomeBtn')).appRegion"), "no-drag");
    assert.equal(await run("document.querySelector('#sidebarHomeBtn span').textContent"), "Lumex");
    await click('[data-sidebar-filter="favorites"]');
    await run("(() => { const input = document.getElementById('searchInput'); input.value = 'Arrival'; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    assert.equal(await run("document.getElementById('searchInput').value"), "Arrival");
    await click("#sidebarHomeBtn img");
    assert.equal(await run("document.getElementById('searchInput').value"), "");
    assert.equal(await run("document.querySelector('#folderNav [data-folder-id=\"\"]').getAttribute('aria-pressed')"), "true");
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), movies.length);
    // Back during a search clears it and returns to the view (or movie page) the search started from.
    await run("(() => { const input = document.getElementById('searchInput'); input.value = 'Arrival'; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    win.webContents.send("lumex:navigate-back");
    await until("document.getElementById('searchInput').value === ''");
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), movies.length);
    await run("document.querySelector('[data-home-row=all] .card-poster').click()");
    await until("!document.getElementById('moviePage').hidden");
    const searchedFromTitle = await run("document.getElementById('moviePageTitle').textContent");
    await run("(() => { const input = document.getElementById('searchInput'); input.value = 'Arrival'; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    assert.equal(await run("document.getElementById('moviePage').hidden"), true);
    win.webContents.send("lumex:navigate-back");
    await until("!document.getElementById('moviePage').hidden");
    assert.equal(await run("document.getElementById('moviePageTitle').textContent"), searchedFromTitle);
    assert.equal(await run("document.getElementById('searchInput').value"), "");
    await click("#moviePageBack");
    await run("(() => { const pane = document.querySelector('.main-pane'); pane.scrollTo(0, 200); document.querySelector('[data-home-row=all] .card-poster').click(); })()");
    await until("!document.getElementById('moviePage').hidden");
    await click("#sidebarHomeBtn span");
    await until("document.getElementById('moviePage').hidden");
    assert.equal(await run("document.querySelector('.main-pane').scrollTop"), 0);
    assert.equal(await run("document.querySelector('#folderNav [data-folder-id=\"\"]').getAttribute('aria-pressed')"), "true");

    // The header storage stats open the Cloud Storage page, which lists everything in the encrypted remote.
    testSpace = { total: 2 * 1024 ** 4, used: 1.2 * 1024 ** 4, trashed: 5 * 1024 ** 3 };
    assert.equal(await run("document.getElementById('statsBar').tagName"), "BUTTON");
    assert.equal(await run("getComputedStyle(document.getElementById('statsBar')).appRegion"), "no-drag");
    await click("#statsBar");
    await until("!document.getElementById('storagePage').hidden && document.querySelectorAll('#storageList .storage-row[data-path]').length === 5");
    assert.equal(await run("getComputedStyle(document.querySelector('.main-pane > .container')).display"), "none");
    assert.equal(await run("document.getElementById('moviePageBack').disabled"), false);
    assert.equal(await run("document.querySelector('#storageList .storage-row[data-path]').dataset.path"), tempUpload, "Largest first");
    assert.match(await run("document.getElementById('storageUsage').textContent"), /used[\s\S]*Lumex[\s\S]*free[\s\S]*in Trash/);
    assert.match(await run("document.querySelector('[data-path=\"Extras\"]').textContent"), /2 files/);
    assert.match(await run("document.querySelector('[data-path=\"Dune.2021.mkv\"]').textContent"), /Dune/);
    // Working files get their own filter; Escape steps back out of it.
    await click('[data-storage-kind="temp"]');
    assert.equal(await run("document.querySelectorAll('#storageList .storage-row[data-path]').length"), 1);
    assert.match(await run("document.querySelector('#storageList .storage-row[data-path]').textContent"), /Working file/);
    await key("Escape");
    assert.equal(await run("document.querySelectorAll('#storageList .storage-row[data-path]').length"), 5);
    // Folders open in place, with a breadcrumb and Back climbing out again. Opening one drops the selection.
    await click('[data-path="Arrival.2016.mkv"] [data-storage-select]');
    assert.equal(await run("document.getElementById('storageSelection').hidden"), false);
    await click('[data-path="Extras"] [data-storage-open]');
    assert.equal(await run("document.getElementById('storageSelection').hidden"), true, "A selection never follows the user into another folder");
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#storageList .storage-row[data-path]'), row => row.dataset.path)"), ["Extras/Behind.the.Scenes.mkv", "Extras/notes.txt"]);
    assert.match(await run("document.querySelector('[data-path=\"Extras/Behind.the.Scenes.mkv\"]').textContent"), /Not in library/);
    win.webContents.send("lumex:navigate-back");
    await until("document.querySelectorAll('#storageList .storage-row[data-path]').length === 5");
    assert.equal(await run("document.getElementById('storagePage').hidden"), false, "Back climbs a folder before leaving the page");
    // Select a library movie and a folder, then delete them permanently.
    await click('[data-path="Dune.2021.mkv"] .storage-cell-date');
    await click('[data-path="Extras"] [data-storage-select]');
    assert.match(await run("document.getElementById('storageSelectionText').textContent"), /^2 selected/);
    await click("#storageDeleteSelectedBtn");
    assert.equal(await run("document.getElementById('storageDeleteDialog').open"), true);
    assert.equal(await run("document.getElementById('storageDeleteHeading').textContent"), "Delete 2 items?");
    assert.match(await run("document.getElementById('storageDeleteHint').textContent"), /3 files[\s\S]*1 movie leaves your Lumex library/);
    assert.equal(await run("document.getElementById('storageDeleteConfirmBtn').textContent"), "Move to Trash");
    await click("#storageDeletePermanentCheck");
    assert.equal(await run("document.getElementById('storageDeleteConfirmBtn').textContent"), "Delete permanently");
    await submit("storageDeleteForm");
    await until("!document.getElementById('storageDeleteDialog').open");
    assert.deepEqual(storageDeleteRequests.map(([paths, permanent]) => [[...paths].sort(), permanent]), [[["Dune.2021.mkv", "Extras"], true]]);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#storageList .storage-row[data-path]'), row => row.dataset.path).sort()"), ["Arrival.2016.mkv", "Interstellar.2014.mkv", tempUpload].sort());
    assert.equal(await run("document.getElementById('storageSelection').hidden"), true);
    // Back presses from two sources within 150ms count as one (Windows sends mouse Back twice).
    await run("new Promise(resolve => setTimeout(resolve, 200))");
    await click("#moviePageBack");
    await until("document.getElementById('storagePage').hidden");
    assert.equal(await run("document.activeElement.id"), "statsBar");
    assert.equal(await run("document.querySelectorAll('[data-home-row=all] .movie-card').length"), movies.length - 1, "Deleted movies leave the library");

    assert.deepEqual(errors, []);
    console.log("Movie page, poster context menu, and folder UI passed.");
  } finally { win.destroy(); }
}).then(() => app.exit(0)).catch((error) => { console.error(error); app.exit(1); });
