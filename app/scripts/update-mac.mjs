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

const args = new Set(process.argv.slice(2));
const noLaunch = args.has("--no-launch");
const skipTypecheck = args.has("--skip-typecheck");
for (const arg of args) {
  if (arg !== "--no-launch" && arg !== "--skip-typecheck") {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:mac -- [--no-launch] [--skip-typecheck]");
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

function isGWatchRunning() {
  return spawnSync("pgrep", ["-x", "GWatch"], { stdio: "ignore" }).status === 0;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function stopRunningGWatch() {
  if (!isGWatchRunning()) return;
  console.log("[update:mac] Quitting running GWatch...");
  spawnSync("osascript", ["-e", 'tell application "GWatch" to quit'], { stdio: "ignore" });

  const gracefulDeadline = Date.now() + 3000;
  while (Date.now() < gracefulDeadline) {
    if (!isGWatchRunning()) return;
    sleepMs(150);
  }

  spawnSync("pkill", ["-x", "GWatch"], { stdio: "ignore" });
  const termDeadline = Date.now() + 2000;
  while (Date.now() < termDeadline) {
    if (!isGWatchRunning()) return;
    sleepMs(150);
  }

  if (isGWatchRunning()) {
    spawnSync("pkill", ["-9", "-x", "GWatch"], { stdio: "ignore" });
    sleepMs(300);
  }
}

console.log("[update:mac] Cleaning old builds, typechecking, and building GWatch.app...");
run("npm", ["run", "clean"]);
if (!skipTypecheck) {
  run("npm", ["run", "typecheck"]);
}
run("npm", ["run", "build"]);
run("npx", ["electron-builder", "--mac", "--dir", "--publish", "never"], {
  CSC_IDENTITY_AUTO_DISCOVERY: "false",
});

const releaseDir = path.join(appRoot, "release");
const macDirs = existsSync(releaseDir)
  ? readdirSync(releaseDir).filter((d) => d.startsWith("mac"))
  : [];

let builtApp = null;
for (const dir of macDirs) {
  const candidate = path.join(releaseDir, dir, "GWatch.app");
  if (existsSync(candidate)) {
    builtApp = candidate;
    break;
  }
}

if (!builtApp) {
  console.error("[update:mac] Could not find GWatch.app in app/release/");
  process.exit(1);
}

stopRunningGWatch();

const targetDir = existsSync("/Applications") ? "/Applications" : path.join(os.homedir(), "Applications");
const targetApp = path.join(targetDir, "GWatch.app");

console.log(`[update:mac] Replacing ${targetApp}...`);
run("rm", ["-rf", targetApp]);
run("ditto", [builtApp, targetApp]);

// Remove stale ~/Applications/GWatch.app wrapper if we installed into /Applications
const homeApp = path.join(os.homedir(), "Applications", "GWatch.app");
if (targetApp !== homeApp && existsSync(homeApp)) {
  spawnSync("rm", ["-rf", homeApp], { stdio: "ignore" });
}

if (!noLaunch) {
  console.log("[update:mac] Launching GWatch...");
  spawnSync("open", [targetApp], { stdio: "ignore" });
}

console.log(`[update:mac] Done! Updated ${targetApp} in place.`);
