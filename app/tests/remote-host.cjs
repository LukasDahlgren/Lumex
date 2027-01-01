const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { waitFor } = require("./helpers/wait-for.cjs");
const { test } = require("node:test");

const {
  RemoteHostManager,
  extractLoginCsrfToken,
  isRemoteMoviePath,
  normalizeRemoteHostUrl,
  parseRemoteMovieId,
  remoteMoviePath,
} = require("../dist/main/remote-host");
const { CLUSTER_BYTES, pagedSubtitleFile } = require("../dist/main/paged-subtitles");

function createMemorySecretStore() {
  const key = crypto.randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]).toString("base64");
    },
    decrypt(encoded) {
      const buf = Buffer.from(encoded, "base64");
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const enc = buf.subarray(28);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
    },
  };
}

function parseCookieHeader(raw) {
  const out = new Map();
  for (const part of String(raw || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** In-process mock implementing the exact Lumex HTTPS Web Share Gateway contract. */
async function startMockGateway({ password = "super-secret-password-123", mediaBuffer = null, appDevices = false } = {}) {
  const preloginToken = "prelogin-cookie-value-123456";
  const preloginCsrf = "prelogin-csrf-token-abcdef123456";
  let currentSession = "sess-initial-1234567890abcdef";
  let currentRemember = "dev1.remember-secret-v1";
  let currentCsrf = "session-csrf-v1-abcdef123456";
  let rememberGeneration = 1;
  let sessionExpiredOnce = false;
  let off = false; // gateway up, Browser Access off
  let revoked = false;
  let intercept = null; // (req, res) => true when a test answered itself

  const sampleMedia = mediaBuffer || Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), // EBML/MKV magic bytes
    Buffer.alloc(1020, 0x42),
  ]);
  const samplePoster = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const sampleBackdrop = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const sampleVtt = Buffer.from("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello from host\n", "utf8");

  const movies = [
    {
      id: "driveMovie1",
      title: "Dune",
      year: 2021,
      posterUrl: "/api/poster/driveMovie1",
      backdropUrl: "/api/art/driveMovie1/backdrop",
      backdropUrls: ["/api/art/driveMovie1/backdrop"],
      cardBackdropUrl: "/api/art/driveMovie1/card-backdrop",
      logoUrl: "/api/art/driveMovie1/logo",
      durationSec: 9300,
      resumeSec: 1234,
      playable: true,
      delivery: "hls",
      overview: "A mythic and emotionally charged hero's journey.",
      badges: ["4K", "HDR10", "5.1", "Atmos"],
      director: "Denis Villeneuve",
      genres: ["Science Fiction", "Adventure"],
      cast: ["Timothee Chalamet"],
      roles: [
        { name: "Timothee Chalamet", character: "Paul Atreides", photoUrl: "/api/art/driveMovie1/cast-0" },
        { name: "Zendaya", character: "Chani", photoUrl: "https://evil.example.com/cast-1" },
      ],
      favorite: false,
      inWatchlist: false,
    },
    {
      id: "localPcMovie2",
      title: "Home Concert Recording",
      year: 2025,
      posterUrl: "/api/poster/localPcMovie2",
      durationSec: 3600,
      playable: true,
      delivery: "hls",
      badges: ["1080p"],
      favorite: true,
      inWatchlist: false,
    },
  ];

  const events = {
    subtitleReads: [],
    playbackPosts: [],
    favoritePosts: [],
    prefetchPosts: [],
    movieInfoRequests: 0,
    logoutCount: 0,
    posterRequests: 0,
    fileRanges: [],
    streamTokensIssued: 0,
    logins: [],
    logoutBodyBytes: [],
    redeems: 0,
    sessionChecks: 0,
  };
  let activeStreamToken = "";

  // A cookie-restoring request like the real gateway: any route may redeem the remember cookie. An older
  // gateway rotates it, and revokes the device when a rotated-out value comes back.
  const authenticate = (cookies, setCookies) => {
    if (cookies.get("__Host-lumex_session") === currentSession && currentSession) return true;
    if (cookies.has("__Host-lumex_session")) setCookies.push("__Host-lumex_session=; Path=/; Max-Age=0");
    const remember = cookies.get("__Host-lumex_remember");
    if (!remember) return false;
    if (remember !== currentRemember || revoked) {
      revoked = true;
      setCookies.push("__Host-lumex_remember=; Path=/; Max-Age=0");
      return false;
    }
    events.redeems += 1;
    rememberGeneration += 1;
    currentSession = `sess-restored-${rememberGeneration}`;
    if (!appDevices) currentRemember = `dev1.remember-secret-v${rememberGeneration}`;
    currentCsrf = `session-csrf-v${rememberGeneration}-abcdef123456`;
    setCookies.push(
      `__Host-lumex_session=${currentSession}; Path=/; Secure; HttpOnly; SameSite=Strict`,
      `__Host-lumex_remember=${currentRemember}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`,
    );
    return true;
  };

  const server = http.createServer(async (req, res) => {
    if (intercept && await intercept(req, res)) return;
    const urlPath = (req.url || "/").split("?", 1)[0];
    const method = req.method || "GET";
    const cookies = parseCookieHeader(req.headers.cookie);
    const origin = `http://127.0.0.1:${server.address().port}`;

    // Gateway rejects Authorization or x-lumex-gateway-* headers
    if (req.headers.authorization || Object.keys(req.headers).some((k) => k.startsWith("x-lumex-gateway-"))) {
      res.writeHead(403).end("forbidden");
      return;
    }

    if (method === "GET" && urlPath === "/login") {
      if (off) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unavailable" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": `__Host-lumex_prelogin=${preloginToken}; Path=/; Secure; HttpOnly; SameSite=Strict`,
      });
      res.end(`<form><input id="csrfTokenInput" type="hidden" name="csrfToken" value="${preloginCsrf}" /></form>`);
      return;
    }

    if (method === "POST" && urlPath === "/login") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      assert.equal(req.headers.origin, origin);
      assert.equal(req.headers["sec-fetch-site"], "same-origin");
      assert.equal(req.headers["x-lumex-csrf"], preloginCsrf);
      assert.equal(cookies.get("__Host-lumex_prelogin"), preloginToken);
      assert.deepEqual(Object.keys(body).sort(), ["password", "rememberDevice"]);
      events.logins.push({
        client: req.headers["x-lumex-client"], name: req.headers["x-lumex-device-name"], remember: cookies.get("__Host-lumex_remember"),
      });
      if (body.password !== password) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_credentials" }));
        return;
      }
      if (revoked) {
        revoked = false;
        currentSession = `sess-login-${events.logins.length}`;
        currentRemember = `dev2.remember-secret-${events.logins.length}`;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": [
          `__Host-lumex_session=${currentSession}; Path=/; Secure; HttpOnly; SameSite=Strict`,
          `__Host-lumex_remember=${currentRemember}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`,
        ],
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method === "POST" && urlPath === "/logout") {
      const bytes = (await readBody(req)).length;
      events.logoutBodyBytes.push(bytes);
      const live = cookies.get("__Host-lumex_session") === currentSession && currentSession;
      if (bytes || req.headers.origin !== origin || (live && req.headers["x-lumex-csrf"] !== currentCsrf)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      events.logoutCount += 1;
      currentSession = "";
      currentRemember = "";
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": [
          "__Host-lumex_session=; Path=/; Max-Age=0",
          "__Host-lumex_remember=; Path=/; Max-Age=0",
        ],
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Authenticated routes
    const setCookies = [];
    const signedIn = authenticate(cookies, setCookies);
    if (setCookies.length) res.setHeader("Set-Cookie", setCookies);
    if (urlPath === "/api/session") events.sessionChecks += 1;
    if (!signedIn) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthenticated" }));
      return;
    }
    if (method === "GET" && urlPath === "/api/session") {
      // The real gateway sends a BrowserSession, which has no `authenticated` field.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ role: "viewer", csrfToken: currentCsrf }));
      return;
    }

    if (method === "POST") {
      if (req.headers.origin !== origin || req.headers["sec-fetch-site"] !== "same-origin" || req.headers["x-lumex-csrf"] !== currentCsrf) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
    }

    if (off) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unavailable" }));
      return;
    }

    if (method === "GET" && urlPath === "/api/library") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        movies,
        watchlist: [],
        continueWatching: ["driveMovie1"],
      }));
      return;
    }

    if (method === "GET" && urlPath.startsWith("/api/movie/")) {
      const id = urlPath.slice("/api/movie/".length);
      events.movieInfoRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        movieId: id,
        delivery: "hls",
        audioTracks: [{ id: "a0", label: "English · 5.1", codec: "E-AC-3", channels: 6, delivered: "copy", default: true }],
        subtitleTracks: [
          { id: "s0", label: "English", language: "en", available: true },
          { id: "s1", label: "English · SDH", language: "en", available: true, pageSeconds: 30 },
          { id: "s2", label: "English · PGS", language: "en", available: true, pgsOverlay: true },
          { id: "s3", label: "Swedish", language: "sv", available: false },
          { id: "sc0", label: "Swedish (External)", language: "sv", available: true },
        ],
        playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC Main 10", width: 3840, height: 2160, hdr: "HDR10", bitrateKbps: 25000 },
      }));
      return;
    }

    if (method === "GET" && urlPath.startsWith("/api/poster/")) {
      events.posterRequests += 1;
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": samplePoster.length });
      res.end(samplePoster);
      return;
    }

    if (method === "GET" && urlPath.startsWith("/api/art/")) {
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": sampleBackdrop.length });
      res.end(sampleBackdrop);
      return;
    }

    if (method === "GET" && urlPath.startsWith("/api/stream/")) {
      events.streamTokensIssued += 1;
      activeStreamToken = crypto.randomBytes(24).toString("base64url");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: activeStreamToken, idleTimeoutSec: 30 }));
      return;
    }

    if (method === "POST" && urlPath === "/api/playback") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      events.playbackPosts.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method === "POST" && urlPath === "/api/prefetch") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      events.prefetchPosts.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method === "POST" && urlPath === "/api/favorite") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      events.favoritePosts.push(body);
      const target = movies.find((m) => m.id === body.movieId);
      if (target) target.favorite = Boolean(body.on);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, on: Boolean(body.on) }));
      return;
    }

    const hlsMatch = /^\/s\/([^/]+)\/hls\/([^/]+)\/(.+)$/.exec(urlPath);
    if ((method === "GET" || method === "HEAD") && hlsMatch) {
      if (hlsMatch[1] !== activeStreamToken) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      const qIdx = (req.url || "").indexOf("?");
      const query = qIdx >= 0 ? (req.url || "").slice(qIdx) : "";
      const body = Buffer.from(`#EXTM3U\n# movie=${hlsMatch[2]} sub=${hlsMatch[3]} query=${query}\n`, "utf8");
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": body.length });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    const fileMatch = /^\/s\/([^/]+)\/file\/([^/]+)$/.exec(urlPath);
    if ((method === "GET" || method === "HEAD") && fileMatch) {
      if (fileMatch[1] !== activeStreamToken) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      const range = req.headers.range;
      events.fileRanges.push({ method, range: range || null, movieId: fileMatch[2] });
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), sampleMedia.length - 1) : sampleMedia.length - 1;
        const slice = sampleMedia.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "video/x-matroska",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${sampleMedia.length}`,
          "Content-Length": slice.length,
        });
        res.end(method === "HEAD" ? undefined : slice);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/x-matroska",
        "Accept-Ranges": "bytes",
        "Content-Length": sampleMedia.length,
      });
      res.end(method === "HEAD" ? undefined : sampleMedia);
      return;
    }

    const subMatch = /^\/s\/([^/]+)\/subs\/([^/]+)\/([^/]+)\.vtt$/.exec(urlPath);
    if (method === "GET" && subMatch && subMatch[1] === activeStreamToken) {
      if (subMatch[3] !== "sc0") {
        // s1 comes in 30-second pages; s0 is whole, like a movie on the host's own disk.
        const query = new URL(req.url, "http://host").search;
        events.subtitleReads.push(`${subMatch[3]}${query}`);
        const page = Number(/^\?page=(\d+)$/.exec(query)?.[1] ?? 2);
        const time = (sec) => `00:${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}.000`;
        res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" });
        res.end(`WEBVTT\n\n${time(page * 30 + 4)} --> ${time(page * 30 + 6)}\n${subMatch[3]} line on page ${page}\n`);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8", "Content-Length": sampleVtt.length });
      res.end(sampleVtt);
      return;
    }

    res.writeHead(404).end("not_found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    events,
    sampleMedia,
    samplePoster,
    sampleVtt,
    expireSession: () => {
      sessionExpiredOnce = true;
      currentSession = "expired-session-nonce";
    },
    getRememberGeneration: () => rememberGeneration,
    wasSessionExpired: () => sessionExpiredOnce,
    /** Gateway restart: live sessions are gone, remembered devices stay. */
    dropSessions: () => { currentSession = ""; },
    revokeDevice: () => { currentSession = ""; revoked = true; },
    isRevoked: () => revoked,
    setOff: (value) => { off = value; },
    setIntercept: (fn) => { intercept = fn; },
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
    start: () => new Promise((resolve) => server.listen(Number(new URL(origin).port), "127.0.0.1", resolve)),
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test("normalizeRemoteHostUrl enforces HTTPS and bare origin", () => {
  assert.deepEqual(normalizeRemoteHostUrl("lumex.example.com"), {
    ok: true,
    origin: "https://lumex.example.com",
    hostLabel: "lumex.example.com",
  });
  assert.deepEqual(normalizeRemoteHostUrl("https://Lumex.Example.com/"), {
    ok: true,
    origin: "https://lumex.example.com",
    hostLabel: "lumex.example.com",
  });
  assert.equal(normalizeRemoteHostUrl("http://lumex.example.com").ok, false);
  assert.equal(normalizeRemoteHostUrl("https://lumex.example.com/path").ok, false);
  assert.equal(normalizeRemoteHostUrl("https://user:pass@lumex.example.com").ok, false);
  assert.equal(normalizeRemoteHostUrl("https://lumex.example.com?a=1").ok, false);
});

test("extractLoginCsrfToken reads both built-in and frontend login HTML", () => {
  assert.equal(
    extractLoginCsrfToken('<input type="hidden" name="csrfToken" value="abcDEF_1234567890-xyz">'),
    "abcDEF_1234567890-xyz",
  );
  assert.equal(
    extractLoginCsrfToken('<input id="csrfTokenInput" value="tok_9876543210abcdef" name="csrfToken" type="hidden" />'),
    "tok_9876543210abcdef",
  );
  assert.equal(
    extractLoginCsrfToken('<input type="hidden" name="csrfToken" value="__LUMEX_CSRF_TOKEN__">'),
    null,
  );
});

test("remoteMoviePath and parseRemoteMovieId round-trip safely", () => {
  assert.equal(remoteMoviePath("abc_123-XYZ"), "remote/abc_123-XYZ");
  assert.equal(parseRemoteMovieId("remote/abc_123-XYZ"), "abc_123-XYZ");
  assert.equal(isRemoteMoviePath("remote/abc_123-XYZ"), true);
  assert.equal(parseRemoteMovieId("remote/../etc"), null);
  assert.equal(parseRemoteMovieId("Drive/Movie.mkv"), null);
});

test("RemoteHostManager end-to-end: login, Drive+local movies, loopback streaming, artwork, session restore, persistence, disconnect", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-host-test-"));
  const secrets = createMemorySecretStore();
  const gw = await startMockGateway();
  const manager = new RemoteHostManager({
    dataDir: () => dir,
    secretStore: secrets,
    allowInsecureForTests: true,
    heartbeatMs: 60_000,
  });

  try {
    // Wrong password fails cleanly without persisting config
    const bad = await manager.connect(gw.origin, "wrong-password");
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Incorrect password/i);
    assert.equal(manager.isEnabled(), false);
    assert.equal(fs.existsSync(path.join(dir, "remote-host.json")), false);

    // Valid login connects and loads BOTH Drive and host-local movies
    const good = await manager.connect(gw.origin, "super-secret-password-123");
    assert.equal(good.ok, true);
    assert.equal(good.state.connected, true);
    assert.equal(good.state.movieCount, 2);

    // Persisted file stores encrypted remember cookie, never plaintext password
    const savedRaw = fs.readFileSync(path.join(dir, "remote-host.json"), "utf8");
    assert.equal(savedRaw.includes("super-secret-password-123"), false);
    assert.equal(savedRaw.includes("remember-secret-v1"), false);
    assert.ok(JSON.parse(savedRaw).rememberCookieEnc);

    // Build library files includes both host movies (Drive + host local)
    const files = await manager.buildLibraryFiles(false);
    assert.equal(files.length, 2);
    const dune = files.find((f) => f.path === "remote/driveMovie1");
    const localPc = files.find((f) => f.path === "remote/localPcMovie2");
    assert.ok(dune, "Drive movie from host should be listed");
    assert.ok(localPc, "Local movie from host PC should be listed");
    assert.equal(dune.source, "remote");
    assert.equal(localPc.source, "remote");
    assert.equal(dune.meta?.resolution, "4K");
    assert.equal(dune.meta?.hdr, "HDR10");
    assert.equal(dune.progress?.positionSec, 1234);
    assert.equal(localPc.favorite, true);
    assert.match(dune.poster || "", /^http:\/\/127\.0\.0\.1:\d+\/art\/[A-Za-z0-9_-]+\/poster\/driveMovie1$/);

    // Description built from host metadata without a local TMDB key
    const desc = manager.getMovieDescription("Dune", "2021", dune.poster, dune.path);
    assert.ok(desc);
    assert.equal(desc.overview, "A mythic and emotionally charged hero's journey.");
    assert.deepEqual(desc.details?.directors, ["Denis Villeneuve"]);
    assert.equal(desc.backdropUrls.length, 1);
    const [paul, chani] = desc.details.roles;
    assert.match(paul.photoUrl, /^http:\/\/127\.0\.0\.1:\d+\/art\/[A-Za-z0-9_-]+\/art\/driveMovie1\/cast-0$/);
    assert.equal((await httpGet(paul.photoUrl)).status, 200);
    assert.equal(chani.photoUrl, undefined, "Only the host's own cast photos are used");

    // Artwork loopback proxy serves poster + caches repeat requests + blocks bad Host header
    const posterRes1 = await httpGet(dune.poster);
    assert.equal(posterRes1.status, 200);
    assert.deepEqual(posterRes1.body, gw.samplePoster);
    const posterRes2 = await httpGet(dune.poster);
    assert.equal(posterRes2.status, 200);
    assert.equal(gw.events.posterRequests, 1, "Poster should be served from LRU cache on second request");
    const badHostRes = await httpGet(dune.poster, { Host: "evil.example.com" });
    assert.equal(badHostRes.status, 403);

    // Favorite toggle syncs to host
    const fav = await manager.setFavorite("driveMovie1", true);
    assert.equal(fav.ok, true);
    assert.equal(fav.favorite, true);
    assert.deepEqual(gw.events.favoritePosts, [{ movieId: "driveMovie1", on: true }]);

    // Streaming: movie byte ranges + sidecar subtitle + Windows broker authorization + progress + release
    const info = await manager.fetchMovieInfo("driveMovie1");
    const streamRes = await manager.createPlayerStreams("driveMovie1", info);
    assert.equal(streamRes.ok, true);
    const { url, subtitles, canSelectQuality, urlForQuality, onProgress, release } = streamRes.streams;
    assert.equal(canSelectQuality, true, "HLS-capable remote movie should enable quality switching");
    assert.equal(urlForQuality("original", 120), url);
    assert.equal(urlForQuality("bogus"), null);
    const hlsUrl = urlForQuality("36mbps", 120.5);
    assert.ok(hlsUrl && hlsUrl.includes("/hls/master.m3u8?quality=36mbps&start=120.500"));
    assert.equal(manager.isPermittedStreamUrl(hlsUrl, "movie"), true);
    assert.equal(manager.isPermittedStreamUrl(hlsUrl, "subtitle"), false);
    const hlsRes = await httpGet(hlsUrl);
    assert.equal(hlsRes.status, 200);
    assert.ok(hlsRes.body.toString("utf8").includes("movie=driveMovie1 sub=master.m3u8 query=?quality=36mbps&start=120.500"));
    assert.equal(manager.isPermittedStreamUrl(url, "movie"), true);
    assert.equal(manager.isPermittedStreamUrl(url, "subtitle"), false);
    assert.equal(subtitles.length, 1, "Only external sidecar subtitle (sc0) should be added");
    assert.equal(manager.isPermittedStreamUrl(subtitles[0].url, "subtitle"), true);

    const rangeRes = await httpGet(url, { Range: "bytes=0-15" });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers["content-range"], `bytes 0-15/${gw.sampleMedia.length}`);
    assert.deepEqual(rangeRes.body, gw.sampleMedia.subarray(0, 16));

    const subRes = await httpGet(subtitles[0].url);
    assert.equal(subRes.status, 200);
    assert.deepEqual(subRes.body, gw.sampleVtt);

    // Embedded text subtitles, for converted qualities.
    const { embeddedSubtitles } = streamRes.streams;
    assert.deepEqual(embeddedSubtitles.map(({ url: _url, ...sub }) => sub),
      [{ title: "English", lang: "en", forced: false, ordinal: 0, languageOrdinal: 0 },
        { title: "English · SDH", lang: "en", forced: false, ordinal: 1, languageOrdinal: 1 }]);
    assert.ok(embeddedSubtitles.every((sub) => manager.isPermittedStreamUrl(sub.url, "subtitle")));
    const embeddedRes = await httpGet(embeddedSubtitles[0].url, { Range: "bytes=0-99" });
    assert.equal(embeddedRes.status, 206);
    assert.equal(embeddedRes.body.readUInt32BE(0), 0x1a45dfa3, "a Matroska file");
    assert.deepEqual(gw.events.subtitleReads, [], "opening a track reads nothing from the host");
    const readPage = async (sub, page) => {
      const firstPage = pagedSubtitleFile({ durationSec: 9300, pageSec: 30, language: "en" }).firstPage;
      const from = firstPage + page * CLUSTER_BYTES;
      return (await httpGet(sub.url, { Range: `bytes=${from}-${from + 999}` })).body;
    };
    assert.ok((await readPage(embeddedSubtitles[0], 2)).includes("s0 line on page 2"));
    assert.ok(!(await readPage(embeddedSubtitles[0], 1)).includes("line on page"));
    assert.deepEqual(gw.events.subtitleReads, ["s0"], "a whole track is read once");
    assert.ok((await readPage(embeddedSubtitles[1], 7)).includes("s1 line on page 7"));
    assert.deepEqual(gw.events.subtitleReads, ["s0", "s1?page=7"]);

    onProgress(500, 9300, false, true, false);
    release();
    await waitFor(() => gw.events.playbackPosts.some((p) => p.stop === true), "the best-effort stop report");
    assert.equal(manager.isPermittedStreamUrl(url, "movie"), false, "Stream token revoked on release");
    const afterRelease = await httpGet(url);
    assert.equal(afterRelease.status, 404);
    assert.ok(gw.events.playbackPosts.some((p) => p.positionSec === 500 && p.stop === false));
    assert.ok(gw.events.playbackPosts.some((p) => p.stop === true));

    // Session expiry triggers silent restore via __Host-lumex_remember and rotates persisted cookie
    gw.expireSession();
    const refreshed = await manager.refreshLibrary(true);
    assert.ok(refreshed);
    assert.equal(gw.getRememberGeneration(), 2, "Remember cookie should have rotated on restore");

    // Persistence across app restart: a fresh manager restores automatically from remote-host.json
    const manager2 = new RemoteHostManager({
      dataDir: () => dir,
      secretStore: secrets,
      allowInsecureForTests: true,
    });
    try {
      assert.equal(manager2.isEnabled(), true);
      const files2 = await manager2.buildLibraryFiles(true);
      assert.equal(files2.length, 2);
      assert.equal(manager2.getState().connected, true);
      const disc = await manager2.disconnect();
      assert.equal(disc.ok, true);
      assert.equal(manager2.isEnabled(), false);
      assert.equal(gw.events.logoutCount, 0, "disconnecting keeps the sign-in");
      assert.equal((await manager2.forget(gw.origin)).error, undefined);
      assert.equal(fs.existsSync(path.join(dir, "remote-host.json")), false);
      assert.equal(gw.events.logoutCount, 1);
    } finally {
      manager2.close();
    }
  } finally {
    manager.close();
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RemoteHostManager prefetchMovie deduplicates movieInfo and head/tail lease cache serves startup reads from RAM", async () => {
  // 2.2 MiB synthetic MKV so head (1 MiB), middle continuation, and tail (512 KiB) are all distinct.
  const totalBytes = 2_200_000;
  const mediaBuffer = Buffer.alloc(totalBytes);
  mediaBuffer[0] = 0x1a;
  mediaBuffer[1] = 0x45;
  mediaBuffer[2] = 0xdf;
  mediaBuffer[3] = 0xa3;
  for (let i = 4; i < totalBytes; i += 4096) {
    mediaBuffer.writeUInt32BE(i, i);
  }
  mediaBuffer.write("CUES-AT-EOF", totalBytes - 16, "utf8");

  const gw = await startMockGateway({ mediaBuffer });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-host-cache-"));
  const secrets = createMemorySecretStore();
  const manager = new RemoteHostManager({
    dataDir: () => dir,
    secretStore: secrets,
    allowInsecureForTests: true,
    heartbeatMs: 5000,
  });

  try {
    const conn = await manager.connect(gw.origin, "super-secret-password-123");
    assert.equal(conn.ok, true);

    // 1. Page prefetch warms /api/prefetch + deduplicated /api/movie/:id
    await manager.prefetchMovie("driveMovie1", "page");
    const [info1, info2] = await Promise.all([
      manager.fetchMovieInfo("driveMovie1"),
      manager.fetchMovieInfo("driveMovie1"),
    ]);
    assert.ok(info1 && info2 && info1.movieId === "driveMovie1");
    await waitFor(() => gw.events.prefetchPosts.some((p) => p.reason === "page"), "the page prefetch");
    assert.equal(gw.events.movieInfoRequests, 1, "Concurrent fetchMovieInfo after page prefetch must deduplicate to 1 upstream call");
    assert.ok(gw.events.prefetchPosts.some((p) => p.movieId === "driveMovie1" && p.reason === "page"));

    // 2. Cancel prefetch forwards to host
    await manager.cancelPrefetch("driveMovie1");
    await waitFor(() => gw.events.prefetchPosts.some((p) => p.cancel === true), "the cancelled prefetch");
    assert.ok(gw.events.prefetchPosts.some((p) => p.cancel === true && p.movieId === "driveMovie1"));

    // 3. Lease creation warms 1 MiB head + 512 KiB tail in parallel; startup reads hit RAM
    const streamRes = await manager.createPlayerStreams("driveMovie1", manager.fetchMovieInfo("driveMovie1"));
    assert.equal(streamRes.ok, true);
    const { url, release } = streamRes.streams;

    // assertMediaSource-style 4 KiB header sniff
    const headerRes = await httpGet(url, { Range: "bytes=0-4095" });
    assert.equal(headerRes.status, 206);
    assert.equal(headerRes.headers["content-range"], `bytes 0-4095/${totalBytes}`);
    assert.deepEqual(headerRes.body, mediaBuffer.subarray(0, 4096));

    // mpv EOF Cues read (should hit 512 KiB tail cache)
    const cuesStart = totalBytes - 16384;
    const cuesRes = await httpGet(url, { Range: `bytes=${cuesStart}-${totalBytes - 1}` });
    assert.equal(cuesRes.status, 206);
    assert.equal(cuesRes.headers["content-range"], `bytes ${cuesStart}-${totalBytes - 1}/${totalBytes}`);
    assert.deepEqual(cuesRes.body, mediaBuffer.subarray(cuesStart));

    // mpv open-ended playback from byte 0 (serves 1 MiB from head cache + seamless upstream continuation)
    const fullRes = await httpGet(url, { Range: "bytes=0-" });
    assert.equal(fullRes.status, 206);
    assert.equal(fullRes.headers["content-range"], `bytes 0-${totalBytes - 1}/${totalBytes}`);
    assert.equal(fullRes.body.length, totalBytes);
    assert.equal(Buffer.compare(fullRes.body, mediaBuffer), 0, "Head cache + continuation must match original bytes exactly");

    // Upstream should have seen only: head warmup (0-1048575), tail warmup, and continuation (1048576-EOF)
    assert.equal(gw.events.fileRanges.length, 3, `Expected 3 upstream ranges, got: ${JSON.stringify(gw.events.fileRanges)}`);
    assert.equal(gw.events.fileRanges[0].range, "bytes=0-1048575");
    assert.ok(gw.events.fileRanges.some((r) => r.range === `bytes=${totalBytes - 524288}-${totalBytes - 1}`));
    assert.ok(gw.events.fileRanges.some((r) => r.range === `bytes=1048576-${totalBytes - 1}`));

    release();
  } finally {
    manager.close();
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PASSWORD = "super-secret-password-123";
const FAST = {
  confirmMs: 10, retryMs: [20, 30, 40], unreachableMs: 150, idleCheckMs: 60_000,
  probeTimeoutMs: 500, playRecheckMs: 100, leaveMs: 300,
};

async function until(check, label, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A signed-in manager against a mock gateway; `statuses` records every published status. */
async function connected(t, { gateway = {}, timings = {}, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-host-conn-"));
  const gw = await startMockGateway(gateway);
  const secrets = createMemorySecretStore();
  const managers = [];
  const create = (extra = {}) => {
    const manager = new RemoteHostManager({
      dataDir: () => dir, secretStore: secrets, allowInsecureForTests: true, heartbeatMs: 60_000,
      timings: { ...FAST, ...timings }, ...options, ...extra,
    });
    const statuses = [];
    manager.onStateChange((state) => { if (statuses.at(-1) !== state.status) statuses.push(state.status); });
    managers.push(manager);
    return { manager, statuses };
  };
  t.after(async () => {
    for (const manager of managers) manager.close();
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const first = create();
  const res = await first.manager.connect(gw.origin, PASSWORD);
  assert.equal(res.ok, true, res.error);
  first.statuses.length = 0;
  const config = () => JSON.parse(fs.readFileSync(path.join(dir, "remote-host.json"), "utf8"));
  return { ...first, gw, secrets, create, config, dir };
}

for (const appDevices of [false, true]) {
  test(`a host restart with parallel requests keeps the sign-in (${appDevices ? "new" : "rotating"} gateway)`, async (t) => {
    const { manager, gw, secrets, config } = await connected(t, { gateway: { appDevices } });
    const files = await manager.buildLibraryFiles();
    const stream = await manager.createPlayerStreams("driveMovie1", await manager.fetchMovieInfo("driveMovie1"));
    assert.equal(stream.ok, true);
    const { url, subtitles, urlForQuality } = stream.streams;
    await httpGet(url, { Range: "bytes=0-15" });

    gw.dropSessions();
    const results = await Promise.all([
      ...files.filter((f) => f.poster).map((f) => httpGet(f.poster)),
      httpGet(files.find((f) => f.cardArt?.logo).cardArt.logo),
      httpGet(files.find((f) => f.cardArt?.backdrop).cardArt.backdrop),
      httpGet(subtitles[0].url),
      httpGet(urlForQuality("1080p")),
      manager.refreshLibrary(true),
      manager.setFavorite("driveMovie1", true),
    ]);
    for (const result of results) assert.ok(result && (result.status ?? 200) < 400, JSON.stringify(result));
    assert.equal(gw.events.redeems, 1, "one request redeems the remember cookie, the others wait for it");
    assert.equal(gw.isRevoked(), false);
    assert.equal(manager.getState().status, "connected");
    assert.equal(manager.getState().remembered, true);
    assert.match(secrets.decrypt(config().rememberCookieEnc), appDevices ? /-v1$/ : /-v2$/);
  });
}

test("a late response cannot clear or replace a newer session cookie", async (t) => {
  const { manager, gw } = await connected(t);
  const posters = (await manager.buildLibraryFiles()).map((f) => f.poster);
  gw.dropSessions();
  let release;
  const held = new Promise((r) => { release = r; });
  let first = true;
  gw.setIntercept(async (req, res) => {
    if (!req.url.startsWith("/api/poster/") || !first) return false;
    first = false;
    await held; // the dead session's 401 arrives after another request restored the session
    res.writeHead(401, { "Content-Type": "application/json", "Set-Cookie": ["__Host-lumex_session=; Path=/; Max-Age=0", "__Host-lumex_remember=; Path=/; Max-Age=0"] });
    res.end(JSON.stringify({ ok: false, error: "unauthenticated" }));
    return true;
  });
  const late = httpGet(posters[0]);
  await until(() => !first, "the held poster request");
  assert.ok(await manager.refreshLibrary(true));
  release();
  assert.equal((await late).status, 200, "retried with the session that is already there");
  assert.equal(gw.events.redeems, 1);
  assert.ok(await manager.refreshLibrary(true));
  assert.equal(gw.events.redeems, 1);
  assert.equal(manager.getState().status, "connected");
});

test("a lost host goes reconnecting, unreachable, then connected again with library and cookie intact", async (t) => {
  const { manager, statuses, gw, config } = await connected(t);
  const saved = config().rememberCookieEnc;
  await gw.stop();
  await manager.refreshLibrary(true);
  await until(() => manager.getState().status === "unreachable", "unreachable");
  const down = manager.getState();
  assert.equal(down.connected, false);
  assert.equal(down.needsAuth, false);
  assert.equal(down.remembered, true);
  assert.equal(config().rememberCookieEnc, saved);
  const before = Date.now();
  assert.equal((await manager.buildLibraryFiles()).length, 2, "movies stay in memory");
  assert.ok(Date.now() - before < 100, "and are returned at once");
  assert.equal(await manager.fetchMovieInfo("driveMovie1"), null);
  const play = await manager.createPlayerStreams("driveMovie1");
  assert.equal(play.ok, false);
  assert.match(play.error, /Can't reach/);

  const checks = gw.events.sessionChecks;
  gw.dropSessions();
  await gw.start();
  await until(() => manager.getState().status === "connected", "recovery");
  assert.ok(gw.events.sessionChecks > checks);
  assert.deepEqual(statuses, ["reconnecting", "unreachable", "connected"]);
  assert.equal(manager.getState().movieCount, 2);
});

test("a single failed request, or one failing movie, does not change the status", async (t) => {
  const { manager, statuses, gw } = await connected(t);
  gw.setIntercept((req, res) => {
    if (req.url === "/api/movie/driveMovie1") { req.socket.destroy(); return true; }
    if (req.url === "/api/movie/localPcMovie2") { res.writeHead(503, { "Content-Type": "application/json" }).end('{"ok":false,"error":"unavailable"}'); return true; }
    return false;
  });
  const checks = gw.events.sessionChecks;
  assert.equal(await manager.fetchMovieInfo("driveMovie1"), null);
  await until(() => gw.events.sessionChecks > checks, "the recheck");
  assert.equal(await manager.fetchMovieInfo("localPcMovie2"), null);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(statuses, []);
  assert.equal(manager.getState().status, "connected");
});

test("answers that are not from Lumex never sign the device out", async (t) => {
  const { manager, gw, config } = await connected(t, { gateway: { appDevices: true } });
  const saved = config().rememberCookieEnc;
  for (const [status, body] of [[502, ""], [500, '{"ok":false,"error":"unavailable"}'], [429, ""], [403, "forbidden"], [401, "<h1>Proxy login</h1>"], [200, "<h1>Wi-Fi sign-in</h1>"]]) {
    gw.dropSessions();
    gw.setIntercept((_req, res) => { res.writeHead(status, { "Content-Type": "text/html" }).end(body); return true; });
    const res = await manager.testConnection();
    assert.equal(res.ok, false, `HTTP ${status}`);
    assert.equal(res.state.needsAuth, false, `HTTP ${status}`);
    assert.equal(res.state.status, "reconnecting", `HTTP ${status}`);
    assert.equal(config().rememberCookieEnc, saved);
    gw.setIntercept(null);
    assert.equal((await manager.testConnection()).ok, true, `recovers after HTTP ${status}`);
  }
});

test("Browser Access off maps to host-off and recovers", async (t) => {
  const { manager, statuses, gw } = await connected(t, { timings: { idleCheckMs: 30 } });
  gw.setOff(true); // only the idle check can notice this
  await until(() => manager.getState().status === "host-off", "host-off");
  assert.match(manager.getState().error, /browser streaming is off/);
  assert.equal(manager.getState().movieCount, 2);
  gw.setOff(false);
  await until(() => manager.getState().status === "connected", "recovery");
  assert.deepEqual(statuses, ["host-off", "connected"]);
});

test("a revoked device is signed out, stops retrying, and can sign in again", async (t) => {
  const { manager, statuses, gw, config } = await connected(t, { deviceName: "Robin’ dator" });
  gw.revokeDevice();
  await manager.refreshLibrary(true);
  const state = manager.getState();
  assert.equal(state.status, "signed-out");
  assert.equal(state.needsAuth, true);
  assert.equal(state.remembered, false);
  assert.equal(config().rememberCookieEnc, undefined);
  assert.equal(config().url, gw.origin);
  assert.equal((await manager.buildLibraryFiles()).length, 2);
  const checks = gw.events.sessionChecks;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(gw.events.sessionChecks, checks, "no retries once signed out");
  assert.deepEqual(statuses, ["signed-out"]);

  assert.equal((await manager.connect(gw.origin, PASSWORD)).ok, true);
  assert.equal(manager.getState().status, "connected");
  // Signing in again while remembered shows the host the device it replaces.
  assert.equal((await manager.connect(gw.origin, PASSWORD)).ok, true);
  assert.deepEqual(gw.events.logins.map((l) => l.client), ["desktop", "desktop", "desktop"]);
  assert.equal(decodeURIComponent(gw.events.logins[0].name), "Robin’ dator");
  assert.equal(gw.events.logins[1].remember, undefined);
  assert.match(gw.events.logins[2].remember, /^dev2\./);
});

test("starting while the host is down recovers without user action", async (t) => {
  const { manager, gw, create } = await connected(t);
  manager.close();
  await gw.stop();
  const next = create();
  assert.equal(next.manager.getState().status, "connecting");
  assert.deepEqual(await next.manager.buildLibraryFiles(), []);
  assert.equal(next.manager.getState().status, "reconnecting");
  gw.dropSessions();
  await gw.start();
  await until(() => next.manager.getState().status === "connected", "recovery");
  assert.equal((await next.manager.buildLibraryFiles()).length, 2);
});

test("waking from sleep rechecks at once", async (t) => {
  const { manager, gw } = await connected(t);
  await gw.stop();
  manager.handleWake();
  await until(() => manager.getState().status === "reconnecting", "reconnecting");
});

for (const appDevices of [false, true]) {
  test(`disconnect keeps the sign-in, and connecting again needs no password (${appDevices ? "new" : "rotating"} gateway)`, async (t) => {
    const { manager, gw, create, config } = await connected(t, { gateway: { appDevices } });
    const off = await manager.disconnect();
    assert.equal(off.state.status, "off");
    assert.equal(off.state.url, "");
    assert.equal(manager.isEnabled(), false);
    assert.deepEqual(await manager.buildLibraryFiles(), []);
    assert.equal(gw.events.logoutCount, 0);
    const [host] = off.state.savedHosts;
    assert.deepEqual([host.url, host.remembered], [gw.origin, true]);
    assert.ok(Date.parse(host.lastConnectedAt) > 0);
    assert.equal(config().enabled, false);
    assert.equal(config().rememberCookieEnc, undefined);
    assert.doesNotMatch(JSON.stringify(config()), /remember-secret/, "never stored in plain text");
    manager.close();

    // After a restart it stays disconnected until asked.
    gw.dropSessions();
    const next = create();
    assert.equal(next.manager.getState().status, "off");
    const logins = gw.events.logins.length;
    const res = await next.manager.connectSaved(gw.origin);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.state.status, "connected");
    assert.deepEqual(res.state.savedHosts, []);
    assert.equal(gw.events.logins.length, logins);
    assert.equal((await next.manager.buildLibraryFiles()).length, 2);
    assert.equal(config().url, gw.origin);
    next.manager.close();
    assert.equal(create().manager.isEnabled(), true);
  });
}

test("switching hosts keeps each sign-in", async (t) => {
  const { manager, gw } = await connected(t);
  const second = await startMockGateway();
  t.after(() => second.close());
  assert.equal((await manager.connect(second.origin, PASSWORD)).ok, true);
  assert.deepEqual(manager.getState().savedHosts.map((h) => [h.url, h.remembered]), [[gw.origin, true]]);
  const back = await manager.connectSaved(gw.origin);
  assert.equal(back.ok, true, back.error);
  assert.equal(back.state.url, gw.origin);
  assert.deepEqual(back.state.savedHosts.map((h) => h.url), [second.origin]);
  // The password for a saved host replaces its device instead of adding one.
  assert.equal((await manager.connect(second.origin, PASSWORD)).ok, true);
  assert.ok(second.events.logins[1].remember);
});

test("checking a saved host shows no sign-in and leaves the connection alone", async (t) => {
  const { manager, gw, statuses } = await connected(t);
  const second = await startMockGateway();
  t.after(() => second.close());
  const cookies = [];
  second.setIntercept((req) => { cookies.push(req.headers.cookie); return false; });
  assert.equal(await manager.checkHost(second.origin), true);
  assert.deepEqual(cookies, [undefined]);
  second.setOff(true);
  assert.equal(await manager.checkHost(second.origin), false, "Browser Access is off there");
  await second.stop();
  assert.equal(await manager.checkHost(second.origin), false);
  assert.equal(manager.getState().url, gw.origin);
  assert.deepEqual(statuses, []);
});

test("the picker moves a real connection to the fallback and back, with each sign-in intact", async (t) => {
  const { manager, gw, dir } = await connected(t);
  const second = await startMockGateway();
  t.after(() => second.close());
  const { RemoteHostPicker } = require("../dist/main/remote-host-auto");
  const picker = new RemoteHostPicker({
    file: () => path.join(dir, "remote-host-auto.json"),
    getState: () => manager.getState(),
    check: (url) => manager.checkHost(url),
    connect: (url) => manager.connectSaved(url),
    disconnect: () => manager.disconnect(),
    isBusy: () => manager.isStreaming(),
    isInUse: () => false, findMacs: async () => [], wake: async () => false,
    onChange: (auto) => manager.setAuto(auto),
    timings: { graceMs: 50, hurryMs: 10, checkMs: 10, idleMs: 20 },
  });
  t.after(() => picker.stop());
  manager.onStateChange((state) => picker.noteState(state));
  picker.start();
  const using = (origin) => () => manager.getState().connected && manager.getState().url === origin;
  assert.equal((await manager.connect(second.origin, PASSWORD)).ok, true);
  await until(using(gw.origin), "back to the first choice");
  assert.deepEqual(manager.getState().auto.order, [gw.origin, second.origin]);
  await gw.stop();
  void manager.testConnection();
  await until(using(second.origin), "the fallback");
  await gw.start();
  await until(using(gw.origin), "the first choice again");
  await Promise.all([gw.stop(), second.stop()]);
  void manager.testConnection();
  await until(() => !manager.isEnabled(), "this computer's own library");
  assert.deepEqual(manager.getState().savedHosts.map((h) => h.remembered), [true, true]);
  await second.start();
  await until(using(second.origin), "whichever answers");
  assert.equal(gw.events.logins.length + second.events.logins.length, 2, "one password each");
});

test("a saved host that revoked this computer asks for the password", async (t) => {
  const { manager, gw } = await connected(t);
  await manager.disconnect();
  gw.revokeDevice();
  const res = await manager.connectSaved(gw.origin);
  assert.equal(res.ok, false);
  assert.equal(res.state.status, "signed-out");
  assert.equal(res.state.url, gw.origin);
  const [host] = (await manager.disconnect()).state.savedHosts;
  assert.equal(host.remembered, false);
});

test("a saved host that is away keeps its sign-in and connects when it is back", async (t) => {
  const { manager, gw } = await connected(t);
  await manager.disconnect();
  await gw.stop();
  const res = await manager.connectSaved(gw.origin);
  assert.equal(res.ok, false);
  assert.equal(res.state.status, "reconnecting");
  assert.equal(res.state.remembered, true);
  await gw.start();
  await until(() => manager.getState().status === "connected", "recovery");
});

test("forget signs this computer out without a body, and quickly when the host is gone", async (t) => {
  const { manager, gw, create, dir } = await connected(t);
  await manager.disconnect();
  manager.close();
  const next = create();
  const res = await next.manager.forget(gw.origin);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.state.savedHosts, []);
  assert.equal(gw.events.logoutCount, 1);
  assert.deepEqual(gw.events.logoutBodyBytes, [0]);
  assert.equal(fs.existsSync(path.join(dir, "remote-host.json")), false);
  assert.equal((await next.manager.connectSaved(gw.origin)).ok, false);

  const other = await connected(t);
  await other.manager.disconnect();
  other.gw.setIntercept(() => true); // accepts connections, never answers
  const started = Date.now();
  const gone = await other.manager.forget(other.gw.origin);
  assert.ok(Date.now() - started < 1500);
  assert.match(gone.error, /didn't confirm/);
  assert.deepEqual(gone.state.savedHosts, []);
});

test("a cookie that cannot be decrypted yet is kept and retried", async (t) => {
  const { manager, secrets, create, config } = await connected(t);
  const saved = config().rememberCookieEnc;
  manager.close();
  let locked = true;
  const next = create({ secretStore: { ...secrets, decrypt: (v) => { if (locked) throw new Error("locked"); return secrets.decrypt(v); } } });
  await next.manager.buildLibraryFiles();
  assert.equal(next.manager.getState().status, "reconnecting", "the first failures may just be a keychain that is not ready");
  await until(() => next.manager.getState().status === "signed-out", "the locked state");
  assert.equal(next.manager.getState().signInLocked, true);
  assert.equal(next.manager.getState().remembered, true);
  next.manager.saveConfig();
  assert.equal(config().rememberCookieEnc, saved);
  locked = false;
  assert.equal((await next.manager.testConnection()).ok, true);
  assert.equal(next.manager.getState().status, "connected");
});

test("without OS encryption the sign-in works for this run but is not remembered", async (t) => {
  const { manager, config } = await connected(t, { secretStore: { isAvailable: () => false, encrypt() { throw new Error("no"); }, decrypt() { throw new Error("no"); } } });
  assert.equal(manager.getState().status, "connected");
  assert.equal(manager.getState().remembered, false);
  assert.equal(config().rememberCookieEnc, undefined);
});

test("connection() reports the download rate, latency and a lost host", async (t) => {
  const { manager, gw } = await connected(t, { gateway: { mediaBuffer: Buffer.alloc(3_000_000, 7) } });
  await manager.testConnection(); // measures the round trip
  const res = await manager.createPlayerStreams("driveMovie1");
  const { url, connection, release } = res.streams;
  await httpGet(url, { Range: "bytes=0-" });
  const live = connection();
  assert.equal(live.status, "connected");
  assert.equal(live.hostLabel, new URL(gw.origin).host);
  assert.ok(live.bitsPerSecond >= 3_000_000 * 8 / 4, `rate ${live.bitsPerSecond}`);
  assert.ok(Number.isInteger(live.latencyMs) && live.latencyMs >= 0);
  await gw.stop();
  await httpGet(url, { Range: "bytes=1500000-1600000" }).catch(() => null);
  await until(() => connection().status === "reconnecting", "the stream to report the lost host");
  await new Promise((r) => setTimeout(r, 2100));
  assert.equal(connection().bitsPerSecond, null, "idle is not a slow link");
  release();
});

test("starting in a lower quality reads no original beyond the header check, and Original still works", async (t) => {
  const { manager, gw } = await connected(t, { gateway: { mediaBuffer: Buffer.alloc(2_200_000, 7) } });
  const open = async (quality) => (await manager.createPlayerStreams("driveMovie1", null, quality)).streams;
  const low = await open("720p");
  assert.equal(low.startQuality, "720p");
  await httpGet(low.url, { Range: "bytes=0-4095" });
  assert.equal(await low.checkQuality("720p", 60), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(gw.events.fileRanges.map((r) => r.range), ["bytes=0-4095"], "no head or tail warm-up");
  const back = await httpGet(low.urlForQuality("original"), { Range: "bytes=2000000-" });
  assert.equal(back.status, 206);
  assert.equal(back.body.length, 200_000);
  low.release();
  assert.equal((await open("nonsense")).startQuality, "original");
  assert.equal((await open()).startQuality, "original");
  assert.ok(gw.events.fileRanges.some((r) => r.range === "bytes=0-1048575"), "the original is still warmed up");
});

test("a movie the host can't convert starts in original", async (t) => {
  const { manager } = await connected(t);
  const { streams } = await manager.createPlayerStreams("driveMovie1", { delivery: "direct", playback: {} }, "720p");
  assert.equal(streams.startQuality, "original");
  assert.equal(await streams.checkQuality("720p"), false);
});

test("checkQuality waits for the previous movie's stop and reports a busy or failing host", async (t) => {
  const { manager, gw } = await connected(t);
  const open = async () => (await manager.createPlayerStreams("driveMovie1", null, "720p")).streams;
  const order = [];
  let hls = null; // [status, body] for the next playlist
  gw.setIntercept(async (req, res) => {
    if (req.url === "/api/playback") {
      await new Promise((r) => setTimeout(r, 60));
      order.push("stop");
    } else if (req.url.includes("/hls/")) {
      order.push("playlist");
      if (hls) { res.writeHead(hls[0]).end(hls[1]); return true; }
    }
    return false;
  });
  const first = await open();
  const second = await open();
  first.release();
  assert.equal(await second.checkQuality("720p", 10), true);
  assert.deepEqual(order, ["stop", "playlist"]);
  for (hls of [[429, '{"error":"busy"}'], [503, "{}"], [200, "not a playlist"]]) assert.equal(await second.checkQuality("720p", 10), false);
  assert.equal(await second.checkQuality("720p", 10, AbortSignal.abort()), false);
});

test("works against the real gateway: sign-in, POSTs, restart, host off, revoke and logout", {
  skip: typeof crypto.argon2 !== "function" && "the gateway needs a Node.js with crypto.argon2",
}, async (t) => {
  const harness = await import("../../gateway/test/helpers.mjs");
  const h = await harness.startHarness();
  // Stands in for Caddy: adds the edge headers and the public host name.
  const edge = http.createServer((req, res) => {
    const headers = { ...req.headers, host: harness.HOST, "x-lumex-edge-key": harness.EDGE_KEY, "x-forwarded-for": "100.100.1.5" };
    if (headers.origin) headers.origin = harness.ORIGIN;
    const up = http.request({ host: "127.0.0.1", port: h.port, method: req.method, path: req.url, headers, agent: false }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    req.pipe(up);
  });
  await new Promise((resolve) => edge.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-host-real-"));
  const manager = new RemoteHostManager({
    dataDir: () => dir, secretStore: createMemorySecretStore(), allowInsecureForTests: true, deviceName: "Study PC", timings: FAST,
  });
  t.after(async () => {
    manager.close();
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await h.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${edge.address().port}`;

  const signedIn = await manager.connect(origin, harness.PASSWORD);
  assert.equal(signedIn.ok, true, signedIn.error);
  assert.equal(signedIn.state.status, "connected");
  assert.deepEqual(h.gateway.devices.list().map((d) => [d.kind, d.name]), [["app", "Study PC"]]);
  assert.equal((await manager.testConnection()).ok, true);

  // Preloads must get through the gateway to the host, not just leave this computer.
  manager.moviesById.set("m1", { id: "m1" });
  const preloads = () => h.fakeHost.requests.filter((r) => r.url === "/api/prefetch").map((r) => JSON.parse(r.body));
  await manager.prefetchMovie("m1", "hover");
  await until(() => preloads().length === 1, "preload");
  await manager.cancelPrefetch("m1");
  await until(() => preloads().length === 2, "preload cancel");
  assert.deepEqual(preloads(), [{ movieId: "m1", reason: "hover" }, { movieId: "m1", cancel: true }]);

  // Direct-URL downloads can be forwarded through the gateway to the remote host.
  const copyRes = await manager.copyUrl({
    url: "https://cdn.example.test/movie.mkv",
    filename: "Movie.mkv",
    dest: "Action",
    folderId: "f1",
  });
  assert.equal(copyRes.ok, true, copyRes.error);
  const copyReqs = h.fakeHost.requests.filter((r) => r.url === "/api/copy-url").map((r) => JSON.parse(r.body));
  assert.deepEqual(copyReqs, [{
    url: "https://cdn.example.test/movie.mkv",
    filename: "Movie.mkv",
    dest: "Action",
    folderId: "f1",
  }]);

  h.gateway.sessions.revokeAll("restart");
  assert.equal((await manager.testConnection()).ok, true, "the remembered device restores the session");

  h.fakeHost.server.close();
  h.fakeHost.server.closeAllConnections();
  assert.equal((await manager.testConnection()).state.status, "host-off");
  await new Promise((resolve) => h.fakeHost.server.listen(h.fakeHost.port, "127.0.0.1", resolve));
  await until(() => manager.getState().status === "connected", "recovery");

  // Signing in again replaces the device instead of listing it twice.
  assert.equal((await manager.connect(origin, harness.PASSWORD)).ok, true);
  assert.equal(h.gateway.devices.list().length, 1);
  h.gateway.revokeDevice(h.gateway.devices.list()[0].deviceId);
  assert.equal((await manager.testConnection()).state.status, "signed-out");

  assert.equal((await manager.connect(origin, harness.PASSWORD)).ok, true);
  assert.equal((await manager.disconnect()).error, undefined);
  assert.equal(h.gateway.devices.list().length, 1, "disconnect stays remembered on the host");
  assert.equal((await manager.connectSaved(origin)).ok, true);
  assert.equal(h.gateway.devices.list().length, 1);
  await manager.disconnect();
  assert.equal((await manager.forget(origin)).error, undefined);
  assert.equal(h.gateway.devices.list().length, 0, "forget removes the device on the host");
});
