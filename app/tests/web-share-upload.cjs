// Web Share transfers (headless): legacy upload grants are ignored on every paired transport, and the
// retained administrator transfer logic is exercised in isolation with a simulated administrator.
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

const { WebSharePairing, hashDeviceSecret } = require(path.join(distMain, "web-share-pairing.js"));
const { WebShareTransferAdmin } = require(path.join(distMain, "web-share-transfer-admin.js"));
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

// ---------- 1. Legacy canUpload grants are ignored and scrubbed ----------

function legacyTrustData(deviceId, secret, extra = {}) {
  return {
    version: 1,
    hostId: HOST_ID,
    devices: [{
      deviceId,
      name: "Old MacBook",
      role: "player",
      tokenHash: hashDeviceSecret(HOST_ID, deviceId, secret),
      pairedAt: "2026-01-01T00:00:00.000Z",
      ...extra,
    }],
  };
}

test("legacy canUpload grants are ignored, scrubbed on load and never issued again", () => {
  const deviceId = "legacyDeviceAAAAAAAAAA";
  const secret = "s".repeat(43);
  const store = memoryStore(legacyTrustData(deviceId, secret, { canUpload: true }));
  const clock = makeClock();
  let changes = 0;
  const p = new WebSharePairing({ hostId: HOST_ID, store, now: clock.now, onChange: () => { changes += 1; } });

  // Revalidated on upgrade: rewritten once without the grant; the device itself stays trusted.
  assert.equal(store.saves, 1);
  assert.equal("canUpload" in store.data.devices[0], false);
  assert.equal(store.data.devices[0].deviceId, deviceId);
  const dev = p.authenticate(`v1.${deviceId}.${secret}`);
  assert.ok(dev);
  assert.equal(dev.canUpload, false);
  assert.equal(p.getDevice(deviceId).canUpload, false);
  assert.equal(p.listDevices()[0].canUpload, false);

  // No new grants: nothing stored, nothing announced.
  const savesBefore = store.saves;
  const changesBefore = changes;
  assert.equal(p.setDeviceCanUpload(deviceId, true), false);
  assert.equal(p.authenticate(`v1.${deviceId}.${secret}`, undefined).canUpload, false);
  assert.equal(store.saves, savesBefore);
  assert.equal(changes, changesBefore);
  assert.equal(JSON.stringify(store.data).includes("canUpload"), false);

  // A fresh pairing never carries a grant either.
  const code = p.issueCode().code;
  const paired = p.pair({ code, role: "player", deviceName: "New Laptop" }, "10.0.0.9");
  assert.equal(paired.ok, true);
  assert.equal(paired.device.canUpload, false);
  assert.equal(JSON.stringify(p.exportTrustData()).includes("canUpload"), false);

  // A clean store with no legacy grant is not rewritten on load.
  const clean = memoryStore(legacyTrustData("cleanDeviceBBBBBBBBBBB", secret));
  new WebSharePairing({ hostId: HOST_ID, store: clean, now: clock.now });
  assert.equal(clean.saves, 0);
});

// ---------- 2. Every paired transport is denied transfers before any callback ----------

test("transfer routes and events are denied on every paired transport before any job read or callback", async () => {
  const clock = makeClock();
  const deviceId = "legacyDeviceCCCCCCCCCC";
  const secret = "t".repeat(43);
  const store = memoryStore(legacyTrustData(deviceId, secret, { canUpload: true }));
  const pairing = new WebSharePairing({ hostId: HOST_ID, store, now: clock.now, ipMaxAttempts: 1000 });

  const counters = { list: 0, upload: 0, cancel: 0 };
  const state = await startWebShare({
    pagesDir,
    bindAddress: "127.0.0.1",
    port: 0,
    pairing,
    now: clock.now,
    heartbeatMs: 5000,
    transfersPollMs: 20,
    watchNetworkMs: false,
    async library() { return { movies: [], continueWatching: [] }; },
    async openMedia() { return { size: 0, contentType: "video/mp4", createStream: () => Readable.from([]) }; },
    async listTransfers() {
      counters.list += 1;
      return [{ id: "host1", title: "Secret Seeded Transfer", filename: "Distinctive-Transfer-Name.mkv", kind: "copyurl", status: "running", canCancel: true }];
    },
    async uploadUrl() { counters.upload += 1; return "job1"; },
    async cancelTransfer() { counters.cancel += 1; return { ok: true }; },
  });
  assert.equal(state.running, true, state.error);
  const { port } = state;

  // A device whose stored grant predates this release (its first request rotates the cookie).
  const legacyCookieRes = await request(port, { reqPath: "/api/session", headers: { Cookie: `lumex_device=v1.${deviceId}.${secret}` } });
  assert.equal(legacyCookieRes.status, 200);
  assert.equal(legacyCookieRes.json.paired, true);
  assert.equal(legacyCookieRes.json.canUpload, false);
  const rotated = legacyCookieRes.headers["set-cookie"]?.[0]?.split(";")[0] ?? `lumex_device=v1.${deviceId}.${secret}`;
  const legacy = { cookie: rotated, csrf: legacyCookieRes.json.csrfToken };

  const trusted = await pairDevice(port, "player", { name: "MacBook" });
  const remote = await pairDevice(port, "remote", { name: "Phone" });
  const guest = await pairDevice(port, "player", { name: "Guest", guest: true });
  // Attempted desktop grants are no-ops now.
  for (const dev of [trusted, remote, guest]) setWebShareDeviceUpload(dev.session.deviceId, true);
  setWebShareDeviceUpload(deviceId, true);

  // Native app client (TV): bearer credential.
  const code = getWebShareState().pairingCode;
  const appPair = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    headers: { Authorization: "Bearer new" },
    body: { code, role: "player", deviceName: "Living Room TV" },
  });
  assert.equal(appPair.status, 200, appPair.body.toString());
  assert.equal(appPair.json.session.canUpload, false);
  newWebSharePairingCode();
  const bearer = { Authorization: `Bearer ${appPair.json.credential}` };

  // Unpaired: still 401 everywhere.
  assert.equal((await request(port, { reqPath: "/api/transfers" })).status, 401);
  assert.equal((await request(port, { method: "POST", reqPath: "/api/transfers/url", body: { url: "https://example.com/a.mkv" } })).status, 401);
  assert.equal((await request(port, { method: "POST", reqPath: "/api/transfers/cancel", body: { jobId: "host1" } })).status, 401);

  const cookieDevices = [legacy, trusted, remote, guest];
  for (const dev of cookieDevices) {
    const sess = await request(port, { reqPath: "/api/session", headers: { Cookie: dev.cookie } });
    assert.equal(sess.json.canUpload, false);
    assert.equal((await request(port, { reqPath: "/api/transfers", headers: { Cookie: dev.cookie } })).status, 403);
    for (const [reqPath, body] of [["/api/transfers/url", { url: "https://example.com/a.mkv" }], ["/api/transfers/cancel", { jobId: "host1" }]]) {
      // Valid CSRF and body: denied on role.
      const ok = await request(port, { method: "POST", reqPath, headers: authed(dev), body });
      assert.equal(ok.status, 403);
      assert.deepEqual(ok.json, { error: "forbidden" });
      // No CSRF and a malformed body: still the same 403, so the role check runs before both.
      const raw = await request(port, { method: "POST", reqPath, headers: { Cookie: dev.cookie }, body: "{not json" });
      assert.equal(raw.status, 403);
      assert.deepEqual(raw.json, { error: "forbidden" });
    }
  }
  assert.equal((await request(port, { reqPath: "/api/transfers", headers: bearer })).status, 403);
  for (const [reqPath, body] of [["/api/transfers/url", { url: "https://example.com/a.mkv" }], ["/api/transfers/cancel", { jobId: "host1" }]]) {
    assert.equal((await request(port, { method: "POST", reqPath, headers: bearer, body })).status, 403);
  }

  // Event streams: no initial snapshot and no updates, but other events still arrive.
  const streams = [];
  for (const dev of cookieDevices) streams.push(await openSse(port, dev));
  const bearerSse = await new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({
      hostname: "127.0.0.1", port, path: "/api/events", method: "GET",
      headers: { Host: `127.0.0.1:${port}`, ...bearer, Accept: "text/event-stream" },
    }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => { for (const m of chunk.matchAll(/^event: (.*)$/gm)) events.push(m[1]); });
      res.on("error", () => {});
      resolve({ status: res.statusCode, events, close: () => req.destroy() });
    });
    req.on("error", reject);
    req.end();
  });
  try {
    for (const s of streams) assert.equal(s.status, 200);
    assert.equal(bearerSse.status, 200);
    notifyWebShareTransfersChanged();
    notifyWebShareTransfersChanged();
    broadcastWebShareLibraryChanged();
    for (const s of streams) await s.waitFor("library");
    await new Promise((r) => setTimeout(r, 120));
    for (const s of streams) {
      assert.equal(s.events.some((e) => e.event === "transfers"), false);
      assert.ok(!JSON.stringify(s.events).includes("Distinctive-Transfer-Name"));
    }
    assert.equal(bearerSse.events.includes("transfers"), false);
    assert.ok(bearerSse.events.includes("library"));
  } finally {
    for (const s of streams) s.close();
    bearerSse.close();
  }

  assert.deepEqual(counters, { list: 0, upload: 0, cancel: 0 }, "no job read or transfer callback for any paired client");
  assert.equal(JSON.stringify(store.data).includes("canUpload"), false);
  await stopWebShare({ silent: true });
});

// ---------- 2b. Retained admin transfer logic, exercised in isolation ----------

test("retained transfer admin logic works for a simulated administrator only", async () => {
  const counters = { list: 0, upload: [], cancel: [] };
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
    { id: "remote1", title: "Dune", filename: "Dune.mkv", kind: "upload", status: "running", pct: 70, remote: true, deviceName: "Studio Mac", canCancel: true },
  ];
  const feed = new WebShareTransferAdmin({
    async listTransfers() { counters.list += 1; return currentTransfers; },
    async uploadUrl(req) { counters.upload.push(req); return `job${counters.upload.length}`; },
    async cancelTransfer(jobId) {
      if (jobId === "remote1") return { ok: false, error: "forbidden" };
      if (jobId !== "host1") return { ok: false, error: "not_found" };
      counters.cancel.push(jobId);
      return { ok: true };
    },
  }, 30);

  // The production role (viewer) gets nothing and reads nothing.
  assert.deepEqual(await feed.list("viewer"), { status: 403, body: { error: "forbidden" } });
  assert.equal((await feed.upload("viewer", { url: "https://example.com/a.mkv" })).status, 403);
  assert.equal((await feed.cancel("viewer", { jobId: "host1" })).status, 403);
  assert.equal(feed.subscribe("viewer", { write() { throw new Error("must not write"); }, ended: false }), null);
  await feed.broadcast();
  assert.deepEqual(counters, { list: 0, upload: [], cancel: [] });

  // Simulated administrator: listing strips secrets and remote cancel rights.
  const listed = await feed.list("admin");
  assert.equal(listed.status, 200);
  const raw = JSON.stringify(listed.body);
  assert.ok(!raw.includes("secret-token.example") && !raw.includes("/Users/alice"));
  assert.equal(listed.body.transfers.length, 2);
  assert.equal(listed.body.transfers[0].canCancel, true);
  assert.equal(listed.body.transfers[1].remote, true);
  assert.equal(listed.body.transfers[1].deviceName, "Studio Mac");
  assert.equal(listed.body.transfers[1].canCancel, false);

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
    assert.equal((await feed.upload("admin", badBody)).status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
  assert.equal(counters.upload.length, 0);
  const up = await feed.upload("admin", { url: "https://cdn.example.com/film.mkv", filename: "Film (2024).mkv", deepClean: true });
  assert.deepEqual(up, { status: 200, body: { ok: true, jobId: "job1" } });
  assert.deepEqual(counters.upload[0], { url: "https://cdn.example.com/film.mkv", filename: "Film (2024).mkv", deepClean: true });

  assert.equal((await feed.cancel("admin", { jobId: "../bad" })).status, 400);
  const cancelRemote = await feed.cancel("admin", { jobId: "remote1" });
  assert.equal(cancelRemote.status, 403);
  assert.equal(cancelRemote.body.ok, false);
  assert.deepEqual(await feed.cancel("admin", { jobId: "host1" }), { status: 200, body: { ok: true } });
  assert.deepEqual(counters.cancel, ["host1"]);

  // Live events: initial snapshot, pushes and polling that stops once idle.
  const events = [];
  const sink = { ended: false, write(event, data) { events.push({ event, data }); } };
  const unsubscribe = feed.subscribe("admin", sink);
  assert.equal(typeof unsubscribe, "function");
  const waitFor = async (pred) => {
    for (let i = 0; i < 100; i += 1) {
      if (events.some(pred)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timeout");
  };
  await waitFor((e) => e.event === "transfers" && e.data.length === 2);
  assert.ok(!JSON.stringify(events).includes("secret-token.example"));
  currentTransfers = [{ id: "host1", title: "Arrival", filename: "Arrival.mkv", kind: "copyurl", status: "done", pct: 100, canCancel: false }];
  await feed.broadcast();
  await waitFor((e) => e.data[0]?.status === "done");
  const callsAtIdle = counters.list;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(counters.list, callsAtIdle, "polling stops once idle");
  unsubscribe();
  assert.equal(feed.subscriberCount, 0);
  await feed.broadcast();
  assert.equal(counters.list, callsAtIdle, "no reads without subscribers");
  feed.close();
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

test("desktop no longer advertises or forwards legacy per-device upload grants", () => {
  for (const file of ["renderer/sharing-page.js", "preload/index.ts", "main/ipc/sharing.ts"]) {
    const source = fs.readFileSync(path.join(__dirname, "../src", file), "utf8");
    assert.doesNotMatch(source, /setWebShareDeviceUpload|setDeviceUpload|Allow uploads/, file);
  }
});
