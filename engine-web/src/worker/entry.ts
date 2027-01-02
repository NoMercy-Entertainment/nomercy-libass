import type { SelectedFace } from '../contract.js';
import type { Command, MissingCharacter, Reply, WorkerFiles, WorkerRequest } from './protocol.js';
import { FrameLimitError } from './masks.js';
import { Native, type Module } from './native.js';
import { nativeLog } from './native-log.js';

declare function importScripts(url: string): void;

declare function NoMercyLibass(options: {
	printErr: (line: string) => void;
	locateFile: (name: string, prefix: string) => string;
}): Promise<Module>;

declare function postMessage(reply: Reply, transfer: Transferable[]): void;

const missing: MissingCharacter[] = [];
const faces: SelectedFace[] = [];
const log = nativeLog(console, (letter) =>
	missing.push(letter), (face) =>
	faces.push(face));

async function initialize(files?: WorkerFiles) {
	if (!files)
		throw Error('Missing worker files');

	importScripts(files.glue);
	const api = await NoMercyLibass({
		locateFile(name, prefix) {
			if (name.endsWith('.wasm'))
				return files.wasm;

			if (name.endsWith('.data'))
				return files.data;

			return prefix + name;
		},
		printErr: log,
	});
	const response = await fetch(files.font);

	if (!response.ok)
		throw Error('Missing fallback face');

	const bytes = new Uint8Array(await response.arrayBuffer());

	api.FS.writeFile('/fonts/fallback.ttf', bytes);

	return new Native(api);
}

// The commands that change what the engine holds and answer with nothing.
function apply(engine: Native, command: Command) {
	if (command.kind === 'load' || command.kind === 'font') {
		log.fontsChanged();
	}

	if (command.kind === 'load') {
		engine.load(command);
	}

	if (command.kind === 'font') {
		engine.addFont(command.font);
	}

	if (command.kind === 'clear') {
		engine.clear();
	}

	if (command.kind === 'add-events' || command.kind === 'drop-events' ||
		command.kind === 'clear-events') {
		engine.change(command);
	}

	if (command.kind === 'prepare') {
		engine.prepare(command.time, command.canvas);

		// A prepared picture with pieces left out is drawn live, so that it is reported.
		if (log.takePiecesLeftOut()) {
			engine.refusePreparation();
		}
	}
}

function execute(engine: Native, command: Command, id: number): Reply {
	log.takePiecesLeftOut();
	apply(engine, command);

	const reply: Reply = { id };

	if (command.kind === 'render') {
		const images = engine.render(command, (pixels) => {
			reply.canvas = pixels;
		});

		if (images) {
			reply.images = images;
		}

		// libass warns at every draw; only a picture that is new is reported.
		if (log.takePiecesLeftOut() && images) {
			reply.piecesLeftOut = true;
		}
	}

	if (missing.length) {
		reply.missing = missing.splice(0);
	}

	if (faces.length) {
		reply.faces = faces.splice(0);
	}

	return reply;
}

let native: Promise<Native> | undefined;

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
	const { id, command, files } = event.data;
	let engine: Native;

	try {
		native ??= initialize(files);
		engine = await native;
	} catch (error) {
		postMessage({
			id,
			error: String(error),
			unavailable: true,
		}, []);

		return;
	}

	try {
		const reply = execute(engine, command, id);

		const transfer = reply.images
			? reply.images.map((image) => image.pixels.buffer)
			: [];

		if (reply.canvas) {
			transfer.push(reply.canvas.bytes.buffer);
		}

		postMessage(reply, transfer);
	} catch (error) {
		if (command.kind === 'render' && error instanceof FrameLimitError) {
			postMessage({ id, overBudget: true }, []);

			return;
		}

		postMessage({ id, error: String(error) }, []);
	}
};
