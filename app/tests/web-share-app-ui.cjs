/**
 * The app-style Web Sharing library page (src/web-share/app.html + app-ui/**): CSP-safe markup,
 * a read-only `lumex` bridge with a fixed allowlist, desktop modules that stay inside it, and a
 * DOM-stub render smoke of the desktop-markup builders.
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
const STYLES = read("renderer/styles.css");
const EXPECTED_METHODS = ["getLibrary", "getMovieInfo"];

/** Published path (under /assets/) -> source file, as the copy step must lay them out. */
const SERVED = {
  "/assets/renderer/styles.css": "renderer/styles.css",
  "/assets/renderer/home-shelves.js": "renderer/home-shelves.js",
  "/assets/renderer/format-logos/hdr.svg": "renderer/format-logos/hdr.svg",
  "/assets/renderer/format-logos/dolby-vision.png": "renderer/format-logos/dolby-vision.png",
  "/assets/app-ui/app.js": "web-share/app-ui/app.js",
  "/assets/app-ui/bridge.js": "web-share/app-ui/bridge.js",
  "/assets/app-ui/view.js": "web-share/app-ui/view.js",
  "/assets/api.js": "web-share/assets/api.js",
};

// ---------- app.html ----------

test("app.html has no inline scripts, styles or handlers", () => {
  const scripts = [...APP_HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 2);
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
  assert.ok(refs.includes("/assets/renderer/styles.css"), "uses the desktop stylesheet");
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

test("page code never parses untrusted HTML or sets style attributes", () => {
  for (const file of APP_UI_FILES) {
    const src = read(file);
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=/, file);
    assert.doesNotMatch(src, /document\.write|\beval\s*\(|new Function\b|setTimeout\(\s*["'`]/, file);
    assert.doesNotMatch(src, /setAttribute\(\s*["']style["']/, file);
  }
  const view = read("web-share/app-ui/view.js");
  const parses = [...view.matchAll(/insertAdjacentHTML\(([^)]*)\)/g)];
  assert.equal(parses.length, 1, "one HTML insertion point");
  assert.match(parses[0][1], /^"beforeend", markup$/);
  assert.match(view, /const markup = ICONS\[name\];/, "and it only takes constant ICONS");
  for (const file of APP_UI_FILES.filter((f) => !f.endsWith("view.js"))) {
    assert.doesNotMatch(read(file), /insertAdjacentHTML/, file);
  }
});

test("every api.js export the page imports exists", async () => {
  const api = await load("web-share/assets/api.js");
  const glue = read("web-share/app-ui/app.js");
  const block = /import\s*\{([^}]+)\}\s*from\s*"\/assets\/api\.js"/.exec(glue);
  assert.ok(block, "app.js imports api.js");
  const names = block[1].split(",").map((n) => n.trim()).filter(Boolean);
  assert.ok(names.length >= 5);
  for (const name of names) assert.equal(typeof api[name], "function", `api.js exports ${name}`);
});

test("copied desktop icons match app.js verbatim", async () => {
  const { ICONS } = await load("web-share/app-ui/view.js");
  const desktop = read("renderer/app.js");
  for (const [name, svg] of Object.entries(ICONS)) {
    assert.ok(desktop.includes(`  ${name}: \`${svg}\`,`), `ICONS.${name} drifted from app.js`);
    assert.doesNotMatch(svg, /style=|<script|\son\w+=/i);
  }
});

test("every class the page uses is styled by the desktop styles.css", () => {
  const classes = new Set();
  const add = (list) => list.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
  for (const [, list] of APP_HTML.matchAll(/\sclass="([^"]+)"/g)) add(list);
  const view = read("web-share/app-ui/view.js");
  for (const [, list] of view.matchAll(/\bel\(doc, "[a-z0-9]+", "([a-z0-9 -]+)"/g)) add(list);
  for (const [, list] of view.matchAll(/\bbutton\(doc, "([a-z0-9 -]+)"/g)) add(list);
  for (const [, list] of view.matchAll(/landscape \? "([a-z -]+)" : "([a-z -]+)"/g)) add(list);
  for (const file of APP_UI_FILES) {
    for (const [, name] of read(file).matchAll(/classList\.(?:add|toggle|remove|contains)\("([a-z0-9-]+)"/g)) add(name);
    for (const [, name] of read(file).matchAll(/className = "([a-z0-9 -]+)"/g)) add(name);
  }
  // A class must be styled by styles.css, or be one the desktop markup itself carries unstyled
  // (hooks such as .card-art and .sidebar-brand-heading).
  const desktopMarkup = read("renderer/index.html") + read("renderer/app.js");
  const missing = [...classes].filter((c) => !new RegExp(`\\.${c.replace(/-/g, "\\-")}(?![\\w-])`).test(STYLES)
    && !new RegExp(`class="[^"]*\\b${c}\\b`).test(desktopMarkup));
  assert.deepEqual(missing, [], `unstyled: ${missing.join(", ")}`);
  assert.ok(classes.size > 40, `scanned ${classes.size} classes`);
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
    { id: "a1", title: "Alien", year: 1979, durationSec: 7020, resumeSec: 1800, playable: true, posterUrl: "/api/poster/a1" },
    { id: "b2", title: "<img src=x onerror=alert(1)>", durationSec: 5400, playable: false, posterUrl: "https://evil.example/p.jpg" },
    { id: "../etc", title: "bad id", playable: true },
    { id: "a1", title: "duplicate", playable: true },
  ],
  continueWatching: ["a1", "missing", "../etc"],
};

test("bridge exposes exactly the allowlisted read-only methods", async () => {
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
    "setMovieWatched", "getMovieDescription", "revokeWebShareDevice", "setWebShareRunning", "openDataDir", "playMovie"]) {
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

test("bridge maps /api/library into desktop-shaped items and drops unsafe fields", async () => {
  const { createWebBridge } = await load("web-share/app-ui/bridge.js");
  const fetch = fakeFetch({ "/api/library": { body: LIBRARY } });
  const lib = await createWebBridge({ fetch }).getLibrary();
  assert.deepEqual(fetch.calls.map((c) => [c.url, c.init.method, c.init.credentials]), [["/api/library", "GET", "same-origin"]]);
  assert.deepEqual(lib.files.map((f) => f.path), ["a1", "b2"]);
  assert.deepEqual(lib.continueWatching, ["a1"]);
  const [alien, bad] = lib.files;
  assert.deepEqual(alien._parsed, { title: "Alien", year: "1979" });
  assert.deepEqual(alien.progress, { positionSec: 1800, durationSec: 7020 });
  assert.equal(alien.poster, "/api/poster/a1");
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

test("desktop modules the page loads call no lumex method outside the allowlist", () => {
  const scripts = [...APP_HTML.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)].map((m) => SERVED[m[1]]);
  const files = new Set([...scripts, ...APP_UI_FILES, "web-share/assets/api.js"]);
  for (const file of files) {
    const src = read(file);
    const used = [...src.matchAll(/\blumex\??\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
    const outside = used.filter((name) => !EXPECTED_METHODS.includes(name));
    assert.deepEqual(outside, [], `${file} calls ${outside.join(", ")}`);
    assert.doesNotMatch(src, /\blumex\s*\[/, `${file}: no computed lumex access`);
  }
  assert.ok(files.has("renderer/home-shelves.js"));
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
    this.html = [];
    this._text = "";
  }
  get classList() {
    const self = this;
    return { contains: (c) => self.className.split(/\s+/).includes(c) };
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  append(...nodes) { for (const n of nodes) this.children.push(typeof n === "string" ? new Text(n) : n); }
  insertAdjacentHTML(pos, markup) { this.html.push(markup); this.children.push({ svg: markup }); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent || "").join(""); }
  all() { return [this, ...this.children.flatMap((c) => (c instanceof Node ? c.all() : []))]; }
  find(cls) { return this.all().filter((n) => n.classList.contains(cls)); }
}
class Text { constructor(t) { this.textContent = t; } }
const doc = { createElement: (t) => new Node(t), createTextNode: (t) => new Text(t) };

async function items() {
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  return {
    alien: toLibraryItem(LIBRARY.movies[0]),
    xss: toLibraryItem({ ...LIBRARY.movies[1], posterUrl: undefined, badges: ["4K", "Dolby Vision"], overview: "<b>bold</b>" }),
  };
}

test("poster and landscape cards use the desktop structure with text-only titles", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { alien, xss } = await items();

  const poster = view.buildPosterCard(doc, alien, 3);
  assert.equal(poster.className, "movie-card");
  assert.equal(poster.dataset.idx, "3");
  const frame = poster.find("card-poster")[0];
  assert.equal(frame.className, "card-poster has-progress");
  assert.equal(frame.find("poster-img")[0].src, "/api/poster/a1");
  assert.equal(poster.find("card-poster-progress")[0].children[0].style.width, `${(1800 / 7020 * 100).toFixed(1)}%`);

  assert.equal(frame.find("poster-img")[0].className, "poster-img", "first build fades in");
  view.loadedImageUrls.add("/api/poster/a1");
  const again = view.buildPosterCard(doc, alien, 3);
  assert.equal(again.find("poster-img")[0].className, "poster-img is-loaded", "re-render doesn't replay the fade");
  assert.equal(view.buildMoviePage(doc, alien).find("movie-page-poster")[0].className, "movie-page-poster is-loaded");
  view.loadedImageUrls.clear();

  const fallback = view.buildPosterCard(doc, xss, 0);
  const title = fallback.find("poster-fallback-title")[0];
  assert.equal(title.textContent, "<img src=x onerror=alert(1)>", "kept as text");
  assert.ok(fallback.all().every((n) => n.html.every((h) => h === view.ICONS.film)), "only constant icons parsed");

  const wide = view.buildLandscapeCard(doc, alien, 1);
  assert.equal(wide.className, "movie-card is-landscape");
  assert.equal(wide.find("card-art-poster-blur").length, 1);
  assert.equal(wide.find("card-art-title-text")[0].textContent, "Alien");
  assert.equal(wide.find("card-art-meta")[0].textContent, "1h 27m left");
  assert.equal(wide.find("card-info-btn")[0].dataset.action, "open-page");
});

test("home rows feed the desktop shelf ranking and keep data-idx in render order", async () => {
  const view = await load("web-share/app-ui/view.js");
  const shelves = require("../src/renderer/home-shelves.js");
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  const library = ["One", "Two", "Three", "Four"].map((t, i) => toLibraryItem({ id: `m${i}`, title: t, durationSec: 90 * 60, playable: true }));
  const built = shelves.buildHomeShelves(library, { now: Date.now(), settings: { order: ["tonight"], hidden: [] } });
  assert.equal(built[0]?.id, "tonight", "desktop shelf logic works on bridge items");

  const rendered = [];
  const row = view.buildHomeRow(doc, "continue", "Continue Watching", library.slice(0, 2), rendered);
  const all = view.buildAllMoviesSection(doc, view.sortByTitle(library), rendered);
  assert.equal(row.dataset.homeRow, "continue");
  assert.equal(row.find("home-row-nav")[0].hidden, true);
  assert.deepEqual(all.find("movie-card").map((c) => c.dataset.idx), ["2", "3", "4", "5"]);
  assert.deepEqual(rendered.map((m) => m.path), ["m0", "m1", "m3", "m0", "m2", "m1"]);
  assert.deepEqual(view.searchItems(library, "tw").map((m) => m.path), ["m1"]);
});

test("movie page shows only play actions, per device role", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { alien, xss } = await items();
  const actions = (page) => page.all().filter((n) => n.dataset.pageAction).map((n) => n.dataset.pageAction);

  const player = view.buildMoviePage(doc, alien, { role: "player" });
  assert.deepEqual(actions(player), ["play", "play-start"]);
  assert.equal(player.find("btn-primary")[0].textContent, "Resume 30:00");
  assert.equal(player.find("movie-page-facts")[0].textContent, "1979 · 1h 57m");

  const offline = view.buildMoviePage(doc, alien, { role: "remote", screen: { name: "TV", online: false } });
  assert.deepEqual(actions(offline), ["play", "play-start", "choose-screen"]);
  assert.equal(offline.find("btn-primary")[0].disabled, true);
  assert.match(offline.find("movie-page-meta")[0].textContent, /TV is offline/);

  const online = view.buildMoviePage(doc, alien, { role: "remote", screen: { name: "TV", online: true } });
  assert.equal(online.find("btn-primary")[0].disabled, undefined);
  assert.equal(online.find("btn-primary")[0].textContent, "Resume 30:00 on TV");

  const blocked = view.buildMoviePage(doc, xss, { role: "player" });
  assert.equal(blocked.find("btn-primary")[0].disabled, true);
  assert.equal(blocked.find("movie-page-synopsis")[0].textContent, "<b>bold</b>");
  assert.equal(blocked.find("movie-page-uhd")[0].textContent, "4K");
  assert.equal(blocked.find("movie-page-format-logo")[0].src, view.FORMAT_LOGOS.dolbyVision);
  for (const page of [player, offline, blocked]) {
    const labels = page.all().map((n) => n.textContent).join(" ");
    assert.doesNotMatch(labels, /Download|Delete|Clean|Settings|Archive|Drive/);
  }
});

test("pure helpers mirror the desktop's resume and duration rules", async () => {
  const view = await load("web-share/app-ui/view.js");
  assert.equal(view.resumePosition({ positionSec: 4, durationSec: 100 }), 0);
  assert.equal(view.resumePosition({ positionSec: 6990, durationSec: 7020 }), 0, "finished");
  assert.equal(view.resumePosition({ positionSec: 600, durationSec: 7020 }), 600);
  assert.equal(view.formatDuration(7020), "1h 57m");
  assert.equal(view.formatDuration(0), "");
  assert.equal(view.playLabel({ progress: { positionSec: 4520, durationSec: 7020 } }), "Resume 75:20");
});

// ---------- pass 3: TMDB / Railway metadata ----------

const RICH = {
  id: "r1", title: "Heat", year: 1995, durationSec: 170 * 60, playable: true, posterUrl: "/api/poster/r1",
  backdropUrl: "/api/art/r1/backdrop", cardBackdropUrl: "/api/art/r1/card-backdrop", logoUrl: "/api/art/r1/logo",
  tagline: "A Los Angeles crime saga", director: "Michael Mann", genres: ["Crime", "Drama", "Crime", 7],
  cast: ["Al Pacino", "Robert De Niro"], rating: 8.3, favorite: true, addedAt: "2026-12-01T10:00:00Z",
};

test("bridge carries rich metadata and only same-movie /api/art URLs", async () => {
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  const heat = toLibraryItem(RICH);
  assert.equal(heat.backdrop, "/api/art/r1/backdrop");
  assert.equal(heat.cardBackdrop, "/api/art/r1/card-backdrop");
  assert.equal(heat.logo, "/api/art/r1/logo");
  assert.deepEqual(heat.genres, ["Crime", "Drama"]);
  assert.equal(heat.favorite, true);
  assert.equal(heat.modTime, "2026-12-01T10:00:00.000Z", "Recently Added shelves read the file date");
  assert.deepEqual(heat.facets, { genres: ["Crime", "Drama"], directors: ["Michael Mann"], runtimeMin: 170, imdbRating: 8.3 });

  const hostile = toLibraryItem({
    ...RICH, backdropUrl: "https://evil.example/b.jpg", cardBackdropUrl: "/api/art/OTHER/card-backdrop",
    logoUrl: "/api/art/r1/logo.svg", rating: 99, favorite: "yes", addedAt: "not a date",
  });
  assert.equal(hostile.backdrop, "");
  assert.equal(hostile.cardBackdrop, "", "another movie's art is dropped");
  assert.equal(hostile.logo, "");
  assert.equal(hostile.rating, undefined);
  assert.equal(hostile.favorite, false);
  assert.equal(hostile.modTime, undefined);
});

test("landscape cards use TMDB card art and title logos like the desktop", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  const card = view.buildLandscapeCard(doc, toLibraryItem(RICH), 0);
  assert.equal(card.find("card-art-backdrop")[0].src, "/api/art/r1/card-backdrop");
  assert.equal(card.find("card-art-poster-blur").length, 0);
  const logo = card.find("card-art-logo")[0];
  assert.equal(logo.src, "/api/art/r1/logo");
  assert.equal(logo.alt, "Heat");
  assert.equal(card.find("card-art-title-text").length, 0);

  const fallback = view.buildCardArtMedia(doc, { ...toLibraryItem(RICH), cardBackdrop: "" });
  assert.equal(fallback.find("card-art-poster").length, 1, "no card art: framed poster");
});

test("movie page renders the desktop hero with backdrop, logo, genres, rating and credits", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  const page = view.buildMoviePage(doc, toLibraryItem({ ...RICH, overview: "<i>Cops</i> and robbers." }), { role: "player" });
  const hero = page.find("movie-page-hero")[0];
  assert.equal(hero.className, "movie-page-hero has-backdrop");
  assert.equal(hero.children[0].className, "movie-page-backdrop is-active");
  assert.equal(hero.children[0].src, "/api/art/r1/backdrop");
  const heading = page.all().find((n) => n.attributes && n.id === "moviePageTitle");
  const logo = heading.children[0];
  assert.equal(logo.tagName, "IMG");
  assert.equal(logo.alt, "Heat");
  assert.equal(logo.dataset.titleLogo, "true");
  assert.equal(page.find("movie-page-genres")[0].textContent, "Crime · Drama");
  const synopses = page.find("movie-page-synopsis").map((n) => n.textContent);
  assert.deepEqual(synopses, ["A Los Angeles crime saga", "<i>Cops</i> and robbers."]);
  assert.equal(page.find("movie-page-imdb")[0].textContent, "★ 8.3 IMDb");
  assert.match(page.find("movie-page-facts")[0].textContent, /^★ 8\.3 IMDb · 1995 · 2h 50m$/);
  assert.deepEqual(page.find("movie-page-starring").map((n) => n.textContent),
    ["Directed by Michael Mann", "Starring Al Pacino, Robert De Niro"]);
  assert.ok(page.all().every((n) => n.html.every((h) => Object.values(view.ICONS).includes(h))));

  const plain = view.buildMoviePage(doc, toLibraryItem({ id: "p1", title: "Plain", playable: true }), { role: "player" });
  assert.equal(plain.find("movie-page-hero")[0].className, "movie-page-hero");
  assert.equal(plain.all().find((n) => n.id === "moviePageTitle").textContent, "Plain");
});

test("sidebar lists Favorites and search covers genres, director and cast", async () => {
  const view = await load("web-share/app-ui/view.js");
  const { toLibraryItem } = await load("web-share/app-ui/bridge.js");
  const nav = view.buildSidebarNav(doc, { homeCount: 3, continueCount: 0, favoritesCount: 1, active: "favorites" });
  const items = nav.find("sidebar-item");
  assert.deepEqual(items.map((b) => b.title), ["Home", "Favorites"]);
  assert.equal(items[1].dataset.sidebarFilter, "favorites");
  assert.equal(items[1].className, "sidebar-item active");
  assert.equal(items[1].find("chip-count")[0].textContent, "1");

  const library = [toLibraryItem(RICH), toLibraryItem({ id: "o1", title: "Other", playable: true })];
  for (const q of ["mann", "crime", "de niro"]) assert.deepEqual(view.searchItems(library, q).map((m) => m.id), ["r1"], q);
});

test("rich facets light up the desktop's rating and recent shelves", () => {
  const shelves = require("../src/renderer/home-shelves.js");
  return load("web-share/app-ui/bridge.js").then(({ toLibraryItem }) => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const library = ["A", "B", "C", "D"].map((t, i) => toLibraryItem({
      id: `s${i}`, title: t, durationSec: 120 * 60, playable: true, rating: 7.5 + i / 10,
      genres: ["Drama"], addedAt: "2026-12-05T00:00:00Z",
    }));
    const ids = shelves.buildHomeShelves(library, { now, settings: { order: ["rated", "recent"], hidden: [] } }).map((s) => s.id);
    assert.ok(ids.includes("rated"), `rated shelf: ${ids}`);
  });
});

test("app glue wires the Favorites view, shelf and art fallbacks", () => {
  const glue = read("web-share/app-ui/app.js");
  assert.match(glue, /buildHomeRow\(document, "favorites", "Favorites"/);
  assert.match(glue, /exclude: \[\.\.\.cont, \.\.\.favs\]/);
  assert.match(glue, /filter === "favorites"/);
  assert.match(glue, /dataset\.titleLogo/);
  assert.match(glue, /classList\.contains\("card-art-backdrop"\)/);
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
