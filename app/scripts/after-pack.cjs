const { execFileSync } = require("node:child_process");
const path = require("node:path");
const brandMacHelpers = require("./brand-mac-helpers.cjs");
const { applyLumexFuses } = require("./electron-fuses.cjs");

/**
 * Hardened runtime without entitlements for the bundled FFmpeg tools. electron-builder
 * would give them Electron's JIT and unsigned-memory entitlements, so signIgnore skips
 * them; verify-mac-signature.cjs checks the result.
 */
function signMacMediaTools(appPath) {
  for (const tool of ["ffmpeg", "ffprobe"]) {
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime",
      path.join(appPath, "Contents", "Resources", "bin", tool)], { stdio: "pipe" });
  }
}

// electron-builder signs after this hook returns, so everything that changes the
// bundle (helper branding, the Drive helper, Electron fuses) has to happen here.
module.exports = async function afterPack(context) {
  await brandMacHelpers(context);
  await applyLumexFuses(context);
  if (context.electronPlatformName === "darwin") {
    signMacMediaTools(path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`));
  }
};
module.exports.signMacMediaTools = signMacMediaTools;
