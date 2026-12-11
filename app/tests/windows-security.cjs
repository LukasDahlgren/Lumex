const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const appRoot = path.resolve(__dirname, "..");
const dist = process.env.LUMEX_TEST_DIST || path.join(appRoot, "dist");

const {
  IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE,
  IMAGE_DLLCHARACTERISTICS_EX_CET_COMPAT,
  IMAGE_DLLCHARACTERISTICS_GUARD_CF,
  IMAGE_DLLCHARACTERISTICS_HIGH_ENTROPY_VA,
  IMAGE_DLLCHARACTERISTICS_NX_COMPAT,
  IMAGE_FILE_DLL,
  IMAGE_FILE_MACHINE_AMD64,
  IMAGE_GUARD_CF_INSTRUMENTED,
  PE32_PLUS_MAGIC,
  inspectPeSecurity,
  verifyLumexWindowsBinary,
  verifyThirdPartyLibmpvDll,
  verifyWindowsBuildBundle,
} = require(path.join(appRoot, "scripts/verify-windows-pe.cjs"));

const {
  WindowsPrivatePathProtectionError,
  protectWindowsStartupPaths,
} = require(path.join(dist, "main/windows-private-paths.js"));

/**
 * Build a minimal, structurally valid PE32+ image buffer for cross-platform PE
 * security verifier tests without requiring a Windows compiler.
 */
function buildSyntheticPe({
  machine = IMAGE_FILE_MACHINE_AMD64,
  magic = PE32_PLUS_MAGIC,
  isDll = false,
  dynamicBase = true,
  highEntropyVA = true,
  nxCompat = true,
  guardCF = true,
  includeLoadConfig = true,
  guardCfInstrumented = true,
  cetCompat = true,
} = {}) {
  const buf = Buffer.alloc(0x800, 0);
  // DOS header
  buf.writeUInt16LE(0x5a4d, 0); // "MZ"
  const peOff = 0x80;
  buf.writeUInt32LE(peOff, 0x3c);

  // COFF header
  buf.write("PE\0\0", peOff, "ascii");
  buf.writeUInt16LE(machine, peOff + 4);
  buf.writeUInt16LE(1, peOff + 6); // 1 section
  const optSize = 0xf0; // standard PE32+ optional header with 16 data directories
  buf.writeUInt16LE(optSize, peOff + 20);
  buf.writeUInt16LE(isDll ? (0x0022 | IMAGE_FILE_DLL) : 0x0022, peOff + 22);

  // Optional header (PE32+)
  const optOff = peOff + 24;
  buf.writeUInt16LE(magic, optOff);
  let dllChars = 0;
  if (highEntropyVA) dllChars |= IMAGE_DLLCHARACTERISTICS_HIGH_ENTROPY_VA;
  if (dynamicBase) dllChars |= IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE;
  if (nxCompat) dllChars |= IMAGE_DLLCHARACTERISTICS_NX_COMPAT;
  if (guardCF) dllChars |= IMAGE_DLLCHARACTERISTICS_GUARD_CF;
  buf.writeUInt16LE(dllChars, optOff + 70);
  buf.writeUInt32LE(16, optOff + 108); // NumberOfRvaAndSizes

  const ddOff = optOff + 112;
  const secRva = 0x1000;
  const secRaw = 0x400;
  const secSize = 0x400;

  // Debug directory at section offset 0x000, EX_DLLCHARACTERISTICS payload at 0x040
  if (cetCompat) {
    buf.writeUInt32LE(secRva + 0x000, ddOff + 6 * 8);
    buf.writeUInt32LE(28, ddOff + 6 * 8 + 4);
    const dbgOff = secRaw + 0x000;
    buf.writeUInt32LE(20, dbgOff + 12); // IMAGE_DEBUG_TYPE_EX_DLLCHARACTERISTICS
    buf.writeUInt32LE(4, dbgOff + 16);
    buf.writeUInt32LE(secRaw + 0x040, dbgOff + 24);
    buf.writeUInt32LE(IMAGE_DLLCHARACTERISTICS_EX_CET_COMPAT, secRaw + 0x040);
  }

  // Load Configuration Directory at section offset 0x100
  if (includeLoadConfig) {
    const loadCfgStructSize = 0x140;
    buf.writeUInt32LE(secRva + 0x100, ddOff + 10 * 8);
    buf.writeUInt32LE(0x40, ddOff + 10 * 8 + 4); // Realistic Windows PE quirk: DD size may be 0x40 while struct.Size is larger
    const lcOff = secRaw + 0x100;
    buf.writeUInt32LE(loadCfgStructSize, lcOff);
    if (guardCfInstrumented) {
      buf.writeUInt32LE(IMAGE_GUARD_CF_INSTRUMENTED | 0x00000400, lcOff + 0x90);
    }
  }

  // Single .rdata section header
  const secOff = optOff + optSize;
  buf.write(".rdata\0\0", secOff, "ascii");
  buf.writeUInt32LE(secSize, secOff + 8); // VirtualSize
  buf.writeUInt32LE(secRva, secOff + 12); // VirtualAddress
  buf.writeUInt32LE(secSize, secOff + 16); // SizeOfRawData
  buf.writeUInt32LE(secRaw, secOff + 20); // PointerToRawData

  return buf;
}

test("verifyLumexWindowsBinary enforces full x64 PE hardening (ASLR, DEP, CFG, LoadConfig, CETCOMPAT)", () => {
  const exe = buildSyntheticPe({ isDll: false });
  const dll = buildSyntheticPe({ isDll: true });
  const exeInfo = verifyLumexWindowsBinary(exe, { expectDll: false, label: "LumexMediaSandbox.exe" });
  assert.equal(exeInfo.isX64, true);
  assert.equal(exeInfo.guardCF, true);
  assert.equal(exeInfo.guardCfInstrumented, true);
  assert.equal(exeInfo.cetCompat, true);
  verifyLumexWindowsBinary(dll, { expectDll: true, label: "LumexMpvStream.dll" });

  assert.throws(() => verifyLumexWindowsBinary(dll, { expectDll: false, label: "WrongKind.exe" }), /non-DLL/);
  assert.throws(() => verifyLumexWindowsBinary(exe, { expectDll: true, label: "WrongKind.dll" }), /IMAGE_FILE_DLL/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ dynamicBase: false })), /DYNAMIC_BASE/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ highEntropyVA: false })), /HIGH_ENTROPY_VA/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ nxCompat: false })), /NX_COMPAT/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ guardCF: false })), /GUARD_CF/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ includeLoadConfig: false })), /Load Configuration/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ guardCfInstrumented: false })), /IMAGE_GUARD_CF_INSTRUMENTED/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ cetCompat: false })), /CET_COMPAT/);
  assert.throws(() => verifyLumexWindowsBinary(buildSyntheticPe({ machine: 0x014c })), /AMD64/);
  assert.throws(() => inspectPeSecurity(Buffer.from("not-a-pe"), "bad.exe"), /missing MZ header/);
});

test("verifyThirdPartyLibmpvDll enforces x64 DEP/ASLR baseline and reports missing CFG/CETCOMPAT gaps honestly", () => {
  const shinchiroLike = buildSyntheticPe({
    isDll: true,
    dynamicBase: true,
    highEntropyVA: true,
    nxCompat: true,
    guardCF: false,
    includeLoadConfig: false,
    guardCfInstrumented: false,
    cetCompat: false,
  });
  const result = verifyThirdPartyLibmpvDll(shinchiroLike, { label: "libmpv-2.dll" });
  assert.equal(result.info.isDll, true);
  assert.equal(result.info.dynamicBase, true);
  assert.equal(result.info.nxCompat, true);
  assert.deepEqual(result.missingStrictMitigations, ["GUARD_CF", "GUARD_CF_INSTRUMENTED", "CET_COMPAT"]);

  const hardenedLibmpv = buildSyntheticPe({ isDll: true });
  const hardenedResult = verifyThirdPartyLibmpvDll(hardenedLibmpv, { label: "libmpv-2.dll" });
  assert.deepEqual(hardenedResult.missingStrictMitigations, []);

  assert.throws(() => verifyThirdPartyLibmpvDll(buildSyntheticPe({ isDll: true, highEntropyVA: false })), /HIGH_ENTROPY_VA/);
  assert.throws(() => verifyThirdPartyLibmpvDll(buildSyntheticPe({ isDll: false })), /IMAGE_FILE_DLL/);
  assert.throws(() => verifyThirdPartyLibmpvDll(buildSyntheticPe({ isDll: true, nxCompat: false })), /NX_COMPAT/);
  assert.throws(() => verifyThirdPartyLibmpvDll(buildSyntheticPe({ isDll: true, dynamicBase: false })), /DYNAMIC_BASE/);
});

test("verifyWindowsBuildBundle verifies all 5 Lumex binaries strictly and libmpv-2.dll baseline", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-win-bundle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "release-native"), { recursive: true });
  fs.mkdirSync(path.join(root, "resources-bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "resources-libmpv"), { recursive: true });

  const write = (rel, buf) => fs.writeFileSync(path.join(root, rel), buf);
  write("release-native/LumexPlayerPrototype.exe", buildSyntheticPe({ isDll: false }));
  write("resources-bin/LumexMediaSandbox.exe", buildSyntheticPe({ isDll: false }));
  write("resources-bin/LumexMpvStream.dll", buildSyntheticPe({ isDll: true }));
  write("resources-bin/ffmpeg.exe", buildSyntheticPe({ isDll: false }));
  write("resources-bin/ffprobe.exe", buildSyntheticPe({ isDll: false }));
  write("resources-libmpv/libmpv-2.dll", buildSyntheticPe({
    isDll: true,
    guardCF: false,
    includeLoadConfig: false,
    guardCfInstrumented: false,
    cetCompat: false,
  }));

  const report = verifyWindowsBuildBundle(root);
  assert.equal(Object.keys(report.lumexBinaries).length, 5);
  assert.deepEqual(report.libmpv.missingStrictMitigations, ["GUARD_CF", "GUARD_CF_INSTRUMENTED", "CET_COMPAT"]);

  // A Lumex binary lacking CFG/CETCOMPAT (e.g. weak compiler output) must fail packaging.
  write("resources-bin/LumexMediaSandbox.exe", buildSyntheticPe({ isDll: false, guardCF: false, cetCompat: false }));
  assert.throws(() => verifyWindowsBuildBundle(root), /LumexMediaSandbox\.exe.*GUARD_CF.*CET_COMPAT/);
});

test("Windows sandbox build script removes the weak UCRT64 g++ fallback and runs PE verification", () => {
  const script = fs.readFileSync(path.join(appRoot, "scripts/build-windows-sandbox.ps1"), "utf8");
  assert.doesNotMatch(script, /ucrt64\\bin|msys64\/ucrt64|Get-Command g\+\+\.exe|falling back to UCRT64/i);
  assert.match(script, /UCRT64 g\+\+ is unsupported/i);
  assert.match(script, /verify-windows-pe\.cjs/);
  assert.match(script, /--strict/);
  assert.match(script, /--libmpv/);

  const sandboxCpp = fs.readFileSync(path.join(appRoot, "native/windows/media-sandbox.cpp"), "utf8");
  assert.match(sandboxCpp, /SetDefaultDllDirectories\(LOAD_LIBRARY_SEARCH_SYSTEM32\)/);
  assert.match(sandboxCpp, /HeapSetInformation\(nullptr, HeapEnableTerminationOnCorruption, nullptr, 0\)/);
  // Strict CFG/CET/ACG stay gated to non-GUI workers (not silently enabled on player).
  assert.match(sandboxCpp, /if \(!player && !rawEncoder\)\s*\{[\s\S]*?PROHIBIT_DYNAMIC_CODE_ALWAYS_ON[\s\S]*?STRICT_CONTROL_FLOW_GUARD_ALWAYS_ON[\s\S]*?BLOCK_NON_CET_BINARIES_ALWAYS_ON/);

  const playerCpp = fs.readFileSync(path.join(appRoot, "native/windows/player-prototype.cpp"), "utf8");
  assert.match(playerCpp, /SetDefaultDllDirectories\(LOAD_LIBRARY_SEARCH_APPLICATION_DIR \| LOAD_LIBRARY_SEARCH_SYSTEM32\)/);
});

test("protectWindowsStartupPaths preserves first-run missing-file behavior and fails closed on existing credential ACL errors", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-win-acl-startup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const missingData = path.join(root, "does-not-exist-lumex");
  const missingAppData = path.join(root, "does-not-exist-appdata");
  const calls = [];
  const noopProtect = async (target, type) => { calls.push({ target, type }); };

  // 1. First run: neither directory exists -> succeeds without calling ACL helper.
  await protectWindowsStartupPaths(missingData, missingAppData, { platform: "win32", protectPath: noopProtect });
  assert.deepEqual(calls, []);

  // 2. Non-Windows platform: completely skipped even when paths exist and protectPath would throw.
  const dataDir = path.join(root, "Lumex");
  const appData = path.join(root, "AppData");
  const rcloneDir = path.join(appData, "rclone");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(rcloneDir, { recursive: true });
  await protectWindowsStartupPaths(dataDir, appData, {
    platform: "darwin",
    protectPath: async () => { throw new Error("should not run on darwin"); },
  });

  // 3. Partial first run: directories exist, optional credential files do not exist yet.
  await protectWindowsStartupPaths(dataDir, appData, { platform: "win32", protectPath: noopProtect });
  assert.deepEqual(
    calls.map((c) => [path.relative(root, c.target), c.type]).sort(),
    [
      [path.join("AppData", "rclone"), "directory"],
      ["Lumex", "directory"],
    ],
  );

  // 4. Existing credential files are protected after their parent directories.
  const syncCreds = path.join(dataDir, ".lumex-sync.json");
  const githubToken = path.join(dataDir, "github-token");
  const dlnaSettings = path.join(dataDir, "dlna-settings.json");
  const rcloneConf = path.join(rcloneDir, "rclone.conf");
  fs.writeFileSync(syncCreds, "{}");
  fs.writeFileSync(githubToken, "tok");
  fs.writeFileSync(dlnaSettings, "{}");
  fs.writeFileSync(rcloneConf, "[movies-crypt]\n");

  calls.length = 0;
  await protectWindowsStartupPaths(dataDir, appData, { platform: "win32", protectPath: noopProtect });
  const indexOf = (target) => calls.findIndex((c) => c.target === target);
  assert.ok(indexOf(dataDir) >= 0 && indexOf(dataDir) < indexOf(syncCreds));
  assert.ok(indexOf(dataDir) < indexOf(githubToken));
  assert.ok(indexOf(dataDir) < indexOf(dlnaSettings));
  assert.ok(indexOf(rcloneDir) >= 0 && indexOf(rcloneDir) < indexOf(rcloneConf));

  // 5. Failure on existing credentials fails closed with an actionable WindowsPrivatePathProtectionError.
  await assert.rejects(
    protectWindowsStartupPaths(dataDir, appData, {
      platform: "win32",
      protectPath: async (target) => {
        if (target === syncCreds) throw new Error("Windows ACL protection failed (access denied)");
        if (target === rcloneConf) throw new Error("Windows ACL protection failed (invalid parameter)");
      },
    }),
    (err) => {
      assert.ok(err instanceof WindowsPrivatePathProtectionError);
      assert.equal(err.failures.length, 2);
      assert.deepEqual(
        err.failures.map((f) => f.label).sort(),
        ["Lumex sync credentials", "default rclone config file"],
      );
      assert.match(err.message, /stopped startup to protect your credentials/i);
      assert.match(err.message, /LumexMediaSandbox\.exe/);
      assert.match(err.message, /NTFS/);
      return true;
    },
  );

  // 6. Failure on an existing parent directory also fails closed and stops that chain.
  const attempted = [];
  await assert.rejects(
    protectWindowsStartupPaths(dataDir, appData, {
      platform: "win32",
      protectPath: async (target) => {
        attempted.push(target);
        if (target === dataDir) throw new Error("Windows ACL protection failed (ENOENT)");
      },
    }),
    (err) => {
      assert.ok(err instanceof WindowsPrivatePathProtectionError);
      assert.deepEqual(err.failures.map((f) => f.label), ["Lumex data directory"]);
      return true;
    },
  );
  assert.ok(!attempted.includes(syncCreds), "child files are not attempted when parent directory ACL fails");
  assert.ok(attempted.includes(rcloneConf), "independent rclone chain still runs");

  // 7. Unpackaged dev mode (packagedDataDir = null) still fails closed if existing rclone.conf fails.
  await assert.rejects(
    protectWindowsStartupPaths(null, appData, {
      platform: "win32",
      protectPath: async (target) => {
        if (target === rcloneConf) throw new Error("Windows ACL protection failed (hard link)");
      },
    }),
    (err) => {
      assert.ok(err instanceof WindowsPrivatePathProtectionError);
      assert.deepEqual(err.failures.map((f) => f.label), ["default rclone config file"]);
      return true;
    },
  );
});

test("verify-windows-pe.cjs CLI fails closed on weak PE binaries and reports libmpv gaps cleanly", (t) => {
  const { spawnSync } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-pe-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(appRoot, "scripts/verify-windows-pe.cjs");

  const goodExe = path.join(root, "good.exe");
  const weakExe = path.join(root, "weak.exe");
  const libmpv = path.join(root, "libmpv-2.dll");
  fs.writeFileSync(goodExe, buildSyntheticPe({ isDll: false }));
  fs.writeFileSync(weakExe, buildSyntheticPe({ isDll: false, guardCF: false, cetCompat: false }));
  fs.writeFileSync(libmpv, buildSyntheticPe({
    isDll: true,
    guardCF: false,
    includeLoadConfig: false,
    guardCfInstrumented: false,
    cetCompat: false,
  }));

  const ok = spawnSync(process.execPath, [cli, "--strict", "--exe", goodExe], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);

  const bad = spawnSync(process.execPath, [cli, "--strict", "--exe", weakExe], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /GUARD_CF.*CET_COMPAT/);

  const thirdParty = spawnSync(process.execPath, [cli, "--libmpv", libmpv], { encoding: "utf8" });
  assert.equal(thirdParty.status, 0, thirdParty.stderr);
  assert.match(thirdParty.stdout, /known third-party gaps: GUARD_CF, GUARD_CF_INSTRUMENTED, CET_COMPAT/);
});

test("main startup fails closed instead of loading the renderer when startup protection throws", () => {
  const indexSrc = fs.readFileSync(path.join(appRoot, "src/main/index.ts"), "utf8");
  assert.match(indexSrc, /let startupSucceeded = false;/);
  assert.match(indexSrc, /if \(startupSucceeded && !SMOKE_SCREENSHOT_PATH && mainWindow && !mainWindow\.isDestroyed\(\)\)/);
  assert.match(indexSrc, /if \(mainWindow && !mainWindow\.isDestroyed\(\)\) mainWindow\.destroy\(\);\s*\n\s*dialog\.showErrorBox\("Lumex startup failed", detail\);\s*\n\s*app\.quit\(\);/);
});
