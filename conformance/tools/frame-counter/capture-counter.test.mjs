import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCapture, orderScreencast } from './capture-counter.mjs';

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
