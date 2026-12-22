import { checkCanvasTiles, testSurface } from './canvas-tiles.ts';
import { checkFallbackSize } from './fallback-size.ts';
import { checkOverlayTransitions } from './overlay-transitions.ts';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium, firefox } from 'playwright';
import type { SubtitleImage, TrackRenderer } from '../src/contract.js';

const root = resolve('dist');
const types = new Map([['.js', 'text/javascript'], ['.wasm', 'application/wasm']]);
const server = createServer(async (req, res) => {
  if (req.url === '/player-timing.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end(await readFile('../build/player-timing.js'));
  }
  const frame = /^\/([a-z0-9]+-\d+\.argb\.z)$/u.exec(req.url ?? '');
  const path = frame ? resolve('../engine-kmp/build/conformance', frame[1]!) : resolve(root, '.' + req.url);
  if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (path === root) return res.end('Ready');
  try {
    if (!frame && !path.startsWith(root + sep)) throw Error('Invalid path');
    const data = await readFile(path);
    res.writeHead(200, { 'Content-Type': types.get(extname(path)) ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
const canvas = process.env.CANVAS === '1';
const gpu = process.env.GPU === '1';
if (canvas && gpu) throw Error('Run CANVAS=1 and GPU=1 separately');
const headless = process.env.HEADED !== '1';
const browser = process.env.FIREFOX === '1' ? await firefox.launch({ headless })
  : await chromium.launch({ channel: process.env.CHROME_CHANNEL, headless });
try {
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing port');
  const page = await browser.newPage();
  page.on('pageerror', console.error);
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
  await page.goto('http://127.0.0.1:' + address.port);
  await checkFallbackSize(page);
  await checkCanvasTiles(page);
  await checkOverlayTransitions(page);
  if (gpu) {
    await page.evaluate(async ({ surface, small }) => {
      const entry = '/index.js';
      const api: typeof import('../src/index.js') = await import(entry);
      const overlay = new api.MaskCompositor(document.body);
      overlay.setSurface(surface);
      const base = { token: 1, generation: 1, nextChangeAtMs: null };
      const mask = { ...base, kind: 'frame' as const, waitingLines: 0,
        images: [{ x: 0, y: 0, width: 1, height: 1, colour: 0xff000000, pixels: new Uint8Array([255]) }] };
      const unchanged = { ...base, kind: 'unchanged' as const };
      const tile = document.createElement('canvas');
      tile.width = tile.height = 16;
      const image = tile.getContext('2d')!;
      function verifyPair(context: WebGL2RenderingContext | CanvasRenderingContext2D) {
        const sample = () => {
          if (context instanceof CanvasRenderingContext2D) return context.getImageData(0, 0, 2, 1).data.join();
          const pixels = new Uint8Array(8);
          context.readPixels(0, 15, 2, 1, context.RGBA, context.UNSIGNED_BYTE, pixels);
          return pixels.join();
        };
        function draw(frame: typeof mask | typeof unchanged | (typeof base & { kind: 'empty' }),
                      timestamp: number, colour: string, expected: string) {
          image.fillStyle = colour;
          image.fillRect(0, 0, 16, 16);
          overlay.paint(frame, {
          width: tile.width, height: tile.height,
          draw: (ctx, width, height) => ctx.drawImage(tile, 0, 0, width, height),
          upload: gl => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tile),
        });
          const actual = sample();
          if (actual !== expected) throw Error('Paired pixels ' + actual + ', expected ' + expected);
        }
        draw(mask, 0, '#00ff00', '255,0,0,255,0,255,0,255');
        draw(unchanged, 1000, '#0000ff', '255,0,0,255,0,0,255,255');
        draw({ ...base, kind: 'empty' }, 2000, '#00ff00', '0,255,0,255,0,255,0,255');
        overlay.paint(unchanged);
        if (sample() !== '0,0,0,0,0,0,0,0') throw Error('Opaque video left behind');
      }
      const gl = document.querySelector('canvas')?.getContext('webgl2');
      if (!gl) throw Error('No WebGL');
      // A fresh overlay has a transparent background. Only the overlap
      // between the clipped first two masks needs a framebuffer copy.
      const copy = gl.copyTexSubImage2D;
      const regions: number[][] = [];
      gl.copyTexSubImage2D = function (...args) {
        regions.push(args.slice(2));
        copy.apply(this, args);
      };
      try {
        const solid = (x: number, y: number, width: number, height: number, colour: number) =>
          ({ x, y, width, height, colour, pixels: new Uint8Array(width * height).fill(255) });
        overlay.paint({ ...mask, images: [
          solid(-1, -1, 4, 4, 0xff000000),
          solid(2, 1, 3, 3, 0x00ff007f),
          solid(12, 12, 6, 6, 0x0000ff00),
          solid(16, 1, 2, 2, 0xffffffff),
        ] });
        const pixel = (x: number, y: number) => {
          const buf = new Uint8Array(4);
          gl.readPixels(x, 15 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
          return buf.join();
        };
        if (pixel(0, 0) !== '255,0,0,255' || pixel(2, 1) !== '127,128,0,255' ||
            pixel(2, 3) !== '0,128,0,128' || pixel(4, 1) !== '0,128,0,128' ||
            pixel(6, 6) !== '0,0,0,0' || pixel(15, 15) !== '0,0,255,255')
          throw Error('Clipped or translucent overlay blended incorrectly');
        overlay.paint({ ...mask, images: [solid(2, 1, 3, 3, 0x00ff007f)] });
        if (pixel(2, 1) !== '0,128,0,128' || pixel(15, 15) !== '0,0,0,0')
          throw Error('Previous mask leaked into a transparent frame');
        if (JSON.stringify(regions) !== '[[0,0,2,13,1,2]]')
          throw Error('Unexpected framebuffer copies ' + JSON.stringify(regions));
      } finally {
        gl.copyTexSubImage2D = copy;
      }
      // A tiny player must not retain the old fullscreen scratch buffer.
      const upload = gl.texImage2D;
      const allocations: number[][] = [];
      gl.texImage2D = new Proxy(upload, {
        apply(target, self, args) {
          if (args[2] === gl.RGBA8 && args[8] === null) allocations.push([args[3], args[4]]);
          return Reflect.apply(target, self, args);
        },
      });
      try {
        overlay.setSurface(small);
        overlay.clear();
        if (JSON.stringify(allocations) !== '[[1,1]]') throw Error('Oversized scratch texture after resizing');
      } finally {
        gl.texImage2D = upload;
      }
      overlay.setSurface(surface);
      verifyPair(gl);
      overlay.paint(mask);
      overlay.paint({ ...base, kind: 'held', reason: 'engine-restarting' });
      const canvas = document.querySelector('canvas');
      const ext = canvas?.getContext('webgl2')?.getExtension('WEBGL_lose_context');
      if (!canvas || !ext) throw Error('Cannot exercise WebGL context loss');
      const lost = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Context loss timeout')), 3000);
        canvas.addEventListener('webglcontextlost', () => { clearTimeout(timeout); resolve(); });
      });
      ext.loseContext();
      await lost;
      const ctx = document.querySelector('canvas')?.getContext('2d');
      if (!ctx || ctx.canvas.style.left !== '2px' || ctx.getImageData(0, 0, 1, 1).data.join() !== '255,0,0,255')
        throw Error('Canvas fallback did not preserve the held frame');
      verifyPair(ctx);
      overlay.paint(mask);
      overlay.clear();
      if (ctx.getImageData(0, 0, 1, 1).data[3]) throw Error('Canvas did not clear');
      overlay.dispose();
      if (document.querySelector('canvas')) throw Error('Detached compositor leaked a canvas');
    }, { surface: testSurface(16, 16, 2, 3), small: testSurface(4, 4) });
    console.log('WebGL context loss and Canvas fallback verified');
  }
  const chunks = await readFile('../conformance/cases/chunks.txt', 'utf8');
  let checked = 0;
  let differences = 0;
  for (const record of chunks.trim().split(/\r?\n/u)) {
    const [name, rate] = record.split(' ');
    const text = await readFile('../conformance/cases/' + name + '.ass', 'utf8');
    const baseline = await readFile('../engine-kmp/build/conformance/' + name + '-' + rate + '.txt', 'utf8');
    const actual = await page.evaluate(async ({ text, fps, name, gpu, canvas, surface }) => {
      const entry = '/index.js';
      const api: typeof import('../src/index.js') = await import(entry);
      const engine: TrackRenderer = await api.createLibassEngine();
      async function digest(images: readonly SubtitleImage[]) {
        const bytes = new Uint8Array(images.reduce((n, image) => n + 20 + image.pixels.length, 0));
        const view = new DataView(bytes.buffer);
        let offset = 0;
        for (const img of images) {
          for (const n of [img.x, img.y, img.width, img.height, img.colour]) {
            view.setInt32(offset, n);
            offset += 4;
          }
          bytes.set(img.pixels, offset);
          offset += img.pixels.length;
        }
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      }
      try {
        const size = surface.screen;
        engine.setSurface(surface);
        const overlay = gpu || canvas ? new api.MaskCompositor(document.body, gpu) : undefined;
        overlay?.setSurface(surface);
        const element = document.querySelector('canvas');
        const gl = gpu && element?.getContext('webgl2');
        const ctx = canvas && element?.getContext('2d');
        if (gpu && !gl) throw Error('WebGL2 required for GPU conformance');
        if (canvas && !ctx) throw Error('Canvas 2D required for fallback conformance');
        const black = document.createElement('canvas');
        black.width = size.width;
        black.height = size.height;
        const under = canvas && black.getContext('2d');
        const data = overlay ? (await fetch('/' + name + '-' + fps + '.argb.z')).body : null;
        const expected = data ? new Uint8Array(await new Response(
          data.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer()) : undefined;
        const rgba = new Uint8Array(size.width * size.height * 4);
        if (overlay && expected?.length !== rgba.length * (10 * fps + 1))
          throw Error('Missing or incomplete composited frames');
        let maximum = 0;
        let failures = 0;
        const result = await engine.loadTrack({ id: 'test', source: { kind: 'text', text } });
        if (result.events !== 1) throw Error('Incorrect event count');
        const lines: string[] = [];
        let previous = '';
        for (let i = 0; i <= 10 * fps; i++) {
          const at = Math.round(i * 1000 / fps);
          const frame = await engine.render({ mediaTimeMs: at, rate: 1, discontinuity: 0 });
          if (expected && overlay) {
            overlay.paint(frame);
            if (frame.kind !== 'unchanged') {
              if (gl) {
                gl.readPixels(0, 0, size.width, size.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
                if (gl.getError() !== gl.NO_ERROR) throw Error('WebGL readback failed');
              } else if (ctx && under) {
                // Reading straight RGB and multiplying back can lose a byte.
                // Black reveals the stored premultiplied colours directly.
                const alpha = ctx.getImageData(0, 0, size.width, size.height).data;
                under.fillRect(0, 0, size.width, size.height);
                under.drawImage(ctx.canvas, 0, 0);
                rgba.set(under.getImageData(0, 0, size.width, size.height).data);
                for (let k = 3; k < rgba.length; k += 4) rgba[k] = alpha[k]!;
              } else throw Error('Missing canvas readback');
            }
            let delta = 0;
            for (let y = 0; y < size.height; y++) {
              const offset = (i * size.height + y) * size.width * 4;
              const row = (gl ? size.height - 1 - y : y) * size.width * 4;
              for (let x = 0; x < size.width * 4; x += 4) {
                for (let c = 0; c < 4; c++)
                  delta = Math.max(delta, Math.abs(rgba[row + x + c]! - expected[offset + x + ((c + 1) % 4)]!));
              }
            }
            maximum = Math.max(delta, maximum);
            if (delta > (canvas ? 0 : 1)) failures++;
          }
          if (frame.kind === 'frame') previous = await digest(frame.images);
          if (frame.kind === 'empty') previous = '-';
          if (frame.kind === 'held') throw Error(frame.reason);
          lines.push(at + ' ' + previous);
        }
        overlay?.dispose();
        if (gl) gl.getExtension('WEBGL_lose_context')?.loseContext();
        return { lines, maximum, failures };
      } catch (error) {
        throw Error(String(error) + ' ' + String(error instanceof Error ? error.cause : ''));
      } finally {
        await engine.close();
      }
    }, { text, fps: Number(rate), name, gpu, canvas, surface: testSurface(320, 180) });
    const expected = baseline.trim().split(/\r?\n/u);
    if (expected.length !== actual.lines.length) throw Error('Frame count mismatch');
    const failed = actual.lines.filter((line, i) => line !== expected[i]);
    differences += failed.length + actual.failures;
    checked += actual.lines.length;
    console.log(record, actual.lines.length, 'frames, mismatches', failed.length, failed[0] ?? '', canvas ? 'Canvas failures' : 'GPU failures', actual.failures, 'max delta', actual.maximum);
  }
  console.log(checked, 'frames checked,', differences, 'differences');
  if (differences) process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
