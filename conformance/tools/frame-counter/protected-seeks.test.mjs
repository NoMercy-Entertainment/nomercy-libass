import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectCounter, summarizeProtected } from './protected-seeks.mjs';

function box(type, ...children) {
  const size = Buffer.alloc(4);
  const body = Buffer.concat([Buffer.from(type), ...children]);
  size.writeUInt32BE(body.length + 4);
  return Buffer.concat([size, body]);
}

test('rejects a clear lead, missing encryption entries and samples with no encrypted bytes', () => {
  const run = Buffer.alloc(8);
  run.writeUInt32BE(1, 4);
  const data = Buffer.alloc(24);
  data.writeUInt32BE(2, 0);
  data.writeUInt32BE(1, 4);
  data.writeUInt16BE(1, 16);
  data.writeUInt32BE(256, 20);
  const fragment = (...other) => box('moof', box('traf', box('trun', run), ...other));
  const protectedFrame = fragment(box('senc', data));
  assert.deepEqual(inspectCounter(Buffer.concat([protectedFrame, protectedFrame])), [1, 1]);
  assert.throws(() => inspectCounter(Buffer.concat([fragment(), protectedFrame])), /clear_lead/);
  data.writeUInt32BE(0, 20);
  assert.throws(() => inspectCounter(fragment(box('senc', data))), /Unencrypted/);
  data.writeUInt32BE(0, 4);
  assert.throws(() => inspectCounter(fragment(box('senc', data))), /encrypted/);
  assert.throws(() => inspectCounter(Buffer.alloc(0)), /fragmented/);
});

function fixture() {
  const calls = [
    ['requested', 0, 5, false, 8], ['clear', 0.1, 5], ['set', 0.2, 5, false, 8],
    ['seeking', 1, 8], ['seeked', 31, 8], ['paint', 32, 8, false, 'frame'],
  ];
  const metrics = {
    captured: 120, droppedVideoFrames: 0, usable: true, reads: 0, paired: 0, errors: [], frames: 110,
    sampleBoundsMs: Array.from({ length: 121 }, (_, i) => i * 40),
    finalTime: 9, history: [[32, 8000, 1, 2]], calls,
  };
  const rows = Array.from({ length: 120 }, (_, i) => [i, i / 24, String(i + 100), String(i + 100), '0']);
  return { calls, metrics, rows, check: () => summarizeProtected(metrics, [8], rows) };
}

test('counts distinct pictures that match in every sample, including after correction', () => {
  const { metrics } = fixture();
  const input = { ...metrics, continuous: true, finalTime: 11, calls: [], captured: 148 };
  const rows = Array.from({ length: 145 }, (_, i) => [i, i / 24, String(i + 119), String(i + 119), '0']);
  rows.splice(1, 0, [1, 0.02, '120', '119', '-1'], [2, 0.03, '120', '119', '-1']);
  rows.splice(5, 0, [5, 0.1, '121', '0', '-121']);
  const result = summarizeProtected(input, [], rows);
  assert.equal(result.matching, 145);
  assert.equal(result.distinct, 145);
  assert.equal(result.alwaysAligned, 143);
  assert.deepEqual(result.mismatchedFrames, [120, 121]);
  assert.deepEqual(result.missingFrames, []);
  assert.equal(result.passed, false);
});

test('requires every visible picture in the continuous 5 to 11 second interval', () => {
  const { metrics } = fixture();
  const continuous = { ...metrics, continuous: true, finalTime: 11, calls: [], captured: 145 };
  const rows = Array.from({ length: 145 }, (_, i) => [i, i / 24, String(i + 119), String(i + 119), '0']);
  const check = () => summarizeProtected(continuous, [], rows);
  assert.equal(check().passed, true);
  continuous.finalTime = 10.96;
  assert.equal(check().passed, false);
  continuous.finalTime = 11;
  rows[41][2] = rows[41][3] = '159';
  assert.equal(check().aligned, true);
  assert.deepEqual(check().missingFrames, [160]);
  assert.equal(check().passed, false);
  assert.equal(summarizeProtected(metrics, [], rows).passed, false);
});

test('attributes transport, paint delay and counter alignment independently', () => {
  const { check } = fixture();
  const report = check();
  assert.equal(report.passed, true);
  assert.equal(report.matching, 120);
  assert.deepEqual(report.seeks, [{ target: 8, valid: true, beforeSet: true, elapsedMs: 31, paintFromSeekedMs: 1 }]);
});

test('identifies an old overlay across a video jump even when the next complete pair matches', () => {
  const { calls, rows, check } = fixture();
  for (const event of calls) event[1] += 25;
  rows[0] = [0, 0, '131', '130', '-1'];
  rows[1] = [1, 0.04, '191', '130', '-61'];
  rows[2] = [2, 0.08, '192', '192', '0'];
  assert.deepEqual(check().retainedOverlays,
    [{ target: 8, row: 1, before: 131, video: 191, overlay: 130, fromMs: 40, toMs: 80 }]);
  assert.equal(check().observations[0].row, 2);
  assert.equal(check().late, 2);
  assert.equal(check().passed, false);
  for (const [before, left, right] of [[131, 0, 130], [131, 191, 0], [190, 191, 130],
    [131, 191, 131], [131, 191, 191], [131, 250, 130], [0, 191, 130]]) {
    rows[0][2] = before;
    rows[1][2] = left;
    rows[1][3] = right;
    assert.deepEqual(check().retainedOverlays, []);
  }
});

test('separates blank overlays before the visible jump from a blank or early landing', () => {
  const { calls, rows, check, metrics } = fixture();
  for (const event of calls) event[1] += 100;
  for (const [j, video] of [128, 129, 130, 191, 192].entries()) {
    rows[j][2] = video;
    rows[j][3] = j === 4 ? video : 0;
  }
  const jump = { target: 8, row: 3, before: 130, video: 191, overlay: 0,
    fromMs: 120, toMs: 160, blanksBefore: [2] };
  assert.deepEqual(check().transitions, [jump]);
  assert.equal(check().observations[0].row, 4);
  assert.equal(check().missingOverlay, 4);
  assert.equal(check().passed, false);
  rows[3][3] = 192;
  assert.deepEqual(check().transitions, [{ ...jump, overlay: 192 }]);
  assert.equal(check().early, 1);
  assert.equal(check().passed, false);
  metrics.sampleBoundsMs.pop();
  assert.deepEqual(check().transitions, [null]);
});

test('requires a visible jump before the next request to identify a transition', () => {
  const { calls, rows, check, metrics } = fixture();
  assert.deepEqual(check().transitions, [null]);
  rows[90][2] = 120;
  const next = calls.map(([kind, ms, seconds, seeking, extra]) =>
    [kind, ms + 3680, seconds === 8 ? 9 : seconds, seeking, extra === 8 ? 9 : extra]);
  calls.push(...next);
  metrics.finalTime = 10;
  const run = () => summarizeProtected(metrics, [8, 9], rows);
  assert.deepEqual(run().transitions, [null, null]);
  for (const event of next) event[1]++;
  assert.equal(run().transitions[0].row, 91);
  assert.equal(run().transitions[1], null);
});

test('does not use a picture from before a seek as evidence of landing on the same position again', () => {
  const { metrics, calls, rows, check } = fixture();
  for (const event of calls) event[1] += 4200;
  assert.equal(check().completed, true);
  assert.deepEqual(check().observed, [false]);
  assert.equal(check().passed, false);
  for (const event of calls) event[1] -= 4200;
  assert.deepEqual(check().observed, [true]);
  const first = check().observations[0];
  assert.deepEqual(first, { row: 91, video: 191, overlay: 191, fromMs: 3640, toMs: 3680 });
  metrics.sampleBoundsMs.pop();
  assert.equal(check().passed, false);
  assert.equal(rows.length, 120);
});

test('rejects a screenshot spanning the next request or finishing after it', () => {
  const { metrics, calls, rows } = fixture();
  const next = calls.map(([kind, ms, seconds, seeking, extra]) =>
    [kind, ms + 3670, seconds === 8 ? 9 : seconds, seeking, extra === 8 ? 9 : extra]);
  calls.push(...next);
  metrics.finalTime = 10;
  const check = () => summarizeProtected(metrics, [8, 9], rows);
  assert.deepEqual(check().observed, [false, true]);
  assert.equal(check().passed, false);
  for (const event of next) event[1] += 11;
  assert.deepEqual(check().observed, [true, true]);
  assert.equal(check().passed, true);
  metrics.sampleBoundsMs[92] = 3610;
  assert.equal(check().passed, false);
});

test('fails continuous playback if distinct pictures are all present but out of order', () => {
  const { metrics, rows } = fixture();
  metrics.continuous = true;
  metrics.finalTime = 11;
  metrics.captured = 145;
  metrics.calls = [];
  for (let i = 0; i < 145; i++) rows[i] = [i, i / 24, String(i + 119), String(i + 119), '0'];
  [rows[40], rows[41]] = [rows[41], rows[40]];
  const result = summarizeProtected(metrics, [], rows);
  assert.deepEqual(result.missingFrames, []);
  assert.equal(result.aligned, true);
  assert.equal(result.passed, false);
});

test('counts blanks, unreadable codes and opposite offsets, even when the diff column says zero', () => {
  const { check, rows } = fixture();
  rows[0][2] = rows[0][3] = '0';
  rows[1][3] = '-';
  rows[2][3] = '101';
  rows[3][3] = '104';
  rows[4][3] = '0';
  const report = check();
  assert.equal(report.completed, true);
  assert.equal(report.matching, 115);
  assert.equal(report.missingOverlay, 2);
  assert.equal(report.missingVideo, 1);
  assert.equal(report.late, 1);
  assert.equal(report.early, 1);
  assert.equal(report.passed, false);
});

for (const [name, change] of Object.entries({
  'missing seek': ({ calls }) => calls.splice(4, 1),
  'wrong target': ({ calls }) => { calls[4][2] = 4; },
  'duplicate seek': ({ calls }) => calls.push(calls[4]),
  'late clear': ({ calls }) => calls.splice(3, 0, calls.splice(1, 1)[0]),
  'no paint': ({ calls }) => calls.pop(),
  'absent picture': ({ rows }) => rows.pop(),
  'frozen video': ({ rows }) => rows.fill(rows[0]),
  'dropped frame': ({ metrics }) => { metrics.droppedVideoFrames++; },
  'unobserved target': ({ rows }) => {
    for (const row of rows) row[2] = row[3] = String(row[0] + 1);
  },
  'missing key': ({ metrics }) => { metrics.usable = false; },
  'pixel access': ({ metrics }) => { metrics.reads++; },
  'paired picture': ({ metrics }) => { metrics.paired++; },
  'page error': ({ metrics }) => metrics.errors.push('failure'),
})) {
  test('rejects ' + name, () => {
    const data = fixture();
    change(data);
    assert.equal(data.check().passed, false);
  });
}

test('splits drops at seek completion and the first video callback without relaxing the verdict', () => {
  const { calls, metrics, check } = fixture();
  calls[0].push(20, 1, 0);
  calls[4].push(false, null, 33, 2, 1);
  // A callback before seeked has the same timestamp. A redraw has no display metadata.
  const callback = count => [31, 8000, 1, 2, 8, false, 40, 4, 24, 34, count];
  metrics.history = [callback(1), [31, 8000, 1, 2], callback(4)];
  metrics.droppedVideoFrames = 7;
  assert.deepEqual(check().seeks[0].drops, { toSeeked: 1, toFirstCallback: 2, afterFirstCallback: 3 });
  assert.equal(check().passed, false);
  metrics.history[2] = callback(1);
  assert.equal(check().seeks[0].drops, undefined);
  metrics.history[2] = callback(8);
  assert.equal(check().seeks[0].drops, undefined);
});

test('does not borrow a video callback from the following seek', () => {
  const { calls, metrics, check } = fixture();
  calls[0].push(20, 0, 0);
  calls[4].push(false, null, 33, 1, 0);
  calls.push(['requested', 40, 8, false, 2, 35, 1, 1]);
  metrics.history.push([40, 2000, 1, 3, 2, false, 48, 5, 32, 38, 2]);
  metrics.droppedVideoFrames = 2;
  assert.equal(check().seeks[0].drops, undefined);
  assert.equal(check().seeks[1].drops, undefined);
  calls.at(-1)[7] = 2;
  calls.at(-1)[6] = 2;
  assert.deepEqual(check().seeks[0].drops, { toSeeked: 1, toFirstCallback: 1, afterFirstCallback: 0 });
});
