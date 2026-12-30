// What libass holds for a track that comes in parts, and what it refuses. The same
// rules and reasons as EventTrack.kt in the native engine.

import type { TrackEvent } from './contract.js';
import { RendererError } from './options.js';

// Layer, Style, Name, three margins, Effect and Text follow the number.
const dataFields = 9;
const styleSections = new Set(['[v4+ styles]', '[v4 styles]']);
const eventFields = 'layer,start,end';

/** It follows libass: a number it has is skipped, a line is past once it ended. */
export class HeldEvents {
	private readonly events = new Map<number, TrackEvent>();

	all(): TrackEvent[] {
		return [...this.events.values()];
	}

	add(added: readonly TrackEvent[]) {
		const accepted: TrackEvent[] = [];

		for (const event of added) {
			if (!this.events.has(event.number)) {
				const copy = { ...event };

				this.events.set(event.number, copy);
				accepted.push(copy);
			}
		}

		return accepted;
	}

	dropBefore(positionMs: number): void {
		for (const { number, startMs, durationMs } of this.events.values()) {
			if (startMs + durationMs < positionMs) {
				this.events.delete(number);
			}
		}
	}

	clear(): void {
		this.events.clear();
	}

	boundaries(): number[] {
		return this.all()
			.flatMap(({ startMs, durationMs }) => [startMs, startMs + durationMs])
			.sort((left, right) => left - right);
	}
}

function whole(value: number, smallest: number) {
	return Number.isSafeInteger(value) && value >= smallest;
}

function dataProblem({ number, data }: TrackEvent) {
	// eslint would call a control character in a pattern a mistake, so each is looked up.
	if (['\0', '\n', '\r'].some((letter) => data.includes(letter)))
		return 'data-invalid';

	if (!data.startsWith(`${number},`))
		return 'number-mismatch';

	if (data.split(',').length < dataFields)
		return 'fields-missing';

	return undefined;
}

function problem(event: TrackEvent) {
	if (!whole(event.number, 0))
		return 'number-invalid';

	if (!whole(event.startMs, 0))
		return 'start-invalid';

	if (!whole(event.durationMs, 1))
		return 'duration-invalid';

	return dataProblem(event);
}

/** Refuses the whole batch before libass sees any of it. */
export function checkEvents(events: readonly TrackEvent[]): void {
	for (const [index, event] of events.entries()) {
		const reason = problem(event);

		if (!reason) continue;

		const { number, startMs, durationMs } = event;
		const facts = {
			index,
			number,
			startMs,
			durationMs,
		};

		throw RendererError.refused('libass:track/event-invalid', { reason, facts });
	}
}

export function checkPosition(positionMs: number): void {
	if (whole(positionMs, 0)) return;

	throw RendererError.refused('libass:track/event-invalid',
		{ reason: 'position-invalid', facts: { positionMs } });
}

function ordersEvents(line: string) {
	const fields = line.slice(line.indexOf(':') + 1).toLowerCase().replace(/\s/gu, '');

	return fields.startsWith(eventFields);
}

/** A header must name a style and the field order of the lines that follow it. */
export function checkHeader(header: string): void {
	let section = '';
	let styled = false;
	let ordered = false;

	for (const raw of header.split(/\r\n?|\n/u)) {
		const line = raw.trim().toLowerCase();

		if (line.startsWith('[')) {
			section = line;
		}

		styled ||= styleSections.has(section) && line.startsWith('style:');
		ordered ||= section === '[events]' && line.startsWith('format:') && ordersEvents(line);
	}

	if (!styled)
		throw RendererError.refused('libass:track/invalid', { reason: 'styles-missing' });

	if (!ordered)
		throw RendererError.refused('libass:track/invalid', { reason: 'event-format-missing' });
}
