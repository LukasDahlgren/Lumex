import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function buildMacPlayer() {
  if (process.platform !== 'darwin') return;
  const prefix = process.env.MPV_PREFIX || (existsSync('/opt/homebrew/include/mpv/client.h') ? '/opt/homebrew' : '/usr/local');
  if (!existsSync(path.join(prefix, 'lib/libmpv.dylib'))) throw new Error('libmpv is missing; set MPV_PREFIX to its installation prefix.');
  // Remove the retired Lua adapter left by earlier source builds.
  rmSync(path.join(appRoot, 'assets/host-controls.lua'), { force: true });
  const output = path.join(appRoot, 'assets/mac-native');
  const libraries = path.join(output, 'lib');
  rmSync(output, { recursive: true, force: true });
  mkdirSync(libraries, { recursive: true });
  const binary = path.join(output, 'LumexPlayerHelper');
  const run = (command, args) => execFileSync(command, args, { stdio: 'pipe', encoding: 'utf8' });
  run('xcrun', ['clang', '-fobjc-arc', '-fblocks',
    '-Wall', '-Wextra', '-Wno-unused-parameter', '-framework', 'Cocoa', '-framework', 'QuartzCore',
    `-I${prefix}/include`, `-L${prefix}/lib`, '-lmpv',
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
    const resolved = [...rpaths, path.dirname(origin), path.join(prefix, 'lib')]
      .map(directory => path.join(directory, name)).find(existsSync);
    if (!resolved) throw new Error(`Unresolved native dependency: ${dependency} in ${origin}`);
    return resolved;
  }
  function realpathSafe(file) { return existsSync(file) ? realpathSync(file) : file; }
  for (const dependency of dependencies(binary)) {
    if (dependency.startsWith('/System/') || dependency.startsWith('/usr/lib/')) continue;
    bundle(dependency);
    run('/usr/bin/install_name_tool', ['-change', dependency, `@executable_path/lib/${path.basename(dependency)}`, binary]);
  }
  const moltenVk = path.join(prefix, 'lib/libMoltenVK.dylib');
  if (!existsSync(moltenVk)) throw new Error('libMoltenVK.dylib is missing; install molten-vk or set MPV_PREFIX.');
  bundle(moltenVk);
  writeFileSync(path.join(output, 'MoltenVK_icd.json'), JSON.stringify({
    file_format_version: '1.0.0',
    ICD: {
      library_path: './lib/libMoltenVK.dylib',
      api_version: '1.2.0',
      is_portability_driver: true,
    },
  }, null, 2) + '\n');
  run('/usr/bin/codesign', ['--force', '--sign', '-', binary]);
  console.log(`[native-player] Built ${process.arch} LumexPlayerHelper with ${seen.size} bundled libraries.`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildMacPlayer();
