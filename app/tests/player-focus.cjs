const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, '../dist');
function fixture(platform) {
  const calls = [];
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(dist, 'main/player-focus.js'), 'utf8'), {
    exports, process: { platform }, Buffer, console,
    require: () => ({ execFile: (...args) => calls.push(args) }),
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
  assert.equal(f.calls[0][0], 'powershell.exe');
});
