import { buildMacMenu } from "./build-mac-menu.mjs";
import { buildMacPlayer } from "./build-mac-player.mjs";
import { buildMacPlayerHost } from "./build-mac-player-host.mjs";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const srcRenderer = path.join(appRoot, "src", "renderer");
const distRenderer = path.join(appRoot, "dist", "renderer");
const srcWebShare = path.join(appRoot, "src", "web-share");
const distWebShare = path.join(appRoot, "dist", "web-share");

mkdirSync(distRenderer, { recursive: true });
cpSync(srcRenderer, distRenderer, { recursive: true });
cpSync(path.join(appRoot, "fonts", "LumexSubtitles.ttf"), path.join(distRenderer, "subtitle-preview.ttf"));

// Start clean so pages deleted from src/web-share are not still served from dist.
rmSync(distWebShare, { recursive: true, force: true });
mkdirSync(distWebShare, { recursive: true });
cpSync(srcWebShare, distWebShare, { recursive: true });

// The home page (app.html) loads its modules and stylesheet from /assets/app-ui/ and the app icon.
const webShareAppUi = path.join(srcWebShare, "app-ui");
const destAppUi = path.join(distWebShare, "assets", "app-ui");
mkdirSync(destAppUi, { recursive: true });
cpSync(webShareAppUi, destAppUi, { recursive: true });
const destWebRenderer = path.join(distWebShare, "assets", "renderer");
mkdirSync(destWebRenderer, { recursive: true });
cpSync(path.resolve(appRoot, "build", "icons", "icon.png"), path.join(destWebRenderer, "icon.png"));
// The movie page's facts line shows the desktop's Dolby Vision and HDR marks.
const destFormatLogos = path.join(destWebRenderer, "format-logos");
mkdirSync(destFormatLogos, { recursive: true });
for (const name of ["dolby-vision.png", "hdr.svg"]) {
  cpSync(path.join(srcRenderer, "format-logos", name), path.join(destFormatLogos, name));
}

// hls.js is vendored (no CDN) and only loaded by player.js when HLS delivery needs it.
// Kept out of src/ so the page tests don't scan a minified bundle. A missing file fails the build.
const hlsDist = path.join(appRoot, "node_modules", "hls.js");
const vendorDir = path.join(distWebShare, "assets", "vendor");
mkdirSync(vendorDir, { recursive: true });
cpSync(path.join(hlsDist, "dist", "hls.min.js"), path.join(vendorDir, "hls.min.js"));
cpSync(path.join(hlsDist, "LICENSE"), path.join(vendorDir, "hls.js.LICENSE.txt"));

// What a Mac needs to host the owner's domain (mac-domain-setup.ts). It is built on every platform so the
// tests can check it. It lives in gateway/ because updates send only app/ and gateway/ to a Mac. Text gets LF endings: a checkout from Windows has CRLF, which breaks the shell script.
const repoRoot = path.resolve(appRoot, "..");
const macHost = path.join(repoRoot, "gateway", "mac-host");
const distMacHost = path.join(appRoot, "dist", "mac-web-share");
rmSync(distMacHost, { recursive: true, force: true });
const copyText = (source, destination) => {
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, readFileSync(source, "utf8").replace(/\r\n/g, "\n"));
};
for (const name of ["Caddyfile", "lumex-boundary.caddy", "service.sb", "install.sh", "pins.json", "com.lumex.web-share.caddy.plist", "com.lumex.web-share.gateway.plist"]) {
  copyText(path.join(macHost, name), path.join(distMacHost, name));
}
for (const name of ["main.go", "go.mod", "go.sum"]) {
  copyText(path.join(macHost, "caddy-build", name), path.join(distMacHost, "caddy-build", name));
}
for (const name of readdirSync(path.join(repoRoot, "gateway", "src")).filter((name) => name.endsWith(".mjs"))) {
  copyText(path.join(repoRoot, "gateway", "src", name), path.join(distMacHost, "gateway", "src", name));
}
for (const name of ["login.html", "assets/login.css", "assets/login.js", "assets/tokens.css"]) {
  copyText(path.join(srcWebShare, name), path.join(distMacHost, "gateway", "login", name));
}
mkdirSync(path.join(distMacHost, "gateway", "login", "assets", "fonts"), { recursive: true });
cpSync(path.join(srcWebShare, "assets", "fonts", "Inter.ttf"), path.join(distMacHost, "gateway", "login", "assets", "fonts", "Inter.ttf"));

const assetsDir = path.join(appRoot, "assets");
mkdirSync(assetsDir, { recursive: true });
cpSync(path.join(appRoot, "fonts"), path.join(assetsDir, "fonts"), { recursive: true });
cpSync(path.join(appRoot, "OFL-Inter.txt"), path.join(assetsDir, "OFL-Inter.txt"));
cpSync(path.join(appRoot, "shader-warmup"), path.join(assetsDir, "shader-warmup"), { recursive: true });
// The Mac app variant adds system-icon padding to the canonical artwork.
// Missing icons must fail the build instead of leaving stale copies in place.
for (const name of ["icon.png", "icon.ico", "icon-mac.png"]) {
  const source = path.resolve(appRoot, "build", "icons", name);
  cpSync(source, path.join(assetsDir, name));
  cpSync(source, path.join(distRenderer, name));
}

const resourcesBinDir = path.join(appRoot, "resources-bin");
mkdirSync(resourcesBinDir, { recursive: true });

// update:mac sets this when it reuses the installed app's unchanged Lumex Player.
if (process.platform === "darwin" && process.env.LUMEX_SKIP_NATIVE_PLAYER !== "1") buildMacPlayer({ reuse: true });
if (process.platform === "darwin") {
  buildMacMenu({ reuse: true });
  buildMacPlayerHost({ reuse: true });
}
