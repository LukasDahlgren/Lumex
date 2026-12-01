import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin') throw new Error('This integration test requires macOS.');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
if (!existsSync(path.join(root, 'fixtures/development-60s.mp4')))
  execFileSync('npm', ['run', 'fixture:video'], { cwd: root, stdio: 'inherit' });
execFileSync(path.join(root, 'node_modules/.bin/electron'), [path.join(root, 'tests/native-mac-integration.cjs')],
  { cwd: root, stdio: 'inherit', env, timeout: 60000 });
