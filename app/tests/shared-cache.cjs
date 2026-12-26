const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { SharedCache, mediaCache, configureSharedCache, sharedDerived } = require(path.join(dist, "main/shared-cache"));
const connection = { url: "https://sync.example", token: "fixture" };

test("the private bucket only receives ciphertext and cache hits authenticate both content and range", async () => {
  const secret = crypto.randomBytes(32);
  const bytes = crypto.randomBytes(600000);
  const id = crypto.randomUUID();
  const url = "https://fixture.t3.storageapi.dev/preload/v1/" + id;
  let reservation, uploaded, published = false;
  const requests = [];
  const request = async (target, options) => {
    if (String(target) === url) {
      requests.push(options);
      if (options.method === "PUT") {
        const parts = [];
        for await (const chunk of options.body) parts.push(chunk);
        uploaded = Buffer.concat(parts);
        return new Response(null);
      }
      return new Response(uploaded, { headers: { "content-length": String(uploaded.length) } });
    }
    const route = new URL(target).pathname;
    if (route.endsWith("/reserve")) {
      reservation = JSON.parse(options.body);
      return Response.json({ url, id });
    }
    if (route.endsWith("/complete/" + id)) {
      published = true;
      return new Response(null, { status: 204 });
    }
    // Even if the server gives us a mismatched object, authentication must fail.
    return Response.json({ url, bytes: uploaded.length });
  };
  const writer = new SharedCache(connection, async () => secret, request);
  const reader = new SharedCache(connection, async () => secret, request);
  await writer.write("resume", "movie.mkv", "v1/12", bytes);
  assert.ok(published);
  assert.equal(uploaded.length, bytes.length + 16 + 16, "salt plus one record tag");
  assert.equal(reservation.bytes, uploaded.length);
  assert.equal(JSON.stringify(reservation).includes("movie.mkv"), false);
  assert.deepEqual(Object.keys(reservation).sort(), ["bytes", "kind", "slot", "version"]);
  assert.equal(uploaded.includes(bytes.subarray(0, 64)), false);
  const read = (version = "v1/12", limit = bytes.length) => reader.read("resume", "movie.mkv", version, limit);
  assert.deepEqual(await read(), bytes);
  assert.equal(await read("v1/13"), undefined);
  assert.equal(await read("v2/12"), undefined);
  const count = requests.length;
  assert.equal(await read("v1/12", 100), undefined);
  assert.equal(requests.length, count);
  uploaded[20] ^= 1;
  assert.equal(await read(), undefined);
  assert.ok(requests.every(o => o.redirect === "error" && !o.headers?.Authorization));
});

test("no cache for local, disabled or unversioned media, and older sync servers back off", async (t) => {
  configureSharedCache(connection);
  t.after(() => configureSharedCache());
  const item = { Path: "movie.mkv", Size: 123, ModTime: "date" };
  assert.equal(mediaCache({ ...item, Path: "@local/movie.mkv" }), undefined);
  assert.equal(mediaCache({ ...item, ModTime: "" }), undefined);
  configureSharedCache();
  assert.equal(mediaCache(item), undefined);
  let calls = 0;
  const cache = new SharedCache(connection, async () => Buffer.alloc(32), async () => {
    calls++;
    return new Response(null, { status: 404 });
  });
  assert.equal(await cache.read("index", "test", "1", 10), undefined);
  await cache.write("index", "test", "1", Buffer.from("data"));
  assert.equal(calls, 1);
});

test("derived results are shared per movie version and name, apart from the seek index, and uploaded once", async () => {
  const secret = crypto.randomBytes(32);
  const objects = new Map();
  const slots = new Map();
  const kinds = [];
  const request = async (target, options) => {
    const url = String(target);
    if (objects.has(url)) {
      if (options.method !== "PUT") return new Response(objects.get(url), { headers: { "content-length": String(objects.get(url).length) } });
      const parts = [];
      for await (const chunk of options.body) parts.push(chunk);
      objects.set(url, Buffer.concat(parts));
      return new Response(null);
    }
    const route = new URL(url).pathname;
    if (route.includes("/complete/")) return new Response(null, { status: 204 });
    const { slot, version, kind } = JSON.parse(options.body);
    if (route.endsWith("/reserve")) {
      const id = crypto.randomUUID();
      const object = "https://fixture.t3.storageapi.dev/preload/v1/" + id;
      objects.set(object, Buffer.alloc(0));
      slots.set(slot, { version, object });
      kinds.push(kind);
      return Response.json({ url: object, id });
    }
    const hit = slots.get(slot);
    return Response.json(hit?.version === version ? { url: hit.object, bytes: objects.get(hit.object).length } : {});
  };
  const client = () => new SharedCache(connection, async () => secret, request);
  const settle = async (cache) => { await new Promise((r) => setTimeout(r, 20)); await cache.settled(); };
  const movie = { relPath: "movie.mkv", size: 123, modTime: "date" };
  const first = client();
  await first.write("index", "movie.mkv", JSON.stringify([123, "date"]), Buffer.from("seek index"));
  sharedDerived(movie, first).write("probe|a", Buffer.from("probe"));
  await settle(first);
  const second = client(); // Another start, or another device.
  const derived = sharedDerived(movie, second);
  assert.equal(String(await derived.read("probe|a")), "probe");
  assert.equal(await derived.read("probe|b"), undefined);
  assert.equal(await sharedDerived({ ...movie, modTime: "later" }, second).read("probe|a"), undefined);
  derived.write("probe|a", Buffer.from("probe"));
  await settle(second);
  assert.deepEqual(kinds, ["index", "index"], "only kinds that deployed servers accept, and no second upload");
  assert.equal(String(await second.read("index", "movie.mkv", JSON.stringify([123, "date"]), 100)), "seek index");
  assert.equal(sharedDerived({ ...movie, modTime: "" }, second), undefined);
  assert.equal(sharedDerived(movie), undefined, "off without a sync server");
});

// A fake bucket serving one stored object, optionally rewritten or released record by record.
function bucket(secret) {
  const id = crypto.randomUUID();
  const url = "https://fixture.t3.storageapi.dev/preload/v1/" + id;
  const state = { stored: undefined, serve: undefined, gate: undefined, lookup: undefined };
  const request = async (target, options) => {
    if (String(target) === url) {
      if (options.method === "PUT") {
        const parts = [];
        for await (const chunk of options.body) parts.push(chunk);
        state.stored = Buffer.concat(parts);
        return new Response(null);
      }
      const body = state.serve ?? state.stored;
      const split = 16 + 1024 * 1024 + 16;
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(body.subarray(0, split));
          if (state.gate) await state.gate;
          controller.enqueue(body.subarray(split));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-length": String(body.length) } });
    }
    const route = new URL(target).pathname;
    if (route.endsWith("/reserve")) return Response.json({ url, id });
    if (route.endsWith("/complete/" + id)) return new Response(null, { status: 204 });
    state.lookup = JSON.parse(options.body);
    const body = state.serve ?? state.stored;
    return Response.json(body ? { url, bytes: body.length } : {});
  };
  return { state, cache: new SharedCache(connection, async () => secret, request) };
}

async function collect(opened) {
  const parts = [];
  try {
    for await (const record of opened.records) parts.push(record);
  } catch {
    return { parts, failed: true };
  }
  return { parts, failed: false };
}

test("a shared window streams authenticated 1 MiB records before the whole object arrives", async () => {
  const secret = crypto.randomBytes(32);
  const data = crypto.randomBytes(3.5 * 1024 * 1024);
  const { state, cache } = bucket(secret);
  await cache.write("start", "movie.mkv", "v/1", data);
  assert.equal(state.stored.length, data.length + 16 + 4 * 16);
  const gate = Promise.withResolvers();
  state.gate = gate.promise;
  const opened = await cache.stream("start", "movie.mkv", "v/1", data.length);
  assert.equal(opened.length, data.length);
  const iterator = opened.records[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.deepEqual(first.value, data.subarray(0, 1024 * 1024), "the first record is usable while the rest is still in flight");
  gate.resolve();
  const rest = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
  assert.deepEqual(Buffer.concat([first.value, ...rest]), data);
  assert.deepEqual(await cache.read("start", "movie.mkv", "v/1", data.length), data);
});

test("tampered, reordered and truncated objects stop at the last verified record", async () => {
  const secret = crypto.randomBytes(32);
  const data = crypto.randomBytes(3 * 1024 * 1024 + 5);
  const { state, cache } = bucket(secret);
  await cache.write("resume", "movie.mkv", "v/1", data);
  const record = 1024 * 1024 + 16;
  const stream = () => cache.stream("resume", "movie.mkv", "v/1", data.length);

  state.serve = Buffer.from(state.stored);
  state.serve[16 + record + 100] ^= 1;
  let result = await collect(await stream());
  assert.equal(result.failed, true);
  assert.deepEqual(Buffer.concat(result.parts), data.subarray(0, 1024 * 1024), "only record 1 is released");

  const salt = state.stored.subarray(0, 16);
  const records = [0, 1, 2, 3].map((i) => state.stored.subarray(16 + i * record, 16 + (i + 1) * record));
  state.serve = Buffer.concat([salt, records[1], records[0], records[2], records[3]]);
  result = await collect(await stream());
  assert.equal(result.failed, true);
  assert.equal(result.parts.length, 0, "swapped records fail at once");

  // Dropping the final record changes the length every record is bound to.
  state.serve = state.stored.subarray(0, 16 + 3 * record);
  const short = await stream();
  if (short) {
    result = await collect(short);
    assert.equal(result.failed, true);
    assert.equal(result.parts.length, 0);
  }
  // A record lifted out of a longer object can't pose as a complete shorter one.
  state.serve = Buffer.concat([salt, records[0]]);
  result = await collect(await stream());
  assert.equal(result.failed, true);
  state.serve = undefined;
  assert.deepEqual(await cache.read("resume", "movie.mkv", "v/1", data.length), data);
});

test("seeding checks presence without downloading and waits for uploads to settle", async () => {
  const secret = crypto.randomBytes(32);
  const { state, cache } = bucket(secret);
  assert.equal(await cache.has("start", "movie.mkv", "v/1"), false);
  const upload = cache.write("start", "movie.mkv", "v/1", crypto.randomBytes(2 * 1024 * 1024));
  await cache.settled();
  await upload;
  assert.ok(state.stored);
  assert.equal(await cache.has("start", "movie.mkv", "v/1"), true);
  assert.equal(state.lookup.touch, false, "a check is not a use");
  await cache.read("start", "movie.mkv", "v/1", 4 * 1024 * 1024);
  assert.equal(state.lookup.touch, undefined);
});

test("usage is optional: an older server without the route doesn't switch the cache off", async () => {
  let lookups = 0;
  const cache = new SharedCache(connection, async () => crypto.randomBytes(32), async (target) => {
    const route = new URL(target).pathname;
    if (route.endsWith("/usage")) return new Response(null, { status: 404 });
    lookups++;
    return Response.json({});
  });
  assert.equal(await cache.usage(), undefined);
  assert.equal(await cache.has("index", "movie.mkv", "v/1"), false);
  assert.equal(lookups, 1, "lookups still run after a missing usage route");
  const current = new SharedCache(connection, async () => Buffer.alloc(32), async () => Response.json({ bytes: 10, limit: 100 }));
  assert.deepEqual(await current.usage(), { bytes: 10, limit: 100 });
});

test("a failed key derivation is retried a minute later, once for all callers, without delaying lookups", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const failure of ["undefined", "rejected"]) {
    const secret = crypto.randomBytes(32);
    const attempts = [];
    const derive = () => {
      const attempt = Promise.withResolvers();
      attempts.push(attempt);
      return attempt.promise;
    };
    let lookups = 0;
    const cache = new SharedCache(connection, derive, async () => { lookups++; return Response.json({}); });
    const has = () => cache.has("start", "movie.mkv", "v/1");

    // The first attempt is shared and waited for, as at launch.
    const first = [has(), has()];
    await new Promise(setImmediate);
    assert.equal(attempts.length, 1);
    if (failure === "undefined") attempts[0].resolve(undefined);
    else attempts[0].reject(new Error("rclone timed out"));
    assert.deepEqual(await Promise.all(first), [false, false]);
    assert.equal(lookups, 0, "no key, no lookup");

    t.mock.timers.tick(59_000);
    assert.equal(await has(), false);
    assert.equal(attempts.length, 1, "no new rclone process within a minute");

    // A retry runs in the background: lookups miss at once instead of waiting up to 5 s for rclone.
    t.mock.timers.tick(2_000);
    assert.deepEqual(await Promise.all([has(), has(), has()]), [false, false, false]);
    assert.equal(attempts.length, 2, "concurrent callers share one attempt");
    assert.equal(lookups, 0);
    attempts[1].resolve(secret);
    await new Promise(setImmediate);

    assert.equal(await has(), false, "a real lookup, which this server answers with a miss");
    assert.equal(lookups, 1);
    t.mock.timers.tick(10 * 60_000);
    await has();
    assert.equal(attempts.length, 2, "a success is kept for the session");
    assert.equal(lookups, 2);
  }
});
