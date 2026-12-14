const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { FuseV1Options } = require("@electron/fuses");
const { FUSE_OFF, FUSE_ON, LUMEX_FUSES, applyLumexFuses, electronBinaryPath, verifyLumexFuses } = require("../scripts/electron-fuses.cjs");

const appRoot = path.join(__dirname, "..");
const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";

test("packaged builds disable run-as-Node, NODE_OPTIONS and inspect, and require an intact app.asar", () => {
  assert.deepEqual({ ...LUMEX_FUSES }, {
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  const config = fs.readFileSync(path.join(appRoot, "electron-builder.yml"), "utf8");
  // Fuses must be flipped in afterPack, before electron-builder signs the macOS bundle.
  assert.match(config, /^afterPack: scripts\/after-pack\.cjs$/m);
  assert.match(config, /^asar: true$/m);
  assert.doesNotMatch(config, /disableAsarIntegrity|electronFuses/);
  assert.match(fs.readFileSync(path.join(appRoot, "scripts", "after-pack.cjs"), "utf8"), /applyLumexFuses\(context\)/);
});

test("nothing in the app or its scripts runs Electron as plain Node", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|js|cjs|mjs)$/.test(entry.name)) {
        const text = fs.readFileSync(file, "utf8");
        if (/ELECTRON_RUN_AS_NODE\s*[:=]\s*["'`]?1|ELECTRON_RUN_AS_NODE:\s*true|child_process["'].*\bfork\b|\bfork\(/.test(text)) offenders.push(file);
      }
    }
  };
  walk(path.join(appRoot, "src"));
  assert.deepEqual(offenders, []);
});

test("applyLumexFuses flips a fake Electron fuse wire and verifyLumexFuses reads it back", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-fuses-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Electron's default wire: run-as-Node, NODE_OPTIONS, inspect and file:// privileges on.
  const defaults = [FUSE_ON, FUSE_OFF, FUSE_ON, FUSE_ON,
    FUSE_OFF, FUSE_OFF, FUSE_OFF, FUSE_ON];
  const binary = path.join(root, "Lumex.exe");
  fs.writeFileSync(binary, Buffer.concat([Buffer.from("MZ padding "), Buffer.from(SENTINEL), Buffer.from([1, defaults.length, ...defaults]), Buffer.from(" tail")]));
  await assert.rejects(verifyLumexFuses(binary), /RunAsNode should be off/);

  const context = { electronPlatformName: "win32", appOutDir: root, packager: { appInfo: { productFilename: "Lumex" } } };
  assert.equal(electronBinaryPath(context), binary);
  await applyLumexFuses(context);
  await verifyLumexFuses(binary);
  const wire = fs.readFileSync(binary);
  const start = wire.indexOf(SENTINEL) + SENTINEL.length + 2;
  // Cookie encryption, the V8 snapshot and file:// privileges keep Electron's defaults.
  assert.deepEqual([...wire.subarray(start, start + 8)], [FUSE_OFF, FUSE_OFF, FUSE_OFF, FUSE_OFF,
    FUSE_ON, FUSE_ON, FUSE_OFF, FUSE_ON]);
  assert.equal(electronBinaryPath({ ...context, electronPlatformName: "darwin" }), path.join(root, "Lumex.app"));
});
