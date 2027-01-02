import { expect, it, vi } from 'vitest';
import { createLibassEngine } from '../src/engine.js';
import { time, track } from './fake-worker.js';

const text = String.raw`[V4+ Styles]
Style: Default,Dialogue,28
Style: Credits,Ending,48
Style: Sign,Shop,24
[Events]
Format: Layer, Start, End, Style, Text
Dialogue: 0,0:03:00.00,0:03:10.00,Credits,End
Dialogue: 0,0:00:40.00,0:00:45.00,Sign,Shop
Dialogue: 0,0:00:00.00,0:00:08.00,Default,First line
Dialogue: 0,0:00:12.00,0:00:15.00,Default,{\fnTitle}Second line`;
const families = ['Ending', 'Shop', 'Title', 'Dialogue'];
const input = {
	...track,
	source: { ...track.source, text },
	fonts: { manifestUrl: 'fonts.json' },
};

it('selects dialogue, font overrides and named resets but skips comments and unused styles', async () => {
	const { engine } = await setup();
	const script = text.slice(0, text.indexOf('Dialogue:')) + String.raw`
Comment: 0,0:00:00.00,0:00:01.00,Credits,{\fnEnding}skip
Dialogue: 0,0:00:00.00,0:00:01.00,Default,Hi{\fnTitle}Hello{\rSign}Shop`;
	const request = { ...input, source: { ...track.source, text: script } };
	const refs = await engine.fontsFor(request);

	expect(refs.map((ref) => ref.url)).toEqual(['Shop.ttf', 'Title.ttf', 'Dialogue.ttf']);
	await engine.close();
});

it('does not download declared styles for playback without events', async () => {
	const { files, engine } = await setup();
	const script = text.slice(0, text.indexOf('[Events]'));

	await engine.loadTrack({ ...input, source: { ...track.source, text: script } });
	await vi.advanceTimersByTimeAsync(0);
	expect(files.requests).toEqual([]);
	await engine.close();
});

it.each([
	{ families: ['Dialogue', 'DIALOGUE', 'Shop', 'Ending'], files: ['0.ttf', '1.ttf'] },
	{ families: [], files: [] },
])('reports one used family missing with candidates $families', async (inventory) => {
	const manifest = inventory.families.map((family, index) =>
		({ file: index + '.ttf', family: [family] }));
	const requested: string[] = [];
	const engine = await createLibassEngine({
		fetch: async (url) => {
			if (url === 'fonts.json')
				return new TextEncoder().encode(JSON.stringify(manifest));

			requested.push(url);
			throw Error('404');
		},
	});
	const missing = vi.fn();

	engine.on('error', missing);

	const script = text.slice(0, text.indexOf('Dialogue:')) +
		'Dialogue: 0,0:00:00.00,0:00:01.00,Default,Hello';

	await engine.loadTrack({ ...input, source: { ...track.source, text: script } });
	await vi.advanceTimersByTimeAsync(0);
	expect.soft(requested).toEqual(inventory.files);

	expect(missing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
		code: 'libass:font/missing',
		facts: { family: 'Dialogue' },
	}));

	await engine.close();
});

function download() {
	const requests: string[] = [];
	const manifest = families.map((family) => ({ file: family + '.ttf', family: [family] }));
	let finish = () => {};

	const fetch = async (url: string) => {
		if (url === 'fonts.json')
			return new TextEncoder().encode(JSON.stringify(manifest));

		requests.push(url);

		return new Promise<Uint8Array>((resolve) => {
			finish = () => resolve(new Uint8Array());
		});
	};

	return {
		fetch,
		requests,
		async next() {
			finish();
			await vi.advanceTimersByTimeAsync(0);
		},
	};
}

async function setup() {
	const files = download();
	const engine = await createLibassEngine({
		fetch: files.fetch,
		fontTiming: { maxConcurrentDownloads: 1 },
	});

	return { files, engine };
}

it('reorders only pending fonts at a seek without waiting to draw or fetching twice', async () => {
	const { files, engine } = await setup();

	try {
		await engine.loadTrack(input);
		await vi.advanceTimersByTimeAsync(0);
		expect(engine.state()).toBe('ready');
		expect(files.requests).toEqual(['Dialogue.ttf']);

		await engine.render({
			...time,
			mediaTimeMs: 182000,
			discontinuity: 1,
		});

		await files.next();
		expect(files.requests).toEqual(['Dialogue.ttf', 'Ending.ttf']);

		await engine.render({
			...time,
			mediaTimeMs: 13000,
			discontinuity: 2,
		});

		await files.next();
		expect(files.requests.at(-1)).toBe('Title.ttf');
		await files.next();
		expect(files.requests.at(-1)).toBe('Shop.ttf');
		await files.next();
		expect(files.requests).toHaveLength(4);
	} finally {
		await engine.close();
	}

	expect(vi.getTimerCount()).toBe(0);
});

it('asks for a late font only once playback comes within its window', async () => {
	const { files, engine } = await setup();

	try {
		await engine.loadTrack(input);

		for (let step = 0; step < 4; step++) {
			await files.next();
		}

		expect(files.requests).toEqual(['Dialogue.ttf', 'Title.ttf', 'Shop.ttf']);

		await engine.render({
			...time,
			mediaTimeMs: 59000,
			discontinuity: 0,
		});

		await files.next();
		expect(files.requests).toHaveLength(3);

		await engine.render({
			...time,
			mediaTimeMs: 61000,
			discontinuity: 0,
		});

		await files.next();
		expect(files.requests.at(-1)).toBe('Ending.ttf');
		expect(files.requests).toHaveLength(4);
	} finally {
		await engine.close();
		await files.next();
	}
});

it.each([
	[30000, 120000, ['Dialogue', 'Title', 'extra', 'Shop']],
	[10000, 120000, ['Dialogue', 'extra', 'Title', 'Shop']],
	[10000, 20000, ['Dialogue', 'extra', 'Title']],
] as const)('uses %i ms for immediate fonts and %i ms for prefetch',
	async (blockingWindowMs, prefetchLeadMs, expected) => {
		const files = download();
		const engine = await createLibassEngine({
			fetch: files.fetch,
			fontTiming: {
				maxConcurrentDownloads: 1,
				blockingWindowMs,
				prefetchLeadMs,
			},
		});

		try {
			await engine.loadTrack({ ...input, fonts: { ...input.fonts, urls: ['extra.ttf'] } });
			await vi.advanceTimersByTimeAsync(0);

			for (const family of expected) {
				expect(files.requests.at(-1)).toBe(family + '.ttf');
				await files.next();
			}

			expect(files.requests).toHaveLength(expected.length);
		} finally {
			await engine.close();
		}
	});

it('demotes a skipped range, then restores it on a seek into the range', async () => {
	const { files, engine } = await setup();

	try {
		await engine.loadTrack(input);
		await vi.advanceTimersByTimeAsync(0);
		engine.setPlan([{ startMs: 10000, endMs: 16000 }]);
		await files.next();
		expect(files.requests).toEqual(['Dialogue.ttf', 'Shop.ttf']);

		await engine.render({
			...time,
			mediaTimeMs: 12500,
			discontinuity: 1,
		});

		await files.next();
		expect(files.requests.at(-1)).toBe('Title.ttf');
	} finally {
		await engine.close();
		await files.next();
	}

	expect(files.requests).toHaveLength(3);
});

it('prioritizes style resets even with reordered columns and unsorted events', async () => {
	const { files, engine } = await setup();
	const script = text.slice(0, text.indexOf('[Events]')) + String.raw`[Events]
Format: Style, End, Start, Text
Dialogue: Credits,0:03:10.00,0:03:00.00,End
Dialogue: Default,0:00:08.00,0:00:00.00,{\rSign}Shop`;

	try {
		await engine.loadTrack({ ...input, source: { kind: 'text', text: script } });
		await vi.advanceTimersByTimeAsync(0);
		await files.next();
		expect(files.requests).toEqual(['Shop.ttf', 'Dialogue.ttf']);
	} finally {
		await engine.close();
		await files.next();
	}
});

it('yields during a long scan and discards the old queue when the track changes', async () => {
	const files = download();
	const engine = await createLibassEngine({ fetch: files.fetch });
	const line = '\nDialogue: 0,0:00:40.00,0:00:45.00,Sign,Shop';
	const pending = vi.spyOn(MessagePort.prototype, 'postMessage').mockImplementation(() => {});
	const close = vi.spyOn(MessagePort.prototype, 'close');

	try {
		await engine.loadTrack({
			...input,
			source: { kind: 'text', text: text + line.repeat(5000) },
		});

		await vi.advanceTimersByTimeAsync(0);
		expect(pending).toHaveBeenCalledOnce();
		expect(engine.state()).toBe('ready');
		expect(files.requests).toEqual([]);
		await engine.loadTrack(track);
		await vi.runAllTimersAsync();
		expect(close).toHaveBeenCalledTimes(2);
		expect(files.requests).toEqual([]);
		expect(engine.state()).toBe('ready');
	} finally {
		await engine.close();
		pending.mockRestore();
		close.mockRestore();
	}

	expect(vi.getTimerCount()).toBe(0);
});
