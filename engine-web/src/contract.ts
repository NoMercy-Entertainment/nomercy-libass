export interface TrackRenderer {
	loadTrack(track: TrackInput, signal?: AbortSignal): Promise<LoadResult>;
	clearTrack(): Promise<void>;
	// Only for a track opened with a header; see "Tracks in parts" in the README.
	addEvents(events: readonly TrackEvent[]): Promise<void>;
	dropEventsBefore(positionMs: number): Promise<void>; // lines that ended before it
	clearEvents(): Promise<void>;
	setSurface(surface: Surface): void;
	setFontScale(scale: number): void;
	setPlan(ranges: readonly PlannedRange[]): void;
	setTargetFps(fps?: number): void;
	// Request the complete mask when the previous render was never displayed.
	render(time: PresentationTime, force?: boolean): Promise<RenderedFrame>;
	fontsFor(track: TrackInput): Promise<AssetRef[]>;
	stats(): RendererStats;
	/** Drops what the store holds in memory, so the next load reads each file again. */
	clearMemory?(): Promise<void>;
	state(): RendererState;
	on<E extends keyof RendererEvents>(event: E, handler: RendererEvents[E]): Unsubscribe;
	close(): Promise<void>;
}

export type TrackInput = {
	id: string; // stable per track, used in leases and errors
	source: TrackSource;
	fonts?: FontSources; // left out: only fonts inside the script and fallback faces
	language?: string; // BCP 47 tag of the track; picks the Chinese forms of Han letters
};

export type TrackSource =
	| { kind: 'url'; url: string } |
	{ kind: 'text'; text: string } |
	{ kind: 'header'; header: string }; // a script without event lines; the lines follow

// One line of a track that comes in parts. `number` is its place in the whole script,
// from 0; a number that comes twice is drawn once.
export type TrackEvent = {
	number: number;
	startMs: number;
	durationMs: number;
	data: string; // number,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
};

export type FontSources = {
	manifestUrl?: string; // fonts.json, every known shape (section 9.2)
	urls?: readonly string[]; // direct font files
};

export type LoadResult = {
	token: number;
	events: number;
	fontsNow: number;
};

export type PresentationTime = {
	prepareAtMs?: number; // optional next mask preparation time, supplied by the caller
	mediaTimeMs: number; // media timeline of the frame on screen (section 8)
	rate: number; // playback rate now; 0 when paused
	discontinuity: number; // raised by the plugin at a seek or timeline jump
};

export type Surface = {
	videoRect: Rect; // CSS or dp pixels inside the player box
	picture?: { width: number; height: number }; // full size of a cropped picture, videoRect shows its middle
	density: number; // physical pixels per CSS or dp pixel
	screen: { width: number; height: number }; // physical pixels of the display (hard maximum, 10.3)
	sourceVideo: {
		width: number;
		height: number;
		pixelAspect: number;
		frameRate?: number;
		matrix?: VideoMatrix;
		range?: 'tv' | 'pc';
	}; // v2.1, colour mangling (11.2.1)
};

// v2.2: every answer carries nextChangeAtMs (null = no event starts or ends after this time).
type FrameBase = {
	token: number;
	generation: number;
	nextChangeAtMs: number | null;
};

interface MaskFrame extends FrameBase {
	kind: 'frame';
	images: readonly SubtitleImage[];
	// Mask coordinates when the backing raster is smaller than the display surface.
	rasterSize?: Surface['screen'];
	// Lines left out because a font is pending (9.5).
	waitingLines: number;
}

export type RenderedFrame = MaskFrame |
	(FrameBase & { kind: 'unchanged' }) |
	(FrameBase & { kind: 'empty' }) |
	(FrameBase & {
		kind: 'held';
		reason: HoldReason;
	});

export type HoldReason = 'surface-too-small' | 'engine-restarting';

export type AssetRef = {
	url: string;
	kind: 'subtitle' | 'font';
	hash?: string;
};

export type RendererState = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export type RendererEvents = {
	stateChanged: (state: RendererState) => void;
	fontsReady: (token: number) => void;
	diagnostic: (event: DiagnosticEvent) => void; // section 21
	error: (error: RendererError) => void; // section 20
};

export type Unsubscribe = () => void;

export type Rect = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type VideoMatrix = 'bt601' | 'bt709' | 'bt2020';
export type PlannedRange = { startMs: number; endMs: number };

export type SubtitleImage = Rect & { colour: number; pixels: Uint8Array };

export type RendererStats = {
	token: number;
	generation: number;
	fonts: number;
	/** File names acknowledged by the renderer for this track, in attachment order. */
	readonly fontFiles?: readonly string[];
	/** The face libass picked for each requested family of this track. */
	readonly selectedFaces?: readonly SelectedFace[];
	frames: number;
};

export type SelectedFace = {
	family: string; // as the style or override names it
	weight: number;
	italic: boolean;
	face: string; // PostScript name of the face that draws it
};

export type DiagnosticEvent = { code: string };
export type Lease = { release(): void };
export type StoredEntry = { faces: readonly FaceRecord[] };
export type StoredAsset = StoredEntry & { bytes: Uint8Array };
export type FontSource = { url: string };
export type GovernorOptions = Partial<typeof ENGINE_DEFAULTS>;

export type FontTimingOptions = Pick<GovernorOptions,
	'blockingWindowMs' | 'prefetchLeadMs' | 'maxFontWaitMs' | 'maxConcurrentDownloads'>;

import type { ENGINE_DEFAULTS, RendererError } from './options.js';

export type LibassEngineOptions = {
	workerUrl?: URL; // left out: the worker shipped next to the package
	fetch?: RendererFetch; // left out: globalThis.fetch
	storage?: RendererStorage; // left out: memoryStorage()
	// The name a file is stored under, for signed addresses. Left out: the address itself.
	cacheKey?: (url: string) => string;
	targetFps?: number; // left out: no user cap; the derived cap (video rate x speed, display refresh) applies (13.1)
	governor?: GovernorOptions; // left out: contract/governor.json
	aheadRendering?: boolean; // left out: off until device proof (14.6)
	fallbackFonts?: readonly FontSource[]; // left out: native/fonts/default.ttf only
	fontTiming?: FontTimingOptions; // left out: section 9.4 defaults
};

export interface RendererFetch {
	(url: string, kind: 'subtitle' | 'font', signal: AbortSignal): Promise<Uint8Array>;
}

export interface RendererStorage {
	get(url: string): Promise<StoredAsset | null>;
	put(url: string, bytes: Uint8Array, entry: StoredEntry): Promise<void>;
	findFont(name: string): Promise<readonly FaceRecord[]>;
	lease(url: string, holder: string): Lease;
	release(owner: string): Promise<void>;
	// Optional, so an existing store keeps working.
	list?(): Promise<readonly StoredFile[]>;
	delete?(url: string): Promise<void>;
	clearMemory?(): Promise<void>; // a store on disk keeps its files
}

/** One stored subtitle, font or manifest file. A subtitle and a manifest have no faces. */
export type StoredFile = {
	url: string;
	size: number;
	faces: readonly FaceRecord[];
};

export type FontId = {
	hash: string;
	faceIndex: number;
	instance?: number;
}; // SHA-256 of the file bytes

export type FaceRecord = {
	id: FontId;
	names: readonly string[];
	weight: number;
	italic: boolean;
	sourceUrl: string;
}; // no server: the plugin's fetch applies auth per URL
