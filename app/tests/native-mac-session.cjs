const { test } = require('node:test');
const { parseMacSandboxSpawn } = require("./helpers/mac-sandbox-spawn.cjs");
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const Module = require('node:module');
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist');

function createMockHost() {
  const calls = [];
  let listener = null;
  const host = {
    calls,
    emit(event) { listener?.(event); },
    setEventListener(fn) { listener = fn; },
    clearEventListener(fn) { if (listener === fn) listener = null; },
    openWindow(options) {
      calls.push(['openWindow', options]);
      listener?.({ type: 'geometry-changed', width: 1440, height: 900, scale: 2, screenX: 0, screenY: 0, fullscreen: Boolean(options.fullscreen) });
    },
    closeWindow() { calls.push(['closeWindow']); },
    attachSurface(contextId, width, height, scale) { calls.push(['attachSurface', contextId, width, height, scale]); },
    detachSurface() { calls.push(['detachSurface']); },
    focusWindow() { calls.push(['focusWindow']); },
    setFullscreen(fullscreen) { calls.push(['setFullscreen', fullscreen]); },
    getWindowState() {
      calls.push(['getWindowState']);
      return { visible: true, fullscreen: true, surfaceAttached: true, contextId: 42 };
    },
    updateStatus(status) { calls.push(['updateStatus', status]); },
    updateStats(stats) { calls.push(['updateStats', stats]); },
    setTrackNames(names) { calls.push(['setTrackNames', names]); },
    setSkipPrompt(kind, label) { calls.push(['setSkipPrompt', kind, label]); },
    setUpNext(payload) { calls.push(['setUpNext', payload]); },
    setUpNextPoster(id, buf) { calls.push(['setUpNextPoster', id, buf]); },
    setRemoteQuality(enabled, quality) { calls.push(['setRemoteQuality', enabled, quality]); },
    setRemoteConnection(params) { calls.push(['setRemoteConnection', params]); },
    destroy() { calls.push(['destroy']); },
  };
  return host;
}

function loadModule(overrides = {}) {
  const filename = path.join(dist, 'main/native-mac-player.js');
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  // Spreading `process` drops its inherited event methods.
  const envProcess = overrides.process && { once() {}, ...overrides.process };
  const wrappedCode = envProcess
    ? `const process = __mockProcess;\n${fs.readFileSync(filename, 'utf8')}`
    : fs.readFileSync(filename, 'utf8');
  const mocks = overrides.mocks || {};
  instance.require = (request) => {
    if (request in mocks) return mocks[request];
    return Module.prototype.require.call(instance, request);
  };
  if (envProcess) {
    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', '__mockProcess', wrappedCode);
    fn(instance.exports, instance.require, instance, overrides.filename || filename, overrides.dirname || path.dirname(filename), envProcess);
  } else {
    instance._compile(wrappedCode, filename);
  }
  return instance.exports;
}

test('macOS always uses native playback; Windows and Linux stay external', () => {
  const check = (platform, electron = true, external = false) => loadModule({
    process: {
      ...process,
      platform,
      versions: electron ? { electron: '35' } : {},
      env: external ? { LUMEX_EXTERNAL_PLAYER: '1' } : {},
    },
  }).usesNativeMacPlayer();
  assert.equal(check('darwin'), true);
  assert.equal(check('win32'), false);
  assert.equal(check('linux'), false);
  assert.equal(check('darwin', false), false);
  assert.equal(check('darwin', true, true), true);
});

test('native helper spawns out-of-process with sandbox, sanitized env, CAContext attach, and host/worker split', {
  skip: process.platform === 'win32' && 'Requires the Unix domain socket transport',
}, async (t) => {
  const socketDir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'gw-sess-'));
  if (process.platform !== 'win32') fs.chmodSync(socketDir, 0o700);
  const socketPath = path.join(socketDir, 'rpc.sock');
  t.after(() => fs.rmSync(socketDir, { recursive: true, force: true }));

  const spawned = [];
  const receivedRequests = [];
  const mockHost = createMockHost();
  let clientSocket = null;
  let fakeProc = null;

  const prevSecret = process.env.LUMEX_SYNC_TOKEN;
  process.env.LUMEX_SYNC_TOKEN = 'super-secret-sync-token';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.LUMEX_SYNC_TOKEN;
    else process.env.LUMEX_SYNC_TOKEN = prevSecret;
    clientSocket?.destroy();
  });

  const mod = loadModule({
    dirname: '/Applications/Lumex.app/Contents/Resources/app.asar/dist/main',
    filename: '/Applications/Lumex.app/Contents/Resources/app.asar/dist/main/native-mac-player.js',
    process: { ...process, platform: 'darwin', versions: { electron: '35' },
      env: { ...process.env, LUMEX_NATIVE_SMOKE_SNAPSHOT: '/tmp/forbidden-snapshot/frame.png' } },
    mocks: {
      './sandbox': require(path.join(dist, 'main/sandbox.js')),
      './playback-trace': { tracePlayback() {} },
      './native-mac-player-host': { getSharedNativeMacPlayerHost: () => mockHost },
      'node:child_process': {
        spawn(command, args, options) {
          spawned.push({ command, args, options });
          const proc = new EventEmitter();
          fakeProc = proc;
          proc.pid = process.pid + 9999;
          proc.exitCode = null;
          proc.signalCode = null;
          proc.stderr = new PassThrough();
          proc.unref = () => {};
          proc.kill = (sig) => {
            proc.exitCode = 0;
            proc.signalCode = sig || null;
            clientSocket?.destroy();
            proc.emit('exit', 0, sig || null);
            return true;
          };
          queueMicrotask(() => {
            proc.emit('spawn');
            const ipcFlagIdx = args.indexOf('--ipc-socket');
            const targetSock = args[ipcFlagIdx + 1];
            clientSocket = net.createConnection(targetSock, () => {
              clientSocket.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: { pid: proc.pid } }) + '\n');
              clientSocket.write(JSON.stringify({ jsonrpc: '2.0', method: 'surface-ready', params: { contextId: 123456, width: 1440, height: 900, scale: 2 } }) + '\n');
            });
            let buf = '';
            clientSocket.setEncoding('utf8');
            clientSocket.on('data', (chunk) => {
              buf += chunk;
              let idx;
              while ((idx = buf.indexOf('\n')) >= 0) {
                const msg = JSON.parse(buf.slice(0, idx));
                buf = buf.slice(idx + 1);
                receivedRequests.push(msg);
                clientSocket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n');
              }
            });
          });
          return proc;
        },
      },
    },
  });

  const helper = '/Applications/Lumex.app/Contents/Helpers/Lumex Player.app/Contents/MacOS/Lumex Player';
  assert.equal(mod.nativeMacPlayerPath(), helper);
  const session = new mod.NativePlayerSession(socketPath, 'http://127.0.0.1:41234/stream/tok/movie.mp4', 'Movie', 12.5, { tracks: { aid: '2', sid: '3' } });
  t.after(() => session.kill());
  await new Promise((resolve) => session.once('spawn', resolve));

  assert.equal(typeof session.pid, 'number');
  assert.notEqual(session.pid, process.pid, 'helper must run as a separate PID');
  assert.equal(spawned.length, 1);
  assert.ok(!spawned[0].args.some(a => a === '--snapshot' || a.includes('forbidden-snapshot')));
  if (process.platform === 'darwin') {
    const mac = parseMacSandboxSpawn(spawned[0].command, spawned[0].args);
    assert.match(mac.profile, /\(deny default\)/);
    assert.match(mac.profile, /\(remote tcp "localhost:41234"\)/);
    assert.equal(mac.bin, helper);
    assert.match(mac.profile, /Helpers\/Lumex Player\.app\/Contents/);
    assert.ok(!mac.profile.includes('com.apple.coreservices.launchservicesd'));
    assert.ok(!mac.profile.includes('com.apple.windowmanager.server'));
    if (mac.form === 'launcher') {
      assert.equal(spawned[0].command, path.join(path.dirname(helper), 'lumex-sandbox'), 'launcher must be the helper bundle sibling');
      assert.deepEqual(mac.limits, { '--mem-mib': '8192' }, 'the player gets a memory cap and no CPU-time cap');
    }
    assert.equal(spawned[0].options.env.VK_DRIVER_FILES,
      '/Applications/Lumex.app/Contents/Helpers/Lumex Player.app/Contents/Resources/MoltenVK_icd.json');
  }
  assert.equal(spawned[0].options.env.LUMEX_SYNC_TOKEN, undefined, 'parent secrets must be stripped');
  assert.ok(!spawned[0].args.some((a) => a.includes('/stream/tok/')), 'stream token must not leak into argv');

  await session.focus();
  await session.setAudioTrack(2);
  await session.setSubtitleTrack('no');
  await session.seek(45);
  await session.setRemoteConnection({ hostLabel: 'lumex\n.example.com', status: 'connected', bitsPerSecond: 84e6 + 0.4, latencyMs: null });
  await session.setRemoteConnection(null);

  // Worker only receives playback/surface RPCs; focus and remote connection go to the in-process host.
  const methods = receivedRequests.map((r) => r.method);
  assert.deepEqual(methods, ['setSurfaceGeometry', 'load', 'setAudioTrack', 'setSubtitleTrack', 'seek']);
  assert.equal(receivedRequests[1].params.start, 12.5);
  assert.equal(receivedRequests[1].params.aid, '2');
  assert.equal(receivedRequests[1].params.sid, '3');
  assert.equal(receivedRequests[1].params.audioLanguage, 'en');
  assert.equal(receivedRequests[1].params.title, 'Movie');
  assert.equal(receivedRequests[1].params.url, 'http://127.0.0.1:41234/stream/tok/movie.mp4');

  assert.ok(mockHost.calls.some(([name]) => name === 'openWindow'));
  assert.ok(mockHost.calls.some(([name, id]) => name === 'attachSurface' && id === 123456));
  assert.ok(mockHost.calls.some(([name]) => name === 'focusWindow'));
  const remoteCalls = mockHost.calls.filter(([name]) => name === 'setRemoteConnection').map(([, p]) => p);
  assert.deepEqual(remoteCalls, [
    { visible: true, host: 'lumex.example.com', status: 'connected', bitsPerSecond: 84e6 },
    { visible: false },
  ]);

  let exited = 0;
  session.on('exit', (code) => { assert.equal(code, 0); exited++; });
  assert.equal(session.kill(), true);
  assert.equal(exited, 1);
  assert.equal(session.exitCode, 0);
  assert.equal(session.kill(), false);
  assert.ok(mockHost.calls.some(([name]) => name === 'closeWindow'));
  assert.ok(fakeProc);
});

test('surface-ready validates contextId bounds and rejects worker-originated UI/window events', () => {
  const { validateHelperMessage } = loadModule();
  const notif = (method, params) => validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method, params }));
  assert.deepEqual(notif('surface-ready', { contextId: 42, width: 1920, height: 1080, scale: 2 }), {
    kind: 'surface-ready', contextId: 42, width: 1920, height: 1080, scale: 2,
  });
  for (const badId of [0, -1, 1.5, 0x100000000, '42', null]) {
    assert.equal(notif('surface-ready', { contextId: badId, width: 1920, height: 1080, scale: 2 }), null);
  }
  assert.equal(notif('surface-ready', { contextId: 1, width: 0, height: 1080, scale: 2 }), null);
  assert.equal(notif('surface-ready', { contextId: 1, width: 1920, height: 1080, scale: 10 }), null);

  // Untrusted media worker can no longer emit window-state or HUD interaction events.
  assert.equal(notif('window-state', { visible: true, boundsX: 0, boundsY: 0, boundsWidth: 100, boundsHeight: 100 }), null);
  for (const type of ['skip', 'mark', 'up-next-select', 'up-next-dismiss', 'up-next-close', 'select-quality', 'rename-track', 'quit-requested']) {
    assert.equal(notif('event', { type }), null);
  }
});

test('helper trace lines are bounded strings and never end playback', () => {
  const { validateHelperMessage, NativePlayerSession } = loadModule();
  const message = validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'trace', detail: 'player hold: startup released (ready) '.repeat(100) } }));
  assert.equal(message.kind, 'event');
  assert.equal(message.type, 'trace');
  assert.ok(message.detail.length <= 512);
  assert.equal(validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'trace' } })), null);
  const session = Object.create(NativePlayerSession.prototype);
  EventEmitter.call(session);
  session.ended = false;
  session.dispatchValidatedMessage(message);
  assert.equal(session.ended, false);
});

test('only a converted stream that fails asks for another load, and its reason is logged', async () => {
  const logged = [];
  const { NativePlayerSession, validateHelperMessage } = loadModule({
    mocks: { './diagnostic-log': { diagnosticLog: (_name, text) => logged.push(text) } },
  });
  const end = (error) => validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'event',
    params: { type: 'end-file', ...(error ? { reason: 'error', error } : { reason: 'eof' }) } }));
  const run = (converted, message, position = null, duration = null) => {
    const session = Object.create(NativePlayerSession.prototype);
    EventEmitter.call(session);
    const seen = [];
    Object.assign(session, {
      currentLoad: { converted, start: 60 }, position, duration, awaitingStartFile: false, helperOutput: 'Failed to recognize file format.\n',
      observer: {
        loaded() {}, progress() {}, state: (s) => { if (s.ended) seen.push('ended'); },
        conversionFailed: (...args) => seen.push(args),
      },
    });
    session.dispatchValidatedMessage(message);
    session.dispatchValidatedMessage(end());
    return seen;
  };
  assert.deepEqual(run(true, end('unrecognized file format')), [['unrecognized file format', 60]], 'later events of the failed stream are ignored');
  assert.deepEqual(run(true, end('loading failed'), 90), [['loading failed', 90]]);
  assert.ok(!run(false, end('loading failed')).some(Array.isArray));
  assert.ok(!run(true, end()).some(Array.isArray), 'the end of the movie is not a failure');
  assert.ok(!run(true, end(), 5990, 6000).some(Array.isArray));
  assert.deepEqual(run(true, end(), 2400, 6000), [['the stream ended early', 2400]], 'a lost stream is not the end of the movie');
  assert.ok(!run(false, end(), 2400, 6000).some(Array.isArray));
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(logged.length, 3);
  assert.match(logged[0], /player output:\nFailed to recognize file format\.$/);
});

test('in-process host events (skip, mark, Up Next, rename) are parsed and reach the observer', () => {
  const { parseNativeMacPlayerHostEvent } = require(path.join(dist, 'main/native-mac-player-host.js'));
  const { validateHelperMessage, NativePlayerSession } = loadModule();
  const parse = (obj) => parseNativeMacPlayerHostEvent(JSON.stringify(obj));

  assert.deepEqual(parse({ type: 'skip', kind: 'intro' }), { type: 'skip', kind: 'intro' });
  assert.equal(parse({ type: 'skip', kind: 'outro' }), null);
  assert.deepEqual(parse({ type: 'mark', kind: 'credits-start' }), { type: 'mark', kind: 'credits-start' });
  assert.equal(parse({ type: 'mark', kind: 'credits-start; rm' }), null);
  assert.deepEqual(parse({ type: 'up-next-select', id: '0' }), { type: 'up-next-select', id: '0' });
  assert.equal(parse({ type: 'up-next-select', id: '../secret.mkv' }), null);
  assert.equal(parse({ type: 'up-next-select', id: '123' }), null);
  assert.deepEqual(parse({ type: 'up-next-dismiss' }), { type: 'up-next-dismiss' });
  assert.deepEqual(parse({ type: 'up-next-close' }), { type: 'up-next-close' });
  assert.deepEqual(parse({ type: 'set-paused', paused: true }), { type: 'set-paused', paused: true });
  assert.deepEqual(parse({ type: 'set-paused', paused: false }), { type: 'set-paused', paused: false });
  assert.equal(parse({ type: 'set-paused', paused: 'yes' }), null);
  const rename = { type: 'rename-track', track: 'sub', id: '3', name: 'Commentary' };
  assert.deepEqual(parse(rename), rename);
  assert.equal(parse({ ...rename, name: '' }).name, '');
  for (const bad of [{ track: 'video' }, { id: 'no' }, { id: 3 }, { name: null }]) assert.equal(parse({ ...rename, ...bad }), null);

  const status = validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'status', params: {
    chapters: [{ title: 'Credits', time: 50 }, { title: 'Intro', time: 0 }, { title: 'bad', time: -1 }, { time: 'x' }, 'junk'],
  } }));
  assert.deepEqual(status.status.chapters, [{ title: 'Intro', time: 0 }, { title: 'Credits', time: 50 }]);

  const session = Object.create(NativePlayerSession.prototype);
  EventEmitter.call(session);
  session.ownsHostWindow = true;
  session.cleanedUp = false;
  const seen = [];
  session.observer = {
    loaded() {}, progress() {}, chapters: (list) => seen.push(['chapters', list.length]),
    skip: (kind) => seen.push(['skip', kind]), mark: (kind) => seen.push(['mark', kind]),
    upNextSelect: (id) => seen.push(['select', id]),
    upNextDismiss: () => seen.push(['dismiss']),
    upNextClose: () => seen.push(['close']),
    renameTrack: (...args) => seen.push(['rename', ...args]),
  };
  session.handleHostEvent(parse({ type: 'skip', kind: 'credits' }));
  session.handleHostEvent(parse({ type: 'mark', kind: 'intro-end' }));
  session.handleHostEvent(parse({ type: 'up-next-select', id: '2' }));
  session.handleHostEvent(parse({ type: 'up-next-dismiss' }));
  session.handleHostEvent(parse({ type: 'up-next-close' }));
  session.dispatchValidatedMessage(status);
  session.handleHostEvent(parse(rename));
  assert.deepEqual(seen, [['skip', 'credits'], ['mark', 'intro-end'], ['select', '2'], ['dismiss'], ['close'], ['chapters', 2],
    ['rename', 'sub', '3', 'Commentary']]);

  const pausedCalls = [];
  session.pause = async (paused) => { pausedCalls.push(paused); };
  session.handleHostEvent(parse({ type: 'set-paused', paused: true }));
  session.handleHostEvent(parse({ type: 'set-paused', paused: false }));
  assert.deepEqual(pausedCalls, [true, false]);
});

test('the HDR flag reaches the host window, and its headroom reaches the player with the geometry', () => {
  const { parseNativeMacPlayerHostEvent } = require(path.join(dist, 'main/native-mac-player-host.js'));
  const { validateHelperMessage, NativePlayerSession } = loadModule();
  const videoHDR = (value) =>
    validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'status', params: { videoHDR: value } })).status.videoHDR;
  assert.deepEqual([true, false, 'yes'].map(videoHDR), [true, false, undefined]);

  const parse = (headroom) => parseNativeMacPlayerHostEvent(JSON.stringify({
    type: 'geometry-changed', width: 1440, height: 900, scale: 2, screenX: 0, screenY: 0, fullscreen: true, headroom }));
  for (const bad of [undefined, 'x', 0.5]) assert.equal('headroom' in parse(bad), false);
  const sent = [];
  const session = Object.create(NativePlayerSession.prototype);
  Object.assign(session, {
    ownsHostWindow: true, ready: true,
    sendRpcDirect: async (method, params) => { sent.push([method, params.headroom]); },
  });
  session.handleHostEvent(parse(1));
  session.handleHostEvent(parse(5.08));
  assert.deepEqual(sent, [['setSurfaceGeometry', 1], ['setSurfaceGeometry', 5.08]]);
});

test('the startup hold reports the movie as starting, not paused, until it plays', () => {
  const { validateHelperMessage, NativePlayerSession } = loadModule();
  const status = (params) => validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'status', params }));
  assert.equal(status({ paused: true, starting: true }).status.starting, true);
  assert.equal(status({ paused: true, starting: 'yes' }).status.starting, undefined);
  const session = Object.create(NativePlayerSession.prototype);
  EventEmitter.call(session);
  const states = [];
  session.observer = { loaded() {}, progress() {}, state: (state) => states.push(state) };
  session.connected = true;
  session.loaded = true;
  session.dispatchValidatedMessage(status({ paused: true, starting: true }));
  session.dispatchValidatedMessage(status({ paused: false, starting: false }));
  assert.deepEqual(states.map(({ paused, starting }) => ({ paused, starting })), [
    { paused: true, starting: true },
    { paused: false, starting: false },
  ]);
});

test('prewarmed native player stays headless and pauses watchdog polling until playback load starts', {
  skip: process.platform === 'win32' && 'Requires the Unix domain socket transport',
}, async (t) => {
  const socketDir = fs.mkdtempSync(path.join('/tmp', 'gw-prewarm-'));
  fs.chmodSync(socketDir, 0o700);
  const socketPath = path.join(socketDir, 'rpc.sock');
  t.after(() => fs.rmSync(socketDir, { recursive: true, force: true }));

  const watchCalls = [];
  const idleTransitions = [];
  const mockHost = createMockHost();
  let disposed = 0;
  let clientSocket = null;
  t.after(() => clientSocket?.destroy());

  const realLimits = require(path.join(dist, 'main/mac-worker-limits.js'));
  const mod = loadModule({
    process: { ...process, platform: 'darwin', versions: { electron: '35' } },
    mocks: {
      './sandbox': require(path.join(dist, 'main/sandbox.js')),
      './playback-trace': { tracePlayback() {} },
      './native-mac-player-host': { getSharedNativeMacPlayerHost: () => mockHost },
      './mac-worker-limits': {
        ...realLimits,
        watchMacWorkerMemory(_proc, memMiB, cpuPct, options) {
          watchCalls.push({ memMiB, cpuPct, options });
          return Object.assign(() => { disposed++; }, {
            setIdle(idle) { idleTransitions.push(idle); },
          });
        },
      },
      'node:child_process': {
        spawn(_command, args) {
          const proc = new EventEmitter();
          proc.pid = process.pid + 8888;
          proc.exitCode = null;
          proc.signalCode = null;
          proc.stderr = new PassThrough();
          proc.unref = () => {};
          proc.kill = (sig) => {
            proc.exitCode = 0;
            proc.signalCode = sig || null;
            clientSocket?.destroy();
            proc.emit('exit', 0, sig || null);
            return true;
          };
          queueMicrotask(() => {
            proc.emit('spawn');
            const targetSock = args[args.indexOf('--ipc-socket') + 1];
            clientSocket = net.createConnection(targetSock, () => {
              clientSocket.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: { pid: proc.pid } }) + '\n');
            });
            let buf = '';
            clientSocket.setEncoding('utf8');
            clientSocket.on('data', (chunk) => {
              buf += chunk;
              let idx;
              while ((idx = buf.indexOf('\n')) >= 0) {
                const msg = JSON.parse(buf.slice(0, idx));
                buf = buf.slice(idx + 1);
                clientSocket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n');
              }
            });
          });
          return proc;
        },
      },
    },
  });

  const session = new mod.NativePlayerSession(socketPath, 'http://127.0.0.1:41234/', 'Lumex', 0, { prewarm: true });
  t.after(() => session.kill());
  await new Promise((resolve) => session.once('spawn', resolve));

  assert.equal(watchCalls.length, 1);
  assert.deepEqual(watchCalls[0].options, { idle: true });
  assert.deepEqual(idleTransitions, []);
  assert.equal(mockHost.calls.length, 0, 'prewarmed helper must not open a host window');

  await session.load('http://127.0.0.1:41234/stream/tok/movie.mp4', 'Movie', 0);
  assert.deepEqual(idleTransitions, [false]);
  assert.ok(mockHost.calls.some(([name]) => name === 'openWindow'), 'load must open the host window');

  session.kill();
  assert.ok(disposed >= 1);
});
