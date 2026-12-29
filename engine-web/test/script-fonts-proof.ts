import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import type { RendererError } from '../src/index.js';

const script = '../conformance/cases/fonts/every-script.ass';
const picture = '../engine-kmp/build/conformance/every-script-web.png';
const types = new Map([['.js', 'text/javascript'], ['.wasm', 'application/wasm']]);

const server = createServer(async (req, res) => {
	const path = (req.url ?? '/').split('?')[0] ?? '/';

	if (path === '/')
		return res.end('Ready');

	try {
		const data = await readFile(resolve('dist', '.' + path));
		const type = types.get(extname(path)) ?? 'application/octet-stream';

		res.writeHead(200, { 'Content-Type': type });

		return res.end(data);
	} catch {
		res.writeHead(404);

		return res.end();
	}
});

// Where the script places its Japanese line.
const japaneseBand = {
	x: 0,
	y: 166,
	width: 960,
	height: 50,
};
const videoRect = {
	width: 960,
	height: 540,
	x: 0,
	y: 0,
};
const surface = {
	videoRect,
	density: 1,
	screen: videoRect,
	sourceVideo: {
		width: 960,
		height: 540,
		pixelAspect: 1,
	},
};

type Drawing = {
	track: import('../src/index.js').TrackInput;
	surface: import('../src/index.js').Surface;
};

// Runs in the page: load, draw until no new font arrives for a second, keep the picture.
async function draw({ track, surface }: Drawing) {
	const entry = '/index.js';
	const { createLibassEngine, MaskCompositor }: typeof import('../src/index.js') =
		await import(entry);
	const engine = await createLibassEngine();
	const overlay = new MaskCompositor(document.body, false);
	const problems: string[] = [];

	engine.on('error', (error: RendererError) =>
		problems.push(error.code + ' ' + JSON.stringify(error.cause)));

	overlay.setSurface(surface);
	engine.setSurface(surface);

	await engine.loadTrack(track);

	let quiet = performance.now();

	engine.on('fontsReady', () =>
		quiet = performance.now());

	while (performance.now() - quiet < 1500) {
		const frame = await engine.render({
			mediaTimeMs: 1000,
			rate: 0,
			discontinuity: 0,
		});

		overlay.paint(frame);

		await new Promise((next) => setTimeout(next, 50));
	}

	await engine.close();

	return problems;
}

type Case = {
	text: string;
	language?: string;
	offline?: boolean;
	keep?: string;
};

async function run(browser: Browser, port: number, { text, language = '', offline, keep }: Case) {
	const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
	const fonts: string[] = [];

	page.on('request', (request) => {
		const file = /\/shipped\/(?<name>[^/?]+)/u.exec(request.url())?.groups?.['name'];

		if (file) {
			fonts.push(file);
		}
	});

	if (offline) {
		await page.route('**/shipped/**', (route) =>
			route.abort());
	}

	await page.goto('http://127.0.0.1:' + port + '/');
	await page.setContent('<body style="margin:0;background:#202020">');
	const track = {
		id: 'proof',
		source: { kind: 'text', text },
		language,
	} as const;
	const problems = await page.evaluate(draw, { track, surface });

	if (keep !== undefined) {
		await page.screenshot({ path: picture.replace('.png', keep + '.png') });
	}

	const japaneseLine = await page.screenshot({ clip: japaneseBand });

	await page.close();

	return {
		fonts,
		problems,
		japaneseLine,
	};
}

function check(name: string, pass: boolean, detail: object) {
	const verdict = pass
		? 'PASS'
		: 'FAIL';

	console.log(verdict, name, JSON.stringify(detail));

	if (!pass) {
		process.exitCode = 1;
	}
}

const full = await readFile(script, 'utf8');
const latin = full.split('\n').filter((line) => !line.startsWith('Dialogue') || line.includes('Latin'))
	.join('\n');
const japanese = full.split('\n').filter((line) => !line.startsWith('Dialogue') || line.includes('Japanese'))
	.join('\n');
const channel = process.env['CHROME_CHANNEL'];
const browser = await chromium.launch(channel
	? { channel }
	: {});

try {
	await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
	const address = server.address();

	if (!address || typeof address === 'string')
		throw Error('Missing port');

	const port = address.port;
	const all = await run(browser, port, { text: full, keep: '' });
	const plain = await run(browser, port, { text: latin, keep: '-latin' });
	const chineseTrack = {
		text: full,
		language: 'zh-TW',
		keep: '-zh-tw',
	};
	const traditional = await run(browser, port, chineseTrack);
	const offline = await run(browser, port, { text: full, offline: true });
	const missing = offline.problems
		.filter((code) => code.startsWith('libass:font/missing-character'));

	const alone = await run(browser, port, { text: japanese });

	check('every script has its font', all.fonts.length >= 6 && !all.problems.length,
		{ fonts: all.fonts, problems: all.problems });

	check('a Latin track loads nothing', !plain.fonts.length, { fonts: plain.fonts });
	check('a Chinese track takes its forms', traditional.fonts.includes('tc.otf'), { fonts: traditional.fonts });
	check('a Japanese line keeps its forms', alone.japaneseLine.equals(all.japaneseLine), { fonts: alone.fonts });
	check('offline warns once a letter', missing.length >= 10, { missing: missing.length });
} finally {
	await browser.close();
	server.close();
}
