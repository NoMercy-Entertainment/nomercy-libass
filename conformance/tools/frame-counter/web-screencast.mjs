// Modes: direct, lead (immediate draw), overlay (separate layers), stage (production presenter).
// --viewport 1920x1080 sets the actual video and canvas size (default 1280x720).
// --render-delay-ms 80 imposes a minimum render time for a separate stress run.
// --trace-only native|stage records clear-video callbacks without taking screenshots.
// Add --seeks 8,2,11,4,9,7,3,10,5,12 to seek every 500 ms during the recording.
// Chrome captures every CDP update. Firefox and WebKit can only sample page screenshots.
// node web-screencast.mjs --kit <kit dist dir> --clip <mp4> --ass <ass> --font <ttf> --out <dir> [--from 5] [--seconds 6] [--rate 1] [--canvas 2d] [--mode stage] [--browser firefox|webkit]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createCapture } from './capture-counter.mjs';
import { serveFile } from './media-range.mts';
import { inspectCounter } from './protected-seeks.mjs';
import { mediaFixture } from './media-source-fixture.mjs';

const { chromium, firefox, webkit } = createRequire(new URL('../../../engine-web/package.json', import.meta.url))('playwright');
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const viewport = args.viewport ?? '1280x720';
if (!['1280x720', '1920x1080'].includes(viewport)) throw Error('Unsupported viewport');
const [width, height] = viewport.split('x').map(Number);
// Take the two counters in one compositor snapshot. Changing the viewport
// instead would also change the renderer's scale and video layout.
let sampleClip;
if (Object.hasOwn(args, 'sample-band')) {
  const [y, bandHeight, ...extra] = (args['sample-band'] ?? '').split(',').map(Number);
  if (args.browser !== 'webkit' || Object.hasOwn(args, 'trace-only') || extra.length ||
      !Number.isInteger(y) || y < 0 || !Number.isInteger(bandHeight) || bandHeight <= 0 ||
      y + bandHeight > height) throw Error('Use --sample-band y,height for a visible WebKit strip');
  sampleClip = { x: 0, y, width, height: bandHeight };
}
const renderDelayMs = Number(args['render-delay-ms'] ?? 0);
if (!Number.isInteger(renderDelayMs) || renderDelayMs < 0 || renderDelayMs > 1000)
  throw Error('Render delay must be an integer from 0 to 1000 ms');
const from = Number(args.from ?? 5);
const seconds = Number(args.seconds ?? 6);
const targets = Object.hasOwn(args, 'seeks')
  ? (args.seeks ?? '').split(',').map(value => value.trim() ? Number(value) : NaN)
  : [];
if (targets.some(value => !Number.isFinite(value) || value < 0) || targets.length * 0.5 >= seconds)
  throw Error('Provide valid seek targets and leave time to record the final picture');
const browserName = args.browser ?? 'chrome';
if (!['chrome', 'firefox', 'webkit'].includes(browserName)) throw Error('Unknown browser');
const mse = args.mse ?? 'off';
if (!['off', 'clear', 'clearkey'].includes(mse)) throw Error('Use --mse clear or --mse clearkey');
const encryptedSamplesPerFragment = mse === 'clearkey' ? inspectCounter(fs.readFileSync(args.clip)) : [];
const mode = args.mode ?? 'stage';
const control = args['trace-only'];
if (Object.hasOwn(args, 'trace-only') && (!['native', 'stage'].includes(control) ||
    mode !== 'stage' || mse !== 'off' || renderDelayMs || args.overlap === 'once'))
  throw Error('Use --trace-only native or --trace-only stage with clear, unstressed playback');
const rate = Number(args.rate ?? 1);
if (!(rate > 0 && rate <= 16) || !Number.isFinite(from) || !(seconds > 0)) throw Error('Invalid capture range');
if (!['direct', 'lead', 'overlay', 'stage'].includes(mode)) throw Error('Unknown timing mode');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mp4': 'video/mp4', '.wasm': 'application/wasm' };
const page = `<!doctype html><style>body{margin:0;background:#000;overflow:hidden}#stage{position:relative;width:${width}px;height:${height}px}video{width:${width}px;height:${height}px}.nomercy-libass{position:absolute!important;top:0!important;left:0!important}</style>
<div id="stage"><video id="v" ${mse === 'off' ? 'src="/clip.mp4"' : ''} muted playsinline></video></div>
<script type="module">
import { createLibassEngine, MaskCompositor } from '/kit/index.js';
import { FramePresenter, frameBackdrop } from '/player-timing.js';
const video = document.getElementById('v');
const key = ${mse === 'clearkey' ? "{kid:'ABEiM0RVZneImaq7zN3u_w', k:'_-7dzLuqmYh3ZlVEMyIRAA'}" : 'null'};
const fixture = ${mse === 'off' ? 'null' : "await (" + mediaFixture.toString() + ")(video, FramePresenter, '/clip.mp4', key)"};
let reads = 0;
if (fixture && typeof VideoFrame === 'function') window.VideoFrame = new Proxy(VideoFrame, {
  construct(target, args) {
    if (args[0] === video) reads++;
    return Reflect.construct(target, args);
  },
});
const native = ${control === 'native'};
const engine = native ? null : await createLibassEngine();
const overlay = native ? null : new MaskCompositor(document.getElementById('stage'), ${args.canvas !== '2d'});
const size = { width: ${width}, height: ${height} };
const surface = { videoRect: { x: 0, y: 0, ...size }, screen: size, density: 1,
  sourceVideo: { ...size, pixelAspect: 1 } };
engine?.setSurface(surface);
overlay?.setSurface(surface);
const canvas = native ? null : document.querySelector('canvas').getContext('webgl2') ? 'webgl2' : '2d';
if (${renderDelayMs} > 0) {
  const request = engine.render.bind(engine);
  engine.render = async time => {
    const [frame] = await Promise.all([request(time), new Promise(resolve => setTimeout(resolve, ${renderDelayMs}))]);
    return frame;
  };
}
const measurements = [];
const rendering = new Set();
// Hold a real render until another notification arrives. This verifies
// backpressure without depending on the machine being slow.
let holdOnce = ${args.overlap === 'once'};
let release;
if (holdOnce) {
  const request = engine.render.bind(engine);
  engine.render = async time => {
    const reply = request(time);
    if (holdOnce && time.rate > 0 && received >= 20) {
      holdOnce = false;
      await new Promise(resolve => { release = resolve; });
    }
    return reply;
  };
}
let received = 0;
let callback;
let skipped = 0;
const mode = '${mode}';
let previous;
const steps = [];
let paired = 0;
let discontinuity = 0;
let interrupted = 0;
let playing = false;
let decoder;
const packetTimes = [];
let initialPacket;
let avcDecoder;
let paintError;
const seeks = [];
const presenter = native ? null : new FramePresenter(engine, (frame, packet) => {
  try {
    overlay.paint(frame, frameBackdrop(packet));
  } catch (error) {
    paintError ??= String(error);
    throw error;
  }
  if (packet) {
    paired++;
    packetTimes.push({ timestampUs: packet.timestamp, clockSeconds: video.currentTime, paintedMs: performance.now(),
      discontinuity, playing });
    decoder ??= { format: packet.format, transfer: packet.colorSpace?.transfer,
      timestampUs: packet.timestamp, clockSeconds: video.currentTime };
  }
});
const source = !native && mode === 'stage' ? video : undefined;
video.addEventListener('seeking', () => {
  discontinuity++;
  previous = undefined;
  steps.length = 0;
  if (presenter && !presenter.seek()) overlay.clear();
  if (playing) seeks.push({ target: video.currentTime, started: performance.now() });
});
video.addEventListener('seeked', () => {
  const active = seeks.at(-1);
  if (active && !active.completed) {
    active.completed = performance.now();
    active.position = video.currentTime;
  }
});
video.playbackRate = ${rate};
function targetTime(time) {
  const step = time - previous;
  previous = time;
  if (step > 0 && step < 250) {
    steps.push(step);
    if (steps.length > 5) steps.shift();
  }
  if (mode === 'direct' || !steps.length) return time;
  return time + [...steps].sort((a,b) => a - b)[Math.floor(steps.length / 2)];
}
function draw(now, metadata) {
  callback = video.requestVideoFrameCallback(draw);
  if (video.seeking || video.readyState < 2) {
    interrupted++;
    return;
  }
  received++;
  if (mode !== 'stage' && rendering.size) { skipped++; return; }
  const finish = release;
  release = undefined;
  const task = render(now, metadata);
  finish?.();
  rendering.add(task);
  void task.finally(() => rendering.delete(task));
}
async function render(now, metadata) {
  const mediaTimeMs = metadata.mediaTime * 1000;
  const time = { mediaTimeMs, rate: video.playbackRate, discontinuity };
  const clockMs = video.currentTime * 1000;
  const quality = video.getVideoPlaybackQuality?.();
  const totalFrames = quality?.totalVideoFrames;
  const droppedFrames = quality?.droppedVideoFrames;
  const manual = mode === 'direct' || mode === 'lead';
  const frame = native ? { kind: 'native' } : manual ? await engine.render({ ...time, mediaTimeMs: targetTime(mediaTimeMs) })
    : await presenter.present({ ...time, display: metadata }, source);
  if (manual && time.discontinuity === discontinuity) overlay.paint(frame);
  measurements.push({ mediaTimeMs, clockMs, totalFrames, droppedFrames, discontinuity: time.discontinuity, presented: metadata.presentedFrames,
    callbackTime: now, presentationTime: metadata.presentationTime, expectedDisplayTime: metadata.expectedDisplayTime,
    renderMs: performance.now() - now, kind: frame.kind });
}
window.start = async () => {
  if (${browserName === 'webkit'}) {
    const config = { codec: 'avc1.64001f', codedWidth: video.videoWidth || ${width},
      codedHeight: video.videoHeight || ${height} };
    avcDecoder = { available: typeof VideoDecoder !== 'undefined', cores: navigator.hardwareConcurrency };
    if (avcDecoder.available) {
      try { avcDecoder.supported = (await VideoDecoder.isConfigSupported(config)).supported; }
      catch (error) { avcDecoder.error = String(error); }
    }
  }
  if (!native) await engine.loadTrack({ id: 'counter', source: { kind: 'url', url: '/counter.ass' },
    fonts: { urls: ['/font.ttf'] } });
  if (!video.readyState) await new Promise(r => video.addEventListener('loadedmetadata', r, { once: true }));
  const presented = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('No frame after seek')), 5000);
    video.requestVideoFrameCallback((_, md) => {
      clearTimeout(timeout);
      resolve(md.mediaTime * 1000);
    });
  });
  const seek = new Promise(r => video.addEventListener('seeked', r, { once: true }));
  video.currentTime = ${from};
  const [first] = await Promise.all([presented, seek]);
  previous = first;
  // A capture that falls back to native video has no paired decoder info.
  // Inspect the initial clear, paused frame before the measured interval.
  if (source && !source.mediaKeys) {
    try {
      const probe = new VideoFrame(source);
      try {
        initialPacket = { format: probe.format, timestampUs: probe.timestamp, transfer: probe.colorSpace?.transfer,
          matrix: probe.colorSpace?.matrix, callbackMs: first, clockSeconds: video.currentTime };
      } finally {
        probe.close();
      }
    } catch (error) {
      initialPacket = { error: String(error) };
    }
  }
  await presenter?.present({ mediaTimeMs: first, rate: 0, discontinuity }, source);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
let firstQuality;
const refreshes = [];
let refresh;
function observeRefresh(now) {
  refreshes.push(now);
  refresh = requestAnimationFrame(observeRefresh);
}
window.playClip = async () => {
  firstQuality = video.getVideoPlaybackQuality?.();
  if (${browserName === 'webkit'}) refresh = requestAnimationFrame(observeRefresh);
  callback = video.requestVideoFrameCallback(draw);
  await video.play();
  playing = true;
  const targets = ${JSON.stringify(targets)};
  for (const [index, target] of targets.entries()) {
    if (target >= video.duration) throw Error('Seek target outside the video');
    setTimeout(() => { video.currentTime = target; }, (index + 1) * 500);
  }
};
window.stopCapture = async () => {
  video.pause();
  if (refresh !== undefined) cancelAnimationFrame(refresh);
  video.cancelVideoFrameCallback(callback);
  release?.();
  await Promise.all(rendering);
  const { queued, replaced } = presenter?.queueStats() ?? { queued: 0, replaced: 0 };
  skipped += replaced;
  presenter?.reset();
  await engine?.close();
  overlay?.dispose();
  const finalQuality = video.getVideoPlaybackQuality?.();
  const droppedByBrowser = firstQuality && finalQuality
    ? finalQuality.droppedVideoFrames - firstQuality.droppedVideoFrames : null;
  const usable = !key || Array.from(fixture.session.keyStatuses.values()).includes('usable');
  await fixture?.close();
  return { protected: !!key, reads, usable, measurements, refreshes, seeks, interrupted, initialPacket, avcDecoder, decoder, packetTimes, paintError, received, queued, skipped, paired, canvas, droppedByBrowser };
};
window.ready = true;
</script>`;

function serve(req, res, file) {
  serveFile(req, res, file, file && types[path.extname(file)]);
}
const server = http.createServer((req, res) => {
  if (req.headers.host !== '127.0.0.1:' + req.socket.localPort) {
    res.writeHead(403);
    res.end();
    return;
  }
	const u = new URL(req.url, 'http://x').pathname;
	if (u === '/page.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); }
	else if (u === '/player-timing.js') serve(req, res, path.resolve(args.kit, '../../build/player-timing.js'));
	else if (u === '/clip.mp4') serve(req, res, args.clip);
	else if (u === '/counter.ass') serve(req, res, args.ass);
	else if (u === '/font.ttf') serve(req, res, args.font);
	else if (u.startsWith('/kit/')) {
    const root = path.resolve(args.kit);
    const file = path.resolve(root, u.slice(5));
    serve(req, res, file.startsWith(root + path.sep) ? file : undefined);
  }
  else { res.statusCode = 404; res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const shots = path.join(args.out, 'shots');
fs.mkdirSync(shots, { recursive: true });
if (fs.readdirSync(shots).some(name => /^s\d+\.png$/u.test(name))) {
  server.close();
  throw Error('Use an empty output directory for each capture');
}
let browser;
try {
  const sampling = browserName !== 'chrome';
  browser = sampling
    ? await (browserName === 'firefox' ? firefox : webkit).launch()
    : await chromium.launch(args.chrome ? { executablePath: args.chrome } : { channel: process.env.CHROME_CHANNEL });
  const tab = await browser.newPage({ viewport: { width, height } });
  if (Object.hasOwn(args, 'native-decoder-only')) {
    if (browserName !== 'webkit' || !sampleClip) throw Error('Decoder comparison requires a WebKit strip');
    await tab.addInitScript(() => Object.defineProperty(window, 'VideoDecoder', { value: undefined }));
  }
  const errors = [];
  tab.on('pageerror', err => errors.push(err.message));
  const capture = control ? undefined : await createCapture(tab, shots, errors, sampling);
  await tab.goto('http://127.0.0.1:' + server.address().port + '/page.html');
  await tab.waitForFunction(() => window.ready === true);
  if (!(await tab.evaluate(() => typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function')))
    throw Error(browserName + ' does not expose a video frame callback in this build');
  await tab.evaluate(() => window.start());
  const end = targets.length ? targets.at(-1) + 0.25 * rate : from + seconds * rate;
  const reachedEnd = target => {
    const video = document.querySelector('video');
    return video.ended || video.currentTime >= target;
  };
  // Keep the frame at the seek target even if playback advances before a
  // sampling browser can finish taking its first playback screenshot.
  if (sampling && capture) await capture.sample(sampleClip);
  await capture?.start();
  await tab.evaluate(() => window.playClip());
  if (sampling && capture) {
    const until = Date.now() + seconds * 1000;
    // play() can resolve before the media clock advances. Retain every
    // screenshot for the full wall interval and cover the media interval too.
    do {
      await capture.sample(sampleClip);
      if (Date.now() > until + 5000) throw Error('Playback stalled before end of sample');
    } while (Date.now() < until || !await tab.evaluate(reachedEnd, end));
    // Include the last displayed pair as well as the initial seek.
    await tab.evaluate(() => document.querySelector('video').pause());
    await capture.sample(sampleClip);
  } else {
    await tab.waitForTimeout(seconds * 1000);
    await tab.waitForFunction(reachedEnd, end, { timeout: 5000 });
    await capture?.stop();
  }
  const result = await tab.evaluate(() => window.stopCapture());
  const { captured, receiptSeconds } = capture ? await capture.finish() : { captured: 0, receiptSeconds: [] };
  const expected = control === 'native' ? 'native' : 'frame';
  if (errors.length || (!control && !captured) || result.paintError ||
      !result.measurements.some(frame => frame.kind === expected))
    throw Error('Capture failed ' + errors.join(', '));
  fs.writeFileSync(path.join(args.out, 'timing.json'), JSON.stringify({
    control, captured, mse, encryptedSamplesPerFragment, receiptSeconds, browser: browser.version(), browserName, sampling, sampleClip, mode, viewport, renderDelayMs, rate, from, seconds, targets, ...result,
  }, null, 2));
  if (mse === 'clearkey' && (!result.usable || result.reads || result.paired))
    throw Error('Clear Key session unusable or protected video read attempted');
  if (targets.length && (result.seeks.length !== targets.length ||
      result.seeks.some((seek, i) => !seek.completed || Math.abs(seek.position - targets[i]) >= 0.5 * rate)))
    throw Error('Some seeks did not complete. Inspect timing.json and the saved screenshots.');
  console.log({ captured, renders: result.measurements.length, queued: result.queued, skipped: result.skipped, paired: result.paired });
} finally {
  await browser?.close();
  server.close();
}
