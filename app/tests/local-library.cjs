const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { test } = require("node:test");
const vm = require("node:vm");
const { appSource, loadAppModules } = require("./helpers/renderer-app.cjs");
// Movie lookups would otherwise reach TMDB and IMDb.
globalThis.fetch = async () => { throw new Error("offline"); };
const distRoot = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

test("local library lifecycle never uses Drive or upload jobs", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-local-test-"));
  const dataDir = path.join(root, "data");
  const movieDir = path.join(root, "movies");
  fs.mkdirSync(dataDir);
  // Avoid migrating any real machine cache into the isolated fixture library.
  fs.writeFileSync(path.join(dataDir, "media-cache.json"), "{}");
  fs.mkdirSync(path.join(movieDir, "nested"), { recursive: true });
  const moviePath = path.join(movieDir, "Movie.2026.mp4");
  const movieBytes = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
  fs.writeFileSync(moviePath, movieBytes);
  fs.writeFileSync(path.join(movieDir, "nested", "Second.mkv"), "second fixture");
  fs.writeFileSync(path.join(movieDir, "notes.txt"), "not a movie");

  const config = require(path.join(distRoot, "main/config"));
  config.getDataDir = () => dataDir;
  for (const [getter, filename] of [
    ["getLibraryCachePath", "library-cache.json"],
    ["getLocalLibraryPath", "local-library.json"],
    ["getMetaCachePath", "media-cache.json"],
    ["getPosterCachePath", "poster-cache.json"],
    ["getOverridesPath", "media-overrides.json"],
  ]) config[getter] = () => path.join(dataDir, filename);
  // No installed rclone is needed for any local operation.
  config.getResolvedBins = () => ({ rclone: null, ffprobe: null });

  const handlers = new Map();
  const played = [];
  const playbackOpening = [];
  let allowPlayback = true;
  const hdrChecks = [];
  const trashed = [];
  const forbidden = () => { throw new Error("Unexpected Drive/transfer operation"); };
  const electron = {
    app: { getVersion: () => "test" },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    shell: { trashItem: async (filename) => trashed.push(filename) },
  };
  const mocks = {
    "./rclone": new Proxy({
      setActiveProbesChecker() {}, getStreamPort: () => 0, isStreamServerRunning: () => false,
      isPlaybackBackedOff: () => false,
      updatePrefetchPriorities(continuing, favorites) {
        assert.equal(continuing.size, 0);
        assert.equal(favorites.size, 0);
      },
    }, { get: (target, key) => target[key] || forbidden }),
    "./jobs": new Proxy({}, { get: () => forbidden }),
    "./updater": {},
    "./player": {
      hasActivePlayers: () => false,
      prestartWindowsPlayer() {}, discardPrestartedPlayer() {},
      launchPlayer: (filename) => { played.push(filename); return { ok: true }; },
      renameActivePlayback() {}, getActivePlayback: () => [], controlPlayback: async () => ({ ok: false }),
    },
    "./native-mac-player": { usesNativeMacPlayer: () => false, nativeMacPlayerPath: () => null },
    // Stand in for the built-in player so playback is testable on any CI OS.
    "./windows-player": { nativeWindowsPlayer: () => ({ executable: "test-player", library: "test-library" }), usesWindowsPlayerSandbox: () => false },
    "./hdr": { prepareHdrPlayback: (name, meta) => { hdrChecks.push({ name, meta }); return allowPlayback; } },
  };
  const mainDir = path.join(distRoot, "main");
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return electron;
    if (parent?.filename.startsWith(mainDir)) {
      if (request in mocks) return mocks[request];
      if (request.startsWith(".")) {
        const resolved = path.resolve(path.dirname(parent.filename), request);
        const relFromMain = "./" + path.relative(mainDir, resolved).replace(/\\/g, "/");
        if (relFromMain in mocks) return mocks[relFromMain];
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const store = require(path.join(distRoot, "main/store"));
    // Prevent poster network requests, while using the real media payload builder.
    store.getPosterEntry = () => ({ posterUrl: null, ts: Date.now() / 1000 });
    store.loadAllCaches();
    require(path.join(distRoot, "main/ipc")).registerIpcHandlers(() => null);
    const event = { sender: { send: (...args) => playbackOpening.push(args) } };
    const invoke = (name, ...args) => handlers.get(`lumex:${name}`)(event, ...args);
    let movie;

    await t.test("imports folders, deduplicates, and persists file references", async () => {
      const added = await invoke("addLocalMovies", { paths: [movieDir, moviePath] });
      assert.equal(added.ok, true);
      assert.equal(added.added, 2);
      assert.equal(added.files.length, 2);
      movie = added.files.find((file) => file.localPath === moviePath);
      assert.equal(movie.source, "local");
      assert.equal(movie.size, fs.statSync(moviePath).size);
      assert.deepEqual(fs.readFileSync(moviePath), movieBytes);
      const again = await invoke("addLocalMovies", { paths: [moviePath] });
      assert.equal(again.added, 0);
      assert.equal(again.updated, 1);
      store.loadAllCaches();
      const library = await invoke("getLibrary", false);
      assert.equal(library.files.length, 2);
      assert.ok(library.files.every((file) => file.source === "local"));
      assert.equal(library.hasRclone, false);
    });

    await t.test("adds a folder with one save, in order, without duplicates", () => {
      const batchDir = path.join(root, "batch");
      fs.mkdirSync(batchDir);
      const files = ["b.mkv", "a.mkv", "c.mp4"].map((name) => path.join(batchDir, name));
      for (const file of files) fs.writeFileSync(file, file);
      const listPath = config.getLocalLibraryPath();
      const saved = () => JSON.parse(fs.readFileSync(listPath, "utf8")).files.map((file) => file.localPath);
      const before = saved();
      const rename = t.mock.method(fs, "renameSync");
      const write = t.mock.method(fs, "writeFileSync");
      const listWrites = () => [...rename.mock.calls.filter((c) => c.arguments[1] === listPath),
        ...write.mock.calls.filter((c) => c.arguments[0] === listPath)].length;
      try {
        const results = store.upsertLocalLibraryItems([...files, files[0], path.join(batchDir, "gone.mkv"), batchDir]);
        assert.deepEqual(results.map((r) => [r.item.localPath, r.created]),
          [...files.map((file) => [file, true]), [files[0], false]]);
        assert.equal(listWrites(), 1);
        assert.deepEqual(store.upsertLocalLibraryItems([batchDir]), []);
        assert.equal(listWrites(), 1, "nothing to add means nothing to save");
      } finally {
        rename.mock.restore();
        write.mock.restore();
      }
      assert.deepEqual(saved(), [...before, ...files]);
      const paths = new Set(files);
      for (const file of store.getLocalLibraryItemsWithStatus()) {
        if (paths.has(file.localPath)) store.removeLocalLibraryItem(file.path);
      }
      assert.deepEqual(saved(), before);
    });

    await t.test("plays the original local path and rejects Drive stream creation", async () => {
      allowPlayback = false;
      const cancelled = await invoke("playMovie", movie.path);
      assert.equal(cancelled.cancelled, true);
      assert.deepEqual(played, []);
      assert.deepEqual(playbackOpening, []);
      allowPlayback = true;
      const playback = await invoke("playMovie", movie.path);
      assert.equal(playback.ok, true, playback.error);
      assert.deepEqual(played, [moviePath]);
      assert.deepEqual(playbackOpening, [["lumex:playback-opening", movie.path]]);
      assert.equal(hdrChecks.at(-1).name, movie.name);
      assert.equal(playback.file.source, "local");
      assert.equal((await invoke("ensureStream", movie.path)).ok, false);
    });

    await t.test("blocks a disguised local file before launching the player", async () => {
      fs.writeFileSync(moviePath, "MZ disguised executable");
      const count = played.length;
      try {
        const result = await invoke("playMovie", movie.path);
        assert.equal(result.ok, false);
        assert.match(result.error, /File blocked/);
        assert.equal(played.length, count);
      } finally { fs.writeFileSync(moviePath, movieBytes); }
    });

    await t.test("renames on disk and keeps display overrides through reload", async () => {
      const unsafe = await invoke("renameMovie", { path: movie.path, newName: "Renamed.exe" });
      assert.equal(unsafe.ok, false);
      assert.ok(fs.existsSync(moviePath), "a movie cannot become a program");
      const renamed = await invoke("renameMovie", { path: movie.path, newName: "Renamed.mp4", displayTitle: "Custom title" });
      assert.equal(renamed.ok, true);
      assert.equal(renamed.localPath, path.join(movieDir, "Renamed.mp4"));
      assert.ok(fs.existsSync(renamed.localPath));
      assert.ok(!fs.existsSync(moviePath));
      store.loadAllCaches();
      movie = (await invoke("getLibrary", false)).files.find((file) => file.path === renamed.path);
      assert.equal(movie.override.title, "Custom title");
      assert.equal((await invoke("archiveMovie", movie.path, true)).archived, true);
    });

    await t.test("removing a movie preserves its original file by default", async () => {
      assert.equal((await invoke("deleteMovie", movie.path, false)).ok, true);
      assert.ok(fs.existsSync(movie.localPath));
      assert.deepEqual(trashed, []);
      assert.equal((await invoke("getLibrary", false)).files.length, 1);
    });

    await t.test("missing files can be removed and explicit trash uses the local shell", async () => {
      let remaining = (await invoke("getLibrary", false)).files[0];
      fs.unlinkSync(remaining.localPath);
      remaining = (await invoke("getLibrary", false)).files[0];
      assert.equal(remaining.missingOnDisk, true);
      assert.equal((await invoke("playMovie", remaining.path)).missing, true);
      assert.equal((await invoke("removeFromCache", remaining.path)).removed, true);
      assert.equal((await invoke("getLibrary", false)).files.length, 0);
      const added = await invoke("addLocalMovies", { paths: [movie.localPath] });
      const deleted = await invoke("deleteMovie", added.files[0].path, true);
      assert.equal(deleted.trashedLocal, true);
      assert.deepEqual(trashed, [movie.localPath]);
    });

    await t.test("metadata bootstrap cannot turn local entries into Drive movies", () => {
      fs.writeFileSync(config.getMetaCachePath(), JSON.stringify({
        "@local/example/Local.mp4|100|2026-01-01": { duration: 10 },
        "Cloud.mp4|200|2026-01-01": { duration: 20 },
      }));
      fs.rmSync(config.getLibraryCachePath(), { force: true });
      store.loadAllCaches();
      assert.deepEqual(store.getLibrarySnapshot().files.map((file) => file.Path), ["Cloud.mp4"]);
    });
  } finally {
    Module._load = originalLoad;
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("renderer routes local actions separately from cloud uploads", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  const nodes = new Map();
  const events = new Map();
  const makeNode = () => {
    const classes = new Set();
    return {
      value: "", open: false, checked: false, style: {}, dataset: {}, textContent: "", innerHTML: "",
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, on = !classes.has(name)) => on ? classes.add(name) : classes.delete(name),
      },
      addEventListener() {}, setAttribute() {}, focus() {}, select() {},
      append() {}, after() {}, appendChild(child) { child.parentElement = this; return child; },
      showModal() { this.open = true; }, close() { this.open = false; },
      contains: () => false, querySelectorAll: () => [],
    };
  };
  for (const match of html.matchAll(/id="([^"]+)"/g)) nodes.set(match[1], makeNode());
  // Elements app.js renders itself (e.g. Home's controls slot) exist once their view is rendered.
  const rendered = new Set([...appSource()
    .matchAll(/id="([A-Za-z][\w-]*)"/g)].map((match) => match[1]));
  const generic = { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, style: {} };
  const copied = [];
  const added = [];
  const uploaded = [];
  const local = { source: "local", path: "@local/id/Local.mp4", localPath: "C:\\Movies\\Local.mp4", name: "Local.mp4", size: 123, isVideo: true };
  const cloud = { path: "Cloud.mp4", name: "Cloud.mp4", size: 456, isVideo: true };
  const bridge = {
    getLibrary: async () => ({ files: [local, cloud], hasMpv: true }),
    getSpace: async () => ({}),
    addLocalMovies: async ({ paths }) => { added.push(paths); return { ok: true, added: 1 }; },
    uploadFiles: async ({ paths }) => { uploaded.push(paths); return { ok: true, jobIds: ["upload"] }; },
    getJobs: async () => ({}),
    getPathForFile: (file) => file.path,
    copyText: async (text) => copied.push(text),
    ensureStream: async () => { throw new Error("Local actions must not start Drive streaming"); },
  };
  const context = vm.createContext({
    navigator: { userAgent: "Windows" },
    document: {
      body: generic, addEventListener() {}, createElement: () => ({}),
      getElementById: (id) => {
        if (!nodes.has(id) && rendered.has(id)) nodes.set(id, makeNode());
        assert.ok(nodes.has(id), `Missing HTML element: ${id}`);
        return nodes.get(id);
      },
      querySelector: () => generic, querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, queueMicrotask, URL,
    window: {
      lumex: bridge, addEventListener: (name, handler) => events.set(name, handler),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
  });
  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
  // Evaluate actual event wiring, replacing only the automatic startup calls.
  // shows.js, cloud-import.js, and tv-settings.js load before app.js in index.html.
  for (const script of ["shows.js", "cloud-import.js", "tv-settings.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer", script), "utf8"), context);
  }
  loadAppModules(context);
  vm.runInContext(source.slice(0, source.indexOf("/* Boot */")) + `
    window.testApi = { loadLibrary, copyUrl, setAddMode, setAddMovieDialog, openDeleteModal };
  })();`, context);
  const api = context.window.testApi;
  await api.loadLibrary(false);
  const cards = nodes.get("movieList").innerHTML;
  assert.doesNotMatch(cards, /class="card-status"|class="storage-icon"/, "cards leave storage details to the movie page");
  await api.copyUrl(local);
  assert.deepEqual(copied, [local.localPath]);
  api.openDeleteModal(local);
  assert.match(nodes.get("deleteModalHint").textContent, /original file stays/);
  const drop = () => events.get("drop")({
    preventDefault() {}, dataTransfer: { types: ["Files"], files: [{ path: local.localPath }] },
  });
  await drop();
  assert.equal(added.length, 1);
  assert.equal(uploaded.length, 0);
  api.setAddMode("upload");
  api.setAddMovieDialog(true);
  await drop();
  assert.equal(uploaded.length, 1);
  api.setAddMode("local");
  assert.equal(nodes.get("addPaneLocal").hidden, false);
  assert.equal(nodes.get("addPaneUpload").hidden, true);
});
