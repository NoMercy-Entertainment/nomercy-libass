import type { WorkerFiles } from './worker/protocol.js';

export function workerFiles(url?: URL) {
	if (url) {
		return {
			glue: new URL('./nomercy-libass-worker.js', url).href,
			wasm: new URL('./nomercy-libass-worker.wasm', url).href,
			data: new URL('./nomercy-libass-worker.data', url).href,
			font: new URL('./default.ttf', url).href,
		} as const satisfies WorkerFiles;
	}

	// Keep every path literal so bundlers publish and rewrite each asset independently.
	return {
		glue: new URL('./worker/nomercy-libass-worker.js', import.meta.url).href,
		wasm: new URL('./worker/nomercy-libass-worker.wasm', import.meta.url).href,
		data: new URL('./worker/nomercy-libass-worker.data', import.meta.url).href,
		font: new URL('./worker/default.ttf', import.meta.url).href,
	} as const satisfies WorkerFiles;
}
