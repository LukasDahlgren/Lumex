const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");

function runAsync(bin, args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGTERM");
      resolve({ status: null, stdout: Buffer.concat(out).toString("utf8"), stderr: "timed out" });
    }, timeoutMs);
    timer.unref();
    proc.stdout.on("data", (c) => out.push(c));
    proc.stderr.on("data", (c) => err.push(c));
    proc.once("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    proc.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");

test("a provider media denial aborts an in-progress 206 and pauses playback across titles", { timeout: 15_000 }, async (t) => {
  const config = require(path.join(dist, "main/config.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-media-denial-"));
  t.mock.method(config, "getDataDir", () => tmp);
  t.mock.method(config, "getResolvedBins", () => ({ rclone: "rclone-fixture" }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let child;
  const spawnMock = t.mock.method(require("node:child_process"), "spawn", (_bin, args) => {
    const port = args[args.indexOf("--addr") + 1].split(":").at(-1);
    child = spawn(process.execPath, ["-e", `
      const { createServer } = require("node:http");
      const log = (object, msg) => process.stderr.write(JSON.stringify({ level: "error", object, msg }) + "\\n");
      process.on("message", () => {
        log("Movie.mkv", "vfs cache: failed to download: open file failed: googleapi: Error 403: Download quota exceeded, downloadQuotaExceeded");
      });
      createServer((req, res) => {
        if (req.url.endsWith("/Local.mkv")) {
          log("Local.mkv", "Get request open error: HTTP Error: 403 Forbidden");
          res.writeHead(403);
          res.end();
        } else if (req.url.endsWith("/Metadata.mkv")) {
          log("Metadata.mkv", "Failed to find file: googleapi: Error 403: userRateLimitExceeded");
          res.writeHead(403);
          res.end();
        } else {
          res.writeHead(206, { "Content-Length": "256", "Content-Range": "bytes 0-255/256" });
          res.write("a");
        }
      }).listen(${port}, "127.0.0.1");
    `], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    return child;
  });
  const modulePath = path.join(dist, "main/rclone.js");
  delete require.cache[require.resolve(modulePath)];
  const rclone = require(modulePath);
  t.after(() => {
    rclone.stopStreamServer();
    delete require.cache[require.resolve(modulePath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const start = async path => {
    const stream = await rclone.ensureStreamServer(path);
    assert.equal(stream.ok, true, stream.error);
    return stream.url;
  };
  for (const path of ["Local.mkv", "Metadata.mkv"]) {
    const response = await fetch(await start(path), { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  // A confirmed play's ranged header check goes through the range cache and still reports the denial.
  const localUrl = await start("Local.mkv");
  rclone.allowPlaybackPrefetch("Local.mkv");
  const ranged = await fetch(localUrl, { headers: { Range: "bytes=0-4095" }, signal: AbortSignal.timeout(5000) });
  assert.equal(ranged.status, 403);
  await ranged.arrayBuffer();
  const responses = await Promise.all(["Movie.mkv", "Other.mkv"].map(async path => {
    const url = await start(path);
    rclone.allowPlaybackPrefetch(path);
    return fetch(url, { headers: { Range: "bytes=0-255" }, signal: AbortSignal.timeout(5000) });
  }));
  for (const response of responses) assert.equal(response.status, 206);
  const exit = once(child, "exit");
  const interrupted = responses.map(response => assert.rejects(response.arrayBuffer(), TypeError));
  child.send("quota");
  await Promise.all([exit, ...interrupted]);
  assert.equal(rclone.isStreamServerRunning(), false);
  rclone.stopStreamServer();
  const blocked = await rclone.ensureStreamServer("Yet Another.mkv");
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /quota was exceeded.*5 minutes/);
  assert.equal(spawnMock.mock.callCount(), 1);
  now += 5 * 60 * 1000;
  await start("Yet Another.mkv");
  assert.equal(spawnMock.mock.callCount(), 2);
});

function findRclone() {
  const probe = spawnSync("rclone", ["version"], { encoding: "utf8", windowsHide: true });
  return probe.status === 0 ? "rclone" : null;
}

function startAuditHttpServer(rootDir) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || "/").split("?", 1)[0];
    requests.push({ method: req.method, path: rawPath, range: req.headers.range || null });

    let decoded;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }

    const rel = decoded.replace(/^\/+/, "");
    const fullPath = path.resolve(rootDir, rel);
    if (!fullPath.startsWith(path.resolve(rootDir))) {
      res.writeHead(403);
      res.end();
      return;
    }

    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      res.writeHead(404);
      res.end();
      return;
    }

    if (st.isDirectory()) {
      const entries = fs.readdirSync(fullPath, { withFileTypes: true });
      const links = entries
        .map((e) => {
          const slash = e.isDirectory() ? "/" : "";
          return `<a href="${encodeURIComponent(e.name)}${slash}">${e.name}${slash}</a>`;
        })
        .join("\n");
      const html = `<html><body>${links}</body></html>`;
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": Buffer.byteLength(html) });
      if (req.method === "HEAD") res.end();
      else res.end(html);
      return;
    }

    const size = st.size;
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (m) {
        const start = Number.parseInt(m[1], 10);
        const end = m[2] ? Math.min(size - 1, Number.parseInt(m[2], 10)) : size - 1;
        if (start >= size || start > end) {
          res.writeHead(416, { "Content-Range": `bytes */${size}` });
          res.end();
          return;
        }
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          "Content-Type": "application/octet-stream",
          "Content-Length": chunkLen,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Accept-Ranges": "bytes",
          "Last-Modified": st.mtime.toUTCString(),
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        fs.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
    }

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": size,
      "Accept-Ranges": "bytes",
      "Last-Modified": st.mtime.toUTCString(),
      "Last-Modified": st.mtime.toUTCString(),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, requests });
    });
  });
}

test("rclone serve http streams encrypted ranges through the scoped playback proxy", async (t) => {
  const rcloneBin = findRclone();
  if (!rcloneBin) return t.skip("rclone is not available");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-direct-stream-"));
  const storeDir = path.join(tmp, "store");
  const srcDir = path.join(tmp, "src");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.join(srcDir, "Sub Folder"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "Other Folder"), { recursive: true });

  const targetRel = "Sub Folder/Target Movie [4K] (2024).mkv";
  const unrelatedRel = "Other Folder/Unrelated Movie.mkv";
  const payload = Buffer.alloc(200_000, 0);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 7 + 13) % 251;
  }
  fs.writeFileSync(path.join(srcDir, "Sub Folder", "Target Movie [4K] (2024).mkv"), payload);
  fs.writeFileSync(path.join(srcDir, "Other Folder", "Unrelated Movie.mkv"), Buffer.from("unrelated-movie-bytes"));
  fs.writeFileSync(path.join(srcDir, "Root Movie.mkv"), Buffer.from("root-movie-bytes"));

  const obscuredPass = spawnSync(rcloneBin, ["obscure", "fixture-pass-123"], {
    encoding: "utf8",
    windowsHide: true,
  }).stdout.trim();
  assert.ok(obscuredPass, "rclone obscure should return an obscured password");

  // Encrypt fixture into storeDir using a temporary local crypt config
  const seedConf = path.join(tmp, "seed.conf");
  fs.writeFileSync(
    seedConf,
    [
      "[localbase]",
      "type = local",
      "",
      "[movies-crypt]",
      "type = crypt",
      `remote = localbase:${storeDir.replace(/\\/g, "/")}`,
      `password = ${obscuredPass}`,
      "",
    ].join("\n")
  );
  const cp = spawnSync(rcloneBin, ["--config", seedConf, "copy", srcDir, "movies-crypt:"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(cp.status, 0, cp.stderr || cp.stdout);

  // Start auditing HTTP server over the encrypted storeDir
  const audit = await startAuditHttpServer(storeDir);

  const testConf = path.join(tmp, "rclone.conf");
  fs.writeFileSync(
    testConf,
    [
      "[httpbase]",
      "type = http",
      `url = http://127.0.0.1:${audit.port}/`,
      "",
      "[movies-crypt]",
      "type = crypt",
      "remote = httpbase:",
      `password = ${obscuredPass}`,
      "",
    ].join("\n")
  );

  const prevRcloneConfig = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = testConf;

  // Freshly load rclone module so it uses our environment
  delete require.cache[require.resolve(path.join(dist, "main/rclone.js"))];
  const rcloneMod = require(path.join(dist, "main/rclone.js"));
  const activityPath = path.join(dist, "main/drive-activity.js");
  const activity = require(activityPath);
  const config = require(path.join(dist, "main/config.js"));
  const originalGetDataDir = config.getDataDir;
  config.getDataDir = () => tmp;

  t.after(() => {
    activity.flushDriveActivity();
    config.getDataDir = originalGetDataDir;
    rcloneMod.stopStreamServer();
    audit.server.close();
    if (prevRcloneConfig === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prevRcloneConfig;
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    assert.ok(path.basename(tmp).startsWith("lumex-direct-stream-"));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Start playback server on empty cache for a single movie
  const ensured = await rcloneMod.ensureStreamServer(targetRel, 60);
  assert.equal(ensured.ok, true, ensured.error);
  assert.ok(ensured.url && ensured.url.startsWith(`${ensured.streamBase}/stream/`), `Expected scoped stream URL, got: ${ensured.url}`);
  assert.equal(rcloneMod.isStreamServerRunning(), true);

  // 2. HEAD and full/partial range requests work and decrypt accurately
  const headRes = await fetch(ensured.url, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), String(payload.length));
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");

  // Seek to middle of encrypted file
  const midRes = await fetch(ensured.url, { headers: { Range: "bytes=120000-124095" } });
  assert.equal(midRes.status, 206);
  assert.equal(midRes.headers.get("content-range"), `bytes 120000-124095/${payload.length}`);
  const midBuf = Buffer.from(await midRes.arrayBuffer());
  assert.equal(midBuf.equals(payload.subarray(120000, 124096)), true);

  // Seek near end of encrypted file
  const tailRes = await fetch(ensured.url, { headers: { Range: "bytes=199000-199999" } });
  assert.equal(tailRes.status, 206);
  const tailBuf = Buffer.from(await tailRes.arrayBuffer());
  assert.equal(tailBuf.equals(payload.subarray(199000, 200000)), true);
  await rcloneMod.sampleStreamDriveReads();
  assert.equal(activity.getDriveActivity().read24h, midBuf.length + tailBuf.length);
  await rcloneMod.sampleStreamDriveReads();
  assert.equal(activity.getDriveActivity().read24h, midBuf.length + tailBuf.length, "polling must not recount bytes");

  // VFS can list directories and stat files, but should only read the selected movie.
  const mediaGets = audit.requests.filter(r => r.method === "GET" && !r.path.endsWith("/"));
  assert.equal(new Set(mediaGets.map(r => r.path)).size, 1);

  // 4. Verify access scoping: no folder browsing, no RC commands, no arbitrary paths, no unrelated movies
  assert.equal((await fetch(`${ensured.streamBase}/`)).status, 404);
  assert.equal((await fetch(`${ensured.streamBase}/[movies-crypt:]/${encodeURIComponent(unrelatedRel)}`)).status, 404);
  assert.equal((await fetch(`${ensured.streamBase}/stream/invalid-token/Movie.mkv`)).status, 404);
  assert.equal((await fetch(`${ensured.streamBase}/core/version`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${ensured.streamBase}/vfs/forget`, { method: "POST" })).status, 405);
  // DNS-rebinding protection: non-loopback Host headers must be rejected with 403
  const parsedUrl = new URL(ensured.url);
  for (const badHost of ["evil.example.com", `evil.example.com:${parsedUrl.port}`, "127.0.0.1:1", "127.0.0.1"]) {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: Number(parsedUrl.port),
        path: parsedUrl.pathname,
        method: "HEAD",
        headers: { Host: badHost },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403, `Expected 403 for Host: ${badHost}, got ${status}`);
  }
  // Valid localhost:<port> Host header must be accepted
  const localhostStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: Number(parsedUrl.port),
      path: parsedUrl.pathname,
      method: "HEAD",
      headers: { Host: `localhost:${parsedUrl.port}` },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(localhostStatus, 200);
  // Mismatched filename on valid token must be rejected
  const tokenPrefix = ensured.url.slice(0, ensured.url.lastIndexOf("/"));
  assert.equal((await fetch(`${tokenPrefix}/WrongName.mkv`)).status, 404);

  // 5. Missing file returns 404 cleanly without enumerating directories
  const missingEnsured = await rcloneMod.ensureStreamServer("Sub Folder/Missing.mkv", 60);
  assert.equal(missingEnsured.ok, true);
  assert.ok(missingEnsured.url);
  const beforeMissingCount = audit.requests.length;
  const missingRes = await fetch(missingEnsured.url);
  assert.equal(missingRes.status, 404);
  const missingDirListings = audit.requests.slice(beforeMissingCount).filter((r) => r.path === "/" || r.path.endsWith("/"));
  assert.deepEqual(missingDirListings, [], "Missing file lookup must not enumerate directories");

  // 6. Real ffprobe HDR metadata probe through the scoped playback URL (if ffmpeg/ffprobe installed)
  const { findFfmpeg, findFfprobe } = require(path.join(dist, "main/config.js"));
  const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");
  const ffmpegCmd = findFfmpeg() || "ffmpeg";
  const ffprobeCmd = findFfprobe() || "ffprobe";
  const hasFfmpeg = spawnSync(ffmpegCmd, ["-version"], { encoding: "utf8", windowsHide: true }).status === 0;
  const hasFfprobe = spawnSync(ffprobeCmd, ["-version"], { encoding: "utf8", windowsHide: true }).status === 0;
  if (hasFfmpeg && hasFfprobe) {
    const hdrRel = "Sub Folder/HDR Sample.mkv";
    const hdrLocal = path.join(srcDir, "Sub Folder", "HDR Sample.mkv");
    const gen = spawnSync(
      ffmpegCmd,
      [
        "-y", "-v", "error",
        "-i", DEV_VIDEO_FIXTURE,
        "-t", "1", "-vf", "scale=320:180", "-an",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-x264-params", "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
        "-color_primaries", "bt2020",
        "-color_trc", "smpte2084",
        "-colorspace", "bt2020nc",
        hdrLocal,
      ],
      { encoding: "utf8", windowsHide: true }
    );
    if (gen.status === 0) {
      const cpHdr = spawnSync(rcloneBin, ["--config", seedConf, "copyto", hdrLocal, `movies-crypt:${hdrRel}`], {
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(cpHdr.status, 0, cpHdr.stderr || cpHdr.stdout);
      rcloneMod.markStreamDirty(hdrRel);
      const hdrEnsured = await rcloneMod.ensureStreamServer(hdrRel, 60);
      assert.equal(hdrEnsured.ok, true);
      assert.ok(hdrEnsured.url);

      const probeRes = await runAsync(
        "ffprobe",
        [
          "-v", "quiet",
          "-analyzeduration", "500000",
          "-probesize", "1000000",
          "-print_format", "json",
          "-show_streams",
          "-show_format",
          hdrEnsured.url,
        ],
        20_000
      );
      assert.equal(probeRes.status, 0, probeRes.stderr);
      const mediaMod = require(path.join(dist, "main/media.js"));
      const parsedMeta = mediaMod.parseFfprobeData(JSON.parse(probeRes.stdout));
      assert.equal(parsedMeta.hdr, "HDR10");
    }
  }

  // 7. markStreamDirty revokes the old playback URL immediately
  rcloneMod.markStreamDirty(targetRel);
  assert.equal((await fetch(ensured.url)).status, 404);

  await t.test("VFS playback reopens the origin after restart without a disk cache", async () => {
    async function restartBackend() {
      const pid = rcloneMod.getStreamPid();
      assert.ok(pid);
      rcloneMod.stopStreamServer();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code === "ESRCH") return;
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail("rclone was still running after stopStreamServer");
    }

    if (rcloneMod.getStreamPid()) await restartBackend();
    const previousRcloneCacheMode = process.env.RCLONE_VFS_CACHE_MODE;
    const previousRcloneCacheDir = process.env.RCLONE_CACHE_DIR;
    const cacheDir = path.join(tmp, "vfs-cache");
    process.env.RCLONE_VFS_CACHE_MODE = "full";
    process.env.RCLONE_CACHE_DIR = cacheDir;
    try {
      const readRange = async () => {
        const stream = await rcloneMod.ensureStreamServer(targetRel);
        assert.equal(stream.ok, true, stream.error);
        const response = await fetch(stream.url, { headers: { Range: "bytes=120000-124095" } });
        assert.equal(response.status, 206);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload.subarray(120000, 124096));
      };
      const isMediaGet = (request) => request.method === "GET" && !request.path.endsWith("/");
      audit.requests.length = 0;
      const beforeColdRead = activity.getDriveActivity().read24h;
      await readRange();
      await rcloneMod.sampleStreamDriveReads();
      const afterColdRead = activity.getDriveActivity().read24h;
      assert.ok(audit.requests.some(isMediaGet), "cold read should reach the media origin");
      assert.ok(afterColdRead > beforeColdRead, "cold VFS reads should count toward Drive activity");
      assert.equal(fs.existsSync(cacheDir), false, "desktop playback should not create a VFS disk cache");
      await restartBackend();
      audit.requests.length = 0;
      await readRange();
      assert.ok(audit.requests.some(isMediaGet), "playback should reopen the origin after restart");
      assert.equal(fs.existsSync(cacheDir), false);
    } finally {
      if (rcloneMod.getStreamPid()) await restartBackend();
      if (previousRcloneCacheMode === undefined) delete process.env.RCLONE_VFS_CACHE_MODE;
      else process.env.RCLONE_VFS_CACHE_MODE = previousRcloneCacheMode;
      if (previousRcloneCacheDir === undefined) delete process.env.RCLONE_CACHE_DIR;
      else process.env.RCLONE_CACHE_DIR = previousRcloneCacheDir;
    }
  });
});

function matroskaWithCuesAt(size, cuesOffset) {
  const payload = Buffer.alloc(size);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 7 + 13) % 251;
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x82, 0x81, 0x6d]); // DocType "m"
  const segmentHeader = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const segmentData = ebml.length + segmentHeader.length;
  const position = Buffer.alloc(8);
  position.writeBigUInt64BE(BigInt(cuesOffset - segmentData));
  const seek = Buffer.concat([Buffer.from([0x53, 0xab, 0x84, 0x1c, 0x53, 0xbb, 0x6b, 0x53, 0xac, 0x88]), position]);
  const seekHead = Buffer.concat([Buffer.from([0x11, 0x4d, 0x9b, 0x74, 0x80 | (seek.length + 3), 0x4d, 0xbb, 0x80 | seek.length]), seek]);
  Buffer.concat([ebml, segmentHeader, seekHead]).copy(payload, 0);
  return payload;
}

test("the playback proxy serves the file start from memory and prefetches the Matroska Cues", { timeout: 30_000 }, async (t) => {
  const config = require(path.join(dist, "main/config.js"));
  const { HEAD_CACHE_BYTES } = require(path.join(dist, "main/playback-range-cache.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-range-cache-"));
  const size = 12 * 1024 * 1024;
  const cues = 10 * 1024 * 1024 + 12345;
  const payload = matroskaWithCuesAt(size, cues);
  const fixture = path.join(tmp, "movie.bin");
  fs.writeFileSync(fixture, payload);
  t.mock.method(config, "getDataDir", () => tmp);
  t.mock.method(config, "getResolvedBins", () => ({ rclone: "rclone-fixture" }));
  const opens = [];
  let child;
  t.mock.method(require("node:child_process"), "spawn", (_bin, args) => {
    const port = args[args.indexOf("--addr") + 1].split(":").at(-1);
    child = spawn(process.execPath, ["-e", `
      const { createServer } = require("node:http");
      const data = require("node:fs").readFileSync(${JSON.stringify(fixture)});
      createServer((req, res) => {
        process.send(req.headers.range || "");
        const m = /^bytes=(\\d+)-(\\d*)$/.exec(req.headers.range || "");
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : data.length - 1;
        res.writeHead(206, { "Content-Type": "video/x-matroska", "Content-Length": end - start + 1,
          "Content-Range": "bytes " + start + "-" + end + "/" + data.length, "Accept-Ranges": "bytes" });
        res.end(data.subarray(start, end + 1));
      }).listen(${port}, "127.0.0.1");
    `], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    child.on("message", range => opens.push(range));
    return child;
  });
  const modulePath = path.join(dist, "main/rclone.js");
  delete require.cache[require.resolve(modulePath)];
  const rclone = require(modulePath);
  t.after(() => {
    rclone.stopStreamServer();
    rclone.closePlaybackProxy();
    delete require.cache[require.resolve(modulePath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const settle = () => new Promise(resolve => setTimeout(resolve, 100));
  const get = async (url, range) => {
    const response = await fetch(url, { headers: { Range: range }, signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 206, range);
    const body = Buffer.from(await response.arrayBuffer());
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : size - 1;
    assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
    assert.ok(body.equals(payload.subarray(start, end + 1)), `bytes for ${range}`);
  };
  // mpv reads the start of the file, then jumps to the Cues and drops the first connection.
  const readThenClose = (url, range, bytes) => new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Range: range } }, (res) => {
      const chunks = [];
      let received = 0;
      res.on("data", (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
        if (received >= bytes) {
          req.destroy();
          assert.ok(Buffer.concat(chunks).subarray(0, bytes).equals(payload.subarray(0, bytes)));
          resolve();
        }
      });
      res.on("error", () => {});
    });
    req.on("error", (error) => { if (!req.destroyed) reject(error); });
  });
  const play = async (url) => {
    await get(url, "bytes=0-4095"); // Lumex's header check
    await readThenClose(url, "bytes=0-", 300_000);
    await get(url, `bytes=${cues}-`);
    await get(url, "bytes=335622-");
  };

  const stream = await rclone.ensureStreamServer("Movie.mkv");
  assert.equal(stream.ok, true, stream.error);
  // Without a confirmed play (a metadata probe or a copied URL), ranges go straight to the backend.
  await get(stream.url, "bytes=0-4095");
  await settle();
  assert.deepEqual(opens, ["bytes=0-4095"]);
  opens.length = 0;
  rclone.allowPlaybackPrefetch("Movie.mkv");
  await play(stream.url);
  await settle();
  assert.deepEqual(opens, ["bytes=0-", `bytes=${cues}-`], "first play: one range for the start and one for the Cues");

  opens.length = 0;
  await play(stream.url);
  await settle();
  assert.deepEqual(opens, [], "second play reuses the start, Cues and the entire small fixture tail");

  opens.length = 0;
  await get(stream.url, `bytes=${HEAD_CACHE_BYTES - 100}-${HEAD_CACHE_BYTES + 100}`);
  await get(stream.url, "bytes=6000000-6000999");
  await settle();
  assert.deepEqual(opens, [], "the head boundary and a later range both hit RAM");

  opens.length = 0;
  rclone.markStreamDirty("Movie.mkv");
  const fresh = await rclone.ensureStreamServer("Movie.mkv");
  rclone.allowPlaybackPrefetch("Movie.mkv");
  await get(fresh.url, "bytes=0-4095");
  await settle();
  assert.equal(opens[0], "bytes=0-", "a changed file refills the start");

  // The proxy keeps its port while rclone is stopped, so the macOS helper can start before rclone.
  rclone.stopStreamServer();
  // Stopping ends every proxied connection, including fetch's pooled keep-alive socket, which Windows
  // can hand back before reporting it closed (ECONNRESET). Ask on a new connection instead.
  const idle = await new Promise((resolve, reject) => {
    http.get(fresh.url, { agent: false, timeout: 5_000 }, (res) => { res.resume(); resolve(res); })
      .on("timeout", function () { this.destroy(new Error("idle proxy request timed out")); })
      .on("error", reject);
  });
  assert.equal(idle.statusCode, 404, "the proxy still listens but serves no movie without rclone");
  const restarted = await rclone.ensureStreamServer("Movie.mkv");
  assert.equal(restarted.ok, true, restarted.error);
  assert.equal(restarted.port, fresh.port);
  await get(restarted.url, "bytes=0-4095");
});

// A fake `rclone serve http` that serves `fixture` with ranges. "crash" exits once a body has been
// sent up to byte `crashAt`; "drop" cuts that first connection but keeps running; "dead" exits before it listens.
function fakeRcloneChild(args, fixture, mode, crashAt = 0) {
  const port = args[args.indexOf("--addr") + 1].split(":").at(-1);
  return spawn(process.execPath, ["-e", `
    const mode = ${JSON.stringify(mode)};
    if (mode === "dead") process.exit(1);
    const { createServer } = require("node:http");
    const data = require("node:fs").readFileSync(${JSON.stringify(fixture)});
    let dropped = false;
    createServer((req, res) => {
      const m = /^bytes=(\\d+)-(\\d*)$/.exec(req.headers.range || "");
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : data.length - 1;
      res.writeHead(m ? 206 : 200, { "Content-Type": "video/mp4", "Content-Length": end - start + 1,
        "Last-Modified": "Mon, 07 Dec 2026 00:00:00 GMT", "Accept-Ranges": "bytes",
        ...(m ? { "Content-Range": "bytes " + start + "-" + end + "/" + data.length } : {}) });
      if (mode === "stall") { res.write(data.subarray(start, start + 1)); return; }
      if (mode === "ok" || (mode === "drop" && dropped)) { res.end(data.subarray(start, end + 1)); return; }
      let pos = start;
      const pump = () => {
        if (pos > end) { res.end(); return; }
        const next = Math.min(pos + 65536, end + 1);
        const chunk = data.subarray(pos, next);
        pos = next;
        res.write(chunk, () => {
          if (pos < ${crashAt}) pump();
          else if (mode === "crash") process.exit(1);
          else { dropped = true; res.socket.destroy(); }
        });
      };
      pump();
    }).listen(${port}, "127.0.0.1");
  `], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
}

function loadRcloneWithFakeBackend(t, prefix, size, modeFor) {
  const config = require(path.join(dist, "main/config.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const payload = require("node:crypto").randomBytes(size);
  const fixture = path.join(tmp, "movie.bin");
  fs.writeFileSync(fixture, payload);
  t.mock.method(config, "getDataDir", () => tmp);
  t.mock.method(config, "getResolvedBins", () => ({ rclone: "rclone-fixture" }));
  const children = [];
  const spawnMock = t.mock.method(require("node:child_process"), "spawn", (_bin, args) => {
    const [mode, crashAt] = modeFor(children.length);
    const child = fakeRcloneChild(args, fixture, mode, crashAt);
    children.push(child);
    return child;
  });
  const modulePath = path.join(dist, "main/rclone.js");
  delete require.cache[require.resolve(modulePath)];
  const rclone = require(modulePath);
  t.after(() => {
    rclone.stopStreamServer();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    delete require.cache[require.resolve(modulePath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { rclone, payload, spawnMock };
}

test("releasing one play revokes its movie and subtitles without affecting replay or other clients", async (t) => {
  const { rclone } = loadRcloneWithFakeBackend(t, "lumex-play-tokens-", 1024, () => ["ok"]);
  t.after(() => rclone.closePlaybackProxy());
  const link = await rclone.ensureStreamServer("Movie.mp4");
  assert.ok(link.ok, link.error);
  const first = rclone.createPlayerStreams();
  const movie = first.register("Movie.mp4", "movie");
  const subtitle = first.register("Movie.en.srt", "subtitle");
  const next = rclone.createPlayerStreams();
  const replay = next.register("Movie.mp4", "movie");
  const nextSub = next.register("Movie.en.srt", "subtitle");
  const status = async url => (await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(3000) })).status;
  assert.equal(await status(movie), 200);
  assert.equal(await status(subtitle), 200);
  first.release();
  first.release();
  assert.equal(first.register("Late.srt", "subtitle"), null);
  assert.equal(await status(movie), 404);
  assert.equal(await status(subtitle), 404);
  assert.equal(await status(replay), 200);
  assert.equal(await status(nextSub), 200);
  assert.equal(await status(link.url), 200);
  next.release();
  assert.equal(await status(replay), 404);
  assert.equal(await status(nextSub), 404);
  assert.equal(await status(link.url), 200);
});

test("releasing a movie closes a response that has already started", async t => {
  const { rclone } = loadRcloneWithFakeBackend(t, "lumex-play-release-", 1024, () => ["stall"]);
  t.after(() => rclone.closePlaybackProxy());
  assert.ok((await rclone.ensureStreamServer()).ok);
  const streams = rclone.createPlayerStreams();
  const signal = AbortSignal.timeout(3000);
  const response = await fetch(streams.register("Movie.mp4", "movie"), { signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).value.length, 1);
  streams.release();
  await assert.rejects(reader.read());
  assert.equal(signal.aborted, false, "revocation must close open reads before the deadline");
});

test("Favorite headers outlive browsing and another play, but not a changed library file", { timeout: 15_000 }, async (t) => {
  const size = 4 * 1024 ** 2;
  const { rclone, payload } = loadRcloneWithFakeBackend(t, "lumex-favorite-", size, () => ["ok"]);
  const memory = require(path.join(dist, "main/playback-memory.js"));
  t.mock.method(memory, "prefetchMemoryPlan", () => ({ budgetMiB: 8, windowMiB: 4 }));
  const files = ["A.mp4", "B.mp4", "C.mp4"].map(Path => ({ Path, Size: size, ModTime: "v1" }));
  const refresh = (items) => rclone.updatePrefetchPriorities(new Set(), new Set(["A.mp4"]), items);
  refresh(files);
  for (const movie of ["A.mp4", "B.mp4"]) {
    assert.equal(await rclone.prefetchPlaybackTarget(movie, { windowBytes: 0 }), true);
  }
  assert.ok((await rclone.ensureStreamServer()).ok);
  const streams = rclone.createPlayerStreams();
  const url = streams.register("C.mp4", "movie");
  rclone.allowPlaybackPrefetch("C.mp4");
  const response = await fetch(url, { headers: { Range: "bytes=0-" }, signal: AbortSignal.timeout(5000) });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
  streams.release();
  assert.equal(rclone.isPermittedPlaybackStreamUrl(url, "movie"), false);
  refresh(files);
  assert.equal(rclone.getPrefetchCacheMemoryBytes(), 2 * size);
  assert.equal(rclone.hasCachedPrefetchTarget("A.mp4", 0, 0), true);
  assert.equal(rclone.hasCachedPrefetchTarget("B.mp4", 0, 0), false);
  assert.equal(rclone.hasCachedPrefetchTarget("C.mp4", 0, 0), true);
  refresh([{ ...files[0], ModTime: "v2" }, ...files.slice(1)]);
  assert.equal(rclone.hasCachedPrefetchTarget("A.mp4", 0, 0), false);
  assert.equal(rclone.hasCachedPrefetchTarget("C.mp4", 0, 0), true);
});

test("confirming playback retains other warm movies until memory pressure", { timeout: 15_000 }, async (t) => {
  const { HEAD_CACHE_BYTES } = require(path.join(dist, "main/playback-range-cache.js"));
  const size = HEAD_CACHE_BYTES + 4 * 1024 ** 2;
  const { rclone } = loadRcloneWithFakeBackend(t, "lumex-evict-other-windows-", size, () => ["ok"]);
  const memory = require(path.join(dist, "main/playback-memory.js"));
  let budgetMiB = 64;
  t.mock.method(memory, "prefetchMemoryPlan", () => ({ budgetMiB, windowMiB: 8 }));
  const files = ["A.mp4", "B.mp4"].map((Path) => ({ Path, Size: size, ModTime: "v1" }));
  rclone.updatePrefetchPriorities(new Set(["A.mp4"]), new Set(), files);
  assert.equal(await rclone.prefetchPlaybackTarget("A.mp4", { windowBytes: size }), true);
  assert.equal(await rclone.prefetchPlaybackTarget("B.mp4", { windowBytes: size }), true);
  assert.equal(rclone.getPrefetchCacheMemoryBytes(), 2 * size);

  rclone.allowPlaybackPrefetch("B.mp4");
  assert.equal(rclone.hasCachedPrefetchTarget("A.mp4", 0, size), true);
  const player = rclone.createPlayerStreams();
  assert.ok(player.register("B.mp4", "movie"));
  budgetMiB = 12;
  assert.equal(await rclone.prefetchPlaybackTarget("Next.mp4", { nextEpisode: true, windowBytes: size }), false);
  assert.equal(rclone.hasCachedPrefetchTarget("B.mp4", 0, size), true);
  player.release();
  rclone.allowPlaybackPrefetch("B.mp4");
  assert.equal(rclone.hasCachedPrefetchTarget("A.mp4", 0, size), false, "pressure evicts the other movie's window");
  assert.equal(rclone.hasCachedPrefetchTarget("A.mp4", 0, 0), true, "other movie's compact header stays warm");
  assert.equal(rclone.hasCachedPrefetchTarget("B.mp4", 0, size), true, "playing movie's own media window stays warm");
  assert.equal(rclone.getPrefetchCacheMemoryBytes(), HEAD_CACHE_BYTES + size);
});

test("rclone exiting mid-range is restarted behind the same proxy and the response resumes", { timeout: 30_000 }, async (t) => {
  const size = 3 * 1024 * 1024;
  const { rclone, payload, spawnMock } = loadRcloneWithFakeBackend(t, "lumex-backend-crash-", size,
    (n) => (n === 0 ? ["crash", 1024 * 1024] : ["ok"]));
  const errors = [];
  rclone.setPlaybackStreamErrorListener((relPath, message) => errors.push({ relPath, message }));

  const stream = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(stream.ok, true, stream.error);
  const response = await fetch(stream.url, { headers: { Range: "bytes=0-" }, signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 206);
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(body.length, size);
  assert.ok(body.equals(payload), "the resumed body is byte-identical");
  assert.equal(spawnMock.mock.callCount(), 2, "rclone was restarted once");
  assert.deepEqual(errors, []);

  // The player's URL and port still work, and Lumex reuses the restarted server.
  const again = await fetch(stream.url, { headers: { Range: "bytes=100-199" }, signal: AbortSignal.timeout(5000) });
  assert.equal(again.status, 206);
  assert.ok(Buffer.from(await again.arrayBuffer()).equals(payload.subarray(100, 200)));
  const reused = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(reused.port, stream.port);
  assert.equal(reused.url, stream.url);
  assert.equal(spawnMock.mock.callCount(), 2);
});

test("a stream served from the in-memory start resumes after rclone exits", { timeout: 30_000 }, async (t) => {
  const { HEAD_CACHE_BYTES } = require(path.join(dist, "main/playback-range-cache.js"));
  const size = HEAD_CACHE_BYTES + 4 * 1024 * 1024;
  const { rclone, payload, spawnMock } = loadRcloneWithFakeBackend(t, "lumex-cache-crash-", size,
    (n) => (n === 0 ? ["crash", HEAD_CACHE_BYTES + 2 * 1024 * 1024] : ["ok"]));
  const stream = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(stream.ok, true, stream.error);
  rclone.allowPlaybackPrefetch("Movie.mp4");
  const response = await fetch(stream.url, { headers: { Range: "bytes=0-" }, signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 206);
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(body.length, size);
  assert.ok(body.equals(payload), "the head from memory and the resumed remainder are byte-identical");
  assert.equal(spawnMock.mock.callCount(), 2);
});

test("rclone that cannot be restarted ends playback with an error after the retry budget", { timeout: 30_000 }, async (t) => {
  const { rclone, spawnMock } = loadRcloneWithFakeBackend(t, "lumex-backend-dead-", 2 * 1024 * 1024,
    (n) => (n === 0 ? ["crash", 512 * 1024] : ["dead"]));
  const { BACKEND_LOST_MESSAGE } = require(path.join(dist, "main/stream-errors.js"));
  const errors = [];
  rclone.setPlaybackStreamErrorListener((relPath, message) => errors.push({ relPath, message }));
  const stream = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(stream.ok, true, stream.error);
  const response = await fetch(stream.url, { headers: { Range: "bytes=0-" }, signal: AbortSignal.timeout(25_000) });
  assert.equal(response.status, 206);
  await assert.rejects(response.arrayBuffer(), TypeError);
  assert.deepEqual(errors, [{ relPath: "Movie.mp4", message: BACKEND_LOST_MESSAGE }]);
  assert.equal(spawnMock.mock.callCount(), 5, "one start and four restart attempts");
  assert.equal(rclone.isStreamServerRunning(), false);
});

test("a dropped upstream connection is reopened at the next byte without restarting rclone", { timeout: 30_000 }, async (t) => {
  const size = 2 * 1024 * 1024;
  const { rclone, payload, spawnMock } = loadRcloneWithFakeBackend(t, "lumex-backend-drop-", size,
    () => ["drop", 700 * 1024]);
  const stream = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(stream.ok, true, stream.error);
  const response = await fetch(stream.url, { headers: { Range: "bytes=1000-" }, signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 206);
  const body = Buffer.from(await response.arrayBuffer());
  assert.ok(body.equals(payload.subarray(1000)), "the reopened range continues the body exactly");
  assert.equal(spawnMock.mock.callCount(), 1);
});

test("stopping the stream server during an rclone restart stops restarting without an error", { timeout: 30_000 }, async (t) => {
  const { rclone, spawnMock } = loadRcloneWithFakeBackend(t, "lumex-restart-stop-", 2 * 1024 * 1024,
    (n) => (n === 0 ? ["crash", 512 * 1024] : ["dead"]));
  const errors = [];
  rclone.setPlaybackStreamErrorListener((relPath, message) => errors.push({ relPath, message }));
  const stream = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(stream.ok, true, stream.error);
  const response = await fetch(stream.url, { headers: { Range: "bytes=0-" }, signal: AbortSignal.timeout(20_000) });
  const body = assert.rejects(response.arrayBuffer(), TypeError);
  while (spawnMock.mock.callCount() < 2) await new Promise(resolve => setTimeout(resolve, 20));
  rclone.stopStreamServer();
  const spawned = spawnMock.mock.callCount();
  await body;
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.equal(spawnMock.mock.callCount(), spawned, "no restart after a deliberate stop");
  assert.deepEqual(errors, []);
  assert.equal(rclone.isStreamServerRunning(), false);
});

test("rclone exiting while nothing plays is not restarted", { timeout: 15_000 }, async (t) => {
  const { rclone, spawnMock } = loadRcloneWithFakeBackend(t, "lumex-idle-exit-", 64 * 1024, () => ["ok"]);
  const stream = await rclone.ensureStreamServer("Movie.mp4");
  assert.equal(stream.ok, true, stream.error);
  process.kill(rclone.getStreamPid());
  while (rclone.isStreamServerRunning()) await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(spawnMock.mock.callCount(), 1);
  // The proxy keeps its port for the app's lifetime, but the old playback URL is gone.
  const status = await fetch(stream.url, { signal: AbortSignal.timeout(5000) }).then((res) => res.status, () => 0);
  assert.ok(status === 0 || status >= 400, `the playback URL stopped serving (status ${status})`);
});

test("proactive prefetch caches start window and sidecar subtitle in RAM with bounded ranges, and cold seeks reuse RAM on re-seek", { timeout: 30_000 }, async (t) => {
  const config = require(path.join(dist, "main/config.js"));
  const { HEAD_CACHE_BYTES } = require(path.join(dist, "main/playback-range-cache.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-prefetch-"));
  const size = 12 * 1024 * 1024;
  const cues = 10 * 1024 * 1024 + 12345;
  const payload = matroskaWithCuesAt(size, cues);
  const subtitleText = Buffer.from("1\n00:00:01,000 --> 00:00:04,000\nHello Lumex\n");
  const movieFixture = path.join(tmp, "movie.bin");
  const subFixture = path.join(tmp, "movie.en.srt");
  fs.writeFileSync(movieFixture, payload);
  fs.writeFileSync(subFixture, subtitleText);
  t.mock.method(config, "getDataDir", () => tmp);
  t.mock.method(config, "getResolvedBins", () => ({ rclone: "rclone-fixture" }));
  const opens = [];
  let child;
  t.mock.method(require("node:child_process"), "spawn", (_bin, args) => {
    const port = args[args.indexOf("--addr") + 1].split(":").at(-1);
    child = spawn(process.execPath, ["-e", `
      const { createServer } = require("node:http");
      const movie = require("node:fs").readFileSync(${JSON.stringify(movieFixture)});
      const sub = require("node:fs").readFileSync(${JSON.stringify(subFixture)});
      createServer((req, res) => {
        const data = req.url.endsWith(".srt") ? sub : movie;
        process.send({ url: req.url, range: req.headers.range || "" });
        const m = /^bytes=(\\d+)-(\\d*)$/.exec(req.headers.range || "");
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(data.length - 1, Number(m[2])) : data.length - 1;
        res.writeHead(m ? 206 : 200, {
          "Content-Type": req.url.endsWith(".srt") ? "text/plain" : "video/x-matroska",
          "Content-Length": end - start + 1,
          "Accept-Ranges": "bytes",
          ...(m ? { "Content-Range": "bytes " + start + "-" + end + "/" + data.length } : {}),
        });
        res.end(data.subarray(start, end + 1));
      }).listen(${port}, "127.0.0.1");
    `], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    child.on("message", entry => opens.push(entry));
    return child;
  });
  const modulePath = path.join(dist, "main/rclone.js");
  delete require.cache[require.resolve(modulePath)];
  const rclone = require(modulePath);
  t.after(() => {
    rclone.stopStreamServer();
    rclone.closePlaybackProxy();
    delete require.cache[require.resolve(modulePath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const shared = require(path.join(dist, "main/shared-cache.js"));
  const files = [{ Path: "Movie.mkv", Size: size }, { Path: "Movie.en.srt", Size: subtitleText.length }];
  const objects = new Map();
  t.mock.method(shared, "mediaCache", item => item && ({
    size: item.Size,
    read: async (kind, offset) => objects.get(kind + offset),
    write: (kind, offset, data) => objects.set(kind + offset, Buffer.from(data)),
  }));
  rclone.updatePrefetchPriorities(new Set(), new Set(), files);

  // 1. Proactively prefetch Movie.mkv (start window 8 MiB) + sidecar subtitle before Play.
  const windowBytes = 8 * 1024 * 1024;
  const ok = await rclone.prefetchPlaybackTarget("Movie.mkv", {
    startSec: 0,
    windowBytes,
    sidecars: ["Movie.en.srt"],
  });
  assert.equal(ok, true);
  assert.ok(rclone.getPrefetchCacheMemoryBytes() >= windowBytes, "start window and Cues sit in RAM");
  // Every speculative upstream request must be strictly bounded (never open-ended).
  for (const req of opens) {
    assert.match(req.range, /^bytes=\d+-\d+$/, `speculative prefetch must use bounded ranges, got ${req.range}`);
  }

  assert.equal(objects.size, 3, "combined header/index, start window and subtitle");
  rclone.stopStreamServer();
  assert.equal(rclone.getPrefetchCacheMemoryBytes(), 0);
  opens.length = 0;
  assert.equal(await rclone.prefetchPlaybackTarget("Movie.mkv", { windowBytes, sidecars: ["Movie.en.srt"] }), true);
  assert.deepEqual(opens, [], "fresh process cache restored without any provider reads");
  assert.equal(rclone.isStreamServerRunning(), false, "full hit leaves rclone idle");

  // 2. Now play: reading bytes=0..(8 MiB - 1), Cues, and sidecar subtitle hit RAM with 0 new upstream reads.
  const stream = await rclone.ensureStreamServer("Movie.mkv");
  assert.equal(stream.ok, true, stream.error);
  const session = rclone.createPlayerStreams();
  t.after(session.release);
  const subUrl = session.register("Movie.en.srt", "subtitle");
  assert.ok(subUrl);
  rclone.allowPlaybackPrefetch("Movie.mkv");
  opens.length = 0;

  const startRes = await fetch(stream.url, { headers: { Range: `bytes=0-${windowBytes - 1}` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(startRes.status, 206);
  assert.ok(Buffer.from(await startRes.arrayBuffer()).equals(payload.subarray(0, windowBytes)));

  const cuesRes = await fetch(stream.url, { headers: { Range: `bytes=${cues}-` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(cuesRes.status, 206);
  assert.ok(Buffer.from(await cuesRes.arrayBuffer()).equals(payload.subarray(cues)));

  const subRes = await fetch(subUrl, { signal: AbortSignal.timeout(10_000) });
  assert.equal(subRes.status, 200);
  assert.ok(Buffer.from(await subRes.arrayBuffer()).equals(subtitleText));

  assert.deepEqual(opens, [], "start window, Cues, and sidecar subtitle were all served from RAM without touching upstream");

  // 3. Cold-seek bounce protection: two back-to-back open-ended seeks to the same mid-file offset open upstream only once.
  const seekOffset = 8 * 1024 * 1024 + 50000;
  const seekRes1 = await fetch(stream.url, { headers: { Range: `bytes=${seekOffset}-` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(seekRes1.status, 206);
  assert.ok(Buffer.from(await seekRes1.arrayBuffer()).equals(payload.subarray(seekOffset)));

  const seekRes2 = await fetch(stream.url, { headers: { Range: `bytes=${seekOffset}-` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(seekRes2.status, 206);
  assert.ok(Buffer.from(await seekRes2.arrayBuffer()).equals(payload.subarray(seekOffset)));

  const seekOpens = opens.filter((entry) => entry.range === `bytes=${seekOffset}-`);
  assert.equal(seekOpens.length, 1, "immediate re-seek to the same offset reuses RAM instead of opening upstream twice");
  assert.ok(HEAD_CACHE_BYTES > 0);

  // 4. Repeat prefetch of an already-cached target hits RAM with 0 upstream opens.
  opens.length = 0;
  assert.equal(rclone.hasCachedPrefetchTarget("Movie.mkv", 0, windowBytes, ["Movie.en.srt"]), true);
  assert.equal(await rclone.prefetchPlaybackTarget("Movie.mkv", { startSec: 0, windowBytes, sidecars: ["Movie.en.srt"] }), true);
  assert.deepEqual(opens, [], "already-cached target must not reopen upstream");
});

test("a preload counts the media bytes the shared cache and this disk supplied, each once, and notes any Drive read", { timeout: 30_000 }, async (t) => {
  const { streamState } = require(path.join(dist, "main/rclone/state.js"));
  const prefetch = require(path.join(dist, "main/rclone/prefetch.js"));
  const shared = require(path.join(dist, "main/shared-cache.js"));
  const { HostCache, MIN_FREE_BYTES } = require(path.join(dist, "main/web-share-host-cache.js"));
  const MiB = 1024 * 1024;
  const size = 12 * MiB;
  const cuesAt = 10 * MiB + 12345;
  const file = matroskaWithCuesAt(size, cuesAt);
  const asked = [];
  const server = http.createServer((req, res) => {
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    const end = to ? Math.min(Number(to), size - 1) : size - 1;
    asked.push([Number(from), end]);
    res.writeHead(206, { "content-range": `bytes ${from}-${end}/${size}`, "content-length": end - from + 1 });
    res.end(file.subarray(Number(from), end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const before = { ...streamState };
  Object.assign(streamState, {
    streamBackendPort: server.address().port, streamRcdAuthHeader: "Basic x",
    streamProc: { exitCode: null, signalCode: null, killed: false },
    ensureStreamServer: async () => ({ ok: true, port: 0, streamBase: "" }),
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-served-"));
  t.after(() => {
    prefetch.setPlaybackDiskCache(() => null);
    prefetch.disposeRangeCache();
    prefetch.updatePrefetchPriorities(new Set(), new Set(), []);
    for (const key of ["streamBackendPort", "streamRcdAuthHeader", "streamProc", "ensureStreamServer"]) streamState[key] = before[key];
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const relPath = "Counted.mkv";
  const item = { Path: relPath, Name: relPath, Size: size, ModTime: "2026-12-01T00:00:00Z" };
  prefetch.updatePrefetchPriorities(new Set(), new Set(), [item]);
  // The bucket: whole index objects, and windows streamed in 1 MiB records that can fail after `cut` bytes.
  const objects = new Map();
  let cut;
  t.mock.method(shared, "mediaCache", (entry) => entry && ({
    size: entry.Size,
    read: async (kind, offset) => objects.get(kind + offset),
    has: async (kind, offset) => objects.has(kind + offset),
    write: (kind, offset, data) => objects.set(kind + offset, Buffer.from(data)),
    stream: async (kind, offset) => {
      const data = objects.get(kind + offset);
      if (!data) return;
      const limit = Math.min(data.length, cut ?? data.length);
      return { length: data.length, records: (async function* () {
        for (let at = 0; at < limit; at += MiB) yield data.subarray(at, Math.min(limit, at + MiB));
        if (limit < data.length) throw new Error("record failed authentication");
      })() };
    },
  }));
  const windowBytes = 8 * MiB;
  const preload = async () => {
    prefetch.disposeRangeCache(relPath);
    asked.length = 0;
    prefetch.takeCacheServed(relPath);
    assert.equal(await prefetch.prefetchPlaybackTarget(relPath, { startSec: 0, windowBytes }), true);
    return prefetch.takeCacheServed(relPath);
  };

  // A miss reads everything from Drive and stores the index and the start window.
  assert.deepEqual(await preload(), { bytes: 0, fromDrive: true });
  assert.deepEqual([...objects.keys()].sort(), ["index0", "start" + 4 * MiB]);
  const index = objects.get("index0");
  const cuesBytes = index.length - 4 - index.readUInt32BE() - 4 * MiB;
  assert.ok(cuesBytes > 0);

  // A full hit: header, seek index and start window, and nothing from Drive.
  assert.deepEqual(await preload(), { bytes: 4 * MiB + cuesBytes + 4 * MiB, fromDrive: false });
  assert.deepEqual(asked, []);

  // The window fails after 3 MiB: only those count, and Drive sends the rest.
  cut = 3 * MiB;
  assert.deepEqual(await preload(), { bytes: 4 * MiB + cuesBytes + 3 * MiB, fromDrive: true });
  assert.deepEqual(asked, [[7 * MiB, 8 * MiB - 1]]);
  cut = undefined;

  // The disk holds the header, Cues and part of the window, too little to skip the bucket. The bucket
  // window covers those disk bytes again, but they are read from the bucket only and counted once.
  const disk = await HostCache.open(tmp, Buffer.alloc(32, 7), 100 * MiB, async () => MIN_FREE_BYTES + 1024 * MiB);
  const version = disk.versionOf(relPath, size, item.ModTime);
  const put = (start, end) => disk.write(version, "meta", start, end - start, async function* () { yield file.subarray(start, end); });
  await put(0, 6 * MiB);
  await put(cuesAt, size);
  prefetch.setPlaybackDiskCache(() => disk);
  assert.deepEqual(await preload(), { bytes: 4 * MiB + (size - cuesAt) + 4 * MiB, fromDrive: false });
  assert.deepEqual(asked, []);

  // With the bucket's window gone, the disk serves its part and Drive the rest.
  objects.delete("start" + 4 * MiB);
  assert.deepEqual(await preload(), { bytes: 4 * MiB + (size - cuesAt) + 2 * MiB, fromDrive: true });
  assert.deepEqual(asked, [[6 * MiB, 8 * MiB - 1]]);
});

test("verifyOwnedCacheDir rejects symlinks and accepts real private directories", (t) => {
  const { verifyOwnedCacheDir } = require(path.join(dist, "main/native-mac-player.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-cache-verify-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-cache-outside-"));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const goodDir = path.join(tmp, "com.lukasdahlgren.lumex.player");
  const verified = verifyOwnedCacheDir(goodDir, tmp, "com.lukasdahlgren.lumex.player");
  assert.equal(verified, fs.realpathSync(goodDir));

  const symlinkDir = path.join(tmp, "symlinked-cache");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outside, symlinkDir, process.platform === "win32" ? "junction" : "dir");
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow symlinks; junction usually works.
  }
  if (symlinkCreated) {
    assert.equal(
      verifyOwnedCacheDir(symlinkDir, tmp, "symlinked-cache"),
      undefined,
      "symlinked cache folder must be refused to prevent Seatbelt sandbox widening",
    );
  }
});
