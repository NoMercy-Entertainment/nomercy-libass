import type { SubtitleImage } from './contract.js';

export type BufferView = Pick<ImageData, 'data' | 'width'>;

// Exact floor(a * b / 255) for two bytes. For p = 255q + r,
// (p + 1) * 257 = 65536q + (r + 1) * 257 - q. The remainder
// lies in [0, 65535], so the shift never rounds a channel up.
function multiply(channel: number, factor: number) {
	return ((channel * factor + 1) * 257) >>> 16;
}

function tint(channel: number, weight: number) {
	return Math.floor(channel * weight / 65025);
}

// ImageData stores straight RGBA. Blend the ASS layers in premultiplied
// bytes first, with the same integer divisions as the WebGL shader.
export function blend(data: BufferView, image: SubtitleImage, x: number,
	y: number, width: number, height: number) {
	const { pixels, colour } = image;
	const opacity = 255 - (colour & 255);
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
			if ((col & 3) === 0 && col + 4 <= right &&
				paintRun(mask.getUint32(source), opacity, output, i, solid)) {
				source += 4;
				col += 3;
				i += 12;
				continue;
			}

			blendPixel(bytes, output, i, mask.getUint8(source++) * opacity, colour);
		}
	}
}

// Skip blank runs and paint solid runs without blending. The caller
// checks that all four pixels are inside the clipped row.
function paintRun(run: number, opacity: number, output: DataView, i: number, solid: number) {
	if (run === 0)
		return true;

	if (run !== 0xffffffff || opacity !== 255)
		return false;

	output.setUint32(i, solid);
	output.setUint32(i + 4, solid);
	output.setUint32(i + 8, solid);
	output.setUint32(i + 12, solid);

	return true;
}

function blendPixel(bytes: BufferView['data'], output: DataView, i: number, weight: number, colour: number) {
	// Preserve fractional opacity through the colour multiplication.
	const alpha = Math.floor(weight / 255);

	if (!alpha) return;

	if (alpha === 255) {
		output.setUint32(i, colour | 255);

		return;
	}

	const inverse = 255 - alpha;
	const red = colour >>> 24, green = (colour >>> 16) & 255, blue = (colour >>> 8) & 255;

	bytes[i] = tint(red, weight) + multiply(output.getUint8(i), inverse);
	bytes[i + 1] = tint(green, weight) + multiply(output.getUint8(i + 1), inverse);
	bytes[i + 2] = tint(blue, weight) + multiply(output.getUint8(i + 2), inverse);
	bytes[i + 3] = alpha + multiply(output.getUint8(i + 3), inverse);
}

// Canvas uses straight colour on input but stores premultiplied bytes.
// Some implementations round the product up instead of to nearest.
// Probe only a synthetic pixel on the detached, empty mask canvas.
export function roundsUp(mask: CanvasRenderingContext2D) {
	const probe = mask.createImageData(1, 1);

	probe.data.set([128, 0, 0, 2]);
	mask.putImageData(probe, 0, 0);

	try {
		const [red] = mask.getImageData(0, 0, 1, 1).data;

		return red !== undefined && red > 192;
	} catch {
		// A browser can disallow canvas reads while still accepting writes.
		return false;
	}
}

export function straighten(data: BufferView, width: number, height: number, truncate: boolean) {
	const bytes = data.data;
	const bias = truncate
		? 0
		: 0.5;

	for (let row = 0; row < height; row++) {
		let i = row * data.width * 4;

		for (let col = 0; col < width; col++, i += 4) {
			const alpha = bytes[i + 3];

			if (!alpha || alpha === 255) continue;

			const red = bytes[i], green = bytes[i + 1], blue = bytes[i + 2];

			if (red === undefined || green === undefined || blue === undefined) continue;

			bytes[i] = Math.floor(red * 255 / alpha + bias);
			bytes[i + 1] = Math.floor(green * 255 / alpha + bias);
			bytes[i + 2] = Math.floor(blue * 255 / alpha + bias);
		}
	}
}
