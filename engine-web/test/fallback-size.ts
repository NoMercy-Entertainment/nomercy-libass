import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

export async function checkFallbackSize(page: Page) {
  const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
  const heights = await page.evaluate(async text => {
    const entry = '/index.js';
    const api: typeof import('../src/index.js') = await import(entry);
    const engine = await api.createLibassEngine();
    const screen = { width: 320, height: 180 };
    try {
      // A 2x display still needs exactly one output pixel per ASS script unit.
      engine.setSurface({
        videoRect: { x: 0, y: 0, width: 160, height: 90 },
        screen, density: 2, sourceVideo: { ...screen, pixelAspect: 1 },
      });
      engine.setFontScale(1.5);
      await engine.loadTrack({ id: 'size', source: { kind: 'text', text } });
      const result: number[] = [];
      for (const scale of [1.5, 0.75, 1, 2]) {
        engine.setFontScale(scale);
        const frame = await engine.render({ mediaTimeMs: 1000, rate: 0, discontinuity: 0 });
        if (frame.kind !== 'frame' || frame.images.length !== 1) throw Error('Expected one glyph mask');
        const { width, pixels } = frame.images[0]!;
        let height = 0;
        for (let offset = 0; offset < pixels.length; offset += width) {
          if (pixels.subarray(offset, offset + width).some(Boolean)) height++;
        }
        result.push(height);
      }
      return result;
    } finally {
      await engine.close();
    }
  }, script);
  // Visible rows of Roboto Regular at the authored resolution, independent of mask padding.
  if (heights.join() !== '40,20,27,53') throw Error('Unexpected fallback heights: ' + heights);
  console.log('Fallback heights at 150%, 75%, 100%, 200%:', heights);
}
