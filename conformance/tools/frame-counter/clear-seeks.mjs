// A seek beyond the clip still fires seeked, but at the last picture.
// The final target also needs the half second checked after playback.
export function checkSeekDuration(duration, targets) {
  const required = Math.max(...targets, targets.at(-1) + 0.5);
  if (!Number.isFinite(duration) || duration <= required)
    throw Error(`Invalid clear counter duration ${duration} s. This seek sequence requires more than ${required} s.`);
}

// The episode manifest spans pictures 2784..3861. A player that stops
// painting early can still reach the end time with no gaps between paints.
export function episodeCoverage(paints, rows) {
  const submitted = new Set(paints.filter(p => p.request === 1 && p.picture === p.subtitle).map(p => p.picture));
  const visible = new Set(rows.filter(r => r[2] === r[3] && r[4] === '0').map(r => Number(r[2])));
  function range(first, last) {
    const expected = last - first + 1;
    const pictures = Array.from({ length: expected }, (_, i) => first + i);
    return { expected, missingPaints: pictures.filter(n => !submitted.has(n)),
      missingWindow: pictures.filter(n => !visible.has(n)) };
  }
  const scene = range(2784, 3861);
  return { scene, sign: range(2839, 2907), passed: !scene.missingPaints.length && !scene.missingWindow.length };
}

// Run in the real player. Assign events to the latest *request* so that
// one delayed seeked event cannot silently shift every subsequent result.
export async function playSeeks({ targets, interval, clipped, episode, nativeControl }) {
  const player = window.player;
  const video = player.videoElement;
  const presenter = nativeControl ? undefined : player.getPlugin(window.AssSubtitlesPlugin).presenter;
  if (video.mediaKeys || (!nativeControl && typeof presenter?.commit !== 'function'))
    throw Error('Expected the clear ASS counter');
  if (nativeControl && document.querySelector('canvas.nomercy-libass-box'))
    throw Error('Unexpected ASS canvas in video-only control');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const requests = [], starts = [], seeks = [], paints = [];
  let sequence = 0;
  const stamp = () => ({ sequence: sequence++, request: requests.length - 1, at: performance.now(), seconds: video.currentTime });
  const seeking = () => starts.push(clipped ? sample() : stamp());
  const seeked = () => {
    const event = clipped ? sample() : stamp();
    seeks.push({ ...event, elapsedMs: starts.length ? Math.round(event.at - starts.at(-1).at) : null });
  };
  const seek = target => {
    requests.push({ sequence: sequence++, target, at: performance.now(), pending: video.seeking });
    video.currentTime = target;
  };
  const { commit, capture, present } = presenter ?? {};
  const events = [];
  const packets = new WeakMap();
  const readPair = clipped && presenter ? window.counterReader(video, document.querySelector('canvas.nomercy-libass-box'), episode) : null;
  const sample = () => {
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
    return { ...stamp(), totalVideoFrames, droppedVideoFrames };
  };
  if (clipped && presenter) {
    presenter.present = function (time, source) {
      events.push({ ...sample(), type: 'present', mediaTimeMs: time.mediaTimeMs,
        display: time.display, recoveredCount: time.recoveredCount });
      return present.call(this, time, source);
    };
    presenter.capture = function (source, mediaTimeMs, ...args) {
      const before = sample();
      const packet = capture.call(this, source, mediaTimeMs, ...args);
      if (packet) {
        packets.set(packet, events.length);
        events.push({ ...sample(), type: 'capture', before, mediaTimeMs, timestamp: packet.timestamp, format: packet.format });
      }
      return packet;
    };
  }
  if (presenter) presenter.commit = function (frame, mediaTimeMs, packet) {
    const begin = episode ? performance.now() : undefined;
    const result = commit.call(this, frame, mediaTimeMs, packet);
    if (requests.length && readPair) {
      const info = sample();
      const paint = { ...info, mediaTimeMs, seeking: video.seeking, captureIndex: packets.get(packet),
        picture: -1, subtitle: -1 };
      if (episode) paint.begin = begin;
      if (window.readRefreshCounter) paint.refresh = window.readRefreshCounter();
      paints.push(paint);
      if (packet) readPair.capture(paint);
      paint.sampledAt = performance.now();
    } else if (requests.length && packet) paints.push({ ...stamp(), mediaTimeMs, seeking: video.seeking });
    return result;
  };
  video.addEventListener('seeking', seeking);
  video.addEventListener('seeked', seeked);
  try {
    const initialDrops = clipped ? video.getVideoPlaybackQuality().droppedVideoFrames : undefined;
    await video.play();
    await wait(1200);
    video.pause();
    await wait(350);
    seek(20);
    await wait(350);
    const resumedAt = performance.now();
    await video.play();
    await wait(600);
    for (const target of targets) {
      seek(target);
      await wait(interval);
    }
    await wait(800);
    video.pause();
    await wait(300);
    return { requests, starts, seeks, paints: nativeControl ? undefined : paints, finalTime: video.currentTime, ...(clipped && {
      events, resumedAt, drops: video.getVideoPlaybackQuality().droppedVideoFrames - initialDrops, readback: readPair?.finish(),
    }) };
  } finally {
    if (presenter) presenter.commit = commit;
    if (clipped && presenter) {
      presenter.present = present;
      presenter.capture = capture;
      readPair.dispose();
    }
    video.removeEventListener('seeking', seeking);
    video.removeEventListener('seeked', seeked);
  }
}

// Alignment can be perfect even when the canvas skips a picture. Restrict
// cadence checks to continuous playback within each request. Start the
// clock for the initial paused preview when the player requests play.
export function summarizeDelivery({ paints, drops, resumedAt }) {
  const skipped = [], reversed = [], late = [];
  let previous, lastAt = 0, intervals = 0, longestMs = 0;
  let valid = Number.isFinite(resumedAt) && resumedAt >= 0;
  for (const [index, paint] of paints.entries()) {
    if (!Number.isSafeInteger(paint.request) || paint.request < 0 ||
        !Number.isSafeInteger(paint.picture) || paint.picture <= 0 ||
        !Number.isFinite(paint.at) || paint.at < lastAt) valid = false;
    lastAt = paint.at;
    if (paint.seeking || previous?.request !== paint.request) {
      previous = paint.seeking ? undefined : paint;
      continue;
    }
    if (paint.picture === previous.picture) continue;
    const step = paint.picture - previous.picture;
    const begin = paint.request === 0 ? Math.max(previous.at, resumedAt) : previous.at;
    const gapMs = paint.at - begin;
    if (gapMs < 0) valid = false;
    const transition = { request: paint.request, index, from: previous.picture, to: paint.picture, gapMs };
    if (step > 1) skipped.push(transition);
    if (step < 0) reversed.push(transition);
    intervals++;
    longestMs = Math.max(longestMs, gapMs);
    if (gapMs > 60) late.push(transition);
    previous = paint;
  }
  return { intervals, longestMs, skipped, reversed, late, valid,
    passed: valid && intervals > 0 && drops === 0 && !skipped.length && !reversed.length && !late.length };
}

// A native seek completion and a submitted picture are separate evidence.
// Pixel comparisons are still mandatory, including while a seek is pending.
export function summarizeSeeks({ requests, starts, seeks, paints, events }, targets, clipped = false, movieStartMs = 0) {
  const observations = targets.map((target, i) => {
    const request = requests[i];
    const next = requests[i + 1];
    // Firefox can quantize two consecutive tasks to the same millisecond.
    // Accept a tie only with recorded ordering inside this request.
    const belongs = event => {
      if (event.request !== i || !Number.isFinite(event.at) || !(event.at >= request?.at)) return false;
      if (!next || event.at < next.at) return true;
      return event.at === next.at && [request.sequence, event.sequence, next.sequence].every(Number.isSafeInteger) &&
        request.sequence < event.sequence && event.sequence < next.sequence;
    };
    const start = starts.filter(belongs), done = seeks.filter(belongs);
    const onTarget = request?.target === target && Number.isFinite(request.at) && start.length === 1 &&
      done.length === 1 && start[0].at <= done[0].at &&
      Number.isFinite(done[0].seconds) && Math.abs(done[0].seconds - target) < 0.5;
    const first = paints.find(belongs);
    const submitted = first?.seeking === false && Number.isFinite(first.mediaTimeMs) && first.at >= start[0]?.at &&
      Math.abs(first.mediaTimeMs / 1000 - target) < 0.5;
    return { target, onTarget, submitted, firstMediaTimeMs: first?.mediaTimeMs ?? null,
      firstPaintMs: first ? first.at - request.at : null };
  });
  const started = starts.length, completed = seeks.length;
  const onTarget = observations.filter(item => item.onTarget).length;
  const submitted = observations.filter(item => item.submitted).length;
  // A missing event must fail the run without shifting the results for
  // every subsequent visit. Still require the full event order to pass.
  const ordered = [starts, seeks].every(list => list.length === targets.length &&
    list.every((event, index) => event.request === index));
  const confirmed = ordered && targets.length > 0 && [requests.length, started, completed, onTarget, submitted]
    .every(count => count === targets.length);
  const summary = { started, completed, observations, onTarget, submitted, ordered, confirmed };
  if (!clipped) return summary;
  // A later correction or a missed screenshot must not hide a bad composite.
  const failedPaints = [];
  for (const [index, paint] of paints.entries()) {
    const capture = events?.[paint.captureIndex];
    const rgb = ['BGRA', 'BGRX', 'RGBA', 'RGBX'].includes(capture?.format);
    const start = rgb ? 0 : movieStartMs;
    if (capture?.type !== 'capture' || capture.request !== paint.request ||
        capture.at > paint.at || !Number.isFinite(capture.at) ||
        (!rgb && !(Math.abs(capture.timestamp / 1000 - paint.mediaTimeMs) <= 0.001)) ||
        !Number.isSafeInteger(paint.picture) || paint.picture <= 0 || paint.picture !== paint.subtitle ||
        paint.picture !== Math.round((paint.mediaTimeMs - start) * 24 / 1001)) failedPaints.push(index);
  }
  return { ...summary, movieStartMs, checkedPaints: paints.length, failedPaints,
    confirmed: confirmed && paints.length > 0 && !failedPaints.length };
}

// Continuous delivery after a seek says nothing about the first picture.
// Compare every visit with the actual 24000/1001 counter at the target.
// Keep even sub-refresh differences visible in the report. The immediate
// successor is due for upload 4 ms before its PTS (see SeekRecovery).
export function summarizePreviews({ requests, events, paints }, movieStartMs) {
  const changes = [];
  let exact = 0;
  for (const [request, { target }] of requests.entries()) {
    const first = paints.find(paint => paint.request === request);
    const capture = events?.[first?.captureIndex];
    // Without a packet from this visit we don't know the clock origin.
    // Avoid inventing an edit offset or reusing an earlier seek's pixels.
    if (!first || capture?.type !== 'capture' || capture.request !== request) {
      changes.push({ request, target, reason: first ? 'missing-capture' : 'missing-paint', due: false });
      continue;
    }
    const rgb = ['BGRA', 'BGRX', 'RGBA', 'RGBX'].includes(capture?.format);
    const start = rgb ? 0 : movieStartMs;
    const expected = Math.floor((target * 1000 - start) * 24 / 1001);
    const observed = first?.picture;
    const capturedMs = capture?.seconds * 1000;
    const valid = Number.isFinite(capturedMs) &&
      Number.isSafeInteger(observed) && observed > 0;
    if (valid && observed === expected) {
      exact++;
      continue;
    }
    const nextMs = start + (expected + 1) * 1001 / 24;
    const remainingMs = nextMs - capturedMs;
    const due = valid && observed === expected + 1 && remainingMs <= 4 && remainingMs > -1001 / 24;
    changes.push({ request, target, expected, observed, capturedMs, remainingMs, due });
  }
  return { exact, total: requests.length, changes, passed: requests.length > 0 && changes.every(c => c.due) };
}

// A control can establish browser cadence only. Keep this result separate
// from the player's pixel alignment and preview verdicts.
export function nativeControlResult(measurement, requested, cadence, rows, errors) {
  const { ordered, onTarget } = summarizeSeeks({ ...measurement, paints: [] }, requested);
  const valid = !errors.length && !measurement.missingMarker.length && measurement.refresh.valid &&
    measurement.finalTime > requested.at(-1) + 0.5 && ordered && onTarget === requested.length &&
    cadence.valid && rows.length > 100 && rows.every(row => row[3] === '0');
  const cadencePassed = valid && measurement.drops === 0 && cadence.longestSampleMs <= 60 &&
    !cadence.late.length && !cadence.skipped.length;
  return { ordered, onTarget, cadence, valid, cadencePassed };
}
