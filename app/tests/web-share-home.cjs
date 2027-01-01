// Browser streaming on the home network: signing in, what is refused, and how it stays apart from the
// owner's domain. Everything listens on 127.0.0.1; the client's address is claimed by a test header.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const load = (name) => require(path.join(dist, "main", `${name}.js`));
const { createViewer } = load("web-share-viewer-server");
const { createPlaybackLimiters } = load("web-share-playback-bandwidth");
const { HomeShare } = load("home-share");
const { deviceNameFromUserAgent } = load("home-share-server");
const pagesDir = path.join(dist, "web-share");

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const LAN = { address: "127.0.0.1", netmask: "255.255.255.0", mac: "" };
const ROUTER = "3c:22:fb:01:0a:ff";

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function makeViewer(t) {
  const segments = [];
  const viewer = createViewer({
    pagesDir, limiters: createPlaybackLimiters(), cancelClient() {},
    setFavorite: () => true, setWatchlist: () => true,
    catalog: {
      library: async () => ({ movies: [{ id: "fixture", title: "Test", playable: true, delivery: "hls" }], continueWatching: [], watchlist: [] }),
      isShared: (id) => id === "fixture", isMoviePlayable: () => true,
      openMedia: async () => null, openOriginal: async () => null, openPoster: async () => null, openArt: async () => null,
      streaming: {
        // Playlists are complete. Segments stay open, as while someone watches.
        hls: async (_id, file) => {
          if (file === "master.m3u8") return { contentType: "application/vnd.apple.mpegurl", body: Buffer.from("#EXTM3U") };
          const body = new Readable({ read() {} });
          body.push("x");
          segments.push(body);
          return { contentType: "video/mp4", body };
        },
        subtitle: async () => null,
      },
    },
  });
  t.after(() => viewer.close());
  return { viewer, segments };
}

function send(port, { method = "GET", path: target = "/", headers = {}, json, origin = true, from, ua = IPHONE, host } = {}) {
  return new Promise((resolve, reject) => {
    const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
    const req = http.request({
      host: "127.0.0.1", port, method, path: target, agent: false,
      headers: {
        host: host ?? `127.0.0.1:${port}`, "user-agent": ua, ...(from ? { "x-test-from": from } : {}),
        ...(body ? { "content-type": "application/json", "content-length": body.length, ...(origin ? { origin: `http://127.0.0.1:${port}` } : {}) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", () => {});
      res.on("close", () => {
        const text = Buffer.concat(chunks).toString();
        let parsed;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json: parsed, complete: res.complete });
      });
    });
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

function makeHome(t, { lans = [LAN], store = {}, mdns = null, macOf = async () => null, now, viewer = makeViewer(t).viewer } = {}) {
  const env = { lans, store, viewer, macOf, channels: [], tailscale: null };
  env.home = new HomeShare({
    interfaces: () => env.lans,
    tailscaleAddress: () => env.tailscale,
    macOf: (ip) => env.macOf(ip),
    async openViewer() {
      const key = crypto.randomBytes(32).toString("base64url");
      const channel = { ...await viewer.openChannel({ key, port: 0 }), key };
      env.channels.push(channel);
      return channel;
    },
    startMdns: async () => (mdns ? { hostName: mdns, stop: async () => {} } : null),
    playingSessions: () => new Set(viewer.snapshot().playbacks.map((p) => p.sessionId)),
    settings: { load: () => store.settings ?? null, save: (s) => { store.settings = structuredClone(s); } },
    trust: { load: () => store.trust ?? null, save: (d) => { store.trust = structuredClone(d); } },
    pagesDir,
    ports: [0],
    ...(now ? { now } : {}),
    clientAddress: (req) => req.headers["x-test-from"] || req.socket.remoteAddress,
  });
  t.after(() => env.home.closeNow());
  env.port = () => Number(new URL(env.home.getState().ipUrl).port);
  env.tailscalePort = () => Number(new URL(env.home.getState().tailscale.url).port);
  return env;
}

async function signIn(env, { port = env.port(), from, ...options } = {}) {
  const { code } = env.home.getState(true);
  const res = await send(port, { method: "POST", path: "/login", json: { code }, from, ...options });
  assert.equal(res.status, 200, res.text);
  const cookie = res.headers["set-cookie"][0].split(";")[0];
  const session = (await send(port, { path: "/api/session", headers: { cookie }, from })).json;
  return { cookie, csrf: { cookie, "x-lumex-csrf": session.csrfToken }, session };
}

async function play(env, { cookie }, { port = env.port(), from } = {}) {
  const { json } = await send(port, { path: "/api/stream/fixture", headers: { cookie }, from });
  assert.match(json.token, /^[\w-]{32}$/);
  return json.token;
}

test("a phone signs in with the code once and can then browse and play", async (t) => {
  const env = makeHome(t);
  await env.home.setEnabled(true);
  assert.equal(env.home.getState().status, "on");
  assert.equal(env.home.getState().code, undefined, "no code unless the Sharing page is open");

  const page = await send(env.port());
  assert.equal(page.status, 303);
  assert.equal(page.headers.location, "/login");
  const connect = await send(env.port(), { path: "/login" });
  assert.match(connect.text, /Connect to Lumex/);
  for (const asset of [...connect.text.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)].map((m) => m[1])) {
    assert.equal((await send(env.port(), { path: asset })).status, 200, asset);
  }
  assert.equal((await send(env.port(), { path: "/api/library" })).status, 401);
  assert.equal((await send(env.port(), { path: "/assets/app-ui/app.js" })).status, 401);

  const { code } = env.home.getState(true);
  const reply = await send(env.port(), { method: "POST", path: "/login", json: { code } });
  const [cookieHeader] = reply.headers["set-cookie"];
  assert.match(cookieHeader, /HttpOnly; SameSite=Strict; Max-Age=/);
  assert.doesNotMatch(cookieHeader, /Secure/, "a Secure cookie is not stored over http");
  const cookie = cookieHeader.split(";")[0];

  const { json: session } = await send(env.port(), { path: "/api/session", headers: { cookie } });
  assert.equal(session.role, "viewer");
  assert.ok(session.permissions.includes("play"));
  assert.match((await send(env.port(), { headers: { cookie } })).text, /<html/i);
  assert.equal((await send(env.port(), { path: "/api/library", headers: { cookie } })).json.movies[0].id, "fixture");
  const token = await play(env, { cookie });
  const hls = await send(env.port(), { path: `/s/${token}/hls/fixture/master.m3u8`, headers: { cookie, range: "bytes=0-1", "if-range": '"x"' } });
  assert.equal(hls.status, 200, "a ranged playlist request gets the whole playlist");
  assert.equal(hls.text, "#EXTM3U");

  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code } })).status, 401, "a code works once");
  assert.deepEqual(env.home.getState().devices.map((d) => d.name), ["iPhone (Safari)"]);
  const again = await send(env.port(), { path: "/login", headers: { cookie } });
  assert.equal(again.status, 303);
  assert.equal(again.headers.location, "/#");
});

test("the QR code signs in once, and opening its page does not use it up", async (t) => {
  const env = makeHome(t);
  await env.home.setEnabled(true);
  const shown = env.home.getState(true);
  assert.ok(shown.qr.size > 20 && shown.qr.path);
  assert.equal(JSON.stringify(shown).includes(env.home.inviteToken), false, "the renderer only gets the drawing");
  await send(env.port(), { path: "/login" });
  const invite = env.home.inviteToken;
  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { invite } })).status, 200);
  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { invite } })).status, 401);
  assert.notEqual(env.home.getState(true).code, shown.code, "a fresh code is ready for the next device");
});

test("wrong guesses lock the code until New code is pressed", async (t) => {
  let time = Date.now();
  const env = makeHome(t, { now: () => time });
  await env.home.setEnabled(true);
  const { code } = env.home.getState(true);
  const wrong = code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code: wrong } })).status, 401);
  }
  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code } })).status, 401, "even the right code");
  const locked = env.home.getState(true);
  assert.equal(locked.codeLocked, true);
  assert.equal(locked.code, undefined);
  env.home.newCode();
  const next = env.home.getState(true).code;
  for (let i = 0; i < 4; i += 1) await send(env.port(), { method: "POST", path: "/login", json: { code: "x" } });
  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code: next } })).status, 429, "one device gets ten tries a minute");
  time += 61_000;
  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code: next } })).status, 200);
});

test("an unused code is replaced after five minutes", async (t) => {
  let time = Date.now();
  const env = makeHome(t, { now: () => time });
  await env.home.setEnabled(true);
  const { code } = env.home.getState(true);
  time += 5 * 60_000;
  assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code } })).status, 401);
  assert.match(env.home.getState(true).code, /^\d{6}$/);
});

test("only the home network's own addresses and names are answered", async (t) => {
  const env = makeHome(t, { mdns: "lumex.local" });
  await env.home.setEnabled(true);
  await tick();
  const port = env.port();
  assert.equal(env.home.getState().url, `http://lumex.local:${port}`);
  for (const from of ["8.8.8.8", "100.64.0.7", "192.168.1.5", "10.0.0.4"]) {
    await assert.rejects(send(port, { from, path: "/login" }), /socket hang up|ECONNRESET/, from);
  }
  assert.equal((await send(port, { path: "/login", host: `lumex.local:${port}` })).status, 200);
  for (const host of ["evil.example", `evil.example:${port}`, `other.local:${port}`, "127.0.0.1", "lumex.local"]) {
    assert.equal((await send(port, { path: "/login", host })).status, 403, host);
  }
});

test("other web pages cannot sign in or change anything", async (t) => {
  const env = makeHome(t);
  await env.home.setEnabled(true);
  const { code } = env.home.getState(true);
  for (const origin of ["http://evil.example", "null", ""]) {
    assert.equal((await send(env.port(), { method: "POST", path: "/login", json: { code }, headers: { origin } })).status, 403);
  }
  const phone = await signIn(env);
  const favorite = (headers) => send(env.port(), { method: "POST", path: "/api/favorite", json: { movieId: "fixture", on: true }, headers });
  assert.equal((await favorite({ cookie: phone.cookie })).status, 403, "no CSRF token");
  assert.equal((await favorite({ ...phone.csrf, origin: "http://evil.example" })).status, 403);
  assert.equal((await favorite(phone.csrf)).status, 200);
  assert.equal((await send(env.port(), { method: "POST", path: "/logout", headers: { cookie: phone.cookie } })).status, 403);
});

test("original files and the desktop app's actions are refused", async (t) => {
  const env = makeHome(t);
  await env.home.setEnabled(true);
  const phone = await signIn(env);
  const token = await play(env, phone);
  for (const target of [`/s/${token}/file/fixture`, `/s/${token}/media/fixture`]) {
    assert.equal((await send(env.port(), { path: target, headers: phone.csrf })).status, 403, target);
  }
  assert.equal((await send(env.port(), { method: "POST", path: "/api/copy-url", json: { url: "https://example.com/a" }, headers: phone.csrf })).status, 403);
  assert.equal((await send(env.port(), { method: "POST", path: "/api/prefetch", json: { movieId: "fixture", reason: "page" }, headers: phone.csrf })).status, 403);
  assert.equal((await send(env.port(), { path: "/__gateway/revoke", headers: phone.csrf })).status, 404);
});

test("removing a device ends what it is watching at once", async (t) => {
  const env = makeHome(t);
  await env.home.setEnabled(true);
  const phone = await signIn(env);
  const token = await play(env, phone);
  const watching = send(env.port(), { path: `/s/${token}/hls/fixture/a0-aac/0.m4s`, headers: { cookie: phone.cookie } }).catch(() => ({ complete: false }));
  await tick();
  const [device] = env.home.getState().devices;
  assert.equal(device.watching, true);
  assert.equal(env.home.isStreaming(), true);
  env.home.removeDevice(device.deviceId);
  assert.equal((await watching).complete, false);
  assert.equal(env.viewer.snapshot().playbacks.length, 0);
  assert.deepEqual(env.home.getState().devices, []);
  assert.equal((await send(env.port(), { path: "/api/library", headers: { cookie: phone.cookie } })).status, 401);
});

test("signing out on the phone forgets it", async (t) => {
  const env = makeHome(t);
  await env.home.setEnabled(true);
  const phone = await signIn(env);
  const out = await send(env.port(), { method: "POST", path: "/logout", headers: { ...phone.csrf, origin: `http://127.0.0.1:${env.port()}` } });
  assert.equal(out.status, 200);
  assert.match(out.headers["set-cookie"][0], /Max-Age=0/);
  assert.deepEqual(env.home.getState().devices, []);
});

test("it stays on across restarts, and devices stay connected", async (t) => {
  const store = {};
  const first = makeHome(t, { store });
  await first.home.setEnabled(true);
  const phone = await signIn(first);
  first.home.closeNow();

  const second = makeHome(t, { store });
  await second.home.startSaved();
  assert.equal(second.home.getState().status, "on");
  const back = await send(second.port(), { path: "/assets/app-ui/app.js", headers: { cookie: phone.cookie } });
  assert.equal(back.status, 200);
  assert.ok(back.headers["set-cookie"], "the cookie is renewed");
  assert.equal(back.headers["cache-control"], "no-store", "and that reply is not cached");

  await second.home.setEnabled(false);
  assert.equal(second.home.getState().status, "off");
  const third = makeHome(t, { store });
  await third.home.startSaved();
  assert.equal(third.home.getState().status, "off", "off stays off");
});

test("it pauses on another network and comes back at home", async (t) => {
  const store = {};
  const env = makeHome(t, { store, macOf: async () => ROUTER });
  await env.home.setEnabled(true);
  assert.equal(store.settings.network.routerMac, ROUTER);
  const port = env.port();

  env.lans = [{ ...LAN, netmask: "255.255.0.0" }];
  await env.home.startSaved();
  assert.equal(env.home.getState().status, "waiting");
  assert.match(env.home.getState().error, /different network/);
  await assert.rejects(send(port, { path: "/login" }), /ECONNREFUSED/);

  env.lans = [];
  await env.home.startSaved();
  assert.match(env.home.getState().error, /isn't connected/);
  assert.equal(env.home.isEnabled(), true);

  env.lans = [LAN];
  await env.home.startSaved();
  assert.equal(env.home.getState().status, "on");

  // A café with the same address range has another router.
  env.home.closeNow();
  const elsewhere = makeHome(t, { store, macOf: async () => "3c:22:fb:01:0a:aa" });
  await elsewhere.home.startSaved();
  assert.equal(elsewhere.home.getState().status, "waiting");
});

test("the router is recorded after a quick off and on, and a silent one never brings it back elsewhere", async (t) => {
  const store = {};
  const env = makeHome(t, { store, macOf: async () => ROUTER });
  await env.home.setEnabled(true);
  await env.home.setEnabled(false);
  await env.home.setEnabled(true);
  assert.equal(store.settings.network.routerMac, ROUTER);
  env.home.closeNow();

  const cafe = makeHome(t, { store, macOf: async () => "3c:22:fb:01:0a:aa" });
  await cafe.home.startSaved();
  assert.equal(cafe.home.getState().status, "waiting");
  cafe.macOf = async () => null;
  for (let i = 0; i < 10; i += 1) await cafe.home.startSaved();
  assert.equal(cafe.home.getState().status, "waiting");
  cafe.macOf = async () => ROUTER;
  await cafe.home.startSaved();
  assert.equal(cafe.home.getState().status, "on");
  cafe.home.closeNow();

  const silent = makeHome(t, { store });
  await silent.home.startSaved();
  assert.equal(silent.home.getState().status, "waiting", "asks a few times first");
  for (let i = 0; i < 6; i += 1) await silent.home.startSaved();
  assert.equal(silent.home.getState().status, "on");
});

const AWAY = "100.64.0.7";

/** Streaming at home and through Tailscale, with a phone playing on each. */
async function bothWays(t, options) {
  const env = makeHome(t, options);
  env.tailscale = "127.0.0.1";
  await env.home.setEnabled(true);
  assert.equal(env.home.getState().tailscale.url, undefined, "off until it is asked for");
  await env.home.setTailscale(true);
  const away = { port: env.tailscalePort(), from: AWAY };
  const phone = await signIn(env);
  const awayPhone = await signIn(env, away);
  await play(env, phone);
  await play(env, awayPhone, away);
  assert.equal(env.viewer.snapshot().playbacks.length, 2);
  return { env, away, phone, awayPhone };
}

test("Tailscale is a second way in, with the same code and only for Tailscale's own addresses", async (t) => {
  const { env, away, phone, awayPhone } = await bothWays(t);
  assert.equal(env.channels.length, 1, "both use one viewer");
  const state = env.home.getState(true);
  assert.notEqual(state.qr.path, state.tailscale.qr.path);
  assert.deepEqual(state.devices.map((d) => [d.name, d.watching]).sort(), [["iPhone (Safari) · Tailscale", true], ["iPhone (Safari)", true]]);
  for (const from of ["8.8.8.8", "192.168.1.5", "127.0.0.1", "100.63.0.1", "100.128.0.1"]) {
    await assert.rejects(send(away.port, { from, path: "/login" }), /socket hang up|ECONNRESET/, from);
  }
  await assert.rejects(send(env.port(), { from: AWAY, path: "/login" }), /socket hang up|ECONNRESET/);
  assert.equal((await send(away.port, { from: AWAY, path: "/login", host: `evil.example:${away.port}` })).status, 403);
  assert.equal((await send(away.port, { from: AWAY, path: "/api/library" })).status, 401);

  const device = state.devices.find((d) => d.name.endsWith("Tailscale"));
  env.home.removeDevice(device.deviceId);
  assert.equal(env.viewer.snapshot().playbacks.length, 1, "only the removed one stops");
  assert.equal((await send(away.port, { from: AWAY, path: "/api/library", headers: { cookie: awayPhone.cookie } })).status, 401);
  assert.equal((await send(env.port(), { path: "/api/library", headers: { cookie: phone.cookie } })).status, 200);
});

test("losing one way in leaves the other playing", async (t) => {
  const { env, away, awayPhone } = await bothWays(t);
  const homePort = env.port();
  env.lans = [];
  await env.home.startSaved();
  assert.equal(env.home.getState().status, "waiting");
  await assert.rejects(send(homePort, { path: "/login" }), /ECONNREFUSED/);
  assert.equal(env.viewer.snapshot().playbacks.length, 1);
  assert.ok(env.home.getState(true).code, "a phone can still be connected");
  assert.equal(env.home.getState(true).qr, undefined);

  env.lans = [LAN];
  await env.home.startSaved();
  await play(env, await signIn(env));
  env.tailscale = null;
  await env.home.startSaved();
  assert.deepEqual(env.home.getState().tailscale, { on: true, available: false });
  await assert.rejects(send(away.port, { from: AWAY, path: "/login" }), /ECONNREFUSED/);
  assert.equal(env.viewer.snapshot().playbacks.length, 1);

  env.tailscale = "127.0.0.1";
  await env.home.startSaved();
  await play(env, awayPhone, { port: env.tailscalePort(), from: AWAY });
  await env.home.setTailscale(false);
  assert.equal(env.home.getState().tailscale.url, undefined);
  assert.equal(env.viewer.snapshot().playbacks.length, 1);
  await env.home.setEnabled(false);
  assert.equal(env.viewer.snapshot().playbacks.length, 0);
});

test("the Tailscale choice is kept, and works after a restart away from home", async (t) => {
  const store = {};
  const env = makeHome(t, { store, macOf: async () => ROUTER });
  env.tailscale = "127.0.0.1";
  await env.home.setTailscale(true);
  assert.ok(env.home.getState().tailscale.url, "it does not need streaming at home");
  assert.equal(env.home.isEnabled(), true);
  await env.home.setEnabled(true);
  await env.home.setEnabled(false);
  assert.ok(env.home.getState().tailscale.url, "each has its own switch");
  await env.home.setEnabled(true);
  await env.home.setAll(false);
  assert.deepEqual([env.home.isEnabled(), env.home.getState().status, env.home.getState().tailscale.url], [false, "off", undefined]);
  await env.home.setAll(true);
  assert.equal(env.home.getState().status, "on");
  assert.equal(store.settings.network.routerMac, ROUTER);
  assert.ok(env.home.getState().tailscale.url);
  env.home.closeNow();

  const hotel = makeHome(t, { store, lans: [] });
  hotel.tailscale = "127.0.0.1";
  await hotel.home.startSaved();
  assert.equal(hotel.home.getState().status, "waiting");
  assert.ok(hotel.home.getState().tailscale.url);
});

test("the tray and panel switch controls only the domain where one is set up, and home otherwise", async () => {
  const { registerSharingIpcHandlers } = load("ipc/sharing");
  const state = { domain: false, home: true, setUp: true };
  const shown = [];
  const controller = registerSharingIpcHandlers(
    { handleTrusted() {}, getMainWindow: () => null, syncSharingPowerSaveBlocker() {}, choosePlaybackStart: async () => 0 },
    {
      isDomainSetUp: () => state.setUp, isLabEnabled: () => false,
      isViewerEnabled: () => state.domain, setViewerEnabled: async (on) => { state.domain = on; },
      onBrowserShareChanged: (on) => shown.push(on),
      homeShare: { isEnabled: () => state.home, setAll: async (on) => { state.home = on; }, getState: () => ({ status: "on", devices: [] }) },
      management: {
        getManagementState: async (viewerEnabled) => ({ viewerEnabled, gateway: { reachable: true, passwordConfigured: true }, sessions: [], devices: [] }),
        endAllSessions: async () => ({ ok: true }),
      },
    },
  );
  assert.equal((await controller.setBrowserStreaming(true)).ok, true);
  assert.deepEqual([state.domain, state.home, shown.at(-1)], [true, true, true]);
  await controller.setBrowserStreaming(false);
  assert.deepEqual([state.domain, state.home, shown.at(-1)], [false, true, false], "home stays on");
  state.setUp = false;
  await controller.setBrowserStreaming(false);
  assert.deepEqual([state.domain, state.home], [false, false]);
  await controller.setBrowserStreaming(true);
  assert.deepEqual([state.domain, state.home], [false, true]);
});

test("without a network it says so and stays off", async (t) => {
  const env = makeHome(t, { lans: [] });
  await env.home.setEnabled(true);
  const state = env.home.getState(true);
  assert.equal(state.status, "off");
  assert.match(state.error, /home network/);
  assert.equal(env.home.isEnabled(), false);
});

test("home and the owner's domain do not stop each other", async (t) => {
  const { viewer } = makeViewer(t);
  const env = makeHome(t, { viewer });
  const key = "d".repeat(40);
  const domain = await viewer.openChannel({ key, port: 0 });
  t.after(() => domain.close());
  await env.home.setEnabled(true);
  const phone = await signIn(env);
  await play(env, phone);

  const signed = (target, sid = "a".repeat(32), signingKey = key) => {
    const [time, expires] = [String(Date.now()), String(Date.now() + 60_000)];
    const parts = ["lumex-gateway-v1", "GET", target, sid, "shared", "viewer", expires, time];
    return {
      "x-lumex-gateway-session": sid, "x-lumex-gateway-profile": "shared", "x-lumex-gateway-role": "viewer",
      "x-lumex-gateway-expires": expires, "x-lumex-gateway-time": time,
      "x-lumex-gateway-proof": crypto.createHmac("sha256", signingKey).update(parts.join("\n")).digest("base64url"),
    };
  };
  const domainGet = (target) => send(domain.port, { path: target, headers: signed(target) });
  assert.equal((await domainGet("/api/stream/fixture")).status, 200);
  assert.equal(viewer.snapshot().playbacks.length, 2);
  assert.equal((await send(env.channels[0].port, { path: "/api/library", headers: signed("/api/library") })).status, 403,
    "the gateway's key does not open the home channel");

  // The gateway signs everyone out when it starts or its password changes.
  const body = JSON.stringify({ all: true });
  const time = String(Date.now());
  const proof = crypto.createHmac("sha256", key)
    .update(["lumex-gateway-revoke-v1", time, crypto.createHash("sha256").update(body).digest("hex")].join("\n")).digest("base64url");
  const revoke = await send(domain.port, { method: "POST", path: "/__gateway/revoke", json: { all: true }, origin: false,
    headers: { "x-lumex-gateway-time": time, "x-lumex-gateway-proof": proof } }).catch((err) => err);
  assert.equal(revoke.status, 204, String(revoke));
  assert.equal(viewer.snapshot().playbacks.length, 1, "the phone at home keeps playing");

  await tick();
  assert.equal((await domainGet("/api/stream/fixture")).status, 403, "that session is over");
  domain.close();
  assert.equal(viewer.snapshot().playbacks.length, 1);

  const again = await viewer.openChannel({ key, port: 0 });
  t.after(() => again.close());
  const target = "/api/stream/fixture";
  assert.equal((await send(again.port, { path: target, headers: signed(target, "b".repeat(32)) })).status, 200);
  await env.home.setEnabled(false);
  assert.equal(viewer.snapshot().playbacks.length, 1, "turning home off leaves the domain playing");
});

test("devices get names people recognise", () => {
  assert.equal(deviceNameFromUserAgent(IPHONE), "iPhone (Safari)");
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
  assert.equal(deviceNameFromUserAgent(mac), "Mac (Safari)");
  assert.equal(deviceNameFromUserAgent(mac, true), "iPad (Safari)");
  assert.equal(deviceNameFromUserAgent("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36"), "Android phone (Chrome)");
  assert.equal(deviceNameFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36 Edg/137.0.0.0"), "Windows PC (Edge)");
  assert.equal(deviceNameFromUserAgent(undefined), "Device");
});

test("the code page formats codes and reads only real invites", async () => {
  const page = await import(require("node:url").pathToFileURL(path.join(pagesDir, "assets", "connect.js")).href);
  assert.equal(page.formatCode("48a29 13999"), "482 913");
  assert.equal(page.formatCode("48"), "48");
  assert.equal(page.inviteFromHash(`#${"A".repeat(43)}`), "A".repeat(43));
  assert.equal(page.inviteFromHash("#settings"), null);
  assert.match(page.connectError("expired", true), /QR code/);
});

test("the real viewer serves home without turning the domain on, and quitting closes it", async (t) => {
  const host = load("web-share-host");
  t.after(() => host.closeWebShareViewerNow());
  const first = await host.openHomeViewerChannel();
  assert.notEqual(first.port, 47102);
  assert.equal(host.isWebShareViewerEnabled(), false);
  assert.equal(host.getWebShareViewerActivity().enabled, true);
  assert.equal((await send(first.port)).status, 403, "unsigned requests are refused");

  await host.setWebShareViewerEnabled(false);
  assert.equal((await send(first.port)).status, 403, "turning the domain off leaves home listening");
  first.close();
  await assert.rejects(send(first.port));
  assert.equal(host.getWebShareViewerActivity().enabled, false);

  // Turned off again before it had opened.
  const opening = host.openHomeViewerChannel();
  host.closeWebShareViewerNow();
  await assert.rejects(opening, /turned off/);
  const second = await host.openHomeViewerChannel();
  host.closeWebShareViewerNow();
  await assert.rejects(send(second.port));
});
