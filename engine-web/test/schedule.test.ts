import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import { testSurface } from './canvas-tiles.ts';
import { ready, time, track, workerAt } from './fake-worker.js';

const rows = readFileSync('../contract/cases/timing/schedule.txt', 'utf8')
	.split(/\r?\n/u)
	.filter((row) => row && !row.startsWith('#'));

function timestamps(rate: number, fps: number) {
	const result: number[] = [];

	for (let index = 0; index < 2 * fps; index++) {
		result.push(1000 * rate * index / fps);
	}

	return result;
}

it.each(rows)('draws the scheduled timestamps over two seconds for %s', async (row) => {
	const [rate, cap, presented, drawn] = row.split(' ').slice(1).map(Number);

	if (!rate || cap === undefined || !presented || !drawn)
		throw Error('Invalid schedule ' + row);

	const engine = await ready(readFileSync('../conformance/cases/move.ass', 'utf8'));
	const post = vi.spyOn(workerAt(0), 'postMessage');

	try {
		if (cap) {
			engine.setTargetFps(cap);
		}

		for (const mediaTimeMs of timestamps(rate, presented)) {
			await engine.render({
				mediaTimeMs,
				rate,
				discontinuity: 0,
			});
		}

		const rendered = post.mock.calls.flatMap(([{ command }]) =>
			command.kind === 'render'
				? [command.time]
				: []);

		expect(rendered).toEqual(timestamps(rate, drawn).map(Math.round));
	} finally {
		await engine.close();
	}
});

it('applies the rounding allowance in wall time and never skips a seek', async () => {
	const engine = await ready();
	const sample = (mediaTimeMs: number, discontinuity = 0) =>
		engine.render({
			mediaTimeMs,
			rate: 0.5,
			discontinuity,
		});

	try {
		engine.setTargetFps(30);
		await sample(0);
		await sample(16);
		expect(engine.stats().frames).toBe(1);
		await sample(17);
		await sample(18, 1);
		expect(engine.stats().frames).toBe(3);
	} finally {
		await engine.close();
	}
});

it('honours a zero tolerance override for strictly spaced draws', async () => {
	const engine = await ready(undefined, { scheduleToleranceMs: 0 });

	try {
		engine.setTargetFps(30);

		for (const mediaTimeMs of [0, 33]) {
			await engine.render({
				mediaTimeMs,
				rate: 1,
				discontinuity: 0,
			});
		}

		expect(engine.stats().frames).toBe(1);
	} finally {
		await engine.close();
	}
});

it('reports one notice per hidden interval only for an explicitly undersized surface', async () => {
	const engine = await createLibassEngine({ governor: { minSurfacePx: 32 } });
	const report = vi.fn();
	const held = { kind: 'held', reason: 'surface-too-small' };

	engine.on('error', report);

	try {
		await engine.loadTrack(track);
		expect(await engine.render(time)).toMatchObject(held);
		expect(report).not.toHaveBeenCalled();

		for (const height of [31, 30, 30]) {
			engine.setSurface(testSurface(64, height));
			expect(await engine.render(time)).toMatchObject(held);
		}

		expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			code: 'libass:surface/too-small',
			id: 7111,
			severity: 'info',
		}));

		expect(engine.stats().frames).toBe(0);
		engine.setSurface(testSurface(64, 32));
		await engine.render(time);
		expect(engine.stats().frames).toBe(1);
		engine.setSurface(testSurface(64, 31));
		expect(await engine.render(time)).toMatchObject(held);
		expect(report).toHaveBeenCalledTimes(2);
	} finally {
		await engine.close();
	}
});
