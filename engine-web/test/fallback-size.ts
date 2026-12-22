import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

export async function checkFallbackSize(page: Page) {
	const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
	const { heights, inline, animated } = await page.evaluate(async (text) => {
		const entry = '/index.js';
		const api: typeof import('../src/index.js') = await import(entry);
		const engine = await api.createLibassEngine();
		const screen = { width: 320, height: 180 };

		try {
			// A 2x display still needs exactly one output pixel per ASS script unit.
			const configure = (pixelAspect: number) => engine.setSurface({
				videoRect: {
					x: 0,
					y: 0,
					width: 160,
					height: 90,
				},
				screen,
				density: 2,
				sourceVideo: { ...screen, pixelAspect },
			});

			configure(1);
			engine.setFontScale(1.5);
			await engine.loadTrack({ id: 'size', source: { kind: 'text', text } });

			async function ink(scale: number) {
				engine.setFontScale(scale);
				const frame = await engine.render({
					mediaTimeMs: 1000,
					rate: 0,
					discontinuity: 0,
				}, true);

				if (frame.kind !== 'frame' || frame.images.length !== 1)
					throw Error('Expected one glyph mask');

				const first = frame.images[0];

				if (!first)
					throw Error('Missing first mask');

				const { width, pixels } = first;
				let height = 0, left = width, right = -1;

				for (let offset = 0; offset < pixels.length; offset += width) {
					const row = pixels.subarray(offset, offset + width);
					const first = row.findIndex(Boolean);

					if (first < 0) continue;

					height++;
					left = Math.min(left, first);
					right = Math.max(right, row.findLastIndex(Boolean));
				}

				return { width: right - left + 1, height };
			}

			const heights: number[] = [];

			for (const scale of [1.5, 0.75, 1, 2]) {
				heights.push((await ink(scale)).height);
			}

			async function overrides(id: string, tags: string) {
				const content = text.replace('HHH', '{' + tags + '}HHH');

				await engine.loadTrack({ id, source: { kind: 'text', text: content } });
				const result: string[] = [];

				for (const [scale, aspect] of [[1, 1], [1.5, 1], [0.75, 1],
					[1, 1.5], [1, 0.75], [1, 1]] as const) {
					configure(aspect);
					const mask = await ink(scale);

					result.push(mask.width + 'x' + mask.height);
				}

				return result;
			}

			return {
				heights,
				inline: await overrides('inline', '\\fs24'),
				animated: await overrides('animated', '\\fs24\\t(0,2000,\\fs48)'),
			};
		} finally {
			await engine.close();
		}
	}, script);

	// Visible rows of Roboto Regular at the authored resolution, independent of mask padding.
	if (heights.join() !== '40,20,27,53')
		throw Error('Unexpected fallback heights: ' + heights);

	if (inline.join() !== '37x14,54x20,27x11,54x14,27x14,37x14' ||
		animated.join() !== '54x20,82x30,42x16,82x20,42x20,54x20')
		throw Error('Unexpected ASS override masks. Check the Wasm build. ' + JSON.stringify({ inline, animated }));

	console.log('Fallback heights at 150%, 75%, 100%, 200%:', heights);
}
