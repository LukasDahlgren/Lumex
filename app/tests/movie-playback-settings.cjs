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
    settings.saveMoviePlaybackSettings('movie-a', { picture: { brightness: 3, contrast: 0, gamma: 10, saturation: -5 } });
    assert.deepEqual(settings.readMoviePlaybackSettings('movie-a').picture, { brightness: 3, contrast: 0, gamma: 10, saturation: -5 });
    // A partial picture fills in neutral values; out-of-range and fractional values are dropped.
    assert.deepEqual(settings.validMovieSettings({ picture: { gamma: 12, contrast: 101, saturation: 1.5 } }).picture,
      { brightness: 0, contrast: 0, gamma: 12, saturation: 0 });
    assert.deepEqual(settings.validMovieSettings({ picture: { gamma: '5' } }), {});
    assert.deepEqual(settings.validMovieSettings({ picture: [1, 2] }), {});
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

test('subtitle position is one remembered placement for every movie', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-position-'));
  const original = Module._load;
  Module._load = function(name, parent, ...args) {
    if (name === './config' && parent.filename.endsWith('subtitle-position.js')) return { getDataDir: () => dir };
    return original.call(this, name, parent, ...args);
  };
  const file = require.resolve('../dist/main/subtitle-position');
  try {
    let position = require(file);
    assert.equal(position.readSubtitlePosition(), undefined);
    position.saveSubtitlePosition(72.4);
    // Out-of-range values (below the slider, or past mpv's bottom edge) are ignored.
    position.saveSubtitlePosition(5);
    position.saveSubtitlePosition(130);
    position.saveSubtitlePosition(Number.NaN);
    delete require.cache[file];
    position = require(file);
    assert.equal(position.readSubtitlePosition(), 72);
    fs.writeFileSync(path.join(dir, 'subtitle-position.json'), '"high"');
    delete require.cache[file];
    position = require(file);
    assert.equal(position.readSubtitlePosition(), undefined);
  } finally {
    Module._load = original;
    delete require.cache[file];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
