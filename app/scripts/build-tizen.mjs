// Builds the Samsung TV (Tizen) app from tv/tizen into dist/tizen, and with the Tizen CLI installed,
// signs it into Lumex.wgt and installs it on a TV in Developer Mode. Steps: docs/tv-app.md.
//
//   npm run tv:package                                   copy files only (dist/tizen)
//   npm run tv:package -- --profile Lumex                + sign into dist/tizen/Lumex.wgt
//   npm run tv:package -- --profile Lumex --tv 192.168.1.50   + install and launch on that TV
//
// The Tizen CLI is found on PATH, in $TIZEN_STUDIO/tools/ide/bin, or in ~/tizen-studio/tools/ide/bin.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeInstalledApp, reportedResume } from "./tizen-launch.mjs";
import { flattenCssVars } from "./tizen-css.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "..");
const src = path.join(repoRoot, "tv", "tizen");
const out = path.join(appRoot, "dist", "tizen");
const APP_ID = "LumexTvApp.Lumex";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(src, out, { recursive: true });
// Tizen 3.0 (Chromium 47) has no CSS variables, so the packaged stylesheet gets their values.
const cssFile = path.join(out, "css", "tv.css");
writeFileSync(cssFile, flattenCssVars(readFileSync(cssFile, "utf8")));
mkdirSync(path.join(out, "fonts"), { recursive: true });
cpSync(path.join(appRoot, "src", "web-share", "assets", "fonts", "Inter.ttf"), path.join(out, "fonts", "Inter.ttf"));
cpSync(path.join(appRoot, "build", "icons", "icon.png"), path.join(out, "icon.png"));
console.log(`TV app files: ${out}`);

const profile = arg("profile") || process.env.TIZEN_PROFILE;
const tv = arg("tv");
if (!profile) {
  console.log("Add --profile <certificate profile name> to sign it into Lumex.wgt (see docs/tv-app.md).");
  process.exit(0);
}

function findTool(name) {
  const exe = process.platform === "win32" ? `${name}.bat` : name;
  const candidates = [
    process.env.TIZEN_STUDIO && path.join(process.env.TIZEN_STUDIO, "tools", "ide", "bin", exe),
    process.env.TIZEN_STUDIO && path.join(process.env.TIZEN_STUDIO, "tools", exe),
    path.join(os.homedir(), "tizen-studio", "tools", "ide", "bin", exe),
    path.join(os.homedir(), "tizen-studio", "tools", exe),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return exe; // On PATH, or fail with a clear message below.
}

function run(tool, args, opts = {}) {
  console.log(`> ${path.basename(tool)} ${args.join(" ")}`);
  try {
    return execFileSync(tool, args, { stdio: opts.capture ? "pipe" : "inherit", encoding: "utf8", shell: process.platform === "win32" });
  } catch (err) {
    if (err.code === "ENOENT") {
      console.error(`Could not find ${path.basename(tool)}. Install Tizen Studio (see docs/tv-app.md) or set TIZEN_STUDIO.`);
      process.exit(1);
    }
    throw err;
  }
}

const tizen = findTool("tizen");
// Signs with the certificate profile (a Samsung certificate that lists the TV's DUID).
run(tizen, ["package", "-t", "wgt", "-s", profile, "--", out]);
const wgt = readdirSync(out).find((f) => f.endsWith(".wgt"));
if (!wgt) {
  console.error("Packaging did not produce a .wgt file.");
  process.exit(1);
}
if (wgt !== "Lumex.wgt") renameSync(path.join(out, wgt), path.join(out, "Lumex.wgt"));
console.log(`Signed package: ${path.join(out, "Lumex.wgt")}`);

if (tv) {
  const sdb = findTool("sdb");
  const serial = tv.includes(":") ? tv : `${tv}:26101`;
  run(sdb, ["connect", serial]);
  // `tizen install` and `tizen run` name the TV by the device name `sdb devices` lists for it.
  const listing = run(sdb, ["devices"], { capture: true }) || "";
  const line = listing.split(/\r?\n/).find((l) => l.startsWith(serial));
  const target = line ? line.trim().split(/\s+/).pop() : null;
  if (!target || target === "device") {
    console.error(`The TV at ${serial} did not show up in "sdb devices". Is Developer Mode on with this computer's IP?`);
    process.exit(1);
  }
  closeInstalledApp((...args) => run(sdb, ["-s", serial, "shell", "0", ...args], { capture: true }), APP_ID);
  run(tizen, ["install", "-n", "Lumex.wgt", "-t", target, "--", out]);
  try {
    process.stdout.write(run(tizen, ["run", "-p", APP_ID, "-t", target], { capture: true }));
  } catch (err) {
    if (err.stdout) process.stdout.write(err.stdout);
    if (err.stderr) process.stderr.write(err.stderr);
    if (!reportedResume(err, APP_ID)) {
      console.error("Lumex installed, but automatic launch failed. Open Lumex from the TV's app list.");
      process.exit(1);
    }
    console.warn("The TV reported that Lumex resumed despite the CLI error. Reopen Lumex if it still shows the previous version.");
  }
  console.log("Installed. Lumex is now in the TV's app list.");
}
