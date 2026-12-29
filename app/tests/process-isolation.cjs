const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { freshRclone } = require("./helpers/fresh-rclone.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const appRoot = path.resolve(__dirname, "..");

const {
  SANDBOX_EXEC_BIN,
  buildFfprobeSandboxProfile,
  buildPlayerSandboxProfile,
  canonicalizePath,
  createSanitizedEnv,
  macSandboxLauncherPath,
} = require(path.join(dist, "main/sandbox.js"));
const {
  nativeMacAssets,
  nativeMacPlayerPath,
  validateHelperMessage,
} = require(path.join(dist, "main/native-mac-player.js"));
const { parseFfprobeData, runFfprobe } = require(path.join(dist, "main/media.js"));
const { prepareWindowsMediaSandbox, windowsSandboxLauncherPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
const { protectWindowsPrivatePath, protectWindowsStartupPaths } = require(path.join(dist, "main/windows-private-paths.js"));

/** Streamed output names its Cues from the header, at a reserved position behind a Void, since FFmpeg cannot index a pipe. */
function assertStreamedCues(file) {
  const { matroskaCuesOffset } = require(path.join(dist, "main/matroska.js"));
  const data = fs.readFileSync(file);
  const cues = matroskaCuesOffset(data.subarray(0, 64 * 1024));
  assert.ok(cues !== undefined && cues < data.length, "the streamed upload's header names its Cues");
  assert.equal(data.readUInt32BE(cues), 0x1c53bb6b, "the Cues start at the reserved position");
  const segment = data.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67]));
  assert.equal(data[segment + 4], 0x01, "the Segment keeps its unknown size");
}

test("Windows playback uses the sandboxed native player for local and seekable HTTP movies in one process", {
  skip: process.platform !== "win32"
    ? "Windows production playback test"
    : process.env.CI === "true" && "Headless CI desktop cannot initialize USER32 inside LPAC; verified on interactive WinSta0\\Default",
  timeout: 25_000,
}, async (t) => {
  const windowsPlayer = require(path.join(dist, "main/windows-player.js"));
  const native = windowsPlayer.nativeWindowsPlayer();
  if (!fs.existsSync(native.executable) || !fs.existsSync(native.library)) return t.skip("Requires LumexPlayer.exe + libmpv-2.dll");
  t.diagnostic(`player: ${fs.realpathSync(native.executable)}`);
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
      launchWindowsPlayer(bin, args, nativeLibrary, iconDir) {
        playerArgs = args;
        // Apply test options last so production read-ahead cannot buffer the seek target.
        const session = windowsPlayer.launchWindowsPlayer(bin,
          [...args, "--ao=null", "--cache=no", "--demuxer-max-back-bytes=0", "--demuxer-readahead-secs=0", "--stream-buffer-size=64KiB"],
          nativeLibrary, iconDir, {
            getProxyPort: () => (server.listening ? server.address().port : 0),
            isPermittedStream: (candidate, kind) => kind === "movie" && candidate === url,
          });
        launches.push(session);
        return session;
      },
    },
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
  assert.equal(launches[0].native, true);
  await until(() => player.getActivePlayback()[0]?.controllable, "Local source did not load");
  await until(async () => (await launches[0].ipc.command(["get_property", "current-vo"], 5000)).data === "gpu-next",
    "The native player did not initialize GPU video output");
  assert.deepEqual(ranges, []);
  assert.ok(!playerArgs.includes(fixture));
  const remote = await player.launchPlayer(url, "remote.mp4", "Remote");
  assert.equal(remote.ok, true, remote.error);
  assert.equal(remote.pid, local.pid);
  assert.equal(launches.length, 1);
  await until(() => player.getActivePlayback()[0]?.controllable && ranges.length, "HTTP source did not load");
  const [active] = player.getActivePlayback();
  assert.equal(active.path, "remote.mp4");
  // The high-quality scaler compiles its shaders as the first frame renders, holding mpv's core.
  const remoteSource = (await launches[0].ipc.command(["get_property", "path"], 5000)).data;
  assert.match(remoteSource, /^lumex:\/\/\d+$/);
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
  await launches[0].ipc.command(["loadfile", remoteSource, "replace"], 5000);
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
}, async (t) => {
  const launcher = path.join(appRoot, "resources-bin", "LumexMediaSandbox.exe");
  if (!fs.existsSync(launcher) && !process.execArgv.includes("--test-name-pattern=Windows")) {
    return t.skip("Build the native launcher with npm run test:win-sandbox");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-acl-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const appData = path.join(temp, "app data");
  const data = path.join(temp, "Lumex");
  const configDir = path.join(appData, "rclone");
  const config = path.join(configDir, "rclone.conf");
  const credentials = path.join(data, ".lumex-sync.json");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(data);
  fs.writeFileSync(config, "test rclone configuration");
  fs.writeFileSync(credentials, "{}");

  function aclCommand(targets, body) {
    const script = `$ErrorActionPreference = 'Stop'
      $ProgressPreference = 'SilentlyContinue'
      Import-Module Microsoft.PowerShell.Security
      $targets = ConvertFrom-Json $env:LUMEX_TEST_ACL_TARGETS
      ${body}`;
    const windowsPowerShell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0");
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => name.toLowerCase() !== "psmodulepath"));
    return execFileSync(path.join(windowsPowerShell, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...env, PSModulePath: path.join(windowsPowerShell, "Modules"), LUMEX_TEST_ACL_TARGETS: JSON.stringify(targets) },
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

  await protectWindowsStartupPaths(data, appData);
  await protectWindowsStartupPaths(data, appData);
  const hardLink = path.join(temp, "linked.conf");
  fs.linkSync(config, hardLink);
  assert.throws(() => protectWindowsPrivatePath(hardLink, "file"), /Windows ACL protection failed/);
  await assert.rejects(() => protectWindowsStartupPaths(data, appData), /stopped startup to protect your credentials/);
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
  const tool = path.join(appRoot, "release-native", "LumexSandboxCheck.exe");
  if (!fs.existsSync(tool) && !process.execArgv.includes("--test-name-pattern=Windows")) {
    return t.skip("Build the native test with npm run test:win-sandbox");
  }
  assert.ok(fs.existsSync(tool), "Windows sandbox test native fixture must exist");
  const userDir = fs.mkdtempSync(path.join(os.homedir(), "lumex-isolation-test-"));
  const configDir = fs.mkdtempSync(path.join(process.env.APPDATA, "lumex-isolation-test-"));
  const aapDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-aap-test-"));
  t.after(() => {
    for (const dir of [userDir, configDir, aapDir]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const decoy = path.join(userDir, "private.txt");
  const config = path.join(configDir, "rclone.conf");
  const aapDecoy = path.join(aapDir, "aap-only.txt");
  fs.writeFileSync(decoy, "private test file");
  fs.writeFileSync(config, "private test configuration");
  fs.writeFileSync(aapDecoy, "ALL APPLICATION PACKAGES test file");
  execFileSync("icacls.exe", [aapDir, "/grant", "*S-1-15-2-1:(OI)(CI)(RX)"], { windowsHide: true, timeout: 10_000 });
  const outside = path.join(userDir, "blocked.txt");
  const bundledFont = path.join(appRoot, "assets", "fonts", "Inter.ttf");
  assert.ok(fs.existsSync(bundledFont), "Bundled Inter.ttf font fixture must exist");

  let loopbackHits = 0;
  const server = http.createServer((_req, res) => { loopbackHits++; res.end(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const control = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.equal(control.ok, true);
  await control.arrayBuffer();
  const containers = new Set();
  for (const mode of ["probe", "player", "remux", "raw-encoder", "nvdec"]) {
    const checks = [decoy, config, outside, String(server.address().port), aapDecoy];
    if (mode === "remux") checks.unshift("read-only-temp");
    if (mode === "raw-encoder") checks.unshift("read-only-temp-gpu");
    if (mode === "nvdec") checks.unshift("read-only-temp-nvdec");
    const sandbox = prepareWindowsMediaSandbox(tool, checks);
    t.after(sandbox.cleanup);
    if (mode === "player") {
      const fontsDir = path.join(sandbox.workspace, "fonts");
      fs.mkdirSync(fontsDir, { recursive: true });
      fs.copyFileSync(bundledFont, path.join(fontsDir, "Inter.ttf"));
    }
    const args = [...sandbox.args];
    if (mode === "player") {
      args.unshift("--player-stream", path.join(appRoot, "resources-bin", "LumexMpvStream.dll"), "");
    }
    if (mode === "remux") args.unshift("--remux");
    if (mode === "raw-encoder") args.unshift("--encode-raw");
    if (mode === "nvdec") args.unshift("--nvdec");
    const proc = spawn(sandbox.command, args, {
      stdio: mode === "player" ? ["ignore", "pipe", "pipe", "overlapped", "pipe"] : ["ignore", "pipe", "pipe"],
      env: sandbox.env, windowsHide: true, timeout: 15_000,
    });
    let output = "";
    proc.stdout.on("data", (chunk) => { output += chunk; });
    proc.stderr.on("data", (chunk) => { output += chunk; });
    const [exit] = await once(proc, "close");
    assert.equal(exit, 0, `${mode}\n${output}`);
    const expectedChecks = [
      mode === "player"
        ? "AppContainer LPAC player capabilities"
        : mode === "raw-encoder"
          ? "AppContainer LPAC GPU encoder capability"
          // Exactly {registryRead}: the NVDEC worker gets no other capability.
          : mode === "nvdec" ? "AppContainer LPAC NVDEC capability"
          : "AppContainer without capabilities",
      "ALL APPLICATION PACKAGES policy", "job", "job memory limit", "job CPU limit",
      "crash termination", "process mitigations", "per-launch AppContainer", "temporary write policy",
      "staged executable write", "workspace write", "user profile read", "rclone config read",
      "outside write", "cmd child", "PowerShell child", "loopback TCP", "outbound TCP",
      // Strict workers cannot load the CUDA driver; only --nvdec can.
      ...(mode === "probe" || mode === "remux" ? ["CUDA driver blocked"] : mode === "nvdec" ? ["CUDA driver load"] : []),
      // GPU workers have win32k, so they run on a private desktop and cannot read the screen.
      ...(mode === "raw-encoder" || mode === "nvdec" ? ["user desktop isolation"] : []),
      ...(mode === "player" ? [
        "LPAC media/display registry", "LPAC WASAPI audio", "LPAC DirectWrite and fonts",
        "LPAC inherited player pipes",
      ] : []),
    ];
    for (const check of expectedChecks) {
      assert.ok(output.includes(`${check}: PASS`), `${mode}: missing ${check} assertion\n${output}`);
    }
    const container = /container: (S-1-15-2-[\d-]+)/.exec(output)?.[1];
    assert.ok(container, `${mode}: missing AppContainer SID\n${output}`);
    assert.ok(!containers.has(container), `${mode}: AppContainer profile was reused`);
    containers.add(container);
  }
  // Each launcher removes its own AppContainer profile once the worker exits,
  // and sweeps legacy fixed v1 profiles left by earlier builds.
  const mappings = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings";
  for (const container of containers) {
    const query = spawnSync("reg.exe", ["query", `${mappings}\\${container}`], { windowsHide: true });
    assert.notEqual(query.status, 0, `AppContainer profile ${container} was not removed`);
  }
  const allMappings = spawnSync("reg.exe", ["query", mappings, "/s", "/v", "Moniker"], {
    windowsHide: true, encoding: "utf8",
  });
  const legacyNames = [
    "lumex.mediaprobe.v1", "lumex.mediaplayer.v1", "lumex.mediaremux.v1", "lumex.rawvideoencoder.v1",
    "gwatch.mediaprobe.v1", "gwatch.mediaplayer.v1", "gwatch.mediaremux.v1",
  ];
  const lowerMappings = (allMappings.stdout || "").toLowerCase();
  for (const legacy of legacyNames) {
    assert.ok(!lowerMappings.includes(legacy), `Legacy AppContainer profile ${legacy} was not removed`);
  }
  assert.equal(fs.existsSync(outside), false);
  assert.equal(loopbackHits, 1, "Only the unsandboxed control should reach the listener");
});

test("Windows NVDEC decodes only in the --nvdec worker; the strict --remux worker cannot load CUDA", {
  skip: process.platform !== "win32" && "Windows NVDEC sandbox test",
}, async (t) => {
  const { windowsMediaBinaryPath } = require(path.join(dist, "main/windows-media-sandbox.js"));
  const { launchNvdecTool, launchRemuxTool } = require(path.join(dist, "main/remux-input.js"));
  const ffmpeg = windowsMediaBinaryPath("ffmpeg.exe");
  const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");
  const system32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  if (!fs.existsSync(path.join(system32, "nvcuda.dll"))) return t.skip("No NVIDIA CUDA driver on this machine");
  if (!/Supported hardware devices:.*cuda/.test(execFileSync(ffmpeg, ["-hide_banner", "-h", "decoder=h264"],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 }))) return t.skip("Bundled FFmpeg was built without NVDEC");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-nvdec-sandbox-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clip = path.join(root, "clip.mkv");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "0.5", "-an", "-vf", "scale=256:144",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { windowsHide: true, timeout: 30_000 });
  const args = ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe", "-format_whitelist", "matroska",
    "-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda", "-i", "pipe:0", "-map", "0:v:0",
    "-vf", "hwdownload,format=nv12", "-frames:v", "1", "-f", "rawvideo", "pipe:1"];
  const decode = (launch) => {
    try {
      return spawnSync(launch.command, launch.args, { input: fs.readFileSync(clip), env: launch.env,
        windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 });
    } finally { launch.cleanup(); }
  };
  const strict = decode(launchRemuxTool(ffmpeg, args));
  assert.notEqual(strict.status, 0);
  assert.match(String(strict.stderr), /Cannot load nvcuda\.dll|Could not dynamically load CUDA/);
  const nvdec = decode(launchNvdecTool(ffmpeg, args));
  assert.equal(nvdec.status, 0, String(nvdec.stderr));
  assert.equal(nvdec.stdout.length, 256 * 144 * 1.5, "exactly one hardware-downloaded nv12 frame");
});

test("Windows native binaries enable CFG and CET shadow-stack compatibility", {
  skip: process.platform !== "win32" && "Windows PE security header test",
}, (t) => {
  const { verifyLumexWindowsBinary, verifyThirdPartyLibmpvDll } = require(path.join(appRoot, "scripts/verify-windows-pe.cjs"));
  const required = process.execArgv.includes("--test-name-pattern=Windows");
  const candidates = [
    { file: path.join(appRoot, "resources-bin", "LumexMediaSandbox.exe"), mandatory: true, expectDll: false },
    { file: path.join(appRoot, "resources-bin", "LumexMpvStream.dll"), mandatory: true, expectDll: true },
    { file: path.join(appRoot, "resources-bin", "ffmpeg.exe"), mandatory: true, expectDll: false },
    { file: path.join(appRoot, "resources-bin", "ffprobe.exe"), mandatory: true, expectDll: false },
    { file: path.join(appRoot, "release-native", "LumexSandboxCheck.exe"), mandatory: required, expectDll: false },
    { file: path.join(appRoot, "release-native", "LumexPlayer.exe"), mandatory: false, expectDll: false },
  ];
  if (!required && !fs.existsSync(candidates[0].file)) {
    return t.skip("Build Windows native binaries with npm run build:win-sandbox and npm run build:win-ffmpeg");
  }
  for (const { file, mandatory, expectDll } of candidates) {
    if (!fs.existsSync(file)) {
      if (mandatory) assert.fail(`Missing Windows binary: ${file}`);
      continue;
    }
    verifyLumexWindowsBinary(file, { expectDll, label: path.basename(file) });
  }
  const libmpv = path.join(appRoot, "resources-libmpv", "libmpv-2.dll");
  if (fs.existsSync(libmpv)) {
    const { missingStrictMitigations } = verifyThirdPartyLibmpvDll(libmpv, { label: "libmpv-2.dll" });
    t.diagnostic(`libmpv-2.dll baseline PE verified; missing strict mitigations: ${missingStrictMitigations.join(", ") || "none"}`);
  }
});

test("Windows sandboxed ffprobe reads a seekable local file and remote stdin", {
  skip: process.platform !== "win32" && "Windows AppContainer ffprobe test",
}, async (t) => {
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || require(path.join(dist, "main/config.js")).findFfprobe();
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

test("Windows/macOS strict remux retains HDR video, audio, and plain-text subtitles from file and pipe inputs", {
  skip: !["win32", "darwin"].includes(process.platform) && "Native sandbox remux test",
  timeout: 45_000,
}, async (t) => {
  const { Readable } = require("node:stream");
  const { remuxToStaging, remuxToStream } = require(path.join(dist, "main/remux.js"));
  const config = require(path.join(dist, "main/config.js"));
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || config.findFfprobe();
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || config.findFfmpeg();
  const sandbox = process.platform === "win32" ? windowsSandboxLauncherPath() : SANDBOX_EXEC_BIN;
  if (!ffmpeg || !ffprobe || !fs.existsSync(sandbox)) {
    if (process.env.LUMEX_REQUIRE_NATIVE_REMUX === "1") assert.fail("Native remux tools required");
    return t.skip("Requires FFmpeg with libx265, ffprobe, and the native media sandbox");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remux-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const { DEV_VIDEO_FIXTURE, TRAILING_MOOV_SUB_MP4, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");
  const fixture = path.join(temp, "source.mkv");
  const subMkv = path.join(temp, "subs.mkv");
  const attachment = path.join(temp, "attachment.ttf");
  const remuxOptions = { ffmpegBin: ffmpeg, ffprobeBin: ffprobe };
  fs.writeFileSync(subMkv, buildSubtitleMkv([
    { codecId: "S_TEXT/UTF8", language: "eng", title: "Lumex source track title", cues: [{ startMs: 0, durationMs: 1000, text: "A test subtitle" }] },
    { codecId: "S_TEXT/ASS", cues: [{ startMs: 0, durationMs: 1000, text: "A styled subtitle" }] },
    { codecId: "D_WEBVTT/SUBTITLES", language: "swe", cues: [{ startMs: 250, durationMs: 1000, text: "A WebVTT subtitle" }] },
  ]));
  fs.writeFileSync(attachment, "Lumex font attachment fixture");
  execFileSync(ffmpeg, ["-nostdin", "-v", "error",
    "-i", DEV_VIDEO_FIXTURE, "-i", subMkv, "-t", "2",
    "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0", "-map", "1:s:1", "-map", "1:s:2",
    "-vf", "fps=12,scale=128:72",
    "-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast",
    "-x265-params", "log-level=error:pools=2:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
    "-c:a", "aac", "-c:s", "copy",
    "-metadata:s:s:0", "language=eng", "-metadata:s:s:0", "title=Lumex source track title",
    "-metadata:s:s:2", "language=swe", "-attach", attachment,
    "-metadata:s:t:0", "mimetype=application/x-truetype-font", "-metadata", "title=Lumex source title", fixture],
  { windowsHide: true, timeout: 15_000 });
  const probe = (file) => JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_format",
    "-show_streams", "-show_packets", "-show_data_hash", "sha256", "-of", "json", file],
  { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
  const original = probe(fixture);
  const packetHashes = ({ packets }, type) => packets
    .filter((packet) => packet.codec_type === type)
    .map((packet) => packet.data_hash);
  assert.deepEqual(original.streams.filter((stream) => stream.codec_type === "subtitle").map((stream) => stream.codec_name),
    ["subrip", "ass", "webvtt"]);
  assert.equal(original.streams.at(-1).codec_type, "attachment");
  const trailer = Buffer.from("Lumex test trailing bytes");
  fs.appendFileSync(fixture, trailer);

  const overLimit = path.join(temp, "over-limit.mkv");
  await assert.rejects(remuxToStaging({ localPath: fixture, filename: "source.mkv" }, overLimit, {
    ...remuxOptions, maxOutputBytes: 4096,
  }), /Remux output reached its size limit/);
  assert.equal(fs.existsSync(overLimit), false, "Rejected output is removed even if FFmpeg exits successfully");

  for (const [mode, input] of Object.entries({
    local: { localPath: fixture },
    streamed: { body: Readable.toWeb(fs.createReadStream(fixture)), contentLength: fs.statSync(fixture).size },
    concurrentLocal: { localPath: fixture },
    concurrentStream: { body: Readable.toWeb(fs.createReadStream(fixture)), contentLength: fs.statSync(fixture).size },
  })) {
    const staged = path.join(temp, `${mode}.mkv`);
    if (mode.startsWith("concurrent")) {
      await remuxToStream({ ...input, filename: "source.mkv" }, async (body, signal) => {
        await require("node:stream/promises").pipeline(Readable.fromWeb(body), fs.createWriteStream(staged), { signal });
      }, remuxOptions);
      assertStreamedCues(staged);
    } else {
      await remuxToStaging({ ...input, filename: "source.mkv" }, staged, remuxOptions);
    }
    const result = probe(staged);
    assert.ok(Number(result.format.duration) > 1.5 && Number(result.format.duration) < 2.5,
      `Expected seekable Matroska duration (~2s), got ${result.format.duration}`);
    assert.ok(Number(result.format.bit_rate) > 0, `Expected Matroska bit_rate, got ${result.format.bit_rate}`);
    assert.deepEqual(result.streams.map((stream) => stream.codec_type), ["video", "audio", "subtitle", "subtitle"]);
    assert.deepEqual(result.streams.slice(2).map((stream) => stream.codec_name), ["subrip", "subrip"]);
    assert.deepEqual(result.streams.slice(2).map((stream) => stream.tags?.language), ["eng", "swe"]);
    assert.deepEqual(result.streams.slice(2).map((stream) => stream.tags?.title), ["English", "Swedish"], "the source title never reaches the output");
    for (const [ordinal, text] of [[0, "A test subtitle"], [1, "A WebVTT subtitle"]]) {
      const cues = execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", staged, "-map", `0:s:${ordinal}`, "-f", "srt", "pipe:1"],
        { windowsHide: true, timeout: 10_000, encoding: "utf8" });
      assert.ok(cues.includes(text));
      const sourceCues = execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", fixture,
        "-map", `0:s:${ordinal === 0 ? 0 : 2}`, "-f", "srt", "pipe:1"],
      { windowsHide: true, timeout: 10_000, encoding: "utf8" });
      assert.equal(cues, sourceCues, "Subtitle timing and text must survive remuxing");
    }
    assert.equal(result.streams[0].color_transfer, "smpte2084");
    assert.equal(result.streams[0].color_primaries, "bt2020");
    for (const type of ["video", "audio"]) {
      assert.deepEqual(packetHashes(result, type), packetHashes(original, type));
    }
    execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-xerror", "-ss", "1", "-i", staged,
      "-map", "0:v:0", "-frames:v", "1", "-c:v", "rawvideo", "-f", "null", "-"], { windowsHide: true, timeout: 10_000 });
    assert.equal(result.format.tags?.title, undefined);
    assert.equal(fs.readFileSync(staged).includes(trailer), false);
  }

  const invalid = path.join(temp, "invalid.mkv");
  fs.writeFileSync(invalid, fs.readFileSync(fixture).subarray(0, 64));
  await assert.rejects(remuxToStaging({ localPath: invalid, filename: "invalid.mkv" },
    path.join(temp, "invalid-out.mkv"), remuxOptions),
  /Could not inspect the video's media streams/);

  const mp4 = path.join(temp, "trailing-moov.mp4");
  fs.writeFileSync(mp4, TRAILING_MOOV_SUB_MP4);
  const mp4Output = path.join(temp, "from-mp4.mkv");
  await remuxToStaging({ localPath: mp4, filename: "trailing-moov.mp4" },
    mp4Output, remuxOptions);
  const mp4Probe = probe(mp4Output);
  assert.deepEqual(mp4Probe.streams.map((stream) => stream.codec_name), ["h264", "subrip"]);
  assert.ok(Number(mp4Probe.format.duration) > 0.5 && Number(mp4Probe.format.duration) < 1.5,
    `Expected seekable Matroska duration (~1s) for MP4 remux, got ${mp4Probe.format.duration}`);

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
    path.join(temp, "stalled-out.mkv"), { ...remuxOptions, timeoutMs: 500 }), { name: "TimeoutError" });
  assert.equal(cancelled, true);
  assert.equal(fs.existsSync(path.join(temp, "stalled-out.mkv")), false);

  // Abort at the production launch boundary, after staging and probing. Keep
  // real sandbox execution; only schedule cancellation deterministically.
  const remuxFile = path.join(dist, "main/remux.js");
  const instance = new Module(remuxFile, module);
  instance.filename = remuxFile;
  const remuxInput = require(path.join(dist, "main/remux-input.js"));
  const controller = new AbortController();
  let launched = false;
  instance.require = (id) => id === "./remux-input" ? {
    ...remuxInput,
    launchRemuxTool(...args) {
      const launch = remuxInput.launchRemuxTool(...args);
      if (args[2] !== undefined) {
        launched = true;
        assert.equal(fs.existsSync(path.join(temp, "cancelled.mkv")), true);
        setImmediate(() => controller.abort(new Error("Fixture cancellation")));
      }
      return launch;
    },
  } : Module.prototype.require.call(instance, id);
  instance._compile(fs.readFileSync(remuxFile, "utf8"), remuxFile);
  await assert.rejects(instance.exports.remuxToStaging({ localPath: fixture, filename: "source.mkv" },
    path.join(temp, "cancelled.mkv"), { ...remuxOptions, signal: controller.signal }), /Fixture cancellation/);
  assert.equal(launched, true);
  assert.equal(fs.existsSync(path.join(temp, "cancelled.mkv")), false);

});

test("macOS remux worker enforces native file-size and CPU-time limits", {
  skip: process.platform !== "darwin",
  timeout: 25_000,
}, async (t) => {
  const { findFfmpeg } = require(path.join(dist, "main/config.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || findFfmpeg();
  if (!ffmpeg || !fs.existsSync(SANDBOX_EXEC_BIN)) {
    if (process.env.LUMEX_REQUIRE_NATIVE_REMUX === "1") assert.fail("Native remux tools required");
    return t.skip("Requires FFmpeg and Seatbelt");
  }
  const { launchRemuxTool } = require(path.join(dist, "main/remux-input.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remux-rlimit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const kind of ["file", "cpu"]) {
    const output = path.join(dir, kind);
    const fd = fs.openSync(output, "wx", 0o600);
    const limit = kind === "file" ? 64 * 1024 : 64 * 1024 * 1024;
    // Endless raw frames from /dev/urandom (readable in the profile): no lavfi, which
    // the bundled minimal FFmpeg leaves out.
    const args = ["-nostdin", "-nostats", "-v", "info", "-f", "rawvideo", "-video_size", "128x72",
      "-pixel_format", "yuv420p", "-framerate", "30", "-i", "/dev/urandom",
      "-threads", "1", "-c:v", kind === "file" ? "rawvideo" : "libx264",
      "-f", kind === "file" ? "matroska" : "null", "pipe:1"];
    const launch = launchRemuxTool(ffmpeg, args, limit, kind === "cpu" ? 1 : 10);
    assert.equal(path.basename(launch.command), "lumex-sandbox", "bounded remuxes must use the built sandbox launcher");
    assert.ok(launch.args.includes("--fsize-bytes") && launch.args.includes("--cpu-sec"));
    try {
      const proc = spawn(launch.command, launch.args, {
        stdio: ["ignore", fd, "pipe"], env: launch.env,
        signal: AbortSignal.timeout(10_000), killSignal: "SIGKILL",
      });
      let diagnostics = "";
      proc.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk.toString()).slice(-8192); });
      const [code, signal] = await once(proc, "close");
      assert.notEqual(code, 0, `${kind}: unbounded worker must be terminated`);
      if (kind === "file") {
        assert.equal(signal, "SIGXFSZ");
        assert.ok(fs.statSync(output).size <= limit, "Kernel must cap the actual file size");
      } else {
        // FFmpeg can catch SIGXCPU and report it via a nonzero normal exit.
        assert.ok(["SIGXCPU", "SIGKILL"].includes(signal) ||
          (code === 255 && diagnostics.includes(`received signal ${os.constants.signals.SIGXCPU}`)),
        `Expected CPU limit termination, got code=${code} signal=${signal}: ${diagnostics}`);
      }
    } finally {
      fs.closeSync(fd);
      launch.cleanup();
    }
  }
});

test("lumex-sandbox applies Seatbelt in place, pins exec, enforces a kernel memory cap, and fails closed", {
  skip: process.platform !== "darwin" && "macOS sandbox launcher test",
  timeout: 60_000,
}, () => {
  const launcher = macSandboxLauncherPath();
  assert.ok(fs.existsSync(launcher), `Expected built sandbox launcher at ${launcher} (npm run build)`);
  // Node stands in for the worker: the FFmpeg profile pinned to process.execPath.
  const profile = buildFfprobeSandboxProfile({ ffprobeBin: process.execPath });
  const env = createSanitizedEnv();
  const run = (args, script) => spawnSync(launcher, [...args, "-p", profile, "--", process.execPath, "-e", script],
    { encoding: "utf8", env, timeout: 20_000 });
  const allocate = (mib) => `const keep = []; for (let i = 0; i < ${mib}; i++) keep.push(Buffer.alloc(1 << 20, 1)); console.log(keep.length);`;

  const confined = run(["--mem-mib", "512"], `
    const fs = require("node:fs");
    let secret; try { fs.readFileSync(${JSON.stringify(path.join(os.homedir(), "Library", "Preferences", ".GlobalPreferences.plist"))}); secret = "ALLOWED"; } catch (err) { secret = err.code; }
    console.log(JSON.stringify({ pid: process.pid, ppid: process.ppid, secret }));`);
  assert.equal(confined.status, 0, confined.stderr);
  const info = JSON.parse(confined.stdout.trim());
  assert.equal(info.ppid, process.pid, "the worker must replace the launcher in place (same PID as the spawned child)");
  assert.equal(info.secret, "EPERM", "Seatbelt must be active after the launcher execs the worker");

  const small = run(["--mem-mib", "512"], allocate(64));
  assert.equal(small.status, 0, small.stderr);
  const burst = run(["--mem-mib", "256"], allocate(768));
  assert.equal(burst.signal, "SIGKILL", `a burst past the kernel cap must be SIGKILLed: status=${burst.status} ${burst.stderr}`);

  const other = spawnSync(launcher, ["-p", profile, "--", "/usr/bin/true"], { encoding: "utf8", env });
  assert.equal(other.status, 71);
  assert.match(other.stderr, /Operation not permitted/);
  const malformed = spawnSync(launcher, ["-p", "(version 1)(deny default", "--", process.execPath, "-e", "0"], { encoding: "utf8", env });
  assert.equal(malformed.status, 71, "a profile that fails to compile must never start the worker");
  const relative = spawnSync(launcher, ["-p", profile, "--", "node", "-e", "0"], { encoding: "utf8", env });
  assert.equal(relative.status, 64, "relative worker paths are refused");
});

test("Windows strict remux rejects compressed MKV expansion with its default budget", {
  skip: process.platform !== "win32" && "Windows AppContainer remux test",
  timeout: 30_000,
}, async (t) => {
  const { deflateSync } = require("node:zlib");
  const { Readable } = require("node:stream");
  const { remuxToStaging } = require(path.join(dist, "main/remux.js"));
  const cfg = require(path.join(dist, "main/config.js"));
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || cfg.findFfprobe();
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || cfg.findFfmpeg();
  if (!ffmpeg || !ffprobe || !fs.existsSync(windowsSandboxLauncherPath())) {
    return t.skip("Requires the Windows sandbox launcher and FFmpeg");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-expansion-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const { VP8_BLACK_16X16_FRAME } = require("./ffmpeg-fixtures.cjs");
  const frame = VP8_BLACK_16X16_FRAME;
  const vint = (n) => {
    for (let width = 1; width <= 6; width++) {
      if (n >= 2 ** (7 * width) - 1) continue;
      let value = BigInt(n) | (1n << BigInt(7 * width));
      const bytes = Buffer.alloc(width);
      for (let i = width - 1; i >= 0; i--) { bytes[i] = Number(value & 255n); value >>= 8n; }
      return bytes;
    }
    throw new Error("Fixture element too large");
  };
  const element = (id, value) => Buffer.concat([Buffer.from(id, "hex"), vint(value.length), value]);
  const uint = (id, value) => {
    const hex = value.toString(16);
    return element(id, Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex"));
  };
  const text = (id, value) => element(id, Buffer.from(value));
  const master = (id, ...children) => element(id, Buffer.concat(children));
  // Ordinary Matroska zlib compression; total expanded payload stays near 1 MiB.
  const compressed = deflateSync(Buffer.concat([frame, Buffer.alloc(64 * 1024)]));
  const header = master("1a45dfa3", uint("4286", 1), uint("42f7", 1), uint("42f2", 4),
    uint("42f3", 8), text("4282", "matroska"), uint("4287", 4), uint("4285", 2));
  const info = master("1549a966", uint("2ad7b1", 1_000_000), text("4d80", "bounded test"), text("5741", "bounded test"));
  const tracks = master("1654ae6b", master("ae", uint("d7", 1), uint("73c5", 1), uint("83", 1),
    text("86", "V_VP8"), uint("23e383", 40_000_000), master("e0", uint("b0", 16), uint("ba", 16)),
    master("6d80", master("6240", uint("5032", 1), uint("5033", 0), master("5034", uint("4254", 0))))));
  const blocks = Array.from({ length: 16 }, (_, index) => {
    const blockHeader = Buffer.from([0x81, 0, 0, 0x80]);
    blockHeader.writeInt16BE(index * 40, 1);
    return element("a3", Buffer.concat([blockHeader, compressed]));
  });
  const bytes = Buffer.concat([header, master("18538067", info, tracks,
    master("1f43b675", uint("e7", 0), ...blocks))]);
  assert.ok(bytes.length < 8192);
  const source = path.join(temp, "source.mkv");
  fs.writeFileSync(source, bytes);
  for (const [mode, input] of Object.entries({
    local: { localPath: source },
    streamed: { body: Readable.toWeb(Readable.from([bytes])), contentLength: bytes.length },
  })) {
    const output = path.join(temp, `${mode}.mkv`);
    await assert.rejects(remuxToStaging({ ...input, filename: "source.mkv" }, output,
      { ffmpegBin: ffmpeg, ffprobeBin: ffprobe }), /Remux output reached its size limit/);
    assert.equal(fs.existsSync(output), false, `${mode}: expanded staging file is removed`);
  }
});

test("Remux reservations share disk headroom and enforce a ceiling while writing", async () => {
  const file = path.join(dist, "main/remux-resources.js");
  const mod = new Module(file, module);
  const MiB = 1024 ** 2;
  const blocks = (mebibytes) => BigInt(mebibytes * 1024);
  let free = blocks(430);
  mod.require = (id) => id === "node:fs/promises" ?
    { statfs: async () => ({ bavail: free, bsize: 1024n }) } : Module.prototype.require.call(mod, id);
  mod._compile(fs.readFileSync(file, "utf8"), file);
  const { reserveRemuxSpace, remuxOutputLimit, deepCleanOutputLimit } = mod.exports;
  assert.equal(remuxOutputLimit(4 * 1024), 516 * 1024);
  assert.equal(remuxOutputLimit(96 * 1024 ** 3), 120 * 1024 ** 3);
  assert.throws(() => remuxOutputLimit(Infinity), /input size/);
  assert.equal(deepCleanOutputLimit(3 * MiB), 64 * MiB);
  assert.equal(deepCleanOutputLimit(100 * MiB), 400 * MiB);
  assert.equal(deepCleanOutputLimit(256 * 1024 ** 3), 320 * 1024 ** 3);
  for (const invalid of [0, -1, Infinity, NaN, 1.5, 257 * 1024 ** 3]) {
    assert.throws(() => deepCleanOutputLimit(invalid), /input size/);
  }
  const [first, second] = await Promise.allSettled([
    reserveRemuxSpace("test-volume", 1, 100 * MiB),
    reserveRemuxSpace("test-volume", 1, 100 * MiB),
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.match(second.reason.message, /Not enough free disk space/);
  const pending = first.value;
  const otherVolume = await reserveRemuxSpace("other-volume", 2, 100 * MiB);
  otherVolume.release();
  free = blocks(375);
  await pending.check(55n * BigInt(MiB));
  await assert.rejects(pending.check(100n * BigInt(MiB)), /output reached its size limit/);
  free = blocks(270);
  await assert.rejects(pending.check(60n * BigInt(MiB)), /Not enough free disk space/);
  pending.release();
  const next = await reserveRemuxSpace("test-volume", 1, 10 * MiB);
  next.release();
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

test("Remux stream allowlist validates mainstream codecs, dimensions, FPS, channels, and track counts", () => {
  const { validateRemuxStreams } = require(path.join(dist, "main/remux-input.js"));

  const valid = validateRemuxStreams([
    { codec_type: "video", codec_name: "mjpeg", width: 600, height: 900, disposition: { attached_pic: 1 } },
    { codec_type: "video", codec_name: "hevc", width: 3840, height: 2160, avg_frame_rate: "24000/1001" },
    { codec_type: "audio", codec_name: "truehd", channels: 8 },
    { codec_type: "audio", codec_name: "eac3", channels: 6 },
    { codec_type: "subtitle", codec_name: "ass", tags: { language: "eng" } },
    { codec_type: "subtitle", codec_name: "subrip", tags: { language: "ENG" } },
    { codec_type: "subtitle", codec_name: "webvtt", tags: { language: "invalid-lang" } },
    { codec_type: "attachment", codec_name: "ttf" },
  ]);
  assert.deepEqual(valid.video.map((v) => v.ordinal), [1]);
  assert.deepEqual(valid.audio, [{ ordinal: 0, channels: 8, codec: "truehd" }, { ordinal: 1, channels: 6, codec: "eac3" }]);
  assert.deepEqual(valid.subtitles, [
    { ordinal: 1, language: "eng" },
    { ordinal: 2, language: undefined },
  ]);
  assert.deepEqual(valid.assSubtitles, [{ ordinal: 0, language: "eng", codec: "ass" }], "styled subtitles are listed but never remuxed");

  // Unknown VFR avg_frame_rate ("0/0") and high frame rate (120fps) are accepted.
  assert.equal(validateRemuxStreams([
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "0/0" },
    { codec_type: "video", codec_name: "av1", width: 7680, height: 4320, avg_frame_rate: "120000/1001" },
  ]).video.length, 2);

  // Disallowed video and audio codecs are blocked.
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "rawvideo", width: 1920, height: 1080, avg_frame_rate: "24/1" },
  ]), /unsupported video codec/i);
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "mjpeg", width: 1920, height: 1080, avg_frame_rate: "24/1" },
  ]), /unsupported video codec/i);
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "24/1" },
    { codec_type: "audio", codec_name: "wmav2", channels: 2 },
  ]), /unsupported audio codec/i);

  // Missing video track (audio-only or attached-pic-only) is blocked.
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "mjpeg", width: 600, height: 900, disposition: { attached_pic: 1 } },
    { codec_type: "audio", codec_name: "aac", channels: 2 },
  ]), /no supported video track/i);

  // Extreme dimensions, frame rate, and channel counts are blocked.
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "h264", width: 16384, height: 1080, avg_frame_rate: "24/1" },
  ]), /unsupported video dimensions/i);
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "h264", width: 8, height: 8, avg_frame_rate: "24/1" },
  ]), /unsupported video dimensions/i);
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "1000/1" },
  ]), /unsupported video frame rate/i);
  assert.throws(() => validateRemuxStreams([
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "24/1" },
    { codec_type: "audio", codec_name: "aac", channels: 32 },
  ]), /unsupported audio channel layout/i);

  // Excessive video, audio, or total stream counts are blocked; extra subtitles are capped safely.
  const baseVideo = { codec_type: "video", codec_name: "h264", width: 1280, height: 720, avg_frame_rate: "24/1" };
  assert.throws(() => validateRemuxStreams(Array.from({ length: 5 }, () => baseVideo)), /too many video tracks/i);
  assert.throws(() => validateRemuxStreams([
    baseVideo,
    ...Array.from({ length: 25 }, () => ({ codec_type: "audio", codec_name: "aac", channels: 2 })),
  ]), /too many audio tracks/i);
  assert.throws(() => validateRemuxStreams(Array.from({ length: 129 }, () => baseVideo)), /too many streams/i);
  const manySubs = validateRemuxStreams([
    baseVideo,
    ...Array.from({ length: 40 }, () => ({ codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } })),
  ]);
  assert.equal(manySubs.subtitles.length, 40, "every text track is listed so languages are chosen before the limit");
  const { filterTracksForRemux } = require(path.join(dist, "main/track-policy.js"));
  assert.equal(filterTracksForRemux(manySubs).subtitles.length, 32);
});

test("buildRemuxArgs supports lossless container remux and deep-clean re-encoding", () => {
  const { buildRemuxArgs } = require(path.join(dist, "main/remux.js"));
  const hdrStreams = {
    video: [{
      ordinal: 0,
      is10Bit: true,
      colorPrimaries: "bt2020",
      colorTransfer: "smpte2084",
      colorSpace: "bt2020nc",
      colorRange: "tv",
    }, { ordinal: 1, is10Bit: false }],
    audio: [{ ordinal: 0, channels: 8 }],
    subtitles: [{ ordinal: 1, language: "eng" }],
  };
  const sdrStreams = {
    video: [{ ordinal: 0, is10Bit: false }],
    audio: [{ ordinal: 0, channels: 2 }],
    subtitles: [],
  };

  // Default remux uses stream copy and explicit validated mappings.
  const copyArgs = buildRemuxArgs({ streams: hdrStreams, localInput: true, toolLimit: 100_000 });
  assert.ok(copyArgs.includes("-c") && copyArgs[copyArgs.indexOf("-c") + 1] === "copy");
  assert.ok(copyArgs.includes("0:v:0") && copyArgs.includes("0:a:0") && copyArgs.includes("0:s:1"));
  assert.ok(copyArgs.includes("0:v:1"));
  assert.equal(copyArgs[copyArgs.indexOf("-threads") + 1], "2");

  // Deep clean with NVENC on 10-bit HDR preserves HDR10 metadata, uses main10, and re-encodes audio to AAC 512k.
  const nvencArgs = buildRemuxArgs({
    streams: hdrStreams,
    localInput: false,
    toolLimit: 100_000,
    deepClean: true,
    encoder: "hevc_nvenc",
  });
  assert.equal(nvencArgs.includes("copy"), false);
  assert.ok(nvencArgs.includes("0:v:0"));
  assert.equal(nvencArgs.includes("0:v:1"), false);
  assert.equal(nvencArgs[nvencArgs.indexOf("-vf") + 1], "pad=ceil(iw/2)*2:ceil(ih/2)*2");
  assert.equal(nvencArgs[nvencArgs.indexOf("-c:v") + 1], "hevc_nvenc");
  assert.equal(nvencArgs[nvencArgs.indexOf("-profile:v") + 1], "main10");
  assert.equal(nvencArgs[nvencArgs.indexOf("-color_trc") + 1], "smpte2084");
  assert.equal(nvencArgs[nvencArgs.indexOf("-c:a") + 1], "aac");
  assert.equal(nvencArgs[nvencArgs.indexOf("-b:a") + 1], "512k");
  assert.equal(nvencArgs[nvencArgs.indexOf("-c:s") + 1], "srt");
  assert.equal(nvencArgs[nvencArgs.indexOf("-threads") + 1], "4");
  if (process.platform === "win32") {
    assert.equal(nvencArgs[nvencArgs.indexOf("-surfaces") + 1], "8");
    assert.equal(nvencArgs[nvencArgs.indexOf("-rc-lookahead") + 1], "0");
  }

  // Deep clean software fallback uses fast libx264 for 8-bit SDR and libx265 for 10-bit HDR.
  const swSdr = buildRemuxArgs({
    streams: sdrStreams,
    localInput: true,
    toolLimit: 100_000,
    deepClean: true,
    encoder: "libx265",
  });
  assert.equal(swSdr[swSdr.indexOf("-c:v") + 1], "libx264");
  assert.equal(swSdr[swSdr.indexOf("-threads:v") + 1], "4");
  assert.equal(swSdr[swSdr.indexOf("-b:a") + 1], "192k");

  const swHdr = buildRemuxArgs({
    streams: hdrStreams,
    localInput: true,
    toolLimit: 100_000,
    deepClean: true,
    encoder: "libx265",
  });
  assert.equal(swHdr[swHdr.indexOf("-c:v") + 1], "libx265");
  assert.equal(swHdr[swHdr.indexOf("-pix_fmt") + 1], "yuv420p10le");
  assert.equal(swHdr[swHdr.indexOf("-threads:v") + 1], process.platform === "win32" ? "1" : "4");
  assert.equal(swHdr[swHdr.indexOf("-x265-params") + 1], process.platform === "win32"
    ? "pools=none:frame-threads=1:lookahead-threads=1:rc-lookahead=5:bframes=2:ref=2" : "pools=none");
});

test("Deep Clean retries from byte zero with fresh staging after a hardware failure", {
  skip: !["win32", "darwin"].includes(process.platform),
  timeout: 15_000,
}, async () => {
  const filename = path.join(dist, "main/remux.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lumex-deep-clean-"));
  const localPath = path.join(dir, "source.mp4");
  const output = path.join(dir, "output.mkv");
  const bytes = Buffer.from("000000106674797069736f6d00000000", "hex");
  const attempts = [];
  const mocks = {
    "./live-transcode": { detectLiveVideoEncoder: async () => "hevc_nvenc" },
    "./remux-input": {
      ...require(path.join(dist, "main/remux-input.js")),
      probeRemuxStreams: async () => ({ video: [{ ordinal: 0, is10Bit: false }], audio: [], subtitles: [] }),
      launchRemuxTool(_bin, args) {
        const encoder = args[args.indexOf("-c:v") + 1];
        attempts.push(encoder);
        const worker = encoder === "hevc_nvenc"
          ? 'require("node:fs").writeFileSync(1, Buffer.alloc(128)); process.exitCode = -22;'
          : 'require("node:fs").writeFileSync(1, data);';
        return {
          command: process.execPath,
          args: ["-e", `const data = require("node:fs").readFileSync(0); ${worker}`],
          cleanup() {},
        };
      },
    },
  };
  instance.require = (id) => id in mocks ? mocks[id] : Module.prototype.require.call(instance, id);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const { remuxToStaging } = instance.exports;
  const options = { ffmpegBin: process.execPath, ffprobeBin: process.execPath, deepClean: true, softwareEncoderFallback: true };
  const body = () => new Blob([bytes]).stream();
  let reopens = 0;
  const streamInput = {
    filename: "source.mp4",
    body: body(),
    contentLength: bytes.length,
    async reopen() { reopens++; return body(); },
  };
  try {
    await fs.promises.writeFile(localPath, bytes);
    for (const input of [{ filename: "source.mp4", localPath }, streamInput]) {
      attempts.length = 0;
      await remuxToStaging(input, output, options);
      assert.deepEqual(attempts, ["hevc_nvenc", "libx264"]);
      assert.deepEqual(await fs.promises.readFile(output), bytes);
      await fs.promises.unlink(output);
    }
    assert.equal(reopens, 1);
    attempts.length = 0;
    await assert.rejects(remuxToStaging({ ...streamInput, body: body() }, output,
      { ...options, maxOutputBytes: 64 }), /size limit/);
    assert.deepEqual(attempts, ["hevc_nvenc"]);
    assert.equal(reopens, 1);
    assert.equal(fs.existsSync(output), false);

    // Production never sets softwareEncoderFallback: a hardware failure ends Deep Clean.
    const production = { ffmpegBin: process.execPath, ffprobeBin: process.execPath, deepClean: true };
    for (const input of [{ filename: "source.mp4", localPath }, { ...streamInput, body: body() }]) {
      attempts.length = 0;
      await assert.rejects(remuxToStaging(input, output, production), /stays Cleaned/);
      assert.deepEqual(attempts, ["hevc_nvenc"], "no software attempt may start");
      assert.equal(fs.existsSync(output), false, "failed Deep Clean output must be cleaned up");
    }
    assert.equal(reopens, 1, "the source must not be downloaded again");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("Deep Clean refuses to start without a hardware encoder", {
  skip: !["win32", "darwin"].includes(process.platform),
  timeout: 15_000,
}, async () => {
  const filename = path.join(dist, "main/remux.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lumex-deep-clean-nohw-"));
  const localPath = path.join(dir, "source.mp4");
  const output = path.join(dir, "output.mkv");
  const launches = [];
  const mocks = {
    "./gpu-encode": { gpuVideoGeometry: () => null, canEncodeRawNvenc: async () => false },
    "./live-transcode": { detectLiveVideoEncoder: async () => "libx265" },
    "./remux-input": {
      ...require(path.join(dist, "main/remux-input.js")),
      probeRemuxStreams: async () => ({ video: [{ ordinal: 0, is10Bit: true }], audio: [], subtitles: [] }),
      launchRemuxTool(_bin, args) { launches.push(args); throw new Error("no worker may start"); },
    },
  };
  instance.require = (id) => id in mocks ? mocks[id] : Module.prototype.require.call(instance, id);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  try {
    await fs.promises.writeFile(localPath, Buffer.from("000000106674797069736f6d00000000", "hex"));
    await assert.rejects(instance.exports.remuxToStaging({ filename: "source.mp4", localPath }, output,
      { ffmpegBin: process.execPath, ffprobeBin: process.execPath, deepClean: true }),
    (error) => error.message === instance.exports.DEEP_CLEAN_NEEDS_HARDWARE);
    assert.deepEqual(launches, [], "no software encoder may start");
    assert.equal(fs.existsSync(output), false, "the staging file must be cleaned up");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("Deep Clean falls back inside the native FFmpeg sandbox", {
  skip: !["win32", "darwin"].includes(process.platform),
  timeout: 45_000,
}, async (t) => {
  const { findFfmpeg, findFfprobe } = require(path.join(dist, "main/config.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || findFfmpeg();
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || findFfprobe();
  const hasSandbox = process.platform === "win32" ? fs.existsSync(windowsSandboxLauncherPath()) : fs.existsSync(SANDBOX_EXEC_BIN);
  if (!ffmpeg || !ffprobe || !hasSandbox) {
    const reason = "Requires FFmpeg, ffprobe, and the native media sandbox";
    if (process.env.LUMEX_REQUIRE_NATIVE_DEEP_CLEAN === "1") assert.fail(reason);
    return t.skip(reason);
  }

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lumex-deep-clean-native-"));
  const source = path.join(dir, "source.mkv");
  const output = path.join(dir, "output.mkv");
  const filename = path.join(dist, "main/remux.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  const remuxInput = require(path.join(dist, "main/remux-input.js"));
  const hardware = process.platform === "win32" ? "hevc_nvenc" : "hevc_videotoolbox";
  const encoders = [];
  const mocks = {
    "./gpu-encode": { gpuVideoGeometry: () => null },
    "./live-transcode": { detectLiveVideoEncoder: async () => hardware },
    "./remux-input": {
      ...remuxInput,
      launchRemuxTool(bin, args, ...limits) {
        const index = args.indexOf("-c:v") + 1;
        const encoder = args[index];
        encoders.push(encoder);
        // Make the real sandboxed process fail independently of the runner's GPU.
        if (encoder === hardware) {
          args = [...args];
          args[index] = "lumex_test_missing_encoder";
        }
        return remuxInput.launchRemuxTool(bin, args, ...limits);
      },
    },
  };
  instance.require = (id) => id in mocks ? mocks[id] : Module.prototype.require.call(instance, id);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);

  const { DEV_VIDEO_FIXTURE } = require("./ffmpeg-fixtures.cjs");
  try {
    execFileSync(ffmpeg, ["-v", "error", "-i", DEV_VIDEO_FIXTURE, "-t", "1",
      "-vf", "fps=5,scale=255:253", "-map", "0:v:0", "-map", "0:v:0", "-an",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", source],
    { windowsHide: true, timeout: 15_000 });
    await instance.exports.remuxToStaging({ filename: "source.mkv", localPath: source }, output,
      { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, softwareEncoderFallback: true, timeoutMs: 20_000 });
    const { streams } = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_streams", "-of", "json", output],
      { windowsHide: true, timeout: 5_000 }));
    assert.deepEqual(encoders, [hardware, "libx264"]);
    assert.deepEqual(streams.map(({ codec_name, width, height }) => [codec_name, width, height]),
      [["h264", 256, 254]]);
  } finally {
    await fs.promises.rm(source, { force: true });
    await fs.promises.rm(output, { force: true });
    await fs.promises.rmdir(dir);
  }
});

test("Deep Clean accepts fixture expansion and still enforces an explicit output limit", {
  skip: !["win32", "darwin"].includes(process.platform),
  timeout: 120_000,
}, async (t) => {
  const { findFfmpeg, findFfprobe } = require(path.join(dist, "main/config.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || findFfmpeg();
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || findFfprobe();
  const sandbox = process.platform === "win32" ? windowsSandboxLauncherPath() : SANDBOX_EXEC_BIN;
  if (!ffmpeg || !ffprobe || !fs.existsSync(sandbox)) {
    if (process.env.LUMEX_REQUIRE_NATIVE_DEEP_CLEAN === "1") assert.fail("Native media tools required");
    return t.skip("Requires FFmpeg, ffprobe, and the native media sandbox");
  }
  const { remuxToStaging } = require(path.join(dist, "main/remux.js"));
  const { remuxOutputLimit } = require(path.join(dist, "main/remux-resources.js"));
  const source = path.resolve(__dirname, "../fixtures/development-60s.mp4");
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lumex-deep-clean-size-"));
  const output = path.join(dir, "output.mkv");
  // CI runners have no hardware encoder, so this fixture test opts in to the software encoder.
  const options = { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, softwareEncoderFallback: true, timeoutMs: 50_000 };
  try {
    await remuxToStaging({ filename: "fixture.mp4", localPath: source }, output, options);
    assert.ok(fs.statSync(output).size > remuxOutputLimit(fs.statSync(source).size),
      "Fixture must exceed the old remux-only output budget");
    const probe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", output],
      { windowsHide: true, timeout: 10_000 }));
    assert.ok(Number(probe.format.duration) >= 59, "Output must contain the complete clip");
    assert.equal(probe.streams.filter((s) => s.codec_type === "video").length, 1);
    assert.equal(probe.streams.filter((s) => s.codec_type === "audio").length, 1);
    execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-c:v", "rawvideo", "-an", "-f", "null", "-"],
      { windowsHide: true, timeout: 20_000 });
    await fs.promises.unlink(output);
    await assert.rejects(remuxToStaging({ filename: "fixture.mp4", localPath: source }, output,
      { ...options, maxOutputBytes: 1024 * 1024 }), /output reached its size limit/);
    assert.equal(fs.existsSync(output), false, "Rejected output must be cleaned up");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("Deep Clean uses VideoToolbox for one playable primary video track", {
  skip: process.platform !== "darwin" || process.env.LUMEX_TEST_VIDEOTOOLBOX !== "1",
  timeout: 45_000,
}, async () => {
  const { findFfmpeg, findFfprobe } = require(path.join(dist, "main/config.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || findFfmpeg();
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || findFfprobe();
  assert.ok(ffmpeg && ffprobe && fs.existsSync(SANDBOX_EXEC_BIN));
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lumex-videotoolbox-"));
  const source = path.join(dir, "source.mkv");
  const output = path.join(dir, "output.mkv");
  const filename = path.join(dist, "main/remux.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  const remuxInput = require(path.join(dist, "main/remux-input.js"));
  const encoders = [];
  instance.require = (id) => {
    if (id === "./remux-input") return {
      ...remuxInput,
      launchRemuxTool(bin, args, ...limits) {
        encoders.push(args[args.indexOf("-c:v") + 1]);
        return remuxInput.launchRemuxTool(bin, args, ...limits);
      },
    };
    return Module.prototype.require.call(instance, id);
  };
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  try {
    execFileSync(ffmpeg, ["-v", "error", "-f", "rawvideo", "-video_size", "255x253", "-pixel_format", "yuv444p",
      "-framerate", "5", "-i", "/dev/urandom", "-frames:v", "5",
      "-map", "0:v", "-map", "0:v", "-c:v", "libx264", "-pix_fmt", "yuv444p", source],
    { timeout: 15_000 });
    await instance.exports.remuxToStaging({ filename: "source.mkv", localPath: source }, output,
      { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, deepClean: true, timeoutMs: 20_000 });
    assert.deepEqual(encoders, ["hevc_videotoolbox"], "Hardware encoding must succeed without software retry");
    const { streams } = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_streams", "-of", "json", output],
      { timeout: 5_000 }));
    assert.deepEqual(streams.map(({ codec_name, width, height }) => [codec_name, width, height]),
      [["hevc", 256, 254]]);
    execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-c:v", "rawvideo", "-f", "null", "-"], { timeout: 10_000 });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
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

/** The profile allows exec of exactly `executable` (canonicalized) and denies any other binary. */
// Folders macOS protects with TCC (packaged-app check: docs/development/platform-verification.md). Sandboxed
// workers must be refused by Seatbelt even when Lumex has been granted access.
const TCC_FOLDERS = ["Downloads", "Desktop", "Documents"].map((name) => path.join(os.homedir(), name));

function assertExecPinned(profile, executable, env) {
  assert.ok(!profile.includes("process-exec*"), "Seatbelt profile must not allow exec of any binary");
  const execRules = profile.split("\n").filter((line) => line.includes("process-exec"));
  assert.deepEqual(execRules, [`(allow process-exec (literal ${JSON.stringify(canonicalizePath(executable))}))`]);
  for (const other of ["/usr/bin/true", "/usr/bin/curl"]) {
    const res = spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, other], { encoding: "utf8", env, timeout: 10_000 });
    assert.notEqual(res.status, 0, `${other} must not start under a profile pinned to ${executable}`);
    assert.match(res.stderr, /Operation not permitted/, `${other} exec must be denied by Seatbelt`);
  }
}

test("Lumex Player runs as a separate PID and fails with EPERM reading rclone.conf and .lumex-sync.json", {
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
  const decoySync = path.join(decoyDir, ".lumex-sync.json");
  fs.writeFileSync(decoyRclone, "secret-rclone-config");
  fs.writeFileSync(decoySync, '{"token":"secret-sync-token"}');
  t.after(() => {
    fs.rmSync(socketDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(decoyDir, { recursive: true, force: true });
  });

  const profileFor = (executable) => buildPlayerSandboxProfile({
    executable,
    socketDir,
    tempDir,
    readOnlyDirs: [nativeMacAssets()],
    allowLoopbackTcp: true,
    loopbackPort: 1,
  });
  const profile = profileFor(helperBin);
  const env = createSanitizedEnv({ homeDir: tempDir, tmpDir: tempDir });
  assertExecPinned(profile, helperBin, env);

  const sensitiveTargets = [
    decoyRclone,
    decoySync,
    ...[
      path.join(os.homedir(), ".config", "rclone", "rclone.conf"),
      path.resolve(appRoot, "..", ".lumex-sync.json"),
      path.join(os.homedir(), "Library", "Application Support", "Lumex", ".lumex-sync.json"),
    ].filter((p) => fs.existsSync(p)),
  ];

  const launcher = path.join(path.dirname(helperBin), "lumex-sandbox");
  assert.ok(fs.existsSync(launcher), "the helper bundle must ship lumex-sandbox");
  const launches = [
    [SANDBOX_EXEC_BIN, ["-p", profile, helperBin]],
    [launcher, ["--mem-mib", "8192", "-p", profile, "--", helperBin]],
  ];
  for (const [target, [command, prefix]] of sensitiveTargets.flatMap((t) => launches.map((l) => [t, l]))) {
    const result = await new Promise((resolve, reject) => {
      const proc = spawn(command, [...prefix, "--verify-sandbox-deny", target], {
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
    assert.notEqual(result.pid, process.pid, "Lumex Player must run in a separate PID");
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
    }))).then((out) => {
      // TCC-protected folders: the player must not list or read them (stat is
      // checked in "Lumex Player's Seatbelt profile hides file metadata").
      for (const dir of ${JSON.stringify(TCC_FOLDERS)}) {
        try { require("node:fs").readdirSync(dir); out.push(["readdir " + dir, "ALLOWED"]); }
        catch (err) { out.push(["readdir " + dir, err.code]); }
      }
      console.log(JSON.stringify(out));
    });
  `;
  const netRes = spawnSync(SANDBOX_EXEC_BIN, ["-p", profileFor(process.execPath), process.execPath, "-e", netProbeScript], {
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  assert.equal(netRes.status, 0, netRes.stderr);
  const netResults = Object.fromEntries(JSON.parse(netRes.stdout.trim()));
  assert.equal(netResults["1.1.1.1"], "EPERM", "External internet TCP must be blocked with EPERM");
  assert.equal(netResults["192.168.1.1"], "EPERM", "LAN TCP must be blocked with EPERM");
  assert.notEqual(netResults["127.0.0.1"], "EPERM", "Loopback TCP must be permitted for Drive proxy");
  for (const dir of TCC_FOLDERS) {
    assert.equal(netResults[`readdir ${dir}`], "EPERM", `Player must not list TCC-protected ${dir}`);
  }
  assert.doesNotMatch(profile, /tccd/, "The player must not reach tccd to raise a privacy prompt");
});

test("Lumex Player's Seatbelt profile hides file metadata and non-hardware sysctls", {
  skip: process.platform !== "darwin" && "macOS Seatbelt isolation test",
}, (t) => {
  const workDir = fs.mkdtempSync(path.join("/tmp", "gw-player-meta-"));
  const movieDir = path.join(workDir, "Movies");
  fs.mkdirSync(movieDir);
  const movie = path.join(movieDir, "movie.mkv");
  const sibling = path.join(movieDir, "private-notes.txt");
  fs.writeFileSync(movie, "movie");
  fs.writeFileSync(sibling, "secret");
  const secretDir = fs.mkdtempSync(path.join("/tmp", "gw-player-secret-"));
  const secret = path.join(secretDir, "rclone.conf");
  fs.writeFileSync(secret, "secret");
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(secretDir, { recursive: true, force: true });
  });
  const env = createSanitizedEnv({ homeDir: workDir, tmpDir: workDir });
  const profileFor = (executable) => buildPlayerSandboxProfile({
    executable,
    tempDir: path.join(workDir, "tmp"),
    readOnlyDirs: [nativeMacAssets()],
    localFilePath: movie,
    allowLoopbackTcp: false,
  });
  assert.doesNotMatch(profileFor("/usr/bin/stat"), /^\(allow file-read-metadata\)$/m, "stat() must not be unrestricted");
  assert.doesNotMatch(profileFor("/usr/bin/stat"), /^\(allow sysctl-read\)$/m, "sysctl reads must not be unrestricted");
  assert.doesNotMatch(profileFor("/usr/bin/stat"), /kern\.(proc|hostname|boottime)|"net\./, "process list, hostname, boot time and interfaces stay hidden");

  // stat() works for the movie, its folders and the system, and fails with EPERM
  // anywhere else, so a compromised player cannot probe for file names or sizes.
  const statUnder = (file) => {
    const res = spawnSync(SANDBOX_EXEC_BIN, ["-p", profileFor("/usr/bin/stat"), "/usr/bin/stat", "-f", "%z", file],
      { encoding: "utf8", env, timeout: 10_000 });
    if (res.status === 0) return "ALLOWED";
    return /Operation not permitted/.test(res.stderr) ? "EPERM" : res.stderr.trim();
  };
  for (const file of [movie, movieDir, "/System/Library/CoreServices/SystemVersion.plist", "/private/etc/localtime"]) {
    assert.equal(statUnder(file), "ALLOWED", `The player must stat ${file}`);
  }
  for (const file of [sibling, secret, secretDir, path.join(os.homedir(), ".config"), ...TCC_FOLDERS]) {
    if (fs.existsSync(file)) assert.equal(statUnder(file), "EPERM", `The player must not stat ${file}`);
  }

  // hw.* (CPU count and features for FFmpeg and Metal) still works; kern.hostname does not.
  const underProfile = (bin, args) => spawnSync(SANDBOX_EXEC_BIN, ["-p", profileFor(bin), bin, ...args],
    { encoding: "utf8", env, timeout: 10_000 });
  const cpus = underProfile("/usr/bin/getconf", ["_NPROCESSORS_ONLN"]);
  assert.equal(cpus.status, 0, cpus.stderr);
  assert.equal(Number(cpus.stdout.trim()), os.availableParallelism());
  const hostname = underProfile("/bin/hostname", []);
  assert.notEqual(hostname.status, 0, `hostname must fail under the player profile, got ${hostname.stdout.trim()}`);
  assert.match(hostname.stderr, /Operation not permitted/);
});

test("macOS packaging refuses a Lumex.app that TCC would let record audio or video", {
  skip: process.platform !== "darwin" && "macOS code signing test",
}, (t) => {
  // A sandboxed Lumex Player that already plays audio can still open microphone
  // input through coreaudiod; TCC refuses it only because Lumex.app is hardened
  // and lacks the capture entitlements, so packaging must keep it that way.
  const { verifyNoMediaCapture } = require(path.join(appRoot, "scripts", "verify-mac-signature.cjs"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-sign-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const entitlementsFile = path.join(workDir, "audio-input.plist");
  fs.writeFileSync(entitlementsFile, '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>\n');
  const makeApp = (name, signArgs, helperSignArgs) => {
    const app = path.join(workDir, name, "Lumex.app");
    const bundles = [[app, signArgs]];
    if (helperSignArgs) bundles.unshift([path.join(app, "Contents", "Helpers", "Lumex Player.app"), helperSignArgs]);
    for (const [bundle] of bundles) {
      fs.mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true });
      fs.copyFileSync("/usr/bin/true", path.join(bundle, "Contents", "MacOS", path.basename(bundle, ".app")));
      fs.writeFileSync(path.join(bundle, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>${path.basename(bundle, ".app")}</string><key>CFBundleIdentifier</key><string>local.test.${name}.${path.basename(bundle, ".app").replace(/ /g, "")}</string></dict></plist>\n`);
    }
    for (const [bundle, args] of bundles) execFileSync("/usr/bin/codesign", ["-s", "-", "-f", ...args, bundle], { stdio: "ignore" });
    return app;
  };
  verifyNoMediaCapture(makeApp("ok", ["--options", "runtime"], ["--options", "runtime"]));
  assert.throws(() => verifyNoMediaCapture(makeApp("no-runtime", [])), /hardened runtime/);
  assert.throws(() => verifyNoMediaCapture(makeApp("mic", ["--options", "runtime", "--entitlements", entitlementsFile])),
    /audio-input/);
  assert.throws(() => verifyNoMediaCapture(makeApp("helper-mic", ["--options", "runtime"],
    ["--options", "runtime", "--entitlements", entitlementsFile])), /Lumex Player\.app must not have com\.apple\.security\.device\.audio-input/);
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
  const ffprobeProfile = buildFfprobeSandboxProfile({ ffprobeBin, localFilePath: targetFile });
  const env = createSanitizedEnv();
  assertExecPinned(ffprobeProfile, ffprobeBin, env);
  const versionRes = spawnSync(SANDBOX_EXEC_BIN, ["-p", ffprobeProfile, ffprobeBin, "-version"], { encoding: "utf8", env, timeout: 10_000 });
  assert.equal(versionRes.status, 0, `ffprobe must start under its own exec-pinned profile: ${versionRes.stderr}`);
  const profile = buildFfprobeSandboxProfile({ ffprobeBin, executable: process.execPath, localFilePath: targetFile });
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
    for (const [label, p] of [
      ["statTarget", ${JSON.stringify(canonTarget)}],
      ["statSibling", ${JSON.stringify(canonSibling)}],
      ["statHome", ${JSON.stringify(path.join(os.homedir(), "Library"))}],
    ]) {
      try { fs.statSync(p); out[label] = "ALLOWED"; }
      catch (err) { out[label] = err.code; }
    }
    // TCC-protected folders: Seatbelt must refuse them whatever Lumex has been granted.
    out.tcc = {};
    for (const dir of ${JSON.stringify(TCC_FOLDERS)}) {
      for (const [op, fn] of [["stat", fs.statSync], ["readdir", fs.readdirSync]]) {
        try { fn(dir); out.tcc[op + " " + dir] = "ALLOWED"; }
        catch (err) { out.tcc[op + " " + dir] = err.code; }
      }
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
  const encodeOptions = { ffprobeBin, executable: process.execPath, localFilePath: targetFile, allowVideoEncoding: true };
  const encoding = buildFfprobeSandboxProfile(encodeOptions);
  const scaling = buildFfprobeSandboxProfile({ ...encodeOptions, allowVideoDecoding: true });
  const decoderGrant = '(allow mach-lookup (global-name "com.apple.coremedia.videodecoder"))';
  assert.equal(scaling.replace(decoderGrant + "\n", ""), encoding);
  assert.doesNotMatch(encoding, /videodecoder/);
  assert.doesNotMatch(profile, /videoencoder|videodecoder/);
  assert.doesNotMatch(buildFfprobeSandboxProfile({ ffprobeBin, allowVideoDecoding: true }), /videodecoder/);
  for (const checkedProfile of [profile, encoding, scaling]) {
    const checkRes = spawnSync(SANDBOX_EXEC_BIN, ["-p", checkedProfile, process.execPath, "-e", probeCheck], {
      encoding: "utf8",
      env,
      timeout: 10_000,
    });
    assert.equal(checkRes.status, 0, checkRes.stderr);
    const parsed = JSON.parse(checkRes.stdout.trim());
    assert.equal(parsed.target, "ALLOWED", "Exact canonicalized target file must be readable");
    assert.equal(parsed.sibling, "EPERM", "Sibling file outside target literal must fail with EPERM");
    assert.equal(parsed.rcloneConf, "EPERM", "Home directory rclone.conf must fail with EPERM");
    assert.equal(parsed.statTarget, "ALLOWED", "The target file's metadata must be readable");
    assert.equal(parsed.statSibling, "EPERM", "Sibling file metadata must fail with EPERM");
    assert.equal(parsed.statHome, "EPERM", "Home folder metadata must fail with EPERM");
    for (const [check, result] of Object.entries(parsed.tcc)) {
      assert.equal(result, "EPERM", `TCC-protected folder ${check} must fail with EPERM`);
    }
    assert.doesNotMatch(checkedProfile, /tccd/, "No worker may reach tccd to raise a privacy prompt");
    assert.equal(parsed.net["1.1.1.1"], "EPERM", "External network must fail with EPERM");
    assert.equal(parsed.net["127.0.0.1"], "EPERM", "Even loopback network must fail with EPERM inside ffprobe sandbox");
  }

  // The bundled minimal FFmpeg links only system libraries, so its profile gets no
  // Homebrew access; a Homebrew FFmpeg (source builds) still needs its prefix.
  assert.doesNotMatch(buildFfprobeSandboxProfile({ ffprobeBin: path.join(os.tmpdir(), "Lumex.app", "bin", "ffprobe") }),
    /homebrew/, "The bundled FFmpeg profile must not read /opt/homebrew");
  assert.match(buildFfprobeSandboxProfile({ ffprobeBin: "/opt/homebrew/bin/ffprobe" }), /\(subpath "\/opt\/homebrew"\)/);
  // Source builds may find FFmpeg in the data folder, next to credentials: only the binary is readable.
  const besideTool = path.join(fs.realpathSync(os.tmpdir()), "lumex-data");
  const looseProfile = buildFfprobeSandboxProfile({ ffprobeBin: path.join(besideTool, "ffprobe") });
  assert.ok(looseProfile.includes(`(literal "${path.join(besideTool, "ffprobe")}")`));
  assert.ok(!looseProfile.includes(`(subpath "${besideTool}")`));

  // 5. Only hw.* sysctls: FFmpeg and its codecs still see the CPU count and arm64
  // feature flags (a denied query silently drops to one thread), but kern.* (process
  // list and arguments, hostname) is denied. Node aborts without kern.*, so check
  // with getconf (sysconf -> hw.*) and hostname/uname (kern.hostname, kern.ostype).
  const underProfile = (bin, args) => spawnSync(SANDBOX_EXEC_BIN, [
    "-p", buildFfprobeSandboxProfile({ ffprobeBin, executable: bin, localFilePath: targetFile }), bin, ...args,
  ], { encoding: "utf8", env, timeout: 10_000 });
  for (const name of ["_NPROCESSORS_ONLN", "_NPROCESSORS_CONF"]) {
    const res = underProfile("/usr/bin/getconf", [name]);
    assert.equal(res.status, 0, `getconf ${name} must work: ${res.stderr}`);
    assert.equal(Number(res.stdout.trim()), os.availableParallelism(), `getconf ${name} must report the real CPU count`);
  }
  for (const [bin, args] of [["/bin/hostname", []], ["/usr/bin/uname", ["-n"]]]) {
    const res = underProfile(bin, args);
    assert.notEqual(res.status, 0, `${bin} must fail without kern.* sysctls, got ${res.stdout.trim()}`);
    assert.match(res.stderr, /Operation not permitted/);
  }
});

/** The first regular file found under `dir` (breadth-first, shallow), or undefined. */
function findReadableFile(dir, depth = 3) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isFile()) {
      try { fs.accessSync(p, fs.constants.R_OK); return p; } catch { /* Try the next one. */ }
    }
  }
  if (depth === 0) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findReadableFile(path.join(dir, entry.name), depth - 1);
    if (found) return found;
  }
  return undefined;
}

test("Seatbelt keeps Homebrew data, /usr/local and network preferences away from bundled workers", {
  skip: process.platform !== "darwin" && "macOS Seatbelt isolation test",
}, (t) => {
  // /bin/cat is a system binary, so neither profile grants it a Homebrew prefix.
  const reader = "/bin/cat";
  const workDir = fs.mkdtempSync(path.join("/tmp", "gw-system-read-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const env = createSanitizedEnv({ homeDir: workDir, tmpDir: workDir });
  const readUnder = (profile, file) => {
    const res = spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, reader, file], { encoding: "utf8", env, timeout: 10_000 });
    if (res.status === 0) return "ALLOWED";
    return /Operation not permitted/.test(res.stderr) ? "EPERM" : res.stderr.trim();
  };

  // Files that exist on this Mac; Homebrew, /usr/local and loginwindow are optional.
  const denied = [
    findReadableFile("/usr/local"),
    findReadableFile("/opt/homebrew/etc"),
    findReadableFile("/opt/homebrew/var"),
  ].filter(Boolean);
  const loginwindow = "/Library/Preferences/com.apple.loginwindow.plist";
  const networkConfig = findReadableFile("/Library/Preferences/SystemConfiguration", 0);

  const ffmpegProfile = buildFfprobeSandboxProfile({
    ffprobeBin: path.join(workDir, "Lumex.app", "bin", "ffprobe"),
    executable: reader,
  });
  const playerProfile = buildPlayerSandboxProfile({
    executable: reader,
    tempDir: workDir,
    readOnlyDirs: [nativeMacAssets()],
    allowLoopbackTcp: false,
  });
  for (const [name, profile] of [["FFmpeg", ffmpegProfile], ["player", playerProfile]]) {
    assert.doesNotMatch(profile, /^\s*\(subpath "\/usr"\)$/m, `The ${name} profile must not read all of /usr`);
    assert.ok(profile.includes('(require-all (subpath "/usr") (require-not (subpath "/usr/local")))'),
      `The ${name} profile must read /usr without /usr/local`);
    assert.doesNotMatch(profile, /^\s*\(subpath "\/(opt\/homebrew|usr\/local)"\)$/m, `The ${name} profile must not read a Homebrew prefix`);
    assert.equal(readUnder(profile, "/usr/bin/true"), "ALLOWED", `The ${name} profile must still read /usr/bin`);
    assert.equal(readUnder(profile, "/System/Library/CoreServices/SystemVersion.plist"), "ALLOWED");
    for (const file of denied) {
      assert.equal(readUnder(profile, file), "EPERM", `The ${name} profile must not read ${file}`);
    }
  }

  // The player reads three files in /Library/Preferences, not VPN, Wi-Fi or login details.
  assert.ok(!playerProfile.includes('(subpath "/Library/Preferences")'), "The player must not read all of /Library/Preferences");
  assert.equal(readUnder(playerProfile, "/Library/Preferences/.GlobalPreferences.plist"), "ALLOWED");
  for (const file of [loginwindow, networkConfig, "/Library/Preferences/com.apple.networkextension.plist"]) {
    if (file && fs.existsSync(file)) assert.equal(readUnder(playerProfile, file), "EPERM", `The player must not read ${file}`);
  }

  // Source builds that run a Homebrew mpv or FFmpeg still get that prefix (and only it).
  assert.match(buildPlayerSandboxProfile({ executable: "/opt/homebrew/bin/mpv", allowLoopbackTcp: false }),
    /\(subpath "\/opt\/homebrew"\)/);
  assert.doesNotMatch(buildPlayerSandboxProfile({ executable: "/opt/homebrew/bin/mpv", allowLoopbackTcp: false }),
    /^\s*\(subpath "\/usr\/local"\)$/m);
  assert.match(buildPlayerSandboxProfile({ executable: "/usr/local/bin/mpv", allowLoopbackTcp: false }),
    /^\s*\(subpath "\/usr\/local"\)$/m);
});

test("Loopback proxy rejects non-loopback Host headers with 403 (DNS-rebinding defense)", async (t) => {
  const rcloneBin = spawnSync("rclone", ["version"], { encoding: "utf8", windowsHide: true }).status === 0 ? "rclone" : null;
  if (!rcloneBin) return t.skip("rclone is not available");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gw-host-check-"));
  const testConf = path.join(tmp, "rclone.conf");
  fs.writeFileSync(testConf, "[movies-crypt]\ntype = local\n");

  const prevConf = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = testConf;
  const rcloneMod = freshRclone(path.join(dist, "main"));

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

test("Child process env strips LUMEX_SYNC_TOKEN and all parent secrets across helper and ffprobe", async (t) => {
  const secretVars = {
    LUMEX_SYNC_TOKEN: "secret-sync-token-123",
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

  // 2. ffprobe spawn env check
  const ffprobeEnvs = [];
  const tmpFile = path.join(os.tmpdir(), `gw-env-probe-${process.pid}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex"));
  t.after(() => fs.rmSync(tmpFile, { force: true }));
  const mediaFile = path.join(dist, "main/media-probe.js");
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

test("Player profiles reject invalid proxy ports and limit test snapshots to one file", () => {
  const options = { executable: process.execPath, allowLoopbackTcp: true };
  for (const loopbackPort of [undefined, null, 0, -1, 65536, 1.5, NaN, "1234"]) {
    assert.throws(() => buildPlayerSandboxProfile({ ...options, loopbackPort }), /valid loopback proxy port/);
  }
  const snapshotPath = path.join(os.tmpdir(), "lumex-snapshot-test", "frame.png");
  const profile = buildPlayerSandboxProfile({ ...options, allowLoopbackTcp: false, snapshotPath });
  assert.doesNotMatch(profile, /remote tcp/);
  assert.match(profile, /\(literal "[^"]*lumex-snapshot-test[^"]*frame\.png"\)/);
  assert.doesNotMatch(profile, /\(subpath "[^"]*lumex-snapshot-test/);
});

test("Seatbelt keeps local movies and writable caches readable but non-executable", {
  skip: process.platform !== "darwin",
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-map-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, "check");
  const movie = path.join(dir, "fixture.dylib");
  const cacheDir = path.join(dir, "cache");
  const cached = path.join(cacheDir, "fixture.dylib");
  fs.mkdirSync(cacheDir);
  execFileSync("xcrun", ["clang", "-dynamiclib", "-x", "c", "-", "-o", movie], {
    input: "int fixture(void) { return 1; }",
  });
  fs.copyFileSync(movie, cached);
  execFileSync("xcrun", ["clang", "-x", "c", "-", "-o", executable], {
    input: `#include <dlfcn.h>
      #include <fcntl.h>
      #include <stdio.h>
      int main(int argc, char **argv) {
        if (open(argv[1], O_RDONLY) < 0) return 1;
        if (dlopen(argv[1], RTLD_NOW | RTLD_LOCAL)) return 0;
        puts(dlerror());
        return 2;
      }`,
  });
  const profile = buildPlayerSandboxProfile({ executable, cacheDir, localFilePath: movie, allowLoopbackTcp: false });
  for (const file of [movie, cached]) {
    execFileSync(executable, [file]); // Control verifies both copies load outside Seatbelt.
    const result = spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, executable, file], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /sandbox blocked mmap|operation not permitted/i);
  }
});

test("Seatbelt allows writing the smoke snapshot but denies writes beside it", {
  skip: process.platform !== "darwin",
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-frame-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snapshotPath = path.join(dir, "frame.png");
  const executable = "/usr/bin/touch";
  const profile = buildPlayerSandboxProfile({ executable, snapshotPath, allowLoopbackTcp: false });
  const touch = file => spawnSync(SANDBOX_EXEC_BIN, ["-p", profile, executable, file], { encoding: "utf8", timeout: 5000 });
  const allowed = touch(snapshotPath);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(fs.existsSync(snapshotPath));
  assert.match(touch(path.join(dir, "other.png")).stderr, /Operation not permitted/);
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
    executable: process.execPath,
    socketDir,
    tempDir,
    readOnlyDirs: [nativeMacAssets()],
    allowLoopbackTcp: true,
    loopbackPort: allowedPort,
  });
  assert.match(profile, new RegExp(`\\(remote tcp "localhost:${allowedPort}"\\)`));
  assert.ok(!profile.includes("(allow mach-lookup)"), "Player Seatbelt profile must not grant wildcard mach-lookup");
  assert.ok(!profile.includes("global-name-prefix"), "Player Seatbelt profile must not grant wildcard mach-lookup prefixes");
  assert.ok(!profile.includes("(allow iokit-open)"), "Player Seatbelt profile must not grant unrestricted iokit-open");
  assert.ok(profile.includes('(iokit-user-client-class "IOSurfaceRootUserClient")'), "Player Seatbelt profile must allow IOSurfaceRootUserClient");
  assert.ok(profile.includes('(iokit-user-client-class "AGXDeviceUserClient")'), "Player Seatbelt profile must allow AGXDeviceUserClient");
  assert.ok(!profile.includes("ipc-posix-shm"), "Player Seatbelt profile must not grant POSIX shared memory access");
  for (const denied of [
    "com.apple.pasteboard",
    "com.apple.SecurityServer",
    "com.apple.dock.server",
    "com.apple.CoreServices.coreservicesd",
    "com.apple.coreservices.launchservicesd",
    "com.apple.windowmanager.server",
    "com.apple.PowerManagement.control",
    "com.apple.cfprefsd.daemon",
    "com.apple.distributed_notifications@Uv3",
  ]) {
    assert.ok(!profile.includes(denied), `Player Seatbelt profile must not allow ${denied}`);
  }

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

test("Renderer URL allowlist, diagnostic log permissions, DLNA LAN selection, and sync sanitization", async (t) => {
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
      getDlnaState: () => ({ status: "stopped", name: "Lumex" }),
      getDlnaSettings: () => ({ name: "Lumex", requireApproval: true, cleanedOnly: false, idleTimeoutMinutes: 30, allowedIps: [], blockedIps: [] }),
      updateDlnaSettings: () => ({ name: "Lumex", requireApproval: true, cleanedOnly: false, idleTimeoutMinutes: 30, allowedIps: [], blockedIps: [] }),
      respondDlnaDevice: () => ({ status: "stopped", name: "Lumex" }),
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
  const mainDir = path.join(dist, "main");
  const ipcSubdir = path.join(mainDir, "ipc") + path.sep;
  const loadedIpc = new Map();
  const loadIpcFile = (targetFile) => {
    if (loadedIpc.has(targetFile)) return loadedIpc.get(targetFile);
    const mod = new Module(targetFile, module);
    mod.filename = targetFile;
    mod.paths = Module._nodeModulePaths(path.dirname(targetFile));
    loadedIpc.set(targetFile, mod.exports);
    mod.require = (req) => {
      if (req in ipcMocks) return ipcMocks[req];
      if (req.startsWith(".")) {
        const resolved = path.resolve(path.dirname(targetFile), req);
        const relFromMain = "./" + path.relative(mainDir, resolved).replace(/\\/g, "/");
        if (relFromMain in ipcMocks) return ipcMocks[relFromMain];
        const jsFile = resolved.endsWith(".js") ? resolved : `${resolved}.js`;
        if (jsFile.startsWith(ipcSubdir) && fs.existsSync(jsFile)) return loadIpcFile(jsFile);
      }
      return Module.prototype.require.call(mod, req);
    };
    mod._compile(fs.readFileSync(targetFile, "utf8"), targetFile);
    loadedIpc.set(targetFile, mod.exports);
    return mod.exports;
  };
  const { isAllowedRendererUrl, registerIpcHandlers } = loadIpcFile(ipcFile);
  const rendererHtml = path.join(dist, "renderer", "index.html");
  const { pathToFileURL } = require("node:url");
  assert.equal(isAllowedRendererUrl(pathToFileURL(rendererHtml).href, rendererHtml), true);
  assert.equal(isAllowedRendererUrl("file:///tmp/evil.html", rendererHtml), false);
  assert.equal(isAllowedRendererUrl("https://evil.example/index.html", rendererHtml), false);
  assert.equal(isAllowedRendererUrl("javascript:alert(1)", rendererHtml), false);
  const fakeMainFrame = { url: "file:///tmp/evil.html" };
  const fakeWebContents = { mainFrame: fakeMainFrame };
  registerIpcHandlers(() => ({ isDestroyed: () => false, webContents: fakeWebContents }));
  const getAppInfo = registered.get("lumex:getAppInfo");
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
  const { selectPrivateLanAddress } = require(path.join(dist, "main/lan-network.js"));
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
});


test("macOS worker RSS watchdog kills over-budget workers and leaves peers alive", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async (t) => {
  const { watchMacWorkerMemory } = require(path.join(dist, "main/mac-worker-limits.js"));
  const peer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const worker = spawn(process.execPath, ["-e", "global.data = Buffer.alloc(128 * 1024 * 1024, 1); setInterval(() => {}, 1000)"]);
  t.after(() => { peer.kill("SIGKILL"); worker.kill("SIGKILL"); });
  watchMacWorkerMemory(peer, 768);
  watchMacWorkerMemory(worker, 64);
  const [code, signal] = await once(worker, "exit");
  assert.equal(code, null);
  assert.equal(signal, "SIGKILL");
  assert.equal(peer.exitCode, null);
  assert.equal(peer.signalCode, null);
  const dispose = watchMacWorkerMemory(peer, 768);
  dispose(); dispose();
  peer.kill("SIGTERM");
  await once(peer, "exit");
});

test("macOS worker RSS watchdog handles spawn failure", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async () => {
  const { watchMacWorkerMemory } = require(path.join(dist, "main/mac-worker-limits.js"));
  const missing = spawn("/nonexistent-lumex-worker");
  watchMacWorkerMemory(missing, 768);
  await new Promise(resolve => missing.once("error", resolve));
});

test("macOS worker RSS watchdog fails closed after repeated sampling errors", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async () => {
  const filename = path.join(dist, "main/mac-worker-limits.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  let samples = 0;
  instance.require = req => req === "node:child_process" ? {
    execFile(_bin, _args, _options, callback) {
      samples++;
      setImmediate(() => callback(new Error("ps unavailable"), ""));
      return { unref() {}, kill() {} };
    },
  } : Module.prototype.require.call(instance, req);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const child = new EventEmitter();
  child.pid = 123;
  child.exitCode = null;
  child.signalCode = null;
  const killed = new Promise(resolve => {
    child.kill = signal => { resolve(signal); return true; };
  });
  instance.exports.watchMacWorkerMemory(child, 768);
  // The production watcher is deliberately unref'd; keep this test alive.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    assert.equal(await killed, "SIGKILL");
    assert.equal(samples, 3);
  } finally { clearInterval(keepAlive); }
});

test("macOS ps CPU time parser handles BSD ps formats", () => {
  const { parsePsCpuTimeMs } = require(path.join(dist, "main/mac-worker-limits.js"));
  assert.equal(parsePsCpuTimeMs("0:00.05"), 50);
  assert.equal(parsePsCpuTimeMs("1:02.50"), 62_500);
  assert.equal(parsePsCpuTimeMs("01:02:03"), 3_723_000);
  assert.equal(parsePsCpuTimeMs("01:02:03.45"), 3_723_450);
  assert.equal(parsePsCpuTimeMs("2-01:02:03"), (2 * 86_400 + 3_723) * 1000);
  assert.equal(Number.isNaN(parsePsCpuTimeMs("")), true);
  assert.equal(Number.isNaN(parsePsCpuTimeMs("not-a-time")), true);
});

test("macOS worker CPU-rate throttle pauses over-budget workers with SIGSTOP/SIGCONT", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async () => {
  const filename = path.join(dist, "main/mac-worker-limits.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  let sampleIndex = 0;
  // Report 0:00.00 on first sample, then 0:05.00 (5000 ms CPU in ~2000 ms wall) on second sample.
  const outputs = ["456 1024 0:00.00\n", "456 1024 0:05.00\n", "456 1024 0:05.00\n"];
  instance.require = req => req === "node:child_process" ? {
    execFile(_bin, _args, _options, callback) {
      const out = outputs[Math.min(sampleIndex++, outputs.length - 1)];
      setImmediate(() => callback(null, out));
      return { unref() {}, kill() {} };
    },
  } : req === "node:os" ? {
    cpus: () => [{}, {}],
  } : Module.prototype.require.call(instance, req);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const child = new EventEmitter();
  child.pid = 456;
  child.exitCode = null;
  child.signalCode = null;
  const signals = [];
  let resolveStop;
  const stopped = new Promise(resolve => { resolveStop = resolve; });
  child.kill = signal => {
    signals.push(signal);
    if (signal === "SIGSTOP") resolveStop();
    return true;
  };
  const dispose = instance.exports.watchMacWorkerMemory(child, 768, 25);
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await stopped;
    assert.deepEqual(signals, ["SIGSTOP"]);
    // Disposing while paused must resume the child so it is never left stopped.
    dispose();
    assert.deepEqual(signals, ["SIGSTOP", "SIGCONT"]);
  } finally {
    clearInterval(keepAlive);
  }
});

function loadMacWorkerLimitsHarness({ execFile, cpus = () => [{}, {}], warn = console.warn }) {
  const filename = path.join(dist, "main/mac-worker-limits.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  instance.require = (req) => {
    if (req === "node:child_process") return { execFile };
    if (req === "node:os") return { cpus };
    return Module.prototype.require.call(instance, req);
  };
  const intervals = new Map();
  let nextIntervalId = 1;
  let nowMs = 1000;
  const fakeSetInterval = (fn, ms) => {
    const id = nextIntervalId++;
    const handle = { id, fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
    intervals.set(id, handle);
    return handle;
  };
  const fakeClearInterval = (handle) => {
    if (handle) intervals.delete(handle.id);
  };
  const fakePerformance = { now: () => nowMs };
  const code = fs.readFileSync(filename, "utf8");
  const fn = new Function(
    "exports", "require", "module", "__filename", "__dirname",
    "setInterval", "clearInterval", "performance", "console",
    code,
  );
  fn(
    instance.exports, instance.require, instance, filename, path.dirname(filename),
    fakeSetInterval, fakeClearInterval, fakePerformance, { ...console, warn },
  );
  return {
    exports: instance.exports,
    intervals,
    advance(ms) { nowMs += ms; },
    async tick() {
      for (const h of [...intervals.values()]) h.fn();
      await new Promise((r) => setImmediate(r));
    },
    async flushMicrotasks() {
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    },
  };
}

function makeFakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    child.killed = true; // Node sets this for SIGSTOP/SIGCONT too.
    if (sig === "SIGKILL") {
      child.signalCode = "SIGKILL";
      child.emit("exit", null, "SIGKILL");
    }
    return true;
  };
  return child;
}

test("macOS worker watchdog silences caller SIGKILL but warns for external SIGKILL", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async (t) => {
  for (const signal of ["SIGKILL", 9, "external"]) {
    await t.test(String(signal), async (t) => {
      const warnings = [];
      const harness = loadMacWorkerLimitsHarness({ warn: message => warnings.push(message) });
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
      t.after(() => { if (child.signalCode === null) child.kill("SIGKILL"); });
      await once(child, "spawn");
      const originalKill = child.kill;
      harness.exports.watchMacWorkerMemory(child, 768, undefined, { idle: true });
      const exited = once(child, "exit");
      if (signal === "external") process.kill(child.pid, "SIGKILL");
      else assert.equal(child.kill(signal), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      assert.equal(warnings.length, signal === "external" ? 1 : 0);
      assert.equal(child.kill, originalKill, "exit restores the child's kill method");
    });
  }
});

test("macOS worker watchdog keeps unexpected SIGKILL warnings after CPU throttling", {
  skip: process.platform !== "darwin",
}, async () => {
  const warnings = [];
  let cpu = "0:00.00";
  const harness = loadMacWorkerLimitsHarness({
    warn: message => warnings.push(message),
    execFile(_bin, _args, _opts, cb) {
      setImmediate(() => cb(null, `501 1024 ${cpu}\n`));
      return { unref() {}, kill() {} };
    },
  });
  const child = makeFakeChild(501);
  const dispose = harness.exports.watchMacWorkerMemory(child, 768, 25);
  try {
    await harness.flushMicrotasks();
    cpu = "0:05.00";
    harness.advance(2000);
    await harness.tick();
    assert.deepEqual(child.signals, ["SIGSTOP"]);
    assert.equal(child.killed, true);
    child.signalCode = "SIGKILL";
    child.emit("exit", null, "SIGKILL");
    assert.equal(warnings.length, 1, "CPU throttling must not mask kernel/external kills");
    assert.equal(harness.intervals.size, 0);
  } finally { dispose(); }
});

test("macOS worker watchdog does not silence unexpected SIGKILL after a failed kill request", {
  skip: process.platform !== "darwin",
}, () => {
  for (const throws of [false, true]) {
    const warnings = [];
    const harness = loadMacWorkerLimitsHarness({ warn: message => warnings.push(message) });
    const child = makeFakeChild(502);
    child.kill = function () {
      assert.equal(this, child);
      if (throws) throw new Error("kill failed");
      return false;
    };
    const originalKill = child.kill;
    harness.exports.watchMacWorkerMemory(child, 768, undefined, { idle: true });
    if (throws) assert.throws(() => child.kill("SIGKILL"), /kill failed/);
    else assert.equal(child.kill("SIGKILL"), false);
    child.signalCode = "SIGKILL";
    child.emit("exit", null, "SIGKILL");
    assert.equal(warnings.length, 1);
    assert.equal(child.kill, originalKill);
  }
});

test("macOS worker watchdog batches multiple PIDs into one ps call and keeps polling peers while one is SIGSTOP-paused", {
  skip: process.platform !== "darwin",
}, async () => {
  const calls = [];
  const outputs = [
    "101 1024 0:00.00\n202 2048 0:00.00\n",
    "101 1024 0:05.00\n202 2048 0:00.10\n",
    "202 2048 0:00.20\n",
  ];
  const harness = loadMacWorkerLimitsHarness({
    execFile(bin, args, _opts, cb) {
      calls.push({ bin, args });
      const out = outputs[Math.min(calls.length - 1, outputs.length - 1)];
      setImmediate(() => cb(null, out));
      return { unref() {}, kill() {} };
    },
  });

  const workerA = makeFakeChild(101);
  const workerB = makeFakeChild(202);
  const disposeA = harness.exports.watchMacWorkerMemory(workerA, 768, 25);
  const disposeB = harness.exports.watchMacWorkerMemory(workerB, 768, 25);

  assert.equal(harness.intervals.size, 1, "must share a single setInterval across all workers");
  const [timer] = [...harness.intervals.values()];
  assert.equal(timer.ms, 2000);
  assert.equal(timer.unrefed, true);

  await harness.flushMicrotasks();
  assert.equal(calls.length, 1, "initial registration of two workers must batch into one ps call");
  assert.deepEqual(calls[0].args, ["-o", "pid=,rss=,time=", "-p", "101,202"]);

  // Second poll: workerA burns 5000ms CPU in 2000ms wall (>25% of 2 CPUs = 1000ms) -> SIGSTOP.
  harness.advance(2000);
  await harness.tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ["-o", "pid=,rss=,time=", "-p", "101,202"]);
  assert.deepEqual(workerA.signals, ["SIGSTOP"]);
  assert.deepEqual(workerB.signals, []);

  // Third poll while workerA is SIGSTOP-paused: workerB is still polled without workerA.
  harness.advance(2000);
  await harness.tick();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].args, ["-o", "pid=,rss=,time=", "-p", "202"]);

  disposeA();
  assert.deepEqual(workerA.signals, ["SIGSTOP", "SIGCONT"]);
  assert.equal(harness.intervals.size, 1, "timer stays active while workerB is still watched");
  disposeB();
  assert.equal(harness.intervals.size, 0, "timer is cleared once no active workers remain");
});

test("macOS worker watchdog holds the 25% probe rate and kills workers past their CPU-time limit", {
  skip: process.platform !== "darwin",
}, async () => {
  let output = "601 1024 0:00.00\n";
  const harness = loadMacWorkerLimitsHarness({
    warn() {},
    execFile(_bin, _args, _opts, cb) {
      setImmediate(() => cb(null, output));
      return { unref() {}, kill() {} };
    },
  });
  // Full load on 2 CPUs for one 2 s interval needs a 6 s pause to average 25%.
  const busy = makeFakeChild(601);
  const pauses = [];
  const realSetTimeout = global.setTimeout;
  const dispose = harness.exports.watchMacWorkerMemory(busy, 768, 25);
  await harness.flushMicrotasks();
  output = "601 1024 0:04.00\n";
  harness.advance(2000);
  global.setTimeout = (fn, ms, ...rest) => { pauses.push(ms); return realSetTimeout(fn, ms, ...rest); };
  try { await harness.tick(); } finally { global.setTimeout = realSetTimeout; }
  assert.deepEqual(busy.signals, ["SIGSTOP"]);
  assert.deepEqual(pauses, [6000]);
  dispose();

  // RLIMIT_CPU sends SIGXCPU, which a worker can ignore; the watchdog's SIGKILL cannot be.
  output = "602 1024 1:59.00\n";
  const spinner = makeFakeChild(602);
  harness.exports.watchMacWorkerMemory(spinner, 768, undefined, { cpuLimitSec: 120 });
  await harness.flushMicrotasks();
  assert.deepEqual(spinner.signals, []);
  output = "602 1024 2:00.50\n";
  await harness.tick();
  assert.deepEqual(spinner.signals, ["SIGKILL"]);
  assert.equal(harness.intervals.size, 0);
  assert.throws(() => harness.exports.watchMacWorkerMemory(makeFakeChild(603), 768, 25, { cpuLimitSec: 0 }), /CPU time budget/);
});

test("macOS worker watchdog handles missing PIDs per-entry in batched ps output", {
  skip: process.platform !== "darwin",
}, async () => {
  const calls = [];
  const harness = loadMacWorkerLimitsHarness({
    execFile(_bin, args, _opts, cb) {
      calls.push(args);
      // ps exits 0 and only reports PID 301, omitting 302 (still alive) and 303 (already exited).
      setImmediate(() => cb(null, "301 1024 0:00.00\n"));
      return { unref() {}, kill() {} };
    },
  });

  const healthy = makeFakeChild(301);
  const vanished = makeFakeChild(302);
  const exited = makeFakeChild(303);
  const disposeHealthy = harness.exports.watchMacWorkerMemory(healthy, 768);
  harness.exports.watchMacWorkerMemory(vanished, 768);
  const disposeExited = harness.exports.watchMacWorkerMemory(exited, 768);

  // Mark `exited` as already exited right after the first poll is queued.
  exited.exitCode = 0;

  await harness.flushMicrotasks();
  assert.deepEqual(vanished.signals, []);
  assert.deepEqual(exited.signals, []);

  await harness.tick();
  assert.deepEqual(vanished.signals, []);

  // Third consecutive missing-PID sample fails closed for `vanished` only.
  await harness.tick();
  assert.deepEqual(vanished.signals, ["SIGKILL"]);
  assert.deepEqual(healthy.signals, []);
  assert.deepEqual(exited.signals, []);

  disposeHealthy();
  disposeExited();
  assert.equal(harness.intervals.size, 0);
});

test("macOS worker watchdog supports idle pause/resume without polling while idle", {
  skip: process.platform !== "darwin",
}, async () => {
  const calls = [];
  let nextOutput = "401 1024 0:00.00\n";
  const harness = loadMacWorkerLimitsHarness({
    execFile(_bin, args, _opts, cb) {
      calls.push(args);
      setImmediate(() => cb(null, nextOutput));
      return { unref() {}, kill() {} };
    },
  });

  const helper = makeFakeChild(401);
  const watch = harness.exports.watchMacWorkerMemory(helper, 64, 75, { idle: true });
  await harness.flushMicrotasks();
  assert.equal(calls.length, 0, "idle worker must not trigger ps");
  assert.equal(harness.intervals.size, 0, "idle-only registry must not start timer");

  // Resuming from idle starts the shared timer and polls immediately.
  watch.setIdle(false);
  assert.equal(harness.intervals.size, 1);
  await harness.flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["-o", "pid=,rss=,time=", "-p", "401"]);

  // Pausing back to idle clears the timer and stops polling.
  watch.setIdle(true);
  assert.equal(harness.intervals.size, 0);
  await harness.tick();
  assert.equal(calls.length, 1);

  // Resuming again enforces RSS budget immediately.
  nextOutput = `401 ${128 * 1024} 0:00.10\n`;
  watch.setIdle(false);
  await harness.flushMicrotasks();
  assert.deepEqual(helper.signals, ["SIGKILL"]);
  assert.equal(harness.intervals.size, 0);
});
