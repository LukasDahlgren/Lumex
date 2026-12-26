const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

process.env.TMDB_API_KEY = "fixture-tmdb-test-key";

const distDir = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "..", "dist");
const config = require(path.join(distDir, "main", "config"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-discover-test-"));
let testIdx = 0;
let dataDir = path.join(root, "run-0");

config.getDataDir = () => dataDir;
config.getLibraryCachePath = () => path.join(dataDir, "library-cache.json");
config.getLocalLibraryPath = () => path.join(dataDir, "local-library.json");
config.getMetaCachePath = () => path.join(dataDir, "media-cache.json");
config.getPosterCachePath = () => path.join(dataDir, "poster-cache.json");
config.getDescriptionCachePath = () => path.join(dataDir, "movie-description-cache.json");
config.getOverridesPath = () => path.join(dataDir, "media-overrides.json");
config.getDiscoverCachePath = () => path.join(dataDir, "discover-cache.json");
config.getWatchlistPath = () => path.join(dataDir, "watchlist.json");
config.getDiscoverFeedbackPath = () => path.join(dataDir, "discover-feedback.json");
config.getDiscoverSettingsPath = () => path.join(dataDir, "discover-settings.json");

const recs = require(path.join(distDir, "main", "recommendations"));
const discoverCache = require(path.join(distDir, "main", "discover-cache"));
const watchlistStore = require(path.join(distDir, "main", "watchlist-store"));
const discover = require(path.join(distDir, "main", "discover"));
const store = require(path.join(distDir, "main", "store"));
const media = require(path.join(distDir, "main", "media"));
const tmdbClient = require(path.join(distDir, "main", "tmdb-client"));
const syncEvents = require(path.join(distDir, "main", "sync-events"));
const { SyncEngine } = require(path.join(distDir, "main", "sync-engine"));

test.beforeEach(() => {
  testIdx += 1;
  dataDir = path.join(root, `run-${testIdx}`);
  fs.mkdirSync(dataDir, { recursive: true });
  syncEvents.setSyncSink(null);
  discoverCache.resetDiscoverCacheMemory();
  tmdbClient.clearTmdbResponseCache();
  store.loadAllCaches();
  watchlistStore.loadWatchlistState();
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Pure taste profile weighting
// ---------------------------------------------------------------------------
test("taste profile weights favorites, rewatches, completed, recency, abandoned, archived, and never-started", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const recentIso = "2026-11-30T00:00:00Z";
  const oldIso = "2025-01-01T00:00:00Z";

  const fav = recs.computeLibraryMovieWeight({
    path: "Fav.mkv", title: "Fav", year: "2020", tmdbId: 1, favorite: true,
    progress: { positionSec: 0, durationSec: 7200, watched: true, playCount: 1, lastPlayedAt: recentIso },
  }, now);
  const rewatched = recs.computeLibraryMovieWeight({
    path: "Rewatch.mkv", title: "Rewatch", year: "2019", tmdbId: 2,
    progress: { positionSec: 0, durationSec: 7200, watched: true, playCount: 3, lastPlayedAt: oldIso },
  }, now);
  const completedByRatio = recs.computeLibraryMovieWeight({
    path: "Completed.mkv", title: "Completed", year: "2018", tmdbId: 3,
    progress: { positionSec: 6600, durationSec: 7200, watched: false, playCount: 1, lastPlayedAt: recentIso },
  }, now);
  const completedOld = recs.computeLibraryMovieWeight({
    path: "CompletedOld.mkv", title: "Completed Old", year: "2018", tmdbId: 4,
    progress: { positionSec: 6600, durationSec: 7200, watched: false, playCount: 1, lastPlayedAt: oldIso },
  }, now);
  const abandoned = recs.computeLibraryMovieWeight({
    path: "Abandoned.mkv", title: "Abandoned", year: "2021", tmdbId: 5,
    progress: { positionSec: 600, durationSec: 7200, watched: false, playCount: 1, lastPlayedAt: recentIso },
  }, now);
  const archived = recs.computeLibraryMovieWeight({
    path: "Archived.mkv", title: "Archived", year: "2015", tmdbId: 6, archived: true,
    progress: null,
  }, now);
  const neverStarted = recs.computeLibraryMovieWeight({
    path: "Unwatched.mkv", title: "Unwatched", year: "2022", tmdbId: 7,
    progress: null,
  }, now);

  assert.equal(neverStarted.weight, 0, "never-started must be neutral");
  assert.ok(completedByRatio.completed && completedByRatio.weight > 0, "91.6% watched counts as completed");
  assert.ok(completedByRatio.weight > completedOld.weight, "recent plays receive a small recency boost");
  assert.ok(fav.weight > completedByRatio.weight, "favorites outrank plain completed movies");
  assert.ok(rewatched.rewatched && rewatched.weight > completedOld.weight, "rewatched movies outrank single completions");
  assert.ok(abandoned.abandoned && abandoned.weight < 0, "abandoned early (<20% after starting) is negative");
  assert.ok(archived.weight < 0, "archived is negative");
});

test("taste profile incorporates external seen-and-liked as positive and dismissed as negative", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const profile = recs.buildTasteProfile([], {
    seen: {
      "101": { tmdbId: 101, kind: "seen", liked: true, title: "Arrival", year: "2016", posterUrl: "", updatedAt: "2026-11-28T00:00:00Z" },
      "102": { tmdbId: 102, kind: "seen", liked: false, title: "Meh Film", year: "2017", posterUrl: "", updatedAt: "2026-11-28T00:00:00Z" },
    },
    dismissed: {
      "103": { tmdbId: 103, kind: "dismissed", liked: false, title: "Not For Me", year: "2018", posterUrl: "", updatedAt: "2026-11-28T00:00:00Z" },
    },
  }, now);

  assert.deepEqual(profile.positiveSeeds.map((s) => s.tmdbId), [101]);
  assert.deepEqual(profile.negativeSeeds.map((s) => s.tmdbId), [103]);
  assert.ok(profile.positiveSeeds[0].weight >= recs.RECOMMENDATION_CONFIG.WEIGHT_SEEN_LIKED);
  assert.equal(profile.negativeSeeds[0].weight, recs.RECOMMENDATION_CONFIG.WEIGHT_DISMISSED);
});

// ---------------------------------------------------------------------------
// 2. Convergence scoring, metadata re-rank, quality floor, exclusions, explanations
// ---------------------------------------------------------------------------
function cand(overrides) {
  return {
    id: 500,
    title: "Candidate",
    originalTitle: "Candidate",
    year: "2020",
    posterUrl: "https://image.tmdb.org/t/p/w342/cand.jpg",
    backdropUrl: "",
    overview: "Overview",
    voteAverage: 7.5,
    voteCount: 1000,
    genreIds: [878],
    popularity: 40,
    mediaType: "movie",
    ...overrides,
  };
}

test("convergence across multiple seeds wins and carries explanation seeds", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const library = [
    { path: "Dune.mkv", title: "Dune", year: "2021", tmdbId: 10, favorite: true, genres: ["Science Fiction", "Drama"] },
    { path: "Arrival.mkv", title: "Arrival", year: "2016", tmdbId: 11, progress: { positionSec: 0, durationSec: 7000, watched: true, playCount: 1 }, genres: ["Science Fiction"] },
    { path: "Bad.mkv", title: "Bad Movie", year: "2015", tmdbId: 12, archived: true },
  ];
  const profile = recs.buildTasteProfile(library, { dismissed: {}, seen: {} }, now);

  const converged = cand({ id: 900, title: "Blade Runner 2049", year: "2017", genreIds: [878, 18] });
  const singleSeed = cand({ id: 901, title: "Single Seed Pick", year: "2019", genreIds: [35] });
  const penalized = cand({ id: 902, title: "Penalized Pick", year: "2018", genreIds: [878] });

  const results = recs.scoreRecommendations({
    profile,
    candidatesBySeed: new Map([
      [10, [converged, singleSeed]],
      [11, [converged, penalized]],
      [12, [penalized]],
    ]),
    libraryMovies: library,
  });

  assert.equal(results[0].tmdbId, 900, "movie recommended by both Dune and Arrival must rank first");
  assert.equal(results[0].explanation, "Because you watched Dune and Arrival");
  assert.deepEqual(results[0].seedReasons.map((r) => r.title), ["Dune", "Arrival"]);
  assert.ok(results[0].score > results[1].score);

  const penalizedOut = results.find((r) => r.tmdbId === 902);
  assert.ok(penalizedOut, "candidate with positive > penalty remains eligible");
  assert.ok(penalizedOut.score < results.find((r) => r.tmdbId === 901).score, "negative seed reduces score");
});

test("quality floor, movies-only filter, and exclusions (owned by TMDB ID or title+year, dismissed, seen)", () => {
  const profile = recs.buildTasteProfile([
    { path: "Seed.mkv", title: "Interstellar", year: "2014", tmdbId: 157336, favorite: true },
  ]);

  const libraryMovies = [
    { path: "Seed.mkv", title: "Interstellar", year: "2014", tmdbId: 157336 },
    { path: "OwnedById.mkv", title: "Different Filename", year: "2010", tmdbId: 27205 },
    { path: "OwnedByTitle.mkv", title: "Amélie", year: "2001", tmdbId: null },
  ];
  const feedback = {
    dismissed: { "701": { tmdbId: 701, kind: "dismissed", liked: false, title: "Dismissed", year: "2020", posterUrl: "", updatedAt: "2026-11-01T00:00:00Z" } },
    seen: { "702": { tmdbId: 702, kind: "seen", liked: false, title: "Seen", year: "2020", posterUrl: "", updatedAt: "2026-11-01T00:00:00Z" } },
  };

  const results = recs.scoreRecommendations({
    profile,
    candidatesBySeed: new Map([[157336, [
      cand({ id: 27205, title: "Inception", year: "2010" }),                     // excluded: owned by TMDB ID
      cand({ id: 194, title: "Amelie", year: "2002" }),                          // excluded: owned by title+year (±1)
      cand({ id: 701, title: "Dismissed", year: "2020" }),                       // excluded: dismissed
      cand({ id: 702, title: "Seen", year: "2020" }),                            // excluded: seen
      cand({ id: 703, title: "Low Rating", voteAverage: 6.4, voteCount: 500 }),  // excluded: voteAverage < 6.5
      cand({ id: 704, title: "Few Votes", voteAverage: 8.5, voteCount: 149 }),   // excluded: voteCount < 150
      cand({ id: 705, title: "TV Show", mediaType: "tv" }),                      // excluded: non-movie
      cand({ id: 706, title: "Edge Pass", voteAverage: 6.5, voteCount: 150 }),   // passes!
    ]]]),
    libraryMovies,
    feedback,
  });

  assert.deepEqual(results.map((r) => r.tmdbId), [706]);
  assert.equal(results[0].explanation, "Because you watched Interstellar");
});

test("metadata overlap lightly re-ranks tied candidates when cached details exist", () => {
  const profile = recs.buildTasteProfile([
    {
      path: "Dune.mkv", title: "Dune", year: "2021", tmdbId: 10, favorite: true,
      genres: ["Science Fiction"], directors: ["Denis Villeneuve"], cast: ["Timothée Chalamet"],
    },
  ]);
  const a = cand({ id: 801, title: "Plain Pick", genreIds: [35], voteAverage: 7.5, voteCount: 500 });
  const b = cand({ id: 802, title: "Director Match", genreIds: [878], voteAverage: 7.5, voteCount: 500 });

  const results = recs.scoreRecommendations({
    profile,
    candidatesBySeed: new Map([[10, [a, b]]]),
    libraryMovies: [],
    candidateMetadata: new Map([[802, { genres: ["Science Fiction"], directors: ["Denis Villeneuve"], cast: [] }]]),
  });
  assert.equal(results[0].tmdbId, 802);
  assert.ok(results[0].score > results[1].score);
});

// ---------------------------------------------------------------------------
// 3. Watchlist <-> library matching & local persistence
// ---------------------------------------------------------------------------
test("watchlist matches library movies by TMDB ID, title+year fallback, and libraryPath and updates on sync", () => {
  const items = [
    watchlistStore.addToWatchlist({ tmdbId: 27205, title: "Inception", year: "2010", posterUrl: "", rating: 8.4 }),
    watchlistStore.addToWatchlist({ tmdbId: 194, title: "Amélie", year: "2001", posterUrl: "", rating: 7.9 }),
    watchlistStore.addToWatchlist({ tmdbId: 999999, title: "Not Owned Yet", year: "2024", posterUrl: "", rating: 7.2 }),
  ];

  // Initially empty library
  let matched = recs.matchWatchlistWithLibrary(items, []);
  assert.ok(matched.every((m) => !m.inLibrary && m.matchedLibraryPath === null));

  // Library sync adds Inception (matched by TMDB ID) and Amelie (matched by normalized title+year)
  matched = recs.matchWatchlistWithLibrary(items, [
    { path: "Sci-Fi/Inception.mkv", title: "Custom Title", year: "2010", tmdbId: 27205 },
    { path: "Drama/Amelie.2001.mkv", title: "Amelie", year: "2001", tmdbId: null },
  ]);
  assert.equal(matched.find((m) => m.tmdbId === 27205).inLibrary, true);
  assert.equal(matched.find((m) => m.tmdbId === 27205).matchedLibraryPath, "Sci-Fi/Inception.mkv");
  assert.equal(matched.find((m) => m.tmdbId === 194).inLibrary, true);
  assert.equal(matched.find((m) => m.tmdbId === 194).matchedLibraryPath, "Drama/Amelie.2001.mkv");
  assert.equal(matched.find((m) => m.tmdbId === 999999).inLibrary, false);
});

test("the library matcher agrees with checking every movie in turn", () => {
  // The straightforward version of the rule, kept as the reference.
  const compact = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/&/g, "and").replace(/[^\p{L}\p{N}]+/gu, "");
  const yearOf = (value) => (/^\d{4}$/.test(value || "") ? Number(value) : 0);
  const reference = (target, movies) => movies.find((m) => target.libraryPath && m.path === target.libraryPath)
    || movies.find((m) => target.tmdbId && m.tmdbId === target.tmdbId)
    || movies.find((m) => {
      const wanted = [target.title, target.originalTitle].map(compact).filter(Boolean);
      const [a, b] = [yearOf(target.year), yearOf(m.year)];
      return [m.title, m.originalTitle].map(compact).some((key) => key && wanted.includes(key))
        && (!a || !b || Math.abs(a - b) <= 1);
    }) || null;

  const titles = ["Amélie", "Amelie", "Fast & Furious", "Fast and Furious", "千と千尋の神隠し", "Spirited Away", "Dune", "DUNE!",
    "...", "", undefined, "2001: A Space Odyssey", "Солярис", "Solaris"];
  const years = ["1971", "1972", "1973", "1984", "2021", "", "0000", "19xx", undefined];
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  const ids = [null, undefined, 1, 2, 3, 4, 5];
  let found = 0;
  for (let round = 0; round < 60; round += 1) {
    const movies = Array.from({ length: 1 + round % 20 }, (_, i) => ({
      path: `m${i}.mkv`, title: pick(titles), originalTitle: pick(titles), year: pick(years), tmdbId: pick(ids),
    }));
    const match = recs.createLibraryMatcher(movies);
    for (let i = 0; i < 80; i += 1) {
      const target = {
        title: pick(titles), originalTitle: pick(titles), year: pick(years), tmdbId: pick([...ids, 99]),
        libraryPath: pick([null, undefined, null, "m3.mkv", "gone.mkv"]),
      };
      const expected = reference(target, movies);
      if (expected) found += 1;
      assert.equal(match(target), expected, JSON.stringify({ target, movies }));
    }
  }
  assert.ok(found > 500 && found < 4800, "the cases cover both matches and misses");
});

test("watchlist supports notes, custom reorder, persistence across reload, and local-only path privacy", () => {
  const first = watchlistStore.addToWatchlist({ tmdbId: 11, title: "Star Wars", year: "1977", posterUrl: "", note: "Watch in 4K HDR" });
  const second = watchlistStore.addToWatchlist({ tmdbId: 12, title: "Finding Nemo", year: "2003", posterUrl: "" });
  const localOnly = watchlistStore.addToWatchlist({ libraryPath: "@local/abc123/HomeVideo.mkv", title: "Home Video", year: "" });

  assert.equal(watchlistStore.isSyncableWatchlistItem(first), true);
  assert.equal(watchlistStore.isSyncableWatchlistItem(localOnly), false, "@local entries never sync to cloud");

  watchlistStore.reorderWatchlist([second.id, first.id, localOnly.id]);

  // Reload from disk
  watchlistStore.loadWatchlistState();
  const reloaded = watchlistStore.getWatchlistItems();
  assert.deepEqual(reloaded.map((i) => i.id), [second.id, first.id, localOnly.id]);
  assert.equal(reloaded.find((i) => i.id === first.id).note, "Watch in 4K HDR");

  watchlistStore.removeFromWatchlist(second.id);
  watchlistStore.loadWatchlistState();
  assert.equal(watchlistStore.getWatchlistItems().some((i) => i.id === second.id), false);
});

// ---------------------------------------------------------------------------
// 4. Privacy opt-in, mocked TMDB caching, offline resilience, rate limit, watch providers
// ---------------------------------------------------------------------------
test("Discover is opt-in by default and makes zero TMDB requests until enabled; caches on disk and works offline", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.pathname === "/3/movie/10/recommendations") {
      return Response.json({
        results: [
          {
            id: 555,
            title: "Cached Pick",
            original_title: "Cached Pick",
            release_date: "2021-06-01",
            poster_path: "/pick.jpg",
            backdrop_path: "/bg.jpg",
            overview: "A great sci-fi movie.",
            vote_average: 7.8,
            vote_count: 800,
            genre_ids: [878],
            popularity: 30,
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });

  // Seed a positive external feedback item so we have a seed with TMDB ID 10
  watchlistStore.setDiscoverFeedback({ tmdbId: 10, kind: "seen", liked: true, title: "Dune", year: "2021" });

  // Default: Discover is OFF -> 0 network calls
  const disabled = await discover.getDiscoverSuggestions();
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.suggestions, []);
  assert.deepEqual(requests, [], "must not call TMDB while Discover is disabled");

  // Enable Discover
  watchlistStore.updateDiscoverSettings({ enabled: true });
  const live = await discover.getDiscoverSuggestions();
  assert.equal(live.enabled, true);
  assert.equal(live.suggestions.length, 1);
  assert.equal(live.suggestions[0].tmdbId, 555);
  assert.equal(live.suggestions[0].explanation, "Because you watched Dune");
  assert.deepEqual(requests, ["/3/movie/10/recommendations"]);

  // Second call uses persistent disk cache even after clearing in-memory caches
  discoverCache.resetDiscoverCacheMemory();
  tmdbClient.clearTmdbResponseCache();
  const cached = await discover.getDiscoverSuggestions();
  assert.equal(cached.fromCache, true);
  assert.equal(cached.suggestions.length, 1);
  assert.deepEqual(requests, ["/3/movie/10/recommendations"], "second call must hit on-disk cache");

  // A burst of new entries is saved once, by the timer or on quit.
  const writes = t.mock.method(fs, "renameSync");
  for (let id = 1; id <= 20; id += 1) discoverCache.writeCachedTmdbId(`burst-${id}`, id);
  assert.equal(writes.mock.callCount(), 0);
  discoverCache.flushDiscoverCache();
  discoverCache.flushDiscoverCache();
  assert.equal(writes.mock.callCount(), 1);
  writes.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(config.getDiscoverCachePath(), "utf8")).tmdbIds["burst-20"].tmdbId, 20);

  // Offline fallback: force stale cache and fail fetch
  const cacheFile = config.getDiscoverCachePath();
  const rawCache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  rawCache.recommendations["10"].fetchedAt = Date.now() - 30 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(cacheFile, JSON.stringify(rawCache));
  discoverCache.resetDiscoverCacheMemory();
  tmdbClient.clearTmdbResponseCache();

  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network down"); });

  const offlineRes = await discover.getDiscoverSuggestions();
  assert.equal(offlineRes.offline, true);
  assert.equal(offlineRes.suggestions.length, 1, "offline mode serves stale cached recommendations");
  assert.equal(offlineRes.suggestions[0].tmdbId, 555);
});

test("Discover handles TMDB 429 rate limits gracefully without failing", async (t) => {
  watchlistStore.setDiscoverFeedback({ tmdbId: 20, kind: "seen", liked: true, title: "Seed A", year: "2020" });
  watchlistStore.updateDiscoverSettings({ enabled: true });
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429, headers: { "Retry-After": "10" } }));

  const res = await discover.getDiscoverSuggestions();
  assert.equal(res.enabled, true);
  assert.equal(res.rateLimited, true);
  assert.deepEqual(res.suggestions, []);
});

// ---------------------------------------------------------------------------
// 5. SyncEngine backward compatibility & watchlist migration
// ---------------------------------------------------------------------------
test("SyncEngine tolerates older servers without watchlist/discover domains and flushes once server upgrades", async () => {
  const outboxPath = path.join(dataDir, "sync-outbox.json");
  // Simulate an existing client upgraded from an older version (migrated: true, no watchlistMigrated yet)
  fs.writeFileSync(outboxPath, JSON.stringify({ version: 1, migrated: true, pending: [] }));

  watchlistStore.addToWatchlist({ tmdbId: 27205, title: "Inception", year: "2010", posterUrl: "" });
  watchlistStore.setDiscoverFeedback({ tmdbId: 550, kind: "dismissed", liked: false, title: "Fight Club", year: "1999" });

  let serverUpgraded = false;
  const receivedOps = [];
  const appliedStates = [];

  const legacyState = {
    library: { version: 1, remote: "movies-crypt:", syncedAt: null, seededFromMeta: false, space: null, files: [] },
    overrides: {},
    meta: {},
    posters: {},
    preferences: {},
    progress: {},
    history: [],
    folders: {},
  };

  const engine = new SyncEngine({
    filename: outboxPath,
    url: "http://127.0.0.1:9999",
    token: "test-token",
    bootstrap: () => ({}),
    watchlistBootstrap: () => watchlistStore.getWatchlistSyncBootstrap(),
    apply: (st) => {
      appliedStates.push(st);
      if (st.watchlist) watchlistStore.applySyncedWatchlist(st.watchlist);
      if (st.discover) watchlistStore.applySyncedDiscoverFeedback(st.discover);
    },
    request: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.includeWatchlist, true);
      for (const op of body.operations) receivedOps.push(op.endpoint);
      if (!serverUpgraded) {
        // Older server rejects unknown watchlist/discover endpoints and omits those domains
        if (body.operations.some((op) => op.endpoint.startsWith("/api/watchlist/") || op.endpoint.startsWith("/api/discover/"))) {
          return { ok: false, status: 400, json: async () => ({ detail: "Invalid sync operation" }) };
        }
        return {
          ok: true,
          json: async () => ({
            acknowledged: body.operations.map((op) => op.id),
            state: legacyState,
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          acknowledged: body.operations.map((op) => op.id),
          state: {
            ...legacyState,
            watchlist: { items: watchlistStore.getWatchlistSyncBootstrap().watchlist },
            discover: watchlistStore.getWatchlistSyncBootstrap().discover,
          },
        }),
      };
    },
  });

  // Step 1: Queue an additional watchlist edit while connected to an OLD server.
  engine.enqueue("/api/watchlist/upsert", { id: "tmdb:157336", tmdbId: 157336, title: "Interstellar", updatedAt: "2026-12-01T00:00:00Z" });
  await engine.flush();
  assert.equal(engine.getStatus().connected, true, "old server exchange must succeed without 400");
  assert.equal(receivedOps.length, 0, "watchlist ops must not be sent to an un-upgraded server");
  assert.equal(engine.getStatus().pending, 2, "migration + upsert stay safely persisted in outbox");

  // Step 2: Server upgrades -> first exchange detects support, next flushes queued watchlist ops!
  serverUpgraded = true;
  await engine.flush(); // detects server support
  await engine.flush(); // sends queued /api/watchlist/migrate and /api/watchlist/upsert
  assert.deepEqual(receivedOps, ["/api/watchlist/migrate", "/api/watchlist/upsert"]);
  assert.equal(engine.getStatus().pending, 0, "all watchlist ops acknowledged after server upgrade");
  assert.ok(appliedStates.some((st) => st.watchlist && st.discover));
  engine.stop();
});

// ---------------------------------------------------------------------------
// Movie page "More like this"
// ---------------------------------------------------------------------------
function similarCandidate(id, title, extra = {}) {
  return {
    id, title, originalTitle: title, year: "2015", posterUrl: "", backdropUrl: "", overview: "",
    voteAverage: 7.2, voteCount: 2000, genreIds: [18], popularity: 10, mediaType: "movie", ...extra,
  };
}

test("rankSimilarMovies favors movies in both lists and near the top, marks owned, and filters dismissed, unreleased, and weak picks", () => {
  const recommendations = [
    similarCandidate(1, "Top Pick"),
    similarCandidate(2, "Owned Movie"),
    similarCandidate(3, "Both Lists"),
    similarCandidate(4, "Upcoming", { year: "2031" }),
    similarCandidate(7, "Dismissed"),
    similarCandidate(99, "The Seed Itself"),
    similarCandidate(5, "Weak", { voteAverage: 5.4 }),
    similarCandidate(6, "Obscure", { voteCount: 40 }),
  ];
  const similar = [similarCandidate(3, "Both Lists"), similarCandidate(8, "Similar Only")];
  const ranked = recs.rankSimilarMovies({
    seedTmdbId: 99,
    recommendations,
    similar,
    libraryMovies: [{ path: "Owned Movie (2015).mkv", tmdbId: null, title: "Owned Movie", year: "2015" }],
    feedback: { dismissed: { 7: { tmdbId: 7, title: "Dismissed", year: "2015", updatedAt: "" } }, seen: {} },
    currentYear: 2026,
  });
  assert.deepEqual(ranked.map((s) => s.title), ["Both Lists", "Top Pick", "Owned Movie", "Similar Only"]);
  const owned = ranked.find((s) => s.title === "Owned Movie");
  assert.equal(owned.inLibrary, true);
  assert.equal(owned.libraryPath, "Owned Movie (2015).mkv");
  assert.equal(ranked.find((s) => s.title === "Top Pick").inLibrary, undefined);
});

test("rankSimilarMovies relaxes the quality floor for strong matches only", () => {
  const ranked = recs.rankSimilarMovies({
    seedTmdbId: 99,
    recommendations: [
      similarCandidate(1, "Weak But Top", { voteAverage: 5.6, voteCount: 60 }),
      similarCandidate(2, "Filler A"), similarCandidate(3, "Filler B"), similarCandidate(4, "Filler C"),
      similarCandidate(5, "Filler D"),
      similarCandidate(6, "Weak And Low", { voteAverage: 5.6, voteCount: 60 }),
      similarCandidate(7, "Weak In Both", { voteAverage: 5.2, voteCount: 45 }),
      similarCandidate(8, "Too Weak Even In Both", { voteAverage: 4.5, voteCount: 2000 }),
    ],
    similar: [similarCandidate(7, "Weak In Both", { voteAverage: 5.2, voteCount: 45 }), similarCandidate(8, "Too Weak Even In Both", { voteAverage: 4.5, voteCount: 2000 })],
    libraryMovies: [],
    currentYear: 2026,
  });
  const titles = ranked.map((s) => s.title);
  assert.ok(titles.includes("Weak But Top"));
  assert.ok(titles.includes("Weak In Both"));
  assert.ok(!titles.includes("Weak And Low"));
  assert.ok(!titles.includes("Too Weak Even In Both"));
});

test("rankSimilarMovies puts franchise parts first in release order, with no rating floor, owned ones marked", () => {
  const ranked = recs.rankSimilarMovies({
    seedTmdbId: 20,
    recommendations: [similarCandidate(1, "Great Unrelated", { voteAverage: 8.5, voteCount: 30000 }), similarCandidate(22, "Sequel Two", { year: "2004", voteAverage: 5.1, voteCount: 3000 })],
    similar: [],
    collection: [
      similarCandidate(22, "Sequel Two", { year: "2004", voteAverage: 5.1, voteCount: 3000 }),
      similarCandidate(20, "The Original", { year: "1999" }),
      similarCandidate(21, "Sequel One", { year: "2001", voteAverage: 4.8, voteCount: 50 }),
      similarCandidate(19, "Prequel", { year: "1995" }),
      similarCandidate(23, "Announced Part", { year: "2030" }),
    ],
    libraryMovies: [{ path: "Movies/Sequel One (2001).mkv", tmdbId: 21, title: "Sequel One", year: "2001" }],
    currentYear: 2026,
  });
  assert.deepEqual(ranked.map((s) => s.title), ["Prequel", "Sequel One", "Sequel Two", "Great Unrelated"]);
  assert.equal(ranked[1].franchise, true);
  assert.equal(ranked[1].inLibrary, true);
  assert.equal(ranked[1].libraryPath, "Movies/Sequel One (2001).mkv");
  assert.equal(ranked[3].franchise, undefined);
});

test("rankSimilarMovies breaks equal relevance with weighted rating, not raw average", () => {
  const ranked = recs.rankSimilarMovies({
    seedTmdbId: 99,
    recommendations: [],
    similar: [],
    libraryMovies: [],
    currentYear: 2026,
  });
  assert.deepEqual(ranked, []);
  assert.ok(recs.weightedRating(7.8, 20000) > recs.weightedRating(8.2, 120));
  const both = recs.rankSimilarMovies({
    seedTmdbId: 99,
    recommendations: [similarCandidate(1, "Few Votes", { voteAverage: 8.2, voteCount: 120 })],
    similar: [],
    libraryMovies: [],
    currentYear: 2026,
  }).concat(recs.rankSimilarMovies({
    seedTmdbId: 99,
    recommendations: [similarCandidate(2, "Many Votes", { voteAverage: 7.8, voteCount: 20000 })],
    similar: [],
    libraryMovies: [],
    currentYear: 2026,
  }));
  assert.ok(both[1].score > both[0].score, "same rank: the widely-voted movie scores higher");
});

test("getSimilarMovies makes one TMDB request, caches it on disk, and works without Discover enabled", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    requests.push(`${url.pathname}?${url.searchParams.get("append_to_response")}`);
    if (url.pathname === "/3/movie/406") {
      return Response.json({
        id: 406,
        belongs_to_collection: null,
        recommendations: { results: [{ id: 501, title: "Les Misérables", release_date: "2019-11-20", vote_average: 7.6, vote_count: 1658 }], total_pages: 1 },
        similar: { results: [{ id: 502, title: "Divines", release_date: "2016-08-31", vote_average: 7.6, vote_count: 702 }] },
      });
    }
    return new Response(null, { status: 404 });
  });

  assert.equal(watchlistStore.getDiscoverSettings().enabled, false);
  const first = await discover.getSimilarMovies(406);
  assert.deepEqual(first.map((s) => s.tmdbId), [501, 502]);
  assert.deepEqual(requests, ["/3/movie/406?recommendations,similar,credits,keywords"]);

  discoverCache.resetDiscoverCacheMemory();
  tmdbClient.clearTmdbResponseCache();
  const cached = await discover.getSimilarMovies(406);
  assert.deepEqual(cached.map((s) => s.tmdbId), [501, 502]);
  assert.equal(requests.length, 1, "second call must hit the on-disk cache");
});

test("getSimilarMovies fetches the franchise and page 2 of recommendations, and caches them", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    requests.push(url.pathname + (url.searchParams.get("page") ? `?page=${url.searchParams.get("page")}` : ""));
    if (url.pathname === "/3/movie/600") {
      return Response.json({
        id: 600,
        belongs_to_collection: { id: 9000, name: "Fixture Collection" },
        recommendations: { results: [{ id: 701, title: "Unrelated Hit", release_date: "2010-01-01", vote_average: 7.8, vote_count: 9000 }], total_pages: 2 },
        similar: { results: [] },
      });
    }
    if (url.pathname === "/3/movie/600/recommendations") {
      return Response.json({ results: [{ id: 702, title: "Page Two Pick", release_date: "2012-01-01", vote_average: 7.1, vote_count: 4000 }] });
    }
    if (url.pathname === "/3/collection/9000") {
      return Response.json({
        id: 9000,
        parts: [
          { id: 600, title: "Fixture One", release_date: "2005-05-05", vote_average: 7, vote_count: 5000 },
          { id: 601, title: "Fixture Two", release_date: "2008-05-05", vote_average: 5.2, vote_count: 900 },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });

  const first = await discover.getSimilarMovies(600);
  assert.deepEqual(first.map((s) => s.title), ["Fixture Two", "Unrelated Hit", "Page Two Pick"]);
  assert.equal(first[0].franchise, true);
  assert.deepEqual([...requests].sort(), ["/3/collection/9000", "/3/movie/600", "/3/movie/600/recommendations?page=2"]);

  discoverCache.resetDiscoverCacheMemory();
  tmdbClient.clearTmdbResponseCache();
  const cached = await discover.getSimilarMovies(600);
  assert.deepEqual(cached.map((s) => s.title), ["Fixture Two", "Unrelated Hit", "Page Two Pick"]);
  assert.equal(requests.length, 3, "second call must hit the on-disk cache");
});

test("getSimilarMovies refetches a cached list from before franchise lookups, and serves it offline", async (t) => {
  fs.writeFileSync(config.getDiscoverCachePath(), JSON.stringify({
    version: 1,
    recommendations: {},
    tmdbIds: {},
    similar: {
      610: {
        fetchedAt: Date.now(),
        recommendations: [similarCandidate(801, "Old Cached Pick")],
        similar: [],
      },
    },
  }));
  discoverCache.resetDiscoverCacheMemory();
  let online = false;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (!online) throw new Error("offline");
    if (url.pathname === "/3/movie/610") {
      return Response.json({
        id: 610,
        belongs_to_collection: { id: 9100 },
        recommendations: { results: [{ id: 801, title: "Old Cached Pick", release_date: "2015-01-01", vote_average: 7.2, vote_count: 2000 }], total_pages: 1 },
        similar: { results: [] },
      });
    }
    if (url.pathname === "/3/collection/9100") {
      return Response.json({ parts: [{ id: 611, title: "Its Sequel", release_date: "2018-01-01", vote_average: 6, vote_count: 800 }] });
    }
    return new Response(null, { status: 404 });
  });

  const offline = await discover.getSimilarMovies(610);
  assert.deepEqual(offline.map((s) => s.title), ["Old Cached Pick"]);
  online = true;
  tmdbClient.clearTmdbResponseCache();
  const refreshed = await discover.getSimilarMovies(610);
  assert.deepEqual(refreshed.map((s) => s.title), ["Its Sequel", "Old Cached Pick"]);
});

test("encrypted TMDB lists fill a fresh local cache with the original expiry and sanitized candidates", async (t) => {
  const shared = require(path.join(distDir, "main", "shared-cache"));
  const entries = new Map();
  t.mock.method(shared, "writeSharedTmdb", (key, entry) => entries.set(key, entry));
  t.mock.method(shared, "readSharedTmdb", async key => entries.get(key));
  discoverCache.writeCachedRecommendations(900, [cand({ id: 501 })]);
  discoverCache.writeCachedSimilar(900, { recommendations: [], similar: [cand({ id: 502 })] });
  const entry = entries.get("recommendations/900");
  entry.items.push({ id: 400, title: "Hidden", adult: true });
  entry.fetchedAt -= 10000;
  dataDir = path.join(root, "other-device");
  discoverCache.resetDiscoverCacheMemory();
  await discoverCache.restoreDiscoverList("recommendations", 900);
  const local = discoverCache.readCachedRecommendations(900);
  assert.equal(local.fetchedAt, entry.fetchedAt);
  assert.deepEqual(local.items.map(x => x.id), [501]);
  assert.deepEqual((await discover.getSimilarMovies(900)).map(x => x.tmdbId), [502]);
  entries.set("recommendations/999", { ...entry, fetchedAt: 1 });
  await discoverCache.restoreDiscoverList("recommendations", 999);
  assert.equal(discoverCache.readCachedRecommendations(999, { allowStale: true }), null);
});

test("Similar keeps seen and owned titles at full strength and respects explicit dismissals", () => {
  const options = {
    seedTmdbId: 680, recommendations: [similarCandidate(500, "Reservoir Dogs"), similarCandidate(2, "Other")],
    similar: [], libraryMovies: [],
  };
  const expected = recs.rankSimilarMovies(options);
  const seen = { 500: { tmdbId: 500 } };
  const actual = recs.rankSimilarMovies({
    ...options, feedback: { seen, dismissed: {} },
    libraryMovies: [{ tmdbId: 500, title: "Reservoir Dogs", path: "dogs.mkv", year: "1992" }],
  });
  assert.equal(actual[0].libraryPath, "dogs.mkv");
  assert.equal(actual[0].score, expected[0].score);
  assert.deepEqual(recs.rankSimilarMovies({ ...options, feedback: { seen, dismissed: seen } }).map(m => m.tmdbId), [2]);
});

test("filmographies recover missing movies, combine roles, and preserve ranking after a restart", async (t) => {
  const requests = [];
  const film = (id, title, overview, genres) => ({
    id, title, overview, genre_ids: genres, vote_average: 8, vote_count: 10000, release_date: "1992-09-02",
  });
  const dogs = film(500, "Reservoir Dogs", "A gang of criminals plans a diamond robbery.", [80, 53]);
  const other = film(22, "Different story", "Two astronauts explore distant planets.", [878]);
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.pathname === "/3/movie/680") return Response.json({
      id: 680, overview: "Gangsters and thieves commit crimes.", genres: [{ id: 80 }, { id: 53 }],
      credits: { crew: [{ id: 138, job: "Director" }, { id: 138, job: "Writer" }], cast: [{ id: 99 }] },
      keywords: { keywords: [{ id: 123, name: "gangster" }] },
      recommendations: { results: [other] }, similar: { results: [] },
    });
    if (url.pathname === "/3/person/138/movie_credits") return Response.json({
      crew: [{ ...dogs, job: "Director" }, { ...dogs, job: "Writer" }, { ...other, job: "Director" }],
    });
    if (url.pathname === "/3/person/99/movie_credits") return Response.json({ cast: [{ ...dogs, order: 2 }] });
    if (url.pathname === "/3/discover/movie") {
      assert.equal(url.searchParams.get("with_keywords"), "123");
      return Response.json({ results: [film(8, "Heist", "Bank robbery.", [80])] });
    }
    throw new Error("Unexpected request");
  });
  const first = await discover.getSimilarMovies(680);
  assert.equal(first[0].tmdbId, 500);
  assert.equal(first.filter(m => m.tmdbId === 500).length, 1);
  assert.ok(first.some(m => m.tmdbId === 8));
  discoverCache.resetDiscoverCacheMemory();
  tmdbClient.clearTmdbResponseCache();
  assert.deepEqual(await discover.getSimilarMovies(680), first);
  assert.equal(requests.length, 4);
});

test("local plot vectors connect related descriptions without identical words", () => {
  const { enrichSimilar } = require(path.join(distDir, "main", "movie-affinity"));
  const movies = [
    similarCandidate(1, "A", { overview: "Astronauts explore distant planets in space." }),
    similarCandidate(2, "B", { overview: "A detective investigates a brutal murder." }),
  ];
  enrichSimilar({ overview: "A spacecraft travels through the galaxy to Mars." }, movies, [], () => null);
  assert.ok(movies[0].affinity > movies[1].affinity + 0.05);
});
