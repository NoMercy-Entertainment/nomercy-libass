import { expect, it, vi } from 'vitest';
import { ahead, ready, time, track, workerAt } from './fake-worker.js';

function holdDraw() {
	const worker = workerAt(0);

	let release: (error?: string) => void = () => {
		throw Error('Missing active request');
	};

	const post = vi.spyOn(worker, 'postMessage').mockImplementationOnce(({ id }) => {
		release = (error) => worker.onmessage?.({ data: error
			? { id, error }
			: { id } });
	});

	return { post, release: (error?: string) => release(error) };
}

it('settles superseded waits before the worker replies and draws only the latest seek', async () => {
	const engine = await ready('[Events]\nDialogue: 0,0:00:00.20,0:00:00.50,caption');
	const { post, release } = holdDraw();
	const dropped = vi.fn<(frame: import('../src/contract.js').RenderedFrame) => void>();

	try {
		const first = engine.render(time);

		for (let index = 1; index <= 100; index++) {
			void engine.render({ ...time, mediaTimeMs: time.mediaTimeMs + index }).then(dropped);
		}

		const seek = engine.render({
			...time,
			mediaTimeMs: 30,
			discontinuity: 1,
		});

		await Promise.resolve();
		expect(post).toHaveBeenCalledOnce();
		expect(dropped).toHaveBeenCalledTimes(100);
		expect(dropped.mock.calls.every(([frame]) => frame.kind === 'unchanged')).toBe(true);
		expect(dropped.mock.calls[0]?.[0].nextChangeAtMs).toBe(500);
		release();
		await Promise.all([first, seek]);
		expect(post).toHaveBeenCalledTimes(2);
		expect(post.mock.calls[1]?.[0].command).toMatchObject({ time: 30, force: true });
		expect(engine.stats().frames).toBe(2);
	} finally {
		await engine.close();
	}
});

it('advances to the newest millisecond even when the running draw rejects', async () => {
	const engine = await ready();
	const { post, release } = holdDraw();

	try {
		const first = engine.render(time);
		const older = engine.render({ ...time, mediaTimeMs: 230 });
		const current = engine.render({ ...time, mediaTimeMs: 270 });

		release('failed draw');
		await expect(first).rejects.toThrow('failed draw');
		expect((await older).kind).toBe('unchanged');
		await current;
		expect(post).toHaveBeenCalledTimes(2);
		expect(post.mock.calls[1]?.[0].command).toMatchObject({ time: 270, force: true });
	} finally {
		await engine.close();
	}
});

it('preserves a forced repaint when a later paused sample replaces it', async () => {
	const engine = await ahead();
	const { post, release } = holdDraw();
	const paused = { ...time, rate: 0 };

	try {
		const first = engine.render({ ...time, prepareAtMs: 241 });
		const forced = engine.render(paused, true);
		const latest = engine.render(paused);

		release();
		await Promise.all([first, forced, latest]);
		expect(post.mock.calls.map(([request]) => request.command.kind)).toEqual(['render', 'render']);
		expect(post.mock.calls[1]?.[0].command).toMatchObject({ time: 200, force: true });
	} finally {
		await engine.close();
	}
});

it('discards the running and waiting samples when a track is replaced', async () => {
	const engine = await ready();
	const { post, release } = holdDraw();

	try {
		const previous = engine.stats().token;
		const running = engine.render(time);
		const pending = engine.render({ ...time, mediaTimeMs: 260 });
		const current = await engine.loadTrack({ ...track, id: 'replacement' });
		const fresh = engine.render({ ...time, mediaTimeMs: 310 });

		release();
		await expect(running).resolves.toMatchObject({ kind: 'unchanged', token: previous });
		await expect(pending).resolves.toMatchObject({ kind: 'unchanged', token: previous });
		await expect(fresh).resolves.toMatchObject({ token: current.token });
		expect(post.mock.calls.map(([request]) => request.command.kind)).toEqual(['render', 'load', 'render']);
		expect(post.mock.calls[2]?.[0].command).toMatchObject({ time: 310, force: true });
	} finally {
		await engine.close();
	}
});
