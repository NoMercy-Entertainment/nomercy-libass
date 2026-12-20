import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function captureWindow(page, output, playback, refresh = false, episode = false) {
  const title = 'ASS-counter-' + randomUUID();
  await page.evaluate(async ({ title, refresh }) => {
    const video = window.player.videoElement;
    if (video.mediaKeys || video.currentSrc !== new URL('/clock.mp4', location.href).href ||
        innerWidth !== 1920 || innerHeight !== 1080) throw Error('Expected the clear 1080p counter');
    document.title = title;
    const marker = document.createElement('div');
    marker.style.cssText = 'background:linear-gradient(to right,white 224px,black 224px);' +
      'position:fixed;left:832px;top:172px;width:256px;height:96px;' +
      'z-index:2147483647;pointer-events:none';
    document.body.append(marker);
    if (refresh) {
      // The left 32 pixels are outside both counters and the two reference patches.
      const clock = document.createElement('canvas');
      clock.width = 32;
      clock.height = 48;
      clock.style.cssText = 'position:absolute;left:0;top:23px';
      marker.append(clock);
      const ctx = clock.getContext('2d');
      const callbacks = [];
      let id;
      function tick() {
        const code = callbacks.push(performance.now());
        for (let bit = 0; bit < 16; bit++) {
          ctx.fillStyle = code & (0x8000 >> bit) ? 'white' : 'black';
          ctx.fillRect(8 * (bit % 4), 12 * Math.floor(bit / 4), 8, 12);
        }
        id = requestAnimationFrame(tick);
      }
      id = requestAnimationFrame(tick);
      window.readRefreshCounter = () => callbacks.length;
      window.stopRefreshCounter = () => {
        delete window.readRefreshCounter;
        cancelAnimationFrame(id);
        return callbacks;
      };
    }
    window.removeWindowMarker = () => marker.remove();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { title, refresh });

  const stop = path.join(output, 'stop-' + title);
  const script = fileURLToPath(new URL('./window-counters.py', import.meta.url));
  const args = [script, title, stop];
  if (refresh) args.push('--refresh');
  if (episode) args.push('--episode');
  const child = spawn(process.env.PYTHON || 'python', args,
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const reader = createInterface({ input: child.stdout });
  const samples = [];
  reader.on('line', line => samples.push(line));
  let measurement, callbacks;
  try {
    await Promise.race([
      once(reader, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(() => { throw Error('Window capture stopped before the first sample'); }),
    ]);
    if (!(Number(samples[0].split(',')[1]) >= 240)) throw Error('Missing window reference marker');
    measurement = await playback();
  } finally {
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      try {
        fs.writeFileSync(stop, '');
      } catch (error) {
        child.kill();
        await closed;
        throw error;
      }
      const [code] = await closed;
      if (code !== 0) throw Error('Window counter process failed');
    } finally {
      clearTimeout(timer);
      reader.close();
      fs.rmSync(stop, { force: true });
      callbacks = await page.evaluate(() => {
        window.removeWindowMarker();
        const result = window.stopRefreshCounter?.();
        delete window.removeWindowMarker;
        delete window.stopRefreshCounter;
        return result;
      });
    }
  }

  const header = 'timeMs,marker,video,overlay' + (refresh ? ',refresh,beginMs' : '');
  fs.writeFileSync(path.join(output, 'surface.csv'), header + '\n' + samples.join('\n') + '\n');
  const probe = refresh ? { codes: [], starts: [] } : undefined;
  const times = [], missingMarker = [];
  const rows = samples.map((line, index) => {
    const [ms, marker, video, overlay, code, begin] = line.split(',').map(Number);
    if (probe) {
      probe.codes.push(code);
      probe.starts.push(begin);
    }
    times.push(ms);
    if (!(marker >= 240)) missingMarker.push(index);
    return [index, ms / 1000, video, overlay, overlay - video].map(String);
  });
  fs.writeFileSync(path.join(output, 'pairs.txt'), 'rec_frame pts_s video overlay diff\n' +
    rows.map(row => row.join(' ')).join('\n') + '\n');
  if (probe) measurement.refresh = summarizeRefresh(callbacks, probe.codes, measurement.paints);
  return { measurement: { ...measurement, missingMarker }, rows, captured: rows.length, times, probe };
}

// Compare only IDs between the first and last observed ticks. The page and
// the recorder start at different times and have different clock origins.
export function summarizeRefresh(callbacks, codes, paints) {
  const invalid = [];
  let previous, observed = 0, skipped = 0;
  for (const [i, code] of codes.entries()) {
    if (!Number.isSafeInteger(code) || code <= 0 || code > callbacks.length || code < previous) {
      invalid.push(i);
      continue;
    }
    if (code === previous) continue;
    if (previous !== undefined) skipped += code - previous - 1;
    previous = code;
    observed++;
  }
  const valid = callbacks.length <= 0xffff && observed > 1 && !invalid.length &&
    callbacks.every((t, i) => Number.isFinite(t) && t >= 0 && (!i || t >= callbacks[i - 1]));
  const summary = { callbacks, observed, skipped, invalid, valid };
  if (!paints) return summary;
  // A callback may share its millisecond with a paint. Read the actual
  // counter at commit instead of reconstructing order from rounded times.
  const invalidPaints = [];
  for (const [i, { refresh, at }] of paints.entries()) {
    if (!Number.isSafeInteger(refresh) || refresh < 0 || refresh > callbacks.length ||
        !Number.isFinite(at) || refresh < paints[i - 1]?.refresh ||
        callbacks[refresh - 1] > at || callbacks[refresh] < at) invalidPaints.push(i);
  }
  return { ...summary, invalidPaints, valid: valid && paints.length > 0 && !invalidPaints.length };
}
