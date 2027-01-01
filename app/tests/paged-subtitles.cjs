const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { CLUSTER_BYTES, PagedSubtitleTrack, pagedSubtitleFile, pagedSubtitleCluster, parseHostVtt } = require(path.join(dist, "main/paged-subtitles.js"));
const { describeEmbeddedSubtitle, describeTrack, resolveEmbeddedSubtitle, resolveTrackChoice } = require(path.join(dist, "main/movie-playback-settings.js"));

/** Lines of a cluster as [time, duration, text], checking that its elements fill it exactly. */
function readCluster(cluster) {
  const size = (at) => Number(cluster.readBigUInt64BE(at) & ((1n << 56n) - 1n));
  assert.equal(cluster.readUInt32BE(0), 0x1f43b675);
  assert.equal(size(4), cluster.length - 12);
  let at = 12;
  assert.equal(cluster[at], 0xe7);
  const base = Number(cluster.readBigUInt64BE(at + 9));
  const lines = [];
  for (at += 17; at < cluster.length;) {
    assert.equal(cluster[at], 0xa0);
    const length = size(at + 1);
    const body = at + 9;
    assert.equal(cluster[body], 0xa1);
    const block = size(body + 1);
    const data = cluster.subarray(body + 9, body + 9 + block);
    lines.push([base + data.readInt16BE(1), Number(cluster.readBigUInt64BE(body + 9 + block + 9)), data.subarray(4).toString("utf8")]);
    at = body + length;
  }
  assert.equal(at, cluster.length);
  return lines;
}

test("a page holds the lines that start in it, and ends by saying so", () => {
  const cues = parseHostVtt("WEBVTT\n\n00:00:29.000 --> 00:00:31.000\nbefore\n\n00:00:31.500 --> 00:00:33.000\n<i>Tom &amp; Ana</i> &lt;3\n- Hi\n\n01:00:00.000 --> 01:00:01.000\nlater\n");
  assert.equal(cues.length, 3);
  const lines = readCluster(pagedSubtitleCluster(1, 30, cues));
  assert.deepEqual(lines[0], [31500, 1500, "<i>Tom & Ana</i> <3\n- Hi"]);
  assert.ok(lines.length > 10);
  for (const line of lines.slice(1)) assert.deepEqual(line, [59999, 1, " "]);
  assert.equal(pagedSubtitleCluster(0, 30, []).length, CLUSTER_BYTES);
  // Too much text for one page is cut off, not written past its end.
  const many = Array.from({ length: 400 }, (_, i) => ({ startMs: i * 10, endMs: i * 10 + 5, text: "x".repeat(8000) }));
  assert.equal(readCluster(pagedSubtitleCluster(0, 30, many)).at(-1)[2], " ");
});

test("listing a track reads no page, and playing it reads pages only as they are needed", async (t) => {
  const asked = [];
  const opts = { durationSec: 3600, pageSec: 30, language: "en" };
  const track = new PagedSubtitleTrack(opts, async (page) => {
    asked.push(page);
    if (page === 50) throw new Error("unreadable");
    return [{ startMs: page * 30_000 + 1000, endMs: page * 30_000 + 2000, text: `page ${page}` }];
  });
  const server = http.createServer((req, res) => void track.serve(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const file = pagedSubtitleFile(opts);
  const read = (from, bytes) => new Promise((resolve, reject) => {
    http.get({ port: server.address().port, headers: { Range: `bytes=${from}-` } }, (res) => {
      assert.equal(res.statusCode, 206);
      assert.equal(res.headers["content-range"], `bytes ${from}-${file.size - 1}/${file.size}`);
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= bytes) { res.destroy(); resolve(Buffer.concat(chunks).subarray(0, bytes)); }
      });
    }).on("error", reject);
  });
  assert.deepEqual(await read(0, file.header.length), file.header);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(asked, []);

  const at = (page) => file.firstPage + page * CLUSTER_BYTES;
  const two = await read(at(20), CLUSTER_BYTES + 1000);
  assert.equal(readCluster(two.subarray(0, CLUSTER_BYTES))[0][2], "page 20");
  assert.deepEqual(asked, [20, 21], "the next page goes out at once, for a seek to the end of a page");
  assert.equal(await Promise.race([read(at(20), 3 * CLUSTER_BYTES), new Promise((resolve) => setTimeout(resolve, 300, "slow"))]), "slow");
  assert.deepEqual(asked, [20, 21], "the rest waits for playback");
  // Jumping ahead does not wait for the pages in between, and a page that fails shows nothing.
  assert.equal(readCluster(await read(at(50), CLUSTER_BYTES))[0][2], " ");
  assert.equal(readCluster(await read(at(22), CLUSTER_BYTES))[0][2], "page 22");
});

test("a subtitle choice means the same track in the original and in a converted quality", () => {
  const original = [
    { id: 1, type: "sub", lang: "en", title: "Signs", forced: true, codec: "subrip" },
    { id: 2, type: "sub", lang: "en", codec: "subrip" },
    { id: 3, type: "sub", lang: "en", codec: "hdmv_pgs_subtitle" },
    { id: 4, type: "sub", lang: "sv", codec: "subrip" },
  ];
  const embedded = [
    { title: "English · Forced · Signs", lang: "eng", forced: true, ordinal: 0, languageOrdinal: 0 },
    { title: "English", lang: "eng", forced: false, ordinal: 1, languageOrdinal: 1 },
    { title: "Swedish", lang: "swe", forced: false, ordinal: 3, languageOrdinal: 0 },
  ];
  const converted = [
    { id: 1, type: "sub", external: true, title: "Danish", lang: "da", externalName: "Movie.da.srt" },
    ...embedded.map((sub, i) => ({ id: i + 2, type: "sub", external: true, title: sub.title, lang: sub.lang, codec: "subrip" })),
  ];
  for (const [there, here] of [["1", "2"], ["2", "3"], ["4", "4"]]) {
    assert.equal(resolveEmbeddedSubtitle(converted, embedded, describeTrack(original, "sub", there)), here);
    assert.equal(resolveTrackChoice(original, "sub", describeEmbeddedSubtitle(converted, embedded, here)), there);
  }
  assert.equal(resolveEmbeddedSubtitle(converted, embedded, describeTrack(original, "sub", "3")), "3", "a text track stands in for the image track");
  assert.equal(resolveEmbeddedSubtitle(converted, embedded, { off: true }), "no");
  assert.deepEqual(describeEmbeddedSubtitle(converted, embedded, "no"), { off: true });
  assert.equal(resolveEmbeddedSubtitle(converted, embedded, describeEmbeddedSubtitle(converted, embedded, "1")), "1", "sidecars keep their file name");
  assert.equal(resolveEmbeddedSubtitle(converted, embedded, { id: 9, lang: "fr" }), undefined);
});
