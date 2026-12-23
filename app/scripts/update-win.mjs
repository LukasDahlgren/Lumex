import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundleFingerprint, canQuickPackage, quickPackageWindows, recordInstalled } from "./quick-package.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

if (process.platform !== "win32") {
  console.error("update:win can only be run on Windows.");
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const noLaunch = args.has("--no-launch");
const skipGateway = args.has("--skip-gateway");
// --browser relaunches with Browser access on even if the running app was not started that way.
const forceBrowserShare = args.has("--browser");
const BROWSER_SHARE_ARG = "--browser-share";
const SHOW_WINDOW_ARG = "--show-window";
// --full repackages everything even when only app code changed.
const forceFull = args.has("--full");
// For full builds, --fast skips the NSIS installer (~45s) and copies the unpacked app over the existing install.
// It does not refresh the uninstall entry's version and leaves files later builds no longer ship.
const fast = args.has("--fast");
const installDir = path.join(process.env.LOCALAPPDATA || "", "Programs", "Lumex");
const installedExe = path.join(installDir, "Lumex.exe");
// Keep accepting the legacy flag. The emitting build already checks types.
for (const arg of args) {
  if (!["--no-launch", "--skip-typecheck", "--fast", "--skip-gateway", "--browser", "--full"].includes(arg)) {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:win -- [--full] [--fast] [--no-launch] [--browser] [--skip-gateway] [--skip-typecheck]");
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

/**
 * True when a running Lumex has Browser access on: its viewer listener (127.0.0.1:47102, see
 * web-share-viewer-server.ts) is up, or it was started with --browser-share. The command line alone
 * is not enough: Windows hides it for a Lumex the logon auto-host task started, and Browser access
 * can be turned on from the tray.
 */
function cleanPowerShellEnv(extra = {}) {
  // Clean PSModulePath so Windows PowerShell 5.1 loads its own modules when started from PowerShell 7.
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  return env;
}

const AUTO_HOST_TASK_NAME = "Lumex Web Share Auto-Host";

function isAutoHostTaskEnabled() {
  const res = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$t = Get-ScheduledTask -TaskName '" + AUTO_HOST_TASK_NAME + "' -ErrorAction SilentlyContinue; " +
        "if ($t -and $t.Settings.Enabled) { 'enabled' }",
    ],
    { encoding: "utf8", windowsHide: true, env: cleanPowerShellEnv() },
  );
  return res.status === 0 && (res.stdout || "").trim() === "enabled";
}

function isBrowserShareRunning() {
  const res = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 47102 -ErrorAction SilentlyContinue | " +
        "Where-Object { (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName -eq 'Lumex' } | " +
        "ForEach-Object { 'listener " + BROWSER_SHARE_ARG + "' }; " +
        "Get-CimInstance Win32_Process -Filter \"Name='Lumex.exe'\" | ForEach-Object { $_.CommandLine }",
    ],
    { encoding: "utf8", windowsHide: true, env: cleanPowerShellEnv() },
  );
  if (res.status !== 0) return false;
  return (res.stdout || "").split(/\r?\n/).some((line) => line.split(/\s+/).includes(BROWSER_SHARE_ARG));
}

/**
 * When running from Session 0 (for example over SSH), spawn() would start Lumex invisibly with no
 * window or tray icon on the desktop. Relay the launch through a one-shot Interactive scheduled task
 * with ExecutionTimeLimit=0 so Task Scheduler never kills it after 72 hours.
 */
function relaunchViaInteractiveTaskIfSession0(exePath, launchArgs) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "if ((Get-Process -Id $PID).SessionId -ne 0) { Write-Output 'LOCAL'; exit 0 }",
    "$user = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName",
    // UserName only covers the physical console. After Remote Desktop use the session is on RDP or
    // disconnected, but still signed in: look for this account's own desktop shell instead.
    "if (-not $user) {",
    "  $me = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "  foreach ($shell in (Get-CimInstance Win32_Process -Filter \"Name='explorer.exe' AND SessionId<>0\")) {",
    "    $owner = Invoke-CimMethod -InputObject $shell -MethodName GetOwnerSid -ErrorAction SilentlyContinue",
    "    if ($owner.Sid -eq $me.User.Value) { $user = $me.Name; break }",
    "  }",
    "}",
    "if (-not $user) { Write-Output 'NO_USER'; exit 0 }",
    "$taskName = 'LumexUpdateRelaunch'",
    "$action = if ($env:LUMEX_LAUNCH_ARGS) {",
    "  New-ScheduledTaskAction -Execute $env:LUMEX_LAUNCH_EXE -Argument $env:LUMEX_LAUNCH_ARGS",
    "} else {",
    "  New-ScheduledTaskAction -Execute $env:LUMEX_LAUNCH_EXE",
    "}",
    "$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null",
    "try {",
    "  Start-ScheduledTask -TaskName $taskName",
    "  Start-Sleep -Seconds 2",
    "} finally {",
    "  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null",
    "}",
    "Write-Output 'LAUNCHED'",
  ].join("\n");

  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      env: cleanPowerShellEnv({
        LUMEX_LAUNCH_EXE: exePath,
        LUMEX_LAUNCH_ARGS: launchArgs.join(" "),
      }),
    },
  );
  if (res.status !== 0) {
    return { status: "error", detail: (res.stderr || res.stdout || "").trim() };
  }
  const line = (res.stdout || "").trim().split(/\r?\n/).pop() || "";
  if (line === "LOCAL") return { status: "local" };
  if (line === "NO_USER") return { status: "no-user" };
  if (line === "LAUNCHED") return { status: "launched" };
  return { status: "error", detail: line || "unexpected output" };
}

let resumeBrowserShare = forceBrowserShare;

function waitUntilLumexExits(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isLumexRunning()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return !isLumexRunning();
}

function waitUntilLumexStarts(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isLumexRunning()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return isLumexRunning();
}

function stopRunningLumex() {
  if (!isLumexRunning()) return;
  if (!resumeBrowserShare && isBrowserShareRunning()) {
    resumeBrowserShare = true;
    console.log("[update:win] Browser access is on; it will be turned back on after the update.");
  }
  console.log("[update:win] Closing running Lumex.exe before installing...");
  // `--quit` reaches the running Lumex through its single-instance handoff, including one the
  // logon task started, which taskkill from this shell is denied. Builds before it ignore the flag.
  if (existsSync(installedExe)) {
    spawnSync(installedExe, ["--quit"], { stdio: "ignore", windowsHide: true, timeout: 15000 });
    if (waitUntilLumexExits(10000)) return;
  }

  spawnSync("taskkill", ["/IM", "Lumex.exe"], { stdio: "ignore", windowsHide: true });
  if (waitUntilLumexExits(5000)) return;

  console.log("[update:win] Force-closing Lumex.exe...");
  spawnSync("taskkill", ["/F", "/T", "/IM", "Lumex.exe"], { stdio: "ignore", windowsHide: true });
  if (waitUntilLumexExits(3000)) return;

  // A Lumex started by Task Scheduler (the logon auto-host task) or as administrator denies
  // taskkill from a normal shell. Without this the installer aborts with exit code 2.
  console.log("[update:win] Lumex.exe could not be closed from this shell; force-closing it via UAC...");
  spawnSync("powershell.exe", [
    "-NoProfile", "-Command",
    "Start-Process -FilePath taskkill.exe -ArgumentList '/F','/T','/IM','Lumex.exe' -Verb RunAs -WindowStyle Hidden -Wait",
  ], { stdio: "inherit", windowsHide: true });
  if (waitUntilLumexExits(5000)) return;

  console.error(
    "[update:win] Lumex.exe is still running and could not be closed.\n" +
    "[update:win] Quit Lumex from its tray icon, or run `taskkill /F /T /IM Lumex.exe` in an elevated terminal, then run this again.",
  );
  process.exit(1);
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
  console.log("[update:win] Updating LumexWebShareGateway (restarts only if its files changed)...");
  const res = spawnSync(process.execPath, [path.join(__dirname, "update-gateway.mjs")], {
    cwd: appRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    console.warn(`[update:win] Gateway update exited with code ${res.status ?? 1}; continuing.`);
  }
}

/** Copies `source` over the install. Returns 0 on success, otherwise robocopy's exit code. */
function copyOverInstall(source) {
  const copy = spawnSync(
    "robocopy",
    [source, installDir, "/E", "/R:3", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
    { stdio: "inherit", windowsHide: true },
  );
  // robocopy exit codes 0-7 mean success; 8 and above mean at least one file failed to copy.
  return copy.status !== null && copy.status < 8 ? 0 : copy.status;
}

function installFullBuild() {
  if (useFast) {
    console.log("[update:win] Cleaning old builds, building, and packaging the unpacked app...");
    runTool("npm", ["run", "clean"]);
    runTool("npm", ["run", "build"]);
    runTool("npx", ["electron-builder", "--win", "--dir", "--x64", "--publish", "never"], builderEnv);

    stopRunningLumex();

    console.log(`[update:win] Copying the unpacked app over ${installDir}...`);
    const status = copyOverInstall(path.join(releaseDir, "win-unpacked"));
    if (status !== 0) {
      console.error(`[update:win] Copy failed (robocopy exit ${status}). Run with --full and without --fast to reinstall.`);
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
}

/** Returns false when quick packaging or copying fails, so the caller can fall back to a full build. */
async function installQuickBuild() {
  console.log("[update:win] Only app code changed: rebuilding app.asar (use --full to repackage everything)...");
  runTool("npm", ["run", "clean"]);
  runTool("npm", ["run", "build"]);
  const output = path.join(releaseDir, "win-quick");
  try {
    await quickPackageWindows(installDir, output);
  } catch (error) {
    console.warn(`[update:win] Quick packaging failed (${error.message}); doing a full build instead.`);
    return false;
  }

  stopRunningLumex();

  console.log(`[update:win] Copying Lumex.exe and app.asar over ${installDir}...`);
  const status = copyOverInstall(output);
  if (status !== 0) {
    console.warn(`[update:win] Copy failed (robocopy exit ${status}); doing a full build instead.`);
    return false;
  }
  return true;
}

// Taken before building, so a file edited during the build forces a full build next time.
const fingerprint = bundleFingerprint();
const quick = !forceFull && existsSync(installedExe) && canQuickPackage(installDir, fingerprint)
  && await installQuickBuild();
if (!quick) installFullBuild();
recordInstalled(path.join(releaseDir, quick ? "win-quick" : "win-unpacked"), fingerprint);

updateGatewayIfInstalled();

let relaunchProblem = "";
if (!noLaunch) {
  if (existsSync(installedExe)) {
    if (!resumeBrowserShare && isAutoHostTaskEnabled()) {
      resumeBrowserShare = true;
      console.log("[update:win] Auto-host is enabled; relaunching with window and Browser access.");
    }
    const launchArgs = resumeBrowserShare ? [BROWSER_SHARE_ARG, SHOW_WINDOW_ARG] : [];
    console.log(
      resumeBrowserShare
        ? "[update:win] Relaunching Lumex with window and Browser access..."
        : "[update:win] Relaunching Lumex...",
    );
    const relayed = relaunchViaInteractiveTaskIfSession0(installedExe, launchArgs);
    if (relayed.status === "launched") {
      if (waitUntilLumexStarts(10000)) {
        console.log("[update:win] Launched Lumex in the signed-in desktop session.");
      } else {
        relaunchProblem = "the launch task ran, but Lumex did not start";
      }
    } else if (relayed.status === "no-user") {
      relaunchProblem = "nobody is signed in to the Windows desktop";
    } else if (relayed.status === "error") {
      relaunchProblem = `could not launch it in the desktop session (${relayed.detail || "unknown error"})`;
    } else {
      const launchEnv = { ...process.env };
      delete launchEnv.ELECTRON_RUN_AS_NODE;
      const child = spawn(installedExe, launchArgs, {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        env: launchEnv,
      });
      child.unref();
    }
  } else {
    relaunchProblem = `installed executable not found at ${installedExe}`;
  }
}

if (relaunchProblem) {
  console.warn(`[update:win] Updated, but Lumex was NOT restarted: ${relaunchProblem}.`);
} else {
  console.log("[update:win] Done! Installed Lumex updated in place.");
}
