// Modes: direct, lead (immediate draw), overlay (separate layers), stage (production presenter).
// Chrome captures every CDP update. Firefox and WebKit can only sample page screenshots.
// node web-screencast.mjs --kit <kit dist dir> --clip <mp4> --ass <ass> --font <ttf> --out <dir> [--from 5] [--seconds 6] [--rate 1] [--canvas 2d] [--mode stage] [--browser firefox|webkit]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const { chromium, firefox, webkit } = createRequire(new URL('../../../engine-web/package.json', import.meta.url))('playwright');
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const from = Number(args.from ?? 5);
const seconds = Number(args.seconds ?? 6);
const browserName = args.browser ?? 'chrome';
if (!['chrome', 'firefox', 'webkit'].includes(browserName)) throw Error('Unknown browser');
const mode = args.mode ?? 'stage';
const rate = Number(args.rate ?? 1);
if (!(rate > 0 && rate <= 16) || !Number.isFinite(from) || !(seconds > 0)) throw Error('Invalid capture range');
if (!['direct', 'lead', 'overlay', 'stage'].includes(mode)) throw Error('Unknown timing mode');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mp4': 'video/mp4', '.wasm': 'application/wasm' };
const page = `<!doctype html><style>body{margin:0;background:#000;overflow:hidden}#stage{position:relative;width:1280px;height:720px}video{width:1280px;height:720px}.nomercy-libass{position:absolute!important;top:0!important;left:0!important}</style>
<div id="stage"><video id="v" src="/clip.mp4" muted playsinline></video></div>
<script type="module">
import { createLibassEngine, FramePresenter, MaskCompositor } from '/kit/index.js';
const video = document.getElementById('v');
const engine = await createLibassEngine();
const overlay = new MaskCompositor(document.getElementById('stage'), ${args.canvas !== '2d'});
const size = { width: 1280, height: 720 };
const surface = { videoRect: { x: 0, y: 0, ...size }, screen: size, density: 1,
  sourceVideo: { ...size, pixelAspect: 1 } };
engine.setSurface(surface);
overlay.setSurface(surface);
const canvas = document.querySelector('canvas').getContext('webgl2') ? 'webgl2' : '2d';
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
const presenter = new FramePresenter(engine, (frame, packet) => {
  overlay.paint(frame, packet);
  if (packet) paired++;
});
const source = mode === 'stage' ? video : undefined;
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
  const time = { mediaTimeMs, rate: video.playbackRate, discontinuity: 0 };
  const manual = mode === 'direct' || mode === 'lead';
  const frame = manual ? await engine.render({ ...time, mediaTimeMs: targetTime(mediaTimeMs) })
    : await presenter.present(time, source);
  if (manual) overlay.paint(frame);
  measurements.push({ mediaTimeMs, presented: metadata.presentedFrames,
    renderMs: performance.now() - now, kind: frame.kind });
}
window.start = async () => {
  await engine.loadTrack({ id: 'counter', source: { kind: 'url', url: '/counter.ass' },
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
  await presenter.present({ mediaTimeMs: first, rate: 0, discontinuity: 0 }, source);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
let firstQuality;
window.playClip = async () => {
  firstQuality = video.getVideoPlaybackQuality?.();
  callback = video.requestVideoFrameCallback(draw);
  await video.play();
};
window.stopCapture = async () => {
  video.pause();
  video.cancelVideoFrameCallback(callback);
  release?.();
  await Promise.all(rendering);
  const { queued, replaced } = presenter.queueStats();
  skipped += replaced;
  presenter.reset();
  await engine.close();
  overlay.dispose();
  const finalQuality = video.getVideoPlaybackQuality?.();
  const droppedByBrowser = firstQuality && finalQuality
    ? finalQuality.droppedVideoFrames - firstQuality.droppedVideoFrames : null;
  return { measurements, received, queued, skipped, paired, canvas, droppedByBrowser };
};
window.ready = true;
</script>`;

function serve(req, res, file) {
	if (!file || !fs.existsSync(file)) { res.statusCode = 404; res.end(); return; }
	const size = fs.statSync(file).size;
	const type = types[path.extname(file)] ?? 'application/octet-stream';
	const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '');
	if (m) {
		const s = m[1] ? Number(m[1]) : 0;
		const e = m[2] ? Number(m[2]) : size - 1;
		res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': e - s + 1 });
		fs.createReadStream(file, { start: s, end: e }).pipe(res);
		return;
	}
	res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
	fs.createReadStream(file).pipe(res);
}
const server = http.createServer((req, res) => {
	const u = new URL(req.url, 'http://x').pathname;
	if (u === '/page.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); }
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
  const tab = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  tab.on('pageerror', err => errors.push(err.message));
  const client = sampling ? undefined : await tab.context().newCDPSession(tab);
  let captured = 0;
  let stopped = false;
  const pending = new Set();
  function track(task) {
    const job = task.catch(error => errors.push(error.message));
    pending.add(job);
    void job.then(() => pending.delete(job));
  }
  function save(data) {
    // Number at receipt and flush in parallel. Synchronous writes used to
    // delay the CDP acknowledgement under disk contention.
    const file = path.join(shots, 's' + String(captured++).padStart(5, '0') + '.png');
    track(fs.promises.writeFile(file, data));
  }
  client?.on('Page.screencastFrame', ({ data, sessionId }) => {
    // Chrome can still deliver a final PNG after stopScreencast
    // completes. Save it, but the stopped session accepts no further ACKs.
    if (!stopped) track(client.send('Page.screencastFrameAck', { sessionId }));
    save(Buffer.from(data, 'base64'));
  });
  await tab.goto('http://127.0.0.1:' + server.address().port + '/page.html');
  await tab.waitForFunction(() => window.ready === true);
  if (!(await tab.evaluate(() => typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function')))
    throw Error(browserName + ' does not expose a video frame callback in this build');
  await tab.evaluate(() => window.start());
  const sample = async () => save(await tab.screenshot({ type: 'png' }));
  const end = from + seconds * rate;
  const reachedEnd = target => {
    const video = document.querySelector('video');
    return video.ended || video.currentTime >= target;
  };
  // Keep the frame at the seek target even if playback advances before a
  // sampling browser can finish taking its first playback screenshot.
  if (sampling) await sample();
  await client?.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await tab.evaluate(() => window.playClip());
  if (sampling) {
    const until = Date.now() + seconds * 1000;
    // play() can resolve before the media clock advances. Retain every
    // screenshot for the full wall interval and cover the media interval too.
    do {
      await sample();
      if (Date.now() > until + 5000) throw Error('Playback stalled before end of sample');
    } while (Date.now() < until || !await tab.evaluate(reachedEnd, end));
    // Include the last displayed pair as well as the initial seek.
    await tab.evaluate(() => document.querySelector('video').pause());
    await sample();
  } else {
    await tab.waitForTimeout(seconds * 1000);
    await tab.waitForFunction(reachedEnd, end, { timeout: 5000 });
    await client.send('Page.stopScreencast');
    stopped = true;
  }
  const result = await tab.evaluate(() => window.stopCapture());
  // Drain frames in flight when the stop was requested before counting files.
  await client?.send('Runtime.evaluate', { expression: '0' });
  // Finish all acknowledgements before detaching. A final image received
  // during detach still needs its write to complete before validation.
  await Promise.all(pending);
  await client?.detach();
  await Promise.all(pending);
  if (errors.length || !captured || !result.measurements.some(frame => frame.kind === 'frame'))
    throw Error('Capture failed ' + errors.join(', '));
  fs.writeFileSync(path.join(args.out, 'timing.json'), JSON.stringify({
    captured, browser: browser.version(), browserName, sampling, mode, rate, from, seconds, ...result,
  }, null, 2));
  console.log({ captured, renders: result.measurements.length, queued: result.queued, skipped: result.skipped, paired: result.paired });
} finally {
  await browser?.close();
  server.close();
}
