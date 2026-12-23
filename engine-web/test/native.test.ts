import { usesTv601 } from '../src/subtitle-color.js';
import { expect, it, vi } from 'vitest';
import { Native, type Module } from '../src/worker/native.js';

const load = {
	kind: 'load' as const,
	text: '[Script Info]',
	fonts: [],
	glyphs: 10,
	megabytes: 1,
};
const sample = {
	kind: 'render' as const,
	time: 0,
	width: 640,
	height: 360,
	sourceWidth: 640,
	sourceHeight: 360,
	aspect: 1,
	scale: 1,
	limit: 1,
	force: false,
};

function worker(colour = 0) {
	const heap = new Uint8Array(512);
	// One 1x1 ASS_Image at address 64 with its byte at 128.
	const view = new DataView(heap.buffer);

	for (const offset of [64, 68, 72]) {
		view.setUint32(offset, 1, true);
	}

	view.setUint32(76, 128, true);
	view.setUint32(80, colour, true);
	let previous = -1;
	const draw = vi.fn((_renderer: number, _track: number, ms: bigint, changed: number) => {
		const tail = ms < 100n
			? 2
			: 0;
		const value = ms < 40n
			? 1
			: tail;

		view.setInt32(changed, Number(previous !== value), true);
		previous = value;
		heap[128] = value;

		return value
			? 64
			: 0;
	});
	const noop = () => {};
	const native = new Native({
		HEAPU8: heap,
		FS: { writeFile: noop },
		_malloc: () => 256,
		_free: noop,
		_ass_library_init: () => 1,
		_ass_library_done: noop,
		_ass_renderer_init: () => 2,
		_ass_renderer_done: noop,
		_ass_read_memory: () => 3,
		_ass_free_track: noop,
		_ass_set_cache_limits: noop,
		_ass_set_frame_size: noop,
		_ass_set_storage_size: noop,
		_ass_set_font_scale: noop,
		ccall: noop,
		_ass_render_frame: draw,
	} as const satisfies Module);

	native.load(load);
	const first = native.render(sample);

	return {
		native,
		draw,
		first,
	};
}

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

it('delivers prepared pixels only for the requested sample and canvas', () => {
	const { native } = worker();
	const plan = {
		width: sample.width,
		height: sample.height,
		truncate: true,
		limit: 5,
	};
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

	for (const change of [{ time: 4 }, { force: true }, { width: 320 }, { limit: 4 }]) {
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
			width: sample.width,
			height: sample.height,
			limit: 5,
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
