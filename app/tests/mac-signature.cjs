const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const verifyMacSignature = require("../scripts/verify-mac-signature.cjs");

test("signature hook ignores other platforms", async () => {
  await verifyMacSignature({ electronPlatformName: "win32" });
});

test("signature hook accepts a sealed app and rejects modified resources", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-signature-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appPath = path.join(root, "Fixture.app");
  const contents = path.join(appPath, "Contents");
  fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(contents, "Resources"));
  fs.copyFileSync("/usr/bin/true", path.join(contents, "MacOS", "Fixture"));
  fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Fixture</string>
<key>CFBundleIdentifier</key><string>com.lumex.signature-test</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  const resource = path.join(contents, "Resources", "fixture.txt");
  fs.writeFileSync(resource, "original resource");
  // Signed like Lumex.app (hardened runtime), which the hook now requires.
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime", appPath]);
  const context = {
    electronPlatformName: "darwin", appOutDir: root,
    packager: { appInfo: { productFilename: "Fixture" } },
  };
  await verifyMacSignature(context);
  fs.writeFileSync(resource, "modified resource");
  await assert.rejects(verifyMacSignature(context));
});
