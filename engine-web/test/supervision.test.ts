import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryStorage } from '../src/fonts/memory.js';
import { createLibassEngine } from '../src/engine.js';
import type { Command } from '../src/worker/protocol.js';

const workers: FakeWorker[] = [];

function workerAt(index: number) {
	const instance = workers[index];

	if (!instance)
		throw Error('Missing worker ' + index);

	return instance;
}

const track = { id: 'one', source: { kind: 'text' as const, text: '[Script Info]' } };
const time = {
	mediaTimeMs: 200,
	rate: 1,
	discontinuity: 0,
};
let crashOnLoad = false;
let hang = false;

class FakeWorker {
	constructor() { workers.push(this); }
	terminate = vi.fn();
	onerror?: () => void;
	onmessageerror?: () => void;
	onmessage?: (event: { data: unknown }) => void;
	postMessage({ id, command }: { id: number; command: Command }) {
		if (crashOnLoad && command.kind === 'load') {
			crashOnLoad = false;
			this.onerror?.();

			return;
		}

		if (!hang) {
			this.onmessage?.({ data: { id } });
		}
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('Worker', FakeWorker);
	crashOnLoad = hang = false;
	workers.length = 0;
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function ready() {
	const engine = await createLibassEngine({ governor: { renderWatchdogMs: 20,
		restartWindowMs: 200 } });
	const size = { width: 320, height: 180 };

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

	return engine;
}

it('recovers a crash during load without a second network request', async () => {
	crashOnLoad = true;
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

	hang = true;
	const stale = engine.render(time);

	hang = false;
	await vi.advanceTimersByTimeAsync(21);
	expect((await stale).kind).toBe('unchanged');
	expect(workerAt(0).terminate).toHaveBeenCalledOnce();
	expect(engine.state()).toBe('ready');
	expect(workers).toHaveLength(2);
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('prepares only the next indexed playing sample and counts only requested renders', async () => {
	const engine = await ready();
	const post = vi.spyOn(workerAt(0), 'postMessage');
	const sample = { ...time, prepareAtMs: 241.708 };

	await engine.render(sample);
	expect(post.mock.calls.map(([request]) => request.command.kind)).toEqual(['render', 'prepare']);
	expect(post.mock.calls[1]?.[0].command).toEqual({ kind: 'prepare', time: 241.708 });
	expect(engine.stats().frames).toBe(1);
	const paused = {
		...time,
		rate: 0,
		prepareAtMs: 241.708,
	};

	await engine.render(paused);

	for (const nextSampleMs of [195, 200, 450, NaN, Infinity]) {
		const invalid = { ...time, prepareAtMs: nextSampleMs };

		await engine.render(invalid);
	}

	engine.setTargetFps(12);
	await engine.render(sample);
	expect(post.mock.calls.filter(([request]) => request.command.kind === 'prepare')).toHaveLength(1);
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('does not trust an unchanged result after a rejected mask', async () => {
	const engine = await ready();

	await engine.render(time);
	const worker = workerAt(0);
	const post = vi.spyOn(worker, 'postMessage').mockImplementationOnce(({ id }) =>
		worker.onmessage?.({ data: { id, error: 'Frame over budget' } }));

	await expect(engine.render(time)).rejects.toThrow('Frame over budget');
	await engine.render(time);
	expect(post.mock.calls[0]?.[0].command).toMatchObject({ kind: 'render', force: false });
	expect(post.mock.calls[1]?.[0].command).toMatchObject({ kind: 'render', force: true });
	await engine.close();
});

it('watches a hung preparation without holding the current picture', async () => {
	const engine = await ready();
	const worker = workerAt(0);
	const post = worker.postMessage.bind(worker);

	worker.postMessage = (message) => {
		if (message.command.kind !== 'prepare') {
			post(message);
		}
	};

	const sample = { ...time, prepareAtMs: 241.708 };

	expect((await engine.render(sample)).kind).toBe('unchanged');
	expect(engine.stats().frames).toBe(1);
	await vi.advanceTimersByTimeAsync(21);
	expect(worker.terminate).toHaveBeenCalledOnce();
	expect(engine.state()).toBe('ready');
	expect(workers).toHaveLength(2);
	const retry = vi.spyOn(workerAt(1), 'postMessage');

	await engine.render({ ...time, mediaTimeMs: 241.708 });
	expect(retry.mock.calls[0]?.[0].command).toMatchObject({ kind: 'render', force: true });
	await engine.close();
	expect(vi.getTimerCount()).toBe(0);
});

it('cannot resurrect a renderer after teardown during recovery', async () => {
	const engine = await ready();

	hang = true;
	workerAt(0).onerror?.();
	await engine.close();
	await vi.advanceTimersByTimeAsync(1000);
	expect(engine.state()).toBe('closed');
	expect(workers).toHaveLength(2);
	expect(workerAt(1).terminate).toHaveBeenCalledOnce();
});

it('pins only active track bytes, including when a later load fails', async () => {
	const storage = memoryStorage(4);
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

it('serializes renders and drops requests still queued at the time of a clear', async () => {
	const engine = await ready();

	hang = true;
	const send = vi.spyOn(workerAt(0), 'postMessage');
	const first = engine.render(time);
	const queued = engine.render(time);

	expect(send).toHaveBeenCalledOnce();
	await engine.clearTrack();
	const cleared = engine.stats();

	await engine.clearTrack();
	expect(engine.stats()).toEqual(cleared);
	expect((await first).kind).toBe('unchanged');
	expect((await queued).kind).toBe('unchanged');
	expect(send).toHaveBeenCalledOnce();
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
