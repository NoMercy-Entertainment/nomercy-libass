import type { Command, Reply } from './protocol.js';
import { Native, type Module } from './native.js';

declare function importScripts(url: string): void;

declare function NoMercyLibass(options: { printErr: (line: string) => void }): Promise<Module>;

declare function postMessage(reply: Reply, transfer: Transferable[]): void;

importScripts('./nomercy-libass-worker.js');
const native = NoMercyLibass({
	printErr(line) {
		if (/^(?:\[ass\] )?(?:Added subtitle file|libass (?:API|source)|Shaper:|fontselect: .* -> |Using font provider)/iu.test(line)) {
			console.debug(line);
		} else {
			console.error(line);
		}
	},
}).then(async (api) => {
	const response = await fetch('./default.ttf');

	if (!response.ok)
		throw Error('Missing fallback face');

	const bytes = new Uint8Array(await response.arrayBuffer());

	api.FS.writeFile('/fonts/fallback.ttf', bytes);

	return new Native(api);
});

self.onmessage = async (event: MessageEvent<{ id: number; command: Command }>) => {
	const { id, command } = event.data;

	try {
		const engine = await native;

		if (command.kind === 'load') {
			engine.load(command);
		}

		if (command.kind === 'font') {
			engine.addFont(command.font);
		}

		if (command.kind === 'clear') {
			engine.clear();
		}

		if (command.kind === 'prepare') {
			engine.prepare(command.time, command.canvas);
		}

		const reply: Reply = { id };

		if (command.kind === 'render') {
			const images = engine.render(command, (pixels) => {
				reply.canvas = pixels;
			});

			if (images) {
				reply.images = images;
			}
		}

		const transfer = reply.images?.map((image) => image.pixels.buffer) ?? [];

		if (reply.canvas) {
			transfer.push(reply.canvas.bytes.buffer);
		}

		postMessage(reply, transfer);
	} catch (error) {
		postMessage({ id, error: String(error) }, []);
	}
};
