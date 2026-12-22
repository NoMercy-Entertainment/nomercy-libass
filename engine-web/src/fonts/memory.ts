import type { RendererStorage, StoredAsset } from '../contract.js';

export function memoryStorage(limitBytes: number) {
	const files = new Map<string, StoredAsset>();
	const holders = new Map<string, Set<string>>();
	let size = 0;

	function trim() {
		for (const [url, asset] of files) {
			if (size <= limitBytes) break;

			if (holders.get(url)?.size) continue;

			files.delete(url);
			size -= asset.bytes.length;
		}
	}

	function release(url: string, owner: string) {
		const set = holders.get(url);

		set?.delete(owner);

		if (!set?.size) {
			holders.delete(url);
		}
	}

	return {
		async get(url) {
			const file = files.get(url);

			if (!file)
				return null;

			files.delete(url);
			files.set(url, file);

			return file;
		},
		async put(url, bytes, entry) {
			if (bytes.length > limitBytes) return;

			size += bytes.length - (files.get(url)?.bytes.length ?? 0);
			files.delete(url);
			files.set(url, { ...entry, bytes });
			trim();
		},
		async findFont(name) {
			const key = name.trim().toLowerCase();
			const matches = (value: string) => value.toLowerCase() === key;
			const faces = [...files.values()].flatMap((file) => file.faces);

			return faces.filter((face) => face.names.some(matches));
		},
		lease(url, owner) {
			const owners = holders.get(url) ?? new Set<string>();

			holders.set(url, owners.add(owner));

			return {
				release() {
					release(url, owner);
					trim();
				},
			};
		},
		async release(owner) {
			for (const url of holders.keys()) {
				release(url, owner);
			}

			trim();
		},
	} as const satisfies RendererStorage;
}
