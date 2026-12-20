import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FramePresenter } from '../src/presenter.js';
import { memoryStorage } from '../src/fonts/memory.js';
import { nextSample } from '../src/frame.js';
import { createLibassEngine } from '../src/engine.js';
import type { Command } from '../src/worker/protocol.js';

const workers: FakeWorker[] = [];
const track = { id: 'one', source: { kind: 'text' as const, text: '[Script Info]' } };
const time = { mediaTimeMs: 200, rate: 1, discontinuity: 0 };
let crashOnLoad = false;
let hang = false;

class FakeWorker {
  constructor() { workers.push(this); }
  terminate = vi.fn();
  onerror?: () => void;
  onmessageerror?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  postMessage({ id, command }: { id: number; command: Command }) {
    if (crashOnLoad && command.kind === 'load') {
      crashOnLoad = false;
      this.onerror?.();
      return;
    }
    if (!hang) this.onmessage?.({ data: { id } });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', FakeWorker);
  crashOnLoad = hang = false;
  workers.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function ready() {
  const engine = await createLibassEngine({ governor: { renderWatchdogMs: 20, restartWindowMs: 200 } });
  const size = { width: 320, height: 180 };
  engine.setSurface({ videoRect: { x: 0, y: 0, ...size }, density: 1, screen: size,
    sourceVideo: { ...size, pixelAspect: 1 } });
  await engine.loadTrack(track);
  return engine;
}

it('recovers a crash during load without a second network request', async () => {
  crashOnLoad = true;
  const engine = await ready();
  expect(workers).toHaveLength(2);
  expect(engine.state()).toBe('ready');
  await engine.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('recovers three times and disables subtitles after a fourth crash in the same window', async () => {
  const engine = await ready();
  const report = vi.fn();
  engine.on('error', report);
  const first = workers[0]!;
  for (let n = 0; n < 3; n++) {
    workers[n]!.onmessageerror?.();
    expect(engine.state()).toBe('failed');
    const frame = engine.render(time);
    expect(await frame).toMatchObject({ kind: 'held', reason: 'engine-restarting' });
    expect(engine.state()).toBe('ready');
    first.onerror?.();
    first.onmessage?.({ data: {} });
    expect(workers).toHaveLength(n + 2);
  }
  workers[3]!.onerror?.();
  expect(engine.state()).toBe('failed');
  expect((await engine.render(time)).kind).toBe('empty');
  expect(report).toHaveBeenCalledTimes(4);
  await engine.clearTrack();
  await expect(engine.loadTrack(track)).rejects.toMatchObject({ code: 'libass:engine/crashed' });
  await engine.close();
  expect(workers).toHaveLength(4);
});

it('removes expired failures from the restart window', async () => {
  const engine = await ready();
  for (let n = 0; n < 6; n++) {
    workers[n]!.onerror?.();
    await vi.advanceTimersByTimeAsync(201);
    expect(engine.state()).toBe('ready');
  }
  await engine.close();
});

it('terminates a hung render and ignores any later response from that worker', async () => {
  const engine = await ready();
  hang = true;
  const stale = engine.render(time);
  hang = false;
  await vi.advanceTimersByTimeAsync(21);
  expect((await stale).kind).toBe('unchanged');
  expect(workers[0]!.terminate).toHaveBeenCalledOnce();
  expect(engine.state()).toBe('ready');
  expect(workers).toHaveLength(2);
  await engine.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('prepares only the next indexed playing sample and counts only requested renders', async () => {
  const engine = await ready();
  const post = vi.spyOn(workers[0]!, 'postMessage');
  const sample = { ...time };
  nextSample.set(sample, 241.708);
  await engine.render(sample);
  expect(post.mock.calls.map(([m]) => m.command.kind)).toEqual(['render', 'prepare']);
  expect(post.mock.calls[1]![0].command).toEqual({ kind: 'prepare', time: 241.708 });
  expect(engine.stats().frames).toBe(1);
  const paused = { ...time, rate: 0 };
  nextSample.set(paused, 241.708);
  await engine.render(paused);
  for (const nextSampleMs of [195, 200, 450, NaN, Infinity]) {
    const invalid = { ...time };
    nextSample.set(invalid, nextSampleMs);
    await engine.render(invalid);
  }
  engine.setTargetFps(12);
  await engine.render(sample);
  expect(post.mock.calls.filter(([m]) => m.command.kind === 'prepare')).toHaveLength(1);
  await engine.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not trust an unchanged result after a rejected mask', async () => {
  const engine = await ready();
  await engine.render(time);
  const worker = workers[0]!;
  const post = vi.spyOn(worker, 'postMessage').mockImplementationOnce(({ id }) =>
    worker.onmessage?.({ data: { id, error: 'Frame over budget' } }));
  await expect(engine.render(time)).rejects.toThrow('Frame over budget');
  await engine.render(time);
  expect(post.mock.calls[0]![0].command).toMatchObject({ kind: 'render', force: false });
  expect(post.mock.calls[1]![0].command).toMatchObject({ kind: 'render', force: true });
  await engine.close();
});

it('watches a hung preparation without holding the current picture', async () => {
  const engine = await ready();
  const worker = workers[0]!;
  const post = worker.postMessage.bind(worker);
  worker.postMessage = message => {
    if (message.command.kind !== 'prepare') post(message);
  };
  const sample = { ...time };
  nextSample.set(sample, 241.708);
  expect((await engine.render(sample)).kind).toBe('unchanged');
  expect(engine.stats().frames).toBe(1);
  await vi.advanceTimersByTimeAsync(21);
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(engine.state()).toBe('ready');
  expect(workers).toHaveLength(2);
  const retry = vi.spyOn(workers[1]!, 'postMessage');
  await engine.render({ ...time, mediaTimeMs: 241.708 });
  expect(retry.mock.calls[0]![0].command).toMatchObject({ kind: 'render', force: true });
  await engine.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('cannot resurrect a renderer after teardown during recovery', async () => {
  const engine = await ready();
  hang = true;
  workers[0]!.onerror?.();
  await engine.close();
  await vi.advanceTimersByTimeAsync(1000);
  expect(engine.state()).toBe('closed');
  expect(workers).toHaveLength(2);
  expect(workers[1]!.terminate).toHaveBeenCalledOnce();
});

it('pins only active track bytes, including when a later load fails', async () => {
  const storage = memoryStorage(4);
  const bytes = new Uint8Array(4);
  const engine = await createLibassEngine({ storage, fetch: async path => {
    if (path === 'invalid') throw Error('unavailable');
    return bytes;
  } });
  await engine.loadTrack({ id: 'one', source: { kind: 'url', url: 'one.ass' } });
  await storage.put('new.ass', bytes, { faces: [] });
  expect(await storage.get('one.ass')).toBeTruthy();
  await expect(engine.loadTrack({ id: 'two', source: { kind: 'url', url: 'invalid' } })).rejects.toThrow();
  await storage.put('new.ass', bytes, { faces: [] });
  expect(await storage.get('one.ass')).toBeNull();
  await engine.close();
});

it('keeps the active track when a replacement signal has already expired', async () => {
  const engine = await ready();
  const before = engine.stats();
  await expect(engine.loadTrack(track, AbortSignal.abort())).rejects.toMatchObject({ code: 'libass:track/aborted' });
  expect(engine.stats()).toEqual(before);
  expect(engine.state()).toBe('ready');
  await engine.close();
});

it('serializes renders and drops requests still queued at the time of a clear', async () => {
  const engine = await ready();
  hang = true;
  const send = vi.spyOn(workers[0]!, 'postMessage');
  const first = engine.render(time);
  const queued = engine.render(time);
  expect(send).toHaveBeenCalledOnce();
  await engine.clearTrack();
  const cleared = engine.stats();
  await engine.clearTrack();
  expect(engine.stats()).toEqual(cleared);
  expect((await first).kind).toBe('unchanged');
  expect((await queued).kind).toBe('unchanged');
  expect(send).toHaveBeenCalledOnce();
  await engine.close();
});

it('keeps close idempotent and ignores setters after closure', async () => {
  const engine = await ready();
  const diagnostic = vi.fn();
  engine.on('diagnostic', diagnostic);
  engine.setTargetFps(-1);
  expect(diagnostic).toHaveBeenCalledOnce();
  const closed = engine.close();
  expect(engine.close()).toBe(closed);
  const final = engine.stats();
  engine.setFontScale(2);
  engine.setTargetFps(1);
  engine.setPlan([{ startMs: 1, endMs: 2 }]);
  expect(engine.stats()).toEqual(final);
  expect((await engine.render(time)).kind).toBe('empty');
});

async function presentation() {
  const engine = await ready();
  const paint = vi.fn();
  const presenter = new FramePresenter(engine, paint);
  return { engine, paint, presenter };
}

it('commits staged frames synchronously and drops the lead on pauses and seeks', async () => {
  const { engine, paint, presenter } = await presentation();
  const render = vi.spyOn(engine, 'render');
  await presenter.present(time);
  await presenter.present({ ...time, mediaTimeMs: 240 });
  expect(render.mock.calls.map(([request]) => request.mediaTimeMs)).toEqual([200, 240, 280]);
  expect(paint).toHaveBeenCalledTimes(2);
  const pending = presenter.present({ ...time, mediaTimeMs: 280 });
  expect(paint).toHaveBeenCalledTimes(3);
  await pending;
  expect(render.mock.calls.at(-1)?.[0].mediaTimeMs).toBe(320);
  await presenter.present({ ...time, mediaTimeMs: 290, rate: 0 });
  expect(render.mock.calls.at(-1)?.[0].mediaTimeMs).toBe(290);
  await presenter.present({ ...time, mediaTimeMs: 600, discontinuity: 1 });
  expect(render.mock.calls.at(-1)?.[0].mediaTimeMs).toBe(600);
  expect(paint).toHaveBeenCalledTimes(5);
  await engine.close();
});

// Like libass, the worker compares with its last render, even when that
// render was a prediction which never reached the compositor.
async function stagedCut(initial: boolean) {
  const { engine, paint, presenter } = await presentation();
  const worker = workers[0]!;
  let previous: boolean | undefined;
  const calls: { at: number; force: boolean }[] = [];
  vi.spyOn(worker, 'postMessage').mockImplementation(({ id, command }) => {
    if (command.kind !== 'render') {
      worker.onmessage?.({ data: { id } });
      return;
    }
    const visible = Math.round(command.time) < 280 ? initial : !initial;
    const changed = command.force || previous !== visible;
    previous = visible;
    calls.push({ at: command.time, force: command.force });
    const images = visible ? [{ pixels: new Uint8Array([255]), width: 1, height: 1, x: 0, y: 0, colour: 0 }] : [];
    worker.onmessage?.({ data: changed ? { id, images } : { id } });
  });
  let shown = false;
  paint.mockImplementation(frame => {
    if (frame.kind === 'frame') shown = true;
    if (frame.kind === 'empty') shown = false;
  });
  const draw = (mediaTimeMs: number, rate = 1) => presenter.present({ ...time, mediaTimeMs, rate });
  await draw(200);
  await draw(240);
  expect(shown).toBe(initial);
  expect(calls.at(-1)?.at).toBe(280);
  return { engine, presenter, draw, calls, visible: () => shown };
}

it.each([[320, 1], [280, 0], [300, 2], [600, 1]] as const)(
  'clears an expired overlay after discarding a prepared cut at %i ms and rate %i',
  async (at, rate) => {
    const { engine, draw, visible } = await stagedCut(true);
    await draw(at, rate);
    expect(visible()).toBe(false);
    await engine.close();
  },
);

it.each(['seek', 'reset'] as const)('repaints the worker result after a presenter %s', async operation => {
  const { engine, presenter, draw, visible } = await stagedCut(true);
  presenter[operation]();
  await draw(280);
  expect(visible()).toBe(false);
  await engine.close();
});

it('restores a prepared subtitle when a pause interrupts the first visible frame', async () => {
  const { engine, draw, visible } = await stagedCut(false);
  await draw(280, 0);
  expect(visible()).toBe(true);
  await engine.close();
});

it('does not show a predicted cue across a nearby variable-frame-rate boundary', async () => {
  const { engine, draw, visible } = await stagedCut(false);
  await draw(277);
  expect(visible()).toBe(false);
  await draw(280);
  expect(visible()).toBe(true);
  await engine.close();
});

it('keeps the normal pipeline when the prediction resolves to the same libass millisecond', async () => {
  const { engine, draw, visible, calls } = await stagedCut(false);
  const pending = draw(280.001);
  expect(visible()).toBe(true);
  await pending;
  expect(calls.map(c => c.force)).toEqual([true, false, false, false]);
  await engine.close();
});

it('does not present a stale frame after the surface changes', async () => {
  const { engine, paint, presenter } = await presentation();
  await presenter.present(time);
  await presenter.present({ ...time, mediaTimeMs: 240 });
  const stale = engine.stats().generation;
  engine.setFontScale(1.25);
  paint.mockClear();
  await presenter.present({ ...time, mediaTimeMs: 280 });
  expect(paint).toHaveBeenCalledOnce();
  expect(paint.mock.calls[0]?.[0].generation).toBeGreaterThan(stale);
  await engine.close();
});

const source = { readyState: 2 } as HTMLVideoElement;

function decoded(transfer: string | null = 'bt709', timestamp = 208333, format?: string) {
  const close = vi.fn();
  const packet = { timestamp, format, colorSpace: { transfer }, close };
  vi.stubGlobal('VideoFrame', class { constructor() { return packet; } });
  return packet;
}

it('uses the pinned frame PTS without predicting a lead, even on unchanged masks', async () => {
  const engine = await ready();
  const render = vi.spyOn(engine, 'render');
  const paint = vi.fn();
  const presenter = new FramePresenter(engine, paint);
  for (const ms of [200, 240, 280]) {
    const packet = decoded('bt709', ms * 1000 + 500);
    await presenter.present({ ...time, mediaTimeMs: ms }, source);
    expect(paint).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'unchanged' }), packet);
    expect(packet.close).toHaveBeenCalledOnce();
  }
  expect(render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([200.5, 240.5, 280.5]);
  expect(presenter.canSampleVideo(source)).toBe(true);
  expect(presenter.canSampleVideo({ ...source } as HTMLVideoElement)).toBe(false);
  presenter.reset();
  expect(presenter.canSampleVideo(source)).toBe(false);
  await engine.close();
});

it('uses the callback for untimed SDR NV12 pictures without using the batch decoder count', async () => {
  const { engine, presenter, paint } = await presentation();
  const render = vi.spyOn(engine, 'render');
  const video = { ...source, currentTime: 5, getVideoPlaybackQuality: () => ({ totalVideoFrames: 24 }) } as HTMLVideoElement;
  for (const mediaTimeMs of [4963.29, 5005, 5046.71]) {
    const packet = decoded('bt709', 0, 'NV12');
    await presenter.present({ ...time, mediaTimeMs }, video);
    expect(paint.mock.calls.at(-1)?.[1]).toBe(packet);
    expect(packet.close).toHaveBeenCalledOnce();
    expect(presenter.canSampleVideo(video)).toBe(false);
  }
  expect(render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([4963.29, 5005, 5046.71]);
  presenter.reset();
  await engine.close();
});

it('does not renew the seek timeout when an old WebKit notification arrives', async () => {
  const { engine, paint, presenter } = await presentation();
  const video = { ...source, currentTime: 11.47 };
  decoded('bt709', 0, 'NV12');
  await presenter.present({ ...time, mediaTimeMs: 11469.792 }, video);
  expect(presenter.seek()).toBe(true);
  video.currentTime = 45.025;
  await vi.advanceTimersByTimeAsync(200);
  const old = decoded('bt709', 0, 'NV12');
  const display = { presentationTime: -31224, expectedDisplayTime: -31224, presentedFrames: 50 };
  await presenter.present({ ...time, mediaTimeMs: 11469.792, discontinuity: 2, display }, video);
  expect(old.close).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(50);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(paint.mock.calls[1]?.[0].kind).toBe('empty');
  expect(paint.mock.calls[1]?.[1]).toBeUndefined();
  presenter.reset();
  await engine.close();
});

it('keeps an untimed NV12 seek pair through a delayed callback but still exposes a stalled source', async () => {
  const { engine, paint, presenter } = await presentation();
  const video = { ...source, currentTime: 8.026 };
  const packet = decoded('bt709', 0, 'NV12');
  await presenter.present({ ...time, mediaTimeMs: 8000, discontinuity: 2 }, video);
  video.currentTime = 8.283;
  await vi.advanceTimersByTimeAsync(290);
  expect(paint.mock.calls.map(args => args[1])).toEqual([packet]);
  await vi.advanceTimersByTimeAsync(210);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(paint.mock.calls[1]?.[1]).toBeUndefined();
  presenter.reset();
  await engine.close();
});

it('closes the pinned frame on seek and suppresses a late result', async () => {
  const engine = await ready();
  const packet = decoded();
  const paint = vi.fn();
  const presenter = new FramePresenter(engine, paint);
  const pending = presenter.present(time, source);
  presenter.reset();
  expect(packet.close).toHaveBeenCalledOnce();
  await pending;
  expect(paint).not.toHaveBeenCalled();
  expect(packet.close).toHaveBeenCalledOnce();
  await engine.close();
});

it('unpins immediately on failure and releases the previous opaque frame', async () => {
  const { engine, paint, presenter } = await presentation();
  decoded();
  await presenter.present(time, source);
  const packet = decoded();
  vi.spyOn(engine, 'render').mockRejectedValueOnce(Error('failed'));
  await expect(presenter.present(time, source)).rejects.toThrow('failed');
  expect(packet.close).toHaveBeenCalledOnce();
  expect(paint.mock.calls.at(-1)?.[1]).toBeUndefined();
  expect(paint).toHaveBeenCalledTimes(2);
  await engine.close();
});

it('retries a paused picture when its masks are invalidated during the first render', async () => {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, paused: true };
  const packet = decoded();
  const render = vi.spyOn(engine, 'render');
  const pending = presenter.present({ ...time, rate: 0 }, element);
  engine.setFontScale(1.25);
  await pending;
  expect(render).toHaveBeenCalledTimes(2);
  expect(render.mock.calls[0]).toEqual(render.mock.calls[1]);
  expect(paint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ generation: engine.stats().generation }), packet);
  expect(packet.close).toHaveBeenCalledOnce();
  presenter.reset();
  await engine.close();
});

it('does not retry the paused picture with a different track', async () => {
  const { engine, paint, presenter } = await presentation();
  const packet = decoded();
  const render = vi.spyOn(engine, 'render');
  const pending = presenter.present({ ...time, rate: 0 }, { ...source, paused: true });
  await engine.loadTrack({ ...track, id: 'two' });
  await pending;
  expect(render).toHaveBeenCalledOnce();
  expect(paint).not.toHaveBeenCalled();
  expect(packet.close).toHaveBeenCalledOnce();
  presenter.reset();
  await engine.close();
});

it('keeps the first paused packet while waiting longer than the playback timeout', async () => {
  const { engine, paint, presenter } = await presentation();
  const packet = decoded();
  const render = engine.render.bind(engine);
  vi.spyOn(engine, 'render').mockImplementationOnce(async sample => {
    await new Promise(resolve => setTimeout(resolve, 320));
    return render(sample);
  });
  const pending = presenter.present({ ...time, rate: 0 }, { ...source, paused: true });
  await vi.advanceTimersByTimeAsync(320);
  const frame = await pending;
  expect(paint).toHaveBeenCalledExactlyOnceWith(frame, packet);
  expect(packet.close).toHaveBeenCalledOnce();
  presenter.reset();
  await engine.close();
});

it.each([320, 520])('bounds a slow render at %i ms even with a queued callback', async delay => {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, paused: false, currentTime: 0.2 };
  const render = engine.render.bind(engine);
  vi.spyOn(engine, 'render').mockImplementationOnce(async sample => {
    await new Promise(resolve => setTimeout(resolve, delay));
    return render(sample);
  });
  const first = decoded();
  const pending = presenter.present(time, element);
  const next = decoded('bt709', 250000);
  element.currentTime = 0.25;
  const queued = presenter.present({ ...time, mediaTimeMs: 250 }, element);
  await vi.advanceTimersByTimeAsync(250);
  expect(first.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(250);
  expect(first.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(20);
  await Promise.all([pending, queued]);
  expect(paint.mock.calls[0]?.[1]).toBe(delay < 500 ? first : undefined);
  expect(paint.mock.calls.at(-1)?.[1]).toBe(next);
  expect(next.close).toHaveBeenCalledOnce();
  presenter.reset();
  await engine.close();
});

it('discards expired masks when native playback has already resumed', async () => {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, paused: false, currentTime: 0.2 };
  const packet = decoded();
  vi.spyOn(engine, 'render').mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 320));
    return { ...engine.stats(), kind: 'frame', images: [], waitingLines: 0, nextChangeAtMs: 300 };
  });
  const pending = presenter.present(time, element);
  element.currentTime = 0.5;
  await vi.advanceTimersByTimeAsync(320);
  await pending;
  expect(paint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'empty' }), undefined);
  expect(packet.close).toHaveBeenCalledOnce();
  presenter.reset();
  await engine.close();
});

it('exposes native playback when callbacks stop, but retains a paused frame', async () => {
  const { engine, paint, presenter } = await presentation();
  decoded();
  await presenter.present({ ...time, rate: 0 }, source);
  await vi.advanceTimersByTimeAsync(500);
  expect(paint).toHaveBeenCalledOnce();
  await presenter.present(time, source);
  await vi.advanceTimersByTimeAsync(500);
  expect(paint).toHaveBeenCalledTimes(3);
  expect(paint.mock.calls.at(-1)?.[1]).toBeUndefined();
  await engine.close();
});

it('samples a fresh timestamped packet when callbacks stall while playback advances', async () => {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, currentTime: 0.2 };
  decoded();
  await presenter.present(time, element);
  const fresh = decoded('bt709', 450000);
  element.currentTime = 0.45;
  await vi.advanceTimersByTimeAsync(250);
  expect(paint.mock.calls.at(-1)?.[1]).toBe(fresh);
  expect(fresh.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(250);
  expect(paint.mock.calls.at(-1)?.[1]).toBeUndefined();
  presenter.reset();
  await engine.close();
});

it('avoids reading protected content and uses the overlay when access is denied', async () => {
  const { engine, paint, presenter } = await presentation();
  const denied = vi.fn();
  vi.stubGlobal('VideoFrame', class {
    constructor() { denied(); throw new DOMException('Denied', 'SecurityError'); }
  });
  await presenter.present(time, { ...source, mediaKeys: {} as MediaKeys });
  expect(denied).not.toHaveBeenCalled();
  await presenter.present(time, source);
  await presenter.present(time, source);
  expect(denied).toHaveBeenCalledOnce();
  expect(paint.mock.calls.map(args => args[1])).toEqual([undefined, undefined, undefined]);
  await engine.close();
});

it.each([['pq', 200000], ['bt709', 9000000]] as const)(
  'releases incompatible frames (%s, %i) and uses the media clock', async (transfer, stamp) => {
    const engine = await ready();
    const render = vi.spyOn(engine, 'render');
    const packet = decoded(transfer, stamp);
    const paint = vi.fn();
    await new FramePresenter(engine, paint).present(time, source);
    expect(packet.close).toHaveBeenCalledOnce();
    expect(paint.mock.calls[0]?.[1]).toBeUndefined();
    expect(render).toHaveBeenCalledWith(time);
    await engine.close();
  },
);

it('retries the same masks without video if the texture upload fails', async () => {
  const engine = await ready();
  const packet = decoded();
  const paint = vi.fn().mockImplementationOnce(() => { throw Error('unsupported texture'); });
  const presenter = new FramePresenter(engine, paint);
  await presenter.present(time, source);
  expect(paint.mock.calls[0]?.[1]).toBe(packet);
  expect(paint.mock.calls[1]?.[1]).toBeUndefined();
  expect(paint).toHaveBeenCalledTimes(2);
  expect(packet.close).toHaveBeenCalledOnce();
  await engine.close();
});

it('uses the callback clock for untagged RGB frames and waits for early callbacks', async () => {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, currentTime: 5 };
  const render = vi.spyOn(engine, 'render');
  decoded(null, 5, 'BGRA');
  await presenter.present({ ...time, mediaTimeMs: 5000 }, element);
  const next = decoded(null, 5, 'BGRA');
  const pending = presenter.present({ ...time, mediaTimeMs: 5005 }, element);
  expect(render).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5);
  await pending;
  expect(render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([5000, 5005]);
  expect(paint.mock.calls[1]?.[1]).toBe(next);
  const cancelled = presenter.present({ ...time, mediaTimeMs: 5020 }, element);
  presenter.reset();
  await vi.advanceTimersByTimeAsync(20);
  await cancelled;
  expect(render).toHaveBeenCalledTimes(2);
  await engine.close();
});

it('waits for queued RGB pixels when a live seek has no counter origin', async () => {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, currentTime: 5 };
  const first = decoded(null, 5, 'BGRA');
  const start = presenter.present({ ...time, mediaTimeMs: 5000 }, element);
  const queued = presenter.present({ ...time, mediaTimeMs: 5030 }, element);
  await start;
  await vi.advanceTimersByTimeAsync(29);
  expect(paint).toHaveBeenCalledTimes(1);
  const next = decoded(null, 5, 'BGRA');
  element.currentTime = 5.03;
  await vi.advanceTimersByTimeAsync(1);
  await queued;
  expect(paint.mock.calls.map(args => args[1])).toEqual([first, next]);
  expect(first.close).toHaveBeenCalledOnce();
  expect(next.close).toHaveBeenCalledOnce();
  presenter.reset();
  await engine.close();
});

it('keeps the paused RGB pixels with their masks until the sample changes', async () => {
  const { engine, paint, presenter } = await presentation();
  const render = vi.spyOn(engine, 'render');
  const paused = decoded(null, 0, 'BGRA');
  await presenter.present({ ...time, rate: 0 }, source);
  expect(paused.close).not.toHaveBeenCalled();
  const resumed = decoded(null, 0, 'BGRA');
  await presenter.present(time, source);
  expect(render).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'unchanged' }), paused);
  expect(resumed.close).toHaveBeenCalledOnce();
  const repeated = decoded(null, 0, 'BGRA');
  await presenter.present(time, source);
  expect(paint.mock.calls.at(-1)?.[1]).toBe(paused);
  expect(repeated.close).toHaveBeenCalledOnce();
  const next = decoded(null, 0, 'BGRA');
  await presenter.present({ ...time, mediaTimeMs: time.mediaTimeMs + 41 }, source);
  expect(paint.mock.calls.at(-1)?.[1]).toBe(next);
  expect(paused.close).toHaveBeenCalledOnce();
  expect(next.close).toHaveBeenCalledOnce();
  expect(render).toHaveBeenCalledTimes(3);
  presenter.reset();
  await engine.close();
});

it('releases a paused RGB sample on seek or reset even at the same timestamp', async () => {
  const { engine, paint, presenter } = await presentation();
  const paused = decoded(null, 0, 'BGRA');
  await presenter.present({ ...time, rate: 0 }, source);
  expect(presenter.seek()).toBe(true);
  expect(paused.close).toHaveBeenCalledOnce();
  const next = decoded(null, 0, 'BGRA');
  await presenter.present({ ...time, rate: 0, discontinuity: 1 }, source);
  expect(paint.mock.calls.at(-1)?.[1]).toBe(next);
  presenter.reset();
  expect(next.close).toHaveBeenCalledOnce();
  expect(paused.close).toHaveBeenCalledOnce();
  await engine.close();
});

it('holds the whole pair during a seek and releases it on stalled playback', async () => {
  const { engine, paint, presenter } = await presentation();
  expect(presenter.seek()).toBe(false);
  decoded();
  await presenter.present(time, source);
  const packet = decoded();
  const pending = presenter.present(time, source);
  expect(presenter.seek()).toBe(true);
  await pending;
  expect(packet.close).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(250);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(paint.mock.calls[1]?.[1]).toBeUndefined();
  await engine.close();
});

async function beginSeek() {
  const { engine, paint, presenter } = await presentation();
  const element = { ...source, seeking: false };
  decoded();
  await presenter.present(time, element);
  element.seeking = true;
  presenter.seek();
  return { engine, paint, presenter, element };
}

it('holds the pair while the decoder is still seeking, with a bounded fallback', async () => {
  const { engine, paint } = await beginSeek();
  await vi.advanceTimersByTimeAsync(250);
  expect(paint).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(250);
  expect(paint).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'empty' }));
  expect(paint).toHaveBeenCalledTimes(2);
  await engine.close();
});

it('preserves both layers across overlapping long seeks but bounds a stalled decoder', async () => {
  const { engine, paint, presenter, element } = await beginSeek();
  element.readyState = 1;
  await vi.advanceTimersByTimeAsync(510);
  expect(presenter.seek()).toBe(true);
  await vi.advanceTimersByTimeAsync(1999);
  expect(paint).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(paint.mock.calls[1]).toEqual([expect.objectContaining({ kind: 'empty' })]);
  expect(presenter.seek()).toBe(false);
  await engine.close();
});

it('keeps the previous pair when a new currentTime precedes the seeking event', async () => {
	const { engine, paint, presenter, element } = await beginSeek();
	await vi.advanceTimersByTimeAsync(499);
	element.readyState = 4;
	element.currentTime = 30;
	await vi.advanceTimersByTimeAsync(2);
	expect(paint).toHaveBeenCalledOnce();
	element.readyState = 1;
	expect(presenter.seek()).toBe(true);
	await vi.advanceTimersByTimeAsync(300);
	expect(paint).toHaveBeenCalledOnce();
	presenter.reset();
	await engine.close();
});

it('keeps the previous pair across seeked until the first decoded picture arrives', async () => {
  const { engine, paint, presenter, element } = await beginSeek();
  const target = { ...time, mediaTimeMs: 9000, discontinuity: 1 };
  await presenter.present(target, element);
  await vi.advanceTimersByTimeAsync(218);
  element.seeking = false;
  element.readyState = 1;
  await presenter.present(target, element);
  await vi.advanceTimersByTimeAsync(47);
  element.readyState = 2;
  expect(paint).toHaveBeenCalledOnce();
  const packet = decoded('bt709', 9000000);
  await presenter.present(target, element);
  expect(paint.mock.calls[1]?.[1]).toBe(packet);
  await vi.advanceTimersByTimeAsync(240);
  expect(paint).toHaveBeenCalledTimes(2);
  presenter.reset();
  await engine.close();
});

it('pins a fast second callback immediately and draws both frames in order', async () => {
  const { engine, paint, presenter } = await presentation();
  const render = vi.spyOn(engine, 'render');
  const first = decoded();
  const a = presenter.present(time, source);
  const second = decoded('bt709', 250000);
  const b = presenter.present({ ...time, mediaTimeMs: 250 }, source);
  decoded('bt709', 300000);
  await Promise.all([a, b]);
  expect(render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([208.333, 250]);
  expect(paint.mock.calls.map(args => args[1])).toEqual([first, second]);
  expect(second.close).toHaveBeenCalledOnce();
  expect(presenter.queueStats()).toEqual({ queued: 1, replaced: 0 });
  presenter.reset();
  await engine.close();
});

it('limits the backlog to one pinned picture and reports every replacement', async () => {
  const { engine, paint, presenter } = await presentation();
  const first = decoded();
  const a = presenter.present(time, source);
  const middle = decoded('bt709', 250000);
  const b = presenter.present({ ...time, mediaTimeMs: 250 }, source);
  const last = decoded('bt709', 300000);
  const c = presenter.present({ ...time, mediaTimeMs: 300 }, source);
  expect(middle.close).toHaveBeenCalledOnce();
  await Promise.all([a, b, c]);
  expect(paint.mock.calls.map(args => args[1])).toEqual([first, last]);
  expect(presenter.queueStats()).toEqual({ queued: 2, replaced: 1 });
  presenter.reset();
  await engine.close();
});

it.each(['seek', 'reset'] as const)('cancels the active and queued frames on %s', async action => {
  const { engine, paint, presenter } = await presentation();
  const first = decoded();
  const a = presenter.present(time, source);
  const next = decoded();
  const b = presenter.present(time, source);
  presenter[action]();
  await Promise.all([a, b]);
  expect(first.close).toHaveBeenCalledOnce();
  expect(next.close).toHaveBeenCalledOnce();
  expect(paint).not.toHaveBeenCalled();
  await engine.close();
});

it('never attaches a delayed manifest to the next track', async () => {
	let release: (value: Uint8Array) => void = () => {};
	const pending = new Promise<Uint8Array>(resolve => { release = resolve; });
	const calls: string[] = [];
	const engine = await createLibassEngine({ fetch: async url => {
		calls.push(url);
		return pending;
	} });
	const readyTokens: number[] = [];
	engine.on('fontsReady', token => readyTokens.push(token));
	const first = await engine.loadTrack({ ...track, fonts: { manifestUrl: 'fonts.json' } });
	expect(first.fontsNow).toBe(0);
	expect(engine.state()).toBe('ready');
	const second = await engine.loadTrack({ ...track, id: 'next' });
	release(new TextEncoder().encode('["late.ttf"]'));
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toEqual(['fonts.json']);
	expect(readyTokens).toEqual([second.token]);
	expect(engine.stats().fonts).toBe(0);
	await engine.close();
});
