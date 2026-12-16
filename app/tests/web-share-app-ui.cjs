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
const EXPECTED_METHODS = ["getLibrary", "getMovieInfo", "setFavorite", "setWatchlist"];

/** Published path (under /assets/) -> source file, as the copy step must lay them out. */
const SERVED = {
  "/assets/tokens.css": "web-share/assets/tokens.css",
  "/assets/app-ui/app.css": "web-share/app-ui/app.css",
  "/assets/app-ui/app.js": "web-share/app-ui/app.js",
  "/assets/app-ui/bridge.js": "web-share/app-ui/bridge.js",
  "/assets/app-ui/view.js": "web-share/app-ui/view.js",
  "/assets/api.js": "web-share/assets/api.js",
  "/assets/subtitle-appearance.js": "web-share/assets/subtitle-appearance.js",
  "/assets/subtitle-appearance.css": "web-share/assets/subtitle-appearance.css",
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

test("home page uses a top bar, not the desktop sidebar", () => {
  assert.match(APP_HTML, /<header class="topbar"/);
  assert.doesNotMatch(APP_HTML, /class="sidebar/);
  for (const id of ["searchInput", "screenChip", "menuBtn", "modeLink", "disconnectBtn", "home", "detailSheet", "screenDialog", "toast"]) {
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

test("poster and wide cards render text-only titles and progress", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { alien, xss, heat } = await items();

  const poster = view.buildPosterCard(doc, alien, 3);
  assert.equal(poster.tagName, "BUTTON");
  assert.equal(poster.dataset.idx, "3");
  assert.equal(poster.attributes["aria-label"], "Alien (1979)");
  assert.equal(poster.find("poster-img")[0].src, "/api/poster/a1");
  assert.equal(poster.find("progress").length, 1);

  const fallback = view.buildPosterCard(doc, xss, 0);
  assert.equal(fallback.find("poster-img").length, 0);
  assert.equal(fallback.find("art-fallback-title")[0].textContent, "<img src=x onerror=alert(1)>");

  const wide = view.buildWideCard(doc, heat, 1);
  assert.equal(wide.dataset.resume, "true");
  assert.equal(wide.find("wide-img")[0].src, "/api/art/r1/card-backdrop");
  assert.equal(wide.find("wide-logo")[0].alt, "Heat");
  assert.match(wide.find("wide-caption-meta")[0].textContent, /left$/);
});

test("rows keep data-idx in render order", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { alien, heat } = await items();
  const rendered = [];
  const row = view.buildRow(doc, "watchlist", "My Watchlist", [alien, heat], rendered);
  const grid = view.buildGrid(doc, "all", "All Movies", [heat], rendered, "1 movie");
  assert.deepEqual(rendered.map((i) => i.id), ["a1", "r1", "r1"]);
  assert.deepEqual(row.find("poster-card").map((c) => c.dataset.idx), ["0", "1"]);
  assert.deepEqual(grid.find("poster-card").map((c) => c.dataset.idx), ["2"]);
  assert.equal(row.find("row-title")[0].textContent, "My Watchlist");
});

test("hero shows art, logo, facts and resume", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { heat } = await items();
  const hero = view.buildHero(doc, heat, 0);
  assert.equal(hero.find("hero-img")[0].src, "/api/art/r1/backdrop");
  assert.equal(hero.find("hero-title-logo")[0].alt, "Heat");
  assert.match(hero.textContent, /1995/);
  assert.match(hero.textContent, /2h 50m/);
  assert.match(hero.textContent, /4K/);
  assert.match(hero.textContent, /Dolby Vision/);
  assert.match(hero.action("play").textContent, /Resume/);
  assert.equal(hero.find("hero-overview")[0].textContent, "<b>bold</b>", "overview stays text");
});

test("detail sheet shows list toggles only when the device may edit", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { heat, xss } = await items();
  const owner = view.buildDetail(doc, heat, { role: "player", canEdit: true });
  assert.equal(owner.action("favorite").attributes["aria-pressed"], "true");
  assert.equal(owner.action("favorite").attributes["aria-label"], "Remove from Favorites");
  assert.equal(owner.action("watchlist").attributes["aria-pressed"], "false");
  assert.ok(owner.action("play-start"), "resume offers start over");
  assert.equal(owner.action("choose-screen"), null, "players don't pick screens");
  assert.doesNotMatch(owner.textContent, /Michael Mann|Al Pacino/, "no credits");

  const guest = view.buildDetail(doc, heat, { role: "remote", canEdit: false, screen: { name: "TV", online: true } });
  assert.equal(guest.action("favorite"), null);
  assert.equal(guest.action("watchlist"), null);
  assert.match(guest.action("choose-screen").textContent, /TV/);

  const unplayable = view.buildDetail(doc, xss, { canEdit: true });
  assert.equal(unplayable.action("play").disabled, true);
  assert.equal(unplayable.find("detail-notice").length, 1);
});

test("pure helpers: resume rules, hero pick, recently added, search", async () => {
  const view = await load("web-share/app-ui/view.js");
  assert.equal(view.resumePosition({ positionSec: 3, durationSec: 100 }), 0);
  assert.equal(view.resumePosition({ positionSec: 6990, durationSec: 7020 }), 0, "finished");
  assert.equal(view.resumePosition({ positionSec: 1800, durationSec: 7020 }), 1800);
  assert.equal(view.formatDuration(7020), "1h 57m");
  assert.equal(view.playLabel({ progress: { positionSec: 1800, durationSec: 7020 } }), "Resume");
  assert.equal(view.playLabel({}), "Play");

  const a = { id: "a", backdrop: "" }; const b = { id: "b", backdrop: "/x" }; const c = { id: "c", backdrop: "/y" };
  assert.equal(view.pickHero({ continueItems: [a, c], watchlistItems: [b], allItems: [a, b, c] }).id, "b", "only the first in-progress movie leads");
  assert.equal(view.pickHero({ continueItems: [c], watchlistItems: [b] }).id, "c");
  assert.equal(view.pickHero({ allItems: [a] }), null);

  const recent = view.recentlyAdded([{ id: "o", addedAt: "2020-01-01" }, { id: "n", addedAt: "2026-01-01" }, { id: "u" }]);
  assert.deepEqual(recent.map((i) => i.id), ["n", "o"]);

  const { heat, alien } = await items();
  assert.deepEqual(view.searchItems([heat, alien], "crime").map((i) => i.id), ["r1"]);
  assert.deepEqual(view.searchItems([heat, alien], "alien 1979").map((i) => i.id), ["a1"]);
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
  assert.match(fn, /frame\.requestFullscreen\?\.\(\)/);
  assert.match(glue, /state\.session\?\.role === "player"\) \{\s*openEmbeddedPlayer\(item\.id, startSec\);/);
});

test("iPhone Play hands the tap to a preloaded player frame for native fullscreen", () => {
  const glue = read("web-share/app-ui/app.js");
  assert.match(glue, /frame\.src = "\/player\?embed=1&standby=1"/);
  const fn = glue.slice(glue.indexOf("function startStandbyPlayer"), glue.indexOf("function closeEmbeddedPlayer"));
  assert.ok(fn.length > 0, "startStandbyPlayer exists");
  assert.doesNotMatch(fn, /\bawait\b/, "the standby player starts synchronously inside the tap");
  assert.match(fn, /start\(movieId, /);
  const player = read("web-share/assets/player.js");
  const unlock = player.slice(player.indexOf("function unlockNativeFullscreen"), player.indexOf("async function beginPlayback"));
  assert.match(unlock, /video\.removeAttribute\("playsinline"\)/);
  assert.match(unlock, /video\.play\(\)/);
  // Done in the native player goes back to the library, not to our HUD.
  assert.match(player, /if \(hostFrame && nativeFullscreenOnly && state\.movieId\) \{\s*stopPlayback\(\);/);
  assert.match(player, /window\.lumexStartFromHost = \(movieId, startSec\) => \{\s*window\.lumexStartFromHost = null;\s*unlockNativeFullscreen\(\);/);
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
    const appearance = { size: 1.5, color: "yellow", background: true };
    saveSubtitleAppearance(appearance);
    assert.deepEqual(readSubtitleAppearance(), appearance);
    const properties = new Map();
    const classes = new Set();
    const target = {
      style: { setProperty: (key, value) => properties.set(key, value) },
      classList: { toggle: (key, active) => active ? classes.add(key) : classes.delete(key) },
    };
    renderSubtitleAppearance(target, readSubtitleAppearance());
    assert.equal(properties.get("--sub-scale"), "1.5");
    assert.deepEqual([...classes], ["sub-yellow", "sub-background"]);
    saveSubtitleAppearance({ size: 1, color: "white", background: false });
    renderSubtitleAppearance(target, readSubtitleAppearance());
    assert.deepEqual([...classes], []);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});
