const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, "../dist");
const appRoot = path.resolve(__dirname, "..");

const {
  SANDBOX_EXEC_BIN,
  buildFfprobeSandboxProfile,
  buildPlayerSandboxProfile,
  canonicalizePath,
  createSanitizedEnv,
} = require(path.join(dist, "main/sandbox.js"));
const {
  nativeMacAssets,
  nativeMacPlayerPath,
  validateHelperMessage,
} = require(path.join(dist, "main/native-mac-player.js"));
const { parseFfprobeData, runFfprobe } = require(path.join(dist, "main/media.js"));

function findBin(name) {
  const candidates = [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    name,
  ];
  for (const cand of candidates) {
    const res = spawnSync(cand, ["-version"], { encoding: "utf8", windowsHide: true });
    if (res.status === 0) return cand;
  }
  return null;
}

test("GWatchPlayerHelper runs as a separate PID and fails with EPERM reading rclone.conf and .gwatch-sync.json", {
  skip: process.platform !== "darwin" && "macOS Seatbelt isolation test",
}, async (t) => {
  const helperBin = nativeMacPlayerPath();
  assert.ok(fs.existsSync(helperBin), `Expected built helper binary at ${helperBin}`);

  const socketDir = fs.mkdtempSync(path.join("/tmp", "gw-iso-sock-"));
  const tempDir = fs.mkdtempSync(path.join("/tmp", "gw-iso-home-"));
  fs.chmodSync(socketDir, 0o700);
  fs.chmodSync(tempDir, 0o700);
  const decoyDir = fs.mkdtempSync(path.join("/tmp", "gw-iso-secret-"));
  const decoyRclone = path.join(decoyDir, "rclone.conf");
  const decoySync = path.join(decoyDir, ".gwatch-sync.json");
  fs.writeFileSync(decoyRclone, "secret-rclone-config");
  fs.writeFileSync(decoySync, '{"token":"secret-sync-token"}');
  t.after(() => {
    fs.rmSync(socketDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(decoyDir, { recursive: true, force: true });
  });

  const profile = buildPlayerSandboxProfile({
    socketDir,
    tempDir,
    readOnlyDirs: [nativeMacAssets()],
    allowLoopbackTcp: true,
  });
  const env = createSanitizedEnv({ homeDir: tempDir, tmpDir: tempDir });

  const sensitiveTargets = [
    decoyRclone,
    decoySync,
    ...[
      path.join(os.homedir(), ".config", "rclone", "rclone.conf"),
      path.resolve(appRoot, "..", ".gwatch-sync.json"),
      path.join(os.homedir(), "Library", "Application Support", "GWatch", ".gwatch-sync.json"),
    ].filter((p) => fs.existsSync(p)),
  ];

  for (const target of sensitiveTargets) {
    const result = await new Promise((resolve, reject) => {
      const proc = spawn(SANDBOX_EXEC_BIN, ["-p", profile, helperBin, "--verify-sandbox-deny", target], {
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
      const childPid = proc.pid;
      let stdout = "";
      let stderr = "";
      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");
      proc.stdout.on("data", (d) => { stdout += d; });
      proc.stderr.on("data", (d) => { stderr += d; });
      proc.once("error", reject);
      proc.once("close", (code) => resolve({ code, pid: childPid, stdout: stdout.trim(), stderr: stderr.trim() }));
    });
    assert.equal(typeof result.pid, "number");
    assert.notEqual(result.pid, process.pid, "GWatchPlayerHelper must run in a separate PID");
    assert.equal(result.stdout, "EPERM", `Expected EPERM for ${target}, got stdout=${result.stdout} stderr=${result.stderr}`);
    assert.equal(result.code, 0);
  }

  // Verify the same player Seatbelt profile blocks external internet/LAN TCP while allowing loopback TCP.
  const netProbeScript = `
    const net = require("node:net");
    const checks = [["1.1.1.1", 80], ["192.168.1.1", 80], ["127.0.0.1", 1]];
    Promise.all(checks.map(([host, port]) => new Promise((resolve) => {
      const s = net.connect({ host, port });
      s.setTimeout(500);
      s.once("connect", () => { s.destroy(); resolve([host, "CONNECTED"]); });
      s.once("error", (err) => resolve([host, err.code]));
      s.once("timeout", () => { s.destroy(); resolve([host, "TIMEOUT"]); });
    }))).then((out) => console.log(JSON.stringify(out)));
  `;
  const netRes = spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, process.execPath, "-e", netProbeScript], {
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  assert.equal(netRes.status, 0, netRes.stderr);
  const netResults = Object.fromEntries(JSON.parse(netRes.stdout.trim()));
  assert.equal(netResults["1.1.1.1"], "EPERM", "External internet TCP must be blocked with EPERM");
  assert.equal(netResults["192.168.1.1"], "EPERM", "LAN TCP must be blocked with EPERM");
  assert.notEqual(netResults["127.0.0.1"], "EPERM", "Loopback TCP must be permitted for Drive proxy");
});

test("Sandboxed ffprobe blocks external network connections and reads outside the target file", {
  skip: process.platform !== "darwin" && "macOS Seatbelt isolation test",
}, async (t) => {
  const ffprobeBin = findBin("ffprobe");
  if (!ffprobeBin) return t.skip("ffprobe not installed");

  const fixtureVideo = path.join(appRoot, "fixtures", "development-60s.mp4");
  assert.ok(fs.existsSync(fixtureVideo), "Development video fixture must exist");

  const workDir = fs.mkdtempSync(path.join("/tmp", "gw-ffprobe-iso-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const targetFile = path.join(workDir, "allowed.mp4");
  const siblingSecret = path.join(workDir, "sibling-secret.txt");
  fs.copyFileSync(fixtureVideo, targetFile);
  fs.writeFileSync(siblingSecret, "TOP_SECRET_SIBLING_DATA");

  // 1. Local file probe succeeds under Seatbelt
  const localOut = await runFfprobe(ffprobeBin, targetFile, 15_000);
  assert.ok(localOut, "Sandboxed local ffprobe should succeed on allowed target file");
  const localMeta = parseFfprobeData(JSON.parse(localOut));
  assert.equal(localMeta.vcodec, "H.264");
  assert.ok(localMeta.duration >= 55);

  // 2. Remote loopback stream probe succeeds via stdin pipe (ffprobe has zero network access)
  let requestsSeen = 0;
  const server = http.createServer((req, res) => {
    requestsSeen++;
    const size = fs.statSync(targetFile).size;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    res.writeHead(m ? 206 : 200, {
      "Content-Type": "video/mp4",
      "Content-Length": end - start + 1,
      ...(m ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    const stream = fs.createReadStream(targetFile, { start, end });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const loopbackUrl = `http://127.0.0.1:${server.address().port}/allowed.mp4`;
  const remoteOut = await runFfprobe(ffprobeBin, loopbackUrl, 15_000, "allowed.mp4");
  assert.ok(remoteOut, "Sandboxed stdin-piped remote ffprobe should succeed");
  assert.equal(parseFfprobeData(JSON.parse(remoteOut)).vcodec, "H.264");
  assert.equal(requestsSeen, 1, "Main process should stream once to stdin; ffprobe opens no sockets");

  // 3. External non-loopback URL is refused before spawn
  assert.equal(await runFfprobe(ffprobeBin, "http://1.1.1.1/evil.mp4", 5_000, "evil.mp4"), null);

  // 4. Kernel Seatbelt enforcement on ffprobe profile: denies external & loopback TCP and sibling/home reads
  const profile = buildFfprobeSandboxProfile({ ffprobeBin, localFilePath: targetFile });
  const env = createSanitizedEnv();
  const canonTarget = canonicalizePath(targetFile);
  const canonSibling = canonicalizePath(siblingSecret);
  const rcloneConf = path.join(os.homedir(), ".config", "rclone", "rclone.conf");
  const probeCheck = `
    const fs = require("node:fs");
    const net = require("node:net");
    const out = {};
    for (const [label, p] of [
      ["target", ${JSON.stringify(canonTarget)}],
      ["sibling", ${JSON.stringify(canonSibling)}],
      ["rcloneConf", ${JSON.stringify(rcloneConf)}],
    ]) {
      try { fs.readFileSync(p); out[label] = "ALLOWED"; }
      catch (err) { out[label] = err.code; }
    }
    Promise.all([["1.1.1.1", 80], ["127.0.0.1", ${server.address().port}]].map(([host, port]) => new Promise((resolve) => {
      const s = net.connect({ host, port });
      s.setTimeout(500);
      s.once("connect", () => { s.destroy(); resolve([host, "CONNECTED"]); });
      s.once("error", (err) => resolve([host, err.code]));
      s.once("timeout", () => { s.destroy(); resolve([host, "TIMEOUT"]); });
    }))).then((netPairs) => {
      out.net = Object.fromEntries(netPairs);
      console.log(JSON.stringify(out));
    });
  `;
  const checkRes = spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, process.execPath, "-e", probeCheck], {
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  assert.equal(checkRes.status, 0, checkRes.stderr);
  const parsed = JSON.parse(checkRes.stdout.trim());
  assert.equal(parsed.target, "ALLOWED", "Exact canonicalized target file must be readable");
  assert.equal(parsed.sibling, "EPERM", "Sibling file outside target literal must fail with EPERM");
  assert.equal(parsed.rcloneConf, "EPERM", "Home directory rclone.conf must fail with EPERM");
  assert.equal(parsed.net["1.1.1.1"], "EPERM", "External network must fail with EPERM");
  assert.equal(parsed.net["127.0.0.1"], "EPERM", "Even loopback network must fail with EPERM inside ffprobe sandbox");
});

test("Loopback proxy rejects non-loopback Host headers with 403 (DNS-rebinding defense)", async (t) => {
  const rcloneBin = spawnSync("rclone", ["version"], { encoding: "utf8", windowsHide: true }).status === 0 ? "rclone" : null;
  if (!rcloneBin) return t.skip("rclone is not available");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gw-host-check-"));
  const testConf = path.join(tmp, "rclone.conf");
  fs.writeFileSync(testConf, "[movies-crypt]\ntype = local\n");

  const prevConf = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = testConf;
  delete require.cache[require.resolve(path.join(dist, "main/rclone.js"))];
  const rcloneMod = require(path.join(dist, "main/rclone.js"));

  t.after(() => {
    rcloneMod.stopStreamServer();
    if (prevConf === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prevConf;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ensured = await rcloneMod.ensureStreamServer("movie.mkv", 60);
  assert.equal(ensured.ok, true, ensured.error);
  const parsed = new URL(ensured.url);
  const port = Number(parsed.port);

  const sendWithHost = (hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: parsed.pathname,
      method: "HEAD",
      headers: hostHeader === null ? {} : { Host: hostHeader },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });

  assert.equal(await sendWithHost("evil.example.com"), 403);
  assert.equal(await sendWithHost(`evil.example.com:${port}`), 403);
  assert.equal(await sendWithHost("127.0.0.1:1"), 403);
  assert.equal(await sendWithHost("127.0.0.1"), 403);
  assert.equal(await sendWithHost("localhost"), 403);
  assert.equal(await sendWithHost(`[::1]:${port}`), 403);
  // Valid Host headers pass the Host check (reaches token lookup / backend instead of 403)
  assert.notEqual(await sendWithHost(`127.0.0.1:${port}`), 403);
  assert.notEqual(await sendWithHost(`localhost:${port}`), 403);
});

test("Child process env strips GWATCH_SYNC_TOKEN and all parent secrets across helper, mpv, and ffprobe", async (t) => {
  const secretVars = {
    GWATCH_SYNC_TOKEN: "secret-sync-token-123",
    RCLONE_CONFIG_PASS: "secret-rclone-pass-456",
    RCLONE_RC_PASS: "secret-rc-pass-789",
    AWS_SECRET_ACCESS_KEY: "secret-aws-key",
    TMDB_API_KEY: "secret-tmdb-key",
  };
  const savedEnv = {};
  for (const [k, v] of Object.entries(secretVars)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // 1. Direct sanitized env check
  const sanitized = createSanitizedEnv({ homeDir: "/tmp/isolated-home", tmpDir: "/tmp/isolated-home" });
  for (const key of Object.keys(secretVars)) {
    assert.equal(sanitized[key], undefined, `Sanitized env must not contain ${key}`);
  }
  assert.equal(sanitized.HOME, "/tmp/isolated-home");
  assert.equal(sanitized.TMPDIR, "/tmp/isolated-home");

  // 2. External mpv spawn env check
  const mpvEnvs = [];
  const playerFile = path.join(dist, "main/player.js");
  const playerMod = new Module(playerFile, module);
  playerMod.filename = playerFile;
  playerMod.paths = Module._nodeModulePaths(path.dirname(playerFile));
  const playerMocks = {
    child_process: {
      spawn(_bin, _args, opts) {
        mpvEnvs.push(opts.env);
        const proc = new EventEmitter();
        proc.pid = 424242;
        proc.exitCode = null;
        proc.signalCode = null;
        proc.killed = false;
        proc.unref = () => {};
        proc.kill = () => { proc.killed = true; proc.exitCode = 0; proc.emit("exit", 0); return true; };
        setImmediate(() => proc.emit("spawn"));
        return proc;
      },
    },
    "./config": { getResolvedBins: () => ({ mpv: "/opt/homebrew/bin/mpv" }) },
    "./cloud-sync": { getProgress: () => null, recordPlayback: () => "s", savePlaybackProgress() {} },
    "./playback-ipc": { observePlayback: () => () => {} },
    "./native-mac-player": {
      NativePlayerSession: class {},
      usesNativeMacPlayer: () => false,
      nativeMacPlayerPath: () => "",
    },
  };
  playerMod.require = (req) => req in playerMocks ? playerMocks[req] : Module.prototype.require.call(playerMod, req);
  playerMod._compile(fs.readFileSync(playerFile, "utf8"), playerFile);
  const launched = await playerMod.exports.launchPlayer("http://127.0.0.1:50000/stream/tok/m.mp4", "m.mp4", "Movie");
  assert.equal(launched.ok, true);
  playerMod.exports.stopAllPlayers();
  assert.equal(mpvEnvs.length, 1);
  for (const key of Object.keys(secretVars)) {
    assert.equal(mpvEnvs[0][key], undefined, `mpv child env must not contain ${key}`);
  }
  assert.notEqual(mpvEnvs[0].HOME, os.homedir(), "mpv HOME must point to an isolated temp dir");

  // 3. ffprobe spawn env check
  const ffprobeEnvs = [];
  const tmpFile = path.join(os.tmpdir(), `gw-env-probe-${process.pid}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex"));
  t.after(() => fs.rmSync(tmpFile, { force: true }));
  const mediaFile = path.join(dist, "main/media.js");
  const mediaMod = new Module(mediaFile, module);
  mediaMod.filename = mediaFile;
  mediaMod.paths = Module._nodeModulePaths(path.dirname(mediaFile));
  const mediaMocks = {
    "./config": { getResolvedBins: () => ({ ffprobe: "/opt/homebrew/bin/ffprobe" }) },
    "./rclone": { setActiveProbesChecker() {} },
    "./store": {},
    "./cloud-sync": {},
    child_process: {
      spawn(_bin, _args, opts) {
        ffprobeEnvs.push(opts.env);
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.kill = () => true;
        queueMicrotask(() => {
          proc.stdout.emit("data", Buffer.from('{"streams":[],"format":{}}'));
          proc.emit("close", 0);
        });
        return proc;
      },
    },
  };
  mediaMod.require = (req) => req in mediaMocks ? mediaMocks[req] : Module.prototype.require.call(mediaMod, req);
  mediaMod._compile(fs.readFileSync(mediaFile, "utf8"), mediaFile);
  await mediaMod.exports.probeUploadSource(tmpFile);
  assert.equal(ffprobeEnvs.length, 1);
  for (const key of Object.keys(secretVars)) {
    assert.equal(ffprobeEnvs[0][key], undefined, `ffprobe child env must not contain ${key}`);
  }
});

test("validateHelperMessage treats incoming helper IPC payloads as untrusted data", () => {
  // Valid messages
  assert.deepEqual(validateHelperMessage('{"jsonrpc":"2.0","method":"ready","params":{"pid":1234}}'), { kind: "ready", pid: 1234 });
  assert.deepEqual(validateHelperMessage('{"jsonrpc":"2.0","method":"event","params":{"type":"file-loaded"}}'), { kind: "event", type: "file-loaded" });
  assert.deepEqual(validateHelperMessage('{"jsonrpc":"2.0","method":"event","params":{"type":"end-file","reason":"eof"}}'), { kind: "event", type: "end-file", reason: "eof" });
  assert.deepEqual(
    validateHelperMessage('{"jsonrpc":"2.0","method":"status","params":{"positionSec":12.5,"durationSec":120,"paused":false,"audioTrack":"1","subtitleTrack":"no"}}'),
    { kind: "status", status: { positionSec: 12.5, durationSec: 120, paused: false, audioTrack: "1", subtitleTrack: "no" } }
  );
  assert.deepEqual(
    validateHelperMessage('{"jsonrpc":"2.0","id":7,"result":{"ok":true}}'),
    { kind: "response", id: 7, result: { ok: true } }
  );

  // Untrusted / malicious / malformed messages must be rejected
  assert.equal(validateHelperMessage(""), null);
  assert.equal(validateHelperMessage("{invalid json"), null);
  assert.equal(validateHelperMessage('{"jsonrpc":"1.0","method":"ready","params":{"pid":1}}'), null);
  assert.equal(validateHelperMessage('{"jsonrpc":"2.0","method":"exec","params":{"cmd":"rm -rf /"}}'), null);
  assert.equal(validateHelperMessage('{"jsonrpc":"2.0","method":"ready","params":{"pid":-5}}'), null);
  assert.equal(validateHelperMessage('{"jsonrpc":"2.0","method":"status","params":{"__proto__":{"polluted":true}}}'), null);
  assert.equal(validateHelperMessage('{"jsonrpc":"2.0","method":"status","params":{"constructor":{"prototype":{}}}}'), null);
  assert.equal(validateHelperMessage('{"jsonrpc":"2.0","id":"evil","result":{"ok":true}}'), null);
  assert.equal(validateHelperMessage("x".repeat(300 * 1024)), null);
});

test("Seatbelt pins loopback TCP to the exact proxy port and blocks other localhost ports", {
  skip: process.platform !== "darwin" && "macOS Seatbelt isolation test",
}, async (t) => {
  const socketDir = fs.mkdtempSync(path.join("/tmp", "gw-pin-sock-"));
  const tempDir = fs.mkdtempSync(path.join("/tmp", "gw-pin-home-"));
  fs.chmodSync(socketDir, 0o700);
  fs.chmodSync(tempDir, 0o700);
  t.after(() => {
    fs.rmSync(socketDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const allowedPort = 45678;
  const blockedPort = 45679;
  const profile = buildPlayerSandboxProfile({
    socketDir,
    tempDir,
    readOnlyDirs: [nativeMacAssets()],
    allowLoopbackTcp: true,
    loopbackPort: allowedPort,
  });
  assert.match(profile, new RegExp(`\\(remote tcp "localhost:${allowedPort}"\\)`));
  assert.ok(!profile.includes("(allow mach-lookup)"), "Player Seatbelt profile must not grant wildcard mach-lookup");
  assert.ok(!profile.includes("com.apple.pasteboard"), "Player Seatbelt profile must not allow clipboard Mach access");
  assert.ok(!profile.includes("com.apple.SecurityServer"), "Player Seatbelt profile must not allow Keychain Mach access");

  const env = createSanitizedEnv({ homeDir: tempDir, tmpDir: tempDir });
  const script = `
    const net = require("node:net");
    Promise.all([${allowedPort}, ${blockedPort}].map((port) => new Promise((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port });
      s.setTimeout(500);
      s.once("connect", () => { s.destroy(); resolve([port, "CONNECTED"]); });
      s.once("error", (err) => resolve([port, err.code]));
      s.once("timeout", () => { s.destroy(); resolve([port, "TIMEOUT"]); });
    }))).then((out) => console.log(JSON.stringify(out)));
  `;
  const res = spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, process.execPath, "-e", script], {
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const results = Object.fromEntries(JSON.parse(res.stdout.trim()));
  assert.notEqual(results[allowedPort], "EPERM", "Pinned proxy port must be reachable");
  assert.equal(results[blockedPort], "EPERM", "Unrelated localhost port must be blocked with EPERM");
});

test("External mpv keeps loopback stream tokens out of process argv and loads via IPC", async (t) => {
  const spawnedArgs = [];
  const sentCommands = [];
  const playerFile = path.join(dist, "main/player.js");
  const playerMod = new Module(playerFile, module);
  playerMod.filename = playerFile;
  playerMod.paths = Module._nodeModulePaths(path.dirname(playerFile));
  const mocks = {
    child_process: {
      spawn(_bin, args) {
        spawnedArgs.push(args);
        const proc = new EventEmitter();
        proc.pid = 515151;
        proc.exitCode = null;
        proc.signalCode = null;
        proc.killed = false;
        proc.unref = () => {};
        proc.kill = () => { proc.killed = true; proc.exitCode = 0; proc.emit("exit", 0); return true; };
        setImmediate(() => proc.emit("spawn"));
        return proc;
      },
    },
    "./config": { getResolvedBins: () => ({ mpv: "/opt/homebrew/bin/mpv" }) },
    "./cloud-sync": { getProgress: () => null, recordPlayback: () => "s", savePlaybackProgress() {} },
    "./playback-ipc": {
      observePlayback: (_sock, callbacks) => {
        queueMicrotask(() => callbacks.ready?.());
        return () => {};
      },
    },
    "./mpv-command": {
      sendMpvCommand: async (_sock, command) => {
        sentCommands.push(command);
      },
    },
    "./native-mac-player": {
      NativePlayerSession: class {},
      usesNativeMacPlayer: () => false,
      nativeMacPlayerPath: () => "",
    },
  };
  playerMod.require = (req) => (req in mocks ? mocks[req] : Module.prototype.require.call(playerMod, req));
  playerMod._compile(fs.readFileSync(playerFile, "utf8"), playerFile);
  t.after(() => playerMod.exports.stopAllPlayers());

  const tokenUrl = "http://127.0.0.1:43210/stream/secretToken123456/Movie.mkv";
  const launched = await playerMod.exports.launchPlayer(tokenUrl, "Movie.mkv", "Movie");
  assert.equal(launched.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawnedArgs.length, 1);
  assert.ok(!spawnedArgs[0].some((arg) => arg.includes("secretToken123456")), "Stream token must not appear in external mpv argv");
  assert.deepEqual(sentCommands[0], ["loadfile", tokenUrl, "replace"]);
});

test("Renderer URL allowlist, diagnostic log permissions, DLNA LAN selection, sync sanitization, and gplay CLI flags", async (t) => {
  // 1. Arbitrary file:// navigation / frame URL rejection
  const ipcFile = path.join(dist, "main/ipc.js");
  const ipcMod = new Module(ipcFile, module);
  ipcMod.filename = ipcFile;
  ipcMod.paths = Module._nodeModulePaths(path.dirname(ipcFile));
  const registered = new Map();
  const ipcMocks = {
    electron: {
      app: { getVersion: () => "1.0.0", isPackaged: false, getPath: () => os.tmpdir() },
      ipcMain: { handle: (ch, fn) => registered.set(ch, fn) },
      clipboard: {}, dialog: {}, shell: {},
    },
    "./updater": {},
    "./tray": {},
    "./dlna": {
      getDlnaState: () => ({ status: "stopped", name: "GWatch" }),
      getDlnaSettings: () => ({ name: "GWatch", requireApproval: true, cleanedOnly: false, idleTimeoutMinutes: 30, allowedIps: [], blockedIps: [] }),
      updateDlnaSettings: () => ({ name: "GWatch", requireApproval: true, cleanedOnly: false, idleTimeoutMinutes: 30, allowedIps: [], blockedIps: [] }),
      respondDlnaDevice: () => ({ status: "stopped", name: "GWatch" }),
      startDlnaServer() {},
      stopDlnaServer() {},
    },
    "./jobs": {},
    "./player": {},
    "./rclone": { setActiveProbesChecker() {} },
    "./media": {},
    "./cloud-sync": {},
    "./folders": {},
    "./hdr": {},
    "./hdr-prompt": {},
    "./native-mac-player": {},
  };
  ipcMod.require = (req) => (req in ipcMocks ? ipcMocks[req] : Module.prototype.require.call(ipcMod, req));
  ipcMod._compile(fs.readFileSync(ipcFile, "utf8"), ipcFile);
  const { isAllowedRendererUrl, registerIpcHandlers } = ipcMod.exports;
  const rendererHtml = path.join(dist, "renderer", "index.html");
  const { pathToFileURL } = require("node:url");
  assert.equal(isAllowedRendererUrl(pathToFileURL(rendererHtml).href, rendererHtml), true);
  assert.equal(isAllowedRendererUrl("file:///tmp/evil.html", rendererHtml), false);
  assert.equal(isAllowedRendererUrl("https://evil.example/index.html", rendererHtml), false);
  assert.equal(isAllowedRendererUrl("javascript:alert(1)", rendererHtml), false);
  const fakeMainFrame = { url: "file:///tmp/evil.html" };
  const fakeWebContents = { mainFrame: fakeMainFrame };
  registerIpcHandlers(() => ({ isDestroyed: () => false, webContents: fakeWebContents }), () => {});
  const getAppInfo = registered.get("gwatch:getAppInfo");
  await assert.rejects(
    () => getAppInfo({ sender: fakeWebContents, senderFrame: fakeMainFrame }),
    /Untrusted IPC sender/,
  );

  // 2. Diagnostic log lives under data dir with 0700/0600 permissions and scrubs stream tokens
  const diag = require(path.join(dist, "main/diagnostic-log.js"));
  assert.equal(diag.scrubDiagnosticText("GET http://127.0.0.1:9999/stream/abcDEF123_45/Movie.mkv"), "GET http://127.0.0.1:9999/stream/[REDACTED]/Movie.mkv");
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gw-diag-test-"));
  const cfg = require(path.join(dist, "main/config.js"));
  const origGetDataDir = cfg.getDataDir;
  cfg.getDataDir = () => tmpData;
  t.after(() => {
    cfg.getDataDir = origGetDataDir;
    fs.rmSync(tmpData, { recursive: true, force: true });
  });
  diag.diagnosticLog("app", "line with /stream/tok987654/Movie.mkv");
  const logDir = diag.getDiagnosticDirectory();
  const logFile = path.join(logDir, "app.log");
  assert.equal(logDir, path.join(tmpData, "diagnostics"));
  assert.ok(!fs.readFileSync(logFile, "utf8").includes("tok987654"));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(logDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
  }

  // 3. DLNA selects private RFC 1918 LAN IPv4 and excludes VPN/tunnel/public interfaces
  const { selectPrivateLanAddress } = require(path.join(dist, "main/dlna.js"));
  assert.equal(
    selectPrivateLanAddress({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      utun3: [{ address: "10.8.0.2", family: "IPv4", internal: false }],
      en0: [{ address: "192.168.1.42", family: "IPv4", internal: false }],
    }),
    "192.168.1.42",
  );
  assert.equal(
    selectPrivateLanAddress({
      utun0: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
      en0: [{ address: "203.0.113.10", family: "IPv4", internal: false }],
    }),
    null,
  );

  // 4. applySharedState rejects prototype-pollution keys and javascript: poster URLs
  const store = require(path.join(dist, "main/store.js"));
  store.applySharedState({
    overrides: JSON.parse('{"__proto__":{"polluted":true},"Movie.mkv":{"title":"Safe","poster":"javascript:alert(1)"}}'),
    posters: JSON.parse('{"constructor":{"posterUrl":"https://evil.example/x.jpg"},"movie|2024":{"posterUrl":"javascript:alert(1)"}}'),
  });
  assert.equal(({}).polluted, undefined);
  assert.equal(store.getOverride("Movie.mkv")?.poster, undefined);
  assert.equal(store.getPosterEntry("movie|2024")?.posterUrl, null);

  // 5. CLI gplay scripts enforce all 8 MPV_SAFETY_ARGS
  const requiredFlags = [
    "--config=no", "--load-scripts=no", "--ytdl=no", "--access-references=no",
    "--load-unsafe-playlists=no", "--sub-auto=no", "--audio-file-auto=no", "--cover-art-auto=no",
  ];
  for (const scriptPath of [
    path.resolve(appRoot, "../macos/bin/gplay"),
    path.resolve(appRoot, "../windows/bin/gplay.ps1"),
  ]) {
    const content = fs.readFileSync(scriptPath, "utf8");
    for (const flag of requiredFlags) {
      assert.ok(content.includes(flag), `${path.basename(scriptPath)} missing ${flag}`);
    }
  }
});
