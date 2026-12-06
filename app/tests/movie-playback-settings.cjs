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
  } finally {
    Module._load = original;
    delete require.cache[file];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
