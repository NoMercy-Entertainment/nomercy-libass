import type { MaskBackdrop, SubtitleImage } from './contract.js';

// The player still receives its original ASS masks. Only a paired Canvas
// 2D painter opts into worker blending, using its own rounding convention.
export interface CanvasPlan {
  width: number;
  height: number;
  truncate: boolean;
}

export interface CanvasMode {
  truncate?: boolean;
  recycle?: ArrayBuffer;
}

export const maxCanvasBytes = 6 * 1024 * 1024;

export interface CanvasPixels extends CanvasPlan {
  bytes: Uint8ClampedArray<ArrayBuffer>;
}

export const canvasFrames = new WeakMap<readonly SubtitleImage[], {
  mode: CanvasMode;
  pixels?: CanvasPixels;
}>();

type BufferView = Pick<ImageData, 'data' | 'width'>;

// Exact floor(a * b / 255) for two bytes. For p = 255q + r,
// (p + 1) * 257 = 65536q + (r + 1) * 257 - q. The remainder
// lies in [0, 65535], so the shift never rounds a channel up.
function multiply(a: number, b: number) {
  return ((a * b + 1) * 257) >>> 16;
}

// ImageData stores straight RGBA. Blend the ASS layers in premultiplied
// bytes first, with the same integer divisions as the WebGL shader.
function blend(data: BufferView, image: SubtitleImage, x: number, y: number, width: number, height: number) {
  const { pixels, colour } = image;
  const opacity = 255 - (colour & 255);
  const r = colour >>> 24, g = (colour >>> 16) & 255, b = (colour >>> 8) & 255;
  const bytes = data.data;
  const mask = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const output = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // ASS colours are RRGGBB followed by inverse alpha. Big-endian
  // writes keep the RGBA bytes in order on every host.
  const solid = colour | 255;
  const left = Math.max(x, image.x), right = Math.min(x + width, image.x + image.width);
  const bottom = Math.min(y + height, image.y + image.height);
  for (let row = Math.max(y, image.y); row < bottom; row++) {
    let source = (row - image.y) * image.width + left - image.x;
    let i = ((row - y) * data.width + left - x) * 4;
    for (let col = left; col < right; col++, i += 4) {
      // Skip blank runs and paint solid runs without blending. Never
      // read across a clipped row, even on an unaligned mask view.
      if ((col & 3) === 0 && col + 4 <= right) {
        const run = mask.getUint32(source);
        if (run === 0 || (run === 0xffffffff && opacity === 255)) {
          if (run) {
            output.setUint32(i, solid);
            output.setUint32(i + 4, solid);
            output.setUint32(i + 8, solid);
            output.setUint32(i + 12, solid);
          }
          source += 4;
          col += 3;
          i += 12;
          continue;
        }
      }
      const a = multiply(pixels[source++]!, opacity);
      if (!a) continue;
      if (a === 255) {
        output.setUint32(i, solid);
        continue;
      }
      const inverse = 255 - a;
      bytes[i] = multiply(r, a) + multiply(bytes[i]!, inverse);
      bytes[i + 1] = multiply(g, a) + multiply(bytes[i + 1]!, inverse);
      bytes[i + 2] = multiply(b, a) + multiply(bytes[i + 2]!, inverse);
      bytes[i + 3] = a + multiply(bytes[i + 3]!, inverse);
    }
  }
}

// Canvas uses straight colour on input but stores premultiplied bytes.
// Some implementations round the product up instead of to nearest.
// Probe only a synthetic pixel on the detached, empty mask canvas.
function roundsUp(mask: CanvasRenderingContext2D) {
  const probe = mask.createImageData(1, 1);
  probe.data.set([128, 0, 0, 2]);
  mask.putImageData(probe, 0, 0);
  try {
    return mask.getImageData(0, 0, 1, 1).data[0]! > 192;
  } catch {
    // A browser can disallow canvas reads while still accepting writes.
    return false;
  }
}

function straighten(data: BufferView, width: number, height: number, truncate: boolean) {
  const bytes = data.data;
  const bias = truncate ? 0 : 0.5;
  for (let row = 0; row < height; row++) {
    let i = row * data.width * 4;
    for (let col = 0; col < width; col++, i += 4) {
      const a = bytes[i + 3]!;
      if (!a || a === 255) continue;
      bytes[i] = Math.floor(bytes[i]! * 255 / a + bias);
      bytes[i + 1] = Math.floor(bytes[i + 1]! * 255 / a + bias);
      bytes[i + 2] = Math.floor(bytes[i + 2]! * 255 / a + bias);
    }
  }
}

const tileWidth = 1024, tileHeight = 256;

interface Tile {
  left: number;
  top: number;
  right: number;
  bottom: number;
  layers: SubtitleImage[];
}

// Limit the scratch image to 1 MiB. Build only occupied tiles, preserving
// paint order within each one. Signs in opposite corners need no full-frame pass.
function tiles(images: readonly SubtitleImage[], w: number, h: number) {
  const width = tileWidth, height = tileHeight;
  const columns = Math.ceil(w / width);
  const regions = new Map<number, Tile>();
  for (const image of images) {
    const left = Math.max(0, image.x), right = Math.min(w, image.x + image.width);
    const top = Math.max(0, image.y), bottom = Math.min(h, image.y + image.height);
    if (left >= right || top >= bottom || (image.colour & 255) === 255) continue;
    for (let y = Math.floor(top / height); y * height < bottom; y++) {
      for (let x = Math.floor(left / width); x * width < right; x++) {
        const key = y * columns + x;
        let tile = regions.get(key);
        if (!tile) {
          tile = { left: w, top: h, right: 0, bottom: 0, layers: [] };
          regions.set(key, tile);
        }
        tile.left = Math.min(tile.left, Math.max(left, x * width));
        tile.right = Math.max(tile.right, Math.min(right, (x + 1) * width));
        tile.top = Math.min(tile.top, Math.max(top, y * height));
        tile.bottom = Math.max(tile.bottom, Math.min(bottom, (y + 1) * height));
        tile.layers.push(image);
      }
    }
  }
  return regions;
}

function paintLayers(buffer: BufferView, region: Tile, truncate: boolean) {
  const { left, top, right, bottom, layers } = region;
  for (const image of layers) blend(buffer, image, left, top, right - left, bottom - top);
  straighten(buffer, right - left, bottom - top, truncate);
}

function byteLength(regions: Map<number, Tile>) {
  let length = 0;
  for (const r of regions.values()) length += 4 * (r.right - r.left) * (r.bottom - r.top);
  return length;
}

// Bound the combined raw and RGBA bytes by the existing frame limit.
// Keep one transferable allocation and never expand an entire 4K surface.
export function prepareCanvas(images: readonly SubtitleImage[], plan: CanvasPlan, limit: number,
  recycle?: ArrayBuffer): CanvasPixels | undefined {
  const regions = tiles(images, plan.width, plan.height);
  const length = byteLength(regions);
  for (const image of images) limit -= image.pixels.byteLength;
  const budget = Math.min(maxCanvasBytes, limit);
  if (!length || length > budget) return;
  // Round capacity up by at most 256 KiB for moving edges. Only expose
  // the active bytes and erase every reused pixel before blending.
  const step = 256 * 1024;
  const capacity = Math.min(Math.ceil(length / step) * step, budget);
  const bytes = recycle && recycle.byteLength >= length && recycle.byteLength <= budget
    ? new Uint8ClampedArray(recycle, 0, length).fill(0)
    : new Uint8ClampedArray(new ArrayBuffer(capacity), 0, length);
  let offset = 0;
  for (const r of regions.values()) {
    const width = r.right - r.left;
    const end = offset + 4 * width * (r.bottom - r.top);
    paintLayers({ width, data: bytes.subarray(offset, end) }, r, plan.truncate);
    offset = end;
  }
  return { width: plan.width, height: plan.height, truncate: plan.truncate, bytes };
}

interface Patch {
  x: number;
  y: number;
  width: number;
  height: number;
  sx: number;
  sy: number;
}

// A centred line can straddle the grid even when the visible masks fit
// comfortably on one scratch canvas. Pack the cropped rectangles in rows.
// If they do not fit, keep using the same scratch space one tile at a time.
function pack(regions: Map<number, Tile>) {
  const patches: Patch[] = [];
  let sx = 0, sy = 0, width = 0, height = 0;
  for (const { left: x, top: y, right, bottom } of regions.values()) {
    const w = right - x, h = bottom - y;
    if (sx + w > tileWidth) {
      sx = 0;
      sy = height;
    }
    if (sy + h > tileHeight) return;
    patches.push({ x, y, width: w, height: h, sx, sy });
    sx += w;
    width = Math.max(width, sx);
    height = Math.max(height, sy + h);
  }
  return { patches, width, height };
}

// Some Canvas backends round translucent colours differently when
// drawImage crops a nonzero source origin. Clip the destination instead.
function drawPatch(ctx: CanvasRenderingContext2D, tile: HTMLCanvasElement,
  x: number, y: number, width: number, height: number, sx: number, sy: number) {
  if (!sx && !sy) {
    ctx.drawImage(tile, 0, 0, width, height, x, y, width, height);
    return;
  }
  const clip = new Path2D();
  clip.rect(x, y, width, height);
  ctx.save();
  try {
    ctx.clip(clip);
    ctx.drawImage(tile, x - sx, y - sy);
  } finally {
    ctx.restore();
  }
}

export function canvasPainter(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  const tile = document.createElement('canvas');
  tile.width = tile.height = 1;
  const mask = tile.getContext('2d');
  if (!ctx || !mask) throw Error('Canvas 2D unavailable');
  const truncate = roundsUp(mask);
  let data: ImageData | undefined;
  let cached: Patch[] | undefined;
  function reserve(width: number, height: number) {
    if (tile.width < width) tile.width = width;
    if (tile.height < height) tile.height = height;
  }
  return {
    draw(images: readonly SubtitleImage[], backdrop?: MaskBackdrop, repeat = false) {
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      backdrop?.draw(ctx, w, h);
      // A held or unchanged mask can stay on the scratch canvas. Never
      // retain or reuse the backdrop underneath it.
      if (backdrop && repeat && cached) {
        for (const { sx, sy, width, height, x, y } of cached)
          drawPatch(ctx, tile, x, y, width, height, sx, sy);
        return;
      }
      cached = undefined;
      const regions = tiles(images, w, h);
      const hint = canvasFrames.get(images);
      const ready = hint?.pixels;
      if (hint && backdrop) {
        hint.mode.truncate = truncate;
        delete hint.pixels;
      }
      const rgba = backdrop && ready && ready.width === w && ready.height === h &&
        ready.truncate === truncate && typeof ImageData === 'function' &&
        ready.bytes.length === byteLength(regions) ? ready.bytes : undefined;
      let offset = 0;
      const layout = backdrop ? pack(regions) : undefined;
      // Resizing clears the entire canvas. Reserve all patches before
      // uploading the first, independently of the blend buffer size.
      if (layout) reserve(layout.width, layout.height);
      let index = 0;
      for (const region of regions.values()) {
        const { left: x, top: y, right, bottom } = region;
        const width = right - x, height = bottom - y;
        let patchData: ImageData;
        if (rgba) {
          const end = offset + width * height * 4;
          patchData = new ImageData(rgba.subarray(offset, end), width, height);
          offset = end;
        } else {
          if (!data || data.width < width || data.height < height) {
            data = mask.createImageData(Math.max(data?.width ?? 0, width), Math.max(data?.height ?? 0, height));
          } else data.data.fill(0, 0, height * data.width * 4);
          paintLayers(data, region, truncate);
          patchData = data;
        }
        if (!backdrop) {
          ctx.putImageData(patchData, x, y, 0, 0, width, height);
        } else {
          const patch = layout?.patches[index++];
          const sx = patch?.sx ?? 0, sy = patch?.sy ?? 0;
          if (!layout) reserve(width, height);
          mask.putImageData(patchData, sx, sy, 0, 0, width, height);
          drawPatch(ctx, tile, x, y, width, height, sx, sy);
        }
      }
      // putImageData has copied the pixels. The cache uses the scratch
      // canvas and can safely outlive this transfer buffer.
      if (hint && rgba) hint.mode.recycle = rgba.buffer;
      cached = layout?.patches;
    },
    dispose() {
      data = undefined;
      cached = undefined;
      tile.width = tile.height = 0;
    },
  };
}
