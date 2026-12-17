import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

// Check the actual canvas after a prediction was dropped. Only synthetic
// subtitle pixels are read, with no video or protected surface attached.
export async function checkOverlayTransitions(page: Page) {
  const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
  const result = await page.evaluate(async text => {
    const entry = '/index.js';
    const api: typeof import('../src/index.js') = await import(entry);
    const parent = document.createElement('div');
    const overlay = new api.MaskCompositor(parent, false);
    const engine = await api.createLibassEngine();
    const screen = { width: 320, height: 180 };
    const surface = { videoRect: { x: 0, y: 0, ...screen }, screen, density: 1,
      sourceVideo: { ...screen, pixelAspect: 1 } };
    try {
      overlay.setSurface(surface);
      engine.setSurface(surface);
      const canvas = parent.querySelector('canvas')!;
      const context = canvas.getContext('2d')!;
      const presenter = new api.FramePresenter(engine, frame => overlay.paint(frame));
      let checks = 0;
      for (const [index, [at, rate]] of ([[320, 1], [280, 0], [300, 2], [277, 1]] as const).entries()) {
        presenter.reset();
        await engine.loadTrack({ id: String(index), source: { kind: 'text', text } });
        const check = async (ms: number, speed: number) => {
          await presenter.present({ mediaTimeMs: ms, rate: speed, discontinuity: index });
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
          if (pixels.some(Boolean) !== (ms < 280)) throw Error('Wrong overlay at ' + ms + ' ms, rate ' + speed);
          checks++;
        };
        await check(200, 1);
        await check(240, 1);
        await check(at, rate);
        if (at === 277) await check(280, 1);
      }
      // Submit two callbacks in a single task so the worker can only
      // return the first mask after the video has moved past the cue.
      presenter.reset();
      await engine.loadTrack({ id: 'queued', source: { kind: 'text',
        text: text.replace('0:00:00.00', '0:00:00.24') } });
      const video = document.createElement('video');
      Object.defineProperties(video, {
        mediaKeys: { value: {} }, paused: { value: false }, readyState: { value: 4 },
        currentTime: { value: 0, writable: true },
      });
      const visible: boolean[] = [];
      const queued = new api.FramePresenter(engine, frame => {
        overlay.paint(frame);
        visible.push(context.getImageData(0, 0, canvas.width, canvas.height).data.some(Boolean));
      });
      const show = (ms: number) => {
        video.currentTime = ms / 1000;
        return queued.present({ mediaTimeMs: ms, rate: 1, discontinuity: 5 }, video);
      };
      try {
        await show(240);
        await show(280);
        if (visible.join() !== 'true,false') throw Error('Missing 40 ms reference cue');
        queued.reset();
        await show(200);
        visible.length = 0;
        await Promise.all([show(240), show(280)]);
        if (queued.queueStats().queued !== 1 || visible.join() !== 'false')
          throw Error('Overtaken cue reached the canvas: ' + visible.join());
        checks += 3;
      } finally {
        queued.reset();
      }
      return checks;
    } finally {
      overlay.dispose();
      await engine.close();
    }
  }, script.replace('0:00:10.00', '0:00:00.28'));
  console.log(result, 'overlay transition checks passed');
}
