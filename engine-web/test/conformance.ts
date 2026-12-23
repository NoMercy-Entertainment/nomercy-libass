import { checkStraightAlpha } from './straight-alpha.ts';
import { checkCanvasTiles, testSurface } from './canvas-tiles.ts';
import { checkFallbackSize } from './fallback-size.ts';
import { checkOverlayTransitions } from './overlay-transitions.ts';
import { createServer, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium, firefox } from 'playwright';
import ts from 'typescript';

const root = resolve('dist');
const types = new Map([['.js', 'text/javascript'], ['.wasm', 'application/wasm']]);
const probes = new Map<string, string>();

for (const name of ['gpu-probe', 'chunk-probe', 'pixel-comparison']) {
	const source = await readFile('test/' + name + '.ts', 'utf8');

	const script = ts.transpileModule(source, {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
	});

	probes.set('/' + name + '.js', script.outputText);
}

function emptyResponse(res: ServerResponse) {
	res.writeHead(204);

	return res.end();
}

const server = createServer(async (req, res) => {
	const probe = req.url && probes.get(req.url);

	if (probe) {
		res.writeHead(200, { 'Content-Type': 'text/javascript' });

		return res.end(probe);
	}

	if (req.url === '/favicon.ico')
		return emptyResponse(res);

	const frame = /^\/([a-z0-9]+-\d+\.argb\.z)$/u.exec(req.url ?? '');
	const path = frame
		? resolve('../engine-kmp/build/conformance', frame[1] ?? '')
		: resolve(root, '.' + req.url);

	if (path === root)
		return res.end('Ready');

	try {
		if (!frame && !path.startsWith(root + sep))
			throw Error('Invalid path');

		const data = await readFile(path);

		res.writeHead(200,
			{ 'Content-Type': types.get(extname(path)) ?? 'application/octet-stream' });

		res.end(data);
	} catch {
		res.writeHead(404);
		res.end();
	}
});
const canvas = process.env.CANVAS === '1';
const gpu = process.env.GPU === '1';

if (canvas && gpu)
	throw Error('Run CANVAS=1 and GPU=1 separately');

const headless = process.env.HEADED !== '1';
const browser = process.env.FIREFOX === '1'
	? await firefox.launch({ headless })
	: await chromium.launch({ headless,
			...(process.env.CHROME_CHANNEL && { channel: process.env.CHROME_CHANNEL }) });

try {
	await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
	const address = server.address();

	if (!address || typeof address === 'string')
		throw Error('Missing port');

	const page = await browser.newPage();

	page.on('pageerror', console.error);

	page.on('console', (msg) => {
		if (msg.type() === 'error') {
			console.error(msg.text());
		}
	});

	await page.goto('http://127.0.0.1:' + address.port);
	await checkFallbackSize(page);
	await checkCanvasTiles(page);
	await checkStraightAlpha(page, gpu);
	await checkOverlayTransitions(page);

	if (gpu) {
		await page.evaluate(async ({ surface, small }) => {
			const path = '/gpu-probe.js';
			const probe: typeof import('./gpu-probe.ts') = await import(path);

			await probe.checkGpu(surface, small);
		}, { surface: testSurface(16, 16, 2, 3), small: testSurface(4, 4) });

		console.log('WebGL context loss and Canvas fallback verified');
	}

	const chunks = await readFile('../conformance/cases/chunks.txt', 'utf8');
	let checked = 0;
	let differences = 0;

	for (const record of chunks.trim().split(/\r?\n/u)) {
		const [name, rate] = record.split(' ');
		const text = await readFile('../conformance/cases/' + name + '.ass', 'utf8');
		const baseline = await readFile('../engine-kmp/build/conformance/' + name + '-' + rate + '.txt', 'utf8');
		const actual = await page.evaluate(async (input) => {
			const path = '/chunk-probe.js';
			const probe: typeof import('./chunk-probe.ts') = await import(path);

			return probe.checkChunk(input);
		}, {
			text,
			fps: Number(rate),
			name,
			gpu,
			canvas,
			surface: testSurface(320, 180),
		});
		const expected = baseline.trim().split(/\r?\n/u);

		if (expected.length !== actual.lines.length)
			throw Error('Frame count mismatch');

		const failed = actual.lines.filter((line, i) => line !== expected[i]);

		differences += failed.length + actual.failures;
		checked += actual.lines.length;

		console.log(record, actual.lines.length, 'frames, mismatches',
			failed.length, failed[0] ?? '', canvas
				? 'Canvas failures'
				: 'GPU failures', actual.failures, 'max delta', actual.maximum);
	}

	console.log(checked, 'frames checked,', differences, 'differences');

	if (differences) {
		process.exitCode = 1;
	}
} finally {
	await browser.close();
	server.close();
}
