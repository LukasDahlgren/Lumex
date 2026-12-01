const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { Writable } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, "../dist");
const MKV_HEADER = Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex");

function findRclone() {
  const probe = childProcess.spawnSync("rclone", ["version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return probe.status === 0 ? "rclone" : null;
}

function loadIsolatedModule(filePath, mocks) {
  const mod = new Module(filePath, module);
  mod.filename = filePath;
  mod.paths = Module._nodeModulePaths(path.dirname(filePath));
  mod.require = (req) =>
    req in mocks ? mocks[req] : Module.prototype.require.call(mod, req);
  mod._compile(fs.readFileSync(filePath, "utf8"), filePath);
  return mod.exports;
}

test("transfer job rclone RC requires Basic auth (401 unauthenticated, fetchRcStats authenticated)", { timeout: 20_000 }, async (t) => {
  const rcloneBin = findRclone();
  if (!rcloneBin) return t.skip("rclone is not available");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-rc-auth-"));
  const destDir = path.join(tmp, "remote");
  fs.mkdirSync(destDir, { recursive: true });

  const payload = Buffer.concat([MKV_HEADER, Buffer.alloc(16 * 1024, 0x42)]);
  const srcPath = path.join(tmp, "AuthCheck.mkv");
  fs.writeFileSync(srcPath, payload);

  const rcloneConf = path.join(tmp, "rclone.conf");
  fs.writeFileSync(
    rcloneConf,
    [
      "[movies-crypt]",
      "type = alias",
      `remote = ${destDir.replace(/\\/g, "/")}`,
      "",
    ].join("\n"),
  );

  const prevConf = process.env.RCLONE_CONFIG;
  const prevSyncToken = process.env.GWATCH_SYNC_TOKEN;
  const prevTmdbKey = process.env.TMDB_API_KEY;
  process.env.RCLONE_CONFIG = rcloneConf;
  process.env.GWATCH_SYNC_TOKEN = "super-secret-sync-token";
  process.env.TMDB_API_KEY = "super-secret-tmdb-key";

  let spawnedArgs = null;
  let spawnedEnv = null;
  let rcAddr = null;
  let releaseStdinEnd = null;
  let rcStartedResolve = null;
  const rcStarted = new Promise((resolve) => {
    rcStartedResolve = resolve;
  });

  const configMod = require(path.join(dist, "main/config.js"));
  const rcloneMod = require(path.join(dist, "main/rclone.js"));

  const jobsMod = loadIsolatedModule(path.join(dist, "main/jobs.js"), {
    electron: { Notification: { isSupported: () => false } },
    "./tray": { resolveIconPath: () => null },
    "./config": {
      ...configMod,
      findFfmpeg: () => "mock-ffmpeg",
      getResolvedBins: () => ({ rclone: rcloneBin, mpv: null, ffprobe: "mock-ffprobe" }),
    },
    "./rclone": {
      fetchRcStats: rcloneMod.fetchRcStats,
      getStreamPid: () => null,
      markStreamDirty() {},
      verifyRemoteFile: rcloneMod.verifyRemoteFile,
    },
    "./store": {
      isVideoItem: () => false,
      setMetaEntry() {},
      upsertLibraryItem: (relPath, opts) => ({
        Path: relPath,
        Name: path.basename(relPath),
        Size: opts.size || 0,
        ModTime: opts.modTime || "",
        MimeType: opts.mimeType || "",
      }),
    },
    "./media": {
      scheduleProbe() {},
    },
    "./remux": {
      async remuxToStaging({ fileHandle }, output) { output.end(await fileHandle.readFile()); },
    },
    "node:child_process": {
      ...childProcess,
      spawn(bin, args, opts) {
        spawnedArgs = [...args];
        spawnedEnv = opts?.env ? { ...opts.env } : null;
        const addrIdx = args.indexOf("--rc-addr");
        if (addrIdx >= 0) rcAddr = args[addrIdx + 1];

        const proc = childProcess.spawn(bin, args, opts);
        const origEnd = proc.stdin.end.bind(proc.stdin);
        const holdPromise = new Promise((resolve) => {
          releaseStdinEnd = resolve;
        });
        proc.stdin.end = (...endArgs) => {
          holdPromise.then(() => origEnd(...endArgs));
          return proc.stdin;
        };
        rcStartedResolve();
        return proc;
      },
    },
  });

  t.after(() => {
    if (releaseStdinEnd) releaseStdinEnd();
    jobsMod.stopAllJobs();
    if (prevConf === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prevConf;
    if (prevSyncToken === undefined) delete process.env.GWATCH_SYNC_TOKEN;
    else process.env.GWATCH_SYNC_TOKEN = prevSyncToken;
    if (prevTmdbKey === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = prevTmdbKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const jobIds = jobsMod.enqueueUploadFilesJobs({ paths: [srcPath], dest: "", move: false });
  assert.equal(jobIds.length, 1);
  const jobId = jobIds[0];

  await rcStarted;
  assert.ok(spawnedArgs, "rclone should have been spawned");
  assert.equal(spawnedArgs.includes("--rc-no-auth"), false, "Must never pass --rc-no-auth");
  assert.equal(spawnedArgs.includes("--rc-user"), false, "Must never pass --rc-user on CLI");
  assert.equal(spawnedArgs.includes("--rc-pass"), false, "Must never pass --rc-pass on CLI");
  assert.ok(rcAddr && rcAddr.startsWith("127.0.0.1:"), `Expected loopback --rc-addr, got ${rcAddr}`);
  assert.equal(spawnedEnv.RCLONE_RC_USER, "gwatch");
  assert.match(spawnedEnv.RCLONE_RC_PASS, /^[0-9a-f]{48}$/);
  assert.equal(spawnedEnv.GWATCH_SYNC_TOKEN, undefined);
  assert.equal(spawnedEnv.TMDB_API_KEY, undefined);

  // Wait for real rclone RC endpoint to accept connections
  let unauthStatus = 0;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const resp = await fetch(`http://${rcAddr}/rc/noop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(500),
      });
      unauthStatus = resp.status;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  assert.equal(unauthStatus, 401, `Unauthenticated POST /rc/noop must return 401, got ${unauthStatus}`);
  assert.equal(
    await rcloneMod.fetchRcStats(rcAddr),
    null,
    "Unauthenticated fetchRcStats must fail and return null",
  );

  const authHeader = `Basic ${Buffer.from(
    `${spawnedEnv.RCLONE_RC_USER}:${spawnedEnv.RCLONE_RC_PASS}`,
  ).toString("base64")}`;
  const authedStats = await rcloneMod.fetchRcStats(rcAddr, authHeader);
  assert.ok(authedStats, "Authenticated fetchRcStats must succeed");
  assert.equal(authedStats.exact, true);
  assert.equal(typeof authedStats.bytes, "number");

  // Also verify getMergedJobs passes the stored Basic Authorization header to fetchRcStats
  const merged = await jobsMod.getMergedJobs();
  assert.ok(merged[jobId]?.stats, "getMergedJobs should populate authenticated RC stats");
  assert.equal(merged[jobId].stats.exact, true);

  // Release stdin EOF and wait for upload to complete
  const donePromise = new Promise((resolve) => {
    jobsMod.setJobsChangeListener((active) => {
      if (active === 0) resolve();
    });
  });
  releaseStdinEnd();
  await donePromise;
  jobsMod.setJobsChangeListener(null);

  const finalJobs = await jobsMod.getMergedJobs();
  assert.equal(finalJobs[jobId].status, "done", finalJobs[jobId].log);
  const uploaded = fs.readFileSync(path.join(destDir, "AuthCheck.mkv"));
  assert.equal(uploaded.equals(payload), true, "Uploaded file bytes must match source exactly");
});

test("isDevPlayback returns false when app.isPackaged is true and dev cache dir uses 0700 on POSIX", async (t) => {
  const hadFlag = process.argv.includes("--dev-playback");
  const hadDirectFlag = process.argv.includes("--direct-playback");
  const prevDevCacheEnv = process.env.GWATCH_DEV_CACHE_DIR;
  if (!hadFlag) process.argv.push("--dev-playback");
  if (!hadDirectFlag) process.argv.push("--direct-playback");
  process.env.GWATCH_DEV_CACHE_DIR = path.join(os.tmpdir(), "untrusted-env-cache");
  t.after(() => {
    if (!hadFlag) {
      const idx = process.argv.indexOf("--dev-playback");
      if (idx >= 0) process.argv.splice(idx, 1);
    }
    if (!hadDirectFlag) {
      const idx = process.argv.indexOf("--direct-playback");
      if (idx >= 0) process.argv.splice(idx, 1);
    }
    if (prevDevCacheEnv === undefined) delete process.env.GWATCH_DEV_CACHE_DIR;
    else process.env.GWATCH_DEV_CACHE_DIR = prevDevCacheEnv;
  });

  const configPath = path.join(dist, "main/config.js");

  const packagedConfig = loadIsolatedModule(configPath, {
    electron: { app: { isPackaged: true } },
  });
  assert.equal(
    packagedConfig.isDevPlayback(),
    false,
    "isDevPlayback() must return false when app.isPackaged === true even with --dev-playback",
  );
  assert.equal(
    packagedConfig.isDirectPlayback(),
    false,
    "isDirectPlayback() must return false when app.isPackaged === true even with --direct-playback",
  );
  assert.ok(
    packagedConfig.getPlaybackCacheDir().endsWith(path.join("GWatch", "playback-cache")),
    "getPlaybackCacheDir() must ignore GWATCH_DEV_CACHE_DIR when packaged",
  );

  const unpackagedConfig = loadIsolatedModule(configPath, {
    electron: { app: { isPackaged: false } },
  });
  assert.equal(
    unpackagedConfig.isDevPlayback(),
    true,
    "isDevPlayback() should return true when unpackaged and --dev-playback is present",
  );
  assert.equal(
    unpackagedConfig.isDirectPlayback(),
    true,
    "isDirectPlayback() should return true when unpackaged and --direct-playback is present",
  );

  if (process.platform !== "win32") {
    const rcloneBin = findRclone();
    if (rcloneBin) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-dev-cache-mode-"));
      const cacheDir = path.join(tmp, "nested", "dev-vfs-cache");
      const testConf = path.join(tmp, "rclone.conf");
      fs.writeFileSync(testConf, "[movies-crypt]\ntype = local\n");
      const prevConf = process.env.RCLONE_CONFIG;
      const prevCacheDir = process.env.GWATCH_DEV_CACHE_DIR;
      process.env.RCLONE_CONFIG = testConf;
      process.env.GWATCH_DEV_CACHE_DIR = cacheDir;

      delete require.cache[require.resolve(path.join(dist, "main/rclone.js"))];
      const rcloneMod = require(path.join(dist, "main/rclone.js"));
      t.after(() => {
        rcloneMod.stopStreamServer();
        if (prevConf === undefined) delete process.env.RCLONE_CONFIG;
        else process.env.RCLONE_CONFIG = prevConf;
        if (prevCacheDir === undefined) delete process.env.GWATCH_DEV_CACHE_DIR;
        else process.env.GWATCH_DEV_CACHE_DIR = prevCacheDir;
        fs.rmSync(tmp, { recursive: true, force: true });
      });

      const ensured = await rcloneMod.ensureStreamServer("movie.mkv", 60);
      assert.equal(ensured.ok, true, ensured.error);
      const mode = fs.statSync(cacheDir).mode & 0o777;
      assert.equal(mode, 0o700, `Expected dev playback cache dir mode 0700, got 0${mode.toString(8)}`);
    }
  }
});

test("rclone child process env strips GWATCH_SYNC_TOKEN, TMDB_API_KEY, and GWATCH_* secrets across rclone, jobs, and dlna", async (t) => {
  const secretVars = {
    GWATCH_SYNC_TOKEN: "secret-sync-token-abc",
    TMDB_API_KEY: "secret-tmdb-key-def",
    GWATCH_GH_TOKEN: "secret-gh-token-ghi",
    GH_TOKEN: "secret-gh-token-jkl",
    GWATCH_CUSTOM_SECRET: "secret-custom-mno",
  };
  const saved = {};
  for (const [k, v] of Object.entries(secretVars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const savedRcloneConf = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = "/tmp/expected-rclone.conf";

  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (savedRcloneConf === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = savedRcloneConf;
  });

  const assertScrubbedEnv = (env, label) => {
    assert.ok(env && typeof env === "object", `${label} must pass explicit env object`);
    for (const key of Object.keys(secretVars)) {
      assert.equal(env[key], undefined, `${label} env must strip ${key}`);
    }
    assert.equal(env.RCLONE_CONFIG, "/tmp/expected-rclone.conf", `${label} env must preserve RCLONE_CONFIG`);
  };

  // 1. config.createRcloneEnv direct check
  const configMod = require(path.join(dist, "main/config.js"));
  assertScrubbedEnv(configMod.createRcloneEnv(), "config.createRcloneEnv");

  // 2. rclone.ts runProcess (via verifyRemoteFile) and ensureStreamServer
  const rcloneRunEnvs = [];
  const rcloneStreamEnvs = [];
  const rcloneMod = loadIsolatedModule(path.join(dist, "main/rclone.js"), {
    child_process: {
      spawn(_bin, args, opts) {
        const isStream = args[0] === "rcd" || args[0] === "serve";
        if (isStream) rcloneStreamEnvs.push(opts?.env);
        else rcloneRunEnvs.push(opts?.env);
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stderr.setEncoding = () => {};
        proc.exitCode = isStream ? 1 : null;
        proc.signalCode = null;
        proc.killed = false;
        proc.kill = () => true;
        queueMicrotask(() => {
          if (isStream) {
            proc.emit("exit", 1);
          } else {
            proc.stdout.emit("data", Buffer.from('{"IsDir":false,"Size":10,"ModTime":"2025-01-01T00:00:00Z"}'));
            proc.emit("close", 0);
          }
        });
        return proc;
      },
    },
    "./config": {
      ...configMod,
      getResolvedBins: () => ({ rclone: "mock-rclone", mpv: null, ffprobe: null }),
    },
    "./sync-events": { queueSync() {} },
    "./drive-trace": { traceDrive() {}, isDriveTraceEnabled: () => false },
    "./diagnostic-log": { diagnosticLog() {} },
    "./playback-trace": { tracePlayback() {} },
    "./store": {},
  });
  await rcloneMod.verifyRemoteFile("Movie.mkv");
  assert.equal(rcloneRunEnvs.length, 1);
  assertScrubbedEnv(rcloneRunEnvs[0], "rclone.ts runProcess");

  await rcloneMod.ensureStreamServer("Movie.mkv", 60);
  assert.equal(rcloneStreamEnvs.length, 1);
  assertScrubbedEnv(rcloneStreamEnvs[0], "rclone.ts ensureStreamServer");
  assert.equal(rcloneStreamEnvs[0].RCLONE_RC_USER, "gwatch");
  assert.match(rcloneStreamEnvs[0].RCLONE_RC_PASS, /^[0-9a-f]{48}$/);

  // 3. dlna.ts startDlnaServer
  const dlnaEnvs = [];
  const dlnaMod = loadIsolatedModule(path.join(dist, "main/dlna.js"), {
    "node:child_process": {
      spawn(_bin, _args, opts) {
        dlnaEnvs.push(opts?.env);
        const proc = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stderr.setEncoding = () => {};
        proc.killed = false;
        proc.kill = () => {
          proc.killed = true;
          queueMicrotask(() => proc.emit("close", 0));
          return true;
        };
        return proc;
      },
    },
    "node:readline": {
      createInterface: () => ({ on() {} }),
    },
    "./config": {
      ...configMod,
      getResolvedBins: () => ({ rclone: "mock-rclone", mpv: null, ffprobe: null }),
    },
    "./diagnostic-log": { diagnosticLog() {} },
  });
  dlnaMod.startDlnaServer("GWatch", () => {});
  await new Promise((resolve) => setTimeout(resolve, 40));
  dlnaMod.stopDlnaServer();
  assert.equal(dlnaEnvs.length, 1);
  assertScrubbedEnv(dlnaEnvs[0], "dlna.ts startDlnaServer");

  // 4. jobs.ts runCopyUrlJob (checks --rc-no-auth removal + RC auth env + secret scrubbing)
  const copyUrlCalls = [];
  const jobsForUrl = loadIsolatedModule(path.join(dist, "main/jobs.js"), {
    electron: { Notification: { isSupported: () => false } },
    "./tray": { resolveIconPath: () => null },
    "./config": {
      ...configMod,
      findFfmpeg: () => "mock-ffmpeg",
      getResolvedBins: () => ({ rclone: "mock-rclone", mpv: null, ffprobe: "mock-ffprobe" }),
    },
    "./rclone": {
      fetchRcStats: async () => null,
      getStreamPid: () => null,
      markStreamDirty() {},
      verifyRemoteFile: async () => ({ status: "missing", info: null, error: null }),
    },
    "./store": {
      isVideoItem: () => false,
      setMetaEntry() {},
      upsertLibraryItem: (relPath, opts) => ({
        Path: relPath,
        Name: path.basename(relPath),
        Size: opts.size || 0,
        ModTime: opts.modTime || "",
        MimeType: opts.mimeType || "",
      }),
    },
    "./media": { probeUploadSource: async () => null, scheduleProbe() {} },
    "./remux": { async remuxToStaging(_input, output) { output.end(MKV_HEADER); } },
    "./diagnostic-log": { diagnosticLog() {} },
    "./url-pipe": {
      openUrlForRamPipe: async () => ({
        filename: "Stream.mkv",
        contentLength: MKV_HEADER.length,
        finalUrl: "https://downloads.example/Stream.mkv",
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(MKV_HEADER);
            controller.close();
          },
        }),
      }),
      pumpStreamWithRamBuffer: require(path.join(dist, "main/url-pipe.js")).pumpStreamWithRamBuffer,
    },
    "node:child_process": {
      ...childProcess,
      execFile(_bin, _args, _options, callback) { callback(null, "", ""); },
      spawn(_bin, args, opts) {
        copyUrlCalls.push({ args: [...args], env: opts?.env ? { ...opts.env } : null });
        const proc = new EventEmitter();
        proc.stdin = new Writable({
          write(_chunk, _enc, cb) { cb(); },
          final(cb) {
            cb();
            queueMicrotask(() => proc.emit("close", 0));
          },
        });
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => true;
        return proc;
      },
    },
  });
  const urlDone = new Promise((resolve) => {
    jobsForUrl.setJobsChangeListener((active) => {
      if (active === 0 && copyUrlCalls.length > 0) resolve();
    });
  });
  jobsForUrl.enqueueCopyUrlJob({ url: "https://downloads.example/Stream.mkv", filename: "Stream.mkv" });
  await urlDone;
  jobsForUrl.setJobsChangeListener(null);

  assert.equal(copyUrlCalls.length, 1);
  assert.equal(copyUrlCalls[0].args.includes("--rc-no-auth"), false, "URL rcat must not use --rc-no-auth");
  assert.equal(copyUrlCalls[0].env.RCLONE_RC_USER, "gwatch");
  assert.match(copyUrlCalls[0].env.RCLONE_RC_PASS, /^[0-9a-f]{48}$/);
  assertScrubbedEnv(copyUrlCalls[0].env, "jobs.ts runCopyUrlJob");
});

test("local upload TOCTOU: swapping file on disk after FD open uploads original validated bytes and never unlinks swapped file on move", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-upload-toctou-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const originalPayload = Buffer.concat([
    MKV_HEADER,
    Buffer.alloc(12 * 1024, 0x5a),
  ]);
  const maliciousPayload = Buffer.from("MZ_MALICIOUS_SWAPPED_PAYLOAD_DO_NOT_UPLOAD_".repeat(400));

  const runScenario = async ({ move, swapAfterOpen }) => {
    const localPath = path.join(tmp, `Movie-${move ? "move" : "copy"}-${swapAfterOpen ? "swap" : "clean"}.mkv`);
    fs.writeFileSync(localPath, originalPayload);

    const uploadedChunks = [];
    let spawnArgs = null;
    let published = false;
    const configMod = require(path.join(dist, "main/config.js"));

    // Hook fs.promises.open to swap the file on disk immediately after runUploadJob opens its FD
    const wrappedFs = {
      ...fs,
      promises: {
        ...fs.promises,
        async open(targetPath, flags, mode) {
          const handle = await fs.promises.open(targetPath, flags, mode);
          if (swapAfterOpen && path.resolve(String(targetPath)) === path.resolve(localPath)) {
            fs.unlinkSync(localPath);
            fs.writeFileSync(localPath, maliciousPayload);
          }
          return handle;
        },
      },
    };

    const jobsMod = loadIsolatedModule(path.join(dist, "main/jobs.js"), {
      "node:fs": wrappedFs,
      electron: { Notification: { isSupported: () => false } },
      "./tray": { resolveIconPath: () => null },
      "./config": {
        ...configMod,
        findFfmpeg: () => "mock-ffmpeg",
        getResolvedBins: () => ({ rclone: "mock-rclone", mpv: null, ffprobe: "mock-ffprobe" }),
      },
      "./rclone": {
        fetchRcStats: async () => null,
        getStreamPid: () => null,
        markStreamDirty() {},
        verifyRemoteFile: async (relPath) => {
          const isStage = relPath.endsWith(".partial");
          const exists = isStage ? !published : published;
          return exists
            ? { status: "ok", info: { Size: originalPayload.length, ModTime: "2026-12-01T22:00:00Z" } }
            : { status: "missing", info: null };
        },
      },
      "./store": {
        isVideoItem: () => true,
        setMetaEntry() {},
        upsertLibraryItem: (relPath, opts) => ({
          Path: relPath,
          Name: path.basename(relPath),
          Size: opts.size || 0,
          ModTime: opts.modTime || "",
          MimeType: opts.mimeType || "",
        }),
      },
      "./media": { scheduleProbe() {} },
      "./remux": {
        async remuxToStaging({ fileHandle }, output) { output.end(await fileHandle.readFile()); },
      },
      "node:child_process": {
        ...childProcess,
        execFile(_bin, args, _options, callback) {
          if (args[0] === "moveto") published = true;
          callback(null, "", "");
        },
        spawn(_bin, args) {
          spawnArgs = [...args];
          const proc = new EventEmitter();
          proc.stdin = new Writable({
            write(chunk, _enc, cb) {
              uploadedChunks.push(Buffer.from(chunk));
              cb();
            },
            final(cb) {
              cb();
              queueMicrotask(() => proc.emit("close", 0));
            },
          });
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.kill = () => true;
          return proc;
        },
      },
    });

    const jobIds = jobsMod.enqueueUploadFilesJobs({ paths: [localPath], dest: "Uploads", move });
    assert.equal(jobIds.length, 1);

    await new Promise((resolve) => {
      jobsMod.setJobsChangeListener((active) => {
        if (active === 0) resolve();
      });
    });
    jobsMod.setJobsChangeListener(null);

    const finalJobs = await jobsMod.getMergedJobs();
    return {
      localPath,
      job: finalJobs[jobIds[0]],
      spawnArgs,
      uploaded: Buffer.concat(uploadedChunks),
    };
  };

  // 1. Copy with disk swap after FD open: the remux receives the original FD.
  const swappedCopy = await runScenario({ move: false, swapAfterOpen: true });
  assert.equal(swappedCopy.job.status, "done", swappedCopy.job.log);
  assert.equal(swappedCopy.spawnArgs[0], "rcat");
  assert.match(swappedCopy.spawnArgs[1], /\.gwatch-ingest-[0-9a-f-]+\.partial$/);
  assert.equal(swappedCopy.spawnArgs.includes("--size"), false, "Remux output size is not the source size");
  assert.equal(swappedCopy.uploaded.equals(originalPayload), true, "Must upload original validated bytes from FD");
  assert.equal(swappedCopy.uploaded.includes("MZ_MALICIOUS"), false, "Must never upload swapped payload");

  // 2. Move with disk swap after FD open: uploads original bytes AND refuses to unlink the swapped file (dev/ino mismatch)
  const swappedMove = await runScenario({ move: true, swapAfterOpen: true });
  assert.equal(swappedMove.job.status, "done", swappedMove.job.log);
  assert.equal(swappedMove.uploaded.equals(originalPayload), true, "Must upload original validated bytes from FD");
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(swappedMove.localPath), true, "Move must NOT unlink a file replaced with a different inode");
    assert.equal(fs.readFileSync(swappedMove.localPath).equals(maliciousPayload), true);
  }

  // 3. Clean move without swap: uploads original bytes AND unlinks the exact uploaded file
  const cleanMove = await runScenario({ move: true, swapAfterOpen: false });
  assert.equal(cleanMove.job.status, "done", cleanMove.job.log);
  assert.equal(cleanMove.uploaded.equals(originalPayload), true);
  assert.equal(fs.existsSync(cleanMove.localPath), false, "Clean move must unlink the uploaded file");
});

test("Windows ingest publishes only verified remux output on an encrypted remote", { timeout: 45_000 }, async (t) => {
  const config = require(path.join(dist, "main/config.js"));
  const rcloneBin = config.findRclone();
  const ffmpegBin = config.findFfmpeg();
  const ffprobeBin = config.findFfprobe();
  const { windowsSandboxLauncherPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
  if (process.platform !== "win32" || !rcloneBin || !ffmpegBin || !ffprobeBin || !fs.existsSync(windowsSandboxLauncherPath())) {
    return t.skip("Requires Windows, FFmpeg, rclone, and the media sandbox launcher");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-ingest-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const encrypted = path.join(root, "encrypted");
  fs.mkdirSync(encrypted);
  const conf = path.join(root, "rclone.conf");
  const password = childProcess.execFileSync(rcloneBin, ["obscure", "test-ingest-password"], { encoding: "utf8" }).trim();
  fs.writeFileSync(conf, `[movies-crypt]\ntype = crypt\nremote = ${encrypted.replace(/\\/g, "/")}\npassword = ${password}\n`);
  const scopedConfig = {
    ...config,
    REMOTE: "movies-crypt:",
    getResolvedBins: () => ({ rclone: rcloneBin, mpv: null, ffprobe: ffprobeBin }),
    createRcloneEnv: (extra) => config.createRcloneEnv({ ...extra, RCLONE_CONFIG: conf }),
  };
  const rclone = loadIsolatedModule(path.join(dist, "main/rclone.js"), { "./config": scopedConfig });
  const markers = new Map();
  let urlBytes;
  let onStageVerified;
  const jobs = loadIsolatedModule(path.join(dist, "main/jobs.js"), {
    electron: { Notification: { isSupported: () => false } },
    "./tray": { resolveIconPath: () => null },
    "./config": scopedConfig,
    "./rclone": {
      ...rclone,
      markStreamDirty() {},
      async verifyRemoteFile(relPath) {
        const result = await rclone.verifyRemoteFile(relPath);
        if (relPath.endsWith(".partial") && result.status === "ok") await onStageVerified?.();
        return result;
      },
    },
    "./store": {
      setMetaEntry: (key, meta) => markers.set(key, meta),
      upsertLibraryItem: (Path, { size, modTime }) => ({ Path, Size: size, ModTime: modTime }),
    },
    "./media": { scheduleProbe() {} },
    "./url-pipe": {
      openUrlForRamPipe: async () => ({
        filename: "From URL.mkv",
        contentLength: urlBytes.length,
        body: new ReadableStream({
          start(controller) { controller.enqueue(urlBytes); controller.close(); },
        }),
      }),
    },
  });
  const waitForJob = async (id) => {
    await new Promise((resolve) => jobs.setJobsChangeListener((active) => { if (!active) resolve(); }));
    jobs.setJobsChangeListener(null);
    return (await jobs.getMergedJobs())[id];
  };
  const runLocal = (file, move = false) => waitForJob(jobs.enqueueUploadFilesJobs({ paths: [file], dest: "Test", move })[0]);
  const list = () => childProcess.execFileSync(rcloneBin, ["--config", conf, "lsf", "-R", "--files-only", "movies-crypt:"],
    { encoding: "utf8" }).trim().split(/\r?\n/).sort();

  const source = path.join(root, "Local source.mp4");
  fs.copyFileSync(path.resolve(__dirname, "../fixtures/development-60s.mp4"), source);
  const uploaded = await runLocal(source);
  assert.equal(uploaded.status, "done", uploaded.log);
  const published = await rclone.verifyRemoteFile("Test/Local source.mkv");
  assert.equal(published.status, "ok", published.error);
  const { Path, Size, ModTime } = published.info;
  assert.equal(markers.get(`${Path}|${Size}|${ModTime}`).sanitized.mode, "remux");
  urlBytes = childProcess.execFileSync(rcloneBin, ["--config", conf, "cat", "movies-crypt:" + Path], { maxBuffer: 8 * 1024 * 1024 });
  assert.deepEqual(urlBytes.subarray(0, 4), MKV_HEADER.subarray(0, 4));
  const fromUrl = await waitForJob(jobs.enqueueCopyUrlJob({ url: "https://example.test/movie.mkv", dest: "Test" }));
  assert.equal(fromUrl.status, "done", fromUrl.log);

  const collision = await runLocal(source, true);
  assert.equal(collision.status, "error", collision.log);
  assert.match(collision.log, /already exists/);
  assert.equal(fs.existsSync(source), true);

  const bad = path.join(root, "Corrupt.mkv");
  fs.writeFileSync(bad, MKV_HEADER);
  const corrupt = await runLocal(bad, true);
  assert.equal(corrupt.status, "error", corrupt.log);
  assert.equal(fs.existsSync(bad), true);

  const cancelledSource = path.join(root, "Cancelled.mp4");
  fs.copyFileSync(source, cancelledSource);
  let reachedStage;
  const reachedStagePromise = new Promise((resolve) => { reachedStage = resolve; });
  let releaseStage;
  const stageGate = new Promise((resolve) => { releaseStage = resolve; });
  onStageVerified = () => { reachedStage(); return stageGate; };
  const [cancelledId] = jobs.enqueueUploadFilesJobs({ paths: [cancelledSource], dest: "Test", move: true });
  await reachedStagePromise;
  assert.equal((await jobs.cancelJob(cancelledId)).status, "cancelled");
  const cleanupFinished = new Promise((resolve) => {
    let subscribed = false;
    jobs.setJobsChangeListener((active) => { if (subscribed && !active) resolve(); });
    subscribed = true;
  });
  releaseStage();
  await cleanupFinished;
  jobs.setJobsChangeListener(null);
  assert.equal(fs.existsSync(cancelledSource), true);
  assert.equal(markers.size, 2);
  assert.deepEqual(list(), ["Test/From URL.mkv", "Test/Local source.mkv"]);
});
