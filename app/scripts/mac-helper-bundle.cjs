const fs = require("node:fs");
const path = require("node:path");
const plist = require("plist");
const { version } = require("../package.json");

function createMacHelperBundle(contents, name, identifier, icon, backgroundKey) {
  const resources = path.join(contents, "Resources");
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(contents, "Info.plist"), plist.build({
    CFBundleExecutable: name,
    CFBundleDisplayName: name,
    CFBundleName: name,
    CFBundleIdentifier: identifier,
    CFBundlePackageType: "APPL",
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    CFBundleIconFile: "Lumex.icns",
    [backgroundKey]: true,
  }));
  fs.writeFileSync(path.join(resources, "Lumex.icns"), icon);
}

module.exports = { createMacHelperBundle };
