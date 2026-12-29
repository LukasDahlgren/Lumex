const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const verifyMacSignature = require("../scripts/verify-mac-signature.cjs");
const { signMacMediaTools } = require("../scripts/after-pack.cjs");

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
  const player = path.join(contents, "Helpers", "Lumex Player.app");
  const launcher = path.join(player, "Contents", "MacOS", "lumex-sandbox");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.copyFileSync("/usr/bin/true", launcher);
  fs.copyFileSync("/usr/bin/true", path.join(path.dirname(launcher), "Lumex Player"));
  fs.writeFileSync(path.join(player, "Contents", "Info.plist"), require("plist").build({
    CFBundleExecutable: "Lumex Player", CFBundleIdentifier: "com.lumex.signature-test.player", CFBundlePackageType: "APPL",
  }));
  const sign = (file, entitlements) => execFileSync("/usr/bin/codesign",
    ["--force", "--sign", "-", "--options", "runtime", ...(entitlements ? ["--entitlements", entitlements] : []), file],
    { stdio: "pipe" });
  const allowed = path.join(__dirname, "../scripts/mac-player-entitlements.plist");
  sign(launcher);
  sign(player, allowed);
  const tools = ["ffmpeg", "ffprobe"].map((tool) => path.join(contents, "Resources", "bin", tool));
  fs.mkdirSync(path.dirname(tools[0]));
  for (const tool of tools) fs.copyFileSync("/usr/bin/true", tool);
  signMacMediaTools(appPath);
  // Signed like Lumex.app (hardened runtime), which the hook now requires.
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime", appPath]);
  const context = {
    electronPlatformName: "darwin", appOutDir: root,
    packager: { appInfo: { productFilename: "Fixture" } },
  };
  await verifyMacSignature(context);
  fs.writeFileSync(resource, "modified resource");
  await assert.rejects(verifyMacSignature(context));

  const extra = path.join(root, "extra.plist");
  for (const key of ["allow-jit", "allow-unsigned-executable-memory"]) {
    fs.writeFileSync(extra, require("plist").build({
      "com.apple.security.cs.disable-library-validation": true,
      [`com.apple.security.cs.${key}`]: true,
    }));
    sign(player, extra);
    assert.throws(() => verifyMacSignature.verifyPlayerSignature(appPath), /unexpected entitlement/);
  }
  for (const tool of tools) {
    sign(tool, extra);
    assert.throws(() => verifyMacSignature.verifyMediaToolSignatures(appPath), /unexpected entitlement/);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", tool], { stdio: "pipe" });
    assert.throws(() => verifyMacSignature.verifyMediaToolSignatures(appPath), /hardened runtime/);
    sign(tool);
    verifyMacSignature.verifyMediaToolSignatures(appPath);
  }
  sign(player, allowed);
  sign(launcher, allowed);
  assert.throws(() => verifyMacSignature.verifyPlayerSignature(appPath), /lumex-sandbox has unexpected entitlement/);

  const hostAddon = path.join(contents, "Resources", "app.asar.unpacked", "assets", "mac-player-host", "lumex-mac-player-host.node");
  fs.mkdirSync(path.dirname(hostAddon), { recursive: true });
  fs.copyFileSync("/usr/bin/true", hostAddon);
  sign(hostAddon, extra);
  assert.throws(() => verifyMacSignature.verifyPlayerHostAddonSignature(appPath), /unexpected entitlement/);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", hostAddon], { stdio: "pipe" });
  assert.throws(() => verifyMacSignature.verifyPlayerHostAddonSignature(appPath), /hardened runtime/);
  sign(hostAddon);
  verifyMacSignature.verifyPlayerHostAddonSignature(appPath);
});
