import { checkAheadParity } from './ahead-parity.ts';
import { checkFontAliases, checkColorAndMemory, checkOverlays, checkFallbackSize } from './browser-checks.ts';
import { checkWorkerStartup, serve } from './worker-startup.ts';
import { checkTrackState } from './track-state.ts';
import { checkCueBoundaries } from './cue-boundaries.ts';
import { readFile } from 'node:fs/promises';
import { chromium, firefox, webkit, type Page } from 'playwright';

function monitor(page: Page) {
	const errors: string[] = [];

	page.on('console', (message) => {
		if (message.type() === 'error') {
			errors.push(message.text());
		}
	});

	page.on('pageerror', (error) =>
		errors.push(error.message));

	return errors;
}

async function measure(page: Page, fixture: string, errors: string[], named = false) {
	const extra = 'Dialogue: 0,0:15:00.00,0:15:00.04,Default,,0,0,0,,A short line in a later scene.\n';
	const later = named
		? extra.replace('Default', 'Top')
		: extra;
	const text = fixture + '\n' + later.repeat(26433 - fixture.split('Dialogue:').length + 1);
	const result = await page.evaluate(async ({ script, ordered }) => {
		const path = '/checks/delayed-font.js';
		const probe: typeof import('./delayed-font.ts') = await import(path);

		return probe.delayedFont(script, ordered);
	}, { script: text, ordered: named });

	console.log({
		bytes: text.length,
		calls: result.calls,
		firstMs: result.firstMs,
		stats: result.stats,
		changed: result.actual !== result.fallback,
		errors: errors.slice(0, 5),
	});

	if (!result.fallback || result.fallback === result.actual || result.stats.fonts !== 1 ||
		result.calls.map((call) => call.url).join() !== '/sub.ass,/fonts.json?group=season/1,/face.ttf,/pending.ttf' ||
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
		const failNextFallback = await serve(page);
		const fixture = await readFile('../conformance/testdata/golden-ass/static-dialogue/fixture.ass', 'utf8');

		const errors = monitor(page);

		await measure(page, fixture, errors);
		const credits = fixture.replace('Style: Top,Arimo', 'Style: Top,Credits');

		await measure(page, credits.replaceAll(',Top,', ',Default,'), errors, true);
		await checkFontAliases(page, fixture);
		await checkFallbackSize(page);
		await checkColorAndMemory(page);
		await checkOverlays(page, false);
		await checkCueBoundaries(page);
		await checkTrackState(page);
		await checkAheadParity(page);
		failNextFallback();
		await checkWorkerStartup(page, fixture);
	} finally {
		clearTimeout(timer);
	}
} finally {
	await browser.close();
}
