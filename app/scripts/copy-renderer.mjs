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

const repoIconPng = path.resolve(appRoot, "..", "ui", "icon.png");
const repoIconIco = path.resolve(appRoot, "..", "ui", "icon.ico");
const assetsDir = path.join(appRoot, "assets");
mkdirSync(assetsDir, { recursive: true });
if (existsSync(repoIconPng)) {
  cpSync(repoIconPng, path.join(assetsDir, "icon.png"));
}
if (existsSync(repoIconIco)) {
  cpSync(repoIconIco, path.join(assetsDir, "icon.ico"));
}

const resourcesBinDir = path.join(appRoot, "resources-bin");
mkdirSync(resourcesBinDir, { recursive: true });
const repoMpvExe = path.resolve(appRoot, "..", "mpv.exe");
if (existsSync(repoMpvExe)) {
  cpSync(repoMpvExe, path.join(resourcesBinDir, "mpv.exe"));
}
