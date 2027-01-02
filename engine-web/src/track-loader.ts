import type { Font, MissingCharacter } from './worker/protocol.js';
import { FontOrder } from './fonts/font-order.js';
import { chineseLetter, ScriptFonts, scriptFontUrl, type ScriptFont } from './fonts/script-fonts.js';
import { usesTv601 } from './subtitle-color.js';
import type { AssetRef, TrackEvent, TrackInput } from './contract.js';
import { checkHeader, HeldEvents } from './event-track.js';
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
		const order = new FontOrder(this.ctx, 'play');
		const refs = await references(order);

		if (signal.aborted || current !== this.ctx.token) return;

		const batch = this.ctx.assets.batch();
		const install = (font: Font) => this.installFont(current, signal, font);

		const download = (files: AssetRef[]) => {
			files.forEach((ref) => this.ctx.hold(ref.url));

			return this.ctx.assets.fonts(files, signal, install, order, batch);
		};

		await download(refs);

		if (current !== this.ctx.token || signal.aborted) return;

		this.fetchLater(order, download, current, signal);

		if (this.ctx.fontFiles.length) return;

		this.notifyFonts(current);
	}

	// Fonts of later parts, and fonts that were not due yet, load one run after another.
	private fetchLater(order: FontOrder, download: (files: AssetRef[]) => Promise<Font[]>,
		current: number, signal: AbortSignal) {
		const failed = this.fontFailure(current, signal);
		let pending = Promise.resolve();

		const queue = (files: () => AssetRef[]) => {
			pending = pending.then(async () => {
				if (signal.aborted) return;

				await download(files());
			}).catch(failed);
		};

		if (order.partFiles) {
			this.ctx.added = (events) =>
				queue(() => (order.part(events) ?? []).map((url) => ({ kind: 'font', url })));

			return;
		}

		this.ctx.moved = () => {
			const files = order.wake();

			if (files.length) {
				queue(() => files);
			}
		};

		// The position may have moved while the first run was on its way.
		this.ctx.moved();
	}

	private async installFont(current: number, signal: AbortSignal, font: Font) {
		// A replacement worker only has the fonts sent in its load message.
		if (this.ctx.recovering) {
			await this.ctx.recovery;
		}

		if (signal.aborted || current !== this.ctx.token || !this.ctx.installed || this.ctx.state !== 'ready') return;

		this.ctx.installed.fonts.push(font);
		// libass looks every face up again once a font arrives.
		this.ctx.faces.clear();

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

		this.ctx.fontFiles.push(font.name);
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
		const parts = track.source.kind === 'header';

		this.describe(text, parts);

		await this.worker.install(current, local.signal);

		checkActive(local.signal);

		this.ctx.tv601 = usesTv601(text);
		this.ctx.setTimeline(text);

		this.ctx.held = parts
			? new HeldEvents()
			: undefined;

		const result = {
			token: this.ctx.token,
			events: this.ctx.boundaries.length / 2,
			fontsNow: 0,
		};

		this.ctx.transition('ready');
		checkActive(local.signal);

		const failed = this.fontFailure(current, local.signal);
		const own = this.watchFonts(current, local.signal, references, pending).catch(failed);

		this.findLetters(current, local.signal, own, { text, language: track.language });

		return result;
	}

	private describe(text: string, parts: boolean) {
		if (parts) {
			checkHeader(text);
		}

		this.ctx.installed = {
			kind: 'load',
			text,
			fonts: [],
			glyphs: this.ctx.limits.glyphCacheMax,
			megabytes: this.ctx.limits.bitmapCacheMegabytes,
			...(parts && { events: [] }),
		};
	}

	private fontFailure(current: number, signal: AbortSignal) {
		return (error: Error) => {
			if (current !== this.ctx.token || signal.aborted) return;

			this.ctx.report(error instanceof RendererError
				? error
				: new RendererError('libass:font/unreadable', error));
		};
	}

	private async shippedFont(current: number, signal: AbortSignal, name: ScriptFont) {
		if (current !== this.ctx.token)
			return false;

		const url = scriptFontUrl(name);

		this.ctx.hold(url);
		const [font] = await this.ctx.assets.fonts([{ url, kind: 'font' }], signal);

		if (font) {
			await this.installFont(current, signal, font);
		}

		return Boolean(font);
	}

	// A letter no font can draw brings in the shipped font for its script. Reports that
	// arrive while the track's own fonts are on their way wait: one of those may hold it.
	private findLetters(current: number, signal: AbortSignal, own: Promise<void>,
		{ text, language }: { text: string; language: string | undefined }) {
		const fonts = new ScriptFonts(
			(name) => this.shippedFont(current, signal, name),
			(missing) => this.ctx.report(new RendererError('libass:font/missing-character',
				{ ...missing, timeMs: this.ctx.fontTimeMs })),
			language,
		);
		const failed = this.fontFailure(current, signal);
		const miss = (letter: MissingCharacter) => void fonts.miss(letter).catch(failed);
		const release = this.holdReports(miss);

		const chinese = (written: string) => {
			const letter = chineseLetter(written, language);

			if (letter) {
				miss(letter);
			}
		};

		void own.then(() => {
			if (current !== this.ctx.token) return;

			this.followParts(text, chinese);
			release();
		});
	}

	private followParts(text: string, chinese: (written: string) => void) {
		const lines = (events: readonly TrackEvent[]) =>
			events.map((event) => event.data).join('\n');

		const early = this.ctx.held?.all();
		const select = this.ctx.added;

		if (early) {
			select?.(early);
		}

		chinese(early
			? text + lines(early)
			: text);

		this.ctx.added = (events) => {
			select?.(events);
			chinese(lines(events));
		};
	}

	// Keeps what libass reports as missing until the returned release runs.
	private holdReports(miss: (letter: MissingCharacter) => void) {
		const held: MissingCharacter[] = [];
		let holding = true;

		this.ctx.missing = (letters) => {
			if (holding) {
				held.push(...letters);

				return;
			}

			letters.forEach(miss);
		};

		return () => {
			holding = false;

			// A font that arrived redraws the line, and libass reports again what it still lacks.
			if (!this.ctx.fontFiles.length) {
				held.forEach(miss);
			}
		};
	}
}
