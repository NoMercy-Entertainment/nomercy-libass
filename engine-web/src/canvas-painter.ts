import type { SubtitleImage } from './contract.js';

// ImageData stores straight RGBA. Blend the ASS layers in premultiplied
// bytes first, with the same integer divisions as the WebGL shader.
function blend(data: ImageData, image: SubtitleImage, x: number, y: number, width: number, height: number) {
  const { pixels, colour } = image;
  const opacity = 255 - (colour & 255);
  const r = colour >>> 24, g = (colour >>> 16) & 255, b = (colour >>> 8) & 255;
  const bytes = data.data;
  const left = Math.max(x, image.x), right = Math.min(x + width, image.x + image.width);
  const bottom = Math.min(y + height, image.y + image.height);
  for (let row = Math.max(y, image.y); row < bottom; row++) {
    let source = (row - image.y) * image.width + left - image.x;
    let i = ((row - y) * data.width + left - x) * 4;
    for (let col = left; col < right; col++, i += 4) {
      const a = Math.floor(pixels[source++]! * opacity / 255);
      if (!a) continue;
      if (a === 255) {
        bytes[i] = r;
        bytes[i + 1] = g;
        bytes[i + 2] = b;
        bytes[i + 3] = 255;
        continue;
      }
      const inverse = 255 - a;
      bytes[i] = Math.floor(r * a / 255) + Math.floor(bytes[i]! * inverse / 255);
      bytes[i + 1] = Math.floor(g * a / 255) + Math.floor(bytes[i + 1]! * inverse / 255);
      bytes[i + 2] = Math.floor(b * a / 255) + Math.floor(bytes[i + 2]! * inverse / 255);
      bytes[i + 3] = a + Math.floor(bytes[i + 3]! * inverse / 255);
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

function straighten(data: ImageData, width: number, height: number, truncate: boolean) {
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
  const width = 1024, height = 256;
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

export function canvasPainter(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  const tile = document.createElement('canvas');
  const mask = tile.getContext('2d');
  if (!ctx || !mask) throw Error('Canvas 2D unavailable');
  const truncate = roundsUp(mask);
  let data: ImageData | undefined;
  let cached: { x: number; y: number; width: number; height: number } | undefined;
  return {
    draw(images: readonly SubtitleImage[], video?: VideoFrame, repeat = false) {
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      if (video) ctx.drawImage(video, 0, 0, w, h);
      // A held or unchanged mask can stay on the scratch canvas. Never
      // retain or reuse the video underneath it.
      if (video && repeat && cached) {
        const { x, y, width, height } = cached;
        ctx.drawImage(tile, 0, 0, width, height, x, y, width, height);
        return;
      }
      cached = undefined;
      const regions = tiles(images, w, h);
      for (const region of regions.values()) {
        const { left: x, top: y, right, bottom, layers } = region;
        const width = right - x, height = bottom - y;
        if (!data || data.width < width || data.height < height) {
          tile.width = Math.max(data?.width ?? 0, width);
          tile.height = Math.max(data?.height ?? 0, height);
          data = mask.createImageData(tile.width, tile.height);
        } else data.data.fill(0, 0, height * data.width * 4);
        for (const image of layers) blend(data, image, x, y, width, height);
        straighten(data, width, height, truncate);
        if (!video) {
          ctx.putImageData(data, x, y, 0, 0, width, height);
        } else {
          mask.putImageData(data, 0, 0, 0, 0, width, height);
          ctx.drawImage(tile, 0, 0, width, height, x, y, width, height);
          if (regions.size === 1) cached = { x, y, width, height };
        }
      }
    },
    dispose() {
      data = undefined;
      cached = undefined;
      tile.width = tile.height = 0;
    },
  };
}
