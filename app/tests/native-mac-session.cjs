const { test } = require('node:test');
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
  const envProcess = overrides.process;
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
    process: { ...process, platform: 'darwin', versions: { electron: '35' }, env: { ...process.env } },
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

  assert.equal(mod.nativeMacPlayerPath(), '/Applications/Lumex.app/Contents/Resources/app.asar.unpacked/assets/mac-native/LumexPlayerHelper');
  const session = new mod.NativePlayerSession(socketPath, 'http://127.0.0.1:41234/stream/tok/movie.mp4', 'Movie', 12.5);
  t.after(() => session.kill());
  await new Promise((resolve) => session.once('spawn', resolve));

  assert.equal(typeof session.pid, 'number');
  assert.notEqual(session.pid, process.pid, 'helper must run as a separate PID');
  assert.equal(spawned.length, 1);
  if (process.platform === 'darwin') {
    assert.equal(spawned[0].command, '/usr/bin/sandbox-exec');
    assert.equal(spawned[0].args[0], '-p');
    assert.match(spawned[0].args[1], /\(deny default\)/);
    assert.match(spawned[0].args[1], /\(remote tcp "localhost:41234"\)/);
    assert.equal(spawned[0].args[2], '/Applications/Lumex.app/Contents/Resources/app.asar.unpacked/assets/mac-native/LumexPlayerHelper');
  }
  assert.equal(spawned[0].options.env.LUMEX_SYNC_TOKEN, undefined, 'parent secrets must be stripped');
  assert.ok(!spawned[0].args.some((a) => a.includes('/stream/tok/')), 'stream token must not leak into argv');

  const spriteIndex = spawned[0].args.indexOf('--sprite');
  const spritePath = spawned[0].args[spriteIndex + 1];
  assert.ok(spriteIndex >= 0);
  assert.equal(fs.statSync(spritePath).size, 0);
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-private-'));
  t.after(() => fs.rmSync(sourceDir, { recursive: true, force: true }));
  const source = path.join(sourceDir, 'preview-source');
  fs.writeFileSync(source, 'first preview');
  session.stageSprite(source);
  assert.equal(fs.readFileSync(spritePath, 'utf8'), 'first preview');
  fs.writeFileSync(source, 'second preview');
  session.stageSprite(source);
  assert.equal(fs.readFileSync(spritePath, 'utf8'), 'second preview');
  if (process.platform === 'darwin') {
    const { spawnSync } = require('node:child_process');
    const run = script => spawnSync('/usr/bin/sandbox-exec', ['-p', spawned[0].args[1], '/bin/sh', '-c', script], { encoding: 'utf8' });
    assert.equal(spawnSync('/usr/bin/sandbox-exec', ['-p', spawned[0].args[1], '/bin/cat', spritePath]).status, 0);
    assert.notEqual(spawnSync('/usr/bin/sandbox-exec', ['-p', spawned[0].args[1], '/bin/cat', source]).status, 0);
    assert.notEqual(run(`echo overwrite > '${spritePath}'`).status, 0);
    assert.notEqual(run(`echo sibling > '${path.join(path.dirname(spritePath), 'sibling')}'`).status, 0);
  }
  session.stageSprite(null);
  assert.equal(fs.statSync(spritePath).size, 0);

  await session.focus();
  await session.setAudioTrack(2);
  await session.setSubtitleTrack('no');
  await session.seek(45);

  const methods = receivedRequests.map((r) => r.method);
  assert.deepEqual(methods, ['load', 'focus', 'setAudioTrack', 'setSubtitleTrack', 'seek']);
  assert.equal(receivedRequests[0].params.start, 12.5);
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
