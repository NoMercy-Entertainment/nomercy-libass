import { testSurface } from './surface.js';
import type { TrackRenderer } from '../src/contract.js';
import type { MaskCompositor } from '../src/index.js';

async function measure(text: string, engine: TrackRenderer, overlay: MaskCompositor,
	context: CanvasRenderingContext2D) {
	const { canvas } = context;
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
}

export async function checkOverlayTransitions(text: string) {
	const entry = '/index.js';
	const api: typeof import('../src/index.js') = await import(entry);
	const parent = document.createElement('div');
	const overlay = new api.MaskCompositor(parent, false);
	const engine = await api.createLibassEngine();
	const surface = testSurface(320, 180);

	try {
		overlay.setSurface(surface);
		engine.setSurface(surface);
		const canvas = parent.querySelector('canvas');
		const context = canvas?.getContext('2d');

		if (!canvas || !context)
			throw Error('Missing subtitle surface');

		return await measure(text, engine, overlay, context);
	} finally {
		overlay.dispose();
		await engine.close();
	}
}
