import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeResume } from './resume-counter.mjs';

function series(suppress = false) {
  const paints = Array.from({ length: 144 }, (_, i) => ({
    elapsed: (i + 1) * 1001 / 24,
    mediaTimeMs: (120 + i) * 1001 / 24,
    picture: 120 + i,
    subtitle: 120 + i,
  }));
  return { start: 5, end: 11, paints, suppress, drops: 0, errors: [],
    delivered: suppress ? 0 : 139, suppressed: suppress ? 139 : 0 };
}

test('counts distinct pictures independently of matching submissions', () => {
  const run = series();
  run.paints.splice(1, 0, { ...run.paints[0], elapsed: 71 });
  assert.equal(summarizeResume(run).passed, true);
  run.paints.pop();
  const result = summarizeResume(run);
  assert.equal(result.matching, 144);
  assert.deepEqual(result.missing, [263]);
  assert.equal(result.passed, false);
});

test('a redraw cannot hide a late transition or a late first frame', () => {
  const run = series();
  run.paints[0].elapsed = 61;
  run.paints[1].elapsed = 122;
  run.paints.splice(1, 0, { ...run.paints[0], elapsed: 90 });
  assert.equal(summarizeResume(run).over60, 2);
  assert.equal(summarizeResume(run).passed, false);
});

test('requires a valid time, both counters and increasing picture order', () => {
  for (const fields of [{ mediaTimeMs: 42 }, { subtitle: 0 }, { subtitle: 119 }, { picture: -1, subtitle: -1 }]) {
    const run = series();
    Object.assign(run.paints[0], fields);
    assert.equal(summarizeResume(run).matching, 143);
    assert.equal(summarizeResume(run).passed, false);
  }
  const run = series();
  run.paints.splice(2, 0, { ...run.paints[0], elapsed: 86 });
  assert.equal(summarizeResume(run).outOfOrder, 1);
  assert.equal(summarizeResume(run).passed, false);
});

test('requires active playback, complete suppression when requested, no drops and no page errors', () => {
  assert.equal(summarizeResume(series(true)).passed, true);
  for (const change of [{ end: 5 }, { suppressed: 0 }, { delivered: 1 }, { drops: 1 }, { errors: ['page error'] }])
    assert.equal(summarizeResume({ ...series(true), ...change }).passed, false);
  assert.equal(summarizeResume({ ...series(), delivered: 0 }).passed, false);
});
