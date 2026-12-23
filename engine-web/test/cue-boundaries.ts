import { testSurface } from './canvas-tiles.ts';
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

const root = '../contract/cases/timing/';

async function samples() {
	const rows = await readFile(root + 'presentation.txt', 'utf8');
	const [gaps, seeks] = rows.split(/\r?\n/u)
		.filter((row) => row && !row.startsWith('#'))
		.map((row) => row.split(' ').map(Number));

	if (!gaps || !seeks || seeks.length !== 50 || seeks[0] !== 30 || seeks[1] !== 90)
		throw Error('Invalid presentation trace or seek targets');

	let at = 0;
	const times = [0, ...gaps.map((gap) => {
		at += gap;

		return at;
	})];

	const playback = [0.5, 1, 1.5, 2].flatMap((rate, discontinuity) =>
		times.map((mediaTimeMs) => ({
			mediaTimeMs,
			rate,
			discontinuity,
		})));

	return playback.concat(seeks.map((mediaTimeMs, index) => ({
		mediaTimeMs,
		rate: 0,
		discontinuity: 10 + index,
	})));
}

function expectedX(ms: number) {
	const elapsed = ms - 30;
	const cue = Math.floor(elapsed / 110);

	return elapsed < 0 || cue >= 200 || elapsed % 110 >= 60
		? null
		: 10 + cue;
}

export async function checkCueBoundaries(page: Page) {
	let cap = 0;
	const timeline = (await samples()).map((time) => {
		const limit = time.mediaTimeMs % 8000 < 4000
			? 5
			: 10;
		const change = cap !== limit;

		cap = limit;

		return { ...time, limit: change && limit };
	});
	const input = {
		timeline,
		text: await readFile(root + 'short-lines.ass', 'utf8'),
		surface: testSurface(320, 180),
	};
	const positions = await page.evaluate(replay, input);
	const seen = new Set<string>();

	for (const [index, time] of timeline.entries()) {
		const x = expectedX(time.mediaTimeMs);

		if (positions[index] !== x)
			throw Error('Wrong cue at ' + JSON.stringify(time) + ', expected ' + x + ', got ' + positions[index]);

		if (x !== null && time.rate > 0) {
			seen.add([time.rate, x].join('/'));
		}
	}

	if (seen.size !== 800)
		throw Error('Missing short cues in presentation trace');

	console.log(timeline.length, 'samples passed across 200 cues at four rates and 50 seeks');
}

type Replay = {
	timeline: (import('../src/contract.js').PresentationTime & { limit: number | false })[];
	text: string;
	surface: ReturnType<typeof testSurface>;
};

async function replay({ timeline, text, surface }: Replay) {
	const entry = '/index.js';
	const api: typeof import('../src/index.js') = await import(entry);
	const engine = await api.createLibassEngine();
	const positions: (number | null)[] = [];
	let visible: number | null = null;

	try {
		engine.setSurface(surface);
		await engine.loadTrack({ id: 'short', source: { kind: 'text', text } });

		for (const time of timeline) {
			if (time.limit) {
				engine.setTargetFps(time.limit);
			}

			const frame = await engine.render(time);

			if (frame.kind === 'frame') {
				const [mask] = frame.images;
				const first = mask?.pixels.findIndex((coverage) => coverage >= 128);

				visible = frame.images.length === 1 && mask && first !== undefined && first >= 0
					? mask.x + first % mask.width
					: -1;
			} else if (frame.kind === 'empty') {
				visible = null;
			} else if (frame.kind !== 'unchanged') {
				throw Error('Frame held at ' + time.mediaTimeMs);
			}

			positions.push(visible);
		}

		return positions;
	} finally {
		await engine.close();
	}
}
