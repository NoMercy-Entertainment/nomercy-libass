import type { Command, TrackChange } from './protocol.js';
import type { TrackEvent } from '../contract.js';
import { HeldEvents } from '../event-track.js';
import type { Module } from './module.js';
import { masks } from './masks.js';
import { withoutTinyPlayRes } from './play-res.js';
import { scaleAssFontSize } from '../fonts/style-scale.js';

export type Request = Extract<Command, { kind: 'render' }>;

export type Settings = Pick<Extract<Command, { kind: 'load' }>,
	'text' | 'glyphs' | 'megabytes' | 'events'>;

export function buffer(api: Module, bytes: Uint8Array, use: (pointer: number) => void): void {
	const ptr = api._malloc(bytes.length + 1);

	if (!ptr)
		throw Error('Allocation failed');

	try {
		api.HEAPU8.set(bytes, ptr);
		api.HEAPU8[ptr + bytes.length] = 0;
		use(ptr);
	} finally {
		api._free(ptr);
	}
}

// A track owns its collision history. A renderer compares against its own last draw.
export class AssTrack {
	private renderer = 0;
	private track = 0;
	private changed = 0;
	private appliedScale = 1;
	private readonly script: string;
	// Only a track in parts holds its lines: a font size change can ask to open it again.
	private readonly held: HeldEvents | undefined;

	constructor(private api: Module, private library: number, { text, events }: Settings) {
		this.script = text;

		if (events) {
			this.held = new HeldEvents();
			this.held.add(events);
		}
	}

	open(settings: Settings, fallback: string) {
		this.parse(this.script);
		this.renderer = this.api._ass_renderer_init(this.library);
		this.changed = this.api._malloc(4);

		if (!this.renderer || !this.changed)
			throw Error('No renderer');

		this.refresh(fallback);
		this.api._ass_set_cache_limits(this.renderer, settings.glyphs, settings.megabytes);
	}

	refresh(fallback: string) {
		this.api.ccall('ass_set_fonts', null, ['number', 'string',
			'string', 'number', 'number', 'number'],
		[this.renderer, '/fonts/fallback.ttf', fallback, 0, 0, 1]);
	}

	clear() {
		if (this.track) {
			this.api._ass_free_track(this.track);
		}

		if (this.renderer) {
			this.api._ass_renderer_done(this.renderer);
		}

		if (this.changed) {
			this.api._free(this.changed);
		}

		this.track = this.renderer = this.changed = 0;
	}

	private parse(text: string): void {
		const api = this.api;

		if (this.track) {
			api._ass_free_track(this.track);
		}

		this.track = 0;
		const script = new TextEncoder().encode(withoutTinyPlayRes(text));

		buffer(api, script, (ptr) => {
			if (!this.held) {
				this.track = api._ass_read_memory(this.library, ptr, script.length, 0);

				return;
			}

			this.track = api._ass_new_track(this.library);

			if (this.track) {
				api._ass_process_codec_private(this.track, ptr, script.length);
			}
		});

		if (!this.track)
			throw Error('Invalid script');

		if (this.held) {
			this.feed(this.held.all());
		}
	}

	// libass skips a number it already has and copies the data.
	private feed(events: readonly TrackEvent[]) {
		for (const { data, startMs, durationMs } of events) {
			const bytes = new TextEncoder().encode(data);

			buffer(this.api, bytes, (ptr) =>
				this.api._ass_process_chunk(this.track, ptr, bytes.length,
					BigInt(startMs), BigInt(durationMs)));
		}
	}

	change(change: TrackChange) {
		if (!this.held)
			throw Error('Not a track in parts');

		if (change.kind === 'add-events') {
			this.held.add(change.events);
			this.feed(change.events);
		} else if (change.kind === 'drop-events') {
			this.held.dropBefore(change.positionMs);
			this.api._ass_prune_events(this.track, BigInt(change.positionMs));
		} else {
			this.held.clear();
			this.api._ass_flush_events(this.track);
		}
	}

	// Negative margins tell libass how much of the picture lies outside the frame.
	private crop({ width, height, zoomX, zoomY }: Request) {
		const { api, renderer } = this;
		const vertical = Math.min(0, Math.round(height * (1 - zoomY) / 2));
		const horizontal = Math.min(0, Math.round(width * (1 - zoomX) / 2));

		api._ass_set_margins?.(renderer, vertical, vertical, horizontal, horizontal);
		api._ass_set_use_margins?.(renderer, Number(vertical < 0 || horizontal < 0));
	}

	private configure(input: Request) {
		const { api, renderer } = this;

		api._ass_set_frame_size(renderer, input.width, input.height);

		api._ass_set_storage_size(renderer, input.sourceWidth ||
		input.width, input.sourceHeight || input.height);

		api._ass_set_pixel_aspect?.(renderer, input.aspect);
		this.crop(input);

		if (api._ass_set_font_scale) {
			api._ass_set_font_scale(renderer, input.scale);
		} else if (this.appliedScale !== input.scale) {
			this.parse(scaleAssFontSize(this.script, input.scale));
			this.appliedScale = input.scale;
		}
	}

	draw(input: Request, force: boolean) {
		this.configure(input);
		const timestamp = BigInt(Math.round(input.time));
		const head = this.api._ass_render_frame(this.renderer, this.track, timestamp, this.changed);
		const view = new DataView(this.api.HEAPU8.buffer);

		if (!force && !view.getInt32(this.changed, true))
			return undefined;

		return masks(view, head, input.limit, input.convert);
	}
}
