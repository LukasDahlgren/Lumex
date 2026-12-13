import { buildMacPlayer } from "./build-mac-player.mjs";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const srcRenderer = path.join(appRoot, "src", "renderer");
const distRenderer = path.join(appRoot, "dist", "renderer");
const srcWebShare = path.join(appRoot, "src", "web-share");
const distWebShare = path.join(appRoot, "dist", "web-share");

if (existsSync(srcRenderer)) {
  mkdirSync(distRenderer, { recursive: true });
  cpSync(srcRenderer, distRenderer, { recursive: true });
}

if (existsSync(srcWebShare)) {
  mkdirSync(distWebShare, { recursive: true });
  cpSync(srcWebShare, distWebShare, { recursive: true });

  // App-style library page (app.html) reuses the desktop stylesheet, home shelves and icons.
  const webShareAppUi = path.join(srcWebShare, "app-ui");
  if (existsSync(webShareAppUi)) {
    const destAppUi = path.join(distWebShare, "assets", "app-ui");
    mkdirSync(destAppUi, { recursive: true });
    cpSync(webShareAppUi, destAppUi, { recursive: true });
  }
  const destWebRenderer = path.join(distWebShare, "assets", "renderer");
  const destFormatLogos = path.join(destWebRenderer, "format-logos");
  mkdirSync(destFormatLogos, { recursive: true });
  cpSync(path.join(srcRenderer, "styles.css"), path.join(destWebRenderer, "styles.css"));
  cpSync(path.join(srcRenderer, "home-shelves.js"), path.join(destWebRenderer, "home-shelves.js"));
  cpSync(path.join(srcRenderer, "format-logos", "hdr.svg"), path.join(destFormatLogos, "hdr.svg"));
  cpSync(path.join(srcRenderer, "format-logos", "dolby-vision.png"), path.join(destFormatLogos, "dolby-vision.png"));
  cpSync(path.resolve(appRoot, "build", "icons", "icon.png"), path.join(destWebRenderer, "icon.png"));
}

// hls.js is vendored (no CDN) and only loaded by player.js when HLS delivery needs it.
// Kept out of src/ so the page tests don't scan a minified bundle. A missing file fails the build.
const hlsDist = path.join(appRoot, "node_modules", "hls.js");
const vendorDir = path.join(distWebShare, "assets", "vendor");
mkdirSync(vendorDir, { recursive: true });
cpSync(path.join(hlsDist, "dist", "hls.min.js"), path.join(vendorDir, "hls.min.js"));
cpSync(path.join(hlsDist, "LICENSE"), path.join(vendorDir, "hls.js.LICENSE.txt"));

const assetsDir = path.join(appRoot, "assets");
mkdirSync(assetsDir, { recursive: true });
cpSync(path.join(appRoot, "fonts"), path.join(assetsDir, "fonts"), { recursive: true });
cpSync(path.join(appRoot, "OFL-Inter.txt"), path.join(assetsDir, "OFL-Inter.txt"));
// The Mac app variant adds system-icon padding to the canonical artwork.
// Missing icons must fail the build instead of leaving stale copies in place.
for (const name of ["icon.png", "icon.ico", "icon-mac.png"]) {
  const source = path.resolve(appRoot, "build", "icons", name);
  cpSync(source, path.join(assetsDir, name));
  cpSync(source, path.join(distRenderer, name));
}

const resourcesBinDir = path.join(appRoot, "resources-bin");
mkdirSync(resourcesBinDir, { recursive: true });

if (process.platform === "darwin") buildMacPlayer();
