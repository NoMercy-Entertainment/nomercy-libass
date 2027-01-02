import { expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import faces from '../../contract/cases/name-table.json' with { type: 'json' };
import { createLibassEngine, memoryStorage } from '../src/index.js';
import { time, track, workerAt, workers } from './fake-worker.js';
import { testSurface } from './surface.js';

function pendingFont() {
	let complete = (_bytes: Uint8Array) => {};
	const bytes = new Promise<Uint8Array>((resolve) => {
		complete = resolve;
	});

	return { bytes, complete };
}

async function delayedBatch(manifest?: string) {
	const face = new Uint8Array(await readFile('../native/fonts/default.ttf'));

	// Keep the clock independent of the platform's asynchronous cache digest.
	vi.stubGlobal('crypto', undefined);
	const slow = pendingFont();
	const engine = await createLibassEngine({
		fetch: async (url) => {
			if (url === 'fonts.json')
				return new TextEncoder().encode(manifest);

			if (url === 'missing.ttf')
				throw Error('404');

			return url === 'slow.ttf'
				? slow.bytes
				: face;
		},
		fontTiming: { maxFontWaitMs: 40, maxConcurrentDownloads: 2 },
	});
	const ready: number[] = [];
	const report = vi.fn();

	engine.on('error', report);

	engine.on('fontsReady', () =>
		ready.push(engine.stats().fonts));

	return {
		engine,
		ready,
		report,
		slow,
	};
}

it('lists only acknowledged font files and clears them with the track', async () => {
	const { engine } = await delayedBatch();
	const urls = ['missing.ttf', '/fonts/attachment-42.ttf?signature=test#face'];

	await engine.loadTrack({ ...track, fonts: { urls } });
	await vi.advanceTimersByTimeAsync(0);
	const loaded = engine.stats();

	await engine.clearTrack();
	expect(loaded.fontFiles).toEqual(['attachment-42.ttf']);
	expect(engine.stats().fontFiles).toEqual([]);
	await engine.close();
});

it('lists the faces the worker reported and clears them with the track', async () => {
	const { engine } = await delayedBatch();
	const chosen = {
		family: 'One',
		weight: 400,
		italic: false,
		face: 'OneRegular',
	};

	await engine.loadTrack(track);
	const worker = workerAt(workers.length - 1);

	worker.postMessage = ({ id }) =>
		worker.onmessage?.({ data: { id, faces: [chosen] } });

	engine.setSurface(testSurface(320, 180));
	await engine.render(time);
	expect(engine.stats().selectedFaces).toEqual([chosen]);
	await engine.clearTrack();
	expect(engine.stats().selectedFaces).toEqual([]);
	await engine.close();
});

it('waits for the last attachment before reporting a failed direct download', async () => {
	const { engine, report, slow } = await delayedBatch();
	const face = await readFile('../native/fonts/default.ttf');

	await engine.loadTrack({ ...track, fonts: { urls: ['missing.ttf', 'slow.ttf'] } });
	await vi.advanceTimersByTimeAsync(0);
	expect.soft(report.mock.calls).toEqual([]);
	slow.complete(new Uint8Array(face));
	await vi.advanceTimersByTimeAsync(0);
	expect(engine.stats().fonts).toBe(1);
	expect(report.mock.calls).toEqual([[expect.objectContaining({ code: 'libass:font/missing' })]]);
	await engine.close();
});

it.each(['mirror', 'direct'])('recognizes the family in a slower %s file', async (source) => {
	const files = source === 'mirror'
		? ['missing.ttf', 'slow.ttf']
		: ['missing.ttf'];
	const manifest = files.map((file) => ({ file, family: ['One'] }));
	const { engine, report, slow } = await delayedBatch(JSON.stringify(manifest));
	const text = [
		'[V4+ Styles]',
		'Style: Default,One,22',
		'[Events]',
		'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,Hello',
	].join('\n');

	await engine.loadTrack({
		...track,
		source: { kind: 'text', text },
		fonts: { manifestUrl: 'fonts.json', urls: ['slow.ttf'] },
	});

	await vi.advanceTimersByTimeAsync(0);
	expect.soft(report.mock.calls).toEqual([]);
	const collection = faces.find((face) => face.names.includes('one'));

	if (!collection)
		throw Error('Expected the shared One collection');

	const bytes = atob(collection.bytes);

	slow.complete(Uint8Array.from(bytes, (character) =>
		character.charCodeAt(0)));

	await vi.advanceTimersByTimeAsync(0);
	expect(engine.stats().fonts).toBe(1);
	expect(report.mock.calls).toEqual([]);
	await engine.close();
});

it('announces each installed face before slower siblings and reports a late batch only once', async () => {
	const { engine, ready, report, slow } = await delayedBatch();

	await engine.loadTrack({ ...track, fonts: { urls: ['slow.ttf', 'fast.ttf'] } });
	await vi.advanceTimersByTimeAsync(39);
	expect(ready).toEqual([1]);
	expect(report).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);

	expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
		code: 'libass:font/late',
		severity: 'warning',
		id: 7101,
	}));

	await vi.advanceTimersByTimeAsync(5000);
	expect(report.mock.calls).toHaveLength(1);
	expect(engine.state()).toBe('ready');
	const other = await readFile('../conformance/testdata/golden-ass/fonts/gelasio_regular.ttf');

	slow.complete(new Uint8Array(other));
	await vi.advanceTimersByTimeAsync(0);
	expect(ready).toEqual([1, 2]);
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it.each(['clear', 'replace', 'close'])('cancels the pending font warning on %s', async (action) => {
	const slow = pendingFont();
	const engine = await createLibassEngine({
		fetch: async () => slow.bytes,
		governor: { maxFontWaitMs: 50 },
	});
	const report = vi.fn();

	engine.on('error', report);
	await engine.loadTrack({ ...track, fonts: { manifestUrl: 'fonts.json' } });
	await vi.advanceTimersByTimeAsync(49);
	expect(vi.getTimerCount()).toBe(1);

	if (action === 'clear') {
		await engine.clearTrack();
	} else if (action === 'replace') {
		await engine.loadTrack(track);
	} else {
		await engine.close();
	}

	expect(vi.getTimerCount()).toBe(0);
	slow.complete(new TextEncoder().encode('[]'));
	await vi.advanceTimersByTimeAsync(100);
	expect(report).not.toHaveBeenCalled();
	await engine.close();
});

it.each([
	['missing.ttf', 7100, 'missing'],
	['broken.ttf', 7102, 'unreadable'],
	['oversize.ttf', 7102, 'unreadable'],
	['fonts.json', 7103, 'manifest-invalid'],
] as const)('reports %s once without losing the fallback', async (file, id, reason) => {
	const engine = await createLibassEngine({
		governor: { maxFontBytes: 4 },
		fetch: async (url) => {
			if (url === 'missing.ttf')
				throw Error('404');

			return new TextEncoder().encode(url === 'oversize.ttf'
				? '12345'
				: '{}');
		},
	});
	const report = vi.fn();

	engine.on('error', report);
	const fonts = file === 'fonts.json'
		? { manifestUrl: file }
		: { urls: [file] };

	await engine.loadTrack({ ...track, fonts });
	await vi.advanceTimersByTimeAsync(0);

	expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
		code: 'libass:font/' + reason,
		id,
		severity: 'warning',
	}));

	expect(engine.state()).toBe('ready');
	expect(engine.stats().fonts).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	await engine.close();
});

it.each(['unreadable', 'silent'])('downloads every direct font when the manifest is %s', async (manifest) => {
	const slow = pendingFont();
	const requested: string[] = [];
	const engine = await createLibassEngine({
		fetch: async (url) => {
			if (url === 'fonts.json') {
				return manifest === 'silent'
					? slow.bytes
					: new TextEncoder().encode('{}');
			}

			requested.push(url);

			throw Error('404');
		},
		fontTiming: { maxFontWaitMs: 40 },
	});

	await engine.loadTrack({ ...track, fonts: { manifestUrl: 'fonts.json', urls: ['one.ttf', 'two.ttf'] } });
	await vi.advanceTimersByTimeAsync(40);
	expect(requested).toEqual(['one.ttf', 'two.ttf']);
	expect(vi.getTimerCount()).toBe(0);
	await engine.close();
});

it('stops waiting for a silent manifest when the track is cleared', async () => {
	const slow = pendingFont();
	const requested: string[] = [];
	const engine = await createLibassEngine({
		fetch: async (url) => {
			requested.push(url);

			return slow.bytes;
		},
		fontTiming: { maxFontWaitMs: 40 },
	});

	await engine.loadTrack({ ...track, fonts: { manifestUrl: 'fonts.json', urls: ['one.ttf'] } });
	await engine.clearTrack();
	expect(vi.getTimerCount()).toBe(0);
	await vi.advanceTimersByTimeAsync(100);
	expect(requested).toEqual(['fonts.json']);
	await engine.close();
});

it('applies the per-file limit to a face cached by another renderer', async () => {
	const face = new Uint8Array(await readFile('../native/fonts/default.ttf'));
	const storage = memoryStorage(face.length);
	const fetch = vi.fn(async () => face);
	const input = { ...track, fonts: { urls: ['cached.ttf'] } };
	const first = await createLibassEngine({ storage, fetch });
	const loaded = new Promise<number>((resolve) => first.on('fontsReady', resolve));

	await first.loadTrack(input);
	await loaded;
	expect((await storage.get('cached.ttf'))?.faces.length).toBeGreaterThan(0);
	await first.close();
	const second = await createLibassEngine({
		storage,
		fetch,
		governor: { maxFontBytes: face.length - 1 },
	});
	const report = vi.fn();

	second.on('error', report);
	await second.loadTrack(input);
	await vi.advanceTimersByTimeAsync(0);
	expect(fetch).toHaveBeenCalledOnce();
	expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 7102 }));
	expect(second.stats().fonts).toBe(0);
	await second.close();
});

it('stops pending downloads only when worker restarts are exhausted', async () => {
	const slow = pendingFont();
	const fetch = vi.fn(async (_url: string, _kind: string, signal: AbortSignal) => {
		signal.addEventListener('abort', () =>
			slow.complete(new Uint8Array()));

		return slow.bytes;
	});
	const engine = await createLibassEngine({
		fetch,
		governor: { maxRestarts: 1 },
	});
	const ready = vi.fn();
	const report: number[] = [];

	engine.on('fontsReady', ready);

	engine.on('error', (error) =>
		report.push(error.id));

	await engine.loadTrack({ ...track, fonts: { urls: ['slow.ttf'] } });
	await vi.advanceTimersByTimeAsync(0);
	const signal = fetch.mock.calls[0]?.[2];

	workerAt(0).onerror?.();
	await vi.advanceTimersByTimeAsync(0);
	expect(engine.state()).toBe('ready');
	expect(signal?.aborted).toBe(false);
	expect(vi.getTimerCount()).toBe(1);

	workerAt(1).onerror?.();
	await vi.advanceTimersByTimeAsync(0);
	expect(engine.state()).toBe('failed');
	expect(workers).toHaveLength(2);
	expect(signal?.aborted).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
	expect(ready).not.toHaveBeenCalled();
	expect(report).toEqual([7108, 7108]);
	await engine.close();
});
