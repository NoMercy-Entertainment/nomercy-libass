import type { MaskCompositor } from '../src/index.js';
import type { RenderedFrame, Surface } from '../src/contract.js';

export type Chunk = {
	text: string;
	fps: number;
	name: string | undefined;
	gpu: boolean;
	canvas: boolean;
	surface: Surface;
};

function readCanvas(ctx: CanvasRenderingContext2D, under: CanvasRenderingContext2D,
	rgba: Uint8Array, size: Surface['screen']) {
	// Reading straight RGB and multiplying back can lose a byte.
	// Black reveals the stored premultiplied colours directly.
	const alpha = ctx.getImageData(0, 0, size.width, size.height).data;

	under.fillRect(0, 0, size.width, size.height);
	under.drawImage(ctx.canvas, 0, 0);
	rgba.set(under.getImageData(0, 0, size.width, size.height).data);

	for (let k = 3; k < rgba.length; k += 4) {
		const opacity = alpha[k];

		if (opacity === undefined)
			throw Error('Missing alpha');

		rgba[k] = opacity;
	}
}

function readback({ canvas, gpu, surface }: Chunk) {
	const size = surface.screen;
	const element = document.querySelector('canvas');
	const gl = gpu && element?.getContext('webgl2');
	const ctx = canvas && element?.getContext('2d');

	if (gpu && !gl)
		throw Error('WebGL2 required for GPU conformance');

	if (canvas && !ctx)
		throw Error('Canvas 2D required for fallback conformance');

	const black = document.createElement('canvas');

	black.width = size.width;
	black.height = size.height;
	const under = canvas && black.getContext('2d');
	const rgba = new Uint8Array(size.width * size.height * 4);

	function read() {
		if (gl) {
			gl.readPixels(0, 0, size.width, size.height,
				gl.RGBA, gl.UNSIGNED_BYTE, rgba);

			if (gl.getError() !== gl.NO_ERROR)
				throw Error('WebGL readback failed');
		} else if (ctx && under) {
			readCanvas(ctx, under, rgba, size);
		} else
			throw Error('Missing canvas readback');
	}

	return {
		gl,
		rgba,
		read,
	};
}

function difference(rgba: Uint8Array, expected: Uint8Array, size: Surface['screen'],
	i: number, gl: boolean) {
	let delta = 0;

	for (let y = 0; y < size.height; y++) {
		const offset = (i * size.height + y) * size.width * 4;
		const row = (gl
			? size.height - 1 - y
			: y) * size.width * 4;

		for (let x = 0; x < size.width * 4; x += 4) {
			for (let channel = 0; channel < 4; channel++) {
				const actualByte = rgba[row + x + channel];
				const reference = expected[offset + x + ((channel + 1) % 4)];

				if (actualByte === undefined || reference === undefined)
					throw Error('Truncated RGBA data');

				delta = Math.max(delta, Math.abs(actualByte - reference));
			}
		}
	}

	return delta;
}

async function reference({ name, fps }: Chunk, frameBytes: number) {
	const data = (await fetch('/' + name + '-' + fps + '.argb.z')).body;
	const stream = data?.pipeThrough(new DecompressionStream('deflate'));
	const expected = stream
		? new Uint8Array(await new Response(stream).arrayBuffer())
		: undefined;

	if (expected?.length !== frameBytes * (10 * fps + 1))
		throw Error('Missing or incomplete composited frames');

	return expected;
}

export async function compare(chunk: Chunk, overlay: MaskCompositor | undefined) {
	const { gl, rgba, read } = readback(chunk);
	const expected = overlay && await reference(chunk, rgba.length);
	let maximum = 0;
	let failures = 0;

	function paint(frame: RenderedFrame, i: number) {
		if (!expected || !overlay) return;

		overlay.paint(frame);

		if (frame.kind !== 'unchanged') {
			read();
		}

		const delta = difference(rgba, expected, chunk.surface.screen, i, Boolean(gl));

		maximum = Math.max(delta, maximum);

		if (delta > (chunk.canvas
			? 0
			: 1)) {
			failures++;
		}
	}

	function dispose() {
		if (gl) {
			gl.getExtension('WEBGL_lose_context')?.loseContext();
		}
	}

	return {
		paint,
		dispose,
		report: () => ({ maximum, failures }),
	};
}
