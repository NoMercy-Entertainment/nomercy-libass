import type { RendererStorage, StoredAsset, StoredEntry } from '../contract.js';
import { equalBytes } from './font-batch.js';

type Content = {
	bytes: Uint8Array;
	hash?: string;
	urls: Set<string>;
};

class MemoryFiles {
	private readonly files = new Map<string, { asset: StoredAsset; content: Content }>();
	private readonly recent = new Set<Content>();
	private size = 0;

	constructor(private readonly limit: number, private readonly held: (url: string) => boolean) {}

	private touch(content: Content) {
		this.recent.delete(content);
		this.recent.add(content);
	}

	private retain(url: string, bytes: Uint8Array, hash?: string) {
		// Share verified font data only after each source has been fetched.
		if (hash) {
			for (const file of this.recent) {
				if (file.hash === hash && equalBytes(file.bytes, bytes)) {
					file.urls.add(url);
					this.touch(file);

					return file;
				}
			}
		}

		const file = {
			bytes,
			urls: new Set([url]),
			...(hash && { hash }),
		};

		this.recent.add(file);
		this.size += bytes.length;

		return file;
	}

	list() {
		return [...this.files].map(([url, { asset }]) =>
			({
				url,
				size: asset.bytes.length,
				faces: asset.faces,
			}));
	}

	clear() {
		this.files.clear();
		this.recent.clear();
		this.size = 0;
	}

	remove(url: string) {
		const content = this.files.get(url)?.content;

		if (!content) return;

		this.files.delete(url);
		content.urls.delete(url);

		if (!content.urls.size) {
			this.size -= content.bytes.length;
			this.recent.delete(content);
		}
	}

	trim() {
		for (const content of this.recent) {
			if (this.size <= this.limit) break;

			if ([...content.urls].some(this.held)) continue;

			for (const url of content.urls) {
				this.remove(url);
			}
		}
	}

	get(url: string) {
		const file = this.files.get(url);

		if (!file)
			return null;

		this.touch(file.content);

		return file.asset;
	}

	put(url: string, bytes: Uint8Array, entry: StoredEntry) {
		if (bytes.length > this.limit) return;

		this.remove(url);
		const content = this.retain(url, bytes, entry.faces[0]?.id.hash);

		this.files.set(url, { asset: { ...entry, bytes: content.bytes }, content });
		this.trim();
	}

	find(name: string) {
		const key = name.trim().toLowerCase();
		const matches = (value: string) => value.toLowerCase() === key;
		const faces = [...this.files.values()].flatMap((file) => file.asset.faces);

		return faces.filter((face) => face.names.some(matches));
	}
}

function drop(leases: Map<string, Set<{ owner: string }>>, url: string, key: { owner: string }) {
	const active = leases.get(url);

	if (active?.delete(key) && !active.size) {
		leases.delete(url);
	}
}

export function memoryStorage(limitBytes: number) {
	const leases = new Map<string, Set<{ owner: string }>>();
	const files = new MemoryFiles(limitBytes, (url) =>
		leases.has(url));

	return {
		get: async (url) => files.get(url),
		put: async (url, bytes, entry) => files.put(url, bytes, entry),
		findFont: async (name) => files.find(name),
		list: async () => files.list(),
		delete: async (url) => files.remove(url),
		clearMemory: async () => files.clear(),
		lease(url, owner) {
			const key = { owner };
			const active = leases.get(url) ?? new Set<{ owner: string }>();

			leases.set(url, active.add(key));

			return {
				release() {
					drop(leases, url, key);
					files.trim();
				},
			};
		},
		async release(owner) {
			for (const [url, active] of leases) {
				for (const key of active) {
					if (key.owner === owner) {
						drop(leases, url, key);
					}
				}
			}

			files.trim();
		},
	} as const satisfies RendererStorage;
}
