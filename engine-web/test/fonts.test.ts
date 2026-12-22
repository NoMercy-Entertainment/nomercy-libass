import faces from '../../contract/cases/name-table.json' with { type: 'json' };
import { readFontFamilyNames } from '../src/fonts/font-names.js';
import { expect, test } from 'vitest';
import cases from '../../contract/cases/fonts.json' with { type: 'json' };
import { manifestUrls } from '../src/fonts/manifest.js';
import { assFontNames } from '../src/fonts/ass-font-names.js';

test.each(cases)('shared fonts $names', ({ script, manifest, paths, names }) => {
	expect(assFontNames(script)).toEqual(names);
	const base = 'https://example.org/';

	expect(manifestUrls(manifest, base + 'fonts.json',
		script)).toEqual(paths.map((path) => base + path));
});

test.each(faces)('name tables $names', ({ bytes, names }) => {
	const view = Uint8Array.from(atob(bytes), (character) =>
		character.charCodeAt(0));

	expect(readFontFamilyNames(view.buffer)).toEqual(names);
});
