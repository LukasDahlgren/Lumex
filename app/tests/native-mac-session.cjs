const { test } = require('node:test');
const { parseMacSandboxSpawn } = require("./helpers/mac-sandbox-spawn.cjs");
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const Module = require('node:module');
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, '../dist');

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

test('native helper spawns out-of-process with sandbox, sanitized env, and JSON-RPC over 0700 socket', {
  skip: process.platform === 'win32' && 'Requires the Unix domain socket transport',
}, async (t) => {
  const socketDir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'gw-sess-'));
  if (process.platform !== 'win32') fs.chmodSync(socketDir, 0o700);
  const socketPath = path.join(socketDir, 'rpc.sock');
  t.after(() => fs.rmSync(socketDir, { recursive: true, force: true }));

  const spawned = [];
  const receivedRequests = [];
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
      'node:child_process': {
        spawn(command, args, options) {
          spawned.push({ command, args, options });
          const proc = new EventEmitter();
          fakeProc = proc;
          proc.pid = process.pid + 9999;
          proc.exitCode = null;
          proc.signalCode = null;
          proc.stderr = { resume() {} };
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

  const methods = receivedRequests.map((r) => r.method);
  assert.deepEqual(methods, ['load', 'focus', 'setAudioTrack', 'setSubtitleTrack', 'seek', 'setRemoteConnection', 'setRemoteConnection']);
  assert.deepEqual(receivedRequests[5].params, { visible: true, host: 'lumex.example.com', status: 'connected', bitsPerSecond: 84e6 });
  assert.deepEqual(receivedRequests[6].params, { visible: false });
  assert.equal(receivedRequests[0].params.start, 12.5);
  assert.equal(receivedRequests[0].params.aid, '2');
  assert.equal(receivedRequests[0].params.sid, '3');
  assert.equal(receivedRequests[0].params.audioLanguage, 'en');
  assert.equal(receivedRequests[0].params.title, 'Movie');
  assert.equal(receivedRequests[0].params.url, 'http://127.0.0.1:41234/stream/tok/movie.mp4');

  let exited = 0;
  session.on('exit', (code) => { assert.equal(code, 0); exited++; });
  assert.equal(session.kill(), true);
  assert.equal(exited, 1);
  assert.equal(session.exitCode, 0);
  assert.equal(session.kill(), false);
  assert.ok(fakeProc);
});

test('helper quit request is distinct from playback ending', () => {
  const { validateHelperMessage, NativePlayerSession } = loadModule();
  const message = validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'quit-requested' } }));
  assert.deepEqual(message, { kind: 'event', type: 'quit-requested' });
  const session = Object.create(NativePlayerSession.prototype);
  EventEmitter.call(session);
  let requests = 0;
  session.on('quit-requested', () => requests++);
  session.dispatchValidatedMessage(message);
  assert.equal(requests, 1);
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

test('skip, marker and Up Next events are validated and reach the observer', () => {
  const { validateHelperMessage, NativePlayerSession } = loadModule();
  const event = (params) => validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'event', params }));
  assert.deepEqual(event({ type: 'skip', kind: 'intro' }), { kind: 'event', type: 'skip', skip: 'intro' });
  assert.equal(event({ type: 'skip', kind: 'outro' }), null);
  assert.equal(event({ type: 'skip' }), null);
  assert.deepEqual(event({ type: 'mark', kind: 'credits-start' }), { kind: 'event', type: 'mark', mark: 'credits-start' });
  assert.equal(event({ type: 'mark', kind: 'credits-start; rm' }), null);
  assert.deepEqual(event({ type: 'up-next-select', id: '0' }), { kind: 'event', type: 'up-next-select', id: '0' });
  assert.equal(event({ type: 'up-next-select', id: '../secret.mkv' }), null);
  assert.equal(event({ type: 'up-next-select', id: '123' }), null);
  assert.equal(event({ type: 'up-next-select', id: 0 }), null);
  assert.deepEqual(event({ type: 'up-next-dismiss', extra: 'x' }), { kind: 'event', type: 'up-next-dismiss' });
  assert.deepEqual(event({ type: 'up-next-close' }), { kind: 'event', type: 'up-next-close' });
  const rename = { type: 'rename-track', track: 'sub', id: '3', name: 'Commentary' };
  assert.deepEqual(event(rename), { kind: 'event', ...rename });
  assert.equal(event({ ...rename, name: '' }).name, '');
  for (const bad of [{ track: 'video' }, { id: 'no' }, { id: 3 }, { name: null }]) assert.equal(event({ ...rename, ...bad }), null);
  assert.equal(event({ type: 'compact-expand' }), null);
  assert.equal(event({ type: 'compact-close' }), null);
  const status = validateHelperMessage(JSON.stringify({ jsonrpc: '2.0', method: 'status', params: {
    chapters: [{ title: 'Credits', time: 50 }, { title: 'Intro', time: 0 }, { title: 'bad', time: -1 }, { time: 'x' }, 'junk'],
  } }));
  assert.deepEqual(status.status.chapters, [{ title: 'Intro', time: 0 }, { title: 'Credits', time: 50 }]);
  const session = Object.create(NativePlayerSession.prototype);
  EventEmitter.call(session);
  const seen = [];
  session.observer = {
    loaded() {}, progress() {}, chapters: (list) => seen.push(['chapters', list.length]),
    skip: (kind) => seen.push(['skip', kind]), mark: (kind) => seen.push(['mark', kind]),
    upNextSelect: (id) => seen.push(['select', id]),
    upNextDismiss: () => seen.push(['dismiss']),
    upNextClose: () => seen.push(['close']),
    renameTrack: (...args) => seen.push(['rename', ...args]),
  };
  session.tracks = [];
  session.dispatchValidatedMessage(event({ type: 'skip', kind: 'credits' }));
  session.dispatchValidatedMessage(event({ type: 'mark', kind: 'intro-end' }));
  session.dispatchValidatedMessage(event({ type: 'up-next-select', id: '2' }));
  session.dispatchValidatedMessage(event({ type: 'up-next-dismiss' }));
  session.dispatchValidatedMessage(event({ type: 'up-next-close' }));
  session.dispatchValidatedMessage(status);
  session.dispatchValidatedMessage(event(rename));
  assert.deepEqual(seen, [['skip', 'credits'], ['mark', 'intro-end'], ['select', '2'], ['dismiss'], ['close'], ['chapters', 2],
    ['rename', 'sub', '3', 'Commentary']]);
});

test('opening playback hands focus from the library to the ready fullscreen helper once', () => {
  const activations = [];
  const { NativePlayerSession } = loadModule({ mocks: {
    './player-focus': { focusPlayerWindow: pid => activations.push(pid) },
  } });
  const session = Object.create(NativePlayerSession.prototype);
  EventEmitter.call(session);
  session.pid = 123;
  session.openingFocusPending = true;
  let focusRequests = 0;
  session.focus = async () => { focusRequests++; };
  const send = patch => session.dispatchValidatedMessage({ kind: 'window-state', state: {
    visible: true, fullscreen: true, transitioning: false, ...patch,
  } });
  send({ visible: false }); send({ fullscreen: false }); send({ transitioning: true });
  assert.deepEqual(activations, []);
  send({}); send({});
  assert.deepEqual(activations, [123]);
  assert.equal(focusRequests, 1);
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

test('prewarmed native player pauses watchdog polling until playback load starts', {
  skip: process.platform === 'win32' && 'Requires the Unix domain socket transport',
}, async (t) => {
  const socketDir = fs.mkdtempSync(path.join('/tmp', 'gw-prewarm-'));
  fs.chmodSync(socketDir, 0o700);
  const socketPath = path.join(socketDir, 'rpc.sock');
  t.after(() => fs.rmSync(socketDir, { recursive: true, force: true }));

  const watchCalls = [];
  const idleTransitions = [];
  let disposed = 0;
  let clientSocket = null;
  t.after(() => clientSocket?.destroy());

  const realLimits = require(path.join(dist, 'main/mac-worker-limits.js'));
  const mod = loadModule({
    process: { ...process, platform: 'darwin', versions: { electron: '35' } },
    mocks: {
      './sandbox': require(path.join(dist, 'main/sandbox.js')),
      './playback-trace': { tracePlayback() {} },
      './player-focus': { focusPlayerWindow() {} },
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
          proc.stderr = { resume() {} };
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

  await session.load('http://127.0.0.1:41234/stream/tok/movie.mp4', 'Movie', 0);
  assert.deepEqual(idleTransitions, [false]);

  session.kill();
  assert.ok(disposed >= 1);
});
