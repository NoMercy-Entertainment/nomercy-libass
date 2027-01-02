import type { AssetRef, PlannedRange, TrackEvent } from '../contract.js';
import { milliseconds } from '../frame.js';

interface Position {
	fontTimeMs: number;
	plan: readonly PlannedRange[];
	limits: { blockingWindowMs: number; prefetchLeadMs: number };
}

type Span = { start: number; end: number };

function due(span: Span, position: Position) {
	const { start, end } = span;
	const { fontTimeMs: at, plan, limits } = position;

	if (end <= at)
		return Infinity;

	if (start <= at)
		return -Infinity;

	if (plan.some((range) => range.startMs <= start && end <= range.endMs &&
		(at < range.startMs || at >= range.endMs)))
		return Infinity;

	const lead = start - at;

	// The immediate window affects priority only. A cue never waits for a font.
	if (lead <= limits.blockingWindowMs)
		return lead - limits.blockingWindowMs - 1;

	return lead < limits.prefetchLeadMs
		? lead
		: Infinity;
}

export class FontOrder {
	private readonly styles = new Map<string, string>();
	private readonly uses = new Map<string, Span[]>();
	readonly families = new Map<string, Set<string>>();
	readonly required = new Map<string, string>();
	partFiles?: (names: string[]) => string[];
	/** Files no line needs yet, by address. */
	readonly deferred = new Map<string, AssetRef>();
	private checked: { second: number; plan: readonly PlannedRange[] } | undefined;
	private start = 1;
	private end = 2;
	private style = 3;

	constructor(private readonly position: Position, readonly purpose: 'inspect' | 'play') {}

	names() {
		return [...this.uses.keys()];
	}

	styleFont(line: string, family: string) {
		const name = line.slice(line.indexOf(':') + 1).split(',', 1)[0];

		if (name) {
			this.styles.set(name.trim().toLowerCase(), family);
		}
	}

	format(line: string) {
		const fields = line.slice(line.indexOf(':') + 1).toLowerCase().split(',')
			.map((name) => name.trim());

		if (!fields.includes('start') || !fields.includes('end')) return;

		this.start = fields.indexOf('start');
		this.end = fields.indexOf('end');
		this.style = fields.indexOf('style');
	}

	private add(name: string | undefined, span: Span) {
		if (!name) return;

		const family = name.toLowerCase();
		const uses = this.uses.get(family);

		if (!uses) {
			this.required.set(family, name);
			this.uses.set(family, [span]);

			return;
		}

		// In parts only the first use matters. Do not retain the timeline after a drop.
		if (this.partFiles) return;

		const previous = uses[uses.length - 1];

		if (previous?.start !== span.start || previous.end !== span.end) {
			uses.push(span);
		}
	}

	dialogue(line: string) {
		const count = Math.max(this.start, this.end, this.style) + 1;
		const fields = line.slice(line.indexOf(':') + 1).split(',', count);
		const from = fields[this.start], to = fields[this.end];

		if (!from || !to) return;

		const span = { start: milliseconds(from), end: milliseconds(to) };

		if (!Number.isFinite(span.start) || !(span.end > span.start)) return;

		this.use(fields[this.style], line, span);
	}

	part(events: readonly TrackEvent[]) {
		const before = this.uses.size;

		for (const { data, startMs, durationMs } of events) {
			const style = data.split(',', 3)[2];

			this.use(style, data, { start: startMs, end: startMs + durationMs });
		}

		if (!this.partFiles || this.uses.size === before)
			return undefined;

		return this.partFiles(this.names());
	}

	private use(field: string | undefined, line: string, span: Span) {
		const style = field?.trim().toLowerCase().replace(/^\*/u, '');
		const family = style && this.styles.get(style);

		this.add(family || this.styles.get('default'), span);

		for (const match of line.matchAll(/\\(fn|r)([^\\}]+)/gu)) {
			const name = match[2]?.trim();

			if (!name) continue;

			const override = match[1] === 'fn'
				? name.replace(/^@/u, '')
				: this.styles.get(name.toLowerCase());

			this.add(override, span);
		}
	}

	candidate(url: string, families: readonly string[]) {
		const names = this.families.get(url) ?? new Set<string>();

		for (const family of families) {
			names.add(family.toLowerCase());
		}

		this.families.set(url, names);
	}

	private priority(url: string) {
		const families = this.families.get(url);

		// Direct files have no timing metadata. Keep them ahead of prefetch.
		if (!families)
			return 0;

		let earliest = Infinity;

		for (const name of families) {
			const uses = this.uses.get(name);

			if (!uses) continue;

			for (const span of uses) {
				earliest = Math.min(earliest, due(span, this.position));

				if (earliest === -Infinity)
					return earliest;
			}
		}

		return earliest;
	}

	// The deferred files the position calls for now. Looked at once a second of playback.
	wake(): AssetRef[] {
		const second = Math.floor(this.position.fontTimeMs / 1000);
		const { plan } = this.position;

		if (!this.deferred.size || (this.checked?.second === second && this.checked.plan === plan))
			return [];

		this.checked = { second, plan };
		const due = [...this.deferred.values()].filter((ref) => this.priority(ref.url) < Infinity);

		due.forEach((ref) => this.deferred.delete(ref.url));

		return due;
	}

	// Parts arrive just ahead of playback and keep only the first use, so nothing waits there.
	private defer(refs: AssetRef[], pending: { index: number; rank: number }[]) {
		if (this.partFiles || pending.at(-1)?.rank !== Infinity)
			return false;

		for (const item of pending) {
			const ref = refs[item.index];

			if (ref) {
				this.deferred.set(ref.url, ref);
			}
		}

		return true;
	}

	// Reconsider only unclaimed slots. No seek can duplicate an in-flight request.
	slots(refs: AssetRef[]) {
		if (!this.families.size)
			return undefined;

		const pending = refs.map((ref, index) => ({
			url: ref.url,
			index,
			rank: 0,
		}));
		let at: number | undefined;
		let plan: readonly PlannedRange[] | undefined;

		return () => {
			if (at !== this.position.fontTimeMs || plan !== this.position.plan) {
				at = this.position.fontTimeMs;
				plan = this.position.plan;

				for (const item of pending) {
					item.rank = this.priority(item.url);
				}

				pending.sort((left, right) => right.rank - left.rank || right.index - left.index);
			}

			if (this.defer(refs, pending))
				return undefined;

			const index = pending.pop()?.index;

			this.deferred.delete(refs[index ?? -1]?.url ?? '');

			return index;
		};
	}
}
