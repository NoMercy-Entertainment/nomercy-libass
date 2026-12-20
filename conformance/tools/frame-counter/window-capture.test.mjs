import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeRefresh } from './window-capture.mjs';

test('refresh skips are bounded by the first and last observed ticks', () => {
  const ticks = [1, 16, 16, 48, 64, 80, 96, 112];
  const result = summarizeRefresh(ticks, [2, 2, 3, 6, 6, 7]);
  assert.deepEqual(result, { callbacks: ticks, observed: 4, skipped: 2, invalid: [], valid: true });
});

test('reject unreadable, impossible, reversed or frozen refresh counts', () => {
  const ticks = [1, 15, 33];
  const result = summarizeRefresh(ticks, [1, 3, -1, 0, 4, 2, NaN, 1.5]);
  assert.deepEqual(result.invalid, [2, 3, 4, 5, 6, 7]);
  assert.equal(result.valid, false);
  assert.equal(summarizeRefresh(ticks, [2, 2]).valid, false);
  assert.equal(summarizeRefresh(ticks, []).valid, false);
});

test('reject invalid callback timestamps and 16-bit overflow', () => {
  for (const ticks of [[2, 1], [1, Infinity], [-1, 1], Array(65536).fill(1)])
    assert.equal(summarizeRefresh(ticks, [1, 2]).valid, false);
});
