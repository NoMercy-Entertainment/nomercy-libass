import { prepareCanvas, type CanvasPixels } from '../canvas-painter.js';
import { fallbackFamily } from '../fonts/fallback.js';
import { readFontFamilyNames } from '../fonts/font-names.js';
import { scaleAssFontSize } from '../fonts/style-scale.js';
import type { SubtitleImage } from '../contract.js';
import type { Command, Font } from './protocol.js';

import { masks, preparedMasks, type Prepared } from './masks.js';
import type { Module } from './module.js';

export type { Module } from './module.js';

export class Native {
	private script = '';
	private appliedScale = 1;
	private fontsChanged = false;
	private families: string[] = [];
	private library = 0;
	private renderer = 0;
	private track = 0;
	private changed = 0;
	private prepared: Prepared | undefined;

	constructor(private api: Module) {}

	private buffer(bytes: Uint8Array, use: (pointer: number) => void): void {
		const ptr = this.api._malloc(bytes.length + 1);

		if (!ptr)
			throw Error('Allocation failed');

		try {
			this.api.HEAPU8.set(bytes, ptr);
			this.api.HEAPU8[ptr + bytes.length] = 0;
			use(ptr);
		} finally {
			this.api._free(ptr);
		}
	}

	clear(): void {
		this.prepared = undefined;

		if (this.track) {
			this.api._ass_free_track(this.track);
		}

		if (this.renderer) {
			this.api._ass_renderer_done(this.renderer);
		}

		if (this.library) {
			this.api._ass_library_done(this.library);
		}

		if (this.changed) {
			this.api._free(this.changed);
		}

		this.track = this.library = this.renderer = this.changed = 0;
		this.families = [];
		this.script = '';
	}

	load(input: Extract<Command, { kind: 'load' }>): void {
		this.clear();
		const api = this.api;

		this.library = api._ass_library_init();

		if (!this.library)
			throw Error('No library');

		api._ass_set_extract_fonts?.(this.library, 1);

		for (const font of input.fonts) {
			this.register(font);
		}

		this.script = input.text;
		this.appliedScale = 1;
		this.parse(this.script);
		this.renderer = api._ass_renderer_init(this.library);
		this.changed = api._malloc(4);

		if (!this.renderer || !this.changed)
			throw Error('No renderer');

		this.refreshFonts();
		api._ass_set_cache_limits(this.renderer, input.glyphs, input.megabytes);
	}

	private register({ name, bytes }: Font): void {
		const buffer = bytes.buffer instanceof ArrayBuffer &&
			bytes.byteLength === bytes.buffer.byteLength
			? bytes.buffer
			: bytes.slice().buffer;

		this.families.push(...readFontFamilyNames(buffer));

		this.buffer(bytes, (ptr) =>
			this.api.ccall('ass_add_font', null,
				['number', 'string', 'number', 'number'], [this.library, name, ptr, bytes.length]));
	}

	addFont(font: Font): void {
		this.register(font);
		this.fontsChanged = true;
	}

	private refreshFonts(): void {
		this.fontsChanged = false;
		const fallback = fallbackFamily(this.script.slice(0, 65536), this.families);

		this.api.ccall('ass_set_fonts', null, ['number', 'string',
			'string', 'number', 'number', 'number'],
		[this.renderer, '/fonts/fallback.ttf', fallback, 0, 0, 1]);
	}

	private parse(text: string): void {
		const api = this.api;

		if (this.track) {
			api._ass_free_track(this.track);
		}

		this.track = 0;
		const script = new TextEncoder().encode(text);

		this.buffer(script, (ptr) => {
			this.track = api._ass_read_memory(this.library, ptr, script.length, 0);
		});

		if (!this.track)
			throw Error('Invalid script');
	}

	prepare(time: number, plan?: Extract<Command, { kind: 'prepare' }>['canvas']): void {
		if (!this.track || this.fontsChanged || this.prepared) return;

		// The list remains owned by libass until the next render. Do not
		// transfer pixels until the matching video sample arrives.
		const ms = Math.round(time);
		const head = this.api._ass_render_frame(this.renderer,
			this.track, BigInt(ms), this.changed);

		this.prepared = { time: ms, head };

		if (head && plan) {
			const view = new DataView(this.api.HEAPU8.buffer);

			if (!view.getInt32(this.changed, true)) return;

			const images = masks(view, head, plan.limit, plan.convert);
			const canvas = prepareCanvas(images, plan, plan.limit, plan.recycle);

			this.prepared.copied = {
				images,
				canvas,
				limit: plan.limit,
			};
		}
	}

	private configure(input: Extract<Command, { kind: 'render' }>) {
		const { api, renderer } = this;

		api._ass_set_frame_size(renderer, input.width, input.height);

		api._ass_set_storage_size(renderer, input.sourceWidth ||
		input.width, input.sourceHeight || input.height);

		api._ass_set_pixel_aspect?.(renderer, input.aspect);

		if (api._ass_set_font_scale) {
			api._ass_set_font_scale(renderer, input.scale);
		} else if (this.appliedScale !== input.scale) {
			this.parse(scaleAssFontSize(this.script, input.scale));
			this.appliedScale = input.scale;
		}
	}

	render(input: Extract<Command, { kind: 'render' }>,
		receive?: (pixels: CanvasPixels) => void): SubtitleImage[] | undefined {
		const { api, renderer } = this;

		if (!this.track)
			return [];

		const ready = this.prepared;

		this.prepared = undefined;

		// Changes to the surface, scale, track or discontinuity force a new
		// render. Never consult a prepared list across a font refresh.
		if (ready && !input.force && !this.fontsChanged && ready.time === Math.round(input.time)) {
			return preparedMasks(ready, input, api, this.changed, receive);
		}

		if (this.fontsChanged) {
			this.refreshFonts();
		}

		this.configure(input);
		const timestamp = BigInt(Math.round(input.time));
		const head = api._ass_render_frame(renderer, this.track, timestamp, this.changed);
		const view = new DataView(api.HEAPU8.buffer);

		// On a miss libass compares against the speculative picture, not
		// the one on screen. Send a complete replacement even for no change.
		if (!ready && !input.force && !view.getInt32(this.changed, true))
			return undefined;

		return masks(view, head, input.limit, input.convert);
	}
}
