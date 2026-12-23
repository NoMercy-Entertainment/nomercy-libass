import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';
import { testSurface } from './canvas-tiles.ts';

export async function checkMatrixColor(page: Page) {
	const text = await readFile('../conformance/cases/color/tv601.ass', 'utf8');

	await page.evaluate(async ({ script, surface }) => {
		const path = '/index.js';
		const { createLibassEngine }: typeof import('../src/index.js') = await import(path);
		const engine = await createLibassEngine();
		const notices: string[] = [];
		const time = {
			mediaTimeMs: 0,
			rate: 0,
			discontinuity: 0,
		};

		engine.on('diagnostic', (event) =>
			notices.push(event.code));

		async function check(expected: number) {
			const frame = await engine.render(time);

			if (frame.kind !== 'frame' || !frame.images.length)
				throw Error('Expected the coloured cue');

			for (const image of frame.images) {
				if (image.colour !== expected)
					throw Error('Unexpected colour ' + image.colour.toString(16) +
						', expected ' + expected.toString(16));
			}
		}

		const set = (range: 'tv' | 'pc') => engine.setSurface({
			...surface,
			sourceVideo: {
				...surface.sourceVideo,
				matrix: 'bt709',
				range,
			},
		});

		try {
			engine.setSurface(surface);
			await engine.loadTrack({ id: '601', source: { kind: 'text', text: script } });
			await check(0x4080c000);
			set('tv');
			await check(0x397ec500);
			set('pc');
			await check(0x4080c000);
			set('tv');

			await engine.loadTrack({ id: 'none', source: {
				kind: 'text',
				text: script.replace('TV.601', 'None'),
			} });

			await check(0x4080c000);

			if (notices.join() !== 'color/video-matrix-unknown')
				throw Error('Expected one missing matrix diagnostic');
		} finally {
			await engine.close();
		}
	}, { script: text, surface: testSurface(320, 180) });

	console.log('ASS TV.601 colour, BT.709 range, unknown source and track replacement passed');
}
