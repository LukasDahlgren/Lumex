import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signMacAppBundle } from "./mac-local-sign.mjs";
import { bundleFingerprint, canQuickPackage, checkPatchCompatibility, quickPackageMac, recordInstalled } from "./quick-package.mjs";

const require = createRequire(import.meta.url);
const verifyMacSignature = require("./verify-mac-signature.cjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

if (process.platform !== "darwin") {
  console.error("update:mac can only be run on macOS.");
  process.exit(1);
}

if (process.arch !== "arm64") {
  console.error("macOS builds support Apple Silicon (arm64) only. Use native arm64 Node.js.");
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const noLaunch = args.has("--no-launch");
const skipGateway = args.has("--skip-gateway");
// --full repackages and re-signs everything even when only app code changed.
const forceFull = args.has("--full");
// --patch updates an existing Lumex.app's app.asar without a cache stamp (for temp clones or JS/UI-only edits).
const patchOnly = args.has("--patch");
// --browser relaunches with Browser access on even if the running app was not started that way.
const forceBrowserShare = args.has("--browser");
const BROWSER_SHARE_ARG = "--browser-share";
// Keep accepting the legacy flag. The emitting build already checks types.
// --fast is accepted for parity with update:win; macOS picks the quick path on its own.
for (const arg of args) {
  if (!["--no-launch", "--skip-typecheck", "--fast", "--skip-gateway", "--browser", "--full", "--patch"].includes(arg)) {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:mac -- [--full | --patch] [--no-launch] [--browser] [--skip-gateway] [--skip-typecheck]");
    process.exit(1);
  }
}
if (forceFull && patchOnly) {
  console.error("Cannot combine --full and --patch.");
  process.exit(1);
}

function run(cmd, cmdArgs, extraEnv = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: appRoot,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function isLumexRunning() {
  return spawnSync("pgrep", ["-x", "Lumex"], { stdio: "ignore" }).status === 0;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** True when the running Lumex main process was started with --browser-share (e.g. via `npm run browser`). */
function isBrowserShareRunning() {
  const res = spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" });
  if (res.status !== 0) return false;
  return (res.stdout || "")
    .split("\n")
    .some((line) => line.includes("/Contents/MacOS/Lumex") && line.split(/\s+/).includes(BROWSER_SHARE_ARG));
}

let resumeBrowserShare = forceBrowserShare;

function stopRunningLumex() {
  if (!isLumexRunning()) return;
  if (!resumeBrowserShare && isBrowserShareRunning()) {
    resumeBrowserShare = true;
    console.log("[update:mac] Browser access is on; it will be turned back on after the update.");
  }
  console.log("[update:mac] Quitting running Lumex...");
  spawnSync("osascript", ["-e", 'tell application "Lumex" to quit'], { stdio: "ignore" });

  const gracefulDeadline = Date.now() + 3000;
  while (Date.now() < gracefulDeadline) {
    if (!isLumexRunning()) return;
    sleepMs(150);
  }

  spawnSync("pkill", ["-x", "Lumex"], { stdio: "ignore" });
  const termDeadline = Date.now() + 2000;
  while (Date.now() < termDeadline) {
    if (!isLumexRunning()) return;
    sleepMs(150);
  }

  if (isLumexRunning()) {
    spawnSync("pkill", ["-9", "-x", "Lumex"], { stdio: "ignore" });
    sleepMs(300);
  }
}

function isGatewayServiceInstalled() {
  return (
    existsSync("/Library/LaunchDaemons/com.lumex.web-share.gateway.plist") ||
    existsSync(path.join(os.homedir(), "Library", "LaunchAgents", "com.lumex.web-share.gateway.plist"))
  );
}

function updateGatewayIfInstalled() {
  if (skipGateway || !isGatewayServiceInstalled()) return;
  console.log("[update:mac] Updating com.lumex.web-share.gateway (restarts only if its files changed)...");
  const res = spawnSync(process.execPath, [path.join(__dirname, "update-gateway.mjs")], {
    cwd: appRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    console.warn(`[update:mac] Gateway update exited with code ${res.status ?? 1}; continuing.`);
  }
}

async function buildFullApp() {
  console.log("[update:mac] Cleaning old builds, typechecking, and building Lumex.app...");
  run("npm", ["run", "clean"]);
  run("npm", ["run", "build"]);
  run("npx", ["electron-builder", "--mac", "--dir", `--${process.arch}`, "--publish", "never"], {
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  });

  const releaseDir = path.join(appRoot, "release");
  const macDirs = existsSync(releaseDir)
    ? readdirSync(releaseDir).filter((d) => d.startsWith("mac"))
    : [];
  for (const dir of macDirs) {
    const candidate = path.join(releaseDir, dir, "Lumex.app");
    if (existsSync(candidate)) {
      const signed = signMacAppBundle(candidate);
      if (signed.mode === "local") {
        console.log(
          signed.created
            ? `[mac-sign] Created persistent local signing certificate "${signed.commonName}" (${signed.identity.slice(0, 8)}) in ${signed.keychain}`
            : `[mac-sign] Signed Lumex.app with "${signed.commonName}" (${signed.identity.slice(0, 8)})`,
        );
      }
      await verifyMacSignature({
        electronPlatformName: "darwin",
        appOutDir: path.dirname(candidate),
        packager: { appInfo: { productFilename: "Lumex" } },
      });
      return candidate;
    }
  }

  console.error("[update:mac] Could not find Lumex.app in app/release/");
  process.exit(1);
}

/** Returns null when quick packaging fails (and fallback is allowed), so the caller can fall back to a full build. */
async function buildQuickApp(installedApp, { allowFallback = true, rebuildNative = false } = {}) {
  console.log(
    patchOnly
      ? "[update:mac] Patching existing Lumex.app (app.asar + Lumex Player) (--patch)..."
      : "[update:mac] Only app code changed: rebuilding app.asar (use --full to repackage everything)...",
  );
  run("npm", ["run", "clean"]);
  run("npm", ["run", "build"], { LUMEX_SKIP_NATIVE_PLAYER: "1" });
  const output = path.join(appRoot, "release", "mac-quick", "Lumex.app");
  try {
    await quickPackageMac(installedApp, output, appRoot, { rebuildNative });
    return output;
  } catch (error) {
    if (!allowFallback) {
      console.error(`[update:mac] Patch failed: ${error.message}`);
      process.exit(1);
    }
    console.warn(`[update:mac] Quick packaging failed (${error.message}); doing a full build instead.`);
    return null;
  }
}

const targetDir = existsSync("/Applications") ? "/Applications" : path.join(os.homedir(), "Applications");
const targetApp = path.join(targetDir, "Lumex.app");

let fingerprint = null;
let builtApp = null;
if (patchOnly) {
  if (!existsSync(path.join(targetApp, "Contents", "Resources", "app.asar"))) {
    console.error(`[update:mac] --patch requires an existing Lumex.app install at ${targetApp}.`);
    process.exit(1);
  }
  try {
    checkPatchCompatibility(targetApp);
  } catch (error) {
    console.error(`[update:mac] ${error.message}`);
    process.exit(1);
  }
  builtApp = await buildQuickApp(targetApp, { allowFallback: false, rebuildNative: true });
} else {
  // Taken before building, so a file edited during the build forces a full build next time.
  fingerprint = bundleFingerprint();
  if (!forceFull && canQuickPackage(targetApp, fingerprint)) builtApp = await buildQuickApp(targetApp);
  builtApp ??= await buildFullApp();
}

stopRunningLumex();

console.log(`[update:mac] Replacing ${targetApp}...`);
run("rm", ["-rf", targetApp]);
run("ditto", [builtApp, targetApp]);
if (fingerprint) recordInstalled(builtApp, fingerprint);

// Remove stale ~/Applications/Lumex.app wrapper if we installed into /Applications
const homeApp = path.join(os.homedir(), "Applications", "Lumex.app");
if (targetApp !== homeApp && existsSync(homeApp)) {
  spawnSync("rm", ["-rf", homeApp], { stdio: "ignore" });
}

updateGatewayIfInstalled();

if (!noLaunch) {
  if (resumeBrowserShare) {
    // Start in the background with Browser access, as `npm run browser` does.
    console.log("[update:mac] Launching Lumex with Browser access...");
    spawnSync("open", ["-gj", "-a", targetApp, "--args", BROWSER_SHARE_ARG], { stdio: "ignore" });
  } else {
    console.log("[update:mac] Launching Lumex...");
    spawnSync("open", [targetApp], { stdio: "ignore" });
  }
}

console.log(`[update:mac] Done! Updated ${targetApp} in place.`);
