const { test } = require('node:test');
const { parseMacSandboxSpawn } = require("./helpers/mac-sandbox-spawn.cjs");
const assert = require('node:assert/strict');
const http = require('node:http');
const publicDownload = require('./helpers/public-download.cjs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { assertVideoHeader, assertVideoFilename, assertMediaSource, inspectVideoStream, probeSafetyArgs, ENCODED_HEADER_TIMEOUT_MS } = require('../dist/main/media-safety');
const { openUrlForRamPipe } = require('../dist/main/url-pipe');
const mkv = Buffer.from('1a45dfa38b4282886d6174726f736b61', 'hex');
const mp4 = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');

test('supported containers pass; mismatches, scripts, executables and playlists fail', () => {
  assertVideoHeader(mkv, 'Movie.mkv');
  assertVideoHeader(mp4, 'Movie.mp4');
  assertVideoHeader(Buffer.from('1a45dfa3874282847765626d', 'hex'), 'Movie.webm');
  const ts = Buffer.alloc(600); [0,188,376].forEach(i => ts[i] = 0x47);
  assertVideoHeader(ts, 'Movie.ts');
  const m2ts = Buffer.alloc(600); [4,196,388].forEach(i => m2ts[i] = 0x47);
  assertVideoHeader(m2ts, 'Movie.m2ts');
  assertVideoHeader(Buffer.from('RIFF0000AVI '), 'Movie.avi');
  assertVideoHeader(Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex'), 'Movie.wmv');
  for (const body of [Buffer.from('MZ executable'), Buffer.from('#EXTM3U\nhttp://evil/'), Buffer.from('<html>codec required</html>'), Buffer.from('#!/bin/sh\n'), Buffer.alloc(0), mp4]) {
    assert.throws(() => assertVideoHeader(body, 'Movie.mkv'), /blocked/);
  }
  for (const name of ['Movie.mkv.exe', 'Movie.m3u', 'Movie\u202ekvm.exe', 'Movie\0.mkv', 'Movie:stream.mkv']) {
    assert.throws(() => assertVideoFilename(name), /blocked/);
  }
});

test('stream check preserves split headers and all payload bytes, and cancels rejected sources', async () => {
  const payload = Buffer.concat([mkv, Buffer.alloc(10000, 7)]);
  const body = new ReadableStream({ start(c) { for (let i = 0; i < payload.length; i += 3) c.enqueue(payload.subarray(i, i + 3)); c.close(); } });
  const checked = await inspectVideoStream(body, 'Movie.mkv');
  assert.deepEqual(Buffer.from(await new Response(checked).arrayBuffer()), payload);
  let cancelled = false;
  const bad = new ReadableStream({ start(c) { c.enqueue(Buffer.alloc(4096)); }, cancel() { cancelled = true; } });
  await assert.rejects(inspectVideoStream(bad, 'Movie.mkv'), /blocked/);
  assert.equal(cancelled, true);
});

test('local opens inspect actual bytes again after replacement', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumex-safety-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'Movie.mp4');
  await fs.writeFile(file, mp4);
  await assertMediaSource(file, 'Movie.mp4');
  await fs.writeFile(file, 'MZ fake executable');
  await assert.rejects(assertMediaSource(file, 'Movie.mp4'), /blocked/);
  await assert.rejects(assertMediaSource('concat:evil', 'Movie.mp4'), /Unsupported/);
});

test('remote checks request a bounded range, reject redirects and block disguised downloads', async t => {
  let seenRange;
  const server = http.createServer((req, res) => {
    seenRange = req.headers.range;
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/movie.mp4' }); res.end(); return; }
    const body = req.url === '/movie.mp4' ? mp4 : Buffer.from('<html>install codec.exe</html>');
    res.writeHead(200, { 'Content-Length': body.length, 'Content-Disposition': 'attachment; filename="Movie.mp4"' });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await assertMediaSource(base + '/movie.mp4', 'Movie.mp4');
  assert.equal(seenRange, 'bytes=0-4095');
  await assert.rejects(assertMediaSource(base + '/redirect', 'Movie.mp4'));
  publicDownload(t);
  await assert.rejects(openUrlForRamPipe(`https://downloads.example:${server.address().port}/fake.mp4`, '', '', new AbortController().signal), /blocked/);
  await assert.rejects(openUrlForRamPipe('file:///etc/passwd', 'Movie.mp4', '', new AbortController().signal), /HTTP/);
});

test('probe protocols separate remote network streams from local disk', () => {
  assert.deepEqual(probeSafetyArgs('/tmp/Movie.mkv').slice(0, 2), ['-protocol_whitelist', 'file']);
  assert.deepEqual(probeSafetyArgs('http://127.0.0.1/movie').slice(0, 2), ['-protocol_whitelist', 'pipe,fd']);
  assert.ok(!probeSafetyArgs('/tmp/Movie.mkv')[3].includes('hls'));
});

test('stalled header checks time out and cancel the source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const checking = inspectVideoStream(body, 'Movie.mkv');
  t.mock.timers.tick(15000);
  await assert.rejects(checking, /timed out/);
  assert.equal(cancelled, true);
});

test('encoded output can start after 15 seconds and still validates and replays every byte', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let source;
  const body = new ReadableStream({ start(controller) { source = controller; } });
  const checking = inspectVideoStream(body, 'clean.mkv', undefined,
    { timeoutMs: ENCODED_HEADER_TIMEOUT_MS, stage: 'Deep Clean output' });
  t.mock.timers.tick(30_000);
  const payload = Buffer.concat([mkv, Buffer.alloc(8192, 7)]);
  source.enqueue(payload);
  source.close();
  const checked = await checking;
  assert.deepEqual(Buffer.from(await new Response(checked).arrayBuffer()), payload);
});

test('encoded output still times out and cancels with a stage-specific error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const checking = inspectVideoStream(body, 'clean.mkv', undefined,
    { timeoutMs: ENCODED_HEADER_TIMEOUT_MS, stage: 'GPU Deep Clean output' });
  t.mock.timers.tick(ENCODED_HEADER_TIMEOUT_MS);
  await assert.rejects(checking, /GPU Deep Clean output header check timed out/);
  assert.equal(cancelled, true);
});

test('a longer encoder startup allowance does not accept invalid headers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let source;
  const body = new ReadableStream({ start(controller) { source = controller; } });
  const checking = inspectVideoStream(body, 'clean.mkv', undefined,
    { timeoutMs: ENCODED_HEADER_TIMEOUT_MS, stage: 'Deep Clean output' });
  t.mock.timers.tick(30_000);
  source.enqueue(Buffer.from('<html>not an encoded movie</html>'));
  source.close();
  await assert.rejects(checking, /blocked/);
});

test('download redirects retain cookies only on the same origin and have a hop limit', async t => {
  publicDownload(t);
  const cookies = [];
  const destination = http.createServer((req, res) => {
    cookies.push(['destination', req.headers.cookie]);
    res.writeHead(200, { 'Content-Length': mp4.length }); res.end(mp4);
  });
  await new Promise(resolve => destination.listen(0, '127.0.0.1', resolve));
  const origin = http.createServer((req, res) => {
    cookies.push([req.url, req.headers.cookie]);
    res.writeHead(302, { Location: req.url === '/same' ? '/cross' : req.url === '/loop' ? '/loop' : `https://destination.example:${destination.address().port}/Movie.mp4` });
    res.end();
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const server of [origin, destination]) { server.closeAllConnections(); server.close(); } });
  const base = `https://origin.example:${origin.address().port}`;
  const result = await openUrlForRamPipe(base + '/same', 'Movie.mp4', 'session=secret', new AbortController().signal);
  assert.ok(result);
  await result.body.cancel();
  assert.deepEqual(cookies, [['/same', 'session=secret'], ['/cross', 'session=secret'], ['destination', undefined]]);
  assert.equal(await openUrlForRamPipe(base + '/loop', 'Movie.mp4', '', new AbortController().signal), null);
});

test('metadata probing rejects disguised files before spawn and kills excessive output', async t => {
  const Module = require('node:module');
  const { EventEmitter } = require('node:events');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumex-probe-safety-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'Movie.mp4');
  const spawns = [], kills = [];
  let excessive = false;
  const filename = path.resolve(__dirname, '../dist/main/media-probe.js');
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    './config': { getResolvedBins: () => ({ ffprobe: 'fixture-ffprobe' }) },
    './rclone': { setActiveProbesChecker() {} }, './store': {}, './cloud-sync': {},
    child_process: { spawn(bin, args, opts) {
      spawns.push({ bin, args, opts });
      const proc = new EventEmitter(); proc.stdout = new EventEmitter();
      proc.kill = signal => { kills.push(signal); return true; };
      queueMicrotask(() => {
        proc.stdout.emit('data', excessive ? Buffer.alloc(2 * 1024 * 1024 + 1) : Buffer.from('{"streams":[{"codec_type":"video","codec_name":"h264"}],"format":{"duration":"60"}}'));
        proc.emit('close', excessive ? 1 : 0);
      });
      return proc;
    } },
  };
  instance.require = request => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
  instance._compile(await fs.readFile(filename, 'utf8'), filename);
  const { runFfprobe, parseFfprobeData } = instance.exports;
  await fs.writeFile(file, 'MZ executable');
  assert.equal(await runFfprobe('fixture-ffprobe', file), null);
  assert.equal(spawns.length, 0);
  await fs.writeFile(file, mp4);
  assert.equal(parseFfprobeData(JSON.parse(await runFfprobe('fixture-ffprobe', file))).duration, 60);
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin' ? parseMacSandboxSpawn(spawns[0].bin, spawns[0].args) : undefined;
  const firstArgs = mac ? mac.workerArgs : windows ? spawns[0].args.slice(3) : spawns[0].args;
  if (windows) {
    assert.equal(path.basename(spawns[0].bin), 'LumexMediaSandbox.exe');
    assert.equal(typeof spawns[0].opts.stdio[0], 'number');
    assert.equal(firstArgs.at(-1), 'fd:');
  }
  if (process.platform === 'darwin') {
    assert.match(mac.profile, /\(deny network\*\)/);
    assert.equal(mac.bin, 'fixture-ffprobe');
    if (mac.form === 'launcher') assert.deepEqual(mac.limits, { '--mem-mib': '1536', '--cpu-sec': '120' });
  }
  assert.deepEqual(firstArgs.slice(0, 4), probeSafetyArgs(file, windows));
  excessive = true;
  assert.equal(await runFfprobe('fixture-ffprobe', file), null);
  assert.deepEqual(kills, ['SIGKILL']);
});
