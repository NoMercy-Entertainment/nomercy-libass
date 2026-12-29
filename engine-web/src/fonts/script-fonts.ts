// The fonts this package ships for scripts the built-in face lacks. A file is fetched
// only after libass reports a letter that no loaded font can draw.
import type { MissingCharacter } from '../worker/protocol.js';

export type ScriptFont =
	'base' | 'sc' | 'tc' | 'kr' | 'devanagari' | 'bengali' | 'tamil' | 'symbols' | 'symbols2' | 'emoji';

// Keep every path literal so bundlers publish and hash each file on its own.
export function scriptFontUrl(name: ScriptFont): string {
	const urls = {
		base: () => new URL('../shipped/base.ttf', import.meta.url),
		sc: () => new URL('../shipped/sc.otf', import.meta.url),
		tc: () => new URL('../shipped/tc.otf', import.meta.url),
		kr: () => new URL('../shipped/kr.otf', import.meta.url),
		devanagari: () => new URL('../shipped/devanagari.ttf', import.meta.url),
		bengali: () => new URL('../shipped/bengali.ttf', import.meta.url),
		tamil: () => new URL('../shipped/tamil.ttf', import.meta.url),
		symbols: () => new URL('../shipped/symbols.ttf', import.meta.url),
		symbols2: () => new URL('../shipped/symbols2.ttf', import.meta.url),
		emoji: () => new URL('../shipped/emoji.ttf', import.meta.url),
	};

	return urls[name]().href;
}

const invisible = /\p{Default_Ignorable_Code_Point}/u;
const han = /\p{Script=Han}|[\u3000-\u303F\uFF00-\uFF60]/u;
const chinese = /^zh\b/iu;
const traditional = /^zh\b.*\b(?:hant|tw|hk|mo)\b/iu;
// Any Han letter names the fonts that hold the forms of a language.
const hanSample = 0x4E00;
const blocks: readonly (readonly [number, number, readonly ScriptFont[]])[] = [
	[0x0900, 0x097F, ['devanagari']],
	[0x0980, 0x09FF, ['bengali']],
	[0x0B80, 0x0BFF, ['tamil']],
	[0x1100, 0x11FF, ['kr']],
	[0x1CD0, 0x1CFF, ['devanagari']],
	[0x2000, 0x2BFF, ['symbols', 'symbols2', 'emoji']],
	[0x3130, 0x318F, ['kr']],
	[0x4DC0, 0x4DFF, ['symbols', 'symbols2']],
	[0xA8E0, 0xA8FF, ['devanagari']],
	[0xA960, 0xA97F, ['kr']],
	[0xAC00, 0xD7FF, ['kr']],
	[0xFFA0, 0xFFDC, ['kr']],
	[0x11FC0, 0x11FFF, ['tamil']],
	[0x1D000, 0x1D7FF, ['symbols', 'symbols2']],
	[0x1F000, 0x1F2FF, ['symbols', 'symbols2', 'emoji']],
	[0x1F300, 0x1FAFF, ['emoji', 'symbols2']],
];

const none: readonly ScriptFont[] = [];
const simplifiedFirst = ['sc', 'tc'] as const satisfies readonly ScriptFont[];
const traditionalFirst = ['tc', 'sc'] as const satisfies readonly ScriptFont[];

// The fonts that may hold a letter, best first. The track language picks the Chinese forms.
export function candidates(code: number, language = '') {
	const character = String.fromCodePoint(code);

	if (invisible.test(character))
		return none;

	if (han.test(character))
		return traditional.test(language)
			? traditionalFirst
			: simplifiedFirst;

	const block = blocks.find(([first, last]) => code >= first && code <= last);

	return block
		? block[2]
		: none;
}

// The built-in face draws Han in Japanese forms, so libass never reports them as missing.
// A Chinese track asks for its own forms with its first Han letter.
export function chineseLetter(text: string, language = ''): MissingCharacter | undefined {
	const found = chinese.test(language)
		? /\p{Script=Han}/u.exec(text)
		: null;
	const code = found?.[0].codePointAt(0);

	return code === undefined
		? undefined
		: { code, font: '' };
}

export class ScriptFonts {
	private readonly asked = new Set<ScriptFont>();
	private readonly pending = new Map<ScriptFont, Promise<boolean>>();
	private readonly warned = new Set<number>();

	constructor(private readonly load: (name: ScriptFont) => Promise<boolean>,
		private readonly warn: (missing: MissingCharacter) => void,
		private readonly language = '') {}

	// libass searches the shipped family in the order its fonts went in. The built-in face
	// (base) goes in ahead and keeps the letters it has; only the forms of a Chinese track
	// go in before it.
	private async inTurn(name: ScriptFont) {
		const forms = chinese.test(this.language)
			? candidates(hanSample, this.language)[0]
			: undefined;

		if (name === 'base') {
			await (forms && this.pending.get(forms));
		} else if (name !== forms) {
			await this.arrival('base');
		}

		return this.load(name);
	}

	private async request(name: ScriptFont): Promise<boolean> {
		this.asked.add(name);
		const loading = this.inTurn(name);

		this.pending.set(name, loading);

		try {
			return await loading;
		} finally {
			this.pending.delete(name);
		}
	}

	// Settles true when a font is in that was not there when the letter was reported.
	private arrival(name: ScriptFont): Promise<boolean> {
		const loading = this.pending.get(name);

		if (loading)
			return loading;

		if (this.asked.has(name))
			return Promise.resolve(false);

		return this.request(name);
	}

	// Call for every report. A letter still missing after a font moves on to the next one.
	async miss(missing: MissingCharacter): Promise<void> {
		const fonts = candidates(missing.code, this.language);

		// A font that arrives redraws the line, so libass reports again what is still missing.
		// One that never arrives is reported once, so the letter must go on from here.
		for (const name of fonts) {
			if (await this.arrival(name)) return;
		}

		if (!fonts.length || this.warned.has(missing.code)) return;

		this.warned.add(missing.code);
		this.warn(missing);
	}
}
