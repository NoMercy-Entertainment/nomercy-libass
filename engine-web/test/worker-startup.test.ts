import { expect, it, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import { Bridge } from '../src/worker/bridge.js';
import { valid, type Reply } from '../src/worker/protocol.js';
import { workerFiles } from '../src/worker-files.js';
import { faults, ready, time, track, workerAt } from './fake-worker.js';

it('reports a blocked worker constructor once and retries on the next load', async () => {
	const original = Worker;
	const denied = Error('Worker blocked');

	vi.stubGlobal('Worker', class {
		constructor() { throw denied; }
	});

	const engine = await createLibassEngine();
	const report = vi.fn();

	engine.on('error', report);

	try {
		await expect(engine.loadTrack(track)).rejects.toMatchObject({
			code: 'libass:native/unavailable',
			cause: denied,
		});

		expect(report).toHaveBeenCalledOnce();
		expect(engine.state()).toBe('failed');
		vi.stubGlobal('Worker', original);
		await engine.loadTrack(track);
		expect(engine.state()).toBe('ready');
	} finally {
		await engine.close();
	}

	expect(vi.getTimerCount()).toBe(0);
});

it('ends recovery if the replacement worker cannot initialize', async () => {
	const engine = await ready();
	const codes: string[] = [];

	engine.on('error', (error) =>
		codes.push(error.code));

	try {
		faults.hang = true;
		workerAt(0).onerror?.();

		workerAt(1).onmessage?.({ data: {
			id: 2,
			error: 'Missing fallback face',
			unavailable: true,
		} });

		await vi.advanceTimersByTimeAsync(0);
		expect(codes).toEqual(['libass:engine/crashed', 'libass:native/unavailable']);
		expect((await engine.render(time)).kind).toBe('empty');
		expect(workerAt(1).terminate).toHaveBeenCalledOnce();
		faults.hang = false;
		await engine.loadTrack(track);
		expect(engine.state()).toBe('ready');
		expect(codes).toHaveLength(2);
	} finally {
		await engine.close();
	}

	expect(vi.getTimerCount()).toBe(0);
});

it('rejects every queued request on startup failure and ignores stale worker replies', async () => {
	faults.hang = true;
	const crash = vi.fn();
	const bridge = new Bridge(workerFiles(), 10000, crash);
	const failure: Reply = {
		id: 1,
		error: 'Missing fallback face',
		unavailable: true,
	};

	try {
		const first = bridge.send({ kind: 'clear' });
		const failed = workerAt(0);
		const second = bridge.send({ kind: 'clear' });
		const results = Promise.allSettled([first, second]);

		failed.onmessage?.({ data: failure });
		expect(failed.terminate).toHaveBeenCalledOnce();

		for (const result of await results) {
			expect(result).toMatchObject({ status: 'rejected', reason: { code: 'libass:native/unavailable' } });
		}

		const retry = bridge.send({ kind: 'clear' });

		failed.onmessage?.({ data: { ...failure, id: 3 } });
		workerAt(1).onmessage?.({ data: { id: 3 } });
		await expect(retry).resolves.toEqual({ id: 3 });
		expect(crash).not.toHaveBeenCalled();
	} finally {
		bridge.close();
	}
});

it('requires a separate startup error reply without any masks', () => {
	expect(valid({ id: 1, unavailable: true })).toBe(false);

	expect(valid({
		id: 1,
		error: 'failed',
		unavailable: 'yes',
	})).toBe(false);

	expect(valid({
		id: 1,
		error: 'failed',
		unavailable: true,
		images: [],
	})).toBe(false);
});
