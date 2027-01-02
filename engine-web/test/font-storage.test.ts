import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import { Assets } from '../src/fonts/assets.js';
import { memoryStorage } from '../src/fonts/memory.js';
import { track } from './fake-worker.js';

async function fontBytes() {
	return new Uint8Array(await readFile('../native/fonts/default.ttf'));
}

const refs = ['primary.ttf', 'mirror.ttf'].map((url) => ({ kind: 'font' as const, url }));

it('registers matching bytes once while indexing each source after its own fetch', async () => {
	const face = await fontBytes();
	const storage = memoryStorage(face.length);
	const fetch = vi.fn(async () => face.slice());
	const report = vi.fn();
	const deliver = vi.fn();
	const assets = new Assets({
		storage,
		fetch,
		governor: { maxFontBytes: face.length },
	}, report);
	const { signal } = new AbortController();

	expect(await assets.fonts(refs, signal, deliver)).toHaveLength(1);
	expect(deliver).toHaveBeenCalledOnce();
	expect(report).not.toHaveBeenCalled();
	expect(fetch).toHaveBeenCalledTimes(2);
	const first = await storage.get('primary.ttf');
	const mirror = await storage.get('mirror.ttf');

	expect(first?.faces[0]?.sourceUrl).toBe('primary.ttf');
	expect(mirror?.faces[0]?.sourceUrl).toBe('mirror.ttf');
	expect(mirror?.bytes).toBe(first?.bytes);
	expect(mirror?.faces[0]?.id.hash).toBe(first?.faces[0]?.id.hash);
	expect(await assets.fonts(refs, signal)).toHaveLength(1);
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(report).not.toHaveBeenCalled();
});

it('keeps the leased bytes when an alias changes and releases the final copy', async () => {
	const face = await fontBytes();
	const storage = memoryStorage(face.length);
	const assets = new Assets({ storage, fetch: async () => face.slice() }, (error) => {
		throw error;
	});
	const held = storage.lease('mirror.ttf', 'first');

	await assets.fonts(refs, new AbortController().signal);
	expect(await storage.get('primary.ttf')).toBeTruthy();
	await storage.put('primary.ttf', new Uint8Array(4), { faces: [] });
	expect(await storage.get('primary.ttf')).toBeNull();
	expect((await storage.get('mirror.ttf'))?.bytes.length).toBe(face.length);
	held.release();
	await storage.put('later.ass', new Uint8Array(4), { faces: [] });
	expect(await storage.get('mirror.ttf')).toBeNull();
	expect(await storage.get('later.ass')).toBeTruthy();
});

it('never lets one valid URL hide a missing mirror', async () => {
	const face = await fontBytes();
	const report = vi.fn();
	const storage = memoryStorage(face.length * 2);
	const fetch = vi.fn(async (url: string) => {
		if (url === 'mirror.ttf')
			throw Error('404');

		return face;
	});
	const assets = new Assets({ storage, fetch }, report);

	await assets.fonts(refs, new AbortController().signal);
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 7100 }));
	expect(await storage.get('mirror.ttf')).toBeNull();
	expect(await storage.get('primary.ttf')).toBeTruthy();
});

async function filledStore() {
	const storage = memoryStorage(4);
	const insert = (url: string) => storage.put(url, new Uint8Array(4), { faces: [] });

	await insert('a');

	return { storage, insert };
}

it('keeps independent leases and ignores old handles after an owner has been released', async () => {
	const { storage, insert } = await filledStore();
	const old = storage.lease('a', 'playing');
	const second = storage.lease('a', 'playing');

	second.release();
	await insert('b');
	expect(await storage.get('a')).toBeTruthy();
	await storage.release('playing');
	const active = storage.lease('a', 'playing');

	old.release();
	await insert('b');
	expect(await storage.get('a')).toBeTruthy();
	active.release();
	await insert('b');
	expect(await storage.get('a')).toBeNull();
});

it('charges a shared font once even without a persistent digest', async () => {
	const face = await fontBytes();
	const report = vi.fn();
	const assets = new Assets({
		fetch: async () => face.slice(),
		governor: { maxFontBytes: face.length },
	}, report);

	expect(await assets.fonts(refs, new AbortController().signal)).toHaveLength(1);
	expect(report).not.toHaveBeenCalled();
});

it('keeps a second owner active when releasing all leases of the first', async () => {
	const { storage, insert } = await filledStore();

	storage.lease('a', 'first');
	storage.lease('a', 'second');
	await storage.release('first');
	await insert('b');
	expect(await storage.get('a')).toBeTruthy();
	expect(await storage.get('b')).toBeNull();
	await storage.release('second');
	await insert('b');
	expect(await storage.get('a')).toBeNull();
});

it.each(['clear', 'close'])('does not pin cancelled files on %s from the loading event', async (action) => {
	const { storage, insert } = await filledStore();
	const lease = vi.spyOn(storage, 'lease');
	const get = vi.spyOn(storage, 'get');
	const engine = await createLibassEngine({ storage });

	engine.on('stateChanged', (state) => {
		if (state !== 'loading') return;

		if (action === 'clear') {
			void engine.clearTrack();
		} else {
			void engine.close();
		}
	});

	try {
		const request = engine.loadTrack({
			id: 'cancelled',
			source: { kind: 'url', url: 'a' },
			fonts: { manifestUrl: 'fonts.json' },
		});

		await expect(request).rejects.toMatchObject({ code: 'libass:track/superseded' });
		await insert('b');
		expect.soft(lease).not.toHaveBeenCalled();
		expect.soft(get).not.toHaveBeenCalled();
		expect.soft(await storage.get('a')).toBeNull();
		expect(await storage.get('b')).toBeTruthy();
	} finally {
		await engine.close();
	}
});

it('lists stored subtitle and font files and deletes one by its address', async () => {
	const face = await fontBytes();
	const storage = memoryStorage(face.length * 2);
	const assets = new Assets({ storage, fetch: async () => face.slice() }, (error) => {
		throw error;
	});

	await storage.put('track.ass', new Uint8Array(4), { faces: [] });
	await assets.fonts(refs.slice(0, 1), new AbortController().signal);

	expect((await storage.list()).map(({ url, size }) => [url, size]))
		.toEqual([['track.ass', 4], ['primary.ttf', face.length]]);

	await storage.delete('primary.ttf');
	expect(await storage.get('primary.ttf')).toBeNull();
	expect((await storage.list()).map(({ url }) => url)).toEqual(['track.ass']);
});

it('reads a font again after the engine cleared the memory', async () => {
	const face = await fontBytes();
	const fetch = vi.fn(async () => face.slice());
	const storage = memoryStorage(face.length);
	const engine = await createLibassEngine({ fetch, storage });

	const load = async () => {
		await engine.loadTrack({ ...track, fonts: { urls: ['primary.ttf'] } });
		// The load resolves before its font is checked and stored.
		await vi.waitFor(async () => expect(await storage.list?.()).toHaveLength(1));
	};

	await load();
	await load();
	expect(fetch).toHaveBeenCalledTimes(1);
	await engine.clearMemory?.();
	await load();
	expect(fetch).toHaveBeenCalledTimes(2);
	await engine.close();
});

it('stores a signed address under its cache key and fetches the signed one', async () => {
	const face = await fontBytes();
	const storage = memoryStorage(face.length);
	const fetch = vi.fn(async (_url: string) => face.slice());
	const assets = new Assets({
		storage,
		fetch,
		cacheKey: (url) => url.replace(/\?.*$/u, ''),
	}, (error) => {
		throw error;
	});
	const signed = (token: string) =>
		[{ kind: 'font' as const, url: 'primary.ttf?token=' + token }];

	await assets.fonts(signed('one'), new AbortController().signal);
	await assets.fonts(signed('two'), new AbortController().signal);
	expect(fetch.mock.calls.map(([url]) => url)).toEqual(['primary.ttf?token=one']);
	expect((await storage.list()).map(({ url }) => url)).toEqual(['primary.ttf']);
});

it.each(['loading', 'ready'])('lets a replacement from the %s event supersede the first load', async (phase) => {
	const { storage, insert } = await filledStore();
	const engine = await createLibassEngine({ storage });
	let replacement: Promise<unknown> | undefined;
	const unsubscribe = engine.on('stateChanged', (state) => {
		if (state === phase) {
			unsubscribe();
			replacement = engine.loadTrack(track);
		}
	});

	try {
		const request = engine.loadTrack({ id: 'old', source: { kind: 'url', url: 'a' } });

		await expect(request).rejects.toMatchObject({ code: 'libass:track/superseded' });
		await expect(replacement).resolves.toMatchObject({ token: engine.stats().token });
		expect(engine.state()).toBe('ready');
		await insert('b');
		expect(await storage.get('a')).toBeNull();
	} finally {
		await engine.close();
	}
});
