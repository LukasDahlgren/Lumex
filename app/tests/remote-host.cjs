const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  RemoteHostManager,
  extractLoginCsrfToken,
  isRemoteMoviePath,
  normalizeRemoteHostUrl,
  parseRemoteMovieId,
  remoteMoviePath,
} = require("../dist/main/remote-host");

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
async function startMockGateway({ password = "super-secret-password-123", mediaBuffer = null } = {}) {
  const preloginToken = "prelogin-cookie-value-123456";
  const preloginCsrf = "prelogin-csrf-token-abcdef123456";
  let currentSession = "sess-initial-1234567890abcdef";
  let currentRemember = "dev1.remember-secret-v1";
  let currentCsrf = "session-csrf-v1-abcdef123456";
  let rememberGeneration = 1;
  let sessionExpiredOnce = false;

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
    playbackPosts: [],
    favoritePosts: [],
    prefetchPosts: [],
    movieInfoRequests: 0,
    logoutCount: 0,
    posterRequests: 0,
    fileRanges: [],
    streamTokensIssued: 0,
  };
  let activeStreamToken = "";

  const server = http.createServer(async (req, res) => {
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
      if (body.password !== password) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_credentials" }));
        return;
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

    if (method === "GET" && urlPath === "/api/session") {
      if (cookies.get("__Host-lumex_session") === currentSession && currentSession) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ authenticated: true, csrfToken: currentCsrf }));
        return;
      }
      if (cookies.get("__Host-lumex_remember") === currentRemember && currentRemember) {
        rememberGeneration += 1;
        currentSession = `sess-restored-${rememberGeneration}`;
        currentRemember = `dev1.remember-secret-v${rememberGeneration}`;
        currentCsrf = `session-csrf-v${rememberGeneration}-abcdef123456`;
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": [
            `__Host-lumex_session=${currentSession}; Path=/; Secure; HttpOnly; SameSite=Strict`,
            `__Host-lumex_remember=${currentRemember}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`,
          ],
        });
        res.end(JSON.stringify({ authenticated: true, csrfToken: currentCsrf }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ authenticated: false }));
      return;
    }

    // Authenticated routes
    if (cookies.get("__Host-lumex_session") !== currentSession || !currentSession) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthenticated" }));
      return;
    }

    if (method === "POST") {
      if (req.headers.origin !== origin || req.headers["sec-fetch-site"] !== "same-origin" || req.headers["x-lumex-csrf"] !== currentCsrf) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
    }

    if (method === "POST" && urlPath === "/logout") {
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

    onProgress(500, 9300, false, true, false);
    release();
    // Wait a tick for best-effort async POST /api/playback to land
    await new Promise((r) => setTimeout(r, 40));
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
      assert.equal(fs.existsSync(path.join(dir, "remote-host.json")), false);
      assert.ok(gw.events.logoutCount >= 1);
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
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(gw.events.movieInfoRequests, 1, "Concurrent fetchMovieInfo after page prefetch must deduplicate to 1 upstream call");
    assert.ok(gw.events.prefetchPosts.some((p) => p.movieId === "driveMovie1" && p.reason === "page"));

    // 2. Cancel prefetch forwards to host
    await manager.cancelPrefetch("driveMovie1");
    await new Promise((r) => setTimeout(r, 25));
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
