import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "..");

const rawArgs = process.argv.slice(2);
const restartOnly = rawArgs.includes("--restart-only") || rawArgs.includes("-RestartOnly");

if (process.platform === "win32") {
  const psArgs = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(__dirname, "update-gateway.ps1"),
  ];
  if (restartOnly) psArgs.push("-RestartOnly");
  const res = spawnSync("powershell.exe", psArgs, { cwd: appRoot, stdio: "inherit" });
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

const needsRoot = !isUserAgent && typeof process.getuid === "function" && process.getuid() !== 0;
if (needsRoot) {
  console.log("[update:gateway] Elevating via sudo...");
  const res = spawnSync("sudo", ["-E", process.execPath, fileURLToPath(import.meta.url), ...rawArgs], {
    cwd: appRoot,
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

const gatewayConfigDir = path.join(dataRoot, "gateway", "config");
const gatewaySrcTarget = path.join(gatewayConfigDir, "src");
const loginTarget = path.join(gatewayConfigDir, "login");
const caddyConfigDir = path.join(dataRoot, "caddy", "config");

if (!existsSync(gatewayConfigDir)) {
  console.error(`[update:gateway] Gateway config directory not found at '${gatewayConfigDir}'.`);
  process.exit(1);
}

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

let caddyChanged = false;

if (!restartOnly) {
  // 1. Sync gateway JS sources
  const gatewaySrc = path.join(repoRoot, "gateway", "src");
  mkdirSync(gatewaySrcTarget, { recursive: true });
  const mjsFiles = readdirSync(gatewaySrc).filter((f) => f.endsWith(".mjs"));
  for (const name of mjsFiles) {
    copyFileSync(path.join(gatewaySrc, name), path.join(gatewaySrcTarget, name));
  }
  console.log(`[update:gateway] Synced ${mjsFiles.length} gateway modules -> ${gatewaySrcTarget}`);

  // 2. Sync anonymous login bundle
  const webShareSrc = path.join(appRoot, "src", "web-share");
  const loginAssets = [
    "login.html",
    path.join("assets", "login.css"),
    path.join("assets", "login.js"),
    path.join("assets", "tokens.css"),
    path.join("assets", "fonts", "Inter.ttf"),
  ];
  for (const asset of loginAssets) {
    const srcFile = path.join(webShareSrc, asset);
    const dstFile = path.join(loginTarget, asset);
    if (existsSync(srcFile)) {
      mkdirSync(path.dirname(dstFile), { recursive: true });
      copyFileSync(srcFile, dstFile);
    }
  }
  console.log(`[update:gateway] Synced login bundle -> ${loginTarget}`);

  // 3. Sync Caddy boundary snippet if Caddy config exists
  const boundarySrc = path.join(repoRoot, "deploy", "windows", "web-share", "caddy", "lumex-boundary.caddy");
  const boundaryDst = path.join(caddyConfigDir, "lumex-boundary.caddy");
  if (existsSync(boundarySrc) && existsSync(caddyConfigDir)) {
    const changed = !existsSync(boundaryDst) || sha256(boundarySrc) !== sha256(boundaryDst);
    if (changed) {
      copyFileSync(boundarySrc, boundaryDst);
      caddyChanged = true;
      console.log(`[update:gateway] Updated lumex-boundary.caddy -> ${boundaryDst}`);
    }
  }
}

const domain = isUserAgent && typeof process.getuid === "function" ? `gui/${process.getuid()}` : "system";

function kickstart(label) {
  console.log(`[update:gateway] Restarting ${label}...`);
  const res = spawnSync("launchctl", ["kickstart", "-k", `${domain}/${label}`], { stdio: "inherit" });
  return res.status === 0;
}

if (!kickstart(GATEWAY_LABEL)) {
  console.error(`[update:gateway] Failed to restart ${domain}/${GATEWAY_LABEL}. Is the launchd service loaded?`);
  process.exit(1);
}
console.log(`[update:gateway] ${GATEWAY_LABEL} restarted.`);

if (caddyChanged) {
  if (kickstart(CADDY_LABEL)) {
    console.log(`[update:gateway] ${CADDY_LABEL} restarted (boundary snippet updated).`);
  }
}
