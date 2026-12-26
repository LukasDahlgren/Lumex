/**
 * The Web Sharing home page (src/web-share/app.html + app-ui/**): CSP-safe markup, a narrow `lumex`
 * bridge with a fixed allowlist (browse + Favorites/Watchlist toggles), styles that cover every class
 * the page uses, and a DOM-stub render smoke of the view builders.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");

const root = path.join(__dirname, "..", "src");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const APP_HTML = read("web-share/app.html");
const APP_UI_FILES = fs.readdirSync(path.join(root, "web-share/app-ui")).filter((f) => f.endsWith(".js")).map((f) => `web-share/app-ui/${f}`);
const STYLES = read("web-share/assets/tokens.css") + read("web-share/app-ui/app.css") + read("web-share/assets/subtitle-appearance.css");
const EXPECTED_METHODS = [
  "getLibrary",
  "getMovieInfo",
  "setFavorite",
  "setWatchlist",
  "getTransfers",
  "uploadUrl",
  "cancelTransfer",
];

/** Published path (under /assets/) -> source file, as the copy step must lay them out. */
const SERVED = {
  "/assets/tokens.css": "web-share/assets/tokens.css",
  "/assets/app-ui/ambient.js": "web-share/app-ui/ambient.js",
  "/assets/app-ui/app.css": "web-share/app-ui/app.css",
  "/assets/app-ui/app.js": "web-share/app-ui/app.js",
  "/assets/app-ui/bridge.js": "web-share/app-ui/bridge.js",
  "/assets/app-ui/view.js": "web-share/app-ui/view.js",
  "/assets/app-ui/prefetch.js": "web-share/app-ui/prefetch.js",
  "/assets/api.js": "web-share/assets/api.js",
  "/assets/audio-format.js": "web-share/assets/audio-format.js",
  "/assets/detail-preload.js": "web-share/assets/detail-preload.js",
  "/assets/hls-choice.js": "web-share/assets/hls-choice.js",
  "/assets/playback-buffer.js": "web-share/assets/playback-buffer.js",
  "/assets/video-format.js": "web-share/assets/video-format.js",
  "/assets/subtitle-appearance.js": "web-share/assets/subtitle-appearance.js",
  "/assets/subtitle-appearance.css": "web-share/assets/subtitle-appearance.css",
  "/assets/manifest.webmanifest": "web-share/assets/manifest.webmanifest",
  "/assets/icons/apple-touch-icon-180.png": "web-share/assets/icons/apple-touch-icon-180.png",
};

// ---------- app.html ----------

test("app.html has no inline scripts, styles or handlers", () => {
  const scripts = [...APP_HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1);
  for (const [, attrs, body] of scripts) {
    assert.match(attrs, /\ssrc="[^"]+"/, "every script is external");
    assert.equal(body.trim(), "", "no inline script body");
  }
  assert.doesNotMatch(APP_HTML, /<style\b/i);
  assert.doesNotMatch(APP_HTML, /\sstyle\s*=/i);
  assert.doesNotMatch(APP_HTML, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(APP_HTML, /javascript:/i);
});

test("app.html references only local assets that exist in the source tree", () => {
  const refs = [...APP_HTML.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.ok(ref.startsWith("/") && !ref.startsWith("//"), `local: ${ref}`);
    if (ref === "/player" || ref === "/remote") continue;
    if (ref === "/assets/renderer/icon.png") {
      assert.ok(fs.existsSync(path.join(root, "..", "build", "icons", "icon.png")));
      continue;
    }
    assert.ok(SERVED[ref], `mapped: ${ref}`);
    assert.ok(fs.existsSync(path.join(root, SERVED[ref])), `exists: ${ref}`);
  }
  assert.ok(refs.includes("/assets/app-ui/app.css"), "uses its own stylesheet");
  assert.ok(!refs.includes("/assets/renderer/styles.css"), "not the desktop stylesheet");
});

test("app.html installs as a Home Screen web app", () => {
  assert.match(APP_HTML, /<link rel="manifest" href="\/assets\/manifest\.webmanifest" \/>/);
  assert.match(APP_HTML, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
  assert.match(APP_HTML, /<meta name="mobile-web-app-capable" content="yes" \/>/);
  assert.match(APP_HTML, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" \/>/);
  assert.match(APP_HTML, /<meta name="apple-mobile-web-app-title" content="Lumex" \/>/);
  assert.match(APP_HTML, /<link rel="apple-touch-icon" sizes="180x180" href="\/assets\/icons\/apple-touch-icon-180\.png" \/>/);
  // Notch-safe layout under the translucent status bar.
  assert.match(APP_HTML, /viewport-fit=cover/);

  const manifest = JSON.parse(read("web-share/assets/manifest.webmanifest"));
  assert.equal(manifest.name, "Lumex");
  assert.equal(manifest.short_name, "Lumex");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  const sizes = new Set();
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith("/assets/icons/"), icon.src);
    const file = path.join(root, "web-share", icon.src.slice(1));
    assert.ok(fs.existsSync(file), `icon exists: ${icon.src}`);
    // PNG IHDR width/height must match the declared size.
    const png = fs.readFileSync(file);
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.sizes, icon.src);
    sizes.add(icon.sizes);
  }
  for (const size of ["180x180", "192x192", "512x512"]) assert.ok(sizes.has(size), `icon ${size}`);
  assert.ok(manifest.icons.some((icon) => icon.purpose === "maskable"), "Android maskable icon");
});

test("home page uses the desktop layout: a sidebar beside a raised pane", () => {
  assert.match(APP_HTML, /<aside class="sidebar" id="sidebar"/);
  assert.match(APP_HTML, /<div class="main-pane" id="mainPane" tabindex="-1">/);
  assert.doesNotMatch(APP_HTML, /class="topbar/);
  for (const id of [
    "searchInput", "sidebarNav", "sidebarBackBtn", "sidebarOpenBtn", "sidebarCloseBtn", "sidebarScrim", "screenChip", "menuBtn",
    "modeLink", "disconnectBtn", "settingsBtn", "pageTitle", "home", "moviePage", "moviePageContent", "screenDialog", "downloadDialog", "toast",
  ]) {
    assert.match(APP_HTML, new RegExp(`id="${id}"`), id);
  }
});

test("modules import only same-origin assets that are mapped", () => {
  for (const file of APP_UI_FILES) {
    const src = read(file);
    for (const [, spec] of src.matchAll(/^\s*import\b[^"']*["']([^"']+)["']/gm)) {
      const resolved = spec.startsWith("./") ? `/assets/app-ui/${spec.slice(2)}` : spec;
      assert.ok(SERVED[resolved], `${file} imports ${spec}`);
    }
    assert.doesNotMatch(src, /\bimport\s*\(/, `${file}: no dynamic import`);
  }
});

test("page code never parses HTML or sets style attributes", () => {
  for (const file of APP_UI_FILES) {
    const src = read(file);
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=/, file);
    assert.doesNotMatch(src, /insertAdjacentHTML|document\.write|\beval\s*\(|new Function\b|setTimeout\(\s*["'`]/, file);
    assert.doesNotMatch(src, /setAttribute\(\s*["']style["']/, file);
  }
});

test("every api.js export the page imports exists", async () => {
  const api = await load("web-share/assets/api.js");
  const glue = read("web-share/app-ui/app.js");
  const block = /import\s*\{([^}]+)\}\s*from\s*"\/assets\/api\.js"/.exec(glue);
  assert.ok(block, "app.js imports api.js");
  const names = block[1].split(",").map((n) => n.trim()).filter(Boolean);
  assert.ok(names.length >= 5);
  for (const name of names) assert.ok(typeof api[name] === "function" || name === "PAIRING_CODE_LENGTH", `api.js exports ${name}`);
});

test("every class the page uses is styled", () => {
  const classes = new Set();
  const add = (list) => list.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
  for (const [, list] of APP_HTML.matchAll(/\sclass="([^"]+)"/g)) add(list);
  for (const file of APP_UI_FILES) {
    const src = read(file);
    for (const [, list] of src.matchAll(/\bel\(doc, "[a-z0-9]+", "([a-z0-9 -]+)"/g)) add(list);
    for (const [, list] of src.matchAll(/\b(?:img|button)\(doc, "([a-z0-9 -]+)"/g)) add(list);
    for (const [, list] of src.matchAll(/\bcardShell\(doc, item, idx, "([a-z0-9 -]+)"/g)) add(list);
    for (const [, a, b] of src.matchAll(/\? "([a-z0-9]+-[a-z0-9 -]+)" : "([a-z0-9]+-[a-z0-9 -]+)"/g)) { add(a); add(b); }
    for (const [, name] of src.matchAll(/classList\.(?:add|toggle|remove|contains)\("([a-z0-9-]+)"/g)) add(name);
    for (const [, name] of src.matchAll(/className = "([a-z0-9 -]+)"/g)) add(name);
  }
  // Hooks that exist for scripts and tests only.
  for (const hook of ["icon", "has-hero", "detail-open", "screen-choice-text", "menu-wrap"]) classes.delete(hook);
  const missing = [...classes].filter((c) => !new RegExp(`\\.${c.replace(/-/g, "\\-")}(?![\\w-])`).test(STYLES));
  assert.deepEqual(missing, [], `unstyled: ${missing.join(", ")}`);
  assert.ok(classes.size > 40, `scanned ${classes.size} classes`);
});

test("every animation and transition is off with reduced motion", () => {
  const css = read("web-share/app-ui/app.css");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important;[\s\S]*transition: none !important;/);
});

// ---------- bridge ----------

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const hit = routes[url];
    if (!hit) return { ok: false, status: 404, json: async () => ({ error: "not_found" }) };
    return { ok: hit.status ? hit.status < 400 : true, status: hit.status || 200, json: async () => hit.body };
  };
  fn.calls = calls;
  return fn;
}

const LIBRARY = {
  movies: [
    { id: "a1", title: "Alien", year: 1979, durationSec: 7020, resumeSec: 1800, playable: true, posterUrl: "/api/poster/a1", inWatchlist: true },
    { id: "b2", title: "<img src=x onerror=alert(1)>", durationSec: 5400, playable: false, posterUrl: "https://evil.example/p.jpg", inWatchlist: "yes" },
    { id: "../etc", title: "bad id", playable: true },
    { id: "a1", title: "duplicate", playable: true },
  ],
  continueWatching: ["a1", "missing", "../etc"],
  watchlist: ["a1", "a1", "b2", "nope", 7],
};

test("bridge exposes exactly the allowlisted methods", async () => {
  const { BRIDGE_METHODS, createWebBridge } = await load("web-share/app-ui/bridge.js");
  assert.deepEqual([...BRIDGE_METHODS], EXPECTED_METHODS);
  const fetch = fakeFetch({});
  const bridge = createWebBridge({ fetch });
  assert.deepEqual(Object.keys(bridge), EXPECTED_METHODS);
  assert.ok(Object.isFrozen(bridge));
  assert.equal(Reflect.set(bridge, "getLibrary", () => "x"), false);
  assert.equal(Reflect.set(bridge, "deleteMovie", () => "x"), false);
  assert.equal(Reflect.deleteProperty(bridge, "getLibrary"), false);
});

test("bridge rejects every other desktop IPC call without touching the network", async () => {
  const { createWebBridge, BridgeError } = await load("web-share/app-ui/bridge.js");
  const fetch = fakeFetch({});
  const bridge = createWebBridge({ fetch });
  for (const name of ["deleteMovie", "deleteCloudMovie", "cleanMovie", "startDownload", "setPreferences", "syncDrive",
    "setMovieWatched", "setMovieFavorite", "addToWatchlist", "getMovieDescription", "revokeWebShareDevice", "setWebShareRunning",
    "openDataDir", "playMovie"]) {
    assert.equal(typeof bridge[name], "function", name);
    await assert.rejects(bridge[name]("x"), (err) => err instanceof BridgeError && err.code === "unavailable_on_web", name);
  }
  const unsubscribe = bridge.onLibraryChanged(() => assert.fail("never called"));
  assert.equal(typeof unsubscribe, "function");
  assert.equal(unsubscribe(), undefined);
  assert.equal(bridge.then, undefined, "not a thenable");
  assert.equal(await Promise.resolve(bridge), bridge);
  assert.equal(JSON.stringify({ b: bridge }), '{"b":{}}');
  assert.equal(fetch.calls.length, 0);
});

test("bridge maps /api/library into items and drops unsafe fields", async () => {
  const { createWebBridge } = await load("web-share/app-ui/bridge.js");
  const fetch = fakeFetch({ "/api/library": { body: LIBRARY } });
  const lib = await createWebBridge({ fetch }).getLibrary();
  assert.deepEqual(fetch.calls.map((c) => [c.url, c.init.method, c.init.credentials]), [["/api/library", "GET", "same-origin"]]);
  assert.deepEqual(lib.files.map((f) => f.path), ["a1", "b2"]);
  assert.deepEqual(lib.continueWatching, ["a1"]);
  assert.deepEqual(lib.watchlist, ["a1", "b2"], "deduped, only known ids");
  const [alien, bad] = lib.files;
  assert.deepEqual(alien._parsed, { title: "Alien", year: "1979" });
  assert.deepEqual(alien.progress, { positionSec: 1800, durationSec: 7020 });
  assert.equal(alien.poster, "/api/poster/a1");
  assert.equal(alien.inWatchlist, true);
  assert.equal(bad.inWatchlist, false, "only a real boolean counts");
  assert.equal(bad.poster, "", "off-host poster URL dropped");
  assert.equal(bad.playable, false);
});

test("bridge movie info validates ids, treats 404 as none and surfaces auth errors", async () => {
  const { createWebBridge } = await load("web-share/app-ui/bridge.js");
  const fetch = fakeFetch({
    "/api/movie/a1": { body: { movieId: "a1", playback: { width: 3840, hdr: "HDR10" } } },
    "/api/library": { status: 401, body: { error: "unpaired" } },
  });
  const bridge = createWebBridge({ fetch });
  assert.equal((await bridge.getMovieInfo("a1")).playback.width, 3840);
  assert.equal(await bridge.getMovieInfo("zz"), null);
  await assert.rejects(bridge.getMovieInfo("../../api/unpair"), { code: "bad_movie_id" });
  await assert.rejects(bridge.getMovieInfo("a/b"), { code: "bad_movie_id" });
  await assert.rejects(bridge.getLibrary(), { status: 401, code: "unpaired" });
  assert.deepEqual(fetch.calls.map((c) => c.url), ["/api/movie/a1", "/api/movie/zz", "/api/library"]);
});

test("bridge list toggles POST JSON with the CSRF header and validate ids", async () => {
  const { createWebBridge } = await load("web-share/app-ui/bridge.js");
  const fetch = fakeFetch({
    "/api/favorite": { body: { ok: true } },
    "/api/watchlist": { status: 403, body: { ok: false, error: "guest" } },
  });
  const bridge = createWebBridge({ fetch, csrfToken: () => "tok" });
  assert.equal(await bridge.setFavorite("a1", true), true);
  await assert.rejects(bridge.setWatchlist("a1", false), { status: 403, code: "guest" });
  await assert.rejects(bridge.setFavorite("../x", true), { code: "bad_movie_id" });
  assert.equal(fetch.calls.length, 2, "bad ids never reach the network");
  const [fav, wl] = fetch.calls;
  assert.equal(fav.init.method, "POST");
  assert.equal(fav.init.credentials, "same-origin");
  assert.equal(fav.init.headers["Content-Type"], "application/json");
  assert.equal(fav.init.headers["x-lumex-csrf"], "tok");
  assert.deepEqual(JSON.parse(fav.init.body), { movieId: "a1", on: true });
  assert.deepEqual(JSON.parse(wl.init.body), { movieId: "a1", on: false });
});

test("page code calls no lumex method outside the allowlist", () => {
  for (const file of [...APP_UI_FILES, "web-share/assets/api.js"]) {
    const src = read(file);
    const used = [...src.matchAll(/\blumex\??\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
    const outside = used.filter((name) => !EXPECTED_METHODS.includes(name));
    assert.deepEqual(outside, [], `${file} calls ${outside.join(", ")}`);
    assert.doesNotMatch(src, /\blumex\s*\[/, `${file}: no computed lumex access`);
  }
});

// ---------- render smoke (no jsdom) ----------

class Node {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this._text = "";
  }
  get classList() {
    const self = this;
    return {
      contains: (c) => String(self.className || self.attributes.class || "").split(/\s+/).includes(c),
      add: (c) => { self.className = `${self.className} ${c}`.trim(); },
    };
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  append(...nodes) { for (const n of nodes) this.children.push(typeof n === "string" ? new Text(n) : n); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent || "").join(""); }
  all() { return [this, ...this.children.flatMap((c) => (c instanceof Node ? c.all() : []))]; }
  find(cls) { return this.all().filter((n) => n.classList.contains(cls)); }
  action(name) { return this.all().find((n) => n.dataset.action === name) || null; }
}
class Text { constructor(t) { this.textContent = t; } }
const doc = {
  createElement: (t) => new Node(t),
  createElementNS: (_ns, t) => new Node(t),
  createTextNode: (t) => new Text(t),
};

const RICH = {
  id: "r1", title: "Heat", year: 1995, durationSec: 10200, resumeSec: 3000, playable: true, posterUrl: "/api/poster/r1",
  backdropUrl: "/api/art/r1/backdrop", cardBackdropUrl: "/api/art/r1/card-backdrop", logoUrl: "/api/art/r1/logo",
  tagline: "A Los Angeles crime saga", genres: ["Crime", "Drama"], rating: 8.3, favorite: true, addedAt: "2026-12-01T10:00:00Z",
  badges: ["4K", "Dolby Vision"], overview: "<b>bold</b>",
};

async function items() {
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  return {
    alien: toLibraryItem(LIBRARY.movies[0]),
    xss: toLibraryItem({ ...LIBRARY.movies[1], posterUrl: undefined, overview: "<b>bold</b>" }),
    heat: toLibraryItem(RICH),
  };
}

test("poster and landscape cards render text-only titles and progress", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { alien, xss, heat } = await items();

  const poster = view.buildPosterCard(doc, alien, 3);
  assert.equal(poster.tagName, "BUTTON");
  assert.ok(poster.classList.contains("movie-card"));
  assert.equal(poster.dataset.idx, "3");
  assert.equal(poster.attributes["aria-label"], "Alien (1979)");
  assert.equal(poster.find("poster-img")[0].src, "/api/poster/a1");
  assert.equal(poster.find("card-poster-progress").length, 1);

  const fallback = view.buildPosterCard(doc, xss, 0);
  assert.equal(fallback.find("poster-img").length, 0);
  assert.equal(fallback.find("poster-fallback-title")[0].textContent, "<img src=x onerror=alert(1)>");

  const wide = view.buildLandscapeCard(doc, heat, 1, { resume: true });
  assert.equal(wide.dataset.resume, "true");
  assert.ok(wide.classList.contains("is-landscape"));
  assert.equal(wide.find("card-art-backdrop")[0].src, "/api/art/r1/card-backdrop");
  assert.equal(wide.find("card-art-logo")[0].alt, "Heat");
  assert.match(wide.find("card-art-meta")[0].textContent, /left$/);
  assert.equal(wide.find("card-art-progress").length, 1);
  assert.equal(view.buildLandscapeCard(doc, heat, 1).dataset.resume, undefined, "only Continue Watching resumes");
});

test("Home shelves and the All Movies grid keep data-idx in render order", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { alien, heat } = await items();
  const rendered = [];
  const row = view.buildHomeRow(doc, "watchlist", "Watchlist", [alien, heat], rendered);
  const grid = view.buildHomeGrid(doc, "all", "All Movies", [heat], rendered);
  assert.deepEqual(rendered.map((i) => i.id), ["a1", "r1", "r1"]);
  assert.deepEqual(row.find("movie-card").map((c) => c.dataset.idx), ["0", "1"]);
  assert.deepEqual(grid.find("movie-card").map((c) => c.dataset.idx), ["2"]);
  assert.equal(row.find("home-row-title")[0].textContent, "Watchlist");
  assert.equal(row.find("home-row-scroll-btn").length, 2);
});

test("sidebar lists Home, Continue Watching and the Library lists with counts", async () => {
  const view = await load("web-share/app-ui/view.js");
  const [group, section] = view.buildSidebarNav(doc, {
    active: "favorites",
    counts: { all: 12, continue: 2, favorites: 3, watchlist: 0, recent: 1 },
    show: { continue: true, recent: true, unwatched: false },
  });
  const items = [...group.all(), ...section.all()].filter((n) => n.dataset.sidebarFilter);
  assert.deepEqual(items.map((n) => n.dataset.sidebarFilter), ["all", "continue", "favorites", "watchlist", "recent"]);
  assert.ok(items.find((n) => n.dataset.sidebarFilter === "favorites").classList.contains("active"));
  assert.equal(items.find((n) => n.dataset.sidebarFilter === "all").classList.contains("active"), false);
});

test("movie page shows the desktop hero, facts and About the movie", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  const heat = toLibraryItem({
    ...RICH,
    backdropUrls: ["/api/art/r1/backdrop", "/api/art/r1/backdrop-2"],
    certification: "15",
    director: "Michael Mann",
    writers: ["Michael Mann"],
    releaseDate: "1995-12-15",
    originalLanguage: "en",
    studios: ["Warner Bros.", "Regency", "Forward Pass"],
    cast: ["Al Pacino", "Robert De Niro"],
    roles: [
      { name: "Al Pacino", character: "Vincent Hanna", photoUrl: "/api/art/r1/cast-0" },
      { name: "Robert De Niro", photoUrl: "/api/art/other/cast-1" },
      { name: "Val Kilmer", photoUrl: "https://image.tmdb.org/t/p/w185/x.jpg" },
    ],
  });
  const page = view.buildMoviePage(doc, heat, { role: "player", canEdit: true });
  const backdrops = page.find("movie-page-backdrop");
  assert.equal(backdrops.length, 2, "every TMDB backdrop, deduplicated");
  assert.ok(backdrops[0].classList.contains("is-active"));
  assert.equal(backdrops[1].src, undefined, "later backdrops load right before they show");
  assert.equal(backdrops[1].dataset.src, "/api/art/r1/backdrop-2");
  assert.match(page.action("backdrop-next").textContent, /^1 \/ 2$/);
  assert.equal(page.all().find((n) => n.id === "moviePageTitle").textContent, "Heat");
  assert.match(page.find("movie-page-facts")[0].textContent, /1995/);
  assert.match(page.find("movie-page-facts")[0].textContent, /2h 50m/);
  assert.match(page.find("movie-page-facts")[0].textContent, /4K/);
  assert.match(page.action("play").textContent, /^Resume/);
  assert.ok(page.action("play").classList.contains("btn-primary"), "Play is the filled control");
  assert.equal(page.find("movie-page-genres")[0].textContent, "Crime · Drama");
  assert.match(page.find("movie-page-synopsis")[0].textContent, /<b>bold<\/b>/, "overview stays text");

  const about = page.find("movie-page-about")[0];
  assert.match(about.textContent, /About the movie/);
  assert.match(about.textContent, /Michael Mann/);
  assert.match(about.textContent, /Vincent Hanna/);
  assert.match(about.textContent, /15/);
  assert.deepEqual(page.find("movie-cast-link").map((n) => n.dataset.person), ["Al Pacino", "Robert De Niro", "Val Kilmer"]);
  assert.deepEqual(page.find("movie-cast-image").map((n) => n.src), ["/api/art/r1/cast-0"], "only this movie's own host-served photos");
  assert.equal(page.find("movie-cast-initials").length, 3, "initials stay underneath for a missing photo");
  assert.match(page.find("movie-page-starring")[0].textContent, /Starring Al Pacino, Robert De Niro/);
});

test("movie page shows list toggles only when the device may edit", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { heat, xss } = await items();
  const owner = view.buildMoviePage(doc, heat, { role: "player", canEdit: true });
  assert.equal(owner.action("favorite").attributes["aria-pressed"], "true");
  assert.equal(owner.action("favorite").attributes["aria-label"], "Favorite");
  assert.equal(owner.action("favorite").title, "Remove from Favorites");
  assert.equal(owner.action("watchlist").attributes["aria-pressed"], "false");
  assert.equal(owner.action("watchlist").attributes["aria-label"], "Add to Watchlist");
  assert.ok(owner.action("play-start"), "resume offers start over");
  assert.equal(owner.action("choose-screen"), null, "players don't pick screens");

  const guest = view.buildMoviePage(doc, heat, { role: "remote", canEdit: false, screen: { name: "TV", online: true } });
  assert.equal(guest.action("favorite"), null);
  assert.equal(guest.action("watchlist"), null);
  assert.equal(guest.action("choose-screen").attributes["aria-label"], "Play on TV");
  assert.match(guest.find("movie-page-screen")[0].textContent, /Plays on TV/);

  const unplayable = view.buildMoviePage(doc, xss, { canEdit: true });
  assert.equal(unplayable.action("play").disabled, true);
  assert.equal(unplayable.find("movie-page-notice").length, 1);
});

test("pure helpers: resume rules, recently added, search", async () => {
  const view = await load("web-share/app-ui/view.js");
  assert.equal(view.resumePosition({ positionSec: 3, durationSec: 100 }), 0);
  assert.equal(view.resumePosition({ positionSec: 6990, durationSec: 7020 }), 0, "finished");
  assert.equal(view.resumePosition({ positionSec: 1800, durationSec: 7020 }), 1800);
  assert.equal(view.formatDuration(7020), "1h 57m");
  assert.equal(view.playLabel({ progress: { positionSec: 1800, durationSec: 7020 } }), "Resume 30:00");
  assert.equal(view.playLabel({}), "Play");

  const recent = view.recentlyAdded([{ id: "o", addedAt: "2020-01-01" }, { id: "n", addedAt: "2026-01-01" }, { id: "u" }]);
  assert.deepEqual(recent.map((i) => i.id), ["n", "o"]);
  const now = Date.parse("2026-12-10T00:00:00Z");
  assert.equal(view.isRecentMovie({ addedAt: "2026-12-08T00:00:00Z" }, now), true);
  assert.equal(view.isRecentMovie({ addedAt: "2026-11-01T00:00:00Z" }, now), false);

  const { heat, alien } = await items();
  assert.deepEqual(view.searchItems([heat, alien], "crime").map((i) => i.id), ["r1"]);
  assert.deepEqual(view.searchItems([heat, alien], "alien 1979").map((i) => i.id), ["a1"]);
  assert.equal(view.synopsisExcerpt("x".repeat(300)).length <= view.SYNOPSIS_EXCERPT + 1, true);
});

test("app glue wires toggles, guests and resume", () => {
  const glue = read("web-share/app-ui/app.js");
  assert.match(glue, /lumex\.setFavorite\(item\.id, next\)/);
  assert.match(glue, /lumex\.setWatchlist\(item\.id, next\)/);
  assert.match(glue, /state\.session\?\.guest !== true/);
  assert.match(glue, /csrfToken: \(\) => getCachedSession\(\)\?\.csrfToken/);
  assert.match(glue, /card\.dataset\.resume === "true"/);
});

test("Play on a Player device opens a fullscreen frame inside the click", () => {
  const glue = read("web-share/app-ui/app.js");
  // Navigating to /player would drop the click's user activation (paused, not fullscreen).
  const fn = glue.slice(glue.indexOf("function openEmbeddedPlayer"), glue.indexOf("function closeEmbeddedPlayer"));
  assert.ok(fn.length > 0, "openEmbeddedPlayer exists");
  assert.doesNotMatch(fn, /\bawait\b/, "no await before requesting fullscreen");
  assert.match(fn, /frame\.allow = "autoplay; fullscreen"/);
  assert.ok(fn.indexOf("frame.lumexInitialMovie = movie;") < fn.indexOf("document.body.append(frame);"));
  assert.match(fn, /originalLanguage: item\.originalLanguage,/, "the player needs it to list original-language tracks");
  assert.match(fn, /searchParams\.set\("movieId", movie\.id\)/);
  assert.deepEqual([...fn.matchAll(/searchParams\.set\("([^"]+)"/g)].map((match) => match[1]), ["movieId", "startSec"]);
  assert.match(fn, /frame\.requestFullscreen\?\.\(\)/);
  assert.match(glue, /state\.session\?\.role === "player"\) \{\s*openEmbeddedPlayer\(item, startSec, tapAt\);/);
});

test("iPhone Play hands the tap to a preloaded player frame, which plays inline in our HUD", () => {
  const glue = read("web-share/app-ui/app.js");
  assert.match(glue, /frame\.src = "\/player\?standby=1"/);
  const fn = glue.slice(glue.indexOf("function startStandbyPlayer"), glue.indexOf("function closeEmbeddedPlayer"));
  assert.ok(fn.length > 0, "startStandbyPlayer exists");
  assert.doesNotMatch(fn, /\bawait\b/, "the standby player starts synchronously inside the tap");
  assert.match(fn, /frame\.lumexInitialMovie = movie;\s*frame\.lumexTap = tap;\s*start\(movie\.id, /);
  const player = read("web-share/assets/player.js");
  const unlock = player.slice(player.indexOf("function unlockInlinePlayback"), player.indexOf("async function beginPlayback"));
  assert.ok(unlock.length > 0, "unlockInlinePlayback exists");
  assert.match(unlock, /video\.play\(\)/, "play() inside the tap keeps playback audible");
  // Apple's player scrubs by fetching far-away HLS segments mid-drag: it must never open by itself.
  assert.doesNotMatch(player, /removeAttribute\("playsinline"\)/);
  assert.doesNotMatch(player, /wantNativeFullscreen|native-launch/);
  assert.doesNotMatch(read("web-share/assets/player.css"), /native-launch/);
  assert.match(read("web-share/player.html"), /<video id="videoEl" class="player-video" playsinline /);
  assert.doesNotMatch(player, /video\.webkitEnterFullscreen\(\)/, "Apple's fullscreen player is not offered");
  const iosControls = player.slice(player.indexOf("function setupIosPresentationControls"), player.indexOf("function updateFullscreenButton"));
  assert.doesNotMatch(iosControls, /nativePlayerBtn/);
  // Done in Apple's player returns to our HUD instead of ending playback.
  const endHandler = player.slice(player.indexOf('"webkitendfullscreen"'), player.indexOf("setupIosPresentationControls();"));
  assert.doesNotMatch(endHandler, /stopPlayback/);
  assert.match(player, /window\.lumexStartFromHost = \(movieId, startSec\) => \{\s*window\.lumexStartFromHost = null;\s*unlockInlinePlayback\(\);/);
});

test("iPhone fullscreen fills the screen in our HUD; element fullscreen is unchanged elsewhere", () => {
  const player = read("web-share/assets/player.js");
  const enter = player.slice(player.indexOf("async function enterFullscreen"), player.indexOf("async function exitFullscreen"));
  // Desktop, iPad and Android: element fullscreen first, exactly as before.
  assert.ok(enter.indexOf("fullscreenTarget.requestFullscreen") < enter.indexOf("fullscreenTarget.webkitRequestFullscreen"));
  assert.ok(enter.indexOf("fullscreenTarget.webkitRequestFullscreen") < enter.indexOf("nativeFullscreenOnly"));
  assert.match(enter, /if \(nativeFullscreenOnly\) \{\s*setPseudoFullscreen\(true\);/);
  assert.doesNotMatch(enter, /webkitEnterFullscreen/);
  assert.match(player, /async function exitFullscreen\(\) \{\s*setPseudoFullscreen\(false\);/);
  assert.match(player, /function isFullscreenActive\(\) \{\s*return Boolean\(\s*state\.pseudoFullscreen \|\|/);
  assert.match(player, /if \(hostFrame\) notifyHost\("lumex-player-fullscreen", \{ active: on \}\)/);
  // The iPhone-only buttons never show on other devices.
  const iosControls = player.slice(player.indexOf("function setupIosPresentationControls"), player.indexOf("function updateFullscreenButton"));
  assert.match(iosControls, /^function setupIosPresentationControls\(\) \{\s*if \(!nativeFullscreenOnly\) return;/);
  assert.match(iosControls, /webkitplaybacktargetavailabilitychanged[\s\S]*event\.availability !== "available"/);
  assert.match(iosControls, /webkitShowPlaybackTargetPicker\(\)/);
  assert.doesNotMatch(iosControls, /requestPictureInPicture\(\)/);
  assert.doesNotMatch(iosControls, /webkitSetPresentationMode\(/);
  const html = read("web-share/player.html");
  for (const id of ["airplayBtn", "rotateBtn"]) {
    assert.match(html, new RegExp(`<button class="hud-btn" id="${id}" type="button" aria-label="[^"]+"[^>]* hidden>`), id);
  }
  assert.doesNotMatch(html, /nativePlayerBtn/);
  // Pseudo-fullscreen fills the dynamic viewport; the HUD pads by the host page's safe areas in a frame.
  const css = read("web-share/assets/player.css");
  assert.match(css, /\.player-stage\.video-fill \.player-video \{[^}]*object-fit: cover;/);
  assert.match(css, /\.player-stage\.pseudo-fullscreen \{[^}]*height: 100dvh;/);
  assert.match(css, /--safe-top: max\(env\(safe-area-inset-top\), var\(--host-safe-top, 0px\)\)/);
  assert.match(player, /function syncHostSafeArea\(\) \{\s*if \(!hostFrame \|\| !nativeFullscreenOnly\) return;/, "iPad/Android/desktop frames keep their insets");
  assert.match(player, /if \(hostFrame && nativeFullscreenOnly\) \{\s*syncHostSafeArea\(\);\s*window\.addEventListener\("resize", syncHostSafeArea\);/);
  assert.match(player, /probe\.style\.setProperty\(`padding-\$\{side\}`, `env\(safe-area-inset-\$\{side\}\)`\)/);
  // The home page sizes the player frame to the screen when asked.
  const glue = read("web-share/app-ui/app.js");
  assert.match(glue, /type === "lumex-player-fullscreen" && fromPlayer\) \{\s*setPlayerFramePseudoFullscreen\(e\.data\?\.active === true\);/);
  assert.match(STYLES, /\.player-frame\.is-pseudo-fullscreen \{[^}]*height: 100dvh;/);
  // Phone HUD ergonomics: scrim never swallows center taps, no top-right pill, no touch mute button,
  // no dead fullscreen button on iPhone, and vertical drag is blocked on the stage.
  assert.match(css, /\.player-stage\.hud-visible \.player-hud-bottom \{[^}]*pointer-events: none;/);
  assert.match(css, /\.player-stage\.hud-visible \.player-hud-bottom \.hud-bar \{[^}]*pointer-events: auto;/);
  assert.doesNotMatch(html, /hudConnPill/);
  assert.match(css, /@media \(hover: none\) and \(pointer: coarse\) \{[\s\S]*?\.hud-volume \{[^}]*display: none;/);
  assert.match(iosControls, /\$\("fullscreenBtn"\)\.hidden = true;/);
  assert.match(player, /if \(nativeFullscreenOnly\) setPseudoFullscreen\(true\);/);
  assert.match(css, /\.player-stage \{[^}]*touch-action: none;/);
  assert.match(player, /stage\.addEventListener\("touchmove",[\s\S]*?event\.preventDefault\(\);[\s\S]*?\{ passive: false \}/);
  // iPhone forced-landscape toggle: 90deg rotated stage with swapped safe areas and Y-axis range scrubbing.
  assert.match(iosControls, /\$\("rotateBtn"\)[\s\S]*?setForceLandscape\(!state\.forceLandscape\)/);
  assert.match(css, /\.player-stage\.force-landscape \{[^}]*transform: translate\(-50%, -50%\) rotate\(90deg\);/);
  assert.match(css, /\.player-stage\.force-landscape \{[^}]*--safe-left: max\(env\(safe-area-inset-top\), var\(--host-safe-top, 0px\)\);/);
  assert.match(player, /function bindRotatedRangeTouch\(/);
});

test("native HLS is preferred in iOS Safari and in the Home Screen app (no Safari token)", async () => {
  const { isNativeHlsPreferred } = await load("web-share/assets/hls-loader.js");
  const video = { canPlayType: (type) => (type === "application/vnd.apple.mpegurl" ? "maybe" : "") };
  const desc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const hadWindow = "window" in globalThis;
  const withNavigator = (nav, fn) => {
    Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
    if (!hadWindow) globalThis.window = { parent: null };
    try { return fn(); } finally {
      if (desc) Object.defineProperty(globalThis, "navigator", desc); else delete globalThis.navigator;
      if (!hadWindow) delete globalThis.window;
    }
  };
  const iosSafari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
  const iosHomeScreen = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const iosChrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1";
  assert.equal(withNavigator({ userAgent: iosSafari }, () => isNativeHlsPreferred(video)), true);
  assert.equal(withNavigator({ userAgent: iosHomeScreen, standalone: true }, () => isNativeHlsPreferred(video)), true);
  assert.equal(withNavigator({ userAgent: chrome }, () => isNativeHlsPreferred(video)), false);
  assert.equal(withNavigator({ userAgent: iosChrome }, () => isNativeHlsPreferred(video)), false);
});

test("player.js picks inline pseudo-fullscreen only on iPhone-like feature sets", () => {
  // The same detection player.js and app.js use, evaluated against device feature sets.
  const detect = ({ requestFullscreen, webkitRequestFullscreen, webkitEnterFullscreen }) =>
    !requestFullscreen && !webkitRequestFullscreen && Boolean(webkitEnterFullscreen);
  assert.equal(detect({ webkitEnterFullscreen: true }), true, "iPhone Safari");
  assert.equal(detect({ webkitRequestFullscreen: true, webkitEnterFullscreen: true }), false, "iPad Safari");
  assert.equal(detect({ requestFullscreen: true, webkitEnterFullscreen: true }), false, "macOS Safari");
  assert.equal(detect({ requestFullscreen: true }), false, "Chrome, Firefox, Android");
  const player = read("web-share/assets/player.js");
  assert.match(player, /const nativeFullscreenOnly = typeof fullscreenTarget\.requestFullscreen !== "function" &&\s*typeof fullscreenTarget\.webkitRequestFullscreen !== "function" &&\s*typeof video\.webkitEnterFullscreen === "function";/);
});

// ---------- prefetch.js (warm playback before Play) ----------

/** Fake timers plus a recorder for the POST /api/prefetch bodies. */
async function prefetchHarness({ role = "player", fail = null, hlsParams = null } = {}) {
  const { createPrefetcher, DETAIL_PREFETCH_DWELL_MS, HLS_PREWARM_KEEPALIVE_MS } = await load("web-share/app-ui/prefetch.js");
  const timers = new Map();
  let nextId = 1;
  let now = 0;
  const sent = [];
  const h = {
    role,
    hidden: false,
    sent,
    DETAIL_PREFETCH_DWELL_MS,
    HLS_PREWARM_KEEPALIVE_MS,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.every;
        else timers.delete(id);
        t.fn();
      }
      now = end;
    },
    pendingTimers: () => timers.size,
  };
  h.prefetcher = createPrefetcher({
    post: (body) => {
      sent.push(body);
      return fail ? Promise.reject(Object.assign(new Error(fail.code), { status: fail.status })) : Promise.resolve({ ok: true });
    },
    role: () => h.role,
    hidden: () => h.hidden,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    setRepeat: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms, every: ms });
      return id;
    },
    clearRepeat: (id) => timers.delete(id),
    ...(hlsParams ? { hlsParams } : {}),
  });
  return h;
}

/** Let the async hlsParams() promise chain settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const movie = (id, playable = true) => ({ id, playable });

test("prefetch: the TV's movie-page dwell", async () => {
  const h = await prefetchHarness();
  assert.equal(h.DETAIL_PREFETCH_DWELL_MS, 350);
  const tv = fs.readFileSync(path.join(__dirname, "..", "..", "tv", "tizen", "js", "app.js"), "utf8");
  assert.match(tv, /DETAIL_PREFETCH_DWELL_MS = 350;/);
});

test("prefetch: a Player device warms the movie after the detail dwell", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS - 1);
  assert.deepEqual(h.sent, [], "nothing before the dwell");
  h.advance(1);
  assert.deepEqual(h.sent, [{ movieId: "m1", reason: "page" }]);
  assert.equal(h.prefetcher.activeId, "m1");
});

test("prefetch: remotes, unplayable movies and a hidden page never ask", async () => {
  const remote = await prefetchHarness({ role: "remote" });
  remote.prefetcher.detailOpened(movie("m1"), () => true);
  assert.equal(remote.pendingTimers(), 0, "a remote never arms the timer");
  remote.advance(5000);
  remote.prefetcher.detailClosed();
  assert.deepEqual(remote.sent, []);

  const unplayable = await prefetchHarness();
  unplayable.prefetcher.detailOpened(movie("m1", false), () => true);
  unplayable.advance(5000);
  unplayable.prefetcher.detailOpened({ id: "../etc", playable: true }, () => true);
  unplayable.advance(5000);
  assert.deepEqual(unplayable.sent, []);

  const hidden = await prefetchHarness();
  hidden.hidden = true;
  hidden.prefetcher.detailOpened(movie("m1"), () => true);
  hidden.advance(5000);
  assert.deepEqual(hidden.sent, []);
});

test("prefetch: closing the sheet cancels; closing inside the dwell sends nothing", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(100);
  h.prefetcher.detailClosed();
  h.advance(5000);
  assert.deepEqual(h.sent, [], "left before the dwell: no prefetch and nothing to cancel");

  h.prefetcher.detailOpened(movie("m2"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  h.prefetcher.detailClosed();
  assert.deepEqual(h.sent, [{ movieId: "m2", reason: "page" }, { movieId: "m2", cancel: true }]);
  assert.equal(h.prefetcher.activeId, "");
  h.prefetcher.detailClosed();
  assert.equal(h.sent.length, 2, "cancels once");
});

test("prefetch: opening another movie cancels the previous one", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  h.prefetcher.detailOpened(movie("m2"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  assert.deepEqual(h.sent, [
    { movieId: "m1", reason: "page" },
    { movieId: "m1", cancel: true },
    { movieId: "m2", reason: "page" },
  ]);
});

test("prefetch: a dwell for a sheet that is no longer showing is dropped", async () => {
  const h = await prefetchHarness();
  let open = true;
  h.prefetcher.detailOpened(movie("m1"), () => open);
  open = false;
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  assert.deepEqual(h.sent, []);
});

test("prefetch: Play keeps the host warming that movie", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  h.prefetcher.playing(movie("m1"));
  h.prefetcher.detailClosed();
  assert.deepEqual(h.sent, [{ movieId: "m1", reason: "page" }], "never cancelled after Play");
});

test("prefetch: reopening the same movie does not ask twice", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(5000);
  assert.deepEqual(h.sent, [{ movieId: "m1", reason: "page" }]);
});

test("prefetch: Play on another movie cancels the one being warmed", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  h.prefetcher.playing(movie("m2"));
  assert.deepEqual(h.sent, [{ movieId: "m1", reason: "page" }, { movieId: "m1", cancel: true }]);
});

test("prefetch: going to the background drops a pending dwell", async () => {
  const h = await prefetchHarness();
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.prefetcher.paused();
  h.advance(5000);
  assert.deepEqual(h.sent, []);
});

test("prefetch: stops asking once the host refuses", async () => {
  const h = await prefetchHarness({ fail: { status: 403, code: "forbidden" } });
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  await new Promise((resolve) => setImmediate(resolve));
  h.prefetcher.detailOpened(movie("m2"), () => true);
  h.advance(5000);
  assert.equal(h.sent.filter((b) => b.reason).length, 1);
});

test("app glue warms on the detail sheet, cancels on close, keeps it on Play", () => {
  const glue = read("web-share/app-ui/app.js");
  const open = glue.slice(glue.indexOf("function openDetail"), glue.indexOf("function closeDetail"));
  assert.match(open, /prefetcher\.detailOpened\(item, /);
  const close = glue.slice(glue.indexOf("function closeDetail"), glue.indexOf("function navigateBack"));
  assert.match(close, /prefetcher\.detailClosed\(\)/);
  const play = glue.slice(glue.indexOf("async function play("), glue.indexOf("// ---------- Screens"));
  assert.match(play, /prefetcher\.playing\(item\)/);
  assert.match(glue, /role: \(\) => state\.session\?\.role/);
  assert.match(glue, /apiFetch\("\/api\/prefetch", \{ method: "POST"/);
  assert.match(glue, /visibilityState === "hidden"\) return prefetcher\.paused\(\)/);
  const player = read("web-share/assets/player.js");
  // The player asks for info and its first token alongside the library, and uses that token once.
  const begin = player.slice(player.indexOf("async function beginPlayback"));
  assert.ok(begin.indexOf("primeStart(initialMovieId)") < begin.indexOf("await getLibrary()"));
  assert.match(player, /await \(takePrimedToken\(movieId\) \|\| getStreamToken\(movieId\)\)/);
});

// ---------- web-share-tmdb.ts (compiled; skipped without a build) ----------

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const tmdbPath = path.join(distMain, "web-share-tmdb.js");
const hasTmdb = fs.existsSync(tmdbPath);

test("web-share-tmdb serves only contained, magic-checked JPEG/PNG/WebP art", { skip: !hasTmdb && "no compiled web-share-tmdb.js" }, async () => {
  const Module = require("node:module");
  process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  Module._initPaths();
  const tmdb = require(tmdbPath);
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-art-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-art-out-"));
  try {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    assert.equal(tmdb.sniffArtImageType(jpeg).contentType, "image/jpeg");
    assert.equal(tmdb.sniffArtImageType(svg), null, "SVG is never art");

    const url = "https://image.tmdb.org/t/p/w1280/abc.jpg";
    const stem = tmdb.artFileStem(url);
    fs.writeFileSync(path.join(dir, `${stem}.jpg`), jpeg);
    assert.equal(tmdb.findCachedArtFile(dir, url), `${stem}.jpg`);
    assert.equal((await tmdb.readCachedArtFile(dir, `${stem}.jpg`)).contentType, "image/jpeg");
    assert.equal(await tmdb.readCachedArtFile(dir, `${stem}.jpg`, 8), null, "size cap");
    assert.equal(await tmdb.readCachedArtFile(dir, "../x.jpg"), null);
    assert.equal(await tmdb.readCachedArtFile(dir, `${stem}.svg`), null);

    const fake = "b".repeat(64);
    fs.writeFileSync(path.join(dir, `${fake}.png`), svg);
    assert.equal(await tmdb.readCachedArtFile(dir, `${fake}.png`), null, "magic bytes, not extension");

    const escaped = "c".repeat(64);
    fs.writeFileSync(path.join(outside, "secret.jpg"), jpeg);
    try {
      fs.symlinkSync(path.join(outside, "secret.jpg"), path.join(dir, `${escaped}.jpg`));
      assert.equal(await tmdb.readCachedArtFile(dir, `${escaped}.jpg`), null, "symlink escape");
    } catch (err) {
      if (err.code !== "EPERM") throw err; // Windows without symlink rights
    }

    assert.equal(await tmdb.openCachedArt("r1", "poster", { relPath: "a.mp4", title: "a" }, dir), null);
    assert.equal(await tmdb.openCachedArt("../x", "logo", { relPath: "a.mp4", title: "a" }, dir), null);
    assert.equal(await tmdb.openCachedArt("r1", "logo", null, dir), null);
    assert.deepEqual([...tmdb.WEB_SHARE_ART_KINDS], ["backdrop", "card-backdrop", "logo"]);
    let fetched = 0;
    await tmdb.warmArtDiskCache([], dir, () => true, async () => { fetched++; return { ok: true, data: jpeg }; });
    assert.equal(fetched, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});


test("cast photos: billed order maps to cast-N, warmed into and served from the art cache only", async () => {
  const distMain = path.join(__dirname, "..", "dist", "main");
  const descriptions = require(path.join(distMain, "description-cache.js"));
  const tmdb = require(path.join(distMain, "web-share-tmdb.js"));
  const { sanitizeLibrary } = require(path.join(distMain, "web-share-sanitize.js"));
  const original = descriptions.readCachedDescription;
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lumex-cast-"));
  const photo = (name) => `https://image.tmdb.org/t/p/w185/${name}.jpg`;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
  const entry = { relPath: "Heat (1995).mkv", title: "Heat (1995).mkv" };
  descriptions.readCachedDescription = () => ({
    genres: [], cast: [], details: { roles: [
      { name: "Al Pacino", character: "Vincent Hanna", photoUrl: photo("pacino") },
      { name: "Al Pacino", character: "Duplicate", photoUrl: photo("dupe") },
      { name: "Robert De Niro", character: "", photoUrl: "https://evil.example/t/p/w185/x.jpg" },
      { name: "Val Kilmer", character: "Chris", photoUrl: photo("kilmer") },
    ] },
  });
  try {
    const { roles } = tmdb.resolveRichMovieMeta(entry, "m1", dir);
    assert.deepEqual(roles, [
      { name: "Al Pacino", character: "Vincent Hanna", photoUrl: "/api/art/m1/cast-0" },
      { name: "Robert De Niro" },
      { name: "Val Kilmer", character: "Chris", photoUrl: "/api/art/m1/cast-2" },
    ]);
    assert.equal(await tmdb.openCachedArt("m1", "cast-0", entry, dir), null, "a missing photo is never fetched on request");

    const fetched = [];
    tmdb.resetArtWarmAttempts();
    await tmdb.warmArtDiskCache([entry], dir, () => true, async (url) => { fetched.push(url); return { ok: true, data: jpeg }; });
    assert.deepEqual(fetched.sort(), [photo("kilmer"), photo("pacino")]);
    assert.equal((await tmdb.openCachedArt("m1", "cast-2", entry, dir)).contentType, "image/jpeg");
    assert.equal(await tmdb.openCachedArt("m1", "cast-1", entry, dir), null);
    assert.equal(tmdb.isWebShareArtKind("cast-11"), true);
    assert.equal(tmdb.isWebShareArtKind("cast-12"), false);

    const clean = sanitizeLibrary({ continueWatching: [], movies: [{ id: "m1", title: "Heat", playable: true, roles: [
      ...roles, { name: "Remote", photoUrl: photo("remote") },
    ] }] });
    assert.deepEqual(clean.movies[0].roles, [...roles, { name: "Remote" }], "TMDB URLs never reach a browser");
  } finally {
    descriptions.readCachedDescription = original;
    tmdb.resetArtWarmAttempts();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the pane card scrolls on its own, except on phones", () => {
  const css = read("web-share/app-ui/app.css").replace(/\r\n/g, "\n");
  const glue = read("web-share/app-ui/app.js");
  const query = glue.match(/const paneLayout = window\.matchMedia\?\.\("([^"]+)"\)/)[1];
  const block = css.split(`@media ${query} {\n`)[1]?.split("\n}\n")[0];
  assert.ok(block, "app.css and app.js switch on the same query");
  assert.match(block, /\.main-pane \{\s*height: var\(--pane-height\);[^}]*overflow-y: auto;/);
  // Only the helper and iPhone pseudo-fullscreen may touch the window's scroll.
  assert.equal(glue.match(/window\.scrollTo\(/g).length, 2);
  assert.equal(glue.match(/window\.scrollY/g).length, 1);
});

test("the base layer's glow is visible and matches the desktop's tones", async () => {
  const tokens = read("web-share/assets/tokens.css");
  const appCss = read("web-share/app-ui/app.css");
  const desktop = read("renderer/styles.css");
  const rule = (css, selector) => css.replace(/\r\n/g, "\n").split(`\n${selector} {\n`)[1].split("\n}")[0];
  // A body background would paint over the z-index -1 glow, because html has a background of its own.
  assert.match(rule(tokens, "html"), /background: var\(--base\)/);
  assert.doesNotMatch(rule(tokens, "body"), /background/);
  assert.doesNotMatch(rule(appCss, "body"), /background/);
  assert.match(rule(read("web-share/assets/player.css"), ".player-body"), /background: #000000/);
  const value = (css, name) => rule(css, ".ambient-glow").match(new RegExp(`${name}: ([^;]+);`))[1];
  for (const name of ["--ambient-1", "--ambient-2", "--ambient-3", "opacity"]) {
    assert.equal(value(tokens, name), value(desktop, name), name);
  }

  const { ambientTone, ambientTones } = await load("web-share/app-ui/ambient.js");
  assert.equal(ambientTone([200, 40, 40]), "hsl(0 90% 47%)");
  assert.equal(ambientTone([10, 10, 10]), "hsl(0 0% 46%)");
  const pixels = new Uint8ClampedArray(4 * 4 * 4).fill(20);
  pixels.set([20, 60, 220, 255], 4 * 5);
  assert.match(ambientTones(pixels, 4, 4)[1], /^hsl\(228 /, "the vivid pixel tints the middle blob");
});

test("subtitle appearance round-trips and applies the same styles to preview and player", async () => {
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: {
      getItem: (key) => values.get(key),
      setItem: (key, value) => values.set(key, value),
    },
  });
  try {
    const { readSubtitleAppearance, renderSubtitleAppearance, saveSubtitleAppearance } =
      await load("web-share/assets/subtitle-appearance.js");
    assert.equal(readSubtitleAppearance(), null);
    const appearance = { color: "yellow", background: true };
    saveSubtitleAppearance(appearance);
    assert.deepEqual(readSubtitleAppearance(), appearance);
    const properties = new Map();
    const classes = new Set();
    const target = {
      style: { setProperty: (key, value) => properties.set(key, value) },
      classList: { toggle: (key, active) => active ? classes.add(key) : classes.delete(key) },
    };
    renderSubtitleAppearance(target, { ...readSubtitleAppearance(), size: 1.5 });
    assert.equal(properties.get("--sub-scale"), "1.5");
    assert.deepEqual([...classes], ["sub-yellow", "sub-background"]);
    saveSubtitleAppearance({ color: "white", background: false });
    renderSubtitleAppearance(target, readSubtitleAppearance());
    assert.deepEqual([...classes], []);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});

// ---------- HLS prewarm (exact pipeline before Play) ----------

const HLS = { start: 754, audio: "a0", quality: "auto", video: "auto", sound: "auto" };

test("prefetch: after the Drive warm-up it asks for the exact HLS pipeline and keeps it alive", async () => {
  const asked = [];
  const h = await prefetchHarness({ hlsParams: async (item) => { asked.push(item.id); return HLS; } });
  h.prefetcher.detailOpened(movie("m1"), () => true);
  h.advance(h.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  assert.deepEqual(asked, ["m1"]);
  assert.deepEqual(h.sent, [{ movieId: "m1", reason: "page" }, { movieId: "m1", reason: "page", hls: HLS }]);
  // Re-sent before the host's 25 s prewarm TTL runs out.
  assert.ok(h.HLS_PREWARM_KEEPALIVE_MS < 25_000);
  h.advance(h.HLS_PREWARM_KEEPALIVE_MS * 2);
  assert.equal(h.sent.filter((b) => b.hls).length, 3);
  assert.deepEqual(h.sent.at(-1), { movieId: "m1", reason: "page", hls: HLS });
});

test("prefetch: the HLS keepalive stops on Play, close, another movie and a hidden page", async () => {
  const params = async () => HLS;
  const keepalives = (h) => h.sent.filter((b) => b.hls).length;

  const play = await prefetchHarness({ hlsParams: params });
  play.prefetcher.detailOpened(movie("m1"), () => true);
  play.advance(play.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  play.prefetcher.playing(movie("m1"));
  play.advance(play.HLS_PREWARM_KEEPALIVE_MS * 3);
  assert.equal(keepalives(play), 1, "the player claims the prewarm; no more keepalives");
  assert.ok(!play.sent.some((b) => b.cancel), "Play never cancels the warm movie");

  const close = await prefetchHarness({ hlsParams: params });
  close.prefetcher.detailOpened(movie("m1"), () => true);
  close.advance(close.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  close.prefetcher.detailClosed();
  close.advance(close.HLS_PREWARM_KEEPALIVE_MS * 3);
  assert.equal(keepalives(close), 1);
  assert.deepEqual(close.sent.at(-1), { movieId: "m1", cancel: true });

  const other = await prefetchHarness({ hlsParams: params });
  other.prefetcher.detailOpened(movie("m1"), () => true);
  other.advance(other.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  other.prefetcher.detailOpened(movie("m2"), () => true);
  other.advance(other.HLS_PREWARM_KEEPALIVE_MS);
  await settle();
  assert.ok(!other.sent.some((b) => b.hls && b.movieId === "m1" && other.sent.indexOf(b) > 2), "no m1 keepalive after switching");

  const hidden = await prefetchHarness({ hlsParams: params });
  hidden.prefetcher.detailOpened(movie("m1"), () => true);
  hidden.advance(hidden.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  hidden.prefetcher.paused();
  hidden.advance(hidden.HLS_PREWARM_KEEPALIVE_MS * 3);
  assert.equal(keepalives(hidden), 1);
  // Back in the foreground with the sheet still open: the keepalive resumes.
  hidden.prefetcher.detailOpened(movie("m1"), () => true);
  await settle();
  assert.equal(keepalives(hidden), 2);
});

test("prefetch: no HLS body for non-HLS movies or when the info request fails", async () => {
  const none = await prefetchHarness({ hlsParams: async () => null });
  none.prefetcher.detailOpened(movie("m1"), () => true);
  none.advance(none.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  none.advance(none.HLS_PREWARM_KEEPALIVE_MS * 2);
  assert.deepEqual(none.sent, [{ movieId: "m1", reason: "page" }]);

  const failing = await prefetchHarness({ hlsParams: async () => { throw new Error("offline"); } });
  failing.prefetcher.detailOpened(movie("m1"), () => true);
  failing.advance(failing.DETAIL_PREFETCH_DWELL_MS);
  await settle();
  assert.deepEqual(failing.sent, [{ movieId: "m1", reason: "page" }]);
});

test("home page and player choose the HLS stream with the same shared helpers", () => {
  const player = read("web-share/assets/player.js");
  const app = read("web-share/app-ui/app.js");
  const choice = read("web-share/assets/hls-choice.js");
  assert.match(player, /import \{[^}]*\bloadQuality\b[^}]*\bpickDefaultAudio\b[^}]*\} from "\/assets\/hls-choice\.js"/);
  assert.doesNotMatch(player, /^function (loadQuality|pickDefaultAudio)\b/m, "no private copies in the player");
  assert.match(player, /function videoFormatEnv\(\) \{\s*return mediaEnv\(video, window\);/);
  assert.match(app, /hlsPrewarmParams\(info, startSec, loadQuality\(\), mediaEnv\(/);
  // The prewarm start is the start Play uses.
  assert.match(app, /const startSec = Math\.floor\(view\.resumePosition\(item\.progress\)\);\s*return hlsPrewarmParams/);
  assert.match(app, /const startSec = fromStart \? 0 : Math\.floor\(view\.resumePosition\(item\.progress\)\);/);
  // Body shape the host validates (web-share.ts handlePrefetch `hls`).
  assert.match(choice, /!env.nativeHls .*aacOnly: true/);
  assert.match(choice, /\} else if \(!nativeHls\) params\.push\("aacOnly=1"\);/);
  assert.match(player, /hlsMasterQuery\(\{[\s\S]*?nativeHls: isNativeHlsPreferred\(video\),/);
  assert.match(player, /hlsUrl\(movieId, state.audioTrackId, state.quality, state.videoFormat, state.audioFormat, startSec\)/);
  assert.match(player, /startPosition: startSec > 0 \? startSec : -1/);
  assert.match(choice, /QUALITY_VALUES = Object\.freeze\(\["auto", "original", "1080p", "720p"\]\)/);
});

test("Browser access preloads request the exact master query the player will (hls.js and Safari)", async () => {
  const { hlsMasterQuery, planHlsPreload } = await load("web-share/assets/hls-choice.js");
  const info = {
    delivery: "hls",
    playback: { mode: "compatible" },
    audioTracks: [{ id: "a1", codec: "AAC", default: true }, { id: "a2", codec: "AAC" }],
  };
  const MediaSource = { isTypeSupported: () => false };
  const hlsJs = { nativeHls: false, MediaSource, canPlayType: () => "" };
  const safari = { nativeHls: true, iphoneHls: true, canPlayType: () => "" };
  const playerQuery = (env) => hlsMasterQuery({
    startSec: 754, isBrowser: true, copyDolby: false, nativeHls: env.nativeHls, audioTrackId: "a1",
    quality: "auto", info, videoFormat: "auto", audioFormat: "auto",
  });

  const js = await planHlsPreload(info, { startSec: 754, isBrowser: true, env: hlsJs, movieId: "m1" });
  assert.equal(js.warmOnly, false);
  assert.equal(js.query, playerQuery(hlsJs));
  assert.equal(js.query, "start=754.000&aacOnly=1&audio=a1");

  // Safari plays HLS itself: the preload only warms the host, with the player's ?quality=original.
  const native = await planHlsPreload(info, { startSec: 754, isBrowser: true, env: safari, movieId: "m1" });
  assert.equal(native.warmOnly, true);
  assert.equal(native.query, playerQuery(safari));
  assert.equal(native.query, "start=754.000&aacOnly=1&audio=a1&quality=original");

  assert.equal(await planHlsPreload({ ...info, delivery: "original" }, { env: hlsJs }), null);
  assert.equal(await planHlsPreload(info, { env: { nativeHls: false, canPlayType: () => "" } }), null, "no MSE and no native HLS");
});

test("Continue Watching warms its first movie on Home, behind the ?preload= switch", () => {
  const app = read("web-share/app-ui/app.js");
  assert.match(app, /function renderHome\(\) \{[\s\S]*?warmContinueWatching\(\);\r?\n\}/);
  assert.match(app, /const item = continueItems\(\)\[0\];/);
  // The switch rides in the fragment: Browser access rejects unknown query keys on "/".
  assert.match(app, /window\.location\.hash/);
  assert.doesNotMatch(app, /searchParams?\)?\.get\("preload"\)|location\.search\)\.get\("preload"\)/);
  assert.match(app, /localStorage\.getItem\(PRELOAD_EXPERIMENT_KEY\) !== "off"/);
  // Closing the Continue Watching movie's own page keeps its warm-up for the card.
  assert.match(app, /if \(continueWarmTarget\(\)\?\.id !== closedId\) detailPreloader\.detailClosed\(\);/);
  // The card's tap claims it like the movie page's Play does.
  assert.match(app, /const preload = detailPreloader\.claimForPlay\(movie\.id, startSec\);/);
});

test("the player shows a spinner from first paint and times start-up from the tap", () => {
  const html = read("web-share/player.html");
  const player = read("web-share/assets/player.js");
  const stats = read("web-share/assets/stream-stats.js");
  assert.match(html, /<div class="stage-center-status" id="bootSpinner" role="status" aria-label="Loading">/);
  assert.doesNotMatch(html, /id="bootSpinner"[^>]*hidden/);
  assert.match(player, /if \(hasMovie\) hideBootSpinner\(\);/);
  assert.equal((player.match(/hideBootSpinner\(\);\s*\$\("roleMismatchView"\)\.hidden = false;/g) || []).length, 2);
  assert.match(player, /takeHostTap\(movieId\);/);
  assert.match(stats, /sinceTapMs: Math\.max\(0, Date\.now\(\) - meta\.tapAt\)/);
});

test("native HLS on Auto requests original quality when uncapped so iPhone opens in 4K", async () => {
  const { effectiveHlsQuality } = await load("web-share/assets/hls-choice.js");
  const uncapped = { delivery: "hls", playback: { mode: "compatible" } };
  const capped = { delivery: "hls", playback: { mode: "transcoded" } };
  assert.equal(effectiveHlsQuality("auto", uncapped, "auto", true), "original");
  assert.equal(effectiveHlsQuality("auto", capped, "auto", true), "auto", "host caps stay respected");
  assert.equal(effectiveHlsQuality("auto", uncapped, "h264", true), "auto", "SDR tone-mapping fallback stays intact");
  assert.equal(effectiveHlsQuality("1080p", uncapped, "auto", true), "1080p", "explicit 1080p choice is honored");
  assert.equal(effectiveHlsQuality("auto", uncapped, "auto", false), "auto", "hls.js keeps its stall-fallback Auto rung");
});
