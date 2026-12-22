import pkg from '../package.json' with { type: 'json' };
import type { WorkerFiles } from './worker/protocol.js';

function hosted(renderer: URL, name: string) {
	const url = new URL(name, renderer);

	url.search = renderer.search;

	return url.href;
}

export function workerFiles(url?: URL) {
	if (url) {
		const renderer = new URL(url.href);

		renderer.searchParams.set('v', pkg.version);

		return {
			renderer,
			files: {
				glue: hosted(renderer, './nomercy-libass-worker.js'),
				wasm: hosted(renderer, './nomercy-libass-worker.wasm'),
				data: hosted(renderer, './nomercy-libass-worker.data'),
				font: hosted(renderer, './default.ttf'),
			} as const satisfies WorkerFiles,
		};
	}

	// Keep every path literal so bundlers publish and rewrite each asset independently.
	return {
		renderer: new URL('./worker/renderer.js', import.meta.url),
		files: {
			glue: new URL('./worker/nomercy-libass-worker.js', import.meta.url).href,
			wasm: new URL('./worker/nomercy-libass-worker.wasm', import.meta.url).href,
			data: new URL('./worker/nomercy-libass-worker.data', import.meta.url).href,
			font: new URL('./worker/default.ttf', import.meta.url).href,
		} as const satisfies WorkerFiles,
	};
}
