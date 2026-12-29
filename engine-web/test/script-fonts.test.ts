import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { fallbackFamily } from '../src/fonts/fallback.js';
import { readFontFamilyNames } from '../src/fonts/font-names.js';
import { candidates, ScriptFonts } from '../src/fonts/script-fonts.js';

const shippedKorean = new Uint8Array(readFileSync('../native/fonts/fallback/kr.otf'));
const missing = (code: number) => ({ code, font: 'Arial' });

it.each([
	['Simplified Chinese', 0x8FD9, 'sc'],
	['Korean', 0xD55C, 'kr'],
	['Devanagari', 0x0928, 'devanagari'],
	['Bengali', 0x09AC, 'bengali'],
	['Tamil', 0x0BA4, 'tamil'],
	['symbols and arrows', 0x2192, 'symbols'],
	['emoji', 0x1F600, 'emoji'],
])('takes the %s font for its own letters', (_script, code, font) => {
	expect(candidates(code)[0]).toBe(font);
});

it.each([
	['zh-Hans', 'sc'],
	['zh-TW', 'tc'],
	['zh-Hant-HK', 'tc'],
	['ja', 'sc'],
	['', 'sc'],
])('takes the Chinese forms of a %s track', (language, font) => {
	expect(candidates(0x8FD9, language)[0]).toBe(font);
});

it.each([0x200D, 0xFE0F, 0x0041, 0x10330])('has no font for U+%s', (code) => {
	expect(candidates(code)).toEqual([]);
});

it('tries the next font only when the letter is still missing, then warns once', async () => {
	const load = vi.fn(async () => true);
	const warn = vi.fn();
	const fonts = new ScriptFonts(load, warn);

	for (let report = 0; report < 5; report++) {
		await fonts.miss(missing(0x2192));
	}

	expect(load.mock.calls).toEqual([['base'], ['symbols'], ['symbols2'], ['emoji']]);
	expect(warn.mock.calls).toEqual([[missing(0x2192)]]);
});

it('waits for a font that is on its way', async () => {
	const load = vi.fn(async () => true);
	const fonts = new ScriptFonts(load, vi.fn());

	const arrow = missing(0x2192);
	const nextArrow = missing(0x2193);

	await Promise.all([fonts.miss(arrow), fonts.miss(nextArrow)]);

	expect(load.mock.calls).toEqual([['base'], ['symbols']]);
});

it('puts the forms of a Chinese track ahead of the built-in face', async () => {
	const load = vi.fn(async () => true);
	const fonts = new ScriptFonts(load, vi.fn(), 'zh-TW');

	const han = missing(0x8FD9);
	const face = missing(0x1F600);

	await Promise.all([fonts.miss(han), fonts.miss(face)]);

	expect(load.mock.calls).toEqual([['tc'], ['base'], ['emoji']]);
});

it('makes a shipped font the default once one is registered', () => {
	const registered = readFontFamilyNames(shippedKorean.buffer.slice(shippedKorean.byteOffset,
		shippedKorean.byteOffset + shippedKorean.byteLength));

	expect(fallbackFamily('Style: Default,Arial,38', registered)).toBe('NoMercy Fallback');
});

// libass sizes a letter by its font's Windows ascent and descent, so a taller pair than the
// built-in face's draws a script visibly smaller than the Latin next to it.
function lineHeight(path: string) {
	const bytes = readFileSync(path);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tables = new Map<string, number>();

	for (let index = 0; index < view.getUint16(4); index++) {
		const record = 12 + index * 16;

		tables.set(bytes.toString('latin1', record, record + 4), view.getUint32(record + 8));
	}

	const metrics = Number(tables.get('OS/2'));
	const height = view.getUint16(metrics + 74) + view.getUint16(metrics + 76);

	const head = Number(tables.get('head'));

	return height / view.getUint16(head + 18);
}

it.each(['base.ttf', 'sc.otf', 'tc.otf', 'kr.otf', 'devanagari.ttf', 'bengali.ttf', 'tamil.ttf',
	'symbols.ttf', 'symbols2.ttf', 'emoji.ttf'])('draws %s as large as the built-in face', (name) => {
	const builtIn = lineHeight('../native/fonts/default.ttf');

	expect(lineHeight('../native/fonts/fallback/' + name)).toBeCloseTo(builtIn, 2);
});

it('keeps the letter that waited behind a font that never arrived', async () => {
	const warn = vi.fn();
	const fonts = new ScriptFonts(async () => false, warn);

	const first = missing(0xD55C);
	const second = missing(0xAE00);

	await Promise.all([fonts.miss(first), fonts.miss(second)]);

	expect(warn.mock.calls).toHaveLength(2);
});

it('warns once for each letter when no font can be fetched', async () => {
	const warn = vi.fn();
	const fonts = new ScriptFonts(async () => false, warn);

	for (const code of [0xD55C, 0xD55C, 0xAE00]) {
		await fonts.miss(missing(code));
	}

	expect(warn.mock.calls).toEqual([[missing(0xD55C)], [missing(0xAE00)]]);
});
