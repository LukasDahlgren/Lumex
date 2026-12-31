// Used by `npm run update` on Windows and macOS. Most updates only change TypeScript, the renderer or
// assets, all of which live in app.asar. Instead of repackaging Electron and the native helpers, this
// swaps a new app.asar into the installed app and renews what depends on it: the hash Electron checks at
// launch and, on macOS, the outer signature.
// It is allowed only when the installed app is the one the update script last installed and nothing else
// that goes into the bundle has changed since; otherwise the update script does a full build.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signMacAppBundle } from "./mac-local-sign.mjs";

const require = createRequire(import.meta.url);
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const stampFile = path.join(appRoot, "node_modules", ".cache", `lumex-update-${isWindows ? "win" : "mac"}.json`);

// Everything outside app.asar, or that decides how the bundle is put together.
const sharedInputs = [
  "../LICENSE",
  "../THIRD_PARTY_NOTICES.md",
  "package-lock.json",
  "node_modules/.package-lock.json",
  "electron-builder.yml",
  "build",
  "native/remote-connection.h",
  "native/skip-join.h",
  "resources-bin",
  "scripts/after-pack.cjs",
  "scripts/electron-fuses.cjs",
  "scripts/quick-package.mjs",
  "scripts/verify-native-player.cjs",
];
const windowsInputs = [
  "native/windows",
  "resources-libmpv",
  "scripts/build-windows-sandbox.ps1",
  "scripts/verify-windows-pe.cjs",
];
const macInputs = [
  "native/mac",
  "native/mac-player-host",
  "resources-libmpv-mac",
  "scripts/brand-mac-helpers.cjs",
  "scripts/build-mac-menu.mjs",
  "scripts/build-mac-player.mjs",
  "scripts/build-mac-player-host.mjs",
  "scripts/mac-helper-bundle.cjs",
  "scripts/mac-local-sign.mjs",
  "scripts/mac-player-entitlements.plist",
  "scripts/verify-mac-signature.cjs",
];
// Every Windows package build recompiles these from native/windows, which is hashed instead.
const ignoredNames = new Set([".DS_Store", "LumexMediaSandbox.exe", "LumexMpvStream.dll"]);

export function bundleFingerprint() {
  const hash = createHash("sha256");
  const add = (relative) => {
    const file = path.join(appRoot, relative);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      for (const name of readdirSync(file).sort()) if (!ignoredNames.has(name)) add(path.join(relative, name));
      return;
    }
    hash.update(`${relative}\0${stat ? stat.size : "missing"}\0`);
    if (stat) hash.update(readFileSync(file));
  };
  [...sharedInputs, ...(isWindows ? windowsInputs : macInputs)].forEach(add);
  // npm scripts are not packaged, so editing one does not need a full build.
  const { scripts, ...pkg } = JSON.parse(readFileSync(path.join(appRoot, "package.json"), "utf8"));
  hash.update(JSON.stringify(pkg));
  hash.update(process.env.MPV_PREFIX || "");
  return hash.digest("hex");
}

/** app.asar inside Lumex.app, or inside a Windows install or win-unpacked folder. */
function asarPath(app) {
  return app.endsWith(".app")
    ? path.join(app, "Contents", "Resources", "app.asar")
    : path.join(app, "resources", "app.asar");
}

/** The app.asar header hash Electron checks at launch; it also identifies the build. */
function asarHash(app) {
  return createHash("sha256").update(require("@electron/asar").getRawHeader(asarPath(app)).headerString).digest("hex");
}

export function canQuickPackage(installedApp, fingerprint) {
  if (!existsSync(stampFile)) return false;
  try {
    const stamp = JSON.parse(readFileSync(stampFile, "utf8"));
    return stamp.fingerprint === fingerprint && stamp.asarHash === asarHash(installedApp);
  } catch {
    return false;
  }
}

/** Remembers the build just installed. `builtApp` is the build output, so a failed install never matches. */
export function recordInstalled(builtApp, fingerprint) {
  mkdirSync(path.dirname(stampFile), { recursive: true });
  writeFileSync(stampFile, JSON.stringify({ fingerprint, asarHash: asarHash(builtApp) }));
}

/** Writes `outputApp`'s app.asar: the installed one with the `dist` and `assets` found in `sourceRoot`. */
async function rebuildAsar(installedApp, outputApp, sourceRoot) {
  const asar = require("@electron/asar"); // comes with electron-builder
  const archive = asarPath(outputApp);
  const stage = mkdtempSync(path.join(os.tmpdir(), "lumex-quick-"));
  try {
    // Keep the packaged package.json and the pruned node_modules; replace what a build produces.
    asar.extractAll(asarPath(installedApp), stage);
    const macNative = path.join(sourceRoot, "assets", "mac-native");
    for (const dir of ["dist", "assets"]) {
      rmSync(path.join(stage, dir), { recursive: true, force: true });
      cpSync(path.join(sourceRoot, dir), path.join(stage, dir), {
        recursive: true,
        filter: (file) => file !== macNative && path.basename(file) !== ".DS_Store",
      });
    }
    rmSync(archive, { force: true });
    rmSync(`${archive}.unpacked`, { recursive: true, force: true });
    await asar.createPackageWithOptions(stage, archive, { unpackDir: "assets" });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Throws if the installed Lumex.app has different runtime dependencies than `sourceRoot`. */
export function checkPatchCompatibility(installedApp, sourceRoot = appRoot) {
  const asar = require("@electron/asar");
  const installedPkg = JSON.parse(asar.extractFile(asarPath(installedApp), "package.json").toString("utf8"));
  const sourcePkg = JSON.parse(readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
  const sortObj = (obj = {}) => JSON.stringify(Object.keys(obj).sort().map((k) => [k, obj[k]]));
  if (sortObj(installedPkg.dependencies) !== sortObj(sourcePkg.dependencies)) {
    throw new Error("Runtime dependencies changed since the installed Lumex.app was built; a full macOS build is required.");
  }
}

function findMacMpvIncludeDir(sourceRoot) {
  const candidates = [
    process.env.MPV_PREFIX ? path.join(path.resolve(process.env.MPV_PREFIX), "include") : null,
    path.join(sourceRoot, "resources-libmpv-mac", "include"),
    "/opt/homebrew/include",
    "/usr/local/include",
  ].filter(Boolean);
  return candidates.find((dir) => existsSync(path.join(dir, "mpv", "client.h"))) ?? null;
}

/**
 * Recompiles Lumex Player (`native/mac/main.m`) and `lumex-sandbox` (`native/mac/sandbox-launcher.c`)
 * directly into `outputApp`'s existing `Lumex Player.app`, linking against the installed bundle's
 * pinned `libmpv.2.dylib` so `--patch` updates native player edits without a full libmpv/FFmpeg build.
 */
function rebuildMacPlayerInBundle(outputApp, sourceRoot) {
  const playerApp = path.join(outputApp, "Contents", "Helpers", "Lumex Player.app");
  const contents = path.join(playerApp, "Contents");
  const libmpv = path.join(contents, "Frameworks", "libmpv.2.dylib");
  const binary = path.join(contents, "MacOS", "Lumex Player");
  const launcher = path.join(contents, "MacOS", "lumex-sandbox");
  if (!existsSync(libmpv)) {
    throw new Error(`Installed Lumex Player is missing ${libmpv}; a full macOS build is required.`);
  }
  const includeDir = findMacMpvIncludeDir(sourceRoot);
  if (!includeDir) {
    throw new Error("Could not find mpv/client.h (install Homebrew mpv or set MPV_PREFIX) to rebuild Lumex Player.");
  }
  const run = (command, args) => execFileSync(command, args, { stdio: "pipe", encoding: "utf8" });
  const playerPlist = path.join(contents, "Info.plist");
  if (existsSync(playerPlist)) {
    try { run("/usr/bin/plutil", ["-remove", "LSUIElement", playerPlist]); } catch { /* Already removed. */ }
    run("/usr/bin/plutil", ["-replace", "LSBackgroundOnly", "-bool", "YES", playerPlist]);
  }
  run("xcrun", [
    "clang", "-fobjc-arc", "-fblocks",
    "-Wall", "-Wextra", "-Wno-unused-parameter",
    "-framework", "Cocoa", "-framework", "QuartzCore", "-framework", "CoreVideo",
    "-Wl,-headerpad_max_install_names",
    `-I${includeDir}`,
    path.join(sourceRoot, "native", "mac", "main.m"),
    libmpv,
    "-o", binary,
  ]);
  const deps = run("/usr/bin/otool", ["-L", binary])
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(" (")[0])
    .filter((dep) => dep && !dep.startsWith("/System/") && !dep.startsWith("/usr/lib/"));
  for (const dep of deps) {
    const target = `@executable_path/../Frameworks/${path.basename(dep)}`;
    if (dep !== target) {
      run("/usr/bin/install_name_tool", ["-change", dep, target, binary]);
    }
  }
  run("xcrun", [
    "clang", "-O2", "-Wall", "-Wextra", "-Werror",
    "-fstack-protector-strong", "-D_FORTIFY_SOURCE=2",
    path.join(sourceRoot, "native", "mac", "sandbox-launcher.c"),
    "-o", launcher,
  ]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime", launcher]);
  run("/usr/bin/codesign", [
    "--force", "--sign", "-", "--options", "runtime",
    "--entitlements", path.join(sourceRoot, "scripts", "mac-player-entitlements.plist"),
    playerApp,
  ]);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", playerApp]);
}

/** Writes a complete `outputApp` (Lumex.app), ready to replace `installedApp`. */
export async function quickPackageMac(installedApp, outputApp, sourceRoot = appRoot, { rebuildNative = false } = {}) {
  rmSync(outputApp, { recursive: true, force: true });
  mkdirSync(path.dirname(outputApp), { recursive: true });
  execFileSync("/usr/bin/ditto", [installedApp, outputApp]);
  await rebuildAsar(installedApp, outputApp, sourceRoot);
  if (rebuildNative) {
    rebuildMacPlayerInBundle(outputApp, sourceRoot);
  }

  execFileSync("/usr/bin/plutil", ["-replace", "ElectronAsarIntegrity.Resources/app\\.asar.hash", "-string", asarHash(outputApp),
    path.join(outputApp, "Contents", "Info.plist")]);
  // Nested helpers are already sealed; renew the outer bundle signature with a
  // persistent local certificate so macOS Keychain ("Always Allow") survives updates.
  const signed = signMacAppBundle(outputApp);
  if (signed.mode === "local") {
    console.log(
      signed.created
        ? `[mac-sign] Created persistent local signing certificate "${signed.commonName}" (${signed.identity.slice(0, 8)}) in ${signed.keychain}`
        : `[mac-sign] Signed ${path.basename(outputApp)} with "${signed.commonName}" (${signed.identity.slice(0, 8)})`,
    );
  }
  await require("./verify-mac-signature.cjs")({
    electronPlatformName: "darwin",
    appOutDir: path.dirname(outputApp),
    packager: { appInfo: { productFilename: path.basename(outputApp, ".app") } },
  });
}

/** Writes only the files that change (Lumex.exe and app.asar) to `outputDir`, to copy over `installDir`. */
export async function quickPackageWindows(installDir, outputDir, sourceRoot = appRoot) {
  const { NtExecutable, NtExecutableResource } = require("resedit"); // comes with electron-builder
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(path.join(outputDir, "resources"), { recursive: true });
  await rebuildAsar(installDir, outputDir, sourceRoot);

  // electron-builder keeps the hash as JSON in this resource of Lumex.exe (addWinAsarIntegrity).
  const executable = NtExecutable.from(readFileSync(path.join(installDir, "Lumex.exe")));
  const resources = NtExecutableResource.from(executable);
  const entry = resources.entries.find((item) => item.type === "INTEGRITY" && item.id === "ELECTRONASAR");
  const files = entry ? JSON.parse(Buffer.from(entry.bin).toString("utf8")) : [];
  const record = files.find((item) => item.file.toLowerCase() === "resources\\app.asar");
  if (!record) throw new Error("Lumex.exe has no app.asar integrity record");
  record.value = asarHash(outputDir);
  entry.bin = Buffer.from(JSON.stringify(files));
  resources.outputResource(executable);
  const output = path.join(outputDir, "Lumex.exe");
  writeFileSync(output, Buffer.from(executable.generate()));
  await require("./electron-fuses.cjs").verifyLumexFuses(output);
}
