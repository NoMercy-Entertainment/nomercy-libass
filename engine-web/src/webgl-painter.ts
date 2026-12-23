import type { SubtitleImage } from './contract.js';

export interface Painter {
	draw(images: readonly SubtitleImage[]): void;
	dispose(): void;
}

const vertex = `#version 300 es
uniform vec4 rect;
out vec2 uv;
void main(){
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4((rect.xy + uv * rect.zw) * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`;
const fragment = `#version 300 es
precision highp float;
uniform highp sampler2D mask;
uniform highp sampler2D background;
uniform highp ivec4 saved;
uniform vec4 tint;
in vec2 uv;
out vec4 colour;
void main(){
  // Match the byte divisions in AssComposite, including overlapping fades.
  vec4 ink = round(tint * 255.);
  float weight = round(texture(mask, uv).r * 255.) * ink.a;
  vec4 src = floor(vec4(ink.rgb * weight / 65025., weight / 255.));
  ivec2 pos = ivec2(gl_FragCoord.xy) - saved.xy;
  vec4 dst = vec4(0.);
  if (all(greaterThanEqual(pos, ivec2(0))) && all(lessThan(pos, saved.zw)))
    dst = round(texelFetch(background, pos, 0) * 255.);
  colour = (src + floor(dst * (255. - src.a) / 255.)) / 255.;
}`;

export function gpu(gl: WebGL2RenderingContext) {
	const program = gl.createProgram();

	if (!program)
		throw Error('No WebGL program');

	for (const source of [vertex, fragment]) {
		const shader = gl.createShader(source === vertex
			? gl.VERTEX_SHADER
			: gl.FRAGMENT_SHADER);

		if (!shader)
			throw Error('No WebGL shader');

		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		gl.attachShader(program, shader);
		gl.deleteShader(shader);
	}

	gl.linkProgram(program);

	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		const log = gl.getProgramInfoLog(program);

		throw Error(log || 'WebGL program failed');
	}

	gl.useProgram(program);
	const texture = gl.createTexture();

	gl.bindTexture(gl.TEXTURE_2D, texture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
	gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
	gl.disable(gl.DITHER);
	const background = gl.createTexture();

	gl.activeTexture(gl.TEXTURE1);
	gl.bindTexture(gl.TEXTURE_2D, background);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
	gl.uniform1i(gl.getUniformLocation(program, 'background'), 1);
	const saved = gl.getUniformLocation(program, 'saved');
	let allocatedWidth = 0;
	let allocatedHeight = 0;

	function allocate(width: number, height: number) {
		gl.activeTexture(gl.TEXTURE1);

		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height,
			0, gl.RGBA, gl.UNSIGNED_BYTE, null);

		allocatedWidth = width;
		allocatedHeight = height;
	}

	// Keep the sampler complete even before the first overlap.
	allocate(1, 1);
	const rect = gl.getUniformLocation(program, 'rect');
	const tint = gl.getUniformLocation(program, 'tint');

	return {
		draw(images) {
			const viewWidth = gl.drawingBufferWidth;
			const viewHeight = gl.drawingBufferHeight;

			if (!viewWidth || !viewHeight) return;

			// Release a large staging texture when leaving fullscreen.
			if (allocatedWidth > viewWidth || allocatedHeight > viewHeight) {
				allocate(1, 1);
			}

			gl.viewport(0, 0, viewWidth, viewHeight);
			gl.clear(gl.COLOR_BUFFER_BIT);

			// Only previously drawn masks can overlap this mask.
			let minX = viewWidth, minY = viewHeight;
			let maxX = 0, maxY = 0;

			for (const { x, y, width, height, colour, pixels } of images) {
				if (!width || !height) continue;

				const left = Math.max(0, x), right = Math.min(viewWidth, x + width);
				const bottom = Math.max(0, viewHeight - y - height),
					top = Math.min(viewHeight, viewHeight - y);

				if (right <= left || top <= bottom) continue;

				const sx = Math.max(left, minX), sy = Math.max(bottom, minY);
				const dx = Math.min(right, maxX) - sx, dy = Math.min(top, maxY) - sy;

				if (dx > 0 && dy > 0) {
					// Pack the saved pixels at the origin. Grow in blocks so that
					// small changes in glyph size do not reallocate on every frame.
					if (dx > allocatedWidth || dy > allocatedHeight) {
						const nextWidth = Math.max(allocatedWidth, Math.ceil(dx / 64) * 64);
						const nextHeight = Math.max(allocatedHeight, Math.ceil(dy / 64) * 64);

						allocate(Math.min(viewWidth, nextWidth), Math.min(viewHeight, nextHeight));
					} else {
						gl.activeTexture(gl.TEXTURE1);
					}

					gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sx, sy, dx, dy);
					gl.uniform4i(saved, sx, sy, dx, dy);
				} else {
					gl.uniform4i(saved, 0, 0, 0, 0);
				}

				minX = Math.min(minX, left);
				minY = Math.min(minY, bottom);
				maxX = Math.max(maxX, right);
				maxY = Math.max(maxY, top);
				gl.activeTexture(gl.TEXTURE0);

				gl.uniform4f(rect, x / viewWidth, y / viewHeight,
					width / viewWidth, height / viewHeight);

				gl.uniform4f(tint, ...rgba(colour));

				gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height,
					0, gl.RED, gl.UNSIGNED_BYTE, pixels);

				gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
			}
		},
		dispose() {
			gl.deleteTexture(background);
			gl.deleteTexture(texture);
			gl.deleteProgram(program);
		},
	} as const satisfies Painter;
}

function rgba(value: number) {
	return [(value >>> 24) / 255, ((value >>> 16) & 255) / 255, ((value >>> 8) & 255) / 255,
		1 - (value & 255) / 255] as const satisfies readonly [number, number, number, number];
}
