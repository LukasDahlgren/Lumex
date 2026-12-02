const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
module.exports = async function verifyNativePlayer(context) {
  if (context.electronPlatformName === 'win32') {
    if (process.platform !== 'win32') throw new Error('The Windows sandbox must be built on Windows');
    const app = context.packager.projectDir;
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(app, 'scripts', 'build-windows-sandbox.ps1')], { stdio: 'inherit' });
    return;
  }
  if (context.electronPlatformName !== 'darwin') return;
  const architecture = { 1: 'x86_64', 3: 'arm64' }[context.arch];
  if (!architecture) throw new Error('Unsupported macOS player architecture');
  const nativeDir = path.join(context.packager.projectDir, 'assets/mac-native');
  const binary = path.join(nativeDir, 'GWatchPlayerHelper');
  execFileSync('/usr/bin/lipo', [binary, '-verify_arch', architecture]);
  const libDir = path.join(nativeDir, 'lib');
  if (!fs.existsSync(libDir)) return;
  const dylibs = fs.readdirSync(libDir).filter((name) => name.endsWith('.dylib'));
  if (dylibs.length === 0) throw new Error('Bundled macOS native libraries are missing');
  for (const name of dylibs) {
    execFileSync('/usr/bin/lipo', [path.join(libDir, name), '-verify_arch', architecture]);
  }
};
