import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin') throw new Error('This integration test requires macOS.');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
if (!existsSync(path.join(root, 'fixtures/development-60s.mp4')))
  execFileSync('npm', ['run', 'fixture:video'], { cwd: root, stdio: 'inherit' });
const hudTest = mkdtempSync(path.join(os.tmpdir(), 'lumex-hud-test-'));
try {
  const prefix = process.env.MPV_PREFIX || (existsSync('/opt/homebrew/include/mpv/client.h') ? '/opt/homebrew' : '/usr/local');
  const bufferTest = path.join(hudTest, 'buffer-test');
  execFileSync('xcrun', ['clang', '-Wall', '-Wextra', '-Werror', path.join(root, 'tests/startup-buffer.c'), '-o', bufferTest], { stdio: 'inherit' });
  execFileSync(bufferTest, [], { stdio: 'inherit' });
  const binary = path.join(hudTest, 'hud-test');
  execFileSync('xcrun', ['clang', '-fobjc-arc', '-fblocks', '-Wno-deprecated-declarations',
    '-framework', 'Cocoa', '-framework', 'QuartzCore', `-I${prefix}/include`, `-L${prefix}/lib`, '-lmpv',
    path.join(root, 'tests/native-mac-hud.m'), '-o', binary], { stdio: 'inherit' });
  execFileSync(binary, [], { stdio: 'inherit', env, timeout: 10000 });
} finally { rmSync(hudTest, { recursive: true, force: true }); }
execFileSync(path.join(root, 'node_modules/.bin/electron'), [path.join(root, 'tests/native-mac-integration.cjs')],
  { cwd: root, stdio: 'inherit', env, timeout: 60000 });
