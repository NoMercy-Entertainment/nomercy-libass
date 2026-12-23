import expected from '../../contract/cases/lifecycle/track-state.json' with { type: 'json' };
import { testSurface } from './surface.ts';
import { deepStrictEqual } from 'node:assert';
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

const cases = '../contract/cases/';

export async function checkTrackState(page: Page) {
	const text = await readFile(cases + 'timing/short-lines.ass', 'utf8');
	const time = {
		mediaTimeMs: 30,
		rate: 1,
		discontinuity: 0,
	};
	const session = await page.evaluateHandle(open, { entry: '/index.js', time });

	try {
		const initial = await session.evaluate(observe, { text, surface: testSurface(320, 180) });
		const rates = await session.evaluate(checkRates);
		const resumed = await session.evaluate(checkResume);
		const switched = await session.evaluate(switchOnReady, text);

		deepStrictEqual(switched, {
			superseded: 7105,
			oldCue: 'empty',
			nextCue: 'frame',
		});

		console.log('Track switch on ready passed', switched);
		const recovery = await session.evaluate(replace, text);
		const observed = {
			...initial,
			...rates,
			...resumed,
			...recovery,
		};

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

type Start = { entry: string; time: import('../src/contract.js').PresentationTime };

async function open({ entry, time }: Start) {
	const { createLibassEngine, RendererError }: typeof import('../src/index.js') = await import(entry);
	const engine = await createLibassEngine();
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

	const kind = async (sample = time) => {
		const frame = await engine.render(sample);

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

type Session = Awaited<ReturnType<typeof open>>;

async function observe({ engine, load, kind }: Session, { text, surface }: Input) {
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

	return result;
}

async function checkRates({ engine, time }: Session) {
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

	return { uncappedDraws: engine.stats().frames - before, invalidRateNotices: notices };
}

async function checkResume({ engine, time, kind }: Session) {
	const paused = { ...time, rate: 0 };
	const before = engine.stats().frames;

	engine.setTargetFps(1);
	await engine.render(time);
	const pausedRepeat = await kind(paused);
	const resumeSameTime = await kind();

	await engine.render(paused);
	const resumeWithinCap = await kind({ ...time, mediaTimeMs: 31 });
	const afterResume = await kind({ ...time, mediaTimeMs: 32 });

	engine.setTargetFps();

	return {
		pausedRepeat,
		resumeSameTime,
		resumeWithinCap,
		afterResume,
		resumeDraws: engine.stats().frames - before,
	};
}

async function switchOnReady({ engine, failure, load, kind, time }: Session, text: string) {
	// Only the original script has a cue at 30 ms. Both have a cue at 140 ms.
	const next = text.replace(/^Dialogue:.*$/mu, '');
	let replacement: ReturnType<Session['load']> | undefined;
	const unsubscribe = engine.on('stateChanged', (state) => {
		if (state === 'ready') {
			unsubscribe();
			replacement = load(next);
		}
	});

	const superseded = await failure(text);

	if (!replacement)
		throw Error('Missing replacement load');

	await replacement;
	const oldCue = await kind();
	const nextCue = await kind({ ...time, mediaTimeMs: 140 });

	return {
		superseded,
		oldCue,
		nextCue,
	};
}

async function replace({ engine, failure, load, kind }: Session, text: string) {
	const result: Partial<typeof expected> = {};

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
