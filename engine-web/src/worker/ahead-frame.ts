import type { SubtitleImage } from '../contract.js';
import type { CanvasPixels } from '../canvas-painter.js';
import type { Request } from './ass-track.js';

export interface AheadFrame {
	request: Request;
	images: SubtitleImage[];
	canvas: CanvasPixels | undefined;
}

export function matches(ready: Request, input: Request) {
	return !input.force && ready.time === Math.round(input.time) &&
		ready.width === input.width && ready.height === input.height &&
		ready.sourceWidth === input.sourceWidth && ready.sourceHeight === input.sourceHeight &&
		ready.zoomX === input.zoomX && ready.zoomY === input.zoomY &&
		ready.aspect === input.aspect && ready.scale === input.scale &&
		!!ready.convert === !!input.convert && ready.limit <= input.limit;
}

// The worker transfers the masks to the caller. Retain only a digest of what
// was displayed, including draw order, placement, coverage and colour.
function maskKey(mask: SubtitleImage) {
	let hash = 2166136261;
	let sum = 0;

	for (const byte of mask.pixels) {
		hash = Math.imul(hash ^ byte, 16777619);
		sum = Math.imul(sum, 31) + byte | 0;
	}

	return [mask.x, mask.y, mask.width, mask.height, mask.colour, hash, sum].join(',');
}

export function digest(images: SubtitleImage[]) {
	return images.map(maskKey).join('|');
}
