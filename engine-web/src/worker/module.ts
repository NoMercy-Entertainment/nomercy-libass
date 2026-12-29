export interface Module {
	HEAPU8: Uint8Array;
	FS: { writeFile(path: string, data: Uint8Array): void };
	_malloc(size: number): number;
	_free(pointer: number): void;
	_ass_library_init(): number;
	_ass_library_done(library: number): void;
	_ass_renderer_init(library: number): number;
	_ass_renderer_done(renderer: number): void;
	_ass_free_track(track: number): void;
	_ass_read_memory(library: number, data: number, size: number, encoding: number): number;
	_ass_new_track(library: number): number;
	_ass_process_codec_private(track: number, data: number, size: number): void;
	_ass_process_chunk(track: number, data: number, size: number,
		start: bigint, duration: bigint): void;
	_ass_prune_events(track: number, deadline: bigint): void;
	_ass_flush_events(track: number): void;
	_ass_set_extract_fonts?(library: number, enabled: number): void;
	_ass_set_cache_limits(renderer: number, glyphs: number, mb: number): void;
	_ass_set_frame_size(renderer: number, width: number, height: number): void;
	_ass_set_storage_size(renderer: number, width: number, height: number): void;
	_ass_set_pixel_aspect?(renderer: number, aspect: number): void;
	_ass_set_margins?(renderer: number, top: number, bottom: number,
		left: number, right: number): void;
	_ass_set_use_margins?(renderer: number, use: number): void;
	_ass_set_font_scale?(renderer: number, scale: number): void;
	_ass_render_frame(renderer: number, track: number, time: bigint, changed: number): number;
	ccall(name: string, result: null, types: string[], args: (string | number)[]): void;
}
