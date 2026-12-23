import type { Page } from 'playwright';
import { testSurface } from './canvas-tiles.ts';

export async function checkStraightAlpha(page: Page, gpu: boolean) {
	const surface = testSurface(256, 256);
	const peaks = await page.evaluate(async ({ gpu, surface }) => {
		const path = '/index.js';
		const { MaskCompositor }: typeof import('../src/index.js') = await import(path);
		const overlay = new MaskCompositor(document.body, gpu);
		const pixels = Uint8Array.from({ length: 256 }, (_value, x) => x);
		const images = Array.from({ length: 256 }, (_value, y) => ({
			x: 0,
			y,
			width: 256,
			height: 1,
			colour: 0x4080C000 + y,
			pixels,
		}));

		function draw() {
			overlay.setSurface(surface);

			overlay.paint({
				kind: 'frame',
				token: 1,
				generation: 1,
				nextChangeAtMs: null,
				waitingLines: 0,
				images,
			});

			const canvas = document.querySelector<HTMLCanvasElement>('canvas.nomercy-libass-box');

			if (!canvas || !canvas.getContext(gpu
				? 'webgl2'
				: '2d'))
				throw Error('Requested compositor unavailable');

			return canvas;
		}

		// x is the glyph coverage, y is the ASS transparency. Keep both
		// fractions until the final rounding, independent of painter internals.
		function compare(data: Uint8ClampedArray, level: number) {
			let peak = 0;

			for (let y = 0; y < 256; y++) {
				for (let x = 0; x < 256; x++) {
					const opacity = x / 255 * (1 - y / 255);

					for (const [channel, ink] of [64, 128, 192].entries()) {
						const actual = data[(y * 256 + x) * 4 + channel];
						const expected = Math.round(ink * opacity + level * (1 - opacity));

						if (actual === undefined || Math.abs(actual - expected) > 1)
							throw Error('Coverage ' + x + ', transparency ' + y + ', ink ' + ink +
								', background ' + level + ', got ' + actual + ', expected ' + expected);

						peak = Math.max(peak, Math.abs(actual - expected));
					}
				}
			}

			return peak;
		}

		try {
			const source = draw();
			const canvas = document.createElement('canvas');

			canvas.width = canvas.height = 256;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });

			if (!ctx)
				throw Error('Missing readback context');

			return [0, 128, 255].map((level) => {
				ctx.fillStyle = 'rgb(' + level + ',' + level + ',' + level + ')';
				ctx.fillRect(0, 0, 256, 256);
				ctx.drawImage(source, 0, 0);

				return compare(ctx.getImageData(0, 0, 256, 256).data, level);
			});
		} finally {
			overlay.dispose();
		}
	}, { gpu, surface });

	console.log('compositor/straight-alpha-formula', gpu
		? 'WebGL'
		: 'Canvas',
	'65536 pairs on black, grey and white, max deltas', peaks);
}
