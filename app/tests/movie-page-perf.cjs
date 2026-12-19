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
  const dots = [0, 1, 2].map(() => makeFakeElement("button"));
  const moviePageContent = makeFakeElement("div");
  moviePageContent.querySelectorAll = (sel) => {
    if (sel === ".movie-page-backdrop") return backdropImgs;
    if (sel === ".movie-page-backdrop-dot") return dots;
    return [];
  };
  const ambientGlow = makeFakeElement("div");
  const nodes = new Map([
    ["moviePageContent", moviePageContent],
    ["ambientGlow", ambientGlow],
    ["ambientGrain", null],
    ["searchInput", { value: "" }],
  ]);
  const windowObj = {
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
  };
  const context = vm.createContext({
    window: windowObj,
    document: {
      hidden: false,
      addEventListener() {},
      createElement: () => ({ getContext: () => null }),
    },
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
    LumexShows: { isEpisode: () => false, TV_ICON: "TV" },
    mainPane: { scrollLeft: 0, scrollTop: 0, scrollTo() {} },
    lastOpeningBackdropByPath: new Map(),
    escapeHtml: (s) => String(s ?? ""),
    formatDate: () => "Jan 1, 2026",
    formatDuration: () => "2h 35m",
    getMetaAudio: () => "",
    getMetaVideoCodec: () => "",
    hasResumeTimestamp: () => false,
    humanSize: () => "20 GB",
    imageLoadedClass: () => (imageLoaded ? " is-loaded" : ""),
    isDv: () => false,
    isImax: () => false,
    isLocalMovie: () => false,
    isMovieCleaned: () => false,
    isMovieMissing: () => false,
    movieLocation: () => "",
    movieResolutionLabel: () => "4K",
    playbackLabel: () => "Play",
    safeImageUrl: (u) => u || "",
    animateMoviePageExit() {},
    closeSharingPage() {},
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
    updatePlaybackIndicators() {},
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
});
