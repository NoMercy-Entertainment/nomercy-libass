import { expect, it, vi } from 'vitest';
import { ready, time, workerAt } from './fake-worker.js';

it('retries only the mask at the same time and recovers one step per calm window', async () => {
	const engine = await ready();
	const worker = workerAt(0);
	const cap = ({ id }: { id: number }) => worker.onmessage?.({ data: { id, overBudget: true } });
	const sent = vi.spyOn(worker, 'postMessage');

	sent.mockImplementationOnce(cap).mockImplementationOnce(cap);
	const notice = vi.fn();

	engine.on('diagnostic', notice);
	engine.setFontScale(1.25);
	await engine.render(time);
	expect(notice).toHaveBeenCalledExactlyOnceWith({ code: 'memory/frame-over-cap' });
	expect(engine.stats().frames).toBe(1);

	for (const [index, width] of [320, 240, 160].entries()) {
		expect(sent.mock.calls[index]?.[0].command).toMatchObject({
			kind: 'render',
			time: 200,
			width,
			sourceWidth: 320,
			sourceHeight: 180,
			scale: 1.25,
			force: true,
		});
	}

	for (const [delay, expected] of [[4999, 160], [1, 240], [4999, 240], [1, 320]] as const) {
		vi.advanceTimersByTime(delay);
		await engine.render(time, true);
		expect(sent.mock.calls.at(-1)?.[0].command).toMatchObject({ width: expected });
	}

	await engine.close();
});

it('ignores a late limit report after a new surface generation', async () => {
	const engine = await ready();
	const worker = workerAt(0);
	const notice = vi.fn();
	const sent = vi.spyOn(worker, 'postMessage').mockImplementationOnce(({ id }) =>
		worker.onmessage?.({ data: { id, overBudget: true } }));

	engine.on('diagnostic', notice);
	const old = engine.render(time);

	engine.setFontScale(1.25);
	expect((await old).kind).toBe('unchanged');
	expect(notice).not.toHaveBeenCalled();
	expect(sent).toHaveBeenCalledOnce();
	await engine.render(time);
	expect(sent.mock.calls[1]?.[0].command).toMatchObject({ width: 320, scale: 1.25 });
	await engine.close();
});
