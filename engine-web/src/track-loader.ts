import type { Font } from './worker/protocol.js';
import { FontOrder } from './fonts/font-order.js';
import { usesTv601 } from './subtitle-color.js';
import type { AssetRef, TrackInput } from './contract.js';
import type { EngineContext } from './engine-context.js';
import type { WorkerRecovery } from './worker-recovery.js';
import { RendererError } from './options.js';

type References = (order?: FontOrder) => Promise<AssetRef[]>;

function checkActive(signal: AbortSignal) {
	if (signal.aborted)
		throw new RendererError('libass:track/aborted');
}

export class TrackLoader {
	constructor(private readonly ctx: EngineContext, private readonly worker: WorkerRecovery) {}

	private async watchFonts(current: number, signal: AbortSignal,
		references: References, pending: boolean) {
		if (signal.aborted || current !== this.ctx.token) return;

		if (!pending)
			return this.attachFonts(current, signal, references);

		// This timer only reports a slow download. Drawing never waits on it.
		const timer = setTimeout(() => {
			if (current === this.ctx.token && this.ctx.state === 'ready') {
				this.ctx.report(new RendererError('libass:font/late'));
			}
		}, this.ctx.limits.maxFontWaitMs);
		const cancel = () => clearTimeout(timer);

		signal.addEventListener('abort', cancel, { once: true });

		try {
			await this.attachFonts(current, signal, references);
		} finally {
			cancel();
			signal.removeEventListener('abort', cancel);
		}
	}

	private notifyFonts(current: number) {
		this.ctx.handlers.fontsReady.forEach((fn) => fn(current));
	}

	private async attachFonts(current: number, signal: AbortSignal, references: References) {
		const order = new FontOrder(this.ctx);
		const refs = await references(order);

		if (signal.aborted || current !== this.ctx.token) return;

		refs.forEach((ref) => this.ctx.hold(ref.url));

		await this.ctx.assets.fonts(refs, signal, (font) =>
			this.installFont(current, signal, font), order);

		if (this.ctx.fonts || current !== this.ctx.token || signal.aborted) return;

		this.notifyFonts(current);
	}

	private async installFont(current: number, signal: AbortSignal, font: Font) {
		// A replacement worker only has the fonts sent in its load message.
		if (this.ctx.recovering) {
			await this.ctx.recovery;
		}

		if (signal.aborted || current !== this.ctx.token || !this.ctx.installed || this.ctx.state !== 'ready') return;

		this.ctx.installed.fonts.push(font);

		try {
			await this.ctx.bridge.send({ kind: 'font', font });
		} catch (error) {
			if (!(error instanceof RendererError) || error.code !== 'libass:engine/crashed')
				throw error;

			// The restart replays all registered faces, including this one.
			await this.ctx.recovery;

			if (this.ctx.state !== 'ready') return;
		}

		if (signal.aborted || current !== this.ctx.token || !this.ctx.installed) return;

		this.ctx.fonts++;
		this.ctx.invalidate();
		this.notifyFonts(current);
	}

	private checkLoad(signal?: AbortSignal) {
		if (this.ctx.state === 'closed')
			throw new RendererError('libass:engine/closed');

		if (this.ctx.disabled)
			throw new RendererError('libass:engine/crashed');

		if (signal?.aborted) {
			const error = new RendererError('libass:track/aborted');

			this.ctx.report(error);
			throw error;
		}
	}

	async loadTrack(track: TrackInput, signal?: AbortSignal) {
		this.checkLoad(signal);
		this.ctx.reset();
		const current = this.ctx.token;
		const local = new AbortController();

		this.ctx.controller = local;

		const abort = () => {
			local.abort();

			if (current === this.ctx.token) {
				this.ctx.bridge.close();
			}
		};

		signal?.addEventListener('abort', abort);
		this.ctx.transition('loading');

		try {
			// State listeners can synchronously clear, close or replace this load.
			checkActive(local.signal);

			return await this.open(track, current, local);
		} catch (cause) {
			const error = cause instanceof RendererError
				? cause
				: new RendererError('libass:track/invalid', cause);

			throw this.loadFailure(error, current, local);
		} finally {
			signal?.removeEventListener('abort', abort);
		}
	}

	private loadFailure(error: RendererError, current: number, local: AbortController) {
		if (current !== this.ctx.token) {
			error = new RendererError('libass:track/superseded');
		} else if (local.signal.aborted) {
			error = new RendererError('libass:track/aborted');
		}

		if (current === this.ctx.token) {
			this.ctx.transition(local.signal.aborted
				? 'idle'
				: 'failed');
		}

		local.abort();

		if (current === this.ctx.token) {
			this.ctx.release();
			this.ctx.recovering = false;
			this.ctx.installed = undefined;
		}

		if (!this.ctx.disabled) {
			this.ctx.report(error);
		}

		return error;
	}

	private holdAssets(track: TrackInput) {
		if (track.source.kind === 'url') {
			this.ctx.hold(track.source.url);
		}

		if (track.fonts?.manifestUrl) {
			this.ctx.hold(track.fonts.manifestUrl);
		}
	}

	private async open(track: TrackInput, current: number, local: AbortController) {
		this.holdAssets(track);
		const { text, references, pending } = await this.ctx.assets.start(track, local.signal);

		checkActive(local.signal);

		this.ctx.installed = {
			kind: 'load',
			text,
			fonts: [],
			glyphs: this.ctx.limits.glyphCacheMax,
			megabytes: this.ctx.limits.bitmapCacheMegabytes,
		};

		await this.worker.install(current, local.signal);

		checkActive(local.signal);

		this.ctx.tv601 = usesTv601(text);
		this.ctx.setTimeline(text);
		const result = {
			token: this.ctx.token,
			events: this.ctx.boundaries.length / 2,
			fontsNow: 0,
		};

		this.ctx.transition('ready');
		checkActive(local.signal);

		void this.watchFonts(current, local.signal, references, pending).catch((error) => {
			if (current === this.ctx.token && !local.signal.aborted) {
				this.ctx.report(error instanceof RendererError
					? error
					: new RendererError('libass:font/unreadable', error));
			}
		});

		return result;
	}
}
