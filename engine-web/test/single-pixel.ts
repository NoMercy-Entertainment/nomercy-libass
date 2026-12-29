import { Native, type Module } from '../src/worker/native.js';
import { vi } from 'vitest';

function singlePixel(colour: number) {
	const heap = new Uint8Array(512);
	// One 1x1 ASS_Image at address 64 with its byte at 128.
	const view = new DataView(heap.buffer);

	for (const offset of [64, 68, 72]) {
		view.setUint32(offset, 1, true);
	}

	view.setUint32(76, 128, true);
	view.setUint32(80, colour, true);
	const previous = new Map<number, number>();
	const draw = vi.fn((renderer: number, _track: number, ms: bigint, changed: number) => {
		const tail = ms < 100n
			? 2
			: 0;
		const value = ms < 40n
			? 1
			: tail;

		const different = previous.get(renderer) !== value;

		view.setInt32(changed, Number(different), true);
		previous.set(renderer, value);
		heap[128] = value;

		return value
			? 64
			: 0;
	});

	return { heap, draw };
}

export const load = {
	kind: 'load' as const,
	text: '[Script Info]',
	fonts: [],
	glyphs: 10,
	megabytes: 1,
};

export const sample = {
	kind: 'render' as const,
	time: 0,
	width: 640,
	height: 360,
	sourceWidth: 640,
	sourceHeight: 360,
	aspect: 1,
	zoomX: 1,
	zoomY: 1,
	scale: 1,
	limit: 1,
	force: false,
};

export const raster = {
	width: sample.width,
	height: sample.height,
	limit: 5,
};

function recordedCalls() {
	return {
		freeTrack: vi.fn<(handle: number) => void>(),
		freeRenderer: vi.fn<(handle: number) => void>(),
		freeLibrary: vi.fn<(handle: number) => void>(),
		margins: vi.fn<(renderer: number, ...sides: number[]) => void>(),
		useMargins: vi.fn<(renderer: number, use: number) => void>(),
	};
}

// What a track in parts calls on libass; the fake track holds no lines.
function fedTrackCalls() {
	const noop = () => {};

	return {
		_ass_process_codec_private: noop,
		_ass_process_chunk: noop,
		_ass_prune_events: noop,
		_ass_flush_events: noop,
	};
}

export function worker(colour = 0) {
	const { heap, draw } = singlePixel(colour);
	const noop = () => {};
	const calls = recordedCalls();
	let handle = 1;
	const native = new Native({
		HEAPU8: heap,
		FS: { writeFile: noop },
		_malloc: () => 256,
		_free: noop,
		_ass_library_init: () => 1,
		_ass_library_done: calls.freeLibrary,
		_ass_renderer_init: () => ++handle,
		_ass_renderer_done: calls.freeRenderer,
		_ass_read_memory: () => ++handle,
		_ass_new_track: () => ++handle,
		...fedTrackCalls(),
		_ass_free_track: calls.freeTrack,
		_ass_set_cache_limits: noop,
		_ass_set_frame_size: noop,
		_ass_set_storage_size: noop,
		_ass_set_margins: calls.margins,
		_ass_set_use_margins: calls.useMargins,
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
		heap,
		...calls,
	};
}
