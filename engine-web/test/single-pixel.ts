import { vi } from 'vitest';

export function singlePixel(colour: number) {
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

	return { heap, draw };
}
