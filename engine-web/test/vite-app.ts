import { createLibassEngine, MaskCompositor } from '../src/index.js';

async function draw() {
	const engine = await createLibassEngine();
	const layer = new MaskCompositor(document.body, false);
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
		layer.setSurface(surface);
		engine.setSurface(surface);
		const text = await (await fetch('./sample.ass')).text();

		await engine.loadTrack({ id: 'test', source: { kind: 'text', text } });

		layer.paint(await engine.render({
			mediaTimeMs: 1000,
			rate: 0,
			discontinuity: 0,
		}, true));

		document.title = 'painted';
	} finally {
		await engine.close();
	}
}

void draw().catch((error: Error) => {
	document.title = String(error);
});
