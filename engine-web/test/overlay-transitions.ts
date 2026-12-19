import { initFragment, fragment, words } from './mp4-fixture.ts';
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

// Check the actual canvas after a prediction was dropped. Only synthetic
// subtitle pixels are read, with no video or protected surface attached.
export async function checkOverlayTransitions(page: Page) {
  const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
  const result = await page.evaluate(async ({ text, samples }) => {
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
      // In the protected counter the seek to 4 s clips picture 95.
      // Picture 96 starts at 4004 ms, after the cue has disappeared.
      // Reproduce the two native clocks while rendering real Wasm masks.
      const quality = { totalVideoFrames: 7, droppedVideoFrames: 0 };
      Object.defineProperties(video, {
        currentSrc: { value: 'blob:counter' }, seeking: { value: false, writable: true },
        getVideoPlaybackQuality: { value: () => quality },
      });
      const timeline = api.FramePresenter.mediaSource(video);
      timeline.append(Uint8Array.from(samples));
      const renders: Promise<unknown>[] = [];
      const clipped = new api.FramePresenter({
        ...engine,
        render(time, force) {
          const result = engine.render(time, force);
          renders.push(result);
          return result;
        },
      }, frame => overlay.paint(frame));
      const ink = () => context.getImageData(0, 0, canvas.width, canvas.height).data.some(Boolean);
      try {
        for (const [position, callback, late, hold] of [
          [4, 4.0005, 0, true], [4, 4.0009, 0.1, true], [4.00049, 4.000504, 0, false],
        ] as const) {
          clipped.reset();
          renders.length = 0;
          await engine.loadTrack({ id: String(callback), source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:04.00') } });
          Object.assign(video, { seeking: true, currentTime: position });
          clipped.seek({ video, discontinuity: 6 });
          await renders[0];
          Object.assign(video, { seeking: false });
          video.dispatchEvent(new Event('seeked'));
          await renders[1];
          if (renders.length !== 2 || !ink()) throw Error('Missing clipped cue or prepared successor');
          const display = { presentationTime: 100 + late, expectedDisplayTime: 100, presentedFrames: 3 };
          video.currentTime = callback;
          const pending = clipped.present({ mediaTimeMs: 4004, rate: 1, discontinuity: 6, display }, video);
          const retained = ink();
          video.currentTime = 4.004;
          await pending;
          if (retained !== hold || ink()) throw Error('Incorrect clipped cue transition at ' + callback);
          checks += 3;
        }
        // The decoder counted a group of pictures during the seek. Cue
        // 95 remains visible on 96, then expires before 97. The empty
        // mask must be ready synchronously when callback 97 arrives.
        clipped.reset();
        renders.length = 0;
        await engine.loadTrack({ id: 'batch', source: { kind: 'text',
          text: text.replace('0:00:00.28', '0:00:04.04') } });
        Object.assign(video, { seeking: true, currentTime: 4 });
        clipped.seek({ video, discontinuity: 7 });
        await renders[0];
        quality.totalVideoFrames += 6;
        Object.assign(video, { seeking: false });
        video.dispatchEvent(new Event('seeked'));
        if (!ink()) throw Error('Missing cue on clipped picture');
        const submit = (picture: number) => {
          const mediaTimeMs = picture * 1001 / 24;
          video.currentTime = mediaTimeMs / 1000;
          const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: picture };
          return clipped.present({ mediaTimeMs, rate: 1, discontinuity: 7, display }, video);
        };
        await submit(96);
        if (!ink()) throw Error('Cue disappeared a picture early');
        const pending = submit(97);
        const stale = ink();
        await pending;
        if (stale || ink()) throw Error('Previous cue visible on picture 97');
        checks += 3;
        // Replay the first three Chrome callbacks from the encrypted
        // counter. The decoder reported count 13 twice. The second time
        // it was already submitting picture 122 for the next refresh.
        clipped.reset();
        await engine.loadTrack({ id: 'scheduled', source: { kind: 'text',
          text: text.replace('0:00:00.28', '0:00:05.08') } });
        const ownClock = Object.getOwnPropertyDescriptor(performance, 'now');
        let now = 0;
        try {
          Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
          const replay = (received: number, mediaTimeMs: number, clock: number, presentationTime: number,
            expectedDisplayTime: number, presentedFrames: number, count: number) => {
            now = received;
            video.currentTime = clock;
            quality.totalVideoFrames = count;
            const display = { presentationTime, expectedDisplayTime, presentedFrames };
            return clipped.present({ mediaTimeMs, rate: 1, discontinuity: 8, display }, video);
          };
          await replay(1192.2, 5005, 5.0022, 1189.8, 1189.8, 3, 11);
          await replay(1246.1, 5046.708, 5.0562, 1227.9, 1244.6, 4, 13);
          if (!ink()) throw Error('Cue on picture 121 disappeared early');
          const scheduled = replay(1264.1, 5088.416, 5.0742, 1264, 1280.6, 5, 13);
          const retained = ink();
          await scheduled;
          if (retained || ink()) throw Error('Expired cue on scheduled picture 122');
          checks += 3;
          // Another capture counted both 122 and 123 before reporting
          // 122. The next refresh already contained the pixels for 123.
          clipped.reset();
          await engine.loadTrack({ id: 'two-ticks', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:05.12') } });
          await replay(1314.8, 5046.708, 5.042, 1297.1, 1313.7, 4, 13);
          await replay(1368.4, 5088.416, 5.096, 1350.3, 1366.9, 5, 15);
          if (!ink()) throw Error('Cue on counted picture 122 disappeared early');
          now = 1386.5;
          video.currentTime = 5.1141;
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          if (ink()) throw Error('Expired cue on counted picture 123');
          await replay(1404.1, 5130.125, 5.132, 1386.4, 1402.8, 6, 15);
          if (ink()) throw Error('Expired cue returned at callback 123');
          checks += 3;
        } finally {
          if (ownClock) Object.defineProperty(performance, 'now', ownClock);
          else Reflect.deleteProperty(performance, 'now');
        }
      } finally {
        clipped.reset();
        timeline.dispose();
      }
      return checks;
    } finally {
      overlay.dispose();
      await engine.close();
    }
  }, { text: script.replace('0:00:10.00', '0:00:00.28'), samples: [...initFragment(), ...fragment(95 * 1001), ...fragment(120 * 1001, words(0, 4))] });
  console.log(result, 'overlay transition checks passed');
}
