import type { SubtitleImage } from './contract.js';
import { blend, type BufferView, roundsUp, straighten } from './canvas-blend.js';

// The caller receives the original ASS masks. Only the Canvas
// 2D painter opts into worker blending, using its own rounding convention.
export interface CanvasPlan {
	width: number;
	height: number;
	truncate: boolean;
}

export interface CanvasMode {
	truncate?: boolean;
	recycle?: ArrayBuffer;
}

export const maxCanvasBytes = 6 * 1024 * 1024;

export interface CanvasPixels extends CanvasPlan {
	bytes: Uint8ClampedArray<ArrayBuffer>;
}

export const canvasFrames = new WeakMap<readonly SubtitleImage[], {
	mode: CanvasMode;
	pixels?: CanvasPixels;
}>();

const tileWidth = 1024, tileHeight = 256;

interface Tile {
	left: number;
	top: number;
	right: number;
	bottom: number;
	layers: SubtitleImage[];
}

// Limit the scratch image to 1 MiB. Build only occupied tiles, preserving
// paint order within each one. Signs in opposite corners need no full-frame pass.
function tiles(images: readonly SubtitleImage[], surfaceWidth: number, surfaceHeight: number) {
	const width = tileWidth, height = tileHeight;
	const columns = Math.ceil(surfaceWidth / width);
	const regions = new Map<number, Tile>();

	for (const image of images) {
		const left = Math.max(0, image.x), right = Math.min(surfaceWidth, image.x + image.width);
		const top = Math.max(0, image.y), bottom = Math.min(surfaceHeight, image.y + image.height);

		if (left >= right || top >= bottom || (image.colour & 255) === 255) continue;

		for (let y = Math.floor(top / height); y * height < bottom; y++) {
			for (let x = Math.floor(left / width); x * width < right; x++) {
				const key = y * columns + x;
				let tile = regions.get(key);

				if (!tile) {
					tile = {
						left: surfaceWidth,
						top: surfaceHeight,
						right: 0,
						bottom: 0,
						layers: [],
					};

					regions.set(key, tile);
				}

				tile.left = Math.min(tile.left, Math.max(left, x * width));
				tile.right = Math.max(tile.right, Math.min(right, (x + 1) * width));
				tile.top = Math.min(tile.top, Math.max(top, y * height));
				tile.bottom = Math.max(tile.bottom, Math.min(bottom, (y + 1) * height));
				tile.layers.push(image);
			}
		}
	}

	return regions;
}

function paintLayers(buffer: BufferView, region: Tile, truncate: boolean) {
	const { left, top, right, bottom, layers } = region;

	for (const image of layers) {
		blend(buffer, image, left, top, right - left, bottom - top);
	}

	straighten(buffer, right - left, bottom - top, truncate);
}

function byteLength(regions: Map<number, Tile>) {
	let length = 0;

	for (const region of regions.values()) {
		length += 4 * (region.right - region.left) * (region.bottom - region.top);
	}

	return length;
}

// Bound the combined raw and RGBA bytes by the existing frame limit.
// Keep one transferable allocation and never expand an entire 4K surface.
export function prepareCanvas(images: readonly SubtitleImage[], plan: CanvasPlan, limit: number,
	recycle?: ArrayBuffer): CanvasPixels | undefined {
	const regions = tiles(images, plan.width, plan.height);
	const length = byteLength(regions);

	for (const image of images) {
		limit -= image.pixels.byteLength;
	}

	const budget = Math.min(maxCanvasBytes, limit);

	if (!length || length > budget) return;

	// Round capacity up by at most 256 KiB for moving edges. Only expose
	// the active bytes and erase every reused pixel before blending.
	const step = 256 * 1024;
	const capacity = Math.min(Math.ceil(length / step) * step, budget);
	const bytes = recycle && recycle.byteLength >= length && recycle.byteLength <= budget
		? new Uint8ClampedArray(recycle, 0, length).fill(0)
		: new Uint8ClampedArray(new ArrayBuffer(capacity), 0, length);
	let offset = 0;

	for (const region of regions.values()) {
		const width = region.right - region.left;
		const end = offset + 4 * width * (region.bottom - region.top);

		paintLayers({ width, data: bytes.subarray(offset, end) }, region, plan.truncate);
		offset = end;
	}

	return {
		width: plan.width,
		height: plan.height,
		truncate: plan.truncate,
		bytes,
	};
}

function scratch(mask: CanvasRenderingContext2D, width: number, height: number, data?: ImageData) {
	if (!data)
		return mask.createImageData(width, height);

	if (data.width < width || data.height < height)
		return mask.createImageData(Math.max(data.width, width), Math.max(data.height, height));

	data.data.fill(0, 0, height * data.width * 4);

	return data;
}

function drawTiles(ctx: CanvasRenderingContext2D, mask: CanvasRenderingContext2D,
	truncate: boolean, regions: Map<number, Tile>, data?: ImageData, rgba?: CanvasPixels['bytes']) {
	let offset = 0;

	for (const region of regions.values()) {
		const { left: x, top: y, right, bottom } = region;
		const width = right - x, height = bottom - y;
		let patchData: ImageData;

		if (rgba) {
			const end = offset + width * height * 4;

			patchData = new ImageData(rgba.subarray(offset, end), width, height);
			offset = end;
		} else {
			data = scratch(mask, width, height, data);
			paintLayers(data, region, truncate);
			patchData = data;
		}

		ctx.putImageData(patchData, x, y, 0, 0, width, height);
	}

	return data;
}

function takePixels(images: readonly SubtitleImage[], canvas: HTMLCanvasElement,
	truncate: boolean, regions: Map<number, Tile>) {
	const hint = canvasFrames.get(images);
	const ready = hint?.pixels;

	if (hint) {
		hint.mode.truncate = truncate;
		delete hint.pixels;
	}

	const rgba = ready && ready.width === canvas.width &&
		ready.height === canvas.height &&
		ready.truncate === truncate && typeof ImageData === 'function' &&
		ready.bytes.length === byteLength(regions)
		? ready.bytes
		: undefined;

	return { hint, rgba };
}

export function canvasPainter(canvas: HTMLCanvasElement) {
	const ctx = canvas.getContext('2d');
	const tile = document.createElement('canvas');

	tile.width = tile.height = 1;
	const mask = tile.getContext('2d');

	if (!ctx || !mask)
		throw Error('Canvas 2D unavailable');

	const truncate = roundsUp(mask);
	let data: ImageData | undefined;

	return {
		draw(images: readonly SubtitleImage[]) {
			const surfaceWidth = canvas.width, surfaceHeight = canvas.height;

			ctx.clearRect(0, 0, surfaceWidth, surfaceHeight);
			const regions = tiles(images, surfaceWidth, surfaceHeight);
			const { hint, rgba } = takePixels(images, canvas, truncate, regions);

			data = drawTiles(ctx, mask, truncate, regions, data, rgba);

			// putImageData copied the mask, so the worker can reuse this buffer.
			if (hint && rgba) {
				hint.mode.recycle = rgba.buffer;
			}
		},
		dispose() {
			data = undefined;
			tile.width = tile.height = 0;
		},
	};
}
