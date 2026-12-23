import type { AssetRef, PlannedRange } from '../contract.js';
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
	private readonly families = new Map<string, Set<string>>();
	private start = 1;
	private end = 2;
	private style = 3;

	constructor(private readonly position: Position) {}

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
			this.uses.set(family, [span]);

			return;
		}

		const previous = uses.at(-1);

		if (previous?.start !== span.start || previous.end !== span.end) {
			uses.push(span);
		}
	}

	dialogue(line: string, overrides: readonly string[]) {
		const count = Math.max(this.start, this.end, this.style) + 1;
		const fields = line.slice(line.indexOf(':') + 1).split(',', count);
		const from = fields[this.start], to = fields[this.end];

		if (!from || !to) return;

		const span = { start: milliseconds(from), end: milliseconds(to) };

		if (!Number.isFinite(span.start) || !(span.end > span.start)) return;

		const style = fields[this.style]?.trim().toLowerCase().replace(/^\*/u, '');

		this.add((style && this.styles.get(style)) || this.styles.get('default'), span);

		for (const family of overrides) {
			this.add(family, span);
		}

		for (const reset of line.matchAll(/\\r([^\\}]+)/gu)) {
			const name = reset[1]?.trim().toLowerCase();

			if (name) {
				this.add(this.styles.get(name), span);
			}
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

			return pending.pop()?.index;
		};
	}
}
