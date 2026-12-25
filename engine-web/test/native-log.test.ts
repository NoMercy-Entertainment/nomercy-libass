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

it('keeps the startup lines out of the console errors', () => {
	const { output, print } = recorder();

	print('[ass] libass API version: 0x1704000');

	expect(output.debug.mock.calls).toEqual([['[ass] libass API version: 0x1704000']]);
	expect(output.error).not.toHaveBeenCalled();
});
