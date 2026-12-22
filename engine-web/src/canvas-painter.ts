import type { SubtitleImage } from './contract.js';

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

type BufferView = Pick<ImageData, 'data' | 'width'>;

// Exact floor(a * b / 255) for two bytes. For p = 255q + r,
// (p + 1) * 257 = 65536q + (r + 1) * 257 - q. The remainder
// lies in [0, 65535], so the shift never rounds a channel up.
function multiply(channel: number, factor: number) {
	return ((channel * factor + 1) * 257) >>> 16;
}

// ImageData stores straight RGBA. Blend the ASS layers in premultiplied
// bytes first, with the same integer divisions as the WebGL shader.
function blend(data: BufferView, image: SubtitleImage, x: number,
	y: number, width: number, height: number) {
	const { pixels, colour } = image;
	const opacity = 255 - (colour & 255);
	const red = colour >>> 24, green = (colour >>> 16) & 255, blue = (colour >>> 8) & 255;
	const bytes = data.data;
	const mask = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
	const output = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	// ASS colours are RRGGBB followed by inverse alpha. Big-endian
	// writes keep the RGBA bytes in order on every host.
	const solid = colour | 255;
	const left = Math.max(x, image.x), right = Math.min(x + width, image.x + image.width);
	const bottom = Math.min(y + height, image.y + image.height);

	for (let row = Math.max(y, image.y); row < bottom; row++) {
		let source = (row - image.y) * image.width + left - image.x;
		let i = ((row - y) * data.width + left - x) * 4;

		for (let col = left; col < right; col++, i += 4) {
			// Skip blank runs and paint solid runs without blending. Never
			// read across a clipped row, even on an unaligned mask view.
			if ((col & 3) === 0 && col + 4 <= right) {
				const run = mask.getUint32(source);

				if (run === 0 || (run === 0xffffffff && opacity === 255)) {
					if (run) {
						output.setUint32(i, solid);
						output.setUint32(i + 4, solid);
						output.setUint32(i + 8, solid);
						output.setUint32(i + 12, solid);
					}

					source += 4;
					col += 3;
					i += 12;
					continue;
				}
			}

			const alpha = multiply(mask.getUint8(source++), opacity);

			if (!alpha) continue;

			if (alpha === 255) {
				output.setUint32(i, solid);
				continue;
			}

			const inverse = 255 - alpha;

			bytes[i] = multiply(red, alpha) + multiply(output.getUint8(i), inverse);
			bytes[i + 1] = multiply(green, alpha) + multiply(output.getUint8(i + 1), inverse);
			bytes[i + 2] = multiply(blue, alpha) + multiply(output.getUint8(i + 2), inverse);
			bytes[i + 3] = alpha + multiply(output.getUint8(i + 3), inverse);
		}
	}
}

// Canvas uses straight colour on input but stores premultiplied bytes.
// Some implementations round the product up instead of to nearest.
// Probe only a synthetic pixel on the detached, empty mask canvas.
function roundsUp(mask: CanvasRenderingContext2D) {
	const probe = mask.createImageData(1, 1);

	probe.data.set([128, 0, 0, 2]);
	mask.putImageData(probe, 0, 0);

	try {
		return (mask.getImageData(0, 0, 1, 1).data[0] ?? 0) > 192;
	} catch {
		// A browser can disallow canvas reads while still accepting writes.
		return false;
	}
}

function straighten(data: BufferView, width: number, height: number, truncate: boolean) {
	const bytes = data.data;
	const bias = truncate
		? 0
		: 0.5;

	for (let row = 0; row < height; row++) {
		let i = row * data.width * 4;

		for (let col = 0; col < width; col++, i += 4) {
			const alpha = (bytes[i + 3] ?? 0);

			if (!alpha || alpha === 255) continue;

			bytes[i] = Math.floor((bytes[i] ?? 0) * 255 / alpha + bias);
			bytes[i + 1] = Math.floor((bytes[i + 1] ?? 0) * 255 / alpha + bias);
			bytes[i + 2] = Math.floor((bytes[i + 2] ?? 0) * 255 / alpha + bias);
		}
	}
}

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
			const hint = canvasFrames.get(images);
			const ready = hint?.pixels;

			if (hint) {
				hint.mode.truncate = truncate;
				delete hint.pixels;
			}

			const rgba = ready && ready.width === surfaceWidth &&
				ready.height === surfaceHeight &&
				ready.truncate === truncate && typeof ImageData === 'function' &&
				ready.bytes.length === byteLength(regions)
				? ready.bytes
				: undefined;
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
					if (!data || data.width < width || data.height < height) {
						data = mask.createImageData(Math.max(data?.width ?? 0,
							width), Math.max(data?.height ?? 0, height));
					} else {
						data.data.fill(0, 0, height * data.width * 4);
					}

					paintLayers(data, region, truncate);
					patchData = data;
				}

				ctx.putImageData(patchData, x, y, 0, 0, width, height);
			}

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
