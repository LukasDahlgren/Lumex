// Used by `npm run dev`: on Windows, rebuilds the native player, media sandbox and stream DLL
// when any source in native/windows, a header it shares with macOS, or the build script is newer
// than the built files, so dev never launches a stale player. Does nothing when they are current, or on other platforms.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') process.exit(0);

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildScript = path.join(appRoot, 'scripts/build-windows-sandbox.ps1');
const sourceDir = path.join(appRoot, 'native/windows');
// sandbox-check.cpp is a test helper, built only with -WithTest.
const sources = [buildScript, path.join(appRoot, 'native/skip-join.h'), path.join(appRoot, 'native/remote-connection.h'), ...readdirSync(sourceDir)
  .filter((name) => name !== 'sandbox-check.cpp')
  .map((name) => path.join(sourceDir, name))];
const outputs = [
  'release-native/LumexPlayer.exe',
  'resources-bin/LumexMediaSandbox.exe',
  'resources-bin/LumexMpvStream.dll',
].map((file) => path.join(appRoot, file));

const newestSource = Math.max(...sources.map((file) => statSync(file).mtimeMs));
const stale = outputs.filter((file) => !existsSync(file) || statSync(file).mtimeMs < newestSource);
if (stale.length === 0) process.exit(0);

console.log(`Rebuilding the Windows native player (${stale.map((file) => path.relative(appRoot, file)).join(', ')} out of date)…`);
try {
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', buildScript, '-Player'],
    { stdio: 'inherit' });
} catch {
  console.error('The Windows native build failed (see above). If a Lumex dev player is still open, close it and run `npm run dev` again.');
  process.exit(1);
}
