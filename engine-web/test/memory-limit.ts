import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';

const heapLimit = 256 * 1024 * 1024;
const frameLimitMs = 2000;
const moments = [0, 1500, 5500, 9500, 12000, 36000];

const frame = {
	width: 854,
	height: 480,
	sourceWidth: 854,
	sourceHeight: 480,
	aspect: 1,
	zoomX: 1,
	zoomY: 1,
	scale: 1,
	limit: 64 * 1024 * 1024,
	force: true,
};

// Runs the built renderer unchanged and reports its wasm heap, which only ever grows.
const harness = `
let api;
importScripts('nomercy-libass-worker.js');
const create = self.NoMercyLibass;
self.NoMercyLibass = async (options) => (api = await create(options));
const load = importScripts.bind(self);
self.importScripts = () => {};
load('renderer.js');
const render = self.onmessage;
self.onmessage = async (event) => {
	await render(event);
	postMessage({ heap: api?.HEAPU8.byteLength ?? 0 });
};
`;

const types = new Map([
	['', 'text/plain'],
	['js', 'text/javascript'],
	['wasm', 'application/wasm'],
]);

async function body(name: string) {
	if (name === 'harness.js')
		return harness;

	if (!name)
		return 'Ready';

	return readFile(resolve('dist/worker', name));
}

const server = createServer(async (req, res) => {
	const name = basename(req.url ?? '');

	if (name === 'favicon.ico') {
		res.writeHead(204);

		return res.end();
	}

	const extension = name.split('.').pop() ?? '';

	res.writeHead(200, { 'Content-Type': types.get(extension) ?? 'application/octet-stream' });

	return res.end(await body(name));
});

type Reply = {
	heap: number;
	took: number;
	failure: string;
};

// Runs in the page: one command to the worker, answered with the heap it left.
function post({ worker, command }: { worker: Worker; command: object }) {
	const at = (name: string) => new URL(name, location.href).href;
	const files = {
		glue: at('nomercy-libass-worker.js'),
		wasm: at('nomercy-libass-worker.wasm'),
		data: at('nomercy-libass-worker.data'),
		font: at('default.ttf'),
	};
	const start = performance.now();
	let failure = '';

	return new Promise<Reply>((done, fail) => {
		worker.onerror = (event) => fail(Error(event.message));

		worker.onmessage = (event) => {
			if (!('heap' in event.data)) {
				failure = event.data.error
					? JSON.stringify(event.data.error)
					: '';

				return;
			}

			done({
				heap: event.data.heap,
				took: performance.now() - start,
				failure,
			});
		};

		worker.postMessage({
			id: 1,
			command,
			files,
		});
	});
}

async function measure(page: Page, text: string) {
	const worker = await page.evaluateHandle(() => new Worker('harness.js'));
	const send = (command: object) => page.evaluate(post, { worker, command });
	const load = {
		kind: 'load',
		text,
		fonts: [],
		glyphs: 1500,
		megabytes: 16,
	};
	const replies = [await send(load)];
	let slowest = 0;

	for (const time of moments) {
		const reply = await send({
			...frame,
			kind: 'render',
			time,
		});

		replies.push(reply);
		slowest = Math.max(slowest, reply.took);
	}

	return {
		slowest,
		heap: Math.max(...replies.map((reply) => reply.heap)),
		failure: replies.map((reply) => reply.failure).join(''),
	};
}

const channel = process.env['CHROME_CHANNEL'];
const browser = await chromium.launch(channel
	? { channel }
	: {});

try {
	await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
	const address = server.address();

	if (!address || typeof address === 'string')
		throw Error('Missing port');

	for (const name of ['tiny-play-res-1.bin', 'tiny-play-res-2.bin']) {
		const page = await browser.newPage();
		const text = await readFile('../conformance/cases/memory/' + name, 'utf8');

		await page.goto('http://127.0.0.1:' + address.port + '/');
		const { heap, slowest, failure } = await measure(page, text);
		const mebibytes = Math.round(heap / 1024 / 1024);

		console.log(name, 'heap', mebibytes, 'MiB, slowest', Math.round(slowest), 'ms', failure);

		if (failure || !heap || heap > heapLimit || slowest > frameLimitMs) {
			process.exitCode = 1;
		}

		await page.close();
	}
} finally {
	await browser.close();
	server.close();
}
