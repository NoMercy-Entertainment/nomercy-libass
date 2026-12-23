import { tv601To709 } from '../subtitle-color.js';
import type { CanvasPixels } from '../canvas-painter.js';
import type { SubtitleImage } from '../contract.js';
import type { Module } from './module.js';
import type { Command } from './protocol.js';

export class FrameLimitError extends Error {
	constructor() { super('Frame over budget'); }
}

export interface Prepared {
	time: number;
	head: number;
	copied?: {
		images: SubtitleImage[];
		canvas: CanvasPixels | undefined;
		limit: number;
	};
}

export function preparedMasks(ready: Prepared, input: Extract<Command, { kind: 'render' }>,
	api: Module, changed: number, receive?: (pixels: CanvasPixels) => void) {
	const cached = ready.copied;

	if (cached && input.limit >= cached.limit) {
		const { canvas } = cached;

		if (canvas && input.width === canvas.width && input.height === canvas.height) {
			receive?.(canvas);
		}

		return cached.images;
	}

	const view = new DataView(api.HEAPU8.buffer);

	return view.getInt32(changed, true)
		? masks(view, ready.head, input.limit, input.convert)
		: undefined;
}

// The last row has no guaranteed stride padding.
function copyRows(view: DataView, data: number, stride: number, width: number, height: number) {
	const pixels = new Uint8Array(width * height);

	for (let row = 0; row < height; row++) {
		pixels.set(new Uint8Array(view.buffer, data + row * stride, width), row * width);
	}

	return pixels;
}

// wasm32 ASS_Image.
export function masks(view: DataView, pointer: number, remaining: number,
	convert = false): SubtitleImage[] {
	const images: SubtitleImage[] = [];

	while (pointer) {
		const width = view.getUint32(pointer, true);
		const height = view.getUint32(pointer + 4, true);
		const stride = view.getUint32(pointer + 8, true);
		const data = view.getUint32(pointer + 12, true);

		remaining -= width * height;

		if (stride < width)
			throw Error('Invalid mask stride');

		if (remaining < 0)
			throw new FrameLimitError();

		const colour = view.getUint32(pointer + 16, true);

		images.push({
			width,
			height,
			pixels: copyRows(view, data, stride, width, height),
			colour: convert
				? tv601To709(colour)
				: colour,
			x: view.getInt32(pointer + 20, true),
			y: view.getInt32(pointer + 24, true),
		});

		pointer = view.getUint32(pointer + 28, true);
	}

	return images;
}
