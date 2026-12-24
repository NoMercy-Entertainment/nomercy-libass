import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import type { LibassEngineOptions, TrackInput, TrackRenderer } from '../src/contract.js';
import type { RendererError } from '../src/options.js';
import { faults, time, track } from './fake-worker.js';

const bytesOf = (text: string) => new TextEncoder().encode(text);
const linked: TrackInput = { id: 'linked', source: { kind: 'url', url: 'cue.ass' } };

function withFonts(...urls: string[]) {
	return { ...track, fonts: { urls } } as const satisfies TrackInput;
}

async function reported(options: LibassEngineOptions,
	act: (engine: TrackRenderer) => Promise<unknown>) {
	const engine = await createLibassEngine(options);
	const errors: RendererError[] = [];

	engine.on('error', (error) =>
		errors.push(error));

	await act(engine).catch(() => undefined);
	await vi.advanceTimersByTimeAsync(100);
	await engine.close();

	return errors[0];
}

async function thrown(options: LibassEngineOptions,
	act: (engine: TrackRenderer) => Promise<unknown>): Promise<unknown> {
	const engine = await createLibassEngine(options);
	const failure = await act(engine).then(() => undefined, (error: unknown) => error);

	await engine.close();

	return failure;
}

const missingFont = () => reported({ fetch: () => Promise.reject(Error('404')) },
	(engine) => engine.loadTrack(withFonts('missing.ttf')));

const lateFont = () => reported({
	fetch: () => new Promise<Uint8Array>(() => {}),
	fontTiming: { maxFontWaitMs: 40 },
}, (engine) =>
	engine.loadTrack(withFonts('slow.ttf')));

const unreadableFont = () => reported({ fetch: async () => bytesOf('{}') },
	(engine) => engine.loadTrack(withFonts('broken.ttf')));

const invalidManifest = () => reported({ fetch: async () => bytesOf('{}') },
	(engine) => engine.loadTrack({ ...track, fonts: { manifestUrl: 'fonts.json' } }));

const invalidTrack = () => reported({ fetch: () => Promise.reject(Error('404')) },
	(engine) => engine.loadTrack(linked));

function superseded() {
	return thrown({ fetch: async () => bytesOf('[Script Info]') }, async (engine) => {
		const first = engine.loadTrack(linked);
		const second = engine.loadTrack(track);

		await Promise.all([first, second]);
	});
}

const aborted = () => reported({},
	(engine) => engine.loadTrack(track, AbortSignal.abort()));

const closed = () => thrown({}, async (engine) => {
	await engine.close();
	await engine.loadTrack(track);
});

function crashed() {
	faults.crashOnLoad = true;

	return thrown({ governor: { maxRestarts: 0 } }, (engine) =>
		engine.loadTrack(track));
}

async function outOfMemory() {
	const face = new Uint8Array(await readFile('../native/fonts/default.ttf'));
	const other = face.slice();

	other[other.length - 1] = other.at(-1) === 0
		? 1
		: 0;

	return reported({
		governor: { maxFontBytes: face.length },
		fetch: async (url) =>
			url === 'a.ttf'
				? face
				: other,
	}, (engine) =>
		engine.loadTrack(withFonts('a.ttf', 'b.ttf')));
}

function unavailable() {
	vi.stubGlobal('Worker', class {
		constructor() { throw Error('Worker blocked'); }
	});

	return thrown({}, (engine) =>
		engine.loadTrack(track));
}

const tooSmall = () => reported({ governor: { minSurfacePx: 32 } }, async (engine) => {
	const size = { width: 8, height: 8 };

	engine.setSurface({
		videoRect: {
			x: 0,
			y: 0,
			...size,
		},
		density: 1,
		screen: size,
		sourceVideo: { ...size, pixelAspect: 1 },
	});

	await engine.loadTrack(track);
	await engine.render(time);
});

it.each([
	['libass:font/missing', 7100, 'warning', missingFont],
	['libass:font/late', 7101, 'warning', lateFont],
	['libass:font/unreadable', 7102, 'warning', unreadableFont],
	['libass:font/manifest-invalid', 7103, 'warning', invalidManifest],
	['libass:track/invalid', 7104, 'error', invalidTrack],
	['libass:track/superseded', 7105, 'info', superseded],
	['libass:track/aborted', 7106, 'info', aborted],
	['libass:engine/closed', 7107, 'warning', closed],
	['libass:engine/crashed', 7108, 'error', crashed],
	['libass:engine/out-of-memory', 7109, 'error', outOfMemory],
	['libass:native/unavailable', 7110, 'fatal', unavailable],
	['libass:surface/too-small', 7111, 'info', tooSmall],
] as const)('raises %s with id %i and severity %s', async (code, id, severity, raise) => {
	expect(await raise()).toMatchObject({
		code,
		id,
		severity,
	});
});
