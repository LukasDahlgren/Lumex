const { execFileSync } = require("node:child_process");
const path = require("node:path");

module.exports = async function verifyMacSignature(context) {
  if (context.electronPlatformName !== "darwin") return;
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Fail before installers are created or published if any nested signature is invalid.
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
    stdio: "inherit",
  });
};
