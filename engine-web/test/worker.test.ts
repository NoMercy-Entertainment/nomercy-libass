import { afterEach, expect, it, vi } from 'vitest';
import { Bridge } from '../src/worker/bridge.js';
import { valid } from '../src/worker/protocol.js';

afterEach(() => vi.unstubAllGlobals());

it('correlates concurrent requests and rejects outstanding work on teardown', async () => {
  class WorkerMock {
    postMessage = vi.fn();
    terminate = vi.fn();
    onmessage?: (event: { data: unknown }) => void;
  }
  const worker = new WorkerMock();
  vi.stubGlobal('Worker', class { constructor() { return worker; } });
  const bridge = new Bridge(new URL('https://example.test/worker.js'));
  const requests = Array.from({ length: 60 }, () => bridge.send({ kind: 'clear' }));
  expect(worker.postMessage).toHaveBeenCalledTimes(60);
  for (let id = 60; id >= 1; id--) worker.onmessage?.({ data: { id } });
  const replies = await Promise.all(requests);
  expect(replies.map(reply => reply.id)).toEqual(requests.map((_, i) => i + 1));
  const pending = bridge.send({ kind: 'clear' });
  worker.onmessage?.({ data: { id: 61, images: [{}] } });
  await expect(pending).rejects.toMatchObject({ code: 'libass:engine/crashed' });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('distinguishes unchanged, empty and tightly packed masks', () => {
  const image = { width: 3, height: 2, x: 0, y: 1, pixels: new Uint8Array(6), colour: 0xff000000 };
  expect(valid({ id: 5 })).toBe(true);
  expect(valid({ id: 6, images: [] })).toBe(true);
  expect(valid({ id: 7, images: [image] })).toBe(true);
  expect(valid({ id: 8, images: [{ ...image, pixels: new Uint8Array(5) }] })).toBe(false);
});
