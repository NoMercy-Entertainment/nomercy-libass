import type { PresentationTime, RenderedFrame } from './contract.js';
import type { EngineContext } from './engine-context.js';
import { nextBoundary } from './frame.js';
import { FrameRenderer } from './frame-renderer.js';

export class FrameRequests {
	private readonly renderer: FrameRenderer;
	private busy = false;
	private paused = false;
	private waiting: {
		run: () => void;
		skip: () => void;
		repaint: boolean;
	} | undefined;

	constructor(private readonly ctx: EngineContext) {
		this.renderer = new FrameRenderer(ctx, () =>
			!this.waiting);
	}

	private finish = () => {
		const next = this.waiting;

		this.busy = false;
		this.waiting = undefined;
		next?.run();
	};

	private start(time: PresentationTime, repaint: boolean) {
		this.busy = true;
		const result = this.renderer.render(time, repaint);

		void result.then(this.finish, this.finish);

		return result;
	}

	request(time: PresentationTime, repaint = false) {
		const sample = { ...time, mediaTimeMs: Math.round(time.mediaTimeMs) };

		// A paused request may be coalesced before it ever reaches the worker.
		const resumed = this.paused && sample.rate > 0;
		const force = repaint || resumed || this.waiting?.repaint === true;

		this.paused = sample.rate === 0;
		this.ctx.fontTimeMs = sample.mediaTimeMs;
		this.ctx.moved?.();

		if (!this.busy)
			return this.start(sample, force);

		// Keep one waiting sample. Replacing it must not lose a pending full repaint.
		const { token, generation, boundaries } = this.ctx;

		this.waiting?.skip();

		return new Promise<RenderedFrame>((resolve) => {
			const skip = () => resolve({
				token,
				generation,
				nextChangeAtMs: nextBoundary(boundaries, sample.mediaTimeMs),
				kind: 'unchanged',
			});

			const run = () => {
				if (this.ctx.token !== token || this.ctx.generation !== generation)
					return skip();

				resolve(this.start(sample, force));
			};

			this.waiting = {
				run,
				skip,
				repaint: force,
			};
		});
	}
}
