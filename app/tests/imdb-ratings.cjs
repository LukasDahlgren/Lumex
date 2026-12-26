const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const config = require("../dist/main/config");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-imdb-test-"));
config.getDataDir = () => root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const dataset = zlib.gzipSync("tconst\taverageRating\tnumVotes\ntt0000001\t7.4\t100\ntt0000002\t8.1\t50\n");
const freshModule = () => {
  delete require.cache[require.resolve("../dist/main/imdb-ratings")];
  return require("../dist/main/imdb-ratings");
};

test("ratings looked up once are served from disk in a later session without a download", async (t) => {
  const downloads = [];
  t.mock.method(globalThis, "fetch", async (url) => { downloads.push(String(url)); return new Response(dataset); });
  const first = freshModule();
  assert.equal(await first.getImdbRating("tt0000001"), 7.4);
  assert.equal(await first.getImdbRating("tt0000009"), null, "a title without a rating is remembered as such");
  assert.equal(downloads.length, 1);

  const saved = JSON.parse(fs.readFileSync(path.join(root, "imdb-ratings.json"), "utf8"));
  assert.equal(saved.tt0000001.rating, 7.4);
  assert.equal(saved.tt0000009.rating, null);

  const next = freshModule();
  assert.equal(await next.getImdbRating("tt0000001"), 7.4);
  assert.equal(await next.getImdbRating("tt0000009"), null);
  assert.equal(downloads.length, 1, "a new session reuses saved ratings");
  assert.equal(await next.getImdbRating("tt0000002"), 8.1);
  assert.equal(downloads.length, 2, "an unseen title still downloads the dataset");
  assert.equal(await next.getImdbRating("not-an-id"), null);
});

test("a stale saved rating is shown at once and refreshed in the background", async (t) => {
  fs.writeFileSync(path.join(root, "imdb-ratings.json"),
    JSON.stringify({ tt0000002: { rating: 5, at: Date.now() - 2 * 24 * 60 * 60 * 1000 } }));
  let finishDownload;
  const downloaded = new Promise((resolve) => { finishDownload = resolve; });
  t.mock.method(globalThis, "fetch", async () => { finishDownload(); return new Response(dataset); });
  const ratings = freshModule();
  assert.equal(await ratings.getImdbRating("tt0000002"), 5, "the saved value does not wait for the download");
  await downloaded;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await ratings.getImdbRating("tt0000002"), 8.1);
});

test("a rating in a dataset that is not in title order is still found", async (t) => {
  const shuffled = zlib.gzipSync("tconst\taverageRating\tnumVotes\ntt0000009\t9.1\t1\ntt0000007\t7.7\t1\ntt0000008\t8.8\t1\ntt0000003\t3.3\t1\n");
  fs.rmSync(path.join(root, "imdb-ratings.json"), { force: true });
  t.mock.method(globalThis, "fetch", async () => new Response(shuffled));
  const ratings = freshModule();
  for (const [id, rating] of [["tt0000003", 3.3], ["tt0000007", 7.7], ["tt0000008", 8.8], ["tt0000009", 9.1], ["tt0000005", null]]) {
    assert.equal(await ratings.getImdbRating(id), rating, id);
  }
});
