const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { verifyWindowsBuildBundle } = require('./verify-windows-pe.cjs');
module.exports = async function verifyNativePlayer(context) {
  if (context.electronPlatformName === 'win32') {
    if (process.platform !== 'win32') throw new Error('The Windows sandbox must be built on Windows');
    const app = context.packager.projectDir;
    // Build the sandbox and the native player so the installer always ships both.
    // Release packaging sets this after the same job already built those binaries.
    if (process.env.LUMEX_SKIP_WINDOWS_NATIVE_REBUILD !== '1') {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(app, 'scripts', 'build-windows-sandbox.ps1'), '-Player'], { stdio: 'inherit' });
    }
    const report = verifyWindowsBuildBundle(app);
    const gaps = report.libmpv.missingStrictMitigations;
    console.log(
      `[windows-pe] Verified packaged Windows binaries (5 Lumex binaries with CFG+CETCOMPAT; libmpv-2.dll baseline OK` +
      (gaps.length ? `, known third-party gaps: ${gaps.join(', ')})` : ', full CFG+CETCOMPAT)'),
    );
    return;
  }
  if (context.electronPlatformName !== 'darwin') return;
  const architecture = context.arch === 3 ? 'arm64' : undefined;
  if (!architecture) throw new Error('macOS releases support Apple Silicon (arm64) only');
  const nativeDir = path.join(context.packager.projectDir, 'assets/mac-native/Lumex Player.app/Contents');
  const binary = path.join(nativeDir, 'MacOS', 'Lumex Player');
  execFileSync('/usr/bin/lipo', [binary, '-verify_arch', architecture]);
  // Packaged builds refuse to start media workers without the sandbox launcher.
  const launcher = path.join(nativeDir, 'MacOS', 'lumex-sandbox');
  if (!fs.existsSync(launcher)) throw new Error('The macOS sandbox launcher (lumex-sandbox) is missing');
  execFileSync('/usr/bin/lipo', [launcher, '-verify_arch', architecture]);
  const libDir = path.join(nativeDir, 'Frameworks');
  const dylibs = fs.readdirSync(libDir).filter((name) => name.endsWith('.dylib'));
  if (dylibs.length === 0) throw new Error('Bundled macOS native libraries are missing');
  for (const name of dylibs) {
    execFileSync('/usr/bin/lipo', [path.join(libDir, name), '-verify_arch', architecture]);
  }
  // Playback must use the pinned libmpv (scripts/build-mac-libmpv.sh), whose
  // playback-only FFmpeg and subtitle stack are linked in; a bundled libav* or
  // libass means Homebrew's mpv or an older libmpv build was used.
  const ffmpegDylibs = dylibs.filter((name) => /^lib(av(codec|format|filter|util|device)|sw(scale|resample)|postproc|ass|freetype|harfbuzz|fribidi|unibreak|uchardet)\./.test(name));
  if (ffmpegDylibs.length || !fs.existsSync(path.join(nativeDir, 'Resources', 'MPV-PROVENANCE.txt'))) {
    throw new Error(`Lumex Player was not built against the pinned libmpv${ffmpegDylibs.length ? ` (bundles ${ffmpegDylibs.join(', ')})` : ''}; run npm run build:mac-libmpv, then npm run build`);
  }
  // Packaged builds include the native SwiftUI macOS menu bar popover addon and player host addon.
  const menuAddon = path.join(context.packager.projectDir, 'assets/mac-menu/lumex-mac-menu.node');
  if (!fs.existsSync(menuAddon)) throw new Error('The macOS native menu addon (lumex-mac-menu.node) is missing; run npm run build:mac-menu');
  execFileSync('/usr/bin/lipo', [menuAddon, '-verify_arch', architecture]);
  const playerHostAddon = path.join(context.packager.projectDir, 'assets/mac-player-host/lumex-mac-player-host.node');
  if (!fs.existsSync(playerHostAddon)) throw new Error('The macOS native player host addon (lumex-mac-player-host.node) is missing; run npm run build:mac-player-host');
  execFileSync('/usr/bin/lipo', [playerHostAddon, '-verify_arch', architecture]);
  // Packaged builds use only the bundled minimal FFmpeg (scripts/build-mac-ffmpeg.sh).
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const bin = path.join(context.packager.projectDir, 'resources-bin', tool);
    if (!fs.existsSync(bin)) throw new Error(`Bundled macOS ${tool} is missing; run npm run build:mac-ffmpeg`);
    execFileSync('/usr/bin/lipo', [bin, '-verify_arch', architecture]);
    const libs = execFileSync('/usr/bin/otool', ['-L', bin], { encoding: 'utf8' }).split('\n').slice(1)
      .map((line) => line.trim().split(' ')[0]).filter(Boolean);
    const foreign = libs.filter((lib) => !lib.startsWith('/usr/lib/') && !lib.startsWith('/System/Library/'));
    if (foreign.length) throw new Error(`Bundled macOS ${tool} links non-system libraries: ${foreign.join(', ')}`);
  }
};
