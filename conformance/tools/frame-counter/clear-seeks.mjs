// A seek beyond the clip still fires seeked, but at the last picture.
// The final target also needs the half second checked after playback.
export function checkSeekDuration(duration, targets) {
  const required = Math.max(...targets, targets.at(-1) + 0.5);
  if (!Number.isFinite(duration) || duration <= required)
    throw Error(`Invalid clear counter duration ${duration} s. This seek sequence requires more than ${required} s.`);
}

// Run in the real player. Assign events to the latest *request* so that
// one delayed seeked event cannot silently shift every subsequent result.
export async function playSeeks({ targets, interval }) {
  const player = window.player;
  const video = player.videoElement;
  const presenter = player.getPlugin(window.AssSubtitlesPlugin).presenter;
  if (video.mediaKeys || typeof presenter?.commit !== 'function') throw Error('Expected the clear ASS counter');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const requests = [], starts = [], seeks = [], paints = [];
  const stamp = () => ({ request: requests.length - 1, at: performance.now(), seconds: video.currentTime });
  const seeking = () => starts.push(stamp());
  const seeked = () => {
    const event = stamp();
    seeks.push({ ...event, elapsedMs: starts.length ? Math.round(event.at - starts.at(-1).at) : null });
  };
  const seek = target => {
    requests.push({ target, at: performance.now(), pending: video.seeking });
    video.currentTime = target;
  };
  const commit = presenter.commit;
  presenter.commit = function (frame, mediaTimeMs, packet) {
    const result = commit.call(this, frame, mediaTimeMs, packet);
    if (requests.length && packet) paints.push({ ...stamp(), mediaTimeMs, seeking: video.seeking });
    return result;
  };
  video.addEventListener('seeking', seeking);
  video.addEventListener('seeked', seeked);
  try {
    await video.play();
    await wait(1200);
    video.pause();
    await wait(350);
    seek(20);
    await wait(350);
    await video.play();
    await wait(600);
    for (const target of targets) {
      seek(target);
      await wait(interval);
    }
    await wait(800);
    video.pause();
    await wait(300);
    return { requests, starts, seeks, paints, finalTime: video.currentTime };
  } finally {
    presenter.commit = commit;
    video.removeEventListener('seeking', seeking);
    video.removeEventListener('seeked', seeked);
  }
}

// A native seek completion and a submitted picture are separate evidence.
// Pixel comparisons are still mandatory, including while a seek is pending.
export function summarizeSeeks({ requests, starts, seeks, paints }, targets) {
  const observations = targets.map((target, i) => {
    const request = requests[i];
    const end = requests[i + 1]?.at ?? Infinity;
    const belongs = event => event.request === i && Number.isFinite(event.at) &&
      event.at >= request?.at && event.at < end;
    const start = starts.filter(belongs), done = seeks.filter(belongs);
    const onTarget = request?.target === target && Number.isFinite(request.at) && start.length === 1 &&
      done.length === 1 && done[0] === seeks[i] && start[0] === starts[i] && start[0].at <= done[0].at &&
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
  const confirmed = targets.length > 0 && [requests.length, started, completed, onTarget, submitted]
    .every(count => count === targets.length);
  return { started, completed, observations, onTarget, submitted, confirmed };
}
