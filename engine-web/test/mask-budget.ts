import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';
import { testSurface } from './canvas-tiles.ts';

export async function checkMaskBudget(page: Page) {
	const text = await readFile('../conformance/cases/memory/frame-cap.ass', 'utf8');

	await page.evaluate(async ({ text, surface }) => {
		const path = '/index.js';
		const { createLibassEngine, MaskCompositor }: typeof import('../src/index.js') = await import(path);
		const track = { id: 'masks', source: { kind: 'text' as const, text } };

		async function run(maxFrameMaskBytes: number, expectedWidth: number) {
			const engine = await createLibassEngine({ governor: { maxFrameMaskBytes } });
			const overlay = new MaskCompositor(document.body, false);
			const canvas = document.querySelector<HTMLCanvasElement>('canvas.nomercy-libass-box');
			const errors: number[] = [];
			const notices: string[] = [];

			engine.on('error', (error) =>
				errors.push(error.id));

			engine.on('diagnostic', (event) =>
				notices.push(event.code));

			engine.setSurface(surface);
			overlay.setSurface(surface);

			async function paint(mediaTimeMs: number, expected: string) {
				const frame = await engine.render({
					mediaTimeMs,
					rate: 0,
					discontinuity: 0,
				});

				overlay.paint(frame);

				const pixel = canvas?.getContext('2d')?.getImageData(2, 2, 1, 1);

				if (pixel?.data.join() !== expected)
					throw Error('Wrong paused mask at ' + mediaTimeMs + ': ' + pixel?.data.join());
			}

			try {
				await engine.loadTrack(track);
				await paint(999, '255,0,0,255');

				if (expectedWidth) {
					await paint(1000, '0,255,0,255');
					checkSize(canvas, expectedWidth);
					const edge = canvas?.getContext('2d')?.getImageData(expectedWidth - 3, canvas.height - 3, 1, 1);

					if (edge?.data.join() !== '0,255,0,255')
						throw Error('Reduced mask did not cover the expected area');

					await paint(1999, '0,255,0,255');
					await paint(2000, '0,0,0,0');
				} else {
					await paint(1000, '0,0,0,0');
					await paint(1000, '0,0,0,0');

					if (engine.state() !== 'failed' || errors.pop() !== 7109)
						throw Error('Expected one terminal mask allocation failure');
				}

				if (errors.length || notices.filter((item) => item === 'memory/frame-over-cap').length !== 1)
					throw Error('Unexpected mask diagnostics ' + notices.join());

				await engine.loadTrack(track);
				await paint(999, '255,0,0,255');
				checkSize(canvas, 320);
			} finally {
				overlay.dispose();
				await engine.close();
			}
		}

		function checkSize(canvas: HTMLCanvasElement | null, width: number) {
			if (!canvas || canvas.width !== width || canvas.style.width !== '320px' ||
				canvas.height !== width * 9 / 16 || canvas.style.height !== '180px')
				throw Error('Wrong mask dimensions at ' + width);
		}

		await run(40000, 240);
		await run(20000, 160);
		await run(5000, 0);
	}, { text, surface: testSurface(320, 180) });

	console.log('Mask budget: 75%, 50%, terminal clear and paused reload verified');
}
