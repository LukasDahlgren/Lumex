import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

if (process.platform !== "win32") {
  console.error("update:win can only be run on Windows.");
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const noLaunch = args.has("--no-launch");
const skipTypecheck = args.has("--skip-typecheck");
for (const arg of args) {
  if (arg !== "--no-launch" && arg !== "--skip-typecheck") {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:win -- [--no-launch] [--skip-typecheck]");
    process.exit(1);
  }
}

function runTool(tool, toolArgs, extraEnv = {}) {
  const comSpec = process.env.ComSpec || "cmd.exe";
  const res = spawnSync(comSpec, ["/d", "/c", tool, ...toolArgs], {
    cwd: appRoot,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function isGWatchRunning() {
  const res = spawnSync(
    "tasklist",
    ["/FI", "IMAGENAME eq GWatch.exe", "/FO", "CSV", "/NH"],
    { encoding: "utf8", windowsHide: true },
  );
  return res.status === 0 && /"GWatch\.exe"/i.test(res.stdout || "");
}

function stopRunningGWatch() {
  if (!isGWatchRunning()) return;
  console.log("[update:win] Closing running GWatch.exe before installing...");
  spawnSync("taskkill", ["/IM", "GWatch.exe"], { stdio: "ignore", windowsHide: true });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isGWatchRunning()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }

  if (isGWatchRunning()) {
    console.log("[update:win] Force-closing GWatch.exe...");
    spawnSync("taskkill", ["/F", "/T", "/IM", "GWatch.exe"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const forceDeadline = Date.now() + 3000;
    while (Date.now() < forceDeadline && isGWatchRunning()) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

console.log("[update:win] Cleaning old builds, typechecking, and building NSIS installer...");
runTool("npm", ["run", "clean"]);
if (!skipTypecheck) {
  runTool("npm", ["run", "typecheck"]);
}
runTool("npm", ["run", "build"]);
runTool("npx", ["electron-builder", "--win", "nsis", "--x64", "--publish", "never"], {
  CSC_IDENTITY_AUTO_DISCOVERY: "false",
});

const releaseDir = path.join(appRoot, "release");
const setupFile = existsSync(releaseDir)
  ? readdirSync(releaseDir).find((f) => f.endsWith("-setup.exe"))
  : null;

if (!setupFile) {
  console.error("[update:win] Could not find *-setup.exe in app/release/");
  process.exit(1);
}

stopRunningGWatch();

const setupPath = path.join(releaseDir, setupFile);
console.log(`[update:win] Silently installing ${setupFile} in place...`);
execFileSync(setupPath, ["/S"], { stdio: "inherit" });

if (!noLaunch) {
  const installedExe = path.join(
    process.env.LOCALAPPDATA || "",
    "Programs",
    "GWatch",
    "GWatch.exe",
  );
  if (existsSync(installedExe)) {
    console.log("[update:win] Relaunching GWatch...");
    const launchEnv = { ...process.env };
    delete launchEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(installedExe, [], {
      detached: true,
      stdio: "ignore",
      env: launchEnv,
    });
    child.unref();
  } else {
    console.warn(`[update:win] Installed executable not found at ${installedExe}; skipping relaunch.`);
  }
}

console.log("[update:win] Done! Installed GWatch updated in place.");
