import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createCapture, orderScreencast, recordPlayback, startCaptureClock } from './capture-counter.mjs';

test('samples both counters in a single PNG without changing full-screen sampling', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'counter-test-'));
  t.after(() => fs.rm(folder, { force: true, recursive: true }));
  const calls = [], errors = [];
  const capture = await createCapture({
    screenshot: async options => {
      calls.push(options);
      return Buffer.from([calls.length]);
    },
  }, folder, errors, true);
  const clip = { x: 0, y: 130, width: 1280, height: 32 };
  await capture.sample();
  await capture.sample(clip);
  assert.equal((await capture.finish()).captured, 2);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, [{ type: 'png' }, { type: 'png', clip }]);
  assert.deepEqual(await fs.readFile(path.join(folder, 's00001.png')), Buffer.from([2]));
});

test('keeps duplicates and drains updates before closing a stopped screencast', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'counter-test-'));
  t.after(() => fs.rm(folder, { force: true, recursive: true }));
  const cdp = new EventEmitter();
  const frame = value => cdp.emit('Page.screencastFrame', {
    data: Buffer.from([value]).toString('base64'), sessionId: value,
  });
  const acks = [];
  cdp.send = async (method, args) => {
    if (method === 'Page.startScreencast') {
      assert.equal(args.everyNthFrame, 1);
      frame(1);
      frame(1);
    }
    if (method === 'Page.screencastFrameAck') acks.push(args.sessionId);
    if (method === 'Runtime.evaluate') frame(2);
  };
  cdp.detach = async () => frame(3);
  const errors = [];
  const capture = await createCapture({ context: () => ({ newCDPSession: () => cdp }) }, folder, errors, false);
  await capture.start();
  await capture.stop();
  const { captured, receiptSeconds } = await capture.finish();
  assert.equal(captured, 4);
  assert.deepEqual(acks, [1, 1]);
  assert.equal(receiptSeconds[0], 0);
  assert.deepEqual(receiptSeconds, receiptSeconds.toSorted((a, b) => a - b));
  const results = [];
  for (const file of (await fs.readdir(folder)).sort()) results.push((await fs.readFile(path.join(folder, file)))[0]);
  assert.deepEqual(results, [1, 1, 2, 3]);
  assert.deepEqual(errors, []);
});

test('orders Chrome frames using capture times even when JPEGs arrive late', () => {
  const shot = (i, code) => [String(i), '0', String(code), String(code), '0'];
  const raw = [shot(0, 7), shot(1, 8), shot(2, 7), shot(3, 5)];
  const result = orderScreencast({ captured: 4, timestamps: [10, 10.25, 10.125, 11] }, raw);
  assert.deepEqual(result.order, [0, 2, 1, 3]);
  assert.deepEqual(result.frameMs, [0, 250, 125, 1000]);
  assert.deepEqual(result.times, [0, 125, 250, 1000]);
  assert.deepEqual(result.rows, [shot(0, 7), shot(1, 7), shot(2, 8), shot(3, 5)]);
  assert.deepEqual(raw[1], shot(1, 8));
});

test('rejects a missing screenshot or an ambiguous compositor clock', () => {
  const rows = [['0'], ['1']];
  for (const timestamps of [[1], [1, NaN], [1, 1], [0, 1], [1, undefined]])
    assert.throws(() => orderScreencast({ captured: 2, timestamps }, rows));
  const capture = { captured: 2, timestamps: [1, 2] };
  assert.throws(() => orderScreencast(capture, rows.slice(0, 1)));
  assert.throws(() => orderScreencast(capture, rows.toReversed()));
});

test('keeps the clear fixture updating through pauses and removes both clock markers', () => {
  const elements = new Set(), fills = [];
  let tick;
  const videoElement = { currentSrc: 'https://test.invalid/clock.mp4', mediaKeys: {} };
  const page = {
    URL, location: { href: 'https://test.invalid/test' }, innerWidth: 1920, innerHeight: 1080,
    window: { player: { videoElement } },
    requestAnimationFrame(fn) { tick = fn; return 42; },
    cancelAnimationFrame(id) { assert.equal(id, 42); tick = undefined; },
    document: {
      createElement: () => ({
        style: {}, remove() { elements.delete(this); },
        getContext() { return { canvas: this, fillRect() { fills.push(this.fillStyle); } }; },
      }),
      body: { append(...markers) { for (const canvas of markers) elements.add(canvas); } },
    },
  };
  const start = () => runInNewContext('(' + startCaptureClock.toString() + ')()', page);
  assert.throws(start, /clear 1080p counter/);
  assert.equal(elements.size, 0);
  videoElement.mediaKeys = null;
  const stop = start();
  assert.equal(elements.size, 2);
  for (const element of elements) assert.equal(element.width * element.height, 256);
  tick(0);
  tick(16);
  tick(32);
  assert.equal(fills.length, 4);
  assert.notEqual(fills[0], fills[2]);
  assert.equal(stop(), 2);
  assert.equal(elements.size, 0);
  assert.equal(tick, undefined);
});

for (const failure of ['none', 'start', 'play', 'stop', 'finish', 'read', 'stalled']) {
  test('stops capturing before log transfer and releases browser handles on ' + failure, async () => {
    const calls = [];
    function step(name) {
      calls.push(name);
      if (failure === name) throw Error(name);
    }
    const recorder = {
      start() { step('start'); },
      stop() { step('stop'); },
      finish() { step('finish'); return 10; },
    };
    const page = {
      evaluateHandle: () => ({
        evaluate: fn => fn(() => { step('cancel'); return failure === 'stalled' ? 0 : 7; }),
        dispose: () => step('release clock'),
      }),
    };
    const playback = recordPlayback(page, recorder, () => {
      step('play');
      return { jsonValue() { step('read'); return 42; }, dispose: () => step('release log') };
    });
    if (failure === 'none')
      assert.deepEqual(await playback, { measurement: 42, capture: 10, changes: 7 });
    else await assert.rejects(playback, new RegExp(failure === 'stalled' ? 'did not advance' : failure));
    assert.deepEqual(calls, ['start', ...(failure === 'start' ? [] : ['play']), 'stop', 'finish', 'cancel',
      ...(['none', 'read'].includes(failure) ? ['read'] : []), 'release clock',
      ...(['start', 'play'].includes(failure) ? [] : ['release log'])]);
  });
}
