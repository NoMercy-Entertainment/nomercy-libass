import type { TrackRenderer } from '../src/contract.js';

function configure(engine: TrackRenderer, pixelAspect: number) {
	const screen = { width: 320, height: 180 };

	// A 2x display still needs exactly one output pixel per ASS script unit.
	engine.setSurface({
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
}

async function ink(engine: TrackRenderer, scale: number) {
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

async function overrides(engine: TrackRenderer, text: string, id: string, tags: string) {
	const content = text.replace('HHH', '{' + tags + '}HHH');

	await engine.loadTrack({ id, source: { kind: 'text', text: content } });
	const result: string[] = [];

	for (const [scale, aspect] of [[1, 1], [1.5, 1], [0.75, 1],
		[1, 1.5], [1, 0.75], [1, 1]] as const) {
		configure(engine, aspect);
		const mask = await ink(engine, scale);

		result.push(mask.width + 'x' + mask.height);
	}

	return result;
}

export async function measureSize(text: string) {
	const entry = '/index.js';
	const api: typeof import('../src/index.js') = await import(entry);
	const engine = await api.createLibassEngine();

	try {
		configure(engine, 1);
		engine.setFontScale(1.5);
		await engine.loadTrack({ id: 'size', source: { kind: 'text', text } });
		const heights: number[] = [];

		for (const scale of [1.5, 0.75, 1, 2]) {
			heights.push((await ink(engine, scale)).height);
		}

		return {
			heights,
			inline: await overrides(engine, text, 'inline', '\\fs24'),
			animated: await overrides(engine, text, 'animated', '\\fs24\\t(0,2000,\\fs48)'),
		};
	} finally {
		await engine.close();
	}
}
