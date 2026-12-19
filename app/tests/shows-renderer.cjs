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
    ...extra,
  };
  return { shows: context.window.createLumexShows(app), toasts };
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

test("Continue Watching has one entry per started show and keeps movies with resume points", () => {
  const a1 = ep("Alpha", 1, 1, watched("2026-02-01T10:00:00Z"));
  const a2 = ep("Alpha", 1, 2);
  const b1 = ep("Beta", 1, 1); // never started: not in Continue Watching
  const movie = { path: "Film.mkv", name: "Film.mkv", isVideo: true, episode: null, progress: { positionSec: 300, lastPlayedAt: "2026-02-02" } };
  const movies = [a1, a2, b1, movie];
  const { shows } = load(movies);
  const items = shows.continueWatching(movies);
  assert.deepEqual(plain(items.map((m) => m.path).sort()), [a2.path, movie.path].sort());
  assert.equal(a2._upNext, true);
  assert.equal(a2._continueAt, "2026-02-01T10:00:00Z");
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

test("episode rows expose direct Resume and generic Play as separate actions", () => {
  const started = ep("Show", 1, 1, { positionSec: 600, durationSec: 2700 });
  const unstarted = ep("Show", 1, 2);
  const { shows } = load([started, unstarted], { activeFilter: "show:show" });
  const list = { classList: { add() {}, remove() {} }, innerHTML: "" };

  shows.render(list);

  assert.match(list.innerHTML, /data-action="resume" data-idx="0" aria-label="Resume S01E01"/);
  assert.match(list.innerHTML, /data-action="play" data-idx="1" aria-label="Play S01E02"/);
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
