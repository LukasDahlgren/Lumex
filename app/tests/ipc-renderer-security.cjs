const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { appSource, loadAppModules } = require("./helpers/renderer-app.cjs");
const Module = require("node:module");
const vm = require("node:vm");
const { test } = require("node:test");
const { idleIpcModules } = require("./helpers/idle-ipc-modules.cjs");
const ts = require("typescript");

const appRoot = path.resolve(__dirname, "..");

function loadIpcModule(mocks) {
  const mainDir = path.join(appRoot, "src/main");
  const ipcSubdir = path.join(mainDir, "ipc") + path.sep;
  const loaded = new Map();

  const loadTs = (filename) => {
    if (loaded.has(filename)) return loaded.get(filename);
    const source = fs.readFileSync(filename, "utf8");
    const transpiled = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;

    const instance = new Module(filename, module);
    instance.filename = filename;
    loaded.set(filename, instance.exports);
    instance.require = (request) => {
      if (request in mocks) return mocks[request];
      if (request.startsWith(".")) {
        const resolved = path.resolve(path.dirname(filename), request);
        const relFromMain = path.relative(mainDir, resolved).replace(/\\/g, "/");
        const mockKey = relFromMain.startsWith(".") ? relFromMain : `./${relFromMain}`;
        if (mockKey in mocks) return mocks[mockKey];
        const tsFile = resolved.endsWith(".ts") ? resolved : `${resolved}.ts`;
        if (tsFile.startsWith(ipcSubdir) && fs.existsSync(tsFile)) return loadTs(tsFile);
        return {};
      }
      return require(request);
    };
    instance._compile(transpiled, filename);
    loaded.set(filename, instance.exports);
    return instance.exports;
  };

  return loadTs(path.join(mainDir, "ipc.ts"));
}

/** A dependency-free main module, used for real instead of a stub (validation must not be mocked away). */
function loadPlainTsModule(relative) {
  const filename = path.join(appRoot, relative);
  const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance._compile(output, filename);
  return instance.exports;
}

function createIpcFixture({ getMainWindow } = {}) {
  const handlers = new Map();
  const calls = [];
  const mainFrame = { id: "main-frame" };
  const mainWebContents = { mainFrame, send: (...args) => calls.push(["send", ...args]) };
  const win = {
    isDestroyed: () => false,
    isFullScreen: () => false,
    getNativeWindowHandle: () => Buffer.alloc(8),
    close: () => calls.push(["close"]),
    minimize: () => calls.push(["minimize"]),
    setFullScreen: (flag) => calls.push(["fullscreen", flag]),
    webContents: mainWebContents,
  };
  const item = { Path: "Sci-Fi/Film.mkv", Name: "Film.mkv", Size: 1024, ModTime: "2026-01-01T00:00:00Z", MimeType: "video/x-matroska" };
  // Cloud Storage page state the mocks read; tests change it to simulate Drive, jobs and playback.
  const storage = { stats: {}, folderFiles: {}, jobs: {}, playing: [], deepQueue: [], swapPaths: [], swapUnreadable: false };
  const filePayload = { path: item.Path, name: item.Name, size: item.Size, modTime: item.ModTime, isVideo: true, cacheKey: "k", meta: { hdr: "SDR" }, override: null, archived: false, probing: false, posterKey: "pk", poster: null, posterPending: false };

  const idle = idleIpcModules();
  const mocks = {
    electron: {
      app: { getVersion: () => "1.0.0", getPath: () => appRoot, isPackaged: false },
      clipboard: { writeText: (text) => calls.push(["clipboard", text]) },
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showSaveDialog: async (_win, options) => {
          calls.push(["save", options.defaultPath]);
          return storage.saveResult || { canceled: false, filePath: options.defaultPath };
        },
      },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      shell: {
        openPath: async () => { calls.push(["openPath"]); return ""; },
        trashItem: async (p) => calls.push(["trashItem", p]),
      },
    },
    "./config": {
      DRIVE_REMOTE: "gdrive:",
      REMOTE: "movies-crypt:",
      TMDB_API_KEY: "",
      VIDEO_EXTS: new Set([".mkv", ".mp4"]),
      encodeRemotePath: (p) => p,
      getDataDir: () => "/tmp/lumex-test",
      getResolvedBins: () => ({ rclone: "rclone", ffprobe: null }),
    },
    "./dlna": {
      getDlnaState: () => { calls.push(["getDlnaState"]); return { status: "stopped", name: "Lumex" }; },
      getDlnaSettings: () => { calls.push(["getDlnaSettings"]); return { name: "Lumex", requireApproval: true, cleanedOnly: false, idleTimeoutMinutes: 30, allowedIps: [], blockedIps: [] }; },
      updateDlnaSettings: (patch) => { calls.push(["updateDlnaSettings", patch]); return { name: "Lumex", requireApproval: true, cleanedOnly: false, idleTimeoutMinutes: 30, allowedIps: [], blockedIps: [], ...patch }; },
      respondDlnaDevice: (ip, decision, label) => { calls.push(["respondDlnaDevice", ip, decision, label]); return { status: "stopped", name: "Lumex" }; },
      startDlnaServer: () => calls.push(["startDlnaServer"]),
      stopDlnaServer: () => calls.push(["stopDlnaServer"]),
    },
    "./web-share": {
      getWebShareState: () => { calls.push(["getWebShareState"]); return { running: false, urls: [], devices: [] }; },
      newWebSharePairingCode: () => { calls.push(["newWebSharePairingCode"]); return { running: false, urls: [], devices: [] }; },
      revokeWebShareDevice: (id) => { calls.push(["revokeWebShareDevice", id]); return { running: false, urls: [], devices: [] }; },
      setWebShareStateListener: () => {},
      stopWebShare: async () => { calls.push(["stopWebShare"]); return { running: false, urls: [], devices: [] }; },
    },
    "../shared/web-share-protocol": loadPlainTsModule("src/shared/web-share-protocol.ts"),
    "./web-share-host": {
      initWebShareTrust: () => {},
      startWebShareHost: async () => { calls.push(["startWebShareHost"]); return { running: true, urls: [], devices: [] }; },
    },
    "./drive-activity": {
      getDriveActivity: () => { calls.push(["getDriveActivity"]); return { readPerSecond: 0, uploadPerSecond: 0, read24h: 0, upload24h: 0 }; },
    },
    "./discover": {
      getDiscoverSuggestions: async (opts) => { calls.push(["getDiscoverSuggestions", opts]); return { enabled: false, hasTmdbKey: false, suggestions: [], seedsUsed: 0, fromCache: true, offline: false, rateLimited: false, updatedAt: null }; },
      getWatchlistWithStatus: () => ({ ok: true, items: [], hasTmdbKey: false }),
      addToWatchlistResolved: async (req) => { calls.push(["addToWatchlistResolved", req]); return { ok: true, items: [], hasTmdbKey: false }; },
    },
    "./watchlist-store": {
      getDiscoverSettings: () => ({ enabled: false }),
      updateDiscoverSettings: (patch) => { calls.push(["updateDiscoverSettings", patch]); return { enabled: Boolean(patch.enabled) }; },
      getDiscoverFeedback: () => ({ dismissed: {}, seen: {} }),
      setDiscoverFeedback: (req) => { calls.push(["setDiscoverFeedback", req]); return { dismissed: {}, seen: {} }; },
      clearDiscoverFeedback: (id) => { calls.push(["clearDiscoverFeedback", id]); return { dismissed: {}, seen: {} }; },
      getWatchlistCount: () => 0,
      removeFromWatchlist: (id) => { calls.push(["removeFromWatchlist", id]); return true; },
      reorderWatchlist: (ids) => { calls.push(["reorderWatchlist", ids]); return []; },
    },
    "./remote-host": idle["./remote-host"],
    "./windows-hdr": idle["./windows-hdr"],
    "./mac-hdr": idle["./mac-hdr"],
    "./playback-prefetch": {
      ...idle["./playback-prefetch"],
      requestMoviePrefetch: (p, priority) => calls.push(["requestMoviePrefetch", p, priority]),
      cancelSpeculativeMoviePrefetch: (p) => calls.push(["cancelSpeculativeMoviePrefetch", p]),
      cancelAllSpeculativePrefetches: (includePlay) => calls.push(["cancelAllSpeculativePrefetches", includePlay]),
      scheduleContinueWatchingPrefetch: () => calls.push(["scheduleContinueWatchingPrefetch"]),
    },
    "./updater": {
      checkForUpdates: async () => { calls.push(["checkForUpdates"]); return { status: "idle", currentVersion: "1.0.0" }; },
      downloadUpdate: async () => { calls.push(["downloadUpdate"]); return { ok: true }; },
      getUpdateState: () => { calls.push(["getUpdateState"]); return { status: "idle", currentVersion: "1.0.0" }; },
      installUpdate: async () => { calls.push(["installUpdate"]); return { ok: true }; },
      openReleasePage: async () => { calls.push(["openReleasePage"]); return { ok: true }; },
    },
    "./download-quality": loadPlainTsModule("src/main/download-quality.ts"),
    "./movie-copies": {
      MOVIE_COPY_LABELS: { "1080p": "1080p", "4k": "4K" },
      isMovieCopyKind: (kind) => kind === "1080p" || kind === "4k",
      parseMovieCopyKinds: (kinds) => (Array.isArray(kinds) ? ["1080p", "4k"].filter((kind) => kinds.includes(kind)) : []),
      getMovieCopies: (p) => (p === item.Path ? [{ kind: "1080p", size: 77, path: ".lumex-copy-1080p-Film.mp4", modTime: "x" }] : []),
    },
    "./jobs": {
      enqueueMovieCopy: (p, kind) => { calls.push(["enqueueMovieCopy", p, kind]); return { ok: true }; },
      enqueueDownloadJob: (...args) => { calls.push(["download", ...args]); return "download-1"; },
      cancelJob: async (id) => { calls.push(["cancelJob", id]); return { ok: true }; },
      dismissJob: (id) => { calls.push(["dismissJob", id]); return { ok: true }; },
      enqueueCopyUrlJob: (req) => { calls.push(["enqueueCopyUrlJob", req]); return "job-1"; },
      enqueueCleanMovieJob: (relPath, deepClean) => { calls.push(["enqueueCleanMovieJob", relPath, deepClean]); return "clean-1"; },
      enqueueDeepClean: (relPath) => { calls.push(["enqueueDeepClean", relPath]); return { ok: true, queueId: "dc-1" }; },
      cancelDeepClean: async (id) => { calls.push(["cancelDeepClean", id]); return { ok: true }; },
      retryDeepClean: (id) => { calls.push(["retryDeepClean", id]); return { ok: true }; },
      moveDeepClean: (id, direction) => { calls.push(["moveDeepClean", id, direction]); return { ok: true }; },
      setDeepCleanIdleOnly: (value) => calls.push(["setDeepCleanIdleOnly", value]),
      setMovieCopyTempDisk: (value) => calls.push(["setMovieCopyTempDisk", value]),
      getDeepCleanQueueState: async () => ({ idleOnly: false, items: storage.deepQueue }),
      dropDeepCleanMovie: (relPath) => calls.push(["dropDeepCleanMovie", relPath]),
      followDeepCleanRename: (from, to) => calls.push(["followDeepCleanRename", from, to]),
      enqueueUploadFilesJobs: (req) => { calls.push(["enqueueUploadFilesJobs", req]); return ["job-2"]; },
      getMergedJobs: async () => { calls.push(["getMergedJobs"]); return storage.jobs; },
      getPendingCleanSwapPaths: () => ({ paths: new Set(storage.swapPaths), unreadable: storage.swapUnreadable }),
      setJobPaused: async (id, paused) => { calls.push(["setJobPaused", id, paused]); return { ok: true }; },
      triggerJobQueue: () => calls.push(["triggerJobQueue"]),
    },
    "./media": {
      buildLibraryFilePayload: () => ({ file: { ...filePayload }, posterPending: false }),
      getMovieAudioLanguage: async () => null,
      getPlaybackAudioLanguage: async () => null,
      getShowDescription: async () => null,
      getPendingPosterCount: () => 0,
      getPendingProbeCount: () => 0,
      resolveDisplay: () => ({ title: "Film", year: "2026" }),
      resolveMoviePoster: () => ({ posterKey: "pk", poster: null, posterPending: false }),
      scheduleLocalProbe: () => {},
      scheduleProbe: () => {},
      searchPosters: async () => [],
    },
    "./media-safety": {
      assertMediaSource: async (url, name) => calls.push(["assertMediaSource", url, name]),
      assertVideoFilename: (name) => calls.push(["assertVideoFilename", name]),
    },
    "./playback-trace": { tracePlayback: () => {}, markPlaybackRequested: () => {} },
    "./hdr-prompt": { showHdrPrompt: async () => 0 },
    "./resume-position": { getResumePoint: () => 0, getResumeStart: () => 0 },
    "./sidecar-subtitles": { findSidecarSubtitles: () => [] },
    "./hdr": idle["./hdr"],
    "./native-mac-player": { usesNativeMacPlayer: () => false },
    "./skip-markers": loadPlainTsModule("src/main/skip-markers.ts"),
    "./player": {
      prestartWindowsPlayer: () => {},
      refreshPlaybackMarkers: (p) => calls.push(["refreshPlaybackMarkers", p]),
      discardPrestartedPlayer: () => {},
      launchPlayer: async (url, relPath, title) => {
        calls.push(["launchPlayer", url, relPath, title]);
        return { ok: true };
      },
      getActivePlayback: () => { calls.push(["getActivePlayback"]); return storage.playing.map((p) => ({ id: p, path: p })); },
      controlPlayback: async () => { calls.push(["controlPlayback"]); return { ok: true }; },
      renameActivePlayback: () => {},
      setHighQualityVideo: (high) => { calls.push(["setHighQualityVideo", high]); },
    },
    "./video-picture": { readHighQualityVideo: () => true },
    "./cloud-sync": {
      deletePlayback: () => {},
      getHistory: () => [],
      getPreferences: () => { calls.push(["getPreferences"]); return { layout: "grid" }; },
      getProgress: () => null,
      getSyncStatus: () => ({ enabled: false, connected: false, pending: 0, lastSyncAt: null, error: null }),
      renamePlayback: () => {},
      setMovieWatched: (p, w) => { calls.push(["setMovieWatched", p, w]); return { positionSec: 0, watched: w, playCount: 0 }; },
      setPreferences: (patch) => { calls.push(["setPreferences", patch]); return patch; },
      syncNow: async () => calls.push(["syncNow"]),
    },
    "./folders": {
      createFolder: (name) => { calls.push(["createFolder", name]); return "folder-1"; },
      deleteFolder: (id) => calls.push(["deleteFolder", id]),
      restoreFolder: (name, paths) => { calls.push(["restoreFolder", name, paths]); return "folder-2"; },
      getFolders: () => ({}),
      renameFolder: (id, name) => calls.push(["renameFolder", id, name]),
      setFolderMembership: (id, p, inc) => calls.push(["setFolderMembership", id, p, inc]),
    },
    "./rclone": {
      createPlayerStreams: () => ({
        register: p => `http://127.0.0.1:41234/stream/opaque-secret-token/${p}`,
        release: () => calls.push(["releasePlayerStreams"]),
      }),
      allowPlaybackPrefetch: (p) => calls.push(["allowPlaybackPrefetch", p]),
      deleteRemoteMovie: async (p, permanent) => { calls.push(["deleteRemoteMovie", p, permanent]); return { ok: true }; },
      deleteRemoteFolder: async (dir, files, permanent) => {
        calls.push(["deleteRemoteFolder", dir, files.map((f) => f.path), permanent]);
        return { ok: true, removed: files.map((f) => f.path), error: null };
      },
      forgetRemoteFile: (p) => calls.push(["forgetRemoteFile", p]),
      listRemoteStorage: async () => { calls.push(["listRemoteStorage"]); return []; },
      listRemoteFolderFiles: async (dir) => { calls.push(["listRemoteFolderFiles", dir]); return storage.folderFiles[dir] || []; },
      statRemoteEntry: async (p) => storage.stats[p] || { status: "missing", isDir: false, error: null },
      ensureStreamServer: async (p) => {
        calls.push(["ensureStreamServer", p]);
        return {
          ok: true,
          streamBase: "http://127.0.0.1:41234",
          ...(p ? { url: `http://127.0.0.1:41234/stream/independent-token/${p}` } : {}),
        };
      },
      fetchDriveSpace: async () => ({ free: 1000 }),
      getStreamPort: () => 41234,
      isStreamServerRunning: () => true,
      renameRemoteMovie: async (oldPath, newName) => {
        calls.push(["renameRemoteMovie", oldPath, newName]);
        return { ok: true, targetPath: newName, targetName: newName };
      },
      syncLibraryFromDrive: async () => { calls.push(["syncLibraryFromDrive"]); return { files: [item], syncedAt: "now", space: null }; },
    },
    "./windows-player": { nativeWindowsPlayer: () => ({ executable: "player", library: "libmpv" }), usesWindowsPlayerSandbox: () => false },
    "./drive-request-trace": { traceDrivePlayConfirmed: () => {} },
    "./store": {
      getCachedSpace: () => ({ free: 1000 }),
      getLibrarySnapshot: () => ({ files: [item], syncedAt: "now", space: null }),
      getLocalLibraryEntry: () => null,
      getLocalLibraryItemsWithStatus: () => [],
      getMetaCache: () => ({}),
      getPosterCache: () => ({}),
      isLumexTempPath: (p) => /(?:^|\/)(?:\.lumex-ingest-[0-9a-f-]{36}\.partial|\.lumex-clean-[0-9a-f-]{36}\.(?:stage\.mkv|backup))$/i.test(p),
      isVideoItem: (p) => /\.(?:mkv|mp4)$/i.test(p),
      migrateMetaCachePath: () => {},
      removeLibraryItem: (p) => { calls.push(["removeLibraryItem", p]); return true; },
      removeLocalLibraryItem: () => false,
      removeMetaCachePath: () => {},
      removeOverridePath: () => {},
      renameLocalLibraryItem: () => null,
      renameOverridePath: () => {},
      setMovieArchived: (p, archived) => { calls.push(["setMovieArchived", p, archived]); return { archived }; },
      setMovieFavorite: (p, favorite) => { calls.push(["setMovieFavorite", p, favorite]); return { favorite }; },
      setMovieMarkers: (p, markers) => { calls.push(["setMovieMarkers", p, markers]); return { markers }; },
      getOverride: () => ({ markers: { introEnd: 90, junk: true } }),
      updateOverride: (_p, fn) => fn({}),
      upsertLocalLibraryItem: () => null,
      upsertLocalLibraryItems: () => [],
    },
  };

  const ipc = loadIpcModule(mocks);
  ipc.registerIpcHandlers(getMainWindow || (() => win));
  return { handlers, calls, win, mainWebContents, mainFrame, item, storage };
}

test("IPC handlers reject foreign event.sender and non-main senderFrame across all channels", async () => {
  const { handlers, calls, mainWebContents, mainFrame } = createIpcFixture();
  assert.ok(handlers.size >= 40, `Expected all IPC handlers registered, got ${handlers.size}`);

  const foreignEvent = { sender: { id: "foreign-webContents", send: () => {} }, senderFrame: mainFrame };
  const subframeEvent = { sender: mainWebContents, senderFrame: { id: "subframe" } };

  for (const [channel, handler] of handlers.entries()) {
    await assert.rejects(
      () => handler(foreignEvent),
      /Untrusted IPC sender/,
      `${channel} must reject foreign event.sender`,
    );
    await assert.rejects(
      () => handler(subframeEvent),
      /Untrusted IPC sender/,
      `${channel} must reject non-main event.senderFrame`,
    );
    await assert.rejects(
      () => handler(null),
      /Untrusted IPC sender/,
      `${channel} must reject missing event`,
    );
  }
  assert.deepEqual(calls, [], "No underlying IPC handler logic should execute for untrusted senders");

  // Legitimate sender + mainFrame is allowed
  const trustedEvent = { sender: mainWebContents, senderFrame: mainFrame };
  const library = await handlers.get("lumex:getLibrary")(trustedEvent);
  assert.equal(library.files.length, 1);

  // Legitimate sender without senderFrame property is also allowed
  const senderOnlyEvent = { sender: mainWebContents };
  assert.equal((await handlers.get("lumex:getLibrary")(senderOnlyEvent)).files.length, 1);
});

test("IPC handlers preserve test compatibility when mainWindow is null or lacks webContents", async () => {
  const nullWin = createIpcFixture({ getMainWindow: () => null });
  assert.equal((await nullWin.handlers.get("lumex:getLibrary")(null)).files.length, 1);

  const mockWin = createIpcFixture({ getMainWindow: () => ({ isDestroyed: () => false }) });
  assert.equal((await mockWin.handlers.get("lumex:getLibrary")({ sender: { send: () => {} } })).files.length, 1);
});

test("lumex:playMovie omits the opaque stream token URL from the IPC response while passing it to launchPlayer", async () => {
  const { handlers, calls, mainWebContents, mainFrame, item } = createIpcFixture();
  const trustedEvent = { sender: mainWebContents, senderFrame: mainFrame };

  const res = await handlers.get("lumex:playMovie")(trustedEvent, item.Path);
  assert.equal(res.ok, true);
  assert.equal(res.streamBase, "http://127.0.0.1:41234");
  assert.equal(res.url, undefined, "playMovie must not expose the live stream token URL to the renderer");
  assert.ok(!JSON.stringify(res).includes("opaque-secret-token"));

  const launched = calls.find(([name]) => name === "launchPlayer");
  assert.ok(launched, "launchPlayer should be invoked");
  assert.equal(launched[1], `http://127.0.0.1:41234/stream/opaque-secret-token/${item.Path}`);
  assert.ok(!calls.some(([name, p]) => name === "ensureStreamServer" && p), "Play must not issue an independent URL");
  assert.ok(!calls.some(([name]) => name === "releasePlayerStreams"), "the active movie keeps its URL");
});

test("Movie downloads validate quality before opening Save and use only the chosen local path", async () => {
  const { handlers, calls, mainWebContents, mainFrame, item, storage } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };
  const download = (quality, name = item.Path) => handlers.get("lumex:downloadMovie")(trusted, name, quality);
  const valid = { resolution: "1080p", videoKbps: 4300, prioritizeSpeed: true };
  for (const quality of [null, {}, "original", { ...valid, prioritizeSpeed: "true" }, { ...valid, resolution: "4k" },
    ...[0, 400, 501, 200100, NaN, Infinity, "4300"].map(videoKbps => ({ ...valid, videoKbps }))]) {
    assert.equal((await download(quality)).ok, false);
  }
  assert.equal((await download(valid, "Other.mkv")).ok, false);
  assert.equal(calls.some(([name]) => name === "save"), false);
  assert.equal((await download()).ok, true);
  assert.equal((await download({ ...valid, localPath: "elsewhere", args: ["-i"], videoToolboxScale: "enabled" })).ok, true);
  storage.saveResult = { canceled: true };
  assert.equal((await download(valid)).cancelled, true);
  storage.saveResult = { canceled: false, filePath: path.join(appRoot, "wrong.mp4") };
  assert.equal((await download(valid)).ok, false);
  assert.deepEqual(calls.filter(([name]) => name === "download"), [
    ["download", item.Path, path.join(appRoot, item.Name), item.Size, undefined],
    ["download", item.Path, path.join(appRoot, "Film (1080p max, 4.3 Mbps).mkv"), item.Size, valid],
  ]);
  // Smaller copies: the renderer names a kind, and the main process looks the file up.
  calls.length = 0;
  assert.equal((await download({ copy: "4k" })).ok, false, "no such copy");
  assert.equal((await download({ copy: "../../secret" })).ok, false);
  await download({ copy: "1080p" });
  const [call] = calls.filter(([name]) => name === "download");
  assert.deepEqual([call[1], call[3], call[4], call[5]], [".lumex-copy-1080p-Film.mp4", 77, undefined, item.Path]);
  const invoke = (name, ...args) => handlers.get(name)(trusted, ...args);
  assert.equal((await invoke("lumex:makeMovieCopy", item.Path, "8k")).ok, false);
  assert.equal((await invoke("lumex:makeMovieCopy", "Other.mkv", "4k")).ok, false);
  assert.equal((await invoke("lumex:makeMovieCopy", item.Path, "4k")).ok, true);
  assert.equal((await invoke("lumex:deleteMovieCopy", item.Path, "4k")).ok, true, "already gone");
  assert.equal((await invoke("lumex:deleteMovieCopy", item.Path, "1080p")).ok, true);
  assert.deepEqual(calls.filter(([name]) => name === "enqueueMovieCopy" || name === "deleteRemoteMovie").map((entry) => entry.slice(0, 3)),
    [["enqueueMovieCopy", item.Path, "4k"], ["deleteRemoteMovie", ".lumex-copy-1080p-Film.mp4", undefined]]);
});

test("IPC path, destination, filename, and non-string/NUL-byte sanitization blocks traversal and unsafe inputs", async () => {
  const { handlers, calls, mainWebContents, mainFrame, item } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };

  const badPaths = [
    "../secret.mkv",
    "a/../../secret.mkv",
    "a\\..\\secret.mkv",
    "Movie\0.mkv",
    "a//b.mkv",
    "a/",
    ".",
    "..",
    123,
    {},
    ["Sci-Fi/Film.mkv"],
    null,
    undefined,
  ];

  for (const bad of badPaths) {
    assert.equal((await handlers.get("lumex:playMovie")(trusted, bad)).ok, false, `playMovie should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:cleanMovie")(trusted, bad)).ok, false, `cleanMovie should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:deleteMovie")(trusted, bad)).ok, false, `deleteMovie should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:archiveMovie")(trusted, bad, true)).ok, false, `archiveMovie should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:setMovieFavorite")(trusted, bad, true)).ok, false, `setMovieFavorite should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:removeFromCache")(trusted, bad)).ok, false, `removeFromCache should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:renameMovie")(trusted, { path: bad, displayTitle: "X" })).ok, false, `renameMovie should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:setMovieWatched")(trusted, bad, true)).ok, false, `setMovieWatched should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:setFolderMembership")(trusted, "f1", bad, true)).ok, false, `setFolderMembership should reject ${String(bad)}`);
    assert.equal((await handlers.get("lumex:setMovieMarkers")(trusted, bad, { introEnd: 90 })).ok, false, `setMovieMarkers should reject ${String(bad)}`);
    assert.equal(await handlers.get("lumex:getMovieMarkers")(trusted, bad), null, `getMovieMarkers should reject ${String(bad)}`);
  }
  // Markers are sanitized both ways: junk is refused on save and dropped on read.
  assert.equal((await handlers.get("lumex:setMovieMarkers")(trusted, "Sci-Fi/Film.mkv", { introEnd: "90" })).ok, false);
  assert.equal((await handlers.get("lumex:setMovieMarkers")(trusted, "Sci-Fi/Film.mkv", null)).ok, true);
  assert.deepEqual(await handlers.get("lumex:getMovieMarkers")(trusted, "Sci-Fi/Film.mkv"), { introEnd: 90 });

  // ensureStream allows undefined/null/empty, but rejects traversal, NUL, and non-string
  for (const bad of ["../escape.mkv", "a\0b.mkv", 42, {}, ["Film.mkv"]]) {
    assert.equal((await handlers.get("lumex:ensureStream")(trusted, bad)).ok, false, `ensureStream should reject ${String(bad)}`);
  }

  // prewarmStream takes no arguments and never registers a movie; a running server is left as is.
  const callsBeforePrewarm = calls.length;
  await handlers.get("lumex:prewarmStream")(trusted, "../escape.mkv");
  assert.equal(calls.length, callsBeforePrewarm, "prewarmStream must not register a movie or restart the server");

  // prefetchMovie / cancelMoviePrefetch silently ignore traversal, NUL, and non-string paths.
  for (const bad of ["../escape.mkv", "a\0b.mkv", 42, {}, ["Film.mkv"]]) {
    await handlers.get("lumex:prefetchMovie")(trusted, bad, "page");
    await handlers.get("lumex:cancelMoviePrefetch")(trusted, bad);
  }
  assert.equal(calls.length, callsBeforePrewarm, "prefetchMovie must ignore unsafe paths");
  // Valid library path reaches requestMoviePrefetch with clamped priority.
  await handlers.get("lumex:prefetchMovie")(trusted, "Sci-Fi/Film.mkv", "page");
  assert.ok(
    calls.some((c) => c[0] === "requestMoviePrefetch" && c[1] === "Sci-Fi/Film.mkv" && c[2] === "page"),
    "valid library path reaches requestMoviePrefetch",
  );
  await handlers.get("lumex:prefetchMovie")(trusted, "Sci-Fi/Film.mkv", "play");
  assert.ok(
    calls.some((c) => c[0] === "requestMoviePrefetch" && c[1] === "Sci-Fi/Film.mkv" && c[2] === "hover"),
    "unknown reasons clamp to hover",
  );

  // copyUrl dest / filename / url / cookie validation
  for (const badDest of ["../escape", "sub/../../x", "sub\0dir", 123, ["sub"], {}]) {
    assert.equal(
      (await handlers.get("lumex:copyUrl")(trusted, { url: "https://example.com/a.mkv", dest: badDest })).ok,
      false,
      `copyUrl should reject dest ${String(badDest)}`,
    );
  }
  for (const badName of ["../evil.mkv", "a/b.mkv", "a\\b.mkv", "evil\0.mkv", "..", ".", 123, {}]) {
    assert.equal(
      (await handlers.get("lumex:copyUrl")(trusted, { url: "https://example.com/a.mkv", filename: badName })).ok,
      false,
      `copyUrl should reject filename ${String(badName)}`,
    );
  }
  assert.equal((await handlers.get("lumex:copyUrl")(trusted, { url: "javascript:alert(1)" })).ok, false);
  assert.equal((await handlers.get("lumex:copyUrl")(trusted, { url: "https://example.com/a.mkv", cookie: 123 })).ok, false);
  assert.equal((await handlers.get("lumex:copyUrl")(trusted, { url: "https://example.com/a.mkv", folderId: "missing-folder" })).ok, false);
  assert.equal((await handlers.get("lumex:copyUrl")(trusted, { url: "https://example.com/a.mkv", folderId: 123 })).ok, false);

  // uploadFiles & addLocalMovies reject non-string and NUL bytes
  assert.equal((await handlers.get("lumex:uploadFiles")(trusted, { paths: ["valid.mkv", "bad\0.mkv"] })).ok, false);
  assert.equal((await handlers.get("lumex:uploadFiles")(trusted, { paths: [123] })).ok, false);
  assert.equal((await handlers.get("lumex:uploadFiles")(trusted, { paths: ["valid.mkv"], dest: "../escape" })).ok, false);
  assert.equal((await handlers.get("lumex:uploadFiles")(trusted, { paths: ["valid.mkv"], folderId: "missing-folder" })).ok, false);
  assert.equal((await handlers.get("lumex:addLocalMovies")(trusted, { paths: ["bad\0.mkv"] })).ok, false);
  assert.equal((await handlers.get("lumex:addLocalMovies")(trusted, { paths: [{}] })).ok, false);

  // renameMovie rejects unsafe posterUrl schemes and non-string newName
  for (const badPoster of ["javascript:alert(1)", "data:text/html,<script>", "file:///etc/passwd", "https://example.com/\0a.jpg", 123]) {
    assert.equal(
      (await handlers.get("lumex:renameMovie")(trusted, { path: item.Path, posterUrl: badPoster })).ok,
      false,
      `renameMovie should reject posterUrl ${String(badPoster)}`,
    );
  }
  assert.equal((await handlers.get("lumex:renameMovie")(trusted, { path: item.Path, newName: 123 })).ok, false);
  assert.equal((await handlers.get("lumex:renameMovie")(trusted, { path: item.Path, newName: "../evil.mkv" })).ok, false);

  // Valid copyUrl with clean optional subdir succeeds (Clean container is always applied; no remux opt-out)
  const validCopy = await handlers.get("lumex:copyUrl")(trusted, {
    url: "https://example.com/movie.mkv",
    filename: "Movie.mkv",
    dest: "4K/Sci-Fi",
    cookie: "sid=abc",
    remux: false,
  });
  assert.equal(validCopy.ok, true);
  const copyCall = calls.find(([name]) => name === "enqueueCopyUrlJob");
  assert.deepEqual(copyCall[1], {
    url: "https://example.com/movie.mkv",
    filename: "Movie.mkv",
    dest: "4K/Sci-Fi",
    cookie: "sid=abc",
    deepClean: false,
    copies: [],
    folderId: "",
  });

  const deepCopy = await handlers.get("lumex:copyUrl")(trusted, {
    url: "https://example.com/movie2.mkv",
    deepClean: true,
  });
  assert.equal(deepCopy.ok, true);
  const deepCall = calls.filter(([name]) => name === "enqueueCopyUrlJob").at(-1);
  assert.equal(deepCall[1].deepClean, true);
  assert.equal("remux" in deepCall[1], false);
});

function createRendererFixture(bridgeOverrides = {}, envOverrides = {}) {
  const html = fs.readFileSync(path.join(appRoot, "src/renderer/index.html"), "utf8");
  const nodes = new Map();

  const makeNode = (tagName = "DIV") => {
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName,
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      open: false,
      title: "",
      placeholder: "",
      textContent: "",
      innerHTML: "",
      style: {},
      dataset: {},
      children: [],
      childNodes: [],
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
        toggle: (n, on = !classes.has(n)) => (on ? classes.add(n) : classes.delete(n)),
      },
      addEventListener: (name, fn) => {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
      },
      dispatch: async (name, event = {}) => {
        for (const fn of listeners.get(name) || []) {
          await fn(event);
        }
      },
      setAttribute() {},
      removeAttribute() {},
      toggleAttribute() {},
      setCustomValidity() {},
      append(...children) { node.children.push(...children); },
      appendChild(child) { node.children.push(child); return child; },
      replaceChildren(...children) { node.children = children; },
      focus() {},
      select() {},
      showModal() { node.open = true; },
      close() { node.open = false; },
      remove() {},
      insertAdjacentHTML(_pos, markup) { node.innerHTML += markup; },
      querySelector: () => makeNode("BUTTON"),
      querySelectorAll: () => [],
      contains: () => false,
    };
    return node;
  };

  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    nodes.set(match[1], makeNode());
  }
  // Static IDs that app.js renders into templates at runtime (e.g. the Home view's
  // All Movies controls slot). Dynamic `${...}` IDs are skipped, so typos still fail.
  const rendererSource = appSource();
  for (const match of rendererSource.matchAll(/id="([A-Za-z][\w-]*)"/g)) {
    if (!nodes.has(match[1])) nodes.set(match[1], makeNode());
  }

  const generic = makeNode();
  const bridge = {
    getLibrary: async () => ({ files: [], hasMpv: true }),
    getSpace: async () => ({}),
    getJobs: async () => ({}),
    getActivePlayback: async () => [],
    getCloudState: async () => ({ preferences: {}, folders: {}, progress: {}, history: [], sync: { enabled: false, connected: false, pending: 0 } }),
    searchPosters: async () => ({ results: [] }),
    copyUrl: async () => ({ ok: true, jobId: "j1" }),
    ...bridgeOverrides,
  };

  const context = vm.createContext({
    navigator: { userAgent: "Macintosh" },
    document: {
      body: generic,
      visibilityState: "visible",
      addEventListener() {},
      createElement: (tag) => {
        const el = makeNode(tag.toUpperCase());
        if (tag === "template") {
          el.content = { get firstElementChild() { return makeNode("DIV"); } };
        }
        return el;
      },
      getElementById: (id) => {
        assert.ok(nodes.has(id), `Missing HTML element: ${id}`);
        return nodes.get(id);
      },
      querySelector: () => generic,
      querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: envOverrides.setTimeout || (() => 0),
    clearTimeout() {},
    requestAnimationFrame: () => 0,
    queueMicrotask,
    URL,
    window: {
      lumex: bridge,
      addEventListener() {},
      alert() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
  });

  const source = fs.readFileSync(path.join(appRoot, "src/renderer/app.js"), "utf8");
  // shows.js, cloud-import.js, and tv-settings.js load before app.js in index.html.
  for (const script of ["shows.js", "cloud-import.js", "tv-settings.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer", script), "utf8"), context);
  }
  loadAppModules(context);
  vm.runInContext(
    source.slice(0, source.indexOf("\ninitPreferences();")) + `
      window.testApi = {
        loadLibrary,
        renderMovies,
        renderFolders,
        renderEditPosterPreview: editModal.renderEditPosterPreview,
        searchPostersForModal: editModal.searchPostersForModal,
        refreshPlayback,
        bridge: lumex,
        renderTransferThumbnail: transfers.renderTransferThumbnail,
        buildSidebarJobs: transfers.buildSidebarJobs,
        renderSidebarJobCard: transfers.renderSidebarJobCard,
        renderSidebarJobRow: transfers.renderSidebarJobRow,
        renderMovieFileDetails,
        shareMovieToTv,
        setState: (s) => {
          if ("movieFolders" in s) movieFolders = s.movieFolders;
          if ("allMovies" in s) allMovies = s.allMovies;
        },
        safeImageUrl,
      };
    })();`,
    context,
  );

  return { nodes, api: context.window.testApi };
}

test("TV Sharing settings keep both restrictions and single-movie actions defer to saved scope", async () => {
  const starts = [];
  const { nodes, api } = createRendererFixture({
    getDlnaSettings: async () => ({
      name: "Lumex",
      cleanedOnly: true,
      selectedOnly: true,
      selectedPaths: ["Picked.mkv"],
    }),
    setDlnaRunning: async (...args) => { starts.push(args); },
  });
  await nodes.get("settingsBtn").dispatch("click");
  const cleaned = nodes.get("dlnaCleanedOnlyCheck");
  const picked = nodes.get("dlnaSelectedOnlyCheck");
  assert.equal(cleaned.checked, true);
  assert.equal(picked.checked, true);
  await picked.dispatch("change");
  await cleaned.dispatch("change");
  assert.equal(cleaned.checked, true);
  assert.equal(picked.checked, true);

  await api.shareMovieToTv({ path: "One.mkv", name: "One" });
  assert.equal(nodes.get("dlnaShareDialog").open, true);
  await nodes.get("dlnaShareForm").dispatch("submit", { preventDefault() {} });
  assert.equal(starts.length, 1);
  assert.equal(starts[0][0], true);
  assert.equal(starts[0][1].singleMoviePath, "One.mkv");
  assert.equal(Object.hasOwn(starts[0][1], "cleanedOnly"), false);
});

test("TV access and DLNA toggle independently", async () => {
  const dlnaCalls = [];
  const webCalls = [];
  let dlnaState = { status: "stopped", name: "Lumex" };
  let webState = { running: false, urls: [] };
  const dlnaListeners = [];
  const webListeners = [];
  const emitDlna = (next) => {
    dlnaState = next;
    for (const fn of dlnaListeners) fn(next);
  };
  const emitWeb = (next) => {
    webState = next;
    for (const fn of webListeners) fn(next);
  };

  let resolvePendingDlnaStart = null;
  const { nodes } = createRendererFixture(
    {
      getDlnaSettings: async () => ({ name: "Living Room", cleanedOnly: true }),
      getDlnaState: async () => dlnaState,
      onDlnaState: (cb) => { dlnaListeners.push(cb); return () => {}; },
      setDlnaRunning: async (running, opts) => {
        dlnaCalls.push([running, opts]);
        if (running) {
          emitDlna({ status: "starting", name: opts?.name || "Living Room" });
          if (resolvePendingDlnaStart) {
            await new Promise((resolve) => { resolvePendingDlnaStart = resolve; });
          }
          emitDlna({ status: "running", name: opts?.name || "Living Room", lanIp: "192.168.1.10", port: 8089 });
        } else {
          emitDlna({ status: "stopped", name: "Living Room" });
        }
      },
      getWebShareState: async () => webState,
      onWebShareState: (cb) => { webListeners.push(cb); return () => {}; },
      setWebShareRunning: async (running) => {
        webCalls.push(running);
        const next = running
          ? { running: true, urls: ["http://192.168.1.10:4242/"] }
          : { running: false, urls: [] };
        emitWeb(next);
        return next;
      },
    },
    { setTimeout: (fn) => { fn(); return 0; } },
  );

  // Let initial getDlnaState / getWebShareState promises settle.
  await new Promise((resolve) => setImmediate(resolve));

  const toggleBtn = nodes.get("sharingToggleBtn");
  const toggleLabel = nodes.get("sharingToggleLabel");
  const dlnaBtn = nodes.get("sharingDlnaToggleBtn");

  assert.equal(toggleLabel.textContent, "Enable TV access");
  assert.equal(toggleBtn.title, "Let the TV app and phone remotes connect on your home network");
  assert.equal(dlnaBtn.textContent, "Start DLNA");
  assert.equal(dlnaBtn.disabled, false);

  // 1. Enable TV access -> LAN only; DLNA stays off.
  await toggleBtn.dispatch("click");
  assert.deepEqual(webCalls, [true]);
  assert.deepEqual(dlnaCalls, []);
  assert.equal(toggleBtn.classList.contains("is-running"), true);
  assert.equal(toggleLabel.textContent, "Disable TV access");
  assert.equal(dlnaBtn.textContent, "Start DLNA");
  assert.equal(dlnaBtn.classList.contains("is-running"), false);
  assert.equal(dlnaBtn.disabled, false);

  // 2. Start DLNA independently -> shows Starting… while in flight, then Stop DLNA.
  resolvePendingDlnaStart = () => {};
  const startDlnaClick = dlnaBtn.dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dlnaBtn.disabled, true);
  assert.equal(dlnaBtn.textContent, "Starting…");
  assert.equal(toggleBtn.classList.contains("is-running"), true);
  resolvePendingDlnaStart();
  resolvePendingDlnaStart = null;
  await startDlnaClick;

  assert.equal(dlnaCalls.length, 1);
  assert.equal(dlnaCalls[0][0], true);
  assert.equal(dlnaCalls[0][1].name, "Living Room");
  assert.equal(dlnaCalls[0][1].cleanedOnly, true);
  assert.equal(dlnaBtn.disabled, false);
  assert.equal(dlnaBtn.textContent, "Stop DLNA");
  assert.equal(dlnaBtn.classList.contains("is-running"), true);

  // 3. Stop DLNA independently -> TV app stays on.
  await dlnaBtn.dispatch("click");
  assert.equal(dlnaCalls.length, 2);
  assert.equal(dlnaCalls[1][0], false);
  assert.deepEqual(webCalls, [true]);
  assert.equal(dlnaBtn.textContent, "Start DLNA");
  assert.equal(dlnaBtn.classList.contains("is-running"), false);
  assert.equal(toggleBtn.classList.contains("is-running"), true);
  assert.equal(toggleLabel.textContent, "Disable TV access");

  // 4. Turn DLNA back on, then disable TV access -> DLNA stays running (decoupled).
  await dlnaBtn.dispatch("click");
  assert.equal(dlnaState.status, "running");
  assert.equal(webState.running, true);
  await toggleBtn.dispatch("click");
  assert.deepEqual(webCalls, [true, false]);
  assert.equal(dlnaState.status, "running");
  assert.equal(webState.running, false);
  assert.equal(toggleBtn.classList.contains("is-running"), false);
  assert.equal(toggleLabel.textContent, "Enable TV access");
  assert.equal(dlnaBtn.textContent, "Stop DLNA");
  assert.equal(dlnaBtn.disabled, false);

  // 5. Stop DLNA independently when TV app is already off.
  await dlnaBtn.dispatch("click");
  assert.equal(dlnaState.status, "stopped");
  assert.equal(dlnaBtn.classList.contains("is-running"), false);
  assert.equal(dlnaBtn.textContent, "Start DLNA");
  assert.equal(toggleBtn.classList.contains("is-running"), false);
});

test("renderer clears cookieInput immediately upon URL copy submit on success, error, and rejection", async () => {
  const received = [];
  let cookieDuringRequest = null;
  let nextResponse = async (payload) => {
    cookieDuringRequest = nodes.get("cookieInput").value;
    received.push(payload);
    return { ok: true, jobId: "job-1" };
  };

  const { nodes } = createRendererFixture({
    copyUrl: (payload) => nextResponse(payload),
  });

  // Case 1: Successful submission
  nodes.get("urlInput").value = "https://cdn.example.com/movie.mkv";
  nodes.get("nameInput").value = "Movie.mkv";
  nodes.get("cookieInput").value = "session=secret-token-1";
  await nodes.get("startCopyBtn").dispatch("click");
  assert.equal(received.length, 1);
  assert.equal(received[0].cookie, "session=secret-token-1");
  assert.equal(cookieDuringRequest, "", "cookieInput must be cleared before awaiting IPC completion");
  assert.equal(nodes.get("cookieInput").value, "", "cookieInput must stay cleared after success");

  // Case 2: Failed response ({ ok: false })
  nextResponse = async (payload) => {
    received.push(payload);
    return { ok: false, error: "Rejected" };
  };
  nodes.get("urlInput").value = "https://cdn.example.com/movie2.mkv";
  nodes.get("cookieInput").value = "session=secret-token-2";
  await nodes.get("startCopyBtn").dispatch("click");
  assert.equal(received.length, 2);
  assert.equal(received[1].cookie, "session=secret-token-2");
  assert.equal(nodes.get("cookieInput").value, "", "cookieInput must be cleared even when copyUrl returns ok:false");

  // Case 3: Thrown IPC error
  nextResponse = async (payload) => {
    received.push(payload);
    throw new Error("IPC boom");
  };
  nodes.get("urlInput").value = "https://cdn.example.com/movie3.mkv";
  nodes.get("cookieInput").value = "session=secret-token-3";
  await nodes.get("startCopyBtn").dispatch("click");
  assert.equal(received.length, 3);
  assert.equal(nodes.get("cookieInput").value, "", "cookieInput must be cleared even when copyUrl throws");
});

test("renderer escapes XSS payloads and rejects unsafe poster URL schemes across all DOM sinks", async () => {
  const xssTag = `<img src=x onerror=alert(1)>`;
  const xssAttr = `" onmouseover="alert(1)`;
  const evilMovie = {
    path: `dir/${xssTag}/${xssAttr}.mkv`,
    name: `${xssTag}${xssAttr}.mkv`,
    title: `${xssTag}${xssAttr}`,
    size: 123456,
    modTime: `<script>alert(1)</script>`,
    isVideo: true,
    source: "drive",
    poster: `javascript:alert(1)`,
    posterPending: false,
    meta: {
      resolution: `4K${xssTag}`,
      hdr: `HDR10${xssAttr}`,
      audio: `Atmos${xssTag}`,
      vcodec: `HEVC${xssAttr}`,
      duration: `NaN${xssTag}`,
    },
    progress: {
      positionSec: 1,
      watched: false,
      lastPlayedAt: `${xssAttr}`,
    },
  };
  const validPosterMovie = {
    path: "Good.mkv",
    name: "Good.mkv",
    size: 5000,
    modTime: "2026-01-01T00:00:00Z",
    isVideo: true,
    source: "drive",
    poster: "https://image.tmdb.org/t/p/w500/good.jpg",
    posterPending: false,
    meta: { resolution: "4K", hdr: "SDR" },
  };
  const dataPosterMovie = {
    ...validPosterMovie,
    path: "Data.mkv",
    name: "Data.mkv",
    poster: "data:text/html,<script>alert(1)</script>",
  };

  const { nodes, api } = createRendererFixture({
    getLibrary: async () => ({
      files: [evilMovie, validPosterMovie, dataPosterMovie],
      hasMpv: true,
      streamBase: "http://127.0.0.1:41234",
    }),
    searchPosters: async () => ({
      results: [
        { posterUrl: "javascript:alert(1)", thumb: "javascript:alert(2)", title: xssTag, year: "2026", source: xssAttr },
        { posterUrl: "data:image/svg+xml,<svg onload=alert(1)>", title: "Data", year: "2026", source: "bad" },
        { posterUrl: "file:///etc/passwd", title: "File", year: "2026", source: "bad" },
        { posterUrl: "https://image.tmdb.org/t/p/w500/safe.jpg", thumb: "javascript:alert(3)", title: `Safe ${xssTag}`, year: "2026", source: xssAttr },
      ],
    }),
  });

  // safeImageUrl unit checks
  assert.equal(api.safeImageUrl("https://image.tmdb.org/a.jpg"), "https://image.tmdb.org/a.jpg");
  assert.equal(api.safeImageUrl("http://example.com/a.jpg"), "http://example.com/a.jpg");
  assert.equal(api.safeImageUrl("javascript:alert(1)"), "");
  assert.equal(api.safeImageUrl("  JAVASCRIPT:alert(1)"), "");
  assert.equal(api.safeImageUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(api.safeImageUrl("file:///etc/passwd"), "");

  // Folders with XSS in both folder ID and folder name
  api.setState({
    movieFolders: {
      [`id${xssAttr}`]: { name: `${xssTag} ${xssAttr}`, paths: [evilMovie.path] },
    },
  });

  // Load library (grid view)
  await api.loadLibrary(false);
  const gridHtml = nodes.get("movieList").innerHTML;
  const folderNavHtml = nodes.get("folderNav").innerHTML;

  // Test poster search modal
  nodes.get("editTitleInput").value = xssTag;
  await api.searchPostersForModal();
  const pickerHtml = nodes.get("posterPickerGrid").innerHTML;

  // Test edit poster preview with javascript: and https:
  api.renderEditPosterPreview("javascript:alert(1)");
  const badPreviewHtml = nodes.get("editPosterPreview").innerHTML;
  api.renderEditPosterPreview("https://image.tmdb.org/t/p/w500/preview.jpg");
  const goodPreviewHtml = nodes.get("editPosterPreview").innerHTML;

  // Test mini-player with javascript: poster
  api.bridge.getActivePlayback = async () => [{ id: "p1", path: evilMovie.path, title: xssTag, status: "playing", positionSec: 10, durationSec: 100 }];
  await api.refreshPlayback();
  const miniPosterHtml = nodes.get("miniPlayerPoster").innerHTML;

  // Test transfer job body, thumbnail, and rates with malicious fields
  const evilJob = {
    id: `job${xssAttr}`,
    status: "running",
    external: true,
    pid: `999${xssTag}`,
    filename: evilMovie.name,
    log: xssTag,
    stats: { bytes: 10, totalBytes: 100, percentage: 10, speed: 5, totalSpeed: 5, errors: `1${xssTag}` },
  };
  const thumbHtml = api.renderTransferThumbnail(evilJob);
  const renderSidebarJob = (entry) => {
    const card = api.renderSidebarJobCard(entry);
    return card.head + card.progress + card.rest + api.renderSidebarJobRow(entry);
  };
  const evilTransfers = [
    evilJob,
    { ...evilJob, id: `paused${xssAttr}`, status: "paused", canPause: true, external: false, kind: "upload", localPath: `C:/${xssTag}.mkv` },
    { ...evilJob, id: `queued${xssAttr}`, status: "queued", stats: undefined, sourceBytes: 1000, kind: "copyurl", url: `https://example.com/${xssTag}` },
    { ...evilJob, id: `error${xssAttr}`, status: "error", stats: undefined },
    { ...evilJob, id: `done${xssAttr}`, status: "done", stats: undefined },
  ];

  const detailsHtml = api.renderMovieFileDetails(evilMovie, null, () => "");

  // Deep Clean queue rows carry movie paths, error text and job logs from the main process.
  const evilId = `${xssAttr}${xssTag}`;
  const evilDeepJob = { id: evilId, status: "running", sourceBytes: 1000, log: `step
${xssTag}${xssAttr}`,
    sourceStats: { bytesRead: 400, speed: 100, complete: false } };
  const evilDeepCleans = [
    { id: evilId, path: evilMovie.path, state: "queued" },
    { id: `${evilId}2`, path: evilMovie.path, state: "failed", error: `${xssTag}${xssAttr}` },
    { id: `${evilId}3`, path: evilMovie.path, state: "running", job: evilDeepJob },
    { id: `${evilId}4`, path: evilMovie.path, state: "running",
      job: { ...evilDeepJob, sourceStats: { bytesRead: xssTag, speed: xssAttr } } },
  ];
  const sidebarEntries = api.buildSidebarJobs(evilTransfers, evilDeepCleans);
  assert.equal(sidebarEntries.length, evilTransfers.length + evilDeepCleans.length);
  assert.deepEqual(Array.from(sidebarEntries, (entry) => entry.state),
    ["running", "running", "running", "paused", "queued", "queued", "failed", "failed", "done"]);
  const sidebarJobsHtml = sidebarEntries.map(renderSidebarJob).join("");

  const allRendered = [
    ["grid", gridHtml],
    ["folderNav", folderNavHtml],
    ["posterPicker", pickerHtml],
    ["badPreview", badPreviewHtml],
    ["miniPoster", miniPosterHtml],
    ["thumb", thumbHtml],
    ["details", detailsHtml],
    ["sidebarJobs", sidebarJobsHtml],
  ];

  for (const [label, markup] of allRendered) {
    assert.ok(!markup.includes("<img src=x onerror"), `${label} leaked unescaped <img> tag: ${markup}`);
    assert.ok(!markup.includes("<script>"), `${label} leaked unescaped <script> tag: ${markup}`);
    assert.ok(!markup.includes("<svg onload"), `${label} leaked unescaped <svg onload> tag: ${markup}`);
    assert.ok(!/" onmouseover="/.test(markup), `${label} leaked unescaped attribute breakout: ${markup}`);
    assert.ok(!/src="javascript:/i.test(markup), `${label} allowed javascript: in img src: ${markup}`);
    assert.ok(!/src="data:/i.test(markup), `${label} allowed data: in img src: ${markup}`);
    assert.ok(!/src="file:/i.test(markup), `${label} allowed file: in img src: ${markup}`);
    assert.ok(!/data-url="javascript:/i.test(markup), `${label} allowed javascript: in data-url: ${markup}`);
  }

  // Legitimate https:// posters are still rendered properly
  assert.ok(gridHtml.includes('src="https://image.tmdb.org/t/p/w500/good.jpg"'), "Valid https poster should render in grid");
  assert.ok(pickerHtml.includes('src="https://image.tmdb.org/t/p/w500/safe.jpg"'), "Valid https poster should fall back from unsafe thumb in picker");
  assert.ok(goodPreviewHtml.includes('src="https://image.tmdb.org/t/p/w500/preview.jpg"'), "Valid https poster should render in edit preview");
  assert.ok(!badPreviewHtml.includes("<img"), "javascript: poster preview must fall back to icon");
  assert.ok(!miniPosterHtml.includes("<img"), "javascript: mini-player poster must fall back to icon");
  assert.match(miniPosterHtml, /<svg/, "the mini player rendered its fallback icon");
});

test("renderer DLNA UI uses XSS-safe DOM APIs and exposes Phase 4 security controls", () => {
  const html = fs.readFileSync(path.join(appRoot, "src/renderer/index.html"), "utf8");
  const js = fs.readFileSync(path.join(appRoot, "src/renderer/tv-settings.js"), "utf8");

  for (const id of [
    "dlnaApprovalBanner",
    "dlnaPendingList",
    "dlnaRequireApprovalCheck",
    "dlnaCleanedOnlyCheck",
    "dlnaIdleTimeoutSelect",
    "dlnaAllowedList",
    "dlnaBlockedSection",
    "dlnaBlockedList",
    "dlnaAddIpInput",
    "dlnaAddLabelInput",
    "dlnaAddDeviceBtn",
    "dlnaDeviceError",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  const dlnaStart = js.indexOf("function renderDlnaPendingBanner(");
  const dlnaEnd = js.indexOf("return { shareMovieToTv");
  assert.ok(dlnaStart > 0 && dlnaEnd > dlnaStart, "DLNA UI block should exist in tv-settings.js");
  const dlnaBlock = js.slice(dlnaStart, dlnaEnd);

  assert.ok(!dlnaBlock.includes("innerHTML"), "DLNA UI block must not use innerHTML");
  assert.ok(!dlnaBlock.includes("outerHTML"), "DLNA UI block must not use outerHTML");
  assert.ok(!dlnaBlock.includes("insertAdjacentHTML"), "DLNA UI block must not use insertAdjacentHTML");
  assert.ok(dlnaBlock.includes("document.createElement"), "DLNA UI must build elements via document.createElement");
  assert.ok(dlnaBlock.includes(".textContent"), "DLNA UI must set untrusted fields via .textContent");
  assert.ok(dlnaBlock.includes('stopReason === "idle"'), "DLNA UI must handle idle stopReason toast");
  assert.ok(dlnaBlock.includes('stopReason === "network-changed"'), "DLNA UI must handle network-changed stopReason toast");
  assert.ok(dlnaBlock.includes("singleMoviePath: movie.path"), "Single-movie Share to TV must pass singleMoviePath");
  assert.ok(dlnaBlock.includes("if (!movie || isLocalMovie(movie)"), "Share to TV must guard against local movies");
});

test("lumex:cleanMovie validates Drive paths and renderer exposes Phase 3 cleaner controls", async () => {
  const { handlers, calls, mainWebContents, mainFrame, item } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };

  const okRes = await handlers.get("lumex:cleanMovie")(trusted, item.Path);
  assert.deepEqual(okRes, { ok: true, jobId: "clean-1" });
  assert.deepEqual(calls.find(([name]) => name === "enqueueCleanMovieJob"), ["enqueueCleanMovieJob", item.Path, false]);
  // Deep Clean never starts an inline job: it joins the persistent background queue.
  assert.deepEqual(await handlers.get("lumex:cleanMovie")(trusted, item.Path, true), { ok: true, queued: true });
  assert.deepEqual(calls.filter(([name]) => name === "enqueueDeepClean").at(-1), ["enqueueDeepClean", item.Path]);
  assert.equal(calls.filter(([name]) => name === "enqueueCleanMovieJob").length, 1, "Deep Clean must not create a transfer job");

  for (const bad of [undefined, null, 7, {}]) {
    assert.equal((await handlers.get("lumex:cancelDeepClean")(trusted, bad)).ok, false);
    assert.equal((await handlers.get("lumex:retryDeepClean")(trusted, bad)).ok, false);
    assert.equal((await handlers.get("lumex:moveDeepClean")(trusted, bad, "up")).ok, false);
  }
  assert.equal((await handlers.get("lumex:moveDeepClean")(trusted, "abc", "sideways")).ok, false);
  assert.equal((await handlers.get("lumex:setDeepCleanIdleOnly")(trusted, "yes")).ok, false);
  assert.equal((await handlers.get("lumex:moveDeepClean")(trusted, "abc", "down")).ok, true);
  assert.equal((await handlers.get("lumex:setDeepCleanIdleOnly")(trusted, true)).ok, true);
  assert.equal((await handlers.get("lumex:setMovieCopyTempDisk")(trusted, 1)).ok, false);
  assert.equal((await handlers.get("lumex:setMovieCopyTempDisk")(trusted, true)).ok, true);
  assert.deepEqual(calls.filter(([name]) => name === "setMovieCopyTempDisk"), [["setMovieCopyTempDisk", true]]);
  assert.deepEqual(await handlers.get("lumex:getVideoQuality")(trusted), { high: true });
  assert.equal((await handlers.get("lumex:setVideoQuality")(trusted, "no")).ok, false);
  assert.equal((await handlers.get("lumex:setVideoQuality")(trusted, false)).ok, true);
  assert.deepEqual(calls.filter(([name]) => name === "setHighQualityVideo"), [["setHighQualityVideo", false]]);
  const untrusted = { sender: {}, senderFrame: {} };
  await assert.rejects(() => handlers.get("lumex:getDeepCleanQueue")(untrusted), /Untrusted IPC sender/);

  const localFixture = createIpcFixture();
  const localHandlers = localFixture.handlers;
  const localTrusted = { sender: localFixture.mainWebContents, senderFrame: localFixture.mainFrame };
  const localRes = await localHandlers.get("lumex:cleanMovie")(localTrusted, "Sci-Fi/Film.mkv");
  assert.equal(localRes.ok, true);

  const js = appSource();
  assert.ok(js.includes("function isMovieCleaned("), "Renderer must define isMovieCleaned");
  assert.ok(js.includes('text: "Cleaned"'), "Renderer must show Cleaned badge");
  assert.ok(js.includes("Clean movie (for TV/DLNA)"), "Renderer must expose Clean movie (for TV/DLNA) action");
  assert.ok(js.includes("function openCleanConfirmModal("), "Renderer must confirm quota impact before cleaning");
  assert.ok(js.includes("lumex.cleanMovie(movie.path, deepCleanCheck.checked)"), "Renderer must pass the selected cleaning mode");
});

test("lumex:deleteStorage validates paths and never touches Drive for bad input", async () => {
  const { handlers, calls, mainWebContents, mainFrame } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };
  const del = handlers.get("lumex:deleteStorage");
  for (const bad of [undefined, null, "Sci-Fi/Film.mkv", [], [""], ["/"], ["../escape"], ["a/../b"], ["a\0b"], [42], [{}], new Array(1001).fill("a.mkv")]) {
    const res = await del(trusted, bad);
    assert.equal(res.ok, false, `deleteStorage should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(calls.filter(([name]) => name === "deleteRemoteMovie" || name === "deleteRemoteFolder").length, 0);
});

test("lumex:deleteStorage deletes files and folders and reports every removed file", async () => {
  const { handlers, calls, mainWebContents, mainFrame, storage } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };
  storage.stats = {
    "Sci-Fi": { status: "ok", isDir: true, error: null },
    "Sci-Fi/Film.mkv": { status: "ok", isDir: false, error: null },
    "notes.txt": { status: "ok", isDir: false, error: null },
  };
  storage.folderFiles = { "Sci-Fi": [{ path: "Sci-Fi/Film.mkv", lumexTemp: false }, { path: "Sci-Fi/Film.srt", lumexTemp: false }] };

  const res = await handlers.get("lumex:deleteStorage")(trusted, ["Sci-Fi/Film.mkv", "Sci-Fi", "notes.txt", "gone.mkv"], true);
  assert.equal(res.ok, true);
  // The movie inside the selected folder goes with the folder, not on its own.
  assert.deepEqual(calls.filter(([name]) => name === "deleteRemoteFolder"), [["deleteRemoteFolder", "Sci-Fi", ["Sci-Fi/Film.mkv", "Sci-Fi/Film.srt"], true]]);
  assert.deepEqual(calls.filter(([name]) => name === "deleteRemoteMovie"), [["deleteRemoteMovie", "notes.txt", true]]);
  assert.deepEqual(new Set(res.removedFiles), new Set(["Sci-Fi/Film.mkv", "Sci-Fi/Film.srt", "notes.txt", "gone.mkv"]));
  assert.equal(res.results.find((r) => r.path === "gone.mkv").alreadyMissing, true);
  // A file that is already gone still leaves the library cache, like a single movie delete.
  assert.deepEqual(calls.filter(([name]) => name === "forgetRemoteFile").map(([, p]) => p), ["gone.mkv"]);
  // Only videos carry Deep Clean state.
  assert.deepEqual(new Set(calls.filter(([name]) => name === "dropDeepCleanMovie").map(([, p]) => p)), new Set(["Sci-Fi/Film.mkv", "gone.mkv"]));
});

test("lumex:deleteStorage keeps working files while jobs run and keeps the playing movie", async () => {
  const { handlers, calls, mainWebContents, mainFrame, storage } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };
  const partial = "Sci-Fi/.lumex-ingest-0f8fad5b-d9cb-469f-a165-70867728950e.partial";
  const backup = ".lumex-clean-0f8fad5b-d9cb-469f-a165-70867728950e.backup";
  storage.stats = {
    [partial]: { status: "ok", isDir: false, error: null },
    [backup]: { status: "ok", isDir: false, error: null },
    "Sci-Fi": { status: "ok", isDir: true, error: null },
    "Playing.mkv": { status: "ok", isDir: false, error: null },
  };
  storage.folderFiles = { "Sci-Fi": [{ path: partial, lumexTemp: true }] };
  storage.jobs = { j1: { id: "j1", status: "running" } };
  storage.playing = ["Playing.mkv"];

  const del = handlers.get("lumex:deleteStorage");
  const res = await del(trusted, [partial, backup, "Sci-Fi", "Playing.mkv"]);
  assert.equal(res.ok, false);
  assert.equal(res.results.every((r) => !r.ok), true);
  assert.deepEqual(res.removedFiles, []);
  assert.equal(calls.filter(([name]) => name === "deleteRemoteMovie" || name === "deleteRemoteFolder").length, 0);

  // A running Deep Clean also owns working files.
  storage.jobs = {};
  storage.deepQueue = [{ id: "dc", path: "x.mkv", state: "running" }];
  assert.equal((await del(trusted, [backup])).ok, false);

  // With nothing running, leftovers can be cleaned up.
  storage.deepQueue = [{ id: "dc", path: "x.mkv", state: "queued" }];
  const idle = await del(trusted, [partial, backup]);
  assert.equal(idle.ok, true);
  assert.deepEqual(calls.filter(([name]) => name === "deleteRemoteMovie").map(([, p]) => p), [backup, partial]);
});

test("lumex:deleteStorage keeps every file an unfinished clean swap still needs", async () => {
  const { handlers, calls, mainWebContents, mainFrame, storage } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };
  const backup = "Sci-Fi/.lumex-clean-0f8fad5b-d9cb-469f-a165-70867728950e.backup";
  const leftover = ".lumex-ingest-1f8fad5b-d9cb-469f-a165-70867728950e.partial";
  storage.stats = {
    [backup]: { status: "ok", isDir: false, error: null },
    [leftover]: { status: "ok", isDir: false, error: null },
    "Sci-Fi": { status: "ok", isDir: true, error: null },
    "Sci-Fi/Film.mkv": { status: "ok", isDir: false, error: null },
  };
  storage.folderFiles = { "Sci-Fi": [{ path: "Sci-Fi/Film.mkv", lumexTemp: false }, { path: backup, lumexTemp: true }] };
  // Nothing is running: only the recovery journal protects these files.
  storage.swapPaths = ["Sci-Fi/Film.mkv", backup];
  const del = handlers.get("lumex:deleteStorage");
  const res = await del(trusted, [backup, "Sci-Fi", "Sci-Fi/Film.mkv"], true);
  assert.equal(res.ok, false);
  assert.equal(res.results.every((r) => !r.ok && /unfinished movie clean/.test(r.error)), true);
  assert.equal(calls.filter(([name]) => name === "deleteRemoteMovie" || name === "deleteRemoteFolder").length, 0);

  // An unreadable journal protects every working file, but not ordinary files.
  storage.swapPaths = [];
  storage.swapUnreadable = true;
  assert.equal((await del(trusted, [leftover])).ok, false);
  storage.stats["notes.txt"] = { status: "ok", isDir: false, error: null };
  assert.equal((await del(trusted, ["notes.txt"])).ok, true);
});

test("Discover and Watchlist IPC handlers enforce sender trust and input validation", async () => {
  const { handlers, mainWebContents, mainFrame } = createIpcFixture();
  const trusted = { sender: mainWebContents, senderFrame: mainFrame };
  const untrusted = { sender: { id: "foreign" }, senderFrame: mainFrame };

  for (const ch of [
    "lumex:getDiscoverSettings", "lumex:updateDiscoverSettings", "lumex:getDiscoverSuggestions",
    "lumex:getSimilarMovies",
    "lumex:getDiscoverFeedback", "lumex:setDiscoverFeedback", "lumex:clearDiscoverFeedback",
    "lumex:getWatchlist", "lumex:addToWatchlist",
    "lumex:removeFromWatchlist", "lumex:reorderWatchlist",
  ]) {
    await assert.rejects(() => handlers.get(ch)(untrusted), /Untrusted IPC sender/, `${ch} must reject untrusted senders`);
  }

  assert.equal((await handlers.get("lumex:updateDiscoverSettings")(trusted, "bad")).ok, false);
  assert.equal((await handlers.get("lumex:setDiscoverFeedback")(trusted, { tmdbId: -1, kind: "dismissed" })).ok, false);
  assert.equal((await handlers.get("lumex:setDiscoverFeedback")(trusted, { tmdbId: 10, kind: "invalid" })).ok, false);
  assert.equal((await handlers.get("lumex:clearDiscoverFeedback")(trusted, "10")).ok, false);
  assert.equal((await handlers.get("lumex:getSimilarMovies")(trusted, "10")).ok, false);
  assert.equal((await handlers.get("lumex:getSimilarMovies")(trusted, -1)).ok, false);
  assert.equal((await handlers.get("lumex:addToWatchlist")(trusted, { title: "X", libraryPath: "../escape.mkv" })).ok, false);
  assert.equal((await handlers.get("lumex:removeFromWatchlist")(trusted, "")).ok, false);
  assert.equal((await handlers.get("lumex:reorderWatchlist")(trusted, [123])).ok, false);
  assert.equal((await handlers.get("lumex:addToWatchlist")(trusted, { tmdbId: 27205, title: "Inception" })).ok, true);
});
