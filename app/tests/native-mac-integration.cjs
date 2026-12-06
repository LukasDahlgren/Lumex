// Run with Electron: exercises the actual out-of-process sandboxed macOS Lumex Player.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const http = require('node:http');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lumex-native-integration-'));
app.setPath('userData', temp);
process.env.LUMEX_NATIVE_SMOKE_SNAPSHOT = path.join(temp, 'frame.png');
const fixture = path.join(root, 'fixtures/development-60s.mp4');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, message) {
  const deadline = Date.now() + 20000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(message);
    await delay(50);
  }
}
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  let player, server;
  let exitCode = 0;
  try {
    const library = new BrowserWindow({ show: false });
    const file = path.join(root, 'dist/main/player.js');
    const instance = new Module(file, module);
    instance.filename = file;
    instance.paths = Module._nodeModulePaths(path.dirname(file));
    const saved = [];
    const nativeMod = require(path.join(root, 'dist/main/native-mac-player.js'));
    const windowState = async () => await nativeMod.getActiveNativeWindowState();
    const mocks = {
      // Restore tracks while the video output is creating its Cocoa window.
      './movie-playback-settings': {
        ...require(path.join(root, 'dist/main/movie-playback-settings.js')),
        readMoviePlaybackSettings: () => ({ audioTrack: '1', subtitleTrack: 'no' }),
        saveMoviePlaybackSettings: () => {},
      },
      './native-mac-player': nativeMod,
      './config': { getResolvedBins: () => ({ mpv: null }) },
      './cloud-sync': {
        getProgress: () => ({ positionSec: 12.5, watched: false }),
        recordPlayback: () => 'test-session',
        savePlaybackProgress: (...args) => saved.push(args),
      },
    };
    instance.require = request => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
    instance._compile(fs.readFileSync(file, 'utf8'), file);
    player = instance.exports;

    const initialStarted = Date.now();
    const initial = await player.launchPlayer(fixture, 'fixture.mp4', 'Native integration');
    assert.equal(initial.ok, true, initial.error);
    assert.equal(typeof initial.pid, 'number', 'Lumex Player must report a child PID');
    assert.notEqual(initial.pid, process.pid, 'Lumex Player must run as a separate PID from Electron Main');

    await until(() => player.getActivePlayback()[0]?.controllable, 'Native IPC did not become ready');
    await until(() => fs.existsSync(process.env.LUMEX_NATIVE_SMOKE_SNAPSHOT), 'No video pixels rendered in Lumex Player');
    await until(() => player.getActivePlayback()[0]?.status === 'playing', 'Startup buffer did not release');
    assert.ok(Date.now() - initialStarted >= 2000, 'Initial loading phase was shorter than two seconds');
    assert.ok(player.getActivePlayback()[0].positionSec >= 12, 'resume position was lost');
    await until(async () => { const s = await windowState(); return Boolean(s?.fullscreen && !s.transitioning); }, 'Movie did not start fullscreen');
    await until(async () => { const s = await windowState(); return s?.keyWindow && s.applicationActive; }, 'Playback never acquired focus without a click');
    const fsState = await windowState();
    assert.equal(fsState.nativeHUD, true, 'HUD must belong to the helper window');
    assert.equal(fsState.keyWindow, true, 'Playback must become key without clicking the movie');
    assert.equal(fsState.applicationActive, true, 'Native helper must activate at startup');
    assert.equal(fsState.nativeHUDMatchesContent, true, 'HUD must match the video bounds');
    assert.equal(fsState.fullscreenToolbarAutoHides, true, 'Fullscreen toolbar must auto-hide');
    assert.ok(Math.abs(fsState.contentTopInset) < 1, 'Fullscreen toolbar reserves space above the movie');

    await until(async () => { const s = await windowState(); return s?.hudHidden && s.cursorHiddenByHUD; }, 'Untouched focused playback did not hide HUD and cursor');

    const first = player.getActivePlayback()[0];
    assert.equal((await player.controlPlayback(first.id, 'toggle-pause')).ok, true);
    await until(() => player.getActivePlayback()[0]?.status === 'paused', 'Pause did not reach libmpv');
    const pausedAt = player.getActivePlayback()[0].positionSec;

    await nativeMod.getActiveNativeSession().setFullscreen(false);
    await until(async () => { const s = await windowState(); return Boolean(s && !s.fullscreen && !s.transitioning); }, 'Exit from fullscreen did not finish');
    const frame = await windowState();
    assert.equal(frame.nativeWindowButtons, true, 'Native macOS caption buttons are hidden');
    assert.equal(frame.nativeToolbar, false, 'Windowed playback must not restore the top toolbar');
    assert.ok(frame.contentTopInset > 0, 'Windowed titlebar layout was not restored');
    const expectedWidth = Math.round(Math.min(frame.screenWidth * 0.75, frame.screenHeight * 0.75 * 16 / 9));
    assert.ok(Math.abs(frame.width - expectedWidth) <= 1, `Window did not restore to screen-relative width: ${JSON.stringify(frame)}, expected ${expectedWidth}`);
    assert.ok(Math.abs(frame.height - expectedWidth * 9 / 16) <= 1, 'Window did not restore to 16:9 size');
    assert.ok(frame.x >= frame.screenX && frame.y >= frame.screenY && frame.x + frame.width <= frame.screenX + frame.screenWidth && frame.y + frame.height <= frame.screenY + frame.screenHeight, 'Window extends outside the usable screen');

    await player.restoreActivePlayerWindows();
    await delay(300);
    assert.equal(player.getActivePlayback()[0].status, 'paused', 'Restoration resumed a paused movie');
    assert.ok(Math.abs(player.getActivePlayback()[0].positionSec - pausedAt) < 0.2);

    assert.equal((await player.controlPlayback(first.id, 'seek', 20)).ok, true);
    await until(() => Math.abs(player.getActivePlayback()[0]?.positionSec - 20) < 0.5, 'Seek failed');

    server = http.createServer((request, response) => {
      const size = fs.statSync(fixture).size;
      const match = /bytes=(\d+)-(\d*)/.exec(request.headers.range || '');
      const start = match ? Number(match[1]) : 0;
      const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
      response.writeHead(match ? 206 : 200, {
        'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        ...(match ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      });
      const stream = fs.createReadStream(fixture, { start, end });
      response.on('close', () => stream.destroy());
      stream.pipe(response);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    const http1 = await player.launchPlayer(`http://127.0.0.1:${server.address().port}/fixture-1.mp4`, 'stream1.mp4', 'HTTP stream 1', undefined, 5);
    assert.equal(http1.ok, true, http1.error);
    assert.notEqual(http1.pid, initial.pid, 'Switching from local file to loopback stream must respawn under loopback sandbox');
    await until(() => player.getActivePlayback()[0]?.controllable && player.getActivePlayback()[0].status === 'playing', 'HTTP playback 1 failed');

    const reusedStarted = Date.now();
    const http2 = await player.launchPlayer(`http://127.0.0.1:${server.address().port}/fixture-2.mp4`, 'stream2.mp4', 'HTTP stream 2', undefined, 5);
    assert.equal(http2.ok, true, http2.error);
    assert.equal(http2.pid, http1.pid, 'Switching between loopback streams should reuse the same sandboxed helper');
    await until(() => player.getActivePlayback()[0]?.controllable && player.getActivePlayback()[0].status === 'playing', 'HTTP playback after core reuse failed');
    assert.ok(Date.now() - reusedStarted >= 2000, 'Reused core skipped the loading phase');
    await until(async () => { const s = await windowState(); return Boolean(s?.fullscreen && !s.transitioning); }, 'Switching movies did not reenter fullscreen');
    const fsState2 = await windowState();
    assert.equal(fsState2.fullscreenToolbarAutoHides, true, 'Toolbar must auto-hide after switching movies');
    assert.ok(Math.abs(fsState2.contentTopInset) < 1, 'Switching movies restores a persistent fullscreen toolbar');

    const second = player.getActivePlayback()[0];
    assert.notEqual(first.id, second.id);
    assert.equal((await player.controlPlayback(first.id, 'stop')).ok, false);
    assert.equal((await player.controlPlayback(second.id, 'stop')).ok, true);
    await until(() => !player.hasActivePlayers(), 'Native window did not close');
    assert.equal(library.isDestroyed(), false, 'Closing playback destroyed Lumex');
    assert.ok(saved.length > 0, 'Progress was not saved');

    const failed = await player.launchPlayer('/lumex-missing-fixture.mp4', 'missing.mp4', 'Missing fixture', undefined, 0);
    assert.equal(failed.ok, true, 'initialization should succeed before the asynchronous file error');
    await until(() => !player.hasActivePlayers(), 'Failed playback leaked its window/core');
    assert.equal(library.isDestroyed(), false, 'A failed movie closed Lumex');

    const recovered = await player.launchPlayer(fixture, 'recovered.mp4', 'Recovered', undefined, 0);
    assert.equal(recovered.ok, true, recovered.error);
    await until(() => player.getActivePlayback()[0]?.controllable, 'Playback could not recover after a file error');
    player.stopAllPlayers();
    assert.equal(player.hasActivePlayers(), false);
    const output = path.join(root, 'release-native/electron-frame.png');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(process.env.LUMEX_NATIVE_SMOKE_SNAPSHOT, output);
    console.log('PASS: out-of-process sandboxed Lumex Player separate PID, fullscreen, visible pixels, resume, pause, seek, restore, HTTP loopback sandbox & reuse, stale IDs, progress, and recovery.');
  } catch (error) {
    console.error(error);
    player?.stopAllPlayers();
    exitCode = 1;
  } finally {
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(temp, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
