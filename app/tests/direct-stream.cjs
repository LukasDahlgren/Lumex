const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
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

const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, "../dist");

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

test("rclone rcd --rc-serve playback proxy streams encrypted files directly without directory listing", async (t) => {
  const rcloneBin = findRclone();
  if (!rcloneBin) return t.skip("rclone is not available");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-direct-stream-"));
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

  const hadDirectFlag = process.argv.includes("--direct-playback");
  if (!hadDirectFlag) process.argv.push("--direct-playback");

  t.after(() => {
    if (!hadDirectFlag) {
      const idx = process.argv.indexOf("--direct-playback");
      if (idx >= 0) process.argv.splice(idx, 1);
    }
    activity.flushDriveActivity();
    config.getDataDir = originalGetDataDir;
    rcloneMod.stopStreamServer();
    audit.server.close();
    if (prevRcloneConfig === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prevRcloneConfig;
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    assert.ok(path.basename(tmp).startsWith("gwatch-direct-stream-"));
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

  // 3. Verify NO directory enumeration happened on the backend!
  const dirListings = audit.requests.filter((r) => r.path === "/" || r.path.endsWith("/"));
  assert.deepEqual(dirListings, [], `Expected zero directory listing requests, got: ${JSON.stringify(dirListings)}`);
  const uniquePaths = new Set(audit.requests.map((r) => r.path));
  assert.equal(uniquePaths.size, 1, `Expected requests only for the single encrypted object, got: ${JSON.stringify([...uniquePaths])}`);

  // 4. Verify access scoping: no folder browsing, no RC commands, no arbitrary paths, no unrelated movies
  assert.equal((await fetch(`${ensured.streamBase}/`)).status, 404);
  assert.equal((await fetch(`${ensured.streamBase}/[movies-crypt:]/${encodeURIComponent(unrelatedRel)}`)).status, 404);
  assert.equal((await fetch(`${ensured.streamBase}/stream/invalid-token/Movie.mkv`)).status, 404);
  assert.equal((await fetch(`${ensured.streamBase}/core/version`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${ensured.streamBase}/fscache/clear`, { method: "POST" })).status, 405);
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
  const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", windowsHide: true }).status === 0;
  const hasFfprobe = spawnSync("ffprobe", ["-version"], { encoding: "utf8", windowsHide: true }).status === 0;
  if (hasFfmpeg && hasFfprobe) {
    const hdrRel = "Sub Folder/HDR Sample.mkv";
    const hdrLocal = path.join(srcDir, "Sub Folder", "HDR Sample.mkv");
    const gen = spawnSync(
      "ffmpeg",
      [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=black:s=320x180:d=1:r=24",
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

      const hdrEnsured = await rcloneMod.ensureStreamServer(hdrRel, 60);
      assert.equal(hdrEnsured.ok, true);
      assert.ok(hdrEnsured.url);

      const beforeProbeCount = audit.requests.length;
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
      const probeDirListings = audit.requests.slice(beforeProbeCount).filter((r) => r.path === "/" || r.path.endsWith("/"));
      assert.deepEqual(probeDirListings, [], "HDR ffprobe must not enumerate directories");
    }
  }

  // 7. markStreamDirty revokes the old playback URL immediately
  rcloneMod.markStreamDirty(targetRel);
  assert.equal((await fetch(ensured.url)).status, 404);

  await t.test("default VFS playback reuses cached media ranges after rclone restarts", async () => {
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

    await restartBackend();
    const directIdx = process.argv.indexOf("--direct-playback");
    if (directIdx >= 0) process.argv.splice(directIdx, 1);
    const previousCacheDir = process.env.GWATCH_DEV_CACHE_DIR;
    const previousLocalAppData = process.env.LOCALAPPDATA;
    const useWindowsDefault = process.platform === "win32" &&
      fs.existsSync(path.resolve(__dirname, "../resources-bin/GWatchMediaSandbox.exe"));
    const useDevOverride = process.platform === "win32" && !useWindowsDefault;
    const cacheDir = useWindowsDefault
      ? path.join(tmp, "GWatch", "playback-cache")
      : useDevOverride
        ? path.join(tmp, "vfs-cache")
        : config.getPlaybackCacheDir();
    if (useWindowsDefault) {
      process.env.LOCALAPPDATA = tmp;
      delete process.env.GWATCH_DEV_CACHE_DIR;
    } else if (useDevOverride) {
      process.env.GWATCH_DEV_CACHE_DIR = cacheDir;
      process.argv.push("--dev-playback");
    } else {
      process.env.GWATCH_DEV_CACHE_DIR = path.join(tmp, "vfs-cache");
      process.argv.push("--dev-playback");
    }
    const effectiveCacheDir = useWindowsDefault ? cacheDir : process.env.GWATCH_DEV_CACHE_DIR;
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
      // The response can arrive before rclone closes the file and saves its cached ranges.
      const metaDir = path.join(effectiveCacheDir, "vfsMeta");
      let savedRange = false;
      for (let attempt = 0; attempt < 100 && !savedRange; attempt += 1) {
        const files = fs.readdirSync(metaDir, { recursive: true, withFileTypes: true });
        for (const file of files) {
          if (!file.isFile()) continue;
          try {
            const metadata = JSON.parse(fs.readFileSync(path.join(file.parentPath, file.name), "utf8"));
            savedRange ||= metadata.Rs?.some(({ Pos, Size }) => Pos <= 120000 && Pos + Size >= 124096);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        if (!savedRange) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(savedRange, "rclone should persist the requested range before restart");
      await restartBackend();
      audit.requests.length = 0;
      await readRange();
      await rcloneMod.sampleStreamDriveReads();
      assert.deepEqual(audit.requests.filter(isMediaGet), [], "warm read should come from the VFS cache");
      assert.equal(activity.getDriveActivity().read24h, afterColdRead, "cache hits should not count toward Drive activity");
      activity.flushDriveActivity();
      delete require.cache[require.resolve(activityPath)];
      assert.equal(require(activityPath).getDriveActivity().read24h, afterColdRead, "totals should survive restart");
    } finally {
      if (rcloneMod.getStreamPid()) await restartBackend();
      if (!useWindowsDefault) {
        const devIdx = process.argv.indexOf("--dev-playback");
        if (devIdx >= 0) process.argv.splice(devIdx, 1);
      }
      if (previousCacheDir === undefined) delete process.env.GWATCH_DEV_CACHE_DIR;
      else process.env.GWATCH_DEV_CACHE_DIR = previousCacheDir;
      if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousLocalAppData;
    }
  });
});
