import type { AssetRef, LibassEngineOptions, RendererFetch, StoredEntry, TrackInput } from '../contract.js';
import { ENGINE_DEFAULTS, RendererError } from '../options.js';
import { readFaces } from './font-names.js';
import { parseManifest, type ManifestValue } from './manifest.js';
import type { Font } from '../worker/protocol.js';

const network: RendererFetch = async (url, _kind, signal) => {
	const response = await fetch(url, { signal });

	if (!response.ok)
		throw Error(String(response.status));

	return new Uint8Array(await response.arrayBuffer());
};

function checkFontSize(bytes: Uint8Array, limit: number) {
	if (bytes.length > limit)
		throw new RendererError('libass:font/unreadable');
}

export class Assets {
	constructor(private options: LibassEngineOptions,
		private report: (error: RendererError) => void) {}

	private async bytes(url: string, kind: AssetRef['kind'], signal: AbortSignal,
		validate?: (value: Uint8Array) => void | Promise<StoredEntry>): Promise<Uint8Array> {
		const cache = this.options.storage;
		const hit = await cache?.get(url);

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		if (hit) {
			if (!hit.faces.length) {
				await validate?.(hit.bytes);
			}

			return hit.bytes;
		}

		const bytes = await (this.options.fetch ?? network)(url, kind, signal);

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		const metadata = await validate?.(bytes);

		if (signal.aborted)
			throw new RendererError('libass:track/aborted');

		await cache?.put(url, bytes, metadata ?? { faces: [] });

		return bytes;
	}

	async start(track: TrackInput, signal: AbortSignal) {
		const { source, fonts } = track;
		const manifest = fonts?.manifestUrl;
		const subtitle = source.kind === 'url'
			? this.bytes(source.url, 'subtitle', signal)
			: undefined;
		// Do not await the manifest on the critical path to the first picture.
		let select: ReturnType<typeof parseManifest> | undefined;
		const list = manifest
			? this.bytes(manifest, 'font', signal, (bytes) => {
					const json: ManifestValue = JSON.parse(new TextDecoder().decode(bytes));

					select = parseManifest(json, manifest);
				}).catch((error) => {
					if (!signal.aborted) {
						this.report(new RendererError('libass:font/manifest-invalid', error));
					}

					return undefined;
				})
			: undefined;
		const text = source.kind === 'text'
			? source.text
			: new TextDecoder().decode(await subtitle);

		const references = async () => {
			const refs: AssetRef[] = [];

			if (source.kind === 'url') {
				refs.push({ url: source.url, kind: 'subtitle' });
			}

			await list;

			if (signal.aborted)
				throw new RendererError('libass:track/aborted');

			const direct = fonts?.urls ?? [];
			const urls = new Set(select
				? select(text, direct)
				: direct);

			for (const font of this.options.fallbackFonts ?? []) {
				urls.add(font.url);
			}

			for (const url of urls) {
				refs.push({ url, kind: 'font' });
			}

			return refs;
		};

		return {
			text,
			references,
			pending: Boolean(manifest || fonts?.urls?.length || this.options.fallbackFonts?.length),
		};
	}

	async resolve(track: TrackInput, signal: AbortSignal) {
		const { text, references } = await this.start(track, signal);

		return { text, refs: await references() };
	}

	async fonts(refs: AssetRef[], signal: AbortSignal,
		deliver?: (font: Font) => Promise<void>): Promise<Font[]> {
		const limit = this.options.governor?.maxFontBytes ?? ENGINE_DEFAULTS.maxFontBytes;
		const configured = this.options.fontTiming?.maxConcurrentDownloads;
		const parallel = configured ?? downloadLimit(globalThis.navigator);

		if (!Number.isSafeInteger(parallel) || parallel < 1)
			throw RangeError('maxConcurrentDownloads');

		const queue = refs.filter((ref) => ref.kind === 'font');
		const result: Font[] = [];
		let remaining = limit;

		const reserve = (size: number) => {
			if (size > remaining)
				throw new RendererError('libass:engine/out-of-memory');

			remaining -= size;
		};

		let index = 0;

		const next = async () => {
			while (index < queue.length && !signal.aborted) {
				const slot = index++;
				const ref = queue[slot];

				if (!ref) return;

				const font = await this.readFont(ref.url, signal, limit, reserve);

				if (!font || signal.aborted) continue;

				result[slot] = font;
				await deliver?.(font);
			}
		};

		await Promise.all(Array.from({ length: Math.min(queue.length, parallel) }, next));

		return result.filter(Boolean);
	}

	private async readFont(url: string, signal: AbortSignal, limit: number,
		reserve: (size: number) => void): Promise<Font | undefined> {
		let reserved = 0;

		try {
			const bytes = await this.bytes(url, 'font', signal, async (data) => {
				checkFontSize(data, limit);

				const buffer = data.buffer instanceof ArrayBuffer && !data.byteOffset &&
					data.length === data.buffer.byteLength
					? data.buffer
					: data.slice().buffer;
				const faces = readFaces(buffer);

				if (!faces.length)
					throw new RendererError('libass:font/unreadable');

				// Charge validated bytes before hashing or caching. A slower digest
				// must not change which file fits the remaining per-track budget.
				reserve(data.length);
				reserved = data.length;

				if (!this.options.storage || !globalThis.crypto?.subtle)
					return { faces: [] };

				const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
				const hash = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');

				return { faces: faces.map(({ faceIndex, ...face }) => ({
					...face,
					id: { hash, faceIndex },
					sourceUrl: url,
				})) };
			});

			// A validated cache hit bypasses the callback above.
			if (!reserved) {
				checkFontSize(bytes, limit);
				reserve(bytes.length);
			}

			return { name: url.split(/[?#]/u)[0]?.split('/').pop() || 'font', bytes };
		} catch (error) {
			if (reserved) {
				reserve(-reserved);
			}

			if (signal.aborted)
				throw error;

			this.report(error instanceof RendererError
				? error
				: new RendererError('libass:font/missing', error));

			return undefined;
		}
	}
}

interface ClientResources {
	hardwareConcurrency?: number;
	deviceMemory?: number;
	connection?: { effectiveType?: string; saveData?: boolean };
}

export function downloadLimit(client?: ClientResources): number {
	const network = client?.connection;

	if (network?.saveData || network?.effectiveType?.endsWith('2g'))
		return 1;

	const cores = client?.hardwareConcurrency || ENGINE_DEFAULTS.maxConcurrentDownloads;
	const memory = client?.deviceMemory;
	const ceiling = network?.effectiveType === '3g'
		? 3
		: 12;

	const available = Math.min(cores, memory
		? memory * 2
		: ceiling, ceiling);

	return Math.max(1, Math.floor(available));
}
