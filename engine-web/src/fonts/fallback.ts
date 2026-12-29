// libass resolves each exact face first. It accepts a single default
// family per renderer, so prefer the dialogue style over sign styles.
function basicStyle(name: string) {
	if (/mono|courier|consolas|cousine|menlo|typewriter|inconsolata/iu.test(name))
		return 'mono';

	if (!/sans/iu.test(name) &&
		/serif|times|georgia|garamond|gelasio|baskerville|palatino|cambria|mincho/iu.test(name))
		return 'serif';

	return 'sans';
}

// Every font this package ships for a script carries this family name, so libass searches
// all of them for a letter the chosen face lacks.
const scriptFontFamily = 'NoMercy Fallback';

export function fallbackFamily(header: string, available: readonly string[]): string {
	// The names read from a font file are lowercased; libass matches them in any case.
	if (available.includes(scriptFontFamily.toLowerCase()))
		return scriptFontFamily;

	const styles = header.matchAll(/^[ \t]*Style:[ \t]*([^,\r\n]+),([^,\r\n]+)/gimu);
	let desired = '';

	for (const [, style, family] of styles) {
		if (!family) continue;

		if (!desired) {
			desired = family;
		}

		if (style?.trim().toLowerCase() === 'default') {
			desired = family;
			break;
		}
	}

	const style = basicStyle(desired);

	if (style !== 'sans') {
		const match = available.find((name) => basicStyle(name) === style);

		if (match)
			return match;
	}

	return 'sans-serif';
}
