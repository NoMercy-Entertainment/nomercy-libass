import type { Page } from 'playwright';

export function testSurface(width: number, height: number, x = 0, y = 0) {
  return { videoRect: { width, height, x, y }, density: 1, screen: { width, height },
    sourceVideo: { width, height, pixelAspect: 1 } };
}

export async function checkCanvasTiles(page: Page) {
  await page.evaluate(async surface => {
    const entry = '/index.js';
    const { MaskCompositor }: typeof import('../src/index.js') = await import(entry);
    const overlay = new MaskCompositor(document.body, false);
    const base = { token: 1, generation: 1, nextChangeAtMs: null };
    const rect = (x: number, y: number, width: number, height: number, colour: number, alpha = 255) =>
      ({ x, y, width, height, colour, pixels: new Uint8Array(width * height).fill(alpha) });
    const first = rect(-1, -1, 1032, 262, 0xff00007f, 129);
    const second = rect(1023, 255, 4, 3, 0x00ff007f);
    const frame = { ...base, kind: 'frame' as const, waitingLines: 0, images: [first, second] };
    const unchanged = { ...base, kind: 'unchanged' as const };
    const canvas = document.querySelector<HTMLCanvasElement>('canvas.nomercy-libass-box')!;
    const ctx = canvas.getContext('2d')!;
    const background = document.createElement('canvas');
    background.width = background.height = 1;
    const pixel = background.getContext('2d')!;
    const check = (x: number, y: number, expected: string) => {
      const alpha = ctx.getImageData(x, y, 1, 1).data[3];
      pixel.fillStyle = 'black';
      pixel.fillRect(0, 0, 1, 1);
      pixel.drawImage(canvas, x, y, 1, 1, 0, 0, 1, 1);
      const rgba = pixel.getImageData(0, 0, 1, 1).data;
      rgba[3] = alpha!;
      if (rgba.join() !== expected) throw Error('Canvas tile ' + x + ',' + y + ' produced ' + rgba.join());
    };
    try {
      overlay.setSurface(surface);
      overlay.paint(frame);
      for (const x of [1023, 1024, 1026]) {
        for (const y of [255, 256, 257]) check(x, y, '31,128,0,159');
      }
      check(0, 0, '64,0,0,64');
      check(1029, 259, '64,0,0,64');
      const sign = rect(100, 100, 3, 2, 0xff000000);
      const paint = (image: typeof frame | typeof unchanged, colour: string) => {
        pixel.fillStyle = colour;
        pixel.fillRect(0, 0, 1, 1);
        const packet = new VideoFrame(background, { timestamp: 0 });
        try { overlay.paint(image, packet); } finally { packet.close(); }
      };
      paint({ ...frame, images: [sign] }, 'lime');
      check(100, 100, '255,0,0,255');
      check(103, 100, '0,255,0,255');
      paint(unchanged, 'blue');
      check(100, 100, '255,0,0,255');
      check(103, 100, '0,0,255,255');
      paint({ ...frame, images: [rect(0, 0, 1, 1, 0x00ff0000)] }, 'blue');
      check(100, 100, '0,0,255,255');
      check(0, 0, '0,255,0,255');
      overlay.paint(unchanged);
      check(100, 100, '0,0,0,0');
      overlay.clear();
      check(0, 0, '0,0,0,0');
    } finally { overlay.dispose(); }
  }, testSurface(1030, 260));
  console.log('Canvas 2D clipping, fades, tile seams and paired video verified');
}
