import type { StoredEntry } from '../contract.js';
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

type Payload = {
	bytes: Uint8Array;
	users: number;
	delivered: boolean;
};

export async function inspectFont(bytes: Uint8Array, url: string, store: boolean,
	reserve: () => void): Promise<StoredEntry> {
	const buffer = bytes.buffer instanceof ArrayBuffer && !bytes.byteOffset &&
		bytes.length === bytes.buffer.byteLength
		? bytes.buffer
		: bytes.slice().buffer;
	const faces = readFaces(buffer);

	if (!faces.length)
		throw new RendererError('libass:font/unreadable');

	// Account for the payload before waiting on a digest or cache write.
	reserve();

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
	private used = 0;

	constructor(readonly limit: number) {}

	reserve(bytes: Uint8Array): Payload {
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
			users: 1,
			delivered: false,
		};

		this.used += bytes.length;
		this.files.add(file);

		return file;
	}

	release(file: Payload) {
		file.users--;

		if (!file.users) {
			this.files.delete(file);
			this.used -= file.bytes.length;
		}
	}
}
