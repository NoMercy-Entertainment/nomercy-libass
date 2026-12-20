import type { SubtitleImage } from '../contract.js';

export type Font = { name: string; bytes: Uint8Array };
export type Command =
  | { kind: 'load'; text: string; fonts: Font[]; glyphs: number; megabytes: number }
  | { kind: 'prepare'; time: number }
  | { kind: 'render'; time: number; width: number; height: number; sourceWidth: number;
      sourceHeight: number; aspect: number; scale: number; limit: number; force: boolean }
  | { kind: 'font'; font: Font }
  | { kind: 'clear' };

export type Reply = { id: number; images?: SubtitleImage[]; error?: string };

function image(value: unknown): value is SubtitleImage {
  return typeof value === 'object' && value !== null &&
    'pixels' in value && value.pixels instanceof Uint8Array &&
    'width' in value && typeof value.width === 'number' &&
    'height' in value && typeof value.height === 'number' &&
    value.width * value.height === value.pixels.length &&
    'x' in value && typeof value.x === 'number' && 'y' in value && typeof value.y === 'number' &&
    'colour' in value && typeof value.colour === 'number';
}

export function valid(value: unknown): value is Reply {
  return typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'number' &&
    (!('error' in value) || typeof value.error === 'string') &&
    (!('images' in value) || (Array.isArray(value.images) && value.images.every(image)));
}
