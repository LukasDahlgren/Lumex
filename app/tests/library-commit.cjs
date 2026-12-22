"use strict";

// Headless checks for the library list commits in app.js: Home renders every shelf as markup (never
// "[object Object]"), and a background re-render of the same view replaces only the cards that changed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { appSource, loadAppModules } = require("./helpers/renderer-app.cjs");

const rendererDir = path.join(__dirname, "../src/renderer");

function appFixture(files) {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const nodes = new Map();
  const makeNode = () => {
    const classes = new Set();
    return {
      value: "", open: false, checked: false, style: { setProperty() {}, removeProperty() {} }, dataset: {}, textContent: "", innerHTML: "",
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, on = !classes.has(name)) => on ? classes.add(name) : classes.delete(name),
      },
      listeners: {},
      addEventListener(type, fn, capture) { if (!capture) (this.listeners[type] ||= []).push(fn); },
      dispatchEvent(event) { for (const fn of this.listeners[event.type] || []) fn(event); },
      setAttribute() {}, focus() {}, select() {}, blur() {}, scrollTo() {}, matches: () => false,
      append() {}, after() {}, appendChild(child) { child.parentElement = this; return child; },
      showModal() { this.open = true; }, close() { this.open = false; },
      contains: () => false, querySelector: () => null, querySelectorAll: () => [],
    };
  };
  for (const match of html.matchAll(/id="([^"]+)"/g)) nodes.set(match[1], makeNode());
  const rendered = new Set([...appSource().matchAll(/id="([A-Za-z][\w-]*)"/g)].map((match) => match[1]));
  const generic = { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, scrollTo() {}, style: {} };
  const bridge = {
    getLibrary: async () => ({ files, hasMpv: true }),
    getSpace: async () => ({}),
    getJobs: async () => ({}),
  };
  const context = vm.createContext({
    navigator: { userAgent: "Windows" },
    document: {
      body: generic, addEventListener() {}, createElement: () => ({}),
      getElementById: (id) => {
        if (!nodes.has(id) && rendered.has(id)) nodes.set(id, makeNode());
        assert.ok(nodes.has(id), `Missing HTML element: ${id}`);
        return nodes.get(id);
      },
      querySelector: (selector) => (selector.startsWith("dialog[open]") ? null : generic), querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, queueMicrotask, URL, performance,
    Event: class { constructor(type) { this.type = type; } },
    window: {
      lumex: bridge, addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
  });
  for (const script of ["shows.js", "cloud-import.js", "tv-settings.js"]) {
    vm.runInContext(fs.readFileSync(path.join(rendererDir, script), "utf8"), context);
  }
  // A generated shelf, the way home-shelves-ui.js supplies them.
  context.window.LumexHomeShelves = {
    compute: (movies) => [{ id: "picks", title: "Picks", items: movies.slice(0, 2) }],
    applySynced: () => false,
  };
  loadAppModules(context);
  const source = fs.readFileSync(path.join(rendererDir, "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.indexOf("/* Boot */")) + `
    window.testApi = { loadLibrary, renderMovies, navigateBack, openMoviePage, movies: () => allMovies };
  })();`, context);
  return { api: context.window.testApi, list: nodes.get("movieList"), nodes, bridge };
}

test("Home renders Continue Watching, generated shelves and All Movies as markup", async () => {
  const progress = { positionSec: 1200, durationSec: 6000, watched: false, playCount: 1, lastPlayedAt: "2026-12-19T12:00:00.000Z" };
  const { api, list } = appFixture([
    { path: "Started.2024.mkv", name: "Started.2024.mkv", size: 1, isVideo: true, progress },
    { path: "Other.2023.mkv", name: "Other.2023.mkv", size: 2, isVideo: true },
  ]);
  await api.loadLibrary(false);
  api.renderMovies();
  assert.doesNotMatch(list.innerHTML, /\[object Object\]/);
  assert.match(list.innerHTML, /data-home-row="continue"/);
  assert.match(list.innerHTML, /data-home-row="shelf-picks"/);
  assert.match(list.innerHTML, /data-home-row="all"/);
  assert.match(list.innerHTML, /class="movie-card/);
});

test("library search shows one card per matching show, filters by kind, and Back from a show returns to it", async () => {
  const episode = (n) => ({ path: `Andor/S01E0${n}.mkv`, name: `Andor.S01E0${n}.mkv`, size: 1, isVideo: true,
    episode: { show: "Andor", showKey: "andor", showYear: "", season: 1, episode: n, episodeTitle: `Title ${n}`, source: "auto" } });
  const { api, list, nodes } = appFixture([
    episode(1), episode(2), { path: "Andor.Making.Of.2023.mkv", name: "Andor.Making.Of.2023.mkv", size: 2, isVideo: true },
  ]);
  const input = nodes.get("searchInput");
  const search = (text) => { input.value = text; input.dispatchEvent({ type: "input" }); };
  const pick = (type) => nodes.get("searchTypeFilter").dispatchEvent({ type: "click", target: { closest: () => ({ dataset: { searchType: type } }) } });
  const count = (pattern) => (list.innerHTML.match(pattern) || []).length;
  const shows = /data-show-key="andor"/g;
  const files = /data-idx="/g;
  await api.loadLibrary(false);

  search("andor");
  assert.equal(nodes.get("searchTypeFilter").hidden, false);
  assert.deepEqual([count(shows), count(files) > 0], [1, true]);
  assert.doesNotMatch(list.innerHTML, /Title 1/);
  pick("shows");
  assert.deepEqual([count(shows), count(files)], [1, 0]);
  pick("movies");
  assert.deepEqual([count(shows), count(files) > 0], [0, true]);
  search("zzz");
  assert.match(list.innerHTML, /No movies in your library match "zzz"/);

  search("andor");
  pick("shows");
  list.dispatchEvent({ type: "click", target: { closest: (s) => s === "[data-show-key]" ? { dataset: { showKey: "andor" } } : null } });
  assert.match(list.innerHTML, /class="show-page"/);
  assert.equal(input.value, "");
  search("making");
  assert.match(list.innerHTML, /Making/, "typing on a show page searches the library");
  search("");
  assert.match(list.innerHTML, /class="show-page"/);
  api.navigateBack();
  assert.equal(input.value, "andor");
  assert.equal(count(shows), 1);
});

test("an episode page leads with the episode, not the show, before and after the show's description arrives", async () => {
  const { api, nodes, bridge } = appFixture([{ path: "Andor/S01E06.mkv", name: "Andor.S01E06.mkv", size: 1, isVideo: true,
    episode: { show: "Andor", showKey: "andor", showYear: "", season: 1, episode: 6, episodeTitle: "The Eye", source: "auto" } }]);
  bridge.getShowDescription = async () => ({ originalTitle: "Andor", overview: "Series text", year: "2022", genres: [], cast: ["Diego Luna"], backdropUrls: [], details: {} });
  await api.loadLibrary(false);
  const movie = api.movies()[0];
  api.openMoviePage(movie);
  const html = () => nodes.get("moviePageContent").innerHTML;
  for (let i = 0; i < 2; i++) {
    assert.match(html(), /<h1 id="moviePageTitle" tabindex="-1">The Eye<\/h1>/);
    assert.match(html(), /data-page-action="open-show" data-show="andor"[^>]*>Andor<\/button> · S01E06/);
    await new Promise(setImmediate);
  }
  assert.match(html(), /Series text/);
  assert.match(html(), /About the show/);
  assert.equal(movie.originalTitle || "", "", "the show's name does not become the episode's");
});

/* commitLibraryList against a small DOM that understands the markup used below. */

function fakeElement(html, kind) {
  const el = {
    html, kind, parent: null, children: [], scrollLeft: 40,
    replaceWith(next) {
      const siblings = el.parent.children;
      siblings[siblings.indexOf(el)] = next;
      next.parent = el.parent;
      writes.push(next.html);
    },
    closest: (selector) => {
      for (let node = el; node; node = node.parent) if (selector === ".home-row-strip" && node.kind === "section") return node;
      return null;
    },
    querySelectorAll: () => el.children.flatMap((child) => (child.kind === "card" ? [child] : child.querySelectorAll())),
  };
  return el;
}
let writes = [];

function parse(html) {
  const sections = [...html.matchAll(/<section[^>]*>.*?<\/section>/gs)].map((m) => m[0]);
  const build = (markup) => {
    if (markup.startsWith("<section")) {
      const section = fakeElement(markup, "section");
      section.children = [...markup.matchAll(/<i [^>]*>.*?<\/i>/g)].map((m) => Object.assign(fakeElement(m[0], "card"), { parent: section }));
      return section;
    }
    return fakeElement(markup, "card");
  };
  return sections.length ? sections.map(build) : [...html.matchAll(/<i [^>]*>.*?<\/i>/g)].map((m) => build(m[0]));
}

function commitFixture() {
  const source = fs.readFileSync(path.join(rendererDir, "app.js"), "utf8").replace(/\r\n/g, "\n");
  const list = {
    children: [], querySelectorAll: () => [],
    set innerHTML(html) {
      writes.push(html);
      this.children = parse(html);
      for (const child of this.children) child.parent = this;
    },
  };
  const context = vm.createContext({
    document: {
      createElement: () => {
        const template = { content: { firstElementChild: null } };
        Object.defineProperty(template, "innerHTML", { set(html) { template.content.firstElementChild = parse(html)[0] || null; } });
        return template;
      },
    },
  });
  vm.runInContext(`let renderedLibraryViewKey = "home"; let libraryCommit = null;\n${
    source.slice(source.indexOf("/** `shell` is the unit's markup"), source.indexOf("/*\n * Background updates"))
  }\nthis.api = { libraryUnit, commitLibraryList, setView: (key) => { renderedLibraryViewKey = key; } };`, context);
  return { api: context.api, list };
}

const card = (idx, text, loaded = "") => `<i class="movie-card${loaded}" data-idx="${idx}">${text}</i>`;
function home(api, cw, all) {
  let idx = 0;
  return [
    api.libraryUnit('<section data-home-row="continue">', cw.map((text) => card(idx++, text)), "</section>"),
    api.libraryUnit('<section data-home-row="all">', all.map((text) => card(idx++, text)), "</section>"),
  ];
}

test("a background re-render replaces only the cards whose markup changed", () => {
  writes = [];
  const { api, list } = commitFixture();
  api.commitLibraryList(list, home(api, ["Started 20%", "Older 50%"], ["Started", "Older", "Other"]), "home");
  assert.equal(writes.length, 1, "first render writes the list once");
  const [continueRow, allRow] = list.children;
  const keptPoster = allRow.children[2];

  writes = [];
  api.commitLibraryList(list, home(api, ["Started 20%", "Older 50%"], ["Started", "Older", "Other"]), "home");
  assert.equal(writes.length, 0, "an unchanged render writes nothing");

  // The final progress save on close moves one movie's progress bar.
  writes = [];
  api.commitLibraryList(list, home(api, ["Started 35%", "Older 50%"], ["Started", "Older", "Other"]), "home");
  assert.equal(writes.length, 1, "only the changed card is replaced");
  assert.match(writes[0], /Started 35%/);
  assert.equal(list.children[0], continueRow, "the shelf element is kept");
  assert.equal(list.children[1], allRow, "the poster grid is kept");
  assert.equal(allRow.children[2], keptPoster, "unchanged posters keep their elements");
  assert.equal(continueRow.scrollLeft, 0, "a new first card shows the row from its start");
});

test("image load state alone does not replace a card", () => {
  writes = [];
  const { api, list } = commitFixture();
  api.commitLibraryList(list, [api.libraryUnit("", [card(0, "A"), card(1, "B")])], "grid");
  writes = [];
  api.commitLibraryList(list, [api.libraryUnit("", [card(0, "A", " is-loaded"), card(1, "B")])], "grid");
  assert.equal(writes.length, 0);
});

test("a different view or shelf layout falls back to one full write", () => {
  writes = [];
  const { api, list } = commitFixture();
  api.commitLibraryList(list, home(api, ["A"], ["A", "B"]), "home");
  writes = [];
  api.commitLibraryList(list, home(api, ["A", "B"], ["A", "B"]), "home");
  assert.equal(writes.length, 1, "a shelf that grows is written in full");
  assert.match(writes[0], /data-home-row="continue".*data-home-row="all"/s);
  writes = [];
  api.setView("favorites");
  api.commitLibraryList(list, home(api, ["A", "B"], ["A", "B"]), "home");
  assert.equal(writes.length, 1, "another view is written in full");
});
