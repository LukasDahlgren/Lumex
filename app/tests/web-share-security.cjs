// Pairing, HTTP helper and library sanitizer security tests (headless).
// Runs against compiled output: LUMEX_DIST_MAIN or ../dist/main.
const assert = require("node:assert/strict");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");

// A private build dir outside app/ cannot resolve app/node_modules (electron) on its own.
const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const pairingMod = require(path.join(distMain, "web-share-pairing.js"));
const { WebSharePairing, hashDeviceSecret, parseCredential } = pairingMod;
const {
  WEB_SHARE_CSP, buildCookie, clearCookie, isAllowedClient, isAllowedHost, parseByteRange, parseCookies, readJsonBody, resolveStaticPath,
} = require(path.join(distMain, "web-share-http.js"));
const { sanitizeLibrary } = require(path.join(distMain, "web-share-sanitize.js"));
const { normalizeClientIp: lanNormalizeClientIp } = require(path.join(distMain, "lan-network.js"));

const HOST_A = "hostAAAAAAAAAAAAAAAAAAAA";
const HOST_B = "hostBBBBBBBBBBBBBBBBBBBB";
// ---------- fixtures ----------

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

test("an upload grant stored by an earlier release is dropped on load, and the device stays trusted", () => {
  const deviceId = "legacyDeviceAAAAAAAAAA";
  const secret = "s".repeat(43);
  const device = {
    deviceId, name: "Old MacBook", role: "player", canUpload: true,
    tokenHash: hashDeviceSecret(HOST_A, deviceId, secret), pairedAt: "2026-01-01T00:00:00.000Z",
  };
  const store = memoryStore({ version: 1, hostId: HOST_A, devices: [device] });
  const pairing = new WebSharePairing({ now: makeClock().now, hostId: HOST_A, store });
  assert.equal(JSON.stringify(store.data).includes("canUpload"), false);
  assert.equal(store.data.devices[0].deviceId, deviceId);
  assert.equal("canUpload" in pairing.authenticate(`v1.${deviceId}.${secret}`), false);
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
  clock.advance(10 * 60_000); // well past the 2 minute grace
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

test("only home-network (RFC 1918) and loopback IPv4 clients are allowed", () => {
  for (const ip of [
    "192.168.1.20", "10.1.2.3", "172.16.0.1", "172.31.255.255", "::ffff:192.168.0.2", "127.0.0.1",
  ]) {
    assert.equal(isAllowedClient(ip), true, ip);
  }
  for (const ip of [
    "8.8.8.8", "::ffff:8.8.8.8", "100.64.0.1", "::ffff:100.100.100.100", "100.63.255.255", "100.128.0.1", "100.064.0.1", "169.254.1.1", "172.32.0.1",
    "::1", "fd00::1", "fd7a:115c:a1e0::1", "", undefined,
  ]) {
    assert.equal(isAllowedClient(ip), false, String(ip));
  }
});

test("Host header allowlist defends against DNS rebinding", () => {
  assert.equal(isAllowedHost("192.168.1.20:47100", "192.168.1.20", 47100), true);
  assert.equal(isAllowedHost("lumex.local:47100", "192.168.1.20", 47100), true);
  assert.equal(isAllowedHost("LOCALHOST:47100", "192.168.1.20", 47100), true);
  assert.equal(isAllowedHost("lumex.local", "192.168.1.20", 80), true);
  assert.equal(isAllowedHost("lumex.local", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost("evil.example:47100", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost("192.168.1.21:47100", "192.168.1.20", 47100), false);
  // Never a domain, not even with the right port.
  assert.equal(isAllowedHost("lumex.example.com", "192.168.1.20", 47100), false);
  assert.equal(isAllowedHost("lumex.example.com:47100", "192.168.1.20", 47100), false);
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

test("the page policy allows hls.js media, nothing broader", () => {
  assert.doesNotMatch(WEB_SHARE_CSP, /worker-src/);
  assert.match(WEB_SHARE_CSP, /require-trusted-types-for 'script'; trusted-types lumex-hls$/);
  assert.match(WEB_SHARE_CSP, /media-src 'self' blob:/);
  assert.match(WEB_SHARE_CSP, /script-src 'self'(;|$)/);
  assert.doesNotMatch(WEB_SHARE_CSP, /unsafe-eval|unsafe-inline|\*/);
});

test("device cookies are HttpOnly and SameSite, and a guest's ends with the browser session", () => {
  const trusted = buildCookie("abc.def", false);
  assert.match(trusted, /; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  assert.doesNotMatch(buildCookie("abc.def", true), /Max-Age/);
  assert.match(clearCookie(), /=; .*Max-Age=0$/);
  const [name, value] = trusted.split(";")[0].split("=");
  assert.equal(parseCookies(`${name}=${value}; ${name}=second; junk`).get(name), "abc.def", "the first cookie wins");
  assert.equal(parseCookies(undefined).size, 0);
});

test("JSON bodies are bounded, by the declared and by the real size", async () => {
  const body = (chunks, headers = {}) => readJsonBody(Object.assign(Readable.from(chunks.map((c) => Buffer.from(c))), { headers }));
  assert.deepEqual(await body(['{"a"', ":1}"]), { a: 1 });
  await assert.rejects(body(["{nope"]), { status: 400 });
  await assert.rejects(body(["{}"], { "content-length": "20000" }), { status: 413 });
  await assert.rejects(body(["x".repeat(9000), "x".repeat(9000)]), { status: 413 });
});

const { isRfc1918Ipv4: lanIsRfc1918Ipv4, normalizeClientIp } = require(path.join(distMain, "lan-network.js"));

test("lan-network isRfc1918Ipv4 is the strict shared check (also used by mDNS)", () => {
  for (const ok of ["10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "::ffff:192.168.1.5", "::FFFF:10.1.2.3"]) {
    assert.equal(lanIsRfc1918Ipv4(ok), true, ok);
  }
  for (const bad of ["172.32.0.1", "172.15.0.1", "192.167.1.1", "8.8.8.8", "127.0.0.1", "169.254.1.1", "100.64.0.1", "::1", "fe80::1", "010.0.0.1", "192.168.01.1", "192.168.1.256", "1.2.3", "10.0.0.0.1", "10.0.0.-1", "10.0.0.1x", "abc", "", undefined, null, 42]) {
    assert.equal(lanIsRfc1918Ipv4(bad), false, String(bad));
  }
  assert.equal(normalizeClientIp("::ffff:192.168.1.5"), "192.168.1.5");
  assert.equal(normalizeClientIp("010.0.0.1"), null);
});
