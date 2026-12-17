import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCapture } from './capture-counter.mjs';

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
