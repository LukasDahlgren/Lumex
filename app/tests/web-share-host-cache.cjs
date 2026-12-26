// Web Share host cache: encrypted extents on disk, the disk-to-Drive join, eviction and filling.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const { mediaCache } = require("./helpers/media-cache.cjs");

const dist = process.env.LUMEX_DIST_MAIN || path.resolve(__dirname, "../dist/main");
const { HostCache, MIN_FREE_BYTES, openCachedRange } = require(path.join(dist, "web-share-host-cache.js"));
const { HostCacheFiller, HOST_CACHE_WINDOW_BYTES, mergeRanges } = require(path.join(dist, "web-share-host-cache-fill.js"));
const { readMatroskaLayout } = require(path.join(dist, "web-share-hls-matroska.js"));

const MIB = 1024 * 1024;
const PLENTY = async () => MIN_FREE_BYTES + 1024 * MIB;
const secret = Buffer.alloc(32, 7);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-host-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const collect = async (iterable) => {
  const parts = [];
  for await (const chunk of iterable) parts.push(chunk);
  return Buffer.concat(parts);
};
/** Yields in odd-sized pieces, as sockets do. */
async function* pieces(data, size = 300_001) {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}
const put = (cache, version, kind, start, data, keep) => cache.write(version, kind, start, data.length, () => pieces(data), keep);

test("extents survive a reopen, read back exactly from any offset, and reveal nothing on disk", async (t) => {
  const dir = tempDir(t);
  const data = crypto.randomBytes(3 * MIB + 12_345);
  data.write("PLAINTEXT-MARKER", 100);
  const first = await HostCache.open(dir, secret, 100 * MIB, PLENTY);
  const version = first.versionOf("Movies/Secret Title.mkv", 999, "2026-01-01");
  assert.equal(await put(first, version, "start", 1000, data), true);
  fs.writeFileSync(path.join(dir, "leftover.tmp"), "x");

  const cache = await HostCache.open(dir, secret, 100 * MIB, PLENTY);
  assert.equal(cache.usedBytes, first.usedBytes);
  assert.equal(cache.coveredTo(version, 1000), 1000 + data.length);
  assert.equal(cache.coveredTo(version, 999), 999);
  for (const [from, to] of [[1000, 1000 + data.length], [1500, 1600], [1000 + MIB - 3, 1000 + 2 * MIB + 3], [1000 + 3 * MIB, 1000 + data.length]]) {
    assert.ok((await collect(cache.read(version, from, to))).equals(data.subarray(from - 1000, to - 1000)), `${from}-${to}`);
  }
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1, "the unfinished fill is removed");
  assert.doesNotMatch(files[0], /Secret/);
  assert.equal(fs.readFileSync(path.join(dir, files[0])).includes("PLAINTEXT-MARKER"), false);
  assert.notEqual(cache.versionOf("Movies/Secret Title.mkv", 999, "2026-01-02"), version, "a changed movie misses");
});

test("a cached start joins Drive without a gap and asks Drive only for the rest, at once", async (t) => {
  const cache = await HostCache.open(tempDir(t), secret, 100 * MIB, PLENTY);
  const movie = crypto.randomBytes(5 * MIB);
  await put(cache, "a".repeat(32), "meta", 0, movie.subarray(0, MIB + 77));
  await put(cache, "a".repeat(32), "start", MIB + 77, movie.subarray(MIB + 77, 2 * MIB));
  const asked = [];
  const drive = async (start, end) => { asked.push([start, end]); return Readable.from(pieces(movie.subarray(start, end))); };

  const joined = openCachedRange(cache, "a".repeat(32), 10, movie.length, drive);
  assert.deepEqual(asked, [[2 * MIB, movie.length]], "requested before any cached byte is consumed");
  assert.ok((await collect(joined)).equals(movie.subarray(10)));
  assert.equal(asked.length, 1);

  assert.ok((await collect(openCachedRange(cache, "a".repeat(32), 5, MIB, drive))).equals(movie.subarray(5, MIB)));
  assert.equal(asked.length, 1, "a covered range never touches Drive");
  assert.equal(openCachedRange(cache, "a".repeat(32), 3 * MIB, movie.length, drive), null);
});

test("a damaged file is dropped and Drive continues at the exact byte", async (t) => {
  const dir = tempDir(t);
  const cache = await HostCache.open(dir, secret, 100 * MIB, PLENTY);
  const movie = crypto.randomBytes(4 * MIB);
  const version = "b".repeat(32);
  await put(cache, version, "start", 0, movie.subarray(0, 3 * MIB));
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const raw = fs.readFileSync(file);
  raw[16 + (MIB + 16) + 500] ^= 1; // inside the second record
  fs.writeFileSync(file, raw);
  const drive = async (start, end) => Readable.from(pieces(movie.subarray(start, end)));
  assert.ok((await collect(openCachedRange(cache, version, 0, movie.length, drive))).equals(movie));
  assert.equal(cache.usedBytes, 0);
  assert.equal(fs.existsSync(file), false);
});

test("a Drive request that failed while waiting is retried, and a later failure is reported", async (t) => {
  const cache = await HostCache.open(tempDir(t), secret, 100 * MIB, PLENTY);
  const movie = crypto.randomBytes(2 * MIB);
  const version = "c".repeat(32);
  await put(cache, version, "start", 0, movie.subarray(0, MIB));
  let calls = 0;
  const flaky = async (start, end) => {
    if (++calls === 1) throw new Error("refused");
    return Readable.from(pieces(movie.subarray(start, end)));
  };
  assert.ok((await collect(openCachedRange(cache, version, 0, movie.length, flaky))).equals(movie));
  assert.equal(calls, 2);
  await assert.rejects(collect(openCachedRange(cache, version, 0, movie.length, async () => { throw new Error("down"); })), /down/);
});

test("closing or aborting a joined stream releases the waiting Drive request", async (t) => {
  const cache = await HostCache.open(tempDir(t), secret, 100 * MIB, PLENTY);
  const version = "d".repeat(32);
  await put(cache, version, "start", 0, crypto.randomBytes(MIB));
  for (const how of ["destroy", "abort"]) {
    const body = new Readable({ read() {} });
    const controller = new AbortController();
    let signal;
    const stream = openCachedRange(cache, version, 0, 2 * MIB, async (_s, _e, sig) => {
      signal = sig;
      sig.addEventListener("abort", () => body.destroy(), { once: true });
      return body;
    }, controller.signal);
    stream.on("error", () => {});
    await new Promise((resolve) => stream.once("data", resolve));
    if (how === "destroy") stream.destroy(); else controller.abort();
    await new Promise((resolve) => stream.once("close", resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(signal.aborted, true, how);
    assert.equal(body.destroyed, true, how);
  }
});

test("a short or failed fill leaves nothing behind", async (t) => {
  const dir = tempDir(t);
  const cache = await HostCache.open(dir, secret, 100 * MIB, PLENTY);
  await assert.rejects(cache.write("e".repeat(32), "start", 0, 2 * MIB, () => pieces(Buffer.alloc(MIB))), /ended early/);
  await assert.rejects(cache.write("e".repeat(32), "start", 0, 2 * MIB, async () => { throw new Error("no"); }), /no/);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(cache.usedBytes, 0);
});

test("eviction spares wanted openings, keeps indexes longest, and leaves free disk space", async (t) => {
  let free = MIN_FREE_BYTES + 1000 * MIB;
  const cache = await HostCache.open(tempDir(t), secret, 3.5 * MIB, async () => free);
  const v = (c) => c.repeat(32);
  const one = Buffer.alloc(MIB, 1);
  const keep = new Set([`start:${v("1")}`, `meta:${v("1")}`, `start:${v("3")}`, `resume:${v("1")}`]);
  assert.equal(await put(cache, v("1"), "start", MIB, one, keep), true);
  assert.equal(await put(cache, v("2"), "start", 0, one, keep), true);
  assert.equal(await put(cache, v("1"), "meta", 0, one, keep), true);
  // Full: the unwanted opening goes first.
  assert.equal(await put(cache, v("3"), "start", 0, one, keep), true);
  assert.equal(cache.has("start", v("2")), false);
  // Only wanted parts are left: another opening does not fit, a resume window replaces an opening.
  assert.equal(await put(cache, v("4"), "start", 0, one, keep), false);
  assert.equal(await put(cache, v("1"), "resume", 9 * MIB, one, keep), true);
  assert.equal(cache.has("meta", v("1")), true);
  assert.equal(cache.has("start", v("1")) && cache.has("start", v("3")), false);

  free = MIN_FREE_BYTES - 1.5 * MIB;
  await cache.trim(keep);
  assert.equal(cache.has("start", v("1")) || cache.has("start", v("3")), false);
  assert.equal(cache.has("meta", v("1")), true, "indexes leave last");
  assert.equal(await put(cache, v("5"), "meta", 0, one, keep), false, "nothing is stored on a nearly full disk");
});

test("derived results persist by name, never pass for movie bytes, and never evict", async (t) => {
  const dir = tempDir(t);
  let cache = await HostCache.open(dir, secret, 2 * MIB, PLENTY);
  const version = "f".repeat(32);
  assert.equal(await cache.writeDerived(version, "init|a", Buffer.from("first")), true);
  assert.equal(await cache.writeDerived(version, "init|a", Buffer.from("second!")), true);
  assert.equal(await cache.writeDerived(version, "init|b", Buffer.from("other")), true);
  assert.equal(fs.readdirSync(dir).length, 2, "a new result replaces the old one of that name");
  cache = await HostCache.open(dir, secret, 2 * MIB, PLENTY);
  assert.equal(String(await cache.readDerived(version, "init|a")), "second!");
  assert.equal(await cache.readDerived(version, "init|c"), undefined);
  const at = Number(fs.readdirSync(dir)[0].split(".")[2]);
  assert.equal(cache.coveredTo(version, at), at);
  assert.equal(await cache.writeDerived(version, "big", Buffer.alloc(2 * MIB)), false);
  assert.equal(String(await cache.readDerived(version, "init|b")), "other");
  for (const name of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, name), Buffer.alloc(fs.statSync(path.join(dir, name)).size));
  assert.equal(await cache.readDerived(version, "init|a"), undefined, "a damaged result is recomputed");
});

// ----- filling -----

const el = (id, data) => {
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(data.length));
  size[0] = 0x01;
  return Buffer.concat([Buffer.from(id, "hex"), size, data]);
};
const num = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const dbl = (n) => { const b = Buffer.alloc(8); b.writeDoubleBE(n); return b; };

/** A Matroska file with a keyframe cluster every 5 s and its Cues at the end. */
function fakeMovie(clusters, clusterBytes) {
  const info = el("1549a966", Buffer.concat([el("2ad7b1", num(1_000_000)), el("4489", dbl(clusters * 5000))]));
  const video = el("ae", Buffer.concat([el("d7", Buffer.from([1])), el("83", Buffer.from([1])), el("86", Buffer.from("V_MPEGH/ISO/HEVC"))]));
  const tracks = el("1654ae6b", video);
  const seekFor = (pos) => el("114d9b74", el("4dbb", Buffer.concat([el("53ab", Buffer.from("1c53bb6b", "hex")), el("53ac", num(pos))])));
  const head = seekFor(0).length + info.length + tracks.length;
  const media = [];
  const cues = [];
  let at = head;
  for (let i = 0; i < clusters; i += 1) {
    const cluster = el("1f43b675", Buffer.concat([el("e7", num(i * 5000)), el("ec", crypto.randomBytes(clusterBytes))]));
    cues.push(el("bb", Buffer.concat([el("b3", num(i * 5000)), el("b7", Buffer.concat([el("f7", Buffer.from([1])), el("f1", num(at))]))])));
    media.push(cluster);
    at += cluster.length;
  }
  const body = Buffer.concat([seekFor(at), info, tracks, ...media, el("1c53bb6b", Buffer.concat(cues))]);
  return Buffer.concat([el("1a45dfa3", el("4282", Buffer.from("matroska"))), el("18538067", body)]);
}

test("filling stores the index, resume window and opening, then costs nothing until the resume moves", async (t) => {
  const file = fakeMovie(40, 4 * MIB);
  const cache = await HostCache.open(tempDir(t), secret, 1024 * MIB, PLENTY);
  const version = cache.versionOf("a.mkv", file.length, "1");
  const reads = [];
  const movie = {
    version, name: "a.mkv", size: file.length, resumeSec: 101,
    async open(start, end) { reads.push([start, end]); return Readable.from(pieces(file.subarray(start, end))); },
  };
  let blocked = true;
  const filler = new HostCacheFiller(cache, { movies: () => [movie], blocked: () => blocked, limiter: { take: async () => {} } });
  await filler.run();
  assert.equal(reads.length, 0, "nothing is read while somebody watches");

  blocked = false;
  await filler.run();
  assert.deepEqual(filler.status, { ready: 1, total: 1 });
  const layout = await readMatroskaLayout({ size: file.length }, undefined, async (s, e) => file.subarray(s, e + 1));
  const seg = layout.segments.find((s) => s.start <= 101 && 101 < s.start + s.duration);
  assert.ok(cache.coveredTo(version, seg.byteStart) >= seg.byteStart + HOST_CACHE_WINDOW_BYTES);
  // It rewinds 10 s and prerolls 5 s.
  const preroll = layout.segments.find((x) => x.start <= 86 && 86 < x.start + x.duration);
  assert.ok(preroll.byteStart < seg.byteStart);
  assert.ok(cache.coveredTo(version, preroll.byteStart) >= seg.byteStart + HOST_CACHE_WINDOW_BYTES, "the desktop player's earlier start is covered");
  assert.ok(cache.coveredTo(version, 0) >= HOST_CACHE_WINDOW_BYTES, "the opening follows the prefix without a gap");

  // Everything the HLS index reads now comes from disk, unchanged.
  const cachedRead = async (s, e) => {
    assert.ok(cache.coveredTo(version, s) > e, `index read ${s}-${e} is cached`);
    return collect(cache.read(version, s, e + 1));
  };
  assert.deepEqual((await readMatroskaLayout({ size: file.length }, undefined, cachedRead)).segments, layout.segments);

  // The desktop player reads from the Cues to the very end.
  const cuesAt = layout.segments.at(-1).byteEnd;
  assert.equal(cache.coveredTo(version, cuesAt), file.length);

  const settled = reads.length;
  await filler.run();
  assert.equal(reads.length, settled);

  const used = cache.usedBytes;
  movie.resumeSec = 171;
  await filler.run();
  assert.equal(reads.length, settled + 1, "one new window, no index download");
  assert.ok(cache.usedBytes <= used, "the old window is replaced");
  await filler.stop();
});

test("a cache filled before the tail was stored gets only the missing end", async (t) => {
  const file = Buffer.concat([fakeMovie(4, MIB), crypto.randomBytes(11_000)]);
  const cache = await HostCache.open(tempDir(t), secret, 1024 * MIB, PLENTY);
  const version = cache.versionOf("a.mkv", file.length, "1");
  await put(cache, version, "meta", 0, file.subarray(0, file.length - 11_000));
  await put(cache, version, "start", 1, file.subarray(1, 1000));
  const reads = [];
  const movie = { version, name: "a.mkv", size: file.length, resumeSec: 0,
    open: async (start, end) => { reads.push([start, end]); return Readable.from(pieces(file.subarray(start, end))); } };
  const filler = new HostCacheFiller(cache, { movies: () => [movie], blocked: () => false, limiter: { take: async () => {} } });
  await filler.run();
  await filler.run();
  assert.deepEqual(reads, [[file.length - 11_000, file.length]]);
  assert.ok((await collect(cache.read(version, 0, file.length))).equals(file));
  await filler.stop();
});

test("the new resume point is stored as soon as playback stops", async (t) => {
  const file = fakeMovie(40, MIB);
  const cache = await HostCache.open(tempDir(t), secret, 1024 * MIB, PLENTY);
  const version = cache.versionOf("a.mkv", file.length, "1");
  const movie = { version, name: "a.mkv", size: file.length, resumeSec: 0,
    open: async (start, end) => Readable.from(pieces(file.subarray(start, end))) };
  let blocked = false;
  const filler = new HostCacheFiller(cache, { movies: () => [movie], blocked: () => blocked, limiter: { take: async () => {} } });
  filler.runAfterPlayback();
  assert.equal(filler.filling, false, "nothing was playing");
  blocked = true;
  filler.runAfterPlayback();
  assert.equal(filler.filling, false);
  blocked = false;
  movie.resumeSec = 101;
  filler.runAfterPlayback();
  assert.equal(filler.filling, true);
  await filler.run();
  assert.equal(cache.has("resume", version), true);
  await filler.stop();
});

test("this PC's player reads the cache, continues from Drive, and never writes to it", async (t) => {
  const http = require("node:http");
  const { streamState } = require(path.join(dist, "rclone/state.js"));
  const prefetch = require(path.join(dist, "rclone/prefetch.js"));
  let file = crypto.randomBytes(12 * MIB);
  const asked = [];
  const server = http.createServer((req, res) => {
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    const end = to ? Math.min(Number(to), file.length - 1) : file.length - 1;
    asked.push([Number(from), end]);
    res.writeHead(206, { "content-range": `bytes ${from}-${end}/${file.length}`, "content-length": end - from + 1 });
    res.end(file.subarray(Number(from), end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const before = { port: streamState.streamBackendPort, auth: streamState.streamRcdAuthHeader, proc: streamState.streamProc };
  Object.assign(streamState, { streamBackendPort: server.address().port, streamRcdAuthHeader: "Basic x", streamProc: { exitCode: null, signalCode: null, killed: false } });
  const relPath = "Movies/App.mp4";
  const item = { Path: relPath, Name: "App.mp4", Size: file.length, MimeType: "video/mp4", ModTime: "2026-03-03T00:00:00Z" };
  const cache = await HostCache.open(tempDir(t), secret, 100 * MIB, PLENTY);
  t.after(() => {
    prefetch.setPlaybackDiskCache(() => null);
    prefetch.updatePrefetchPriorities(new Set(), new Set(), []);
    prefetch.disposeRangeCache();
    Object.assign(streamState, { streamBackendPort: before.port, streamRcdAuthHeader: before.auth, streamProc: before.proc });
    server.closeAllConnections();
    server.close();
  });
  const version = cache.versionOf(relPath, file.length, item.ModTime);
  await put(cache, version, "meta", 0, file.subarray(0, 8 * MIB));
  prefetch.setPlaybackDiskCache(() => cache);
  prefetch.updatePrefetchPriorities(new Set(), new Set(), [item]);
  const used = cache.usedBytes;

  const covered = await prefetch.openMovieRange(relPath, 100, 4 * MIB);
  assert.equal(covered.headers["content-range"], `bytes 100-${4 * MIB}/${file.length}`);
  assert.equal(covered.headers["content-type"], "video/mp4");
  assert.equal(covered.fromDisk, true);
  assert.ok((await collect(covered)).equals(file.subarray(100, 4 * MIB + 1)));
  assert.deepEqual(asked, [], "a covered range needs no Drive read");
  assert.equal(prefetch.takeDiskServedBytes(relPath), 4 * MIB - 99);
  assert.equal(prefetch.takeDiskServedBytes(relPath), 0);

  assert.ok((await collect(await prefetch.openMovieRange(relPath, 5))).equals(file.subarray(5)));
  assert.deepEqual(asked, [[8 * MIB, file.length - 1]]);

  // Through the player's own cache: the header and a start window that runs past the disk's end.
  asked.length = 0;
  const player = prefetch.rangeCacheFor({ relPath, encodedName: "" });
  const lookups = [];
  const shared = mediaCache({ size: file.length, read: async (kind) => { lookups.push(kind); }, has: async (kind) => kind === "start",
    write: (kind) => { lookups.push(`write ${kind}`); } });
  assert.equal(await player.prefetch({ startSec: 0, windowBytes: 9 * MIB, shared, diskCoveredTo: (at) => cache.coveredTo(version, at) }), true);
  assert.deepEqual(lookups, ["write index"], "disk replaces the shared lookups; only what other devices lack is published");
  assert.deepEqual(asked, [[8 * MIB, 9 * MIB - 1]]);

  assert.equal((await prefetch.openMovieRange(relPath, 9 * MIB, 9 * MIB + 9)).fromDisk, undefined, "a miss reads Drive as before");
  assert.equal(cache.usedBytes, used);

  // Drive now has another file under this name.
  file = crypto.randomBytes(11 * MIB);
  await assert.rejects(collect(await prefetch.openMovieRange(relPath, 0)), /not usable/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(cache.usedBytes, 0, "the outdated movie is dropped");
  assert.equal(prefetch.hasRangeCache(relPath), false);
});

test("the app opens the cache at launch without sharing, and only sharing fills it", async (t) => {
  const load = (name) => require(path.join(dist, name));
  const dir = tempDir(t);
  const relPath = "Movies/Launch.mkv";
  const data = crypto.randomBytes(MIB);
  const item = { Path: relPath, Name: "Launch.mkv", Size: data.length, MimeType: "video/x-matroska", ModTime: "2026-04-04T00:00:00Z" };
  const seeded = await HostCache.open(path.join(dir, "web-share-host-cache"), secret, 100 * MIB, PLENTY);
  await put(seeded, seeded.versionOf(relPath, data.length, item.ModTime), "meta", 0, data);
  fs.writeFileSync(path.join(dir, "web-share-settings.json"), JSON.stringify({ hostCacheGb: 10 }));
  t.mock.method(load("config.js"), "getDataDir", () => dir);
  t.mock.method(load("shared-cache.js"), "librarySecret", async () => secret);
  const service = load("web-share-host-cache-service.js");
  const prefetch = load("rclone/prefetch.js");
  prefetch.updatePrefetchPriorities(new Set(), new Set(), [item]);
  service.openHostCache();
  for (let i = 0; i < 100 && !service.activeHostCache(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.getHostCacheStatus().active, true);
  const stream = await prefetch.openMovieRange(relPath, 0);
  assert.equal(stream.fromDisk, true);
  assert.ok((await collect(stream)).equals(data));

  let asked = 0;
  service.startHostCache({ movies: () => { asked += 1; return []; }, blocked: () => false });
  for (let i = 0; i < 100 && !asked; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(asked, 1, "sharing starts the filler on the open cache");
  await service.setHostCacheSize(0);
  assert.equal(service.activeHostCache(), null);
  assert.equal(fs.existsSync(path.join(dir, "web-share-host-cache")), false);
  prefetch.setPlaybackDiskCache(() => null);
  prefetch.updatePrefetchPriorities(new Set(), new Set(), []);
});

test("a preload-sized HLS session keeps its first segments; longer playback drops them", () => {
  const { ContinuousHlsSession, HANDOFF_MAX_SEGMENTS } = require(path.join(dist, "web-share-hls-session.js"));
  const layout = { segments: Array.from({ length: 100 }, (_, i) => ({ start: i * 2, duration: 2 })) };
  const session = new ContinuousHlsSession({ startIndex: 10, layout });
  const segment = (index) => ({ index, chunks: [], bufferedBytes: 1000, complete: true, hasData: true, prefixDropped: false, consumers: new Set() });
  for (let i = 10; i < 24; i += 1) session.segments.set(i, segment(i));
  session.producingIndex = 24;
  session.totalBufferedBytes = 14_000;
  session.highestRequested = 10 + HANDOFF_MAX_SEGMENTS - 1;
  session.evictIfNeeded();
  assert.equal(session.canServe(10), true);
  session.highestRequested += 1;
  session.evictIfNeeded();
  assert.equal(session.canServe(10), false);
  assert.equal(session.canServe(session.highestRequested), true);
});

test("playback interrupts a fill, and a failing movie does not hold up the others", async (t) => {
  const cache = await HostCache.open(tempDir(t), secret, 1024 * MIB, PLENTY);
  let blocked = false;
  const movieFor = (name, open) => ({ version: cache.versionOf(name, 20 * MIB, "1"), name, size: 20 * MIB, resumeSec: 0, open });
  const data = crypto.randomBytes(20 * MIB);
  const good = movieFor("good.mp4", async (s, e) => Readable.from(pieces(data.subarray(s, e))));
  let tries = 0;
  const bad = movieFor("bad.mp4", async () => { tries += 1; throw new Error("Stream returned 404"); });
  const filler = new HostCacheFiller(cache, { movies: () => [bad, good], blocked: () => blocked, limiter: { take: async () => {} } });
  await filler.run();
  await filler.run();
  assert.equal(tries, 1, "a failed movie waits before a retry");
  assert.deepEqual(filler.status, { ready: 1, total: 2 });

  const stalled = movieFor("stalled.mp4", async () => { setTimeout(() => { blocked = true; }, 20); return new Readable({ read() {} }); });
  const second = new HostCacheFiller(cache, { movies: () => [stalled], blocked: () => blocked, limiter: { take: async () => {} } });
  await second.run();
  assert.equal(cache.has("meta", stalled.version), false);
});

test("the HLS source starts from disk without waiting for the Drive backend, and meters only Drive bytes", async (t) => {
  const load = (name) => require(path.join(dist, name));
  const host = load("web-share-host.js");
  const store = load("store.js");
  const cache = await HostCache.open(tempDir(t), secret, 100 * MIB, PLENTY);
  const movie = crypto.randomBytes(3 * MIB);
  Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex").copy(movie);
  const relPath = "Movies/HostCached.mkv";
  const modTime = "2026-02-02T00:00:00Z";
  await put(cache, cache.versionOf(relPath, movie.length, modTime), "meta", 0, movie.subarray(0, MIB));

  t.mock.method(store, "getLibrarySnapshot", () => ({ files: [{ Path: relPath, Name: "HostCached.mkv", Size: movie.length, MimeType: "video/x-matroska", ModTime: modTime }] }));
  t.mock.method(store, "getLocalLibraryItemsWithStatus", () => []);
  t.mock.method(store, "getDlnaSettings", () => ({}));
  t.mock.method(store, "getOverride", () => null);
  let backendUp;
  const backend = new Promise((resolve) => { backendUp = () => resolve({ ok: true }); });
  t.mock.method(load("rclone/stream-server.js"), "ensureStreamServer", () => backend);
  t.mock.method(load("rclone/prefetch.js"), "allowPlaybackPrefetch", () => {});
  const drive = t.mock.method(load("rclone/proxy.js"), "openPlaybackRangeStream", async (_p, start, end) =>
    Readable.from(pieces(movie.subarray(start, end === undefined ? undefined : end + 1))));
  t.mock.method(load("web-share-host-cache-service.js"), "activeHostCache", () => cache);
  host.invalidateSharedEntriesCache();
  t.after(() => host.invalidateSharedEntriesCache());

  let metered = 0;
  const source = await host.openHlsSource(host.movieIdFor(relPath), (stream) => { metered += 1; return stream; });
  assert.ok(source, "the backend is still starting");
  assert.ok((await collect(await source.createStream(0, 4095))).equals(movie.subarray(0, 4096)));
  assert.equal(drive.mock.callCount(), 0);
  assert.equal(metered, 0);

  // A first read past the cached opening (the tail, or a play from the middle) must wait for the backend.
  const middle = Promise.resolve(source.createStream(2 * MIB, movie.length - 1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drive.mock.callCount(), 0, "Drive is not read before the backend runs");
  backendUp();
  assert.ok((await collect(await middle)).equals(movie.subarray(2 * MIB)));
  assert.equal(metered, 1);
  drive.mock.resetCalls();
  metered = 0;

  t.mock.method(load("rclone/stream-server.js"), "ensureStreamServer", async () => ({ ok: false, error: "rclone was not found" }));
  await assert.rejects(async () => source.createStream(2 * MIB, movie.length - 1), /rclone was not found/);
  assert.equal(drive.mock.callCount(), 0);

  t.mock.method(load("rclone/stream-server.js"), "ensureStreamServer", async () => ({ ok: true }));
  assert.ok((await collect(await source.createStream(500, movie.length - 1))).equals(movie.subarray(500)));
  assert.deepEqual(drive.mock.calls.map((c) => c.arguments.slice(1, 3)), [[MIB, undefined]]);
  assert.equal(metered, 1);
});

test("the Sharing page shows and changes the host cache", async () => {
  const vm = require("node:vm");
  const node = () => ({ hidden: true, textContent: "", value: "", dataset: {}, handlers: {}, classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { this.handlers[type] = fn; }, setAttribute() {}, append() {}, replaceChildren() {}, querySelectorAll: () => [], children: [], style: {} });
  const nodes = { sharingPage: node(), sharingClients: node(), webShareMgmtCard: node(), webShareCacheBlock: node(), webShareCacheSize: node(), webShareCacheStatus: node() };
  const cache = { sizeGb: 25, usedBytes: 5.4 * 1024 ** 3, readyMovies: 38, totalMovies: 39, active: true, filling: true };
  const set = [];
  const sandbox = { window: {}, document: { hidden: false, createElement: node, addEventListener() {} }, setInterval: () => 1, clearInterval() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/sharing-page.js"), "utf8"), sandbox);
  const toasts = [];
  const page = sandbox.window.LumexSharingPage.init({
    $: (id) => nodes[id] || null,
    lumex: {
      getWebShareManagementState: async () => ({ viewerEnabled: false, gateway: {}, sessions: [], devices: [] }),
      getSharingActivity: async () => ({ clients: [], totals: {} }),
      getWebShareHostCache: async () => cache,
      setWebShareHostCache: async (gb) => { set.push(gb); return { ...cache, sizeGb: gb, usedBytes: 0, active: false }; },
    },
    showToast: (message) => toasts.push(message), getAllMovies: () => [], posterUrl: () => "", openSettingsToTab() {},
  });
  page.show();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.webShareCacheBlock.hidden, false);
  assert.equal(nodes.webShareCacheSize.value, "25");
  assert.equal(nodes.webShareCacheStatus.textContent, "5.4 GB of 25 GB · 38 of 39 movies ready · Filling");
  nodes.webShareCacheSize.value = "0";
  await nodes.webShareCacheSize.handlers.change();
  assert.deepEqual(set, [0]);
  assert.equal(nodes.webShareCacheStatus.hidden, true);
  assert.match(toasts[0], /turned off and deleted/);
});

test("mergeRanges joins overlapping and touching reads", () => {
  const all = Buffer.from("0123456789abcdef");
  const r = (s, e) => ({ start: s, data: all.subarray(s, e) });
  assert.deepEqual(mergeRanges([r(10, 12), r(0, 4), r(2, 6), r(6, 8), r(3, 5)]).map((x) => [x.start, String(x.data)]),
    [[0, "01234567"], [10, "ab"]]);
});
