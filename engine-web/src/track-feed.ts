import type { TrackRenderer } from './contract.js';
import type { EngineContext } from './engine-context.js';
import type { Command } from './worker/protocol.js';
import { checkEvents, checkPosition, type HeldEvents } from './event-track.js';
import { RendererError } from './options.js';

function openFeed(ctx: EngineContext): HeldEvents {
	if (ctx.state === 'closed') {
		throw RendererError.refused('libass:engine/closed', { reason: 'engine-closed' });
	}

	if (!ctx.held || !ctx.installed) {
		throw RendererError.refused('libass:track/not-open', { reason: 'no-header-track' });
	}

	return ctx.held;
}

// The worker that replaces a crashed one gets the held lines with its load.
async function deliver(ctx: EngineContext, command: Command) {
	const { token } = ctx;

	if (ctx.recovering) {
		await ctx.recovery;
	}

	if (token !== ctx.token || ctx.state !== 'ready') return;

	try {
		await ctx.bridge.send(command);
	} catch (error) {
		if (!(error instanceof RendererError))
			throw new RendererError('libass:track/invalid', error);

		if (error.code !== 'libass:engine/crashed')
			throw error;

		await ctx.recovery;
	}
}

// Every picture drawn before this change is stale, so the next render is a full one.
function publish(ctx: EngineContext, held: HeldEvents, command: Command) {
	if (ctx.installed) {
		ctx.installed.events = held.all();
	}

	ctx.boundaries = held.boundaries();
	ctx.invalidate();

	return deliver(ctx, command);
}

export function trackFeed(ctx: EngineContext) {
	return {
		async addEvents(events) {
			const held = openFeed(ctx);

			checkEvents(events);
			const accepted = held.add(events);

			await publish(ctx, held, { kind: 'add-events', events: [...events] });

			if (held === ctx.held) {
				ctx.added?.(accepted);
			}
		},
		async dropEventsBefore(positionMs) {
			const held = openFeed(ctx);

			checkPosition(positionMs);
			held.dropBefore(positionMs);
			await publish(ctx, held, { kind: 'drop-events', positionMs });
		},
		async clearEvents() {
			const held = openFeed(ctx);

			held.clear();
			await publish(ctx, held, { kind: 'clear-events' });
		},
	} as const satisfies Pick<TrackRenderer, 'addEvents' | 'dropEventsBefore' | 'clearEvents'>;
}
