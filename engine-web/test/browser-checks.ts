import type { Page } from 'playwright';
import { readFile } from 'node:fs/promises';

export async function checkFallbackSize(page: Page) {
	const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
	const { heights, inline, animated } = await page.evaluate(async (text) => {
		const path = '/checks/fallback-size.js';
		const probe: typeof import('./fallback-size.ts') = await import(path);

		return probe.measureSize(text);
	}, script);

	// Visible rows of Roboto Regular at the authored resolution, independent of mask padding.
	if (heights.join() !== '40,20,27,53')
		throw Error('Unexpected fallback heights: ' + heights);

	if (inline.join() !== '37x14,54x20,27x11,54x14,27x14,37x14' ||
		animated.join() !== '54x20,82x30,42x16,82x20,42x20,54x20')
		throw Error('Unexpected ASS override masks. Check the Wasm build. ' + JSON.stringify({ inline, animated }));

	console.log('Fallback heights at 150%, 75%, 100%, 200%:', heights);
}

export async function checkOverlays(page: Page, gpu: boolean) {
	const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
	const { peaks, result } = await page.evaluate(async ({ gpu, text }) => {
		const tiles = '/checks/canvas-tiles.js', alpha = '/checks/straight-alpha.js', overlay = '/checks/overlay-transitions.js';
		const canvas: typeof import('./canvas-tiles.ts') = await import(tiles);
		const blend: typeof import('./straight-alpha.ts') = await import(alpha);
		const transitions: typeof import('./overlay-transitions.ts') = await import(overlay);

		await canvas.checkCanvasTiles();
		const peaks = await blend.checkStraightAlpha(gpu);
		const result = await transitions.checkOverlayTransitions(text);

		return { peaks, result };
	}, { gpu, text: script.replace('0:00:10.00', '0:00:00.28') });

	console.log('Canvas 2D clipping, fades, tile seams and transparency verified');

	console.log('compositor/straight-alpha-formula', gpu
		? 'WebGL'
		: 'Canvas',
	'65536 pairs on black, grey and white, max deltas', peaks);

	console.log(result, 'overlay transition checks passed');
}

export async function checkTrackParts(page: Page, names: Iterable<string>) {
	let equal = 0;

	for (const name of names) {
		const script = await readFile('../conformance/cases/' + name + '.ass', 'utf8');
		const frames = await page.evaluate(async (input) => {
			const path = '/checks/parts-probe.js';
			const probe: typeof import('./parts-probe.ts') = await import(path);

			return probe.checkParts(input);
		}, { name, script });

		equal++;
		console.log('parts', name, frames, 'frames equal the whole file');
	}

	console.log('parts equal whole:', equal, 'cases');
}

export async function checkFontAliases(page: Page, script: string) {
	await page.evaluate(async (text) => {
		const path = '/checks/font-aliases.js';
		const probe: typeof import('./font-aliases.ts') = await import(path);

		await probe.checkFontAliases(text);
	}, script);

	console.log('Font aliases: 3 sources, 2 fonts, paused masks byte-equal');
}

export async function checkColorAndMemory(page: Page) {
	const color = await readFile('../conformance/cases/color/tv601.ass', 'utf8');
	const mask = await readFile('../conformance/cases/memory/frame-cap.ass', 'utf8');

	await page.evaluate(async ({ color, mask }) => {
		const matrixPath = '/checks/matrix-color.js', budgetPath = '/checks/mask-budget.js';
		const matrix: typeof import('./matrix-color.ts') = await import(matrixPath);
		const budget: typeof import('./mask-budget.ts') = await import(budgetPath);

		await matrix.checkMatrixColor(color);
		await budget.checkMaskBudget(mask);
	}, { color, mask });

	console.log('ASS TV.601 colour, BT.709 range, unknown source and track replacement passed');
	console.log('Mask budget: 75%, 50%, terminal clear and paused reload verified');
}
