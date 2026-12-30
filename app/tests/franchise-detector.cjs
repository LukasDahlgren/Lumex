const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { cleanCollectionName, FranchiseDetector, FranchiseReviewStore } = require("../dist/main/franchise-detector");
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
      createFolderWithMembers(name, paths) {
        created.push({ name, paths });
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
    assert.deepEqual(created, [{ name: "The Lord of the Rings", paths: ["Movies/LOTR1.mkv", "Movies/LOTR2.mkv"] }]);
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
