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
  return { start: 5, end: 11, wallMs: 6040, paints, suppress, drops: 0, errors: [],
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

test('requires six seconds of media and bounds the wall clock independently', () => {
  const run = series();
  assert.equal(summarizeResume(run).complete, true);
  for (const change of [{ end: 10.999 }, { end: 11.2 }, { wallMs: 6200 }, { wallMs: 5900 }, { wallMs: NaN }]) {
    const result = summarizeResume({ ...run, ...change });
    assert.equal(result.complete, false);
    assert.equal(result.passed, false);
  }
  run.paints.at(-1).elapsed += 25;
  const late = summarizeResume(run);
  assert.equal(late.complete, true);
  assert.equal(late.passed, false);
});

test('a redraw cannot hide a late transition or a late first frame', () => {
  const run = series();
  run.paints[0].elapsed = 61;
  run.paints[1].elapsed = 122;
  run.paints.splice(1, 0, { ...run.paints[0], elapsed: 90 });
  const { over60, lateTransitions } = summarizeResume(run);
  assert.equal(over60, 2);
  assert.deepEqual(lateTransitions, [
    { from: 119, to: 120, gapMs: 61, paintIndex: 0 },
    { from: 120, to: 121, gapMs: 61, paintIndex: 2 },
  ]);
  assert.equal(summarizeResume(run).passed, false);
});

test('rejects unusable timestamps even on duplicate paints', () => {
  for (const elapsed of [undefined, null, NaN, Infinity, -1, 25]) {
    const run = series();
    run.paints.splice(1, 0, { ...run.paints[0], elapsed });
    assert.equal(summarizeResume(run).passed, false);
  }
  const run = series();
  run.paints[0].elapsed = NaN;
  assert.equal(summarizeResume(run).passed, false);
});

test('accepts a gap of exactly 60 ms', () => {
  const run = series();
  run.paints[0].elapsed = 60;
  assert.equal(summarizeResume(run).passed, true);
});

test('separates slow pixel readback from late rendering and keeps both limits', () => {
  const run = series();
  for (const p of run.paints) p.committed = p.elapsed - 6;
  Object.assign(run.paints[0], { committed: 30, elapsed: 36 });
  Object.assign(run.paints[1], { committed: 87, elapsed: 109 });
  const slowRead = summarizeResume(run);
  assert.equal(slowRead.passed, false);
  assert.equal(slowRead.longestMs, 73);
  assert.equal(slowRead.longestCommitMs, 57);
  assert.equal(slowRead.longestReadbackMs, 22);
  assert.deepEqual(slowRead.lateCommits, []);

  Object.assign(run.paints[0], { committed: 23, elapsed: 40 });
  Object.assign(run.paints[1], { committed: 87, elapsed: 90 });
  const slowDraw = summarizeResume(run);
  assert.equal(slowDraw.over60, 0);
  assert.equal(slowDraw.passed, false);
  assert.deepEqual(slowDraw.lateCommits, [{ from: 120, to: 121, gapMs: 64, paintIndex: 1 }]);
});

test('rejects incomplete or impossible commit timestamps', () => {
  for (const committed of [undefined, null, NaN, 30, 100]) {
    const run = series();
    for (const p of run.paints) p.committed = p.elapsed;
    run.paints[1].committed = committed;
    assert.equal(summarizeResume(run).passed, false);
  }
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
