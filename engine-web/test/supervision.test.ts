import { expect, it, vi } from 'vitest';
import { memoryStorage } from '../src/fonts/memory.js';
import { createLibassEngine } from '../src/engine.js';
import { faults, ready, time, track, workerAt, workers } from './fake-worker.js';

it('recovers a crash during load without a second network request', async () => {
	faults.crashOnLoad = true;
	const engine = await ready();

	expect(workers).toHaveLength(2);
	expect(engine.state()).toBe('ready');
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('recovers three times and disables subtitles after a fourth crash in the same window',
	async () => {
		const engine = await ready();
		const report = vi.fn();

		engine.on('error', report);
		const first = workerAt(0);

		for (let index = 0; index < 3; index++) {
			workerAt(index).onmessageerror?.();
			expect(engine.state()).toBe('failed');
			const frame = engine.render(time);

			expect(await frame).toMatchObject({ kind: 'held', reason: 'engine-restarting' });
			expect(engine.state()).toBe('ready');
			first.onerror?.();
			first.onmessage?.({ data: {} });
			expect(workers).toHaveLength(index + 2);
		}

		workerAt(3).onerror?.();
		expect(engine.state()).toBe('failed');
		expect((await engine.render(time)).kind).toBe('empty');
		expect(report).toHaveBeenCalledTimes(4);
		await engine.clearTrack();
		await expect(engine.loadTrack(track)).rejects.toMatchObject({ code: 'libass:engine/crashed' });
		await engine.close();
		expect(workers).toHaveLength(4);
	});

it('removes expired failures from the restart window', async () => {
	const engine = await ready();

	for (let index = 0; index < 6; index++) {
		workerAt(index).onerror?.();
		await vi.advanceTimersByTimeAsync(201);
		expect(engine.state()).toBe('ready');
	}

	await engine.close();
});

it('terminates a hung render and ignores any later response from that worker', async () => {
	const engine = await ready();

	faults.hang = true;
	const stale = engine.render(time);

	faults.hang = false;
	await vi.advanceTimersByTimeAsync(21);
	expect((await stale).kind).toBe('unchanged');
	expect(workerAt(0).terminate).toHaveBeenCalledOnce();
	expect(engine.state()).toBe('ready');
	expect(workers).toHaveLength(2);
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('cannot resurrect a renderer after teardown during recovery', async () => {
	const engine = await ready();

	faults.hang = true;
	workerAt(0).onerror?.();
	await engine.close();
	await vi.advanceTimersByTimeAsync(1000);
	expect(engine.state()).toBe('closed');
	expect(workers).toHaveLength(2);
	expect(workerAt(1).terminate).toHaveBeenCalledOnce();
});

it('pins only active track bytes, including when a later load fails', async () => {
	const storage = memoryStorage(4);
	const lease = vi.spyOn(storage, 'lease');
	const release = vi.spyOn(storage, 'release');
	const bytes = new Uint8Array(4);
	const engine = await createLibassEngine({ storage, fetch: async (path) => {
		if (path === 'invalid')
			throw Error('unavailable');

		return bytes;
	} });

	await engine.loadTrack({ id: 'one', source: { kind: 'url', url: 'one.ass' } });
	await storage.put('new.ass', bytes, { faces: [] });
	expect(await storage.get('one.ass')).toBeTruthy();

	await expect(engine.loadTrack({ id: 'two', source: { kind: 'url',
		url: 'invalid' } })).rejects.toThrow();

	await storage.put('new.ass', bytes, { faces: [] });
	expect(await storage.get('one.ass')).toBeNull();
	await engine.close();
	await engine.close();
	const owner = lease.mock.calls[0]?.[1];

	expect.soft(owner).toMatch(/^lease:.+/u);
	expect(release).toHaveBeenCalledExactlyOnceWith(owner);
});

it('keeps the active track when a replacement signal has already expired', async () => {
	const engine = await ready();
	const before = engine.stats();

	await expect(engine.loadTrack(track,
		AbortSignal.abort())).rejects.toMatchObject({ code: 'libass:track/aborted' });

	expect(engine.stats()).toEqual(before);
	expect(engine.state()).toBe('ready');
	await engine.close();
});

it('keeps close idempotent and ignores setters after closure', async () => {
	const engine = await ready();
	const diagnostic = vi.fn();

	engine.on('diagnostic', diagnostic);
	engine.setTargetFps(-1);
	expect(diagnostic).toHaveBeenCalledOnce();
	const closed = engine.close();

	expect(engine.close()).toBe(closed);
	const final = engine.stats();

	engine.setFontScale(2);
	engine.setTargetFps(1);
	engine.setPlan([{ startMs: 1, endMs: 2 }]);
	expect(engine.stats()).toEqual(final);
	expect((await engine.render(time)).kind).toBe('empty');
});

it('never attaches a delayed manifest to the next track', async () => {
	let release: (value: Uint8Array) => void = () => {};
	const pending = new Promise<Uint8Array>((resolve) => {
		release = resolve;
	});
	const calls: string[] = [];
	const engine = await createLibassEngine({ fetch: async (url) => {
		calls.push(url);

		return pending;
	} });
	const readyTokens: number[] = [];

	engine.on('fontsReady', (token) =>
		readyTokens.push(token));

	const first = await engine.loadTrack({ ...track, fonts: { manifestUrl: 'fonts.json' } });

	expect(first.fontsNow).toBe(0);
	expect(engine.state()).toBe('ready');
	const second = await engine.loadTrack({ ...track, id: 'next' });

	release(new TextEncoder().encode('["late.ttf"]'));
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toEqual(['fonts.json']);
	expect(readyTokens).toEqual([second.token]);
	expect(engine.stats().fonts).toBe(0);
	await engine.close();
});

it('forwards custom cache limits to the worker after a track switch', async () => {
	const engine = await ready(undefined, { glyphCacheMax: 321, bitmapCacheMegabytes: 7 });

	const send = vi.spyOn(workerAt(0), 'postMessage');

	await engine.loadTrack(track);

	expect(send.mock.calls[0]?.[0].command).toMatchObject({
		kind: 'load',
		glyphs: 321,
		megabytes: 7,
	});

	await engine.close();
});

it('reports a load crash when retries are disabled', async () => {
	const once = await createLibassEngine({ governor: { maxRestarts: 0 } });

	faults.crashOnLoad = true;
	await expect(once.loadTrack(track)).rejects.toMatchObject({ id: 7108, severity: 'error' });
	expect(once.state()).toBe('failed');
	await once.close();
});
