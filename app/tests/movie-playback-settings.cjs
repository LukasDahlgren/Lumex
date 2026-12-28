const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
test('movie preferences survive reload, merge changes and stay isolated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-settings-'));
  const original = Module._load;
  Module._load = function(name, parent, ...args) {
    if (name === './config' && parent.filename.endsWith('movie-playback-settings.js')) return { getDataDir: () => dir };
    return original.call(this, name, parent, ...args);
  };
  const file = require.resolve('../dist/main/movie-playback-settings');
  try {
    let settings = require(file);
    fs.writeFileSync(path.join(dir, 'movie-playback-settings.json'), JSON.stringify({
      'movie-a': { audioTrack: '2', subtitleTrack: 'no', subScale: 1.5, subBrightness: 80 },
    }));
    settings.saveMoviePlaybackSettings('movie-b', { subtitleTrack: '3' });
    settings.saveMoviePlaybackSettings('movie-a', { subScale: 2 });
    delete require.cache[file];
    settings = require(file);
    assert.deepEqual(settings.readMoviePlaybackSettings('movie-a'), { subtitleTrack: 'no', subScale: 2, subBrightness: 80 });
    assert.deepEqual(settings.readMoviePlaybackSettings('movie-b'), { subtitleTrack: '3' });
    assert.deepEqual(settings.readMoviePlaybackSettings('new-movie'), {});
    assert.deepEqual(settings.validMovieSettings({ audioTrack: '2', subScale: Infinity, subBrightness: -1 }), {});
    // Settings saved before the picture sliders were removed still load, without them.
    assert.deepEqual(settings.validMovieSettings({ subScale: 2, picture: { brightness: 3, gamma: 10 } }), { subScale: 2 });
  } finally {
    Module._load = original;
    delete require.cache[file];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop subtitle appearance persists and validates size, color and background', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-appearance-'));
  const original = Module._load;
  const file = require.resolve('../dist/main/subtitle-appearance');
  Module._load = function (name, parent, ...args) {
    if (name === './config' && parent.filename === file) return { getDataDir: () => dir };
    return original.call(this, name, parent, ...args);
  };
  try {
    const { parseSubtitleAppearance, readSubtitleAppearance, saveSubtitleAppearance } = require(file);
    const appearance = { scale: 1.5, yellow: true, background: true };
    assert.equal(readSubtitleAppearance(), undefined);
    assert.deepEqual(parseSubtitleAppearance(appearance), appearance);
    assert.equal(parseSubtitleAppearance({ ...appearance, scale: Infinity }), undefined);
    assert.equal(parseSubtitleAppearance({ ...appearance, background: "false" }), undefined);
    saveSubtitleAppearance(appearance);
    assert.deepEqual(readSubtitleAppearance(), appearance);
    const reset = { scale: 1, yellow: false, background: false };
    saveSubtitleAppearance(reset);
    assert.deepEqual(readSubtitleAppearance(), reset);
  } finally {
    Module._load = original;
    delete require.cache[file];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subtitle position is remembered per movie', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-position-'));
  const original = Module._load;
  Module._load = function(name, parent, ...args) {
    if (name === './config' && parent.filename.endsWith('movie-playback-settings.js')) return { getDataDir: () => dir };
    return original.call(this, name, parent, ...args);
  };
  const file = require.resolve('../dist/main/movie-playback-settings');
  try {
    let settings = require(file);
    settings.saveMoviePlaybackSettings('movie-a', { subPos: 72 });
    settings.saveMoviePlaybackSettings('movie-b', { subScale: 1.2 });
    delete require.cache[file];
    settings = require(file);
    assert.equal(settings.readMoviePlaybackSettings('movie-a').subPos, 72);
    assert.equal(settings.readMoviePlaybackSettings('movie-b').subPos, undefined);
    // Below the slider's range or past mpv's bottom edge is dropped.
    for (const subPos of [5, 130, Number.NaN, '80']) {
      assert.equal(settings.validMovieSettings({ subPos }).subPos, undefined, String(subPos));
    }
  } finally {
    Module._load = original;
    delete require.cache[file];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('track names follow the track, not its id, and reach open players', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-names-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = require('../dist/main/config');
  const getDataDir = config.getDataDir;
  config.getDataDir = () => dir;
  t.after(() => { config.getDataDir = getDataDir; });
  const events = require('../dist/main/sync-events');
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => events.setSyncSink(null));
  const settings = require('../dist/main/movie-playback-settings');
  const changed = [];
  t.after(settings.onTrackNamesChange((movie) => changed.push(movie)));
  const names = (movie, tracks) => settings.resolveTrackNames(tracks, settings.readMoviePlaybackSettings(movie).trackNames);

  const tracks = [
    { id: 1, type: 'audio', lang: 'eng', codec: 'eac3' },
    { id: 2, type: 'audio', lang: 'eng', codec: 'eac3' },
    { id: 1, type: 'sub', codec: 'subrip' },
    { id: 2, type: 'sub', external: true, title: 'English', externalName: 'Movie.en.srt' },
    { id: 3, type: 'sub', external: true, title: 'dropped in' },
  ];
  settings.saveTrackName('Movie.mkv', tracks, 'audio', '2', '  Director\n commentary ');
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '1', 'Swedish');
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '2', 'English (sidecar)');
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '3', 'No stable identity');
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '9', 'Missing');
  assert.deepEqual(names('Movie.mkv', tracks), [
    { type: 'audio', id: 2, name: 'Director commentary' },
    { type: 'sub', id: 1, name: 'Swedish' },
    { type: 'sub', id: 2, name: 'English (sidecar)' },
  ]);
  assert.deepEqual(names('Other.mkv', tracks), []);
  assert.deepEqual(changed, ['Movie.mkv', 'Movie.mkv', 'Movie.mkv']);
  assert.deepEqual([...new Set(sent.map((op) => op.endpoint))], ['/api/playback-settings/track-names']);
  assert.equal(sent[0].payload.path, 'Movie.mkv');
  assert.equal(sent[0].payload.name, 'Director commentary');

  // A new track ahead of the others shifts the ids; "und" is no language at all.
  const shifted = [{ id: 1, type: 'sub', lang: 'fin', codec: 'subrip' }, { id: 2, type: 'sub', lang: 'und', codec: 'subrip' }];
  assert.deepEqual(names('Movie.mkv', shifted), [{ type: 'sub', id: 2, name: 'Swedish' }]);

  // Saving the same name does nothing; an empty one gives the track its own label back.
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '1', 'Swedish');
  assert.equal(sent.length, 3);
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '1', '');
  assert.deepEqual(names('Movie.mkv', shifted), []);
  assert.equal(sent.at(-1).payload.name, '');

  // Other settings of the movie leave the names alone.
  settings.saveMoviePlaybackSettings('Movie.mkv', { subPos: 80 });
  assert.equal(names('Movie.mkv', tracks).length, 2);
  assert.equal(settings.cleanTrackName('x'.repeat(200)).length, 80);
  assert.equal(settings.cleanTrackName('x'.repeat(79) + '😀'), 'x'.repeat(79));
});

test('a name given before a clean titled the track is still found, and can be removed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-names-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = require('../dist/main/config');
  const getDataDir = config.getDataDir;
  config.getDataDir = () => dir;
  t.after(() => { config.getDataDir = getDataDir; });
  const settings = require('../dist/main/movie-playback-settings');
  const movie = 'Cleaned names.mkv';
  const track = (title) => [{ type: 'audio', id: 1, lang: 'eng', codec: 'ac3', ...(title ? { title } : {}) }];
  const shown = (tracks) => settings.resolveTrackNames(tracks, settings.readMoviePlaybackSettings(movie).trackNames);
  settings.saveTrackName(movie, track(), 'audio', '1', 'Living room');
  const cleaned = track('English · AC3 5.1');
  assert.deepEqual(shown(cleaned), [{ type: 'audio', id: 1, name: 'Living room' }]);
  assert.deepEqual(shown(track('Commentary')), []);
  settings.saveTrackName(movie, cleaned, 'audio', '1', '');
  assert.deepEqual(shown(cleaned), []);
});

test('synced track names merge per track, newest first, without echo', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-names-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = require('../dist/main/config');
  const getDataDir = config.getDataDir;
  config.getDataDir = () => dir;
  t.after(() => { config.getDataDir = getDataDir; });
  const events = require('../dist/main/sync-events');
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push(payload));
  t.after(() => events.setSyncSink(null));
  const settings = require('../dist/main/movie-playback-settings');
  const tracks = [{ id: 1, type: 'audio', lang: 'eng' }, { id: 1, type: 'sub' }];
  const names = (movie) => settings.resolveTrackNames(tracks, settings.readMoviePlaybackSettings(movie).trackNames).map((n) => n.name);

  settings.saveTrackName('Movie.mkv', tracks, 'sub', '1', 'Mine');
  settings.saveTrackName('@local/Movie.mkv', tracks, 'sub', '1', 'Local');
  const [{ path: _path, ...mine }] = sent;
  assert.deepEqual(sent.map((payload) => payload.path), ['Movie.mkv'], '@local/ names stay on this computer');

  const at = (ms) => new Date(Date.parse(mine.updatedAt) + ms).toISOString().replace('Z', '+00:00');
  settings.applySyncedTrackNames({ 'Movie.mkv': [{ ...mine, name: 'Older', updatedAt: at(-1) }] });
  assert.deepEqual(names('Movie.mkv'), ['Mine']);
  settings.applySyncedTrackNames({ 'Movie.mkv': [{ ...mine, name: 'Newer', updatedAt: at(1) }], '@local/Movie.mkv': [{ ...mine, name: 'x', updatedAt: at(9) }] });
  assert.deepEqual(names('Movie.mkv'), ['Newer']);
  assert.deepEqual(names('@local/Movie.mkv'), ['Local']);
  settings.applySyncedTrackNames({ 'Movie.mkv': [{ ...mine, name: '', updatedAt: at(2) }, { ...mine, key: 'bad' }], 'Bad.mkv': 'junk' });
  assert.deepEqual(names('Movie.mkv'), []);
  assert.equal(sent.length, 1, 'applying synced names must not echo back to the server');

  // A rename here still wins over one from a computer whose clock is ahead.
  settings.applySyncedTrackNames({ 'Movie.mkv': [{ ...mine, name: 'Future', updatedAt: at(3_600_000) }] });
  settings.saveTrackName('Movie.mkv', tracks, 'sub', '1', 'Latest');
  assert.ok(Date.parse(sent.at(-1).updatedAt) > Date.parse(mine.updatedAt) + 3_600_000);

  sent.length = 0;
  settings.queueAllTrackNames();
  assert.deepEqual(sent.map(({ path, name }) => [path, name]), [['Movie.mkv', 'Latest']]);
});
