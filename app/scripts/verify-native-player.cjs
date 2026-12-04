const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
module.exports = async function verifyNativePlayer(context) {
  if (context.electronPlatformName === 'win32') {
    if (process.platform !== 'win32') throw new Error('The Windows sandbox must be built on Windows');
    const app = context.packager.projectDir;
    // Build the sandbox and the native player so the installer always ships both.
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(app, 'scripts', 'build-windows-sandbox.ps1'), '-PlayerPrototype'], { stdio: 'inherit' });
    for (const required of ['release-native/LumexPlayerPrototype.exe', 'resources-libmpv/libmpv-2.dll']) {
      if (!fs.existsSync(path.join(app, required))) throw new Error(`Windows native player file is missing: ${required}`);
    }
    return;
  }
  if (context.electronPlatformName !== 'darwin') return;
  const architecture = context.arch === 3 ? 'arm64' : undefined;
  if (!architecture) throw new Error('macOS releases support Apple Silicon (arm64) only');
  const nativeDir = path.join(context.packager.projectDir, 'assets/mac-native');
  const binary = path.join(nativeDir, 'LumexPlayerHelper');
  execFileSync('/usr/bin/lipo', [binary, '-verify_arch', architecture]);
  const libDir = path.join(nativeDir, 'lib');
  if (!fs.existsSync(libDir)) return;
  const dylibs = fs.readdirSync(libDir).filter((name) => name.endsWith('.dylib'));
  if (dylibs.length === 0) throw new Error('Bundled macOS native libraries are missing');
  for (const name of dylibs) {
    execFileSync('/usr/bin/lipo', [path.join(libDir, name), '-verify_arch', architecture]);
  }
};
