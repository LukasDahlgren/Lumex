const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const plist = require("plist");
const { createMacHelperBundle } = require("./mac-helper-bundle.cjs");

const rcloneVersion = "1.70.3";
const rcloneArchive = `rclone-v${rcloneVersion}-osx-arm64`;
const downloadHashes = {
  archive: "14a9c5eb9f699a749470c898974412092eee204d74d3395486e3307c255021f7",
  license: "8cd2e9e750b90a04b7d82dbbca3930c696ae0309d7c10464f90a44f45754cd04",
};

function download(url, destination, expectedHash) {
  execFileSync("/usr/bin/curl", [
    "--fail", "--location", "--silent", "--show-error", "--retry", "2",
    "--max-time", "120", "--output", destination, url,
  ]);
  const actualHash = createHash("sha256").update(fs.readFileSync(destination)).digest("hex");
  if (actualHash !== expectedHash) throw new Error(`Unexpected SHA-256 for ${url}`);
}

function packDrive(helpers, icon) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-rclone-"));
  try {
    const zip = path.join(stage, "rclone.zip");
    const license = path.join(stage, "COPYING");
    download(`https://downloads.rclone.org/v${rcloneVersion}/${rcloneArchive}.zip`, zip, downloadHashes.archive);
    download(`https://raw.githubusercontent.com/rclone/rclone/v${rcloneVersion}/COPYING`, license, downloadHashes.license);
    execFileSync("/usr/bin/ditto", ["-x", "-k", zip, stage]);

    const name = "Lumex Drive";
    const bundle = path.join(helpers, `${name}.app`);
    const contents = path.join(bundle, "Contents");
    createMacHelperBundle(contents, name, "com.lukasdahlgren.lumex.drive", icon, "LSBackgroundOnly");
    const executable = path.join(contents, "MacOS", name);
    fs.copyFileSync(path.join(stage, rcloneArchive, "rclone"), executable);
    fs.chmodSync(executable, 0o755);
    fs.copyFileSync(license, path.join(contents, "Resources", "rclone-COPYING"));
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
    const version = execFileSync(executable, ["version"], { encoding: "utf8" });
    if (version.split("\n")[0].trim() !== `rclone v${rcloneVersion}`) {
      throw new Error("Bundled Lumex Drive version does not match the pinned rclone version");
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = async function brandMacHelpers(context) {
  if (context.electronPlatformName !== "darwin") return;
  const appName = context.packager.appInfo.productFilename;
  const contents = path.join(context.appOutDir, `${appName}.app`, "Contents");
  const mainPlist = plist.parse(fs.readFileSync(path.join(contents, "Info.plist"), "utf8"));
  const icon = fs.readFileSync(path.join(contents, "Resources", mainPlist.CFBundleIconFile));
  const frameworks = path.join(contents, "Frameworks");
  const roles = new Map([
    [" Helper", "Services"],
    [" Helper (GPU)", "Graphics"],
    [" Helper (Renderer)", "Renderer"],
    [" Helper (Plugin)", "Plug-in"],
  ]);
  for (const entry of fs.readdirSync(frameworks)) {
    if (!entry.startsWith(`${appName} Helper`) || !entry.endsWith(".app")) continue;
    const helperContents = path.join(frameworks, entry, "Contents");
    const plistPath = path.join(helperContents, "Info.plist");
    const helper = plist.parse(fs.readFileSync(plistPath, "utf8"));
    const role = roles.get(entry.slice(appName.length, -".app".length)) || "Helper";
    helper.CFBundleDisplayName = `${appName} ${role}`;
    helper.CFBundleName = helper.CFBundleDisplayName;
    helper.CFBundleIconFile = "Lumex.icns";
    const resources = path.join(helperContents, "Resources");
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(resources, helper.CFBundleIconFile), icon);
    fs.writeFileSync(plistPath, plist.build(helper));
  }
  packDrive(path.join(contents, "Helpers"), icon);
};
