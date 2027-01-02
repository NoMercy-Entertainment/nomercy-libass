import type { LibassEngineOptions, TrackRenderer } from './contract.js';
import { EngineContext, subscribe } from './engine-context.js';
import { FontOrder } from './fonts/font-order.js';
import { FrameRequests } from './frame-requests.js';
import { trackFeed } from './track-feed.js';
import { TrackLoader } from './track-loader.js';
import { WorkerRecovery } from './worker-recovery.js';
import { RendererError } from './options.js';

function surfaceSettings(ctx: EngineContext) {
	return {
		setSurface(value) {
			if (ctx.state === 'closed') return;

			const known = !ctx.surface || ctx.surface.sourceVideo.matrix;
			const notify = !value.sourceVideo.matrix && known;

			ctx.surface = value;
			ctx.invalidate();

			if (notify) {
				ctx.handlers.diagnostic.forEach((fn) => fn({ code: 'color/video-matrix-unknown' }));
			}
		},
		setFontScale(value) {
			if (ctx.state === 'closed') return;

			if (Number.isFinite(value) && value > 0 && value !== ctx.scale) {
				ctx.scale = value;
				ctx.invalidate();
			}
		},
	} as const satisfies Pick<TrackRenderer, 'setSurface' | 'setFontScale'>;
}

function scheduling(ctx: EngineContext) {
	return {
		setTargetFps(value) {
			if (ctx.state === 'closed') return;

			ctx.fps = value !== undefined && Number.isFinite(value) && value > 0
				? value
				: undefined;

			if (value !== undefined && ctx.fps === undefined) {
				ctx.handlers.diagnostic.forEach((fn) => fn({ code: 'libass:ctx.fps/invalid' }));
			}

			ctx.invalidate();
		},
		setPlan(ranges) {
			if (ctx.state === 'closed') return;

			if (ranges !== ctx.plan) {
				ctx.plan = ranges.slice();
				ctx.invalidate();
				ctx.moved?.();
			}
		},
	} as const satisfies Pick<TrackRenderer, 'setTargetFps' | 'setPlan'>;
}

function lifecycle(ctx: EngineContext) {
	const inspections = new Set<AbortController>();

	return {
		async clearTrack() {
			if (ctx.state === 'closed' || ctx.state === 'idle') return;

			ctx.reset();
			ctx.transition('idle');
			ctx.bridge.close();
		},
		async fontsFor(track) {
			if (ctx.state === 'closed')
				throw new RendererError('libass:engine/closed');

			const inspection = new AbortController();

			inspections.add(inspection);

			try {
				const { references } = await ctx.assets.start(track, inspection.signal);

				return await references(track.source.kind === 'header'
					? undefined
					: new FontOrder(ctx, 'inspect'));
			} finally {
				inspections.delete(inspection);
			}
		},
		close: shutdown(ctx, inspections),
	} as const satisfies Pick<TrackRenderer, 'close' | 'fontsFor' | 'clearTrack'>;
}

function shutdown(ctx: EngineContext, inspections: Set<AbortController>) {
	let closing: Promise<void> | undefined;

	return () => {
		if (closing)
			return closing;

		closing = Promise.resolve().then(() => ctx.releaseOwner());

		for (const inspection of inspections) {
			inspection.abort();
		}

		inspections.clear();
		ctx.reset();
		ctx.bridge.close();
		ctx.transition('closed');

		for (const set of Object.values(ctx.handlers)) {
			set.clear();
		}

		return closing;
	};
}

export function createLibassEngine(options: LibassEngineOptions = {}): Promise<TrackRenderer> {
	const ctx = new EngineContext(options, () =>
		worker.crashed());
	const worker = new WorkerRecovery(ctx);
	const output = new FrameRequests(ctx);
	const loader = new TrackLoader(ctx, worker);

	const renderer = {
		...lifecycle(ctx),
		...surfaceSettings(ctx),
		...scheduling(ctx),
		...trackFeed(ctx),
		loadTrack: (track, signal) => loader.loadTrack(track, signal),
		render: (time, repaint) => output.request(time, repaint),
		state: () => ctx.state,
		stats: () => ({
			token: ctx.token,
			generation: ctx.generation,
			frames: ctx.frames,
			fonts: ctx.fontFiles.length,
			fontFiles: ctx.fontFiles.slice(),
			selectedFaces: [...ctx.faces.values()],
		}),
		clearMemory: () => ctx.clearMemory(),
		on(event, handler) {
			return subscribe(ctx.handlers, event, handler);
		},
	} as const satisfies TrackRenderer;

	return Promise.resolve(renderer);
}
