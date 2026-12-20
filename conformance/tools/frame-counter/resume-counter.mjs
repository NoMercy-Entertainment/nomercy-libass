// The generated clear counter runs at 24000/1001. Sample only the
// output canvas of this fixture, immediately after each composite. Browser
// screenshots can stall Firefox long enough to lose several decoder ticks.
export function summarizeResume({ start, end, wallMs, suppress, paints, delivered, suppressed, drops, errors }) {
  const first = Math.floor(start * 24000 / 1001);
  const last = Math.floor((start + 6) * 24000 / 1001);
  const missing = new Set(Array.from({ length: last - first }, (_, i) => first + i + 1));
  let matching = 0, outOfOrder = 0, over60 = 0, longestMs = 0;
  let previous = first, changedAt = 0;
  const lateTransitions = [], lateCommits = [];
  const hasCommits = paints.some(p => 'committed' in p);
  let committedAt = 0, longestCommitMs = 0, longestReadbackMs = 0;
  let previousElapsed = 0;
  let validTimes = true;
  for (const [paintIndex, paint] of paints.entries()) {
    const { elapsed, mediaTimeMs, picture, subtitle, committed } = paint;
    if (!Number.isFinite(elapsed) || elapsed < previousElapsed) validTimes = false;
    if (hasCommits) {
      if (!Number.isFinite(committed) || committed < previousElapsed || committed > elapsed) validTimes = false;
      else longestReadbackMs = Math.max(longestReadbackMs, elapsed - committed);
    }
    previousElapsed = elapsed;
    if (picture === subtitle && picture > 0 && picture === Math.round(mediaTimeMs * 24 / 1001))
      matching++;
    if (picture === previous) continue;
    if (picture < previous || elapsed < changedAt) outOfOrder++;
    if (hasCommits && Number.isFinite(committed)) {
      const gapMs = committed - committedAt;
      if (gapMs > 60) lateCommits.push({ from: previous, to: picture, gapMs, paintIndex });
      longestCommitMs = Math.max(longestCommitMs, gapMs);
      committedAt = committed;
    }
    const gap = elapsed - changedAt;
    if (gap > 60) {
      over60++;
      lateTransitions.push({ from: previous, to: picture, gapMs: gap, paintIndex });
    }
    longestMs = Math.max(longestMs, gap);
    changedAt = elapsed;
    previous = picture;
    missing.delete(picture);
  }
  const active = suppress ? suppressed > 100 && delivered === 0 : delivered > 100 && suppressed === 0;
  const complete = end >= start + 6 && end < start + 6.2 && Number.isFinite(wallMs) &&
    wallMs >= previousElapsed && wallMs < 6200;
  const passed = active && complete && !errors.length && drops === 0 && matching === paints.length &&
    validTimes && !missing.size && !outOfOrder && !over60 && !lateCommits.length;
  return { expected: last - first, missing: [...missing], matching, outOfOrder, over60, longestMs,
    lateTransitions, validTimes, complete, passed, ...(hasCommits && { lateCommits, longestCommitMs, longestReadbackMs }) };
}

// Installed in a new browser context per case, before the player starts.
// Keep requesting callbacks when suppressing them so the test can prove
// that Firefox kept producing notifications while the player saw none.
export function monitorCallbacks(suppress) {
  const native = HTMLVideoElement.prototype.requestVideoFrameCallback;
  const counts = window.resumeCounts = { delivered: 0, suppressed: 0 };
  HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
    return native.call(this, (now, data) => {
      if (suppress && !this.paused) {
        counts.suppressed++;
        this.requestVideoFrameCallback(callback);
      } else {
        counts.delivered++;
        callback(now, data);
      }
    });
  };
}

// Playwright serializes each page function separately. Install one
// reader in the test page so resume and seek runs decode the same bars.
export function installCounterReader() {
  window.counterReader = (video, canvas, episode = false) => {
    const { width, height } = canvas;
    const source = new URL('/clock.mp4', location.href).href;
    if (video.mediaKeys || video.currentSrc !== source ||
        !((width === 1280 && height === 720) || (width === 1920 && height === 1080)))
      throw Error('Expected the generated clear counter canvas');
    const gl = canvas.getContext('webgl2');
    const ctx = gl ? null : canvas.getContext('2d');
    // The full HD fixture scales the same 16 squares and their margins.
    // Read only the centre row of the bars in the rendered player output.
    const scale = width / 1280;
    const y = Math.floor(146 * scale);
    const stride = width * 4;
    const row = new Uint8Array(episode ? stride * 2 : stride);
    function decode(x, size = 32, start = 0) {
      let code = 0;
      for (let bit = 0; bit < 16; bit++) {
        const offset = start + (x + size * bit + size / 2) * scale * 4;
        const value = row[offset];
        if ((value > 50 && value < 200) || row[offset + 3] < 220) return -1;
        code = code * 2 + Number(value >= 200);
      }
      return code;
    }
    // A synchronous readPixels can stall the player for more than a
    // picture after a seek. Copy each bar row at commit time, before the
    // next clear, but transfer the bytes to the CPU only after playback.
    const pageRows = 128;
    const pages = [];
    const valid = () => {
      if (video.mediaKeys || video.currentSrc !== source || !canvas.isConnected ||
          canvas.width !== width || canvas.height !== height) throw Error('Counter surface changed');
    };
    const decodeRow = paint => {
      if (episode) {
        // The moving sign obscures the large video counter. The silent
        // pattern also carries two complementary copies along its top.
        const first = decode(20, 16, stride);
        const second = decode(300, 16, stride);
        paint.picture = first >= 0 && second === (first ^ 0xffff) ? first : -1;
      } else paint.picture = decode(20);
      paint.subtitle = decode(748);
    };
    return {
      capture(paint) {
        valid();
        if (!gl) {
          row.set(ctx.getImageData(0, y, width, 1).data);
          if (episode) row.set(ctx.getImageData(0, 4 * scale, width, 1).data, stride);
          decodeRow(paint);
          return;
        }
        let page = pages.at(-1);
        const allocate = !page || page.paints.length === pageRows;
        if (allocate) {
          const buffer = gl.createBuffer();
          if (!buffer) throw Error('Cannot allocate counter buffer');
          page = { buffer, paints: [] };
          pages.push(page);
        }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, page.buffer);
        try {
          if (allocate) gl.bufferData(gl.PIXEL_PACK_BUFFER, row.length * pageRows, gl.STREAM_READ);
          const offset = page.paints.length * row.length;
          gl.readPixels(0, height - 1 - y, width, 1, gl.RGBA, gl.UNSIGNED_BYTE, offset);
          if (episode)
            gl.readPixels(0, height - 1 - 4 * scale, width, 1, gl.RGBA, gl.UNSIGNED_BYTE, offset + stride);
          page.paints.push(paint);
        } finally {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        }
      },
      finish() {
        valid();
        const started = performance.now();
        for (const { buffer, paints } of pages) {
          const bytes = new Uint8Array(row.length * paints.length);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
          try {
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes);
          } finally {
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          }
          if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw Error('Counter readback failed');
          for (const [i, paint] of paints.entries()) {
            row.set(bytes.subarray(i * row.length, (i + 1) * row.length));
            decodeRow(paint);
          }
        }
        return { mode: gl ? 'pixel-pack' : 'canvas', drainMs: performance.now() - started };
      },
      dispose() {
        for (const page of pages) gl.deleteBuffer(page.buffer);
        pages.length = 0;
      },
    };
  };
}

export async function playResume({ start, width, height }) {
  const player = window.player;
  const video = player.videoElement;
  const plugin = player.getPlugin(window.AssSubtitlesPlugin);
  video.pause();
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Initial seek timed out')), 10000);
    video.addEventListener('seeked', () => { clearTimeout(timeout); resolve(); }, { once: true });
    video.currentTime = start;
  });
  await plugin.subtitle(new URL('/clock.ass', location.href).href);
  await new Promise(resolve => setTimeout(resolve, 200));
  const canvas = document.querySelector('canvas.nomercy-libass-box');
  const source = new URL('/clock.mp4', location.href).href;
  if (video.mediaKeys || video.currentSrc !== source || video.videoWidth !== width || video.videoHeight !== height ||
      canvas?.width !== width || canvas.height !== height)
    throw Error(`Expected the generated clear ${width}×${height} counter and a matching output canvas`);
  const readPair = window.counterReader(video, canvas);
  const paints = [];
  const presenter = plugin.presenter;
  const original = presenter.commit;
  const present = presenter.present;
  const requests = [];
  if (typeof original !== 'function') throw Error('Missing frame commit hook');
  const before = { ...window.resumeCounts };
  const quality = () => video.getVideoPlaybackQuality().droppedVideoFrames;
  const dropped = quality();
  const begin = performance.now();
  presenter.present = function (time, source) {
    const display = time.display;
    requests.push({
      elapsed: performance.now() - begin,
      mediaTimeMs: time.mediaTimeMs,
      recoveredCount: time.recoveredCount,
      submitted: display && display.presentationTime - begin,
      expected: display && display.expectedDisplayTime - begin,
      presentedFrames: display?.presentedFrames,
    });
    return present.call(this, time, source);
  };
  presenter.commit = function (frame, mediaTimeMs, packet) {
    const beforeCommit = performance.now() - begin;
    original.call(this, frame, mediaTimeMs, packet);
    const committed = performance.now() - begin;
    if (!packet || video.mediaKeys || video.currentSrc !== source || !canvas.isConnected) {
      paints.push({ beforeCommit, committed, elapsed: performance.now() - begin, mediaTimeMs, picture: -1, subtitle: -1 });
      return;
    }
    const paint = { beforeCommit, committed, mediaTimeMs, picture: -1, subtitle: -1 };
    paints.push(paint);
    readPair.capture(paint);
    paint.elapsed = performance.now() - begin;
  };
  try {
    await video.play();
    await new Promise(resolve => setTimeout(resolve, 6000));
    // The play promise can resolve before the media clock advances.
    // Keep measuring every commit until the full media interval has
    // played, with an independent wall limit for stalls and late starts.
    while (video.currentTime < start + 6 && performance.now() - begin < 6200)
      await new Promise(resolve => setTimeout(resolve, 5));
    return { start, end: video.currentTime, wallMs: performance.now() - begin, requests, paints, drops: quality() - dropped,
      delivered: window.resumeCounts.delivered - before.delivered,
      suppressed: window.resumeCounts.suppressed - before.suppressed, readback: readPair.finish() };
  } finally {
    presenter.present = present;
    presenter.commit = original;
    readPair.dispose();
    video.pause();
  }
}
