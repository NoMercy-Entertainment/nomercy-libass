// Compare the visible video and subtitle counters in the actual player after live seeks.
// From nomercy-libass, run node conformance/tools/frame-counter/check-player-seeks.mjs <new output dir>.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(tools, '../../..');
const player = path.resolve(root, '../nomercy-player-web/packages/video-player');
const fromPlayer = createRequire(path.join(player, 'package.json'));
const { firefox } = createRequire(path.join(root, 'engine-web/package.json'))('playwright');
const { createServer } = await import(pathToFileURL(fromPlayer.resolve('vite')).href);
const fixtures = path.join(root, 'build/counter');
const clip = fs.readFileSync(path.join(fixtures, 'fixture.mp4'));
const jumps = [8, 25, 11, 45, 19, 7, 30, 20, 45, 12];
const output = process.argv[2];
if (!output || fs.existsSync(output)) throw Error('Supply a new output directory');
fs.mkdirSync(path.join(output, 'shots'), { recursive: true });

async function measure(page, url) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/libass-worker/*', route => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (!/^[\w.-]+$/.test(name) || name.includes('..')) return route.abort();
    return route.fulfill({ path: fromPlayer.resolve('@nomercy-entertainment/nomercy-libass/worker/' + name) });
  });
  await page.route('**/clock.ass', route => route.fulfill({
    path: path.join(fixtures, 'counter.ass'), contentType: 'text/plain',
  }));
  await page.route('**/clock.mp4', route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range);
    if (!range) return route.fulfill({ contentType: 'video/mp4', body: clip });
    const first = Number(range[1]);
    const last = Math.min(clip.length - 1, Number(range[2] || clip.length - 1));
    if (first > last) return route.fulfill({ status: 416 });
    return route.fulfill({
      status: 206, contentType: 'video/mp4', body: clip.subarray(first, last + 1),
      headers: { 'content-range': 'bytes ' + first + '-' + last + '/' + clip.length, 'accept-ranges': 'bytes' },
    });
  });
  await page.goto(new URL('/e2e/fixture-full.html', url).href);
  await page.waitForFunction(() => window.__playerReady);
  await page.addStyleTag({ content: '#player{width:1280px!important;height:720px!important}body{overflow:hidden}' });
  await page.evaluate(async () => {
    const p = window.player;
    p.addPlugin(window.LibassPlugin, { workerUrl: '/libass-worker/renderer.js' });
    p.setup({ playlist: [{ id: 'one', file: new URL('/clock.mp4', location.href).href }], muted: true, autoPlay: true });
    await p.ready();
  });
  await page.waitForFunction(() => window.player.videoElement.readyState >= 2);
  await page.evaluate(async () => {
    const p = window.player;
    p.videoElement.pause();
    p.videoElement.currentTime = 5;
    await p.getPlugin(window.LibassPlugin).subtitle(new URL('/clock.ass', location.href).href);
  });
  await page.waitForFunction(() => window.player.getPlugin(window.LibassPlugin).renderer()?.stats().frames > 0);
  await page.waitForTimeout(200);
  let captured = 0;
  let playing = true;
  const sample = async () => {
    const image = await page.screenshot();
    fs.writeFileSync(path.join(output, 'shots', 's' + String(captured++).padStart(5, '0') + '.png'), image);
  };
  await sample();
  const playback = page.evaluate(async targets => {
    const video = window.player.videoElement;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const seeks = [];
    let start;
    video.addEventListener('seeking', () => { start = performance.now(); });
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
      await wait(500);
    }
    await wait(800);
    video.pause();
    await wait(300);
    return { seeks, finalTime: video.currentTime };
  }, jumps).finally(() => { playing = false; });
  const [, { seeks, finalTime }] = await Promise.all([
    (async () => { while (playing) await sample(); })(), playback,
  ]);
  await page.evaluate(() => window.player.dispose());
  const pairs = path.join(output, 'pairs.txt');
  execFileSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [
    path.join(tools, 'read-offsets.py'), path.join(output, 'shots/s%05d.png'),
    '--crop-left', '20,130,512,32', '--crop-right', '748,130,512,32', '--quiet', '--pairs', pairs,
  ], { stdio: 'inherit' });
  const rows = fs.readFileSync(pairs, 'utf8').trim().split(/\r?\n/).slice(1).map(row => row.split(' '));
  const matching = rows.filter(row => row[4] === '0').length;
  const distinct = new Set(rows.map(row => row[2])).size;
  const completed = seeks.length;
  const passed = !errors.length && completed === jumps.length + 1 && finalTime > jumps.at(-1) + 0.5 &&
    captured > 100 && distinct > 50 && rows.length === captured && matching === captured;
  const report = { browser: page.context().browser().version(), jumps: [20, ...jumps], completed, seeks, finalTime,
    captured, distinct, matching, errors, passed };
  fs.writeFileSync(path.join(output, 'timing.json'), JSON.stringify(report, null, 2) + '\n');
  if (!passed) throw Error('Player seek timing failed. See ' + output);
}

const server = await createServer({ root: player, server: { host: '127.0.0.1', port: 5503 } });
try {
  await server.listen();
  const browser = await firefox.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await measure(page, server.resolvedUrls.local[0]);
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
