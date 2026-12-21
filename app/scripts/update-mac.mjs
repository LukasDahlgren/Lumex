import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
// --browser relaunches with Browser access on even if the running app was not started that way.
const forceBrowserShare = args.has("--browser");
const BROWSER_SHARE_ARG = "--browser-share";
// Keep accepting the legacy flag. The emitting build already checks types.
// --fast is accepted for parity with update:win; macOS already copies the unpacked app.
for (const arg of args) {
  if (!["--no-launch", "--skip-typecheck", "--fast", "--skip-gateway", "--browser"].includes(arg)) {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:mac -- [--no-launch] [--browser] [--skip-gateway] [--skip-typecheck]");
    process.exit(1);
  }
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

let builtApp = null;
for (const dir of macDirs) {
  const candidate = path.join(releaseDir, dir, "Lumex.app");
  if (existsSync(candidate)) {
    builtApp = candidate;
    break;
  }
}

if (!builtApp) {
  console.error("[update:mac] Could not find Lumex.app in app/release/");
  process.exit(1);
}

stopRunningLumex();

const targetDir = existsSync("/Applications") ? "/Applications" : path.join(os.homedir(), "Applications");
const targetApp = path.join(targetDir, "Lumex.app");

console.log(`[update:mac] Replacing ${targetApp}...`);
run("rm", ["-rf", targetApp]);
run("ditto", [builtApp, targetApp]);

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
