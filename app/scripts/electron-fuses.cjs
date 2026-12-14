const path = require("node:path");
const { FuseV1Options, FuseVersion, flipFuses, getCurrentFuseWire } = require("@electron/fuses");

// Fuse wire bytes ("0"/"1"); @electron/fuses does not export its FuseState enum.
const FUSE_OFF = 0x30;
const FUSE_ON = 0x31;

// Electron fuses are baked into the packaged binary, so they hold even when someone runs
// Lumex.exe or Lumex.app directly with their own environment or arguments.
// Nothing in Lumex runs Electron as plain Node: workers are native binaries (ffmpeg,
// rclone, mpv, the sandbox launchers), and no code calls child_process.fork or relies
// on ELECTRON_RUN_AS_NODE, NODE_OPTIONS or --inspect in a packaged build.
const LUMEX_FUSES = Object.freeze({
  // ELECTRON_RUN_AS_NODE would turn the signed app into a general Node.js interpreter.
  [FuseV1Options.RunAsNode]: false,
  // NODE_OPTIONS / NODE_EXTRA_CA_CERTS could preload code or trust another CA.
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  // --inspect / --inspect-brk / SIGUSR1 would open a debugger into the main process.
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  // electron-builder records the app.asar header hash (Info.plist on macOS, an
  // executable resource on Windows); Electron refuses a modified app.asar.
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  // Only load the app from the integrity-checked app.asar, never a loose app/ folder.
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});

/** The file @electron/fuses patches: Lumex.app on macOS, Lumex.exe on Windows. */
function electronBinaryPath(context) {
  const name = context.packager.appInfo.productFilename;
  switch (context.electronPlatformName) {
    case "darwin":
    case "mas":
      return path.join(context.appOutDir, `${name}.app`);
    case "win32":
      return path.join(context.appOutDir, `${name}.exe`);
    default:
      return path.join(context.appOutDir, context.packager.executableName);
  }
}

/** Throws unless every Lumex fuse in the binary has the expected state. */
async function verifyLumexFuses(binary) {
  const wire = await getCurrentFuseWire(binary);
  const wrong = [];
  for (const [index, enabled] of Object.entries(LUMEX_FUSES)) {
    const expected = enabled ? FUSE_ON : FUSE_OFF;
    if (wire[index] !== expected) wrong.push(`${FuseV1Options[index]} should be ${enabled ? "on" : "off"}`);
  }
  if (wrong.length) throw new Error(`${binary} has unsafe Electron fuses: ${wrong.join(", ")}`);
}

/**
 * Flips the fuses in the packed app, then reads them back. Runs from afterPack, which
 * electron-builder calls before it signs, so the macOS signature covers the patched
 * Electron Framework (flipping after signing would break the seal).
 */
async function applyLumexFuses(context) {
  const binary = electronBinaryPath(context);
  await flipFuses(binary, { version: FuseVersion.V1, ...LUMEX_FUSES });
  await verifyLumexFuses(binary);
}

module.exports = { FUSE_OFF, FUSE_ON, LUMEX_FUSES, applyLumexFuses, electronBinaryPath, verifyLumexFuses };
