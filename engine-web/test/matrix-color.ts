import { testSurface } from './surface.js';
import type { TrackRenderer } from '../src/contract.js';

const time = {
	mediaTimeMs: 0,
	rate: 0,
	discontinuity: 0,
};

async function check(engine: TrackRenderer, expected: number) {
	const frame = await engine.render(time);

	if (frame.kind !== 'frame' || !frame.images.length)
		throw Error('Expected the coloured cue');

	for (const image of frame.images) {
		if (image.colour !== expected)
			throw Error('Unexpected colour ' + image.colour.toString(16) +
				', expected ' + expected.toString(16));
	}
}

function set(engine: TrackRenderer, range: 'tv' | 'pc') {
	const surface = testSurface(320, 180);

	engine.setSurface({
		...surface,
		sourceVideo: {
			...surface.sourceVideo,
			matrix: 'bt709',
			range,
		},
	});
}

export async function checkMatrixColor(script: string) {
	const surface = testSurface(320, 180);
	const path = '/index.js';
	const { createLibassEngine }: typeof import('../src/index.js') = await import(path);
	const engine = await createLibassEngine();
	const notices: string[] = [];

	engine.on('diagnostic', (event) =>
		notices.push(event.code));

	try {
		engine.setSurface(surface);
		await engine.loadTrack({ id: '601', source: { kind: 'text', text: script } });
		await check(engine, 0x4080c000);
		set(engine, 'tv');
		await check(engine, 0x397ec500);
		set(engine, 'pc');
		await check(engine, 0x4080c000);
		set(engine, 'tv');

		await engine.loadTrack({ id: 'none', source: {
			kind: 'text',
			text: script.replace('TV.601', 'None'),
		} });

		await check(engine, 0x4080c000);

		if (notices.join() !== 'color/video-matrix-unknown')
			throw Error('Expected one missing matrix diagnostic');
	} finally {
		await engine.close();
	}
}
