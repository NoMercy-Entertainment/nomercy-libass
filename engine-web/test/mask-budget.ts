import { testSurface } from './surface.js';

const path = '/index.js';
const { createLibassEngine, MaskCompositor }: typeof import('../src/index.js') = await import(path);

function checkSize(canvas: HTMLCanvasElement | null, width: number) {
	if (!canvas || canvas.width !== width || canvas.style.width !== '320px' ||
		canvas.height !== width * 9 / 16 || canvas.style.height !== '180px')
		throw Error('Wrong mask dimensions at ' + width);
}

function painter(engine: import('../src/contract.js').TrackRenderer,
	overlay: import('../src/index.js').MaskCompositor, canvas: HTMLCanvasElement | null) {
	return async (mediaTimeMs: number, expected: string) => {
		const frame = await engine.render({
			mediaTimeMs,
			rate: 0,
			discontinuity: 0,
		});

		overlay.paint(frame);

		const pixel = canvas?.getContext('2d')?.getImageData(2, 2, 1, 1);

		if (pixel?.data.join() !== expected)
			throw Error('Wrong paused mask at ' + mediaTimeMs + ': ' + pixel?.data.join());
	};
}

async function setup(maxFrameMaskBytes: number) {
	const engine = await createLibassEngine({ governor: { maxFrameMaskBytes } });
	const surface = testSurface(320, 180);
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

	const paint = painter(engine, overlay, canvas);

	return {
		engine,
		overlay,
		canvas,
		errors,
		notices,
		paint,
	};
}

async function run(text: string, maxFrameMaskBytes: number, expectedWidth: number) {
	const track = { id: 'masks', source: { kind: 'text' as const, text } };
	const { engine, overlay, canvas, errors, notices, paint } = await setup(maxFrameMaskBytes);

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

export async function checkMaskBudget(text: string) {
	await run(text, 40000, 240);
	await run(text, 20000, 160);
	await run(text, 5000, 0);
}
