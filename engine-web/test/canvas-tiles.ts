import type { Page } from 'playwright';

export function testSurface(width: number, height: number, x = 0, y = 0) {
	return {
		videoRect: {
			width,
			height,
			x,
			y,
		},
		density: 1,
		screen: { width, height },
		sourceVideo: {
			width,
			height,
			pixelAspect: 1,
		},
	};
}

export async function checkCanvasTiles(page: Page) {
	await page.evaluate(async (surface) => {
		const entry = '/index.js';
		const { MaskCompositor }: typeof import('../src/index.js') = await import(entry);
		const overlay = new MaskCompositor(document.body, false);
		const base = {
			token: 1,
			generation: 1,
			nextChangeAtMs: null,
		};
		const rect = (x: number, y: number, width: number,
			height: number, colour: number, alpha = 255) =>
			({
				x,
				y,
				width,
				height,
				colour,
				pixels: new Uint8Array(width * height).fill(alpha),
			});
		const first = rect(-1, -1, 1032, 262, 0xff00007f, 129);
		const second = rect(1023, 255, 4, 3, 0x00ff007f);
		const frame = {
			...base,
			kind: 'frame' as const,
			waitingLines: 0,
			images: [first, second],
		};
		const unchanged = { ...base, kind: 'unchanged' as const };
		const canvas = document.querySelector<HTMLCanvasElement>('canvas.nomercy-libass-box');

		if (!canvas)
			throw Error('Missing canvas');

		const ctx = canvas.getContext('2d');

		if (!ctx)
			throw Error('Missing ctx');

		const background = document.createElement('canvas');

		background.width = background.height = 1;
		const pixel = background.getContext('2d');

		if (!pixel)
			throw Error('Missing pixel');

		const check = (x: number, y: number, expected: string) => {
			const alpha = ctx.getImageData(x, y, 1, 1).data[3];

			pixel.fillStyle = 'black';
			pixel.fillRect(0, 0, 1, 1);
			pixel.drawImage(canvas, x, y, 1, 1, 0, 0, 1, 1);
			const rgba = pixel.getImageData(0, 0, 1, 1).data;

			if (alpha === undefined)
				throw Error('Missing alpha');

			rgba[3] = alpha;

			if (rgba.join() !== expected)
				throw Error('Canvas tile ' + x + ',' + y + ' produced ' + rgba.join());
		};

		try {
			overlay.setSurface(surface);
			overlay.paint(frame);

			for (const x of [1023, 1024, 1026]) {
				for (const y of [255, 256, 257]) {
					check(x, y, '31,128,0,159');
				}
			}

			check(0, 0, '64,0,0,64');
			check(1029, 259, '64,0,0,64');
			// Compare all 65,536 coverage/opacity combinations against the
			// scalar reference with a fully opaque destination. This avoids
			// browser rounding when reading translucent pixels back.
			const ramp = Uint8Array.from({ length: 256 }, (_value, x) => x);
			const rows = Array.from({ length: 256 }, (_value, y) => ({
				...rect(0, y, 256, 1, 0xe853a400 + (255 - y)), pixels: ramp,
			}));

			overlay.paint({ ...frame, images: [rect(0, 0, 256, 256, 0x176f3900), ...rows] });
			const rgba = ctx.getImageData(0, 0, 256, 256).data;

			for (let y = 0; y < 256; y++) {
				for (let x = 0; x < 256; x++) {
					const alpha = Math.floor(x * y / 255);
					const channel = (src: number, dst: number) =>
						Math.floor(src * x * y / 65025) + Math.floor(dst * (255 - alpha) / 255);
					const i = (256 * y + x) * 4;

					if (rgba[i] !== channel(232, 23) || rgba[i + 1] !== channel(83, 111) ||
						rgba[i + 2] !== channel(164, 57) || rgba[i + 3] !== 255)
						throw Error('Wrong blend at coverage ' + x + ' and opacity ' + y);
				}
			}

			// A clipped, unaligned subarray ends with a three-pixel tail.
			const runs = new Uint8Array([99, 33, 255, 255, 255, 255,
				0, 0, 0, 0, 255, 255, 255]).subarray(1);
			const stripe = { ...rect(-1, 0, 12, 1, 0xe853a400), pixels: runs };

			overlay.paint({ ...frame, images: [rect(0, 0, 12, 1, 0x176f3900), stripe] });

			for (let x = 0; x < 12; x++) {
				check(x, 0, x < 4 || (x >= 8 && x < 11)
					? '232,83,164,255'
					: '23,111,57,255');
			}

			overlay.paint({ ...frame, images: [rect(0, 0, 12, 1, 0x176f3900),
				{ ...stripe, colour: 0xe853a47f }] });

			check(0, 0, '127,96,110,255');
			check(4, 0, '23,111,57,255');
			check(10, 0, '127,96,110,255');
			const sign = rect(100, 100, 3, 2, 0xff000000);
			const held = {
				...base,
				kind: 'held' as const,
				reason: 'engine-restarting' as const,
			};

			const painterPath = '/canvas-painter.js';
			const { canvasFrames,
				prepareCanvas }: typeof import('../src/canvas-painter.js') = await import(painterPath);
			const mode: import('../src/canvas-painter.js').CanvasMode = {};

			canvasFrames.set(frame.images, { mode });
			overlay.paint(frame);

			if (mode.truncate === undefined)
				throw Error('Missing canvas rounding mode');

			const plan = {
				width: canvas.width,
				height: canvas.height,
				truncate: mode.truncate,
			};
			const pixels = prepareCanvas(frame.images, plan,
				6 << 20);

			if (!pixels)
				throw Error('Missing pixels');

			canvasFrames.set(frame.images, { mode, pixels });
			overlay.paint(frame);
			check(1024, 256, '31,128,0,159');

			if (mode.recycle !== pixels.bytes.buffer)
				throw Error('Prepared pixels not consumed');

			// Deliberately blank data must be ignored after a layout or rounding change.
			pixels.bytes.fill(0);

			for (const change of [{ width: 1 }, { truncate: !plan.truncate },
				{ bytes: pixels.bytes.subarray(0, 4) }]) {
				canvasFrames.set(frame.images, { mode, pixels: { ...pixels, ...change } });
				overlay.paint(frame);
				check(1024, 256, '31,128,0,159');
			}

			overlay.paint({ ...frame, images: [sign] });
			check(100, 100, '255,0,0,255');
			check(103, 100, '0,0,0,0');
			overlay.paint(unchanged);
			check(100, 100, '255,0,0,255');
			overlay.paint(held);
			check(100, 100, '255,0,0,255');
			overlay.paint({ ...held, reason: 'surface-too-small' });
			check(100, 100, '0,0,0,0');

			const split = {
				...frame,
				images: [rect(1020, 252, 8, 8, 0xff000000), rect(1023, 255, 2, 2, 0x00ff0000)],
			};

			overlay.paint(split);
			check(100, 100, '0,0,0,0');
			check(1023, 255, '0,255,0,255');
			check(1024, 256, '0,255,0,255');
			check(1025, 257, '255,0,0,255');
			overlay.clear();
			check(1024, 256, '0,0,0,0');
		} finally { overlay.dispose(); }
	}, testSurface(1030, 260));

	console.log('Canvas 2D clipping, fades, tile seams and transparency verified');
}
