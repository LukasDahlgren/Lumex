import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bundles from './mac-helper-bundle.cjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcherPath = path.join(appRoot, 'assets/mac-native/Lumex Player.app/Contents/MacOS/lumex-sandbox');

/** lumex-sandbox starts every macOS media worker (Seatbelt + kernel memory cap). */
export function buildMacSandboxLauncher() {
  if (process.platform !== 'darwin') return;
  mkdirSync(path.dirname(launcherPath), { recursive: true });
  execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Wextra', '-Werror', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2',
    path.join(appRoot, 'native/mac/sandbox-launcher.c'), '-o', launcherPath], { stdio: 'pipe' });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', launcherPath], { stdio: 'pipe' });
}

const pinnedLibmpvPrefix = path.join(appRoot, 'resources-libmpv-mac');
const homebrewPrefix = existsSync('/opt/homebrew/lib') ? '/opt/homebrew' : '/usr/local';
// Libraries the pinned libmpv links statically (FFmpeg, and libass with its font
// and text stack plus uchardet); none may be bundled beside it.
const staticallyLinkedLibrary = /^lib(av(codec|format|filter|util|device)|sw(scale|resample)|postproc|dav1d|ass|freetype|harfbuzz|fribidi|unibreak|uchardet|png16|brotli[a-z]*|glib-2\.0|graphite2|pcre2-8|intl)\./;

/**
 * The libmpv prefix to build Lumex Player against: MPV_PREFIX, else the pinned
 * build from build-mac-libmpv.sh, else (source builds only) Homebrew's mpv.
 */
export function resolveLibmpvPrefix() {
  const requirePinned = process.env.LUMEX_REQUIRE_PINNED_LIBMPV === '1';
  let choice;
  if (process.env.MPV_PREFIX) {
    const prefix = path.resolve(process.env.MPV_PREFIX);
    choice = { prefix, pinned: prefix === pinnedLibmpvPrefix };
  } else if (existsSync(path.join(pinnedLibmpvPrefix, 'lib/libmpv.2.dylib'))) {
    choice = { prefix: pinnedLibmpvPrefix, pinned: true };
  } else {
    choice = { prefix: homebrewPrefix, pinned: false };
  }
  if (!choice.pinned) {
    if (requirePinned) throw new Error('Pinned libmpv is missing; run npm run build:mac-libmpv.');
    console.warn(`[native-player] Using libmpv from ${choice.prefix} with its unpinned FFmpeg; run npm run build:mac-libmpv for the pinned build.`);
  }
  return choice;
}

/** Hash of everything the player is built from, or null for an unpinned libmpv, whose libraries are not tracked. */
function playerInputs(prefix, pinned) {
  if (!pinned) return null;
  const hash = createHash('sha256');
  const add = (file) => hash.update(path.basename(file)).update(readFileSync(file));
  const addTree = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) addTree(file);
      else if (entry.name !== '.DS_Store') add(file);
    }
  };
  addTree(path.join(appRoot, 'native/mac'));
  for (const file of ['native/skip-join.h', 'build/icons/icon-mac.png', 'scripts/build-mac-player.mjs',
    'scripts/mac-helper-bundle.cjs', 'scripts/mac-player-entitlements.plist']) add(path.join(appRoot, file));
  addTree(prefix);
  // MoltenVK may come from Homebrew.
  const moltenVk = [prefix, homebrewPrefix].map(root => path.join(root, 'lib/libMoltenVK.dylib')).find(existsSync);
  if (moltenVk) add(moltenVk);
  return hash.digest('hex');
}

function signatureIsValid(bundle) {
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'pipe' });
    return true;
  } catch { return false; }
}

/** `reuse` keeps the last build when none of its inputs changed. `npm run clean` drops the stamp, so releases rebuild. */
export function buildMacPlayer({ reuse = false } = {}) {
  if (process.platform !== 'darwin') return;
  const { prefix, pinned } = resolveLibmpvPrefix();
  if (!existsSync(path.join(prefix, 'lib/libmpv.dylib'))) throw new Error('libmpv is missing; run npm run build:mac-libmpv or set MPV_PREFIX.');
  // Remove the retired Lua adapter left by earlier source builds.
  rmSync(path.join(appRoot, 'assets/host-controls.lua'), { force: true });
  const output = path.join(appRoot, 'assets/mac-native');
  const playerApp = path.join(output, 'Lumex Player.app');
  const contents = path.join(playerApp, 'Contents');
  const libraries = path.join(contents, 'Frameworks');
  const stamp = path.join(output, '.inputs');
  const inputs = playerInputs(prefix, pinned);
  if (reuse && inputs && existsSync(stamp) && readFileSync(stamp, 'utf8') === inputs && existsSync(launcherPath) && signatureIsValid(playerApp)) return;
  rmSync(output, { recursive: true, force: true });
  const png = readFileSync(path.join(appRoot, 'build/icons/icon-mac.png'));
  // ic09 stores a 512 × 512 PNG in an ICNS container.
  const header = Buffer.from('icns\0\0\0\0ic09\0\0\0\0');
  header.writeUInt32BE(png.length + 16, 4);
  header.writeUInt32BE(png.length + 8, 12);
  bundles.createMacHelperBundle(contents, 'Lumex Player', 'com.lukasdahlgren.lumex.player',
    Buffer.concat([header, png]), 'LSBackgroundOnly');
  mkdirSync(libraries, { recursive: true });
  const binary = path.join(contents, 'MacOS', 'Lumex Player');
  const run = (command, args) => execFileSync(command, args, { stdio: 'pipe', encoding: 'utf8' });
  run('xcrun', ['clang', '-fobjc-arc', '-fblocks',
    '-Wall', '-Wextra', '-Wno-unused-parameter', '-framework', 'Cocoa', '-framework', 'QuartzCore', '-framework', 'CoreVideo',
    '-Wl,-headerpad_max_install_names', `-I${prefix}/include`, `-L${prefix}/lib`, '-lmpv',
    path.join(appRoot, 'native/mac/main.m'), '-o', binary]);
  // Bundle the complete non-system dependency graph, so normal app launches do
  // not depend on Homebrew paths or an installed mpv executable.
  const seen = new Map();
  function dependencies(file) {
    return run('/usr/bin/otool', ['-L', file]).split('\n').slice(1)
      .map(line => line.trim().split(' (')[0]).filter(Boolean);
  }
  function bundle(source) {
    const resolved = realpathSync(source);
    const name = path.basename(source);
    if (seen.has(name)) {
      if (seen.get(name) !== resolved) throw new Error(`Conflicting native libraries: ${name}`);
      return;
    }
    seen.set(name, resolved);
    const target = path.join(libraries, name);
    cpSync(resolved, target);
    run('/usr/bin/install_name_tool', ['-id', `@loader_path/${name}`, target]);
    for (const dependency of dependencies(resolved)) {
      if (dependency === source || realpathSafe(dependency) === resolved || path.basename(dependency) === name) continue;
      if (dependency.startsWith('/System/') || dependency.startsWith('/usr/lib/')) continue;
      bundle(resolveDependency(dependency, resolved));
      run('/usr/bin/install_name_tool', ['-change', dependency, `@loader_path/${path.basename(dependency)}`, target]);
    }
    run('/usr/bin/codesign', ['--force', '--sign', '-', target]);
  }
  function resolveDependency(dependency, origin) {
    if (path.isAbsolute(dependency)) return dependency;
    if (dependency.startsWith('@loader_path/')) return path.resolve(path.dirname(origin), dependency.slice(13));
    const name = path.basename(dependency);
    const rpaths = [...run('/usr/bin/otool', ['-l', origin]).matchAll(/cmd LC_RPATH[\s\S]*?path (.+?) \(offset/g)]
      .map(match => match[1].replace('@loader_path', path.dirname(origin)));
    const resolved = [...rpaths, path.dirname(origin), path.join(prefix, 'lib'), path.join(homebrewPrefix, 'lib')]
      .map(directory => path.join(directory, name)).find(existsSync);
    if (!resolved) throw new Error(`Unresolved native dependency: ${dependency} in ${origin}`);
    return resolved;
  }
  function realpathSafe(file) { return existsSync(file) ? realpathSync(file) : file; }
  for (const dependency of dependencies(binary)) {
    if (dependency.startsWith('/System/') || dependency.startsWith('/usr/lib/')) continue;
    bundle(dependency);
    run('/usr/bin/install_name_tool', ['-change', dependency, `@executable_path/../Frameworks/${path.basename(dependency)}`, binary]);
  }
  const moltenVk = [prefix, homebrewPrefix].map(root => path.join(root, 'lib/libMoltenVK.dylib')).find(existsSync);
  if (!moltenVk) throw new Error('libMoltenVK.dylib is missing; brew install molten-vk.');
  bundle(moltenVk);
  writeFileSync(path.join(contents, 'Resources', 'MoltenVK_icd.json'), JSON.stringify({
    file_format_version: '1.0.0',
    ICD: {
      library_path: '../Frameworks/libMoltenVK.dylib',
      api_version: '1.2.0',
      is_portability_driver: true,
    },
  }, null, 2) + '\n');
  if (pinned) {
    // The pinned libmpv carries its own playback-only FFmpeg and subtitle stack; a
    // bundled copy would mean some dependency pulled in Homebrew's unpinned build.
    const strays = [...seen.keys()].filter(name => staticallyLinkedLibrary.test(name));
    if (strays.length) throw new Error(`Lumex Player must not bundle FFmpeg or subtitle libraries: ${strays.join(', ')}`);
    cpSync(path.join(prefix, 'MPV-PROVENANCE.txt'), path.join(contents, 'Resources', 'MPV-PROVENANCE.txt'));
  }
  // Ship the launcher inside this bundle so it is sealed by the same signature.
  buildMacSandboxLauncher();
  run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime',
    '--entitlements', path.join(appRoot, 'scripts/mac-player-entitlements.plist'), playerApp]);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', playerApp]);
  if (inputs) writeFileSync(stamp, inputs);
  console.log(`[native-player] Built ${process.arch} Lumex Player with ${seen.size} bundled libraries`
    + ` (${pinned ? 'pinned libmpv' : `libmpv from ${prefix}`}).`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--launcher-only')) buildMacSandboxLauncher();
  else buildMacPlayer();
}
