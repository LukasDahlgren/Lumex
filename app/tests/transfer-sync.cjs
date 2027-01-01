const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const transferSync = require(path.join(dist, "main/transfer-sync"));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-transfer-sync-test-"));
  t.after(() => {
    transferSync.stopTransferSync();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("sanitizeJobForSync strips URLs, cookies, local paths, and external/remote jobs", () => {
  assert.equal(transferSync.sanitizeJobForSync({
    id: "ext-123", url: "", filename: "A.mkv", status: "running", log: "", external: true,
  }), null);
  assert.equal(transferSync.sanitizeJobForSync({
    id: "remote:a:1", url: "", filename: "A.mkv", status: "running", log: "", remote: true,
  }), null);

  const sanitized = transferSync.sanitizeJobForSync({
    id: "job_1",
    url: "https://cdn.example.com/file.mkv?token=supersecret",
    filename: "/Users/alice/Downloads/Arrival (2016).mkv",
    dest: "movies-crypt:Sci-Fi/",
    kind: "copyurl",
    status: "running",
    canPause: true,
    localPath: "/Users/alice/Downloads/Arrival (2016).mkv",
    log: "Line 1\nFetching https://cdn.example.com/file.mkv?token=supersecret now",
    startedAt: 1700000000000,
    sourceBytes: 4_000_000_000,
    stats: {
      bytes: 1_000_000_000,
      totalBytes: 4_000_000_000,
      percentage: 25,
      speed: 50_000_000,
      eta: 60,
      exact: true,
      name: "/Users/alice/Arrival (2016).mkv",
    },
  });

  assert.ok(sanitized);
  assert.equal(sanitized.filename, "Arrival (2016).mkv");
  assert.equal(sanitized.dest, "movies-crypt:Sci-Fi/");
  assert.equal("url" in sanitized, false);
  assert.equal("localPath" in sanitized, false);
  assert.equal("canPause" in sanitized, false);
  assert.equal(sanitized.log, "Fetching [url] now");
  assert.equal(sanitized.stats.name, "Arrival (2016).mkv");

  const downloadJob = transferSync.sanitizeJobForSync({
    id: "dl_1",
    url: "Movies/Arrival.mkv",
    filename: "Arrival.mkv",
    dest: "/Users/alice/Downloads/Arrival.mkv",
    kind: "download",
    status: "running",
    log: "Downloading",
  });
  assert.ok(downloadJob);
  assert.equal(downloadJob.dest, undefined);
});

test("startTransferSync heartbeats local jobs, clears on empty, and surfaces remote jobs with TTL & dismissal", async (t) => {
  const dir = tempDir(t);
  let now = 1_700_000_000_000;
  let localJobs = {
    a1: {
      id: "a1",
      url: "https://secret.example/video.mkv?sig=123",
      filename: "Dune.mkv",
      kind: "copyurl",
      status: "running",
      log: "Uploading",
      stats: { bytes: 500, totalBytes: 1000, percentage: 50, speed: 100, eta: 5, name: "Dune.mkv" },
    },
  };
  let remoteFromServer = [
    {
      deviceId: "mac-studio",
      deviceName: "Mac Studio",
      updatedAt: now,
      job: {
        id: "r1",
        kind: "copy",
        filename: "Blade Runner 2049.mkv",
        status: "running",
        log: "Uploading",
        stats: { bytes: 200, totalBytes: 1000, percentage: 20, speed: 50, eta: 16, name: "Blade Runner 2049.mkv" },
      },
    },
    {
      // Self device echoed back must be filtered out.
      deviceId: "laptop-1",
      deviceName: "My Laptop",
      updatedAt: now,
      job: { id: "a1", kind: "copyurl", filename: "Dune.mkv", status: "running", log: "" },
    },
  ];

  const requests = [];
  let remoteChangedCount = 0;

  transferSync.startTransferSync({
    url: "http://localhost:8000",
    token: "secret-token",
    deviceId: "laptop-1",
    deviceName: "My Laptop",
    deviceIdFile: path.join(dir, "device-id.json"),
    getLocalJobs: async () => localJobs,
    onRemoteChanged: () => { remoteChangedCount += 1; },
    now: () => now,
    activeHeartbeatMs: 60_000,
    remoteActivePollMs: 60_000,
    idlePollMs: 60_000,
    request: async (url, init) => {
      requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, serverTimeMs: now, transfers: remoteFromServer }),
      };
    },
  });

  await transferSync.syncTransferStateNow();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.ok(requests[0].url.endsWith("/api/transfers/heartbeat"));
  assert.equal(requests[0].body.deviceId, "laptop-1");
  assert.equal(requests[0].body.jobs.length, 1);
  assert.equal("url" in requests[0].body.jobs[0], false);
  assert.equal(remoteChangedCount, 1);

  const remote = transferSync.getRemoteSyncedJobs(now);
  assert.deepEqual(Object.keys(remote), ["remote:mac-studio:r1"]);
  assert.equal(remote["remote:mac-studio:r1"].remote, true);
  assert.equal(remote["remote:mac-studio:r1"].canPause, false);
  assert.equal(remote["remote:mac-studio:r1"].deviceName, "Mac Studio");
  assert.equal(remote["remote:mac-studio:r1"].filename, "Blade Runner 2049.mkv");

  // Running remote jobs cannot be dismissed locally.
  assert.equal(transferSync.dismissRemoteSyncedJob("remote:mac-studio:r1"), false);

  // Clearing local jobs sends ONE clearing heartbeat, then subsequent idle polls use GET.
  localJobs = {};
  remoteFromServer = [{
    deviceId: "mac-studio",
    deviceName: "Mac Studio",
    updatedAt: now,
    job: { id: "r1", kind: "copy", filename: "Blade Runner 2049.mkv", status: "done", log: "Done" },
  }];
  await transferSync.syncTransferStateNow();
  assert.equal(requests[1].method, "POST");
  assert.deepEqual(requests[1].body.jobs, []);

  // Finished remote job can be dismissed locally.
  assert.equal(transferSync.dismissRemoteSyncedJob("remote:mac-studio:r1"), true);
  assert.deepEqual(Object.keys(transferSync.getRemoteSyncedJobs(now)), []);

  // Next idle sync uses GET /api/transfers?excludeDevice=laptop-1.
  await transferSync.syncTransferStateNow();
  assert.equal(requests[2].method, "GET");
  assert.ok(requests[2].url.includes("/api/transfers?excludeDevice=laptop-1"));

  // TTL expiry drops stale active remote jobs if client goes offline.
  remoteFromServer = [{
    deviceId: "mac-studio",
    deviceName: "Mac Studio",
    updatedAt: now,
    job: { id: "r2", kind: "copyurl", filename: "Interstellar.mkv", status: "running", log: "" },
  }];
  await transferSync.syncTransferStateNow();
  assert.deepEqual(Object.keys(transferSync.getRemoteSyncedJobs(now)), ["remote:mac-studio:r2"]);
  now += 50_000;
  assert.deepEqual(Object.keys(transferSync.getRemoteSyncedJobs(now)), []);
});

test("startTransferSync backs off cleanly on 404 from older sync servers", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  let now = 1_700_000_000_000;
  transferSync.startTransferSync({
    url: "http://localhost:8000",
    token: "secret-token",
    deviceId: "laptop-1",
    deviceIdFile: path.join(dir, "device-id.json"),
    getLocalJobs: async () => ({}),
    now: () => now,
    idlePollMs: 60_000,
    request: async () => {
      calls += 1;
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });

  await transferSync.syncTransferStateNow();
  await transferSync.syncTransferStateNow();
  assert.equal(calls, 1);
});

test("transfers.js renders remote device badges and hides pause/stop buttons for remote jobs", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app/transfers.js"), "utf8");
  const noopEl = () => ({
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    style: {},
    dataset: {},
    children: [],
  });
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, noopEl());
    return elements.get(id);
  };
  const sandbox = {
    window: {},
    document: { visibilityState: "visible" },
    setTimeout,
    clearTimeout,
    Date,
    Number,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    JSON,
  };
  vm.runInNewContext(source, sandbox);
  const api = sandbox.window.LumexTransfers.init({
    $,
    lumex: {},
    ICONS: { film: "<svg/>" },
    SIDEBAR_JOB_ICONS: {
      cli: "<i/>", clean: "<i/>", upload: "<i/>", download: "<i/>",
      pause: "<i/>", resume: "<i/>", stop: "<i/>", remove: "<i/>", play: "<i/>", up: "<i/>", down: "<i/>", retry: "<i/>",
    },
    allMovies: [],
    basenameFromPath: (p) => String(p || "").split(/[\\/]/).pop() || "",
    escapeHtml: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    formatSpeed: (n) => `${n} B/s`,
    formatTimeShort: (s) => `${s}s`,
    humanSize: (n) => `${n} B`,
    parseTitle: (name) => ({ title: String(name || "").replace(/\.[^.]+$/, ""), year: "" }),
    safeImageUrl: () => "",
    summarizeUrl: (url) => ({ label: String(url || "") }),
    showToast() {},
    loadLibrary: async () => {},
    openMoviePage() {},
    playMovie() {},
    refreshCloudState: async () => {},
    renderMoviePage() {},
  });

  const remoteRunning = {
    id: "remote:mac-studio:r1",
    url: "",
    filename: "Dune.mkv",
    kind: "copy",
    status: "running",
    canPause: false,
    log: "Uploading",
    remote: true,
    deviceId: "mac-studio",
    deviceName: "Mac Studio",
    stats: { bytes: 500, totalBytes: 1000, percentage: 50, speed: 100, eta: 5, exact: true, name: "Dune.mkv" },
  };
  const remoteDone = {
    ...remoteRunning,
    id: "remote:mac-studio:r2",
    status: "done",
  };
  const list = api.buildSidebarJobs([remoteRunning, remoteDone], []);
  assert.equal(list.length, 2);

  const runningCard = api.renderSidebarJobCard(list[0]);
  assert.ok(runningCard.head.includes("Mac Studio"));
  assert.ok(runningCard.head.includes("Upload"));
  assert.equal(runningCard.head.includes('data-sj-action="stop"'), false);
  assert.equal(runningCard.head.includes('data-sj-action="pause"'), false);

  const doneCard = api.renderSidebarJobCard(list[1]);
  assert.ok(doneCard.head.includes('data-sj-action="remove"'));

  const row = api.renderSidebarJobRow(list[0]);
  assert.ok(row.includes("Mac Studio"));
  assert.ok(row.includes("50%"));
});

test("transfers.js shows Fetching name until a URL job has a filename", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app/transfers.js"), "utf8");
  const noopEl = () => ({
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    style: {},
    dataset: {},
    children: [],
  });
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, noopEl());
    return elements.get(id);
  };
  const sandbox = {
    window: {},
    document: { visibilityState: "visible" },
    setTimeout,
    clearTimeout,
    Date,
    Number,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    JSON,
  };
  vm.runInNewContext(source, sandbox);
  const api = sandbox.window.LumexTransfers.init({
    $,
    lumex: {},
    ICONS: { film: "<svg/>" },
    SIDEBAR_JOB_ICONS: {
      cli: "<i/>", clean: "<i/>", upload: "<i/>", download: "<i/>",
      pause: "<i/>", resume: "<i/>", stop: "<i/>", remove: "<i/>", play: "<i/>", up: "<i/>", down: "<i/>", retry: "<i/>",
    },
    allMovies: [],
    basenameFromPath: (p) => String(p || "").split(/[\\/]/).pop() || "",
    escapeHtml: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    formatSpeed: (n) => `${n} B/s`,
    formatTimeShort: (s) => `${s}s`,
    humanSize: (n) => `${n} B`,
    parseTitle: (name) => ({ title: String(name || "").replace(/\.[^.]+$/, ""), year: "" }),
    safeImageUrl: () => "",
    summarizeUrl: (url) => ({ label: String(url || "") }),
    showToast() {},
    loadLibrary: async () => {},
    openMoviePage() {},
    playMovie() {},
    refreshCloudState: async () => {},
    renderMoviePage() {},
  });

  const pending = {
    id: "url1",
    url: "https://cdn.example.com/download?token=secret",
    filename: "",
    kind: "copyurl",
    status: "running",
    log: "Connecting...",
  };
  const named = { ...pending, filename: "Arrival (2016).mkv" };
  const failed = { ...pending, status: "error" };

  assert.equal(api.buildSidebarJobs([pending])[0].title, "Fetching name…");
  assert.equal(api.buildSidebarJobs([named])[0].title, "Arrival (2016)");
  assert.notEqual(api.buildSidebarJobs([failed])[0].title, "Fetching name…");
  assert.match(api.buildSidebarJobs([failed])[0].title, /cdn\.example/);
  assert.match(api.renderSidebarJobCard(api.buildSidebarJobs([pending])[0]).head, /sidebar-job-marquee-text">Fetching name…</);
});
