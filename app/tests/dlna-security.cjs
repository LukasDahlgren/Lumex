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
  deriveProxyDeviceUuid,
} = require(path.join(dist, "main/dlna-proxy.js"));
const { classifyDlnaRequest } = require(path.join(dist, "main/dlna-access.js"));
const { rewriteDidlLiteXml } = require(path.join(dist, "main/dlna-didl.js"));
const {
  DLNA_MEDIA_FILTER_ARGS,
  buildRcloneDlnaArgs,
  selectLoopbackInterfaceName,
} = require(path.join(dist, "main/dlna.js"));
const { normalizeClientIp, selectPrivateLanAddress } = require(path.join(dist, "main/lan-network.js"));
const { sanitizeMediaRelPath } = require(path.join(dist, "main/media-path.js"));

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

test("rclone SSDP is confined to lo0 on macOS and left unconfined on Windows", () => {
  const macIfaces = {
    en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  };
  const winIfaces = {
    Ethernet: [{ address: "192.168.1.168", family: "IPv4", internal: false }],
    "Loopback Pseudo-Interface 1": [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  };
  // macOS: lo0 is UP|MULTICAST, so rclone accepts it and only announces on loopback.
  const macIface = selectLoopbackInterfaceName(macIfaces, "darwin");
  assert.equal(macIface, "lo0");
  const macArgs = buildRcloneDlnaArgs({ internalPort: 45123, xmlName: "Lumex", ssdpInterface: macIface });
  assert.deepEqual(macArgs.filter((a) => a.startsWith("--interface")), ["--interface=lo0"]);

  // Windows: rclone refuses "Loopback Pseudo-Interface 1" (not MULTICAST) and exits, so no --interface.
  const winIface = selectLoopbackInterfaceName(winIfaces, "win32");
  assert.equal(winIface, null);
  const winArgs = buildRcloneDlnaArgs({ internalPort: 45123, xmlName: "Lumex", ssdpInterface: winIface });
  assert.ok(!winArgs.some((a) => a.startsWith("--interface")), "Windows must not pass --interface to rclone");
  assert.ok(winArgs.includes("--addr=127.0.0.1:45123"), "rclone HTTP must still bind loopback only");

  // Apart from --interface, both platforms get identical rclone args.
  assert.deepEqual(macArgs.filter((a) => !a.startsWith("--interface")), winArgs);
});

test("DlnaProxy distinctUuid serves rootDesc under a stable UUID that differs from rclone's", async (t) => {
  const upstream = await createMockUpstream({});
  t.after(() => {
    upstream.server.closeAllConnections?.();
    upstream.server.close();
  });
  const makeProxy = (distinctUuid) => new DlnaProxy({
    bindHost: "127.0.0.1",
    preferredPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstream.port,
    disableSsdp: true,
    distinctUuid,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
  });

  const derived = deriveProxyDeviceUuid("test-device-1234");
  assert.match(derived, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(derived, "test-device-1234");
  assert.equal(deriveProxyDeviceUuid("test-device-1234"), derived, "UUID must be stable across sessions");

  const distinct = makeProxy(true);
  const distinctPort = await distinct.start();
  t.after(() => distinct.stop());
  const distinctDesc = (await sendHttp({ port: distinctPort, reqPath: "/rootDesc.xml" })).body.toString("utf8");
  assert.ok(distinctDesc.includes(`<UDN>uuid:${derived}</UDN>`), "rootDesc must carry the proxy's own UUID");
  assert.ok(!distinctDesc.includes("test-device-1234"), "rclone's UUID must not reach LAN clients");

  // macOS path (rclone confined to lo0): rclone's UUID passes through unchanged.
  const shared = makeProxy(false);
  const sharedPort = await shared.start();
  t.after(() => shared.stop());
  const sharedDesc = (await sendHttp({ port: sharedPort, reqPath: "/rootDesc.xml" })).body.toString("utf8");
  assert.ok(sharedDesc.includes("<UDN>uuid:test-device-1234</UDN>"));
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
  assert.equal(scopedArgs[scopedArgs.indexOf("--vfs-cache-mode") + 1], "off");
  assert.ok(!scopedArgs.includes("--cache-dir"));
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
  assert.equal(defaults.selectedOnly, false);
  assert.deepEqual(defaults.selectedPaths, []);
  assert.equal(defaults.idleTimeoutMinutes, 30);
  assert.equal(defaults.startAtSeconds, 0);
  assert.equal(defaults.resumeFromProgress, false);
  assert.deepEqual(defaults.allowedIps, []);
  assert.deepEqual(defaults.blockedIps, []);

  // "Only Deep Cleaned" from older versions becomes "Only cleaned", never "share everything".
  fs.writeFileSync(cfg.getDlnaSettingsPath(), JSON.stringify({ cleanedOnly: false, deepCleanedOnly: true }));
  store.loadDlnaSettings();
  assert.equal(store.getDlnaSettings().cleanedOnly, true);
  assert.equal("deepCleanedOnly" in store.getDlnaSettings(), false);

  const updated = store.updateDlnaSettings({
    name: "Living Room",
    idleTimeoutMinutes: 45,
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
  store.setMetaEntry(cacheKey, { vcodec: "HEVC" }, true, false);
  assert.deepEqual(store.getSharedState().meta[cacheKey], { vcodec: "HEVC", sanitized });
  assert.deepEqual(store.getSanitizedDrivePaths(), ["Movies/Clean.mkv"]);
  assert.equal(store.normalizeLibraryItem({
    Path: "Movies/.lumex-ingest-45ac6a52-86ff-4c28-9ce3-de32b703f592.partial",
    Size: 100_000_000,
  }), null);
  store.setMetaEntry(cacheKey, { sanitized: { ...sanitized, mode: "reencode" } }, true, false);
  assert.deepEqual(store.getSanitizedDrivePaths(), ["Movies/Clean.mkv"], "movies older versions re-encoded still count as Cleaned");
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
  fs.mkdirSync(cacheDir);
  fs.writeFileSync(path.join(cacheDir, "stale.bin"), "old cache");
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
  store.getSanitizedDrivePaths = () => [];
  for (const scope of [{ selectedOnly: false }, { selectedPaths: ["Picked/Clean.mkv"] }, { singleMoviePath: "Picked/Clean.mkv" }]) {
    dlna.startDlnaServer(scope, () => {});
    assert.equal(dlna.getDlnaState().status, "stopped");
    assert.match(dlna.getDlnaState().error, /No movies are marked as cleaned|None of the movies picked|must be cleaned/);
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
  assert.equal(args[args.indexOf("--vfs-cache-mode") + 1], "off", "TV Sharing never writes a disk cache");
  assert.ok(!args.includes("--cache-dir"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fs.existsSync(cacheDir), false, "a disk cache left by older builds is removed");
  dlna.stopDlnaServer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dlna.getDlnaState().status, "stopped");

  dlna.startDlnaServer({ singleMoviePath: "Unpicked/Clean.mkv" }, () => {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(dlna.getDlnaState().mode, "single-movie");
  assert.deepEqual(listedMovies[1], ["Unpicked/Clean.mkv"]);
  dlna.stopDlnaServer();
  await new Promise((resolve) => setImmediate(resolve));
});

test("DLNA transcode helpers parse TimeSeekRange, enforce bitrate threshold, and build NVENC/AC3 args", async () => {
  const { parseDlnaTimeSeekSeconds, shouldTranscodeForBitrate } = require(path.join(dist, "main/dlna-transcode.js"));
  const {
    buildLiveTranscodeArgs,
    buildLiveRemuxSeekArgs,
    detectLiveVideoEncoder,
  } = require(path.join(dist, "main/live-transcode.js"));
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

  const nvencArgs = buildLiveTranscodeArgs({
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
  assert.ok(nvencArgs.includes("-f") && nvencArgs.includes("mpegts"));
  assert.ok(!nvencArgs.includes("-movflags"));

  const copyAudioArgs = buildLiveTranscodeArgs({
    maxBitrateMbps: 50,
    encoder: "hevc_nvenc",
    probe: lowProbe,
    startSec: 0,
  });
  assert.ok(copyAudioArgs.includes("-c:a") && copyAudioArgs.includes("copy"));

  const remuxArgs = buildLiveRemuxSeekArgs({
    startSec: 3661.5,
  });
  assert.ok(remuxArgs.includes("-ss") && remuxArgs.includes("3661.500"));
  assert.ok(remuxArgs.includes("-c") && remuxArgs.includes("copy"));
  assert.ok(remuxArgs.includes("-f") && remuxArgs.includes("mpegts"));
  assert.ok(!remuxArgs.includes("-movflags"));

  const truehdRemuxArgs = buildLiveRemuxSeekArgs({
    startSec: 120,
    probe: highProbe,
  });
  assert.ok(truehdRemuxArgs.includes("-c:v") && truehdRemuxArgs.includes("copy"));
  assert.ok(truehdRemuxArgs.includes("-c:a") && truehdRemuxArgs.includes("ac3"));
  assert.ok(truehdRemuxArgs.includes("-f") && truehdRemuxArgs.includes("mpegts"));

  const ffmpegBin = cfg.findFfmpeg();
  if (ffmpegBin) {
    const detected = await detectLiveVideoEncoder(ffmpegBin);
    assert.ok(["hevc_nvenc", "hevc_qsv", "hevc_amf", "hevc_videotoolbox", "libx265"].includes(detected));
  }
});

const NVDEC_SDR_PROBE = {
  durationSec: 100, bitrateMbps: 60, videoCodec: "h264", pixelFormat: "yuv420p", is10Bit: false,
  width: 3840, height: 2160, isHdr: false, hasDynamicHdr: false,
  colorPrimaries: "bt709", colorTransfer: "bt709", colorSpace: "bt709", colorRange: "tv",
  audioCodec: "truehd", audioChannels: 8,
};
const NVDEC_HDR_PROBE = {
  ...NVDEC_SDR_PROBE, videoCodec: "hevc", pixelFormat: "yuv420p10le", is10Bit: true, isHdr: true,
  colorPrimaries: "bt2020", colorTransfer: "smpte2084", colorSpace: "bt2020nc", audioCodec: "eac3", audioChannels: 6,
};
const DLNA_INPUT = ["-hide_banner", "-nostdin", "-loglevel", "warning", "-protocol_whitelist", "pipe",
  "-format_whitelist", "matroska,webm,mov,avi,asf,mpegts"];
const DLNA_OUTPUT = ["-f", "mpegts", "pipe:1"];
const DLNA_SCALE_1080 = "scale=w='min(iw,1920)':h='min(ih,1080)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos:in_range=tv:out_range=tv";

test("DLNA NVDEC leaves the macOS, libx265, CPU-decoded NVENC and remux arguments unchanged", () => {
  const { buildLiveTranscodeArgs, buildLiveRemuxSeekArgs } = require(path.join(dist, "main/live-transcode.js"));
  const base = { maxBitrateMbps: 20 };
  // CPU-decoded hevc_videotoolbox omits -hwaccel (plain -hwaccel is blocked by the macOS sandbox).
  assert.deepEqual(buildLiveTranscodeArgs({ ...base, encoder: "hevc_videotoolbox", probe: NVDEC_SDR_PROBE, startSec: 0 }), [
    ...DLNA_INPUT, "-i", "pipe:0", "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    "-map_metadata", "-1", "-map_chapters", "-1",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    "-c:v", "hevc_videotoolbox", "-b:v", "16M", "-maxrate", "20M", "-bufsize", "40M", "-g", "48", "-realtime", "1",
    "-profile:v", "main", "-pix_fmt", "yuv420p", "-c:a", "ac3", "-ac", "6", "-b:a", "640k", ...DLNA_OUTPUT]);
  assert.deepEqual(buildLiveTranscodeArgs({ ...base, maxResolution: 1080, encoder: "libx265", probe: NVDEC_HDR_PROBE, startSec: 90 }), [
    ...DLNA_INPUT, "-i", "pipe:0", "-ss", "90.000", "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    "-map_metadata", "-1", "-map_chapters", "-1", "-vf", DLNA_SCALE_1080,
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv",
    "-c:v", "libx265", "-preset", "veryfast", "-b:v", "16M", "-maxrate", "20M", "-bufsize", "40M", "-g", "48",
    "-dolbyvision", "0", "-pix_fmt", "yuv420p10le", "-c:a", "copy", "-output_ts_offset", "90.000", ...DLNA_OUTPUT]);
  const cpuNvenc = buildLiveTranscodeArgs({ ...base, maxResolution: 1080, encoder: "hevc_nvenc", probe: NVDEC_HDR_PROBE, startSec: 90 });
  assert.deepEqual(cpuNvenc, [
    ...DLNA_INPUT, "-i", "pipe:0", "-ss", "90.000", "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    "-map_metadata", "-1", "-map_chapters", "-1", "-vf", DLNA_SCALE_1080,
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv",
    "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-b:v", "16M", "-maxrate", "20M", "-bufsize", "40M",
    "-g", "48", "-profile:v", "main10", "-pix_fmt", "p010le", "-c:a", "copy", "-output_ts_offset", "90.000", ...DLNA_OUTPUT]);
  // "nvdec" is ignored by every encoder other than hevc_nvenc.
  for (const encoder of ["hevc_videotoolbox", "libx265", "hevc_qsv", "hevc_amf"]) {
    for (const probe of [NVDEC_SDR_PROBE, NVDEC_HDR_PROBE]) {
      for (const [maxResolution, startSec, maxBitrateMbps] of [[0, 0, 20], [1080, 90, 20], [720, 0, 0]]) {
        const opts = { maxBitrateMbps, maxResolution, encoder, probe, startSec };
        assert.deepEqual(buildLiveTranscodeArgs({ ...opts, hwDecode: "nvdec" }), buildLiveTranscodeArgs(opts));
      }
    }
  }
  assert.deepEqual(buildLiveTranscodeArgs({ ...base, maxResolution: 1080, encoder: "hevc_videotoolbox", probe: NVDEC_HDR_PROBE, startSec: 90, hwDecode: "nvdec" }), [
    ...DLNA_INPUT, "-i", "pipe:0", "-ss", "90.000", "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    "-map_metadata", "-1", "-map_chapters", "-1", "-vf", DLNA_SCALE_1080,
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv",
    "-c:v", "hevc_videotoolbox", "-b:v", "16M", "-maxrate", "20M", "-bufsize", "40M", "-g", "48", "-realtime", "1",
    "-profile:v", "main10", "-pix_fmt", "p010le", "-c:a", "copy", "-output_ts_offset", "90.000", ...DLNA_OUTPUT]);
  // Remux (stream copy) never decodes, so it never gets NVDEC arguments.
  const REMUX_HEAD = [...DLNA_INPUT, "-i", "pipe:0"];
  const REMUX_MAP = ["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1"];
  assert.deepEqual(buildLiveRemuxSeekArgs({ startSec: 0 }), [...REMUX_HEAD, ...REMUX_MAP, "-c", "copy", ...DLNA_OUTPUT]);
  assert.deepEqual(buildLiveRemuxSeekArgs({ startSec: 90, probe: NVDEC_HDR_PROBE }),
    [...REMUX_HEAD, "-ss", "90.000", ...REMUX_MAP, "-c:v", "copy", "-c:a", "copy", "-output_ts_offset", "90.000", ...DLNA_OUTPUT]);
});

test("DLNA NVDEC arguments decode on the GPU before -i and keep HDR, scaling, seeking and rate caps", () => {
  const { buildLiveTranscodeArgs } = require(path.join(dist, "main/live-transcode.js"));
  const NVDEC_INPUT = ["-threads:v:0", "1", "-hwaccel:v:0", "cuda"];
  for (const probe of [NVDEC_SDR_PROBE, NVDEC_HDR_PROBE]) {
    for (const maxResolution of [0, 1080]) {
      for (const startSec of [0, 90]) {
        const opts = { maxBitrateMbps: 20, maxResolution, encoder: "hevc_nvenc", probe, startSec };
        const cpu = buildLiveTranscodeArgs(opts);
        const gpu = buildLiveTranscodeArgs({ ...opts, hwDecode: "nvdec" });
        const input = gpu.indexOf("-i");
        assert.deepEqual(gpu.slice(input - NVDEC_INPUT.length, input + 2), [...NVDEC_INPUT, "-i", "pipe:0"]);
        // Frames are copied to system memory by FFmpeg (software fallback stays possible): no hwdownload.
        assert.ok(!gpu.some(arg => /hwaccel_output_format|hwdownload|scale_cuda/.test(arg)));
        assert.equal(gpu.filter(arg => arg === "-vf").length, maxResolution ? 1 : 0);
        if (maxResolution) assert.equal(gpu[gpu.indexOf("-vf") + 1], DLNA_SCALE_1080);
        assert.equal(gpu.includes("-ss"), startSec > 0);
        if (startSec) assert.ok(gpu.indexOf("-ss") > input, "output seeking stays after -i");
        assert.equal(gpu[gpu.indexOf("-profile:v") + 1], probe.is10Bit ? "main10" : "main");
        assert.equal(gpu[gpu.indexOf("-pix_fmt") + 1], probe.is10Bit ? "p010le" : "nv12");
        if (probe.is10Bit) {
          assert.deepEqual(gpu.slice(gpu.indexOf("-color_primaries"), gpu.indexOf("-color_primaries") + 8),
            ["-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv"]);
        }
        assert.deepEqual(gpu.slice(gpu.indexOf("-b:v"), gpu.indexOf("-b:v") + 6), ["-b:v", "16M", "-maxrate", "20M", "-bufsize", "40M"]);
        // Otherwise identical to the CPU-decoded NVENC command.
        const stripped = [...gpu.slice(0, input - NVDEC_INPUT.length), ...gpu.slice(input)];
        if (!probe.is10Bit) stripped[stripped.indexOf("-pix_fmt") + 1] = "yuv420p";
        assert.deepEqual(stripped, cpu);
      }
    }
  }
});

test("NVDEC selection is Windows/NVENC-only, trial-tested in the --nvdec worker, cached and demoted on failure", async (t) => {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const childProcess = require("node:child_process");
  const input = require(path.join(dist, "main/remux-input.js"));
  const nvdec = require(path.join(dist, "main/nvdec.js"));
  const source = { codec: "hevc", is10Bit: true, pixelFormat: "yuv420p10le", width: 3840, height: 2160 };
  const sdr = { codec: "h264", is10Bit: false, pixelFormat: "yuv420p", width: 1920, height: 1080 };
  const launched = [];
  let cleanups = 0;
  let decodeBytes;
  let decodeCode = 0;
  t.mock.method(input, "launchRemuxTool", (bin, args, ...rest) => {
    assert.deepEqual(rest, [], "trials use the default strict remux worker limits");
    launched.push(args);
    return { command: "sandbox", args: ["--remux", bin, ...args], env: {}, cleanup: () => cleanups++ };
  });
  t.mock.method(input, "launchNvdecTool", (bin, args, ...rest) => {
    assert.deepEqual(rest, []);
    launched.push(args);
    return { command: "sandbox", args: ["--nvdec", bin, ...args], env: {}, cleanup: () => cleanups++ };
  });
  t.mock.method(childProcess, "spawn", (command, args, opts) => {
    assert.equal(command, "sandbox");
    // Only the CUDA decode gets the --nvdec worker (strict + registryRead); the CPU clip encode
    // stays strict, and nothing here starts the --encode-raw worker.
    const cuda = args.includes("cuda");
    assert.equal(args[0], cuda ? "--nvdec" : "--remux");
    assert.deepEqual(opts.stdio, ["pipe", "pipe", "ignore"]);
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    const chunks = [];
    proc.stdin.on("data", chunk => chunks.push(chunk));
    proc.stdin.on("end", () => queueMicrotask(() => {
      const clip = args.includes("rawvideo") && args[args.indexOf("-format_whitelist") + 1] === "rawvideo";
      if (clip) {
        assert.equal(Buffer.concat(chunks).length, 256 * 256 * 1.5 * (args.includes("yuv420p10le") ? 2 : 1));
        proc.stdout.end(Buffer.from("synthetic mkv"));
        proc.emit("close", 0);
      } else {
        assert.equal(Buffer.concat(chunks).toString(), "synthetic mkv");
        proc.stdout.end(Buffer.alloc(decodeBytes));
        proc.emit("close", decodeCode);
      }
    }));
    return proc;
  });
  nvdec.resetNvdecTrialsForTests();

  // Not Windows, not NVENC, or not an NVDEC-capable 4:2:0 stream: CPU decode without any trial.
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg", "hevc_nvenc", source, "darwin"), undefined);
  for (const encoder of ["libx265", "hevc_videotoolbox", "hevc_qsv", "hevc_amf"]) {
    assert.equal(await nvdec.selectNvdecDecode("ffmpeg", encoder, source, "win32"), undefined);
  }
  for (const change of [{ codec: "av1" }, { codec: "vp9" }, { codec: "h264" }, { pixelFormat: "yuv422p10le" },
    { pixelFormat: undefined }, { width: 7680, height: 4320 }, { width: 3839 }]) {
    assert.equal(await nvdec.selectNvdecDecode("ffmpeg", "hevc_nvenc", { ...source, ...change }, "win32"), undefined);
  }
  assert.equal(launched.length, 0);

  // A trial frame of the exact p010 size selects NVDEC; the result is cached per binary/codec/depth.
  decodeBytes = 256 * 256 * 3;
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg", "hevc_nvenc", source, "win32"), "nvdec");
  assert.equal(launched.length, 2);
  const [clipArgs, decodeArgs] = launched;
  assert.equal(clipArgs[clipArgs.indexOf("-c:v") + 1], "libx265");
  assert.equal(clipArgs.at(-1), "pipe:1");
  assert.deepEqual(decodeArgs.slice(decodeArgs.indexOf("-hwaccel:v:0"), decodeArgs.indexOf("-i") + 2),
    ["-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda", "-i", "pipe:0"]);
  assert.equal(decodeArgs[decodeArgs.indexOf("-vf") + 1], "hwdownload,format=p010le",
    "hwdownload requires CUDA frames, so a CPU decode cannot pass the trial");
  assert.equal(decodeArgs[decodeArgs.indexOf("-frames:v") + 1], "1");
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg", "hevc_nvenc", source, "win32"), "nvdec");
  assert.equal(launched.length, 2);

  // Wrong frame size or a failed worker exit falls back to CPU decoding.
  decodeBytes = 1920 * 1080; // anything but 256x256 nv12
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg", "hevc_nvenc", sdr, "win32"), undefined);
  assert.equal(launched[2][launched[2].indexOf("-c:v") + 1], "libx264");
  assert.equal(launched[3][launched[3].indexOf("-vf") + 1], "hwdownload,format=nv12");
  decodeBytes = 256 * 256 * 1.5;
  decodeCode = 1;
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg-2", "hevc_nvenc", sdr, "win32"), undefined);
  decodeCode = 0;
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg-3", "hevc_nvenc", sdr, "win32"), "nvdec");

  // A live stream that failed to start with NVDEC demotes that codec/depth to CPU for the session.
  assert.equal(nvdec.isNvdecStartupError("Some unrelated demuxer error: Invalid data found"), false);
  assert.equal(nvdec.isNvdecStartupError("Device creation failed: -12.\n[dec:hevc] Hardware device setup failed for decoder"), true);
  nvdec.reportNvdecStartupFailure("ffmpeg", source);
  const before = launched.length;
  assert.equal(await nvdec.selectNvdecDecode("ffmpeg", "hevc_nvenc", source, "win32"), undefined);
  assert.equal(launched.length, before);
  assert.equal(cleanups, launched.length);

  // Live TV/Web Sharing transcodes: only an NVDEC decode gets the --nvdec worker.
  for (const [hwDecode, mode] of [["nvdec", "--nvdec"], [undefined, "--remux"], ["videotoolbox", "--remux"]]) {
    assert.equal(nvdec.launchNvdecWorker("ffmpeg", ["-i", "pipe:0"], hwDecode).args[0], mode);
  }
  nvdec.resetNvdecTrialsForTests();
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
  assert.ok(liveDidl.includes("http-get:*:video/mpeg:DLNA.ORG_OP=10;DLNA.ORG_CI=1;"));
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
    "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "4", "-vf", "fps=10,scale=1536:864", "-an",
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
    assert.equal(response.headers["content-type"], "video/mpeg");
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

  // Without NVIDIA or Apple hardware only Processor only converts.
  if (!["hevc_nvenc", "hevc_videotoolbox"].includes(await require(path.join(dist, "main/live-transcode.js")).detectHardwareEncoder(ffmpeg))) {
    const performance = require(path.join(dist, "main/performance-settings.js"));
    const { getPerformanceSettings, isCpuOnlyConversion } = performance;
    t.after(() => Object.assign(performance, { getPerformanceSettings, isCpuOnlyConversion }));
    performance.getPerformanceSettings = () => ({ ...getPerformanceSettings(), conversionMode: "cpu" });
    performance.isCpuOnlyConversion = () => true;
  }
  const transcode = new DlnaProxy({ ...options, ffprobeBin: ffprobe, maxResolution: 720 });
  const transcodePort = await transcode.start();
  t.after(() => transcode.stop());
  const response = await sendHttp({ port: transcodePort, reqPath: "/r/Movies/Fixture.mkv" });
  assert.equal(response.status, 200, response.body.toString());
  assert.match(String(response.headers["timeseekrange.dlna.org"] || ""), /^npt=1\.000-\d+\.\d{3}\/\d+\.\d{3}$/);
  const probe = spawnSync(ffprobe, [
    "-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,height,nb_read_frames", "-of", "json", "pipe:0",
  ], { input: response.body, timeout: 10_000 });
  assert.equal(probe.status, 0, probe.stderr?.toString());
  assert.deepEqual(JSON.parse(probe.stdout).streams, [
    { codec_name: "hevc", height: 720, nb_read_frames: "30" },
  ]);
});

test("sandboxed DLNA FFmpeg converts DTS audio to AC3 and copies the video with no caps set", { timeout: 45_000 }, async (t) => {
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
  // The minimal build can decode DTS but cannot synthesize or encode it. Fixture recipe:
  // ffmpeg -f lavfi -i sine=frequency=375:sample_rate=48000 -ac 6 -t 3 -c:a dca -strict -2 -b:a 768k dts-5.1.mka
  // gzip -n dts-5.1.mka
  const dts = require("node:zlib").gunzipSync(fs.readFileSync(path.join(__dirname, "../fixtures/dts-5.1.mka.gz")));
  const mkv = spawnSync(ffmpeg, [
    "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-f", "matroska", "-i", "pipe:0",
    "-t", "3", "-map", "0:v:0", "-map", "1:a:0", "-vf", "fps=10,scale=640:360",
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-bf", "0",
    "-c:a", "copy", "-f", "matroska", "pipe:1",
  ], { input: dts, timeout: 15_000, maxBuffer: 20 * 1024 * 1024 });
  assert.equal(mkv.status, 0, mkv.stderr?.toString());
  const upstream = await createMockUpstream({ "r/Movies/Heat.mkv": mkv.stdout });
  t.after(() => upstream.server.close());
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.port,
    ffmpegBin: ffmpeg, ffprobeBin: ffprobe, disableSsdp: true,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice: () => {} },
  });
  const port = await proxy.start();
  t.after(() => proxy.stop());
  const response = await sendHttp({ port, reqPath: "/r/Movies/Heat.mkv" });
  assert.equal(response.status, 200, response.body.toString());
  assert.equal(response.headers["content-type"], "video/mpeg");
  const probe = spawnSync(ffprobe, [
    "-v", "error", "-show_entries", "stream=codec_type,codec_name,channels", "-of", "json", "pipe:0",
  ], { input: response.body, timeout: 10_000 });
  assert.equal(probe.status, 0, probe.stderr?.toString());
  const streams = JSON.parse(probe.stdout).streams;
  assert.deepEqual(streams.find((s) => s.codec_type === "video")?.codec_name, "h264", "the video is copied, not re-encoded");
  assert.deepEqual(streams.find((s) => s.codec_type === "audio"), { codec_type: "audio", codec_name: "ac3", channels: 6 });
});

test("DLNA conversion uses sandboxed pipe input, limits concurrent children, and blocks poster SSRF", async (t) => {
  const {
    buildLiveTranscodeArgs,
    buildLiveRemuxSeekArgs,
    probeLiveMedia,
  } = require(path.join(dist, "main/live-transcode.js"));

  const sampleProbe = {
    durationSec: 120,
    bitrateMbps: 78,
    videoCodec: "hevc",
    is10Bit: true,
    audioCodec: "ac3",
    audioChannels: 6,
  };

  // 1. Protocol whitelist, metadata stripping, and loopback-only URL validation
  const txArgs = buildLiveTranscodeArgs({
    maxBitrateMbps: 50,
    encoder: "libx265",
    probe: sampleProbe,
    startSec: 10,
  });
  assert.equal(txArgs[txArgs.indexOf("-protocol_whitelist") + 1], "pipe");
  assert.equal(txArgs[txArgs.indexOf("-map_metadata") + 1], "-1");

  const rmArgs = buildLiveRemuxSeekArgs({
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
    assert.equal(await probeLiveMedia("/nonexistent/ffprobe", badUrl), null);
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
    // Count only this test's live transcodes; a background probe from an earlier test can land here.
    if (args.includes("-output_ts_offset")) spawnedEnvs.push(options?.env || {});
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
  // Headers can arrive before the second worker spawns; wait briefly instead of racing it.
  for (let i = 0; i < 100 && spawnedEnvs.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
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

test("DLNA re-encodes HDR10+ and Dolby Vision 7/8 but passes profile 5 through", () => {
  const { dlnaPassthroughReason } = require(path.join(dist, "main/dlna-transcode.js"));
  const { buildLiveTranscodeArgs } = require(path.join(dist, "main/live-transcode.js"));
  const base = {
    durationSec: 120, bitrateMbps: 60, videoCodec: "hevc", is10Bit: true, isHdr: true, hasDynamicHdr: true,
    width: 3840, height: 2160, colorTransfer: "smpte2084", audioCodec: "eac3", audioChannels: 6,
  };
  assert.equal(dlnaPassthroughReason({ ...base, hasDynamicHdr: false }), null, "HDR10");
  assert.equal(dlnaPassthroughReason(base), null, "HDR10+ only");
  assert.equal(dlnaPassthroughReason({ ...base, hasDolbyVision: true, dolbyVisionProfile: 8, dolbyVisionBaseCompatibility: 1 }), null);
  assert.equal(dlnaPassthroughReason({ ...base, hasDolbyVision: true, dolbyVisionProfile: 7, dolbyVisionBaseCompatibility: 6 }), null);
  assert.match(dlnaPassthroughReason({ ...base, hasDolbyVision: true, dolbyVisionProfile: 5, dolbyVisionBaseCompatibility: 0 }), /profile 5/);
  assert.match(dlnaPassthroughReason({ ...base, hasDolbyVision: true, dolbyVisionProfile: 8, dolbyVisionBaseCompatibility: 0 }), /no HDR10 base/);
  assert.match(dlnaPassthroughReason({ ...base, hasDolbyVision: true }), /unreadable/);

  const vtCpu = buildLiveTranscodeArgs({ maxBitrateMbps: 20, encoder: "hevc_videotoolbox", probe: base });
  assert.ok(!vtCpu.includes("-hwaccel") && !vtCpu.includes("-hwaccel:v:0"), "CPU decode omits -hwaccel");
  assert.equal(vtCpu[vtCpu.indexOf("-profile:v") + 1], "main10");
  assert.equal(vtCpu[vtCpu.indexOf("-pix_fmt") + 1], "p010le");
  assert.equal(vtCpu[vtCpu.indexOf("-color_trc") + 1], "smpte2084");
  assert.ok(vtCpu.includes("-realtime"));
  const vtHw = buildLiveTranscodeArgs({ maxBitrateMbps: 20, encoder: "hevc_videotoolbox", probe: base, hwDecode: "videotoolbox" });
  assert.ok(vtHw.indexOf("-hwaccel:v:0") > -1 && vtHw.indexOf("-hwaccel:v:0") < vtHw.indexOf("-i"), "sandboxed VT decode is an input option");
  assert.equal(vtHw[vtHw.indexOf("-hwaccel_output_format:v:0") + 1], "videotoolbox_vld");
  assert.equal(vtHw[vtHw.indexOf("-vf") + 1], "scale_vt=3840:2160");
  assert.ok(!vtHw.includes("-pix_fmt"), "GPU surfaces keep native P010 without -pix_fmt");
  const vtHwScaled = buildLiveTranscodeArgs({ maxBitrateMbps: 0, maxResolution: 1080, encoder: "hevc_videotoolbox", probe: base, hwDecode: "videotoolbox" });
  assert.equal(vtHwScaled[vtHwScaled.indexOf("-vf") + 1], "scale_vt=1920:1080");
  assert.equal(vtHwScaled[vtHwScaled.indexOf("-q:v") + 1], "65");
  assert.ok(!vtHwScaled.includes("-crf"));

  const sw = buildLiveTranscodeArgs({ maxBitrateMbps: 20, encoder: "libx265", probe: base });
  assert.equal(sw[sw.indexOf("-dolbyvision") + 1], "0", "re-encodes never carry a stale RPU");
  assert.ok(!sw.includes("-hwaccel") && !sw.includes("-hwaccel:v:0"));
});

test("DLNA proxy applies new bitrate and resolution caps while running", () => {
  const { DlnaProxy } = require(path.join(dist, "main/dlna-proxy.js"));
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: 1, disableSsdp: true,
    policy: { requireApproval: false, allowedIps: [], blockedIps: [] }, maxBitrateMbps: 40,
  });
  assert.equal(proxy.maxBitrateMbps, 40);
  proxy.setTranscodeLimits(20, 1080);
  assert.equal(proxy.maxBitrateMbps, 20);
  assert.equal(proxy.maxResolution, 1080);
  proxy.setTranscodeLimits(0, 4320);
  assert.equal(proxy.maxBitrateMbps, 0);
  assert.equal(proxy.maxResolution, 0);
});

test("DLNA Browse advertises predicted transcodes as live MPEG-TS with the movie's duration", () => {
  const { DlnaProxy } = require(path.join(dist, "main/dlna-proxy.js"));
  const didl = '<DIDL-Lite><item id="1"><dc:title>x</dc:title>'
    + '<res size="57200000000" protocolInfo="http-get:*:video/x-matroska:*">http://h/r/new%20hope.mkv</res></item></DIDL-Lite>';
  const live = rewriteDidlLiteXml(didl, "http://h", undefined, () => ({ durationSec: 7270.5 }));
  assert.ok(live.includes('duration="2:01:10.500"'), live);
  assert.ok(live.includes("video/mpeg:DLNA.ORG_OP=10;DLNA.ORG_CI=1;"));
  assert.ok(!live.includes("size="));

  const make = (maxBitrateMbps, maxResolution, conversionHardware = "nvidia") => Object.assign(new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: 1, disableSsdp: true, maxBitrateMbps, maxResolution,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice() {} },
    resolveMediaDisplay: () => ({ title: "A New Hope", durationSec: 7270, height: 2160, width: 3840 }),
  }), { conversionHardware });
  const capped = make(20, 0);
  // 57.2 GB over 7270 s is ~63 Mbps, above the 20 Mbps cap.
  assert.deepEqual(capped.liveStreamFor("new hope.mkv", 57_200_000_000), { durationSec: 7270 });
  assert.ok(capped.advertisedLive.has("new hope.mkv"));
  assert.equal(capped.mediaSizes.get("new hope.mkv"), 57_200_000_000, "Browse size feeds the probe bitrate");
  // 9 GB over 7270 s is ~10 Mbps: sent as the original file.
  assert.equal(capped.liveStreamFor("small.mkv", 9_000_000_000), false);
  assert.ok(!capped.advertisedLive.has("small.mkv"));
  assert.ok(make(0, 1080).liveStreamFor("new hope.mkv", 1), "4K over a 1080p cap is scaled");
  assert.equal(make(0, 0).liveStreamFor("new hope.mkv", 57_200_000_000), false, "no caps, no transcode");
  assert.equal(make(20, 1080, "none").liveStreamFor("new hope.mkv", 57_200_000_000), false, "no conversion hardware: the original");
});

test("DLNA bitrate estimate falls back to a 4-hour lower bound without a duration", () => {
  const { estimateDlnaBitrateMbps } = require(path.join(dist, "main/dlna-didl.js"));
  assert.equal(Math.round(estimateDlnaBitrateMbps(74_000_000_000, 9326)), 63);
  assert.equal(Math.round(estimateDlnaBitrateMbps(74_000_000_000, 0)), 41);
  assert.equal(estimateDlnaBitrateMbps(0, 9326), 0);
  // A 74 GB file with no known duration is still over a 20 Mbps cap.
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: 1, disableSsdp: true, maxBitrateMbps: 20,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice() {} },
    resolveMediaDisplay: () => ({ title: "Dune", durationSec: null }),
  });
  proxy.conversionHardware = "nvidia";
  assert.ok(proxy.liveStreamFor("Dune.Part.One.7.1.UHD.mkv", 74_047_924_748));
});

test("DLNA waits for the encoder check, and converts after Processor only is switched off", async (t) => {
  const live = require(path.join(dist, "main/live-transcode.js"));
  const performance = require(path.join(dist, "main/performance-settings.js"));
  const original = { detect: live.detectHardwareEncoder, get: performance.getPerformanceSettings };
  t.after(() => { live.detectHardwareEncoder = original.detect; performance.getPerformanceSettings = original.get; });
  let conversionMode = "cpu";
  performance.getPerformanceSettings = () => ({ ...original.get(), conversionMode });
  live.detectHardwareEncoder = () => new Promise((resolve) => setTimeout(resolve, 100, "hevc_nvenc"));
  const upstream = await createMockUpstream({ "r/Movies/Heat.mkv": Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]) });
  t.after(() => upstream.server.close());
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.port, disableSsdp: true, maxBitrateMbps: 20,
    policy: { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice() {} },
    ffmpegBin: "/stub/ffmpeg", ffprobeBin: "/stub/ffprobe",
  });
  const served = [];
  proxy.verifyMediaHeaderPreflight = async () => true;
  proxy.getOrProbeMedia = async () => ({ durationSec: 60, bitrateMbps: 60, width: 3840, height: 2160, videoCodec: "hevc", audioCodec: "ac3" });
  proxy.serveFfmpegMedia = async (_req, res, _raw, _path, mode) => { served.push(mode.kind); res.end("x"); };
  const port = await proxy.start();
  t.after(() => proxy.stop());
  conversionMode = "auto";
  await sendHttp({ port, reqPath: "/r/Movies/Heat.mkv" });
  assert.deepEqual(served, ["transcode"]);
});

test("DLNA converts DTS audio to 5.1 AC3 for MPEG-TS TV compatibility", () => {
  const { buildLiveTranscodeArgs, buildLiveRemuxSeekArgs } = require(path.join(dist, "main/live-transcode.js"));
  const dtsProbe = {
    durationSec: 60, bitrateMbps: 60, videoCodec: "hevc", pixelFormat: "yuv420p10le",
    is10Bit: true, isHdr: true, hasDynamicHdr: false, width: 3840, height: 2160,
    audioCodec: "dts", audioChannels: 6,
  };
  for (const args of [
    buildLiveTranscodeArgs({ maxBitrateMbps: 20, encoder: "hevc_videotoolbox", probe: dtsProbe }),
    buildLiveRemuxSeekArgs({ startSec: 0, probe: dtsProbe }),
  ]) {
    assert.equal(args[args.indexOf("-c:a") + 1], "ac3");
    assert.equal(args[args.indexOf("-ac") + 1], "6");
    assert.equal(args[args.indexOf("-f") + 1], "mpegts");
  }
});

test("DLNA converts only the audio when DTS or TrueHD would play silently on a TV", async (t) => {
  const { liveAudioNeedsConversion } = require(path.join(dist, "main/live-transcode.js"));
  for (const codec of ["dts", "truehd", "flac", "opus", "pcm_s24le", " DTS "]) assert.equal(liveAudioNeedsConversion(codec), true, codec);
  for (const codec of ["ac3", "eac3", "aac", "mp3", "", null, undefined]) assert.equal(liveAudioNeedsConversion(codec), false, String(codec));

  const policy = { isRequireApproval: () => false, isAllowedIp: () => true, isBlockedIp: () => false, onPendingDevice() {} };
  // Browse: library metadata predicts the conversion with no caps set, so the TV is told it gets MPEG-TS.
  const make = (audioCodec) => new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: 1, disableSsdp: true, policy,
    resolveMediaDisplay: () => ({ title: "Heat", durationSec: 10_200, audioCodec }),
  });
  assert.deepEqual(make("truehd").liveStreamFor("heat.mkv", 30_000_000_000), { durationSec: 10_200 });
  assert.equal(make("eac3").liveStreamFor("heat.mkv", 30_000_000_000), false);
  assert.equal(make(null).liveStreamFor("heat.mkv", 30_000_000_000), false);
  const probed = make("aac");
  probed.probeCache.set("heat.mkv", { durationSec: 10_200, bitrateMbps: 20, audioCodec: "dts", audioChannels: 6, width: 1920, height: 1080 });
  assert.ok(probed.liveStreamFor("heat.mkv", 30_000_000_000), "a probe outranks library metadata");

  // GET: every video is probed (no caps), and DTS goes through the remux path with its probe.
  const upstream = await createMockUpstream({ "r/Movies/Heat.mkv": Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]) });
  t.after(() => upstream.server.close());
  const proxy = new DlnaProxy({
    bindHost: "127.0.0.1", preferredPort: 0, upstreamPort: upstream.port, disableSsdp: true, policy,
    ffmpegBin: "/stub/ffmpeg", ffprobeBin: "/stub/ffprobe",
  });
  let audioCodec = "dts";
  const served = [];
  proxy.verifyMediaHeaderPreflight = async () => true;
  proxy.getOrProbeMedia = async () => ({ durationSec: 60, bitrateMbps: 8, width: 1920, height: 1080, audioCodec, audioChannels: 6 });
  proxy.serveFfmpegMedia = async (_req, res, _raw, relPath, mode) => {
    served.push({ relPath, kind: mode.kind, audioCodec: mode.probe?.audioCodec });
    res.writeHead(200, { "Content-Type": "video/mpeg" });
    res.end();
  };
  const port = await proxy.start();
  t.after(() => proxy.stop());
  assert.equal((await sendHttp({ port, reqPath: "/r/Movies/Heat.mkv" })).headers["content-type"], "video/mpeg");
  assert.deepEqual(served, [{ relPath: "Movies/Heat.mkv", kind: "remux", audioCodec: "dts" }]);
  // A mid-file byte seek on a file Browse described as the original cannot become a live stream.
  await sendHttp({ port, reqPath: "/r/Movies/Heat.mkv", headers: { Range: "bytes=4-" } });
  assert.equal(served.length, 1);
  audioCodec = "eac3";
  await sendHttp({ port, reqPath: "/r/Movies/Heat.mkv" });
  assert.equal(served.length, 1, "TV-compatible audio goes out as the original file");
});

test("DLNA VideoToolbox hardware decode eligibility matches macOS sandbox rules", () => {
  const { canDecodeLiveWithVideoToolbox } = require(path.join(dist, "main/live-transcode.js"));
  const base = {
    durationSec: 60, bitrateMbps: 60, videoCodec: "hevc", pixelFormat: "yuv420p10le",
    is10Bit: true, isHdr: true, hasDynamicHdr: false, width: 3840, height: 2160,
    colorRange: "tv", audioCodec: "eac3", audioChannels: 6,
  };
  assert.equal(canDecodeLiveWithVideoToolbox(base), true);
  assert.equal(canDecodeLiveWithVideoToolbox({ ...base, videoCodec: "h264", pixelFormat: "yuv420p", is10Bit: false, isHdr: false }), true);
  assert.equal(canDecodeLiveWithVideoToolbox({ ...base, videoCodec: "h264", pixelFormat: "yuv420p10le" }), false);
  assert.equal(canDecodeLiveWithVideoToolbox({ ...base, colorRange: "pc" }), false);
  assert.equal(canDecodeLiveWithVideoToolbox({ ...base, width: 0 }), false);
});

test("DLNA cue seek separates delta -ss from absolute -output_ts_offset", () => {
  const { buildLiveTranscodeArgs, buildLiveRemuxSeekArgs } = require(path.join(dist, "main/live-transcode.js"));
  const probe = {
    durationSec: 7200, bitrateMbps: 60, videoCodec: "hevc", pixelFormat: "yuv420p10le",
    is10Bit: true, isHdr: true, hasDynamicHdr: false, width: 3840, height: 2160,
    audioCodec: "eac3", audioChannels: 6,
  };
  const tc = buildLiveTranscodeArgs({ maxBitrateMbps: 20, encoder: "hevc_videotoolbox", probe, startSec: 2.126, outputTsOffsetSec: 198.126 });
  assert.equal(tc[tc.indexOf("-ss") + 1], "2.126");
  assert.equal(tc[tc.indexOf("-output_ts_offset") + 1], "198.126");
  const exactCue = buildLiveRemuxSeekArgs({ startSec: 0, outputTsOffsetSec: 198.126, probe });
  assert.ok(!exactCue.includes("-ss"), "exact cue match skips -ss");
  assert.equal(exactCue[exactCue.indexOf("-output_ts_offset") + 1], "198.126");
});
