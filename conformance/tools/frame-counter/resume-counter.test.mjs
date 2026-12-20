import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { installCounterReader, summarizeResume } from './resume-counter.mjs';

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

function counterPage(width = 1280, fallback, episode = false) {
  const window = {};
  const location = new URL('http://127.0.0.1/');
  runInNewContext('(' + installCounterReader.toString() + ')()', { window, location, URL, performance });
  const video = { currentSrc: location.href + 'clock.mp4' };
  const canvas = { width, height: width * 9 / 16, isConnected: true, getContext: kind => fallback ? (kind === '2d' ? fallback : null) : gl };
  const buffers = new Set();
  let active, transfers = 0, picture = 0;
  const gl = {
    PIXEL_PACK_BUFFER: 1, STREAM_READ: 2, RGBA: 3, UNSIGNED_BYTE: 4, NO_ERROR: 0,
    createBuffer() { const buffer = {}; buffers.add(buffer); return buffer; },
    bindBuffer(target, value) { assert.equal(target, this.PIXEL_PACK_BUFFER); active = value; },
    bufferData(target, size, mode) {
      assert.equal(mode, this.STREAM_READ);
      active.bytes = new Uint8Array(size);
    },
    readPixels(x, y, w, h, format, type, offset) {
      const scale = width / 1280;
      if (episode && y === canvas.height - 1 - 4 * scale) {
        active.bytes.set(episodeRow(picture), offset);
        return;
      }
      assert.deepEqual([x, y, w, h, format, type], [0, canvas.height - 1 - 146 * scale, width, 1, 3, 4]);
      for (const [left, number] of [[20, picture], [748, picture + 1]]) {
        for (let bit = 0; bit < 16; bit++) {
          const start = offset + 4 * (left + 32 * bit + 16) * scale;
          active.bytes[start] = number & (1 << (15 - bit)) ? 255 : 0;
          active.bytes[start + 3] = 255;
        }
      }
    },
    getBufferSubData(target, offset, data) {
      transfers++;
      data.set(active.bytes.subarray(offset, offset + data.length));
    },
    isContextLost: () => false,
    getError: () => 0,
    deleteBuffer(buffer) { assert.ok(buffers.delete(buffer)); },
  };
  return { video, canvas, gl, buffers, reader: window.counterReader(video, canvas, episode),
    set: number => { picture = number; }, active: () => active, transfers: () => transfers };
}

for (const width of [1280, 1920]) {
  test('preserves every counter row across buffer boundaries at width ' + width, () => {
    const page = counterPage(width);
    const paints = Array.from({ length: 270 }, () => ({}));
    for (const [i, paint] of paints.entries()) {
      page.set(i + 100);
      page.reader.capture(paint);
      assert.equal(page.active(), null);
    }
    assert.equal(page.transfers(), 0);
    assert.equal(page.buffers.size, 3);
    assert.equal(page.reader.finish().mode, 'pixel-pack');
    assert.equal(page.transfers(), 3);
    assert.equal(page.active(), null);
    page.reader.dispose();
    assert.equal(page.buffers.size, 0);
    for (const [i, paint] of paints.entries()) assert.deepEqual(paint, { picture: i + 100, subtitle: i + 101 });
  });
}

function episodeRow(picture) {
  const data = new Uint8ClampedArray(1920 * 4).fill(255);
  for (let i = 0; i < 16; i++) {
    const x = picture & (0x8000 >> i) ? 450 : 30;
    data[4 * (x + 24 * i + 12)] = 0;
  }
  return data;
}

test('reads complementary episode stamps across GPU pages independently of the subtitle', () => {
  const page = counterPage(1920, undefined, true);
  const paints = Array.from({ length: 130 }, (_, i) => {
    const paint = {};
    page.set(2868 + i);
    page.reader.capture(paint);
    return paint;
  });
  page.reader.finish();
  page.reader.dispose();
  for (const [i, paint] of paints.entries())
    assert.deepEqual(paint, { picture: 2868 + i, subtitle: 2869 + i });
});

test('rejects damaged episode stamps even with a readable main counter', () => {
  const top = episodeRow(2868);
  const bars = new Uint8ClampedArray(1920 * 4).fill(255);
  const page = counterPage(1920, {
    getImageData(x, y) {
      assert.ok(y === 6 || y === 219);
      return { data: y === 6 ? top : bars };
    },
  }, true);
  const first = {}, invalid = {}, ambiguous = {};
  page.reader.capture(first);
  assert.deepEqual(first, { picture: 2868, subtitle: 65535 });
  top[4 * 462] = 0;
  page.reader.capture(invalid);
  assert.equal(invalid.picture, -1);
  top[4 * 462] = 255;
  top[4 * 42] = 128;
  page.reader.capture(ambiguous);
  assert.equal(ambiguous.picture, -1);
  page.reader.dispose();
});

test('invalidates the reader on a changed surface or media keys', () => {
  const page = counterPage();
  page.reader.capture({});
  page.video.mediaKeys = {};
  assert.throws(() => page.reader.capture({}), /surface changed/);
  assert.throws(() => page.reader.finish(), /surface changed/);
  page.video.mediaKeys = null;
  page.canvas.isConnected = false;
  assert.throws(() => page.reader.finish(), /surface changed/);
  page.reader.dispose();
  assert.equal(page.buffers.size, 0);
});

test('rejects a failed GPU transfer and releases the buffer', () => {
  const page = counterPage();
  page.reader.capture({});
  page.gl.getError = () => 1;
  assert.throws(() => page.reader.finish(), /readback failed/);
  assert.equal(page.active(), null);
  page.reader.dispose();
  assert.equal(page.buffers.size, 0);
});

test('reads the Canvas 2D fallback immediately and rejects ambiguous or transparent bits', () => {
  const data = new Uint8ClampedArray(1280 * 4).fill(255);
  const page = counterPage(1280, {
    getImageData(...rect) {
      assert.deepEqual(rect, [0, 146, 1280, 1]);
      return { data };
    },
  });
  const first = {}, invalid = {};
  page.reader.capture(first);
  assert.deepEqual(first, { picture: 65535, subtitle: 65535 });
  data[36 * 4] = 128;
  data[764 * 4 + 3] = 0;
  page.reader.capture(invalid);
  assert.deepEqual(invalid, { picture: -1, subtitle: -1 });
  assert.equal(page.reader.finish().mode, 'canvas');
  page.reader.dispose();
  assert.equal(page.buffers.size, 0);
});

test('rejects a lost context even when the error flag was already consumed', () => {
  const page = counterPage();
  page.reader.capture({});
  page.gl.isContextLost = () => true;
  assert.throws(() => page.reader.finish(), /readback failed/);
  page.reader.dispose();
  assert.equal(page.buffers.size, 0);
});
