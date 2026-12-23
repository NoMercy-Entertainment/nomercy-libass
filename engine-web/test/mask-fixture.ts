export const base = {
	token: 1,
	generation: 1,
	nextChangeAtMs: null,
};

export const rect = (x: number, y: number, width: number,
	height: number, colour: number, alpha = 255) =>
	({
		x,
		y,
		width,
		height,
		colour,
		pixels: new Uint8Array(width * height).fill(alpha),
	});

export const unchanged = { ...base, kind: 'unchanged' as const };
