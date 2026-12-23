import { createLibassEngine, MaskCompositor, type TrackRenderer } from '../src/index.js';

// The fixture draws on the left through 9999 ms. At 10000 ms the next
// line starts on the right, so a stale mask is visible even for one sample.
const nextCue = 'Dialogue: 0,0:00:10.00,0:00:11.00,Default,,0,0,0,,{\\an3}HHH';

const motion = 'Dialogue: 0,0:00:12.00,0:00:14.00,Default,,0,0,0,,' +
	'{\\an7\\move(20,30,260,30)\\p1}m 0 0 l 4 0 4 4 0 4';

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

function sampler(engine: TrackRenderer, layer: MaskCompositor) {
	return async (mediaTimeMs: number, rate: number, discontinuity: number) => {
		const frame = await engine.render({
			mediaTimeMs,
			rate,
			discontinuity,
		});

		layer.paint(frame);
	};
}

async function checkMotion(engine: TrackRenderer, layer: MaskCompositor) {
	const sample = sampler(engine, layer);
	const context = document.querySelector('canvas')?.getContext('2d');

	if (!context)
		throw Error('Missing motion surface');

	engine.setTargetFps(30);

	// At 60 presented frames per second, the marker advances four pixels
	// on every even sample. Odd samples must keep exactly the previous mask.
	for (let index = 0; index < 120; index++) {
		const ms = 12000 + 1000 * index / 60;

		await sample(ms, 1, 5);
		const row = context.getImageData(0, 32, 320, 1).data;
		const left = 20 + 4 * Math.floor(index / 2);

		for (let x = 0; x < 320; x++) {
			const alpha = row[4 * x + 3];

			if (alpha === undefined || (alpha >= 128) !== (x >= left && x < left + 4))
				throw Error('Unexpected motion pixel at x=' + x + ' on sample ' + index);
		}
	}

	await sample(14000, 1, 5);
	checkPixels('empty', 14000);
	engine.setTargetFps();
}

async function checkTiming(engine: TrackRenderer, layer: MaskCompositor) {
	const sample = sampler(engine, layer);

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

	// At 5 fps the rate limit must yield to the worker's rounded cue edge.
	engine.setTargetFps(5);
	await sample(9999.49, 1, 3);
	checkPixels('left', 9999.49);
	await sample(9999.5, 1, 3);
	checkPixels('right', 9999.5);
	const count = engine.stats().frames;

	await sample(10000, 0, 3);
	checkPixels('right', 10000);

	if (engine.stats().frames !== count)
		throw Error('The paused cue was rendered twice');

	await sample(9999, 0, 4);
	checkPixels('left', 9999);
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
		const text = await response.text() + '\n' + nextCue + '\n' + motion + '\n';

		await engine.loadTrack({ id: 'test', source: { kind: 'text', text } });

		await checkMotion(engine, layer);
		await checkTiming(engine, layer);

		document.title = 'painted';
	} finally {
		await engine.close();
	}
}

void draw().catch((error: Error) => {
	document.title = String(error);
});
