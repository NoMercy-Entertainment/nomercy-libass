import { expect, it, vi } from 'vitest';
import { nativeLog } from '../src/worker/native-log.js';

function recorder() {
	const output = {
		debug: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	};

	return { output, print: nativeLog(output) };
}

it('names a missing character again after the fonts changed', () => {
	const found = vi.fn();
	const print = nativeLog(recorder().output, found);
	const line = '[ass] Glyph 0xD55C not found in font for (Arial, 400, 0)';

	print(line);
	print(line);
	print.fontsChanged();
	print(line);

	const missing = { code: 0xD55C, font: 'Arial' };

	expect(found.mock.calls).toEqual([[missing], [missing]]);
});

it('warns once for a character no font can draw, however often the line is drawn', () => {
	const { output, print } = recorder();

	for (const code of ['0x3010', '0x3011', '0x3010', '0x3011']) {
		print(`[ass] Glyph ${code} not found, selecting one more font for (Droid Sans, 400, 0)`);
		print('[ass] Got a font face that already is available! Skipping.');
		print(`[ass] Glyph ${code} not found, broken font? Trying all charmaps`);
		print(`[ass] Glyph ${code} not found in font for (Droid Sans, 400, 0)`);
	}

	expect(output.warn.mock.calls).toEqual([
		['[ass] Glyph 0x3010 not found in font for (Droid Sans, 400, 0)'],
		['[ass] Glyph 0x3011 not found in font for (Droid Sans, 400, 0)'],
	]);

	expect(output.error).not.toHaveBeenCalled();
});

it('keeps a real failure an error', () => {
	const { output, print } = recorder();

	print('[ass] Error opening memory font');

	expect(output.error.mock.calls).toEqual([['[ass] Error opening memory font']]);
});

it('reports the face libass picked for a requested family', () => {
	const chose = vi.fn();
	const print = nativeLog(recorder().output, undefined, chose);

	print('[ass] fontselect: (Open Sans, 700, 0) -> OpenSans-Bold, 0, OpenSans-Bold');
	print('[ass] fontselect: failed to find any fallback with glyph 0x2B74 for font: (Arial, 400, 0)');

	expect(chose.mock.calls).toEqual([[{
		family: 'Open Sans',
		weight: 700,
		italic: false,
		face: 'OpenSans-Bold',
	}]]);
});

it('remembers once that libass left pieces out, and again for the next picture', () => {
	const print = nativeLog(recorder().output);
	const line = '[ass] Frame exceeds the bitmap memory limit';

	print(line);

	expect(print.takePiecesLeftOut()).toBe(true);
	expect(print.takePiecesLeftOut()).toBe(false);

	print(line);

	expect(print.takePiecesLeftOut()).toBe(true);
});

it('keeps the startup lines out of the console errors', () => {
	const { output, print } = recorder();

	print('[ass] libass API version: 0x1704000');

	expect(output.debug.mock.calls).toEqual([['[ass] libass API version: 0x1704000']]);
	expect(output.error).not.toHaveBeenCalled();
});
