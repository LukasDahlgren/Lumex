// Phase 2: Web Share URL Uploads + Live Transfer Progress tests (headless).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pathToFileURL } = require("node:url");
const { test, after } = require("node:test");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const { WebSharePairing } = require(path.join(distMain, "web-share-pairing.js"));
const ws = require(path.join(distMain, "web-share.js"));
const host = require(path.join(distMain, "web-share-host.js"));

const {
  startWebShare,
  stopWebShare,
  getWebShareState,
  newWebSharePairingCode,
  setWebShareDeviceUpload,
  notifyWebShareTransfersChanged,
  broadcastWebShareLibraryChanged,
  sanitizeTransfers,
} = ws;

const HOST_ID = "hostUPLOADTEST1234567890";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-upload-"));
const pagesDir = path.join(tmpRoot, "pages");
fs.mkdirSync(path.join(pagesDir, "assets"), { recursive: true });
fs.writeFileSync(path.join(pagesDir, "app.html"), "<!doctype html><title>app</title>");
fs.writeFileSync(path.join(pagesDir, "player.html"), "<!doctype html><title>player</title>");
fs.writeFileSync(path.join(pagesDir, "remote.html"), "<!doctype html><title>remote</title>");

after(async () => {
  await stopWebShare({ silent: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function memoryStore(initial = null) {
  const store = { data: initial, saves: 0 };
  store.load = () => (store.data ? JSON.parse(JSON.stringify(store.data)) : null);
  store.save = (d) => { store.data = JSON.parse(JSON.stringify(d)); store.saves += 1; };
  return store;
}

function makeClock(start = 1_700_000_000_000) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => { c.t += ms; };
  return c;
}

function request(port, { method = "GET", reqPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: reqPath,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(buf.toString("utf8")); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function pairDevice(port, role, { guest = false, name = `${role} device` } = {}) {
  const code = getWebShareState().pairingCode;
  assert.ok(code, "pairing code available");
  const res = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    headers: { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
    body: { code, role, deviceName: name, guest },
  });
  assert.equal(res.status, 200, res.body.toString());
  const cookie = res.headers["set-cookie"][0].split(";")[0];
  newWebSharePairingCode();
  return { cookie, session: res.json.session, csrf: res.json.session.csrfToken };
}

function authed(dev, extra = {}) {
  return { Cookie: dev.cookie, "x-lumex-csrf": dev.csrf, ...extra };
}

function openSse(port, dev) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/events",
      method: "GET",
      headers: { Host: `127.0.0.1:${port}`, Cookie: dev.cookie, Accept: "text/event-stream" },
    }, (res) => {
      let buf = "";
      const waiters = [];
      const stream = {
        status: res.statusCode,
        events,
        req,
        waitFor(name, pred = () => true, timeoutMs = 2000) {
          const found = events.find((e) => e.event === name && pred(e.data));
          if (found) return Promise.resolve(found);
          return new Promise((res2, rej2) => {
            const t = setTimeout(() => rej2(new Error(`timeout waiting for ${name}`)), timeoutMs);
            waiters.push({ name, pred, resolve: (e) => { clearTimeout(t); res2(e); } });
          });
        },
        close() { req.destroy(); },
      };
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.startsWith(":")) continue;
          const ev = /^event: (.*)$/m.exec(block);
          const data = /^data: (.*)$/m.exec(block);
          if (!ev) continue;
          const e = { event: ev[1], data: data ? JSON.parse(data[1]) : undefined };
          events.push(e);
          for (const w of waiters.splice(0)) {
            if (w.name === e.event && w.pred(e.data)) w.resolve(e);
            else waiters.push(w);
          }
        }
      });
      res.on("error", () => {});
      resolve(stream);
    });
    req.on("error", reject);
    req.end();
  });
}

// ---------- 1. Pairing persistence of canUpload ----------

test("pairing persists canUpload on trusted devices and denies guests", () => {
  const store = memoryStore();
  const clock = makeClock();
  const p = new WebSharePairing({ hostId: HOST_ID, store, now: clock.now });

  const c1 = p.issueCode().code;
  const trusted = p.pair({ code: c1, role: "player", deviceName: "MacBook", guest: false }, "10.0.0.2");
  assert.equal(trusted.ok, true);
  assert.equal(trusted.device.canUpload, false, "defaults to false");

  const c2 = p.issueCode().code;
  const guest = p.pair({ code: c2, role: "player", deviceName: "Guest Phone", guest: true }, "10.0.0.3");
  assert.equal(guest.ok, true);
  assert.equal(guest.device.canUpload, false);

  // Guests can NEVER be granted canUpload.
  assert.equal(p.setDeviceCanUpload(guest.device.deviceId, true), false);
  assert.equal(p.authenticate(guest.credential).canUpload, false);
  assert.equal(p.setDeviceCanUpload("nonexistent-device-id", true), false);

  // Grant canUpload on trusted device and verify persistence across restart.
  assert.equal(p.setDeviceCanUpload(trusted.device.deviceId, true), true);
  assert.equal(p.authenticate(trusted.credential).canUpload, true);
  assert.equal(p.listDevices().find((d) => d.deviceId === trusted.device.deviceId).canUpload, true);
  assert.equal(store.data.devices[0].canUpload, true);

  const reloaded = new WebSharePairing({ hostId: HOST_ID, store, now: clock.now });
  assert.equal(reloaded.authenticate(trusted.credential).canUpload, true);
  assert.equal(reloaded.listDevices()[0].canUpload, true);

  // Revoke canUpload and verify persistence.
  assert.equal(reloaded.setDeviceCanUpload(trusted.device.deviceId, false), true);
  assert.equal(reloaded.authenticate(trusted.credential).canUpload, false);
  assert.equal(store.data.devices[0].canUpload, undefined);
});

// ---------- 2. HTTP auth, CSRF, validation, cancel & SSE ----------

test("transfer HTTP endpoints enforce auth, canUpload, CSRF, validation, and secret-free SSE", async () => {
  const clock = makeClock();
  const store = memoryStore();
  const pairing = new WebSharePairing({ hostId: HOST_ID, store, now: clock.now, ipMaxAttempts: 1000 });

  let listCalls = 0;
  const uploadedReqs = [];
  const cancelledIds = [];
  let currentTransfers = [
    {
      id: "host1",
      title: "Arrival",
      filename: "Arrival.mkv",
      kind: "copyurl",
      status: "running",
      pct: 42.5,
      bytes: 425_000_000,
      totalBytes: 1_000_000_000,
      speed: 25_000_000,
      eta: 23,
      log: "Downloading https://secret-token.example/private?key=abc to /Users/alice/Movies/Arrival.mkv",
      url: "https://secret-token.example/private?key=abc",
      localPath: "/Users/alice/Movies/Arrival.mkv",
      canCancel: true,
    },
    {
      id: "remote1",
      title: "Dune",
      filename: "Dune.mkv",
      kind: "upload",
      status: "running",
      pct: 70,
      remote: true,
      deviceName: "Studio Mac",
      canCancel: true, // sanitizeTransfers must force false for remote jobs!
    },
  ];

  const state = await startWebShare({
    pagesDir,
    bindAddress: "127.0.0.1",
    port: 0,
    pairing,
    now: clock.now,
    heartbeatMs: 5000,
    transfersPollMs: 40,
    watchNetworkMs: false,
    async library() { return { movies: [], continueWatching: [] }; },
    async openMedia() { return { size: 0, contentType: "video/mp4", createStream: () => Readable.from([]) }; },
    async listTransfers() {
      listCalls += 1;
      return currentTransfers;
    },
    async uploadUrl(req) {
      uploadedReqs.push(req);
      return `job${uploadedReqs.length}`;
    },
    async cancelTransfer(jobId) {
      if (jobId === "remote1") return { ok: false, error: "forbidden" };
      if (jobId !== "host1") return { ok: false, error: "not_found" };
      cancelledIds.push(jobId);
      return { ok: true };
    },
  });
  assert.equal(state.running, true, state.error);
  const { port } = state;

  const trusted = await pairDevice(port, "player", { name: "MacBook" });
  const denied = await pairDevice(port, "remote", { name: "Other Phone" });
  const guest = await pairDevice(port, "player", { name: "Guest", guest: true });

  // Unpaired -> 401 on all transfer endpoints.
  assert.equal((await request(port, { reqPath: "/api/transfers" })).status, 401);
  assert.equal((await request(port, { method: "POST", reqPath: "/api/transfers/url", body: { url: "https://example.com/a.mkv" } })).status, 401);
  assert.equal((await request(port, { method: "POST", reqPath: "/api/transfers/cancel", body: { jobId: "host1" } })).status, 401);

  // Guest and non-canUpload devices -> 403 forbidden.
  for (const dev of [trusted, denied, guest]) {
    assert.equal((await request(port, { reqPath: "/api/transfers", headers: { Cookie: dev.cookie } })).status, 403);
    assert.equal((await request(port, {
      method: "POST", reqPath: "/api/transfers/url", headers: authed(dev), body: { url: "https://example.com/a.mkv" },
    })).status, 403);
    assert.equal((await request(port, {
      method: "POST", reqPath: "/api/transfers/cancel", headers: authed(dev), body: { jobId: "host1" },
    })).status, 403);
  }

  // Session reflects canUpload: false before grant.
  const sessBefore = await request(port, { reqPath: "/api/session", headers: { Cookie: trusted.cookie } });
  assert.equal(sessBefore.json.canUpload, false);

  // Grant canUpload to trusted device; guest stays false.
  setWebShareDeviceUpload(trusted.session.deviceId, true);
  setWebShareDeviceUpload(guest.session.deviceId, true);

  const sessAfter = await request(port, { reqPath: "/api/session", headers: { Cookie: trusted.cookie } });
  assert.equal(sessAfter.json.canUpload, true);
  const sessGuest = await request(port, { reqPath: "/api/session", headers: { Cookie: guest.cookie } });
  assert.equal(sessGuest.json.canUpload, false);

  // CSRF enforced for POSTs even when canUpload is true.
  assert.equal((await request(port, {
    method: "POST",
    reqPath: "/api/transfers/url",
    headers: { Cookie: trusted.cookie },
    body: { url: "https://example.com/movie.mkv" },
  })).status, 403);
  assert.equal((await request(port, {
    method: "POST",
    reqPath: "/api/transfers/cancel",
    headers: { Cookie: trusted.cookie, "x-lumex-csrf": "wrong" },
    body: { jobId: "host1" },
  })).status, 403);

  // GET /api/transfers succeeds and strips secrets + enforces remote canCancel: false.
  const trRes = await request(port, { reqPath: "/api/transfers", headers: { Cookie: trusted.cookie } });
  assert.equal(trRes.status, 200);
  const rawBody = trRes.body.toString("utf8");
  assert.ok(!rawBody.includes("secret-token.example"), "raw URL must never leak");
  assert.ok(!rawBody.includes("/Users/alice"), "local path must never leak");
  assert.equal(trRes.json.transfers.length, 2);
  assert.equal(trRes.json.transfers[0].canCancel, true);
  assert.equal(trRes.json.transfers[1].remote, true);
  assert.equal(trRes.json.transfers[1].deviceName, "Studio Mac");
  assert.equal(trRes.json.transfers[1].canCancel, false, "remote transfer canCancel forced false");

  // Input validation on POST /api/transfers/url.
  for (const badBody of [
    { url: "ftp://example.com/a.mkv" },
    { url: "file:///etc/passwd" },
    { url: "javascript:alert(1)" },
    { url: "https://example.com/a\0.mkv" },
    { url: `https://example.com/${"a".repeat(4100)}.mkv` },
    { url: "not-a-url" },
    { url: "https://example.com/movie.mkv", filename: "../secret.mkv" },
    { url: "https://example.com/movie.mkv", filename: "sub/movie.mkv" },
    { url: "https://example.com/movie.mkv", filename: "sub\\movie.mkv" },
    { url: "https://example.com/movie.mkv", filename: ".hidden.mkv" },
    { url: "https://example.com/movie.mkv", filename: "malware.exe" },
    { url: "https://example.com/movie.mkv", filename: ".mkv" },
    { url: "https://example.com/movie.mkv", filename: "bad\0name.mkv" },
    { url: "https://example.com/movie.mkv", deepClean: "yes" },
  ]) {
    const res = await request(port, {
      method: "POST", reqPath: "/api/transfers/url", headers: authed(trusted), body: badBody,
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
  assert.equal(uploadedReqs.length, 0);

  // Valid upload passes through to uploadUrl dependency.
  const okUp = await request(port, {
    method: "POST",
    reqPath: "/api/transfers/url",
    headers: authed(trusted),
    body: { url: "https://cdn.example.com/film.mkv", filename: "Film (2024).mkv", deepClean: true },
  });
  assert.equal(okUp.status, 200);
  assert.deepEqual(okUp.json, { ok: true, jobId: "job1" });
  assert.deepEqual(uploadedReqs[0], {
    url: "https://cdn.example.com/film.mkv",
    filename: "Film (2024).mkv",
    deepClean: true,
  });

  // Cancel: host job succeeds, remote job rejected with 403, bad id rejected with 400.
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/transfers/cancel", headers: authed(trusted), body: { jobId: "../bad" },
  })).status, 400);
  const cancelRemote = await request(port, {
    method: "POST", reqPath: "/api/transfers/cancel", headers: authed(trusted), body: { jobId: "remote1" },
  });
  assert.equal(cancelRemote.status, 403);
  assert.equal(cancelRemote.json.ok, false);
  const cancelHost = await request(port, {
    method: "POST", reqPath: "/api/transfers/cancel", headers: authed(trusted), body: { jobId: "host1" },
  });
  assert.equal(cancelHost.status, 200);
  assert.deepEqual(cancelHost.json, { ok: true });
  assert.deepEqual(cancelledIds, ["host1"]);

  // SSE: only trusted (canUpload) receives transfers events; denied & guest do not.
  const sseAllowed = await openSse(port, trusted);
  const sseDenied = await openSse(port, denied);
  const sseGuest = await openSse(port, guest);
  try {
    const first = await sseAllowed.waitFor("transfers");
    assert.equal(first.data.length, 2);
    assert.ok(!JSON.stringify(first.data).includes("secret-token.example"));
    assert.ok(!JSON.stringify(first.data).includes("/Users/alice"));

    notifyWebShareTransfersChanged();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sseDenied.events.some((e) => e.event === "transfers"), false, "non-canUpload device never gets transfers SSE");
    assert.equal(sseGuest.events.some((e) => e.event === "transfers"), false, "guest never gets transfers SSE");

    // Library refresh SSE reaches connected clients.
    broadcastWebShareLibraryChanged();
    await sseAllowed.waitFor("library");
    await sseGuest.waitFor("library");

    // Transition to idle -> polling timer stops.
    currentTransfers = [{ id: "host1", title: "Arrival", filename: "Arrival.mkv", kind: "copyurl", status: "done", pct: 100, canCancel: false }];
    notifyWebShareTransfersChanged();
    await sseAllowed.waitFor("transfers", (d) => d[0]?.status === "done");
    const callsAtIdle = listCalls;
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(listCalls, callsAtIdle, "polling timer stops immediately once idle");
  } finally {
    sseAllowed.close();
    sseDenied.close();
    sseGuest.close();
  }

  await stopWebShare({ silent: true });
});

// ---------- 3. Host TransferJob sanitizer ----------

test("sanitizeTransferJob strips URLs, local paths, and remote cancel rights", () => {
  const localJob = host.sanitizeTransferJob({
    id: "abc123",
    url: "https://downloads.example.com/secret?token=xyz",
    filename: "/private/tmp/Heat (1995).mkv",
    dest: "movies-crypt:Heat (1995).mkv",
    localPath: "/Users/bob/Downloads/Heat (1995).mkv",
    kind: "download",
    status: "done",
    log: "Saved to /Users/bob/Downloads/Heat (1995).mkv",
    stats: { bytes: 500, totalBytes: 500, percentage: 100, speed: 0, eta: 0, name: "Heat (1995).mkv" },
  });
  assert.equal(localJob.filename, "Heat (1995).mkv");
  assert.equal(localJob.title, "Heat (1995)");
  assert.equal(localJob.log, "Download complete");
  assert.equal(localJob.canCancel, false);
  assert.equal("url" in localJob, false);
  assert.equal("localPath" in localJob, false);
  assert.equal("dest" in localJob, false);

  const remoteJob = host.sanitizeTransferJob({
    id: "rem1",
    url: "https://secret.example/file.mkv",
    filename: "Blade Runner.mkv",
    kind: "copyurl",
    status: "running",
    log: "Fetching https://secret.example/file.mkv",
    remote: true,
    deviceId: "dev-secret-id",
    deviceName: "Living Room Mac",
    stats: { bytes: 250, totalBytes: 1000, percentage: 25, speed: 100, eta: 8, name: "Blade Runner.mkv" },
  });
  assert.equal(remoteJob.remote, true);
  assert.equal(remoteJob.deviceName, "Living Room Mac");
  assert.equal(remoteJob.canCancel, false);
  assert.equal("deviceId" in remoteJob, false);
  assert.ok(!remoteJob.log.includes("secret.example"));

  const clean = sanitizeTransfers([localJob, remoteJob]);
  assert.equal(clean.length, 2);
});

// ---------- 4. Web Share bridge.js + view.js transfer methods ----------

test("bridge.js transfer methods validate inputs, send CSRF, and parse sanitized transfers", async () => {
  const { createWebBridge, BridgeError } = await import(
    pathToFileURL(path.join(__dirname, "..", "src", "web-share", "app-ui", "bridge.js")).href
  );
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url === "/api/transfers") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          transfers: [
            { id: "j1", title: "Interstellar", filename: "Interstellar.mkv", kind: "copyurl", status: "running", pct: 55, canCancel: true },
            { id: "../bad", title: "evil", filename: "evil.mkv", kind: "copyurl", status: "running", canCancel: true },
            { id: "r1", title: "Tenet", filename: "Tenet.mkv", kind: "upload", status: "running", remote: true, deviceName: "Mac Mini", canCancel: true },
          ],
        }),
      };
    }
    if (url === "/api/transfers/url") {
      return { ok: true, status: 200, json: async () => ({ ok: true, jobId: "j99" }) };
    }
    if (url === "/api/transfers/cancel") {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not_found" }) };
  };

  const bridge = createWebBridge({ fetch, csrfToken: () => "csrf-123" });

  // Bad inputs rejected locally without network calls.
  await assert.rejects(bridge.uploadUrl({ url: "ftp://example.com/a.mkv" }), (e) => e instanceof BridgeError && e.code === "invalid_url");
  await assert.rejects(bridge.uploadUrl({ url: "https://example.com/a.mkv", filename: "../x.mkv" }), (e) => e instanceof BridgeError && e.code === "invalid_filename");
  await assert.rejects(bridge.cancelTransfer("../bad"), (e) => e instanceof BridgeError && e.code === "bad_job_id");
  assert.equal(calls.length, 0);

  // Valid calls send expected methods and CSRF header.
  const list = await bridge.getTransfers();
  assert.deepEqual(list.map((t) => [t.id, t.canCancel]), [["j1", true], ["r1", false]]);

  const up = await bridge.uploadUrl({ url: "https://example.com/movie.mkv", filename: "Movie.mkv", deepClean: true });
  assert.deepEqual(up, { ok: true, jobId: "j99" });
  const upCall = calls.find((c) => c.url === "/api/transfers/url");
  assert.equal(upCall.init.headers["x-lumex-csrf"], "csrf-123");
  assert.deepEqual(JSON.parse(upCall.init.body), { url: "https://example.com/movie.mkv", filename: "Movie.mkv", deepClean: true });

  const cancelled = await bridge.cancelTransfer("j1");
  assert.deepEqual(cancelled, { ok: true });
  const cancelCall = calls.find((c) => c.url === "/api/transfers/cancel");
  assert.equal(cancelCall.init.headers["x-lumex-csrf"], "csrf-123");
  assert.deepEqual(JSON.parse(cancelCall.init.body), { jobId: "j1" });
});

test("view.js renders host and remote transfer rows with progress and Stop button only when cancellable", async () => {
  const view = await import(
    pathToFileURL(path.join(__dirname, "..", "src", "web-share", "app-ui", "view.js")).href
  );
  class Node {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.style = {};
      this.className = "";
      this._text = "";
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    append(...nodes) { for (const n of nodes) this.children.push(n); }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent || "").join(""); }
    all() { return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))]; }
  }
  const doc = {
    createElement: (t) => new Node(t),
    createElementNS: (_ns, t) => new Node(t),
  };

  const hostRow = view.buildTransferRow(doc, {
    id: "h1",
    title: "Arrival",
    filename: "Arrival.mkv",
    kind: "copyurl",
    status: "running",
    pct: 50,
    bytes: 500 * 1024 * 1024,
    totalBytes: 1000 * 1024 * 1024,
    speed: 20 * 1024 * 1024,
    eta: 25,
    canCancel: true,
  });
  assert.ok(hostRow.all().some((n) => n.dataset.cancelJob === "h1"), "host row has Stop button");
  assert.match(hostRow.textContent, /50%/);
  assert.match(hostRow.textContent, /25s left/);

  const remoteRow = view.buildTransferRow(doc, {
    id: "r1",
    title: "Dune",
    filename: "Dune.mkv",
    kind: "upload",
    status: "running",
    pct: 75,
    remote: true,
    deviceName: "Work Mac",
    canCancel: false,
  });
  assert.equal(remoteRow.all().some((n) => n.dataset.cancelJob), false, "remote row has no Stop button");
  assert.match(remoteRow.textContent, /Work Mac/);
});
