// Compare the visible video and subtitle counters in the actual player after live seeks.
// Options: --browser firefox|chrome --clip movie.mp4 --ass counter.ass --player-root ../nomercy-player-web
// Use --short-clear for the 25 s clear fragmented counter. The default checks seeks up to 45 s.
// On Windows, --firefox-wmf-buffered disables low latency only in a temporary Firefox profile.
// From nomercy-libass, run node conformance/tools/frame-counter/check-player-seeks.mjs <new output dir>.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectCounter, setupProtectedCounter, summarizeProtected } from './protected-seeks.mjs';
import { checkSeekDuration, episodeCoverage, nativeControlResult, playSeeks, summarizeDelivery, summarizeSeeks, summarizePreviews } from './clear-seeks.mjs';
import { installCounterReader, monitorCallbacks, playResume, summarizeResume } from './resume-counter.mjs';
import { screenCoverage, windowCadence } from './screen-coverage.mjs';
import { captureWindow } from './window-capture.mjs';
import { createCapture, orderScreencast, recordPlayback } from './capture-counter.mjs';
import { serveFile } from './media-range.mts';

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(tools, '../../..');
const { values, positionals: [output] } = parseArgs({
  allowPositionals: true,
  options: {
    browser: { type: 'string', default: 'firefox' },
    clip: { type: 'string' },
    'clearkey-clip': { type: 'string' },
    'chrome-screencast': { type: 'boolean', default: false },
    'firefox-native-control': { type: 'boolean', default: false },
    'firefox-refresh': { type: 'boolean', default: false },
    'firefox-window': { type: 'boolean', default: false },
    'episode-scene': { type: 'boolean', default: false },
    'clipped-seeks': { type: 'boolean', default: false },
    'short-clear': { type: 'boolean', default: false },
    continuous: { type: 'boolean', default: false },
    resume: { type: 'boolean', default: false },
    'resume-height': { type: 'string' },
    'clear-height': { type: 'string' },
    ass: { type: 'string' },
    'player-root': { type: 'string' },
    'interval-ms': { type: 'string' },
    'firefox-wmf-buffered': { type: 'boolean', default: false },
  },
});
if (!['chrome', 'firefox'].includes(values.browser)) throw Error('Expected chrome or firefox');
const buffered = values['firefox-wmf-buffered'];
if (buffered && (values.browser !== 'firefox' || process.platform !== 'win32'))
  throw Error('--firefox-wmf-buffered requires Firefox on Windows');
const firefoxUserPrefs = buffered ? { 'media.wmf.low-latency.enabled': false } : {};
if (values['firefox-window']) firefoxUserPrefs['layout.css.devPixelsPerPx'] = '1.0';
if (!!values.clip !== !!values.ass) throw Error('Supply --clip and --ass together');
const player = path.resolve(values['player-root'] ?? path.join(root, '../nomercy-player-web'), 'packages/video-player');
const fromPlayer = createRequire(path.join(player, 'package.json'));
const { firefox, chromium } = createRequire(path.join(root, 'engine-web/package.json'))('playwright');
const { createServer } = await import(pathToFileURL(fromPlayer.resolve('vite')).href);
const fixtures = path.join(root, 'build/counter');
const heightArg = values['resume-height'];
if (heightArg !== undefined && (!values.resume || !['720', '1080'].includes(heightArg)))
  throw Error('Use --resume-height 720 or 1080 with --resume');
const clearHeight = values['clear-height'];
if (clearHeight !== undefined && (values.resume || values['clearkey-clip'] !== undefined ||
    !values.clip || !['720', '1080'].includes(clearHeight)))
  throw Error('Use --clear-height 720 or 1080 with an explicit clear clip and track');
const viewport = (heightArg ?? clearHeight) === '1080' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
const clip = values.clip ?? path.join(fixtures, heightArg === '1080' ? 'fixture-1080.mp4' : 'fixture.mp4');
const track = values.ass ?? path.join(fixtures, 'counter.ass');
const protectedClip = values['clearkey-clip'];
const continuous = values.continuous;
const clipped = values['clipped-seeks'];
const cast = values['chrome-screencast'];
if (cast && (!clipped || clearHeight !== '1080' || values.browser !== 'chrome'))
  throw Error('--chrome-screencast requires Chrome with --clipped-seeks --clear-height 1080');
const windowCapture = values['firefox-window'];
const refresh = values['firefox-refresh'];
if (refresh && !windowCapture) throw Error('--firefox-refresh requires --firefox-window');
if (windowCapture && (!clipped || clearHeight !== '1080' || values.browser !== 'firefox' || process.platform !== 'win32'))
  throw Error('--firefox-window requires Firefox on Windows with --clipped-seeks --clear-height 1080');
if (clipped && (protectedClip !== undefined || values.resume || values['short-clear'] || !values.clip))
  throw Error('--clipped-seeks requires a clear counter with --clip and --ass');
if (values['short-clear'] && (values.resume || protectedClip !== undefined || !values.clip))
  throw Error('--short-clear requires an explicit clear clip and track without --resume');
if (values.resume && (values.clip || values.ass || protectedClip !== undefined || continuous || buffered ||
    (values['interval-ms'] ?? '500') !== '500'))
  throw Error('--resume requires the generated clear counter without seek options');
if (continuous && !protectedClip) throw Error('--continuous requires --clearkey-clip');
if (protectedClip !== undefined) {
  if (!values.clip || !protectedClip) throw Error('Provide both generated counter clips and their ASS');
  fs.accessSync(protectedClip);
}
const encryptedSamplesPerFragment = protectedClip ? inspectCounter(fs.readFileSync(protectedClip)) : [];
fs.accessSync(clip);
fs.accessSync(track);
// The generated clip can have an initial empty edit. Timestamped
// packets use movie PTS. Firefox's untimed RGB clock starts at zero.
let movieStartMs = 0;
if (clipped) {
  const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=start_time,avg_frame_rate', '-of', 'json', clip], { encoding: 'utf8' }));
  movieStartMs = Number(streams[0]?.start_time) * 1000;
  if (!Number.isFinite(movieStartMs) || streams[0].avg_frame_rate !== '24000/1001')
    throw Error('Expected the generated 24000/1001 clear counter');
}
const episode = values['episode-scene'];
if (episode && (!windowCapture || movieStartMs !== 0 || values['interval-ms'] !== undefined))
  throw Error('--episode-scene requires --firefox-window, a zero-based ep-pattern clip and no --interval-ms');
const fontDir = path.resolve(path.dirname(track), 'fonts');
const fonts = episode ? fs.readdirSync(fontDir, { withFileTypes: true })
  .filter(entry => entry.isFile() && /\.(otf|ttf)$/i.test(entry.name))
  .map(entry => path.join(fontDir, entry.name)).sort() : [];
if (episode && !fonts.length) throw Error('Missing episode fonts');
const intervalMs = episode ? 45000 : Number(values['interval-ms'] ?? '500');
if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw Error('Expected a positive interval in milliseconds');
const nativeControl = values['firefox-native-control'];
if (nativeControl && (!refresh || episode || intervalMs > 1000))
  throw Error('--firefox-native-control requires --firefox-refresh and clipped seeks at up to 1000 ms');
const shortJumps = [8, 2, 11, 4, 9, 7, 3, 10, 5, 12];
// The target 45 s leaves only 3.292 ms of picture 1078. Return to it
// from three different GOP positions and finish with an ordinary seek.
// At full HD the browser can sample fewer than 100 screenshots in
// one ordinary sequence. Repeat the jumps without slowing the cadence.
const ordinary = values['short-clear'] ? shortJumps : [8, 25, 11, 45, 19, 7, 30, 20, 45, 12];
const jumps = episode ? [116.116]
  : clipped ? Array.from({ length: 12 }, () => [20, 45, 12, 45, 8, 45]).flat().concat(12)
  : clearHeight === '1080' ? ordinary.concat(ordinary) : ordinary;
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
  await page.evaluate(async ({ fontCount, nativeControl }) => {
    const p = window.player;
    if (window.AssSubtitlesPlugin?.id !== 'ass-subtitles') throw Error('Expected the ass-subtitles player plugin');
    const fonts = Array.from({ length: fontCount }, (_, i) => new URL('/episode-font/' + i, location.href).href);
    if (!nativeControl) p.addPlugin(window.AssSubtitlesPlugin, { workerUrl: '/libass-worker/renderer.js', ...(fontCount ? { fonts } : {}) });
    p.setup({ playlist: [{ id: 'one', file: new URL('/clock.mp4', location.href).href }], muted: true, autoPlay: true });
    await p.ready();
    // The control gradient covers the top codes while paused and after a seek.
    if (fontCount) {
      const { DesktopUiPlugin } = await import('/src/plugins/desktop-ui/index.ts');
      p.getPlugin(DesktopUiPlugin).disable();
    }
  }, { fontCount: fonts.length, nativeControl });
  await page.waitForFunction(() => window.player.videoElement.readyState >= 2);
  if (resume || (clipped && !nativeControl)) await page.evaluate(installCounterReader);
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
  const requested = [20, ...jumps];
  try {
    const duration = await page.evaluate(() => window.player.videoElement.duration);
    checkSeekDuration(duration, requested);
    if (episode && duration < 162) throw Error('Generate at least 162 seconds with ep-pattern.py');
    if (nativeControl) return await measureNativeControl(page, errors, requested, duration);
    return await measureClear(page, errors, requested, duration);
  } finally {
    await page.evaluate(() => window.player.dispose());
  }
}

async function measureNativeControl(page, errors, requested, duration) {
  await page.evaluate(() => {
    const video = window.player.videoElement;
    video.pause();
    video.currentTime = 5;
  });
  await page.waitForFunction(() => {
    const video = window.player.videoElement;
    return video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 5) < 0.1;
  });
  await page.waitForTimeout(200);
  const options = { targets: jumps, interval: intervalMs, clipped, nativeControl: true };
  const { measurement, rows, times, probe } = await captureWindow(page, output,
    () => page.evaluate(playSeeks, options), true);
  const browser = page.context().browser().version();
  return () => {
    const cadence = windowCadence(requested, rows, times, probe);
    const result = nativeControlResult(measurement, requested, cadence, rows, errors);
    const report = { control: 'video-only', browser, firefoxUserPrefs, duration, jumps: requested, intervalMs,
      viewport, ...measurement, captured: rows.length, errors, ...result };
    fs.writeFileSync(path.join(output, 'native-control.json'), JSON.stringify(report, null, 2) + '\n');
    if (!result.cadencePassed) throw Error('Video-only control failed. See ' + output);
  };
}

async function measureClear(page, errors, requested, duration) {
  await page.evaluate(async () => {
    const p = window.player;
    p.videoElement.pause();
    p.videoElement.currentTime = 5;
    await p.getPlugin(window.AssSubtitlesPlugin).subtitle(new URL('/clock.ass', location.href).href);
  });
  await page.waitForFunction(() => window.player.getPlugin(window.AssSubtitlesPlugin).renderer()?.stats().frames > 0);
  if (episode) await page.waitForFunction(count =>
    window.player.getPlugin(window.AssSubtitlesPlugin).renderer()?.stats().fonts === count, fonts.length);
  await page.waitForTimeout(200);
  const canvas = await page.evaluate(() => {
    const { width, height } = document.querySelector('canvas.nomercy-libass-box');
    return { width, height };
  });
  if (clearHeight && (canvas.width !== viewport.width || canvas.height !== viewport.height))
    throw Error('Unexpected clear counter canvas size ' + canvas.width + 'x' + canvas.height);
  const options = { targets: jumps, interval: intervalMs, clipped, episode };
  const play = () => page.evaluate(playSeeks, options);
  const recording = windowCapture
    ? await captureWindow(page, output, play, refresh, episode)
    : cast ? await captureCompositor(page, options, errors) : await captureScreenshots(page, play);
  // Keep the browser and the fixture server alive only during capture.
  // Decode the JPEG/PNG sequence after both have been closed.
  const browser = page.context().browser().version();
  return () => {
    const data = typeof recording === 'function' ? recording() : recording;
    verifyClear(browser, errors, requested, duration, canvas, data);
  };
}

function verifyClear(browser, errors, requested, duration, canvas, { measurement, captured, rows, times, probe }) {
  const screen = clipped ? screenCoverage(measurement.paints, rows, times, probe) : undefined;
  if (measurement.missingMarker?.length) errors.push('Window reference marker disappeared');
  if (refresh && !measurement.refresh?.valid) errors.push('Invalid window refresh counter');
  const matching = rows.filter(row => Number(row[2]) > 0 && row[2] === row[3] && row[4] === '0').length;
  const distinct = new Set(rows.map(row => row[2])).size;
  const assessment = summarizeSeeks(measurement, requested, clipped, movieStartMs);
  const aligned = rows.length === captured && matching === captured;
  const previews = clipped ? summarizePreviews(measurement, movieStartMs) : undefined;
  const delivery = clipped ? summarizeDelivery(measurement) : undefined;
  const coverage = episode ? episodeCoverage(measurement.paints, rows) : undefined;
  if (episode && (!coverage.passed || measurement.finalTime < 161.035)) errors.push('Incomplete episode scene');
  const passed = !errors.length && assessment.confirmed && (!clipped || (previews.passed && delivery.passed && screen.passed)) &&
    measurement.finalTime > jumps.at(-1) + 0.5 && captured > 100 && distinct > 50 && aligned;
  const report = { browser, firefoxUserPrefs, duration, jumps: requested, intervalMs,
    ...(episode && { episode: { fonts: fonts.length, complementaryCounters: true, coverage } }),
    ...(refresh && !episode && intervalMs <= 1000 && { cadence: windowCadence(requested, rows, times, probe) }),
    viewport, canvas, ...measurement, ...assessment, previews, delivery, screen,
    captured, distinct, matching, aligned, errors, passed };
  fs.writeFileSync(path.join(output, 'timing.json'), JSON.stringify(report, null, 2) + '\n');
  if (cast) fs.unlinkSync(path.join(output, 'pending.json'));
  if (!passed) throw Error('Player seek timing failed. See ' + output);
}

async function captureCompositor(page, options, errors) {
  const recorder = await createCapture(page, path.join(output, 'shots'), errors, false, true);
  const { measurement, capture, changes } = await recordPlayback(page, recorder,
    () => page.evaluateHandle(playSeeks, options));
  // Windows can block profile cleanup after Chrome has exited. Preserve
  // the raw counters and capture clock until the full verdict is on disk.
  fs.writeFileSync(path.join(output, 'pending.json'), JSON.stringify({
    passed: false, verified: false, browser: page.context().browser().version(),
    movieStartMs, changes, measurement, capture, errors,
  }), { flag: 'wx' });
  return () => decodeCompositor(measurement, capture, changes);
}

function decodeCompositor(measurement, capture, changes) {
  const raw = decodeCounters(false);
  const { order, frameMs, times, rows } = orderScreencast(capture, raw);
  // Keep the frame number in pairs.txt mapped to the original JPEG.
  const pairs = raw.map(([index, , ...rest], i) => [index, (frameMs[i] / 1000).toFixed(6), ...rest].join(' '));
  fs.writeFileSync(path.join(output, 'pairs.txt'), 'rec_frame pts_s video overlay diff\n' + pairs.join('\n') + '\n');
  measurement.screencast = { markerChanges: changes, order, frameMs, receiptSeconds: capture.receiptSeconds };
  return { measurement, captured: capture.captured, rows, times };
}

async function captureScreenshots(page, play) {
  let captured = 0;
  let playing = true;
  const sample = async () => {
    const image = await page.screenshot();
    fs.writeFileSync(path.join(output, 'shots', 's' + String(captured++).padStart(5, '0') + '.png'), image);
  };
  await sample();
  const playback = play().finally(() => { playing = false; });
  const [, measurement] = await Promise.all([
    (async () => { while (playing) await sample(); })(), playback,
  ]);
  return () => ({ measurement, captured, rows: decodeCounters(false) });
}

function decodeCounters(timed) {
  const pairs = path.join(output, 'pairs.txt');
  execFileSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [
    path.join(tools, 'read-offsets.py'), path.join(output, cast ? 'shots/s%05d.jpg' : 'shots/s%05d.png'),
    ...(timed ? ['--timing', path.join(output, 'timing.json')] : []),
    ...(clearHeight ? ['--scale', String(viewport.width / 1280)] : []),
    '--crop-left', '20,130,512,32', '--crop-right', '748,130,512,32', '--quiet', '--pairs', pairs,
  ], { stdio: 'inherit' });
  return fs.readFileSync(pairs, 'utf8').trim().split(/\r?\n/).slice(1).map(row => row.split(/\s+/));
}

async function measureProtected(page, errors) {
  const targets = continuous ? [] : shortJumps;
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
        return code + "\nimport { FramePresenter } from '../../frame-timing/presenter';\n" +
          'window.counterClasses = { FramePresenter, MaskCompositor };\n';
    },
    configureServer(vite) {
      vite.middlewares.use((req, res, next) => {
        if (req.headers.host !== '127.0.0.1:' + req.socket.localPort) return next();
        if (protectedClip && req.url === '/counter-source.mjs')
          return serveFile(req, res, path.join(tools, 'media-source-fixture.mjs'), 'text/javascript');
        if (protectedClip && req.url === '/counter.cenc.mp4')
          return serveFile(req, res, protectedClip, 'video/mp4');
        if (episode && /^\/episode-font\/\d+$/.test(req.url)) {
          const font = fonts[Number(req.url.split('/').pop())];
          if (font) return serveFile(req, res, font, 'application/octet-stream');
        }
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
    : await firefox.launch({ firefoxUserPrefs, headless: !windowCapture });
  try {
    return await test(browser);
  } finally {
    await browser.close();
  }
}

let verify;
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
    verify = await withBrowser(async browser => {
      const page = await browser.newPage({ viewport, screen: clearHeight ? viewport : undefined });
      try {
        return await measure(page, url);
      } finally {
        await page.close();
      }
    });
  }
} finally {
  await server.close();
}
verify?.();
