type Output = Pick<Console, 'debug' | 'warn' | 'error'>;

const startup = /^(?:Added subtitle file|libass (?:API|source)|Shaper:|fontselect: .* -> |Using font provider)/iu;
const fontSearch = /^(?:Glyph 0x[\da-f]+ not found, |Got a font face that already is available)/iu;
const missingGlyph = /^Glyph 0x[\da-f]+ not found in font for /iu;

// libass repeats its font search for every frame it draws, so a problem is reported once.
export function nativeLog(output: Output) {
	const reported = new Set<string>();

	return (line: string) => {
		const message = line.replace(/^\[ass\] /u, '');

		if (startup.test(message) || fontSearch.test(message)) {
			output.debug(line);

			return;
		}

		if (reported.has(message)) return;

		reported.add(message);

		if (missingGlyph.test(message)) {
			output.warn(line);
		} else {
			output.error(line);
		}
	};
}
