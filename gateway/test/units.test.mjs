import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ConfigError, DEFAULT_ARGON2, loadConfig } from "../src/config.mjs";
import { PasswordStore, checkPasswordPolicy, hashPassword, parsePhc, verifyPassword } from "../src/password.mjs";
import { signContext, signRevoke, verifyContext, verifyRevoke } from "../src/proof.mjs";
import { classify } from "../src/routes.mjs";
import { RememberedDevices, SessionStore, cleanDeviceName, decodeDeviceName } from "../src/sessions.mjs";
import { LoginThrottle, sourceKey } from "../src/throttle.mjs";
import { PreloginChallenges } from "../src/tokens.mjs";
import { CHEAP_ARGON2, SERVICE_KEY, fakeClock, tempDir } from "./helpers.mjs";

const MIN = 60_000;

test("argon2id hashes verify, reject wrong passwords and never truncate", async () => {
  const phc = await hashPassword("a long passphrase that keeps going", CHEAP_ARGON2);
  assert.match(phc, /^\$argon2id\$v=19\$m=8192,t=1,p=1\$/);
  assert.equal(await verifyPassword("a long passphrase that keeps going", phc), true);
  assert.equal(await verifyPassword("a long passphrase that keeps goin", phc), false);
  assert.equal(await verifyPassword("a long passphrase that keeps going!", phc), false);
  const long = "x".repeat(900) + "tail-A";
  const longHash = await hashPassword(long, CHEAP_ARGON2);
  assert.equal(await verifyPassword("x".repeat(900) + "tail-B", longHash), false);
});

test("default Argon2id parameters meet the OWASP baseline", () => {
  assert.ok(DEFAULT_ARGON2.memory >= 19456 && DEFAULT_ARGON2.passes >= 2 && DEFAULT_ARGON2.parallelism >= 1);
  assert.ok(DEFAULT_ARGON2.saltLength >= 16 && DEFAULT_ARGON2.tagLength >= 32);
});

test("stored hashes with unbounded or malformed parameters are refused", () => {
  assert.equal(parsePhc("$argon2id$v=19$m=9999999,t=1,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), null);
  assert.equal(parsePhc("$argon2i$v=19$m=8192,t=1,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), null);
  assert.equal(parsePhc("plaintext"), null);
});

test("password policy rejects short, common, simple and oversized passwords", () => {
  assert.equal(checkPasswordPolicy("short"), "too_short");
  assert.equal(checkPasswordPolicy("password123"), "too_short");
  assert.equal(checkPasswordPolicy("qwerty123456"), "common");
  assert.equal(checkPasswordPolicy("aaaaaaaaaaaaaaaa"), "too_simple");
  assert.equal(checkPasswordPolicy("x1y2z3".repeat(200)), "too_long");
  assert.equal(checkPasswordPolicy("correct horse battery staple"), null);
});

test("password store persists hash and a fresh epoch per reset", async () => {
  const dir = tempDir();
  try {
    const store = new PasswordStore({ stateDir: dir, params: CHEAP_ARGON2 });
    assert.equal(store.load(), false);
    const e1 = await store.set("correct horse battery staple");
    const raw = fs.readFileSync(path.join(dir, "password.json"), "utf8");
    assert.doesNotMatch(raw, /correct horse/);
    const reloaded = new PasswordStore({ stateDir: dir, params: CHEAP_ARGON2 });
    assert.equal(reloaded.load(), true);
    assert.equal(await reloaded.verify("correct horse battery staple"), true);
    const e2 = await store.set("another very long passphrase");
    assert.notEqual(e1, e2);
    await assert.rejects(store.set("short"), (e) => e.code === "too_short");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("throttle: 5 per source, 30 global, 2 concurrent, resets after the window", () => {
  const clock = fakeClock();
  const t = new LoginThrottle({ perSource: 5, global: 30, windowMs: MIN, maxConcurrent: 2, maxSources: 100, now: clock.now });
  for (let i = 0; i < 5; i++) t.tryAcquire("198.51.100.1").release();
  const blocked = t.tryAcquire("198.51.100.1");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterSec, 60);
  clock.advance(30_000);
  assert.equal(t.tryAcquire("198.51.100.1").retryAfterSec, 30);
  clock.advance(30_001);
  const again = t.tryAcquire("198.51.100.1");
  assert.equal(again.ok, true);
  again.release();

  const a = t.tryAcquire("198.51.100.2");
  const b = t.tryAcquire("198.51.100.3");
  assert.deepEqual(t.tryAcquire("198.51.100.4"), { ok: false, retryAfterSec: 1 });
  a.release();
  b.release();

  const g = new LoginThrottle({ perSource: 5, global: 30, windowMs: MIN, maxConcurrent: 2, maxSources: 100, now: clock.now });
  for (let i = 0; i < 30; i++) g.tryAcquire(`10.0.${i}.1`).release();
  assert.equal(g.tryAcquire("10.1.0.1").ok, false);
  clock.advance(MIN);
  assert.equal(g.tryAcquire("10.1.0.1").ok, true);
});

test("throttle groups IPv6 by /64 and bounds tracked sources", () => {
  assert.equal(sourceKey("2001:db8:1:2:aaaa::1"), sourceKey("2001:db8:1:2:bbbb::9"));
  assert.notEqual(sourceKey("2001:db8:1:2::1"), sourceKey("2001:db8:1:3::1"));
  assert.equal(sourceKey("::ffff:192.0.2.1"), "192.0.2.1");
  const clock = fakeClock();
  const t = new LoginThrottle({ perSource: 5, global: 1000, windowMs: MIN, maxConcurrent: 100, maxSources: 3, now: clock.now });
  for (let i = 0; i < 3; i++) t.tryAcquire(`192.0.2.${i}`).release();
  assert.equal(t.tryAcquire("192.0.2.200").ok, false);
  clock.advance(MIN);
  assert.equal(t.tryAcquire("192.0.2.200").ok, true);
  assert.ok(t.sources.size <= 3);
});

test("pre-login challenge binds the token to its cookie and expires", () => {
  const clock = fakeClock();
  const p = new PreloginChallenges({ ttlMs: 15 * MIN, now: clock.now });
  const a = p.issue();
  const b = p.issue();
  assert.equal(p.verify(a.cookieValue, a.token), true);
  assert.equal(p.verify(b.cookieValue, a.token), false);
  assert.equal(p.verify(a.cookieValue, `${a.token}x`), false);
  clock.advance(15 * MIN);
  assert.equal(p.verify(a.cookieValue, a.token), false);
  const other = new PreloginChallenges({ ttlMs: 15 * MIN, now: clock.now });
  const c = p.issue();
  assert.equal(other.verify(c.cookieValue, c.token), false, "a restart (new key) invalidates challenges");
});

test("sessions: idle and absolute expiry, touch, revoke and capacity", () => {
  const clock = fakeClock();
  const ended = [];
  const store = new SessionStore({
    now: clock.now, idleMs: 30 * MIN, absoluteMs: 12 * 60 * MIN, maxSessions: 2, onEnd: (s, r) => ended.push(r),
  });
  const { session, token } = store.create();
  assert.equal(store.lookup(token), session);
  assert.notEqual(session.tokenHash, token);
  clock.advance(29 * MIN);
  store.touch(session);
  clock.advance(29 * MIN);
  assert.equal(store.lookup(token), session, "activity extends idle time");
  clock.advance(30 * MIN);
  assert.equal(store.lookup(token), null);
  assert.deepEqual(ended, ["expired"]);

  const long = store.create();
  for (let i = 0; i < 25; i++) {
    clock.advance(29 * MIN);
    store.touch(long.session);
  }
  store.sweep();
  assert.equal(store.lookup(long.token), null, "absolute lifetime cannot be extended");

  const a = store.create();
  store.create();
  assert.equal(store.create(), null, "capacity is bounded");
  store.revoke(a.session.sessionId);
  assert.equal(store.lookup(a.token), null);
  assert.equal(store.revoke(a.session.sessionId), false, "ending twice is a no-op");
  assert.equal(ended.at(-1), "revoked");
});

test("remembered devices rotate, detect reuse, honour expiry and the password epoch", () => {
  const dir = tempDir();
  try {
    const clock = fakeClock();
    let epoch = "a".repeat(32);
    const opts = { stateDir: dir, now: clock.now, rememberMs: 30 * 24 * 60 * MIN, graceMs: 60_000, maxDevices: 3, getEpoch: () => epoch };
    const devices = new RememberedDevices(opts);
    devices.load();
    const d = devices.create();
    const raw = fs.readFileSync(path.join(dir, "devices.json"), "utf8");
    assert.ok(!raw.includes(d.cookie.split(".")[1]), "only hashes are persisted");

    const r1 = devices.redeem(d.cookie);
    assert.equal(r1.ok, true);
    assert.notEqual(r1.cookie, d.cookie);
    const grace = devices.redeem(d.cookie);
    assert.deepEqual([grace.ok, grace.cookie], [true, null], "parallel requests inside the grace window");
    clock.advance(61_000);
    const reuse = devices.redeem(d.cookie);
    assert.deepEqual(reuse, { ok: false, reusedDeviceId: d.deviceId });
    assert.equal(devices.redeem(r1.cookie).ok, false, "reuse revokes the whole device");

    const e = devices.create();
    const restarted = new RememberedDevices(opts);
    restarted.load();
    const r2 = restarted.redeem(e.cookie);
    assert.equal(r2.ok, true, "remembered devices survive a restart");
    clock.advance(30 * 24 * 60 * MIN);
    assert.equal(restarted.redeem(r2.cookie).ok, false, "rotation never extends the 30-day family");

    const f = restarted.create();
    epoch = "b".repeat(32);
    const afterReset = new RememberedDevices(opts);
    afterReset.load();
    assert.equal(afterReset.redeem(f.cookie).ok, false, "a new password epoch invalidates restored device files");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("app devices keep one secret, never expire and survive restarts", () => {
  const dir = tempDir();
  try {
    const clock = fakeClock();
    let epoch = "a".repeat(32);
    const opts = { stateDir: dir, now: clock.now, rememberMs: 30 * 24 * 60 * MIN, graceMs: 60_000, maxDevices: 3, getEpoch: () => epoch };
    const reopen = () => { const d = new RememberedDevices(opts); d.load(); return d; };
    let devices = reopen();
    const app = devices.create({ kind: "app", name: "Office PC" });
    assert.equal(app.expiresAtMs, null);
    for (let i = 0; i < 3; i++) {
      clock.advance(200 * 24 * 60 * MIN);
      devices = reopen();
      assert.deepEqual(devices.redeem(app.cookie), { ok: true, deviceId: app.deviceId, cookie: app.cookie, expiresAtMs: null });
    }
    const [listed] = devices.list();
    assert.deepEqual([listed.kind, listed.name, listed.expiresAtMs, listed.lastUsedAtMs], ["app", "Office PC", null, clock.t]);
    const wrong = `${app.deviceId}.${"x".repeat(43)}`;
    assert.deepEqual(devices.redeem(wrong), { ok: false }, "a wrong secret fails without revoking the device");
    assert.equal(devices.redeem(app.cookie).ok, true);

    epoch = "b".repeat(32);
    assert.equal(reopen().redeem(app.cookie).ok, false, "a password reset ends it");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("devices.json: files without kind load as browsers, malformed records are dropped", () => {
  const dir = tempDir();
  try {
    const clock = fakeClock();
    const epoch = "a".repeat(32);
    const opts = { stateDir: dir, now: clock.now, rememberMs: 30 * 24 * 60 * MIN, graceMs: 60_000, maxDevices: 50, getEpoch: () => epoch };
    const writer = new RememberedDevices(opts);
    const old = writer.create();
    const file = path.join(dir, "devices.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const { kind, name, ...legacy } = data.devices[0];
    const id = (c) => c.repeat(32);
    data.devices = [
      legacy,
      { ...legacy, deviceId: id("1"), expiresAtMs: null }, // a browser must have an expiry
      { ...legacy, deviceId: id("2"), kind: "other", expiresAtMs: null },
      { ...legacy, deviceId: id("3"), kind: "app" }, // an app must not
      { ...legacy, deviceId: id("4"), kind: "app", expiresAtMs: null, secretHash: "nope" },
      { ...legacy, deviceId: id("5"), kind: "app", expiresAtMs: null, name: { evil: 1 }, lastUsedAtMs: "x" },
      { ...legacy, deviceId: id("6"), kind: "app", expiresAtMs: null, name: "A\u0000\u202eB" },
      null,
    ];
    fs.writeFileSync(file, JSON.stringify(data));
    const devices = new RememberedDevices(opts);
    devices.load();
    assert.deepEqual(devices.list().map((d) => [d.deviceId, d.kind, d.name, d.expiresAtMs]), [
      [old.deviceId, "browser", "", legacy.expiresAtMs], [id("5"), "app", "", null], [id("6"), "app", "AB", null],
    ]);
    const rotated = devices.redeem(old.cookie);
    assert.equal(rotated.ok, true);
    assert.notEqual(rotated.cookie, old.cookie, "still rotates");
    clock.advance(30 * 24 * 60 * MIN);
    assert.equal(devices.redeem(rotated.cookie).ok, false, "still expires after 30 days");
    assert.equal(devices.list().length, 2, "only the browser expired");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a full device list evicts the least recently used device that is not in use", () => {
  const dir = tempDir();
  try {
    const clock = fakeClock();
    const devices = new RememberedDevices({
      stateDir: dir, now: clock.now, rememberMs: 30 * 24 * 60 * MIN, graceMs: 60_000, maxDevices: 3, getEpoch: () => "a".repeat(32),
    });
    const [a, b, c] = ["a", "b", "c"].map((name) => { clock.advance(MIN); return devices.create({ kind: "app", name }); });
    clock.advance(MIN);
    devices.touch(b.deviceId);
    const ids = () => devices.list().map((d) => d.deviceId);
    assert.equal(devices.create({ kind: "app", inUse: () => true }), null, "never evicts a device with a live session");
    assert.deepEqual(ids(), [a.deviceId, b.deviceId, c.deviceId]);
    const d = devices.create({ kind: "app", inUse: (id) => id === a.deviceId });
    assert.deepEqual(ids(), [a.deviceId, b.deviceId, d.deviceId]);
    devices.revoke(d.deviceId);
    clock.advance(MIN);
    const browser = devices.create();
    devices.create({ kind: "app" });
    assert.equal(ids().includes(browser.deviceId), false, "a browser makes room before an older app");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("device names are decoded safely, stripped and capped", () => {
  assert.equal(decodeDeviceName(encodeURIComponent("  Robin’ PC 🎬 ")), "Robin’ PC 🎬");
  assert.equal(decodeDeviceName("a%00b%0D%0Ac%E2%80%AEd%E2%80%8B"), "abcd");
  for (const bad of ["%", "%E0%A4%A", "%FF", "a%0", undefined, ["x"], "x".repeat(5000)]) assert.equal(decodeDeviceName(bad), "");
  assert.equal([...decodeDeviceName(encodeURIComponent("🎬".repeat(100)))].length, 64);
  assert.equal(cleanDeviceName(42), "");
  assert.equal(cleanDeviceName("\u0000 \t"), "");
});

test("route allowlist: exact paths, methods, query keys and no ambiguous encodings", () => {
  const ok = (m, u) => classify(m, u).ok;
  assert.ok(ok("GET", "/login"));
  assert.equal(classify("GET", "/assets/login.js").route.kind, "login-asset");
  assert.equal(classify("GET", "/assets/fonts/Inter.ttf").route.kind, "login-asset");
  assert.equal(classify("GET", "/assets/api.js").route.kind, "api");
  assert.ok(ok("POST", "/login"));
  assert.ok(ok("GET", "/"));
  assert.ok(ok("GET", "/player"));
  assert.ok(ok("GET", "/player?standby=1"));
  assert.ok(ok("GET", `/player?movieId=${"m".repeat(128)}&startSec=123`));
  assert.ok(ok("GET", `/s/${"a".repeat(32)}/hls/m1/master.m3u8?aacOnly=1`));
  const hls = `/s/${"a".repeat(32)}/hls/m1/`;
  for (const reason of ["canplaytype", "capabilities", "codec", "hdr", "error"]) {
    assert.ok(ok("GET", hls + "master.m3u8?start=0.000&audio=a0&video=h264&videoReason=" + reason));
  }
  assert.ok(!ok("GET", hls + "master.m3u8?videoReason=unknown"));
  assert.ok(!ok("GET", hls + "a0-copy/0.m4s?videoReason=hdr"));
  assert.ok(ok("GET", hls + "master.m3u8?start=0.000&quality=1080p&preload=1"));
  assert.ok(!ok("GET", hls + "master.m3u8?preload=0"));
  assert.ok(!ok("GET", hls + "a0-copy/0.m4s?preload=1"));
  assert.ok(ok("GET", "/assets/app-ui/app.js"));
  assert.ok(ok("GET", "/api/library"));
  assert.ok(ok("GET", "/api/art/m1/backdrop-2"));
  assert.ok(ok("GET", "/api/art/m1/cast-0"));
  assert.ok(ok("GET", "/api/art/m1/cast-11"));
  assert.ok(ok("POST", "/api/favorite"));
  assert.ok(ok("POST", "/api/tracks"));
  assert.ok(!ok("GET", "/api/tracks"));
  assert.ok(ok("POST", "/api/prefetch"));
  assert.ok(!ok("GET", "/api/prefetch"));
  assert.ok(ok("HEAD", `/s/${"a".repeat(32)}/media/m1`));
  assert.ok(ok("GET", `/s/${"a".repeat(32)}/hls/m1/a1-aac/12.m4s?quality=auto&start=12.5`));
  assert.ok(ok("GET", `/s/${"a".repeat(32)}/subs/m1/s0.vtt`));
  assert.ok(ok("GET", `/s/${"a".repeat(32)}/subs/m1/s0.vtt?page=0`));
  assert.ok(ok("GET", `/s/${"a".repeat(32)}/subs/m1/s0.vtt?page=42`));
  assert.ok(ok("GET", `/s/${"a".repeat(32)}/subs/m1/s0.pgs?page=3`));
  const denied = [
    ["GET", "/player?standby=2"], ["GET", "/player?movieId=.."], ["GET", "/player?role=remote"],
    ["GET", `/s/${"a".repeat(32)}/subs/m1/s0.srt?page=3`],
    ["GET", `/s/${"a".repeat(32)}/subs/m1/s0.vtt?page=abc`],
    ["GET", `/s/${"a".repeat(32)}/subs/m1/s0.vtt?page=100000`],
    ["GET", `/s/${"a".repeat(32)}/subs/m1/s0.vtt?x=1`],
    ["GET", "/remote"], ["GET", "/api/events"], ["GET", "/api/transfers"], ["GET", "/api/screens"],
    ["GET", "/api/stream-rate"], ["POST", "/api/upload"], ["POST", "/api/command"], ["GET", "/i/x/poster/m1"],
    ["GET", `/s/${"a".repeat(32)}/live/m1`], ["HEAD", `/s/${"a".repeat(32)}/hls/m1/master.m3u8`],
    ["HEAD", "/api/library"], ["OPTIONS", "/login"], ["PUT", "/api/favorite"], ["GET", "/api/library?x=1"],
    ["GET", "/api/movie/m%2F1"], ["GET", "/assets/../app.html"], ["GET", "//api/library"], ["GET", "/api//library"],
    ["GET", "/api/library/"], ["GET", "/assets/x\\y.js"], ["GET", "/api/movie/%2e%2e"], ["GET", "/login?next=/"],
    ["GET", `/s/${"a".repeat(32)}/hls/m1/master.m3u8?quality=a&quality=b`], ["GET", `/s/${"a".repeat(32)}/hls/m1/master.m3u8?cmd=1`],
    ["GET", `/s/${"a".repeat(31)}/media/m1`], ["GET", "/media/m1"], ["GET", "/api/art/m1/evil"], ["GET", "/api/art/m1/cast-12"],
  ];
  for (const [m, u] of denied) assert.equal(ok(m, u), false, `${m} ${u}`);
});

test("service proof binds method, target, session and time", () => {
  const session = { sessionId: "f".repeat(32), profileId: "shared", role: "viewer" };
  const now = 1_800_000_000_000;
  const headers = signContext(SERVICE_KEY, { method: "GET", target: "/api/library", session, expiresAtMs: now + MIN }, now);
  const opts = { method: "GET", target: "/api/library", nowMs: now };
  assert.deepEqual(verifyContext(SERVICE_KEY, headers, opts), { sessionId: session.sessionId, profileId: "shared", role: "viewer", expiresAtMs: now + MIN });
  assert.equal(verifyContext(SERVICE_KEY, headers, { ...opts, target: "/api/movie/x" }), null);
  assert.equal(verifyContext(SERVICE_KEY, headers, { ...opts, method: "POST" }), null);
  assert.equal(verifyContext(SERVICE_KEY, headers, { ...opts, nowMs: now + 31_000 }), null);
  assert.equal(verifyContext("other-key-0123456789-abcdefghijklmnopqrst", headers, opts), null);
  assert.equal(verifyContext(SERVICE_KEY, { ...headers, "x-lumex-gateway-role": "admin" }, opts), null);
  const body = JSON.stringify({ sessionIds: [session.sessionId] });
  assert.deepEqual(verifyRevoke(SERVICE_KEY, signRevoke(SERVICE_KEY, body, now), body, { nowMs: now }), { sessionIds: [session.sessionId] });
  assert.equal(verifyRevoke(SERVICE_KEY, signRevoke(SERVICE_KEY, body, now), '{"all":true}', { nowMs: now }), null);
});

test("configuration fails closed", () => {
  const dir = tempDir();
  const base = {
    LUMEX_GATEWAY_HOSTS: "lumex.test.example",
    LUMEX_GATEWAY_EDGE_KEY: "e".repeat(40),
    LUMEX_GATEWAY_SERVICE_KEY: "s".repeat(40),
    LUMEX_GATEWAY_MANAGEMENT_KEY: "m".repeat(40),
    LUMEX_GATEWAY_STATE_DIR: dir,
  };
  try {
    const cfg = loadConfig(base);
    assert.equal(cfg.listenHost, "127.0.0.1");
    assert.deepEqual([cfg.listenPort, cfg.backend.port, cfg.managementPort], [47101, 47102, 47103]);
    for (const patch of [
      { LUMEX_GATEWAY_EDGE_KEY: undefined },
      { LUMEX_GATEWAY_SERVICE_KEY: "short" },
      { LUMEX_GATEWAY_MANAGEMENT_KEY: "e".repeat(40) },
      { LUMEX_GATEWAY_HOSTS: "" },
      { LUMEX_GATEWAY_HOSTS: "lumex.test.example:443" },
      { LUMEX_GATEWAY_HOSTS: "192.168.1.2" },
      { LUMEX_GATEWAY_STATE_DIR: "relative/dir" },
      { LUMEX_GATEWAY_PORT: "47102" },
      { LUMEX_GATEWAY_EDGE_KEY: undefined, LUMEX_GATEWAY_EDGE_KEY_FILE: path.join(dir, "missing") },
    ]) {
      assert.throws(() => loadConfig({ ...base, ...patch }), ConfigError, JSON.stringify(patch));
    }
    fs.writeFileSync(path.join(dir, "edge.key"), `${"k".repeat(40)}\n`);
    const fromFile = loadConfig({ ...base, LUMEX_GATEWAY_EDGE_KEY: undefined, LUMEX_GATEWAY_EDGE_KEY_FILE: path.join(dir, "edge.key") });
    assert.equal(fromFile.edgeKey, "k".repeat(40));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
