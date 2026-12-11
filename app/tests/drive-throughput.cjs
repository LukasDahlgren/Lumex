const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const t = require('../dist/main/drive-throughput');

const MiB = 1024 * 1024;
beforeEach(() => { t.resetDriveThroughputSamples(); t.setDriveThroughputBusyCheck(() => false); });

test('no estimate until a sample is recorded', () => {
  assert.equal(t.getDriveThroughputEstimate(), null);
});

test('median of recent samples in bits per second', () => {
  const now = 1_000_000;
  // 64 MiB in 1, 2 and 8 s.
  for (const sec of [1, 2, 8]) assert.equal(t.recordDriveThroughputSample(64 * MiB, sec * 1000, now), true);
  const est = t.getDriveThroughputEstimate(now);
  assert.equal(est.samples, 3);
  assert.equal(est.bitsPerSecond, Math.round((64 * MiB * 8) / 2));
});

test('keeps only the last five samples', () => {
  for (let i = 0; i < 4; i++) t.recordDriveThroughputSample(64 * MiB, 64_000, 1);
  for (let i = 0; i < 5; i++) t.recordDriveThroughputSample(64 * MiB, 1000, 1);
  assert.equal(t.getDriveThroughputEstimate(1).bitsPerSecond, 64 * MiB * 8);
});

test('rejects small or instant fills', () => {
  assert.equal(t.recordDriveThroughputSample(t.MIN_SAMPLE_BYTES - 1, 1000), false);
  assert.equal(t.recordDriveThroughputSample(64 * MiB, 0), false);
  assert.equal(t.getDriveThroughputEstimate(), null);
});

test('drops samples taken while transfers share the link', () => {
  t.setDriveThroughputBusyCheck(() => true);
  assert.equal(t.recordDriveThroughputSample(64 * MiB, 1000), false);
  t.setDriveThroughputBusyCheck(() => { throw new Error('boom'); });
  assert.equal(t.recordDriveThroughputSample(64 * MiB, 1000), false);
  assert.equal(t.getDriveThroughputEstimate(), null);
});

test('samples expire', () => {
  t.recordDriveThroughputSample(64 * MiB, 1000, 0);
  assert.ok(t.getDriveThroughputEstimate(t.SAMPLE_TTL_MS));
  assert.equal(t.getDriveThroughputEstimate(t.SAMPLE_TTL_MS + 1), null);
});

test('accepts long partial fills from slow links', () => {
  // A 30 s timeout on an ~8 Mb/s link moves ~29 MiB; even 4 MiB over 8 s counts.
  assert.equal(t.recordDriveThroughputSample(t.MIN_PARTIAL_SAMPLE_BYTES, t.MIN_PARTIAL_SAMPLE_MS), true);
  assert.equal(t.recordDriveThroughputSample(t.MIN_PARTIAL_SAMPLE_BYTES, t.MIN_PARTIAL_SAMPLE_MS - 1), false);
  assert.equal(t.recordDriveThroughputSample(t.MIN_PARTIAL_SAMPLE_BYTES - 1, 30_000), false);
  assert.equal(t.getDriveThroughputEstimate().bitsPerSecond, Math.round((t.MIN_PARTIAL_SAMPLE_BYTES * 8 * 1000) / t.MIN_PARTIAL_SAMPLE_MS));
});
