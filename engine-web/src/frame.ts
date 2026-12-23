import type { Surface } from './contract.js';

export function frameSize({ videoRect, density, screen }: Surface) {
	const width = videoRect.width * density;
	const height = videoRect.height * density;

	if (!(width > 0 && height > 0 && screen.width > 0 && screen.height > 0))
		return { width: 0, height: 0 };

	const scale = Math.min(1, screen.width / width, screen.height / height);

	return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export function milliseconds(field: string): number {
	const [hours, minutes, seconds] = field.split(':').map(Number);

	if (hours === undefined || minutes === undefined || seconds === undefined)
		return NaN;

	return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

export function timeline(text: string): number[] {
	const times: number[] = [];
	let start = 1;
	let end = 2;

	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		const format = /^format:/iu.test(line);

		if (!format && !/^dialogue:/iu.test(line)) continue;

		const values = line.slice(line.indexOf(':') + 1).split(',', format
			? undefined
			: Math.max(start, end) + 1)
			.map((field) => field.trim().toLowerCase());

		if (format && values.includes('start') && values.includes('end')) {
			start = values.indexOf('start');
			end = values.indexOf('end');
		}

		const from = values[start], to = values[end];

		if (format || !from || !to) continue;

		const begin = milliseconds(from);
		const finish = milliseconds(to);

		if (Number.isFinite(begin) && finish >= begin) {
			times.push(begin, finish);
		}
	}

	return times.sort((begin, finish) => begin - finish);
}

export function nextIndex(times: readonly number[], at: number): number {
	let low = 0;
	let high = times.length;

	while (low < high) {
		const middle = (low + high) >>> 1;

		const boundary = times[middle];

		if (boundary !== undefined && boundary <= at) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}

	return low;
}

export function nextBoundary(times: readonly number[], at: number): number | null {
	const next = times[nextIndex(times, at)];

	return next === undefined
		? null
		: next;
}
