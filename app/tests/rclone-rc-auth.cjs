const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { Writable } = require("node:stream");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const MKV_HEADER = Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex");

function findRclone() {
  const probe = childProcess.spawnSync("rclone", ["version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return probe.status === 0 ? "rclone" : null;
}

function loadIsolatedModule(filePath, mocks) {
  const baseDir = path.dirname(filePath);
  const subDir = path.join(baseDir, path.basename(filePath, path.extname(filePath))) + path.sep;
  const loaded = new Map();
  const loadOne = (targetPath) => {
    if (loaded.has(targetPath)) return loaded.get(targetPath);
    const mod = new Module(targetPath, module);
    mod.filename = targetPath;
    mod.paths = Module._nodeModulePaths(path.dirname(targetPath));
    loaded.set(targetPath, mod.exports);
    mod.require = (req) => {
      if (req in mocks) return mocks[req];
      if (req.startsWith(".")) {
        const resolved = path.resolve(path.dirname(targetPath), req);
        const relFromBase = "./" + path.relative(baseDir, resolved).replace(/\\/g, "/");
        if (relFromBase in mocks) return mocks[relFromBase];
        const jsFile = resolved.endsWith(".js") ? resolved : `${resolved}.js`;
        if (jsFile.startsWith(subDir) && fs.existsSync(jsFile)) return loadOne(jsFile);
      }
      return Module.prototype.require.call(mod, req);
    };
    mod._compile(fs.readFileSync(targetPath, "utf8"), targetPath);
    loaded.set(targetPath, mod.exports);
    return mod.exports;
  };
  return loadOne(filePath);
}

test("transfer job rclone RC requires Basic auth (401 unauthenticated, fetchRcStats authenticated)", { timeout: 20_000 }, async (t) => {
  const rcloneBin = findRclone();
  if (!rcloneBin) return t.skip("rclone is not available");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-rc-auth-"));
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
  const prevSyncToken = process.env.LUMEX_SYNC_TOKEN;
  const prevTmdbKey = process.env.TMDB_API_KEY;
  process.env.RCLONE_CONFIG = rcloneConf;
  process.env.LUMEX_SYNC_TOKEN = "super-secret-sync-token";
  process.env.TMDB_API_KEY = "super-secret-tmdb-key";

  let spawnedArgs = null;
  let spawnedEnv = null;
  let rcAddr = null;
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
      async remuxToStream({ fileHandle }, consume, options) {
        await consume(new Blob([await fileHandle.readFile()]).stream(), options.signal);
      },
    },
    "node:child_process": {
      ...childProcess,
      spawn(bin, args, opts) {
        spawnedArgs = [...args];
        spawnedEnv = opts?.env ? { ...opts.env } : null;
        const addrIdx = args.indexOf("--rc-addr");
        if (addrIdx >= 0) rcAddr = args[addrIdx + 1];

        // Disable server-side copies (including APFS clones) so the bandwidth
        // limit keeps this fixture alive long enough to probe its RC endpoint.
        const proc = childProcess.spawn(bin, [...args, "--disable", "Copy", "--bwlimit", "4K"], opts);
        rcStartedResolve();
        return proc;
      },
    },
  });

  t.after(() => {
    jobsMod.stopAllJobs();
    if (prevConf === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prevConf;
    if (prevSyncToken === undefined) delete process.env.LUMEX_SYNC_TOKEN;
    else process.env.LUMEX_SYNC_TOKEN = prevSyncToken;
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
  assert.equal(spawnedEnv.RCLONE_RC_USER, "lumex");
  assert.match(spawnedEnv.RCLONE_RC_PASS, /^[0-9a-f]{48}$/);
  assert.equal(spawnedEnv.LUMEX_SYNC_TOKEN, undefined);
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

  // Wait for throttled streaming upload to complete
  const donePromise = new Promise((resolve) => {
    jobsMod.setJobsChangeListener((active) => {
      if (active === 0) resolve();
    });
  });
  if ((await jobsMod.getMergedJobs())[jobId]?.status !== "done") {
    await donePromise;
  }
  jobsMod.setJobsChangeListener(null);

  const finalJobs = await jobsMod.getMergedJobs();
  assert.equal(finalJobs[jobId].status, "done", finalJobs[jobId].log);
  const uploaded = fs.readFileSync(path.join(destDir, "AuthCheck.mkv"));
  assert.equal(uploaded.equals(payload), true, "Uploaded file bytes must match source exactly");
});

test("packaged playback ignores development flags", (t) => {
  const hadFlag = process.argv.includes("--dev-playback");
  const hadDirectFlag = process.argv.includes("--direct-playback");
  if (!hadFlag) process.argv.push("--dev-playback");
  if (!hadDirectFlag) process.argv.push("--direct-playback");
  t.after(() => {
    if (!hadFlag) {
      const idx = process.argv.indexOf("--dev-playback");
      if (idx >= 0) process.argv.splice(idx, 1);
    }
    if (!hadDirectFlag) {
      const idx = process.argv.indexOf("--direct-playback");
      if (idx >= 0) process.argv.splice(idx, 1);
    }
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
});

test("packaged Windows builds use only bundled FFmpeg binaries and ignore PATH and env overrides", {
  skip: process.platform !== "win32" && "Windows packaged FFmpeg lookup test",
}, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-pkg-ffmpeg-"));
  const resDir = path.join(tmp, "resources");
  const binDir = path.join(resDir, "bin");
  const overrideDir = path.join(tmp, "override");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(overrideDir, { recursive: true });
  const bundledFfmpeg = path.join(binDir, "ffmpeg.exe");
  const bundledFfprobe = path.join(binDir, "ffprobe.exe");
  const overrideFfmpeg = path.join(overrideDir, "ffmpeg.exe");
  const overrideFfprobe = path.join(overrideDir, "ffprobe.exe");
  fs.writeFileSync(overrideFfmpeg, "");
  fs.writeFileSync(overrideFfprobe, "");

  const prevRes = process.resourcesPath;
  const prevFfmpeg = process.env.LUMEX_FFMPEG_BIN;
  const prevFfprobe = process.env.LUMEX_FFPROBE_BIN;
  const prevPath = process.env.PATH;
  t.after(() => {
    Object.defineProperty(process, "resourcesPath", { value: prevRes, configurable: true, writable: true });
    if (prevFfmpeg === undefined) delete process.env.LUMEX_FFMPEG_BIN; else process.env.LUMEX_FFMPEG_BIN = prevFfmpeg;
    if (prevFfprobe === undefined) delete process.env.LUMEX_FFPROBE_BIN; else process.env.LUMEX_FFPROBE_BIN = prevFfprobe;
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  Object.defineProperty(process, "resourcesPath", { value: resDir, configurable: true, writable: true });
  process.env.LUMEX_FFMPEG_BIN = overrideFfmpeg;
  process.env.LUMEX_FFPROBE_BIN = overrideFfprobe;
  process.env.PATH = `${overrideDir}${path.delimiter}${prevPath || ""}`;

  const packagedConfig = loadIsolatedModule(path.join(dist, "main/config.js"), {
    electron: { app: { isPackaged: true } },
  });
  assert.equal(packagedConfig.findFfmpeg(), null, "Must return null when bundled ffmpeg.exe is missing");
  assert.equal(packagedConfig.findFfprobe(), null, "Must return null when bundled ffprobe.exe is missing");

  fs.writeFileSync(bundledFfmpeg, "");
  fs.writeFileSync(bundledFfprobe, "");
  assert.equal(packagedConfig.findFfmpeg(), bundledFfmpeg, "Must resolve only bundled ffmpeg.exe");
  assert.equal(packagedConfig.findFfprobe(), bundledFfprobe, "Must resolve only bundled ffprobe.exe");

  const unpackagedConfig = loadIsolatedModule(path.join(dist, "main/config.js"), {
    electron: { app: { isPackaged: false } },
  });
  assert.equal(unpackagedConfig.findFfmpeg(), overrideFfmpeg, "Unpackaged builds still honor LUMEX_FFMPEG_BIN");
  assert.equal(unpackagedConfig.findFfprobe(), overrideFfprobe, "Unpackaged builds still honor LUMEX_FFPROBE_BIN");
});

test("rclone child process env strips LUMEX_SYNC_TOKEN, TMDB_API_KEY, and LUMEX_* secrets across rclone, jobs, and dlna", async (t) => {
  const secretVars = {
    LUMEX_SYNC_TOKEN: "secret-sync-token-abc",
    TMDB_API_KEY: "secret-tmdb-key-def",
    LUMEX_GH_TOKEN: "secret-gh-token-ghi",
    GH_TOKEN: "secret-gh-token-jkl",
    LUMEX_CUSTOM_SECRET: "secret-custom-mno",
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
    "./store": { getPlaybackCacheLimitGiB: () => 0 },
  });
  await rcloneMod.verifyRemoteFile("Movie.mkv");
  assert.equal(rcloneRunEnvs.length, 1);
  assertScrubbedEnv(rcloneRunEnvs[0], "rclone.ts runProcess");

  await rcloneMod.ensureStreamServer("Movie.mkv", 60);
  assert.equal(rcloneStreamEnvs.length, 1);
  assertScrubbedEnv(rcloneStreamEnvs[0], "rclone.ts ensureStreamServer");
  assert.equal(rcloneStreamEnvs[0].RCLONE_RC_USER, "lumex");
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
  dlnaMod.startDlnaServer("Lumex", () => {});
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
    "./remux": { async remuxToStream(_input, consume, options) { await consume(new Blob([MKV_HEADER]).stream(), options.signal); } },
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
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => true;
        proc.stdin = new (require("node:stream").Writable)({ write(_chunk, _encoding, callback) { callback(); } });
        proc.stdin.on("finish", () => proc.emit("close", 0));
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
  assert.equal(copyUrlCalls[0].env.RCLONE_RC_USER, "lumex");
  assert.match(copyUrlCalls[0].env.RCLONE_RC_PASS, /^[0-9a-f]{48}$/);
  assertScrubbedEnv(copyUrlCalls[0].env, "jobs.ts runCopyUrlJob");
});

test("local upload TOCTOU: swapping file on disk after FD open uploads original validated bytes and never unlinks swapped file on move", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-upload-toctou-"));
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
            try {
              // Keep the open original under a different name so Windows can
              // create the replacement without waiting for the handle to close.
              fs.renameSync(localPath, `${localPath}.original`);
              fs.writeFileSync(localPath, maliciousPayload);
            } catch (error) {
              await handle.close();
              throw error;
            }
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
        async remuxToStream({ fileHandle }, consume, options) {
          await consume(new Blob([await fileHandle.readFile()]).stream(), options.signal);
        },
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
          proc.stdin = new (require("node:stream").Writable)({
            write(chunk, _encoding, callback) { uploadedChunks.push(Buffer.from(chunk)); callback(); },
          });
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.kill = () => true;
          proc.stdin.on("finish", () => proc.emit("close", 0));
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
  assert.match(swappedCopy.spawnArgs[1], /\.lumex-ingest-[0-9a-f-]+\.partial$/);
  assert.equal(swappedCopy.spawnArgs.includes("--size"), false, "Remux output size is not the source size");
  assert.equal(swappedCopy.uploaded.equals(originalPayload), true, "Must upload original validated bytes from FD");
  assert.equal(swappedCopy.uploaded.includes("MZ_MALICIOUS"), false, "Must never upload swapped payload");

  // 2. Move with disk swap after FD open: uploads original bytes AND refuses to unlink the swapped file (dev/ino mismatch)
  const swappedMove = await runScenario({ move: true, swapAfterOpen: true });
  assert.equal(swappedMove.job.status, "done", swappedMove.job.log);
  assert.equal(swappedMove.uploaded.equals(originalPayload), true, "Must upload original validated bytes from FD");
  assert.equal(fs.existsSync(swappedMove.localPath), true, "Move must NOT unlink a file replaced with a different inode");
  assert.equal(fs.readFileSync(swappedMove.localPath).equals(maliciousPayload), true);

  // 3. Clean move without swap: uploads original bytes AND unlinks the exact uploaded file
  const cleanMove = await runScenario({ move: true, swapAfterOpen: false });
  assert.equal(cleanMove.job.status, "done", cleanMove.job.log);
  assert.equal(cleanMove.uploaded.equals(originalPayload), true);
  assert.equal(fs.existsSync(cleanMove.localPath), false, "Clean move must unlink the uploaded file");
});

test("Native ingest and on-demand Deep Clean publish verified output on an encrypted remote", { timeout: 90_000 }, async (t) => {
  const config = require(path.join(dist, "main/config.js"));
  const rcloneBin = config.findRclone();
  const ffmpegBin = config.findFfmpeg();
  const ffprobeBin = config.findFfprobe();
  const { windowsSandboxLauncherPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
  const hasSandbox = process.platform === "win32"
    ? fs.existsSync(windowsSandboxLauncherPath())
    : process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
  if (!rcloneBin || !ffmpegBin || !ffprobeBin || !hasSandbox) {
    if (process.env.LUMEX_REQUIRE_NATIVE_REMUX === "1") assert.fail("Native ingest tools required");
    return t.skip("Requires Windows or macOS, FFmpeg, rclone, and the native media sandbox");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-ingest-test-"));
  const encrypted = path.join(root, "encrypted");
  fs.mkdirSync(encrypted);
  const conf = path.join(root, "rclone.conf");
  const password = childProcess.execFileSync(rcloneBin, ["obscure", "test-ingest-password"], { encoding: "utf8" }).trim();
  fs.writeFileSync(conf, `[movies-crypt]\ntype = crypt\nremote = ${encrypted.replace(/\\/g, "/")}\npassword = ${password}\n`);
  const scopedConfig = {
    ...config,
    REMOTE: "movies-crypt:",
    getDataDir: () => root,
    isDirectPlayback: () => false,
    getResolvedBins: () => ({ rclone: rcloneBin, mpv: null, ffprobe: ffprobeBin }),
    createRcloneEnv: (extra) => config.createRcloneEnv({ ...extra, RCLONE_CONFIG: conf }),
  };
  const rclone = loadIsolatedModule(path.join(dist, "main/rclone.js"), {
    "./config": scopedConfig,
    "./store": { getPlaybackCacheLimitGiB: () => 0 },
  });
  t.after(() => {
    rclone.stopStreamServer();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("lumex-ingest-test-"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const markers = new Map();
  let urlBytes;
  let urlFilename = "From URL.mkv";
  let onStageVerified;
  const jobs = loadIsolatedModule(path.join(dist, "main/jobs.js"), {
    electron: { Notification: { isSupported: () => false } },
    "./tray": { resolveIconPath: () => null },
    "./config": scopedConfig,
    "./rclone": {
      ...rclone,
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
    "./media": { ...require(path.join(dist, "main/media.js")), scheduleProbe() {} },
    "./url-pipe": {
      openUrlForRamPipe: async () => ({
        filename: urlFilename,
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

  const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");
  const source = path.join(root, "Local source.mp4");
  childProcess.execFileSync(ffmpegBin, [
    "-hide_banner", "-loglevel", "error", "-i", DEV_VIDEO_FIXTURE,
    "-t", "2", "-vf", "fps=24,scale=320:240", "-an",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p", source,
  ], { windowsHide: true, timeout: 10_000 });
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
  assert.equal(fromUrl.sourceBytes, urlBytes.length, "Header source size survives streaming remux and publication");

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

  const deepCleaned = await waitForJob(jobs.enqueueCleanMovieJob(Path, true));
  assert.equal(deepCleaned.status, "done", deepCleaned.log);
  const replacement = (await rclone.verifyRemoteFile(Path)).info;
  assert.equal(markers.get(`${Path}|${replacement.Size}|${replacement.ModTime}`).sanitized.mode, "reencode");
  // Decode the replacement through the same VFS HTTP route used for playback.
  const decodeStreamUrl = async (url) => {
    const res = await fetch(url);
    assert.equal(res.status, 200, `Expected 200 from ${url}, got ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    const out = childProcess.spawnSync(ffmpegBin, [
      "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
      "-map", "0:v:0", "-c:v", "rawvideo", "-an", "-f", "null", "-",
    ], { input: data, windowsHide: true, timeout: 15_000, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
  };
  const replacementStream = await rclone.ensureStreamServer(Path);
  assert.equal(replacementStream.ok, true, replacementStream.error);
  await decodeStreamUrl(replacementStream.url);
  assert.deepEqual(list(), ["Test/From URL.mkv", "Test/Local source.mkv"]);
  const rawPath = "Test/Uncleaned.mkv";
  const rawSource = path.join(root, "Uncleaned.mkv");
  childProcess.execFileSync(ffmpegBin, ["-hide_banner", "-loglevel", "error", "-i", source, "-c", "copy", rawSource]);
  childProcess.execFileSync(rcloneBin, ["--config", conf, "copyto", rawSource, "movies-crypt:" + rawPath]);
  rclone.markStreamDirty(rawPath);
  const rawCleaned = await waitForJob(jobs.enqueueCleanMovieJob(rawPath, true));
  assert.equal(rawCleaned.status, "done", rawCleaned.log);
  const cleanedRawPath = "Test/Uncleaned.mkv";
  const rawReplacement = (await rclone.verifyRemoteFile(cleanedRawPath)).info;
  assert.equal(markers.get(`${cleanedRawPath}|${rawReplacement.Size}|${rawReplacement.ModTime}`).sanitized.mode, "reencode");
  const rawStream = await rclone.ensureStreamServer(cleanedRawPath);
  assert.equal(rawStream.ok, true, rawStream.error);
  await decodeStreamUrl(rawStream.url);
  assert.deepEqual(list(), ["Test/From URL.mkv", "Test/Local source.mkv", cleanedRawPath]);

  // Recreate durable on-disk crash states using real encrypted remote moves,
  // then invoke the production startup recovery entry point.
  const runRemote = (...args) => childProcess.execFileSync(rcloneBin, ["--config", conf, ...args],
    { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  const originalBytes = fs.readFileSync(rawSource);
  const cleanBytes = runRemote("cat", "movies-crypt:" + cleanedRawPath);
  const cleanLocal = path.join(root, "recovery-clean.mkv");
  fs.writeFileSync(cleanLocal, cleanBytes);
  const journalDir = path.join(root, ".lumex-clean-recovery");
  fs.mkdirSync(journalDir, { recursive: true });
  for (const publishedBeforeCrash of [false, true]) {
    const id = require("node:crypto").randomUUID();
    const original = "Recovery/Movie.mkv";
    const stage = `Recovery/.lumex-clean-${id}.stage.mkv`;
    const backup = `Recovery/.lumex-clean-${id}.backup`;
    runRemote("copyto", rawSource, "movies-crypt:" + original);
    runRemote("copyto", cleanLocal, "movies-crypt:" + stage);
    const old = (await rclone.verifyRemoteFile(original)).info;
    const staged = (await rclone.verifyRemoteFile(stage)).info;
    assert.ok(old && staged);
    const swap = {
      original, target: original, stage, backup,
      originalId: old.ID, stagedId: staged.ID,
      originalSize: old.Size, originalModTime: old.ModTime,
      stagedSize: staged.Size, stagedModTime: staged.ModTime,
      meta: { sanitized: { version: 1, mode: "reencode", cleanedAt: new Date().toISOString() } },
    };
    runRemote("moveto", "movies-crypt:" + original, "movies-crypt:" + backup);
    if (publishedBeforeCrash) runRemote("moveto", "movies-crypt:" + stage, "movies-crypt:" + original);
    const journal = path.join(journalDir, `${id}.json`);
    fs.writeFileSync(journal, JSON.stringify(swap));
    jobs.startCleanRecovery();
    const deadline = Date.now() + 10_000;
    while (fs.existsSync(journal) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(journal), false, "Startup recovery must finish and retire its journal");
    assert.deepEqual(runRemote("cat", "movies-crypt:" + original),
      publishedBeforeCrash ? cleanBytes : originalBytes, "Recovery must preserve the correct complete movie");
    assert.deepEqual(list().filter((name) => name.startsWith("Recovery/")), [original]);
    if (publishedBeforeCrash) {
      const info = (await rclone.verifyRemoteFile(original)).info;
      assert.equal(markers.get(`${original}|${info.Size}|${info.ModTime}`).sanitized.mode, "reencode");
    }
    runRemote("deletefile", "movies-crypt:" + original);
  }

  // Clean container is always applied on ingest (no Original opt-out), turning MP4 uploads into sanitized MKV.
  const cleanedLocal = path.join(root, "Cleaned Local.mp4");
  fs.copyFileSync(source, cleanedLocal);
  const cleanLocalJob = await waitForJob(jobs.enqueueUploadFilesJobs({ paths: [cleanedLocal], dest: "Cleaned", remux: false })[0]);
  assert.equal(cleanLocalJob.status, "done", cleanLocalJob.log);
  assert.equal(cleanLocalJob.filename, "Cleaned Local.mkv");
  const cleanLocalInfo = (await rclone.verifyRemoteFile("Cleaned/Cleaned Local.mkv")).info;
  assert.ok(cleanLocalInfo);
  assert.equal(markers.get(`Cleaned/Cleaned Local.mkv|${cleanLocalInfo.Size}|${cleanLocalInfo.ModTime}`).sanitized.mode, "remux");
  assert.deepEqual(runRemote("cat", "movies-crypt:Cleaned/Cleaned Local.mkv").subarray(0, 4), MKV_HEADER.subarray(0, 4));
  const faststartSource = path.join(root, "Cleaned URL.mp4");
  childProcess.execFileSync(ffmpegBin, [
    "-hide_banner", "-loglevel", "error", "-i", source, "-c", "copy", "-movflags", "+faststart", faststartSource,
  ], { windowsHide: true, timeout: 10_000 });
  urlFilename = "Cleaned URL.mp4";
  urlBytes = fs.readFileSync(faststartSource);
  const cleanUrlJob = await waitForJob(jobs.enqueueCopyUrlJob({ url: "https://example.test/movie.mp4", dest: "Cleaned", remux: false }));
  assert.equal(cleanUrlJob.status, "done", cleanUrlJob.log);
  assert.equal(cleanUrlJob.filename, "Cleaned URL.mkv");
  const cleanUrlInfo = (await rclone.verifyRemoteFile("Cleaned/Cleaned URL.mkv")).info;
  assert.ok(cleanUrlInfo);
  assert.equal(markers.get(`Cleaned/Cleaned URL.mkv|${cleanUrlInfo.Size}|${cleanUrlInfo.ModTime}`).sanitized.mode, "remux");
  assert.deepEqual(runRemote("cat", "movies-crypt:Cleaned/Cleaned URL.mkv").subarray(0, 4), MKV_HEADER.subarray(0, 4));

});

test("parseRcloneTransfer ignores Lumex internal temp files and keeps user CLI transfers", () => {
  const { isLumexTempPath } = require(path.join(dist, "main/store.js"));
  const jobs = loadIsolatedModule(path.join(dist, "main/jobs.js"), {
    electron: { Notification: class {} },
    "./config": {
      REMOTE: "movies-crypt:",
      createRcloneEnv: () => ({}),
      findFfmpeg: () => null,
      findFreePort: async () => 0,
      getDataDir: () => os.tmpdir(),
      getDeepCleanQueuePath: () => path.join(os.tmpdir(), "deep-clean-queue.json"),
      getResolvedBins: () => ({ rclone: null, ffprobe: null }),
      utcNowIso: () => new Date().toISOString(),
    },
    "./rclone": {
      ensureStreamServer: async () => false,
      fetchRcStats: async () => null,
      getStreamPid: () => null,
      markStreamDirty: () => {},
      normalizeSourceRemote: (r) => r,
      statSourceRemoteFile: async () => ({ status: "missing" }),
      verifyRemoteFile: async () => ({ status: "missing" }),
    },
    "./store": {
      getSanitizedDrivePaths: () => new Set(),
      isLumexTempPath,
      migrateMetaCachePath: () => {},
      renameLibraryItem: () => {},
      renameOverridePath: () => {},
      setMetaEntry: () => {},
      upsertLibraryItem: () => ({ Path: "", Size: 0, ModTime: "" }),
    },
    "./media": { parseFfprobeData: () => null, runFfprobe: async () => null, scheduleProbe: () => {} },
    "./cloud-sync": { renamePlayback: () => {} },
    "./player": { hasActivePlayers: () => false, renameActivePlayback: () => {} },
    "./tray": { resolveIconPath: () => "" },
    "./url-pipe": { openUrlForRamPipe: async () => { throw new Error("unused"); } },
    "./playback-bandwidth": { prioritizePlayback: () => {} },
    "./remux": { remuxToStream: async () => { throw new Error("unused"); } },
    "./remux-resources": { MAX_TRANSFER_WORKERS: 1 },
    "./diagnostic-log": { diagnosticLog: () => {} },
    "./folders": { setFolderMembership: () => {} },
    "./transfer-process": { setTransferProcessPaused: () => {} },
    "./drive-activity": { recordDriveCounter: () => {} },
    "./clean-swap": { finishCleanSwap: async () => false },
    "./deep-clean-queue": { createDeepCleanQueue: () => ({}), isCleanStageFor: () => false },
  });

  const ingestRoot = jobs.parseRcloneTransfer(
    31133,
    "rclone rcat movies-crypt:.lumex-ingest-7fdd34e6-521e-4b78-9d21-123456789abc.partial --rc --rc-addr 127.0.0.1:5572",
    null,
  );
  assert.equal(ingestRoot, null);

  const ingestSubdir = jobs.parseRcloneTransfer(
    31134,
    "rclone rcat movies-crypt:Movies/.lumex-ingest-7fdd34e6-521e-4b78-9d21-123456789abc.partial",
    null,
  );
  assert.equal(ingestSubdir, null);

  const cleanStage = jobs.parseRcloneTransfer(
    31135,
    "rclone.exe rcat 'movies-crypt:Sci-Fi\\.lumex-clean-7fdd34e6-521e-4b78-9d21-123456789abc.stage.mkv'",
    null,
  );
  assert.equal(cleanStage, null);

  const userTransfer = jobs.parseRcloneTransfer(
    42001,
    "rclone copy /tmp/Movie.mkv movies-crypt:Movies/",
    null,
  );
  assert.ok(userTransfer);
  assert.equal(userTransfer.id, "ext-42001");
  assert.equal(userTransfer.filename, "Movie.mkv");
  assert.equal(userTransfer.log, "rclone copy → movies-crypt:Movies/ · PID 42001");
});
