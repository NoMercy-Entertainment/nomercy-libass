import { prepareCanvas, type CanvasPixels } from '../canvas-painter.js';
import { fallbackFamily } from '../fonts/fallback.js';
import { readFontFamilyNames } from '../fonts/font-names.js';
import { scaleAssFontSize } from '../fonts/style-scale.js';
import type { SubtitleImage } from '../contract.js';
import type { Command, Font } from './protocol.js';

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
  _ass_set_extract_fonts?(library: number, enabled: number): void;
  _ass_set_cache_limits(renderer: number, glyphs: number, mb: number): void;
  _ass_set_frame_size(renderer: number, width: number, height: number): void;
  _ass_set_storage_size(renderer: number, width: number, height: number): void;
  _ass_set_pixel_aspect?(renderer: number, aspect: number): void;
  _ass_set_font_scale?(renderer: number, scale: number): void;
  _ass_render_frame(renderer: number, track: number, time: bigint, changed: number): number;
  ccall(name: string, result: null, types: string[], args: (string | number)[]): void;
}

export class Native {
  private script = '';
  private appliedScale = 1;
  private fontsChanged = false;
  private families: string[] = [];
  private library = 0;
  private renderer = 0;
  private track = 0;
  private changed = 0;
  private prepared: {
    time: number;
    head: number;
    copied?: { images: SubtitleImage[]; canvas: CanvasPixels | undefined; limit: number };
  } | undefined;

  constructor(private api: Module) {}

  private buffer(bytes: Uint8Array, use: (pointer: number) => void): void {
    const ptr = this.api._malloc(bytes.length + 1);
    if (!ptr) throw Error('Allocation failed');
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
    if (this.track) this.api._ass_free_track(this.track);
    if (this.renderer) this.api._ass_renderer_done(this.renderer);
    if (this.library) this.api._ass_library_done(this.library);
    if (this.changed) this.api._free(this.changed);
    this.track = this.library = this.renderer = this.changed = 0;
    this.families = [];
    this.script = '';
  }

  load(input: Extract<Command, { kind: 'load' }>): void {
    this.clear();
    const api = this.api;
    this.library = api._ass_library_init();
    if (!this.library) throw Error('No library');
    api._ass_set_extract_fonts?.(this.library, 1);
    for (const font of input.fonts) this.register(font);
    this.script = input.text;
    this.appliedScale = 1;
    this.parse(this.script);
    this.renderer = api._ass_renderer_init(this.library);
    this.changed = api._malloc(4);
    if (!this.renderer || !this.changed) throw Error('No renderer');
    this.refreshFonts();
    api._ass_set_cache_limits(this.renderer, input.glyphs, input.megabytes);
  }

  private register({ name, bytes }: Font): void {
    const buffer = bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer : bytes.slice().buffer;
    this.families.push(...readFontFamilyNames(buffer));
    this.buffer(bytes, ptr => this.api.ccall('ass_add_font', null,
      ['number', 'string', 'number', 'number'], [this.library, name, ptr, bytes.length]));
  }

  addFont(font: Font): void {
    this.register(font);
    this.fontsChanged = true;
  }

  private refreshFonts(): void {
    this.fontsChanged = false;
    const fallback = fallbackFamily(this.script.slice(0, 65536), this.families);
    this.api.ccall('ass_set_fonts', null, ['number', 'string', 'string', 'number', 'number', 'number'],
      [this.renderer, '/fonts/fallback.ttf', fallback, 0, 0, 1]);
  }

  private parse(text: string): void {
    const api = this.api;
    if (this.track) api._ass_free_track(this.track);
    this.track = 0;
    const script = new TextEncoder().encode(text);
    this.buffer(script, ptr => {
      this.track = api._ass_read_memory(this.library, ptr, script.length, 0);
    });
    if (!this.track) throw Error('Invalid script');
  }

  prepare(time: number, plan?: Extract<Command, { kind: 'prepare' }>['canvas']): void {
    if (!this.track || this.fontsChanged || this.prepared) return;
    // The list remains owned by libass until the next render. Do not
    // transfer pixels until the matching video sample arrives.
    const ms = Math.round(time);
    const head = this.api._ass_render_frame(this.renderer, this.track, BigInt(ms), this.changed);
    this.prepared = { time: ms, head };
    if (head && plan) {
      const view = new DataView(this.api.HEAPU8.buffer);
      if (!view.getInt32(this.changed, true)) return;
      const images = masks(view, head, plan.limit);
      const canvas = prepareCanvas(images, plan, plan.limit, plan.recycle);
      this.prepared.copied = { images, canvas, limit: plan.limit };
    }
  }

  render(input: Extract<Command, { kind: 'render' }>, receive?: (pixels: CanvasPixels) => void): SubtitleImage[] | undefined {
    const { api, renderer } = this;
    if (!this.track) return [];
    const ready = this.prepared;
    this.prepared = undefined;
    // Changes to the surface, scale, track or discontinuity force a new
    // render. Never consult a prepared list across a font refresh.
    if (ready && !input.force && !this.fontsChanged && ready.time === Math.round(input.time)) {
      const cached = ready.copied;
      if (cached && input.limit >= cached.limit) {
        const { canvas } = cached;
        if (canvas && input.width === canvas.width && input.height === canvas.height) receive?.(canvas);
        return cached.images;
      }
      const view = new DataView(api.HEAPU8.buffer);
      return view.getInt32(this.changed, true) ? masks(view, ready.head, input.limit) : undefined;
    }
    if (this.fontsChanged) this.refreshFonts();
    api._ass_set_frame_size(renderer, input.width, input.height);
    api._ass_set_storage_size(renderer, input.sourceWidth || input.width, input.sourceHeight || input.height);
    api._ass_set_pixel_aspect?.(renderer, input.aspect);
    if (api._ass_set_font_scale) api._ass_set_font_scale(renderer, input.scale);
    else if (this.appliedScale !== input.scale) {
      this.parse(scaleAssFontSize(this.script, input.scale));
      this.appliedScale = input.scale;
    }
    const head = api._ass_render_frame(renderer, this.track, BigInt(Math.round(input.time)), this.changed);
    const view = new DataView(api.HEAPU8.buffer);
    // On a miss libass compares against the speculative picture, not
    // the one on screen. Send a complete replacement even for no change.
    if (!ready && !input.force && !view.getInt32(this.changed, true)) return undefined;
    return masks(view, head, input.limit);
  }
}

// wasm32 ASS_Image. The last row has no guaranteed stride padding.
function masks(view: DataView, pointer: number, remaining: number): SubtitleImage[] {
  const images: SubtitleImage[] = [];
  while (pointer) {
    const width = view.getUint32(pointer, true);
    const height = view.getUint32(pointer + 4, true);
    const stride = view.getUint32(pointer + 8, true);
    const data = view.getUint32(pointer + 12, true);
    remaining -= width * height;
    if (remaining < 0 || stride < width) throw Error('Frame over budget');
    const pixels = new Uint8Array(width * height);
    for (let row = 0; row < height; row++)
      pixels.set(new Uint8Array(view.buffer, data + row * stride, width), row * width);
    images.push({ width, height, pixels, colour: view.getUint32(pointer + 16, true),
      x: view.getInt32(pointer + 20, true), y: view.getInt32(pointer + 24, true) });
    pointer = view.getUint32(pointer + 28, true);
  }
  return images;
}
