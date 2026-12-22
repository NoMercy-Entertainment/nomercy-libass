import type {
	AssetRef, LibassEngineOptions, PlannedRange, PresentationTime, RenderedFrame, RendererEvents,
	RendererState,
	Surface, TrackInput, TrackRenderer,
} from './contract.js';
import { memoryStorage } from './fonts/memory.js';
import { Assets } from './fonts/assets.js';
import { frameSize, nextBoundary, timeline } from './frame.js';
import { ENGINE_DEFAULTS, RendererError } from './options.js';
import { Bridge } from './worker/bridge.js';
import { canvasFrames, type CanvasMode } from './canvas-painter.js';

let rendererSequence = 0;

function subscribe<Key extends keyof RendererEvents>(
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

export function createLibassEngine(options: LibassEngineOptions = {}): Promise<TrackRenderer> {
	const limits = { ...ENGINE_DEFAULTS, ...options.governor };
	const bridge = new Bridge(options.workerUrl ?? new URL('./worker/renderer.js', import.meta.url),
		limits.renderWatchdogMs, crashed);
	let installed: Extract<import('./worker/protocol.js').Command, { kind: 'load' }> | undefined;
	let recovering = false;
	let recovery: Promise<void> | undefined;
	let disabled = false;
	let restarts: number[] = [];

	const handlers = {
		error: new Set<RendererEvents['error']>(),
		stateChanged: new Set<RendererEvents['stateChanged']>(),
		fontsReady: new Set<RendererEvents['fontsReady']>(),
		diagnostic: new Set<RendererEvents['diagnostic']>(),
	} as const satisfies Listeners;
	const report = (error: RendererError) => handlers.error.forEach((fn) => fn(error));
	const storage = options.storage ?? memoryStorage(limits.maxFontBytes);
	const owner = 'libass-' + ++rendererSequence;
	const leases = new Map<string, import('./contract.js').Lease>();

	function hold(url: string) {
		if (!leases.has(url)) {
			leases.set(url, storage.lease(url, owner));
		}
	}

	function release() {
		for (const lease of leases.values()) {
			lease.release();
		}

		leases.clear();
	}

	const assets = new Assets({ ...options, storage }, report);
	let state: RendererState = 'idle';
	let token = 0;
	let generation = 0;
	let canvasMode: CanvasMode = {};
	let frames = 0;
	let fonts = 0;
	let scale = 1;
	let surface: Surface | undefined;
	let controller: AbortController | undefined;
	let boundaries: number[] = [];
	let previous: PresentationTime | undefined;
	let dirty = true;
	let fps = options.targetFps;
	let plan: readonly PlannedRange[] = [];
	let closing: Promise<void> | undefined;
	let active: Promise<RenderedFrame> | undefined;
	const inspections = new Set<AbortController>();

	function transition(next: RendererState) {
		state = next;
		handlers.stateChanged.forEach((fn) => fn(next));
	}

	function invalidate() {
		canvasMode = {};
		generation++;
		dirty = true;
		previous = undefined;
	}

	function reset() {
		token++;
		release();
		invalidate();
		installed = undefined;
		recovery = undefined;
		recovering = false;
		controller?.abort();
		controller = undefined;
		boundaries = [];
		fonts = 0;
	}

	function crashed() {
		// When loading, the rejected request drives recovery inside install().
		if (state !== 'ready' || !installed || !controller) return;

		invalidate();

		recovery = install(token, controller.signal, true).catch(() => {
			// The final failed attempt was reported by install().
		});
	}

	async function install(current: number, signal: AbortSignal, retry = false) {
		const wasReady = retry;

		while (current === token && installed && !signal.aborted) {
			if (retry) {
				const now = performance.now();

				restarts = restarts.filter((time) => now - time < limits.restartWindowMs);
				disabled = restarts.length >= limits.maxRestarts;
				recovering = !disabled;
				transition('failed');
				const error = new RendererError('libass:engine/crashed');

				report(error);

				if (disabled) {
					release();
					installed = undefined;
					throw error;
				}

				restarts.push(now);

				if (current !== token || signal.aborted) break;
			}

			try {
				await bridge.send(installed);

				if (current !== token || signal.aborted) break;

				recovering = false;

				if (wasReady) {
					transition('ready');
				}

				return;
			} catch (error) {
				if (current !== token || signal.aborted) break;

				if (!(error instanceof RendererError) || error.code !== 'libass:engine/crashed') {
					recovering = false;

					if (wasReady) {
						report(new RendererError('libass:engine/crashed', error));
					}

					throw error;
				}

				retry = true;
			}
		}

		throw new RendererError('libass:track/aborted');
	}

	async function attachFonts(current: number, signal: AbortSignal,
		references: () => Promise<AssetRef[]>) {
		const refs = await references();

		if (signal.aborted || current !== token) return;

		for (const ref of refs) {
			hold(ref.url);
		}

		await assets.fonts(refs, signal, async (font) => {
			// A replacement worker only has the fonts sent in its load message.
			if (recovering) {
				await recovery;
			}

			if (signal.aborted || current !== token || !installed || state !== 'ready') return;

			installed.fonts.push(font);

			try {
				await bridge.send({ kind: 'font', font });
			} catch (error) {
				if (!(error instanceof RendererError) || error.code !== 'libass:engine/crashed')
					throw error;

				// The restart replays all registered faces, including this one.
				await recovery;

				if (state !== 'ready') return;
			}

			if (signal.aborted || current !== token || !installed) return;

			fonts = installed.fonts.length;
			invalidate();
		});

		if (current === token && !signal.aborted) {
			handlers.fontsReady.forEach((fn) => fn(current));
		}
	}

	async function loadTrack(track: TrackInput, signal?: AbortSignal) {
		if (state === 'closed')
			throw new RendererError('libass:engine/closed');

		if (disabled)
			throw new RendererError('libass:engine/crashed');

		if (signal?.aborted) {
			const error = new RendererError('libass:track/aborted');

			report(error);
			throw error;
		}

		reset();
		const current = token;
		const local = new AbortController();

		controller = local;

		const abort = () => {
			local.abort();

			if (current === token) {
				bridge.close();
			}
		};

		signal?.addEventListener('abort', abort);
		transition('loading');

		try {
			if (track.source.kind === 'url') {
				hold(track.source.url);
			}

			if (track.fonts?.manifestUrl) {
				hold(track.fonts.manifestUrl);
			}

			const { text, references } = await assets.start(track, local.signal);

			if (local.signal.aborted)
				throw new RendererError('libass:track/aborted');

			installed = {
				kind: 'load',
				text,
				fonts: [],
				glyphs: limits.glyphCacheMax,
				megabytes: limits.bitmapCacheMegabytes,
			};

			await install(current, local.signal);

			if (local.signal.aborted)
				throw new RendererError('libass:track/aborted');

			boundaries = timeline(text);
			const result = {
				token,
				events: boundaries.length / 2,
				fontsNow: 0,
			};

			transition('ready');

			void attachFonts(current, local.signal, references).catch((error) => {
				if (current === token && !local.signal.aborted) {
					report(error instanceof RendererError
						? error
						: new RendererError('libass:font/unreadable', error));
				}
			});

			return result;
		} catch (cause) {
			let error: RendererError;

			if (current !== token) {
				error = new RendererError('libass:track/superseded');
			} else if (local.signal.aborted) {
				error = new RendererError('libass:track/aborted');
			} else {
				error = cause instanceof RendererError
					? cause
					: new RendererError('libass:track/invalid', cause);
			}

			if (current === token) {
				transition(local.signal.aborted
					? 'idle'
					: 'failed');
			}

			local.abort();

			if (current === token) {
				release();
				recovering = false;
				installed = undefined;
			}

			if (!disabled) {
				report(error);
			}

			throw error;
		} finally {
			signal?.removeEventListener('abort', abort);
		}
	}

	async function render(time: PresentationTime, repaint: boolean): Promise<RenderedFrame> {
		const at = time.mediaTimeMs;
		const nextChangeAtMs = nextBoundary(boundaries, at);
		const base = {
			token,
			generation,
			nextChangeAtMs,
		};

		if (recovering)
			return {
				...base,
				kind: 'held',
				reason: 'engine-restarting',
			};

		if (state !== 'ready')
			return { ...base, kind: 'empty' };

		const size = surface && frameSize(surface);

		if (!size || !surface || Math.min(size.width, size.height) < limits.minSurfacePx)
			return {
				...base,
				kind: 'held',
				reason: 'surface-too-small',
			};

		const force = repaint || dirty || previous?.discontinuity !== time.discontinuity;

		if (!force && previous && fps && time.rate > 0 && at >= previous.mediaTimeMs &&
			at - previous.mediaTimeMs < 1000 * time.rate / fps &&
			nextBoundary(boundaries, previous.mediaTimeMs) === nextChangeAtMs)
			return { ...base, kind: 'unchanged' };

		const source = surface.sourceVideo;
		let reply;

		try {
			reply = await bridge.send({
				kind: 'render',
				time: at,
				...size,
				sourceWidth: source.width,
				sourceHeight: source.height,
				aspect: source.pixelAspect,
				scale,
				limit: limits.maxFrameMaskBytes,
				force,
			});
		} catch (error) {
			if (token !== base.token || generation !== base.generation)
				return { ...base, kind: 'unchanged' };

			// A rejected mask (for example over budget) may already be the
			// worker's comparison frame, even though it never reached the player.
			dirty = true;
			throw error;
		}

		if (token !== base.token || generation !== base.generation)
			return { ...base, kind: 'unchanged' };

		previous = time;
		dirty = false;
		frames++;
		const next = time.prepareAtMs;

		if (!fps && time.rate === 1 && next !== undefined && next > at && next - at < 250) {
			// Keep preparation under the worker watchdog. Only a real render
			// may consume masks, update stats or signal a change to the player.
			const { truncate, recycle } = canvasMode;
			const canvas = truncate === undefined
				? {}
				: {
						canvas: {
							...size,
							truncate,
							limit: limits.maxFrameMaskBytes,
							...(recycle && { recycle }),
						},
					};

			delete canvasMode.recycle;

			void bridge.send({
				kind: 'prepare',
				time: next,
				...canvas,
			}).catch(() => {
				if (token === base.token && generation === base.generation) {
					dirty = true;
				}
			});
		}

		if (!reply.images)
			return { ...base, kind: 'unchanged' };

		if (!reply.images.length)
			return { ...base, kind: 'empty' };

		delete canvasMode.truncate;

		if (next !== undefined || reply.canvas) {
			canvasFrames.set(reply.images, { mode: canvasMode, ...(reply.canvas &&
				{ pixels: reply.canvas }) });
		}

		return {
			...base,
			kind: 'frame',
			images: reply.images,
			waitingLines: 0,
		};
	}

	const renderer = {
		loadTrack,
		render(time, repaint = false) {
			const requested = {
				token,
				generation,
				nextChangeAtMs: null,
				kind: 'unchanged' as const,
			};
			const next = () =>
				token === requested.token && generation === requested.generation
					? render(time, repaint)
					: Promise.resolve(requested);
			const result = active
				? active.then(next, next)
				: next();

			active = result;

			const done = () => {
				if (active === result) {
					active = undefined;
				}
			};

			void result.then(done, done);

			return result;
		},
		async clearTrack() {
			if (state === 'closed' || state === 'idle') return;

			reset();
			transition('idle');
			bridge.close();
		},
		setSurface(value) {
			if (state === 'closed') return;

			surface = value;
			invalidate();
		},
		setFontScale(value) {
			if (state === 'closed') return;

			if (Number.isFinite(value) && value > 0 && value !== scale) {
				scale = value;
				invalidate();
			}
		},
		setTargetFps(value) {
			if (state === 'closed') return;

			fps = value !== undefined && Number.isFinite(value) && value > 0
				? value
				: undefined;

			if (value !== undefined && fps === undefined) {
				handlers.diagnostic.forEach((fn) => fn({ code: 'libass:fps/invalid' }));
			}

			invalidate();
		},
		setPlan(ranges) {
			if (state === 'closed') return;

			if (ranges !== plan) {
				plan = ranges.slice();
				invalidate();
			}
		},
		async fontsFor(track) {
			if (state === 'closed')
				throw new RendererError('libass:engine/closed');

			const inspection = new AbortController();

			inspections.add(inspection);

			try {
				return (await assets.resolve(track, inspection.signal)).refs;
			} finally {
				inspections.delete(inspection);
			}
		},
		state: () => state,
		stats: () => ({
			token,
			generation,
			frames,
			fonts,
		}),
		on(event, handler) {
			return subscribe(handlers, event, handler);
		},
		close() {
			if (closing)
				return closing;

			closing = Promise.resolve();

			for (const inspection of inspections) {
				inspection.abort();
			}

			inspections.clear();
			reset();
			bridge.close();
			transition('closed');

			for (const set of Object.values(handlers)) {
				set.clear();
			}

			return closing;
		},
	} as const satisfies TrackRenderer;

	return Promise.resolve(renderer);
}
