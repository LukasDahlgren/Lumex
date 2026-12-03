import { buildMacPlayer } from "./build-mac-player.mjs";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const srcRenderer = path.join(appRoot, "src", "renderer");
const distRenderer = path.join(appRoot, "dist", "renderer");

if (existsSync(srcRenderer)) {
  mkdirSync(distRenderer, { recursive: true });
  cpSync(srcRenderer, distRenderer, { recursive: true });
}

const assetsDir = path.join(appRoot, "assets");
mkdirSync(assetsDir, { recursive: true });
cpSync(path.join(appRoot, "fonts"), path.join(assetsDir, "fonts"), { recursive: true });
cpSync(path.join(appRoot, "OFL-Inter.txt"), path.join(assetsDir, "OFL-Inter.txt"));
cpSync(path.join(appRoot, "src", "mpv", "lumex-controls.lua"), path.join(assetsDir, "lumex-controls.lua"));
// The Mac app variant adds system-icon padding to the canonical artwork.
// Missing icons must fail the build instead of leaving stale copies in place.
for (const name of ["icon.png", "icon.ico", "icon-mac.png"]) {
  const source = path.resolve(appRoot, "build", "icons", name);
  cpSync(source, path.join(assetsDir, name));
  cpSync(source, path.join(distRenderer, name));
}

const resourcesBinDir = path.join(appRoot, "resources-bin");
mkdirSync(resourcesBinDir, { recursive: true });
const repoMpvExe = path.resolve(appRoot, "..", "mpv.exe");
if (existsSync(repoMpvExe)) {
  cpSync(repoMpvExe, path.join(resourcesBinDir, "mpv.exe"));
}

if (process.platform === "darwin") buildMacPlayer();
