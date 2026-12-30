import { expect, it, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import type { TrackEvent, TrackRenderer } from '../src/contract.js';
import { testSurface } from './surface.js';
import { time, workerAt, workers } from './fake-worker.js';

const header = [
	'[Script Info]',
	'[V4+ Styles]',
	'Format: Name, Fontname, Fontsize',
	'Style: Default,Arial,20',
	'[Events]',
	'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
	'',
].join('\n');

function line(number: number, startMs: number, durationMs = 1000, text = 'Line') {
	return {
		number,
		startMs,
		durationMs,
		data: `${number},0,Default,,0,0,0,,${text}`,
	} as const satisfies TrackEvent;
}

async function opened(script = header) {
	const engine = await createLibassEngine();

	engine.setSurface(testSurface(320, 180));
	await engine.loadTrack({ id: 'parts', source: { kind: 'header', header: script } });

	return engine;
}

function sent(index = 0) {
	return workerAt(index).commands;
}

async function nextChange(engine: TrackRenderer, mediaTimeMs: number) {
	const frame = await engine.render({ ...time, mediaTimeMs });

	return frame.nextChangeAtMs;
}

it('opens from the header without events', async () => {
	const engine = await opened();

	expect(sent()[0]).toMatchObject({
		kind: 'load',
		text: header,
		events: [],
	});

	await engine.close();
});

it('sends added lines, redraws at the same moment and moves the next change', async () => {
	const engine = await opened();

	await engine.render(time);
	await engine.addEvents([line(0, 0), line(1, 3000)]);

	expect(await nextChange(engine, 200)).toBe(1000);
	expect(sent().at(-2)).toStrictEqual({ kind: 'add-events', events: [line(0, 0), line(1, 3000)] });
	expect(sent().at(-1)).toMatchObject({ kind: 'render', force: true });
	await engine.close();
});

it('forgets the boundaries of dropped and cleared lines', async () => {
	const engine = await opened();

	await engine.addEvents([line(0, 0), line(1, 3000)]);
	await engine.dropEventsBefore(1500);

	expect(sent().at(-1)).toStrictEqual({ kind: 'drop-events', positionMs: 1500 });
	expect(await nextChange(engine, 200)).toBe(3000);
	await engine.clearEvents();
	expect(sent().at(-1)).toStrictEqual({ kind: 'clear-events' });
	expect(await nextChange(engine, 200)).toBeNull();
	await engine.close();
});

it('gives a restarted worker the lines it held', async () => {
	const engine = await opened();

	await engine.addEvents([line(0, 0), line(1, 3000)]);
	await engine.addEvents([line(1, 3000, 1000, 'Again')]);
	await engine.dropEventsBefore(1500);
	workerAt(0).onerror?.();
	await engine.render(time);

	expect(workers).toHaveLength(2);
	expect(sent(1)[0]).toMatchObject({ kind: 'load', events: [line(1, 3000)] });
	await engine.close();
});

it.each([
	['number-invalid', line(-1, 0)],
	['start-invalid', line(0, -5)],
	['duration-invalid', line(0, 0, 0)],
	['data-invalid', line(0, 0, 10, 'two\nlines')],
	['number-mismatch', { ...line(0, 0), number: 4 }],
	['fields-missing', { ...line(0, 0), data: '0,0,Default' }],
])('refuses a whole batch with the reason %s', async (reason, bad) => {
	const engine = await opened();
	const refused = engine.addEvents([line(7, 0), bad]);

	await expect(refused).rejects.toMatchObject({
		code: 'libass:track/event-invalid',
		reason,
		facts: {
			index: 1,
			number: bad.number,
			startMs: bad.startMs,
			durationMs: bad.durationMs,
		},
	});

	expect(sent()).toHaveLength(1);
	await engine.close();
});

it('refuses a negative drop position', async () => {
	const engine = await opened();

	await expect(engine.dropEventsBefore(-1)).rejects.toMatchObject({
		code: 'libass:track/event-invalid',
		reason: 'position-invalid',
		facts: { positionMs: -1 },
	});

	await engine.close();
});

it.each([
	['styles-missing', header.replace('Style: Default,Arial,20', '')],
	['event-format-missing', header.replace(/Format: Layer.*\n/u, '')],
])('refuses a header with %s', async (reason, script) => {
	const loading = opened(script);

	await expect(loading).rejects.toMatchObject({ code: 'libass:track/invalid', reason });
	expect(workers).toHaveLength(0);
});

it('refuses lines when no header track is open', async () => {
	const engine = await createLibassEngine();
	const notOpen = { code: 'libass:track/not-open', reason: 'no-header-track' };

	await expect(engine.addEvents([line(0, 0)])).rejects.toMatchObject(notOpen);
	await engine.loadTrack({ id: 'whole', source: { kind: 'text', text: header } });
	await expect(engine.clearEvents()).rejects.toMatchObject(notOpen);
	await expect(engine.dropEventsBefore(1)).rejects.toMatchObject(notOpen);
	await engine.close();

	await expect(engine.addEvents([line(0, 0)])).rejects.toMatchObject({
		code: 'libass:engine/closed',
		reason: 'engine-closed',
	});
});

it('downloads a style once when its first line arrives in a later part', async () => {
	const manifest = [{ file: 'sign.ttf', family: ['Shop'] }];
	const requests: string[] = [];
	const engine = await createLibassEngine({
		fetch: async (url) => {
			if (url === 'fonts.json')
				return new TextEncoder().encode(JSON.stringify(manifest));

			requests.push(url);
			throw Error('404');
		},
	});
	const script = header.replace('[Events]', 'Style: Sign,Shop,24\n[Events]');

	await engine.loadTrack({
		id: 'parts',
		source: { kind: 'header', header: script },
		fonts: { manifestUrl: 'fonts.json' },
	});

	await engine.addEvents([line(0, 0)]);
	await vi.advanceTimersByTimeAsync(0);
	await engine.addEvents([line(0, 0, 1000, String.raw`{\rSign}Duplicate`)]);
	await vi.advanceTimersByTimeAsync(0);
	expect.soft(requests).toEqual([]);
	await engine.addEvents([line(1, 1000, 1000, String.raw`{\rSign}Store`)]);
	await vi.advanceTimersByTimeAsync(0);
	await engine.addEvents([line(2, 2000, 1000, String.raw`{\rSign}Open`)]);
	await vi.advanceTimersByTimeAsync(0);
	expect(requests).toEqual(['sign.ttf']);
	await engine.close();
});

it('selects every manifest font, because the lines come later', async () => {
	const manifest = [{ file: 'a.ttf', family: ['Arial'] }, { file: 'b.ttf', family: ['Other'] }];
	const engine = await createLibassEngine({
		fetch: async () => new TextEncoder().encode(JSON.stringify(manifest)),
	});
	const refs = await engine.fontsFor({
		id: 'parts',
		source: { kind: 'header', header },
		fonts: { manifestUrl: '/media/fonts.json' },
	});

	expect(refs.map((ref) => ref.url)).toStrictEqual(['/media/a.ttf', '/media/b.ttf']);
	await engine.close();
});
