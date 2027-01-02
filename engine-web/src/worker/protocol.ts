import { maxCanvasBytes, type CanvasPixels, type CanvasPlan } from '../canvas-painter.js';
import type { SelectedFace, SubtitleImage, TrackEvent } from '../contract.js';

export type WorkerFiles = {
	glue: string;
	wasm: string;
	data: string;
	font: string;
};

export type WorkerRequest = {
	id: number;
	command: Command;
	files?: WorkerFiles;
};

export type Font = { name: string; bytes: Uint8Array };

export type TrackChange =
	| { kind: 'add-events'; events: TrackEvent[] } |
	{ kind: 'drop-events'; positionMs: number } |
	{ kind: 'clear-events' };

export type Command =
	| {
		kind: 'load';
		text: string;
		fonts: Font[];
		glyphs: number;
		megabytes: number;
		// Given: `text` is the header of a track in parts, and these are its lines.
		events?: TrackEvent[];
	} |
	TrackChange |
	{
		kind: 'prepare';
		time: number;
		canvas?: CanvasPlan & {
			limit: number;
			convert?: boolean;
			recycle?: ArrayBuffer;
		};
	} |
	{
		kind: 'render';
		time: number;
		width: number;
		height: number;
		sourceWidth: number;
		sourceHeight: number;
		aspect: number;
		zoomX: number;
		zoomY: number;
		scale: number;
		limit: number;
		force: boolean;
		ahead?: boolean;
		convert?: boolean;
	} |
	{ kind: 'font'; font: Font } |
	{ kind: 'clear' };

export type MissingCharacter = { code: number; font: string };

export type Reply = {
	id: number;
	missing?: MissingCharacter[];
	faces?: SelectedFace[];
	images?: SubtitleImage[];
	canvas?: CanvasPixels;
	error?: string;
	unavailable?: true;
	overBudget?: true;
	piecesLeftOut?: true;
};

function image(value: unknown): value is SubtitleImage {
	return typeof value === 'object' && value !== null &&
		'pixels' in value && value.pixels instanceof Uint8Array &&
		'width' in value && typeof value.width === 'number' &&
		'height' in value && typeof value.height === 'number' &&
		value.width * value.height === value.pixels.length &&
		'x' in value && typeof value.x === 'number' && 'y' in value &&
		typeof value.y === 'number' &&
		'colour' in value && typeof value.colour === 'number';
}

function canvas(value: unknown): value is CanvasPixels {
	return typeof value === 'object' && value !== null &&
		'width' in value && Number.isSafeInteger(value.width) &&
		'height' in value && Number.isSafeInteger(value.height) &&
		'truncate' in value && typeof value.truncate === 'boolean' &&
		'bytes' in value && value.bytes instanceof Uint8ClampedArray &&
		value.bytes.buffer instanceof ArrayBuffer &&
		value.bytes.buffer.byteLength <= maxCanvasBytes &&
		value.bytes.byteOffset === 0 && value.bytes.length > 0 && value.bytes.length % 4 === 0;
}

export function valid(value: unknown): value is Reply {
	return typeof value === 'object' && value !== null &&
		'id' in value && typeof value.id === 'number' &&
		(!('overBudget' in value) || (value.overBudget === true &&
			!('images' in value) && !('error' in value))) &&
			(!('piecesLeftOut' in value) || value.piecesLeftOut === true) &&
			(!('canvas' in value) || ('images' in value && canvas(value.canvas))) &&
			(!('error' in value) || typeof value.error === 'string') &&
			(!('unavailable' in value) || (value.unavailable === true && 'error' in value && !('images' in value))) &&
			(!('images' in value) || (Array.isArray(value.images) && value.images.every(image)));
}
