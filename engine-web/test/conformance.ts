import { testSurface } from './surface.ts';
import { checkFallbackSize, checkOverlays, checkTrackParts } from './browser-checks.ts';
import { probes } from './browser-probes.ts';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium, firefox } from 'playwright';

const root = resolve('dist');
const frames = process.env.REFERENCE_FRAMES ?? '../engine-kmp/build/conformance';
const types = new Map([['.js', 'text/javascript'], ['.wasm', 'application/wasm']]);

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

	const frame = /^\/([a-z0-9-]+-\d+(?:x\d+)?\.argb\.z)$/u.exec(req.url ?? '');
	const path = frame
		? resolve(frames, frame[1] ?? '')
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

async function comparisons() {
	const cases = '../conformance/cases/';
	const masks = await readFile(cases + 'masks.sha256', 'utf8');
	const surfaces = await readFile(cases + 'surfaces.sha256', 'utf8');
	const chunks = await readFile(cases + 'chunks.txt', 'utf8');
	const lines = chunks.trim().split(/\r?\n/u);
	const names = new Set(lines.map((line) => String(line.split(' ')[0])));

	names.add('fallback-size');

	const sizes = await readFile(cases + 'surfaces.txt', 'utf8');
	const matrices = new Map<string, 'bt601' | 'bt709'>();

	for (const source of sizes.trim().split(/\r?\n/u)) {
		const [size, matrix] = source.split(' ');

		if (!size || (matrix !== 'bt601' && matrix !== 'bt709'))
			throw Error('Invalid comparison surface');

		matrices.set(size, matrix);

		for (const name of names) {
			lines.push(name + ' ' + size);
		}
	}

	const hashes = (masks.trim() + '\n' + surfaces.trim()).split(/\r?\n/u);

	if (hashes.length !== lines.length || hashes.some((row, i) => !row.startsWith(lines[i] + ' ')))
		throw Error('Incomplete mask comparison matrix');

	return {
		names,
		hashes,
		matrices,
	};
}

const canvas = process.env.CANVAS === '1';
const gpu = process.env.GPU === '1';
// WebGL and libmpv each round a blend their own way, so they may be one step off.
const tolerance = canvas && !process.env.REFERENCE_FRAMES
	? 0
	: 1;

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
	await checkOverlays(page, gpu);

	if (gpu) {
		await page.evaluate(async ({ surface, small }) => {
			const path = '/checks/gpu-probe.js';
			const probe: typeof import('./gpu-probe.ts') = await import(path);

			await probe.checkGpu(surface, small);
		}, { surface: testSurface(16, 16, 2, 3), small: testSurface(4, 4) });

		console.log('WebGL context loss and Canvas fallback verified');
	}

	let checked = 0;
	let differences = 0;

	const { names, hashes, matrices } = await comparisons();

	await checkTrackParts(page, names);

	for (const row of hashes) {
		const [name, rate, hash] = row.split(' ');
		const record = name + ' ' + rate;

		if (!name || !rate)
			throw Error('Invalid comparison record');

		const [width, height] = rate.split('x').map(Number);
		const matrix = height
			? matrices.get(rate)
			: 'bt601';

		if (!matrix)
			throw Error('Missing source colour matrix');

		const surface = width && height
			? testSurface(width, height)
			: testSurface(320, 180);
		const sourceVideo = {
			...surface.sourceVideo,
			matrix,
			range: 'tv',
		} as const;
		const stem = name + '-' + rate;
		const text = await readFile('../conformance/cases/' + name + '.ass', 'utf8');
		const baseline = await readFile('../engine-kmp/build/conformance/' + stem + '.txt', 'utf8');

		if (createHash('sha256').update(baseline.replaceAll('\r\n', '\n')).digest('hex') !== hash)
			throw Error('Unexpected JVM mask digest for ' + record);

		const actual = await page.evaluate(async (input) => {
			const path = '/checks/chunk-probe.js';
			const probe: typeof import('./chunk-probe.ts') = await import(path);

			return probe.checkChunk(input);
		}, {
			text,
			fps: height
				? 1
				: Number(rate),
			stem,
			gpu,
			canvas,
			tolerance,
			surface: { ...surface, sourceVideo },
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
