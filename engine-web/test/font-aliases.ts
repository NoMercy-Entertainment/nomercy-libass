import type { Page } from 'playwright';
import { testSurface } from './canvas-tiles.ts';

export async function checkFontAliases(page: Page, script: string) {
	await page.evaluate(async ({ text, surface }) => {
		const path = '/index.js';
		const { createLibassEngine }: typeof import('../src/index.js') = await import(path);
		const first = new Uint8Array(await (await fetch('/worker/default.ttf')).arrayBuffer());
		const serif = new Uint8Array(await (await fetch('/face.ttf')).arrayBuffer());

		function waitForFonts(engine: import('../src/contract.js').TrackRenderer) {
			return new Promise<void>((resolve, reject) => {
				engine.on('error', (error) =>
					reject(Error(error.code)));

				engine.on('fontsReady', () => {
					if (engine.stats().fonts === 2) {
						resolve();
					}
				});
			});
		}

		async function draw(urls: string[]) {
			const seen: string[] = [];
			const engine = await createLibassEngine({
				governor: { maxFontBytes: first.length + serif.length },
				fontTiming: { maxConcurrentDownloads: 1 },
				fetch: async (url) => {
					seen.push(url);

					return url === 'serif.ttf'
						? serif
						: first.slice();
				},
			});

			engine.setSurface(surface);

			try {
				const ready = waitForFonts(engine);

				await engine.loadTrack({
					id: 'alias',
					source: { kind: 'text', text },
					fonts: { urls },
				});

				await ready;

				if (seen.join() !== urls.join())
					throw Error('A font source was skipped');

				const frame = await engine.render({
					mediaTimeMs: 6500,
					rate: 0,
					discontinuity: 0,
				});

				if (frame.kind !== 'frame')
					throw Error('Missing paused cue');

				return frame.images;
			} finally {
				await engine.close();
			}
		}

		const expected = await draw(['primary.ttf', 'serif.ttf']);
		const actual = await draw(['primary.ttf', 'mirror.ttf', 'serif.ttf']);

		if (expected.length !== actual.length)
			throw Error('Wrong number of masks');

		for (const [index, mask] of expected.entries()) {
			const other = actual[index];

			if (!other || mask.x !== other.x || mask.y !== other.y ||
				mask.colour !== other.colour ||
				mask.width !== other.width || mask.height !== other.height ||
				mask.pixels.length !== other.pixels.length ||
				mask.pixels.some((pixel, offset) => pixel !== other.pixels[offset]))
				throw Error('Font alias changed paused mask ' + index);
		}
	}, { text: script, surface: testSurface(640, 360) });

	console.log('Font aliases: 3 sources, 2 fonts, paused masks byte-equal');
}
