import type { PresentationTime, RenderedFrame } from './contract.js';
import type { EngineContext } from './engine-context.js';
import type { Reply } from './worker/protocol.js';
import { frameSize, nextBoundary } from './frame.js';
import { MaskBudget } from './mask-budget.js';
import { RendererError } from './options.js';
import { canvasFrames } from './canvas-painter.js';

type Size = ReturnType<typeof frameSize>;
type FrameId = Pick<RenderedFrame, 'token' | 'generation' | 'nextChangeAtMs'>;

export class FrameRenderer {
	private readonly budget = new MaskBudget();
	private hiddenToken: number | undefined;
	private busy = false;
	private waiting: {
		run: () => void;
		skip: () => void;
		repaint: boolean;
	} | undefined;

	constructor(private readonly ctx: EngineContext) {}

	private hidden(base: FrameId) {
		if (this.ctx.surface && this.hiddenToken !== base.token) {
			this.hiddenToken = base.token;
			this.ctx.report(new RendererError('libass:surface/too-small'));
		}

		return {
			...base,
			kind: 'held',
			reason: 'surface-too-small',
		} as const satisfies RenderedFrame;
	}

	async render(time: PresentationTime, repaint: boolean): Promise<RenderedFrame> {
		const at = time.mediaTimeMs;
		const nextChangeAtMs = nextBoundary(this.ctx.boundaries, at);
		const base = {
			token: this.ctx.token,
			generation: this.ctx.generation,
			nextChangeAtMs,
		};

		if (this.ctx.recovering)
			return {
				...base,
				kind: 'held',
				reason: 'engine-restarting',
			};

		if (this.ctx.state !== 'ready')
			return { ...base, kind: 'empty' };

		const { surface, limits, previous, fps } = this.ctx;
		const size = surface && frameSize(surface);

		if (!size || !surface || Math.min(size.width, size.height) < limits.minSurfacePx)
			return this.hidden(base);

		this.hiddenToken = undefined;

		const force = repaint || this.ctx.dirty || previous?.discontinuity !== time.discontinuity;

		if (!force && previous?.mediaTimeMs === at)
			return { ...base, kind: 'unchanged' };

		if (!force && previous && fps && time.rate > 0 && at >= previous.mediaTimeMs &&
			at - previous.mediaTimeMs < (1000 / fps - limits.scheduleToleranceMs) * time.rate &&
			nextBoundary(this.ctx.boundaries, previous.mediaTimeMs) === nextChangeAtMs)
			return { ...base, kind: 'unchanged' };

		return this.draw(time, force, base, size, surface.sourceVideo);
	}

	private async draw(time: PresentationTime, force: boolean, base: FrameId, size: Size,
		source: import('./contract.js').Surface['sourceVideo']): Promise<RenderedFrame> {
		const command = this.command(time, force, size, source);
		let attempt;

		try {
			attempt = await this.budget.draw(this.ctx, base, command);
		} catch (error) {
			if (this.ctx.token !== base.token || this.ctx.generation !== base.generation)
				return { ...base, kind: 'unchanged' };

			// A rejected mask may already be the
			// worker's comparison frame, even though it never reached the player.
			this.ctx.dirty = true;
			throw error;
		}

		if (this.ctx.token !== base.token || this.ctx.generation !== base.generation)
			return { ...base, kind: 'unchanged' };

		if (!attempt)
			return { ...base, kind: 'empty' };

		const { reply, rasterSize } = attempt;

		this.ctx.previous = time;
		this.ctx.dirty = false;
		this.ctx.frames++;
		const next = time.prepareAtMs;

		if (!this.waiting && !this.ctx.fps && time.rate === 1 && next !== undefined &&
			next > time.mediaTimeMs && next - time.mediaTimeMs < 250) {
			this.prepare(next, base, rasterSize ?? size, command.convert);
		}

		return this.result(reply, base, next, rasterSize);
	}

	private command(time: PresentationTime, force: boolean, size: Size,
		source: import('./contract.js').Surface['sourceVideo']) {
		return {
			kind: 'render' as const,
			time: time.mediaTimeMs,
			...size,
			sourceWidth: source.width,
			sourceHeight: source.height,
			aspect: source.pixelAspect,
			convert: this.ctx.tv601 && source.matrix === 'bt709' && source.range === 'tv',
			scale: this.ctx.scale,
			limit: this.ctx.limits.maxFrameMaskBytes,
			force,
		};
	}

	private prepare(next: number, base: FrameId, size: Size, convert: boolean) {
		// Keep preparation under the worker watchdog. Only a real render
		// may consume masks, update stats or signal a change to the player.
		const { truncate, recycle } = this.ctx.canvasMode;
		const canvas = truncate === undefined
			? {}
			: {
					canvas: {
						...size,
						convert,
						truncate,
						limit: this.ctx.limits.maxFrameMaskBytes,
						...(recycle && { recycle }),
					},
				};

		delete this.ctx.canvasMode.recycle;

		void this.ctx.bridge.send({
			kind: 'prepare',
			time: next,
			...canvas,
		}).catch(() => {
			if (this.ctx.token === base.token && this.ctx.generation === base.generation) {
				this.ctx.dirty = true;
			}
		});
	}

	private result(reply: Reply, base: FrameId, next: number | undefined,
		rasterSize?: Size): RenderedFrame {
		if (!reply.images)
			return { ...base, kind: 'unchanged' };

		if (!reply.images.length)
			return { ...base, kind: 'empty' };

		delete this.ctx.canvasMode.truncate;

		if (next !== undefined || reply.canvas) {
			canvasFrames.set(reply.images, { mode: this.ctx.canvasMode, ...(reply.canvas &&
				{ pixels: reply.canvas }) });
		}

		return {
			...base,
			kind: 'frame',
			images: reply.images,
			...(rasterSize && { rasterSize }),
			waitingLines: 0,
		};
	}

	private finish = () => {
		const next = this.waiting;

		this.busy = false;
		this.waiting = undefined;
		next?.run();
	};

	private start(time: PresentationTime, repaint: boolean) {
		this.busy = true;
		const result = this.render(time, repaint);

		void result.then(this.finish, this.finish);

		return result;
	}

	request(time: PresentationTime, repaint = false) {
		const sample = { ...time, mediaTimeMs: Math.round(time.mediaTimeMs) };

		this.ctx.fontTimeMs = sample.mediaTimeMs;

		if (!this.busy)
			return this.start(sample, repaint);

		// Keep one waiting sample. Replacing it must not lose a pending full repaint.
		const { token, generation, boundaries } = this.ctx;
		const force = repaint || this.waiting?.repaint === true;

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
