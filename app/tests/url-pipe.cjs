const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const publicDownload = require("./helpers/public-download.cjs");
const crypto = require("node:crypto");
const { Writable } = require("node:stream");
const path = require("node:path");

const {
  resolveStreamFilename,
  openUrlForRamPipe,
  pumpStreamWithRamBuffer,
} = require(path.join(__dirname, "..", "dist", "main", "url-pipe.js"));

test("resolveStreamFilename prefers explicit name, then Content-Disposition, then URL tail", () => {
  assert.equal(
    resolveStreamFilename("Custom.mkv", 'attachment; filename="Other.mkv"', "https://cdn.example/dl"),
    "Custom.mkv",
  );
  assert.equal(
    resolveStreamFilename("", 'attachment; filename="Movie.2024.2160p.mkv"', "https://cdn.example/dl"),
    "Movie.2024.2160p.mkv",
  );
  assert.equal(
    resolveStreamFilename("", "attachment; filename*=UTF-8''My%20Movie%204K.mkv", "https://cdn.example/dl"),
    "My Movie 4K.mkv",
  );
  assert.equal(
    resolveStreamFilename("", null, "https://cdn.example/files/Interstellar%20(2014).mkv?token=abc"),
    "Interstellar (2014).mkv",
  );
  assert.equal(
    resolveStreamFilename("../../evil/name.mkv", null, "https://cdn.example/dl"),
    "name.mkv",
  );
});

test("openUrlForRamPipe streams known Content-Length and refuses chunked or error responses", async (t) => {
  publicDownload(t);
  const payload = crypto.randomBytes(256 * 1024);
  Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex").copy(payload);
  let seenCookie = "";
  let seenEncoding = "";

  const server = http.createServer((req, res) => {
    seenCookie = req.headers.cookie || "";
    seenEncoding = req.headers["accept-encoding"] || "";
    if (req.url === "/movie") {
      res.writeHead(200, {
        "Content-Length": String(payload.length),
        "Content-Disposition": 'attachment; filename="Sample.Movie.mkv"',
      });
      res.end(payload);
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "Transfer-Encoding": "chunked" });
      res.end(payload);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const ac = new AbortController();
  const opened = await openUrlForRamPipe(
    `https://downloads.example:${port}/movie`,
    "",
    "session=abc",
    ac.signal,
  );
  assert.ok(opened, "expected RAM pipe stream to open");
  assert.equal(opened.contentLength, payload.length);
  assert.equal(opened.filename, "Sample.Movie.mkv");
  assert.equal(seenCookie, "session=abc");
  assert.equal(seenEncoding, "identity");

  const chunks = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });

  const result = await pumpStreamWithRamBuffer(opened.body, sink, opened.contentLength, {
    maxBufferBytes: 2 * 1024 * 1024,
    signal: ac.signal,
  });
  assert.equal(result.bytesTransferred, payload.length);
  assert.deepEqual(Buffer.concat(chunks), payload);

  const chunked = await openUrlForRamPipe(`https://downloads.example:${port}/chunked`, "", "", ac.signal);
  assert.equal(chunked, null, "missing Content-Length must be refused");

  const missing = await openUrlForRamPipe(`https://downloads.example:${port}/404`, "", "", ac.signal);
  assert.equal(missing, null, "non-200 status must be refused");
});

test("download headers determine the extension and preserve the original response bytes", async (t) => {
  publicDownload(t);
  const mkv = Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex");
  const mp4 = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
  const webm = Buffer.from("1a45dfa3874282847765626d", "hex");
  const bodies = { "/dl": mkv, "/wrong.mkv": mp4, "/named": webm, "/": mkv, "/bad.mkv": Buffer.from("<html>not a movie</html>") };
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const body = bodies[req.url];
    res.writeHead(200, { "Content-Length": body.length,
      ...(req.url === "/named" ? { "Content-Disposition": 'attachment; filename="Movie.2024"' } : {}) });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `https://downloads.example:${server.address().port}`;
  for (const [url, explicit, expected] of [
    ["/dl", "", "dl.mkv"], ["/dl", "My Movie", "My Movie.mkv"],
    ["/wrong.mkv", "", "wrong.mp4"], ["/named", "", "Movie.2024.webm"],
    ["/", "", "download.mkv"],
  ]) {
    const before = requests.length;
    const opened = await openUrlForRamPipe(base + url, explicit, "", new AbortController().signal);
    assert.equal(opened.filename, expected);
    assert.deepEqual(Buffer.from(await new Response(opened.body).arrayBuffer()), bodies[url]);
    assert.equal(requests.length, before + 1, "Inspection must reuse the same download response");
  }
  await assert.rejects(openUrlForRamPipe(base + "/bad.mkv", "Movie.mkv", "", new AbortController().signal), /blocked/);
});

test("pumpStreamWithRamBuffer buffers ahead while destination is blocked (full-duplex)", async () => {
  const chunkCount = 16;
  const chunkSize = 64 * 1024;
  const totalBytes = chunkCount * chunkSize;
  const sourceChunks = Array.from({ length: chunkCount }, () => crypto.randomBytes(chunkSize));

  let produced = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (produced < sourceChunks.length) {
        controller.enqueue(sourceChunks[produced]);
        produced += 1;
      } else {
        controller.close();
      }
    },
  });

  // Consumer stalls on the very first write until we release it, simulating an active Drive chunk upload.
  const received = [];
  let releaseFirstWrite = null;
  let firstWriteStarted = null;
  const firstWritePromise = new Promise((resolve) => {
    firstWriteStarted = resolve;
  });

  const sink = new Writable({
    highWaterMark: chunkSize,
    write(chunk, _enc, cb) {
      received.push(Buffer.from(chunk));
      if (received.length === 1) {
        firstWriteStarted();
        releaseFirstWrite = cb;
      } else {
        cb();
      }
    },
  });

  const pumpPromise = pumpStreamWithRamBuffer(body, sink, totalBytes, {
    maxBufferBytes: 2 * 1024 * 1024,
  });

  await firstWritePromise;
  // Give the producer microtasks a moment to read ahead while sink is stalled.
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(
    produced,
    chunkCount,
    "producer must keep reading ahead into RAM buffer while destination is blocked",
  );

  // Release the stalled consumer and verify every byte lands intact.
  releaseFirstWrite();
  const res = await pumpPromise;
  assert.equal(res.bytesTransferred, totalBytes);
  assert.deepEqual(Buffer.concat(received), Buffer.concat(sourceChunks));
});

test("pumpStreamWithRamBuffer rejects on truncated stream", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(1024, 1));
      controller.close();
    },
  });

  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });

  await assert.rejects(
    () => pumpStreamWithRamBuffer(body, sink, 4096),
    /Download ended early: received 1024 of 4096 bytes/,
  );
});

test("openUrlForRamPipe rejects initial plaintext http://, non-https schemes, and embedded credentials before DNS or network", async (t) => {
  const { requests, lookups } = publicDownload(t);
  const rejectedUrls = [
    "http://downloads.example/movie.mkv",
    "HTTP://downloads.example/movie.mkv",
    "ftp://downloads.example/movie.mkv",
    "file:///etc/passwd",
    "https://user:pass@downloads.example/movie.mkv",
    "https://user@downloads.example/movie.mkv",
    "https://:pass@downloads.example/movie.mkv",
    "http://127.0.0.1:8080/movie.mkv",
  ];

  for (const rawUrl of rejectedUrls) {
    await assert.rejects(
      () => openUrlForRamPipe(rawUrl, "movie.mkv", "session=secret", new AbortController().signal),
      /Downloads require an HTTPS URL without embedded credentials/,
      `expected ${rawUrl} to reject before making any request`,
    );
  }

  assert.equal(lookups.length, 0, "rejected initial URLs must never trigger DNS lookups");
  assert.equal(requests.length, 0, "rejected initial URLs must never open an HTTPS request");
});

test("openUrlForRamPipe blocks loopback, private, link-local, CGNAT, ULA, IPv4-mapped IPv6, unspecified, and special ranges", async (t) => {
  const mkv = Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex");
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Length": String(mkv.length) });
    res.end(mkv);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address();

  const blockedDnsEntries = [
    // Loopback
    { label: "loopback 127.0.0.1", host: "127.0.0.1", family: 4 },
    { label: "loopback 127.0.0.2", host: "127.0.0.2", family: 4 },
    { label: "loopback 127.255.255.254", host: "127.255.255.254", family: 4 },
    { label: "IPv6 loopback ::1", host: "::1", family: 6 },
    // RFC 1918 private ranges
    { label: "RFC1918 10.0.0.0/8 low", host: "10.0.0.1", family: 4 },
    { label: "RFC1918 10.0.0.0/8 high", host: "10.255.255.254", family: 4 },
    { label: "RFC1918 172.16.0.0/12 low", host: "172.16.0.1", family: 4 },
    { label: "RFC1918 172.16.0.0/12 high", host: "172.31.255.254", family: 4 },
    { label: "RFC1918 192.168.0.0/16 low", host: "192.168.0.1", family: 4 },
    { label: "RFC1918 192.168.0.0/16 high", host: "192.168.255.254", family: 4 },
    // Link-local / cloud metadata
    { label: "cloud metadata 169.254.169.254", host: "169.254.169.254", family: 4 },
    { label: "link-local 169.254.0.1", host: "169.254.0.1", family: 4 },
    { label: "IPv6 link-local fe80::1", host: "fe80::1", family: 6 },
    // CGNAT
    { label: "CGNAT 100.64.0.0/10 low", host: "100.64.0.1", family: 4 },
    { label: "CGNAT 100.64.0.0/10 high", host: "100.127.255.254", family: 4 },
    // IPv6 ULA
    { label: "IPv6 ULA fc00::1", host: "fc00::1", family: 6 },
    { label: "IPv6 ULA fd00::1", host: "fd00::1", family: 6 },
    // IPv4-mapped IPv6
    { label: "IPv4-mapped loopback ::ffff:127.0.0.1", host: "::ffff:127.0.0.1", family: 6 },
    { label: "IPv4-mapped metadata ::ffff:169.254.169.254", host: "::ffff:169.254.169.254", family: 6 },
    { label: "IPv4-mapped public ::ffff:93.184.216.34", host: "::ffff:93.184.216.34", family: 6 },
    // Unspecified
    { label: "IPv4 unspecified 0.0.0.0", host: "0.0.0.0", family: 4 },
    { label: "IPv6 unspecified ::", host: "::", family: 6 },
    // Special / transition / documentation / multicast / broadcast
    { label: "IPv4 multicast 224.0.0.1", host: "224.0.0.1", family: 4 },
    { label: "IPv4 broadcast 255.255.255.255", host: "255.255.255.255", family: 4 },
    { label: "IPv6 Teredo 2001::1", host: "2001::1", family: 6 },
    { label: "IPv6 doc 2001:db8::1", host: "2001:db8::1", family: 6 },
    { label: "IPv6 6to4 2002:7f00:1::1", host: "2002:7f00:1::1", family: 6 },
    { label: "IPv6 doc 3fff::1", host: "3fff::1", family: 6 },
    { label: "IPv6 multicast ff02::1", host: "ff02::1", family: 6 },
  ];

  let nextDnsAnswer = [];
  const { requests } = publicDownload(t, () => nextDnsAnswer);

  // 1. Direct IP literals and alternative IPv4 encodings
  for (const entry of blockedDnsEntries) {
    const literalHost = entry.family === 6 ? `[${entry.host}]` : entry.host;
    const res = await openUrlForRamPipe(
      `https://${literalHost}:${port}/test.mkv`,
      "test.mkv",
      "",
      new AbortController().signal,
    );
    assert.equal(res, null, `literal ${entry.label} must fail closed`);
  }

  for (const encodedUrl of [
    `https://0x7f000001:${port}/test.mkv`,
    `https://2130706433:${port}/test.mkv`,
    `https://0177.0.0.1:${port}/test.mkv`,
    `https://127.1:${port}/test.mkv`,
    `https://[0:0:0:0:0:ffff:7f00:1]:${port}/test.mkv`,
  ]) {
    const res = await openUrlForRamPipe(encodedUrl, "test.mkv", "", new AbortController().signal);
    assert.equal(res, null, `alternate IP encoding ${encodedUrl} must fail closed`);
  }

  // 2. Hostnames (including localhost) resolving to any blocked IP
  for (const entry of blockedDnsEntries) {
    nextDnsAnswer = [{ address: entry.host, family: entry.family }];
    const hostname = entry.host === "127.0.0.1" ? "localhost" : "blocked.example";
    const res = await openUrlForRamPipe(
      `https://${hostname}:${port}/test.mkv`,
      "test.mkv",
      "",
      new AbortController().signal,
    );
    assert.equal(res, null, `DNS resolution to ${entry.label} must fail closed`);
  }

  assert.equal(requests.length, 0, "blocked destinations must never invoke https.request");

  // 3. Positive control: valid public IPv4 (including range boundaries) and public IPv6 succeed
  for (const allowed of [
    { address: "93.184.216.34", family: 4 },
    { address: "172.15.255.254", family: 4 },
    { address: "172.32.0.1", family: 4 },
    { address: "100.63.255.254", family: 4 },
    { address: "100.128.0.1", family: 4 },
    { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
  ]) {
    nextDnsAnswer = [allowed];
    const opened = await openUrlForRamPipe(
      `https://public.example:${port}/test.mkv`,
      "test.mkv",
      "",
      new AbortController().signal,
    );
    assert.ok(opened, `public IP ${allowed.address} should be allowed`);
    await opened.body.cancel();
  }
});

test("openUrlForRamPipe rejects mixed DNS answers containing both public and private/loopback IPs", async (t) => {
  const mixedAnswers = [
    [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }],
    [{ address: "127.0.0.1", family: 4 }, { address: "93.184.216.34", family: 4 }],
    [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }],
    [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }],
    [{ address: "93.184.216.34", family: 4 }, { address: "::1", family: 6 }],
    [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }, { address: "::ffff:169.254.169.254", family: 6 }],
    [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }, { address: "fe80::1", family: 6 }],
    [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }, { address: "fd00::1", family: 6 }],
    [],
  ];

  let currentAnswer = [];
  const { requests } = publicDownload(t, () => currentAnswer);

  for (const answer of mixedAnswers) {
    currentAnswer = answer;
    const res = await openUrlForRamPipe(
      "https://mixed.example/test.mkv",
      "test.mkv",
      "",
      new AbortController().signal,
    );
    assert.equal(res, null, `mixed/empty DNS ${JSON.stringify(answer)} must fail closed`);
  }

  assert.equal(requests.length, 0, "mixed/empty DNS must be rejected before opening any socket");
});

test("openUrlForRamPipe never opens a real TCP socket to a listening loopback server (direct and localhost)", async (t) => {
  let tcpConnections = 0;
  const trap = net.createServer((socket) => {
    tcpConnections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => trap.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => trap.close(resolve)));
  const { port } = trap.address();

  // No dns/https mocks here: exercise the real Node.js DNS and TLS/TCP stack.
  await assert.rejects(
    () => openUrlForRamPipe(`http://127.0.0.1:${port}/test.mkv`, "test.mkv", "", new AbortController().signal),
    /Downloads require an HTTPS URL without embedded credentials/,
  );

  for (const url of [
    `https://127.0.0.1:${port}/test.mkv`,
    `https://localhost:${port}/test.mkv`,
    `https://0x7f000001:${port}/test.mkv`,
    `https://[::ffff:127.0.0.1]:${port}/test.mkv`,
  ]) {
    const res = await openUrlForRamPipe(url, "test.mkv", "", new AbortController().signal);
    assert.equal(res, null, `${url} must fail closed`);
  }

  assert.equal(tcpConnections, 0, "loopback TCP server must never receive any connection");
});

test("openUrlForRamPipe blocks redirects to loopback, metadata, mixed DNS, plaintext http://, and credentials before opening a socket", async (t) => {
  let privateConnections = 0;
  const privateTrap = net.createServer((socket) => {
    privateConnections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => privateTrap.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => privateTrap.close(resolve)));
  const privatePort = privateTrap.address().port;

  let publicPort = 0;
  const seenPublicPaths = [];
  const publicOrigin = http.createServer((req, res) => {
    seenPublicPaths.push(req.url);
    const routes = {
      "/to-loopback": [302, `https://127.0.0.1:${privatePort}/test.mkv`],
      "/to-loopback-proto-rel": [302, `//127.0.0.1:${privatePort}/test.mkv`],
      "/to-loopback-127-2": [301, `https://127.0.0.2:${privatePort}/test.mkv`],
      "/to-ipv6-loopback": [307, `https://[::1]:${privatePort}/test.mkv`],
      "/to-localhost": [308, `https://localhost:${privatePort}/test.mkv`],
      "/to-metadata": [302, "https://169.254.169.254/test.mkv"],
      "/to-mapped-loopback": [302, `https://[::ffff:127.0.0.1]:${privatePort}/test.mkv`],
      "/to-mapped-metadata": [302, "https://[::ffff:169.254.169.254]/test.mkv"],
      "/to-http": [302, `http://downloads.example:${publicPort}/test.mkv`],
      "/to-creds": [302, `https://user:pass@downloads.example:${publicPort}/test.mkv`],
      "/to-mixed-dns": [302, `https://mixed.example:${privatePort}/test.mkv`],
    };
    const match = routes[req.url];
    if (match) {
      res.writeHead(match[0], { Location: match[1] });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Length": "16" });
    res.end(Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"));
  });
  await new Promise((resolve) => publicOrigin.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    publicOrigin.closeAllConnections();
    publicOrigin.close();
  });
  publicPort = publicOrigin.address().port;

  const { requests, lookups } = publicDownload(t, (hostname) => {
    if (hostname === "downloads.example") return [{ address: "93.184.216.34", family: 4 }];
    if (hostname === "localhost") {
      return [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ];
    }
    if (hostname === "mixed.example") {
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ];
    }
    throw new Error(`unexpected DNS lookup for ${hostname}`);
  });

  // Spy on real TCP socket creation to guarantee every socket targets only publicPort.
  const connectTargets = [];
  const origConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, "connect", function patchedConnect(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (first && typeof first === "object") {
      connectTargets.push({ host: first.host || first.hostname, port: Number(first.port) });
    } else if (typeof first === "number" || typeof first === "string") {
      connectTargets.push({ host: args[1], port: Number(first) });
    }
    return origConnect.apply(this, args);
  });

  const redirectPaths = [
    "/to-loopback",
    "/to-loopback-proto-rel",
    "/to-loopback-127-2",
    "/to-ipv6-loopback",
    "/to-localhost",
    "/to-metadata",
    "/to-mapped-loopback",
    "/to-mapped-metadata",
    "/to-http",
    "/to-creds",
    "/to-mixed-dns",
  ];

  for (const route of redirectPaths) {
    const reqsBefore = requests.length;
    const lookupsBefore = lookups.length;
    const res = await openUrlForRamPipe(
      `https://downloads.example:${publicPort}${route}`,
      "test.mkv",
      "session=secret",
      new AbortController().signal,
    );
    assert.equal(res, null, `redirect ${route} must fail closed`);
    assert.equal(
      requests.length - reqsBefore,
      1,
      `redirect ${route} must not invoke https.request for the blocked redirect target`,
    );
    if (route === "/to-http" || route === "/to-creds") {
      assert.equal(
        lookups.length - lookupsBefore,
        1,
        `redirect ${route} must reject at assertDownloadUrl before DNS lookup`,
      );
    }
  }

  assert.equal(privateConnections, 0, "private loopback server must receive zero TCP connections");
  assert.ok(
    !seenPublicPaths.includes("/test.mkv"),
    "downgraded/credentialed redirect must never fetch /test.mkv",
  );
  assert.equal(
    connectTargets.length,
    redirectPaths.length,
    "expected exactly one socket connection per initial public request",
  );
  assert.ok(
    connectTargets.every((target) => target.port === publicPort && target.host !== "169.254.169.254"),
    `only publicPort (${publicPort}) sockets may open; saw ${JSON.stringify(connectTargets)}`,
  );
});

test("a server that never sends headers is dropped after 30 seconds", async (t) => {
  publicDownload(t);
  let received;
  const reached = new Promise((resolve) => { received = resolve; });
  const server = http.createServer(() => received());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const opening = openUrlForRamPipe("https://downloads.example:" + server.address().port + "/movie", "", "", new AbortController().signal);
  void opening.finally(() => { settled = true; });
  await reached;
  t.mock.timers.tick(29_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1_000);
  assert.equal(await opening, null);
});

test("track checks read exact ranges of a download, and refuse a server that cannot seek", async (t) => {
  publicDownload(t);
  const { urlTrackSource } = require(path.join(__dirname, "..", "dist", "main", "track-source.js"));
  const payload = crypto.randomBytes(64 * 1024);
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push([req.url, req.headers.cookie, req.headers.range]);
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(req.headers.range).map(Number);
    if (req.url === "/moved") res.writeHead(302, { Location: "/movie" }).end();
    else if (req.url === "/private") res.writeHead(302, { Location: "http://127.0.0.1/movie" }).end();
    else if (req.url === "/whole") res.writeHead(200, { "Content-Length": payload.length }).end(payload);
    else res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${payload.length}`, "Content-Length": end - start + 1 }).end(payload.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const source = (route, size = payload.length) => urlTrackSource(`https://downloads.example:${server.address().port}${route}`, "session=abc", "Movie.mkv", size);
  for (const route of ["/movie", "/moved"]) {
    const chunks = [];
    for await (const chunk of await source(route).createStream(1000, 40_000, AbortSignal.timeout(5000))) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).equals(payload.subarray(1000, 40_001)), true, route);
  }
  assert.deepEqual(seen[0], ["/movie", "session=abc", "bytes=1000-40000"]);
  await assert.rejects(source("/whole").createStream(0, 99), /does not support seeking/);
  await assert.rejects(source("/movie", payload.length + 1).createStream(0, 99), /does not support seeking/, "another file");
  await assert.rejects(source("/private").createStream(0, 99));
});
