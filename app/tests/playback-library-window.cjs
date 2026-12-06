const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the compiled window lifecycle with a BrowserWindow stand-in.
function fixture(platform, initiallyVisible = true) {
  const source = fs.readFileSync(path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist'), 'main/index.js'), 'utf8');
  let visible = initiallyVisible;
  let minimized = false;
  let skippedTaskbar = false;
  let focused = 0;
  let activatedPlayer = 0;
  let topMost = false;
  let movedTop = 0;
  const context = {
    process: { platform }, isQuitting: false, hiddenForPlayback: false,
    mainWindow: {
      isDestroyed: () => false, isMinimized: () => minimized, isFocused: () => true,
      isVisible: () => visible, hide: () => { visible = false; },
      show: () => { visible = true; }, showInactive: () => { visible = true; }, focus: () => { focused++; },
      restore: () => { minimized = false; },
      setSkipTaskbar: (flag) => { skippedTaskbar = flag; },
      setAlwaysOnTop: (flag) => { topMost = flag; },
      moveTop: () => { movedTop++; },
    },
    tray_1: { refreshTrayMenu() {} }, rclone_1: { getStreamPort: () => 0 },
    player_1: { hasActivePlayers: () => true, restoreActivePlayerWindows() { activatedPlayer++; }, prewarmNativePlayer() {}, prewarmWindowsPlayer() {} },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function showMainWindow()'), source.indexOf('function toggleMainWindow()')), context);
  return {
    context, visible: () => visible, minimized: () => minimized, setMinimized: (v) => { minimized = v; },
    skippedTaskbar: () => skippedTaskbar, focused: () => focused,
    activatedPlayer: () => activatedPlayer,
    topMost: () => topMost,
    movedTop: () => movedTop,
  };
}
for (const platform of ['darwin', 'win32']) {
  test(`${platform}: library stays visible during playback, out of the Windows taskbar, and restores on close`, () => {
    const f = fixture(platform);
    f.context.hideMainWindowForPlayback();
    assert.equal(f.visible(), true, 'The library must never be hidden for playback');
    assert.equal(f.skippedTaskbar(), platform === 'win32');
    f.context.restoreMainWindowAfterPlayback();
    assert.equal(f.visible(), true);
    assert.equal(f.skippedTaskbar(), false);
    // macOS leaves the library alone, so closing the player does not steal focus back.
    assert.equal(f.focused(), platform === 'win32' ? 1 : 0);
    assert.equal(f.topMost(), false);
    if (platform === 'win32') assert.equal(f.movedTop(), 1);
  });
  test(`${platform}: explicit library reopen cancels automatic restoration`, () => {
    const f = fixture(platform);
    f.context.hideMainWindowForPlayback();
    f.context.showMainWindow();
    assert.equal(f.visible(), true);
    assert.equal(f.skippedTaskbar(), false);
    f.context.mainWindow.hide();
    f.context.restoreMainWindowAfterPlayback();
    assert.equal(f.visible(), false);
  });
  test(`${platform}: playback does not restore an already hidden library`, () => {
    const f = fixture(platform, false);
    f.context.hideMainWindowForPlayback();
    f.context.restoreMainWindowAfterPlayback();
    assert.equal(f.visible(), false);
  });
}

test('win32: restoring minimized player restores minimized library behind player', () => {
  const f = fixture('win32');
  f.setMinimized(true);
  f.context.restoreMinimizedMainWindowForPlayback();
  assert.equal(f.minimized(), false);
  assert.equal(f.activatedPlayer(), 1);
});
