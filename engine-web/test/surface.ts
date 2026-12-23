export function testSurface(width: number, height: number, x = 0, y = 0) {
	return {
		videoRect: {
			width,
			height,
			x,
			y,
		},
		density: 1,
		screen: { width, height },
		sourceVideo: {
			width,
			height,
			pixelAspect: 1,
		},
	};
}
