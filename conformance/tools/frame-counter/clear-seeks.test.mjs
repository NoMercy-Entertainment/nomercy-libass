import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSeekDuration, episodeCoverage, nativeControlResult, summarizeDelivery, summarizeSeeks, summarizePreviews } from './clear-seeks.mjs';

test('requires each episode picture independently on the canvas and in the window', () => {
  const paints = Array.from({ length: 1078 }, (_, i) => ({ request: 1, picture: 2784 + i, subtitle: 2784 + i }));
  const rows = paints.map(({ picture }, i) => [String(i), '0', String(picture), String(picture), '0']);
  assert.ok(episodeCoverage(paints, rows).passed);
  paints.at(-1).request = 0;
  paints[2868 - 2784].subtitle--;
  rows[2907 - 2784][4] = '1';
  const result = episodeCoverage(paints, rows);
  assert.equal(result.passed, false);
  assert.deepEqual(result.scene, { expected: 1078, missingPaints: [2868, 3861], missingWindow: [2907] });
  assert.deepEqual(result.sign, { expected: 69, missingPaints: [2868], missingWindow: [2907] });
});

test('rejects targets the browser would clamp to the end of the fixture', () => {
  const targets = [20, 8, 25, 11, 45, 19, 7, 30, 20, 45, 12];
  assert.throws(() => checkSeekDuration(25.025, targets), /25\.025 s.*45 s/);
  assert.throws(() => checkSeekDuration(45, targets), /45 s/);
  assert.doesNotThrow(() => checkSeekDuration(60.018, targets));
});

test('requires a finite duration and time to play beyond the final target', () => {
  for (const duration of [NaN, Infinity, 20.5])
    assert.throws(() => checkSeekDuration(duration, [8, 20]));
  assert.doesNotThrow(() => checkSeekDuration(20.51, [8, 20]));
});

function run() {
  const targets = [20, 45, 20];
  const events = fn => targets.map((target, request) => ({ request, ...fn(target, request * 350) }));
  const requests = events((target, at) => ({ target, at }));
  const starts = events((seconds, at) => ({ seconds, at: at + 1 }));
  const seeks = events((seconds, at) => ({ seconds, at: at + 300 }));
  const paints = events((seconds, at) => ({ mediaTimeMs: seconds * 1000 - 20, at: at + 315, seeking: false }));
  return { requests, starts, seeks, paints, targets };
}

test('requires a new paired submission on each visit to the same position', () => {
  const trial = run();
  assert.equal(summarizeSeeks(trial, trial.targets).confirmed, true);
  trial.paints.pop();
  const result = summarizeSeeks(trial, trial.targets);
  assert.equal(result.confirmed, false);
  assert.equal(result.onTarget, 3);
  assert.equal(result.submitted, 2);
  assert.equal(result.observations[2].firstPaintMs, null);
});

test('rejects a completion after the next request even with the right number of events', () => {
  const trial = run();
  trial.seeks[0] = { request: 1, at: 353, seconds: 45 };
  const result = summarizeSeeks(trial, trial.targets);
  assert.equal(result.completed, 3);
  assert.equal(result.confirmed, false);
  assert.deepEqual(result.observations.map(x => x.onTarget), [false, false, true]);
});

for (const list of ['starts', 'seeks']) {
  test('a missing event in ' + list + ' leaves subsequent requests measurable', () => {
    const trial = run();
    trial[list].splice(1, 1);
    const result = summarizeSeeks(trial, trial.targets);
    assert.deepEqual(result.observations.map(x => x.onTarget), [true, false, true]);
    assert.equal(result.onTarget, 2);
    assert.equal(result.confirmed, false);
  });

  test('rejects reordered ' + list + ' even when each visit has matching timestamps', () => {
    const trial = run();
    trial[list].reverse();
    const result = summarizeSeeks(trial, trial.targets);
    assert.equal(result.ordered, false);
    assert.equal(result.confirmed, false);
  });
}

test('requires sequence evidence for a paint tied with the next seek on the Firefox clock', () => {
  const trial = run();
  const paint = trial.paints[0];
  paint.at = trial.requests[1].at;
  const confirmed = () => summarizeSeeks(trial, trial.targets).confirmed;
  assert.equal(confirmed(), false);
  trial.requests[0].sequence = 10;
  trial.requests[1].sequence = 14;
  for (const sequence of [undefined, NaN, 9, 10, 14, 15]) {
    paint.sequence = sequence;
    assert.equal(confirmed(), false);
  }
  paint.sequence = 13;
  assert.equal(confirmed(), true);
  paint.at++;
  assert.equal(confirmed(), false);
});

test('rejects a stale first submission even if a later one is on time', () => {
  const trial = run();
  trial.paints.unshift({ request: 0, at: 304, mediaTimeMs: 5300, seeking: false });
  const result = summarizeSeeks(trial, trial.targets);
  assert.equal(result.confirmed, false);
  assert.equal(result.observations[0].firstMediaTimeMs, 5300);
});

for (const reason of ['before', 'after', 'clock', 'missing', 'seeking', 'timestamp', 'wrong']) {
  test('rejects invalid seek evidence (' + reason + ')', () => {
    const trial = run();
    switch (reason) {
      case 'before': trial.paints[0].at = 0; break;
      case 'after': trial.paints[0].at = 350; break;
      case 'clock': trial.seeks[0].seconds += 0.5; break;
      case 'missing': trial.starts.splice(1, 1); break;
      case 'seeking': trial.paints[0].seeking = true; break;
      case 'timestamp': trial.paints[0].mediaTimeMs = NaN; break;
      case 'wrong': trial.requests[0].target = 45; break;
    }
    assert.equal(summarizeSeeks(trial, trial.targets).confirmed, false);
  });
}

for (const mode of ['valid', 'previous', 'blank', 'wrong time', 'unreadable', 'lost capture', 'late capture']) {
  test('checks every clipped composite before a later correction (' + mode + ')', () => {
    const trial = run();
    trial.events = trial.paints.map(p => ({ type: 'capture', request: p.request, at: p.at - 1, format: 'BGRA' }));
    trial.paints.forEach((p, index) => {
      const code = Math.round(p.mediaTimeMs * 24 / 1001);
      Object.assign(p, { picture: code, subtitle: code, captureIndex: index });
    });
    const first = { ...trial.paints[1] };
    trial.paints.splice(1, 0, first);
    switch (mode) {
      case 'previous': first.picture++; break;
      case 'blank': first.subtitle = 0; break;
      case 'wrong time': first.mediaTimeMs += 42; break;
      case 'unreadable': first.picture = first.subtitle = -1; break;
      case 'lost capture': delete first.captureIndex; break;
      case 'late capture': trial.events[1].at += 2; break;
    }
    const result = summarizeSeeks(trial, trial.targets, true);
    assert.equal(result.confirmed, mode === 'valid');
    assert.equal(result.checkedPaints, 4);
    assert.deepEqual(result.failedPaints, mode === 'valid' ? [] : mode === 'late capture' ? [1, 2] : [1]);
    assert.equal(summarizeSeeks(trial, trial.targets).confirmed, true);
  });
}

test('checks movie PTS against the source edit and packet without shifting the RGB clock', () => {
  const trial = run();
  trial.events = trial.paints.map((p, index) => {
    const picture = Math.round(p.mediaTimeMs * 24 / 1001);
    const mediaTimeMs = picture * 1001 / 24 + (index ? 83 : 0);
    Object.assign(p, { picture, subtitle: picture, mediaTimeMs, captureIndex: index });
    return { type: 'capture', request: p.request, at: p.at, format: index ? 'NV12' : 'BGRA',
      timestamp: index ? Math.round(mediaTimeMs * 1000) : 20 };
  });
  assert.equal(summarizeSeeks(trial, trial.targets, true, 83).confirmed, true);
  assert.deepEqual(summarizeSeeks(trial, trial.targets, true, 0).failedPaints, [1, 2]);
  trial.events[1].timestamp += 41708;
  assert.deepEqual(summarizeSeeks(trial, trial.targets, true, 83).failedPaints, [1]);
});

test('checks gaps after a paused seek without counting its intentional hold', () => {
  const paints = [
    { request: 0, at: 0, picture: 480 },
    { request: 0, at: 350, picture: 481 },
    { request: 0, at: 410, picture: 482 },
    { request: 1, at: 510, picture: 197 },
    { request: 1, at: 560, picture: 197 },
    { request: 1, at: 570, picture: 198 },
  ];
  const check = () => summarizeDelivery({ paints, resumedAt: 300, drops: 0 });
  assert.equal(check().intervals, 3);
  assert.equal(summarizeDelivery({ paints, drops: 0, resumedAt: 289 }).passed, false);
  assert.equal(summarizeDelivery({ paints, drops: 0 }).passed, false);
  assert.equal(check().passed, true);
  assert.equal(summarizeDelivery({ paints, resumedAt: 300, drops: 1 }).passed, false);
  assert.equal(summarizeDelivery({ paints, resumedAt: 300 }).passed, false);
  paints[5].at++;
  assert.equal(check().passed, false);
  assert.deepEqual(check().late, [{ request: 1, index: 5, from: 197, to: 198, gapMs: 61 }]);
  paints[5].at--;
  paints[5].picture++;
  assert.equal(check().skipped.length, 1);
  assert.equal(check().passed, false);
  paints[5].picture = 196;
  assert.equal(check().reversed.length, 1);
  assert.equal(check().passed, false);
  paints[5].picture = 198;
  paints[5].at = NaN;
  assert.equal(check().passed, false);
});

test('refuses to infer continuous delivery from isolated matching seek previews', () => {
  const paints = [0, 1, 2].map(request => ({ request, at: request * 350, picture: 120 }));
  assert.equal(summarizeDelivery({ paints, resumedAt: 300, drops: 0 }).passed, false);
});

function previews(picture, seconds, format = 'NV12', target = 8) {
  const requests = [{ target }];
  const events = [{ type: 'capture', request: 0, format, seconds }];
  const first = { picture, request: 0, captureIndex: 0 };
  return summarizePreviews({ requests, events, paints: [first, { ...first, picture: 189 }] }, 83);
}

test('flags early first pictures even when the subsequent delivery is continuous', () => {
  const early = previews(190, 8.0003);
  assert.equal(early.passed, false);
  assert.equal(early.exact, 0);
  assert.equal(early.changes[0].expected, 189);
  assert.equal(early.changes[0].observed, 190);
  assert.equal(previews(189, 8.0003).passed, true);
  assert.equal(previews(188, 8.0003).passed, false);
  assert.equal(previews(191, 8.0003).passed, false);
  assert.equal(previews(190, undefined).passed, false);
});

test('reports every clipped tail, including an immediate successor inside the upload margin', () => {
  const short = previews(1077, 45.0002, 'I420', 45);
  assert.equal(short.passed, true);
  assert.equal(short.exact, 0);
  assert.equal(short.changes.length, 1);
  assert.equal(short.changes[0].expected, 1076);
  assert.equal(previews(190, 8.004).passed, true);
  assert.equal(previews(190, 8.003).passed, false);
  assert.equal(previews(191, 8.0003, 'BGRA').exact, 1);
  assert.equal(previews(192, 8.0003, 'BGRA').passed, false);
});

test('requires a first paint on each repeated visit to the same target', () => {
  const result = summarizePreviews({
    requests: [{ target: 8 }, { target: 8 }],
    paints: [{ request: 0, picture: 189, captureIndex: 0 }],
    events: [{ type: 'capture', request: 0, format: 'NV12', seconds: 8 }],
  }, 83);
  assert.equal(result.exact, 1);
  assert.equal(result.passed, false);
  assert.deepEqual(result.changes[0], { request: 1, target: 8, reason: 'missing-paint', due: false });
});

test('rejects a matching RGB capture reused on a later visit to the same target', () => {
  const trial = run();
  trial.events = trial.paints.map((p, index) => {
    const seconds = trial.targets[index];
    const picture = Math.floor(seconds * 24_000 / 1001);
    Object.assign(p, { picture, subtitle: picture, mediaTimeMs: picture * 1001 / 24, captureIndex: index });
    return { type: 'capture', request: index, at: p.at, format: 'BGRA', seconds };
  });
  assert.equal(summarizeSeeks(trial, trial.targets, true).confirmed, true);
  assert.equal(summarizePreviews(trial, 83).passed, true);
  trial.paints[2].captureIndex = 0;
  const result = summarizeSeeks(trial, trial.targets, true);
  assert.equal(result.confirmed, false);
  assert.deepEqual(result.failedPaints, [2]);
  const previews = summarizePreviews(trial, 83);
  assert.equal(previews.passed, false);
  assert.deepEqual(previews.changes, [{ request: 2, target: 20, reason: 'missing-capture', due: false }]);
});

test('native control rejects missing coverage, slow recording, stutter and visible subtitles', () => {
  const measurement = {
    requests: [{ target: 20, at: 1 }], starts: [{ request: 0, at: 2 }],
    seeks: [{ request: 0, at: 3, seconds: 20 }], finalTime: 21, drops: 0,
    refresh: { valid: true }, missingMarker: [],
  };
  const rows = Array.from({ length: 101 }, () => ['0', '0', '479', '0']);
  const cadence = { valid: true, longestSampleMs: 60, late: [], skipped: [] };
  const verdict = (changes, timing, samples = rows, errors = []) =>
    nativeControlResult({ ...measurement, ...changes }, [20], { ...cadence, ...timing }, samples, errors);
  assert.equal(verdict().cadencePassed, true);
  assert.equal('passed' in verdict(), false);
  for (const changes of [{ drops: 1 }, { seeks: [] }, { missingMarker: [2] },
    { refresh: { valid: false } }, { finalTime: 20.5 }])
    assert.equal(verdict(changes).cadencePassed, false);
  for (const timing of [{ valid: false }, { longestSampleMs: 60.01 }, { skipped: [1] }, { late: [1] }])
    assert.equal(verdict({}, timing).cadencePassed, false);
  assert.equal(verdict({}, {}, rows.slice(1)).valid, false);
  assert.equal(verdict({}, {}, rows.with(50, ['50', '1', '480', '480'])).valid, false);
  assert.equal(verdict({}, {}, rows, ['playback error']).valid, false);
});
