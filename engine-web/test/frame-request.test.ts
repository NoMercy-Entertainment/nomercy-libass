import { expect, it, vi } from 'vitest';
import { ahead, faults, ready, time, workerAt, workers } from './fake-worker.js';
import { testSurface } from './surface.js';

it('prepares only the next indexed playing sample and counts only requested renders', async () => {
	const engine = await ahead();
	const post = vi.spyOn(workerAt(0), 'postMessage');
	const sample = { ...time, prepareAtMs: 241.708 };

	await engine.render(sample);
	expect(post.mock.calls.map(([request]) => request.command.kind)).toEqual(['render', 'prepare']);
	expect(post.mock.calls[1]?.[0].command).toEqual({ kind: 'prepare', time: 241.708 });
	expect(engine.stats().frames).toBe(1);
	const paused = {
		...time,
		mediaTimeMs: 201,
		rate: 0,
		prepareAtMs: 241.708,
	};

	await engine.render(paused);

	for (const [index, nextSampleMs] of [195, 203, 460, NaN, Infinity].entries()) {
		const invalid = {
			...time,
			mediaTimeMs: 202 + index,
			prepareAtMs: nextSampleMs,
		};

		await engine.render(invalid);
	}

	engine.setTargetFps(12);
	await engine.render(sample);
	expect(engine.stats().frames).toBe(8);
	expect(post.mock.calls.filter(([request]) => request.command.kind === 'prepare')).toHaveLength(1);
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('does not trust an unchanged result after a rejected mask', async () => {
	const engine = await ready();

	await engine.render({ ...time, mediaTimeMs: time.mediaTimeMs - 1 });
	const worker = workerAt(0);
	const post = vi.spyOn(worker, 'postMessage').mockImplementationOnce(({ id }) =>
		worker.onmessage?.({ data: { id, error: 'Frame over budget' } }));

	await expect(engine.render(time)).rejects.toThrow('Frame over budget');
	await engine.render(time);
	expect(post.mock.calls[0]?.[0].command).toMatchObject({ kind: 'render', force: false });
	expect(post.mock.calls[1]?.[0].command).toMatchObject({ kind: 'render', force: true });
	await engine.close();
});

it('skips repeated milliseconds even on pause but honours seeks, repaint and invalidation', async () => {
	const engine = await ready();
	const post = vi.spyOn(workerAt(0), 'postMessage');
	const paused = { ...time, rate: 0 };

	await engine.render(time);
	await Promise.all([engine.render(time), engine.render(paused)]);
	expect(post).toHaveBeenCalledOnce();
	expect(engine.stats().frames).toBe(1);
	await engine.render(paused, true);
	engine.setFontScale(1.25);
	await engine.render(paused);
	await engine.render({ ...paused, discontinuity: 1 });
	expect(post).toHaveBeenCalledTimes(4);
	await engine.close();
});

it('uses the same rounded millisecond for a capped cue boundary and the worker', async () => {
	const engine = await ready('[Events]\nDialogue: 0,0:00:00.10,0:00:00.20,one\nDialogue: 0,0:00:00.20,0:00:00.30,two');
	const post = vi.spyOn(workerAt(0), 'postMessage');

	engine.setTargetFps(5);
	await engine.render({ ...time, mediaTimeMs: 199.49 });
	const edge = await engine.render({ ...time, mediaTimeMs: 199.5 });

	expect(edge.nextChangeAtMs).toBe(300);
	expect(post.mock.calls[1]?.[0].command).toMatchObject({ kind: 'render', time: 200 });
	await engine.render(time);
	expect(post).toHaveBeenCalledTimes(2);
	await engine.close();
});

it('watches a hung preparation without holding the current picture', async () => {
	const engine = await ahead();
	const worker = workerAt(0);
	const post = worker.postMessage.bind(worker);

	worker.postMessage = (message) => {
		if (message.command.kind !== 'prepare') {
			post(message);
		}
	};

	const sample = { ...time, prepareAtMs: 241.708 };

	expect((await engine.render(sample)).kind).toBe('unchanged');
	expect(engine.stats().frames).toBe(1);
	await vi.advanceTimersByTimeAsync(21);
	expect(worker.terminate).toHaveBeenCalledOnce();
	expect(engine.state()).toBe('ready');
	expect(workers).toHaveLength(2);
	const retry = vi.spyOn(workerAt(1), 'postMessage');

	await engine.render({ ...time, mediaTimeMs: 241.708 });
	expect(retry.mock.calls[0]?.[0].command).toMatchObject({ kind: 'render', force: true });
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('sends how much larger a cropped picture is than the part on screen', async () => {
	const engine = await ready();
	const post = vi.spyOn(workerAt(0), 'postMessage');
	const surface = testSurface(320, 180);

	engine.setSurface({ ...surface, picture: { width: 320, height: 225 } });
	await engine.render(time);
	expect(post.mock.lastCall?.[0].command).toMatchObject({ zoomX: 1, zoomY: 1.25 });

	engine.setSurface(surface);
	await engine.render(time);
	expect(post.mock.lastCall?.[0].command).toMatchObject({ zoomX: 1, zoomY: 1 });
	await engine.close();
});

it('serializes renders and drops requests still queued at the time of a clear', async () => {
	const engine = await ready();

	faults.hang = true;
	const send = vi.spyOn(workerAt(0), 'postMessage');
	const first = engine.render(time);
	const queued = engine.render(time);

	expect(send).toHaveBeenCalledOnce();
	await engine.clearTrack();
	const cleared = engine.stats();

	await engine.clearTrack();
	expect(engine.stats()).toEqual(cleared);
	expect((await first).kind).toBe('unchanged');
	expect((await queued).kind).toBe('unchanged');
	expect(send).toHaveBeenCalledOnce();
	await engine.close();
});

it('keeps a forced resume when the paused request is replaced before the worker replies', async () => {
	const engine = await ready();
	const post = vi.spyOn(workerAt(0), 'postMessage');

	try {
		engine.setTargetFps(1);
		const first = engine.render(time);
		const paused = engine.render({ ...time, rate: 0 });
		const resumed = engine.render(time);
		const latest = engine.render({ ...time, mediaTimeMs: 201 });

		await Promise.all([first, paused, resumed, latest]);
		expect(post).toHaveBeenCalledTimes(2);

		expect(post.mock.calls[1]?.[0].command).toMatchObject({
			kind: 'render',
			time: 201,
			force: true,
		});
	} finally {
		await engine.close();
	}
});
