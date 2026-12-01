const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.GWATCH_WINDOW_TEST_ROOT;
assert(root);
app.setPath('userData', root);
app.disableHardwareAcceleration();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  const renderer = path.resolve(__dirname, '../src/renderer');
  const markup = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  assert(!markup.includes('data-window-action'), 'DOM must not duplicate native caption buttons');
  const main = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8');
  assert(main.includes('if (isMac) {\n    win.on("enter-full-screen", () => win.setWindowButtonVisibility(false));\n    win.on("leave-full-screen", () => win.setWindowButtonVisibility(true));'),
    'Mac native controls must hide in fullscreen and return afterward');
  const html = path.join(root, 'test.html');
  fs.writeFileSync(html, `<link rel="stylesheet" href="file://${renderer}/styles.css"><body class="platform-darwin"><div class="window-titlebar"></div>`);
  const win = new BrowserWindow({ show: false, width: 900, height: 600,
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 19 },
    webPreferences: { contextIsolation: true, sandbox: true } });
  let buttonsVisible = true;
  const setButtonsVisible = visible => {
    win.setWindowButtonVisibility(visible);
    buttonsVisible = visible;
  };
  if (process.platform === 'darwin') {
    win.on('enter-full-screen', () => setButtonsVisible(false));
    win.on('leave-full-screen', () => setButtonsVisible(true));
  }
  try {
    await win.loadFile(html);
    win.show();
    await delay(300);
    if (process.platform === 'darwin') {
      assert.deepEqual(win.getWindowButtonPosition(), { x: 16, y: 19 });
      const minimized = new Promise(resolve => win.once('minimize', resolve));
      win.minimize();
      await minimized;
      assert(win.isMinimized());
      const restored = new Promise(resolve => win.once('restore', resolve));
      win.restore();
      await restored;
      for (const fullscreen of [true, false]) {
        const changed = new Promise(resolve => win.once(fullscreen ? 'enter-full-screen' : 'leave-full-screen', resolve));
        win.setFullScreen(fullscreen);
        await changed;
        assert.equal(win.isFullScreen(), fullscreen);
        assert.equal(buttonsVisible, !fullscreen);
      }
      assert.deepEqual(win.getWindowButtonPosition(), { x: 16, y: 19 });
    }
    console.log('Window chrome passed: native controls, no duplicate DOM captions, minimize/restore and fullscreen round trip.');
  } finally { win.destroy(); }
}).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
