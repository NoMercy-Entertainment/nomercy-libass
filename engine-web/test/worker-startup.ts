import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { Page } from 'playwright';
import { probes } from './browser-probes.ts';

async function asset(path: string, res: ServerResponse) {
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
}

function handler(shouldFail: () => boolean) {
	return async (req: IncomingMessage, res: ServerResponse) => {
		const path = req.url ?? '';
		const probe = probes.get(path);

		if (probe) {
			res.writeHead(200, { 'Content-Type': 'text/javascript' });

			return res.end(probe);
		}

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

		if (path === '/worker/default.ttf' && shouldFail()) {
			res.writeHead(503, { 'Cache-Control': 'no-store' });

			return res.end();
		}

		await asset(path, res);
	};
}

export async function serve(page: Page) {
	let failFont = false;
	const server = createServer(handler(() => {
		const fail = failFont;

		failFont = false;

		return fail;
	}));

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
	await page.evaluate(async (text) => {
		const path = '/checks/startup-errors.js';
		const probe: typeof import('./startup-errors.ts') = await import(path);

		await probe.checkWorkerStartup(text);
	}, fixture);

	console.log('Worker startup: 7110 for missing fallback, 7104 for invalid script, paused cue restored');
}
