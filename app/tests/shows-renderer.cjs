const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

/** Loads shows.js the way index.html does and builds it against a minimal app context. */
function load(movies, extra = {}) {
  const context = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer/shows.js"), "utf8"), context);
  const toasts = [];
  const resumePosition = (p) => (p && p.positionSec > 5 ? p.positionSec : 0);
  const app = {
    allMovies: movies,
    activeFilter: "all",
    activeFolder: null,
    movieFolders: {},
    selectedIdx: -1,
    setSelectedIdx() {},
    moviePage: null,
    lumex: {},
    ICONS: { chevronLeft: "", chevronRight: "" },
    $: () => null,
    escapeHtml: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    safeImageUrl: (u) => (typeof u === "string" && u.startsWith("https://") ? u : ""),
    imageLoadedClass: () => "",
    hasResumeTimestamp: (m) => resumePosition(m?.progress) > 0,
    resumePosition,
    formatDuration: (s) => `${Math.round(s / 60)} min`,
    navigateToView() {}, renderMovies() {}, updateStatsBar() {}, playMovie() {}, focusLivePlayback: () => false,
    showToast: (msg, tone, options) => toasts.push({ msg, options }), showUndoToast() {},
    currentMovie: (p) => movies.find((m) => m.path === p) || null,
    refreshCloudState() {}, loadLibrary() {}, folderMovies: () => movies,
    resolveDisplay: (m) => ({ title: m.episode?.episodeTitle || m.name }),
    ...extra,
  };
  return { shows: context.window.createLumexShows(app), toasts, app };
}

let n = 0;
function ep(show, season, episode, progress = null, extra = {}) {
  const key = show.toLowerCase();
  return {
    path: `${show}/S${season}E${episode}-${n++}.mkv`, name: `${show}.S${season}E${episode}.mkv`, isVideo: true, progress,
    episode: { show, showKey: extra.showKey || key, showYear: extra.showYear || "", season, episode, source: "auto" },
    ...extra.movie,
  };
}
// Values built inside the vm context have another realm's prototypes; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));
const next = (shows, show) => { const result = shows.nextEpisode(show); return result && { movie: result.movie, resume: result.resume }; };
const watched = (at) => ({ watched: true, positionSec: 0, lastPlayedAt: at });

test("episodes group into shows with seasons in order and specials last", () => {
  const movies = [
    ep("Lost", 2, 1), ep("Lost", 1, 2), ep("Lost", 0, 1), ep("Lost", 1, 1),
    ep("Doctor Who", 1, 1, null, { showKey: "doctor who|2005", showYear: "2005" }),
    ep("Doctor Who", 1, 2), // no year: joins the single yeared show of the same name
    { path: "Movie.mkv", name: "Movie.mkv", isVideo: true, episode: null },
    ep("Archived", 1, 1, null, { movie: { archived: true } }),
  ];
  const { shows } = load(movies);
  const grouped = shows.buildShows(movies);
  assert.deepEqual(plain([...grouped.keys()].sort()), ["doctor who|2005", "lost"]);
  const lost = grouped.get("lost");
  assert.deepEqual(plain(lost.episodes.map((m) => [m.episode.season, m.episode.episode])), [[1, 1], [1, 2], [2, 1], [0, 1]]);
  assert.deepEqual(plain(lost.seasons), [1, 2, 0]);
  assert.equal(grouped.get("doctor who|2005").episodes.length, 2);
});

test("next episode: resume first, then the one after the last played, never a special while regular ones remain", () => {
  const e1 = ep("Show", 1, 1, watched("2026-01-01"));
  const e2 = ep("Show", 1, 2, watched("2026-01-03"));
  const e3 = ep("Show", 1, 3);
  const sp = ep("Show", 0, 1);
  const e4 = ep("Show", 2, 1, { watched: false, positionSec: 600, durationSec: 2700, lastPlayedAt: "2026-01-02" });
  const movies = [e1, e2, e3, sp, e4];
  const { shows } = load(movies);
  const show = shows.buildShows(movies).get("show");
  assert.deepEqual(next(shows, show), { movie: e4, resume: true });
  e4.progress = null;
  shows.invalidate();
  assert.deepEqual(next(shows, shows.buildShows(movies).get("show")), { movie: e3, resume: false });
  e3.progress = watched("2026-01-04");
  e4.progress = watched("2026-01-05");
  shows.invalidate();
  assert.deepEqual(next(shows, shows.buildShows(movies).get("show")), { movie: sp, resume: false });
  sp.progress = watched("2026-01-06");
  shows.invalidate();
  assert.equal(shows.nextEpisode(shows.buildShows(movies).get("show")), null);
});

test("Continue Watching lists a show only while an episode is partway, and keeps movies with resume points", () => {
  const a1 = ep("Alpha", 1, 1, watched("2026-02-01T10:00:00Z"));
  const a2 = ep("Alpha", 1, 2);
  const b1 = ep("Beta", 1, 1);
  const movie = { path: "Film.mkv", name: "Film.mkv", isVideo: true, episode: null, progress: { positionSec: 300, lastPlayedAt: "2026-02-02" } };
  const movies = [a1, a2, b1, movie];
  const { shows } = load(movies);
  const paths = () => plain(shows.continueWatching(movies).map((m) => m.path).sort());
  assert.deepEqual(paths(), [movie.path], "a next episode nobody started is not listed");
  a2.progress = { watched: false, positionSec: 600, durationSec: 2700, lastPlayedAt: "2026-02-03" };
  shows.invalidate();
  assert.deepEqual(paths(), [a2.path, movie.path].sort());
  assert.equal(a2._continueAt, "2026-02-03");
  a2.progress = watched("2026-02-03");
  shows.invalidate();
  assert.deepEqual(paths(), [movie.path]);
});

test("the Home TV Shows shelf leads with shows that have a next episode, then unstarted, then finished", () => {
  const movies = [
    ep("Finished", 1, 1, watched("2026-05-01")),
    ep("Another New", 1, 1),
    ep("Older", 1, 1, watched("2026-03-01")), ep("Older", 1, 2),
    ep("Partway", 1, 1, { watched: false, positionSec: 600, durationSec: 2700, lastPlayedAt: "2026-04-01" }),
    ep("Brand New", 1, 1),
  ];
  const { shows } = load(movies);
  const keys = [...shows.homeRowHtml().matchAll(/data-show-key="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(keys, ["partway", "older", "another new", "brand new", "finished"]);
});

test("movie lists leave episodes to TV Shows except in folders, search, history and archived", () => {
  const { shows } = load([]);
  assert.equal(shows.listsEpisode("all", null, false), false);
  assert.equal(shows.listsEpisode("favorites", null, false), false);
  assert.equal(shows.listsEpisode("all", "folder-1", false), true);
  assert.equal(shows.listsEpisode("all", null, true), true);
  for (const filter of ["archived", "history", "continue"]) assert.equal(shows.listsEpisode(filter, null, false), true);
  assert.equal(shows.isShowView("shows"), true);
  assert.equal(shows.isShowView("show:lost"), true);
  assert.equal(shows.isShowView("all"), false);
});

test("Up Next is offered when an episode started here closes at its end, not during the credits", () => {
  const e1 = ep("Show", 1, 1, { watched: false, positionSec: 2000, lastPlayedAt: "2026-03-01" });
  const e2 = ep("Show", 1, 2);
  const other = ep("Other", 1, 1, { watched: false, positionSec: 100 });
  const movies = [e1, e2, other];
  const isPlaybackFinished = (pos, dur) => dur - pos <= Math.min(480, Math.max(5, dur * 0.06));
  const { shows, toasts } = load(movies, { isPlaybackFinished });
  const session = (path, positionSec) => ({ path, positionSec, durationSec: 2700, status: "playing" });
  // A player on another device (not launched here) never prompts.
  shows.onPlaybackSessions([session(other.path, 2690)]);
  shows.onPlaybackSessions([]);
  assert.equal(toasts.length, 0);
  shows.noteLaunch(e1.path);
  shows.onPlaybackSessions([session(e1.path, 2650)]);
  // The credits save marks it watched while the player is still open: no prompt yet.
  e1.progress = watched("2026-03-01");
  shows.onProgressPatch({ [e1.path]: e1.progress });
  assert.equal(toasts.length, 0);
  shows.onPlaybackSessions([]);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /^Up next: S01E02/);
  assert.equal(toasts[0].options.actionLabel, "Play");
  shows.onPlaybackSessions([]);
  assert.equal(toasts.length, 1, "one prompt per play");
  // Stopping halfway does not prompt.
  shows.noteLaunch(e2.path);
  shows.onPlaybackSessions([session(e2.path, 900)]);
  shows.onPlaybackSessions([]);
  assert.equal(toasts.length, 1);
});

test("without a player duration, Up Next waits for the final progress save", () => {
  const e1 = ep("Show", 1, 1);
  const e2 = ep("Show", 1, 2);
  const movies = [e1, e2];
  const { shows, toasts } = load(movies, { isPlaybackFinished: () => false });
  shows.noteLaunch(e1.path);
  shows.onPlaybackSessions([{ path: e1.path, positionSec: 10, durationSec: null }]);
  shows.onPlaybackSessions([]);
  assert.equal(toasts.length, 0);
  e1.progress = watched("2026-03-02");
  shows.onProgressPatch({ [e1.path]: e1.progress });
  assert.equal(toasts.length, 1);
});

test("episode titles and codes", () => {
  const { shows } = load([]);
  assert.equal(shows.episodeCode({ season: 1, episode: 2 }), "S01E02");
  assert.equal(shows.episodeCode({ season: 1, episode: 1, episodeEnd: 2 }), "S01E01–E02");
  assert.equal(shows.episodeCode({ season: 2024, episode: 315, airDate: "2024-03-15" }), "2024-03-15");
  assert.equal(shows.episodeDisplayTitle({ show: "Lost", season: 1, episode: 1, episodeTitle: "Pilot" }), "Lost – S01E01 – Pilot");
});

test("episode cards expose direct Resume and generic Play as separate actions", () => {
  const started = ep("Show", 1, 1, { positionSec: 600, durationSec: 2700 });
  const unstarted = ep("Show", 1, 2);
  const { shows } = load([started, unstarted], { activeFilter: "show:show" });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };

  shows.render(list);

  assert.match(list.innerHTML, /data-action="resume" data-idx="0" aria-label="Resume S01E01"/);
  assert.match(list.innerHTML, /data-action="play" data-idx="1" aria-label="Play S01E02"/);
});

test("the show page lists TMDB episodes the library lacks, without making them playable", async () => {
  const movies = [ep("Andor", 1, 1), ep("Andor", 1, 3, null, {}), ep("Andor", 1, 5)];
  movies[1].episode.episodeEnd = 4;
  const guide = [1, 2, 3, 4, 5].map((n) => ({ season: 1, episode: n, title: `Title ${n}`, airDate: "2022-09-21", runtime: 2400 }));
  guide.push({ season: 2, episode: 1, title: "<b>Later</b>", airDate: "2999-01-01", runtime: 0 });
  let renders = 0;
  const { shows } = load(movies, {
    activeFilter: "show:andor",
    lumex: { getShowEpisodes: async () => ({ episodes: guide }) },
    renderMovies: () => { renders++; },
    $: () => ({ querySelector: () => null }),
  });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };
  shows.render(list);
  assert.doesNotMatch(list.innerHTML, /is-missing/, "only files until the guide arrives");
  await new Promise(setImmediate);
  assert.ok(renders > 0);
  shows.render(list);
  const missing = list.innerHTML.match(/episode-card is-missing/g);
  assert.equal(missing.length, 1, "a multi-episode file covers its range");
  assert.match(list.innerHTML, /aria-label="S01E02 Title 2, Not downloaded"/);
  assert.match(list.innerHTML, /title="Season 1: 3 of 4 downloaded, 0 watched"/);
  assert.match(list.innerHTML, />Title 1</, "files without a title use TMDB's");
  assert.ok(list.innerHTML.indexOf("Title 1<") < list.innerHTML.indexOf("Title 2<") && list.innerHTML.indexOf("Title 2<") < list.innerHTML.indexOf("Title 5<"));
  assert.match(list.innerHTML, /data-action="play" data-idx="2" aria-label="Play S01E05"/, "indexes still count files only");

  shows.handleListClick({ target: { closest: (s) => s === "[data-show-season]" ? { dataset: { showSeason: "2" } } : null } });
  shows.render(list);
  assert.match(list.innerHTML, /S02E01 &#60;b&#62;Later&#60;\/b&#62;, Airs 2999-01-01/);
  assert.doesNotMatch(list.innerHTML, /season-watched|data-idx/);
});

test("episodes show TMDB's still, synopsis and runtime, and the show's artwork when there is no still", async () => {
  const movies = [ep("Andor", 1, 1), ep("Andor", 1, 2)];
  const guide = [1, 2, 3].map((n) => ({ season: 1, episode: n, title: `Title ${n}`, airDate: "2022-09-21", runtime: 2400,
    overview: `Plot <${n}>`, stillUrl: n === 2 ? "" : `https://image.tmdb.org/t/p/w500/still${n}.jpg` }));
  const { shows } = load(movies, {
    activeFilter: "show:andor",
    lumex: {
      getShowEpisodes: async () => ({ episodes: guide }),
      getShowDescription: async () => ({ logoUrl: "https://image.tmdb.org/t/p/w500/logo.png", backdropUrls: ["https://image.tmdb.org/t/p/w1280/hero.jpg"],
        cardBackdropUrl: "https://image.tmdb.org/t/p/w780/card.jpg", year: "2022", genres: ["Drama"] }),
    },
  });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };
  shows.render(list);
  await new Promise(setImmediate);
  shows.render(list);
  const cards = list.innerHTML.split('class="movie-card episode-card').slice(1);
  assert.deepEqual(cards.map((card) => /src="[^"]*\/([^"/]+)"/.exec(card)[1]), ["still1.jpg", "card.jpg", "still3.jpg"]);
  assert.match(cards[0], /Plot &#60;1&#62;/);
  assert.match(cards[0], /40 min/);
  assert.match(cards[2], /Not downloaded · 40 min/);
  assert.match(list.innerHTML, /show-logo[^>]*logo\.png/);
  assert.match(list.innerHTML, /<span>Andor<\/span><\/h2>/, "the title stays readable beside the logo");
  assert.doesNotMatch(list.innerHTML, /data-show-action="toggle-all"/, "short seasons stay on the shelf");
});

test("a long season can be opened out into a list and closed again", () => {
  const { shows } = load(Array.from({ length: 13 }, (_, i) => ep("Long", 1, i + 1)), {
    activeFilter: "show:long", $: () => ({ querySelector: () => null }),
  });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };
  const toggle = () => {
    shows.handleListClick({ target: { closest: (s) => s === "[data-show-action]" ? { dataset: { showAction: "toggle-all" } } : null } });
    shows.render(list);
  };
  shows.render(list);
  assert.match(list.innerHTML, /home-row-strip/);
  toggle();
  assert.match(list.innerHTML, /class="episode-list"/);
  assert.doesNotMatch(list.innerHTML, /home-row-strip/);
  toggle();
  assert.match(list.innerHTML, /home-row-strip/);
});

test("a TMDB show opens as a preview, can be added without files, and later takes in its episodes", async () => {
  const movies = [];
  const lookups = [];
  const { shows, app } = load(movies, {
    lumex: {
      getShowEpisodes: async (_title, _year, browseOnly) => {
        lookups.push(browseOnly);
        return { episodes: [{ season: 1, episode: 1, title: "Kassa", airDate: "2022-09-21", runtime: 0 }] };
      },
      setShowAdded: async (show, added) => ({ ok: true, shows: added ? [{ ...show, showKey: "andor|2022", addedAt: "2026-01-01" }] : [] }),
    },
  });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };
  const item = { kind: "show", id: 83867, showKey: "andor|2022", title: "Andor", year: "2022", posterUrl: "" };
  const act = async (action) => {
    shows.handleListClick({ target: { closest: (s) => s === "[data-show-action]" ? { dataset: { showAction: action } } : null } });
    await new Promise(setImmediate);
  };
  const render = async () => { shows.render(list); await new Promise(setImmediate); shows.render(list); };

  shows.openTmdbShow(item);
  app.activeFilter = "show:andor|2022";
  assert.equal(shows.hasView(app.activeFilter), true);
  await render();
  assert.match(list.innerHTML, /Add to TV Shows/);
  assert.match(list.innerHTML, /S01E01 Kassa, Not downloaded/);
  assert.equal(shows.buildShows().size, 0, "a preview is not in the library");

  await act("add-show");
  await render();
  assert.match(list.innerHTML, /Remove from TV Shows/);
  assert.doesNotMatch(list.innerHTML, /data-show-action="(?:continue|edit)"/);
  assert.deepEqual(lookups, [true, false], "only an added show's lookups are saved");
  assert.equal(shows.ownedShow(item).key, "andor|2022");
  assert.equal(shows.searchShows("and").length, 1);
  assert.match(shows.homeRowHtml(), /No episodes/);
  assert.equal(shows.continueWatching(movies).length, 0);

  movies.push(ep("Andor", 1, 1));
  shows.invalidate();
  assert.equal(shows.buildShows().size, 1, "files without a year join the added show");
  await render();
  assert.match(list.innerHTML, /data-show-action="continue"/);

  movies.length = 0;
  shows.invalidate();
  await act("remove-show");
  await render();
  assert.match(list.innerHTML, /Add to TV Shows/);
  assert.equal(shows.buildShows().size, 0);
});

test("a file named only by number gets TMDB's title, and real titles are kept", async () => {
  const movies = [ep("Andor", 1, 6), ep("Andor", 1, 7), ep("Andor", 1, 8)];
  movies[0].episode.episodeTitle = "Episode 6";
  movies[1].episode.episodeTitle = "My Own Title";
  const guide = [6, 7].map((n) => ({ season: 1, episode: n, title: n === 6 ? "The Eye" : "Announcement", airDate: "2022-10-12", runtime: 0 }));
  guide.push({ season: 1, episode: 8, title: "Episode 8", airDate: "", runtime: 0 });
  const { shows } = load(movies, { activeFilter: "show:andor", lumex: { getShowEpisodes: async () => ({ episodes: guide }) } });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };
  shows.render(list);
  await new Promise(setImmediate);
  shows.render(list);
  assert.deepEqual(movies.map((m) => m.episode.episodeTitle), ["The Eye", "My Own Title", undefined]);
  assert.equal(movies[0]._parsed.title, "The Eye");
});

test("a missing episode can be filled with a library file or one from this computer", async () => {
  const movies = [ep("Andor", 1, 1), { path: "odd-name.mkv", name: "odd-name.mkv", isVideo: true, episode: null }];
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, { id, dataset: {}, value: "", listeners: {}, open: false, focus() {},
      querySelectorAll: () => [], addEventListener(type, fn) { this.listeners[type] = fn; },
      showModal() { this.open = true; }, close() { this.open = false; } });
    return nodes.get(id);
  };
  const saved = [];
  let picked = ["C:/a.mkv", "C:/b.mkv"];
  const { shows } = load(movies, {
    $, activeFilter: "show:andor",
    lumex: {
      getShowEpisodes: async () => ({ episodes: [{ season: 1, episode: 2, title: "That Would Be Me", airDate: "2022-09-21", runtime: 0 }] }),
      setMediaClassification: async (entries) => { saved.push(...plain(entries)); return { ok: true }; },
      pickLocalFiles: async () => picked,
      addLocalMovies: async () => ({ ok: true, files: [{ path: "@local/a/a.mkv" }] }),
    },
  });
  shows.wire();
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };
  shows.render(list);
  await new Promise(setImmediate);
  shows.render(list);
  const open = () => shows.handleListClick({ target: { closest: (s) => s === "[data-show-action]"
    ? { dataset: { showAction: "add-file", season: "1", episode: "2" } } : null } });
  const media = { kind: "episode", show: "Andor", season: 1, episode: 2, episodeTitle: "That Would Be Me" };

  open();
  assert.equal($("episodeFileDialog").open, true);
  $("episodeFileSearch").value = "odd";
  $("episodeFileSearch").listeners.input();
  assert.match($("episodeFileChoices").innerHTML, /odd-name\.mkv/);
  $("episodeFileChoices").listeners.click({ target: { closest: () => ({ dataset: { fileChoice: "0" } }) } });
  await new Promise(setImmediate);
  assert.deepEqual(saved.splice(0), [{ path: "odd-name.mkv", media }]);
  assert.equal($("episodeFileDialog").open, false);

  open();
  $("episodeFilePickBtn").listeners.click();
  await new Promise(setImmediate);
  assert.match($("episodeFileError").textContent, /one file/);
  assert.equal(saved.length, 0);
  picked = ["C:/a.mkv"];
  $("episodeFilePickBtn").listeners.click();
  await new Promise(setImmediate);
  assert.deepEqual(saved, [{ path: "@local/a/a.mkv", media }]);
});

test("movie page and explicit Resume actions request direct playback while generic Play can prompt", () => {
  const nodes = new Map();
  const node = () => ({
    listeners: new Map(),
    addEventListener(type, handler) { this.listeners.set(type, handler); },
  });
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  const context = vm.createContext({ window: node(), document: node() });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer/app/movie-actions.js"), "utf8"), context);
  const launches = [];
  const movie = { path: "Movie.mkv", progress: { positionSec: 600 } };
  let playerOpen = false;
  const actions = context.window.LumexMovieActions.init({
    $,
    moviePage: { path: movie.path },
    moviePageMovie: () => movie,
    resumePosition: (progress) => progress?.positionSec || 0,
    focusLivePlayback: () => playerOpen,
    playMovie: (_, __, options) => launches.push(options?.resume),
  });
  const clickMoviePage = () => {
    const button = { dataset: { pageAction: "play" }, closest: () => null };
    $("moviePageContent").listeners.get("click")({
      target: { closest: (selector) => selector === "[data-page-action]" ? button : null },
    });
  };

  clickMoviePage();
  actions.runMovieAction("resume", movie);
  actions.runMovieAction("play", movie);
  playerOpen = true;
  clickMoviePage();
  playerOpen = false;
  movie.progress = null;
  clickMoviePage();

  assert.deepEqual(launches, [true, true, undefined, undefined]);
});

test("the search switch filters TMDB results by kind, hides owned shows and opens show pages", async () => {
  const nodes = new Map();
  const node = () => ({
    value: "", hidden: true, dataset: {}, innerHTML: "", listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector: () => null, querySelectorAll: () => [],
  });
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const context = vm.createContext({ window: {}, document: { getElementById: $ }, setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer/app/discover-search.js"), "utf8"), context);
  const opened = [];
  const hit = (id, title, extra) => ({ id, title, originalTitle: title, year: "2022", posterUrl: "", wellKnown: true, ...extra });
  const host = {
    $, ICONS: { film: "" }, escapeHtml: String, imageLoadedClass: () => "", safeImageUrl: () => "",
    LumexShows: {
      SHOW_FILTER: "shows", TV_ICON: "", isShowView: (f) => f === "shows",
      ownedShow: (item) => item.title === "Owned Show", openTmdbShow: (item) => opened.push(item.title),
    },
    lumex: {
      searchTmdbMovies: async () => ({ results: [hit(1, "Andor Movie")] }),
      searchTmdbShows: async () => ({ results: [hit(2, "Andor", { kind: "show" }), hit(3, "Owned Show", { kind: "show" })] }),
    },
    activeFilter: "all", activeFolder: null, allMovies: [], appInfo: { hasTmdbKey: true }, isLibrarySearch: () => true,
  };
  let search;
  host.renderMovies = () => search.syncDiscoverVisibility();
  search = context.window.LumexDiscoverSearch.init(host);
  const results = $("discoverResults");
  const titles = () => [...results.innerHTML.matchAll(/title="([^"]+) \(2022\)"/g)].map((m) => m[1]);
  const pick = (type) => $("searchTypeFilter").listeners.click({ target: { closest: () => ({ dataset: { searchType: type } }) } });

  $("searchInput").value = "andor";
  $("searchInput").listeners.input();
  await new Promise(setImmediate);
  assert.deepEqual(titles(), ["Andor", "Andor Movie"], "the exact title leads");
  pick("movies");
  assert.deepEqual(titles(), ["Andor Movie"]);
  pick("shows");
  assert.deepEqual(titles(), ["Andor"]);
  const index = /data-discover-index="(\d+)"/.exec(results.innerHTML)[1];
  results.listeners.click({ target: { closest: (s) => s.startsWith(".discover-card") ? { dataset: { discoverIndex: index } } : null } });
  assert.deepEqual(opened, ["Andor"]);
  $("searchInput").value = "";
  search.syncDiscoverVisibility();
  assert.equal(search.getSearchType(), "all", "clearing the search resets the switch");
});

test("an episode page is headed by the episode's name and learns it from TMDB when the file lacks one", async () => {
  const movie = ep("Andor", 1, 6);
  let renders = 0;
  const { shows } = load([movie], {
    moviePage: { path: movie.path }, renderMovies: () => { renders++; },
    lumex: { getShowEpisodes: async () => ({ episodes: [{ season: 1, episode: 6, title: "The Eye", airDate: "2022-10-12", runtime: 0 }] }) },
  });
  assert.deepEqual(plain(shows.episodeHeading(movie)), { title: "Episode 6", show: "Andor", code: "S01E06", showKey: "andor" });
  await new Promise(setImmediate);
  assert.equal(renders, 1);
  assert.equal(shows.episodeHeading(movie).title, "The Eye");
  movie.override = { title: "Mine" };
  assert.equal(shows.episodeHeading(movie).title, "Mine");
});
