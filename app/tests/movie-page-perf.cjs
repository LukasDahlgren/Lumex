"use strict";

// Headless regression tests for movie page / ambient / playback CPU & GPU optimizations:
// - lazy backdrop loading & playback-paused rotation
// - in-place patching of IMDb rating, More like this, and Drive bandwidth warning
// - removal of continuous CSS gradient/blur/pulse repaints
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function readRenderer(relPath) {
  return fs.readFileSync(path.resolve(__dirname, "../src/renderer", relPath), "utf8");
}

function makeFakeElement(tag = "div") {
  const attrs = new Map();
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {
      _props: new Map(),
      setProperty(k, v) { this._props.set(k, v); },
      removeProperty(k) { this._props.delete(k); },
    },
    hidden: false,
    disabled: false,
    innerHTML: "",
    textContent: "",
    classList: {
      add(...names) { names.forEach((n) => classes.add(n)); },
      remove(...names) { names.forEach((n) => classes.delete(n)); },
      toggle(n, force) {
        if (force === undefined) {
          if (classes.has(n)) { classes.delete(n); return false; }
          classes.add(n); return true;
        }
        if (force) classes.add(n); else classes.delete(n);
        return Boolean(force);
      },
      contains(n) { return classes.has(n); },
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener() {},
    focus() {},
    contains() { return false; },
    matches() { return false; },
    replaceChildren() { this.innerHTML = ""; },
  };
  Object.defineProperty(el, "src", {
    get() { return attrs.get("src") || ""; },
    set(v) { attrs.set("src", String(v)); },
  });
  return el;
}

test("styles.css removes continuous ambient gradient, back-button blur, and live playback animations", () => {
  const css = readRenderer("styles.css");
  assert.doesNotMatch(css, /@property\s+--ambient-[123]/, "ambient @property rules should be removed");
  assert.doesNotMatch(css, /--ambient-1\s+1\.6s/, "ambient-glow must not transition --ambient-* colors");
  const backBtnBlock = css.slice(
    css.indexOf("body.platform-darwin .movie-page-back-button {"),
    css.indexOf("body.platform-darwin .movie-page-back-button:hover"),
  );
  assert.ok(backBtnBlock.length > 0, "macOS back button rule should exist");
  assert.doesNotMatch(backBtnBlock, /backdrop-filter/, "back button over hero backdrop must not use backdrop-filter");
  assert.doesNotMatch(css, /@keyframes\s+card-live-bars/, "card-live-bars infinite keyframes should be removed");
  assert.doesNotMatch(css, /@keyframes\s+mini-player-pulse/, "mini-player-pulse infinite keyframes should be removed");
  assert.match(css, /\.card-live-bars\s*>\s*i:nth-child\(1\)\s*\{\s*transform:\s*scaleY\(0\.55\)/, "stationary live bars stay styled");
  assert.match(css, /\.mini-player-status::before\s*\{/, "stationary mini-player dot stays styled");
});

test("styles.css keeps the backdrop crossfade and hero sheen on the compositor", () => {
  const css = readRenderer("styles.css");
  assert.match(css, /\.movie-page-backdrop\[src\]\s*\{\s*will-change:\s*opacity/, "loaded backdrops stay promoted");
  assert.match(css, /\.movie-page-backdrop\s*\{[^}]*transition:\s*opacity 600ms ease;/, "crossfade animates opacity only");
  const sheenStart = css.indexOf(".movie-page-hero.is-pending::before,");
  const sheenBlock = css.slice(sheenStart, css.indexOf("}", sheenStart));
  assert.ok(sheenStart > 0, "hero sheen rule should exist");
  assert.match(sheenBlock, /animation:\s*movie-page-hero-sheen/, "hero sheen uses its own keyframes");
  const keyframes = css.slice(css.indexOf("@keyframes movie-page-hero-sheen"), css.indexOf("@keyframes movie-page-hero-sheen") + 160);
  assert.match(keyframes, /transform:\s*translateX/, "hero sheen animates transform");
  assert.doesNotMatch(keyframes, /background-position/, "hero sheen must not animate background-position");
});

test("ambient.js pauses backdrop rotation during playback and lazily loads backdrops", () => {
  const scheduled = [];
  let nextTimerId = 1;
  const cleared = [];
  const backdropImgs = [0, 1, 2].map((i) => {
    const img = makeFakeElement("img");
    if (i === 0) img.src = `https://image.tmdb.org/t/p/w1280/b${i}.jpg`;
    else img.dataset.src = `https://image.tmdb.org/t/p/w1280/b${i}.jpg`;
    return img;
  });
  const counterCurrent = makeFakeElement("span");
  const counter = makeFakeElement("button");
  counter.querySelector = (sel) => (sel === ".movie-page-backdrop-current" ? counterCurrent : null);
  const moviePageContent = makeFakeElement("div");
  moviePageContent.querySelectorAll = (sel) => (sel === ".movie-page-backdrop" ? backdropImgs : []);
  moviePageContent.querySelector = (sel) => (sel === ".movie-page-backdrop-count" ? counter : null);
  const ambientGlow = makeFakeElement("div");
  const nodes = new Map([
    ["moviePageContent", moviePageContent],
    ["ambientGlow", ambientGlow],
    ["ambientGrain", null],
    ["searchInput", { value: "" }],
  ]);
  const windowListeners = new Map();
  const windowObj = {
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) { windowListeners.set(type, [...(windowListeners.get(type) || []), fn]); },
  };
  const documentObj = {
    hidden: false,
    focused: true,
    hasFocus() { return this.focused; },
    addEventListener() {},
    createElement: () => ({ getContext: () => null }),
  };
  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    Image: class {},
    URL,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      cleared.push(id);
      const entry = scheduled.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  });
  vm.runInContext(readRenderer("app/ambient.js"), context);

  const page = {
    backdrops: backdropImgs.map((img, i) => img.getAttribute("src") || img.dataset.src),
    backdropIndex: 0,
    backdropPaused: false,
    backdropTimer: 0,
    loadedBackdrops: new Set([backdropImgs[0].getAttribute("src")]),
  };
  const host = {
    $: (id) => nodes.get(id) ?? makeFakeElement(),
    renderMovies() {},
    moviePage: page,
    activeFilter: "all",
    activeFolder: null,
  };
  const ambient = windowObj.LumexAmbient.init(host);
  ambient.updateAmbientGlow(); // renderMoviePage does this when the page's artwork arrives

  // Scheduling starts a single lead timer (6500ms); inactive backdrops stay unloaded.
  ambient.scheduleBackdropRotation(page);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 6500);
  assert.equal(backdropImgs[1].getAttribute("src"), null);
  assert.equal(backdropImgs[2].getAttribute("src"), null);

  // Playback active cancels rotation and prevents new timers.
  ambient.setPlaybackActive(true);
  assert.equal(scheduled[0].cleared, true);
  assert.equal(page.backdropTimer, 0);
  ambient.scheduleBackdropRotation(page);
  assert.equal(scheduled.length, 1, "no timer scheduled while playback is active");

  // Playback ends -> rotation resumes.
  ambient.setPlaybackActive(false);
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].ms, 6500);

  // Firing the lead timer preloads only the next backdrop (index 1) and schedules the 1500ms swap.
  scheduled[1].fn();
  assert.equal(backdropImgs[1].getAttribute("src"), "https://image.tmdb.org/t/p/w1280/b1.jpg");
  assert.equal(backdropImgs[2].getAttribute("src"), null);
  assert.equal(scheduled.length, 3);
  assert.equal(scheduled[2].ms, 1500);

  // Manual jump to index 2 lazily populates its src immediately.
  ambient.showBackdrop(page, 2);
  assert.equal(page.backdropIndex, 2);
  assert.equal(backdropImgs[2].getAttribute("src"), "https://image.tmdb.org/t/p/w1280/b2.jpg");
  assert.equal(backdropImgs[2].classList.contains("is-active"), true);
  assert.equal(counterCurrent.textContent, "3");
  assert.equal(counter.dataset.index, "0");

  // The glow keeps the tint of the backdrop the page opened on; rotation never retints it.
  assert.equal(ambientGlow.dataset.source, "https://image.tmdb.org/t/p/w1280/b0.jpg");
  ambient.showBackdrop(page, 1);
  ambient.updateAmbientGlow();
  assert.equal(ambientGlow.dataset.source, "https://image.tmdb.org/t/p/w1280/b0.jpg", "glow source is pinned per page");

  // Window loses focus -> rotation stops; regaining focus starts a full interval again.
  const fire = (type) => (windowListeners.get(type) || []).forEach((fn) => fn());
  const before = scheduled.length;
  const pending = scheduled[scheduled.length - 1];
  documentObj.focused = false;
  fire("blur");
  assert.equal(pending.cleared, true, "blur cancels the pending rotation");
  assert.equal(page.backdropTimer, 0);
  ambient.scheduleBackdropRotation(page);
  assert.equal(scheduled.length, before, "no timer scheduled while the window is unfocused");
  documentObj.focused = true;
  fire("focus");
  assert.equal(scheduled.length, before + 1);
  assert.equal(scheduled[scheduled.length - 1].ms, 6500, "focus restarts a full interval");
});

test("ambient.js swaps a backdrop only after it decodes, and drops a stale swap", async () => {
  const scheduled = [];
  const decodes = [];
  const backdropImgs = [0, 1, 2].map((i) => {
    const img = makeFakeElement("img");
    if (i === 0) img.src = `https://image.tmdb.org/t/p/w1280/d${i}.jpg`;
    else img.dataset.src = `https://image.tmdb.org/t/p/w1280/d${i}.jpg`;
    img.decode = () => new Promise((resolve) => decodes.push({ index: i, resolve }));
    return img;
  });
  const moviePageContent = makeFakeElement("div");
  moviePageContent.querySelectorAll = (sel) => (sel === ".movie-page-backdrop" ? backdropImgs : []);
  moviePageContent.querySelector = () => null;
  const nodes = new Map([["moviePageContent", moviePageContent], ["ambientGlow", makeFakeElement("div")], ["ambientGrain", null]]);
  const windowObj = { matchMedia: () => ({ matches: false }), addEventListener() {} };
  const context = vm.createContext({
    window: windowObj,
    document: { hidden: false, hasFocus: () => true, addEventListener() {}, createElement: () => ({ getContext: () => null }) },
    Image: class {},
    URL,
    setTimeout(fn, ms) { scheduled.push({ fn, ms }); return scheduled.length; },
    clearTimeout() {},
  });
  vm.runInContext(readRenderer("app/ambient.js"), context);
  const page = { backdrops: backdropImgs.map((img) => img.getAttribute("src") || img.dataset.src), backdropIndex: 0, backdropPaused: false, backdropTimer: 0, loadedBackdrops: new Set() };
  const host = { $: (id) => nodes.get(id) ?? makeFakeElement(), renderMovies() {}, moviePage: page, activeFilter: "all", activeFolder: null };
  const ambient = windowObj.LumexAmbient.init(host);
  const flush = () => new Promise((r) => setImmediate(r));

  ambient.scheduleBackdropRotation(page);
  scheduled[0].fn(); // lead: load + decode the next backdrop
  assert.equal(decodes.length, 1);
  assert.equal(decodes[0].index, 1);
  scheduled[1].fn(); // swap time, but still decoding
  await flush();
  assert.equal(page.backdropIndex, 0, "no swap before the image decodes");
  decodes[0].resolve();
  await flush();
  assert.equal(page.backdropIndex, 1, "swaps once decoded");
  assert.equal(backdropImgs[1].classList.contains("is-active"), true);

  // A decode that finishes after the rotation was rescheduled (e.g. paused) must not swap.
  const leadIdx = scheduled.length - 1;
  scheduled[leadIdx].fn();
  scheduled[scheduled.length - 1].fn();
  page.backdropPaused = true;
  ambient.scheduleBackdropRotation(page);
  decodes[decodes.length - 1].resolve();
  await flush();
  assert.equal(page.backdropIndex, 1, "stale swap is dropped");
});

test("movie-page.js loads only the active backdrop eagerly and patches async sections without innerHTML rebuilds", async () => {
  let resolveDescription;
  let resolveImdb;
  let resolveSimilar;
  let resolveThroughput;

  // Minimal DOM mock for #moviePageContent that tracks innerHTML writes and supports patching.
  let innerHtmlWrites = 0;
  let currentHtml = "";
  const patched = { factsHtml: null, aboutFacts: 0, attribution: 0, similar: 0, bandwidth: 0 };

  const factsEl = { set innerHTML(v) { patched.factsHtml = v; }, remove() {} };
  const aboutFactsEl = { set outerHTML(v) { patched.aboutFacts++; }, remove() {} };
  const summaryEl = {
    _hasBandwidth: false,
    querySelector(sel) {
      if (sel === ".movie-page-facts") return factsEl;
      if (sel === ".movie-page-bandwidth-warning") return this._hasBandwidth ? { set outerHTML(_v) { patched.bandwidth++; }, remove() { this._hasBandwidth = false; } } : null;
      if (sel === ".movie-page-hero-actions") return { insertAdjacentHTML() { summaryEl._hasBandwidth = true; patched.bandwidth++; } };
      return null;
    },
    insertAdjacentHTML() { this._hasBandwidth = true; patched.bandwidth++; },
  };
  const aboutEl = {
    querySelector(sel) {
      if (sel === ".movie-about-facts") return aboutFactsEl;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === ".movie-page-attribution") return [{ remove() {} }];
      return [];
    },
    insertAdjacentHTML() { patched.attribution++; },
  };
  const overviewEl = {
    querySelector(sel) {
      if (sel === ".movie-page-summary") return summaryEl;
      if (sel === ".movie-page-about") return aboutEl;
      return null;
    },
    insertAdjacentHTML() {},
  };
  const moviePageContent = {
    _hasOverview: false,
    _hasSimilar: false,
    get innerHTML() { return currentHtml; },
    set innerHTML(v) {
      innerHtmlWrites++;
      currentHtml = v;
      this._hasOverview = v.includes("movie-page-overview");
      this._hasSimilar = v.includes("movie-page-similar");
    },
    contains() { return false; },
    replaceChildren() { currentHtml = ""; this._hasOverview = false; this._hasSimilar = false; },
    querySelector(sel) {
      if (sel === ".movie-page-overview") return this._hasOverview ? overviewEl : null;
      if (sel === ".movie-page-summary") return this._hasOverview ? summaryEl : null;
      if (sel === ".movie-page-similar") return this._hasSimilar ? { remove() { moviePageContent._hasSimilar = false; } } : null;
      if (sel === ".movie-page-similar .home-row-strip") return null;
      return null;
    },
    insertAdjacentHTML(_pos, html) {
      if (html.includes("movie-page-similar")) {
        this._hasSimilar = true;
        patched.similar++;
      }
    },
  };

  const nodes = new Map([
    ["moviePageContent", moviePageContent],
    ["moviePage", makeFakeElement("section")],
    ["moviePageBack", makeFakeElement("button")],
    ["railBackBtn", makeFakeElement("button")],
    ["moviePageTitle", makeFakeElement("h1")],
    ["downloadDialog", { open: false }],
  ]);

  const movie = {
    path: "/cloud/Dune.mkv",
    name: "Dune.mkv",
    isVideo: true,
    size: 20e9,
    poster: "https://image.tmdb.org/t/p/w500/poster.jpg",
    _parsed: { title: "Dune", year: "2021" },
    meta: { duration: 9300, bitrate: 20e6, resolution: "4K" },
  };

  let imageLoaded = false;
  let playLabel = "Resume 10:00";
  let indicatorSyncs = 0;
  const windowObj = {};
  const context = vm.createContext({
    window: windowObj,
    document: { activeElement: null, querySelector: () => null },
    Event: class { constructor(t) { this.type = t; } },
    Intl,
    setTimeout: () => 0,
    clearTimeout: () => {},
    queueMicrotask,
  });
  vm.runInContext(readRenderer("app/movie-page.js"), context);

  const host = {
    $: (id) => nodes.get(id) ?? makeFakeElement(),
    lumex: {
      getMovieDescription: () => new Promise((r) => { resolveDescription = r; }),
      getImdbRating: () => new Promise((r) => { resolveImdb = r; }),
      getSimilarMovies: () => new Promise((r) => { resolveSimilar = r; }),
      getDriveThroughput: () => new Promise((r) => { resolveThroughput = r; }),
    },
    ICONS: { warning: "!", play: ">", star: "*", tv: "T", folder: "F", edit: "E", info: "I", copy: "C", download: "D", eye: "W", reset: "R", archive: "A", unarchive: "U", trash: "X", chevronRight: ">", chevronLeft: "<", film: "M", clock: "K", external: "O", link: "L" },
    LumexShows: { isEpisode: () => false, showForMovie: () => null, TV_ICON: "TV" },
    mainPane: { scrollLeft: 0, scrollTop: 0, scrollTo() {} },
    lastOpeningBackdropByPath: new Map(),
    escapeHtml: (s) => String(s ?? ""),
    formatDate: () => "Jan 1, 2026",
    formatDuration: () => "2h 35m",
    getMetaAudio: () => "",
    getMetaVideoCodec: () => "",
    hasResumeTimestamp: () => true,
    humanSize: () => "20 GB",
    imageLoadedClass: () => (imageLoaded ? " is-loaded" : ""),
    isDv: () => false,
    isImax: () => false,
    isLocalMovie: () => false,
    isMovieCleaned: () => false,
    isMovieMissing: () => false,
    movieLocation: () => "",
    movieResolutionLabel: () => "4K",
    playbackLabel: () => playLabel,
    safeImageUrl: (u) => u || "",
    animateMoviePageExit() {},
    closePanePage() {},
    closeStoragePage() {},
    cancelHoverPrefetch() {},
    cancelPagePrefetch() {},
    prewarmStreamFor() {},
    schedulePagePrefetch() {},
    currentMovie: () => movie,
    playEnter() {},
    renderMovies() {},
    syncHomeRowScrollButtons() {},
    libraryScrollTop: () => 0,
    moviePageMovie: () => movie,
    patchMoviePageTransfer() {},
    playback: { activePlayback: [] },
    scheduleBackdropRotation() {},
    updateAmbientGlow() {},
    updatePlaybackIndicators() { indicatorSyncs++; },
    liveControllablePlayback: () => null,
    allMovies: [movie],
    moviePage: null,
    moviePageTrail: [],
    lastBack: { source: "", at: 0 },
    streamBase: "",
  };

  const ui = windowObj.LumexMoviePage.init(host);
  ui.openMoviePage(movie, 0);
  assert.equal(innerHtmlWrites, 1, "initial skeleton render writes innerHTML once");

  resolveDescription({
    tmdbId: 438631,
    imdbId: "tt1160419",
    imdbUrl: "https://www.imdb.com/title/tt1160419/",
    overview: "Paul Atreides travels to Arrakis.",
    genres: ["Sci-Fi"],
    cast: ["Timothée Chalamet"],
    backdropUrls: [
      "https://image.tmdb.org/t/p/w1280/one.jpg",
      "https://image.tmdb.org/t/p/w1280/two.jpg",
      "https://image.tmdb.org/t/p/w1280/three.jpg",
    ],
    source: "TMDB",
    details: { directors: ["Denis Villeneuve"], studios: ["Legendary"] },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(innerHtmlWrites, 2, "description arrival writes innerHTML once");

  // Only the active backdrop has src; the other two use data-src and decoding="async".
  const backdropTags = currentHtml.match(/<img class="movie-page-backdrop[^>]+>/g) || [];
  assert.equal(backdropTags.length, 3);
  assert.equal(backdropTags.filter((tag) => /\ssrc="/.test(tag)).length, 1, "only 1 active backdrop has src");
  assert.equal(backdropTags.filter((tag) => /\sdata-src="/.test(tag)).length, 2, "inactive backdrops use data-src");
  assert.equal(backdropTags.filter((tag) => /decoding="async"/.test(tag)).length, 3, "all backdrops use decoding=async");

  // Async updates: IMDb rating, similar movies, and Drive throughput patch in place without rebuilding innerHTML.
  imageLoaded = true;
  host.moviePage.backdropIndex = 1;
  resolveImdb(8.0);
  resolveSimilar({ ok: true, items: [{ tmdbId: 693134, title: "Dune: Part Two", year: 2024 }] });
  resolveThroughput({ bitsPerSecond: 10e6 });
  await new Promise((r) => setImmediate(r));

  assert.equal(innerHtmlWrites, 2, "async IMDb, similar, and throughput updates must not rebuild innerHTML");
  assert.match(patched.factsHtml || "", /8\.0/, "IMDb rating patched into hero facts");
  assert.equal(patched.aboutFacts, 1, "About facts patched in place");
  assert.equal(patched.attribution, 1, "IMDb attribution patched in place");
  assert.equal(patched.similar, 1, "More like this patched in place");
  assert.equal(patched.bandwidth, 1, "Bandwidth warning patched in place");

  // A subsequent no-op renderMoviePage() (e.g. from renderMovies()) must also skip innerHTML rebuild.
  ui.renderMoviePage();
  assert.equal(innerHtmlWrites, 2, "no-op renderMoviePage after image load & backdrop rotation skips innerHTML");

  // Progress saves while the movie plays (and the final one on close) move the resume point and
  // lastPlayedAt; the label is patched in place instead of rebuilding the hero and its backdrops.
  movie.progress = { positionSec: 610, durationSec: 9300, lastPlayedAt: "2026-12-19T12:00:00.000Z" };
  playLabel = "Resume 10:10";
  const syncsBefore = indicatorSyncs;
  ui.renderMoviePage();
  assert.equal(innerHtmlWrites, 2, "a progress save must not rebuild the movie page");
  assert.ok(indicatorSyncs > syncsBefore, "the Play label is rewritten by updatePlaybackIndicators");
  // Without a TMDB key, only a movie that lacks TMDB details says so.
  assert.doesNotMatch(currentHtml, /add-tmdb-key/);
  host.hasTmdbKey = false;
  ui.renderMoviePage();
  assert.doesNotMatch(currentHtml, /add-tmdb-key/, "details shared by another computer are enough");
  host.moviePage.description = { ...host.moviePage.description, source: "IMDb" };
  ui.renderMoviePage();
  assert.match(currentHtml, /data-page-action="add-tmdb-key"/);
  host.hasTmdbKey = true;
  ui.renderMoviePage();
  assert.doesNotMatch(currentHtml, /add-tmdb-key/);
});
