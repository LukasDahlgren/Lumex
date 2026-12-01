const { execFileSync } = require('node:child_process');
const path = require('node:path');
module.exports = async function verifyNativePlayer(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const architecture = { 1: 'x86_64', 3: 'arm64' }[context.arch];
  if (!architecture) throw new Error('Unsupported macOS player architecture');
  const binary = path.join(context.packager.projectDir, 'assets/mac-native/GWatchPlayerHelper');
  execFileSync('/usr/bin/lipo', ['-verify_arch', architecture, binary]);
};
