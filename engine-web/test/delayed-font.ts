import type { RendererFetch, TrackRenderer } from '../src/contract.js';
import { testSurface } from './surface.js';

const manifestUrl = '/fonts.json?group=season/1';

function fontManifest(ordered: boolean) {
	const manifest = ordered
		? [
				{ file: 'pending.ttf', family: ['Credits'] },
				{ file: 'face.ttf', family: ['Gelasio'] },
			]
		: ['face.ttf', 'pending.ttf'];

	return new TextEncoder().encode(JSON.stringify(manifest));
}

function downloads(script: string, ordered: boolean) {
	const calls: { url: string; elapsed: number }[] = [];
	const start = performance.now();
	let release = () => {};
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});

	const request: RendererFetch = async (url, _kind, signal) => {
		calls.push({ url, elapsed: performance.now() - start });

		if (url === '/sub.ass')
			return new TextEncoder().encode(script);

		if (url === manifestUrl) {
			await blocked;

			return fontManifest(ordered);
		}

		// Keep an unrelated face pending until teardown. The paused cue
		// must repaint in the first face without a second video sample.
		if (url === '/pending.ttf')
			return new Promise<Uint8Array>((_resolve, reject) =>
				signal.addEventListener('abort', () => reject(Error('closed')), { once: true }));

		return new Uint8Array(await (await fetch(url)).arrayBuffer());
	};

	return {
		calls,
		start,
		release,
		request,
	};
}

async function capture(engine: TrackRenderer) {
	const frame = await engine.render({
		mediaTimeMs: 6500,
		rate: 0,
		discontinuity: 0,
	});

	if (frame.kind !== 'frame')
		throw Error('Missing paused cue: ' + frame.kind);

	return frame.images.map((image) => image.pixels.reduce((sum,
		byte) => sum + byte, 0)).join(',');
}

async function measure(engine: TrackRenderer, start: number, release: () => void) {
	engine.setSurface(testSurface(640, 360));

	engine.on('error', (error) =>
		console.error(error.message, String(error.cause)));

	const ready = new Promise<number>((resolve) => engine.on('fontsReady', resolve));
	const loaded = await engine.loadTrack({
		id: 'one',
		source: { kind: 'url', url: '/sub.ass' },
		fonts: { manifestUrl },
	});
	const fallback = await capture(engine);
	const firstMs = performance.now() - start;

	release();

	if (loaded.events !== 26433)
		throw Error('Unexpected event count');

	if (await ready !== loaded.token)
		throw Error('Wrong track');

	const actual = await capture(engine);
	const stats = engine.stats();

	return {
		firstMs,
		stats,
		fallback,
		actual,
	};
}

export async function delayedFont(script: string, ordered: boolean) {
	const path = '/index.js';
	const { createLibassEngine }: typeof import('../src/index.js') = await import(path);
	const { calls, start, release, request } = downloads(script, ordered);
	const engine = await createLibassEngine({
		fontTiming: { maxConcurrentDownloads: ordered
			? 1
			: 2 },
		fetch: request,
	});

	try {
		const result = await measure(engine, start, release);

		return { calls, ...result };
	} finally {
		release();
		await engine.close();
	}
}
