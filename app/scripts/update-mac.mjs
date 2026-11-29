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

function run(cmd, args, extraEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd: appRoot,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

console.log("[update:mac] Cleaning old builds, typechecking, and building GWatch.app...");
run("npm", ["run", "clean"]);
run("npm", ["run", "typecheck"]);
run("npm", ["run", "build"]);
run("npx", ["electron-builder", "--mac", "--dir"], {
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

// Gracefully quit running GWatch before replacing the bundle
spawnSync("osascript", ["-e", 'tell application "GWatch" to quit'], { stdio: "ignore" });
spawnSync("pkill", ["-x", "GWatch"], { stdio: "ignore" });

const targetDir = existsSync("/Applications") ? "/Applications" : path.join(os.homedir(), "Applications");
const targetApp = path.join(targetDir, "GWatch.app");

console.log(`[update:mac] Replacing ${targetApp}...`);
run("rm", ["-rf", targetApp]);
run("cp", ["-R", builtApp, targetApp]);

// Remove stale ~/Applications/GWatch.app wrapper if we installed into /Applications
const homeApp = path.join(os.homedir(), "Applications", "GWatch.app");
if (targetApp !== homeApp && existsSync(homeApp)) {
  spawnSync("rm", ["-rf", homeApp], { stdio: "ignore" });
}

console.log("[update:mac] Launching GWatch...");
spawnSync("open", [targetApp], { stdio: "ignore" });
console.log(`[update:mac] Done! Updated ${targetApp} in place.`);
