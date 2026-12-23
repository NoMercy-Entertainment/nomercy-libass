import type { MaskCompositor } from '../src/index.js';
import type { Surface } from '../src/contract.js';

const base = {
	token: 1,
	generation: 1,
	nextChangeAtMs: null,
};
const mask = {
	...base,
	kind: 'frame' as const,
	waitingLines: 0,
	images: [{
		x: 0,
		y: 0,
		width: 1,
		height: 1,
		colour: 0xff000000,
		pixels: new Uint8Array([255]),
	}],
};
const unchanged = { ...base, kind: 'unchanged' as const };

function testAlpha(overlay: MaskCompositor, context: WebGL2RenderingContext |
	CanvasRenderingContext2D) {
	const sample = () => {
		if (context instanceof CanvasRenderingContext2D)
			return context.getImageData(0, 0, 2, 1).data.join();

		const pixels = new Uint8Array(8);

		context.readPixels(0, 15, 2, 1, context.RGBA, context.UNSIGNED_BYTE, pixels);

		return pixels.join();
	};

	overlay.paint(mask);
	overlay.paint(unchanged);

	if (sample() !== '255,0,0,255,0,0,0,0')
		throw Error('Expected transparent pixels outside the subtitle');

	overlay.paint({ ...base, kind: 'empty' });
	overlay.paint(unchanged);

	if (sample() !== '0,0,0,0,0,0,0,0')
		throw Error('The previous mask survived a clear');
}

const solid = (x: number, y: number, width: number,
	height: number, colour: number) =>
	({
		x,
		y,
		width,
		height,
		colour,
		pixels: new Uint8Array(width * height).fill(255),
	});

function checkClipping(overlay: MaskCompositor, gl: WebGL2RenderingContext) {
	overlay.paint({ ...mask, images: [
		solid(-1, -1, 4, 4, 0xff000000),
		solid(2, 1, 3, 3, 0x00ff007f),
		solid(12, 12, 6, 6, 0x0000ff00),
		solid(16, 1, 2, 2, 0xffffffff),
	] });

	const pixel = (x: number, y: number) => {
		const buf = new Uint8Array(4);

		gl.readPixels(x, 15 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);

		return buf.join();
	};

	if (pixel(0, 0) !== '255,0,0,255' || pixel(2, 1) !== '127,128,0,255' ||
		pixel(2, 3) !== '0,128,0,128' || pixel(4, 1) !== '0,128,0,128' ||
		pixel(6, 6) !== '0,0,0,0' || pixel(15, 15) !== '0,0,255,255')
		throw Error('Clipped or translucent overlay blended incorrectly');

	overlay.paint({ ...mask, images: [solid(2, 1, 3, 3, 0x00ff007f)] });

	if (pixel(2, 1) !== '0,128,0,128' || pixel(15, 15) !== '0,0,0,0')
		throw Error('Previous mask leaked into a transparent frame');
}

function checkCopies(overlay: MaskCompositor, gl: WebGL2RenderingContext) {
	// A fresh overlay has a transparent background. Only the overlap
	// between the clipped first two masks needs a framebuffer copy.
	const copy = gl.copyTexSubImage2D;
	const regions: number[][] = [];

	gl.copyTexSubImage2D = function (...args) {
		regions.push(args.slice(2));
		copy.apply(this, args);
	};

	try {
		checkClipping(overlay, gl);

		if (JSON.stringify(regions) !== '[[0,0,2,13,1,2]]')
			throw Error('Unexpected framebuffer copies ' + JSON.stringify(regions));
	} finally {
		gl.copyTexSubImage2D = copy;
	}
}

function checkResize(overlay: MaskCompositor, gl: WebGL2RenderingContext, small: Surface) {
	// A tiny player must not retain the old fullscreen scratch buffer.
	const upload = gl.texImage2D;
	const allocations: number[][] = [];

	gl.texImage2D = new Proxy(upload, {
		apply(target, self, args) {
			if (args[2] === gl.RGBA8 && args[8] === null) {
				allocations.push([args[3], args[4]]);
			}

			return Reflect.apply(target, self, args);
		},
	});

	try {
		overlay.setSurface(small);
		overlay.clear();

		if (JSON.stringify(allocations) !== '[[1,1]]')
			throw Error('Oversized scratch texture after resizing');
	} finally {
		gl.texImage2D = upload;
	}
}

async function checkFallback(overlay: MaskCompositor) {
	overlay.paint(mask);

	overlay.paint({
		...base,
		kind: 'held',
		reason: 'engine-restarting',
	});

	const canvas = document.querySelector('canvas');
	const ext = canvas?.getContext('webgl2')?.getExtension('WEBGL_lose_context');

	if (!canvas || !ext)
		throw Error('Cannot exercise WebGL context loss');

	const lost = new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => reject(Error('Context loss timeout')), 3000);

		canvas.addEventListener('webglcontextlost', () => {
			clearTimeout(timeout);
			resolve();
		});
	});

	ext.loseContext();
	await lost;
	const ctx = document.querySelector('canvas')?.getContext('2d');

	if (!ctx || ctx.canvas.style.left !== '2px' ||
		ctx.getImageData(0, 0, 1, 1).data.join() !== '255,0,0,255')
		throw Error('Canvas fallback did not preserve the held frame');

	testAlpha(overlay, ctx);
	overlay.paint(mask);
	overlay.clear();

	if (ctx.getImageData(0, 0, 1, 1).data[3])
		throw Error('Canvas did not clear');
}

export async function checkGpu(surface: Surface, small: Surface) {
	const entry = '/index.js';
	const api: typeof import('../src/index.js') = await import(entry);
	const overlay = new api.MaskCompositor(document.body);

	try {
		overlay.setSurface(surface);
		const gl = document.querySelector('canvas')?.getContext('webgl2');

		if (!gl)
			throw Error('No WebGL');

		checkCopies(overlay, gl);
		checkResize(overlay, gl, small);
		overlay.setSurface(surface);
		testAlpha(overlay, gl);
		await checkFallback(overlay);
	} finally {
		overlay.dispose();
	}

	if (document.querySelector('canvas'))
		throw Error('Detached compositor leaked a canvas');
}
