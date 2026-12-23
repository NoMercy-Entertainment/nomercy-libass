import type { Page } from 'playwright';
import { readFile } from 'node:fs/promises';
import { testSurface } from './surface.ts';

type Masks = readonly import('../src/contract.js').SubtitleImage[];
type Session = Awaited<ReturnType<typeof open>>;

async function open(entry: string) {
	const { createLibassEngine }: typeof import('../src/index.js') = await import(entry);
	const live = await createLibassEngine();
	const ahead = await createLibassEngine({ aheadRendering: true });

	function reader(engine: typeof live) {
		let masks: Masks = [];

		return async (time: import('../src/contract.js').PresentationTime) => {
			const frame = await engine.render(time);

			if (frame.kind === 'frame') {
				masks = frame.images;
			} else if (frame.kind === 'empty') {
				masks = [];
			} else if (frame.kind !== 'unchanged') {
				throw Error('Unexpected hold');
			}

			return masks;
		};
	}

	return {
		live,
		ahead,
		reader,
	};
}

type Input = { text: string; surface: ReturnType<typeof testSurface> };

async function load({ live, ahead }: Session, { text, surface }: Input) {
	for (const engine of [live, ahead]) {
		engine.setSurface(surface);
		await engine.loadTrack({ id: 'case', source: { kind: 'text', text } });
	}
}

async function compare({ live, ahead, reader }: Session,
	{ name, times }: { name: string; times: ReturnType<typeof sampleTimes> }) {
	function same(left: Masks, right: Masks) {
		return left.length === right.length && left.every((mask, index) => {
			const other = right[index];

			return other && mask.x === other.x && mask.y === other.y &&
				mask.width === other.width && mask.height === other.height &&
				mask.colour === other.colour && mask.pixels.length === other.pixels.length &&
				mask.pixels.every((byte, i) => byte === other.pixels[i]);
		});
	}

	const reference = reader(live);
	const subject = reader(ahead);
	let visible = 0;

	for (const { prepareAtMs, ...time } of times) {
		const [expected, actual] = await Promise.all([
			reference(time),
			subject({ ...time, prepareAtMs }),
		]);

		if (!same(expected, actual))
			throw Error('Different masks in ' + name + ' at ' + time.mediaTimeMs);

		if (expected.length) {
			visible++;
		}
	}

	return visible;
}

function sampleTimes() {
	const times = [0, 42, 84, 126, 2010, 2052, 2094, 2136, 9980, 10022, 400, 442, 400, 442];
	let seed = 17473;

	// Reproducible seeks interleaved with hits and deliberately missed predictions.
	for (let i = 0; i < 10; i++) {
		seed = seed * 16807 % 2147483647;
		const start = seed % 9900;

		times.push(start, start + 42, start + 84);
	}

	let discontinuity = 0;
	let previous = 0;

	return times.map((mediaTimeMs, index) => {
		if (mediaTimeMs < previous || mediaTimeMs - previous > 250) {
			discontinuity++;
		}

		previous = mediaTimeMs;
		const prepareAtMs = index % 4 === 1
			? mediaTimeMs + 73
			: mediaTimeMs + 42;

		return {
			mediaTimeMs,
			rate: 1,
			discontinuity,
			prepareAtMs,
		};
	});
}

export async function checkAheadParity(page: Page) {
	const session = await page.evaluateHandle(open, '/index.js');
	const surface = testSurface(320, 180);
	const times = sampleTimes();

	try {
		const names = ['move', 'rotation', 'clip', 'fade', 'karaoke', 'transform', 'static', 'mixed'];

		for (const name of names) {
			const source = name === 'mixed'
				? 'move'
				: name;
			const script = await readFile('../conformance/cases/' + source + '.ass', 'utf8');
			const text = name === 'mixed'
				? script + '\nDialogue: 0,0:00:00.06,0:00:02.07,Default,,0,0,0,,One\n' +
				'Dialogue: 0,0:00:00.07,0:00:02.10,Default,,0,0,0,,Two'
				: script;

			await session.evaluate(load, { text, surface });
			const visible = await session.evaluate(compare, { name, times });

			if (visible === 0)
				throw Error('No visible masks for ' + name);
		}

		console.log('Ahead parity:', times.length * names.length, 'mask lists matched');
	} finally {
		await session.evaluate(({ live, ahead }) =>
			Promise.all([live.close(), ahead.close()]));

		await session.dispose();
	}
}
