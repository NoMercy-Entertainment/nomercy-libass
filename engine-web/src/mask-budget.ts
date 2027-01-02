import type { EngineContext } from './engine-context.js';
import type { Command, Reply } from './worker/protocol.js';
import type { RenderedFrame } from './contract.js';
import { nextBoundary } from './frame.js';
import { ENGINE_DEFAULTS, RendererError } from './options.js';

type Request = Extract<Command, { kind: 'render' }>;
type FrameId = Pick<RenderedFrame, 'token' | 'generation' | 'nextChangeAtMs'>;

export class MaskBudget {
	private token = -1;
	private step = 0;
	private changed = 0;

	private recover(ctx: EngineContext, base: FrameId, force: boolean) {
		if (this.token !== base.token) {
			this.token = base.token;
			this.step = 0;
		}

		const { previous, limits } = ctx;
		const now = performance.now();

		if (!this.step || now - this.changed < limits.stepUpWindowMs)
			return false;

		if (!force && previous &&
			nextBoundary(ctx.boundaries, previous.mediaTimeMs) === base.nextChangeAtMs)
			return false;

		this.changed = now;
		this.step--;

		return true;
	}

	private raster(input: Request, limits: EngineContext['limits']) {
		if (!this.step)
			return undefined;

		const { reducedSizePercent, minimumSizePercent } =
			limits.minimumSizePercent > 0 &&
			limits.minimumSizePercent < limits.reducedSizePercent &&
			limits.reducedSizePercent < 100
				? limits
				: ENGINE_DEFAULTS;
		const percent = this.step === 1
			? reducedSizePercent
			: minimumSizePercent;

		return {
			width: Math.max(1, Math.round(input.width * percent / 100)),
			height: Math.max(1, Math.round(input.height * percent / 100)),
		};
	}

	async draw(ctx: EngineContext, base: FrameId, input: Request) {
		const current = () => ctx.token === base.token && ctx.generation === base.generation;
		const recovered = this.recover(ctx, base, input.force);
		let retry = false;
		let told = false;

		while (current()) {
			const rasterSize = this.raster(input, ctx.limits);
			const reply = await ctx.bridge.send({
				...input,
				...rasterSize,
				force: input.force || retry || recovered,
			});

			if (!current())
				return undefined;

			told = this.tell(ctx, reply, told);

			if (!current())
				return undefined;

			if (!reply.overBudget)
				return { reply, rasterSize };

			ctx.collisions = undefined;

			if (this.step === 2)
				return this.stop(ctx);

			this.step++;
			this.changed = performance.now();
			retry = true;
		}

		return undefined;
	}

	// Once per picture, whether the masks are over the budget or libass left pieces out.
	private tell(ctx: EngineContext, reply: Reply, told: boolean): boolean {
		if (told || !(reply.overBudget || reply.piecesLeftOut))
			return told;

		ctx.handlers.diagnostic.forEach((fn) => fn({ code: 'memory/frame-over-cap' }));

		return true;
	}

	private stop(ctx: EngineContext): undefined {
		ctx.controller?.abort();
		ctx.release();
		ctx.installed = undefined;
		ctx.fontFiles.length = 0;
		ctx.canvasMode = {};
		ctx.bridge.close();
		ctx.transition('failed');
		ctx.report(new RendererError('libass:engine/out-of-memory'));

		return undefined;
	}
}
