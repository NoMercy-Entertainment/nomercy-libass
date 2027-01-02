import { prepareCanvas, type CanvasPixels } from '../canvas-painter.js';
import { fallbackFamily } from '../fonts/fallback.js';
import { readFontFamilyNames } from '../fonts/font-names.js';
import type { SubtitleImage } from '../contract.js';
import type { Command, Font, TrackChange } from './protocol.js';
import { AssTrack, buffer, type Request, type Settings } from './ass-track.js';
import { digest, matches, type AheadFrame } from './ahead-frame.js';
import { FrameLimitError } from './masks.js';
import type { Module } from './module.js';

export type { Module } from './module.js';

export class Native {
	private fontsChanged = false;
	private families: string[] = [];
	private library = 0;
	private settings: Settings | undefined;
	private live: AssTrack | undefined;
	private ahead: AssTrack | undefined;
	private previous: Request | undefined;
	private prepared: AheadFrame | undefined;
	private displayed: string | undefined;
	private fromAhead = false;
	private pressure = false;

	constructor(private api: Module) {}

	private dropAhead() {
		this.prepared = undefined;
		this.ahead?.clear();
		this.ahead = undefined;
	}

	clear(): void {
		this.dropAhead();
		this.live?.clear();
		this.live = undefined;

		if (this.library) {
			this.api._ass_library_done(this.library);
		}

		this.library = 0;
		this.settings = this.previous = this.displayed = undefined;
		this.fontsChanged = this.fromAhead = this.pressure = false;
		this.families = [];
	}

	load(input: Extract<Command, { kind: 'load' }>): void {
		this.clear();
		this.library = this.api._ass_library_init();

		if (!this.library)
			throw Error('No library');

		try {
			this.api._ass_set_extract_fonts?.(this.library, 1);

			for (const font of input.fonts) {
				this.register(font);
			}

			const { text, glyphs, megabytes, events } = input;

			this.settings = {
				text,
				glyphs,
				megabytes,
				...(events && { events }),
			};

			this.live = this.open(this.settings);
			this.api._ass_set_extract_fonts?.(this.library, 0);
		} catch (error) {
			this.clear();
			throw error;
		}
	}

	private open(settings: Settings) {
		const track = new AssTrack(this.api, this.library, settings);

		try {
			track.open(settings, this.fallback(settings));

			return track;
		} catch (error) {
			track.clear();
			throw error;
		}
	}

	private fallback(settings: Settings) {
		return fallbackFamily(settings.text.slice(0, 65536), this.families);
	}

	private register({ name, bytes }: Font): void {
		const data = bytes.buffer instanceof ArrayBuffer &&
			bytes.byteLength === bytes.buffer.byteLength
			? bytes.buffer
			: bytes.slice().buffer;

		this.families.push(...readFontFamilyNames(data));

		buffer(this.api, bytes, (ptr) =>
			this.api.ccall('ass_add_font', null,
				['number', 'string', 'number', 'number'], [this.library, name, ptr, bytes.length]));
	}

	addFont(font: Font): void {
		this.dropAhead();
		this.register(font);
		this.fontsChanged = true;
	}

	// The next draw is compared with nothing: what was drawn or prepared is stale.
	change(change: TrackChange): void {
		this.dropAhead();
		this.displayed = undefined;
		this.live?.change(change);
	}

	prepare(time: number, plan?: Extract<Command, { kind: 'prepare' }>['canvas']): void {
		if (!this.previous || !this.settings || this.fontsChanged ||
			this.prepared || this.pressure) return;

		try {
			this.ahead ??= this.open(this.settings);
			const request = {
				...this.previous,
				time: Math.round(time),
				limit: plan?.limit ?? this.previous.limit,
			};
			const images = this.ahead.draw(request, true);

			if (!images) return;

			const canvas = plan && images.length && plan.convert === request.convert
				? prepareCanvas(images, plan, plan.limit, plan.recycle)
				: undefined;

			this.prepared = {
				request,
				images,
				canvas,
			};
		} catch {
			// Preparation is optional.
			this.refusePreparation();
		}
	}

	// No more prepared pictures, and so no more allocation for them, on this track.
	refusePreparation(): void {
		this.dropAhead();
		this.pressure = true;
	}

	private current(input: Request, ready: AheadFrame | undefined) {
		if (!this.live || !this.settings)
			return [];

		const force = input.force || this.fontsChanged || this.fromAhead || !!ready;

		if (this.fontsChanged) {
			this.live.refresh(this.fallback(this.settings));
			this.fontsChanged = false;
		}

		this.fromAhead = false;

		try {
			return this.live.draw(input, force);
		} catch (error) {
			if (error instanceof FrameLimitError) {
				this.pressure = true;
				this.dropAhead();
			}

			throw error;
		}
	}

	render(input: Request, receive?: (pixels: CanvasPixels) => void): SubtitleImage[] | undefined {
		const ready = this.prepared;

		this.prepared = undefined;
		this.previous = input;
		const hit = ready && matches(ready.request, input);
		const images = hit
			? ready.images
			: this.current(input, ready);

		if (!images) return;

		if (input.ahead || this.ahead || this.displayed !== undefined) {
			const key = digest(images);
			const same = this.displayed === key;

			this.displayed = key;
			this.fromAhead = !!hit;

			if (!input.force && same) return;
		}

		if (hit && ready.canvas) {
			receive?.(ready.canvas);
		}

		return images;
	}
}
