import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

export async function checkOverlayTransitions(page: Page) {
	const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
	const result = await page.evaluate(async (text) => {
		const entry = '/index.js';
		const api: typeof import('../src/index.js') = await import(entry);
		const parent = document.createElement('div');
		const overlay = new api.MaskCompositor(parent, false);
		const engine = await api.createLibassEngine();
		const screen = { width: 320, height: 180 };
		const surface = {
			videoRect: {
				x: 0,
				y: 0,
				...screen,
			},
			screen,
			density: 1,
			sourceVideo: { ...screen, pixelAspect: 1 },
		};

		try {
			overlay.setSurface(surface);
			engine.setSurface(surface);
			const canvas = parent.querySelector('canvas');
			const context = canvas?.getContext('2d');

			if (!canvas || !context)
				throw Error('Missing subtitle surface');

			let checks = 0;

			for (const [index, [at, rate]] of ([[320, 1], [280, 0],
				[300, 2], [277, 1]] as const).entries()) {
				await engine.loadTrack({ id: String(index), source: { kind: 'text', text } });

				const check = async (ms: number, speed: number) => {
					const frame = await engine.render({
						mediaTimeMs: ms,
						rate: speed,
						discontinuity: index,
					});

					overlay.paint(frame);
					const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;

					if (pixels.some(Boolean) !== (ms < 280))
						throw Error('Wrong overlay at ' + ms + ' ms, rate ' + speed);

					checks++;
				};

				await check(200, 1);
				await check(240, 1);
				await check(at, rate);

				if (at === 277) {
					await check(280, 1);
				}
			}

			return checks;
		} finally {
			overlay.dispose();
			await engine.close();
		}
	}, script.replace('0:00:10.00', '0:00:00.28'));

	console.log(result, 'overlay transition checks passed');
}
