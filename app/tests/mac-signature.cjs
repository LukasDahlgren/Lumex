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

test("mac local signing config and identity parser", async () => {
  const { parseSigningIdentityHash, resolveMacSignConfig } = await import("../scripts/mac-local-sign.mjs");

  const sample = [
    "Policy: Code Signing",
    "  Matching identities",
    '  1) 99AD38544970E15F3CF93A4256E854C61A5CAC0B "Lumex Local Sign" (CSSMERR_TP_NOT_TRUSTED)',
    "     1 identities found",
    "",
    "  Valid identities only",
    "     0 valid identities found",
  ].join("\n");
  assert.equal(parseSigningIdentityHash(sample), "99AD38544970E15F3CF93A4256E854C61A5CAC0B");
  assert.equal(parseSigningIdentityHash(sample, "Other Cert"), null);

  assert.deepEqual(resolveMacSignConfig({}), { mode: "local" });
  assert.deepEqual(resolveMacSignConfig({ LUMEX_MAC_SIGN_IDENTITY: "-" }), { mode: "adhoc", identity: "-" });
  assert.deepEqual(
    resolveMacSignConfig({ LUMEX_MAC_SIGN_IDENTITY: "Developer ID Application: Test", LUMEX_MAC_SIGN_KEYCHAIN: "/tmp/k.keychain-db" }),
    { mode: "custom", identity: "Developer ID Application: Test", keychain: "/tmp/k.keychain-db" },
  );
});

test("persistent local signing keeps Designated Requirement stable across rebuilds", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { ensureLocalSigningIdentity, signMacAppBundle } = await import("../scripts/mac-local-sign.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-local-sign-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const signDir = path.join(root, "signing");
  const firstId = ensureLocalSigningIdentity({ dir: signDir });
  assert.equal(firstId.created, true);
  assert.match(firstId.identity, /^[0-9A-F]{40}$/);
  assert.ok(fs.existsSync(firstId.keychain));
  assert.ok(fs.existsSync(firstId.certPath));

  // codesign on GitHub's Macs only finds certificates in keychains on the search list.
  if (process.env.CI === "true") {
    const list = (...args) => execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", ...args], { encoding: "utf8" });
    const before = [...list().matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    list("-s", firstId.keychain, ...before);
    t.after(() => list("-s", ...before));
  }

  const secondId = ensureLocalSigningIdentity({ dir: signDir });
  assert.equal(secondId.created, false);
  assert.equal(secondId.identity, firstId.identity);

  const appPath = path.join(root, "Fixture.app");
  const contents = path.join(appPath, "Contents");
  fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(contents, "Resources"));
  fs.copyFileSync("/usr/bin/true", path.join(contents, "MacOS", "Fixture"));
  fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Fixture</string>
<key>CFBundleIdentifier</key><string>com.lumex.local-sign-test</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  const resource = path.join(contents, "Resources", "fixture.txt");
  fs.writeFileSync(resource, "build-1");
  const player = path.join(contents, "Helpers", "Lumex Player.app");
  const launcher = path.join(player, "Contents", "MacOS", "lumex-sandbox");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.copyFileSync("/usr/bin/true", launcher);
  fs.copyFileSync("/usr/bin/true", path.join(path.dirname(launcher), "Lumex Player"));
  fs.writeFileSync(path.join(player, "Contents", "Info.plist"), require("plist").build({
    CFBundleExecutable: "Lumex Player", CFBundleIdentifier: "com.lumex.local-sign-test.player", CFBundlePackageType: "APPL",
  }));
  const signAdhoc = (file, entitlements) => execFileSync("/usr/bin/codesign",
    ["--force", "--sign", "-", "--options", "runtime", ...(entitlements ? ["--entitlements", entitlements] : []), file],
    { stdio: "pipe" });
  signAdhoc(launcher);
  signAdhoc(player, path.join(__dirname, "../scripts/mac-player-entitlements.plist"));
  const tools = ["ffmpeg", "ffprobe"].map((tool) => path.join(contents, "Resources", "bin", tool));
  fs.mkdirSync(path.dirname(tools[0]));
  for (const tool of tools) fs.copyFileSync("/usr/bin/true", tool);
  signMacMediaTools(appPath);
  // Seed initial ad-hoc signature (matching what electron-builder produces).
  signAdhoc(appPath);

  const context = {
    electronPlatformName: "darwin", appOutDir: root,
    packager: { appInfo: { productFilename: "Fixture" } },
  };
  const readDesignatedRequirement = () => {
    const out = execFileSync("/usr/bin/codesign", ["-d", "-r", "-", appPath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const match = /^designated => (.+)$/m.exec(out);
    assert.ok(match, `missing designated requirement in: ${out}`);
    return match[1].trim();
  };

  signMacAppBundle(appPath, { dir: signDir, env: {} });
  await verifyMacSignature(context);
  const req1 = readDesignatedRequirement();
  assert.match(req1, /identifier "com\.lumex\.local-sign-test"/);
  assert.match(req1, new RegExp(`certificate leaf = H"${firstId.identity.toLowerCase()}"`));

  // Simulate an update: modify a sealed resource and re-sign with the same local cert.
  fs.writeFileSync(resource, "build-2");
  signMacAppBundle(appPath, { dir: signDir, env: {} });
  await verifyMacSignature(context);
  const req2 = readDesignatedRequirement();
  assert.equal(req2, req1, "Designated Requirement must stay identical across updates");
  execFileSync("/usr/bin/codesign", ["--verify", `--test-requirement==${req1}`, appPath], { stdio: "pipe" });
});
