import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Page } from 'playwright';
import { testSurface } from './canvas-tiles.ts';

export async function serve(page: Page) {
	let failFont = false;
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

		if (path === '/worker/default.ttf' && failFont) {
			failFont = false;
			res.writeHead(503, { 'Cache-Control': 'no-store' });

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
			: 404, { 'Content-Type': type, 'Cache-Control': 'no-store' });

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

	return () => {
		failFont = true;
	};
}

export async function checkWorkerStartup(page: Page, fixture: string) {
	await page.evaluate(async ({ text, surface }) => {
		const path = '/index.js';
		const { createLibassEngine, RendererError }: typeof import('../src/index.js') = await import(path);
		const engine = await createLibassEngine();
		const notices: Error[] = [];
		const time = {
			mediaTimeMs: 6500,
			rate: 0,
			discontinuity: 0,
		};

		engine.setSurface(surface);

		engine.on('error', (error) =>
			notices.push(error));

		const load = (script: string) =>
			engine.loadTrack({ id: 'one', source: { kind: 'text', text: script } });

		async function failure(script: string, id: number, severity: string) {
			const error = await load(script).catch((cause: Error) => cause);

			if (id === 7110 && (!(error instanceof RendererError) ||
				!(error.cause instanceof Error) || !error.cause.message.includes('Missing fallback face')))
				throw Error('Expected failure fetching the fallback face, got ' + String(error));

			if (!(error instanceof RendererError) || error.id !== id ||
				error.severity !== severity ||
				engine.state() !== 'failed' || notices.length !== 1 || notices.pop() !== error ||
				(await engine.render(time)).kind !== 'empty')
				throw Error('Expected ' + id + ' with an empty overlay, got ' + String(error));
		}

		try {
			await failure(text, 7110, 'fatal');
			await failure('invalid script', 7104, 'error');
			await load(text);
			const frame = await engine.render(time);

			if (engine.state() !== 'ready' || notices.length || frame.kind !== 'frame' ||
				!frame.images.some((image) => image.pixels.some(Boolean)))
				throw Error('Missing paused cue after the fallback file became available');
		} finally {
			await engine.close();
		}
	}, { text: fixture, surface: testSurface(640, 360) });

	console.log('Worker startup: 7110 for missing fallback, 7104 for invalid script, paused cue restored');
}
