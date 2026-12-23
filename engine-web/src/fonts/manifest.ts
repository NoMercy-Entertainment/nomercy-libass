import type { FontOrder } from './font-order.js';
import { assFontNames, collectFonts } from './ass-font-names.js';

const keys = ['url', 'file', 'file_name', 'path', 'href'];
const extension = /\.(?:ttf|otf|woff2?|ttc|eot)$/iu;

function pathOf(url: string) {
	return url.replace(/[?#].*$/u, '');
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
	const fonts = entries(value).filter((font) => extension.test(pathOf(font.path)));

	if (!fonts.length && !(Array.isArray(value) && !value.length))
		throw Error('Invalid font manifest');

	const named = Array.isArray(value) && fonts.every((font) => font.family.length > 0);
	const location = pathOf(url);
	const base = location.slice(0, location.lastIndexOf('/') + 1);
	const resolve = (path: string) =>
		/^https?:\/\//iu.test(path)
			? path
			: base + path.replace(/^\//u, '');
	const listed = new Set(fonts.map(({ path }) => resolve(path)));

	const select = (names: string[], direct: readonly string[] = [], order?: FontOrder) => {
		const required = new Set(names.map((name) => name.toLowerCase()));
		const needed = (name: string) => required.has(name.toLowerCase());
		const selected = fonts.filter((font) => !named || font.family.some(needed))
			.map(({ path, family }) => {
				const file = resolve(path);

				if (named) {
					order?.candidate(file, family);
				}

				return file;
			});

		return direct.filter((path) => !listed.has(path)).concat(selected);
	};

	return { named, select };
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
