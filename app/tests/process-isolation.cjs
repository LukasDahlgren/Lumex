const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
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
const { prepareWindowsMediaSandbox, windowsSandboxLauncherPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
const { protectWindowsPrivatePath, protectWindowsStartupPaths } = require(path.join(dist, "main/windows-private-paths.js"));

test("Windows playback uses sandboxed mpv for local and seekable HTTP movies in one process", {
  skip: process.platform !== "win32" && "Windows production playback test",
  timeout: 25_000,
}, async (t) => {
  const tool = process.env.GWATCH_TEST_MPV || path.join(appRoot, "resources-bin", "mpv.exe");
  if (!fs.existsSync(tool)) return t.skip("Requires a standard Windows mpv build");
  t.diagnostic(`mpv: ${fs.realpathSync(tool)}`);
  const windowsPlayer = require(path.join(dist, "main/windows-player.js"));
  const fixture = path.join(appRoot, "fixtures", "development-60s.mp4");
  const size = fs.statSync(fixture).size;
  const launches = [];
  let playerArgs;
  const filename = path.join(dist, "main/player.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    "./windows-player": {
      ...windowsPlayer,
      launchWindowsPlayer(bin, args, controls) {
        playerArgs = args;
        const session = windowsPlayer.launchWindowsPlayer(bin,
          ["--vo=null", "--ao=null", "--cache=no", "--demuxer-max-back-bytes=0", ...args], controls);
        launches.push(session);
        return session;
      },
    },
    "./config": { getResolvedBins: () => ({ mpv: tool }) },
    "./cloud-sync": { getProgress: () => null, recordPlayback: () => "s", savePlaybackProgress() {} },
    "./player-focus": { focusPlayerWindow() {} },
  };
  instance.require = (id) => id in mocks ? mocks[id] : Module.prototype.require.call(instance, id);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const player = instance.exports;
  const ranges = [];
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    if (!match || req.url !== "/stream/testToken/remote.mp4") {
      res.writeHead(400).end();
      return;
    }
    const start = Number(match[1]);
    ranges.push(start);
    res.writeHead(206, { "Content-Range": `bytes ${start}-${size - 1}/${size}`, "Content-Length": size - start });
    const file = fs.createReadStream(fixture, { start });
    res.on("close", () => file.destroy());
    file.pipe(res);
  });
  t.after(() => {
    player.stopAllPlayers();
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/stream/testToken/remote.mp4`;
  const until = async (condition, label) => {
    const deadline = Date.now() + 5000;
    while (!await condition()) {
      if (Date.now() > deadline) assert.fail(`${label}: ${JSON.stringify(player.getActivePlayback())}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  assert.equal(launches.length, 0);
  assert.deepEqual(ranges, []);
  const local = await player.launchPlayer(fixture, "local.mp4", "Local");
  assert.equal(local.ok, true, local.error);
  assert.ok(local.pid > 0);
  assert.notEqual(local.pid, launches[0].proc.pid);
  await until(() => player.getActivePlayback()[0]?.controllable, "Local source did not load");
  assert.deepEqual(ranges, []);
  assert.ok(!playerArgs.includes(fixture));
  const remote = await player.launchPlayer(url, "remote.mp4", "Remote");
  assert.equal(remote.ok, true, remote.error);
  assert.equal(remote.pid, local.pid);
  assert.equal(launches.length, 1);
  await until(() => player.getActivePlayback()[0]?.controllable && ranges.length, "HTTP source did not load");
  const [active] = player.getActivePlayback();
  assert.equal(active.path, "remote.mp4");
  const remoteSource = (await launches[0].ipc.command(["get_property", "path"])).data;
  assert.match(remoteSource, /^gwatch:\/\/\d+$/);
  assert.equal((await player.controlPlayback(active.id, "seek", 42)).ok, true);
  await until(
    () => (player.getActivePlayback()[0]?.positionSec ?? 0) >= 41 && ranges.some((offset) => offset > 0),
    "HTTP seek did not finish with a nonzero range request",
  );
  const again = await player.launchPlayer(fixture, "local.mp4", "Local");
  assert.equal(again.pid, local.pid);
  await until(() => player.getActivePlayback()[0]?.controllable, "Local source did not reload");
  const requestCount = ranges.length;
  let rejectedSource = false;
  launches[0].ipc.on("event", (event) => {
    if (event.event === "end-file" && event.reason === "error") rejectedSource = true;
  });
  await launches[0].ipc.command(["loadfile", remoteSource, "replace"]);
  await until(() => rejectedSource, "mpv reopened a revoked source");
  assert.equal(ranges.length, requestCount);
  const launcherClosed = once(launches[0].proc, "close");
  player.stopAllPlayers();
  await launcherClosed;
  await until(() => {
    try { process.kill(local.pid, 0); return false; }
    catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
  }, "The sandboxed mpv survived its launcher");
});

test("Windows private ACLs replace explicit grants and protect replacement config files", {
  skip: process.platform !== "win32" && "Windows NTFS ACL test",
}, (t) => {
  const launcher = path.join(appRoot, "resources-bin", "GWatchMediaSandbox.exe");
  if (!fs.existsSync(launcher) && !process.execArgv.includes("--test-name-pattern=Windows")) {
    return t.skip("Build the native launcher with npm run test:win-sandbox");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-acl-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const appData = path.join(temp, "app data");
  const data = path.join(temp, "GWatch");
  const configDir = path.join(appData, "rclone");
  const config = path.join(configDir, "rclone.conf");
  const credentials = path.join(data, ".gwatch-sync.json");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(data);
  fs.writeFileSync(config, "test rclone configuration");
  fs.writeFileSync(credentials, "{}");

  function aclCommand(targets, body) {
    const script = `$ErrorActionPreference = 'Stop'
      $ProgressPreference = 'SilentlyContinue'
      Import-Module Microsoft.PowerShell.Security
      $targets = ConvertFrom-Json $env:GWATCH_TEST_ACL_TARGETS
      ${body}`;
    const windowsPowerShell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0");
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => name.toLowerCase() !== "psmodulepath"));
    return execFileSync(path.join(windowsPowerShell, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...env, PSModulePath: path.join(windowsPowerShell, "Modules"), GWATCH_TEST_ACL_TARGETS: JSON.stringify(targets) },
      windowsHide: true, encoding: "utf8", timeout: 15_000,
    });
  }

  const startupTargets = [data, credentials, configDir, config];
  aclCommand(startupTargets, `
    foreach ($target in $targets) {
      $acl = Get-Acl -LiteralPath $target
      $everyone = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($everyone, 'Read', 'Allow')
      $acl.AddAccessRule($rule)
      Set-Acl -LiteralPath $target -AclObject $acl
    }`);

  protectWindowsStartupPaths(data, appData);
  protectWindowsStartupPaths(data, appData);
  const hardLink = path.join(temp, "linked.conf");
  fs.linkSync(config, hardLink);
  assert.throws(() => protectWindowsPrivatePath(hardLink, "file"), /Windows ACL protection failed/);
  fs.rmSync(hardLink);
  const diagnostics = path.join(data, "diagnostics");
  fs.mkdirSync(diagnostics);
  protectWindowsPrivatePath(diagnostics, "directory");
  const cachedMovie = path.join(temp, "dev-playback");
  fs.mkdirSync(cachedMovie);
  protectWindowsPrivatePath(cachedMovie, "directory");
  const replacement = path.join(configDir, "replacement.tmp");
  fs.writeFileSync(replacement, "updated rclone configuration");
  fs.renameSync(replacement, config);
  const result = JSON.parse(aclCommand([...startupTargets, diagnostics, cachedMovie], `
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $paths = @(foreach ($target in $targets) {
      $acl = Get-Acl -LiteralPath $target
      $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
      @{ protected = $acl.AreAccessRulesProtected
         sids = @($rules | ForEach-Object { $_.IdentityReference.Value })
         fullControl = @($rules | Where-Object { $_.FileSystemRights -ne 'FullControl' -or $_.AccessControlType -ne 'Allow' }).Count -eq 0 }
    })
    @{ user = $currentUser; paths = $paths } | ConvertTo-Json -Compress -Depth 4`));
  assert.deepEqual(result.paths.map((entry) => entry.protected), [true, true, true, false, true, true]);
  for (const entry of result.paths) {
    assert.deepEqual(entry.sids.sort(), [result.user, "S-1-5-18"].sort());
    assert.equal(entry.fullControl, true);
  }
  assert.equal(fs.readFileSync(config, "utf8"), "updated rclone configuration");
});

test("Windows media AppContainers block private files, child processes, and network", {
  skip: process.platform !== "win32" && "Windows AppContainer isolation test",
}, async (t) => {
  const tool = path.join(appRoot, "release-native", "GWatchSandboxCheck.exe");
  if (!fs.existsSync(tool) && !process.execArgv.includes("--test-name-pattern=Windows")) {
    return t.skip("Build the native test with npm run test:win-sandbox");
  }
  assert.ok(fs.existsSync(tool), "Windows sandbox test native fixture must exist");
  const userDir = fs.mkdtempSync(path.join(os.homedir(), "gwatch-isolation-test-"));
  const configDir = fs.mkdtempSync(path.join(process.env.APPDATA, "gwatch-isolation-test-"));
  t.after(() => {
    for (const dir of [userDir, configDir]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const decoy = path.join(userDir, "private.txt");
  const config = path.join(configDir, "rclone.conf");
  fs.writeFileSync(decoy, "private test file");
  fs.writeFileSync(config, "private test configuration");
  const outside = path.join(userDir, "blocked.txt");

  let loopbackHits = 0;
  const server = http.createServer((_req, res) => { loopbackHits++; res.end(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const control = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.equal(control.ok, true);
  await control.arrayBuffer();
  for (const mode of ["probe", "player", "remux"]) {
    const checks = [decoy, config, outside, String(server.address().port)];
    if (mode === "remux") checks.unshift("read-only-temp");
    const sandbox = prepareWindowsMediaSandbox(tool, checks);
    t.after(sandbox.cleanup);
    const args = [...sandbox.args];
    if (mode === "player") {
      args.unshift("--player-stream", path.join(appRoot, "resources-bin", "GWatchMpvStream.dll"), "");
    }
    if (mode === "remux") args.unshift("--remux");
    const proc = spawn(sandbox.command, args, {
      stdio: mode === "player" ? ["ignore", "pipe", "pipe", "overlapped", "pipe"] : ["ignore", "pipe", "pipe"],
      env: sandbox.env, windowsHide: true, timeout: 15_000,
    });
    let output = "";
    proc.stdout.on("data", (chunk) => { output += chunk; });
    proc.stderr.on("data", (chunk) => { output += chunk; });
    const [exit] = await once(proc, "close");
    assert.equal(exit, 0, `${mode}\n${output}`);
    for (const check of ["AppContainer without capabilities", "job", "temporary write policy",
      "staged executable write", "workspace write", "user profile read", "rclone config read",
      "outside write", "cmd child", "PowerShell child", "loopback TCP", "outbound TCP"]) {
      assert.ok(output.includes(`${check}: PASS`), `${mode}: missing ${check} assertion\n${output}`);
    }
  }
  assert.equal(fs.existsSync(outside), false);
  assert.equal(loopbackHits, 1, "Only the unsandboxed control should reach the listener");
});

test("Windows sandboxed ffprobe reads a seekable local file and remote stdin", {
  skip: process.platform !== "win32" && "Windows AppContainer ffprobe test",
}, async (t) => {
  const ffprobe = process.env.GWATCH_TEST_FFPROBE || require(path.join(dist, "main/config.js")).findFfprobe();
  const required = process.execArgv.includes("--test-name-pattern=Windows");
  if (!required && (!ffprobe || !fs.existsSync(windowsSandboxLauncherPath()))) {
    return t.skip("Requires the Windows sandbox launcher and a static ffprobe with fd: support");
  }
  assert.ok(ffprobe && fs.existsSync(ffprobe), "Windows ffprobe fixture must exist");
  assert.ok(fs.existsSync(windowsSandboxLauncherPath()), "Windows sandbox launcher must exist");
  t.diagnostic(`ffprobe: ${fs.realpathSync(ffprobe)}`);
  const fixture = path.join(appRoot, "fixtures", "development-60s.mp4");
  const local = await runFfprobe(ffprobe, fixture);
  assert.ok(local, "Sandboxed local ffprobe should read its inherited file handle");
  assert.equal(parseFfprobeData(JSON.parse(local)).duration, 60);
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    fs.createReadStream(fixture).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const remote = await runFfprobe(ffprobe, `http://127.0.0.1:${server.address().port}/sample.mp4`, 15_000, "sample.mp4");
  assert.ok(remote, "Sandboxed remote ffprobe should read its inherited pipe");
  assert.equal(parseFfprobeData(JSON.parse(remote)).vcodec, "H.264");
  assert.equal(requests, 1);
});

test("Windows strict remux retains HDR video, audio, and plain-text subtitles from file and pipe inputs", {
  skip: process.platform !== "win32" && "Windows AppContainer remux test",
  timeout: 45_000,
}, async (t) => {
  const { Readable, Writable } = require("node:stream");
  const { remuxToStaging } = require(path.join(dist, "main/remux.js"));
  const ffprobe = process.env.GWATCH_TEST_FFPROBE || require(path.join(dist, "main/config.js")).findFfprobe();
  const ffmpeg = process.env.GWATCH_TEST_FFMPEG ||
    (ffprobe && path.join(path.dirname(fs.realpathSync(ffprobe)), "ffmpeg.exe"));
  if (!ffmpeg || !fs.existsSync(ffmpeg) || !fs.existsSync(windowsSandboxLauncherPath())) {
    return t.skip("Requires the Windows sandbox launcher and FFmpeg with libx265");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-remux-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const fixture = path.join(temp, "source.mkv");
  const subtitle = path.join(temp, "test.srt");
  const webvtt = path.join(temp, "test.vtt");
  const attachment = path.join(temp, "attachment.ttf");
  const remuxOptions = { ffmpegBin: ffmpeg, ffprobeBin: ffprobe };
  fs.writeFileSync(subtitle, "1\n00:00:00,000 --> 00:00:01,000\nA test subtitle\n");
  fs.writeFileSync(webvtt, "WEBVTT\n\n00:00:00.250 --> 00:00:01.250\nA WebVTT subtitle\n");
  fs.writeFileSync(attachment, "GWatch font attachment fixture");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=12",
    "-f", "lavfi", "-i", "sine=frequency=440",
    "-i", subtitle, "-i", webvtt, "-t", "2",
    "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "2:s", "-map", "3:s",
    "-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast",
    "-x265-params", "log-level=error:pools=2:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
    "-c:a", "aac", "-c:s:0", "srt", "-c:s:1", "ass", "-c:s:2", "webvtt",
    "-metadata:s:s:0", "language=eng", "-metadata:s:s:0", "title=GWatch source track title",
    "-metadata:s:s:2", "language=swe", "-attach", attachment,
    "-metadata:s:t:0", "mimetype=application/x-truetype-font", "-metadata", "title=GWatch source title", fixture],
  { windowsHide: true, timeout: 15_000 });
  const probe = (file) => JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_format",
    "-show_streams", "-show_packets", "-show_data_hash", "sha256", "-of", "json", file],
  { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
  const original = probe(fixture);
  const videoHashes = ({ packets }) => packets
    .filter((packet) => packet.codec_type === "video")
    .map((packet) => packet.data_hash);
  assert.deepEqual(original.streams.filter((stream) => stream.codec_type === "subtitle").map((stream) => stream.codec_name),
    ["subrip", "ass", "webvtt"]);
  assert.equal(original.streams.at(-1).codec_type, "attachment");
  const trailer = Buffer.from("GWatch test trailing bytes");
  fs.appendFileSync(fixture, trailer);

  for (const [mode, input] of Object.entries({
    local: { localPath: fixture },
    streamed: { body: Readable.toWeb(fs.createReadStream(fixture)), contentLength: fs.statSync(fixture).size },
  })) {
    const staged = path.join(temp, `${mode}.mkv`);
    await remuxToStaging({ ...input, filename: "source.mkv" }, fs.createWriteStream(staged), remuxOptions);
    const result = probe(staged);
    assert.deepEqual(result.streams.map((stream) => stream.codec_type), ["video", "audio", "subtitle", "subtitle"]);
    assert.deepEqual(result.streams.slice(2).map((stream) => stream.codec_name), ["subrip", "subrip"]);
    assert.deepEqual(result.streams.slice(2).map((stream) => stream.tags?.language), ["eng", "swe"]);
    assert.equal(result.streams[2].tags?.title, undefined);
    for (const [ordinal, text] of [[0, "A test subtitle"], [1, "A WebVTT subtitle"]]) {
      const cues = execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", staged, "-map", `0:s:${ordinal}`, "-f", "srt", "pipe:1"],
        { windowsHide: true, timeout: 10_000, encoding: "utf8" });
      assert.ok(cues.includes(text));
    }
    assert.equal(result.streams[0].color_transfer, "smpte2084");
    assert.equal(result.streams[0].color_primaries, "bt2020");
    assert.deepEqual(videoHashes(result), videoHashes(original));
    assert.equal(result.format.tags?.title, undefined);
    assert.equal(fs.readFileSync(staged).includes(trailer), false);
  }

  const invalid = path.join(temp, "invalid.mkv");
  fs.writeFileSync(invalid, fs.readFileSync(fixture).subarray(0, 64));
  const discard = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  await assert.rejects(remuxToStaging({ localPath: invalid, filename: "invalid.mkv" },
    discard(), remuxOptions),
  /Could not inspect the video's subtitle tracks/);

  const mp4 = path.join(temp, "trailing-moov.mp4");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=12",
    "-i", subtitle, "-t", "1", "-map", "0:v", "-map", "1:s",
    "-c:v", "libx264", "-c:s", "mov_text", mp4], { windowsHide: true, timeout: 15_000 });
  const mp4Output = path.join(temp, "from-mp4.mkv");
  await remuxToStaging({ localPath: mp4, filename: "trailing-moov.mp4" },
    fs.createWriteStream(mp4Output), remuxOptions);
  assert.deepEqual(probe(mp4Output).streams.map((stream) => stream.codec_name), ["h264", "subrip"]);

  let cancelled = false;
  let stallDeadline;
  t.after(() => clearTimeout(stallDeadline));
  const stalled = new ReadableStream({
    start(controller) {
      controller.enqueue(fs.readFileSync(fixture).subarray(0, 4096));
      // Real HTTP input has an open socket. Keep this in-memory fixture alive
      // until the remux timeout, which uses Node's unref'ed AbortSignal timer.
      stallDeadline = setTimeout(() => controller.error(new Error("Stall fixture was not cancelled")), 5_000);
    },
    cancel() {
      cancelled = true;
      clearTimeout(stallDeadline);
    },
  });
  await assert.rejects(remuxToStaging({ body: stalled, filename: "source.mkv" },
    discard(), { ...remuxOptions, timeoutMs: 500 }), { name: "TimeoutError" });
  assert.equal(cancelled, true);
});

test("Remux probe prefix replays a response chunk that crosses the probe limit", async () => {
  const { bufferRemuxPrefix } = require(path.join(dist, "main/remux-input.js"));
  const first = Buffer.alloc(4 * 1024 * 1024 + 19, 0x4a);
  first.fill(0x71, first.length - 19);
  const last = Buffer.from("last response chunk");
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(first);
      controller.enqueue(last);
      controller.close();
    },
  });
  const { bytes, replay } = await bufferRemuxPrefix(source, new AbortController().signal);
  assert.equal(bytes.length, first.length - 19);
  assert.equal(bytes.at(-1), 0x4a);
  const reader = replay.getReader();
  assert.deepEqual((await reader.read()).value, bytes);
  assert.deepEqual((await reader.read()).value, first.subarray(bytes.length));
  assert.deepEqual((await reader.read()).value, last);
  assert.equal((await reader.read()).done, true);
});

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
  const windows = process.platform === "win32";
  const homeKey = windows ? "USERPROFILE" : "HOME";
  const tempKey = windows ? "TEMP" : "TMPDIR";
  const isolatedHome = path.join(os.tmpdir(), "isolated-home");
  const sanitized = createSanitizedEnv({ homeDir: isolatedHome, tmpDir: isolatedHome });
  for (const key of Object.keys(secretVars)) {
    assert.equal(sanitized[key], undefined, `Sanitized env must not contain ${key}`);
  }
  assert.equal(sanitized[homeKey], isolatedHome);
  assert.equal(sanitized[tempKey], isolatedHome);

  // 2. External mpv spawn env check
  const mpvEnvs = [];
  const playerFile = path.join(dist, "main/player.js");
  const playerMod = new Module(playerFile, module);
  playerMod.filename = playerFile;
  playerMod.paths = Module._nodeModulePaths(path.dirname(playerFile));
  const playerMocks = {
    "./windows-player": { usesWindowsPlayerSandbox: () => false },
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
  assert.ok(mpvEnvs[0][homeKey]);
  assert.notEqual(mpvEnvs[0][homeKey], os.homedir(), "mpv home must point to an isolated temp dir");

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
  await mediaMod.exports.runFfprobe("fixture-ffprobe", tmpFile);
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
    "./windows-player": { usesWindowsPlayerSandbox: () => false },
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
  if (process.platform === "win32" && !fs.existsSync(windowsSandboxLauncherPath())) {
    assert.equal(fs.existsSync(logFile), false, "Logs require a protected directory on Windows");
  } else {
    assert.ok(!fs.readFileSync(logFile, "utf8").includes("tok987654"));
  }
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
