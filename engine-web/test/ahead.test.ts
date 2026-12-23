import { expect, it, vi } from 'vitest';
import { raster, sample as request, worker } from './single-pixel.js';
import { ready, sign, time, workerAt } from './fake-worker.js';

const sample = { ...time, prepareAtMs: 241.708 };
const dialogue = '\nDialogue: 0,0:00:00.24,0:00:00.25,Default,,0,0,0,,Dialogue';

it.each([undefined, false])('does no speculative work when aheadRendering is %s', async (enabled) => {
	const engine = await ready(sign, {}, enabled);
	const post = vi.spyOn(workerAt(0), 'postMessage');

	try {
		await engine.render(sample);
		expect(post.mock.calls.map(([request]) => request.command.kind)).toEqual(['render']);
	} finally {
		await engine.close();
	}
});

it('draws overlapping dialogue and planned samples live even with preparation enabled', async () => {
	const engine = await ready(sign + dialogue, {}, true);
	const post = vi.spyOn(workerAt(0), 'postMessage');

	try {
		engine.setPlan([{ startMs: 250, endMs: 300 }]);
		await engine.render({ ...sample, prepareAtMs: 239.9 });

		await engine.render({
			...sample,
			mediaTimeMs: 201,
			prepareAtMs: 250,
		});

		await engine.render({
			...sample,
			mediaTimeMs: 202,
			prepareAtMs: 300,
		});

		expect(post.mock.calls.map(([request]) => request.command.kind)).toEqual([
			'render', 'render', 'render', 'prepare',
		]);
	} finally {
		await engine.close();
	}
});

it('copies prepared masks immediately and releases both tracks exactly once', () => {
	const { native, draw, heap, freeTrack, freeRenderer, freeLibrary } = worker();

	native.prepare(42);
	heap[128] = 99;
	expect(native.render({ ...request, time: 42 })?.[0]?.pixels[0]).toBe(2);
	expect(draw).toHaveBeenCalledTimes(2);
	native.clear();
	native.clear();

	const handles = draw.mock.calls.slice().reverse();

	expect(freeTrack.mock.calls).toEqual(handles.map((call) => [call[1]]));
	expect(freeRenderer.mock.calls).toEqual(handles.map((call) => [call[0]]));
	expect(freeLibrary).toHaveBeenCalledExactlyOnceWith(1);
});

it('drops the second renderer on pressure without losing the live cue', () => {
	const { native, freeTrack, freeRenderer, draw } = worker();

	native.prepare(42, {
		...raster,
		truncate: true,
		limit: 0,
	});

	expect(freeTrack).toHaveBeenCalledOnce();
	expect(freeRenderer).toHaveBeenCalledOnce();
	expect(native.render({ ...request, time: 42 })?.[0]?.pixels[0]).toBe(2);
	native.prepare(83);
	expect(draw).toHaveBeenCalledTimes(3);
	native.clear();
	expect(freeTrack).toHaveBeenCalledTimes(2);
	expect(freeRenderer).toHaveBeenCalledTimes(2);
});
