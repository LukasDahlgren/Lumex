// Web Share viewer policy (Phase 2 permissions track), headless.
// Route/method/query allowlist, session context, capabilities, isolated viewer lists, catalog
// projection and the read-only host adapter. Runs against compiled output (LUMEX_TEST_DIST or ../dist).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, after } = require("node:test");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const policy = require(path.join(distMain, "web-share-viewer-policy.js"));
const { WebShareViewerLists, ViewerListsError } = require(path.join(distMain, "web-share-viewer-lists.js"));
const viewer = require(path.join(distMain, "web-share-viewer.js"));
const { WEB_SHARE_PERMISSIONS, WEB_SHARE_PROFILE_ID } = require(path.join(distMain, "..", "shared", "web-share-browser.js"));

const { matchViewerRoute, checkViewerRequestShape, parseViewerListBody, parseViewerTrackBody, validateViewerSession, roleCan, webShareRoleFor, isWebShareAdminAvailable } = policy;
const { projectBrowserLibrary, projectBrowserMovieInfo, WebShareViewerService, ViewerApiError, WEB_SHARE_VIEWER_CATALOG_KEYS } = viewer;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-viewer-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const TOKEN = "A".repeat(32);
const ID = "movieAbc_123-x";
const NOW = 1_800_000_000_000;
const SESSION = Object.freeze({ sessionId: "sess_0123456789abcdef", profileId: WEB_SHARE_PROFILE_ID, role: "viewer", expiresAtMs: NOW + 60_000 });

function memoryListsStore(initial = null) {
  const store = { data: initial, saves: 0, fail: false };
  store.load = () => (store.data === null ? null : JSON.parse(JSON.stringify(store.data)));
  store.save = (d) => {
    if (store.fail) throw new Error("disk full");
    store.data = JSON.parse(JSON.stringify(d));
    store.saves += 1;
  };
  return store;
}

// ---------- Route allowlist ----------

test("viewer route allowlist admits only the browser player's routes, with the right permission", () => {
  const allowed = [
    ["GET", "/", "page", null],
    ["GET", "/player", "page", null],
    ["GET", `/player?movieId=${ID}&startSec=120&standby=1`, "page", null],
    ["GET", "/assets/player.js", "asset", null],
    ["GET", "/assets/segment-prefetch.js", "asset", null],
    ["GET", "/assets/app-ui/app.js", "asset", null],
    ["GET", "/assets/vendor/hls.min.js", "asset", null],
    ["GET", "/assets/fonts/Inter.ttf", "asset", null],
    ["GET", "/api/session", "session", null],
    ["GET", "/api/library", "library", "browse"],
    ["GET", `/api/movie/${ID}`, "movie", "browse"],
    ["GET", `/api/poster/${ID}`, "poster", "browse"],
    ["GET", `/api/art/${ID}/backdrop-2`, "art", "browse"],
    ["GET", `/api/art/${ID}/card-backdrop`, "art", "browse"],
    ["GET", `/api/art/${ID}/cast-11`, "art", "browse"],
    ["GET", `/api/stream/${ID}`, "stream", "play"],
    ["GET", `/s/${TOKEN}/media/${ID}`, "media", "play"],
    ["HEAD", `/s/${TOKEN}/media/${ID}`, "media", "play"],
    ["GET", `/s/${TOKEN}/file/${ID}`, "file", "play"],
    ["HEAD", `/s/${TOKEN}/file/${ID}`, "file", "play"],
    ["GET", `/api/download/${ID}/1080p`, "download", "play"],
    ["HEAD", `/api/download/${ID}/4k`, "download", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/master.m3u8`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/master.m3u8?video=h264&videoReason=capabilities`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/master.m3u8?start=12.345&aacOnly=1&audio=a1&quality=1080p&video=h264&sound=flac`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/a1-aac/index.m3u8?quality=720p&video=h264`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/master.m3u8?start=12.345&aacOnly=1&audio=a0&quality=40mbps`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/a0-aac/index.m3u8?quality=40mbps`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/a0-aac/0.m4s?quality=2mbps`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/a0-aac/0.m4s?quality=100mbps`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/a2-flac/init.mp4`, "hls", "play"],
    ["GET", `/s/${TOKEN}/hls/${ID}/noaudio/42.m4s?quality=original`, "hls", "play"],
    ["GET", `/s/${TOKEN}/subs/${ID}/s3.vtt`, "subs", "play"],
    ["GET", `/s/${TOKEN}/subs/${ID}/s3.vtt?page=0`, "subs", "play"],
    ["GET", `/s/${TOKEN}/subs/${ID}/s3.vtt?page=42`, "subs", "play"],
    ["GET", `/s/${TOKEN}/subs/${ID}/s3.pgs?page=7`, "subs", "play"],
    ["POST", "/api/favorite", "favorite", "editFavorites"],
    ["POST", "/api/watchlist", "watchlist", "editWatchlist"],
    ["POST", "/api/tracks", "tracks", "play"],
    ["POST", "/api/prefetch", "prefetch", "play"],
  ];
  for (const [method, url, kind, permission] of allowed) {
    const d = matchViewerRoute(method, url);
    assert.equal(d.ok, true, `${method} ${url} should be allowed: ${JSON.stringify(d)}`);
    assert.equal(d.route.kind, kind, url);
    assert.equal(d.route.permission, permission, url);
    assert.equal(d.route.body, method === "POST" ? "json" : "none");
    if (permission) assert.ok(WEB_SHARE_PERMISSIONS.viewer.includes(permission), "viewer holds every route permission");
  }
  const media = matchViewerRoute("GET", `/s/${TOKEN}/media/${ID}`).route;
  assert.equal(media.streamToken, TOKEN);
  assert.equal(media.movieId, ID);
  const master = matchViewerRoute("GET", `/s/${TOKEN}/hls/${ID}/master.m3u8?audio=a1`).route;
  assert.equal(master.hlsPath, "master.m3u8");
  assert.equal(master.query.get("audio"), "a1");
  const pgsSub = matchViewerRoute("GET", `/s/${TOKEN}/subs/${ID}/s3.pgs?page=7`).route;
  assert.equal(pgsSub.subtitleFormat, "pgs");
  assert.equal(pgsSub.query.get("page"), "7");
});

test("everything private or unlisted is denied, whatever the method", () => {
  const denied = [
    ["POST", "/api/pair"], ["POST", "/api/connect"], ["POST", "/api/invite"], ["POST", "/api/command"],
    ["POST", "/api/state"], ["GET", "/api/tracks"], ["GET", "/api/prefetch"], ["POST", "/api/unpair"],
    ["GET", "/api/events"], ["GET", "/api/screens"], ["GET", "/api/stream-rate"],
    ["GET", "/api/transfers"], ["POST", "/api/transfers/url"], ["POST", "/api/transfers/cancel"],
    ["GET", "/remote"], ["GET", "/assets/remote.js"], ["GET", "/assets/remote.css"],
    ["GET", `/i/${TOKEN}/poster/${ID}`], ["GET", `/i/${TOKEN}/art/${ID}/logo`],
    ["GET", `/s/${TOKEN}/live/${ID}.ts`], ["HEAD", `/s/${TOKEN}/live/${ID}.ts`],
    ["GET", `/s/${TOKEN}/subs/${ID}/s3.srt?page=7`], ["GET", `/s/${TOKEN}/subs/${ID}/s1.ass`],
    ["GET", `/media/${ID}`], ["GET", `/file/${ID}`], ["GET", `/hls/${ID}/master.m3u8`], ["GET", `/subs/${ID}/s1.vtt`],
    ["HEAD", `/s/${TOKEN}/hls/${ID}/master.m3u8`], ["HEAD", `/s/${TOKEN}/subs/${ID}/s1.vtt`],
    ["HEAD", "/api/library"], ["HEAD", "/"], ["POST", "/api/library"], ["POST", `/s/${TOKEN}/media/${ID}`],
    ["GET", "/api/favorite"], ["GET", "/api/watchlist"], ["GET", "/login"], ["POST", "/login"],
    ["PUT", "/api/favorite"], ["DELETE", "/api/watchlist"], ["OPTIONS", "/api/library"], ["PATCH", "/api/library"],
    ["GET", `/api/art/${ID}/poster`], ["GET", `/api/movie/${"x".repeat(129)}`],
    ["GET", `/s/${"A".repeat(31)}/media/${ID}`], ["GET", `/s/${TOKEN}/hls/${ID}/../master.m3u8x`],
    ["GET", `/s/${TOKEN}/hls/${ID}/a1-aac/evil.m3u8`], ["GET", "/assets/app.html.bak"], ["GET", "/assets/run.exe"],
    ["GET", "/api/admin"], ["GET", "/api/profile"],
  ];
  for (const [method, url] of denied) {
    const d = matchViewerRoute(method, url);
    assert.equal(d.ok, false, `${method} ${url} must be denied`);
    assert.ok(d.status === 404 || d.status === 400, `${method} ${url}: ${d.status}`);
  }
});

test("ambiguous encodings, path forms and query parameters are rejected", () => {
  const malformed = [
    "/api/%6cibrary", "/api/library%2F", "/assets/%2e%2e/app.html", "//api/library", "/api//library",
    "/api/library/", "/api/./library", "/api/../api/library", "/assets\\player.js", "/api/library#x",
    "/api/library?", "/api/library?x=1", "/api/library?ok", `/api/movie/${ID}?debug=1`,
    `/s/${TOKEN}/hls/${ID}/master.m3u8?start=1&start=2`, `/s/${TOKEN}/hls/${ID}/master.m3u8?audio=a%201`,
    `/s/${TOKEN}/hls/${ID}/master.m3u8?audio=a+1`, `/s/${TOKEN}/hls/${ID}/master.m3u8?start=86401`,
    `/s/${TOKEN}/hls/${ID}/master.m3u8?quality=4k`, `/s/${TOKEN}/hls/${ID}/master.m3u8?quality=1mbps`,
    `/s/${TOKEN}/hls/${ID}/master.m3u8?quality=101mbps`, `/s/${TOKEN}/hls/${ID}/master.m3u8?quality=04mbps`,
    `/s/${TOKEN}/hls/${ID}/master.m3u8?quality=40.5mbps`, `/s/${TOKEN}/hls/${ID}/a1-aac/1.m4s?start=3`,
    `/s/${TOKEN}/subs/${ID}/s1.vtt?page=abc`, `/s/${TOKEN}/subs/${ID}/s1.vtt?page=-1`,
    `/s/${TOKEN}/subs/${ID}/s1.vtt?page=100000`, `/s/${TOKEN}/subs/${ID}/s1.vtt?x=1`,
    `/s/${TOKEN}/subs/${ID}/s1.vtt?page=1&page=2`, `/s/${TOKEN}/media/${ID}?x=1`,
    "/player?movieId=../x", "/player?role=remote", "/api/library\u00e9", "",
    `/${"a".repeat(2050)}`,
  ];
  for (const url of malformed) {
    const d = matchViewerRoute("GET", url);
    assert.equal(d.ok, false, `${JSON.stringify(url)} must be rejected`);
    assert.equal(d.status, 400, `${JSON.stringify(url)}: ${JSON.stringify(d)}`);
  }
});

test("every query key and asset the current browser pages send passes the policy", () => {
  const webShare = path.resolve(__dirname, "../src/web-share");
  // player.js hlsUrl() -> hls-choice.js hlsMasterQuery(): start, aacOnly, audio, quality, video, sound
  // (all at once is the widest case). The Browser access preloads build the same query.
  const player = fs.readFileSync(path.join(webShare, "assets", "player.js"), "utf8");
  const choice = fs.readFileSync(path.join(webShare, "assets", "hls-choice.js"), "utf8");
  assert.match(player, /hlsMasterQuery\(/);
  for (const key of ["start", "aacOnly", "audio", "quality", "video", "sound"]) {
    assert.match(choice, new RegExp(`${key}=`), `hls-choice.js still sends ${key}`);
  }
  assert.equal(matchViewerRoute("GET", `/s/${TOKEN}/subs/${ID}/s1.vtt?page=1`).ok, true);
  // The Web Share preload A/B switch is a fragment (#preload=off), because "/" takes no query.
  assert.equal(matchViewerRoute("GET", "/?preload=off").ok, false);
  assert.equal(matchViewerRoute("GET", "/").ok, true);
  assert.equal(matchViewerRoute("GET", `/s/${TOKEN}/hls/${ID}/master.m3u8?start=0.000&aacOnly=1&audio=a0&quality=720p&video=h264&sound=flac`).ok, true);
  // Assets: the shell's whole asset graph (HTML references, module imports, stylesheet urls) is
  // exactly VIEWER_STATIC_ASSETS. A drift here means the enumerated list needs updating.
  const toFile = (u) => u.startsWith("/assets/app-ui/")
    ? path.join(webShare, "app-ui", u.slice("/assets/app-ui/".length))
    : path.join(webShare, "assets", u.slice("/assets/".length));
  const reachable = new Set();
  const queue = [];
  for (const page of ["app.html", "player.html"]) {
    const html = fs.readFileSync(path.join(webShare, page), "utf8");
    for (const [, ref] of html.matchAll(/(?:src|href)="(\/assets\/[^"?#]+)"/g)) queue.push(ref);
  }
  while (queue.length) {
    const u = queue.shift();
    if (reachable.has(u)) continue;
    reachable.add(u);
    const file = toFile(u);
    if (!/\.(?:js|css|webmanifest)$/.test(u) || !fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const refs = [
      ...[...text.matchAll(/(?:\bfrom\s*["']|\bimport\(\s*["']|\bimport\s+["']|url\(\s*["']?)([^"')\s]+\.(?:js|css|ttf|woff2?|png|svg))["']?/g)].map((m) => m[1]),
      ...[...text.matchAll(/["'`](\/assets\/[A-Za-z0-9_./-]+)["'`]/g)].map((m) => m[1]),
      ...[...text.matchAll(/"src":\s*"([^"]+)"/g)].map((m) => m[1]),
    ];
    for (const r of refs) queue.push(r.startsWith("/") ? r : path.posix.join(path.posix.dirname(u), r));
  }
  const expected = [...reachable].map((u) => u.slice("/assets/".length)).sort();
  assert.deepEqual([...policy.VIEWER_STATIC_ASSETS].sort(), expected);
  for (const u of reachable) assert.equal(matchViewerRoute("GET", u).ok, true, u);
  for (const u of ["/assets/remote.js", "/assets/remote.css", "/assets/login.js", "/assets/vendor/hls.js.LICENSE.txt"]) {
    assert.equal(matchViewerRoute("GET", u).ok, false, u);
  }
  assert.throws(() => { policy.VIEWER_STATIC_ASSETS.push("evil.js"); });
  // An exact list, when the integrator passes one, is enforced as-is.
  const staticAssets = new Set(["player.js"]);
  assert.equal(matchViewerRoute("GET", "/assets/player.js", { staticAssets }).ok, true);
  assert.equal(matchViewerRoute("GET", "/assets/tokens.css", { staticAssets }).ok, false);
});

test("every child URI the host writes into HLS playlists passes the policy", () => {
  const playlist = require(path.join(distMain, "web-share-hls-playlist.js"));
  const segments = [{ index: 0, duration: 6 }, { index: 1, duration: 6 }, { index: 123456, duration: 4.5 }];
  const master = `/s/${TOKEN}/hls/${ID}/master.m3u8`;
  let checked = 0;
  for (const quality of ["auto", "original", "1080p", "720p"]) {
    for (const video of ["auto", "h264"]) {
      for (const sound of ["auto", "flac"]) {
        const query = playlist.streamQuery({ quality, video, sound });
        for (const variant of ["a0-copy", "a1-aac", "a12-flac", "noaudio"]) {
          // Master -> variant playlist (web-share-hls.ts writes `${variantName}/index.m3u8${streamQuery}`).
          const variantUrl = new URL(`${variant}/index.m3u8${query}`, `http://h${master}`);
          assert.equal(matchViewerRoute("GET", variantUrl.pathname + variantUrl.search).ok, true, variantUrl.href);
          // Variant playlist -> init and segments.
          const body = playlist.buildMediaPlaylist(segments, query);
          for (const line of body.split("\n")) {
            const uri = /URI="([^"]+)"/.exec(line)?.[1] ?? (line && !line.startsWith("#") ? line : null);
            if (!uri) continue;
            const child = new URL(uri, variantUrl);
            assert.equal(matchViewerRoute("GET", child.pathname + child.search).ok, true, child.href);
            checked += 1;
          }
        }
      }
    }
  }
  assert.ok(checked >= 4 * 2 * 2 * 4 * 4);
});

test("request shape: no bodies on reads, small JSON bodies on writes, single ranges on media only", () => {
  const get = matchViewerRoute("GET", "/api/library").route;
  const media = matchViewerRoute("GET", `/s/${TOKEN}/media/${ID}`).route;
  const post = matchViewerRoute("POST", "/api/favorite").route;
  assert.deepEqual(checkViewerRequestShape(get, {}), { ok: true });
  assert.deepEqual(checkViewerRequestShape(get, { "content-length": "0" }), { ok: true });
  assert.equal(checkViewerRequestShape(get, { "content-length": "5" }).ok, false);
  assert.equal(checkViewerRequestShape(get, { "transfer-encoding": "chunked" }).ok, false);
  assert.equal(checkViewerRequestShape(get, { range: "bytes=0-1" }).ok, false);
  assert.deepEqual(checkViewerRequestShape(media, { range: "bytes=0-1023" }), { ok: true });
  assert.deepEqual(checkViewerRequestShape(media, { range: "bytes=100-" }), { ok: true });
  assert.deepEqual(checkViewerRequestShape(media, { range: "bytes=-500" }), { ok: true });
  assert.equal(checkViewerRequestShape(media, { range: "bytes=0-1,5-9" }).ok, false);
  assert.equal(checkViewerRequestShape(media, { range: ["bytes=0-1", "bytes=2-3"] }).ok, false);
  assert.equal(checkViewerRequestShape(media, { range: "items=0-1" }).ok, false);
  const json = { "content-type": "application/json", "content-length": "40" };
  assert.deepEqual(checkViewerRequestShape(post, json), { ok: true });
  assert.deepEqual(checkViewerRequestShape(post, { ...json, "content-type": "text/plain" }), { ok: false, status: 415 });
  assert.deepEqual(checkViewerRequestShape(post, { ...json, "content-length": "2048" }), { ok: false, status: 413 });
  assert.equal(checkViewerRequestShape(post, { "content-type": "application/json" }).ok, false, "length required");
  assert.equal(checkViewerRequestShape(post, { ...json, "transfer-encoding": "chunked" }).ok, false);
  assert.equal(checkViewerRequestShape(post, { ...json, "content-length": "-1" }).ok, false);
});

test("list bodies are exactly {movieId, on}", () => {
  assert.deepEqual(parseViewerListBody({ movieId: ID, on: true }), { movieId: ID, on: true });
  assert.deepEqual(parseViewerListBody({ on: false, movieId: ID }), { movieId: ID, on: false });
  for (const body of [
    null, [], "x", {}, { movieId: ID }, { on: true }, { movieId: ID, on: "true" }, { movieId: "../x", on: true },
    { movieId: ID, on: true, profileId: "other" }, { movieId: ID, on: true, sessionId: "s" },
    { movieId: ID, on: true, role: "admin" }, { movieId: 5, on: true },
  ]) {
    assert.equal(parseViewerListBody(body), null, JSON.stringify(body));
  }
});

test("track bodies are exactly {movieId, audioTrackId} or {movieId, subtitleTrackId}", () => {
  assert.deepEqual(parseViewerTrackBody({ movieId: ID, audioTrackId: "a1" }), { movieId: ID, audioTrackId: "a1" });
  assert.deepEqual(parseViewerTrackBody({ movieId: ID, subtitleTrackId: "s2" }), { movieId: ID, subtitleTrackId: "s2" });
  assert.deepEqual(parseViewerTrackBody({ movieId: ID, subtitleTrackId: null }), { movieId: ID, subtitleTrackId: null });
  for (const body of [
    null, [], {}, { movieId: ID }, { movieId: ID, audioTrackId: null }, { movieId: ID, audioTrackId: "a1", subtitleTrackId: "s1" },
    { movieId: "../x", audioTrackId: "a1" }, { movieId: ID, audioTrackId: "a/1" }, { movieId: ID, audioTrackId: "x".repeat(33) },
    { movieId: ID, subtitleTrackId: 3 }, { movieId: ID, on: true }, { profileId: "x", audioTrackId: "a1" },
  ]) {
    assert.equal(parseViewerTrackBody(body), null, JSON.stringify(body));
  }
});

// ---------- Session and capabilities ----------

test("gateway session context validates strictly and fails closed", () => {
  const ok = validateViewerSession({ ...SESSION }, NOW);
  assert.deepEqual(ok, SESSION);
  assert.ok(Object.isFrozen(ok));
  for (const bad of [
    null, undefined, "s", [], {},
    { ...SESSION, role: "admin" }, { ...SESSION, role: "player" },
    { ...SESSION, profileId: "owner" }, { ...SESSION, profileId: "__proto__" },
    { ...SESSION, sessionId: "short" }, { ...SESSION, sessionId: "x".repeat(16) + "!" },
    { ...SESSION, expiresAtMs: NOW }, { ...SESSION, expiresAtMs: NOW - 1 }, { ...SESSION, expiresAtMs: Infinity },
    { ...SESSION, expiresAtMs: String(NOW + 1000) }, { ...SESSION, canUpload: true }, { ...SESSION, deviceId: "d" },
  ]) {
    assert.equal(validateViewerSession(bad, NOW), null, JSON.stringify(bad));
  }
  assert.equal(validateViewerSession({ ...SESSION }, NaN), null);
});

test("every principal is a viewer; transfer permissions are reserved for a disabled admin", () => {
  assert.equal(isWebShareAdminAvailable(), false);
  for (const principal of [
    { deviceId: "d", role: "player", guest: false, canUpload: true },
    { role: "admin" }, SESSION, null, undefined, "admin",
  ]) {
    assert.equal(webShareRoleFor(principal), "viewer");
  }
  for (const perm of ["browse", "play", "editFavorites", "editWatchlist"]) assert.equal(roleCan("viewer", perm), true);
  for (const perm of ["viewTransfers", "upload", "cancelTransfer", "manageStorage", "admin"]) assert.equal(roleCan("viewer", perm), false);
  assert.equal(roleCan("admin", "viewTransfers"), true, "reserved for the future administrator");
  for (const role of ["owner", "__proto__", "constructor", "toString"]) assert.equal(roleCan(role, "browse"), false);
});

// ---------- Viewer lists ----------

test("viewer lists are idempotent, ordered, persistent and filtered by current sharing", () => {
  const store = memoryListsStore();
  const lists = new WebShareViewerLists({ store });
  assert.equal(store.saves, 0, "nothing written on first load");
  assert.equal(lists.set("shared", "favorites", "m1", true), true);
  assert.equal(lists.set("shared", "favorites", "m2", true), true);
  assert.equal(lists.set("shared", "favorites", "m1", true), false, "retry is a no-op");
  assert.equal(lists.set("shared", "watchlist", "m3", true), true);
  assert.equal(lists.set("shared", "watchlist", "m9", false), false, "removing an absent title is a no-op");
  assert.equal(store.saves, 3);
  assert.deepEqual(lists.read("shared", () => true), { profileId: "shared", favorites: ["m1", "m2"], watchlist: ["m3"] });

  // Persisted across restarts and across sessions: nothing is keyed by session or password.
  const reloaded = new WebShareViewerLists({ store });
  assert.deepEqual(reloaded.read("shared", () => true).favorites, ["m1", "m2"]);
  assert.equal(JSON.stringify(store.data).match(/session|password|device/i), null);

  // Unshared titles are hidden, not deleted.
  assert.deepEqual(reloaded.read("shared", (id) => id !== "m1").favorites, ["m2"]);
  assert.deepEqual(reloaded.read("shared", () => true).favorites, ["m1", "m2"]);
  assert.equal(reloaded.set("shared", "favorites", "m1", false), true);
  assert.deepEqual(reloaded.read("shared", () => true).favorites, ["m2"]);
  assert.deepEqual(reloaded.read("other", () => true), { profileId: "other", favorites: [], watchlist: [] });
});

test("viewer lists reject bad input, cap their size and roll back failed saves", () => {
  const store = memoryListsStore({ version: 1, profiles: "garbage" });
  const lists = new WebShareViewerLists({ store, maxPerList: 2 });
  assert.equal(store.saves, 0, "a corrupt file is not overwritten on load");
  for (const [profile, list, id] of [["Shared", "favorites", "m1"], ["__proto__!", "favorites", "m1"], ["shared", "history", "m1"], ["shared", "favorites", "../m1"]]) {
    assert.throws(() => lists.set(profile, list, id, true), (e) => e instanceof ViewerListsError && e.code === "bad_request");
  }
  lists.set("shared", "favorites", "m1", true);
  lists.set("shared", "favorites", "m2", true);
  assert.throws(() => lists.set("shared", "favorites", "m3", true), (e) => e.code === "bad_request");
  store.fail = true;
  assert.throws(() => lists.set("shared", "favorites", "m1", false), (e) => e.code === "unavailable");
  assert.throws(() => lists.set("fresh", "watchlist", "m1", true), (e) => e.code === "unavailable");
  assert.deepEqual(lists.read("shared", () => true).favorites, ["m1", "m2"], "rolled back");
  assert.equal(lists.exportData().profiles.some((p) => p.profileId === "fresh"), false, "new profile rolled back");

  // Loading drops malformed ids, duplicates and unknown shapes.
  const dirty = new WebShareViewerLists({
    store: memoryListsStore({ version: 1, profiles: [
      { profileId: "shared", favorites: ["ok", "ok", "../bad", 7], watchlist: "x" },
      { profileId: "BAD ID", favorites: ["x"] },
      { profileId: "__proto__", favorites: ["y"] },
    ] }),
  });
  assert.deepEqual(dirty.read("shared", () => true), { profileId: "shared", favorites: ["ok"], watchlist: [] });
  assert.deepEqual(dirty.exportData().profiles.map((p) => p.profileId), ["shared"], "invalid profile ids dropped");
  assert.equal({}.polluted, undefined);
});

// ---------- Projection ----------

const POLLUTED_LIBRARY = {
  movies: [
    {
      id: "m1", title: "Arrival", year: 2016, playable: true, delivery: "hls", durationSec: 6960,
      resumeSec: 1200, watched: true, favorite: true, inWatchlist: true,
      relPath: "Movies/Arrival.mkv", localPath: "C:\\Users\\owner\\Arrival.mkv", tmdbId: 329865,
      sourceUrl: "https://drive.example/secret", remoteArtUrls: { backdrop: "https://image.tmdb.org/x.jpg" },
      posterUrl: "/api/poster/m1", backdropUrl: "/api/art/m1/backdrop", genres: ["Sci-Fi"], cast: ["Amy Adams"],
      rating: 7.9, addedAt: "2026-01-02T00:00:00.000Z", badges: ["4K"], overview: "Linguist.",
    },
    { id: "m2", title: "Heat", playable: false, unplayableReason: "Unsupported codec", posterUrl: "file:///etc/passwd" },
    { id: "../bad", title: "Bad" },
  ],
  continueWatching: ["m1"],
  watchlist: ["m1", "m2"],
  homeShelves: [{ id: "recent", title: "Recently watched", movieIds: ["m1"] }],
};

const BROWSER_MOVIE_KEYS = new Set([
  "id", "title", "year", "posterUrl", "durationSec", "playable", "delivery", "unplayableReason", "overview", "badges",
  "backdropUrl", "backdropUrls", "cardBackdropUrl", "logoUrl", "certification", "tagline", "director", "genres", "cast",
  "rating", "addedAt", "episode", "favorite", "inWatchlist", "resumeSec", "watched",
]);

test("catalog projection keeps only browser fields, synced lists and shelves, or overrides from a profile", () => {
  const synced = projectBrowserLibrary(POLLUTED_LIBRARY);
  assert.deepEqual(Object.keys(synced).sort(), ["continueWatching", "homeShelves", "movies", "watchlist"]);
  assert.deepEqual(synced.movies.map((m) => m.id), ["m1", "m2"]);
  for (const m of synced.movies) {
    for (const key of Object.keys(m)) assert.ok(BROWSER_MOVIE_KEYS.has(key), `unexpected ${key}`);
  }
  assert.equal(synced.movies[0].favorite, true, "synced favorite preserved");
  assert.equal(synced.movies[0].inWatchlist, true, "synced watchlist flag preserved");
  assert.equal(synced.movies[1].favorite, false);
  assert.equal(synced.movies[1].inWatchlist, true);
  assert.deepEqual(synced.watchlist, ["m1", "m2"]);
  assert.deepEqual(synced.homeShelves, [{ id: "recent", title: "Recently watched", movieIds: ["m1"] }]);
  const syncedRaw = JSON.stringify(synced);
  for (const secret of ["Movies/Arrival", "owner", "329865", "drive.example", "tmdb.org"]) {
    assert.ok(!syncedRaw.includes(secret), `${secret} leaked`);
  }

  const out = projectBrowserLibrary(POLLUTED_LIBRARY, { favorites: ["m2", "gone"], watchlist: ["m2", "gone", "m1"] });
  assert.deepEqual(Object.keys(out).sort(), ["continueWatching", "homeShelves", "movies", "watchlist"]);
  const [m1, m2] = out.movies;
  assert.equal(m1.favorite, false, "profile favorite overrides");
  assert.equal(m1.inWatchlist, true);
  assert.equal(m2.favorite, true);
  assert.equal(m1.resumeSec, 1200);
  assert.equal(m1.watched, true);
  assert.deepEqual(out.continueWatching, ["m1"]);
  assert.equal(m2.posterUrl, undefined, "unsafe URL dropped");
  assert.deepEqual(out.watchlist, ["m2", "m1"], "profile order, unshared ids removed");
  const raw = JSON.stringify(out);
  for (const secret of ["Movies/Arrival", "owner", "329865", "drive.example", "tmdb.org"]) {
    assert.ok(!raw.includes(secret), `${secret} leaked`);
  }
});

test("movie info projection drops incoming remembered tracks and unknown fields, keeps validated source video", () => {
  const info = {
    movieId: "ignored", delivery: "hls",
    audioTracks: [
      { id: "a0", label: "English · 7.1 · DTS-HD MA", codec: "DTS-HD MA", delivered: "aac", channels: 8, lossless: true, path: "/x" },
      { id: "a1", label: "English", codec: "aac", delivered: "aac", channels: 2, lossless: "yes", path: "/y" },
    ],
    subtitleTracks: [{ id: "s1", label: "English", available: true }],
    playback: { mode: "original", container: "MKV", videoCodec: "HEVC", localPath: "/Users/x" },
    sourceVideo: { codec: "hevc", width: 3840, height: 2160, range: "PQ", is10Bit: true, frameRate: 23.976, url: "https://x" },
    remembered: { audioTrackId: "a1", subtitleTrackId: null },
    relPath: "Movies/x.mkv",
  };
  const out = projectBrowserMovieInfo(info, "m1");
  assert.deepEqual(Object.keys(out).sort(), ["audioTracks", "delivery", "movieId", "playback", "sourceVideo", "subtitleTracks"]);
  assert.equal(out.movieId, "m1");
  assert.equal(out.audioTracks[0].lossless, true);
  assert.equal("lossless" in out.audioTracks[1], false);
  assert.deepEqual(out.sourceVideo, { codec: "hevc", width: 3840, height: 2160, frameRate: 23.976, is10Bit: true, range: "PQ" });
  assert.ok(!JSON.stringify(out).includes("/Users/x") && !JSON.stringify(out).includes("Movies/x"));
  assert.equal(projectBrowserMovieInfo({ ...info, sourceVideo: { codec: "h264; rm -rf" } }, "m1").sourceVideo, undefined);
  assert.equal(projectBrowserMovieInfo({ delivery: "weird" }, "m1"), null);

  // Host track memory resolves to the projected tracks' ids; a choice that matches nothing is left out.
  const memory = { audio: { id: 2, lang: "", ordinal: 1 }, subtitle: { off: true } };
  assert.deepEqual(projectBrowserMovieInfo(info, "m1", memory).remembered, { audioTrackId: "a1", subtitleTrackId: null });
  assert.equal("remembered" in projectBrowserMovieInfo(info, "m1", { audio: { id: 9, lang: "fr" } }), false);
});

// ---------- Viewer service ----------

function fakeCatalog(shared = ["m1", "m2"]) {
  const calls = [];
  const rec = (name) => (...args) => { calls.push(name); return null; };
  const catalog = {
    calls,
    shared: new Set(shared),
    async library() { calls.push("library"); return POLLUTED_LIBRARY; },
    isShared(id) { calls.push("isShared"); return catalog.shared.has(id); },
    isMoviePlayable: rec("isMoviePlayable"),
    openMedia: async () => rec("openMedia")(),
    openOriginal: async () => rec("openOriginal")(),
    openPoster: async () => rec("openPoster")(),
    openArt: async () => rec("openArt")(),
    copies: (id) => (id === "m1" ? [{ kind: "1080p", size: 5, path: "private.mp4" }] : []),
    openCopy: async () => rec("openCopy")(),
    streaming: {
      async movieInfo(id, call) {
        calls.push(["movieInfo", id, call.client]);
        return { delivery: "original", audioTracks: [], subtitleTracks: [], playback: { mode: "original" }, remembered: { audioTrackId: "a1" } };
      },
      hls: async () => rec("hls")(),
      subtitle: async () => rec("subtitle")(),
    },
  };
  return catalog;
}

test("viewer service: session, library and list writes work with synced writers and optional viewer profile", async () => {
  const catalog = fakeCatalog();
  const syncedWrites = [];
  const syncedSvc = new WebShareViewerService({
    catalog,
    async setFavorite(movieId, on) { syncedWrites.push(["favorite", movieId, on]); return true; },
    async setWatchlist(movieId, on) { syncedWrites.push(["watchlist", movieId, on]); return true; },
  });
  const syncedLib = await syncedSvc.library(SESSION);
  assert.equal(syncedLib.movies.find((m) => m.id === "m1").favorite, true);
  assert.deepEqual(syncedLib.watchlist, ["m1", "m2"]);
  assert.deepEqual(syncedLib.homeShelves, [{ id: "recent", title: "Recently watched", movieIds: ["m1"] }]);
  assert.deepEqual(await syncedSvc.setListMembership(SESSION, "favorite", { movieId: "m2", on: true }), { ok: true, movieId: "m2", on: true });
  assert.deepEqual(await syncedSvc.setListMembership(SESSION, "watchlist", { movieId: "m1", on: false }), { ok: true, movieId: "m1", on: false });
  assert.deepEqual(syncedWrites, [["favorite", "m2", true], ["watchlist", "m1", false]]);

  const store = memoryListsStore();
  const lists = new WebShareViewerLists({ store });
  const svc = new WebShareViewerService({ catalog, lists });

  const sess = svc.session(SESSION, "csrf-token");
  assert.deepEqual(sess, { role: "viewer", permissions: WEB_SHARE_PERMISSIONS.viewer, csrfToken: "csrf-token", expiresAtMs: SESSION.expiresAtMs });
  assert.equal(JSON.stringify(sess).includes(SESSION.sessionId), false);

  assert.deepEqual(await svc.setListMembership(SESSION, "favorite", { movieId: "m2", on: true }), { ok: true, movieId: "m2", on: true });
  assert.deepEqual(await svc.setListMembership(SESSION, "favorite", { movieId: "m2", on: true }), { ok: true, movieId: "m2", on: true });
  await svc.setListMembership(SESSION, "watchlist", { movieId: "m1", on: true });
  assert.equal(store.saves, 2, "retry wrote nothing");

  const lib = await svc.library(SESSION);
  assert.equal(lib.movies.find((m) => m.id === "m2").favorite, true);
  assert.equal(lib.movies.find((m) => m.id === "m1").favorite, false);
  assert.deepEqual(lib.watchlist, ["m1"]);

  // Unavailable titles, extra fields, profile overrides and unknown lists are rejected without writes.
  const savesBefore = store.saves;
  const expectErr = (fn, status) => assert.rejects(fn, (e) => e instanceof ViewerApiError && e.status === status);
  await expectErr(() => svc.setListMembership(SESSION, "favorite", { movieId: "gone", on: true }), 404);
  await expectErr(() => svc.setListMembership(SESSION, "favorite", { movieId: "m1", on: true, profileId: "other" }), 400);
  await expectErr(() => svc.setListMembership(SESSION, "watchlist", { movieId: "m1" }), 400);
  await expectErr(() => svc.setListMembership(SESSION, "history", { movieId: "m1", on: true }), 404);
  await expectErr(() => svc.setListMembership(SESSION, "__proto__", { movieId: "m1", on: true }), 404);
  await expectErr(() => svc.setListMembership({ ...SESSION, role: "admin" }, "favorite", { movieId: "m1", on: true }), 403);
  await assert.rejects(svc.library({ ...SESSION, role: "admin" }), (e) => e.status === 403);
  assert.equal(store.saves, savesBefore);

  // A title that stops being shared disappears from the lists but its entry survives.
  catalog.shared.delete("m2");
  await expectErr(() => svc.setListMembership(SESSION, "favorite", { movieId: "m2", on: false }), 404);
  assert.equal(lists.has("shared", "favorites", "m2"), true);

  // Movie info: projected, keyed to the session (never a device), and 404 for unshared titles.
  const info = await svc.movieInfo(SESSION, "m1");
  assert.equal("remembered" in info, false, "the catalog's own remembered field never passes through");
  assert.deepEqual(catalog.calls.find((c) => Array.isArray(c) && c[0] === "movieInfo"), ["movieInfo", "m1", SESSION.sessionId]);
  assert.deepEqual(info.downloads, [{ kind: "1080p", size: 5 }], "the cloud path stays on the host");
  await assert.rejects(svc.movieInfo(SESSION, "m2"), (e) => e.status === 404);
  await assert.rejects(svc.movieInfo(SESSION, "../x"), (e) => e.status === 404);

  // No media, stream or playback calls for list and library operations.
  for (const name of ["openMedia", "openOriginal", "openPoster", "openArt", "hls", "subtitle", "isMoviePlayable"]) {
    assert.equal(catalog.calls.includes(name), false, name);
  }
});

test("viewer service: track choices read from and save to the host's per-movie track memory", async () => {
  const catalog = fakeCatalog();
  catalog.streaming.movieInfo = async () => ({
    delivery: "hls", playback: { mode: "original" },
    audioTracks: [{ id: "a0", label: "English", language: "eng", codec: "TrueHD", delivered: "aac" }, { id: "a1", label: "English", language: "eng", codec: "AC-3", delivered: "aac" }],
    subtitleTracks: [{ id: "s0", label: "English", language: "eng", available: true }, { id: "s1", label: "Swedish", language: "swe", available: true }],
  });
  const memory = new Map();
  const saves = [];
  const svc = new WebShareViewerService({
    catalog,
    readTrackMemory: (id) => memory.get(id) ?? null,
    saveTrackMemory(id, patch) { saves.push([id, patch]); memory.set(id, { ...memory.get(id), ...patch }); return true; },
  });
  assert.equal("remembered" in await svc.movieInfo(SESSION, "m1"), false);
  assert.deepEqual(await svc.saveTracks(SESSION, { movieId: "m1", audioTrackId: "a1" }), { ok: true });
  assert.deepEqual(await svc.saveTracks(SESSION, { movieId: "m1", subtitleTrackId: "s1" }), { ok: true });
  assert.deepEqual(saves[0], ["m1", { audio: { id: 2, lang: "eng", codec: "ac3", ordinal: 1 } }]);
  assert.deepEqual((await svc.movieInfo(SESSION, "m1")).remembered, { audioTrackId: "a1", subtitleTrackId: "s1" });
  await svc.saveTracks(SESSION, { movieId: "m1", subtitleTrackId: null });
  assert.deepEqual((await svc.movieInfo(SESSION, "m1")).remembered, { audioTrackId: "a1", subtitleTrackId: null });

  const expectErr = (fn, status) => assert.rejects(fn, (e) => e instanceof ViewerApiError && e.status === status);
  const before = saves.length;
  await expectErr(() => svc.saveTracks(SESSION, { movieId: "gone", audioTrackId: "a0" }), 404);
  await expectErr(() => svc.saveTracks(SESSION, { movieId: "m1", audioTrackId: "a0", subtitleTrackId: "s0" }), 400);
  await expectErr(() => svc.saveTracks({ ...SESSION, role: "admin" }, { movieId: "m1", audioTrackId: "a0" }), 403);
  // An id the movie doesn't have is accepted but saves nothing.
  assert.deepEqual(await svc.saveTracks(SESSION, { movieId: "m1", audioTrackId: "a7" }), { ok: true });
  assert.equal(saves.length, before);
  await expectErr(() => new WebShareViewerService({ catalog }).saveTracks(SESSION, { movieId: "m1", audioTrackId: "a0" }), 503);
});

test("viewer service: a preload starts or cancels for one shared movie, with an exact body", () => {
  const calls = [];
  const svc = new WebShareViewerService({ catalog: fakeCatalog(), prefetchMovie: (id, reason) => calls.push([id, reason]) });
  assert.deepEqual(svc.prefetch(SESSION, { movieId: "m1", reason: "page" }), { ok: true });
  assert.deepEqual(svc.prefetch(SESSION, { movieId: "m1", cancel: true }), { ok: true });
  assert.deepEqual(calls, [["m1", "page"], ["m1", undefined]]);

  const expectErr = (fn, status) => assert.throws(fn, (e) => e instanceof ViewerApiError && e.status === status);
  for (const body of [null, {}, { cancel: true }, { movieId: "m1" }, { movieId: "m1", reason: "episode" }, { movieId: "m1", cancel: false },
    { movieId: "m1", reason: "page", cancel: true }, { movieId: "m1", reason: "page", hls: {} }]) {
    expectErr(() => svc.prefetch(SESSION, body), 400);
  }
  expectErr(() => svc.prefetch(SESSION, { movieId: "gone", reason: "page" }), 404);
  expectErr(() => svc.prefetch({ ...SESSION, role: "admin" }, { movieId: "m1", reason: "page" }), 403);
  expectErr(() => new WebShareViewerService({ catalog: fakeCatalog() }).prefetch(SESSION, { movieId: "m1", reason: "page" }), 503);
  assert.equal(calls.length, 2);
});

// ---------- Host adapter: synced lists & progress, no transfers/jobs ----------

test("host viewer catalog shares synced favorites, watchlist and progress without touching jobs or transfers", async (t) => {
  const host = require(path.join(distMain, "web-share-host.js"));
  const store = require(path.join(distMain, "store.js"));
  const cloudSync = require(path.join(distMain, "cloud-sync.js"));
  const watchlistStore = require(path.join(distMain, "watchlist-store.js"));
  const jobs = require(path.join(distMain, "jobs.js"));
  const config = require(path.join(distMain, "config.js"));

  const dataDir = fs.mkdtempSync(path.join(tmpRoot, "data-"));
  t.mock.method(config, "getDataDir", () => dataDir);
  const files = [
    { Path: "Movies/Arrival (2016).mp4", Name: "Arrival (2016).mp4", Size: 1024, MimeType: "video/mp4", ModTime: "2026-01-01T00:00:00Z" },
    { Path: "Movies/Heat (1995).mp4", Name: "Heat (1995).mp4", Size: 2048, MimeType: "video/mp4", ModTime: "2026-01-01T00:00:00Z" },
  ];
  t.mock.method(store, "getLibrarySnapshot", () => ({ version: 1, files }));
  t.mock.method(store, "getLocalLibraryItemsWithStatus", () => []);
  t.mock.method(store, "getDlnaSettings", () => ({}));
  t.mock.method(store, "getOverride", (relPath) => (relPath === files[0].Path ? { favorite: true } : {}));

  const ownerWrites = [];
  const spy = (mod, name, ret) => t.mock.method(mod, name, (...args) => { ownerWrites.push(name); return typeof ret === "function" ? ret(...args) : ret; });
  spy(store, "setMovieFavorite");
  spy(cloudSync, "recordPlayback", "session");
  spy(cloudSync, "savePlaybackProgress");
  spy(cloudSync, "notifyCloudChange");
  spy(cloudSync, "getProgress", () => ({ positionSec: 600, durationSec: 7000, watched: true, lastPlayedAt: "2026-02-01" }));
  spy(cloudSync, "getPreferences", () => ({}));
  spy(watchlistStore, "addToWatchlist");
  spy(watchlistStore, "removeFromWatchlist");
  spy(watchlistStore, "getWatchlistItems", () => [{ id: "wl1", libraryPath: files[1].Path, title: "Heat" }]);
  spy(jobs, "getMergedJobs", async () => ({}));
  spy(jobs, "enqueueCopyUrlJob", "job");
  spy(jobs, "cancelJob", async () => ({ ok: true }));
  host.invalidateSharedEntriesCache();
  t.after(() => host.invalidateSharedEntriesCache());

  const catalog = host.createWebShareViewerCatalog();
  assert.deepEqual(Object.keys(catalog).sort(), [...WEB_SHARE_VIEWER_CATALOG_KEYS].sort());
  assert.ok(Object.isFrozen(catalog));
  assert.deepEqual(Object.keys(catalog.streaming).sort(), ["hls", "movieInfo", "subtitle"]);
  for (const forbidden of ["onProgress", "readTrackMemory", "saveTrackMemory", "setFavorite", "setWatchlist", "prefetch",
    "cancelPrefetch", "listTransfers", "uploadUrl", "cancelTransfer", "live"]) {
    assert.equal(forbidden in catalog || forbidden in catalog.streaming, false, forbidden);
  }

  const arrival = host.movieIdFor(files[0].Path);
  const heat = host.movieIdFor(files[1].Path);
  const lib = await catalog.library();
  assert.equal(lib.movies.length, 2);
  assert.equal(lib.movies.find(m => m.id === arrival).favorite, true);
  assert.equal(lib.movies.find(m => m.id === heat).favorite, undefined);
  assert.equal(lib.movies.find(m => m.id === heat).inWatchlist, true);
  assert.deepEqual(lib.watchlist, [heat]);
  assert.deepEqual(lib.continueWatching.sort(), lib.movies.map(m => m.id).sort());
  assert.ok(lib.movies.every(m => m.resumeSec === 600 && m.watched));
  assert.equal(catalog.isShared(arrival), true);
  assert.equal(catalog.isShared("nope"), false);
  // Streaming is inert while sharing is stopped.
  assert.equal(await catalog.streaming.movieInfo(arrival), null);

  // Reading the catalog never triggers writes or jobs.
  const readOnlyAllowed = new Set(["getProgress", "getPreferences", "getWatchlistItems"]);
  assert.deepEqual(ownerWrites.filter(name => !readOnlyAllowed.has(name)), [], `unexpected writes: ${ownerWrites.join(", ")}`);
});
