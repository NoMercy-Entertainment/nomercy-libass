// mpv 0.37 treats an absent YCbCr Matrix as TV.601 in basic compatibility mode.
export function usesTv601(script: string) {
	let info = false;
	let convert = true;

	for (const match of script.matchAll(/^[ \t\uFEFF]*(\[.*\]|YCbCr Matrix:.*)$/gim)) {
		const line = match[0].trim();

		if (line.startsWith('[')) {
			info = line.toLowerCase() === '[script info]';
		} else if (info) {
			convert = line.slice(line.indexOf(':') + 1).trim().toLowerCase() === 'tv.601';
		}
	}

	return convert;
}

function chroma(difference: number, weight: number) {
	const code = 128 + difference * 112 / (255 * (1 - weight));

	return (Math.round(code) - 128) * 255 / 112;
}

function byte(value: number) {
	const rounded = Math.round(value);

	return Math.min(255, Math.max(0, rounded));
}

// Quantize the intermediate limited-range YCbCr codes, preserving ASS transparency.
export function tv601To709(colour: number) {
	const inputRed = colour >>> 24;
	const inputGreen = colour >>> 16 & 255;
	const inputBlue = colour >>> 8 & 255;
	const luma = 0.299 * inputRed + 0.587 * inputGreen + 0.114 * inputBlue;
	const y = Math.round(luma * 219 / 255) * 255 / 219;
	const red = y + chroma(inputRed - luma, 0.299) * (1 - 0.2126);
	const blue = y + chroma(inputBlue - luma, 0.114) * (1 - 0.0722);
	const green = (y - 0.2126 * red - 0.0722 * blue) / 0.7152;

	return (byte(red) << 24 | byte(green) << 16 | byte(blue) << 8 | colour & 255) >>> 0;
}
