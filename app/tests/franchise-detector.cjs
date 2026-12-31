const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { cleanCollectionName, FranchiseDetector, FranchiseReviewStore } = require("../dist/main/franchise-detector");
const { buildFolderRemotePaths, remotePathForCloudPath } = require("../dist/main/folders");
const { movieIdFor } = require("../dist/main/web-share-host");
const { remoteMoviePath } = require("../dist/main/remote-host");
const { MediaAiClient, MediaAiError } = require("../dist/main/media-ai-client");

function withTempStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-franchise-"));
  const file = path.join(dir, "franchise-review.json");
  const store = new FranchiseReviewStore(file);
  return Promise.resolve()
    .then(() => fn({ dir, file, store }))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("cleanCollectionName strips trailing Collection suffix", () => {
  assert.equal(cleanCollectionName("The Lord of the Rings Collection"), "The Lord of the Rings");
  assert.equal(cleanCollectionName("Dune Collection"), "Dune");
  assert.equal(cleanCollectionName("Collection"), "Collection");
  assert.equal(cleanCollectionName("  Star   Wars  "), "Star Wars");
});

test("FranchiseDetector builds TMDB-only groups when LLM is offline", async () => {
  await withTempStore(async ({ store }) => {
    const created = [];
    const detector = new FranchiseDetector({
      store: () => store,
      movies: () => [
        { path: "Movies/LOTR2.mkv", title: "The Two Towers", year: "2002" },
        { path: "Movies/LOTR1.mkv", title: "The Fellowship of the Ring", year: "2001" },
        { path: "Movies/Standalone.mkv", title: "Arrival", year: "2016" },
        { path: "Movies/OnlyOne.mkv", title: "Dune", year: "2021" },
      ],
      tmdb: {
        hasKey: () => true,
        async searchMovieTmdbId(title) {
          return { "The Fellowship of the Ring": 120, "The Two Towers": 121, Arrival: 329865, Dune: 438631 }[title] ?? null;
        },
        async getMovieCollection(id) {
          if (id === 120 || id === 121) return { id: 119, name: "The Lord of the Rings Collection" };
          if (id === 438631) return { id: 726871, name: "Dune Collection" };
          return null;
        },
        async getCollectionPartCount(colId) {
          return colId === 119 ? 3 : undefined;
        },
      },
      client: () => ({
        async health() { throw new MediaAiError("offline", "offline"); },
        async groupFranchisesWithLlm() { throw new Error("should not be called"); },
      }),
      createFolderWithMembers(name, paths, kind) {
        created.push({ name, paths, kind });
        return "folder-1";
      },
    });

    const summary = await detector.scan();
    assert.equal(summary.found, 1);
    assert.equal(summary.tmdbGroups, 1);
    assert.equal(summary.llmUsed, false);
    assert.match(summary.llmNote || "", /offline/i);

    const review = detector.state().review;
    assert.equal(review.length, 1);
    assert.equal(review[0].name, "The Lord of the Rings");
    assert.equal(review[0].source, "tmdb");
    assert.equal(review[0].totalInCollection, 3);
    assert.deepEqual(review[0].members.map((m) => m.tmdbId), [120, 121]);

    detector.apply(review[0].id);
    assert.deepEqual(created, [{ name: "The Lord of the Rings", paths: ["Movies/LOTR1.mkv", "Movies/LOTR2.mkv"], kind: "franchise" }]);
    assert.equal(detector.state().review.length, 0);
  });
});

test("FranchiseDetector merges TMDB collections via local LLM and ignores hallucinated IDs", async () => {
  await withTempStore(async ({ store }) => {
    const detector = new FranchiseDetector({
      store: () => store,
      movies: () => [
        { path: "Movies/IronMan.mkv", title: "Iron Man", year: "2008" },
        { path: "Movies/IronMan2.mkv", title: "Iron Man 2", year: "2010" },
        { path: "Movies/Avengers.mkv", title: "The Avengers", year: "2012" },
        { path: "Movies/AgeOfUltron.mkv", title: "Avengers: Age of Ultron", year: "2015" },
        { path: "Movies/Matrix1.mkv", title: "The Matrix", year: "1999" },
        { path: "Movies/Matrix2.mkv", title: "The Matrix Reloaded", year: "2003" },
      ],
      tmdb: {
        hasKey: () => true,
        async searchMovieTmdbId(title) {
          return {
            "Iron Man": 1726,
            "Iron Man 2": 10138,
            "The Avengers": 24428,
            "Avengers: Age of Ultron": 99861,
            "The Matrix": 603,
            "The Matrix Reloaded": 604,
          }[title] ?? null;
        },
        async getMovieCollection(id) {
          if (id === 1726 || id === 10138) return { id: 131292, name: "Iron Man Collection" };
          if (id === 24428 || id === 99861) return { id: 86311, name: "The Avengers Collection" };
          if (id === 603 || id === 604) return { id: 2344, name: "The Matrix Collection" };
          return null;
        },
        async getCollectionPartCount(colId) {
          return { 131292: 3, 86311: 4, 2344: 4 }[colId];
        },
      },
      client: () => ({
        async health() {
          return { whisperModel: "", whisperDevice: "", whisperLoaded: false, ocrReady: false, textReady: false, llmReady: true, llmModel: "Qwen3.5-9B" };
        },
        async groupFranchisesWithLlm() {
          return {
            groups: [
              {
                name: "Marvel Cinematic Universe",
                tmdbIds: [1726, 10138, 24428, 99861, 9999999],
                order: "chronological",
                reason: "Merged Iron Man and Avengers collections",
              },
            ],
          };
        },
      }),
      createFolderWithMembers: () => "folder-id",
    });

    const summary = await detector.scan();
    assert.equal(summary.llmUsed, true);
    assert.equal(summary.llmGroups, 1);
    assert.equal(summary.tmdbGroups, 1);
    assert.equal(summary.found, 2);

    const review = detector.state().review;
    const mcu = review.find((g) => g.name === "Marvel Cinematic Universe");
    const matrix = review.find((g) => g.name === "The Matrix");
    assert.ok(mcu);
    assert.ok(matrix);
    assert.equal(mcu.source, "llm");
    assert.equal(mcu.order, "chronological");
    assert.deepEqual(mcu.members.map((m) => m.tmdbId), [1726, 10138, 24428, 99861]);
    assert.equal(matrix.source, "tmdb");
    assert.equal(matrix.totalInCollection, 4);

    // Dismissing survives a rescan.
    assert.equal(detector.dismiss(matrix.id), true);
    const second = await detector.scan();
    assert.equal(second.found, 1);
    assert.equal(detector.state().review[0].name, "Marvel Cinematic Universe");
  });
});

test("MediaAiClient.groupFranchisesWithLlm validates IDs and drops too-small groups", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      assert.equal(req.url, "/group-franchises");
      const parsed = JSON.parse(body);
      assert.equal(parsed.thinking, true);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        groups: [
          { name: "Valid Universe", tmdbIds: [1, 2, 999, 2], order: "chronological", reason: "Shared canon" },
          { name: "Too Small After Filter", tmdbIds: [1, 999] },
          { name: "  ", tmdbIds: [1, 2] },
        ],
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    const client = new MediaAiClient(`http://127.0.0.1:${port}`);
    const result = await client.groupFranchisesWithLlm({
      movies: [
        { tmdbId: 1, title: "Film A", year: "2001" },
        { tmdbId: 2, title: "Film B", year: "2003" },
      ],
      thinking: true,
    });
    assert.deepEqual(result.groups, [
      { name: "Valid Universe", tmdbIds: [1, 2], order: "chronological", reason: "Shared canon" },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("remotePathForCloudPath matches web-share-host movieIdFor and skips local/remote paths", () => {
  const rel = "Movies/Dune (2021) [2160p HDR].mkv";
  assert.equal(remotePathForCloudPath(rel), remoteMoviePath(movieIdFor(rel)));
  const map = buildFolderRemotePaths({
    "00000000-0000-4000-8000-000000000001": {
      name: "Dune",
      paths: [rel, "@local/abc", "remote/already"],
    },
  });
  assert.deepEqual(map, { [rel]: remoteMoviePath(movieIdFor(rel)) });
});

test("FranchiseDetector.getFolderCollection resolves collection from folder paths when local library is empty (Remote Host)", async () => {
  await withTempStore(async ({ store }) => {
    const detector = new FranchiseDetector({
      store: () => store,
      movies: () => [],
      tmdb: {
        hasKey: () => true,
        async searchMovieTmdbId(title, year) {
          if (title === "Dune" && year === "2021") return 438631;
          if (title === "Dune Part Two" && year === "2024") return 693134;
          return null;
        },
        async getMovieCollection(id) {
          if (id === 438631 || id === 693134) return { id: 726871, name: "Dune Collection" };
          return null;
        },
        async getCollectionPartCount() { return 2; },
        async getCollectionDetails(colId) {
          return colId === 726871 ? {
            tmdbCollectionId: 726871,
            name: "Dune",
            overview: "Epic sci-fi saga.",
            backdropUrl: "https://image.tmdb.org/t/p/w1280/dune.jpg",
            parts: [
              { tmdbId: 438631, title: "Dune", year: "2021", releaseDate: "2021-09-15" },
              { tmdbId: 693134, title: "Dune: Part Two", year: "2024", releaseDate: "2024-02-27" },
            ],
          } : null;
        },
      },
      client: () => ({
        async health() { throw new MediaAiError("offline", "offline"); },
        async groupFranchisesWithLlm() { throw new Error("unused"); },
      }),
      createFolderWithMembers: () => "folder-id",
    });

    const folderId = "00000000-0000-4000-8000-000000000002";
    const details = await detector.getFolderCollection(folderId, [
      "Movies/Dune (2021).mkv",
      "Movies/Dune Part Two (2024).mkv",
    ]);
    assert.equal(details?.tmdbCollectionId, 726871);
    assert.equal(details?.parts.length, 2);
  });
});

test("FranchiseDetector.classifyLegacyFolders marks pure franchise folders and leaves custom folders alone", async () => {
  await withTempStore(async ({ store }) => {
    const detector = new FranchiseDetector({
      store: () => store,
      movies: () => [
        { path: "Movies/Dune.mkv", title: "Dune", year: "2021" },
        { path: "Movies/Dune2.mkv", title: "Dune: Part Two", year: "2024" },
        { path: "Movies/Arrival.mkv", title: "Arrival", year: "2016" },
        { path: "Movies/Interstellar.mkv", title: "Interstellar", year: "2014" },
        { path: "Movies/Inception.mkv", title: "Inception", year: "2010" },
      ],
      tmdb: {
        hasKey: () => true,
        async searchMovieTmdbId(title) {
          return { Dune: 438631, "Dune: Part Two": 693134, Arrival: 329865, Interstellar: 157336, Inception: 27205 }[title] ?? null;
        },
        async getMovieCollection(id) {
          if (id === 438631 || id === 693134) return { id: 726871, name: "Dune Collection" };
          return null;
        },
        async getCollectionPartCount() { return 2; },
      },
      client: () => ({
        async health() { throw new MediaAiError("offline", "offline"); },
        async groupFranchisesWithLlm() { throw new Error("unused"); },
      }),
      createFolderWithMembers: () => "folder-id",
    });

    const duneId = "00000000-0000-4000-8000-000000000010";
    const mixedId = "00000000-0000-4000-8000-000000000011";
    const source = {
      [duneId]: { name: "Dune", paths: ["Movies/Dune.mkv", "Movies/Dune2.mkv"] },
      [mixedId]: { name: "Sci-Fi Favorites", paths: ["Movies/Dune.mkv", "Movies/Dune2.mkv", "Movies/Arrival.mkv", "Movies/Interstellar.mkv", "Movies/Inception.mkv"] },
    };
    const marked = [];
    const changed = await detector.classifyLegacyFolders(source, (id) => { marked.push(id); return true; });
    assert.equal(changed, true);
    assert.deepEqual(marked, [duneId]);
    const enriched = detector.enrichFolders(source);
    assert.equal(enriched[duneId].kind, "franchise");
    assert.equal(enriched[mixedId].kind, undefined);
  });
});

// ---------- new movies ----------

const POTTER = [
  [671, "Harry Potter and the Philosopher's Stone", "2001"],
  [672, "Harry Potter and the Chamber of Secrets", "2002"],
  [675, "Harry Potter and the Order of the Phoenix", "2007"],
];
const potterMovie = (tmdbId) => {
  const [, title, year] = POTTER.find(([id]) => id === tmdbId);
  return { path: `${title} (${year}).mkv`, title, year };
};
const FOLDER_ID = "00000000-0000-4000-8000-000000000020";

function potterDetector(store, { owned, folders = {}, isOffline = () => false, hasKey = () => true }) {
  const lookups = [];
  const detector = new FranchiseDetector({
    store: () => store,
    movies: () => [...owned.map(potterMovie), { path: "Arrival.mkv", title: "Arrival", year: "2016" }],
    tmdb: {
      hasKey,
      async searchMovieTmdbId(title) {
        if (isOffline()) throw new Error("offline");
        lookups.push(title);
        return POTTER.find(([, t]) => t === title)?.[0] ?? (title === "Arrival" ? 329865 : null);
      },
      async getMovieCollection(id) { return POTTER.some(([p]) => p === id) ? { id: 1241, name: "Harry Potter Collection" } : null; },
      async getCollectionPartCount() { return 3; },
      async getCollectionDetails() {
        return { tmdbCollectionId: 1241, name: "Harry Potter", parts: POTTER.map(([tmdbId, title, year]) => ({ tmdbId, title, year })) };
      },
    },
    client: () => ({
      async health() { throw new MediaAiError("offline", "offline"); },
      async groupFranchisesWithLlm() { throw new Error("unused"); },
    }),
    createFolderWithMembers: () => assert.fail("must not create a folder by itself"),
    folders: () => folders,
    addToFolder(id, moviePath) { folders[id].paths.push(moviePath); },
  });
  return { detector, folders, lookups };
}
const phoenix = potterMovie(675).path;

test("a new movie joins its franchise folder, also one synced from another device", async () => {
  for (const applied of [true, false]) {
    await withTempStore(async ({ store }) => {
      if (applied) store.recordApplied(FOLDER_ID, 1241);
      const folders = { [FOLDER_ID]: { name: "Harry Potter", kind: "franchise", paths: [potterMovie(671).path] } };
      const { detector, lookups } = potterDetector(store, { owned: [671, 672, 675], folders });
      store.addPending(phoenix);
      assert.equal(await detector.fileNewMovies(), true);
      assert.deepEqual(folders[FOLDER_ID].paths, [potterMovie(671).path, phoenix]);
      assert.deepEqual(store.pendingMovies(), []);
      assert.equal(detector.state().review.length, 0);
      assert.ok(!lookups.includes("Arrival"), "movies from other years are not looked up");
    });
  }
});

test("a new movie without a franchise folder becomes one suggestion and leaves custom folders alone", async () => {
  await withTempStore(async ({ store }) => {
    const other = {
      id: "00000000-0000-4000-8000-000000000030", key: "tmdb:9", name: "Other", source: "tmdb", tmdbCollectionId: 9,
      members: [{ path: "a.mkv", tmdbId: 1, title: "A" }, { path: "b.mkv", tmdbId: 2, title: "B" }],
    };
    store.replace([other]);
    const folders = { [FOLDER_ID]: { name: "Favorites", paths: [potterMovie(671).path] } };
    const owned = [671, 672];
    const { detector } = potterDetector(store, { owned, folders });
    store.addPending(potterMovie(672).path);
    assert.equal(await detector.fileNewMovies(), false);
    owned.push(675);
    store.addPending(phoenix);
    await detector.fileNewMovies();
    assert.deepEqual(folders[FOLDER_ID].paths, [potterMovie(671).path]);
    const review = detector.state().review;
    assert.deepEqual(review.map((item) => item.name), ["Other", "Harry Potter"]);
    assert.deepEqual(review[1].members.map((m) => m.tmdbId), [671, 672, 675]);

    detector.dismiss(review[1].id);
    store.addPending(phoenix);
    await detector.fileNewMovies();
    assert.equal(detector.state().review.length, 1);
  });
});

test("the only owned movie of a collection is not suggested", async () => {
  await withTempStore(async ({ store }) => {
    const { detector } = potterDetector(store, { owned: [675] });
    store.addPending(phoenix);
    await detector.fileNewMovies();
    assert.equal(detector.state().review.length, 0);
    assert.deepEqual(store.pendingMovies(), []);
  });
});

test("a new movie waits for a TMDB key", async () => {
  await withTempStore(async ({ store }) => {
    let key = false;
    const folders = { [FOLDER_ID]: { name: "Harry Potter", kind: "franchise", paths: [potterMovie(671).path] } };
    const { detector } = potterDetector(store, { owned: [671, 675], folders, hasKey: () => key });
    store.addPending(phoenix);
    assert.equal(await detector.fileNewMovies(), false);
    assert.deepEqual(store.pendingMovies(), [phoenix]);
    key = true;
    assert.equal(await detector.fileNewMovies(), true);
    assert.deepEqual(store.pendingMovies(), []);
  });
});

test("a new movie that could not be checked is kept across restarts", async () => {
  await withTempStore(async ({ file, store }) => {
    let offline = true;
    const folders = { [FOLDER_ID]: { name: "Harry Potter", kind: "franchise", paths: [potterMovie(671).path] } };
    const options = { owned: [671, 675], folders, isOffline: () => offline };
    store.addPending(phoenix);
    assert.equal(await potterDetector(store, options).detector.fileNewMovies(), false);
    offline = false;
    const reopened = new FranchiseReviewStore(file);
    assert.deepEqual(reopened.pendingMovies(), [phoenix]);
    assert.equal(await potterDetector(reopened, options).detector.fileNewMovies(), true);
    assert.ok(folders[FOLDER_ID].paths.includes(phoenix));
    assert.deepEqual(new FranchiseReviewStore(file).pendingMovies(), []);
  });
});

test("a scan does not offer a second folder for a franchise that has one", async () => {
  await withTempStore(async ({ store }) => {
    const folders = { [FOLDER_ID]: { name: "Harry Potter", kind: "franchise", paths: [671, 672].map((id) => potterMovie(id).path) } };
    const { detector } = potterDetector(store, { owned: [671, 672, 675], folders });
    // One movie is missing: applying adds it to the folder that is there.
    assert.equal((await detector.scan()).found, 1);
    assert.equal(detector.apply(detector.state().review[0].id), FOLDER_ID);
    assert.equal(folders[FOLDER_ID].paths.length, 3);
    assert.equal((await detector.scan()).found, 0);
  });
});

test("a download replayed before cloud sync starts still reaches the server's library", async (t) => {
  const { checkNewMovieForFranchise, startFranchiseFiling, getFranchiseDetector } = require("../dist/main/franchise-detector");
  const { upsertLibraryItem } = require("../dist/main/store");
  const { setSyncSink } = require("../dist/main/sync-events");
  t.after(() => setSyncSink(null));
  setSyncSink(null);
  // An episode, so that the check itself ends without asking TMDB.
  const relPath = "Andor (2022) - S01E01.mkv";
  upsertLibraryItem(relPath, { size: 5, modTime: "2026-01-01T00:00:00Z" });
  checkNewMovieForFranchise(relPath);
  const sent = [];
  setSyncSink((endpoint, payload) => sent.push([endpoint, payload.Path]));
  startFranchiseFiling(() => assert.fail("no folder changed"));
  assert.deepEqual(sent, [["/api/library/upsert", relPath]]);
  await getFranchiseDetector().fileNewMovies();
  startFranchiseFiling(() => assert.fail("no folder changed"));
  assert.equal(sent.length, 1, "a checked movie is not sent again");
});
