import type { FontOrder } from './font-order.js';
import type { AssetRef, LibassEngineOptions, RendererFetch, StoredEntry, TrackInput } from '../contract.js';
import { ENGINE_DEFAULTS, RendererError } from '../options.js';
import { FontBatch, inspectFont } from './font-batch.js';
import { parseManifest, selectFiles, type ManifestValue } from './manifest.js';
import type { Font } from '../worker/protocol.js';
import { downloadLimit } from './downloads.js';

export { downloadLimit } from './downloads.js';

const noFaces: StoredEntry = { faces: [] };

const network: RendererFetch = async (url, _kind, signal) => {
	const response = await fetch(url, { signal });

	if (!response.ok)
		throw Error(String(response.status));

	return new Uint8Array(await response.arrayBuffer());
};

export class Assets {
	constructor(private options: LibassEngineOptions,
		private report: (error: RendererError) => void) {}

	key(url: string) {
		return this.options.cacheKey?.(url) ?? url;
	}

	private async bytes(url: string, kind: AssetRef['kind'], signal: AbortSignal,
		validate?: (value: Uint8Array) => void | Promise<StoredEntry>,
		cached?: (entry: StoredEntry) => void): Promise<Uint8Array> {
		const cache = this.options.storage;
		const key = this.key(url);
		const hit = await cache?.get(key);

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		if (hit) {
			if (!hit.faces.length) {
				await validate?.(hit.bytes);
			} else {
				cached?.(hit);
			}

			return hit.bytes;
		}

		const bytes = await (this.options.fetch ?? network)(url, kind, signal);

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		const metadata = await validate?.(bytes);

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		await cache?.put(key, bytes, metadata ?? noFaces);

		return bytes;
	}

	private async catalog(manifest: string | undefined, signal: AbortSignal) {
		let catalog: ReturnType<typeof parseManifest> | undefined;

		if (manifest) {
			await this.bytes(manifest, 'font', signal, (bytes) => {
				const json: ManifestValue = JSON.parse(new TextDecoder().decode(bytes));

				catalog = parseManifest(json, manifest);
			}).catch((error) => {
				if (!signal.aborted) {
					this.report(new RendererError('libass:font/manifest-invalid', error));
				}
			});
		}

		return catalog;
	}

	// Direct files can load without the manifest, so a slow one only holds them until the font limit.
	private async listed(catalog: ReturnType<Assets['catalog']>, direct: readonly string[] | undefined,
		signal: AbortSignal) {
		if (!direct?.length || signal.aborted)
			return catalog;

		const { fontTiming, governor } = this.options;
		const limit = fontTiming?.maxFontWaitMs ?? governor?.maxFontWaitMs ??
			ENGINE_DEFAULTS.maxFontWaitMs;
		let stop = () => {};
		const expired = new Promise<undefined>((resolve) => {
			const timer = setTimeout(resolve, limit, undefined);

			stop = () => {
				clearTimeout(timer);
				resolve(undefined);
			};
		});

		signal.addEventListener('abort', stop, { once: true });

		try {
			return await Promise.race([catalog, expired]);
		} finally {
			stop();
			signal.removeEventListener('abort', stop);
		}
	}

	async start(track: TrackInput, signal: AbortSignal) {
		const { source, fonts } = track;
		const manifest = fonts?.manifestUrl;
		const subtitle = source.kind === 'url'
			? this.bytes(source.url, 'subtitle', signal)
			: undefined;
		// Do not await the manifest on the critical path to the first picture.
		const catalog = this.catalog(manifest, signal);
		let text: string;

		if (source.kind === 'url') {
			text = new TextDecoder().decode(await subtitle);
		} else {
			text = source.kind === 'text'
				? source.text
				: source.header;
		}

		const references = async (order?: FontOrder) => {
			const entries = await this.listed(catalog, fonts?.urls, signal);

			return this.references(track, text, signal, entries, order);
		};

		return {
			text,
			references,
			pending: Boolean(manifest || fonts?.urls?.length || this.options.fallbackFonts?.length),
		};
	}

	private async references(track: TrackInput, text: string, signal: AbortSignal,
		entries: ReturnType<typeof parseManifest> | undefined, order?: FontOrder) {
		const { source, fonts } = track;
		const refs: AssetRef[] = [];

		if (source.kind === 'url') {
			refs.push({ url: source.url, kind: 'subtitle' });
		}

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		const direct = fonts?.urls;
		let listed = direct;

		if (entries && order) {
			listed = await selectFiles(entries, text, signal, direct, order);

			if (source.kind === 'header' && entries.named) {
				order.partFiles = (names) => entries.select(names, direct, order);
			}
		} else if (entries) {
			// Header inspection must include files that a future part might use.
			listed = entries.select(undefined, direct);
		}

		const urls = new Set<string>(listed);

		this.options.fallbackFonts?.forEach((font) => urls.add(font.url));

		for (const url of urls) {
			refs.push({ url, kind: 'font' });
		}

		return refs;
	}

	private parallelDownloads() {
		const configured = this.options.fontTiming?.maxConcurrentDownloads ??
			this.options.governor?.maxConcurrentDownloads;
		const parallel = configured ?? downloadLimit(globalThis.navigator);

		if (!Number.isSafeInteger(parallel) || parallel < 1)
			throw RangeError('maxConcurrentDownloads');

		return parallel;
	}

	batch() {
		const limit = this.options.governor?.maxFontBytes ?? ENGINE_DEFAULTS.maxFontBytes;

		return new FontBatch(limit);
	}

	async fonts(refs: AssetRef[], signal: AbortSignal,
		deliver?: (font: Font) => Promise<void>, order?: FontOrder,
		batch = this.batch()): Promise<Font[]> {
		const parallel = this.parallelDownloads();
		const queue = refs.filter((ref) => ref.kind === 'font' && batch.claim(ref.url));
		const result: Font[] = [];
		const take = order?.slots(queue);
		let index = 0;

		const next = async () => {
			while (!signal.aborted) {
				const slot = take
					? take()
					: index++;

				if (slot === undefined) return;

				const ref = queue[slot];

				if (!ref) return;

				const font = await this.readFont(ref.url, signal, batch);

				if (!font || signal.aborted) continue;

				result[slot] = font;
				await deliver?.(font);
			}
		};

		await Promise.all(Array.from({ length: Math.min(queue.length, parallel) }, next));

		// A file that is not due yet stays open for the run that will want it.
		order?.deferred.forEach((ref) => batch.unclaim(ref.url));

		for (const error of batch.missing(order)) {
			if (signal.aborted) break;

			this.report(error);
		}

		return result.filter(Boolean);
	}

	private async readFont(url: string, signal: AbortSignal,
		batch: FontBatch): Promise<Font | undefined> {
		let reserved: ReturnType<FontBatch['reserve']> | undefined;
		let cached = noFaces;

		try {
			const bytes = await this.bytes(url, 'font', signal, async (data) => {
				if (data.length > batch.limit)
					throw new RendererError('libass:font/unreadable');

				return inspectFont(data, this.key(url), Boolean(this.options.storage), (faces) => {
					reserved = batch.reserve(data, faces);
				});
			}, (entry) => {
				cached = entry;
			});

			// A validated cache hit bypasses the callback above.
			const file = reserved ?? batch.reserve(bytes, cached.faces);

			batch.received(url);

			if (file.delivered)
				return undefined;

			file.delivered = true;

			return { name: url.split(/[?#]/u)[0]?.split('/').pop() || 'font', bytes: file.bytes };
		} catch (error) {
			batch.release(reserved);

			if (signal.aborted)
				throw error;

			this.fontError(url, batch, error);

			return undefined;
		}
	}

	private fontError(url: string, batch: FontBatch, error: ErrorOptions['cause']) {
		const issue = error instanceof RendererError
			? error
			: new RendererError('libass:font/missing', error);

		if (issue.code === 'libass:font/missing') {
			batch.failed(url, issue);
		} else {
			this.report(issue);
		}
	}
}
