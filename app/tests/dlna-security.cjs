const assert = require("node:assert/strict");
const { parseMacSandboxSpawn } = require("./helpers/mac-sandbox-spawn.cjs");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

const {
  DlnaProxy,
  classifyDlnaRequest,
  normalizeClientIp,
  rewriteDidlLiteXml,
  sanitizeMediaRelPath,
} = require(path.join(dist, "main/dlna-proxy.js"));
const {
  DLNA_MEDIA_FILTER_ARGS,
  buildRcloneDlnaArgs,
  selectPrivateLanAddress,
} = require(path.join(dist, "main/dlna.js"));

// Valid minimal MKV (EBML + DocType "matroska") padded to 8192 bytes
function makeValidMkvBuffer(size = 8192) {
  const buf = Buffer.alloc(size, 0x20);
  const header = Buffer.from([
    0x1a, 0x45, 0xdf, 0xa3, // EBML ID
    0x9f,                   // size
    0x42, 0x82,             // DocType ID
    0x88,                   // VINT length 8
    ...Buffer.from("matroska", "ascii"),
  ]);
  header.copy(buf, 0);
  return buf;
}

// Valid minimal MP4 (ftyp isom) padded to 8192 bytes
function makeValidMp4Buffer(size = 8192) {
  const buf = Buffer.alloc(size, 0x00);
  const header = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
  header.copy(buf, 0);
  return buf;
}

function sendHttp({ port, method = "GET", reqPath = "/", headers = {}, host }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          ...(host !== null ? { Host: host ?? `127.0.0.1:${port}` } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function createMockUpstream(files) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, range: req.headers.range, host: req.headers.host });
    const parsed = new URL(req.url, "http://127.0.0.1");
    const addr = server.address();
    if (parsed.pathname === "/rootDesc.xml") {
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(`<root><device><UDN>uuid:test-device-1234</UDN><presentationURL>http://127.0.0.1:${addr.port}/</presentationURL></device></root>`);
      return;
    }
    if (parsed.pathname === "/ctl") {
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(`<s:Envelope><res>http://127.0.0.1:${addr.port}/res?path=Movies%2FGood.mkv</res></s:Envelope>`);
      return;
    }
    const mediaPath = parsed.pathname === "/res" ? parsed.searchParams.get("path") : parsed.pathname.slice(1);
    const data = files[mediaPath];
    if (!data) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(data.length - 1, Number(m[2])) : data.length - 1;
        res.writeHead(206, {
          "Content-Type": "application/octet-stream",
          "Content-Range": `bytes ${start}-${end}/${data.length}`,
          "Content-Length": String(end - start + 1),
        });
        res.end(data.subarray(start, end + 1));
        return;
      }
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(data.length),
    });
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, requests };
}

test("normalizeClientIp handles IPv4-mapped IPv6, RFC1918, loopback, and rejects public IPs", () => {
  assert.equal(normalizeClientIp("::ffff:192.168.1.50"), "192.168.1.50");
  assert.equal(normalizeClientIp("::FFFF:10.0.0.12"), "10.0.0.12");
  assert.equal(normalizeClientIp("172.16.5.9"), "172.16.5.9");
  assert.equal(normalizeClientIp("172.31.255.1"), "172.31.255.1");
  assert.equal(normalizeClientIp("127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeClientIp("::ffff:127.0.0.1"), "127.0.0.1");

  // Non-private / public / malformed IPs must be rejected
  assert.equal(normalizeClientIp("8.8.8.8"), null);
  assert.equal(normalizeClientIp("::ffff:1.1.1.1"), null);
  assert.equal(normalizeClientIp("172.32.0.1"), null);
  assert.equal(normalizeClientIp("192.169.1.1"), null);
  assert.equal(normalizeClientIp("::1"), null);
  assert.equal(normalizeClientIp("2001:db8::1"), null);
  assert.equal(normalizeClientIp(""), null);
  assert.equal(normalizeClientIp(undefined), null);
});

test("classifyDlnaRequest and sanitizeMediaRelPath enforce strict file filtering", () => {
  assert.deepEqual(classifyDlnaRequest("/rootDesc.xml"), { kind: "control" });
  assert.deepEqual(classifyDlnaRequest("/ctl"), { kind: "control" });
  assert.deepEqual(classifyDlnaRequest("/static/ContentDirectory.xml"), { kind: "control" });

  assert.deepEqual(classifyDlnaRequest("/res?path=Sci-Fi%2FMovie.mkv"), {
    kind: "media",
    relPath: "Sci-Fi/Movie.mkv",
    isVideo: true,
    isSubtitle: false,
  });
  assert.deepEqual(classifyDlnaRequest("/res?path=Sci-Fi%2FMovie.srt"), {
    kind: "media",
    relPath: "Sci-Fi/Movie.srt",
    isVideo: false,
    isSubtitle: true,
  });

  // Dotfiles, traversal, control chars, and non-media extensions must be rejected
  for (const bad of [
    "/res?path=.lumex-sync.json",
    "/res?path=Movies/.hidden.mkv",
    "/res?path=../secret.mkv",
    "/res?path=Movies/../../etc/passwd",
    "/res?path=Movies/readme.txt",
    "/res?path=Movies/payload.exe",
    "/res?path=Movies/config.json",
    "/.lumex-sync.json",
    "/../secret.mkv",
  ]) {
    const res = classifyDlnaRequest(bad);
    assert.equal(res.kind, "invalid", `Expected ${bad} to be rejected`);
  }

  assert.equal(sanitizeMediaRelPath("Movies/Film.mkv"), "Movies/Film.mkv");
  assert.equal(sanitizeMediaRelPath("Movies/Film\0.mkv"), null);
  assert.equal(sanitizeMediaRelPath(".lumex-sync.json"), null);
});

test("DlnaProxy enforces Host header, HTTP methods, XML rewriting, and 4 KiB header gate", async (t) => {
  const validMkv = makeValidMkvBuffer(8192);
  const validMp4 = makeValidMp4Buffer(8192);
  const fakeMkv = Buffer.from("<html><body>Not a real video file!</body></html>".repeat(200), "utf8");
  const validSrt = Buffer.from("1\n00:00:01,000 --> 00:00:03,000\nHello TV\n", "utf8");

  const upstream = await createMockUpstream({
    "Movies/Good.mkv": validMkv,
    "Movies/Good.mp4": validMp4,
    "Movies/Evil.mkv": fakeMkv,
    "Movies/Good.srt": validSrt,
    ".lumex-sync.json": Buffer.from('{"secret":true}'),
  });
  t.after(() => {
    upstream.server.closeAllConnections?.();
    upstream.server.close();
  });

  let activityCount = 0;
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstream.port,
    disableSsdp: true,
    policy: {
      isRequireApproval: () => true,
      isAllowedIp: () => true,
      isBlockedIp: () => false,
      onPendingDevice: () => {},
      onActivity: () => { activityCount += 1; },
    },
  });
  const proxyPort = await proxy.start();
  t.after(() => proxy.stop());

  // 1. Disallowed HTTP methods -> 405
  const delRes = await sendHttp({ port: proxyPort, method: "DELETE", reqPath: "/rootDesc.xml" });
  assert.equal(delRes.status, 405);
  const putRes = await sendHttp({ port: proxyPort, method: "PUT", reqPath: "/rootDesc.xml" });
  assert.equal(putRes.status, 405);

  // 2. Invalid Host header -> 403
  const badHostRes = await sendHttp({ port: proxyPort, reqPath: "/rootDesc.xml", host: "evil.example.com:7879" });
  assert.equal(badHostRes.status, 403);

  // 3. XML/SOAP response rewrites upstream 127.0.0.1:<internalPort> to proxy host:port
  const descRes = await sendHttp({ port: proxyPort, reqPath: "/rootDesc.xml" });
  assert.equal(descRes.status, 200);
  const descText = descRes.body.toString("utf8");
  assert.ok(descText.includes(`127.0.0.1:${proxyPort}`), "XML must rewrite upstream port to proxy port");
  assert.ok(!descText.includes(`127.0.0.1:${upstream.port}`), "XML must not leak internal upstream port");

  // 4. Dotfile / non-media blocked before reaching upstream
  const dotRes = await sendHttp({ port: proxyPort, reqPath: "/res?path=.lumex-sync.json" });
  assert.equal(dotRes.status, 403);

  // 5. Valid MKV passes 4 KiB header gate and replays full 8192 bytes cleanly without double-fetching
  const beforeGoodCount = upstream.requests.length;
  const goodRes = await sendHttp({ port: proxyPort, reqPath: "/res?path=Movies%2FGood.mkv" });
  assert.equal(goodRes.status, 200);
  assert.equal(goodRes.body.length, validMkv.length);
  assert.ok(goodRes.body.equals(validMkv), "Replayed MKV bytes must match upstream byte-for-byte");
  assert.equal(upstream.requests.length - beforeGoodCount, 1, "Byte-0 inspection must not double-fetch");

  // 6. Mid-file Range seek on already-verified MKV streams directly without extra preflight
  const beforeSeekCount = upstream.requests.length;
  const seekRes = await sendHttp({
    port: proxyPort,
    reqPath: "/res?path=Movies%2FGood.mkv",
    headers: { Range: "bytes=5000-5999" },
  });
  assert.equal(seekRes.status, 206);
  assert.equal(seekRes.body.length, 1000);
  assert.equal(upstream.requests.length - beforeSeekCount, 1, "Verified file mid-file seek should be single fetch");

  // 7. Fake/HTML payload disguised as .mkv is blocked on byte-0 request
  const evilRes = await sendHttp({ port: proxyPort, reqPath: "/res?path=Movies%2FEvil.mkv" });
  assert.equal(evilRes.status, 403);

  // 8. Fake .mkv is also blocked on mid-file Range seek via byte-0 preflight
  const evilSeekRes = await sendHttp({
    port: proxyPort,
    reqPath: "/res?path=Movies%2FEvil.mkv",
    headers: { Range: "bytes=4096-5000" },
  });
  assert.equal(evilSeekRes.status, 403);

  // 9. Valid .mp4 mid-file Range seek (not yet verified) succeeds via byte-0 preflight
  const mp4SeekRes = await sendHttp({
    port: proxyPort,
    reqPath: "/res?path=Movies%2FGood.mp4",
    headers: { Range: "bytes=4096-4195" },
  });
  assert.equal(mp4SeekRes.status, 206);
  assert.equal(mp4SeekRes.body.length, 100);

  // 10. .srt subtitle is allowed without video header check
  const srtRes = await sendHttp({ port: proxyPort, reqPath: "/res?path=Movies%2FGood.srt" });
  assert.equal(srtRes.status, 200);
  assert.ok(srtRes.body.toString("utf8").includes("Hello TV"));
  assert.ok(activityCount > 0);
});

test("DlnaProxy enforces singleMoviePath and cleaned-only allowedPaths scoping", async (t) => {
  const validMkv = makeValidMkvBuffer(8192);
  const upstream = await createMockUpstream({
    "Movies/Allowed.mkv": validMkv,
    "Movies/Other.mkv": validMkv,
  });
  t.after(() => {
    upstream.server.closeAllConnections?.();
    upstream.server.close();
  });

  // Single-movie mode
  const singleProxy = new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstream.port,
    singleMoviePath: "Movies/Allowed.mkv",
    disableSsdp: true,
    policy: {
      isRequireApproval: () => false,
      isAllowedIp: () => true,
      isBlockedIp: () => false,
      onPendingDevice: () => {},
    },
  });
  const singlePort = await singleProxy.start();
  t.after(() => singleProxy.stop());

  assert.equal((await sendHttp({ port: singlePort, reqPath: "/rootDesc.xml" })).status, 200);
  assert.equal((await sendHttp({ port: singlePort, reqPath: "/res?path=Movies%2FAllowed.mkv" })).status, 200);
  assert.equal((await sendHttp({ port: singlePort, reqPath: "/res?path=Movies%2FOther.mkv" })).status, 403);

  // Cleaned-only allowedPaths mode
  const cleanedProxy = new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstream.port,
    allowedPaths: new Set(["Movies/Allowed.mkv"]),
    disableSsdp: true,
    policy: {
      isRequireApproval: () => false,
      isAllowedIp: () => true,
      isBlockedIp: () => false,
      onPendingDevice: () => {},
    },
  });
  const cleanedPort = await cleanedProxy.start();
  t.after(() => cleanedProxy.stop());

  assert.equal((await sendHttp({ port: cleanedPort, reqPath: "/res?path=Movies%2FAllowed.mkv" })).status, 200);
  assert.equal((await sendHttp({ port: cleanedPort, reqPath: "/res?path=Movies%2FOther.mkv" })).status, 403);
});

test("buildRcloneDlnaArgs binds loopback only and applies media filters or files-from-raw", () => {
  const allArgs = buildRcloneDlnaArgs({ internalPort: 45123, xmlName: "Lumex" });
  assert.ok(allArgs.includes("--addr=127.0.0.1:45123"), "rclone must bind loopback only");
  assert.ok(allArgs.includes("--read-only"));
  assert.ok(!allArgs.some((a) => a.startsWith("--interface")));
  assert.ok(
    buildRcloneDlnaArgs({ internalPort: 45123, xmlName: "Lumex", ssdpInterface: "lo0" }).includes("--interface=lo0"),
    "rclone SSDP must be confined to loopback when an interface is known",
  );
  assert.equal(allArgs[allArgs.indexOf("--vfs-cache-mode") + 1], "off");
  assert.ok(!allArgs.includes("--cache-dir"));
  for (const flag of DLNA_MEDIA_FILTER_ARGS) {
    assert.ok(allArgs.includes(flag), `Missing filter arg ${flag}`);
  }

  const scopedArgs = buildRcloneDlnaArgs({
    internalPort: 45124,
    xmlName: "Lumex",
    filesFromPath: "/tmp/files-from.txt",
    cacheDir: "/tmp/dlna-cache",
  });
  assert.ok(scopedArgs.includes("--addr=127.0.0.1:45124"));
  assert.ok(scopedArgs.includes("--files-from-raw"));
  assert.ok(scopedArgs.includes("/tmp/files-from.txt"));
  assert.ok(!scopedArgs.includes("--exclude"), "files-from-raw mode should not mix generic exclude *");
  assert.equal(scopedArgs[scopedArgs.indexOf("--buffer-size") + 1], "16M");
  assert.equal(scopedArgs[scopedArgs.indexOf("--vfs-read-chunk-size") + 1], "128M");
  assert.equal(scopedArgs[scopedArgs.indexOf("--vfs-read-chunk-size-limit") + 1], "2G");
  assert.equal(scopedArgs[scopedArgs.indexOf("--vfs-read-chunk-streams") + 1], "0");
  assert.equal(scopedArgs[scopedArgs.indexOf("--vfs-read-ahead") + 1], "0");
  assert.equal(scopedArgs[scopedArgs.indexOf("--vfs-cache-mode") + 1], "full");
  assert.equal(scopedArgs[scopedArgs.indexOf("--cache-dir") + 1], "/tmp/dlna-cache");
});

test("Local DlnaSettings persistence is isolated from cloud sync and tracks sanitized Drive paths", (t) => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gw-dlna-store-"));
  const cfg = require(path.join(dist, "main/config.js"));
  const origSettingsPath = cfg.getDlnaSettingsPath;
  const origLibraryPath = cfg.getLibraryCachePath;
  const origMetaPath = cfg.getMetaCachePath;
  cfg.getDlnaSettingsPath = () => path.join(tmpData, "dlna-settings.json");
  cfg.getLibraryCachePath = () => path.join(tmpData, "library-cache.json");
  cfg.getMetaCachePath = () => path.join(tmpData, "media-cache.json");
  t.after(() => {
    cfg.getDlnaSettingsPath = origSettingsPath;
    cfg.getLibraryCachePath = origLibraryPath;
    cfg.getMetaCachePath = origMetaPath;
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  const store = require(path.join(dist, "main/store.js"));
  store.loadDlnaSettings();

  const defaults = store.getDlnaSettings();
  assert.equal(defaults.requireApproval, true);
  assert.equal(defaults.cleanedOnly, false);
  assert.equal(defaults.deepCleanedOnly, false);
  assert.equal(defaults.selectedOnly, false);
  assert.deepEqual(defaults.selectedPaths, []);
  assert.equal(defaults.idleTimeoutMinutes, 30);
  assert.equal(defaults.startAtSeconds, 0);
  assert.equal(defaults.resumeFromProgress, false);
  assert.deepEqual(defaults.allowedIps, []);
  assert.deepEqual(defaults.blockedIps, []);

  const updated = store.updateDlnaSettings({
    name: "Living Room",
    idleTimeoutMinutes: 45,
    deepCleanedOnly: true,
    cleanedOnly: true,
    selectedOnly: true,
    selectedPaths: ["Movies/Pick1.mkv", "../escape.mkv", "Movies/Pick1.mkv", "Movies/Pick2.mp4"],
    startAtSeconds: 125.5,
    resumeFromProgress: true,
    allowedIps: [
      { ip: "192.168.1.99", label: "LG OLED", addedAt: "2026-12-01T00:00:00Z" },
      { ip: "8.8.8.8", label: "Public IP should be stripped", addedAt: "2026-12-01T00:00:00Z" },
    ],
  });
  assert.equal(updated.name, "Living Room");
  assert.equal(updated.idleTimeoutMinutes, 45);
  assert.equal(updated.cleanedOnly, true);
  assert.equal(updated.deepCleanedOnly, true);
  assert.equal(updated.selectedOnly, true);
  assert.deepEqual(updated.selectedPaths, ["Movies/Pick1.mkv", "Movies/Pick2.mp4"]);
  assert.equal(updated.startAtSeconds, 125.5);
  assert.equal(updated.resumeFromProgress, true);
  assert.equal(updated.allowedIps.length, 1);
  assert.equal(updated.allowedIps[0].ip, "192.168.1.99");

  // Verify local-only: dlnaSettings must NOT appear in getSharedState()
  const shared = store.getSharedState();
  assert.equal("dlnaSettings" in shared, false, "DLNA settings must never be included in cloud sync state");

  // Verify permissions on dlna-settings.json (0600 on POSIX)
  const settingsFile = cfg.getDlnaSettingsPath();
  assert.ok(fs.existsSync(settingsFile));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  }

  // Verify getSanitizedDrivePaths
  store.setLibrarySnapshot(
    [
      { Path: "Movies/Clean.mkv", Name: "Clean.mkv", Size: 1000, ModTime: "2026-12-01T00:00:00Z", MimeType: "video/x-matroska" },
      { Path: "Movies/Raw.mkv", Name: "Raw.mkv", Size: 2000, ModTime: "2026-12-01T00:00:00Z", MimeType: "video/x-matroska" },
    ],
    null,
    "2026-12-01T00:00:00Z",
  );
  const cacheKey = "Movies/Clean.mkv|1000|2026-12-01T00:00:00Z";
  const sanitized = { version: 1, mode: "remux", cleanedAt: "2026-12-01T00:00:00Z" };
  store.setMetaEntry(cacheKey, { sanitized }, true, false);
  assert.equal(store.lookupMetaCached(cacheKey), null, "A marker alone should still permit a metadata probe");
  assert.deepEqual(store.getSanitizedDrivePaths(), ["Movies/Clean.mkv"]);
  assert.deepEqual(store.getSanitizedDrivePaths(true), []);
  store.setMetaEntry(cacheKey, { vcodec: "HEVC" }, true, false);
  assert.deepEqual(store.getSharedState().meta[cacheKey], { vcodec: "HEVC", sanitized });
  assert.deepEqual(store.getSanitizedDrivePaths(), ["Movies/Clean.mkv"]);
  assert.equal(store.normalizeLibraryItem({
    Path: "Movies/.lumex-ingest-45ac6a52-86ff-4c28-9ce3-de32b703f592.partial",
    Size: 100_000_000,
  }), null);
  store.setMetaEntry(cacheKey, { sanitized: { ...sanitized, mode: "reencode" } }, true, false);
  assert.deepEqual(store.getSanitizedDrivePaths(true), ["Movies/Clean.mkv"]);

});

test("selectPrivateLanAddress prefers physical LAN and excludes VPN/public interfaces", () => {
  assert.equal(
    selectPrivateLanAddress({
      utun0: [{ address: "10.8.0.2", family: "IPv4", internal: false }],
      en0: [{ address: "192.168.1.25", family: "IPv4", internal: false }],
    }),
    "192.168.1.25",
  );
  assert.equal(
    selectPrivateLanAddress({
      en0: [{ address: "203.0.113.5", family: "IPv4", internal: false }],
    }),
    null,
  );
});


test("real rclone resource URLs pass the proxy and retain single-movie isolation", async (t) => {
  const rclone = process.env.LUMEX_TEST_RCLONE || "rclone";
  if (spawnSync(rclone, ["version"], { stdio: "ignore" }).error?.code === "ENOENT") {
    t.skip("rclone is not installed");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-dlna-real-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const movie = "Movie & space.mkv";
  const bytes = makeValidMkvBuffer();
  fs.writeFileSync(path.join(dir, movie), bytes);
  fs.writeFileSync(path.join(dir, "Other.mkv"), bytes);
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const args = buildRcloneDlnaArgs({ internalPort: port, xmlName: "Lumex" });
  args[2] = dir;
  const child = spawn(rclone, [...args, "--config", path.join(dir, "empty.conf")], {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => { child.once("close", resolve); child.kill("SIGKILL"); });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("local rclone startup timed out")), 5000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`rclone exited: ${code}`)); });
    child.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("Serving HTTP on")) { clearTimeout(timer); resolve(); }
    });
  });
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: port,
    singleMoviePath: movie, disableSsdp: true,
    policy: { isRequireApproval: () => true, isAllowedIp: () => false,
      isBlockedIp: () => false, onPendingDevice: () => {} },
  });
  const proxyPort = await proxy.start();
  t.after(() => proxy.stop());
  const url = `/r/${encodeURIComponent(movie)}`;
  const response = await sendHttp({ port: proxyPort, reqPath: url });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, bytes);
  const seek = await sendHttp({ port: proxyPort, reqPath: url, headers: { Range: "bytes=5000-5999" } });
  assert.equal(seek.status, 206);
  assert.deepEqual(seek.body, bytes.subarray(5000, 6000));
  assert.equal((await sendHttp({ port: proxyPort, reqPath: "/r/Other.mkv" })).status, 403);
});

test("DLNA stop cancels pending startup and repeated start spawns only one child", async (t) => {
  const cp = require("node:child_process");
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const cfg = require(path.join(dist, "main/config.js"));
  const dlna = require(path.join(dist, "main/dlna.js"));
  const store = require(path.join(dist, "main/store.js"));
  const originals = {
    spawn: cp.spawn, bins: cfg.getResolvedBins, cacheDir: cfg.getDlnaCacheDir, interfaces: os.networkInterfaces,
    settings: store.getDlnaSettings, cleanedPaths: store.getSanitizedDrivePaths,
  };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-dlna-start-"));
  const cacheDir = path.join(temp, "tv-cache");
  const spawns = [];
  const listedMovies = [];
  cp.spawn = (_bin, args) => {
    spawns.push(args);
    const filesFromIndex = args.indexOf("--files-from-raw");
    if (filesFromIndex >= 0) listedMovies.push(fs.readFileSync(args[filesFromIndex + 1], "utf8").trim().split(/\r?\n/));
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => { child.stderr.end(); child.emit("close", 0); });
      return true;
    };
    return child;
  };
  cfg.getResolvedBins = () => ({ rclone: "/test/rclone" });
  cfg.getDlnaCacheDir = () => cacheDir;
  os.networkInterfaces = () => ({ en0: [{ address: "192.168.1.25", family: "IPv4", internal: false }] });
  store.getDlnaSettings = () => ({
    ...originals.settings(),
    deepCleanedOnly: false,
    cleanedOnly: true,
    selectedOnly: true,
    selectedPaths: ["Picked/Clean.mkv", "Picked/Raw.mkv"],
  });
  store.getSanitizedDrivePaths = () => ["Picked/Clean.mkv", "Unpicked/Clean.mkv"];
  t.after(() => {
    dlna.stopDlnaServer();
    cp.spawn = originals.spawn;
    cfg.getResolvedBins = originals.bins;
    cfg.getDlnaCacheDir = originals.cacheDir;
    os.networkInterfaces = originals.interfaces;
    store.getDlnaSettings = originals.settings;
    store.getSanitizedDrivePaths = originals.cleanedPaths;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const normalPaths = store.getSanitizedDrivePaths;
  store.getSanitizedDrivePaths = (deep) => deep ? [] : normalPaths();
  for (const scope of [{ selectedOnly: false }, { selectedPaths: ["Picked/Clean.mkv"] }, { singleMoviePath: "Picked/Clean.mkv" }]) {
    dlna.startDlnaServer({ ...scope, deepCleanedOnly: true }, () => {});
    assert.equal(dlna.getDlnaState().status, "stopped");
    assert.match(dlna.getDlnaState().error, /No Deep Cleaned movies/);
  }
  assert.equal(spawns.length, 0);
  store.getSanitizedDrivePaths = normalPaths;
  const opts = { cleanedOnly: false };
  dlna.startDlnaServer({ ...opts, singleMoviePath: "Picked/Raw.mkv" }, () => {});
  assert.equal(dlna.getDlnaState().status, "stopped");
  assert.match(dlna.getDlnaState().error, /must be cleaned/);
  dlna.startDlnaServer({ ...opts, selectedPaths: ["Picked/Raw.mkv"] }, () => {});
  assert.equal(dlna.getDlnaState().status, "stopped");
  assert.match(dlna.getDlnaState().error, /None of the movies picked/);
  dlna.startDlnaServer(opts, () => {});
  dlna.stopDlnaServer();
  // Start again before the cancelled port reservation resolves.
  dlna.startDlnaServer(opts, () => {});
  dlna.startDlnaServer(opts, () => {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(spawns.length, 1, "cancelled and duplicate starts must not spawn extra rclone processes");
  assert.deepEqual(listedMovies, [["Picked/Clean.mkv"]]);
  const [args] = spawns;
  const usesCache = process.platform !== "darwin";
  assert.equal(args[args.indexOf("--vfs-cache-mode") + 1], usesCache ? "full" : "off");
  assert.equal(fs.existsSync(cacheDir), usesCache);
  dlna.stopDlnaServer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dlna.getDlnaState().status, "stopped");

  dlna.startDlnaServer({ singleMoviePath: "Unpicked/Clean.mkv" }, () => {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(dlna.getDlnaState().mode, "single-movie");
  assert.deepEqual(listedMovies[1], ["Unpicked/Clean.mkv"]);
  dlna.stopDlnaServer();
  await new Promise((resolve) => setImmediate(resolve));
  const normalSettings = store.getDlnaSettings;
  store.getDlnaSettings = () => ({ ...normalSettings(), deepCleanedOnly: true });
  store.getSanitizedDrivePaths = (deep) => deep ? ["Picked/Clean.mkv"] : normalPaths();
  for (const scope of [{ selectedOnly: false }, {}, { singleMoviePath: "Picked/Clean.mkv" }]) {
    dlna.startDlnaServer({ ...scope, deepCleanedOnly: false }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(listedMovies.at(-1), ["Picked/Clean.mkv"]);
    dlna.stopDlnaServer();
    await new Promise((resolve) => setImmediate(resolve));
  }

});

test("DLNA transcode helpers parse TimeSeekRange, enforce bitrate threshold, and build NVENC/AC3 args", async () => {
  const {
    parseDlnaTimeSeekSeconds,
    shouldTranscodeForBitrate,
    buildDlnaTranscodeArgs,
    buildDlnaRemuxSeekArgs,
    detectDlnaVideoEncoder,
  } = require(path.join(dist, "main/dlna-transcode.js"));
  const cfg = require(path.join(dist, "main/config.js"));

  assert.equal(parseDlnaTimeSeekSeconds(undefined), 0);
  assert.equal(parseDlnaTimeSeekSeconds("npt=0-"), 0);
  assert.equal(parseDlnaTimeSeekSeconds("npt=125.5-"), 125.5);
  assert.equal(parseDlnaTimeSeekSeconds("npt=01:02:03.25-"), 3723.25);

  const lowProbe = {
    durationSec: 120,
    bitrateMbps: 22,
    videoCodec: "hevc",
    is10Bit: true,
    audioCodec: "ac3",
    audioChannels: 6,
  };
  const highProbe = {
    durationSec: 120,
    bitrateMbps: 78,
    videoCodec: "hevc",
    is10Bit: true,
    audioCodec: "truehd",
    audioChannels: 8,
  };

  assert.equal(shouldTranscodeForBitrate(lowProbe, 50), false);
  assert.equal(shouldTranscodeForBitrate(highProbe, 50), true);
  assert.equal(shouldTranscodeForBitrate(highProbe, 0), false);

  const nvencArgs = buildDlnaTranscodeArgs({
    maxBitrateMbps: 50,
    encoder: "hevc_nvenc",
    probe: highProbe,
    startSec: 90,
  });
  assert.ok(nvencArgs.includes("-ss") && nvencArgs.includes("90.000"));
  assert.ok(nvencArgs.includes("hevc_nvenc"));
  assert.ok(nvencArgs.includes("main10") && nvencArgs.includes("p010le"));
  assert.ok(nvencArgs.includes("50M") && nvencArgs.includes("100M"));
  assert.ok(nvencArgs.includes("ac3") && nvencArgs.includes("640k"));
  assert.ok(nvencArgs.includes("-f") && nvencArgs.includes("mp4"));
  assert.ok(nvencArgs.includes("frag_keyframe+empty_moov+default_base_moof+delay_moov"));

  const copyAudioArgs = buildDlnaTranscodeArgs({
    maxBitrateMbps: 50,
    encoder: "hevc_nvenc",
    probe: lowProbe,
    startSec: 0,
  });
  assert.ok(copyAudioArgs.includes("-c:a") && copyAudioArgs.includes("copy"));

  const remuxArgs = buildDlnaRemuxSeekArgs({
    startSec: 3661.5,
  });
  assert.ok(remuxArgs.includes("-ss") && remuxArgs.includes("3661.500"));
  assert.ok(remuxArgs.includes("-c") && remuxArgs.includes("copy"));
  assert.ok(remuxArgs.includes("-f") && remuxArgs.includes("mp4"));
  assert.ok(remuxArgs.includes("frag_keyframe+empty_moov+default_base_moof+delay_moov"));

  const truehdRemuxArgs = buildDlnaRemuxSeekArgs({
    startSec: 120,
    probe: highProbe,
  });
  assert.ok(truehdRemuxArgs.includes("-c:v") && truehdRemuxArgs.includes("copy"));
  assert.ok(truehdRemuxArgs.includes("-c:a") && truehdRemuxArgs.includes("ac3"));
  assert.ok(truehdRemuxArgs.includes("-f") && truehdRemuxArgs.includes("mp4"));

  const ffmpegBin = cfg.findFfmpeg();
  if (ffmpegBin) {
    const detected = await detectDlnaVideoEncoder(ffmpegBin);
    assert.ok(["hevc_nvenc", "hevc_qsv", "hevc_amf", "hevc_videotoolbox", "libx265"].includes(detected));
  }
});

test("DlnaProxy rewrites DIDL-Lite titles and injects /dlna-poster albumArtURI with path scoping", async (t) => {
  assert.deepEqual(classifyDlnaRequest("/dlna-poster?path=Movies/Test.2024.2160p.mkv"), {
    kind: "poster",
    relPath: "Movies/Test.2024.2160p.mkv",
  });
  assert.equal(classifyDlnaRequest("/dlna-poster?path=../secret.mkv").kind, "invalid");
  assert.equal(classifyDlnaRequest("/dlna-poster?path=Movies/Subs.srt").kind, "invalid");

  const didl = [
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">',
    '<item id="1" parentID="0" restricted="1">',
    "<dc:title>Test.Movie.2024.2160p.WEB-DL.mkv</dc:title>",
    '<res protocolInfo="http-get:*:video/x-matroska:*">http://192.168.1.10:7879/r/Movies/Test.Movie.2024.2160p.WEB-DL.mkv</res>',
    "</item>",
    "</DIDL-Lite>",
  ].join("");

  const rewrittenDidl = rewriteDidlLiteXml(didl, "http://192.168.1.10:7879", (relPath) =>
    relPath === "Movies/Test.Movie.2024.2160p.WEB-DL.mkv"
      ? { title: "Test Movie (2024)", posterUrl: "https://image.tmdb.org/t/p/w342/abc.jpg" }
      : null,
  );
  assert.ok(rewrittenDidl.includes("<dc:title>Test Movie (2024)</dc:title>"));
  assert.ok(
    rewrittenDidl.includes(
      "<upnp:albumArtURI>http://192.168.1.10:7879/dlna-poster?path=Movies%2FTest.Movie.2024.2160p.WEB-DL.mkv</upnp:albumArtURI>",
    ),
  );

  const liveDidl = rewriteDidlLiteXml(
    didl.replace("<res ", '<res size="33251567407" '),
    "http://192.168.1.10:7879",
    undefined,
    (relPath) => relPath === "Movies/Test.Movie.2024.2160p.WEB-DL.mkv",
  );
  assert.ok(liveDidl.includes("http-get:*:video/mp4:DLNA.ORG_OP=10;DLNA.ORG_CI=1;"));
  assert.ok(!liveDidl.includes('size="33251567407"'));

  // End-to-end Browse SOAP response rewriting & /dlna-poster scope enforcement
  // Escape using Go encoding/xml conventions (&#34; for quotes, &#39; for apostrophes)
  const escapedDidl = didl
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&#34;")
    .replaceAll("'", "&#39;");
  const soapBody = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:BrowseResponse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><Result>${escapedDidl}</Result></u:BrowseResponse></s:Body></s:Envelope>`;

  const upstream = http.createServer((req, res) => {
    if (req.url === "/ctl") {
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(soapBody);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => upstream.close());

  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamPort,
    singleMoviePath: "Movies/Test.Movie.2024.2160p.WEB-DL.mkv",
    disableSsdp: true,
    resolveMediaDisplay: () => ({ title: "Test Movie (2024)", posterUrl: null }),
    policy: {
      isRequireApproval: () => false,
      isAllowedIp: () => true,
      isBlockedIp: () => false,
      onPendingDevice: () => {},
    },
  });
  const proxyPort = await proxy.start();
  t.after(() => proxy.stop());

  const ctlRes = await sendHttp({ port: proxyPort, method: "POST", reqPath: "/ctl", body: "<Browse/>" });
  assert.equal(ctlRes.status, 200);
  const ctlText = ctlRes.body.toString("utf8");
  assert.ok(ctlText.includes("&lt;dc:title&gt;Test Movie (2024)&lt;/dc:title&gt;"));
  assert.ok(!ctlText.includes("&amp;#34;"), "DIDL-Lite quotes must not be double-escaped");
  assert.ok(!ctlText.includes("&amp;#39;"), "DIDL-Lite apostrophes must not be double-escaped");
  assert.ok(ctlText.includes("xmlns=&quot;urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/&quot;"));

  const blockedPoster = await sendHttp({ port: proxyPort, reqPath: "/dlna-poster?path=Movies/Other.mkv" });
  assert.equal(blockedPoster.status, 403);

  const missingPoster = await sendHttp({
    port: proxyPort,
    reqPath: "/dlna-poster?path=Movies/Test.Movie.2024.2160p.WEB-DL.mkv",
  });
  assert.equal(missingPoster.status, 404);
});

test("sandboxed DLNA FFmpeg resumes and transcodes an actual MKV through the broker", { timeout: 45_000 }, async (t) => {
  const { findFfmpeg, findFfprobe } = require(path.join(dist, "main/config.js"));
  const { windowsSandboxLauncherPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
  const ffmpeg = findFfmpeg();
  const ffprobe = findFfprobe();
  if (!ffmpeg || !ffprobe ||
      (process.platform === "win32" && !fs.existsSync(windowsSandboxLauncherPath())) ||
      !["win32", "darwin"].includes(process.platform)) {
    t.skip("Requires FFmpeg, FFprobe, and the platform media sandbox");
    return;
  }
  const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");
  const mkv = spawnSync(ffmpeg, [
    "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "4", "-vf", "fps=10,scale=960:768", "-an",
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-bf", "0", "-f", "matroska", "pipe:1",
  ], { timeout: 15_000, maxBuffer: 20 * 1024 * 1024 });
  assert.equal(mkv.status, 0, mkv.stderr?.toString());
  const upstream = await createMockUpstream({ "r/Movies/Fixture.mkv": mkv.stdout });
  t.after(() => upstream.server.close());
  const options = {
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.port,
    ffmpegBin: ffmpeg, disableSsdp: true, startAtSeconds: 1,
    policy: {
      isRequireApproval: () => false, isAllowedIp: () => true,
      isBlockedIp: () => false, onPendingDevice: () => {},
    },
  };
  const proxy = new DlnaProxy(options);
  const port = await proxy.start();
  t.after(() => proxy.stop());
  for (const [headers, expectedDuration] of [[{}, 3], [{ "TimeSeekRange.dlna.org": "npt=2-" }, 2]]) {
    const response = await sendHttp({ port, reqPath: "/r/Movies/Fixture.mkv", headers });
    assert.equal(response.status, 200, response.body.toString());
    assert.equal(response.headers["content-type"], "video/mp4");
    const probe = spawnSync(ffprobe, [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,nb_read_frames", "-of", "json", "pipe:0",
    ], { input: response.body, timeout: 10_000 });
    assert.equal(probe.status, 0, probe.stderr?.toString());
    assert.deepEqual(JSON.parse(probe.stdout).streams, [
      { codec_name: "h264", nb_read_frames: String(expectedDuration * 10) },
    ]);
  }
  assert.equal(upstream.requests.filter((req) => !req.range).length, 2);

  const transcode = new DlnaProxy({ ...options, ffprobeBin: ffprobe, maxResolution: 720 });
  const transcodePort = await transcode.start();
  t.after(() => transcode.stop());
  const response = await sendHttp({ port: transcodePort, reqPath: "/r/Movies/Fixture.mkv" });
  assert.equal(response.status, 200, response.body.toString());
  const probe = spawnSync(ffprobe, [
    "-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,height,nb_read_frames", "-of", "json", "pipe:0",
  ], { input: response.body, timeout: 10_000 });
  assert.equal(probe.status, 0, probe.stderr?.toString());
  assert.deepEqual(JSON.parse(probe.stdout).streams, [
    { codec_name: "hevc", height: 720, nb_read_frames: "30" },
  ]);
});

test("DLNA conversion uses sandboxed pipe input, limits concurrent children, and blocks poster SSRF", async (t) => {
  const {
    buildDlnaTranscodeArgs,
    buildDlnaRemuxSeekArgs,
    probeDlnaMedia,
  } = require(path.join(dist, "main/dlna-transcode.js"));

  const sampleProbe = {
    durationSec: 120,
    bitrateMbps: 78,
    videoCodec: "hevc",
    is10Bit: true,
    audioCodec: "ac3",
    audioChannels: 6,
  };

  // 1. Protocol whitelist, metadata stripping, and loopback-only URL validation
  const txArgs = buildDlnaTranscodeArgs({
    maxBitrateMbps: 50,
    encoder: "libx265",
    probe: sampleProbe,
    startSec: 10,
  });
  assert.equal(txArgs[txArgs.indexOf("-protocol_whitelist") + 1], "pipe");
  assert.equal(txArgs[txArgs.indexOf("-map_metadata") + 1], "-1");

  const rmArgs = buildDlnaRemuxSeekArgs({
    startSec: 10,
  });
  assert.equal(rmArgs[rmArgs.indexOf("-protocol_whitelist") + 1], "pipe");
  assert.equal(rmArgs[rmArgs.indexOf("-i") + 1], "pipe:0");
  assert.ok(rmArgs.indexOf("-ss") > rmArgs.indexOf("-i"));
  assert.equal(rmArgs[rmArgs.indexOf("-map_metadata") + 1], "-1");

  for (const badUrl of [
    "https://evil.example/movie.mkv",
    "http://192.168.1.50:8080/movie.mkv",
    "file:///C:/Users/secret.mkv",
  ]) {
    assert.equal(await probeDlnaMedia("/nonexistent/ffprobe", badUrl), null);
  }

  // 2. /dlna-poster blocks SSRF targets (loopback, RFC1918, link-local metadata, credentials)
  const upstream = http.createServer((req, res) => {
    if (req.url === "/r/Movies/Movie.mkv") {
      const buf = makeValidMkvBuffer();
      res.writeHead(req.headers.range ? 206 : 200, {
        "Content-Type": "video/x-matroska",
        "Content-Range": `bytes 0-${buf.length - 1}/${buf.length}`,
        "Content-Length": String(buf.length),
      });
      res.end(buf);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => upstream.close());

  let activePosterUrl = "https://127.0.0.1:443/poster.jpg";
  const posterProxy = new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamPort,
    disableSsdp: true,
    resolveMediaDisplay: () => ({ title: "Movie", posterUrl: activePosterUrl }),
    policy: {
      isRequireApproval: () => false,
      isAllowedIp: () => true,
      isBlockedIp: () => false,
      onPendingDevice: () => {},
    },
  });
  const posterProxyPort = await posterProxy.start();
  t.after(() => posterProxy.stop());

  for (const unsafePoster of [
    "https://127.0.0.1:443/poster.jpg",
    "https://169.254.169.254/latest/meta-data",
    "https://192.168.1.1/poster.jpg",
    "https://user:pass@image.tmdb.org/t/p/w342/a.jpg",
  ]) {
    activePosterUrl = unsafePoster;
    const r = await sendHttp({ port: posterProxyPort, reqPath: "/dlna-poster?path=Movies/Movie.mkv" });
    assert.equal(r.status, 403, `Expected 403 for unsafe poster URL ${unsafePoster}, got ${r.status}`);
  }

  // 3. Stripped child env & concurrency cap (503 on 3rd concurrent ffmpeg stream)
  const cp = require("node:child_process");
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const origSpawn = cp.spawn;
  const origToken = process.env.LUMEX_SYNC_TOKEN;
  const origTmdb = process.env.TMDB_API_KEY;
  process.env.LUMEX_SYNC_TOKEN = "super-secret-sync-token";
  process.env.TMDB_API_KEY = "super-secret-tmdb-key";

  const spawnedEnvs = [];
  const liveChildren = [];
  const inputs = [];
  cp.spawn = (cmd, args, options) => {
    spawnedEnvs.push(options?.env || {});
    if (process.platform === "win32") {
      assert.equal(path.basename(cmd), "LumexMediaSandbox.exe");
      assert.equal(args[0], "--remux");
    } else if (process.platform === "darwin") {
      const mac = parseMacSandboxSpawn(cmd, args);
      assert.match(mac.profile, /\(deny network\*\)/);
      if (mac.form === "launcher") {
        assert.equal(mac.limits["--mem-mib"], "4096");
        assert.equal(mac.limits["--cpu-sec"], undefined, "live DLNA transcodes must not get a CPU-time cap");
      }
    }
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (child.killed) return true;
      child.killed = true;
      setImmediate(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return true;
    };
    liveChildren.push(child);
    const chunks = [];
    child.stdin.on("data", (chunk) => chunks.push(chunk));
    child.stdin.on("end", () => {
      inputs.push(Buffer.concat(chunks));
      child.stdout.write(Buffer.from("ftypmp42"));
    });
    return child;
  };

  t.after(() => {
    cp.spawn = origSpawn;
    if (origToken === undefined) delete process.env.LUMEX_SYNC_TOKEN;
    else process.env.LUMEX_SYNC_TOKEN = origToken;
    if (origTmdb === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = origTmdb;
    for (const c of liveChildren) c.kill();
  });

  const txProxy = new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamPort,
    disableSsdp: true,
    startAtSeconds: 60,
    ffmpegBin: "/fake/ffmpeg",
    policy: {
      isRequireApproval: () => false,
      isAllowedIp: () => true,
      isBlockedIp: () => false,
      onPendingDevice: () => {},
    },
  });
  const txPort = await txProxy.start();
  t.after(() => txProxy.stop());

  const openStreamingReq = () =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: txPort,
          path: "/r/Movies/Movie.mkv",
          method: "GET",
          headers: { Host: `127.0.0.1:${txPort}` },
        },
        (res) => resolve({ req, res }),
      );
      req.on("error", reject);
      req.end();
    });

  const s1 = await openStreamingReq();
  const s2 = await openStreamingReq();
  assert.equal(s1.res.statusCode, 200);
  assert.equal(s2.res.statusCode, 200);
  assert.equal(spawnedEnvs.length, 2);
  assert.deepEqual(inputs, [makeValidMkvBuffer(), makeValidMkvBuffer()]);
  for (const env of spawnedEnvs) {
    assert.equal(env.LUMEX_SYNC_TOKEN, undefined, "LUMEX_SYNC_TOKEN must be stripped from ffmpeg env");
    assert.equal(env.TMDB_API_KEY, undefined, "TMDB_API_KEY must be stripped from ffmpeg env");
  }

  const s3 = await sendHttp({ port: txPort, reqPath: "/r/Movies/Movie.mkv" });
  assert.equal(s3.status, 503, "3rd concurrent transcode must be rejected with 503");

  s1.req.destroy();
  s2.req.destroy();
  for (const c of liveChildren) c.kill();
});
