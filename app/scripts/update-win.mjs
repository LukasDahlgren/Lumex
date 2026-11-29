import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";

if (process.platform !== "win32") {
  console.error("update:win can only be run on Windows.");
  process.exit(1);
}

function run(cmd, args, extraEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd: appRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

console.log("[update:win] Cleaning old builds, typechecking, and building NSIS installer...");
run(npmCmd, ["run", "clean"]);
run(npmCmd, ["run", "typecheck"]);
run(npmCmd, ["run", "build"]);
run(npxCmd, ["electron-builder", "--win", "nsis"], {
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

const setupPath = path.join(releaseDir, setupFile);
console.log(`[update:win] Silently installing ${setupFile} in place...`);
execFileSync(setupPath, ["/S"], { stdio: "inherit" });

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
  spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `Start-Process -FilePath '${installedExe.replace(/'/g, "''")}'`],
    { env: launchEnv, windowsHide: true },
  );
}

console.log("[update:win] Done! Installed GWatch updated in place.");
