import type { FontOrder } from './font-order.js';
import { assFontNames, collectFonts } from './ass-font-names.js';

const keys = ['url', 'file', 'file_name', 'path', 'href'];
const extension = /\.(?:ttf|otf|woff2?|ttc|eot)$/iu;
const encodedBytes = /(?:%[\da-f]{2})+/giu;

function pathOf(url: string) {
	return url.replace(/[?#].*$/u, '');
}

function percentDecoded(run: string) {
	const bytes = run.slice(1).split('%').map((pair) => Number.parseInt(pair, 16));

	return new TextDecoder().decode(new Uint8Array(bytes));
}

// The server encodes direct addresses, not the names inside the manifest. Letter case can differ too.
function fileKey(url: string) {
	return pathOf(url).replace(encodedBytes, percentDecoded).toLowerCase();
}

export type ManifestValue = string | number | null | boolean | ManifestValue[] |
	{ [key: string]: ManifestValue };

type Candidate = { path: string; family: string[] };

function entries(value: ManifestValue): Candidate[] {
	if (typeof value === 'string')
		return [{ path: value, family: [] }];

	if (Array.isArray(value))
		return value.flatMap(entries);

	if (!value || typeof value !== 'object')
		return [];

	const map = new Map<string, ManifestValue>(Object.entries(value));

	for (const key of keys) {
		const path = map.get(key);
		const family = map.get('family');

		if (typeof path === 'string') {
			return [{ path, family: Array.isArray(family)
				? family.filter((item): item is string => typeof item === 'string')
				: [] }];
		}
	}

	return [...map.values()].flatMap(entries);
}

export function manifestUrls(value: ManifestValue, url: string, script: string,
	direct?: readonly string[]): string[] {
	const manifest = parseManifest(value, url);

	return manifest.select(manifest.named
		? assFontNames(script)
		: [], direct);
}

export function parseManifest(value: ManifestValue, url: string) {
	const location = pathOf(url);
	const base = location.slice(0, location.lastIndexOf('/') + 1);
	const resolve = (path: string) =>
		/^https?:\/\//iu.test(path)
			? path
			: base + path.replace(/^\//u, '');
	const fonts = entries(value).filter((font) => extension.test(pathOf(font.path)))
		.map(({ path, family }) => ({ path: resolve(path), family }));

	if (!fonts.length && !(Array.isArray(value) && !value.length))
		throw Error('Invalid font manifest');

	const named = Array.isArray(value) && fonts.every((font) => font.family.length > 0);

	return { named, select: selector(fonts, named) };
}

function familiesByFile(fonts: readonly Candidate[]) {
	const listed = new Map<string, string[]>();

	for (const { path, family } of fonts) {
		const key = fileKey(path);
		const known = listed.get(key);

		listed.set(key, known
			? known.concat(family)
			: family);
	}

	return listed;
}

function selector(fonts: readonly Candidate[], named: boolean) {
	const listed = familiesByFile(fonts);

	// Names left out: nothing is known about the text yet, so every font is needed.
	return (names: string[] | undefined, direct: readonly string[] = [], order?: FontOrder) => {
		const required = names && new Set(names.map((name) => name.toLowerCase()));
		const needed = (families: string[]) =>
			!named || !required || families.some((name) => required.has(name.toLowerCase()));
		const provided = new Set(direct.map(fileKey));
		const given = direct.filter((url) => {
			const families = listed.get(fileKey(url));

			return !families || needed(families);
		});
		const added = fonts.filter(({ path, family }) =>
			needed(family) && !provided.has(fileKey(path))).map(({ path }) => path);
		const selected = given.concat(added);

		for (const url of selected) {
			const families = listed.get(fileKey(url));

			if (named && families) {
				order?.candidate(url, families);
			}
		}

		return selected;
	};
}

export async function selectFiles(catalog: ReturnType<typeof parseManifest>,
	text: string, signal: AbortSignal, direct?: readonly string[], order?: FontOrder) {
	let names: string[] = [];

	if (catalog.named) {
		names = order
			? await collectFonts(text, order, signal)
			: assFontNames(text);
	}

	return catalog.select(names, direct, order);
}
