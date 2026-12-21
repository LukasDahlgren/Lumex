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
  let prewarmedWindowsPlayer = 0;
  let activePlayers = false;
  let playRequestedAt;
  let now = 1000;
  const timers = new Set();
  const context = {
    process: { platform }, isQuitting: false, hiddenForPlayback: false, scheduleShaderWarmup() {},
    mainWindow: {
      isDestroyed: () => false, isMinimized: () => minimized, isFocused: () => true,
      isVisible: () => visible, hide: () => { visible = false; },
      show: () => { visible = true; }, focus: () => { focused++; },
      restore: () => { minimized = false; },
      setSkipTaskbar: (flag) => { skippedTaskbar = flag; },
      setAlwaysOnTop: (flag) => { topMost = flag; },
      moveTop: () => { movedTop++; },
    },
    tray_1: { refreshTrayMenu() {} }, rclone_1: { getStreamPort: () => 0 },
    player_1: {
      restoreActivePlayerWindows() { activatedPlayer++; }, prewarmNativePlayer() {},
      prewarmWindowsPlayer() { prewarmedWindowsPlayer++; }, hasActivePlayers: () => activePlayers,
    },
    playback_trace_1: { lastPlaybackRequestAt: () => playRequestedAt },
    performance: { now: () => now },
    setTimeout: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.add(timer); return timer; },
    clearTimeout: (timer) => { timers.delete(timer); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function focusMainWindow('), source.indexOf('function toggleMainWindow()')), context);
  return {
    context, visible: () => visible, minimized: () => minimized, setMinimized: (v) => { minimized = v; },
    skippedTaskbar: () => skippedTaskbar, focused: () => focused,
    activatedPlayer: () => activatedPlayer,
    topMost: () => topMost,
    movedTop: () => movedTop,
    prewarmedWindowsPlayer: () => prewarmedWindowsPlayer,
    timers,
    runTimers: () => { const due = [...timers]; timers.clear(); due.forEach((timer) => timer.fn()); },
    setActivePlayers: (value) => { activePlayers = value; },
    requestPlay: () => { now += 5; playRequestedAt = now; },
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

test('win32: the next hidden player waits until the restored library has repainted', () => {
  const f = fixture('win32');
  f.context.hideMainWindowForPlayback();
  f.context.restoreMainWindowAfterPlayback();
  assert.equal(f.prewarmedWindowsPlayer(), 0, 'No player start-up on top of the library repaint');
  assert.equal(f.timers.size, 1);
  assert.ok([...f.timers][0].ms >= 2000);
  f.runTimers();
  assert.equal(f.prewarmedWindowsPlayer(), 1);
});

test('win32: deferred idle work is dropped when playback starts again', () => {
  const started = fixture('win32');
  started.context.restoreMainWindowAfterPlayback();
  started.context.hideMainWindowForPlayback();
  assert.equal(started.timers.size, 0, 'A loaded player cancels the pending idle work');
  started.runTimers();
  assert.equal(started.prewarmedWindowsPlayer(), 0);

  const requested = fixture('win32');
  requested.context.restoreMainWindowAfterPlayback();
  requested.requestPlay();
  requested.runTimers();
  assert.equal(requested.prewarmedWindowsPlayer(), 0, 'A Play since the close prepares its own player');

  const live = fixture('win32');
  live.context.restoreMainWindowAfterPlayback();
  live.setActivePlayers(true);
  live.runTimers();
  assert.equal(live.prewarmedWindowsPlayer(), 0);
});

test('darwin: closing the player keeps its immediate prewarm timing', () => {
  const f = fixture('darwin');
  f.context.restoreMainWindowAfterPlayback();
  assert.equal(f.timers.size, 0);
  assert.equal(f.prewarmedWindowsPlayer(), 1, 'Non-Windows platforms run the (no-op there) prewarm at once');
});

test('library window ignores Cmd/Ctrl+W and Dock activate restores a hidden macOS window', () => {
  const indexSrc = fs.readFileSync(path.join(process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist'), 'main/index.js'), 'utf8');
  // Window menu must not register the close role (CmdOrCtrl+W).
  const menuSlice = indexSrc.slice(indexSrc.indexOf('function buildApplicationMenu()'), indexSrc.indexOf('function setupSmokeScreenshot('));
  assert.doesNotMatch(menuSlice, /role:\s*["']close["']/, 'Application menu must not bind Cmd/Ctrl+W to close the library window');

  // before-input-event must swallow Cmd+W on macOS and Ctrl+W on Windows without touching plain W or modified chords.
  assert.match(indexSrc, /win\.webContents\.on\(["']before-input-event["']/);
  // Dock activate must restore the library window in normal runs, not only in smoke-screenshot mode.
  const activateSlice = indexSrc.slice(indexSrc.indexOf('app.on("activate"'), indexSrc.indexOf('app.on("window-all-closed"'));
  assert.doesNotMatch(activateSlice, /SMOKE_SCREENSHOT_PATH/, 'activate must restore the library window outside smoke-screenshot mode');
  assert.match(activateSlice, /showMainWindow\(\)/);
});
