// Compare the visible video and subtitle counters in the actual player after live seeks.
// Options: --browser firefox|chrome --clip movie.mp4 --ass counter.ass --player-root ../nomercy-player-web
// On Windows, --firefox-wmf-buffered disables low latency only in a temporary Firefox profile.
// From nomercy-libass, run node conformance/tools/frame-counter/check-player-seeks.mjs <new output dir>.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectCounter, setupProtectedCounter, summarizeProtected } from './protected-seeks.mjs';
import { monitorCallbacks, playResume, summarizeResume } from './resume-counter.mjs';
import { createCapture } from './capture-counter.mjs';
import { serveFile } from './media-range.mts';

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(tools, '../../..');
const { values, positionals: [output] } = parseArgs({
  allowPositionals: true,
  options: {
    browser: { type: 'string', default: 'firefox' },
    clip: { type: 'string' },
    'clearkey-clip': { type: 'string' },
    continuous: { type: 'boolean', default: false },
    resume: { type: 'boolean', default: false },
    'resume-height': { type: 'string' },
    ass: { type: 'string' },
    'player-root': { type: 'string' },
    'interval-ms': { type: 'string', default: '500' },
    'firefox-wmf-buffered': { type: 'boolean', default: false },
  },
});
if (!['chrome', 'firefox'].includes(values.browser)) throw Error('Expected chrome or firefox');
const buffered = values['firefox-wmf-buffered'];
if (buffered && (values.browser !== 'firefox' || process.platform !== 'win32'))
  throw Error('--firefox-wmf-buffered requires Firefox on Windows');
const firefoxUserPrefs = buffered ? { 'media.wmf.low-latency.enabled': false } : {};
if (!!values.clip !== !!values.ass) throw Error('Supply --clip and --ass together');
const player = path.resolve(values['player-root'] ?? path.join(root, '../nomercy-player-web'), 'packages/video-player');
const fromPlayer = createRequire(path.join(player, 'package.json'));
const { firefox, chromium } = createRequire(path.join(root, 'engine-web/package.json'))('playwright');
const { createServer } = await import(pathToFileURL(fromPlayer.resolve('vite')).href);
const fixtures = path.join(root, 'build/counter');
const heightArg = values['resume-height'];
if (heightArg !== undefined && (!values.resume || !['720', '1080'].includes(heightArg)))
  throw Error('Use --resume-height 720 or 1080 with --resume');
const viewport = heightArg === '1080' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
const clip = values.clip ?? path.join(fixtures, heightArg === '1080' ? 'fixture-1080.mp4' : 'fixture.mp4');
const track = values.ass ?? path.join(fixtures, 'counter.ass');
const protectedClip = values['clearkey-clip'];
const continuous = values.continuous;
if (values.resume && (values.clip || values.ass || protectedClip !== undefined || continuous || buffered ||
    values['interval-ms'] !== '500'))
  throw Error('--resume requires the generated clear counter without seek options');
if (continuous && !protectedClip) throw Error('--continuous requires --clearkey-clip');
if (protectedClip !== undefined) {
  if (!values.clip || !protectedClip) throw Error('Provide both generated counter clips and their ASS');
  fs.accessSync(protectedClip);
}
const encryptedSamplesPerFragment = protectedClip ? inspectCounter(fs.readFileSync(protectedClip)) : [];
fs.accessSync(clip);
fs.accessSync(track);
const intervalMs = Number(values['interval-ms']);
if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw Error('Expected a positive interval in milliseconds');
const jumps = [8, 25, 11, 45, 19, 7, 30, 20, 45, 12];
if (!output || fs.existsSync(output)) throw Error('Supply a new output directory');
fs.mkdirSync(path.join(output, 'shots'), { recursive: true });

async function measure(page, url, resume) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/libass-worker/*', route => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (!/^[\w.-]+$/.test(name) || name.includes('..')) return route.abort();
    return route.fulfill({ path: fromPlayer.resolve('@nomercy-entertainment/nomercy-libass/worker/' + name) });
  });
  await page.goto(new URL('/e2e/fixture-full.html', url).href);
  await page.waitForFunction(() => window.__playerReady);
  await page.addStyleTag({ content: `#player{width:${viewport.width}px!important;height:${viewport.height}px!important}body{overflow:hidden}` });
  await page.evaluate(async () => {
    const p = window.player;
    if (window.AssSubtitlesPlugin?.id !== 'ass-subtitles') throw Error('Expected the ass-subtitles player plugin');
    p.addPlugin(window.AssSubtitlesPlugin, { workerUrl: '/libass-worker/renderer.js' });
    p.setup({ playlist: [{ id: 'one', file: new URL('/clock.mp4', location.href).href }], muted: true, autoPlay: true });
    await p.ready();
  });
  await page.waitForFunction(() => window.player.videoElement.readyState >= 2);
  if (resume) {
    try {
      const result = await page.evaluate(playResume, { start: resume.start, ...viewport });
      const data = { ...result, suppress: resume.suppress, errors };
      return { ...data, ...summarizeResume(data) };
    } finally {
      await page.evaluate(() => window.player.dispose());
    }
  }
  if (protectedClip) return measureProtected(page, errors);
  await page.evaluate(async () => {
    const p = window.player;
    p.videoElement.pause();
    p.videoElement.currentTime = 5;
    await p.getPlugin(window.AssSubtitlesPlugin).subtitle(new URL('/clock.ass', location.href).href);
  });
  await page.waitForFunction(() => window.player.getPlugin(window.AssSubtitlesPlugin).renderer()?.stats().frames > 0);
  await page.waitForTimeout(200);
  let captured = 0;
  let playing = true;
  const sample = async () => {
    const image = await page.screenshot();
    fs.writeFileSync(path.join(output, 'shots', 's' + String(captured++).padStart(5, '0') + '.png'), image);
  };
  await sample();
  const playback = page.evaluate(async ({ targets, interval }) => {
    const video = window.player.videoElement;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const seeks = [];
    let start;
    let started = 0;
    video.addEventListener('seeking', () => { started++; start = performance.now(); });
    video.addEventListener('seeked', () => {
      seeks.push({ seconds: video.currentTime, elapsedMs: Math.round(performance.now() - start) });
    });
    await video.play();
    await wait(1200);
    video.pause();
    await wait(350);
    video.currentTime = 20;
    await wait(350);
    await video.play();
    await wait(600);
    for (const target of targets) {
      video.currentTime = target;
      await wait(interval);
    }
    await wait(800);
    video.pause();
    await wait(300);
    return { started, seeks, finalTime: video.currentTime };
  }, { targets: jumps, interval: intervalMs }).finally(() => { playing = false; });
  const [, { started, seeks, finalTime }] = await Promise.all([
    (async () => { while (playing) await sample(); })(), playback,
  ]);
  await page.evaluate(() => window.player.dispose());
  const rows = decodeCounters(false);
  const matching = rows.filter(row => Number(row[2]) > 0 && row[2] === row[3] && row[4] === '0').length;
  const distinct = new Set(rows.map(row => row[2])).size;
  const completed = seeks.length;
  const requested = [20, ...jumps];
  const onTarget = seeks.every((seek, i) => Math.abs(seek.seconds - requested[i]) < 0.5);
  const aligned = rows.length === captured && matching === captured;
  const passed = !errors.length && started === requested.length && completed === requested.length &&
    onTarget && finalTime > jumps.at(-1) + 0.5 && captured > 100 && distinct > 50 && aligned;
  const report = { browser: page.context().browser().version(), firefoxUserPrefs, jumps: requested, intervalMs, started, completed, seeks, finalTime,
    captured, distinct, matching, aligned, errors, passed };
  fs.writeFileSync(path.join(output, 'timing.json'), JSON.stringify(report, null, 2) + '\n');
  if (!passed) throw Error('Player seek timing failed. See ' + output);
}

function decodeCounters(timed) {
  const pairs = path.join(output, 'pairs.txt');
  execFileSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [
    path.join(tools, 'read-offsets.py'), path.join(output, 'shots/s%05d.png'),
    ...(timed ? ['--timing', path.join(output, 'timing.json')] : []),
    '--crop-left', '20,130,512,32', '--crop-right', '748,130,512,32', '--quiet', '--pairs', pairs,
  ], { stdio: 'inherit' });
  return fs.readFileSync(pairs, 'utf8').trim().split(/\r?\n/).slice(1).map(row => row.split(/\s+/));
}

async function measureProtected(page, errors) {
  const targets = continuous ? [] : [8, 2, 11, 4, 9, 7, 3, 10, 5, 12];
  const sampling = !continuous || values.browser !== 'chrome';
  let running = true;
  const recorder = await createCapture(page, path.join(output, 'shots'), errors, sampling);
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(Error('Protected player timed out')), 30000 + targets.length * intervalMs);
  });
  const capture = async () => {
    await page.evaluate(setupProtectedCounter, continuous);
    if (continuous) {
      await page.waitForFunction(() => window.player.getPlugin(window.AssSubtitlesPlugin).renderer()?.stats().frames > 0);
      await recorder.sample();
    }
    await recorder.start();
    const playback = page.evaluate(options => window.runCounter(options), { targets, interval: intervalMs })
      .finally(() => { running = false; });
    // Bound each seek screenshot with the same page clock as the transport
    // events. A receipt timestamp on the Node process cannot do this.
    const sampleBoundsMs = [];
    const shots = async () => {
      if (!continuous) sampleBoundsMs.push(await page.evaluate(() => performance.now()));
      while (sampling && running) {
        await recorder.sample();
        if (!continuous) sampleBoundsMs.push(await page.evaluate(() => performance.now()));
      }
    };
    const [measurement] = await Promise.all([playback, shots()]);
    await recorder.stop();
    return { ...measurement, sampleBoundsMs };
  };
  let measurement, receipts;
  try {
    measurement = await Promise.race([capture(), deadline]);
  } finally {
    clearTimeout(timeout);
    running = false;
    receipts = await recorder.finish();
  }
  // Keep both planes alive until all frames have been received.
  await page.evaluate(() => window.closeCounter());
  const metrics = { ...measurement, continuous, encryptedSamplesPerFragment, browser: page.context().browser().version(), firefoxUserPrefs,
    targets, intervalMs, errors, sampling, ...receipts };
  const save = report => fs.writeFileSync(path.join(output, 'timing.json'), JSON.stringify(report, null, 2) + '\n');
  save({ ...metrics, passed: false });
  const rows = decodeCounters(true);
  const assessment = summarizeProtected(metrics, targets, rows);
  save({ ...metrics, ...assessment });
  console.log(values.browser, continuous ? 'continuous' : 'seeking', assessment.matching + '/' + metrics.captured, 'matching,',
    assessment.late, 'late,', assessment.early, 'early,', assessment.missingOverlay, 'blank,',
    assessment.missingVideo, 'unreadable video,', metrics.droppedVideoFrames, 'reported drops');
  console.log(assessment.alwaysAligned + '/' + assessment.distinct, 'distinct video codes matching in every capture');
  if (continuous) console.log(assessment.missingFrames.length, 'uncaptured video frames');
  else console.log(assessment.retainedOverlays.length, 'unchanged overlay codes across video jumps');
  if (!assessment.passed) {
    console.error('Protected seek timing failed');
    process.exitCode = 1;
  }
}

// Serve large clips as byte ranges. Loading a whole movie into a Playwright
// route would defeat the bounded MP4 metadata requests made by the player.
const server = await createServer({
  root: player,
  server: { host: '127.0.0.1', port: 5503 },
  plugins: [{
    name: 'local-frame-counters',
    enforce: 'pre',
    transform(code, id) {
      // Observe the same module instance used by the plugin. A second
      // import could register a different MediaSource timing table.
      if (protectedClip && id.replaceAll('\\', '/').endsWith('/src/plugins/ass-subtitles/index.ts'))
        return code + '\nwindow.counterClasses = { FramePresenter, MaskCompositor };\n';
    },
    configureServer(vite) {
      vite.middlewares.use((req, res, next) => {
        if (req.headers.host !== '127.0.0.1:' + req.socket.localPort) return next();
        if (protectedClip && req.url === '/counter-source.mjs')
          return serveFile(req, res, path.join(tools, 'media-source-fixture.mjs'), 'text/javascript');
        if (protectedClip && req.url === '/counter.cenc.mp4')
          return serveFile(req, res, protectedClip, 'video/mp4');
        if (req.url === '/clock.mp4') return serveFile(req, res, clip, 'video/mp4');
        if (req.url === '/clock.ass') return serveFile(req, res, track, 'text/plain');
        next();
      });
    },
  }],
});
async function withBrowser(test) {
  const browser = values.browser === 'chrome'
    ? await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' })
    : await firefox.launch({ firefoxUserPrefs });
  try {
    await test(browser);
  } finally {
    await browser.close();
  }
}

try {
  await server.listen();
  const url = server.resolvedUrls.local[0];
  if (values.resume) {
    const runs = [];
    // Isolate each seek position. A warm decoder, browser profile or
    // pending callback from the previous position must not carry over.
    for (const start of [5, 8, 12]) {
      await withBrowser(async browser => {
        for (const suppress of [false, true]) {
          const page = await browser.newPage({ viewport, screen: viewport });
          try {
            await page.addInitScript(monitorCallbacks, suppress);
            const run = await measure(page, url, { start, suppress });
            runs.push(run);
            console.log(start, suppress ? 'suppressed' : 'regular', run.matching + '/' + run.paints.length,
              'matching,', run.missing.length, 'missing, longest interval', run.longestMs, 'ms');
            const passed = runs.length === 6 && runs.every(r => r.passed);
            fs.writeFileSync(path.join(output, 'timing.json'),
              JSON.stringify({ browser: browser.version(), engine: values.browser, viewport, runs, passed }, null, 2) + '\n');
          } finally {
            await page.close();
          }
        }
      });
    }
    if (!runs.every(r => r.passed)) process.exitCode = 1;
  } else {
    await withBrowser(async browser => {
      await measure(await browser.newPage({ viewport }), url);
    });
  }
} finally {
  await server.close();
}
