// One-scan phone pairing (headless): the QR encoder, the desktop pairing link, and the
// "Connect a phone" screen invites (/api/invite + /api/connect).
// Runs against compiled output: LUMEX_DIST_MAIN (dir containing web-share.js) or ../dist/main.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test, after } = require("node:test");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const { encodeQr, qrSvgPath, byteCapacity } = require(path.join(distMain, "qr-code.js"));
const { WebSharePairing } = require(path.join(distMain, "web-share-pairing.js"));
const ws = require(path.join(distMain, "web-share.js"));
const { startWebShare, stopWebShare, getWebShareState } = ws;

const HOST_A = "hostAAAAAAAAAAAAAAAAAAAA";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-connect-"));
const pagesDir = path.join(tmpRoot, "pages");
fs.mkdirSync(path.join(pagesDir, "assets"), { recursive: true });
for (const page of ["app.html", "player.html", "remote.html"]) {
  fs.writeFileSync(path.join(pagesDir, page), `<!doctype html><title>${page}</title>`);
}

after(async () => {
  await stopWebShare({ silent: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeClock(start = 1_700_000_000_000) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => { c.t += ms; };
  return c;
}

function memoryStore() {
  const store = { data: null };
  return { load: () => store.data, save: (d) => { store.data = JSON.parse(JSON.stringify(d)); } };
}

// ---------- QR encoder ----------

// Reference matrix for "HELLO" (forced byte mode, level M, mask 0), from an independent encoder
// (python-qrcode, QRData(b"HELLO", mode=MODE_8BIT_BYTE)). Rows are dark = 1.
const HELLO_M_MASK0 = [
  "111111100111001111111",
  "100000101011001000001",
  "101110100010001011101",
  "101110100011001011101",
  "101110101010101011101",
  "100000100110101000001",
  "111111101010101111111",
  "000000000101100000000",
  "101010100101000010010",
  "101010000110001000010",
  "000001100110100011111",
  "101011010110001000010",
  "011001110110101010100",
  "000000001011010100110",
  "111111100001011100111",
  "100000100011110110000",
  "101110101011011100111",
  "101110100100001100110",
  "101110101010100010101",
  "100000100110001010010",
  "111111101010101100111",
];

test("QR: matches a reference encoder bit for bit", () => {
  const q = encodeQr("HELLO", { forceMask: 0 });
  assert.equal(q.version, 1);
  assert.equal(q.size, 21);
  assert.deepEqual(q.modules.map((r) => r.map((b) => (b ? "1" : "0")).join("")), HELLO_M_MASK0);
});

test("QR: picks the smallest version that fits and rejects text that is too long", () => {
  assert.equal(byteCapacity(1), 14);
  assert.equal(byteCapacity(10), 213);
  assert.equal(encodeQr("x".repeat(14)).version, 1);
  assert.equal(encodeQr("x".repeat(15)).version, 2);
  // A screen invite link (43-char token) on a long custom domain still fits.
  const link = `https://lumex.example-household.net/#connect=${"A".repeat(43)}`;
  const q = encodeQr(link);
  assert.ok(q.version <= 6, `version ${q.version}`);
  assert.equal(q.size, q.version * 4 + 17);
  assert.throws(() => encodeQr("x".repeat(214)), /too long/);
});

test("QR: every version gets the structural patterns and a dark module", () => {
  for (let v = 1; v <= 10; v += 1) {
    const q = encodeQr("a".repeat(byteCapacity(v)));
    assert.equal(q.version, v);
    const m = q.modules;
    const n = q.size;
    // Finder corners are dark, separators light, timing alternates, the fixed dark module is set.
    for (const [x, y] of [[0, 0], [n - 1, 0], [0, n - 1]]) assert.equal(m[y][x], true);
    assert.equal(m[7][7], false);
    for (let i = 8; i < n - 8; i += 1) {
      assert.equal(m[6][i], i % 2 === 0);
      assert.equal(m[i][6], i % 2 === 0);
    }
    assert.equal(m[n - 8][8], true);
  }
});

test("QR: SVG path draws runs of dark modules inside a 4-module quiet zone", () => {
  const q = encodeQr("HELLO", { forceMask: 0 });
  const svg = qrSvgPath(q);
  assert.equal(svg.size, 29);
  assert.ok(svg.path.startsWith("M4 4h7v1h-7z"), svg.path.slice(0, 20));
  assert.match(svg.path, /^(M\d+ \d+h\d+v1h-\d+z)+$/);
  let dark = 0;
  for (const m of svg.path.matchAll(/h(\d+)v1/g)) dark += Number(m[1]);
  assert.equal(dark, q.modules.flat().filter(Boolean).length);
});

// ---------- Pairing link on the desktop card ----------

test("desktop pairing link puts the code in the fragment of the friendliest URL", () => {
  const { withPairingLink, withMdnsUrl } = require(path.join(distMain, "web-share-host.js"));
  const running = {
    running: true,
    port: 47100,
    urls: ["http://192.168.1.20:47100/"],
    pairingCode: "123456",
    pairingCodeExpiresAt: new Date().toISOString(),
    devices: [],
  };
  const decorated = withMdnsUrl(running, "lumex.local");
  assert.equal(decorated.pairingLink, "http://lumex.local:47100/#pair=123456");
  assert.equal(typeof decorated.pairingQr.path, "string");
  assert.ok(decorated.pairingQr.size >= 29);

  // No mDNS: falls back to the IP address.
  assert.equal(withPairingLink(running).pairingLink, "http://192.168.1.20:47100/#pair=123456");
  // No code or not running: no link, and a stale link from an earlier state is dropped.
  const noCode = withPairingLink({ ...running, pairingCode: undefined, pairingLink: "http://x/#pair=1", pairingQr: { size: 1, path: "" } });
  assert.equal(noCode.pairingLink, undefined);
  assert.equal(noCode.pairingQr, undefined);
  assert.equal(withPairingLink({ running: false, urls: [], devices: [], pairingCode: "123456" }).pairingLink, undefined);
});

// ---------- Screen invites: pairing manager ----------

function pairedHost(clock = makeClock()) {
  const pairing = new WebSharePairing({ now: clock.now, hostId: HOST_A, store: memoryStore(), ipMaxAttempts: 1000 });
  const pair = (role, name, guest = false) => {
    const { code } = pairing.issueCode();
    const r = pairing.pair({ code, role, deviceName: name, guest }, `192.168.1.${role === "player" ? 30 : 40}`);
    assert.equal(r.ok, true);
    return r;
  };
  return { pairing, clock, pair };
}

test("screen invites: one use, expire, and pair the phone as a Remote", () => {
  const { pairing, clock, pair } = pairedHost();
  const tv = pair("player", "Living Room TV");
  const invite = pairing.issueScreenInvite(tv.device.deviceId);
  assert.match(invite.token, /^[A-Za-z0-9_-]{43}$/);

  const r = pairing.redeemScreenInvite({ invite: invite.token, deviceName: "iPhone" }, "192.168.1.50", null, null);
  assert.equal(r.ok, true);
  assert.equal(r.screenId, tv.device.deviceId);
  assert.equal(r.device.role, "remote");
  assert.equal(r.device.guest, false);
  assert.ok(pairing.authenticate(r.credential), "the new credential works");

  // Consumed on use.
  const again = pairing.redeemScreenInvite({ invite: invite.token, deviceName: "iPhone" }, "192.168.1.51", null, null);
  assert.deepEqual(again, { ok: false, error: "invalid_code" });

  // Expires with the pairing code TTL.
  const late = pairing.issueScreenInvite(tv.device.deviceId);
  clock.advance(5 * 60_000);
  assert.deepEqual(
    pairing.redeemScreenInvite({ invite: late.token, deviceName: "Pixel" }, "192.168.1.52", null, null),
    { ok: false, error: "expired" },
  );

  // A new invite replaces the screen's previous one; cancel drops it.
  const first = pairing.issueScreenInvite(tv.device.deviceId);
  const second = pairing.issueScreenInvite(tv.device.deviceId);
  assert.equal(pairing.redeemScreenInvite({ invite: first.token, deviceName: "Pixel" }, "192.168.1.52", null, null).ok, false);
  pairing.cancelScreenInvite(tv.device.deviceId);
  assert.equal(pairing.redeemScreenInvite({ invite: second.token, deviceName: "Pixel" }, "192.168.1.52", null, null).ok, false);
});

test("screen invites: only players issue them; guests invite guests; revoking the screen kills its invite", () => {
  const { pairing, pair } = pairedHost();
  const remote = pair("remote", "Phone");
  assert.equal(pairing.issueScreenInvite(remote.device.deviceId), null);
  assert.equal(pairing.issueScreenInvite("nonexistentdeviceid00"), null);

  const guestTv = pair("player", "Guest TV", true);
  const gi = pairing.issueScreenInvite(guestTv.device.deviceId);
  const g = pairing.redeemScreenInvite({ invite: gi.token, deviceName: "Visitor phone" }, "192.168.1.60", null, null);
  assert.equal(g.ok, true);
  assert.equal(g.device.guest, true, "a guest screen cannot mint trusted remotes");
  assert.equal(pairing.exportTrustData().devices.some((d) => d.name === "Visitor phone"), false, "guests are never saved");

  const tv = pair("player", "Bedroom TV");
  const ti = pairing.issueScreenInvite(tv.device.deviceId);
  pairing.revoke(tv.device.deviceId);
  assert.equal(pairing.redeemScreenInvite({ invite: ti.token, deviceName: "Phone 2" }, "192.168.1.61", null, null).ok, false);
});

test("screen invites: an already paired remote keeps its credential; a player is refused", () => {
  const { pairing, pair } = pairedHost();
  const tv = pair("player", "TV");
  const phone = pair("remote", "Phone");
  const before = pairing.listDevices().length;

  const inv = pairing.issueScreenInvite(tv.device.deviceId);
  const r = pairing.redeemScreenInvite({ invite: inv.token }, "192.168.1.40", phone.device, phone.credential);
  assert.equal(r.ok, true);
  assert.equal(r.credential, undefined, "no new credential");
  assert.equal(r.device.deviceId, phone.device.deviceId);
  assert.equal(pairing.listDevices().length, before);

  const inv2 = pairing.issueScreenInvite(tv.device.deviceId);
  const asPlayer = pairing.redeemScreenInvite({ invite: inv2.token, deviceName: "x" }, "192.168.1.30", tv.device, tv.credential);
  assert.deepEqual(asPlayer, { ok: false, error: "bad_request" });
});

test("screen invites: malformed tokens and per-IP rate limits", () => {
  const clock = makeClock();
  const pairing = new WebSharePairing({ now: clock.now, hostId: HOST_A, ipMaxAttempts: 3 });
  for (const invite of [undefined, "", "short", "!".repeat(43), 42]) {
    assert.equal(pairing.redeemScreenInvite({ invite, deviceName: "x" }, "192.168.1.70", null, null).ok, false);
  }
  assert.deepEqual(pairing.redeemScreenInvite({ invite: "A".repeat(43), deviceName: "x" }, "192.168.1.70", null, null), { ok: false, error: "rate_limited" });
});

// ---------- Screen invites over HTTP ----------

function request(port, { method = "GET", reqPath = "/", headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: reqPath,
      method,
      headers: {
        Host: host ?? `127.0.0.1:${port}`,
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

function sameOrigin(port) {
  return { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" };
}

async function pairOverHttp(port, role, name) {
  const code = getWebShareState().pairingCode;
  const res = await request(port, { method: "POST", reqPath: "/api/pair", headers: sameOrigin(port), body: { code, role, deviceName: name } });
  assert.equal(res.status, 200, res.body.toString());
  ws.newWebSharePairingCode();
  return { cookie: res.headers["set-cookie"][0].split(";")[0], session: res.json.session };
}

function waitForSseEvent(port, cookie, name, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path: "/api/events", method: "GET",
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookie, Accept: "text/event-stream" },
    }, (res) => {
      let buf = "";
      const timer = setTimeout(() => { req.destroy(); reject(new Error(`timeout waiting for ${name}`)); }, timeoutMs);
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        const re = new RegExp(`event: ${name}\\ndata: (.*)\\n`);
        const m = re.exec(buf);
        if (m) {
          clearTimeout(timer);
          req.destroy();
          resolve(JSON.parse(m[1]));
        }
      });
      res.on("error", () => {});
    });
    req.on("error", () => {});
    req.end();
  });
}

test("HTTP: /api/invite + /api/connect pair a phone and tell the screen", async (t) => {
  const clock = makeClock();
  const pairing = new WebSharePairing({ now: clock.now, hostId: HOST_A, store: memoryStore(), ipMaxAttempts: 1000 });
  const state = await startWebShare({
    pagesDir,
    bindAddress: "127.0.0.1",
    port: 0,
    pairing,
    now: clock.now,
    heartbeatMs: 30,
    watchNetworkMs: false,
    async library() { return { movies: [], continueWatching: [] }; },
    async openMedia() { return null; },
  });
  t.after(() => stopWebShare({ silent: true }));
  assert.equal(state.running, true, state.error);
  const port = state.port;

  const tv = await pairOverHttp(port, "player", "Living Room TV");
  const phone = await pairOverHttp(port, "remote", "Old phone");

  // Players only, CSRF required.
  const noCsrf = await request(port, { method: "POST", reqPath: "/api/invite", headers: { ...sameOrigin(port), Cookie: tv.cookie }, body: {} });
  assert.equal(noCsrf.status, 403);
  const asRemote = await request(port, {
    method: "POST", reqPath: "/api/invite",
    headers: { ...sameOrigin(port), Cookie: phone.cookie, "x-lumex-csrf": phone.session.csrfToken }, body: {},
  });
  assert.equal(asRemote.status, 403);
  const unpaired = await request(port, { method: "POST", reqPath: "/api/invite", headers: sameOrigin(port), body: {} });
  assert.equal(unpaired.status, 401);

  const inv = await request(port, {
    method: "POST", reqPath: "/api/invite",
    headers: { ...sameOrigin(port), Cookie: tv.cookie, "x-lumex-csrf": tv.session.csrfToken }, body: {},
  });
  assert.equal(inv.status, 200, inv.body.toString());
  assert.equal(inv.headers["cache-control"], "no-store");
  // The link uses the Host the screen used, with the secret only in the fragment.
  const m = /^http:\/\/127\.0\.0\.1:\d+\/#connect=([A-Za-z0-9_-]{43})$/.exec(inv.json.url);
  assert.ok(m, inv.json.url);
  assert.ok(inv.json.qr.size > 0 && inv.json.qr.path.length > 0);

  // Cross-site requests are refused before the token is even looked at.
  const crossSite = await request(port, {
    method: "POST", reqPath: "/api/connect", headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" },
    body: { invite: m[1], deviceName: "x" },
  });
  assert.equal(crossSite.status, 403);

  const announced = waitForSseEvent(port, tv.cookie, "phoneConnected");
  await new Promise((r) => setTimeout(r, 100));
  const connect = await request(port, { method: "POST", reqPath: "/api/connect", headers: sameOrigin(port), body: { invite: m[1], deviceName: "iPhone" } });
  assert.equal(connect.status, 200, connect.body.toString());
  assert.equal(connect.json.ok, true);
  assert.equal(connect.json.screenId, tv.session.deviceId);
  assert.equal(connect.json.session.role, "remote");
  assert.ok(connect.json.session.csrfToken);
  const cookie = connect.headers["set-cookie"][0];
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.deepEqual(await announced, { name: "iPhone" });

  // The new remote can use the API (and controls the screen).
  const screens = await request(port, { reqPath: "/api/screens", headers: { Cookie: cookie.split(";")[0] } });
  assert.equal(screens.status, 200);
  assert.ok(screens.json.some((s) => s.deviceId === tv.session.deviceId));

  // Reuse fails.
  const reuse = await request(port, { method: "POST", reqPath: "/api/connect", headers: sameOrigin(port), body: { invite: m[1], deviceName: "iPhone" } });
  assert.equal(reuse.status, 403);
  assert.equal(reuse.json.error, "invalid_code");

  // Cancel drops a live invite.
  const inv2 = await request(port, {
    method: "POST", reqPath: "/api/invite",
    headers: { ...sameOrigin(port), Cookie: tv.cookie, "x-lumex-csrf": tv.session.csrfToken }, body: {},
  });
  const token2 = /#connect=(.+)$/.exec(inv2.json.url)[1];
  const cancel = await request(port, {
    method: "POST", reqPath: "/api/invite",
    headers: { ...sameOrigin(port), Cookie: tv.cookie, "x-lumex-csrf": tv.session.csrfToken }, body: { cancel: true },
  });
  assert.deepEqual(cancel.json, { ok: true, cancelled: true });
  const afterCancel = await request(port, { method: "POST", reqPath: "/api/connect", headers: sameOrigin(port), body: { invite: token2, deviceName: "Pixel" } });
  assert.equal(afterCancel.status, 403);
});
