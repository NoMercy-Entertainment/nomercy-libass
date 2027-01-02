import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';

const heapLimit = 256 * 1024 * 1024;
const frameLimitMs = 2000;
const wideHeapLimit = 1024 * 1024 * 1024;
const wideMaskLimit = 1024 * 1024 * 1024;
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
	piecesLeftOut: boolean;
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
	let piecesLeftOut = false;

	return new Promise<Reply>((done, fail) => {
		worker.onerror = (event) => fail(Error(event.message));

		worker.onmessage = (event) => {
			if (!('heap' in event.data)) {
				failure = event.data.error
					? JSON.stringify(event.data.error)
					: '';

				piecesLeftOut = event.data.piecesLeftOut === true;

				return;
			}

			done({
				heap: event.data.heap,
				took: performance.now() - start,
				failure,
				piecesLeftOut,
			});
		};

		worker.postMessage({
			id: 1,
			command,
			files,
		});
	});
}

async function measure(page: Page, text: string, maskLimit: number) {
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
			limit: maskLimit,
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
		piecesLeftOut: replies.some((reply) => reply.piecesLeftOut),
	};
}

// A made-up big track: 50 windows of 10 seconds with 300 different drawings each.
const windows = 50;
const seeks = 20;
const windowMs = 10_000;
const linesPerWindow = 300;
const header = [
	'[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1920', 'PlayResY: 1080', '',
	'[V4+ Styles]', 'Format: Name, Fontname, Fontsize, PrimaryColour', 'Style: Sign,Roboto,48,&H00FFFFFF', '',
	'[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', '',
].join('\n');

function drawing(number: number) {
	const size = 80 + number % 160;
	const points = [...new Array(40).keys()].map(
		(i) => (i * 37 + number) % size + ' ' + (i * 53 + number * 3) % size);

	return 'm 0 0 l ' + points.join(' ');
}

function windowEvents(index: number) {
	return [...new Array(linesPerWindow).keys()].map((line) => {
		const number = index * linesPerWindow + line;
		const place = (number * 131 % 1700) + ',' + (number * 71 % 900);
		const tags = '{\\an7\\pos(' + place + ')\\blur' + (number % 4) + '\\frz' + (number % 360) + '\\p1}';

		return {
			number,
			startMs: index * windowMs + line * 10,
			durationMs: windowMs - line * 10,
			data: number + ',0,Sign,,0,0,0,,' + tags + drawing(number),
		};
	});
}

async function playWindow(send: (command: object) => Promise<Reply>, index: number) {
	const from = index * windowMs;
	const replies = [
		await send({ kind: 'add-events', events: windowEvents(index) }),
		await send({ kind: 'drop-events', positionMs: from }),
	];

	for (const time of [from + 1000, from + 5000, from + 9500]) {
		replies.push(await send({
			...frame,
			kind: 'render',
			time,
		}));
	}

	return replies;
}

async function measureParts(page: Page) {
	const worker = await page.evaluateHandle(() => new Worker('harness.js'));
	const send = (command: object) => page.evaluate(post, { worker, command });
	const replies = [await send({
		kind: 'load',
		text: header,
		events: [],
		fonts: [],
		glyphs: 1500,
		megabytes: 16,
	})];

	for (let index = 0; index < windows; index++) {
		replies.push(...await playWindow(send, index));
	}

	const played = Math.max(...replies.map((reply) => reply.heap));

	for (let seek = 0; seek < seeks; seek++) {
		replies.push(await send({ kind: 'clear-events' }),
			...await playWindow(send, seek * 17 % windows));
	}

	return {
		played,
		heap: Math.max(...replies.map((reply) => reply.heap)),
		failure: replies.map((reply) => reply.failure).join(''),
	};
}

function mebibytes(bytes: number) {
	return Math.round(bytes / 1024 / 1024);
}

async function checkParts(page: Page) {
	const { played, heap, failure } = await measureParts(page);

	console.log('track in parts: 50 windows heap', mebibytes(played), 'MiB, after 20 seeks',
		mebibytes(heap), 'MiB, limit', mebibytes(heapLimit), 'MiB', failure);

	if (failure || !heap || heap > heapLimit) {
		process.exitCode = 1;
	}
}

// Wide letters fill libass's own bitmap limit. The mask budget is out of the way,
// so that the report can only come from libass.
async function checkWideLetters(page: Page) {
	const text = await readFile('../conformance/cases/memory/wide-letters.bin', 'utf8');
	const { heap, failure, piecesLeftOut } = await measure(page, text, wideMaskLimit);

	console.log('wide-letters.bin heap', mebibytes(heap), 'MiB, limit', mebibytes(wideHeapLimit),
		'MiB, pieces left out', piecesLeftOut, failure);

	if (failure || !heap || heap > wideHeapLimit || !piecesLeftOut) {
		process.exitCode = 1;
	}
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
		const { heap, slowest, failure } = await measure(page, text, frame.limit);
		const mebibytes = Math.round(heap / 1024 / 1024);

		console.log(name, 'heap', mebibytes, 'MiB, slowest', Math.round(slowest), 'ms', failure);

		if (failure || !heap || heap > heapLimit || slowest > frameLimitMs) {
			process.exitCode = 1;
		}

		await page.close();
	}

	const page = await browser.newPage();

	await page.goto('http://127.0.0.1:' + address.port + '/');
	await checkParts(page);
	await checkWideLetters(page);
	await page.close();
} finally {
	await browser.close();
	server.close();
}
