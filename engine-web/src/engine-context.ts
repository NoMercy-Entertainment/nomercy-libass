import type {
	Lease, LibassEngineOptions, PlannedRange, PresentationTime, RendererEvents,
	RendererState, SelectedFace, Surface, TrackEvent,
} from './contract.js';
import type { HeldEvents } from './event-track.js';
import type { CanvasMode } from './canvas-painter.js';
import type { Command, MissingCharacter } from './worker/protocol.js';
import { memoryStorage } from './fonts/memory.js';
import { Assets } from './fonts/assets.js';
import { ENGINE_DEFAULTS, RendererError } from './options.js';
import { workerFiles } from './worker-files.js';
import { collisionWindows } from './ahead.js';
import { timeline } from './frame.js';
import { Bridge } from './worker/bridge.js';

let rendererSequence = 0;

export function subscribe<Key extends keyof RendererEvents>(
	handlers: Listeners,
	event: Key,
	handler: RendererEvents[Key],
) {
	const listeners = handlers[event];

	listeners.add(handler);

	return () => {
		listeners.delete(handler);
	};
}

type Listeners = { [K in keyof RendererEvents]: Set<RendererEvents[K]> };

export class EngineContext {
	readonly limits;
	private readonly ahead: boolean;
	collisions: number[] | undefined;
	readonly bridge: Bridge;
	readonly assets: Assets;
	private readonly storage;
	private readonly owner = 'lease:libass-' + ++rendererSequence;
	private readonly leases = new Map<string, Lease>();
	installed: Extract<Command, { kind: 'load' }> | undefined;
	missing: ((letters: MissingCharacter[]) => void) | undefined;
	// Set for a track that comes in parts: its lines, and who reads the new ones.
	held: HeldEvents | undefined;
	added: ((events: readonly TrackEvent[]) => void) | undefined;
	// Told when the position or the plan changes, while fonts still wait.
	moved: (() => void) | undefined;
	// One family can hold two faces: its own, and a fallback for a letter it lacks.
	readonly faces = new Map<string, SelectedFace>();
	recovering = false;
	recovery: Promise<void> | undefined;
	disabled = false;
	readonly handlers = {
		error: new Set<RendererEvents['error']>(),
		stateChanged: new Set<RendererEvents['stateChanged']>(),
		fontsReady: new Set<RendererEvents['fontsReady']>(),
		diagnostic: new Set<RendererEvents['diagnostic']>(),
	} as const satisfies Listeners;

	report = (error: RendererError) => this.handlers.error.forEach((fn) => fn(error));

	state: RendererState = 'idle';
	token = 0;
	generation = 0;
	canvasMode: CanvasMode = {};
	frames = 0;
	readonly fontFiles: string[] = [];
	scale = 1;
	tv601 = true;
	surface: Surface | undefined;
	controller: AbortController | undefined;
	boundaries: number[] = [];
	previous: PresentationTime | undefined;
	dirty = true;
	fps: number | undefined;
	fontTimeMs = 0;
	plan: readonly PlannedRange[] = [];

	constructor(options: LibassEngineOptions, crashed: () => void) {
		this.limits = { ...ENGINE_DEFAULTS, ...options.governor };
		const timing = options.fontTiming;

		this.limits.maxFontWaitMs = timing?.maxFontWaitMs ?? this.limits.maxFontWaitMs;
		this.limits.blockingWindowMs = timing?.blockingWindowMs ?? this.limits.blockingWindowMs;
		this.limits.prefetchLeadMs = timing?.prefetchLeadMs ?? this.limits.prefetchLeadMs;
		this.ahead = options.aheadRendering === true;
		this.fps = options.targetFps;

		const assets = workerFiles(options.workerUrl);

		this.bridge = new Bridge(assets, this.limits.renderWatchdogMs, crashed, {
			missing: (letters) => this.missing?.(letters),
			faces: (chosen) => chosen.forEach((face) =>
				this.faces.set([face.family, face.weight, face.italic, face.face].join('|'), face)),
		});

		this.storage = options.storage ?? memoryStorage(this.limits.maxFontBytes);
		this.assets = new Assets({ ...options, storage: this.storage }, this.report);
	}

	setTimeline(text: string) {
		this.boundaries = timeline(text);

		this.collisions = this.ahead
			? collisionWindows(text)
			: undefined;
	}

	hold(address: string) {
		const url = this.assets.key(address);

		if (!this.leases.has(url)) {
			this.leases.set(url, this.storage.lease(url, this.owner));
		}
	}

	release() {
		for (const lease of this.leases.values()) {
			lease.release();
		}

		this.leases.clear();
	}

	releaseOwner() {
		return this.storage.release(this.owner);
	}

	async clearMemory() {
		await this.storage.clearMemory?.();
	}

	transition(next: RendererState) {
		this.state = next;
		this.handlers.stateChanged.forEach((fn) => fn(next));
	}

	invalidate() {
		this.canvasMode = {};
		this.generation++;
		this.dirty = true;
		this.previous = undefined;
	}

	reset() {
		this.token++;
		this.release();
		this.invalidate();
		this.installed = undefined;
		this.missing = undefined;
		this.held = undefined;
		this.added = undefined;
		this.moved = undefined;
		this.faces.clear();
		this.recovery = undefined;
		this.recovering = false;
		this.controller?.abort();
		this.controller = undefined;
		this.boundaries = [];
		this.collisions = undefined;
		this.fontTimeMs = 0;
		this.fontFiles.length = 0;
	}
}
