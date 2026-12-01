const { execFileSync } = require('node:child_process');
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
  const binary = path.join(context.packager.projectDir, 'assets/mac-native/GWatchPlayerHelper');
  execFileSync('/usr/bin/lipo', [binary, '-verify_arch', architecture]);
};
