import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EDGE_KEY, HOST, ORIGIN, PASSWORD, rawRequest, startHarness, tick,
} from "./helpers.mjs";

const MIN = 60_000;
const TOKEN = "t".repeat(32);

async function withHarness(opts, fn) {
  const h = await startHarness(opts);
  try {
    await fn(h);
  } finally {
    await h.close();
  }
}

test("edge: missing or wrong key, bad forwarding and wrong host reach nothing", () => withHarness({}, async (h) => {
  const { jar } = await h.login();
  const before = h.fakeHost.requests.length;
  const cases = [
    [{ headers: { "x-lumex-edge-key": null } }, 403],
    [{ headers: { "x-lumex-edge-key": `${EDGE_KEY}x` } }, 403],
    [{ headers: { "x-forwarded-for": null } }, 403],
    [{ headers: { "x-forwarded-for": "203.0.113.5, 10.0.0.1" } }, 403],
    [{ headers: { "x-forwarded-for": "not-an-ip" } }, 403],
    [{ headers: { host: "evil.example" } }, 421],
    [{ headers: { host: `${HOST}:8443` } }, 421],
    [{ headers: { "x-lumex-gateway-session": "f".repeat(32) } }, 403],
  ];
  for (const [opts, status] of cases) {
    const res = await h.request({ path: "/api/library", jar, ...opts });
    assert.equal(res.status, status, JSON.stringify(opts));
  }
  const dupKey = await rawRequest(h.port, `GET /api/library HTTP/1.1\r\nHost: ${HOST}\r\nX-Lumex-Edge-Key: ${EDGE_KEY}\r\nX-Lumex-Edge-Key: ${EDGE_KEY}\r\nX-Forwarded-For: 203.0.113.5\r\nConnection: close\r\n\r\n`);
  assert.match(dupKey, /^HTTP\/1\.1 400/);
  const dupXff = await rawRequest(h.port, `GET /login HTTP/1.1\r\nHost: ${HOST}\r\nX-Lumex-Edge-Key: ${EDGE_KEY}\r\nX-Forwarded-For: 203.0.113.5\r\nX-Forwarded-For: 198.51.100.9\r\nConnection: close\r\n\r\n`);
  assert.match(dupXff, /^HTTP\/1\.1 400/);
  assert.equal(h.fakeHost.requests.length, before, "no upstream request for rejected edge traffic");
}));

test("anonymous access: only login resources respond; everything else stops at the gateway", () => withHarness({}, async (h) => {
  const page = await h.request({ path: "/login" });
  assert.equal(page.status, 200);
  assert.match(page.body, /<input type="hidden" name="csrfToken" value="\d+\.[A-Za-z0-9_-]{43}">/);
  assert.match(page.headers["content-security-policy"], /script-src 'self'/);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.equal(page.headers["cache-control"], "no-store");
  assert.match(page.setCookie.join("\n"), /^__Host-lumex_prelogin=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict/m);
  assert.equal((await h.request({ path: "/assets/login.js" })).status, 200);
  assert.equal((await h.request({ path: "/assets/login.css" })).status, 200);
  assert.equal((await h.request({ path: "/assets/tokens.css" })).status, 404, "built-in page has no template assets");
  assert.equal((await h.request({ path: "/login.js" })).status, 404);

  assert.equal((await h.request({ path: "/" })).headers.location, "/login");
  for (const p of ["/api/library", "/api/session", "/api/movie/m1", "/assets/app-ui/app.js", `/s/${TOKEN}/media/m1`]) {
    const res = await h.request({ path: p });
    assert.equal(res.status, 401, p);
    assert.deepEqual(res.json, { ok: false, error: "unauthenticated" });
  }
  assert.equal((await h.request({ method: "HEAD", path: `/s/${TOKEN}/media/m1` })).status, 401);
  assert.equal((await h.request({ method: "OPTIONS", path: "/api/library" })).status, 405);
  assert.equal((await h.request({ path: "/api/transfers" })).status, 404);
  assert.equal(h.fakeHost.requests.length, 0, "zero Lumex requests for anonymous traffic");
}));

test("login: CSRF, origin, body shape and wrong passwords are rejected generically", () => withHarness({}, async (h) => {
  const jar = new Map();
  const page = await h.request({ path: "/login", jar });
  const csrf = /name="csrfToken" value="([^"]+)"/.exec(page.body)[1];
  const post = (over = {}) => h.request({
    method: "POST", path: "/login", jar, json: { password: PASSWORD, rememberDevice: false },
    ...over, headers: { origin: ORIGIN, "x-lumex-csrf": csrf, ...(over.headers || {}) },
  });
  assert.equal((await post({ headers: { "x-lumex-csrf": null } })).json.error, "forbidden");
  assert.equal((await post({ headers: { "x-lumex-csrf": "1.abc" } })).json.error, "forbidden");
  assert.equal((await post({ headers: { origin: "https://evil.example" } })).json.error, "forbidden");
  assert.equal((await post({ headers: { origin: null } })).json.error, "forbidden");
  assert.equal((await post({ headers: { "sec-fetch-site": "cross-site" } })).json.error, "forbidden");
  assert.equal((await post({ headers: { "content-type": "text/plain" } })).json.error, "bad_request");
  assert.equal((await post({ json: { password: PASSWORD } })).json.error, "bad_request");
  assert.equal((await post({ json: { password: PASSWORD, rememberDevice: false, role: "admin" } })).json.error, "bad_request");
  assert.equal((await post({ json: { password: "x".repeat(1025), rememberDevice: false } })).json.error, "bad_request");
  assert.equal((await post({ body: "x".repeat(5000), json: undefined, headers: { "content-type": "application/json" } })).status, 400);
  const wrong = await post({ json: { password: "wrong password here", rememberDevice: false } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.json, { ok: false, error: "invalid_credentials" });
  assert.equal(wrong.setCookie.some((c) => c.startsWith("__Host-lumex_session=")), false);

  const cookieless = await h.request({
    method: "POST", path: "/login", json: { password: PASSWORD, rememberDevice: false },
    headers: { origin: ORIGIN, "x-lumex-csrf": csrf },
  });
  assert.equal(cookieless.json.error, "forbidden", "the challenge is bound to the pre-login cookie");
}));

test("login success issues a host-only session cookie and a BrowserSession", () => withHarness({}, async (h) => {
  const { res, jar, session } = await h.login();
  assert.equal(res.status, 200);
  assert.equal(session.role, "viewer");
  assert.deepEqual(session.permissions, ["browse", "play", "editFavorites", "editWatchlist"]);
  assert.match(session.csrfToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(session.expiresAtMs, h.clock.now() + 30 * MIN);
  assert.equal(session.supportsVideoReason, true);
  const set = res.setCookie.join("\n");
  assert.match(set, /^__Host-lumex_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/m);
  assert.match(set, /^__Host-lumex_prelogin=; .*Max-Age=0/m);
  assert.match(set, /^__Host-lumex_remember=; .*Max-Age=0/m);
  assert.doesNotMatch(JSON.stringify(res.json), /lumex_session/);
  const s = await h.request({ path: "/api/session", jar });
  assert.deepEqual(s.json, session);
  assert.equal(h.gateway.sessions.list()[0].sessionId.length, 32);
}));

test("throttle rejects before hashing with 429 and Retry-After", () => {
  let calls = 0;
  return withHarness({ verifyPassword: async (pw) => { calls += 1; return pw === PASSWORD; } }, async (h) => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await h.login({ password: `wrong password ${i}` })).res.status, 401);
    }
    const blocked = (await h.login({ password: PASSWORD })).res;
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, "rate_limited");
    assert.equal(blocked.json.retryAfterSec, 60);
    assert.equal(blocked.headers["retry-after"], "60");
    assert.equal(calls, 5, "the sixth attempt never reached the password check");
    h.clock.advance(MIN);
    assert.equal((await h.login()).res.status, 200, "throttle is temporary, not a lockout");
  });
});

test("throttle caps concurrent password checks", () => {
  const gates = [];
  return withHarness({ verifyPassword: () => new Promise((r) => gates.push(r)) }, async (h) => {
    const first = h.login();
    const second = h.login();
    while (gates.length < 2) await tick(5);
    const third = await h.login();
    assert.equal(third.res.status, 429);
    assert.equal(gates.length, 2);
    gates.forEach((r) => r(false));
    assert.equal((await first).res.status, 401);
    assert.equal((await second).res.status, 401);
  });
});

test("proxy sends a signed context, strips credentials and filters response headers", () => withHarness({}, async (h) => {
  const { jar } = await h.login();
  jar.set("lumex_device", "legacy-device-credential");
  const res = await h.request({ path: "/api/library", jar, headers: { "x-custom": "1", accept: "application/json" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { movies: [], watchlist: [] });
  assert.equal(res.headers["x-private"], undefined);
  assert.equal(res.headers.location, undefined, "unsafe upstream redirects are dropped");
  assert.equal(res.setCookie.some((c) => c.startsWith("evil=")), false, "upstream cookies never reach the browser");
  assert.ok(res.setCookie.some((c) => /^lumex_device=; .*Max-Age=0/.test(c)), "legacy device cookie is cleared");
  assert.equal(res.headers["cache-control"], "no-store");
  const up = h.fakeHost.requests.at(-1);
  assert.equal(up.context.role, "viewer");
  assert.equal(up.context.profileId, "shared");
  assert.equal(up.context.sessionId, h.gateway.sessions.list()[0].sessionId);
  for (const name of ["cookie", "x-lumex-edge-key", "x-forwarded-for", "x-custom", "authorization", "origin"]) {
    assert.equal(up.headers[name], undefined, name);
  }
  assert.equal(up.headers.host, `127.0.0.1:${h.fakeHost.port}`);
  assert.equal(up.headers.accept, "application/json");

  const page = await h.request({ path: "/", jar });
  assert.equal(page.headers["x-frame-options"], "SAMEORIGIN", "host page framing policy is kept");
  assert.equal(page.headers["content-security-policy"], "default-src 'self'");

  for (const headers of [{ authorization: "Bearer abc" }, { "x-lumex-credential": "abc" }]) {
    assert.equal((await h.request({ path: "/api/library", jar, headers })).status, 403);
  }
}));

test("only player files and posters may be kept by the browser, and never by a shared cache", () => withHarness({}, async (h) => {
  const script = await h.request({ path: "/assets/login.js" });
  assert.equal(script.headers["cache-control"], "private, no-cache");
  const same = await h.request({ path: "/assets/login.js", headers: { "if-none-match": script.headers.etag } });
  assert.deepEqual([same.status, same.body, same.headers.etag], [304, "", script.headers.etag]);

  const { jar } = await h.login({ rememberDevice: true });
  const rules = { "/assets/app-ui/app.js": "private, no-cache", "/api/poster/m1": "private, max-age=3600", "/api/art/m1/logo": "private, max-age=3600" };
  for (const [path, rule] of Object.entries(rules)) {
    const first = await h.request({ path, jar });
    assert.deepEqual([first.status, first.body, first.headers["cache-control"], first.headers.etag], [200, "bytes", rule, '"v1"'], path);
    const again = await h.request({ path, jar, headers: { "if-none-match": '"v1"' } });
    assert.deepEqual([again.status, again.body, again.headers["cache-control"]], [304, "", rule], path);
    // The copy in the browser is no way in: the gateway still asks for a session first.
    const signedOut = await h.request({ path, headers: { "if-none-match": '"v1"' } });
    assert.deepEqual([signedOut.status, signedOut.headers["cache-control"]], [401, "no-store"], path);
  }
  for (const path of ["/", "/login", "/api/session", "/api/library"]) {
    assert.equal((await h.request({ path, jar })).headers["cache-control"], "no-store", path);
  }
  // A restored session renews the remember cookie. No cache may hold on to that reply.
  jar.delete("__Host-lumex_session");
  const restored = await h.request({ path: "/api/poster/m1", jar });
  assert.ok(restored.setCookie.length);
  assert.deepEqual([restored.status, restored.headers["cache-control"]], [200, "no-store"]);
}));

test("media: ranges, 416 and HEAD pass through without a body", () => withHarness({}, async (h) => {
  const { jar } = await h.login();
  // Original files are for the desktop app; anything that identifies itself as a browser is refused.
  for (const dest of ["video", "document", "empty"]) for (const kind of ["media", "file"]) {
    assert.equal((await h.request({ path: `/s/${TOKEN}/${kind}/m1`, jar, headers: { "sec-fetch-dest": dest } })).status, 403);
  }
  const ranged = await h.request({ path: `/s/${TOKEN}/media/m1`, jar, headers: { range: "bytes=10-19" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers["content-range"], "bytes 10-19/1000");
  assert.equal(ranged.headers["content-length"], "10");
  assert.equal(ranged.headers["accept-ranges"], "bytes");
  assert.equal(ranged.body.length, 10);
  assert.equal((await h.request({ path: `/s/${TOKEN}/file/m1`, jar, headers: { range: "bytes=5000-" } })).status, 416);
  const head = await h.request({ method: "HEAD", path: `/s/${TOKEN}/media/m1`, jar });
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-length"], "1000");
  assert.equal(head.body, "");
  assert.equal((await h.request({ path: `/s/${TOKEN}/media/m1`, jar, headers: { range: "bytes=0-1,5-6" } })).status, 400);
  assert.equal((await h.request({ path: "/api/library", jar, headers: { range: "bytes=0-1" } })).status, 400);
}));

test("state-changing API calls need exact origin, session CSRF and an exact body", () => withHarness({}, async (h) => {
  const { jar, session } = await h.login();
  const post = (over = {}) => h.request({
    method: "POST", path: "/api/favorite", jar, json: { movieId: "m1", on: true },
    ...over, headers: { origin: ORIGIN, "x-lumex-csrf": session.csrfToken, ...(over.headers || {}) },
  });
  const before = h.fakeHost.requests.length;
  assert.equal((await post({ headers: { "x-lumex-csrf": null } })).status, 403);
  assert.equal((await post({ headers: { "x-lumex-csrf": "x".repeat(43) } })).status, 403);
  assert.equal((await post({ headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await post({ json: { movieId: "m1", on: true, profileId: "other" } })).status, 400);
  assert.equal((await post({ json: { movieId: "../x", on: true } })).status, 400);
  assert.equal((await post({ json: { movieId: "m1", on: "yes" } })).status, 400);
  assert.equal(h.fakeHost.requests.length, before);
  const ok = await post();
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(h.fakeHost.requests.at(-1).body), { movieId: "m1", on: true });
  assert.equal((await h.request({ path: "/api/library", jar, body: "x", headers: { "content-type": "application/json" } })).status, 400,
    "GET with a body is rejected");
}));

test("track choices forward exactly {movieId, audioTrackId} or {movieId, subtitleTrackId}", () => withHarness({}, async (h) => {
  const { jar, session } = await h.login();
  const post = (json, headers = {}) => h.request({
    method: "POST", path: "/api/tracks", jar, json, headers: { origin: ORIGIN, "x-lumex-csrf": session.csrfToken, ...headers },
  });
  const before = h.fakeHost.requests.length;
  for (const json of [
    { movieId: "m1" }, { movieId: "m1", audioTrackId: null }, { movieId: "m1", audioTrackId: "a1", subtitleTrackId: "s1" },
    { movieId: "../x", audioTrackId: "a1" }, { movieId: "m1", audioTrackId: "a/1" }, { movieId: "m1", subtitleTrackId: 2 },
    { movieId: "m1", audioTrackId: "a1", profileId: "other" },
  ]) {
    assert.equal((await post(json)).status, 400, JSON.stringify(json));
  }
  assert.equal((await post({ movieId: "m1", audioTrackId: "a1" }, { "x-lumex-csrf": null })).status, 403);
  assert.equal(h.fakeHost.requests.length, before);
  assert.equal((await post({ audioTrackId: "a1", movieId: "m1" })).status, 200);
  assert.deepEqual(JSON.parse(h.fakeHost.requests.at(-1).body), { movieId: "m1", audioTrackId: "a1" });
  assert.equal((await post({ movieId: "m1", subtitleTrackId: null })).status, 200);
  assert.deepEqual(JSON.parse(h.fakeHost.requests.at(-1).body), { movieId: "m1", subtitleTrackId: null });
}));

test("preloads forward exactly {movieId, reason} or {movieId, cancel}, and never from a browser", () => withHarness({}, async (h) => {
  const { jar, session } = await h.login();
  const post = (json, headers = {}) => h.request({
    method: "POST", path: "/api/prefetch", jar, json, headers: { origin: ORIGIN, "x-lumex-csrf": session.csrfToken, ...headers },
  });
  const before = h.fakeHost.requests.length;
  for (const json of [
    { movieId: "m1" }, { cancel: true }, { movieId: "m1", reason: "episode" }, { movieId: "m1", cancel: false },
    { movieId: "../x", reason: "page" }, { movieId: "m1", reason: "page", cancel: true }, { movieId: "m1", reason: "page", hls: {} },
  ]) {
    assert.equal((await post(json)).status, 400, JSON.stringify(json));
  }
  assert.equal((await post({ movieId: "m1", reason: "page" }, { "x-lumex-csrf": null })).status, 403);
  assert.equal((await post({ movieId: "m1", reason: "page" }, { "sec-fetch-dest": "empty" })).status, 403);
  assert.equal(h.fakeHost.requests.length, before);
  for (const json of [{ movieId: "m1", reason: "page" }, { movieId: "m1", cancel: true }]) {
    assert.equal((await post(json)).status, 200);
    assert.deepEqual(JSON.parse(h.fakeHost.requests.at(-1).body), json);
  }
}));

test("logout revokes the session, closes its open stream and notifies the host", () => withHarness({}, async (h) => {
  const { jar, session } = await h.login({ rememberDevice: true });
  const stream = await h.request({ path: `/s/${TOKEN}/media/slow`, jar: new Map(jar), abortAfterHeaders: true });
  assert.equal(stream.status, 200);
  const closed = new Promise((r) => stream.res.on("close", r));
  const sessionId = h.gateway.sessions.list()[0].sessionId;
  assert.equal(h.gateway.openCount(sessionId), 1);
  const out = await h.request({ method: "POST", path: "/logout", jar, headers: { origin: ORIGIN, "x-lumex-csrf": session.csrfToken } });
  assert.deepEqual(out.json, { ok: true });
  await closed;
  await tick(50);
  assert.equal(h.fakeHost.open.size, 0, "upstream stream was cancelled");
  assert.equal(h.gateway.openCount(sessionId), 0);
  assert.equal(h.gateway.devices.list().length, 0, "the remembered device is revoked too");
  assert.equal(jar.size, 0, "cookies cleared");
  assert.ok(h.fakeHost.revokes.some((n) => n && n.sessionIds && n.sessionIds.includes(sessionId)));
  assert.equal((await h.request({ path: "/api/library", jar })).status, 401);
}));

test("logout needs the session CSRF token", () => withHarness({}, async (h) => {
  const { jar } = await h.login();
  const res = await h.request({ method: "POST", path: "/logout", jar, headers: { origin: ORIGIN } });
  assert.equal(res.status, 403);
  assert.equal((await h.request({ path: "/api/session", jar })).status, 200);
}));

test("idle expiry: playback bytes count as activity, /api/session polling does not", () => withHarness({ limits: { mediaActivityIntervalMs: 0 } }, async (h) => {
  const { jar } = await h.login();
  h.clock.advance(20 * MIN);
  assert.equal((await h.request({ path: "/api/session", jar })).status, 200);
  h.clock.advance(11 * MIN);
  assert.equal((await h.request({ path: "/api/session", jar })).status, 401, "heartbeats do not extend idle time");

  const second = await h.login();
  const stream = await h.request({ path: `/s/${TOKEN}/media/slow`, jar: second.jar, abortAfterHeaders: true });
  stream.res.resume();
  for (let i = 0; i < 4; i++) {
    h.clock.advance(20 * MIN);
    await tick(60);
    h.gateway.sweep();
  }
  assert.equal(h.gateway.sessions.list().length, 1, "an active stream keeps the session alive past 30 minutes");
  const closed = new Promise((r) => stream.res.on("close", r));
  h.clock.advance(12 * 60 * MIN);
  h.gateway.sweep();
  await closed;
  assert.equal(h.gateway.sessions.list().length, 0, "absolute expiry closes even an active stream");
}));

test("remember device: restores after session loss and restart, rotates, and dies with password reset", () => withHarness({}, async (h) => {
  const { jar } = await h.login({ rememberDevice: true });
  const first = jar.get("__Host-lumex_remember");
  assert.match(first, /^[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/);
  h.clock.advance(31 * MIN);
  const restored = await h.request({ path: "/api/library", jar });
  assert.equal(restored.status, 200);
  assert.notEqual(jar.get("__Host-lumex_remember"), first, "credential rotated on use");
  assert.match(restored.setCookie.find((c) => c.startsWith("__Host-lumex_remember=")), /Max-Age=\d+/);

  h.gateway.sessions.revokeAll("shutdown"); // simulate a restart: live sessions are gone
  jar.delete("__Host-lumex_session");
  assert.equal((await h.request({ path: "/api/session", jar })).status, 200);

  const stolen = new Map([["__Host-lumex_remember", first]]);
  h.clock.advance(2 * MIN);
  assert.equal((await h.request({ path: "/api/session", jar: stolen })).status, 401, "a rotated-out credential fails");
  assert.equal(h.gateway.devices.list().length, 0, "and revokes the device");
  assert.equal(h.gateway.sessions.list().length, 0);

  const again = await h.login({ rememberDevice: true });
  await h.gateway.setPassword("a different long passphrase");
  again.jar.delete("__Host-lumex_session");
  assert.equal((await h.request({ path: "/api/session", jar: again.jar })).status, 401);
}));

test("a browser that lost its session cookie keeps one session and one device", () => withHarness({}, async (h) => {
  const { jar } = await h.login({ rememberDevice: true });
  const [original] = h.gateway.sessions.list();
  jar.delete("__Host-lumex_session"); // browser closed; the server session is still live
  assert.equal((await h.request({ path: "/api/session", jar })).status, 200);
  const sessions = h.gateway.sessions.list();
  assert.equal(sessions.length, 1, "the unreachable earlier session ends");
  assert.notEqual(sessions[0].sessionId, original.sessionId);
  assert.equal(h.gateway.devices.list().length, 1);

  // Idle-expired sessions never appear in the listing, even before another request sweeps them.
  h.clock.advance(31 * MIN);
  assert.equal(h.gateway.sessions.list().length, 0);
}));

test("browser pages skip sign-in when the desktop viewer listener closes", () => withHarness({}, async (h) => {
  assert.equal((await h.request({ path: "/login" })).status, 200);
  await h.fakeHost.close();
  for (const path of ["/", "/login", "/player"]) {
    const res = await h.request({ path });
    assert.equal(res.status, 503);
    assert.equal(res.headers.location, undefined);
    assert.equal(res.headers["set-cookie"], undefined);
  }
}));

test("backend failure fails closed with a generic 503", () => withHarness({}, async (h) => {
  const { jar } = await h.login();
  h.fakeHost.down = true;
  const res = await h.request({ path: "/api/library", jar });
  assert.equal(res.status, 503);
  assert.deepEqual(res.json, { ok: false, error: "unavailable" });
}));

test("no password configured: login is unavailable, nothing else opens", () => withHarness({ setPassword: false }, async (h) => {
  const { res } = await h.login();
  assert.equal(res.status, 503);
  assert.equal(res.json.error, "unavailable");
  assert.equal((await h.request({ path: "/api/library" })).status, 401);
}));

test("logs never contain passwords, cookies or tokens", () => withHarness({}, async (h) => {
  const { jar, session } = await h.login({ rememberDevice: true });
  await h.login({ password: "wrong password here" });
  await h.request({ path: `/s/${TOKEN}/media/m1`, jar });
  const text = JSON.stringify(h.events);
  for (const secret of [PASSWORD, "wrong password here", session.csrfToken, ...jar.values(), TOKEN, "/api/"]) {
    assert.equal(text.includes(secret), false, secret);
  }
}));

const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "src", "web-share");
const hasFrontend = fs.existsSync(path.join(FRONTEND_DIR, "login.html")) && fs.existsSync(path.join(FRONTEND_DIR, "assets", "login.js"));

test("frontend login template: token injected, four anonymous assets, the rest of /assets stays private",
  { skip: !hasFrontend && "frontend login assets not present" },
  () => withHarness({ loginDir: FRONTEND_DIR }, async (h) => {
    const page = await h.request({ path: "/login" });
    assert.equal(page.status, 200);
    assert.equal(page.body.includes("__LUMEX_CSRF_TOKEN__"), false);
    assert.match(page.body, /name="csrfToken" value="\d+\.[A-Za-z0-9_-]{43}"/);
    assert.match(page.headers["content-security-policy"], /font-src 'self'/);
    for (const p of ["/assets/login.js", "/assets/login.css", "/assets/tokens.css", "/assets/fonts/Inter.ttf"]) {
      assert.equal((await h.request({ path: p })).status, 200, p);
    }
    assert.equal((await h.request({ path: "/assets/api.js" })).status, 401);
    assert.equal(h.fakeHost.requests.length, 0);
    assert.equal((await h.login()).res.status, 200, "the injected token works for POST /login");
  }));

test("parallel requests restoring from one remember cookie share a single new session", () => withHarness({}, async (h) => {
  const { jar } = await h.login({ rememberDevice: true });
  h.clock.advance(31 * MIN);
  jar.delete("__Host-lumex_session");
  const cookieOnly = () => h.request({ path: "/api/library", jar: new Map(jar) });
  const results = await Promise.all([cookieOnly(), cookieOnly(), cookieOnly()]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.equal(h.gateway.sessions.list().length, 1);
  assert.equal(results.filter((r) => r.setCookie.some((c) => c.startsWith("__Host-lumex_session="))).length, 1);
}));

test("an unusable login directory fails closed at startup", async () => {
  const { buildConfig } = await import("../src/config.mjs");
  const { createGateway } = await import("../src/gateway.mjs");
  const { EDGE_KEY: e, SERVICE_KEY, MANAGEMENT_KEY, tempDir } = await import("./helpers.mjs");
  const dir = tempDir();
  try {
    const config = buildConfig({ hosts: [HOST], edgeKey: e, serviceKey: SERVICE_KEY, managementKey: MANAGEMENT_KEY, stateDir: dir, loginDir: dir });
    assert.throws(() => createGateway({ config }), /login assets unusable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("revoking a remembered session prevents immediate cookie restoration", () => withHarness({}, async h => {
  const { jar } = await h.login({ rememberDevice: true });
  assert.equal(h.gateway.revokeSession(h.gateway.sessions.list()[0].sessionId), true);
  assert.equal((await h.request({ path: "/api/session", jar })).status, 401);
  assert.equal(h.gateway.devices.list().length, 0);
}));

test("cold stream header timeout fails closed and leaves the session usable", () =>
  withHarness({ limits: { upstreamHeadersTimeoutMs: 100 } }, async h => {
    const { jar } = await h.login();
    assert.equal((await h.request({ path: "/s/" + TOKEN + "/media/cold", jar })).status, 503);
    assert.equal((await h.request({ path: "/api/library", jar })).status, 200);
  }));

test("a password reset during an in-flight login refuses the old password", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = await startHarness({ verifyPassword: async () => { await gate; return true; } });
  try {
    const pending = h.login({ rememberDevice: true });
    await tick(20);
    await h.gateway.setPassword("a different long passphrase");
    release();
    const { res } = await pending;
    assert.equal(res.status, 401);
    assert.equal(h.gateway.sessions.list().length, 0);
    assert.equal(h.gateway.devices.list().length, 0);
  } finally {
    await h.close();
  }
});

test("a rotated-out remember secret never mints a session once no sibling exists", () => withHarness({}, async (h) => {
  const { jar } = await h.login({ rememberDevice: true });
  const first = jar.get("__Host-lumex_remember");
  h.clock.advance(31 * MIN);
  jar.delete("__Host-lumex_session");
  assert.equal((await h.request({ path: "/api/library", jar })).status, 200, "rotates");
  h.gateway.sessions.revokeAll("shutdown"); // restart inside the grace window
  const old = new Map([["__Host-lumex_remember", first]]);
  assert.equal((await h.request({ path: "/api/session", jar: old })).status, 401);
  assert.equal(h.gateway.sessions.list().length, 0);
}));

test("an explicit :443 in Host names the same origin; other ports do not", () => withHarness({}, async (h) => {
  assert.equal((await h.request({ path: "/login", headers: { host: HOST + ":443" } })).status, 200);
  assert.equal((await h.request({ path: "/login", headers: { host: HOST + ":8443" } })).status, 421);
}));

const REMEMBER = "__Host-lumex_remember";
const SESSION = "__Host-lumex_session";
const APP_HEADERS = { "x-lumex-client": "desktop", "x-lumex-device-name": encodeURIComponent("Vardagsrum åäö") };
const appLogin = (h, opts = {}) => h.login({ rememberDevice: true, headers: APP_HEADERS, ...opts });
const cookieOnly = (jar) => new Map([[REMEMBER, jar.get(REMEMBER)]]);
const cleared = (res, name) => res.setCookie.some((c) => c.startsWith(`${name}=;`));

test("desktop app: the same credential restores after restarts and far beyond 30 days", () => withHarness({}, async (h) => {
  const { res, jar } = await appLogin(h);
  const credential = jar.get(REMEMBER);
  assert.match(credential, /^[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/);
  assert.match(res.setCookie.find((c) => c.startsWith(`${REMEMBER}=`)), /Max-Age=34560000$/);
  const [device] = h.gateway.devices.list();
  assert.deepEqual([device.kind, device.name, device.expiresAtMs], ["app", "Vardagsrum åäö", null]);

  for (let i = 0; i < 4; i++) {
    h.gateway.sessions.revokeAll("shutdown"); // a restart drops live sessions and rereads the file
    h.gateway.devices.load();
    h.clock.advance(45 * 24 * 60 * MIN);
    const restored = await h.request({ path: "/api/library", jar });
    assert.equal(restored.status, 200);
    assert.equal(jar.get(REMEMBER), credential, "never rotated");
    assert.match(restored.setCookie.find((c) => c.startsWith(`${REMEMBER}=`)), /Max-Age=34560000$/, "cookie lifetime refreshed");
  }
  assert.equal(h.gateway.devices.list()[0].lastUsedAtMs, h.clock.t);
  assert.equal(JSON.stringify(h.events).includes("Vardagsrum"), false, "names are not logged");
}));

test("desktop app: parallel restores all succeed and each gets a working session", () => withHarness({}, async (h) => {
  const { jar } = await appLogin(h);
  h.clock.advance(13 * 60 * MIN);
  const jars = Array.from({ length: 8 }, () => new Map(jar)); // dead session cookie plus the credential
  const results = await Promise.all(jars.map((j) => h.request({ path: "/api/library", jar: j })));
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 200);
    assert.equal(cleared(r, SESSION), false, "no response clears the session cookie");
    jars[i].delete(REMEMBER);
    assert.equal((await h.request({ path: "/api/session", jar: jars[i] })).status, 200, "its session outlives the siblings");
  }
  h.clock.advance(2 * MIN);
  assert.equal((await h.request({ path: "/api/session", jar: cookieOnly(jar) })).status, 200);
  assert.equal(h.gateway.sessions.list().length, 1, "unused older siblings end at the next restore");
}));

test("desktop app: restoring does not cut a playing stream", () => withHarness({}, async (h) => {
  const { jar } = await appLogin(h);
  const stream = await h.request({ path: `/s/${TOKEN}/media/slow`, jar, abortAfterHeaders: true });
  let closed = false;
  stream.res.on("close", () => { closed = true; });
  stream.res.resume();
  h.clock.advance(5 * MIN);
  assert.equal((await h.request({ path: "/api/library", jar: cookieOnly(jar) })).status, 200);
  await tick(60);
  assert.equal(closed, false);
  assert.equal(h.gateway.sessions.list().length, 2);
  stream.req.destroy();
}));

test("desktop app: sessions per device stay bounded and busy ones are never cut", () =>
  withHarness({ limits: { maxSessionsPerAppDevice: 3 } }, async (h) => {
    const { jar } = await appLogin(h);
    for (let i = 0; i < 6; i++) assert.equal((await h.request({ path: "/api/session", jar: cookieOnly(jar) })).status, 200);
    assert.equal(h.gateway.sessions.list().length, 3);
    const open = () => h.request({ path: `/s/${TOKEN}/media/slow`, jar: cookieOnly(jar), abortAfterHeaders: true });
    const streams = [await open(), await open(), await open()];
    for (const s of streams) s.res.resume();
    assert.equal((await h.request({ path: "/api/library", jar: cookieOnly(jar) })).status, 200, "served without a new session");
    assert.equal(h.gateway.sessions.list().length, 3);
    assert.equal(streams.some((s) => s.res.destroyed), false);
    for (const s of streams) s.req.destroy();
  }));

test("ending all sessions keeps remembered devices, so they come back when the host does", () => withHarness({}, async (h) => {
  const app = await appLogin(h);
  const browser = await h.login({ rememberDevice: true });
  h.gateway.endAllSessions();
  assert.equal(h.gateway.sessions.list().length, 0);
  assert.equal(h.gateway.devices.list().length, 2);
  assert.equal((await h.request({ path: "/api/session", jar: app.jar })).status, 200);
  assert.equal((await h.request({ path: "/api/session", jar: browser.jar })).status, 200);
}));

test("desktop app: revoke, revoke-all, logout and a password reset each end it", () => withHarness({}, async (h) => {
  const ended = async (jar) => {
    const res = await h.request({ path: "/api/session", jar });
    assert.equal(res.status, 401);
    assert.equal(cleared(res, REMEMBER), true);
    assert.equal(h.gateway.devices.list().length, 0);
  };
  const a = await appLogin(h);
  assert.equal(h.gateway.revokeDevice(h.gateway.devices.list()[0].deviceId), true);
  await ended(a.jar);
  const b = await appLogin(h);
  h.gateway.revokeAll();
  await ended(b.jar);
  const c = await appLogin(h);
  const kept = new Map(c.jar);
  await h.request({ method: "POST", path: "/logout", jar: c.jar, headers: { origin: ORIGIN, "x-lumex-csrf": c.session.csrfToken } });
  await ended(kept);
  const d = await appLogin(h);
  await h.gateway.setPassword("a different long passphrase");
  await ended(d.jar);
}));

test("desktop app: signing in again replaces the old device; other clients stay browsers", () => withHarness({}, async (h) => {
  const { jar } = await appLogin(h);
  const [first] = h.gateway.devices.list();
  // The client fetches the form without its credential, then posts with it.
  const fresh = new Map();
  const page = await h.request({ path: "/login", jar: fresh });
  fresh.set(REMEMBER, jar.get(REMEMBER));
  const again = await h.request({
    method: "POST", path: "/login", jar: fresh, json: { password: PASSWORD, rememberDevice: true },
    headers: { origin: ORIGIN, "x-lumex-csrf": /name="csrfToken" value="([^"]+)"/.exec(page.body)[1], ...APP_HEADERS },
  });
  assert.equal(again.status, 200);
  const [second, ...rest] = h.gateway.devices.list();
  assert.equal(rest.length, 0);
  assert.notEqual(second.deviceId, first.deviceId);

  await appLogin(h, { headers: { "x-lumex-client": "desktop", "x-lumex-device-name": "%E0%A4%A" } });
  await appLogin(h, { headers: { "x-lumex-client": "phone", "x-lumex-device-name": "Phone" } });
  await h.login({ headers: APP_HEADERS }); // not remembered: no device
  assert.deepEqual(h.gateway.devices.list().slice(1).map((d) => [d.kind, d.name, d.expiresAtMs === null]),
    [["app", "", true], ["browser", "", false]]);
}));

test("a full device list still remembers a new login by evicting one without a live session", () =>
  withHarness({ limits: { maxRememberedDevices: 2 } }, async (h) => {
    const a = await appLogin(h);
    h.clock.advance(31 * MIN); // its session idles out
    const b = await appLogin(h);
    const c = await appLogin(h);
    assert.equal(c.jar.has(REMEMBER), true);
    assert.equal((await h.request({ path: "/api/session", jar: a.jar })).status, 401, "the unused device made room");
    assert.equal((await h.request({ path: "/api/session", jar: b.jar })).status, 200);
  }));

test("browser: a late grace-window response never clears the session cookie", () => withHarness({}, async (h) => {
  const { jar } = await h.login({ rememberDevice: true });
  h.clock.advance(31 * MIN);
  const late = new Map(jar);
  assert.equal(cleared(await h.request({ path: "/api/library", jar }), SESSION), false);
  const graced = await h.request({ path: "/api/library", jar: late });
  assert.equal(graced.status, 200);
  assert.deepEqual(graced.setCookie, []);
  const dead = new Map([[SESSION, late.get(SESSION)]]);
  assert.equal(cleared(await h.request({ path: "/api/session", jar: dead }), SESSION), true, "signed out: the dead cookie is cleared");
}));

test("POST /api/copy-url: desktop apps can queue URL transfers, browsers and malformed bodies are rejected", () => withHarness({}, async (h) => {
  const { jar, session } = await appLogin(h);
  const csrf = { "x-lumex-csrf": session.csrfToken, origin: ORIGIN, "content-type": "application/json" };

  // Browsers always send Sec-Fetch-Dest and are refused.
  const browserRes = await h.request({
    method: "POST",
    path: "/api/copy-url",
    jar,
    headers: { ...csrf, "sec-fetch-dest": "empty" },
    body: JSON.stringify({ url: "https://cdn.example.test/movie.mkv" }),
  });
  assert.equal(browserRes.status, 403);
  assert.equal(h.fakeHost.requests.filter((r) => r.url === "/api/copy-url").length, 0);

  // Valid desktop request (including long signed URL > 4 KiB) is validated and forwarded cleanly.
  const longUrl = `https://cdn.example.test/movie.mkv?sig=${"a".repeat(4500)}`;
  const okRes = await h.request({
    method: "POST",
    path: "/api/copy-url",
    jar,
    headers: csrf,
    body: JSON.stringify({
      url: `  ${longUrl}  `,
      filename: "Movie (2024).mkv",
      dest: "Action",
      cookie: "sid=abc",
      deepClean: true,
      copies: ["1080p", "4k"],
      folderId: "f1",
    }),
  });
  assert.equal(okRes.status, 200);
  const forwarded = h.fakeHost.requests.filter((r) => r.url === "/api/copy-url");
  assert.equal(forwarded.length, 1);
  assert.deepEqual(JSON.parse(forwarded[0].body), {
    url: longUrl,
    filename: "Movie (2024).mkv",
    dest: "Action",
    cookie: "sid=abc",
    deepClean: true,
    copies: ["1080p", "4k"],
    folderId: "f1",
  });

  // Invalid schemes, unknown fields, and bad filenames are rejected before reaching the host.
  for (const bad of [
    { url: "file:///etc/passwd" },
    { url: "https://cdn.example.test/a.mkv", extra: 1 },
    { url: "https://cdn.example.test/a.mkv", filename: "../evil.mkv" },
    { url: "https://cdn.example.test/a.mkv", copies: ["720p"] },
  ]) {
    const res = await h.request({
      method: "POST",
      path: "/api/copy-url",
      jar,
      headers: csrf,
      body: JSON.stringify(bad),
    });
    assert.equal(res.status, 400);
  }
  assert.equal(h.fakeHost.requests.filter((r) => r.url === "/api/copy-url").length, 1);
}));
