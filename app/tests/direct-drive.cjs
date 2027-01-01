// The first bytes of a jump, read straight from Drive (src/main/rclone/direct-drive.ts), against a fake
// Drive and a fake rclone. Nothing here reaches the network.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const test = require("node:test");
const { xsalsa20poly1305 } = require("@noble/ciphers/salsa");

const dist = path.join(__dirname, "..", "dist", "main");
const { REMOTE_NAME } = require(path.join(dist, "config.js"));
const { deriveDataKey, revealPassword, DIRECT_LEAD_BYTES } = require(path.join(dist, "rclone/direct-drive.js"));
const { streamState } = require(path.join(dist, "rclone/state.js"));

// Written by rclone itself: `rclone copy` to a crypt remote with these obscured passwords.
const REAL = {
  password: "8LyqwUMqZiU1wzqadAcotQ7oksszN4VkCRO-FCw",
  password2: "7K8mN8FRNfaFrFD7t5DR-Fk1VpY1eaZryA",
  plain: Buffer.from("Lumex reads this through rclone or straight from Drive."),
  sealed: Buffer.from("UkNMT05FAACR35lOnpkXF2pf8jCOQJqcqUgcEl4xDXBtGFTp8ApNiGf3b687KNuLwrtF4cqlDgRfIDljaAJldcvCRjZZwI/DeVJ7GIET7z+iZyH6lrg2usfORbnCNRAExbDWzqS8mQ==", "base64"),
};
const BLOCK = 64 * 1024;
const MIB = 1024 * 1024;
const ID = "drive-file-id-0001";

/** rclone's format, with a nonce whose block counter carries over several bytes. */
async function seal(plain) {
  const key = await deriveDataKey(revealPassword(REAL.password), revealPassword(REAL.password2));
  const nonce = Buffer.concat([Buffer.from([0xfe, 0xff, 0xff]), crypto.randomBytes(21)]);
  const parts = [Buffer.from("RCLONE\0\0", "latin1"), nonce];
  const base = BigInt(`0x${Buffer.from(nonce).reverse().toString("hex")}`);
  for (let block = 0; block * BLOCK < plain.length; block += 1) {
    const value = (base + BigInt(block)) & ((1n << 192n) - 1n);
    const blockNonce = Buffer.from(value.toString(16).padStart(48, "0"), "hex").reverse();
    parts.push(Buffer.from(xsalsa20poly1305(key, blockNonce).encrypt(plain.subarray(block * BLOCK, (block + 1) * BLOCK))));
  }
  return Buffer.concat(parts);
}

async function collect(stream) {
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  return Buffer.concat(parts);
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fake rclone (control port and decrypted files) and fake Drive (encrypted file), and a fresh prefetch module. */
async function setup(t, { plain, sealed, config = {}, drive = {} }) {
  const item = { Path: "Movie/Movie.mkv", Name: "Movie.mkv", Size: plain.length, ModTime: "2026-01-01T00:00:00Z", IsDir: false };
  const seen = { drive: [], rclone: [], rc: [] };
  const settings = {
    [REMOTE_NAME]: { type: "crypt", remote: "base:movies", password: REAL.password, password2: REAL.password2, ...config.crypt },
    base: { type: "drive", token: JSON.stringify({ access_token: "token-1", expiry: new Date(Date.now() + 3600_000).toISOString() }), ...config.base },
  };
  const parseRange = (header, size) => {
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(header);
    return [Number(from), to ? Math.min(Number(to), size - 1) : size - 1];
  };
  const rclone = http.createServer((req, res) => {
    if (req.method === "POST") {
      seen.rc.push(req.url);
      const answers = { "/operations/stat": { item: { ID, Size: plain.length } }, "/config/dump": settings };
      res.end(JSON.stringify(answers[req.url] ?? {}));
      return;
    }
    const [from, to] = parseRange(req.headers.range, plain.length);
    seen.rclone.push([from, to]);
    res.writeHead(206, { "Content-Range": `bytes ${from}-${to}/${plain.length}`, "Content-Length": to - from + 1 });
    res.end(plain.subarray(from, to + 1));
  });
  const google = http.createServer((req, res) => {
    const [from, to] = parseRange(req.headers.range, sealed.length);
    seen.drive.push([from, to]);
    assert.equal(req.headers.authorization, "Bearer token-1");
    assert.equal(req.url, `/drive/v3/files/${ID}?alt=media&supportsAllDrives=true`);
    if (from > 0 && drive.answer?.(res, from, to)) return;
    res.writeHead(206, { "Content-Range": `bytes ${from}-${to}/${sealed.length}`, "Content-Length": to - from + 1 });
    res.end(sealed.subarray(from, to + 1));
  });
  await Promise.all([listen(rclone), listen(google)]);

  const realRequest = https.request;
  https.request = (options, callback) => {
    assert.equal(options.host, "www.googleapis.com");
    return http.request({ ...options, agent: undefined, host: "127.0.0.1", port: google.address().port }, callback);
  };
  const before = { ...streamState };
  const address = `127.0.0.1:${rclone.address().port}`;
  Object.assign(streamState, {
    streamBackendPort: rclone.address().port, streamRcdAddr: address, streamRcdAuthHeader: "Basic x",
    streamProc: { exitCode: null, signalCode: null, killed: false },
  });
  for (const name of ["rclone/direct-drive.js", "rclone/prefetch.js"]) delete require.cache[path.join(dist, name)];
  const prefetch = require(path.join(dist, "rclone/prefetch.js"));
  const { DirectDrive } = require(path.join(dist, "rclone/direct-drive.js"));
  prefetch.updatePrefetchPriorities(new Set(), new Set(), [item]);
  t.after(() => {
    https.request = realRequest;
    prefetch.disposeRangeCache();
    for (const key of ["streamBackendPort", "streamRcdAddr", "streamRcdAuthHeader", "streamProc"]) streamState[key] = before[key];
    for (const server of [rclone, google]) { server.closeAllConnections(); server.close(); }
  });
  const direct = new DirectDrive(REMOTE_NAME);
  const read = async (start, end) => {
    const lead = direct.open(item, start, end, new AbortController().signal);
    assert.ok(lead, "ready");
    return collect(lead);
  };
  /** The first jump goes through rclone and gets the movie ready; from then on the module reads directly. */
  const warm = async () => {
    await collect(await prefetch.openMovieRange(item.Path, 1, 1, { urgent: true }));
    for (let i = 0; i < 100 && !seen.drive.length; i += 1) await wait(10);
    await wait(30);
    seen.drive.length = seen.rclone.length = 0;
  };
  return { item, seen, direct, read, prefetch, warm };
}

const movie = async (size) => {
  const plain = crypto.randomBytes(size);
  return { plain, sealed: await seal(plain) };
};

test("decrypts a file written by rclone", async (t) => {
  const { direct, item, read } = await setup(t, REAL);
  await direct.prepare(item);
  assert.ok((await read(0, REAL.plain.length)).equals(REAL.plain));
  assert.ok((await read(7, 20)).equals(REAL.plain.subarray(7, 20)));
});

test("passwords are kept as bytes, not text", async (t) => {
  const raw = Buffer.from([0xff, 0xfe, 0x80, 0x00, 0xc3]);
  const iv = Buffer.alloc(16, 7);
  const cipher = crypto.createCipheriv("aes-256-ctr", Buffer.from("9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638", "hex"), iv);
  assert.deepEqual(revealPassword(Buffer.concat([iv, cipher.update(raw)]).toString("base64url")), raw);
});

test("reads any range across blocks, up to the short last one", async (t) => {
  const file = await movie(5 * BLOCK + 1234);
  const { direct, item, read, seen } = await setup(t, file);
  await direct.prepare(item);
  for (const [start, end] of [[1, 2], [BLOCK - 1, BLOCK + 1], [BLOCK, 2 * BLOCK], [100, 3 * BLOCK + 5], [5 * BLOCK + 3, file.plain.length], [4 * BLOCK, file.plain.length]]) {
    seen.drive.length = 0;
    assert.ok((await read(start, end)).equals(file.plain.subarray(start, end)), `${start}-${end}`);
    assert.equal(seen.drive.length, 1, "one request");
  }
});

test("setups it does not cover are left to rclone", async (t) => {
  const file = await movie(BLOCK);
  for (const config of [
    { crypt: { type: "alias" } }, { crypt: { no_data_encryption: "true" } }, { crypt: { password: "" } },
    { crypt: { remote: "/a/local/folder" } }, { base: { type: "s3" } }, { base: { token: undefined } },
  ]) {
    await t.test(JSON.stringify(config), async (t) => {
      const { direct, item, seen } = await setup(t, { ...file, config });
      await direct.prepare(item);
      assert.equal(direct.open(item, 1, 2, new AbortController().signal), null);
      await direct.prepare(item);
      assert.equal(seen.drive.length, 0);
      assert.equal(seen.rc.length, 2, "and does not ask again");
    });
  }
});

test("a login about to expire is not used", async (t) => {
  const file = await movie(BLOCK);
  const token = JSON.stringify({ access_token: "token-1", expiry: new Date(Date.now() + 10_000).toISOString() });
  const { direct, item, seen } = await setup(t, { ...file, config: { base: { token } } });
  await direct.prepare(item);
  assert.equal(direct.open(item, 1, 2, new AbortController().signal), null);
  assert.equal(seen.drive.length, 0);
});

test("a jump takes its first bytes from Drive and the rest from rclone, without a gap", async (t) => {
  const file = await movie(DIRECT_LEAD_BYTES + 3 * MIB);
  const { item, seen, prefetch, warm } = await setup(t, file);
  await warm();
  const start = MIB + 17;
  const response = await prefetch.openMovieRange(item.Path, start, undefined, { urgent: true });
  assert.equal(response.statusCode, 206);
  assert.equal(response.headers["content-range"], `bytes ${start}-${file.plain.length - 1}/${file.plain.length}`);
  assert.ok(!response.fromDisk);
  assert.ok((await collect(response)).equals(file.plain.subarray(start)));
  assert.equal(seen.drive.length, 1);
  assert.deepEqual(seen.rclone, [[start + DIRECT_LEAD_BYTES, file.plain.length - 1]]);
});

test("only a waiting viewer gets the extra request; short reads need just the direct one", async (t) => {
  const file = await movie(DIRECT_LEAD_BYTES + 3 * MIB);
  const { item, seen, prefetch, warm } = await setup(t, file);
  await warm();
  assert.ok((await collect(await prefetch.openMovieRange(item.Path, 9))).equals(file.plain.subarray(9)));
  assert.equal(seen.drive.length, 0);
  assert.equal(seen.rclone.length, 1);
  assert.ok((await collect(await prefetch.openMovieRange(item.Path, 9, 2 * MIB))).equals(file.plain.subarray(9, 2 * MIB + 1)));
  assert.equal(seen.drive.length, 1);
  assert.equal(seen.rclone.length, 1);
});

test("warming a title nobody opened does not get it ready", async (t) => {
  const file = await movie(BLOCK);
  const { item, seen, prefetch } = await setup(t, file);
  await collect(await prefetch.openMovieRange(item.Path, 1, 100));
  await wait(50);
  assert.equal(seen.rc.length + seen.drive.length, 0);
});

test("rclone takes over when Drive refuses, and Drive is left alone for a while", async (t) => {
  const file = await movie(3 * MIB);
  const { item, seen, prefetch, warm } = await setup(t, { ...file, drive: { answer: (res) => { res.writeHead(403); res.end(); return true; } } });
  await warm();
  for (let i = 0; i < 2; i += 1) assert.ok((await collect(await prefetch.openMovieRange(item.Path, 500, undefined, { urgent: true }))).equals(file.plain.subarray(500)));
  assert.equal(seen.drive.length, 1);
  assert.equal(seen.rclone.length, 2);
});

test("rclone takes over when Drive does not answer in time", async (t) => {
  const file = await movie(3 * MIB);
  const { item, prefetch, warm } = await setup(t, { ...file, drive: { answer: () => true } });
  await warm();
  const started = Date.now();
  assert.ok((await collect(await prefetch.openMovieRange(item.Path, 500, undefined, { urgent: true }))).equals(file.plain.subarray(500)));
  assert.ok(Date.now() - started < 3000);
});

test("rclone continues at the exact byte when Drive breaks off, or a later block is damaged", async (t) => {
  const file = await movie(12 * BLOCK);
  for (const kind of ["cut", "damaged"]) {
    await t.test(kind, async (t) => {
      const { item, seen, prefetch, warm } = await setup(t, { ...file, drive: { answer: (res, from, to) => {
        const body = Buffer.from(file.sealed.subarray(from, to + 1));
        res.writeHead(206, { "Content-Range": `bytes ${from}-${to}/${file.sealed.length}`, "Content-Length": body.length });
        if (kind === "cut") { res.write(body.subarray(0, 5 * BLOCK)); setTimeout(() => res.destroy(), 50); }
        else { body[5 * (BLOCK + 16) + 9] ^= 1; res.end(body); }
        return true;
      } } });
      await warm();
      assert.ok((await collect(await prefetch.openMovieRange(item.Path, 500, undefined, { urgent: true }))).equals(file.plain.subarray(500)));
      assert.equal(seen.rclone.length, 1);
      assert.equal(seen.rclone[0][0] % BLOCK, 0);
      assert.ok(seen.rclone[0][0] >= 4 * BLOCK);
    });
  }
});

test("a file of another size than the library says is never used", async (t) => {
  const file = await movie(4 * BLOCK);
  const { direct, item } = await setup(t, { plain: file.plain.subarray(0, -1), sealed: file.sealed });
  await direct.prepare(item);
  assert.equal(direct.open(item, 1, 2, new AbortController().signal), null);
});

test("closing the player's request ends both reads", async (t) => {
  const file = await movie(DIRECT_LEAD_BYTES + 3 * MIB);
  let closed = 0;
  const { item, prefetch, warm } = await setup(t, { ...file, drive: { answer: (res, from, to) => {
    res.on("close", () => { closed += 1; });
    res.writeHead(206, { "Content-Range": `bytes ${from}-${to}/${file.sealed.length}`, "Content-Length": to - from + 1 });
    res.write(file.sealed.subarray(from, from + 2 * (BLOCK + 16)));
    return true;
  } } });
  await warm();
  const response = await prefetch.openMovieRange(item.Path, BLOCK, undefined, { urgent: true });
  await new Promise((resolve) => response.once("data", resolve));
  response.destroy();
  for (let i = 0; i < 50 && !closed; i += 1) await wait(10);
  assert.equal(closed, 1);
});

test("scattered subtitle reads use Drive directly, and rclone for whatever it cannot deliver", async (t) => {
  const { scatteredTrackSource } = require(path.join(dist, "track-source.js"));
  const { readRange } = require(path.join(dist, "web-share-hls-workers.js"));
  const bytes = Buffer.from("0123456789");
  const item = { Path: "A.mkv", Size: 10, ModTime: "x" };
  let mode = "ok", prepared = 0;
  const drive = { prepare: async () => { prepared += 1; }, open: (_item, start, end) => mode === "none" ? null : (async function* () {
    yield bytes.subarray(start, start + 1);
    if (mode === "broken") throw new Error("Drive stopped answering");
    yield bytes.subarray(start + 1, end);
  })() };
  const rclone = require(path.join(dist, "rclone.js"));
  const server = http.createServer((req, res) => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(req.headers.range).map(Number);
    res.writeHead(206, { "Content-Range": `bytes ${from}-${to}/10` });
    res.end(bytes.subarray(from, to + 1).toString().replace(/./g, "r"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  t.mock.method(require(path.join(dist, "rclone/stream-server.js")), "ensureStreamServer", async () => ({ ok: true, url: `http://127.0.0.1:${server.address().port}/A.mkv` }));
  assert.equal(typeof rclone.ensureStreamServer, "function");
  const source = scatteredTrackSource(item, drive);
  const read = async () => (await readRange(source, 2, 5)).toString();
  assert.equal(await read(), "2345");
  mode = "broken";
  assert.equal(await read(), "rrrr", "nothing from the broken read is kept");
  mode = "none";
  assert.equal(await read(), "rrrr");
  assert.equal(prepared, 3);
});
