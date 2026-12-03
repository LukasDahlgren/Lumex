const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the compiled window lifecycle with a BrowserWindow stand-in.
function fixture(platform, initiallyVisible = true, nativeWindows = false) {
  const source = fs.readFileSync(path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist'), 'main/index.js'), 'utf8');
  let visible = initiallyVisible;
  let focused = 0;
  let activatedPlayer = 0;
  let activation;
  const context = {
    process: { platform }, isQuitting: false, hiddenForPlayback: false,
    mainWindow: {
      isDestroyed: () => false, isMinimized: () => false, isFocused: () => true,
      isVisible: () => visible, hide: () => { visible = false; },
      show: () => { visible = true; }, focus: () => { focused++; },
      hookWindowMessage: (message, callback) => {
        assert.equal(message, 6);
        activation = callback;
      },
    },
    tray_1: { refreshTrayMenu() {} }, rclone_1: { getStreamPort: () => 0 },
    player_1: { restoreActivePlayerWindows() { activatedPlayer++; }, prewarmNativePlayer() {} },
    windows_player_1: { nativeWindowsPlayer: () => nativeWindows },
    setImmediate: (callback) => callback(),
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function showMainWindow()'), source.indexOf('function toggleMainWindow()')), context);
  vm.runInContext(source.slice(source.indexOf('function trackNativeWindowsPlayerActivation('),
    source.indexOf('function createMainWindow(')), context);
  return {
    context, visible: () => visible, focused: () => focused,
    activatedPlayer: () => activatedPlayer,
    activate: (status) => activation(Buffer.from([status, 0])),
  };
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

test('Windows native playback leaves the library visible and forwards shell activation', () => {
  const f = fixture('win32', true, true);
  f.context.trackNativeWindowsPlayerActivation(f.context.mainWindow);
  f.context.hideMainWindowForPlayback();
  assert.equal(f.visible(), true);
  f.activate(2); // A click directly in the library should keep its focus.
  assert.equal(f.activatedPlayer(), 0);
  f.activate(1); // The shell activated the library.
  assert.equal(f.activatedPlayer(), 1);
  f.context.restoreMainWindowAfterPlayback();
  assert.equal(f.focused(), 0);
});
