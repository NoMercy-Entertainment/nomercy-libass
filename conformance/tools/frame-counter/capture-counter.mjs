import fs from 'node:fs';
import path from 'node:path';

// Record Chrome compositor updates, or explicitly sample browsers without
// a CDP screencast. Keep every notification, including duplicates.
export async function createCapture(page, shots, errors, sampling, compositor = false) {
  const client = sampling ? undefined : await page.context().newCDPSession(page);
  const times = [], timestamps = [];
  const pending = new Set();
  let stopped = false;
  function track(task) {
    const job = task.catch(error => errors.push(error.message));
    pending.add(job);
    void job.then(() => pending.delete(job));
  }
  function save(data) {
    // Synchronous disk writes delay the acknowledgement on busy systems.
    const file = path.join(shots, 's' + String(times.length).padStart(5, '0') + (compositor ? '.jpg' : '.png'));
    times.push(performance.now() / 1000);
    track(fs.promises.writeFile(file, data));
  }
  client?.on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
    if (compositor) timestamps.push(metadata?.timestamp);
    // Chrome can deliver a final image after stopScreencast completes.
    // Save it, but the stopped session accepts no further ACKs.
    if (!stopped) track(client.send('Page.screencastFrameAck', { sessionId }));
    save(Buffer.from(data, 'base64'));
  });

  return {
    sample: async clip => save(await page.screenshot({ type: 'png', ...(clip && { clip }) })),
    start: () => client?.send('Page.startScreencast', compositor
      ? { format: 'jpeg', quality: 90, everyNthFrame: 1 }
      : { format: 'png', everyNthFrame: 1 }),
    async stop() {
      if (client && !stopped) {
        await client.send('Page.stopScreencast');
        stopped = true;
      }
    },
    async finish() {
      try {
        await client?.send('Runtime.evaluate', { expression: '0' });
        await Promise.all(pending);
      } finally {
        try {
          await client?.detach();
        } finally {
          // A frame received while detaching still needs its write to finish.
          await Promise.all(pending);
        }
      }
      return { captured: times.length, receiptSeconds: times.map(t => t - times[0]),
        ...(compositor && { timestamps }) };
    },
  };
}

// JPEG compression can finish out of order. Use only Chrome's capture
// clock to order frames, independently of both counters and player events.
// Never drop duplicates, guess a time, or silently repair missing files.
export function orderScreencast({ timestamps, captured }, rows) {
  if (!captured || timestamps.length !== captured || rows.length !== captured ||
      rows.some((row, i) => Number(row[0]) !== i)) throw Error('Incomplete screencast');
  if (timestamps.some(t => !Number.isFinite(t) || t <= 0) || new Set(timestamps).size !== captured)
    throw Error('Ambiguous Chrome capture clock');
  const order = timestamps.map((_, i) => i).sort((a, b) => timestamps[a] - timestamps[b]);
  const frameMs = timestamps.map(t => (t - timestamps[order[0]]) * 1000);
  return { order, frameMs, times: order.map(i => frameMs[i]),
    rows: order.map((index, i) => [String(i), ...rows[index].slice(1)]) };
}

// Chrome may stop sending screenshots while playback is paused. Change
// two opposite corners so the capture region spans the whole viewport.
// Both 16px markers are outside the video and ASS counter strips.
export function startCaptureClock() {
  const video = window.player.videoElement;
  if (video.mediaKeys || video.currentSrc !== new URL('/clock.mp4', location.href).href ||
      innerWidth !== 1920 || innerHeight !== 1080) throw Error('Expected the clear 1080p counter');
  const markers = ['left:0;top:0', 'right:0;bottom:0'].map(position => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    canvas.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;' + position;
    const context = canvas.getContext('2d');
    if (!context) throw Error('Missing capture clock context');
    return context;
  });
  let task, last = -Infinity, changes = 0;
  function tick(now) {
    if (now - last >= 20) {
      last = now;
      changes++;
      for (const ctx of markers) {
        ctx.fillStyle = changes % 2 ? '#202020' : '#101010';
        ctx.fillRect(0, 0, 16, 16);
      }
    }
    task = requestAnimationFrame(tick);
  }
  document.body.append(...markers.map(ctx => ctx.canvas));
  task = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(task);
    for (const ctx of markers) ctx.canvas.remove();
    return changes;
  };
}

// A large event log can take hundreds of milliseconds to serialize.
// Stop recording before transferring it, and always detach on failure.
export async function recordPlayback(page, recorder, play) {
  let clock, result, capture, changes;
  async function finish() {
    try {
      if (clock) await recorder.stop();
    } finally {
      capture = await recorder.finish();
    }
  }
  try {
    try {
      clock = await page.evaluateHandle(startCaptureClock);
      await recorder.start();
      result = await play();
    } finally {
      await finish().finally(async () => {
        if (clock) changes = await clock.evaluate(stop => stop());
      });
    }
    if (!changes) throw Error('Capture clock did not advance');
    return { measurement: await result.jsonValue(), capture, changes };
  } finally {
    await Promise.all([clock?.dispose(), result?.dispose()]);
  }
}
