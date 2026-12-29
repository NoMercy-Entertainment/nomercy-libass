import type { TrackEvent, TrackRenderer } from '../src/contract.js';
import { digest } from './chunk-probe.js';
import { testSurface } from './surface.js';

const stepMs = 100;
const windowMs = 1000;

function millis(time: string) {
	const [hours, minutes, seconds] = time.trim().split(':');
	const [whole, hundredths] = (seconds ?? '').split('.');
	const total = (Number(hours) * 60 + Number(minutes)) * 60 + Number(whole);

	return total * 1000 + Number(hundredths) * 10;
}

function event(line: string, number: number) {
	const fields = line.slice(line.indexOf(':') + 1).trim().split(',');
	const [layer, start, end] = fields;
	const startMs = millis(start ?? '');

	return {
		number,
		startMs,
		durationMs: millis(end ?? '') - startMs,
		data: [String(number), layer, ...fields.slice(3)].join(','),
	} as const satisfies TrackEvent;
}

// Splits a whole script the way the server does, for scripts with the usual field order.
function split(script: string) {
	const lines = script.replaceAll('\r\n', '\n').trimEnd().split('\n');
	// A line that ends at or before its start is never on screen, so the server sends it in no window.
	const events = lines.filter((line) => line.startsWith('Dialogue:'))
		.map(event)
		.filter((line) => line.durationMs > 0);
	const head = lines.filter((line) => !/^(?:Dialogue|Comment):/u.test(line));

	return {
		header: head.join('\n') + '\n',
		events,
		endMs: Math.max(...events.map((line) => line.startMs + line.durationMs)),
	};
}

type Parts = ReturnType<typeof split>;

async function picture(engine: TrackRenderer, at: number, shown: string) {
	const frame = await engine.render({
		mediaTimeMs: at,
		rate: 1,
		discontinuity: 0,
	});

	if (frame.kind === 'held')
		throw Error(frame.reason);

	if (frame.kind === 'empty')
		return '';

	return frame.kind === 'frame'
		? digest(frame.images)
		: shown;
}

// Plays window by window and drops what is past. Without windows it only draws.
async function play(engine: TrackRenderer, endMs: number, parts?: Parts) {
	const pictures: string[] = [];
	let shown = '';
	let held = 0;

	for (let at = 0; at <= endMs + stepMs; at += stepMs) {
		while (parts && at + windowMs / 2 >= held) {
			const from = held;

			await engine.addEvents(parts.events.filter((line) =>
				line.startMs < from + windowMs && line.startMs + line.durationMs > from));

			await engine.dropEventsBefore(at);
			held += windowMs;
		}

		shown = await picture(engine, at, shown);
		pictures.push(shown);
	}

	return pictures;
}

function same(name: string, expected: string[], actual: string[]) {
	const first = expected.findIndex((value, i) => value !== actual[i]);

	if (first !== -1 || expected.length !== actual.length)
		throw Error(name + ' differs at ' + first * stepMs + ' ms');
}

// A line that arrives over the current moment, a line added twice, a drop and a clear.
async function changes(engine: TrackRenderer, name: string, parts: Parts, expected: string[]) {
	const at = expected.findIndex(Boolean) * stepMs;
	const drawn = expected[at / stepMs] ?? '';
	const steps: [string, () => Promise<void>, string][] = [
		['clear', () => engine.clearEvents(), ''],
		['add over the current moment', () => engine.addEvents(parts.events), drawn],
		['same lines twice', () => engine.addEvents(parts.events), drawn],
		['drop', () => engine.dropEventsBefore(parts.endMs + stepMs), ''],
		['add again after a drop', () => engine.addEvents(parts.events), drawn],
	];
	let shown = await picture(engine, at, '');

	for (const [step, change, wanted] of steps) {
		await change();
		shown = await picture(engine, at, shown);

		if (shown !== wanted)
			throw Error(name + ': wrong picture after ' + step);
	}
}

async function load(engine: TrackRenderer, source: { kind: 'text'; text: string } |
	{ kind: 'header'; header: string }) {
	engine.setSurface(testSurface(320, 180));
	await engine.loadTrack({ id: 'parts', source });
}

export async function checkParts({ name, script }: { name: string; script: string }) {
	const entry = '/index.js';
	const api: typeof import('../src/index.js') = await import(entry);
	const whole = await api.createLibassEngine();
	const fed = await api.createLibassEngine();
	const parts = split(script);

	try {
		await load(whole, { kind: 'text', text: script });
		await load(fed, { kind: 'header', header: parts.header });
		const expected = await play(whole, parts.endMs);

		if (!expected.some(Boolean))
			throw Error(name + ' draws nothing');

		same(name + ' first play', expected, await play(fed, parts.endMs, parts));
		await fed.clearEvents();
		same(name + ' after seek back', expected, await play(fed, parts.endMs, parts));
		await changes(fed, name, parts, expected);

		return expected.length;
	} finally {
		await whole.close();
		await fed.close();
	}
}
