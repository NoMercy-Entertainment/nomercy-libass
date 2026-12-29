import { execFileSync } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { build, createServer, preview } from 'vite';

const files = ['renderer.js', 'nomercy-libass-worker.js', 'nomercy-libass-worker.wasm',
	'nomercy-libass-worker.data', 'default.ttf'];

async function install(root: string) {
	const npm = process.env.npm_execpath;

	if (!npm)
		throw Error('Run with npm run test:package');

	const name = execFileSync(process.execPath, [npm, 'pack', '--silent', '--pack-destination', root],
		{ encoding: 'utf8' }).trim().split('\n').pop();

	if (!name?.endsWith('.tgz'))
		throw Error('Missing npm archive');

	await writeFile(join(root, 'package.json'), '{"private":true,"type":"module"}');

	execFileSync(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund',
		join(root, name)], { cwd: root });

	const source = await readFile('test/vite-app.ts', 'utf8');

	await writeFile(join(root, 'main.ts'),
		source.replace('../src/index.js', '@nomercy-entertainment/nomercy-libass'));

	await writeFile(join(root, 'index.html'), '<!doctype html><body><script type="module" src="./main.ts"></script>');
	await mkdir(join(root, 'public'));
	await copyFile('../conformance/cases/fallback-size.ass', join(root, 'public/sample.ass'));
}

async function checkNotices(root: string) {
	const folder = join(root, 'node_modules/@nomercy-entertainment/nomercy-libass');

	for (const name of ['README.md', 'dist/LICENSE', 'dist/THIRD-PARTY-NOTICES.md']) {
		const text = await readFile(join(folder, name), 'utf8');

		if (!text.includes('Apache License'))
			throw Error('Missing license text in ' + name);
	}
}

async function compileAlone(root: string) {
	// Vite strips types. Check the installed declarations with no ambient player or Node types.
	const config = 'compile-alone.json';

	await copyFile('../contract/cases/lifecycle/' + config, join(root, config));

	execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', config],
		{ cwd: root, stdio: 'inherit' });

	console.log('contract/cases/lifecycle/compile-alone passed');
}

function requested(seen: Set<string>, production: boolean) {
	const assets = new Map<string, string>();

	for (const path of seen) {
		const name = production
			? path.replace(/-[\w-]{8}\.(?=js$|wasm$|data$|ttf$)/u, '.')
			: path;

		if (production && path === name) continue;

		for (const file of files) {
			if (name.endsWith('/' + file)) {
				assets.set(file, path);
			}
		}
	}

	for (const file of files) {
		if (!assets.has(file))
			throw Error('Missing ' + file + ' in ' + [...seen].join(', '));
	}

	return assets;
}

async function checkPainted(page: Page) {
	const painted = await page.locator('canvas').evaluate((element) => {
		if (!(element instanceof HTMLCanvasElement))
			return false;

		const pixels = element.getContext('2d')?.getImageData(0, 0, element.width, element.height);

		return pixels?.data.some((value, index) => index % 4 === 3 && value > 0);
	});

	if (!painted)
		throw Error('Empty subtitle');
}

async function check(browser: Browser, url: string, production: boolean) {
	const page = await browser.newPage();
	const seen = new Set<string>();

	page.context().on('response', (response) => {
		const path = new URL(response.url()).pathname;

		if (response.ok()) {
			seen.add(path);
		}
	});

	page.on('pageerror', (error) =>
		console.error(error));

	try {
		await page.goto(url);
		await page.waitForFunction(() => document.title.length > 0);
		const title = await page.title();

		if (title !== 'painted')
			throw Error(title);

		await checkPainted(page);

		const assets = requested(seen, production);

		console.log(url, 'rendered a subtitle with all five files', Object.fromEntries(assets));

		return assets;
	} finally {
		await page.close();
	}
}

async function verify(root: string, browser: Browser) {
	const config = {
		root,
		configFile: false,
	} as const;
	const dev = await createServer(config);

	try {
		await dev.listen();
		const address = dev.resolvedUrls?.local[0];

		if (!address)
			throw Error('Dev server did not start');

		await check(browser, address, false);
	} finally {
		await dev.close();
	}

	const before = await checkBuild(root, browser);
	const worker = join(root, 'node_modules/@nomercy-entertainment/nomercy-libass/dist/worker/renderer.js');

	await appendFile(worker, '\n// cache invalidation probe\n');
	const after = await checkBuild(root, browser);

	if (before.get('renderer.js') === after.get('renderer.js'))
		throw Error('Browser reused the previous renderer address after a worker change');
}

// The app publishes every shipped font under a content hash, with nothing to set up.
async function checkShippedFonts(root: string) {
	const built = await readdir(join(root, 'dist/assets'));
	const shipped = await readdir('../native/fonts/fallback');

	for (const name of shipped.filter((file) => /\.(?:otf|ttf)$/u.test(file))) {
		const [stem, extension] = name.split('.');
		const hashed = new RegExp(`^${stem}-[\\w-]{8}\\.${extension}$`, 'u');

		if (!built.some((file) => hashed.test(file)))
			throw Error('The app build did not publish ' + name);
	}
}

async function checkBuild(root: string, browser: Browser) {
	const config = { root, configFile: false } as const;

	await build(config);
	await checkShippedFonts(root);
	const production = await preview(config);

	try {
		const address = production.resolvedUrls?.local[0];

		if (!address)
			throw Error('Preview did not start');

		return await check(browser, address, true);
	} finally {
		await production.close();
	}
}

const prefix = join(tmpdir(), 'libass-vite-');
const root = await mkdtemp(prefix);

try {
	await install(root);
	await checkNotices(root);
	await compileAlone(root);
	const browser = await chromium.launch();

	try {
		await verify(root, browser);
	} finally {
		await browser.close();
	}
} finally {
	await rm(root, { force: true, recursive: true });
}
