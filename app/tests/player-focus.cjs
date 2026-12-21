const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist');
function fixture(platform) {
  const calls = [];
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(dist, 'main/player-focus.js'), 'utf8'), {
    exports, process: { platform }, Buffer, console,
    require: (id) => id === './windows-tools' ? require(path.join(dist, 'main/windows-tools.js')) : { execFile: (...args) => calls.push(args) },
  });
  return { calls, focus: exports.focusPlayerWindow };
}
test('Mac focus activates the accessory player by PID through AppKit', () => {
  const f = fixture('darwin');
  f.focus(123);
  assert.equal(f.calls[0][0], '/usr/bin/osascript');
  assert.match(f.calls[0][1][3], /runningApplicationWithProcessIdentifier\(123\)/);
  assert.match(f.calls[0][1][3], /activateWithOptions\(3\)/);
});
test('Windows keeps its existing PowerShell focus path; invalid PIDs do nothing', () => {
  const f = fixture('win32');
  for (const pid of [undefined, NaN, 1.5]) f.focus(pid);
  assert.equal(f.calls.length, 0);
  f.focus(456);
  assert.match(f.calls[0][0], /^[A-Z]:\\.+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
});
test('system programs are never started by bare name', () => {
  const files = fs.readdirSync(path.join(dist, 'main'), { recursive: true }).filter((name) => name.endsWith('.js'));
  for (const name of files) {
    assert.doesNotMatch(fs.readFileSync(path.join(dist, 'main', name), 'utf8'),
      /["'](?:tasklist|taskkill|powershell|pwsh|cmd|reg|icacls|arp|wmic)(?:\.exe)?["']\s*,\s*\[/i, name);
  }
});
