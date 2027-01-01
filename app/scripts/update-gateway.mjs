import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Deploys the Web Share gateway + login bundle and restarts the gateway only when something changed.
// A restart ends every browser session (sessions live in gateway memory) and invalidates open login
// pages, so an app-only update must leave the running gateway alone.
//   --restart-only  restart without syncing files
//   --force         sync and restart even when nothing changed

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "..");

const rawArgs = process.argv.slice(2);
const restartOnly = rawArgs.includes("--restart-only") || rawArgs.includes("-RestartOnly");
const force = rawArgs.includes("--force") || rawArgs.includes("-Force");

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const gatewaySrcDir = path.join(repoRoot, "gateway", "src");
const webShareSrcDir = path.join(appRoot, "src", "web-share");
const LOGIN_ASSETS = [
  "login.html",
  path.join("assets", "login.css"),
  path.join("assets", "login.js"),
  path.join("assets", "tokens.css"),
  path.join("assets", "fonts", "Inter.ttf"),
];

/** Gateway files to deploy: { src, rel } where rel is relative to the gateway config directory. */
function gatewaySources() {
  const files = readdirSync(gatewaySrcDir)
    .filter((f) => f.endsWith(".mjs"))
    .sort()
    .map((f) => ({ src: path.join(gatewaySrcDir, f), rel: path.join("src", f) }));
  for (const asset of LOGIN_ASSETS) {
    const src = path.join(webShareSrcDir, asset);
    if (existsSync(src)) files.push({ src, rel: path.join("login", asset) });
  }
  return files;
}

if (process.platform === "win32") {
  const psScript = path.join(__dirname, "update-gateway.ps1");
  const dataRoot = "C:\\ProgramData\\Lumex\\web-share";
  const boundarySrc = path.join(repoRoot, "deploy", "windows", "web-share", "caddy", "lumex-boundary.caddy");

  // The deployed files are readable only by administrators, so remember what the last successful
  // deploy shipped in the user's profile. When the sources still match, skip the UAC prompt and the
  // restart entirely. --force bypasses this (e.g. after reinstalling the gateway by hand).
  const stampFile = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "Lumex",
    "gateway-deployed.json",
  );
  const digest = createHash("sha256");
  digest.update(`root:${dataRoot}\n`);
  digest.update(`script:${sha256(psScript)}\n`); // migrations in the script count as changes
  for (const { src, rel } of gatewaySources()) digest.update(`${rel}:${sha256(src)}\n`);
  if (existsSync(boundarySrc)) digest.update(`caddy:${sha256(boundarySrc)}\n`);
  const sourceDigest = digest.digest("hex");

  let deployedDigest = null;
  try {
    deployedDigest = JSON.parse(readFileSync(stampFile, "utf8")).sourceDigest ?? null;
  } catch {
    // No record yet: let the elevated script compare the deployed files itself.
  }

  if (!restartOnly && !force && deployedDigest === sourceDigest) {
    console.log("[update:gateway] Gateway files unchanged since the last deploy; left the service running, sessions kept.");
    process.exit(0);
  }

  const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psScript];
  if (restartOnly) psArgs.push("-RestartOnly");
  if (force) psArgs.push("-Force");
  // Drop an inherited PSModulePath: from a PowerShell 7 terminal it points Windows PowerShell 5.1
  // at PS7 modules, and built-in cmdlets such as Get-FileHash and Restart-Service then fail to load.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  const res = spawnSync("powershell.exe", psArgs, { cwd: appRoot, stdio: "inherit", env });
  if (res.status === 0 && !restartOnly) {
    try {
      mkdirSync(path.dirname(stampFile), { recursive: true });
      writeFileSync(stampFile, JSON.stringify({ sourceDigest, deployedAt: new Date().toISOString() }, null, 2));
    } catch (err) {
      console.warn(`[update:gateway] Could not record the deploy (${err.message}); the next update will check again.`);
    }
  }
  process.exit(res.status ?? 1);
}

if (process.platform !== "darwin") {
  console.error(`Unsupported platform for update:gateway: ${process.platform}`);
  process.exit(1);
}

const GATEWAY_LABEL = "com.lumex.web-share.gateway";
const CADDY_LABEL = "com.lumex.web-share.caddy";
const SYSTEM_PLIST = `/Library/LaunchDaemons/${GATEWAY_LABEL}.plist`;
const USER_PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${GATEWAY_LABEL}.plist`);

const isUserAgent = !existsSync(SYSTEM_PLIST) && existsSync(USER_PLIST);
const defaultRoot = isUserAgent
  ? path.join(os.homedir(), "Library", "Application Support", "Lumex", "web-share")
  : "/Library/Application Support/Lumex/web-share";
const dataRoot = (process.env.LUMEX_WEB_SHARE_ROOT || "").trim() || defaultRoot;

const gatewayConfigDir = path.join(dataRoot, "gateway", "config");
const caddyConfigDir = path.join(dataRoot, "caddy", "config");
// The build's own copies, as the setup in Lumex installs them: sources from a Windows checkout have CRLF line
// endings and would always look changed.
const bundleDir = path.join(appRoot, "dist", "mac-web-share");
if (!existsSync(bundleDir)) {
  console.error("[update:gateway] Run `npm run build` first.");
  process.exit(1);
}
const boundarySrc = path.join(bundleDir, "lumex-boundary.caddy");
const macGatewayFiles = readdirSync(path.join(bundleDir, "gateway"), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name))
  .map((src) => ({ src, rel: path.relative(path.join(bundleDir, "gateway"), src) }));
const boundaryDst = path.join(caddyConfigDir, "lumex-boundary.caddy");

/** True when dst is missing, unreadable, or differs from src. */
function differs(src, dst) {
  try {
    return sha256(src) !== sha256(dst);
  } catch {
    return true;
  }
}

const changedGatewayFiles = restartOnly
  ? []
  : macGatewayFiles.filter(({ src, rel }) => differs(src, path.join(gatewayConfigDir, rel)));
const caddyChanged =
  !restartOnly && existsSync(boundarySrc) && existsSync(caddyConfigDir) && differs(boundarySrc, boundaryDst);

if (!restartOnly && !force && changedGatewayFiles.length === 0 && !caddyChanged) {
  console.log("[update:gateway] Gateway files unchanged; left the service running, sessions kept.");
  process.exit(0);
}

const needsRoot = !isUserAgent && typeof process.getuid === "function" && process.getuid() !== 0;
if (needsRoot) {
  console.log("[update:gateway] Elevating via sudo...");
  const res = spawnSync("sudo", ["-E", process.execPath, fileURLToPath(import.meta.url), ...rawArgs], {
    cwd: appRoot,
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

if (!existsSync(gatewayConfigDir)) {
  console.error(`[update:gateway] Gateway config directory not found at '${gatewayConfigDir}'.`);
  process.exit(1);
}

for (const { src, rel } of changedGatewayFiles) {
  const dst = path.join(gatewayConfigDir, rel);
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}
if (!restartOnly) {
  console.log(`[update:gateway] ${changedGatewayFiles.length} gateway/login file(s) changed -> ${gatewayConfigDir}`);
}
if (caddyChanged) {
  copyFileSync(boundarySrc, boundaryDst);
  console.log(`[update:gateway] Updated lumex-boundary.caddy -> ${boundaryDst}`);
}

const domain = isUserAgent && typeof process.getuid === "function" ? `gui/${process.getuid()}` : "system";

function kickstart(label) {
  console.log(`[update:gateway] Restarting ${label}...`);
  const res = spawnSync("launchctl", ["kickstart", "-k", `${domain}/${label}`], { stdio: "inherit" });
  return res.status === 0;
}

if (restartOnly || force || changedGatewayFiles.length > 0) {
  if (!kickstart(GATEWAY_LABEL)) {
    console.error(`[update:gateway] Failed to restart ${domain}/${GATEWAY_LABEL}. Is the launchd service loaded?`);
    process.exit(1);
  }
  console.log(`[update:gateway] ${GATEWAY_LABEL} restarted.`);
} else {
  console.log(`[update:gateway] Gateway unchanged; left ${GATEWAY_LABEL} running, sessions kept.`);
}

if (caddyChanged) {
  if (kickstart(CADDY_LABEL)) {
    console.log(`[update:gateway] ${CADDY_LABEL} restarted (boundary snippet updated).`);
  }
}
