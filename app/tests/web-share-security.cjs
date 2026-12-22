// Web Sharing host server + pairing security tests (headless).
// Runs against compiled output: LUMEX_DIST_MAIN (dir containing web-share.js) or ../dist/main.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test, after } = require("node:test");

// A private build dir outside app/ cannot resolve app/node_modules (electron) on its own.
const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const pairingMod = require(path.join(distMain, "web-share-pairing.js"));
const ws = require(path.join(distMain, "web-share.js"));
const { WebSharePairing, hashDeviceSecret, parseCredential } = pairingMod;
const {
  startWebShare, stopWebShare, getWebShareState, revokeWebShareDevice, handleWebShareNetworkChange,
  isAllowedClient, isAllowedHost, parseByteRange, resolveStaticPath, sanitizeLibrary,
  isTailnetIpv4, normalizeWebShareClientIp,
} = ws;
const { normalizeClientIp: lanNormalizeClientIp } = require(path.join(distMain, "lan-network.js"));

const HOST_A = "hostAAAAAAAAAAAAAAAAAAAA";
const HOST_B = "hostBBBBBBBBBBBBBBBBBBBB";
const MEDIA = Buffer.alloc(1000);
for (let i = 0; i < MEDIA.length; i += 1) MEDIA[i] = i % 251;

// ---------- fixtures ----------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-test-"));
const pagesDir = path.join(tmpRoot, "pages");
fs.mkdirSync(path.join(pagesDir, "assets"), { recursive: true });
fs.writeFileSync(path.join(pagesDir, "app.html"), "<!doctype html><title>app</title>");
fs.writeFileSync(path.join(pagesDir, "player.html"), "<!doctype html><title>player</title>");
fs.writeFileSync(path.join(pagesDir, "remote.html"), "<!doctype html><title>remote</title>");
fs.writeFileSync(path.join(pagesDir, "assets", "app.js"), "console.log(1)");
fs.mkdirSync(path.join(pagesDir, "assets", "fonts"));
fs.writeFileSync(path.join(pagesDir, "assets", "fonts", "Inter.ttf"), "font");
fs.writeFileSync(path.join(pagesDir, "assets", ".hidden.js"), "secret");
fs.writeFileSync(path.join(tmpRoot, "secret.txt"), "TOP-SECRET");
try { fs.symlinkSync(path.join(tmpRoot, "secret.txt"), path.join(pagesDir, "assets", "link.js")); } catch { /* Windows w/o symlink rights */ }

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

const library = {
  movies: [
    { id: "movie1", title: "Fixture", playable: true, drivePath: "Movies/secret/Fixture.mp4", rcloneUrl: "http://127.0.0.1:5572/x" },
    { id: "movie2", title: "Locked MKV", playable: false },
  ],
  continueWatching: ["movie1", "ghost"],
};

let openMediaCalls = 0;
const progress = [];
async function startTestServer(extra = {}) {
  const clock = extra.clock || makeClock();
  const pairing = extra.pairing || new WebSharePairing({ now: clock.now, hostId: HOST_A, store: memoryStore(), ipMaxAttempts: 1000 });
  const state = await startWebShare({
    pagesDir,
    bindAddress: "127.0.0.1",
    port: 0,
    pairing,
    now: clock.now,
    heartbeatMs: 30,
    watchNetworkMs: false,
    async library() { return library; },
    async openMedia(id) {
      openMediaCalls += 1;
      if (id !== "movie1") return null;
      return {
        size: MEDIA.length,
        contentType: "video/mp4",
        createStream: (start, end) => Readable.from([MEDIA.subarray(start, end + 1)]),
      };
    },
    streaming: {
      hls: async () => ({ contentType: "video/mp4", body: Buffer.from("segment") }),
      subtitle: async () => null,
    },
    onProgress(movieId, pos, dur) { progress.push({ movieId, pos, dur }); },
    ...extra.opts,
  });
  assert.equal(state.running, true, state.error);
  return { port: state.port, pairing, clock, state };
}

function request(port, { method = "GET", reqPath = "/", headers = {}, body, host, address = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({
      hostname: address,
      port,
      path: reqPath,
      method,
      headers: {
        Host: host ?? `${address}:${port}`,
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
    method: "POST", reqPath: "/api/pair", headers: { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
    body: { code, role, deviceName: name, guest },
  });
  assert.equal(res.status, 200, res.body.toString());
  const setCookie = res.headers["set-cookie"][0];
  const cookie = setCookie.split(";")[0];
  // New code for the next device (codes are single use).
  ws.newWebSharePairingCode();
  return { cookie, setCookie, session: res.json.session, csrf: res.json.session.csrfToken };
}

/** A per-stream token for this player and movie, and a helper that prefixes paths with it. */
async function streamToken(port, dev, movieId = "movie1") {
  const res = await request(port, { reqPath: `/api/stream/${movieId}`, headers: { Cookie: dev.cookie } });
  assert.equal(res.status, 200, res.body.toString());
  assert.equal(res.headers["cache-control"], "no-store");
  return res.json.token;
}

/** An app client (TV): bearer credential and standalone stream tokens. Original files are for these only. */
async function pairApp(port) {
  const res = await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { Origin: "null", Authorization: "Bearer new" },
    body: { code: getWebShareState().pairingCode, role: "player", deviceName: "TV" },
  });
  assert.equal(res.status, 200, res.body.toString());
  ws.newWebSharePairingCode();
  const headers = { Authorization: `Bearer ${res.json.credential}` };
  return {
    session: res.json.session, headers,
    async token(movieId = "movie1") {
      const answer = await request(port, { reqPath: `/api/stream/${movieId}`, headers });
      assert.equal(answer.status, 200, answer.body.toString());
      return answer.json.token;
    },
  };
}

function authed(dev, extra = {}) {
  return { Cookie: dev.cookie, "x-lumex-csrf": dev.csrf, ...extra };
}

function openSse(port, dev) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({
      hostname: "127.0.0.1", port, path: "/api/events", method: "GET",
      headers: { Host: `127.0.0.1:${port}`, Cookie: dev.cookie, Accept: "text/event-stream" },
    }, (res) => {
      let buf = "";
      const waiters = [];
      const stream = {
        status: res.statusCode, events, req, ended: false,
        endedPromise: new Promise((r) => res.on("end", () => { stream.ended = true; r(); })),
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
          if (block.startsWith(":")) { events.push({ event: "heartbeat" }); continue; }
          const ev = /^event: (.*)$/m.exec(block);
          const data = /^data: (.*)$/m.exec(block);
          if (!ev) continue;
          const e = { event: ev[1], data: data ? JSON.parse(data[1]) : undefined };
          events.push(e);
          for (const w of waiters.splice(0)) {
            if (w.name === e.event && w.pred(e.data)) w.resolve(e); else waiters.push(w);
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

// ---------- pairing unit tests ----------

test("pairing codes are 6 random digits, consumed on success, and reuse fails", () => {
  const clock = makeClock();
  const p = new WebSharePairing({ now: clock.now, hostId: HOST_A });
  const { code } = p.issueCode();
  assert.match(code, /^\d{6}$/);
  const ok = p.pair({ code, role: "player", deviceName: "Mac" }, "192.168.1.5");
  assert.equal(ok.ok, true);
  const reused = p.pair({ code, role: "player", deviceName: "Mac" }, "192.168.1.5");
  assert.deepEqual(reused, { ok: false, error: "expired" });
});

test("wrong and expired codes are rejected", () => {
  const clock = makeClock();
  const p = new WebSharePairing({ now: clock.now, hostId: HOST_A });
  const { code } = p.issueCode();
  const wrong = code === "000000" ? "000001" : "000000";
  assert.deepEqual(p.pair({ code: wrong, role: "remote", deviceName: "Phone" }, "10.0.0.2"), { ok: false, error: "invalid_code" });
  assert.deepEqual(p.pair({ code: "12ab56", role: "remote", deviceName: "Phone" }, "10.0.0.2"), { ok: false, error: "bad_request" });
  assert.deepEqual(p.pair({ code, role: "admin", deviceName: "Phone" }, "10.0.0.2"), { ok: false, error: "bad_request" });
  clock.advance(5 * 60_000);
  assert.deepEqual(p.pair({ code, role: "remote", deviceName: "Phone" }, "10.0.0.2"), { ok: false, error: "expired" });
  assert.equal(p.getActiveCode(), null);
});

test("code is invalidated after PAIRING_MAX_FAILED_ATTEMPTS failures", () => {
  const p = new WebSharePairing({ hostId: HOST_A });
  const { code } = p.issueCode();
  const wrong = code === "999999" ? "999998" : "999999";
  for (let i = 0; i < 5; i += 1) {
    assert.equal(p.pair({ code: wrong, role: "remote", deviceName: "x" }, `10.0.0.${i + 1}`).error, "invalid_code");
  }
  assert.equal(p.getActiveCode(), null);
  assert.deepEqual(p.pair({ code, role: "remote", deviceName: "x" }, "10.0.0.9"), { ok: false, error: "expired" });
});

test("pairing attempts are throttled per IP with a sliding window", () => {
  const clock = makeClock();
  const p = new WebSharePairing({ now: clock.now, hostId: HOST_A, ipMaxAttempts: 3, ipWindowMs: 60_000, maxFailedAttempts: 100 });
  p.issueCode();
  for (let i = 0; i < 3; i += 1) p.pair({ code: "abc", role: "remote", deviceName: "x" }, "192.168.0.50");
  const { code } = p.issueCode();
  assert.deepEqual(p.pair({ code, role: "remote", deviceName: "x" }, "192.168.0.50"), { ok: false, error: "rate_limited" });
  // A rate-limited attempt does not consume the code; another IP can still pair.
  assert.equal(p.pair({ code, role: "remote", deviceName: "x" }, "192.168.0.51").ok, true);
  clock.advance(60_001);
  assert.equal(p.isRateLimited("192.168.0.50"), false);
});

test("only a SHA-256 hash of the device secret is stored; guests are never persisted", () => {
  const store = memoryStore();
  const p = new WebSharePairing({ hostId: HOST_A, store });
  const r1 = p.pair({ code: p.issueCode().code, role: "player", deviceName: "Mac" }, "10.0.0.2");
  const r2 = p.pair({ code: p.issueCode().code, role: "remote", deviceName: "Guest phone", guest: true }, "10.0.0.3");
  assert.equal(r1.ok && r2.ok, true);
  const { deviceId, secret } = parseCredential(r1.credential);
  assert.equal(Buffer.from(secret, "base64url").length, 32);
  const saved = JSON.stringify(store.data);
  assert.ok(!saved.includes(secret), "secret must not be persisted");
  assert.equal(store.data.hostId, HOST_A);
  assert.equal(store.data.devices.length, 1);
  assert.equal(store.data.devices[0].tokenHash, hashDeviceSecret(HOST_A, deviceId, secret));
  assert.match(store.data.devices[0].tokenHash, /^[0-9a-f]{64}$/);
  // Role is bound to the credential.
  assert.equal(p.authenticate(r1.credential).role, "player");
  assert.equal(p.authenticate(r2.credential).guest, true);
  // Tampered secret fails.
  const tampered = r1.credential.slice(0, -1) + (r1.credential.endsWith("A") ? "B" : "A");
  assert.equal(p.authenticate(tampered), null);
  // Reload from store: trusted survives, guest does not.
  const reloaded = new WebSharePairing({ store });
  assert.equal(reloaded.hostId, HOST_A);
  assert.equal(reloaded.authenticate(r1.credential).deviceId, deviceId);
  assert.equal(reloaded.authenticate(r2.credential), null);
});

test("pairing again from the same browser replaces its old entry instead of adding one", () => {
  const store = memoryStore();
  const p = new WebSharePairing({ hostId: HOST_A, store });
  const revoked = [];
  p.onRevoke((id) => revoked.push(id));
  const pairAs = (name, ip, extra = {}, prev) =>
    p.pair({ code: p.issueCode().code, role: "player", deviceName: name, ...extra }, ip, prev);

  // Same name from the same IP (cookie lost): replaced.
  const first = pairAs("MacBook", "10.0.0.2");
  const second = pairAs("MacBook", "10.0.0.2");
  assert.equal(p.listDevices().length, 1);
  assert.equal(p.authenticate(first.credential), null);
  assert.deepEqual(revoked, [first.device.deviceId]);
  assert.equal(store.data.devices.length, 1);
  assert.equal(store.data.devices[0].lastIp, "10.0.0.2");

  // A different machine with the default name, or the same name on another IP, is kept.
  const other = pairAs("MacBook", "10.0.0.3");
  assert.equal(p.listDevices().length, 2);

  // The browser's existing cookie is replaced even under a new name and role.
  const renamed = p.pair({ code: p.issueCode().code, role: "remote", deviceName: "Phone" }, "10.0.0.9", second.credential);
  assert.equal(renamed.ok, true);
  assert.equal(p.authenticate(second.credential), null);
  assert.deepEqual(p.listDevices().map((d) => d.deviceId).sort(), [other.device.deviceId, renamed.device.deviceId].sort());

  // A forged previous credential replaces nothing.
  const forged = `v1.${other.device.deviceId}.${"A".repeat(43)}`;
  pairAs("Laptop", "10.0.0.20", {}, forged);
  assert.ok(p.getDevice(other.device.deviceId));

  // Guests never replace trusted devices (and vice versa).
  pairAs("MacBook", "10.0.0.3", { guest: true });
  assert.ok(p.getDevice(other.device.deviceId));

  // lastIp follows the device as it is seen, and survives a reload.
  p.authenticate(renamed.credential, "10.0.0.10");
  const reloaded = new WebSharePairing({ store });
  reloaded.pair({ code: reloaded.issueCode().code, role: "remote", deviceName: "phone" }, "10.0.0.10");
  assert.equal(reloaded.getDevice(renamed.device.deviceId), null);
});

test("a different host id cannot use a stored credential", () => {
  const store = memoryStore();
  const a = new WebSharePairing({ hostId: HOST_A, store });
  const r = a.pair({ code: a.issueCode().code, role: "player", deviceName: "Mac" }, "10.0.0.2");
  const copied = JSON.parse(JSON.stringify(store.data));
  // Same records loaded under another host identity are discarded.
  const b = new WebSharePairing({ hostId: HOST_B, store: memoryStore(copied) });
  assert.equal(b.authenticate(r.credential), null);
  assert.equal(b.listDevices().length, 0);
  // Even if the records were forced in, the hash is bound to the host id.
  const { deviceId, secret } = parseCredential(r.credential);
  assert.notEqual(hashDeviceSecret(HOST_B, deviceId, secret), copied.devices[0].tokenHash);
  // CSRF tokens are host-bound too.
  assert.notEqual(a.csrfTokenFor(r.credential), b.csrfTokenFor(r.credential));
});

test("trusted secrets rotate once per sharing session, with a short grace for the old one", () => {
  const store = memoryStore();
  const clock = makeClock();
  const p = new WebSharePairing({ hostId: HOST_A, store, now: clock.now });
  const paired = p.pair({ code: p.issueCode().code, role: "player", deviceName: "TV" }, "10.0.0.2");
  const guest = p.pair({ code: p.issueCode().code, role: "remote", deviceName: "Guest", guest: true }, "10.0.0.3");
  const csrf = p.csrfTokenFor(paired.credential);
  // Same session as pairing: no rotation.
  let issued = null;
  assert.ok(p.authenticate(paired.credential, "10.0.0.2", (c) => { issued = c; }));
  assert.equal(issued, null);

  p.beginSession();
  assert.ok(p.authenticate(paired.credential, "10.0.0.2", (c) => { issued = c; }));
  assert.ok(issued && issued !== paired.credential, "a new credential is issued in a new session");
  const { deviceId, secret } = parseCredential(issued);
  assert.equal(deviceId, parseCredential(paired.credential).deviceId, "the device keeps its id");
  assert.equal(store.data.devices[0].tokenHash, hashDeviceSecret(HOST_A, deviceId, secret), "the new hash is persisted at once");
  assert.ok(!JSON.stringify(store.data).includes(secret));
  assert.equal(p.csrfTokenFor(issued), csrf, "CSRF stays the same so open pages keep working");

  // In-flight requests with the old cookie still pass during the grace period and get the new cookie again.
  let again = null;
  assert.ok(p.authenticate(paired.credential, "10.0.0.2", (c) => { again = c; }));
  assert.equal(again, issued);
  // The new credential does not rotate again in this session.
  let third = null;
  assert.ok(p.authenticate(issued, "10.0.0.2", (c) => { third = c; }));
  assert.equal(third, null);
  clock.advance(ws.STREAM_TOKEN_IDLE_MS); // well past the 2 minute grace
  assert.equal(p.authenticate(paired.credential), null, "the old secret stops working after the grace period");
  assert.ok(p.authenticate(issued));

  // Guests are per session anyway and never rotate.
  let guestIssued = null;
  assert.ok(p.authenticate(guest.credential, "10.0.0.3", (c) => { guestIssued = c; }));
  assert.equal(guestIssued, null);

  // A restart (reload from the store) rotates on first use too.
  const reloaded = new WebSharePairing({ store, now: clock.now });
  let afterRestart = null;
  assert.ok(reloaded.authenticate(issued, "10.0.0.2", (c) => { afterRestart = c; }));
  assert.ok(afterRestart && afterRestart !== issued);
});

test("a copied cookie stops working once the real device connects in a new session", () => {
  const clock = makeClock();
  const p = new WebSharePairing({ hostId: HOST_A, store: memoryStore(), now: clock.now });
  const paired = p.pair({ code: p.issueCode().code, role: "player", deviceName: "TV" }, "10.0.0.2");
  const copied = paired.credential;
  p.beginSession();
  let fresh = null;
  p.authenticate(paired.credential, "10.0.0.2", (c) => { fresh = c; });
  clock.advance(3 * 60_000);
  assert.equal(p.authenticate(copied, "10.0.0.9"), null);
  assert.ok(p.authenticate(fresh, "10.0.0.2"));
});

test("revoke and dropGuests notify listeners", () => {
  const p = new WebSharePairing({ hostId: HOST_A });
  const g = p.pair({ code: p.issueCode().code, role: "remote", deviceName: "g", guest: true }, "10.0.0.2");
  const t = p.pair({ code: p.issueCode().code, role: "remote", deviceName: "t" }, "10.0.0.2");
  const revoked = [];
  p.onRevoke((id) => revoked.push(id));
  assert.deepEqual(p.dropGuests(), [g.device.deviceId]);
  assert.equal(p.revoke(t.device.deviceId), true);
  assert.deepEqual(revoked, [g.device.deviceId, t.device.deviceId]);
  assert.equal(p.listDevices().length, 0);
});

// ---------- pure server checks ----------

test("only RFC 1918, loopback and Tailscale IPv4 clients are allowed", () => {
  for (const ip of [
    "192.168.1.20", "10.1.2.3", "172.16.0.1", "172.31.255.255", "::ffff:192.168.0.2", "127.0.0.1",
    "100.64.0.1", "100.108.87.46", "100.127.255.254", "::ffff:100.120.241.109",
  ]) {
    assert.equal(isAllowedClient(ip), true, ip);
  }
  for (const ip of [
    "8.8.8.8", "::ffff:8.8.8.8", "100.63.255.255", "100.128.0.1", "100.064.0.1", "169.254.1.1", "172.32.0.1",
    "::1", "fd00::1", "fd7a:115c:a1e0::1", "", undefined,
  ]) {
    assert.equal(isAllowedClient(ip), false, String(ip));
  }
  assert.equal(normalizeWebShareClientIp("::ffff:100.108.87.46"), "100.108.87.46");
});

test("Tailscale peers are a Web Sharing allowance only: the shared LAN check (DLNA) still rejects them", () => {
  assert.equal(lanNormalizeClientIp("100.108.87.46"), null);
  assert.equal(lanNormalizeClientIp("::ffff:100.64.0.1"), null);
  assert.equal(isTailnetIpv4("100.108.87.46"), true);
  assert.equal(isTailnetIpv4("192.168.1.20"), false);
});

test("Host header allowlist defends against DNS rebinding", () => {
  assert.equal(isAllowedHost("192.168.1.20:47100", "192.168.1.20", 47100), true);
  assert.equal(isAllowedHost("lumex.local:47100", "192.168.1.20", 47100), true);
  assert.equal(isAllowedHost("LOCALHOST:47100", "192.168.1.20", 47100), true);
  assert.equal(isAllowedHost("lumex.local", "192.168.1.20", 80), true);
  assert.equal(isAllowedHost("lumex.local", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost("evil.example:47100", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost("192.168.1.21:47100", "192.168.1.20", 47100), false);
  // Loopback (proxy) + direct LAN listener: both bound IPs and the custom domain, nothing else.
  const both = ["127.0.0.1", "192.168.1.20"];
  assert.equal(isAllowedHost("192.168.1.20:47100", both, 47100, "lumex.example.com"), true);
  assert.equal(isAllowedHost("127.0.0.1:47100", both, 47100, "lumex.example.com"), true);
  assert.equal(isAllowedHost("lumex.example.com", both, 47100, "lumex.example.com"), true);
  assert.equal(isAllowedHost("localhost:47100", both, 47100, "lumex.example.com"), true);
  assert.equal(isAllowedHost("lumex.local:47100", both, 47100, "lumex.example.com"), true);
  assert.equal(isAllowedHost("192.168.1.20:47101", both, 47100, "lumex.example.com"), false);
  assert.equal(isAllowedHost("192.168.1.21:47100", both, 47100, "lumex.example.com"), false);
  assert.equal(isAllowedHost("evil.example.com", both, 47100, "lumex.example.com"), false);
  assert.equal(isAllowedHost("lumex.example.com.evil.com", both, 47100, "lumex.example.com"), false);
  assert.equal(isAllowedHost("a.b.local:47100", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost("[::1]:47100", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost(undefined, "192.168.1.20", 47100), false);
});

test("byte range parsing edge cases", () => {
  assert.deepEqual(parseByteRange(undefined, 1000), { type: "full" });
  assert.deepEqual(parseByteRange("bytes=0-9", 1000), { type: "partial", start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=990-", 1000), { type: "partial", start: 990, end: 999 });
  assert.deepEqual(parseByteRange("bytes=500-5000", 1000), { type: "partial", start: 500, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-100", 1000), { type: "partial", start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-5000", 1000), { type: "partial", start: 0, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-0", 1000), { type: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=1000-", 1000), { type: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=0-", 0), { type: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=99999999999999999999-", 1000), { type: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=9-0", 1000), { type: "full" });
  assert.deepEqual(parseByteRange("bytes=0-1,5-6", 1000), { type: "full" });
  assert.deepEqual(parseByteRange("items=0-1", 1000), { type: "full" });
  assert.deepEqual(parseByteRange("bytes=-", 1000), { type: "full" });
});

test("static path resolution rejects traversal", () => {
  const root = "/srv/pages";
  assert.equal(resolveStaticPath(root, "assets/app.js"), path.resolve(root, "assets/app.js"));
  for (const bad of ["../x", "assets/../../x", "assets/..%2f..%2fx", "assets/%2e%2e/x", "assets/.env", "assets//x", "assets/a%5c..%5cx", "assets/%00", "assets/c:x", "%E0%A4%A"]) {
    assert.equal(resolveStaticPath(root, bad), null, bad);
  }
});

test("library output is whitelisted to contract fields", () => {
  const out = sanitizeLibrary({
    movies: [
      { id: "m1", title: "A", playable: true, drivePath: "x", posterUrl: "http://127.0.0.1:5572/poster" },
      { id: "../etc", title: "bad", playable: true },
      { id: "m2", title: "B", playable: true, posterUrl: "/api/poster/m2" },
    ],
    continueWatching: ["m1", "../etc", "zzz"],
    watchlist: ["m2", "m2", "zzz", 5],
  });
  assert.deepEqual(out, {
    movies: [{ id: "m1", title: "A", playable: true }, { id: "m2", title: "B", playable: true, posterUrl: "/api/poster/m2" }],
    continueWatching: ["m1"],
    watchlist: ["m2"],
  });
  const flags = sanitizeLibrary({ movies: [{ id: "m1", title: "A", playable: true, inWatchlist: true, favorite: true }, { id: "m2", title: "B", playable: true, inWatchlist: "yes" }], continueWatching: [] });
  assert.equal(flags.movies[0].inWatchlist, true);
  assert.equal(flags.movies[0].favorite, true);
  assert.equal(flags.movies[1].inWatchlist, undefined);
});

test("library home shelves keep only known movies and clean titles", () => {
  const out = sanitizeLibrary({
    movies: [{ id: "m1", title: "A", playable: true }, { id: "m2", title: "B", playable: true }],
    continueWatching: [],
    homeShelves: [
      { id: "tonight", title: "Short enough\u0000 for tonight", movieIds: ["m2", "m1", "m2", "zzz", 7] },
      { id: "Bad Id", title: "X", movieIds: ["m1"] },
      { id: "random", title: "Random", movieIds: ["zzz"] },
      { id: "rated", title: "", movieIds: ["m1"] },
    ],
  });
  assert.deepEqual(out.homeShelves, [{ id: "tonight", title: "Short enough  for tonight", movieIds: ["m2", "m1"] }]);
  assert.equal("homeShelves" in sanitizeLibrary({ movies: [], continueWatching: [], homeShelves: [] }), false);
});

// ---------- HTTP server ----------

test("HTTP: headers, host, method, CSRF, body and role enforcement", async (t) => {
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));

  // Security headers on every response, including errors.
  for (const res of [
    await request(port, { reqPath: "/" }),
    await request(port, { reqPath: "/nope" }),
    await request(port, { reqPath: "/", host: "evil.example" }),
  ]) {
    assert.match(res.headers["content-security-policy"], /default-src 'none'/);
    assert.match(res.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
  }

  assert.equal((await request(port, { reqPath: "/api/session", host: "attacker.example:" + port })).status, 421);
  assert.equal((await request(port, { reqPath: "/api/session", host: "127.0.0.1:1" })).status, 421);
  assert.equal((await request(port, { reqPath: "/api/session", host: `lumex.local:${port}` })).status, 200);
  assert.equal((await request(port, { method: "PUT", reqPath: "/api/session" })).status, 405);
  assert.equal((await request(port, { method: "OPTIONS", reqPath: "/api/pair" })).status, 405);
  assert.equal((await request(port, { method: "DELETE", reqPath: "/" })).status, 405);

  const unpaired = await request(port, { reqPath: "/api/session" });
  assert.deepEqual(unpaired.json, { paired: false, hostName: "Lumex" });
  assert.equal((await request(port, { reqPath: "/api/library" })).status, 401);
  assert.equal((await request(port, { reqPath: "/media/movie1" })).status, 401);
  assert.equal((await request(port, { reqPath: "/api/events" })).status, 401);
  // The home page is the landing page for unpaired browsers too (pairing is a popup on it).
  const landing = await request(port, { reqPath: "/" });
  assert.equal(landing.status, 200);
  assert.match(landing.body.toString(), /<title>app<\/title>/);
  assert.match((await request(port, { reqPath: "/?role=player" })).body.toString(), /<title>app<\/title>/);

  // Pair (pre-session, no CSRF token yet): must be JSON and same-origin.
  const code = getWebShareState().pairingCode;
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { "Sec-Fetch-Site": "cross-site" }, body: { code, role: "player", deviceName: "x" },
  })).status, 403);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { "x-lumex-csrf": "1", "Content-Type": "text/plain" }, body: "code=1",
  })).status, 415);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { "x-lumex-csrf": "1", Origin: "http://evil.example" },
    body: { code, role: "player", deviceName: "x" },
  })).status, 403);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { "x-lumex-csrf": "1" }, body: { pad: "x".repeat(20_000) },
  })).status, 413);
  assert.equal(getWebShareState().pairingCode, code, "rejected requests do not burn the code");

  const player = await pairDevice(port, "player", { name: "MacBook" });
  assert.match(player.setCookie, /HttpOnly/);
  assert.match(player.setCookie, /SameSite=Strict/);
  assert.match(player.setCookie, /Path=\//);
  assert.match(player.setCookie, /Max-Age=\d+/);
  const remote = await pairDevice(port, "remote", { name: "Phone" });
  const player2 = await pairDevice(port, "player", { name: "Bedroom" });

  // Session reflects role and csrf.
  const s = await request(port, { reqPath: "/api/session", headers: { Cookie: remote.cookie } });
  assert.equal(s.json.role, "remote");
  assert.equal(s.json.csrfToken, remote.csrf);

  // Library never leaks Drive paths / rclone URLs.
  const lib = await request(port, { reqPath: "/api/library", headers: { Cookie: remote.cookie } });
  assert.equal(lib.status, 200);
  assert.ok(!lib.body.toString().includes("drivePath") && !lib.body.toString().includes("5572"));
  assert.deepEqual(lib.json.continueWatching, ["movie1"]);

  // Pages by role.
  const playerPage = await request(port, { reqPath: "/player", headers: { Cookie: player.cookie } });
  assert.equal(playerPage.status, 200);
  // Only /player may be framed, and only by the home page on the same origin (Play opens it in a fullscreen frame).
  assert.match(playerPage.headers["content-security-policy"], /frame-ancestors 'self'/);
  assert.doesNotMatch(playerPage.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(playerPage.headers["x-frame-options"], "SAMEORIGIN");
  const homePage = await request(port, { reqPath: "/", headers: { Cookie: player.cookie } });
  assert.match(homePage.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.match(homePage.headers["content-security-policy"], /frame-src 'self'/);
  assert.equal(homePage.headers["x-frame-options"], "DENY");
  assert.equal((await request(port, { reqPath: "/player", headers: { Cookie: remote.cookie } })).status, 403);
  assert.equal((await request(port, { reqPath: "/remote", headers: { Cookie: player.cookie } })).status, 403);
  const redirect = await request(port, { reqPath: "/remote" });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "/?role=remote");
  // The home page is a Player's resting screen; only a paired Remote is sent on to its own page.
  const playerHome = await request(port, { reqPath: "/?role=player", headers: { Cookie: player.cookie } });
  assert.equal(playerHome.status, 200);
  assert.match(playerHome.body.toString(), /<title>app<\/title>/);
  const remoteHome = await request(port, { reqPath: "/?role=remote", headers: { Cookie: remote.cookie } });
  assert.equal(remoteHome.status, 302);
  assert.equal(remoteHome.headers.location, "/remote");

  // CSRF: missing / wrong -> 403.
  const cmd = { type: "pause", screenId: player.session.deviceId };
  assert.equal((await request(port, { method: "POST", reqPath: "/api/command", headers: { Cookie: remote.cookie }, body: cmd })).status, 403);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: { Cookie: remote.cookie, "x-lumex-csrf": player.csrf }, body: cmd,
  })).status, 403);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: { Cookie: remote.cookie, "x-lumex-csrf": remote.csrf, "Sec-Fetch-Site": "cross-site" }, body: cmd,
  })).status, 403);

  // Remote cannot GET media; player can.
  assert.equal((await request(port, { reqPath: "/media/movie1", headers: { Cookie: remote.cookie } })).status, 403);
  assert.equal((await request(port, { reqPath: "/media/movie1", headers: { Cookie: player.cookie } })).status, 403, "media needs a stream token");
  const playerToken = await streamToken(port, player);
  assert.equal((await request(port, { reqPath: `/s/${playerToken}/media/movie1`, headers: { Cookie: remote.cookie } })).status, 403);
  assert.equal((await request(port, { reqPath: `/s/${playerToken}/media/movie1`, headers: { Cookie: player.cookie } })).status, 403, "browsers never get original files");
  assert.equal((await request(port, { reqPath: `/s/${playerToken}/file/movie1`, headers: { Cookie: player.cookie } })).status, 403);

  // Player cannot command another screen, but may command itself; remote targets need a player id.
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: authed(player), body: { type: "pause", screenId: player2.session.deviceId },
  })).status, 403);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: authed(remote), body: { type: "pause", screenId: remote.session.deviceId },
  })).status, 403);
  // Offline screen -> 409.
  assert.equal((await request(port, { method: "POST", reqPath: "/api/command", headers: authed(remote), body: cmd })).status, 409);
  // Malformed commands.
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: authed(remote), body: { type: "volume", screenId: player.session.deviceId, level: 2 },
  })).status, 400);
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: authed(remote), body: "{not json",
  })).status, 400);
  // Remote cannot post player state.
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/state", headers: authed(remote),
    body: { sessionSeq: 1, status: "playing", positionSec: 1, volume: 1, muted: false },
  })).status, 403);
});

test("HTTP: static pages are traversal-safe", async (t) => {
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const ok = await request(port, { reqPath: "/assets/app.js" });
  assert.equal(ok.status, 200);
  assert.match(ok.headers["content-type"], /javascript/);
  assert.equal((await request(port, { reqPath: "/assets/fonts/Inter.ttf" })).headers["content-type"], "font/ttf");
  assert.equal((await request(port, { reqPath: "/assets/app.js", headers: { Cookie: "lumex_device=garbage" } })).status, 200);
  for (const p of [
    "/assets/../secret.txt", "/assets/..%2fsecret.txt", "/assets/..%2f..%2fsecret.txt", "/assets/%2e%2e/secret.txt",
    "/assets/.hidden.js", "/assets/link.js", "/assets/..%5csecret.txt", "/../secret.txt", "/assets/",
  ]) {
    const res = await request(port, { reqPath: p });
    assert.notEqual(res.status, 200, p);
    assert.ok(!res.body.toString().includes("TOP-SECRET"), p);
  }
});

test("HTTP: Home Screen manifest and icons are served to unpaired browsers", async (t) => {
  // Manifest fetches carry no cookies, so they must work before (and without) pairing.
  const srcAssets = path.join(__dirname, "..", "src", "web-share", "assets");
  fs.mkdirSync(path.join(pagesDir, "assets", "icons"), { recursive: true });
  fs.copyFileSync(path.join(srcAssets, "manifest.webmanifest"), path.join(pagesDir, "assets", "manifest.webmanifest"));
  const manifest = JSON.parse(fs.readFileSync(path.join(srcAssets, "manifest.webmanifest"), "utf8"));
  for (const icon of manifest.icons) {
    fs.copyFileSync(path.join(srcAssets, icon.src.slice("/assets/".length)), path.join(pagesDir, icon.src.slice(1)));
  }
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const res = await request(port, { reqPath: "/assets/manifest.webmanifest" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "application/manifest+json");
  assert.equal(JSON.parse(res.body.toString()).start_url, "/");
  for (const icon of manifest.icons) {
    const iconRes = await request(port, { reqPath: icon.src });
    assert.equal(iconRes.status, 200, icon.src);
    assert.equal(iconRes.headers["content-type"], "image/png", icon.src);
  }
  // The CSP lets the page load its own manifest.
  const page = await request(port, { reqPath: "/" });
  assert.match(page.headers["content-security-policy"], /manifest-src 'self'/);
});

test("HTTP: media byte ranges", async (t) => {
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const player = await pairApp(port);
  const token = await player.token();
  const get = (range, method = "GET", id = "movie1") => request(port, {
    method, reqPath: `/s/${token}/media/${id}`, headers: { ...player.headers, ...(range ? { Range: range } : {}) },
  });

  const full = await get();
  assert.equal(full.status, 200);
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert.equal(full.headers["content-type"], "video/mp4");
  assert.ok(full.body.equals(MEDIA));

  const r = await get("bytes=10-19");
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 10-19/1000");
  assert.ok(r.body.equals(MEDIA.subarray(10, 20)));

  const suffix = await get("bytes=-5");
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers["content-range"], "bytes 995-999/1000");
  assert.ok(suffix.body.equals(MEDIA.subarray(995)));

  const open = await get("bytes=998-");
  assert.equal(open.headers["content-range"], "bytes 998-999/1000");

  for (const bad of ["bytes=1000-", "bytes=-0", "bytes=5000-6000"]) {
    const res = await get(bad);
    assert.equal(res.status, 416, bad);
    assert.equal(res.headers["content-range"], "bytes */1000");
  }

  const head = await get("bytes=0-99", "HEAD");
  assert.equal(head.status, 206);
  assert.equal(head.headers["content-length"], "100");
  assert.equal(head.body.length, 0);

  // Access is rechecked per request through openMedia.
  const before = openMediaCalls;
  await get("bytes=0-0");
  await get("bytes=1-1");
  assert.equal(openMediaCalls, before + 2);
  assert.equal((await get(undefined, "GET", "movie2")).status, 403, "a token is bound to its movie");
  assert.equal((await request(port, { reqPath: "/api/stream/movie2", headers: player.headers })).status, 404, "no token for unplayable movies");
  assert.equal((await get(undefined, "GET", "..%2Fsecret")).status, 404);

  // The host Sharing dashboard counts media body bytes per paired device (HEAD and 416s send none).
  const { sharingActivity } = require(path.join(distMain, "sharing-activity.js"));
  const web = sharingActivity.snapshot().filter((c) => c.source === "web");
  assert.equal(web.length, 1);
  assert.equal(web[0].bytesSent, 1000 + 10 + 5 + 2 + 1 + 1);
  assert.equal(web[0].movieId, "movie1");
  assert.equal(web[0].delivery, "direct");
});

test("HTTP: stream tokens and remote Play use the current narrow movie check", async (t) => {
  let allowed = true;
  let libraryCalls = 0;
  const { port } = await startTestServer({ opts: {
    async library() { libraryCalls += 1; return library; },
    async isMoviePlayable(id) {
      if (id === "broken") throw new Error("lookup failed");
      return allowed && id === "movie1";
    },
  } });
  t.after(() => stopWebShare({ silent: true }));
  const player = await pairDevice(port, "player");
  const remote = await pairDevice(port, "remote");
  const events = await openSse(port, player);
  const issue = (id) => request(port, { reqPath: `/api/stream/${id}`, headers: { Cookie: player.cookie } });
  const play = (id) => request(port, {
    method: "POST", reqPath: "/api/command", headers: authed(remote),
    body: { type: "play", screenId: player.session.deviceId, movieId: id },
  });

  assert.equal((await issue("movie1")).status, 200);
  assert.equal((await play("movie1")).status, 200);
  await events.waitFor("command");
  allowed = false;
  assert.equal((await issue("movie1")).status, 404);
  assert.equal((await play("movie1")).status, 404);
  assert.equal((await issue("broken")).status, 500);
  assert.equal((await play("broken")).status, 500);
  assert.equal(libraryCalls, 0);
});

test("SSE: command routing, state reports, stale sessionSeq and progress", async (t) => {
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const player = await pairDevice(port, "player", { name: "MacBook" });
  const other = await pairDevice(port, "player", { name: "Bedroom" });
  const remote = await pairDevice(port, "remote");

  const pEvents = await openSse(port, player);
  const oEvents = await openSse(port, other);
  const rEvents = await openSse(port, remote);
  assert.equal(pEvents.status, 200);
  await rEvents.waitFor("screens", (s) => s.filter((x) => x.online).length === 2);

  const play = { type: "play", screenId: player.session.deviceId, movieId: "movie1", startSec: 5 };
  const res = await request(port, { method: "POST", reqPath: "/api/command", headers: authed(remote), body: play });
  assert.equal(res.status, 200);
  assert.deepEqual((await pEvents.waitFor("command")).data, play);
  // Non-playable / unknown movies are refused.
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/command", headers: authed(remote), body: { ...play, movieId: "movie2" },
  })).status, 404);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(oEvents.events.filter((e) => e.event === "command").length, 0, "other screen gets no command");
  assert.equal(rEvents.events.filter((e) => e.event === "command").length, 0, "remotes get no commands");
  assert.ok(pEvents.events.some((e) => e.event === "heartbeat"), "heartbeat sent");

  const report = (body) => request(port, { method: "POST", reqPath: "/api/state", headers: authed(player), body });
  // Host fills screenId from the device, ignoring a spoofed value.
  await report({ screenId: other.session.deviceId, sessionSeq: 2, movieId: "movie1", status: "playing", positionSec: 30, durationSec: 100, volume: 1, muted: false });
  const st = await rEvents.waitFor("state", (s) => s.positionSec === 30);
  assert.equal(st.data.screenId, player.session.deviceId);
  // Progress is only recorded for media actually streamed to this screen.
  assert.equal(progress.length, 0);
  await request(port, { reqPath: `/s/${await streamToken(port, player)}/hls/movie1/a0-copy/0.m4s`, headers: { Cookie: player.cookie } });
  await report({ sessionSeq: 2, movieId: "movie1", status: "paused", positionSec: 31, durationSec: 100, volume: 1, muted: false });
  assert.deepEqual(progress.at(-1), { movieId: "movie1", pos: 31, dur: 100 });
  // Stale sessionSeq is ignored.
  await report({ sessionSeq: 1, movieId: "movie1", status: "playing", positionSec: 99, volume: 1, muted: false });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!rEvents.events.some((e) => e.event === "state" && e.data.positionSec === 99));
  assert.ok(!progress.some((p) => p.pos === 99));

  // A reloaded player page restarts sessionSeq at 0: once its stream reopens, reports flow again.
  pEvents.close();
  await rEvents.waitFor("screens", (s) => s.some((x) => x.deviceId === player.session.deviceId && !x.online));
  const pAgain = await openSse(port, player);
  await rEvents.waitFor("screens", (s) => s.some((x) => x.deviceId === player.session.deviceId && x.online) && rEvents.events.filter((e) => e.event === "screens").length > 2);
  await report({ sessionSeq: 0, movieId: "movie1", status: "playing", positionSec: 42, durationSec: 100, volume: 1, muted: false });
  await rEvents.waitFor("state", (s) => s.positionSec === 42);
  assert.deepEqual(progress.at(-1), { movieId: "movie1", pos: 42, dur: 100 });

  pAgain.close(); oEvents.close(); rEvents.close();
});

test("Favorites and Watchlist toggles: paired owners only, CSRF, validated ids", async (t) => {
  const calls = [];
  const { port } = await startTestServer({
    opts: {
      async setFavorite(id, on) { calls.push(["favorite", id, on]); return id === "movie1"; },
      async setWatchlist(id, on) { calls.push(["watchlist", id, on]); return id === "movie1"; },
    },
  });
  t.after(() => stopWebShare({ silent: true }));
  const owner = await pairDevice(port, "remote");
  const guest = await pairDevice(port, "player", { guest: true });
  assert.equal(owner.session.guest, undefined);
  const guestSession = await request(port, { reqPath: "/api/session", headers: { Cookie: guest.cookie } });
  assert.equal(guestSession.json.guest, true);

  const post = (reqPath, dev, body, headers = authed(dev)) => request(port, { method: "POST", reqPath, headers, body });
  assert.equal((await post("/api/favorite", owner, { movieId: "movie1", on: true })).status, 200);
  assert.equal((await post("/api/watchlist", owner, { movieId: "movie1", on: false })).status, 200);
  assert.equal((await post("/api/favorite", owner, { movieId: "movie2", on: true })).status, 404, "not shared");
  assert.equal((await post("/api/favorite", owner, { movieId: "../x", on: true })).status, 400);
  assert.equal((await post("/api/favorite", owner, { movieId: "movie1", on: "yes" })).status, 400);
  assert.equal((await post("/api/favorite", owner, { movieId: "movie1", on: true }, { Cookie: owner.cookie })).status, 403, "CSRF");
  assert.equal((await request(port, { method: "POST", reqPath: "/api/watchlist", body: { movieId: "movie1", on: true } })).status, 401);
  const asGuest = await post("/api/watchlist", guest, { movieId: "movie1", on: true });
  assert.equal(asGuest.status, 403);
  assert.equal(asGuest.json.error, "guest");
  assert.deepEqual(calls, [["favorite", "movie1", true], ["watchlist", "movie1", false], ["favorite", "movie2", true]]);
});

test("list toggles 404 when the host doesn't provide them", async (t) => {
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const owner = await pairDevice(port, "remote");
  const res = await request(port, { method: "POST", reqPath: "/api/favorite", headers: authed(owner), body: { movieId: "movie1", on: true } });
  assert.equal(res.status, 404);
});

test("revocation closes SSE streams and invalidates the cookie", async (t) => {
  const { port } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const remote = await pairDevice(port, "remote");
  const sse = await openSse(port, remote);
  await sse.waitFor("screens");
  revokeWebShareDevice(remote.session.deviceId);
  await sse.waitFor("revoked");
  await sse.endedPromise;
  assert.equal(sse.ended, true);
  assert.equal((await request(port, { reqPath: "/api/library", headers: { Cookie: remote.cookie } })).status, 401);
  const session = await request(port, { reqPath: "/api/session", headers: { Cookie: remote.cookie } });
  assert.equal(session.json.paired, false);
  assert.match(session.headers["set-cookie"][0], /Max-Age=0/);

  // Self-unpair also works and clears the cookie.
  const other = await pairDevice(port, "remote");
  const un = await request(port, { method: "POST", reqPath: "/api/unpair", headers: authed(other), body: {} });
  assert.equal(un.status, 200);
  assert.match(un.headers["set-cookie"][0], /Max-Age=0/);
  assert.equal((await request(port, { reqPath: "/api/screens", headers: { Cookie: other.cookie } })).status, 401);
});

test("stop ends streams and expires guests; trusted devices survive a restart", async () => {
  const store = memoryStore();
  const clock = makeClock();
  const pairing = new WebSharePairing({ now: clock.now, hostId: HOST_A, store, ipMaxAttempts: 1000 });
  let { port } = await startTestServer({ pairing, clock });
  const guest = await pairDevice(port, "remote", { guest: true });
  assert.ok(!/Max-Age/.test(guest.setCookie), "guest cookie is a session cookie");
  const trusted = await pairDevice(port, "player");
  const sse = await openSse(port, trusted);
  await sse.waitFor("screens");

  const stopped = await stopWebShare();
  assert.equal(stopped.running, false);
  assert.equal(stopped.pairingCode, undefined);
  await sse.endedPromise;
  assert.deepEqual(stopped.devices.map((d) => d.deviceId), [trusted.session.deviceId]);

  ({ port } = await startTestServer({ pairing, clock }));
  assert.equal((await request(port, { reqPath: "/api/library", headers: { Cookie: guest.cookie } })).status, 401);
  assert.equal((await request(port, { reqPath: "/api/library", headers: { Cookie: trusted.cookie } })).status, 200);

  // Same store under a different host identity: the trusted cookie is useless.
  await stopWebShare({ silent: true });
  ({ port } = await startTestServer({ pairing: new WebSharePairing({ hostId: HOST_B, store: memoryStore(store.data) }), clock }));
  assert.equal((await request(port, { reqPath: "/api/library", headers: { Cookie: trusted.cookie } })).status, 401);
  await stopWebShare({ silent: true });
});

test("HTTP: a restarted share sets a rotated cookie and old stream tokens die", async () => {
  const store = memoryStore();
  const clock = makeClock();
  const pairing = new WebSharePairing({ now: clock.now, hostId: HOST_A, store, ipMaxAttempts: 1000 });
  let { port } = await startTestServer({ pairing, clock });
  const player = await pairDevice(port, "player");
  const oldToken = await streamToken(port, player);
  await stopWebShare({ silent: true });

  ({ port } = await startTestServer({ pairing, clock }));
  const first = await request(port, { reqPath: "/api/session", headers: { Cookie: player.cookie } });
  assert.equal(first.json.paired, true);
  const setCookie = first.headers["set-cookie"][0];
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=/);
  const rotatedCookie = setCookie.split(";")[0];
  assert.notEqual(rotatedCookie, player.cookie);
  assert.equal(first.json.csrfToken, player.csrf, "CSRF token is unchanged by rotation");
  // POSTs with the rotated cookie and the page's existing CSRF token still work.
  const fresh = { ...player, cookie: rotatedCookie };
  assert.equal((await request(port, {
    method: "POST", reqPath: "/api/state", headers: authed(fresh),
    body: { sessionSeq: 1, status: "idle", positionSec: 0, volume: 1, muted: false },
  })).status, 200);
  // Tokens from the previous session are gone.
  assert.equal((await request(port, { reqPath: `/s/${oldToken}/media/movie1`, headers: { Cookie: rotatedCookie } })).status, 403);
  // After the grace period the old cookie is refused and cleared.
  clock.advance(3 * 60_000);
  const stale = await request(port, { reqPath: "/api/session", headers: { Cookie: player.cookie } });
  assert.equal(stale.json.paired, false);
  assert.match(stale.headers["set-cookie"][0], /Max-Age=0/);
  assert.equal((await request(port, { reqPath: "/api/library", headers: { Cookie: rotatedCookie } })).status, 200);
  await stopWebShare({ silent: true });
});

test("HTTP: stream tokens expire when idle unless the player stays connected, and on revoke", async (t) => {
  const { port, clock } = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const player = await pairDevice(port, "player");
  const media = (token) => request(port, { reqPath: `/s/${token}/hls/movie1/a0-copy/0.m4s`, headers: { Cookie: player.cookie } });

  const idle = await streamToken(port, player);
  assert.equal((await media(idle)).status, 200);
  clock.advance(ws.STREAM_TOKEN_IDLE_MS - 1000);
  assert.equal((await media(idle)).status, 200, "use keeps it alive");
  clock.advance(ws.STREAM_TOKEN_IDLE_MS + 1);
  const expired = await media(idle);
  assert.equal(expired.status, 403);
  assert.equal(expired.json.error, "stream_token");

  // A connected player page (paused for a long time) keeps its token, up to the hard cap.
  const kept = await streamToken(port, player);
  const sse = await openSse(port, player);
  await sse.waitFor("screens");
  clock.advance(ws.STREAM_TOKEN_IDLE_MS * 3);
  assert.equal((await media(kept)).status, 200);
  clock.advance(ws.STREAM_TOKEN_MAX_AGE_MS);
  assert.equal((await media(kept)).status, 403, "hard cap");

  const revoked = await streamToken(port, player);
  revokeWebShareDevice(player.session.deviceId);
  await sse.endedPromise;
  assert.equal((await media(revoked)).status, 401);
});

test("network change hook stops sharing", async () => {
  await startTestServer();
  const states = [];
  ws.setWebShareStateListener((s) => states.push(s));
  const s = await handleWebShareNetworkChange();
  assert.equal(s.running, false);
  assert.match(s.error, /network/);
  assert.equal(states.at(-1).running, false);
  ws.setWebShareStateListener(null);
});

test("pairing over HTTP is rate limited per IP (429)", async (t) => {
  const pairing = new WebSharePairing({ hostId: HOST_A, ipMaxAttempts: 2, maxFailedAttempts: 100 });
  const { port } = await startTestServer({ pairing });
  t.after(() => stopWebShare({ silent: true }));
  const body = { code: "abcdef", role: "remote", deviceName: "x" };
  const send = () => request(port, { method: "POST", reqPath: "/api/pair", headers: { "x-lumex-csrf": "1" }, body });
  assert.equal((await send()).status, 400);
  assert.equal((await send()).status, 400);
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.deepEqual(limited.json, { ok: false, error: "rate_limited" });
});

test("custom HTTPS domain behind loopback proxy: Host allowlist, LAN-only X-Forwarded-For, Secure cookie", async (t) => {
  const state = await startTestServer({
    opts: {
      customDomain: "lumex.lukasdahlgren.com",
      trustLoopbackProxy: true,
    },
  });
  t.after(() => stopWebShare({ silent: true }));
  assert.deepEqual(state.state.urls, ["https://lumex.lukasdahlgren.com/"]);

  // Wrong host -> 421.
  const badHost = await request(state.port, {
    reqPath: "/api/session",
    headers: { Host: "evil.example.com", "X-Forwarded-For": "192.168.8.42", "X-Forwarded-Proto": "https" },
  });
  assert.equal(badHost.status, 421);

  // Public IP in X-Forwarded-For -> 403 even from loopback proxy.
  const pubIp = await request(state.port, {
    reqPath: "/api/session",
    headers: { Host: "lumex.lukasdahlgren.com", "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "https" },
  });
  assert.equal(pubIp.status, 403);

  // Valid private LAN IP + custom domain + https proto -> 200 and Secure cookie on pair.
  const okSession = await request(state.port, {
    reqPath: "/api/session",
    headers: { Host: "lumex.lukasdahlgren.com", "X-Forwarded-For": "192.168.8.42", "X-Forwarded-Proto": "https" },
  });
  assert.equal(okSession.status, 200);

  const pair = await request(state.port, {
    method: "POST",
    reqPath: "/api/pair",
    headers: {
      Host: "lumex.lukasdahlgren.com",
      Origin: "https://lumex.lukasdahlgren.com",
      "X-Forwarded-For": "192.168.8.42",
      "X-Forwarded-Proto": "https",
      "x-lumex-csrf": "1",
    },
    body: { code: state.state.pairingCode, role: "player", deviceName: "Other Mac" },
  });
  assert.equal(pair.status, 200);
  assert.match(pair.headers["set-cookie"][0], /;\s*Secure\b/);

  // http:// Origin is rejected when the request arrived over HTTPS.
  const wrongOrigin = await request(state.port, {
    method: "POST",
    reqPath: "/api/pair",
    headers: {
      Host: "lumex.lukasdahlgren.com",
      Origin: "http://lumex.lukasdahlgren.com",
      "X-Forwarded-For": "192.168.8.42",
      "X-Forwarded-Proto": "https",
      "x-lumex-csrf": "1",
    },
    body: { code: state.state.pairingCode, role: "player", deviceName: "Other Mac" },
  });
  assert.equal(wrongOrigin.status, 403);
});

// Needs a real private LAN IPv4 on this machine: macOS has no 127.0.0.2, and a non-loopback peer is
// exactly what proves proxy headers are ignored on the LAN listener.
const { selectPrivateLanAddress, isRfc1918Ipv4: lanIsRfc1918Ipv4, normalizeClientIp } = require(path.join(distMain, "lan-network.js"));

test("lan-network isRfc1918Ipv4 is the strict shared check (also used by mDNS)", () => {
  for (const ok of ["10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "::ffff:192.168.1.5", "::FFFF:10.1.2.3"]) {
    assert.equal(lanIsRfc1918Ipv4(ok), true, ok);
  }
  for (const bad of ["172.32.0.1", "172.15.0.1", "8.8.8.8", "127.0.0.1", "010.0.0.1", "192.168.01.1", "192.168.1.256", "1.2.3", "10.0.0.0.1", "10.0.0.-1", "10.0.0.1x", "abc", "", undefined, null, 42]) {
    assert.equal(lanIsRfc1918Ipv4(bad), false, String(bad));
  }
  assert.equal(require(path.join(distMain, "web-share-mdns.js")).isRfc1918Ipv4, lanIsRfc1918Ipv4);
  assert.equal(normalizeClientIp("::ffff:192.168.1.5"), "192.168.1.5");
  assert.equal(normalizeClientIp("010.0.0.1"), null);
});
// On Windows a LAN bind raises a Defender prompt for node.exe, so opt in there with LUMEX_TEST_LAN=1.
const LAN_IP = process.platform === "win32" && process.env.LUMEX_TEST_LAN !== "1" ? null : selectPrivateLanAddress();

test("custom domain + direct LAN listener: both paths work, LAN peers cannot claim proxy headers", { skip: LAN_IP ? false : "no private LAN IPv4 (or Windows without LUMEX_TEST_LAN=1)" }, async (t) => {
  const domain = "lumex.lukasdahlgren.com";
  const { port, state } = await startTestServer({
    opts: { customDomain: domain, trustLoopbackProxy: true, lanAddress: LAN_IP },
  });
  t.after(() => stopWebShare({ silent: true }));
  assert.deepEqual(state.urls, [`https://${domain}/`, `http://${LAN_IP}:${port}/`]);
  assert.deepEqual(getWebShareState().urls, state.urls);

  // Host-header defence on both listeners.
  for (const address of ["127.0.0.1", LAN_IP]) {
    const evil = await request(port, { address, reqPath: "/api/session", host: "evil.example.com" });
    assert.equal(evil.status, 421, address);
    const wrongIp = await request(port, { address, reqPath: "/api/session", host: `192.168.250.250:${port}` });
    assert.equal(wrongIp.status, 421, address);
  }

  // Loopback proxy path: custom domain Host, forwarded LAN client, HTTPS -> Secure cookie.
  const proxied = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    headers: {
      Host: domain,
      Origin: `https://${domain}`,
      "X-Forwarded-For": "192.168.8.42",
      "X-Forwarded-Proto": "https",
    },
    body: { code: state.pairingCode, role: "player", deviceName: "Laptop" },
  });
  assert.equal(proxied.status, 200, proxied.body.toString());
  assert.match(proxied.headers["set-cookie"][0], /;\s*Secure\b/);
  const proxiedDevice = getWebShareState().devices.find((d) => d.name === "Laptop");
  assert.ok(proxiedDevice);
  ws.newWebSharePairingCode();

  // Direct LAN: plain Host works.
  const session = await request(port, { address: LAN_IP, reqPath: "/api/session" });
  assert.equal(session.status, 200);

  // A public forwarded IP is rejected through the proxy but simply ignored from a LAN peer.
  const proxiedPublic = await request(port, {
    reqPath: "/api/session",
    headers: { Host: domain, "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "https" },
  });
  assert.equal(proxiedPublic.status, 403);
  const lanSpoof = await request(port, {
    address: LAN_IP,
    reqPath: "/api/session",
    headers: { "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "https" },
  });
  assert.equal(lanSpoof.status, 200);

  // Spoofed X-Forwarded-Proto from a LAN peer: no Secure cookie, and an https Origin does not match.
  const lanSpoofOrigin = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    address: LAN_IP,
    headers: { Origin: `https://${LAN_IP}:${port}`, "X-Forwarded-Proto": "https", "X-Forwarded-For": "192.168.8.42" },
    body: { code: getWebShareState().pairingCode, role: "remote", deviceName: "Phone" },
  });
  assert.equal(lanSpoofOrigin.status, 403);
  const lanPair = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    address: LAN_IP,
    headers: { Origin: `http://${LAN_IP}:${port}`, "X-Forwarded-Proto": "https", "X-Forwarded-For": "192.168.8.42" },
    body: { code: getWebShareState().pairingCode, role: "remote", deviceName: "Phone" },
  });
  assert.equal(lanPair.status, 200, lanPair.body.toString());
  assert.doesNotMatch(lanPair.headers["set-cookie"][0], /Secure/);
  ws.newWebSharePairingCode();

  // TV app over direct LAN: Bearer pairing from an opaque origin, then authenticated API + CORS.
  const tvPair = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    address: LAN_IP,
    headers: { Authorization: "Bearer new", Origin: "null" },
    body: { code: getWebShareState().pairingCode, role: "player", deviceName: "Samsung TV" },
  });
  assert.equal(tvPair.status, 200, tvPair.body.toString());
  assert.equal(tvPair.headers["set-cookie"], undefined);
  assert.ok(tvPair.json.credential);
  const tvLibrary = await request(port, {
    address: LAN_IP,
    reqPath: "/api/library",
    headers: { Authorization: `Bearer ${tvPair.json.credential}`, Origin: "null" },
  });
  assert.equal(tvLibrary.status, 200, tvLibrary.body.toString());
  assert.equal(tvLibrary.headers["access-control-allow-origin"], "null");

  // Shared state: a device paired via the proxy is known on the LAN listener's server too.
  assert.ok(getWebShareState().devices.some((d) => d.name === "Samsung TV"));

  // Stopping closes both listeners and frees the LAN port.
  await stopWebShare({ silent: true });
  await new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", reject);
    probe.listen({ port, host: LAN_IP, exclusive: true }, () => probe.close(resolve));
  });
  await assert.rejects(request(port, { reqPath: "/api/session" }));
});

test("custom domain: LAN address changes move only the LAN listener", { skip: LAN_IP ? false : "no private LAN IPv4 (or Windows without LUMEX_TEST_LAN=1)" }, async (t) => {
  const domain = "lumex.lukasdahlgren.com";
  let lan = LAN_IP;
  const states = [];
  const { port, state } = await startTestServer({
    opts: {
      customDomain: domain,
      trustLoopbackProxy: true,
      lanAddress: () => lan,
      watchNetworkMs: 15,
      onState: (s) => states.push(s),
    },
  });
  t.after(async () => {
    await stopWebShare({ silent: true });
    ws.setWebShareStateListener(null);
  });
  const lanUrl = `http://${LAN_IP}:${port}/`;
  assert.deepEqual(state.urls, [`https://${domain}/`, lanUrl]);
  const until = async (pred) => {
    const deadline = Date.now() + 2000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const proxied = () => request(port, { reqPath: "/api/session", headers: { Host: domain, "X-Forwarded-Proto": "https" } });

  // LAN disappears: the LAN listener closes, sharing and the proxy path keep running.
  lan = null;
  await until(() => getWebShareState().urls.length === 1);
  assert.equal(getWebShareState().running, true);
  assert.deepEqual(states.at(-1).urls, [`https://${domain}/`]);
  await assert.rejects(request(port, { address: LAN_IP, reqPath: "/api/session" }));
  assert.equal((await proxied()).status, 200);

  // A non-private address is never bound.
  lan = "8.8.8.8";
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(getWebShareState().urls, [`https://${domain}/`]);

  // LAN comes back: rebound on the same port, and the LAN Host is accepted again.
  lan = LAN_IP;
  await until(() => getWebShareState().urls.length === 2);
  assert.deepEqual(getWebShareState().urls, [`https://${domain}/`, lanUrl]);
  assert.equal((await request(port, { address: LAN_IP, reqPath: "/api/session" })).status, 200);
  assert.equal((await proxied()).status, 200);
  assert.equal(getWebShareState().running, true);
});

test("custom domain without a usable LAN address stays loopback-only", async (t) => {
  const { state } = await startTestServer({
    opts: { customDomain: "lumex.lukasdahlgren.com", trustLoopbackProxy: true, lanAddress: "8.8.8.8" },
  });
  t.after(() => stopWebShare({ silent: true }));
  assert.deepEqual(state.urls, ["https://lumex.lukasdahlgren.com/"]);
});

test("POST /api/prefetch requires paired player role, validates input, and triggers/cancels prefetch", async (t) => {
  // Without prefetch callback configured, paired player gets 404.
  const noHook = await startTestServer();
  t.after(() => stopWebShare({ silent: true }));
  const playerNoHook = await pairDevice(noHook.port, "player");
  const missing = await request(noHook.port, {
    method: "POST",
    reqPath: "/api/prefetch",
    headers: authed(playerNoHook),
    body: { movieId: "movie1" },
  });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: "not_found" });

  // With prefetch & cancelPrefetch callbacks wired.
  const events = [];
  const { port } = await startTestServer({
    opts: {
      prefetch(movieId, reason) { events.push({ kind: "start", movieId, reason }); },
      cancelPrefetch(movieId) { events.push({ kind: "cancel", movieId }); },
    },
  });
  const player = await pairDevice(port, "player");
  const remote = await pairDevice(port, "remote");

  // Unpaired -> 401.
  const unpaired = await request(port, {
    method: "POST",
    reqPath: "/api/prefetch",
    body: { movieId: "movie1" },
  });
  assert.equal(unpaired.status, 401);

  // Paired remote -> 403.
  const forbidden = await request(port, {
    method: "POST",
    reqPath: "/api/prefetch",
    headers: authed(remote),
    body: { movieId: "movie1" },
  });
  assert.equal(forbidden.status, 403);

  // Invalid movieId / reason -> 400.
  for (const badBody of [
    {},
    { movieId: "../escape" },
    { movieId: 123 },
    { movieId: "movie1", reason: "play" },
    { movieId: "movie1", reason: 42 },
    { cancel: true, movieId: "../bad" },
    { cancel: true, movieId: 123 },
  ]) {
    const res = await request(port, {
      method: "POST",
      reqPath: "/api/prefetch",
      headers: authed(player),
      body: badBody,
    });
    assert.equal(res.status, 400, JSON.stringify(badBody));
    assert.deepEqual(res.json, { error: "invalid_request" });
  }
  assert.equal(events.length, 0);

  // Start with default reason ("page") and explicit "hover".
  const startDefault = await request(port, {
    method: "POST",
    reqPath: "/api/prefetch",
    headers: authed(player),
    body: { movieId: "movie1" },
  });
  assert.equal(startDefault.status, 200);
  assert.deepEqual(startDefault.json, { ok: true });

  const startHover = await request(port, {
    method: "POST",
    reqPath: "/api/prefetch",
    headers: authed(player),
    body: { movieId: "movie1", reason: "hover" },
  });
  assert.equal(startHover.status, 200);
  assert.deepEqual(startHover.json, { ok: true });

  // Cancel with movieId and without movieId.
  const cancelOne = await request(port, {
    method: "POST",
    reqPath: "/api/prefetch",
    headers: authed(player),
    body: { cancel: true, movieId: "movie1" },
  });
  assert.equal(cancelOne.status, 200);
  assert.deepEqual(cancelOne.json, { ok: true });

  const cancelAll = await request(port, {
    method: "POST",
    reqPath: "/api/prefetch",
    headers: authed(player),
    body: { cancel: true },
  });
  assert.equal(cancelAll.status, 200);
  assert.deepEqual(cancelAll.json, { ok: true });

  assert.deepEqual(events, [
    { kind: "start", movieId: "movie1", reason: "page" },
    { kind: "start", movieId: "movie1", reason: "hover" },
    { kind: "cancel", movieId: "movie1" },
    { kind: "cancel", movieId: undefined },
  ]);
});

test("POST /api/prefetch validates the optional hls prewarm object and passes it through", async (t) => {
  const calls = [];
  const { port } = await startTestServer({
    opts: {
      prefetch(movieId, reason, live, client, hls) { calls.push({ movieId, reason, live, client, hls }); },
      cancelPrefetch() {},
    },
  });
  t.after(() => stopWebShare({ silent: true }));
  const player = await pairDevice(port, "player");
  const post = (body) => request(port, { method: "POST", reqPath: "/api/prefetch", headers: authed(player), body });

  for (const extra of [{ live: {} }, { hls: {} }]) {
    const res = await post({ movieId: "movie1", reason: "episode", ...extra });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { error: "invalid_request" });
  }
  assert.equal(calls.length, 0);
  const episode = await post({ movieId: "movie1", reason: "episode" });
  assert.equal(episode.status, 200);
  assert.deepEqual(episode.json, { ok: true, ready: false });
  const episodeCall = calls.shift();
  assert.equal(episodeCall.movieId, "movie1");
  assert.equal(episodeCall.reason, "episode");
  assert.equal(episodeCall.live, undefined);
  assert.equal(episodeCall.hls, undefined);

  for (const hls of [
    null,
    "auto",
    [],
    { start: -1 },
    { start: 86401 },
    { start: "10" },
    { audio: "../a1" },
    { audio: 5 },
    { audio: "a".repeat(33) },
    { quality: "4k" },
    { quality: 1080 },
    { video: "hevc" },
    { sound: "dts" },
  ]) {
    const res = await post({ movieId: "movie1", reason: "page", hls });
    assert.equal(res.status, 400, JSON.stringify(hls));
    assert.deepEqual(res.json, { error: "invalid_request" });
  }
  assert.equal(calls.length, 0, "rejected bodies never reach prefetch");

  // Valid: the full shape, an empty object, and unknown keys (ignored, like `live`).
  const full = await post({
    movieId: "movie1",
    reason: "page",
    hls: { start: 1234.5, audio: "a1", quality: "1080p", video: "h264", sound: "flac", extra: "ignored", preferAac: true },
  });
  assert.equal(full.status, 200);
  assert.equal((await post({ movieId: "movie2", hls: {} })).status, 200);
  assert.equal((await post({ movieId: "movie3", reason: "hover", hls: { start: 0, audio: null } })).status, 200);
  // Without hls the callback still gets undefined (backward compatible).
  assert.equal((await post({ movieId: "movie4" })).status, 200);

  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0].hls, { start: 1234.5, audio: "a1", quality: "1080p", video: "h264", sound: "flac" },
    "a cookie (browser) client never gets preferAac, even when the body asks for it");
  assert.equal(calls[0].reason, "page");
  assert.equal(typeof calls[0].client, "string");
  assert.deepEqual(calls[1].hls, {});
  assert.equal(calls[1].reason, "page");
  assert.deepEqual(calls[2].hls, { start: 0 });
  assert.equal(calls[2].reason, "hover");
  assert.equal(calls[3].hls, undefined);
  assert.equal((await post({ movieId: "movie5", hls: { aacOnly: true } })).status, 200);
  assert.deepEqual(calls[4].hls, { preferAac: true });
});

test("/live/:id.ts HEAD exposes X-Lumex-Start-Sec and CORS allows HEAD + exposes header", async (t) => {
  const { port } = await startTestServer({
    opts: {
      streaming: {
        async movieInfo() { return null; },
        async hls() { return null; },
        async subtitle() { return null; },
        async live(_movieId, _query, head) {
          return {
            contentType: "video/mpeg",
            body: head ? Buffer.alloc(0) : Readable.from([Buffer.from("ts")]),
            headers: { "X-Lumex-Start-Sec": "1000.000" },
          };
        },
      },
    },
  });
  t.after(() => stopWebShare({ silent: true }));

  const code = getWebShareState().pairingCode;
  const tvPair = await request(port, {
    method: "POST",
    reqPath: "/api/pair",
    headers: { Authorization: "Bearer new", Origin: "null" },
    body: { code, role: "player", deviceName: "Samsung TV" },
  });
  assert.equal(tvPair.status, 200, tvPair.body.toString());
  const cred = tvPair.json.credential;

  const tokRes = await request(port, {
    reqPath: "/api/stream/movie1",
    headers: { Authorization: `Bearer ${cred}`, Origin: "null" },
  });
  assert.equal(tokRes.status, 200, tokRes.body.toString());
  const token = tokRes.json.token;

  const preflight = await request(port, {
    method: "OPTIONS",
    reqPath: `/s/${token}/live/movie1.ts?start=1003.500`,
    headers: { Origin: "null" },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers["access-control-allow-methods"], /\bHEAD\b/);
  assert.match(preflight.headers["access-control-expose-headers"], /X-Lumex-Start-Sec/);

  const headRes = await request(port, {
    method: "HEAD",
    reqPath: `/s/${token}/live/movie1.ts?start=1003.500`,
    headers: { Origin: "null" },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers["x-lumex-start-sec"], "1000.000");
  assert.match(headRes.headers["access-control-expose-headers"], /X-Lumex-Start-Sec/);
  assert.equal(headRes.body.length, 0);

  const getRes = await request(port, {
    method: "GET",
    reqPath: `/s/${token}/live/movie1.ts?start=1003.500`,
    headers: { Origin: "null" },
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers["x-lumex-start-sec"], "1000.000");
  assert.match(getRes.headers["access-control-expose-headers"], /X-Lumex-Start-Sec/);
});

test("episode readiness waits for completion while its cancel request can finish", async (t) => {
  let resolveEpisode;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const { port } = await startTestServer({
    opts: {
      prefetch(movieId, reason) {
        if (reason !== "episode") return;
        return new Promise((resolve) => {
          resolveEpisode = resolve;
          entered();
        });
      },
      cancelPrefetch(movieId, client, reason) {
        assert.equal(movieId, "movie1");
        assert.ok(client);
        assert.equal(reason, "episode");
        resolveEpisode(false);
      },
    },
  });
  t.after(() => stopWebShare({ silent: true }));
  const player = await pairDevice(port, "player");
  const post = (body) => request(port, { method: "POST", reqPath: "/api/prefetch", headers: authed(player), body });

  const pending = post({ movieId: "movie1", reason: "episode" });
  await started;
  assert.deepEqual((await post({ movieId: "movie1", reason: "hover" })).json, { ok: true });
  assert.equal((await post({ cancel: true, reason: "episode" })).status, 400);
  assert.equal((await post({ movieId: "bad/id", cancel: true, reason: "episode" })).status, 400);
  assert.deepEqual((await post({ movieId: "movie1", cancel: true, reason: "episode" })).json, { ok: true });
  assert.deepEqual((await pending).json, { ok: true, ready: false });

  const restarted = new Promise((resolve) => { entered = resolve; });
  const completed = post({ movieId: "movie1", reason: "episode" });
  await restarted;
  resolveEpisode(true);
  assert.deepEqual((await completed).json, { ok: true, ready: true });
});

test("gateway mode retires paired browser playback while retaining remotes and native TVs", async () => {
  let restricted = false;
  const lists = [];
  const { port } = await startTestServer({ opts: {
    browserGatewayEnabled: () => restricted,
    remoteLibrary: async () => ({ movies: [], continueWatching: [] }),
    async setFavorite(id, on) { lists.push(["favorite", id, on]); return true; },
    async setWatchlist(id, on) { lists.push(["watchlist", id, on]); return true; },
  } });
  try {
    const old = await pairDevice(port, "player");
    restricted = true;
    assert.equal((await request(port, { reqPath: "/api/session" })).json.remoteOnly, true);
    // A page visit clears the retired cookie and serves the unpaired shell instead of raw JSON.
    const page = await request(port, { reqPath: "/", headers: { Cookie: old.cookie } });
    assert.equal(page.status, 200);
    assert.match(String(page.headers["set-cookie"]), /Max-Age=0/);
    for (const reqPath of ["/api/library", "/api/stream/movie1", "/player", "/api/favorite", "/api/watchlist", "/api/state"]) {
      assert.ok([401, 403].includes((await request(port, { reqPath, headers: { Cookie: old.cookie } })).status), reqPath);
    }
    // The record itself is retired, so its secret cannot come back as a native Bearer credential.
    const secret = /=([^;]+)/.exec(old.cookie)[1];
    assert.notEqual((await request(port, { reqPath: "/api/library", headers: { Authorization: "Bearer " + secret, Origin: "null" } })).status, 200);
    const pair = { method: "POST", reqPath: "/api/pair",
      body: { code: getWebShareState().pairingCode, role: "player", deviceName: "TV" } };
    assert.equal((await request(port, pair)).status, 403);
    const tv = await request(port, { ...pair, headers: { Authorization: "Bearer new", Origin: "null" } });
    assert.equal(tv.status, 200);
    assert.ok(tv.json.credential);
    // Paired TVs keep their Favorite and Watchlist toggles, including the CORS preflight.
    const tvAuth = { Authorization: "Bearer " + tv.json.credential, Origin: "null" };
    const preflight = await request(port, { method: "OPTIONS", reqPath: "/api/favorite",
      headers: { Origin: "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type" } });
    assert.notEqual(preflight.status, 403);
    for (const kind of ["favorite", "watchlist"]) {
      const res = await request(port, { method: "POST", reqPath: "/api/" + kind, headers: tvAuth, body: { movieId: "movie1", on: true } });
      assert.equal(res.status, 200, kind);
    }
    assert.deepEqual(lists, [["favorite", "movie1", true], ["watchlist", "movie1", true]]);
    ws.newWebSharePairingCode();
    const remote = await pairDevice(port, "remote");
    const result = await request(port, { reqPath: "/api/library", headers: { Cookie: remote.cookie } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.movies, []);
  } finally { await stopWebShare({ silent: true }); }
});
