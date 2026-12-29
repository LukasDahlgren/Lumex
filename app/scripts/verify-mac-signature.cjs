const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const plist = require("plist");

// Lumex never records audio or video. TCC attributes a sandboxed Lumex Player's
// requests to Lumex.app, and refuses them without a prompt only while Lumex.app has
// the hardened runtime and none of these entitlements. Seatbelt cannot block
// microphone input for a process that also plays audio (docs/plans/security-roadmap.md).
const MEDIA_CAPTURE_ENTITLEMENTS = [
  "com.apple.security.device.audio-input",
  "com.apple.security.device.microphone",
  "com.apple.security.device.camera",
];

function codesignDetails(bundle) {
  const res = spawnSync("/usr/bin/codesign", ["-dv", "--entitlements", "-", "--xml", bundle], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`codesign could not read ${bundle}: ${res.stderr.trim()}`);
  const flags = /^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\)/m.exec(res.stderr)?.[1] ?? "";
  return { flags: flags.split(","), entitlements: res.stdout };
}

function nestedApps(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const child = path.join(dir, entry.name);
    if (entry.name.endsWith(".app")) out.push(child);
    nestedApps(child, out);
  }
  return out;
}

/** Throws unless `appPath` has the hardened runtime and no bundle in it may capture audio or video. */
function verifyNoMediaCapture(appPath) {
  if (!codesignDetails(appPath).flags.includes("runtime")) {
    throw new Error(`${appPath} must be signed with the hardened runtime so TCC refuses microphone and camera access`);
  }
  for (const bundle of [appPath, ...nestedApps(path.join(appPath, "Contents"))]) {
    const { entitlements } = codesignDetails(bundle);
    const granted = MEDIA_CAPTURE_ENTITLEMENTS.filter((key) => entitlements.includes(`<key>${key}</key>`));
    if (granted.length) throw new Error(`${bundle} must not have ${granted.join(", ")}`);
  }
}

function verifyPlayerSignature(appPath) {
  const player = path.join(appPath, "Contents", "Helpers", "Lumex Player.app");
  const launcher = path.join(player, "Contents", "MacOS", "lumex-sandbox");
  for (const file of [player, launcher]) {
    const { flags, entitlements } = codesignDetails(file);
    if (!flags.includes("runtime")) throw new Error(`${file} must use the hardened runtime`);
    const libraryException = file === player && flags.includes("adhoc") ? "com.apple.security.cs.disable-library-validation" : null;
    const grants = entitlements.trim() ? plist.parse(entitlements) : {};
    for (const key of Object.keys(grants)) {
      if (key !== libraryException) throw new Error(`${file} has unexpected entitlement ${key}`);
    }
    if (libraryException && grants[libraryException] !== true) {
      throw new Error("The ad-hoc player needs library validation disabled to load bundled libmpv");
    }
  }
}

/** The bundled FFmpeg tools parse untrusted movies and need no hardened-runtime exceptions. */
function verifyMediaToolSignatures(appPath) {
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const file = path.join(appPath, "Contents", "Resources", "bin", tool);
    const { flags, entitlements } = codesignDetails(file);
    if (!flags.includes("runtime")) throw new Error(`${file} must use the hardened runtime`);
    const [key] = Object.keys(entitlements.trim() ? plist.parse(entitlements) : {});
    if (key) throw new Error(`${file} has unexpected entitlement ${key}`);
  }
}

/** In-process native N-API addons unpacked beside app.asar must use hardened runtime with no entitlements. */
function verifyPlayerHostAddonSignature(appPath) {
  const unpacked = path.join(appPath, "Contents", "Resources", "app.asar.unpacked", "assets");
  const addons = [
    path.join(unpacked, "mac-player-host", "lumex-mac-player-host.node"),
    path.join(unpacked, "mac-menu", "lumex-mac-menu.node"),
  ].filter((file) => fs.existsSync(file));
  for (const file of addons) {
    const { flags, entitlements } = codesignDetails(file);
    if (!flags.includes("runtime")) throw new Error(`${file} must use the hardened runtime`);
    const [key] = Object.keys(entitlements.trim() ? plist.parse(entitlements) : {});
    if (key) throw new Error(`${file} has unexpected entitlement ${key}`);
  }
}

module.exports = async function verifyMacSignature(context) {
  if (context.electronPlatformName !== "darwin") return;
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Fail before installers are created or published if any nested signature is invalid.
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
    stdio: "inherit",
  });
  verifyNoMediaCapture(appPath);
  verifyPlayerSignature(appPath);
  verifyMediaToolSignatures(appPath);
  verifyPlayerHostAddonSignature(appPath);
};
module.exports.verifyNoMediaCapture = verifyNoMediaCapture;
module.exports.verifyPlayerSignature = verifyPlayerSignature;
module.exports.verifyMediaToolSignatures = verifyMediaToolSignatures;
module.exports.verifyPlayerHostAddonSignature = verifyPlayerHostAddonSignature;
