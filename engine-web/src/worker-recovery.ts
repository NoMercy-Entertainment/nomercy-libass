import type { EngineContext } from './engine-context.js';
import { RendererError } from './options.js';

export class WorkerRecovery {
	private restarts: number[] = [];

	constructor(private readonly ctx: EngineContext) {}

	crashed() {
		// When loading, the rejected request drives recovery inside install().
		if (this.ctx.state !== 'ready' || !this.ctx.installed || !this.ctx.controller) return;

		this.ctx.invalidate();

		const { token, controller } = this.ctx;

		this.ctx.recovery = this.install(token, controller.signal, true).catch(() => {
			// The final failed attempt was reported by install().
		});
	}

	private recordCrash(wasReady: boolean) {
		const now = performance.now();
		const { restartWindowMs } = this.ctx.limits;

		this.restarts = this.restarts.filter((time) => now - time < restartWindowMs);
		this.ctx.disabled = this.restarts.length >= this.ctx.limits.maxRestarts;
		this.ctx.recovering = !this.ctx.disabled;
		this.ctx.transition('failed');
		const error = new RendererError('libass:engine/crashed');

		this.ctx.report(error);

		if (this.ctx.disabled) {
			// A crash during load is cleaned up by TrackLoader.loadFailure.
			if (wasReady) {
				this.discardTrack();
			}

			throw error;
		}

		this.restarts.push(now);
	}

	private discardTrack() {
		this.ctx.controller?.abort();
		this.ctx.release();
		this.ctx.installed = undefined;
		this.ctx.fontFiles.length = 0;
	}

	private stopRecovery(error: ErrorOptions['cause'], wasReady: boolean) {
		this.ctx.recovering = false;

		if (!wasReady) return;

		this.discardTrack();

		this.ctx.report(error instanceof RendererError
			? error
			: new RendererError('libass:engine/crashed', error));
	}

	async install(current: number, signal: AbortSignal, retry = false) {
		const wasReady = retry;

		while (current === this.ctx.token && this.ctx.installed && !signal.aborted) {
			if (retry) {
				this.recordCrash(wasReady);

				if (current !== this.ctx.token || signal.aborted) break;
			}

			try {
				await this.ctx.bridge.send(this.ctx.installed);

				if (current !== this.ctx.token || signal.aborted) break;

				this.ctx.recovering = false;

				if (wasReady) {
					this.ctx.transition('ready');
				}

				return;
			} catch (error) {
				if (current !== this.ctx.token || signal.aborted) break;

				if (!(error instanceof RendererError) || error.code !== 'libass:engine/crashed') {
					this.stopRecovery(error, wasReady);
					throw error;
				}

				retry = true;
			}
		}

		throw new RendererError('libass:track/aborted');
	}
}
