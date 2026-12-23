import { checkCueBoundaries } from './cue-boundaries.ts';
import { checkCanvasTiles } from './canvas-tiles.ts';
import { checkFallbackSize } from './fallback-size.ts';
import { checkOverlayTransitions } from './overlay-transitions.ts';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium, firefox, webkit, type Page } from 'playwright';

async function measure(page: Page) {
	const errors: string[] = [];

	page.on('console', (message) => {
		if (message.type() === 'error') {
			errors.push(message.text());
		}
	});

	page.on('pageerror', (error) =>
		errors.push(error.message));

	const server = createServer(async (req, res) => {
		const path = req.url ?? '';

		if (path === '/') {
			res.setHeader('content-type', 'text/html');

			return res.end('<!doctype html>');
		}

		if (path === '/favicon.ico') {
			res.writeHead(204);

			return res.end();
		}

		if (!/^\/(?:worker\/|fonts\/)?[a-z0-9-]+\.(?:js|ttf|wasm|data)$/iu.test(path)) {
			res.writeHead(404);

			return res.end();
		}

		const file = path === '/face.ttf'
			? '../conformance/testdata/golden-ass/fonts/gelasio_regular.ttf'
			: join('dist', path);
		const type = extname(file) === '.js'
			? 'text/javascript'
			: 'application/' + extname(file).slice(1);
		const bytes = await readFile(file).catch(() => undefined);

		res.writeHead(bytes
			? 200
			: 404, { 'Content-Type': type });

		res.end(bytes);
	});

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');

	page.on('close', () =>
		server.close());

	const address = server.address();

	if (!address || typeof address === 'string')
		throw Error('Missing port');

	await page.goto('http://127.0.0.1:' + address.port);
	const fixture = await readFile('../conformance/testdata/golden-ass/static-dialogue/fixture.ass', 'utf8');
	const extra = 'Dialogue: 0,0:15:00.00,0:15:00.04,Default,,0,0,0,,A short line in a later scene.\n';
	const text = fixture + '\n' + extra.repeat(26433 - fixture.split('Dialogue:').length + 1);
	const result = await page.evaluate(async (script) => {
		const path = '/index.js';
		const { createLibassEngine }: typeof import('../src/index.js') = await import(path);
		const calls: { url: string; elapsed: number }[] = [];
		const start = performance.now();
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const engine = await createLibassEngine({
			fontTiming: { maxConcurrentDownloads: 2 },
			fetch: async (url, _kind, signal) => {
				calls.push({ url, elapsed: performance.now() - start });

				if (url === '/sub.ass')
					return new TextEncoder().encode(script);

				if (url === '/fonts.json') {
					await blocked;

					return new TextEncoder().encode('["face.ttf","pending.ttf"]');
				}

				// Keep an unrelated face pending until teardown. The paused cue
				// must repaint in the first face without a second video sample.
				if (url === '/pending.ttf')
					return new Promise<Uint8Array>((_resolve, reject) =>
						signal.addEventListener('abort', () => reject(Error('closed')), { once: true }));

				return new Uint8Array(await (await fetch(url)).arrayBuffer());
			},
		});
		const size = { width: 640, height: 360 };

		engine.setSurface({
			videoRect: {
				x: 0,
				y: 0,
				...size,
			},
			screen: size,
			density: 1,
			sourceVideo: { ...size, pixelAspect: 1 },
		});

		engine.on('error', (error) =>
			console.error(error.message, String(error.cause)));

		const ready = new Promise<number>((resolve) => engine.on('fontsReady', resolve));
		const loaded = await engine.loadTrack({
			id: 'one',
			source: { kind: 'url', url: '/sub.ass' },
			fonts: { manifestUrl: '/fonts.json' },
		});

		const capture = async () => {
			const frame = await engine.render({
				mediaTimeMs: 6500,
				rate: 0,
				discontinuity: 0,
			});

			if (frame.kind !== 'frame')
				throw Error('Missing paused cue: ' + frame.kind);

			return frame.images.map((image) => image.pixels.reduce((sum,
				byte) => sum + byte, 0)).join(',');
		};

		const fallback = await capture();
		const firstMs = performance.now() - start;

		release();

		if (loaded.events !== 26433)
			throw Error('Unexpected event count');

		if (await ready !== loaded.token)
			throw Error('Wrong track');

		const actual = await capture();
		const stats = engine.stats();

		await engine.close();

		return {
			calls,
			firstMs,
			stats,
			fallback,
			actual,
		};
	}, text);

	console.log({
		bytes: text.length,
		calls: result.calls,
		firstMs: result.firstMs,
		stats: result.stats,
		changed: result.actual !== result.fallback,
		errors: errors.slice(0, 5),
	});

	if (!result.fallback || result.fallback === result.actual || result.stats.fonts !== 1 ||
		result.calls.map((call) => call.url).join() !== '/sub.ass,/fonts.json,/face.ttf,/pending.ttf' ||
		errors.length)
		throw Error('Expected fallback before manifest, followed by a real face on the same paused cue');
}

async function launch() {
	switch (process.env.BROWSER) {
		case 'firefox': return firefox.launch();
		case 'webkit': return webkit.launch();
		case 'chromium': return chromium.launch();
		default: return chromium.launch({ channel: 'chrome' });
	}
}

const browser = await launch();

try {
	const page = await browser.newPage();
	const timer = setTimeout(() => {
		void page.close();
	}, 15000);

	try {
		await measure(page);
		await checkFallbackSize(page);
		await checkCanvasTiles(page);
		await checkOverlayTransitions(page);
		await checkCueBoundaries(page);
	} finally {
		clearTimeout(timer);
	}
} finally {
	await browser.close();
}
