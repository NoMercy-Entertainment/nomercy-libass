import { createLibassEngine, MaskCompositor, type TrackRenderer } from '../src/index.js';

// The fixture draws on the left through 9999 ms. At 10000 ms the next
// line starts on the right, so a stale mask is visible even for one sample.
const nextCue = 'Dialogue: 0,0:00:10.00,0:00:11.00,Default,,0,0,0,,{\\an3}HHH';

function checkPixels(expected: 'left' | 'right' | 'empty', time: number) {
	const canvas = document.querySelector('canvas');
	const context = canvas?.getContext('2d');

	if (!context || !canvas)
		throw Error('Missing subtitle surface');

	const width = canvas.width / 2;

	const visible = (x: number) => {
		const pixels = context.getImageData(x, 0, width, canvas.height);

		return pixels.data.some((value, index) => index % 4 === 3 && value > 0);
	};

	if (visible(0) !== (expected === 'left') || visible(width) !== (expected === 'right'))
		throw Error('Unexpected subtitle pixels at ' + time + ' ms, expected ' + expected);
}

async function checkTiming(engine: TrackRenderer, layer: MaskCompositor) {
	const sample = async (mediaTimeMs: number, rate: number, discontinuity: number) => {
		const frame = await engine.render({
			mediaTimeMs,
			rate,
			discontinuity,
		});

		layer.paint(frame);
	};

	await sample(9999, 1, 0);
	checkPixels('left', 9999);
	await sample(10000, 1, 0);
	checkPixels('right', 10000);
	await sample(10000, 0, 0);
	checkPixels('right', 10000);
	await sample(11000, 1, 0);
	checkPixels('empty', 11000);
	await sample(10000, 0, 1);
	checkPixels('right', 10000);
	await sample(1000, 0, 2);
	checkPixels('left', 1000);
}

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
		const response = await fetch('./sample.ass');
		const text = await response.text() + '\n' + nextCue + '\n';

		await engine.loadTrack({ id: 'test', source: { kind: 'text', text } });

		await checkTiming(engine, layer);

		document.title = 'painted';
	} finally {
		await engine.close();
	}
}

void draw().catch((error: Error) => {
	document.title = String(error);
});
