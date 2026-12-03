const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the compiled window lifecycle with a BrowserWindow stand-in.
function fixture(platform, initiallyVisible = true) {
  const source = fs.readFileSync(path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist'), 'main/index.js'), 'utf8');
  let visible = initiallyVisible;
  let focused = 0;
  const context = {
    process: { platform }, isQuitting: false, hiddenForPlayback: false,
    mainWindow: {
      isDestroyed: () => false, isMinimized: () => false,
      isVisible: () => visible, hide: () => { visible = false; },
      show: () => { visible = true; }, focus: () => { focused++; },
    },
    tray_1: { refreshTrayMenu() {} }, rclone_1: { getStreamPort: () => 0 },
    player_1: { restoreActivePlayerWindows() {}, prewarmNativePlayer() {} },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function showMainWindow()'), source.indexOf('function toggleMainWindow()')), context);
  return { context, visible: () => visible, focused: () => focused };
}
for (const platform of ['darwin', 'win32']) {
  test(`${platform}: library hides during playback and restores on close`, () => {
    const f = fixture(platform);
    f.context.hideMainWindowForPlayback();
    assert.equal(f.visible(), false);
    f.context.restoreMainWindowAfterPlayback();
    assert.equal(f.visible(), true);
    assert.equal(f.focused(), 1);
  });
  test(`${platform}: explicit library reopen cancels automatic restoration`, () => {
    const f = fixture(platform);
    f.context.hideMainWindowForPlayback();
    f.context.showMainWindow();
    assert.equal(f.visible(), true);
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
