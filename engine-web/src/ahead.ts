import type { PlannedRange } from './contract.js';
import { milliseconds, nextIndex } from './frame.js';

// Only unambiguous positioning overrides disable collision handling. Unknown
// formats and ordinary dialogue stay on the renderer that owns their history.
const fixed = /^\{\\(?:(?:pos|org)\(-?\d+,-?\d+\)|move\(-?\d+,-?\d+,-?\d+,-?\d+(?:,\d+,\d+)?\))/u;
const format = 'layer,start,end,style,name,marginl,marginr,marginv,effect,text';
const stamp = /^\d+:\d\d:\d\d\.\d\d$/u;

function intervals(text: string) {
	const events: { at: number; delta: number }[] = [];
	let positioned = false;

	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();

		if (/^format:/iu.test(line) && /\bstart\b/iu.test(line) &&
			line.slice(7).toLowerCase().replace(/\s/gu, '') !== format) return;

		if (!/^dialogue:/iu.test(line)) continue;

		const [, start, end] = line.split(',', 3).map((field) => field.trim());

		if (!start || !end || !stamp.test(start) || !stamp.test(end)) return;

		const body = /^(?:[^,]*,){9}(.*)$/u.exec(line)?.[1];

		if (body && fixed.test(body)) {
			positioned = true;
			continue;
		}

		events.push({ at: milliseconds(start), delta: 1 }, { at: milliseconds(end), delta: -1 });
	}

	if (positioned)
		return events.sort((left, right) => left.at - right.at);
}

export function collisionWindows(text: string) {
	const events = intervals(text);

	if (!events) return;

	const boundaries: number[] = [];
	let count = 0;

	for (const { at, delta } of events) {
		count += delta;

		if (count < 0) return;

		if (count === 0 || count === delta) {
			boundaries.push(at);
		}
	}

	return boundaries;
}

export function eligible(boundaries: number[] | undefined, plan: readonly PlannedRange[],
	hint: number) {
	if (!boundaries || !Number.isFinite(hint))
		return false;

	const at = Math.round(hint);

	return nextIndex(boundaries, at) % 2 === 0 &&
		!plan.some((range) => at >= range.startMs && at < range.endMs);
}
