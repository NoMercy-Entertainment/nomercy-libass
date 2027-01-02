import type { SelectedFace } from '../contract.js';
import type { MissingCharacter } from './protocol.js';

type Output = Pick<Console, 'debug' | 'warn' | 'error'>;

const startup = /^(?:Added subtitle file|libass (?:API|source)|Shaper:|fontselect: .* -> |Using font provider)/iu;
const fontSearch = /^(?:Glyph 0x[\da-f]+ not found, |Got a font face that already is available)/iu;
const missingGlyph = /^Glyph 0x[\da-f]+ not found in font for /iu;
const missingLetter = /^Glyph 0x(?<code>[\da-f]+) not found in font for \((?<font>[^,]*),/iu;

// "fontselect: (family, weight, italic) -> file or name, index, PostScript name"
const selection =
	/^fontselect: \((?<family>.*), (?<weight>\d+), (?<italic>\d+)\) -> .*, -?\d+, (?<face>.*)$/u;

function selectedFace(message: string): SelectedFace | undefined {
	const parts = selection.exec(message)?.groups;

	if (!parts) return;

	return {
		family: String(parts['family']),
		weight: Number(parts['weight']),
		italic: parts['italic'] !== '0',
		face: String(parts['face']),
	};
}

// Printed by native/patches/libass/frame-memory.patch.
const frameOverLimit = 'Frame exceeds the bitmap memory limit';

// libass repeats its font search for every frame it draws, so a problem is reported once.
export function nativeLog(output: Output, found?: (missing: MissingCharacter) => void,
	chose?: (face: SelectedFace) => void) {
	const reported = new Set<string>();
	let piecesLeftOut = false;

	const print = (line: string) => {
		const message = line.replace(/^\[ass\] /u, '');
		const face = selectedFace(message);

		piecesLeftOut ||= message === frameOverLimit;

		if (face) {
			chose?.(face);
		}

		if (startup.test(message) || fontSearch.test(message)) {
			output.debug(line);

			return;
		}

		if (reported.has(message)) return;

		reported.add(message);
		const letter = missingLetter.exec(message)?.groups;

		if (letter) {
			found?.({ code: Number.parseInt(String(letter['code']), 16), font: String(letter['font']) });
		}

		if (missingGlyph.test(message)) {
			output.warn(line);
		} else {
			output.error(line);
		}
	};

	const takePiecesLeftOut = () => {
		const left = piecesLeftOut;

		piecesLeftOut = false;

		return left;
	};

	// A new font may hold a letter that was missing, so the next report counts again.
	return Object.assign(print, {
		fontsChanged: () => reported.clear(),
		takePiecesLeftOut,
	});
}
