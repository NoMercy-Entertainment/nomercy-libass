// The generated clear 720p counter runs at 24000/1001. Sample only the
// output canvas of this fixture, immediately after each composite. Browser
// screenshots can stall Firefox long enough to lose several decoder ticks.
export function summarizeResume({ start, end, suppress, paints, delivered, suppressed, drops, errors }) {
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
  const passed = active && Math.abs(end - start - 6) < 0.2 && !errors.length && drops === 0 && matching === paints.length &&
    validTimes && !missing.size && !outOfOrder && !over60 && !lateCommits.length;
  return { expected: last - first, missing: [...missing], matching, outOfOrder, over60, longestMs,
    lateTransitions, validTimes, passed, ...(hasCommits && { lateCommits, longestCommitMs, longestReadbackMs }) };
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

export async function playResume(start) {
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
  if (video.mediaKeys || video.currentSrc !== source || canvas?.width !== 1280 || canvas.height !== 720)
    throw Error('Expected the generated clear 720p counter');
  const gl = canvas.getContext('webgl2');
  const ctx = gl ? null : canvas.getContext('2d');
  const row = new Uint8Array(1280 * 4);
  function decode(x) {
    let code = 0;
    for (let bit = 0; bit < 16; bit++) {
      const offset = (x + 32 * bit + 16) * 4;
      const value = row[offset];
      if ((value > 50 && value < 200) || row[offset + 3] < 220) return -1;
      code = code * 2 + Number(value >= 200);
    }
    return code;
  }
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
    if (gl) gl.readPixels(0, 720 - 147, 1280, 1, gl.RGBA, gl.UNSIGNED_BYTE, row);
    else row.set(ctx.getImageData(0, 146, 1280, 1).data);
    paints.push({ beforeCommit, committed, elapsed: performance.now() - begin, mediaTimeMs,
      picture: decode(20), subtitle: decode(748) });
  };
  try {
    await video.play();
    await new Promise(resolve => setTimeout(resolve, 6000));
    return { start, end: video.currentTime, requests, paints, drops: quality() - dropped,
      delivered: window.resumeCounts.delivered - before.delivered,
      suppressed: window.resumeCounts.suppressed - before.suppressed };
  } finally {
    presenter.present = present;
    presenter.commit = original;
    video.pause();
  }
}
