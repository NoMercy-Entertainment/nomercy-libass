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

test('allows tied commits on either side of a callback and rejects impossible ordering', () => {
  const ticks = [1, 16, 16, 30];
  const check = paints => summarizeRefresh(ticks, [1, 2, 4], paints);
  assert.equal(check([]).valid, false);
  const ties = [1, 2, 3].map(refresh => ({ refresh, at: 16 }));
  assert.equal(check([{ at: 0, refresh: 0 }, ...ties, { at: 31, refresh: 4 }]).valid, true);
  assert.deepEqual(check([ties[2], ties[1]]).invalidPaints, [1]);
  for (const paint of [{ refresh: 2, at: 17 }, { refresh: 3, at: 15 }, { refresh: 5, at: 33 },
    { refresh: -1, at: 0 }, { refresh: 1.5, at: 16 }, { at: 16 }, { refresh: 1, at: NaN }]) {
    const result = check([paint]);
    assert.equal(result.valid, false);
    assert.deepEqual(result.invalidPaints, [0]);
  }
});

test('reject invalid callback timestamps and 16-bit overflow', () => {
  for (const ticks of [[2, 1], [1, Infinity], [-1, 1], Array(65536).fill(1)])
    assert.equal(summarizeRefresh(ticks, [1, 2]).valid, false);
});
