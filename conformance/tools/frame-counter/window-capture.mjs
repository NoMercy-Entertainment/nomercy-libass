import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function captureWindow(page, output, playback) {
  const title = 'ASS-counter-' + randomUUID();
  await page.evaluate(async title => {
    const video = window.player.videoElement;
    if (video.mediaKeys || video.currentSrc !== new URL('/clock.mp4', location.href).href ||
        innerWidth !== 1920 || innerHeight !== 1080) throw Error('Expected the clear 1080p counter');
    document.title = title;
    const marker = document.createElement('div');
    marker.style.cssText = 'background:white;position:fixed;left:832px;top:172px;width:256px;height:96px;' +
      'z-index:2147483647;pointer-events:none';
    document.body.append(marker);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, title);

  const stop = path.join(output, 'stop-' + title);
  const script = fileURLToPath(new URL('./window-counters.py', import.meta.url));
  const child = spawn(process.env.PYTHON || 'python', [script, title, stop],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const reader = createInterface({ input: child.stdout });
  const samples = [];
  reader.on('line', line => samples.push(line));
  let measurement;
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
    }
  }

  fs.writeFileSync(path.join(output, 'surface.csv'), 'timeMs,marker,video,overlay\n' + samples.join('\n') + '\n');
  const times = [], missingMarker = [];
  const rows = samples.map((line, index) => {
    const [ms, marker, video, overlay] = line.split(',').map(Number);
    times.push(ms);
    if (!(marker >= 240)) missingMarker.push(index);
    return [index, ms / 1000, video, overlay, overlay - video].map(String);
  });
  fs.writeFileSync(path.join(output, 'pairs.txt'), 'rec_frame pts_s video overlay diff\n' +
    rows.map(row => row.join(' ')).join('\n') + '\n');
  return { measurement: { ...measurement, missingMarker }, rows, captured: rows.length, times };
}
