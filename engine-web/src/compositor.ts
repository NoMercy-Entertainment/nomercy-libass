import type { RenderedFrame, SubtitleImage, Surface } from './contract.js';
import { frameSize } from './frame.js';

interface Painter {
  draw(images: readonly SubtitleImage[], video?: VideoFrame): void;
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
uniform vec4 tint;
uniform bool videoPass;
in vec2 uv;
out vec4 colour;
void main(){
  if (videoPass) { colour = texture(mask, uv); return; }
  // Match the byte divisions in AssComposite, including overlapping fades.
  vec4 ink = round(tint * 255.);
  float a = floor(round(texture(mask, uv).r * 255.) * ink.a / 255.);
  vec4 src = vec4(floor(ink.rgb * a / 255.), a);
  vec4 dst = round(texelFetch(background, ivec2(gl_FragCoord.xy), 0) * 255.);
  colour = (src + floor(dst * (255. - a) / 255.)) / 255.;
}`;

function gpu(gl: WebGL2RenderingContext): Painter {
  const program = gl.createProgram();
  if (!program) throw Error('No WebGL program');
  for (const source of [vertex, fragment]) {
    const shader = gl.createShader(source === vertex ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER);
    if (!shader) throw Error('No WebGL shader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(String(gl.getProgramInfoLog(program)));
  gl.useProgram(program);
  let videoSize = '';
  const source = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, source);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const videoPass = gl.getUniformLocation(program, 'videoPass');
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
  let allocatedWidth = 0;
  let allocatedHeight = 0;
  const rect = gl.getUniformLocation(program, 'rect');
  const tint = gl.getUniformLocation(program, 'tint');
  return {
    draw(images, video) {
      const w = gl.drawingBufferWidth;
      const h = gl.drawingBufferHeight;
      if (!w || !h) return;
      if (allocatedWidth !== w || allocatedHeight !== h) {
        gl.activeTexture(gl.TEXTURE1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        allocatedWidth = w;
        allocatedHeight = h;
      }
      gl.viewport(0, 0, w, h);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (video) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, source);
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
          // Validate each new size once. Oversized video textures may fail
          // with a WebGL error instead of a JavaScript exception.
          const size = video.displayWidth + 'x' + video.displayHeight;
          if (size !== videoSize) {
            if (gl.getError() !== gl.NO_ERROR) throw Error('Video texture unavailable');
            videoSize = size;
          }
          gl.uniform1i(videoPass, 1);
          gl.uniform4f(rect, 0, 0, 1, 1);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } finally {
          gl.uniform1i(videoPass, 0);
          gl.bindTexture(gl.TEXTURE_2D, texture);
        }
      } else if (videoSize) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, source);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        videoSize = '';
      }
      for (const { x, y, width, height, colour, pixels } of images) {
        if (!width || !height) continue;
        // Preserve only the region this mask blends with. No CPU readback.
        const left = Math.max(0, x);
        const bottom = Math.max(0, h - y - height);
        const dx = Math.min(w, x + width) - left;
        const dy = Math.min(h, h - y) - bottom;
        if (dx <= 0 || dy <= 0) continue;
        gl.activeTexture(gl.TEXTURE1);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, left, bottom, left, bottom, dx, dy);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform4f(rect, x / w, y / h, width / w, height / h);
        gl.uniform4f(tint, ...rgba(colour));
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, pixels);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    },
    dispose() { gl.deleteTexture(source); gl.deleteTexture(background); gl.deleteTexture(texture); gl.deleteProgram(program); },
  };
}

function rgba(value: number): [number, number, number, number] {
  return [(value >>> 24) / 255, ((value >>> 16) & 255) / 255, ((value >>> 8) & 255) / 255,
    1 - (value & 255) / 255];
}

function fallback(canvas: HTMLCanvasElement): Painter {
  const ctx = canvas.getContext('2d');
  const tile = document.createElement('canvas');
  const mask = tile.getContext('2d');
  if (!ctx || !mask) throw Error('Canvas 2D unavailable');
  return {
    draw(images, video) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (video) ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      for (const { x, y, width, height, pixels, colour } of images) {
        if (!width || !height) continue;
        tile.width = width;
        tile.height = height;
        const data = mask.createImageData(width, height);
        const [r, g, b, a] = rgba(colour);
        pixels.forEach((value, i) => {
          data.data[i * 4] = r * 255;
          data.data[i * 4 + 1] = g * 255;
          data.data[i * 4 + 2] = b * 255;
          data.data[i * 4 + 3] = a * value;
        });
        mask.putImageData(data, 0, 0);
        ctx.drawImage(tile, x, y);
      }
    },
    dispose() { tile.width = tile.height = 0; },
  };
}

export class MaskCompositor {
  private canvas = document.createElement('canvas');
  private painter: Painter;
  private last: readonly SubtitleImage[] = [];
  private paired = false;

  private recover = (): void => {
    this.canvas.removeEventListener('webglcontextlost', this.recover);
    const replacement = this.canvas.cloneNode(false) as HTMLCanvasElement;
    const next = fallback(replacement);
    this.painter.dispose();
    this.canvas.replaceWith(replacement);
    this.canvas = replacement;
    this.painter = next;
    this.paired = false;
    this.painter.draw(this.last);
  };

  constructor(parent: HTMLElement, useGpu = true) {
    const gl = useGpu && this.canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
    try {
      this.painter = gl ? gpu(gl) : fallback(this.canvas);
      if (gl) this.canvas.addEventListener('webglcontextlost', this.recover);
    } catch (error) {
      if (!gl) throw error;
      this.canvas = document.createElement('canvas');
      this.painter = fallback(this.canvas);
    }
    this.canvas.className = 'nomercy-libass-box';
    this.canvas.style.cssText = 'position:absolute;pointer-events:none';
    parent.appendChild(this.canvas);
  }

  setSurface(surface: Surface): void {
    const { width, height } = frameSize(surface);
    const rect = surface.videoRect;
    this.paired = false;
    this.canvas.width = width;
    this.canvas.height = height;
    Object.assign(this.canvas.style, { left: rect.x + 'px', top: rect.y + 'px',
      width: rect.width + 'px', height: rect.height + 'px' });
  }

  paint(frame: RenderedFrame, video?: VideoFrame): void {
    // An unchanged subtitle mask still belongs on each successive video frame.
    if (frame.kind === 'unchanged' || frame.kind === 'held') {
      if (!video && !this.paired) return;
    } else {
      this.last = frame.kind === 'frame' ? frame.images : [];
    }
    this.painter.draw(this.last, video);
    this.paired = !!video;
  }

  clear(): void {
    this.paired = false;
    this.last = [];
    this.painter.draw([]);
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.recover);
    this.last = [];
    this.painter.dispose();
    this.canvas.remove();
  }
}
