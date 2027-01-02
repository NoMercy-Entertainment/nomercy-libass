import type { StoredEntry } from '../contract.js';
import type { FontOrder } from './font-order.js';
import { RendererError } from '../options.js';
import { readFaces } from './font-names.js';

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left === right)
		return true;

	if (left.length !== right.length)
		return false;

	for (let index = 0; index < left.length; index++) {
		if (left[index] !== right[index])
			return false;
	}

	return true;
}

type FaceNames = readonly { names: readonly string[] }[];

type Payload = {
	bytes: Uint8Array;
	faces: FaceNames;
	users: number;
	delivered: boolean;
};

export async function inspectFont(bytes: Uint8Array, url: string, store: boolean,
	reserve: (faces: FaceNames) => void): Promise<StoredEntry> {
	const buffer = bytes.buffer instanceof ArrayBuffer && !bytes.byteOffset &&
		bytes.length === bytes.buffer.byteLength
		? bytes.buffer
		: bytes.slice().buffer;
	const faces = readFaces(buffer);

	if (!faces.length)
		throw new RendererError('libass:font/unreadable');

	// Account for the payload before waiting on a digest or cache write.
	reserve(faces);

	if (!store || !globalThis.crypto?.subtle)
		return { faces: [] };

	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
	const hash = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');

	return { faces: faces.map(({ faceIndex, ...face }) => ({
		...face,
		id: { hash, faceIndex },
		sourceUrl: url,
	})) };
}

// One registration per distinct payload on this track. A failed cache write
// releases only its own reservation, even when another URL is still in flight.
export class FontBatch {
	private readonly files = new Set<Payload>();
	private readonly failures = new Map<string, RendererError>();
	private readonly available = new Set<string>();
	private readonly reported = new Set<string>();
	private readonly requested = new Set<string>();
	private used = 0;

	constructor(readonly limit: number) {}

	claim(url: string) {
		if (this.requested.has(url))
			return false;

		this.requested.add(url);

		return true;
	}

	unclaim(url: string) {
		this.requested.delete(url);
	}

	failed(url: string, error: RendererError) {
		this.failures.set(url, error);
	}

	received(url: string) {
		this.available.add(url);
	}

	* missing(order?: FontOrder) {
		const needed = new Map(order?.required);
		const found = (url: string) =>
			order?.families.get(url)?.forEach((family) => needed.delete(family));

		this.available.forEach(found);

		// A deferred file is not missing: nothing asked for it yet.
		for (const url of order?.deferred.keys() ?? []) {
			found(url);
		}

		// A direct file or collection can provide a name absent from the manifest.
		for (const file of this.files) {
			if (!needed.size) break;

			for (const face of file.faces) {
				face.names.forEach((name) => needed.delete(name.toLowerCase()));
			}
		}

		for (const [url, error] of this.failures) {
			if (!order?.families.has(url)) {
				yield error;
			}
		}

		this.failures.clear();

		for (const [key, family] of needed) {
			if (this.reported.has(key)) continue;

			this.reported.add(key);

			yield RendererError.refused('libass:font/missing', {
				reason: 'missing-family',
				facts: { family },
			});
		}
	}

	reserve(bytes: Uint8Array, faces: FaceNames): Payload {
		if (bytes.length > this.limit)
			throw new RendererError('libass:font/unreadable');

		for (const file of this.files) {
			if (equalBytes(file.bytes, bytes)) {
				file.users++;

				return file;
			}
		}

		if (this.used + bytes.length > this.limit)
			throw new RendererError('libass:engine/out-of-memory');

		const file = {
			bytes,
			faces,
			users: 1,
			delivered: false,
		};

		this.used += bytes.length;
		this.files.add(file);

		return file;
	}

	release(file: Payload | undefined) {
		if (!file) return;

		file.users--;

		if (!file.users) {
			this.files.delete(file);
			this.used -= file.bytes.length;
		}
	}
}
