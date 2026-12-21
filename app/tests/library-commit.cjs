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
      value: "", open: false, checked: false, style: {}, dataset: {}, textContent: "", innerHTML: "",
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, on = !classes.has(name)) => on ? classes.add(name) : classes.delete(name),
      },
      addEventListener() {}, setAttribute() {}, focus() {}, select() {},
      append() {}, after() {}, appendChild(child) { child.parentElement = this; return child; },
      showModal() { this.open = true; }, close() { this.open = false; },
      contains: () => false, querySelector: () => null, querySelectorAll: () => [],
    };
  };
  for (const match of html.matchAll(/id="([^"]+)"/g)) nodes.set(match[1], makeNode());
  const rendered = new Set([...appSource().matchAll(/id="([A-Za-z][\w-]*)"/g)].map((match) => match[1]));
  const generic = { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, style: {} };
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
      querySelector: () => generic, querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, queueMicrotask, URL,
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
    window.testApi = { loadLibrary, renderMovies };
  })();`, context);
  return { api: context.window.testApi, list: nodes.get("movieList") };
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
