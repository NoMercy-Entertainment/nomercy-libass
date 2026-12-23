import { testSurface } from './surface.ts';
import { deepStrictEqual } from 'node:assert';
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

function bursts(timeline: Replay['timeline']) {
	// Start at the first cue and finish at its exact end, then reverse.
	const forward = timeline.slice(-50);

	forward.push(...forward.splice(1, 1));
	let discontinuity = 100;

	return [forward, forward.slice().reverse()].map((group) =>
		group.map((time) => ({ ...time, discontinuity: ++discontinuity })));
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
		entry: '/index.js',
		timeline,
		groups: bursts(timeline),
		text: await readFile(root + 'short-lines.ass', 'utf8'),
		surface: testSurface(320, 180),
	};
	const session = await page.evaluateHandle(start, input.entry);

	try {
		const { positions, count } = await session.evaluate(replay, input);

		deepStrictEqual(positions.slice(timeline.length), [10, null, null, 10]);
		deepStrictEqual(count, 4);
		console.log('Two bursts of 50 seeks rendered four boundary masks or clears');
		checkPositions(timeline, positions);
	} finally {
		await session.evaluate(({ engine }) => engine.close());
		await session.dispose();
	}
}

function checkPositions(timeline: Replay['timeline'], positions: (number | null)[]) {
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
	entry: string;
	groups: Replay['timeline'][];
	timeline: (import('../src/contract.js').PresentationTime & { limit: number | false })[];
	text: string;
	surface: ReturnType<typeof testSurface>;
};

async function start(entry: string) {
	const api: typeof import('../src/index.js') = await import(entry);
	const engine = await api.createLibassEngine();
	const positions: (number | null)[] = [];
	let visible: number | null = null;

	const record = (frame: import('../src/contract.js').RenderedFrame) => {
		if (frame.kind === 'frame') {
			const [mask] = frame.images;
			const first = mask?.pixels.findIndex((coverage) => coverage >= 128);

			visible = frame.images.length === 1 && mask && first !== undefined && first >= 0
				? mask.x + first % mask.width
				: -1;
		} else if (frame.kind === 'empty') {
			visible = null;
		} else if (frame.kind !== 'unchanged') {
			throw Error('Unexpected held frame');
		}

		positions.push(visible);
	};

	return {
		engine,
		record,
		positions,
	};
}

async function replay(session: Awaited<ReturnType<typeof start>>,
	{ timeline, groups, text, surface }: Replay) {
	const { engine, record, positions } = session;

	engine.setSurface(surface);
	await engine.loadTrack({ id: 'short', source: { kind: 'text', text } });

	for (const time of timeline) {
		if (time.limit) {
			engine.setTargetFps(time.limit);
		}

		record(await engine.render(time));
	}

	const before = engine.stats().frames;

	for (const group of groups) {
		const frames = await Promise.all(group.map((time) => engine.render(time)));

		if (frames.slice(1, -1).some((frame) => frame.kind !== 'unchanged'))
			throw Error('A superseded seek reached the compositor');

		frames.filter((_frame, i) => i === 0 || i === frames.length - 1).forEach(record);
	}

	return { positions, count: engine.stats().frames - before };
}
