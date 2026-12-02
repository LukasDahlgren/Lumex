const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

function sha512(content) {
  return crypto.createHash("sha512").update(content).digest("base64");
}

function writeFixture(dir, name, content) {
  const buf = Buffer.from(content);
  fs.writeFileSync(path.join(dir, name), buf);
  return { url: name, sha512: sha512(buf), size: buf.length };
}

test("prepareReleaseAssets verifies binaries, merges latest-mac.yml, and rejects missing or tampered files", async (t) => {
  const {
    expectedReleaseAssets,
    parseUpdateManifest,
    prepareReleaseAssets,
    verifyUploadedAssetNames,
  } = await import("../scripts/prepare-release-assets.mjs");

  const version = "1.0.24";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-release-assets-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const winDir = path.join(root, "win-x64");
  const armDir = path.join(root, "mac-arm64");
  const x64Dir = path.join(root, "mac-x64");
  const outDir = path.join(root, "release");
  for (const dir of [winDir, armDir, x64Dir]) fs.mkdirSync(dir, { recursive: true });

  const winSetup = writeFixture(winDir, `GWatch-${version}-win-x64-setup.exe`, "win-setup");
  writeFixture(winDir, `GWatch-${version}-win-x64-setup.exe.blockmap`, "win-blockmap");
  writeFixture(winDir, `GWatch-${version}-win-x64-portable.exe`, "win-portable");
  fs.writeFileSync(path.join(winDir, "latest.yml"), [
    `version: ${version}`,
    "files:",
    `  - url: ${winSetup.url}`,
    `    sha512: ${winSetup.sha512}`,
    `    size: ${winSetup.size}`,
    `path: ${winSetup.url}`,
    `sha512: ${winSetup.sha512}`,
    "releaseDate: '2026-12-02T10:00:00.000Z'",
    "",
  ].join("\n"));

  const armZip = writeFixture(armDir, `GWatch-${version}-mac-arm64.zip`, "arm-zip");
  const armDmg = writeFixture(armDir, `GWatch-${version}-mac-arm64.dmg`, "arm-dmg");
  writeFixture(armDir, `GWatch-${version}-mac-arm64.zip.blockmap`, "arm-zip-bm");
  writeFixture(armDir, `GWatch-${version}-mac-arm64.dmg.blockmap`, "arm-dmg-bm");
  fs.writeFileSync(path.join(armDir, "latest-mac.yml"), [
    `version: ${version}`,
    "files:",
    `  - url: ${armZip.url}`,
    `    sha512: ${armZip.sha512}`,
    `    size: ${armZip.size}`,
    `  - url: ${armDmg.url}`,
    `    sha512: ${armDmg.sha512}`,
    `    size: ${armDmg.size}`,
    `path: ${armZip.url}`,
    `sha512: ${armZip.sha512}`,
    "releaseDate: '2026-12-02T10:01:00.000Z'",
    "",
  ].join("\n"));

  const x64Zip = writeFixture(x64Dir, `GWatch-${version}-mac-x64.zip`, "x64-zip");
  const x64Dmg = writeFixture(x64Dir, `GWatch-${version}-mac-x64.dmg`, "x64-dmg");
  writeFixture(x64Dir, `GWatch-${version}-mac-x64.zip.blockmap`, "x64-zip-bm");
  writeFixture(x64Dir, `GWatch-${version}-mac-x64.dmg.blockmap`, "x64-dmg-bm");
  fs.writeFileSync(path.join(x64Dir, "latest-mac.yml"), [
    `version: ${version}`,
    "files:",
    `  - url: ${x64Zip.url}`,
    `    sha512: ${x64Zip.sha512}`,
    `    size: ${x64Zip.size}`,
    `  - url: ${x64Dmg.url}`,
    `    sha512: ${x64Dmg.sha512}`,
    `    size: ${x64Dmg.size}`,
    `path: ${x64Zip.url}`,
    `sha512: ${x64Zip.sha512}`,
    "releaseDate: '2026-12-02T10:02:00.000Z'",
    "",
  ].join("\n"));

  const prepared = prepareReleaseAssets({ version, winDir, macArm64Dir: armDir, macX64Dir: x64Dir, outDir });
  assert.equal(prepared.length, 13);
  assert.deepEqual(prepared, expectedReleaseAssets(version));
  verifyUploadedAssetNames(prepared, version);

  const mergedMac = parseUpdateManifest(fs.readFileSync(path.join(outDir, "latest-mac.yml"), "utf8"));
  assert.equal(mergedMac.version, version);
  assert.equal(mergedMac.path, x64Zip.url);
  assert.equal(mergedMac.releaseDate, "2026-12-02T10:02:00.000Z");
  assert.deepEqual(
    mergedMac.files.map((entry) => entry.url),
    [x64Zip.url, armZip.url, x64Dmg.url, armDmg.url],
  );

  assert.throws(
    () => verifyUploadedAssetNames(prepared.filter((name) => name !== "latest-mac.yml"), version),
    /missing expected assets: latest-mac\.yml/,
  );

  fs.writeFileSync(path.join(x64Dir, x64Zip.url), "tampered");
  assert.throws(
    () => prepareReleaseAssets({ version, winDir, macArm64Dir: armDir, macX64Dir: x64Dir, outDir }),
    /size mismatch|sha512 mismatch/,
  );
});
