const { test } = require('node:test');
const assert = require('node:assert/strict');
const { StreamErrors } = require('../dist/main/stream-errors');
test('quota errors survive split log chunks and remain scoped to the movie', () => {
  const errors = new StreamErrors();
  const line = JSON.stringify({level:'error', object:'Movie.mkv', msg:'googleapi: Error 403: downloadQuotaExceeded'});
  errors.push(line.slice(0,30)); errors.push(line.slice(30)+'\n');
  assert.match(errors.message('Movie.mkv',404), /download quota/);
  assert.doesNotMatch(errors.message('Other.mkv',404), /download quota/);
});
test('rate limits and unknown failures have distinct messages without raw logs', () => {
  const errors = new StreamErrors();
  errors.push('Movie.mkv: userRateLimitExceeded private diagnostic\n');
  assert.match(errors.message('Movie.mkv',404), /limiting requests/);
  assert.doesNotMatch(errors.message('Movie.mkv',404), /private diagnostic/);
  assert.match(errors.message('Other.mkv',404), /HTTP 404/);
});

test('rclone direct serving logs the cause of an HTTP 404 at debug level', () => {
  const errors = new StreamErrors();
  errors.push(JSON.stringify({ level: 'debug', object: 'Movie.mkv', msg: 'Get request open error: googleapi: Error 403: downloadQuotaExceeded' }) + '\n');
  errors.push(JSON.stringify({ level: 'debug', object: 'Backup.mkv', msg: 'Get request open error: unexpected EOF' }) + '\n');
  assert.equal(errors.reason('Movie.mkv'), 'drive-quota');
  assert.equal(errors.reason('Backup.mkv'), 'open-failed');
});
