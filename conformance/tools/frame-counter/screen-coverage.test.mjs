import assert from 'node:assert/strict';
import test from 'node:test';
import { screenCoverage, windowCadence } from './screen-coverage.mjs';

const paints = [
  { request: 0, picture: 479 }, { request: 0, picture: 479 }, { request: 0, picture: 480 },
  { request: 1, picture: 1078 }, { request: 1, picture: 1079 },
  { request: 2, picture: 479 }, { request: 2, picture: 480 },
];

function samples(...codes) {
  return codes.map((code, index) => [index, 0, code, code, 0].map(String));
}

test('repeated samples cannot cover a lost visit or a missing clipped picture', () => {
  const full = screenCoverage(paints, samples(119, 120, 479, 479, 480, 1078, 1079, 479, 480));
  assert.equal(full.passed, true);
  assert.equal(full.expected, 6);
  assert.equal(full.matched, 6);
  const lost = screenCoverage(paints, samples(479, 480, 1079, 1079, 479, 479, 480));
  assert.equal(lost.passed, false);
  assert.deepEqual(lost.missed, [{ index: 3, request: 1, picture: 1078 }]);
  assert.equal(screenCoverage(paints, samples(479, 480, 1078, 1079)).passed, false);
});

test('rejects a stale return to a warm-up frame and a changed or unreadable overlay', () => {
  const stale = screenCoverage(paints, samples(119, 479, 480, 1078, 119, 1079, 479, 480));
  assert.equal(stale.passed, false);
  assert.deepEqual(stale.unexpected, [{ index: 4, picture: 119 }]);
  for (const overlay of ['1079', '-']) {
    const rows = samples(479, 480, 1078, 1079, 479, 480);
    rows[2][3] = overlay;
    assert.deepEqual(screenCoverage(paints, rows).invalid, [2]);
  }
  assert.equal(screenCoverage([], []).passed, false);
});

test('checks the live window clock, excluding only the paused preview and seek boundaries', () => {
  const rows = samples(479, 479, 480, 480, 1078, 1078, 1079, 479, 480);
  const times = [0, 40, 100, 150, 200, 247, 260, 302, 345];
  const check = () => screenCoverage(paints, rows, times);
  assert.equal(check().passed, true);
  times[6]++;
  assert.equal(check().passed, false);
  assert.deepEqual(check().late, [{ index: 4, request: 1, picture: 1079, gapMs: 61 }]);
  times[6]--;
  times[1] = 39;
  assert.equal(check().passed, false);
  times[1] = 0;
  assert.equal(check().clockValid, false);
  times.pop();
  assert.equal(check().passed, false);
});

test('a missing picture preserves only certain timing evidence and never passes', () => {
  const rows = samples(479, 480, 1079, 479, 480);
  const check = () => screenCoverage(paints, rows, [0, 100, 200, 300, 367]);
  const result = check();
  assert.equal(result.passed, false);
  assert.equal(result.late, null);
  assert.deepEqual(result.partial, { measured: 1, late: [{ index: 6, request: 2, picture: 480, gapMs: 67 }] });
  rows[1][3] = '-';
  assert.equal(check().partial, undefined);
});

test('never attributes ambiguous visits, or a gap spanning an unseen picture, to a single change', () => {
  const repeat = screenCoverage(paints, samples(479, 480), [0, 100]);
  assert.deepEqual(repeat.partial, { measured: 0, late: [] });
  const sequence = [600, 601, 602, 603].map(picture => ({ picture, request: 2 }));
  const rows = samples(600, 602, 603);
  const lost = screenCoverage(sequence, rows, [0, 90, 130]);
  assert.deepEqual(lost.partial, { measured: 1, late: [] });
  assert.equal(lost.passed, false);
  assert.equal(screenCoverage(sequence, rows, [0, 0, 130]).partial, undefined);
  assert.equal(screenCoverage(sequence, samples(600, 607, 603), [0, 40, 80]).partial, undefined);
});

test('window spans use the last read of the old picture without excusing a late change', () => {
  const sequence = [600, 601, 602].map(picture => ({ picture, request: 1 }));
  const probe = { starts: [1, 58, 64, 127, 131], codes: [10, 12, 13, 16, 17] };
  const rows = samples(600, 600, 601, 601, 602);
  const check = () => screenCoverage(sequence, rows, [2, 60, 65, 128, 132], probe);
  const result = check();
  assert.equal(result.passed, false);
  assert.deepEqual(result.late, [
    { ...sequence[1], index: 1, gapMs: 63, from: 0, to: 2, observedSpanMs: 56, refreshSteps: 3 },
    { ...sequence[2], index: 2, gapMs: 67, from: 2, to: 4, observedSpanMs: 62, refreshSteps: 4 },
  ]);
  for (const bad of [1, 61, NaN]) {
    probe.starts[1] = bad;
    assert.equal(check().clockValid, false);
    assert.equal(check().late, null);
  }
  probe.starts.pop();
  assert.equal(check().passed, false);
});

test('one sighting gives no minimum span even with unambiguous partial coverage', () => {
  const sequence = [600, 601, 602].map(picture => ({ picture, request: 1 }));
  const result = screenCoverage(sequence, samples(601, 602), [2, 66], { starts: [0, 64], codes: [7, 9] });
  assert.equal(result.passed, false);
  assert.deepEqual(result.partial.late, [
    { ...sequence[2], index: 2, gapMs: 64, from: 0, to: 1, observedSpanMs: 0, refreshSteps: 2 },
  ]);
});

function cadence(numbers, times, targets = [20, 20, 45]) {
  const rows = numbers.map((n, i) => [String(i), '0', String(n), '0', String(-n)]);
  const probe = { starts: times.map(t => t - 1), codes: numbers.map((_, i) => i + 1) };
  return windowCadence(targets, rows, times, probe);
}

test('compare visible video without using a subtitle or presenter as the time reference', () => {
  const c = cadence([119, 479, 479, 480, 481, 479, 480, 1079, 1080],
    [1, 200, 500, 600, 660, 850, 895, 1100, 1150]);
  assert.ok(c.valid);
  assert.equal(c.intervals, 3);
  assert.equal(c.exact, 2);
  assert.equal(c.longestSampleMs, 300);
  assert.deepEqual(c.first, [479, 479, 1079]);
  assert.deepEqual(c.late, []);
  assert.deepEqual(c.skipped, []);
});

test('record late displays and missing pictures even with a complete seek sequence', () => {
  const c = cadence([479, 480, 480, 481, 479, 481, 1078, 1079],
    [1, 300, 367, 375, 700, 742, 1000, 1061]);
  assert.ok(c.valid);
  assert.equal(c.intervals, 3);
  assert.deepEqual(c.late.map(x => [x.request, x.gapMs, x.observedSpanMs]), [[0, 75, 66], [2, 61, 0]]);
  assert.deepEqual(c.skipped, [{ request: 1, from: 479, to: 481 }]);
});

test('reject an ambiguous native sequence, clock, counter, or missing visit', () => {
  const v = [479, 480, 481, 479, 480, 1078, 1079];
  const t = [1, 300, 340, 650, 694, 900, 946];
  for (const bad of [[], v.slice(3), v.slice(0, -1), v.with(3, -1), v.with(3, 482),
    v.with(4, 119), v.with(5, 1080), v.with(4, 478), v.with(2, 480)])
    assert.equal(cadence(bad, t.slice(0, bad.length)).valid, false);
  for (const times of [t.slice(1), t.with(1, NaN), t.with(3, 339), t.with(2, 300)])
    assert.equal(cadence(v, times).valid, false);
});
