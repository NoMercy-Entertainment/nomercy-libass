import { load, raster, sample, worker } from './single-pixel.js';
import { usesTv601 } from '../src/subtitle-color.js';
import { expect, it, vi } from 'vitest';

it('keeps the live renderer and collision track isolated from future frames', () => {
	const { native, draw } = worker();

	native.prepare(42);
	native.render({ ...sample, time: 23 });
	const [live, ahead, next] = draw.mock.calls;

	expect(ahead?.[0]).not.toBe(live?.[0]);
	expect(ahead?.[1]).not.toBe(live?.[1]);
	expect(next?.slice(0, 2)).toEqual(live?.slice(0, 2));
});

it('consumes prepared changes, unchanged masks and clears exactly once', () => {
	const { native, draw, first } = worker();

	native.prepare(41.708);
	expect(first?.[0]?.pixels[0]).toBe(1);
	expect(native.render({ ...sample, time: 42 })?.[0]?.pixels[0]).toBe(2);
	native.prepare(83);
	expect(native.render({ ...sample, time: 83 })).toBeUndefined();
	native.prepare(125);
	expect(native.render({ ...sample, time: 125 })).toEqual([]);
	expect(draw).toHaveBeenCalledTimes(4);
	expect(native.render({ ...sample, time: 125 })).toBeUndefined();
	expect(draw).toHaveBeenCalledTimes(5);
});

it('compares a skipped prediction to the displayed frame, including a missed clear', () => {
	const { native } = worker();

	native.prepare(42);
	expect(native.render({ ...sample, time: 83 })?.[0]?.pixels[0]).toBe(2);
	native.prepare(125);
	expect(native.render({ ...sample, time: 167 })).toEqual([]);
});

it('discards the native list across a forced render, font change or track replacement', () => {
	const { native, draw } = worker();

	native.prepare(42);

	native.render({
		...sample,
		time: 42,
		force: true,
		scale: 2,
	});

	expect(draw).toHaveBeenCalledTimes(3);
	native.prepare(83);
	native.addFont({ name: 'test', bytes: new Uint8Array(16) });
	native.render({ ...sample, time: 83 });
	expect(draw).toHaveBeenCalledTimes(5);
	native.prepare(125);
	native.load(load);
	native.render({ ...sample, time: 125 });
	expect(draw).toHaveBeenCalledTimes(7);
	native.clear();
	native.prepare(167);
	expect(native.render({ ...sample, time: 167 })).toEqual([]);
	expect(draw).toHaveBeenCalledTimes(7);
});

const outdated = [
	{ time: 4 },
	{ force: true },
	{ width: 320 },
	{ zoomY: 1.25 },
	{ limit: 4 },
];

it('delivers prepared pixels only for the requested sample and canvas', () => {
	const { native } = worker();
	const plan = { ...raster, truncate: true };
	const receive = vi.fn();

	native.prepare(42, plan);
	expect(receive).not.toHaveBeenCalled();
	const images = native.render({
		...sample,
		time: 42,
		limit: 5,
	}, receive);

	expect(images?.[0]?.pixels[0]).toBe(2);

	expect(receive).toHaveBeenCalledExactlyOnceWith({
		width: sample.width,
		height: sample.height,
		truncate: true,
		bytes: new Uint8ClampedArray([0, 0, 0, 2]),
	});

	for (const change of outdated) {
		native.prepare(0, plan);
		const frame = native.render({
			...sample,
			limit: 5,
			...change,
		}, receive);

		expect(frame?.[0]?.pixels[0]).toBe(1);
		native.render({ ...sample, time: 42 });
	}

	expect(receive).toHaveBeenCalledOnce();
});

it('tells libass which part of a cropped picture lies outside the frame', () => {
	const { native, margins, useMargins } = worker();

	native.render({ ...sample, zoomY: 1.25 });
	expect(margins.mock.lastCall?.slice(1)).toEqual([-45, -45, 0, 0]);
	expect(useMargins.mock.lastCall?.[1]).toBe(1);

	native.render({ ...sample, zoomX: 1.5 });
	expect(margins.mock.lastCall?.slice(1)).toEqual([0, 0, -160, -160]);

	native.render(sample);
	expect(margins.mock.lastCall?.slice(1)).toEqual([0, 0, 0, 0]);
	expect(useMargins.mock.lastCall?.[1]).toBe(0);
});

it('applies the current byte limit when collecting a prepared list', () => {
	const { native } = worker();

	native.prepare(42);

	expect(() => native.render({
		...sample,
		time: 42,
		limit: 0,
	})).toThrow('Frame over budget');
});

it('reads only the script info matrix and applies the default for older scripts', () => {
	expect(usesTv601('[Script Info]\nTitle: Example')).toBe(true);
	expect(usesTv601('\uFEFF[Script Info]\r\nycbcr matrix: tv.601  ')).toBe(true);

	for (const value of ['None', 'TV.709', 'PC.601', 'unknown']) {
		const script = '[Script Info]\nYCbCr Matrix: ' + value + '\n[Events]\nYCbCr Matrix: TV.601';

		expect(usesTv601(script)).toBe(false);
	}
});

it('converts prepared colours once and preserves transparency', () => {
	for (const copy of [true, false]) {
		const { native } = worker(0x4080c080);
		const plan = {
			...raster,
			convert: true,
			truncate: true,
		};

		native.prepare(42, copy
			? plan
			: undefined);

		const result = native.render({
			...sample,
			time: 42,
			limit: 5,
			convert: true,
		});

		expect(result?.[0]?.colour).toBe(0x397ec580);
	}
});
