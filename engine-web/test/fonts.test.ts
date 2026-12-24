import faces from '../../contract/cases/name-table.json' with { type: 'json' };
import { readFontFamilyNames } from '../src/fonts/font-names.js';
import { expect, test } from 'vitest';
import cases from '../../contract/cases/fonts.json' with { type: 'json' };
import sources from '../../contract/cases/font-sources.json' with { type: 'json' };
import { createLibassEngine } from '../src/index.js';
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

test.each(sources.locations)('resolve $file from $manifest', ({ manifest, file, expected }) => {
	expect(manifestUrls([file], manifest, sources.script)).toEqual([expected]);
});

test.each(sources.cases)('shared selection $description', async ({ manifest, direct, expected }) => {
	const base = 'https://example.org/files/';
	const engine = await createLibassEngine({
		fetch: async (url) => {
			expect(url).toBe(base + 'fonts.json');

			return new TextEncoder().encode(JSON.stringify(manifest));
		},
	});

	try {
		const refs = await engine.fontsFor({
			id: 'one',
			source: { kind: 'text', text: sources.script },
			fonts: {
				manifestUrl: base + 'fonts.json',
				urls: direct?.map((url) => base + url) ?? [],
			},
		});

		expect(refs.map((ref) => ref.url)).toEqual(expected.map((url) => base + url));
	} finally {
		await engine.close();
	}
});
