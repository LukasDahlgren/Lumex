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
const skipGateway = args.has("--skip-gateway");
// --fast skips the NSIS installer (~45s) and copies the unpacked app over the existing install.
// It does not refresh the uninstall entry's version and leaves files later builds no longer ship.
const fast = args.has("--fast");
const installDir = path.join(process.env.LOCALAPPDATA || "", "Programs", "Lumex");
const installedExe = path.join(installDir, "Lumex.exe");
// Keep accepting the legacy flag. The emitting build already checks types.
for (const arg of args) {
  if (arg !== "--no-launch" && arg !== "--skip-typecheck" && arg !== "--fast" && arg !== "--skip-gateway") {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:win -- [--fast] [--no-launch] [--skip-gateway] [--skip-typecheck]");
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

function isLumexRunning() {
  const res = spawnSync(
    "tasklist",
    ["/FI", "IMAGENAME eq Lumex.exe", "/FO", "CSV", "/NH"],
    { encoding: "utf8", windowsHide: true },
  );
  return res.status === 0 && /"Lumex\.exe"/i.test(res.stdout || "");
}

function stopRunningLumex() {
  if (!isLumexRunning()) return;
  console.log("[update:win] Closing running Lumex.exe before installing...");
  spawnSync("taskkill", ["/IM", "Lumex.exe"], { stdio: "ignore", windowsHide: true });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isLumexRunning()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }

  if (isLumexRunning()) {
    console.log("[update:win] Force-closing Lumex.exe...");
    spawnSync("taskkill", ["/F", "/T", "/IM", "Lumex.exe"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const forceDeadline = Date.now() + 3000;
    while (Date.now() < forceDeadline && isLumexRunning()) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

const builderEnv = { CSC_IDENTITY_AUTO_DISCOVERY: "false" };
const releaseDir = path.join(appRoot, "release");
const useFast = fast && existsSync(installedExe);
if (fast && !useFast) {
  console.warn(`[update:win] --fast needs an existing install at ${installDir}; using the installer instead.`);
}

function isGatewayServiceInstalled() {
  const res = spawnSync("sc.exe", ["query", "LumexWebShareGateway"], {
    stdio: "ignore",
    windowsHide: true,
  });
  return res.status === 0;
}

function updateGatewayIfInstalled() {
  if (skipGateway || !isGatewayServiceInstalled()) return;
  console.log("[update:win] Updating and restarting LumexWebShareGateway...");
  const res = spawnSync(process.execPath, [path.join(__dirname, "update-gateway.mjs")], {
    cwd: appRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    console.warn(`[update:win] Gateway update exited with code ${res.status ?? 1}; continuing.`);
  }
}

if (useFast) {
  console.log("[update:win] Cleaning old builds, building, and packaging the unpacked app...");
  runTool("npm", ["run", "clean"]);
  runTool("npm", ["run", "build"]);
  runTool("npx", ["electron-builder", "--win", "--dir", "--x64", "--publish", "never"], builderEnv);

  stopRunningLumex();

  console.log(`[update:win] Copying the unpacked app over ${installDir}...`);
  const copy = spawnSync(
    "robocopy",
    [path.join(releaseDir, "win-unpacked"), installDir, "/E", "/R:3", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
    { stdio: "inherit", windowsHide: true },
  );
  // robocopy exit codes 0-7 mean success; 8 and above mean at least one file failed to copy.
  if (copy.status === null || copy.status >= 8) {
    console.error(`[update:win] Copy failed (robocopy exit ${copy.status}). Run without --fast to reinstall.`);
    process.exit(1);
  }
} else {
  console.log("[update:win] Cleaning old builds, typechecking, and building NSIS installer...");
  runTool("npm", ["run", "clean"]);
  runTool("npm", ["run", "build"]);
  runTool("npx", ["electron-builder", "--win", "nsis", "--config.compression=store", "--x64", "--publish", "never"], builderEnv);

  const setupFile = existsSync(releaseDir)
    ? readdirSync(releaseDir).find((f) => f.endsWith("-setup.exe"))
    : null;

  if (!setupFile) {
    console.error("[update:win] Could not find *-setup.exe in app/release/");
    process.exit(1);
  }

  stopRunningLumex();

  const setupPath = path.join(releaseDir, setupFile);
  console.log(`[update:win] Silently installing ${setupFile} in place...`);
  execFileSync(setupPath, ["/S"], { stdio: "inherit" });
}

updateGatewayIfInstalled();

if (!noLaunch) {
  if (existsSync(installedExe)) {
    console.log("[update:win] Relaunching Lumex...");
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

console.log("[update:win] Done! Installed Lumex updated in place.");
