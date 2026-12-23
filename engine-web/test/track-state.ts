import expected from '../../contract/cases/lifecycle/track-state.json' with { type: 'json' };
import { testSurface } from './canvas-tiles.ts';
import { deepStrictEqual } from 'node:assert';
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

const cases = '../contract/cases/';

export async function checkTrackState(page: Page) {
	const text = await readFile(cases + 'timing/short-lines.ass', 'utf8');
	const session = await page.evaluateHandle(open, '/index.js');

	try {
		const observed = await session.evaluate(observe, { text, surface: testSurface(320, 180) });

		deepStrictEqual(observed, expected);
		console.log('contract/cases/lifecycle/track-state passed', observed);
	} finally {
		await session.evaluate(({ engine }) => engine.close());
		await session.dispose();
	}
}

type Input = {
	text: string;
	surface: ReturnType<typeof testSurface>;
};

async function open(entry: string) {
	const { createLibassEngine, RendererError }: typeof import('../src/index.js') = await import(entry);
	const engine = await createLibassEngine();
	const time = {
		mediaTimeMs: 30,
		rate: 1,
		discontinuity: 0,
	};
	const load = (script: string) => engine.loadTrack({ id: 'cue', source: { kind: 'text', text: script } });

	const failure = async (script: string) => {
		try {
			await load(script);
		} catch (error) {
			if (error instanceof RendererError)
				return error.id;

			throw error;
		}

		throw Error('Expected the subtitle load to fail');
	};

	const kind = async () => {
		const frame = await engine.render(time);

		if (frame.kind === 'held')
			return frame.reason;

		if (frame.kind === 'frame' && !frame.images.some((mask) => mask.pixels.some(Boolean)))
			return 'blank';

		return frame.kind;
	};

	return {
		engine,
		time,
		load,
		failure,
		kind,
	};
}

async function observe(session: Awaited<ReturnType<typeof open>>, { text, surface }: Input) {
	const { engine, time, load, failure, kind } = session;
	const result: Partial<typeof expected> = {};

	result.beforeLoad = await kind();
	await load(text);
	result.beforeSurface = await kind();
	await engine.clearTrack();
	const cleared = engine.stats();

	await engine.clearTrack();

	result.clearIdempotent = cleared.token === engine.stats().token &&
		cleared.generation === engine.stats().generation;

	result.afterClear = await kind();
	engine.setSurface(surface);
	await load(text);
	result.afterSurfaceAndLoad = await kind();
	const before = engine.stats().frames;
	let notices = 0;

	engine.on('diagnostic', () => {
		notices++;
	});

	for (const fps of [0, -1]) {
		engine.setTargetFps(1);
		engine.setTargetFps(fps);
		await engine.render(time);
		await engine.render({ ...time, mediaTimeMs: 31 });
	}

	result.uncappedDraws = engine.stats().frames - before;
	result.invalidRateNotices = notices;
	result.replacementError = await failure('plain text');
	result.afterReplacementFailure = await kind();
	await load(text);
	result.afterRecovery = await kind();
	await engine.close();
	await engine.close();
	result.afterClose = await kind();
	result.closedError = await failure(text);

	return result;
}
