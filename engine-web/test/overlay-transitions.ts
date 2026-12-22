import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';

// Check the actual canvas after a prediction was dropped. Only synthetic
// subtitle pixels are read, with no video or protected surface attached.
export async function checkOverlayTransitions(page: Page) {
  const script = await readFile('../conformance/cases/fallback-size.ass', 'utf8');
  const result = await page.evaluate(async text => {
    const timing = '/player-timing.js';
    const { FramePresenter, initFragment, fragment, words } = await import(timing);
    const samples = [...initFragment(), ...fragment(95 * 1001), ...fragment(120 * 1001, words(0, 8)),
    ...fragment(128 * 1001, words(0, 16)), ...fragment(198 * 1001, words(0, 8)),
    ...fragment(222 * 1001, words(0, 8)), ...fragment(240 * 1001, words(0, 8)),
    ...fragment(254 * 1001, words(0, 8))];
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
      const presenter = new FramePresenter(engine, frame => overlay.paint(frame));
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
      const queued = new FramePresenter(engine, frame => {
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
      const timeline = FramePresenter.mediaSource(video);
      timeline.append(Uint8Array.from(samples));
      const renders: Promise<unknown>[] = [];
      const clipped = new FramePresenter({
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
          // In Firefox the playback clock advanced once between two
          // counter ticks. Picture 142 was visible before its callback.
          clipped.reset();
          await engine.loadTrack({ id: 'stepped', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:05.92') } });
          await replay(3050, 5839.166, 5.812883, 3050.18, 3066.84, 24, 20);
          await replay(3084, 5880.875, 5.853859, 3083.78, 3100.44, 25, 21);
          if (!ink()) throw Error('Cue on picture 141 disappeared early');
          now = 3116;
          video.currentTime = 5.894589;
          quality.totalVideoFrames = 22;
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          if (!ink()) throw Error('First tick already cleared picture 141');
          now = 3148;
          quality.totalVideoFrames = 23;
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          if (ink()) throw Error('Expired cue on stepped picture 142');
          await replay(3164, 5922.583, 5.935546, 3163.9, 3163.9, 26, 23);
          if (ink()) throw Error('Expired cue returned at callback 142');
          checks += 4;
          // Consecutive callbacks for 138 and 140 skipped 137 and 139.
          // The mask for 139 expires before the callback for 140.
          clipped.reset();
          await engine.loadTrack({ id: 'skipped', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:05.79') } });
          await replay(2376, 5338.666, 5.325254, 2373.38, 2390.04, 12, 9);
          await replay(2407, 5380.375, 5.365799, 2406.38, 2423.04, 13, 9);
          await replay(2457, 5422.083, 5.406027, 2455.62, 2472.3, 14, 10);
          await replay(2490, 5463.791, 5.447025, 2489.62, 2506.28, 15, 11);
          await replay(2539, 5505.5, 5.487602, 2538.2, 2554.86, 16, 12);
          await replay(2571, 5547.208, 5.528613, 2571.2, 2587.86, 17, 13);
          await replay(2621, 5588.916, 5.569609, 2620.78, 2637.44, 18, 14);
          await replay(2653, 5630.625, 5.609776, 2653.36, 2670.04, 19, 15);
          await replay(2702, 5672.333, 5.650781, 2702.36, 2719.02, 20, 16);
          await replay(2783, 5755.75, 5.732806, 2783.36, 2800.04, 22, 18);
          const refresh = async (ms: number, clock: number, count: number) => {
            now = ms;
            video.currentTime = clock;
            quality.totalVideoFrames = count;
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            await Promise.all(renders);
          };
          await refresh(2801, 5.732806, 19);
          await refresh(2819, 5.773798, 19);
          if (!ink()) throw Error('Cue on picture 138 disappeared early');
          await refresh(2849, 5.773798, 20);
          if (ink()) throw Error('Expired cue on skipped picture 139');
          await replay(2875, 5839.166, 5.814776, 2866.14, 2882.82, 24, 20);
          if (ink()) throw Error('Expired cue returned at callback 140');
          checks += 3;
          // Firefox switched from a scheduled submission to an immediate
          // one at 224. The next refresh already showed 225, with the
          // playback clock still inside 224. The next callback skipped 225.
          clipped.reset();
          await engine.loadTrack({ id: 'caught-up', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:09.38') } });
          await replay(6700, 9300.958, 9.27754, 6700.02, 6716.68, 107, 103);
          await replay(6777, 9342.666, 9.359563, 6777.04, 6777.04, 108, 105);
          if (!ink()) throw Error('Cue on picture 224 disappeared early');
          await refresh(6809, 9.359563, 106);
          if (ink()) throw Error('Expired cue on skipped picture 225');
          await replay(6839, 9426.083, 9.400548, 6839.02, 6839.02, 110, 107);
          if (ink()) throw Error('Expired cue returned at callback 226');
          checks += 3;
          // The Chrome compositor already showed 130 on refresh 27,
          // one refresh before the callback named it. The counter had
          // reported 21 for both 128 and 129.
          clipped.reset();
          await engine.loadTrack({ id: 'measured', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:05.42') } });
          await replay(1456.5, 5213.541, 5.2053, 1456.3, 1472.8, 8, 17);
          await replay(1510.1, 5255.25, 5.2589, 1491.8, 1508.3, 9, 18);
          await replay(1546, 5296.958, 5.2948, 1527.8, 1544.3, 10, 19);
          await replay(1599.6, 5338.666, 5.3485, 1581.5, 1598, 11, 21);
          await replay(1635.5, 5380.375, 5.3844, 1617.4, 1634, 12, 21);
          if (!ink()) throw Error('Cue on picture 129 disappeared early');
          await refresh(1653.6, 5.4025, 22);
          if (ink()) throw Error('Expired cue on picture 130');
          await replay(1671.3, 5422.083, 5.4201, 1653.5, 1670, 13, 22);
          if (ink()) throw Error('Expired cue returned at callback 130');
          checks += 3;
          // In a different run the browser had already submitted 142
          // while currentTime was still closer to 141. The clocks agree
          // across five samples and the previous submission led playback by 17.8 ms.
          clipped.reset();
          await engine.loadTrack({ id: 'early-submit', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:05.92') } });
          await replay(1922.7, 5714.041, 5.7009, 1922.6, 1939.2, 20, 28);
          await replay(1975.7, 5755.75, 5.7539, 1958, 1974.4, 21, 29);
          await replay(2012.3, 5797.458, 5.7905, 1994.1, 2010.7, 22, 30);
          await replay(2067.2, 5839.166, 5.8454, 2049, 2065.5, 23, 31);
          await replay(2103.2, 5880.875, 5.8813, 2085, 2101.6, 24, 32);
          if (!ink()) throw Error('Cue on counted picture 141 disappeared early');
          await refresh(2121.2, 5.8994, 33);
          if (ink()) throw Error('Expired cue on early submission 142');
          await replay(2139.1, 5922.583, 5.9172, 2121.1, 2137.7, 25, 33);
          if (ink()) throw Error('Expired cue returned at submission 142');
          checks += 3;
          // The live counter showed 258 with 259 at a paint 18.2 ms
          // after the callback. Simulate a single tick and a clock
          // advancing by exactly that interval, inside the 1 ms margin.
          clipped.reset();
          await engine.loadTrack({ id: 'margin', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:10.80') } });
          await replay(6839.8, 10593.916, 10.5984, 6821.6, 6838.1, 137, 146);
          await replay(6857.8, 10635.625, 10.6164, 6857.7, 6874.3, 138, 147);
          await replay(6912.7, 10677.333, 10.6714, 6894.5, 6911, 139, 148);
          await replay(6948.7, 10719.041, 10.7074, 6948.7, 6964.8, 140, 149);
          await replay(7001.8, 10760.75, 10.7605, 6984.2, 7000.7, 141, 150);
          await refresh(7020, 10.7787, 151);
          if (!ink()) throw Error('Cue on picture 258 disappeared early');
          await replay(7055.5, 10802.458, 10.8142, 7037.7, 7054.1, 142, 151);
          if (ink()) throw Error('Expired cue on picture 259');
          checks += 2;
          // The notification changed from scheduled to due at 202.
          // Refresh 197 still showed 202 despite the increment to 104.
          clipped.reset();
          await engine.loadTrack({ id: 'phase', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:08.46') } });
          await replay(4711.4, 8258.25, 8.2332, 4711.3, 4727.8, 81, 99);
          await replay(4782.6, 8299.958, 8.3044, 4764.6, 4781.1, 82, 100);
          await replay(4818.1, 8341.666, 8.3399, 4800.5, 4816.9, 83, 101);
          await replay(4854.4, 8383.375, 8.3763, 4854.3, 4870.9, 84, 102);
          await replay(4908.1, 8425.083, 8.4299, 4890.7, 4907.2, 85, 103);
          await refresh(4925.9, 8.4477, 104);
          if (!ink()) throw Error('Cue on picture 202 disappeared early');
          await refresh(4943.9, 8.4658, 104);
          if (ink()) throw Error('Expired cue on picture 203');
          await replay(4961.7, 8466.791, 8.4835, 4943.8, 4960.2, 86, 105);
          if (ink()) throw Error('Expired cue returned at callback 203');
          checks += 3;
          // On refresh 295 a single tick was already visible but the
          // native picture was still 244. The next refresh showed 245.
          clipped.reset();
          await engine.loadTrack({ id: 'early', source: { kind: 'text',
            text: text.replace('0:00:00.28', '0:00:10.21') } });
          await replay(6273.6, 10010, 10.0189, 6255.9, 6272.3, 123, 131);
          await replay(6308.7, 10051.708, 10.054, 6291.2, 6307.7, 124, 132);
          await replay(6326.7, 10093.416, 10.072, 6326.5, 6343.1, 125, 133);
          await replay(6380.7, 10135.125, 10.1261, 6380.6, 6397.1, 126, 134);
          await replay(6434.9, 10176.833, 10.1802, 6416.8, 6433.3, 127, 135);
          await refresh(6452.5, 10.1978, 136);
          if (!ink()) throw Error('Cue on picture 244 disappeared early');
          await refresh(6470.3, 10.2156, 136);
          if (ink()) throw Error('Expired cue on picture 245');
          await replay(6488, 10218.541, 10.2333, 6470.2, 6486.7, 128, 136);
          if (ink()) throw Error('Expired cue returned at callback 245');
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
  }, script.replace('0:00:10.00', '0:00:00.28'));
  console.log(result, 'overlay transition checks passed');
}
