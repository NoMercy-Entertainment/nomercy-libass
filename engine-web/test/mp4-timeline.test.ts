import { words, box, initFragment, fragment } from './mp4-fixture.ts';
import { afterEach, expect, it, vi } from 'vitest';
import type { TrackRenderer } from '../src/contract.js';
import { nextSample } from '../src/frame.js';
import { mediaSourceSample } from '../src/media-source.js';
import { FramePresenter } from '../src/presenter.js';
import { advanceVideoTime, decodedTrackTime, presentationTimes, sampleStart, videoSampleTime } from '../src/mp4-timeline.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function clip(count = 4, list = words(0, 1, 200, 80, 65536)) {
  // Decode order 0, 2, 1, 3. The last display interval starts at 140 ms.
  const table = box('stbl',
    box('stsz', words(0, 0, count)),
    box('stts', words(0, 2, 2, 40, 2, 60)),
    box('ctts', words(0, 4, 1, 80, 1, 120, 1, 40, 1, 80)));
  const video = box('mdia',
    box('mdhd', words(0, 0, 0, 1000, 200)),
    box('hdlr', words(0, 0, 0x76696465)),
    box('minf', table));
  const edits = box('edts', box('elst', list));
  return box('trak', video, edits);
}

const view = (values: number[]) => new DataView(Uint8Array.from(values).buffer);

it('maps a clipped seek back to the original sample, including reordered and variable-duration frames', () => {
  const pts = presentationTimes(view(clip()))!;
  expect([...pts]).toEqual([0, 40, 80, 140]);
  expect(sampleStart(pts, 139.99)).toBe(80);
  expect(sampleStart(pts, 140)).toBe(140);
  expect(sampleStart(pts, 140.01)).toBe(140);
  expect(sampleStart(pts, 139.99, 80)).toBe(140);
  expect(sampleStart(pts, 145, 80)).toBe(140);
  expect(sampleStart(new Float64Array([0, 1001 / 24]), 41.708)).toBeCloseTo(1001 / 24);
});

it('declines ambiguous, fragmented, oversized and inconsistent sample tables', () => {
  expect(presentationTimes(view([...clip(), ...clip()]))).toBeUndefined();
  expect(presentationTimes(view([...clip(), ...box('mvex')]))).toBeUndefined();
  expect(presentationTimes(view(clip(0xffffffff)))).toBeUndefined();
  expect(presentationTimes(view(clip(3)))).toBeUndefined();
});

function source() {
  return Object.assign(new EventTarget(), { currentSrc: 'https://example.test/clip.mp4' }) as HTMLVideoElement;
}

function partial(data: number[], start = 0) {
  return new Response(Uint8Array.from(data), { status: 206, headers: {
    'content-length': String(data.length),
    'content-range': 'bytes ' + start + '-' + (start + data.length - 1) + '/' + (start + data.length),
  } });
}

const file = [...box('ftyp', words(0, 0)), ...box('moov', clip())];

function indexedFile(mode = 'valid') {
  const size = mode === 'remote' ? 100000 : 128;
  const first = fragment(0);
  const second = fragment(mode === 'gap' ? 3004 : 3003);
  const refs = words(mode === 'nested' ? size + 0x80000000 : size, 3003, 0,
    second.length, mode === 'duration' ? 3004 : 3003, 0);
  const index = box('sidx', mode === 'wide' ? words(1 << 24, 1, 24000, 0, 0, 0, 0, 2)
    : words(0, mode === 'track' ? 2 : 1, 24000, 0, 0, mode === 'count' ? 500 : 2), refs);
  const prefix = [...box('ftyp'), ...initFragment(), ...index];
  const padding = box('mdat', Array(size - first.length - 8).fill(0));
  return { bytes: [...prefix, ...first, ...padding, ...second], offset: prefix.length + size };
}

it.each(['valid', 'remote', 'wide'])('restores clipped times across indexed MP4 fragments (%s)', async mode => {
  const { bytes, offset } = indexedFile(mode);
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec((init.headers as Record<string, string>).Range!)!;
    return partial(bytes.slice(Number(from), Number(to) + 1), Number(from));
  });
  vi.stubGlobal('fetch', request);
  const video = Object.assign(source(), { currentTime: 0.13, duration: 6006 / 24000 });
  expect(await videoSampleTime(video, 120)).toBeCloseTo(2002 / 24);
  expect(await videoSampleTime(video, 130)).toBeCloseTo(3003 / 24);
  expect(advanceVideoTime(video, 2002 / 24, 1)).toBeCloseTo(3003 / 24);
  expect(request).toHaveBeenCalledTimes(mode === 'remote' ? 2 : 1);
  if (mode === 'remote') expect(request.mock.calls[1]?.[1].headers).toEqual({
    Range: 'bytes=' + offset + '-' + (bytes.length - 1),
  });
});

it.each(['track', 'nested', 'count', 'duration', 'gap', 'truncated', 'partial index'])(
  'keeps the original clock for unsupported fragment indexes (%s)', async mode => {
    const { bytes } = indexedFile(mode);
    if (mode === 'truncated') bytes.pop();
    vi.stubGlobal('fetch', vi.fn(async () => partial(bytes)));
    const video = Object.assign(source(), { duration: mode === 'partial index' ? 60 : 6006 / 24000 });
    expect(await videoSampleTime(video, 120)).toBe(120);
    expect(await videoSampleTime(video, 130)).toBe(130);
  },
);

it('shares a bounded read for concurrent callbacks and invalidates on media replacement', async () => {
  const video = source();
  const request = vi.fn(async () => partial(file));
  vi.stubGlobal('fetch', request);
  const a = videoSampleTime(video, 77);
  const b = videoSampleTime(video, 135);
  expect(await Promise.all([a, b])).toEqual([40, 80]);
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(video.currentSrc, expect.objectContaining({
    headers: { Range: 'bytes=0-65535' }, credentials: 'same-origin',
  }));
  video.dispatchEvent(new Event('emptied'));
  expect(await videoSampleTime(video, 144)).toBe(140);
  expect(request).toHaveBeenCalledTimes(2);
});

it('maps unedited RGB timestamps through the MP4 edit list at decoder precision', async () => {
  const request = vi.fn(async () => partial(file));
  vi.stubGlobal('fetch', request);
  const video = source();
  // Track starts 80 ms into the unedited timeline. The last sample is
  // at 140 ms after editing and lasts longer than the previous samples.
  expect(await decodedTrackTime(video, 219.9984)).toBe(140);
  expect(await decodedTrackTime(video, 219.997)).toBe(80);
  expect(await decodedTrackTime(video, 220)).toBe(140);
  expect(await decodedTrackTime(video, 145)).toBe(40);
  expect(await videoSampleTime(video, 139.9984)).toBe(80);
  expect(request).toHaveBeenCalledOnce();
});

it('skips the media body when the movie header follows it', async () => {
  const prefix = [...box('ftyp'), ...words(100000), ...new TextEncoder().encode('mdat'), ...words(0, 0)];
  const request = vi.fn().mockResolvedValueOnce(partial(prefix)).mockResolvedValueOnce(partial(box('moov', clip()), 100008));
  vi.stubGlobal('fetch', request);
  expect(await videoSampleTime(source(), 59)).toBe(40);
  expect(request.mock.calls[1]?.[1].headers.Range).toBe('bytes=100008-165543');
});

it('cancels a whole-file response without reading the body and keeps callback time', async () => {
  const response = new Response('range unsupported');
  const cancel = vi.spyOn(response.body!, 'cancel');
  const read = vi.spyOn(response, 'arrayBuffer');
  vi.stubGlobal('fetch', vi.fn(async () => response));
  expect(await videoSampleTime(source(), 57)).toBe(57);
  expect(cancel).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it('skips inaccessible and protected sources and falls back on malformed metadata', async () => {
  const request = vi.fn().mockResolvedValueOnce(partial(file.slice(0, 27))).mockRejectedValue(Error('offline'));
  vi.stubGlobal('fetch', request);
  for (const extra of [{ mediaKeys: {} }, { srcObject: {} }, { currentSrc: 'blob:example' }]) {
    expect(await videoSampleTime(Object.assign(source(), extra), 55)).toBe(55);
  }
  expect(request).not.toHaveBeenCalled();
  expect(await videoSampleTime(source(), 55)).toBe(55);
  expect(await videoSampleTime(source(), 55)).toBe(55);
});

it('bounds slow metadata reads and preserves playback when the server stalls', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(Error('cancelled')));
  }));
  const time = videoSampleTime(source(), 57);
  await vi.advanceTimersByTimeAsync(200);
  expect(await time).toBe(57);
});

function untaggedVideo() {
  const renderer = {
    stats: () => ({ token: 1, generation: 1 }),
    render: vi.fn<TrackRenderer['render']>(async () => ({ token: 1, generation: 1, kind: 'empty', nextChangeAtMs: null })),
  };
  const closed = vi.fn();
  vi.stubGlobal('VideoFrame', class {
    timestamp = 0;
    format = 'BGRA';
    close = closed;
  });
  vi.stubGlobal('fetch', vi.fn(async () => partial(file)));
  const paint = vi.fn();
  const presenter = new FramePresenter(renderer as unknown as TrackRenderer, paint);
  return { renderer, presenter, closed, paint };
}

// Movie clock 2 kHz, video clock 1 kHz. A leading 83 ms gap is
// independent of the 80 ms composition offset of the reordered pictures.
const movie = box('mvhd', words(0, 0, 0, 2000, 566));
const gap = words(0, 2, 166, -1, 65536, 400, 80, 65536);

it('reads leading empty edits in movie units and rejects splices and non-unit rates', () => {
  const pts = (list: number[]) => presentationTimes(view([...movie, ...clip(4, list)]));
  expect([...pts(gap)!]).toEqual([83, 123, 163, 223]);
  expect([...pts(words(1 << 24, 2, 0, 166, -1, -1, 65536, 0, 400, 0, 80, 65536))!]).toEqual([...pts(gap)!]);
  expect(pts(words(0, 2, 166, 0, 65536, 400, 80, 65536))).toBeUndefined();
  expect(pts(words(0, 2, 166, -1, 65536, 400, 80, 32768))).toBeUndefined();
  expect(presentationTimes(view(clip(4, gap)))).toBeUndefined();
});

it.each([[0.2, 0.051], [0.283, 0.134]])('aligns a leading edit on a %s second browser timeline', async (duration, clock) => {
  const { renderer, presenter } = untaggedVideo();
  const data = [...box('ftyp'), ...box('moov', movie, clip(4, gap))];
  vi.stubGlobal('fetch', vi.fn(async () => partial(data)));
  let totalVideoFrames = 0;
  const video = Object.assign(source(), { readyState: 2, duration, currentTime: clock,
    getVideoPlaybackQuality: () => ({ totalVideoFrames }) });
  const start = { mediaTimeMs: clock * 1000, rate: 0, discontinuity: 0 };
  await presenter.present(start, video);
  totalVideoFrames++;
  video.currentTime = clock + 0.04;
  await presenter.present({ ...start, mediaTimeMs: video.currentTime * 1000 - 11, rate: 1 }, video);
  expect(renderer.render).toHaveBeenNthCalledWith(1, { ...start, mediaTimeMs: 123 });
  expect(renderer.render).toHaveBeenNthCalledWith(2, { ...start, rate: 1, mediaTimeMs: 163 });
  // The next sample is 60 ms away, not another 40 ms. Both browser
  // timelines must agree after accounting for the leading edit.
  expect(renderer.render.mock.calls.map(([t]) => nextSample.get(t))).toEqual([undefined, 223]);
  presenter.reset();
});

it('recovers the next presentation time after a decoder timestamp jumps far ahead', async () => {
  const { renderer, presenter } = untaggedVideo();
  const video = Object.assign(source(), { readyState: 2, currentTime: 0.08 });
  const time = { mediaTimeMs: 80, discontinuity: 0, rate: 1 };
  await presenter.present(time, video);
  video.currentTime = 0.135;
  await presenter.present({ ...time, mediaTimeMs: 520 }, video);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 140 });
  presenter.reset();
});

it('rejects a response for a different range and forgets the old timeline when the URL changes', async () => {
  const request = vi.fn().mockResolvedValueOnce(partial(file, 1000)).mockResolvedValueOnce(partial(file));
  vi.stubGlobal('fetch', request);
  const video = source();
  expect(await videoSampleTime(video, 55)).toBe(55);
  Object.assign(video, { currentSrc: 'https://example.test/next.mp4' });
  expect(await videoSampleTime(video, 55)).toBe(40);
  expect(request).toHaveBeenCalledTimes(2);
});

it('counts actual samples across variable frame durations and rejects an invalid counter', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => partial(file)));
  const video = Object.assign(source(), { currentTime: 0.14 });
  await videoSampleTime(video, 0);
  expect(advanceVideoTime(video, 40, 2)).toBe(140);
  expect(advanceVideoTime(video, 40, -1)).toBeUndefined();
  expect(advanceVideoTime(video, 40, 4)).toBeUndefined();
  expect(advanceVideoTime(video, 55, 1)).toBeUndefined();
  video.currentTime = 4;
  expect(advanceVideoTime(video, 40, 1)).toBeUndefined();
});

it('pairs the stabilized frame count with the seek sample even when the callback runs late', async () => {
  const { renderer, presenter, closed } = untaggedVideo();
  const counts = [10, 11, 12, 12];
  const video = Object.assign(source(), { readyState: 2, currentTime: 0.04,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: counts.shift() }) });
  const time = { mediaTimeMs: 40, discontinuity: 0, rate: 0 };
  await presenter.present(time, video);
  video.currentTime = 0.14;
  await presenter.present({ ...time, mediaTimeMs: 80, rate: 1 }, video);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 140, rate: 1 });
  expect(closed).toHaveBeenCalledTimes(2);
  presenter.reset();
  expect(closed).toHaveBeenCalledTimes(3);
});

function countedVideo(currentTime: number) {
  const video = Object.assign(source(), { readyState: 2, currentTime, frames: 20,
    getVideoPlaybackQuality() { return { totalVideoFrames: this.frames }; } });
  return { ...untaggedVideo(), video };
}

it('recovers missing RGB notifications from an indexed counter, including a skipped variable-duration sample', async () => {
  const { presenter, video, renderer } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 0, discontinuity: 0 };
  await presenter.present(time, video);
  expect(presenter.canSampleVideo(video)).toBe(true);
  video.currentTime = 0.146;
  video.frames += 2;
  expect(presenter.canSampleVideo(video)).toBe(true);
  await presenter.present({ ...time, rate: 1, mediaTimeMs: 146 }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 140]);
  video.frames++;
  expect(presenter.canSampleVideo(video)).toBe(false);
  presenter.reset();
});

it('refuses to recover an RGB callback after a counter reset, seek or source change', async () => {
  const { presenter, video } = countedVideo(0.04);
  video.playbackRate = 1;
  await presenter.present({ mediaTimeMs: 40, rate: 0, discontinuity: 0 }, video);
  video.frames--;
  expect(presenter.canSampleVideo(video)).toBe(false);
  video.frames++;
  video.playbackRate = 2;
  expect(presenter.canSampleVideo(video)).toBe(false);
  video.playbackRate = 1;
  Object.assign(video, { mediaKeys: {} });
  expect(presenter.canSampleVideo(video)).toBe(false);
  Object.assign(video, { mediaKeys: null, currentSrc: 'https://example.test/other.mp4' });
  expect(presenter.canSampleVideo(video)).toBe(false);
  Object.assign(video, { currentSrc: 'https://example.test/clip.mp4' });
  expect(presenter.canSampleVideo(video)).toBe(true);
  presenter.seek();
  expect(presenter.canSampleVideo(video)).toBe(false);
  presenter.reset();
});

it('requires a readable sample table before using an RGB decoder count', async () => {
  const { presenter, video } = countedVideo(0.04);
  video.playbackRate = 1;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  await presenter.present({ mediaTimeMs: 40, rate: 0, discontinuity: 0 }, video);
  expect(presenter.canSampleVideo(video)).toBe(false);
  presenter.reset();
});

function resumeSource() {
  const { presenter, video, renderer } = countedVideo(0);
  const table = box('stbl',
    box('stsz', words(0, 0, 6)),
    box('stts', words(0, 1, 6, 40)));
  const track = box('trak', box('mdia',
    box('mdhd', words(0, 0, 0, 1000, 240)),
    box('hdlr', words(0, 0, 0x76696465)),
    box('minf', table)));
  const bytes = [...box('ftyp', words(0, 0)), ...box('moov', track)];
  vi.stubGlobal('fetch', vi.fn(async () => partial(bytes)));
  return { presenter, video, renderer };
}

it.each([true, false])('reanchors a skipped RGB sequence on resume (callback %s)', async (callback) => {
  const { presenter, video, renderer } = resumeSource();
  const time = { mediaTimeMs: 0, rate: 0, discontinuity: 0 };
  await presenter.present(time, video);
  video.currentTime = 0.152;
  video.frames++;
  const display = { presentationTime: 123, expectedDisplayTime: 130, presentedFrames: 29 };
  await presenter.present({ ...time, rate: 1, mediaTimeMs: callback ? 160 : 152,
    display: callback ? display : undefined }, video);
  video.currentTime = 0.203;
  video.frames++;
  await presenter.present({ ...time, rate: 1, mediaTimeMs: 200 }, video);
  const positions = renderer.render.mock.calls.map(([t]) => t.mediaTimeMs);
  expect(positions[0]).toBeCloseTo(0);
  expect(positions.slice(1)).toEqual([160, 200]);
  presenter.reset();
});

it('keeps the paused origin when a clipped resume notification precedes the first RGB tick', async () => {
  const { presenter, video, renderer } = resumeSource();
  const time = { mediaTimeMs: 0, rate: 0, discontinuity: 0 };
  await presenter.present(time, video);
  video.currentTime = 0.145;
  const display = { presentationTime: 123, expectedDisplayTime: 130, presentedFrames: 29 };
  await presenter.present({ ...time, rate: 1, mediaTimeMs: 150, display }, video);
  expect(renderer.render).toHaveBeenCalledOnce();
  video.frames++;
  await presenter.present({ ...time, rate: 1, mediaTimeMs: 145 }, video);
  expect(renderer.render).toHaveBeenCalledTimes(2);
  expect(renderer.render.mock.calls[1]?.[0].mediaTimeMs).toBe(160);
  presenter.reset();
});

it('does not rebase on a stale indexed clock after a new seek', async () => {
  const { presenter, video, renderer } = resumeSource();
  await presenter.present({ mediaTimeMs: 0, rate: 0, discontinuity: 0 }, video);
  presenter.seek();
  video.currentTime = 0.149;
  video.frames++;
  await presenter.present({ mediaTimeMs: 149, rate: 1, discontinuity: 1 }, video);
  expect(renderer.render.mock.calls.at(-1)?.[0].mediaTimeMs).toBe(120);
  presenter.reset();
});

it('does not interpret the playback clock as a new picture without a tick or a callback', async () => {
  const { presenter, video, renderer } = resumeSource();
  const time = { mediaTimeMs: 0, rate: 0, discontinuity: 0 };
  await presenter.present(time, video);
  video.currentTime = 0.152;
  await presenter.present({ ...time, rate: 1, mediaTimeMs: 152 }, video);
  expect(renderer.render).toHaveBeenCalledOnce();
  presenter.reset();
});

it('reanchors the RGB counter after a live seek and ignores an early callback on pause', async () => {
  const { renderer, presenter, video } = countedVideo(0.14);
  const time = { mediaTimeMs: 140, discontinuity: 0, rate: 1 };
  await presenter.present(time, video);
  presenter.seek();
  video.currentTime = 0.055;
  const jump = { ...time, mediaTimeMs: 55, discontinuity: 1 };
  // The decoder makes the RGB pixels readable before the counter ticks.
  video.frames = 30;
  const pending = presenter.present(jump, video);
  video.frames++;
  await pending;
  video.frames++;
  video.currentTime = 0.086;
  await presenter.present({ ...jump, mediaTimeMs: 140 }, video);
  await presenter.present({ ...jump, mediaTimeMs: 140, rate: 0 }, video);
  expect(renderer.render.mock.calls.map(call => call[0].mediaTimeMs)).toEqual([140, 40, 80, 80]);
  presenter.reset();
});

it.each(['ready', 'paused', 'buffering', 'switched', 'moved', 'keys', 'replaced', 'reset', 'rate',
  'error', 'pending', 'expired', 'callback', 'unindexed', 'cancelled'])(
  'pairs an indexed clipped RGB seek before the next video callback (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, renderer } = countedVideo(0.14);
    Object.assign(video, { paused: false, playbackRate: 1 });
    const initial = presenter.present({ mediaTimeMs: 140, discontinuity: 0, rate: 1 }, video);
    await vi.advanceTimersByTimeAsync(1);
    await initial;
    Object.assign(video, { seeking: true, currentTime: mode === 'unindexed' ? 1 : 0.055 });
    presenter.seek({ video, discontinuity: 1 });
    Object.assign(video, { seeking: false, frames: 30 });
    switch (mode) {
      case 'paused': Object.assign(video, { paused: true }); break;
      case 'buffering': Object.assign(video, { readyState: 1 }); break;
      case 'switched': Object.assign(video, { currentSrc: 'other.mp4' }); break;
      case 'moved': video.currentTime = 0.086; break;
      case 'keys': Object.assign(video, { mediaKeys: {} }); break;
      case 'replaced': presenter.seek(); break;
      case 'reset': presenter.reset(); break;
      case 'rate': video.playbackRate = 2; break;
      case 'error': Object.assign(video, { error: {} }); break;
      case 'pending': Object.assign(video, { seeking: true }); break;
      case 'expired': await vi.advanceTimersByTimeAsync(510); break;
      case 'callback': {
        const first = presenter.present({ mediaTimeMs: 55, discontinuity: 1, rate: 1 }, video);
        await vi.advanceTimersByTimeAsync(1);
        await first;
        break;
      }
    }
    paint.mockClear();
    renderer.render.mockClear();
    video.dispatchEvent(new Event('seeked'));
    if (mode === 'cancelled') presenter.seek();
    await vi.advanceTimersByTimeAsync(5);
    expect(paint).toHaveBeenCalledTimes(mode === 'ready' ? 1 : 0);
    if (mode === 'ready') {
      expect(renderer.render.mock.calls[0]![0]).toEqual({ mediaTimeMs: 40, rate: 1, discontinuity: 1 });
      expect(presenter.indexedFrameCount(video)).toBe(30);
      const time = { mediaTimeMs: 55, discontinuity: 1, rate: 1, display: submission(true) };
      await presenter.present(time, video);
      expect(paint).toHaveBeenCalledOnce();
      video.frames++;
      video.currentTime = 0.086;
      const next = presenter.present({ ...time, mediaTimeMs: 80, display: submission(true, 2) }, video);
      await vi.advanceTimersByTimeAsync(1);
      await next;
      expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([40, 80]);
    }
    presenter.reset();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['confirmed', 'late tick', 'cancel retry', 'unchanged', 'jump', 'drop', 'rewind', 'stall', 'pause', 'seek', 'reset',
  'switched', 'buffering', 'keys', 'rate', 'advanced', 'stationary', 'delayed clock', '12 ms', 'longer', 'no callbacks'])(
  'checks the first RGB packet near the end of a clipped seek (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, renderer } = countedVideo(0.14);
    let drops = 0;
    Object.assign(video, { paused: false, playbackRate: 1,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: video.frames, droppedVideoFrames: drops }),
      requestVideoFrameCallback: mode === 'no callbacks' ? undefined : vi.fn() });
    const first = presenter.present({ mediaTimeMs: 140, discontinuity: 0, rate: 1 }, video);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    const target = mode === 'longer' ? 0.060 : mode === '12 ms' ? 0.068 : 0.077;
    Object.assign(video, { seeking: true, currentTime: target });
    presenter.seek({ video, discontinuity: 1 });
    Object.assign(video, { seeking: false, currentTime: target + (mode === 'stationary' || mode === 'delayed clock' ? 0 : 0.000014) });
    paint.mockClear();
    renderer.render.mockClear();
    video.dispatchEvent(new Event('seeked'));
    if (mode === 'delayed clock') video.currentTime = target + 0.000014;
    await vi.advanceTimersByTimeAsync(2);
    const clipped = mode === 'stationary' || mode === 'longer' || mode === 'no callbacks';
    expect(paint).toHaveBeenCalledTimes(clipped ? 1 : 0);
    if (mode === 'late tick' || mode === 'cancel retry') {
      await vi.advanceTimersByTimeAsync(5);
      if (mode === 'cancel retry') presenter.seek();
    }
    if (mode !== 'unchanged') video.frames += mode === 'jump' ? 2 : 1;
    if (mode === 'drop') drops++;
    if (mode === 'rewind') video.currentTime = target;
    if (mode === 'advanced') video.currentTime = 0.091;
    if (mode === 'pause') Object.assign(video, { paused: true });
    if (mode === 'seek') presenter.seek();
    if (mode === 'reset') presenter.reset();
    if (mode === 'switched') Object.assign(video, { currentSrc: 'other.mp4' });
    if (mode === 'buffering') video.readyState = 1;
    if (mode === 'keys') Object.assign(video, { mediaKeys: {} });
    if (mode === 'rate') video.playbackRate = 2;
    if (mode === 'stall') Object.assign(video, { error: {} });
    await vi.advanceTimersByTimeAsync(12);
    expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs))
      .toEqual(clipped ? [40] : ['confirmed', 'late tick', '12 ms', 'delayed clock'].includes(mode) ? [80] : []);
    if (mode === 'confirmed') {
      expect(presenter.indexedFrameCount(video)).toBe(video.frames);
      await presenter.present({ mediaTimeMs: 80, discontinuity: 1, rate: 1, display: submission(true) }, video);
      expect(paint).toHaveBeenCalledOnce();
    }
    presenter.reset();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([true, false])('pins the due full RGB picture at a short seek boundary (due=%s)', async due => {
  vi.useFakeTimers();
  const { presenter, video, renderer } = countedVideo(0.14);
  Object.assign(video, { paused: false, playbackRate: 1 });
  const first = presenter.present({ mediaTimeMs: 140, discontinuity: 0, rate: 1 }, video);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  Object.assign(video, { seeking: true, currentTime: 0.077 });
  presenter.seek({ video, discontinuity: 1 });
  Object.assign(video, { seeking: false, currentTime: 0.077014 });
  video.frames++;
  renderer.render.mockClear();
  const job = presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 1, display: submission(due) }, video);
  await vi.advanceTimersByTimeAsync(1);
  expect(renderer.render).toHaveBeenCalledTimes(due ? 1 : 0);
  await vi.advanceTimersByTimeAsync(6);
  await job;
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([80]);
  presenter.reset();
  expect(vi.getTimerCount()).toBe(0);
});

it('retains the tick following a running clipped preview for the next RGB picture', async () => {
  vi.useFakeTimers();
  const { presenter, video, renderer } = countedVideo(0.14);
  Object.assign(video, { paused: false, playbackRate: 1 });
  const first = presenter.present({ mediaTimeMs: 140, discontinuity: 0, rate: 1 }, video);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  Object.assign(video, { seeking: true, currentTime: 0.06 });
  presenter.seek({ video, discontinuity: 1 });
  Object.assign(video, { seeking: false, currentTime: 0.060015 });
  video.dispatchEvent(new Event('seeked'));
  video.frames++;
  await vi.advanceTimersByTimeAsync(2);
  expect(presenter.indexedFrameCount(video)).toBe(video.frames - 1);
  const time = { mediaTimeMs: 80, discontinuity: 1, rate: 1 };
  await presenter.present({ ...time, display: submission(true) }, video);
  expect(presenter.indexedFrameCount(video)).toBe(video.frames);
  video.currentTime = 0.141;
  video.frames++;
  await presenter.present({ ...time, mediaTimeMs: 141, recoveredCount: video.frames }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([140, 40, 80, 140]);
  presenter.reset();
});

it('keeps the confirmed RGB packet when the decoder ticks again after capture', async () => {
  const { presenter, renderer, video, time } = await playingRgb();
  Object.assign(video, { paused: false, playbackRate: 1, currentTime: 0.08001 });
  video.frames++;
  const job = presenter.present({ ...time, mediaTimeMs: 80, display: submission(false) }, video);
  video.frames++;
  video.currentTime = 0.141;
  await job;
  expect(presenter.indexedFrameCount(video)).toBe(video.frames - 1);
  await presenter.present({ ...time, mediaTimeMs: 141, recoveredCount: video.frames }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80, 140]);
  presenter.reset();
});

it.each([true, false])('pins a scheduled successor within one refresh only with a tick (tick=%s)', async tick => {
  const { presenter, renderer, video, time } = await playingRgb();
  Object.assign(video, { paused: false, playbackRate: 1, currentTime: 0.068 });
  if (tick) video.frames++;
  vi.useFakeTimers();
  await vi.advanceTimersByTimeAsync(1);
  const job = presenter.present({ ...time, mediaTimeMs: 80, display: submission(false) }, video);
  await vi.advanceTimersByTimeAsync(2);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual(tick ? [40, 80] : [40]);
  await vi.advanceTimersByTimeAsync(15);
  await job;
  presenter.reset();
});

it.each(['confirmed', 'unchanged', 'another PTS', 'expired', 'too far', 'seek'])(
  'checks the display deadline of an indexed RGB tick (%s)', async mode => {
    const { presenter, renderer, video, time } = await playingRgb();
    Object.assign(video, { paused: false, playbackRate: 1, currentTime: mode === 'too far' ? 0.045 : 0.058 });
    if (mode !== 'unchanged') video.frames++;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(1);
    const display = submission(false);
    if (mode === 'expired') await vi.advanceTimersByTimeAsync(8);
    const job = presenter.present({ ...time, mediaTimeMs: mode === 'another PTS' ? 79 : 80, display }, video);
    await vi.advanceTimersByTimeAsync(6);
    expect(renderer.render).toHaveBeenCalledOnce();
    if (mode === 'seek') presenter.seek();
    await vi.advanceTimersByTimeAsync(2);
    expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual(mode === 'confirmed' ? [40, 80] : [40]);
    await vi.advanceTimersByTimeAsync(35);
    await job;
    presenter.reset();
    expect(vi.getTimerCount()).toBe(0);
  },
);

function submission(due: boolean, presentedFrames = 1) {
  const presentationTime = performance.now();
  return { presentationTime, expectedDisplayTime: presentationTime + (due ? 0 : 7), presentedFrames };
}

it.each([
  { displayDue: true, steps: 0, expected: 80 },
  { displayDue: false, steps: 0, expected: 40 },
  { displayDue: true, steps: 1, expected: 140 },
  { displayDue: false, steps: 1, expected: 80 },
])('pairs the first RGB callback after a clipped seek (due=$displayDue, ticks=$steps)',
  async ({ displayDue, steps, expected }) => {
    const { presenter, video, renderer } = countedVideo(0.14);
    await presenter.present({ mediaTimeMs: 140, discontinuity: 0, rate: 1 }, video);
    presenter.seek();
    video.currentTime = 0.065;
    const jump = { mediaTimeMs: 65, discontinuity: 1, rate: 1 };
    const pending = presenter.present(jump, video);
    video.frames++;
    await pending;
    video.frames += steps;
    video.currentTime = steps ? 0.126 : 0.065;
    await presenter.present({ ...jump, mediaTimeMs: steps ? 140 : 80, display: submission(displayDue) }, video);
    expect(renderer.render).toHaveBeenLastCalledWith({ ...jump, mediaTimeMs: expected });
    presenter.reset();
  });

it.each([
  { ticks: [0], expected: [40, 80, 140] },
  { ticks: [1, 0], expected: [40, 80, 140] },
  { ticks: [2], expected: [40, 140] },
  { ticks: [1, 1], expected: [40, 140] },
])('pairs an immediate RGB submission across decoder ticks during capture ($ticks)', async ({ ticks, expected }) => {
  const { presenter, renderer, video, paint } = countedVideo(0.04);
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  Object.assign(video, { paused: false, playbackRate: 1 });
  await presenter.present(time, video);
  video.currentTime = 0.062;
  const packets: { picture: number; close: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('VideoFrame', class {
    timestamp = 0;
    format = 'BGRA';
    close = vi.fn();
    // Firefox can copy the previous pixels just before the decoder advances.
    picture = ticks[0] && !packets.length ? 40 : video.frames === 22 ? 140 : 80;
    constructor() {
      video.frames += ticks[packets.length] ?? 0;
      packets.push(this);
    }
  });
  await presenter.present({ ...time, mediaTimeMs: 80, display: submission(true) }, video);
  expect(packets).toHaveLength(ticks.length);
  expect(presenter.indexedFrameCount(video)).toBe(expected.includes(80) ? 21 : 20);
  video.frames = 22;
  video.currentTime = 0.141;
  await presenter.present({ ...time, mediaTimeMs: 140, display: submission(true, 2) }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual(expected);
  expect(paint.mock.calls.slice(1).map(([, packet]) => packet.picture)).toEqual(expected.slice(1));
  presenter.reset();
  for (const packet of packets) expect(packet.close).toHaveBeenCalledOnce();
});

it('does not count the first already displayed sample twice when its tick arrives late', async () => {
  const { presenter, renderer, video } = countedVideo(0.04);
  const start = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(start, video);
  video.currentTime = 0.076;
  const job = presenter.present({ ...start, mediaTimeMs: 80, display: submission(true) }, video);
  video.frames++;
  await job;
  video.frames++;
  video.currentTime = 0.136;
  await presenter.present({ ...start, mediaTimeMs: 140, display: submission(true) }, video);
  // Callback metadata must stay local to the presenter.
  expect(renderer.render.mock.calls).toEqual([
    [start], [{ ...start, mediaTimeMs: 80 }], [{ ...start, mediaTimeMs: 140 }],
  ]);
  presenter.reset();
});

it('rebases a late clipped counter when the next callback spans two submissions', async () => {
  const { presenter, renderer, video } = countedVideo(0.065);
  const jump = { mediaTimeMs: 65, rate: 1, discontinuity: 1, display: submission(true, 57) };
  const pending = presenter.present(jump, video);
  video.frames++;
  await pending;
  video.frames++;
  video.currentTime = 0.125;
  await presenter.present({ ...jump, mediaTimeMs: 140, display: submission(false, 59) }, video);
  expect(renderer.render.mock.calls.map(call => call[0].mediaTimeMs)).toEqual([40, 140]);
  presenter.reset();
});

it('limits a second tick during acquisition to the announced upcoming sample', async () => {
  const { presenter, renderer, video } = countedVideo(0.04);
  const start = { mediaTimeMs: 40, rate: 1, discontinuity: 1 };
  await presenter.present(start, video);
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  await vi.advanceTimersByTimeAsync(1);
  video.currentTime = 0.077;
  video.frames++;
  const job = presenter.present({ ...start, mediaTimeMs: 80, display: submission(false) }, video);
  video.frames++;
  await vi.advanceTimersByTimeAsync(10);
  await job;
  expect(renderer.render).toHaveBeenLastCalledWith({ ...start, mediaTimeMs: 80 });
  presenter.reset();
});

it('retains the first picture of a live seek until the sample counter advances', async () => {
  const { presenter, paint, video, closed } = countedVideo(0.078);
  const target = { mediaTimeMs: 78, rate: 1, discontinuity: 2 };
  await presenter.present(target, video);
  const first = paint.mock.calls[0]![1];
  expect(closed).not.toHaveBeenCalled();
  await presenter.present({ ...target, mediaTimeMs: 80 }, video);
  expect(paint.mock.calls[1]![1]).toBe(first);
  video.frames++;
  await presenter.present({ ...target, mediaTimeMs: 80 }, video);
  expect(paint.mock.calls[2]![1]).not.toBe(first);
  expect(closed).toHaveBeenCalledTimes(2);
  presenter.reset();
  expect(closed).toHaveBeenCalledTimes(3);
});

it('rebases an extra decoder count when the next callback is already ahead of playback', async () => {
  const { renderer, presenter, video } = countedVideo(0.04);
  const time = { mediaTimeMs: 40, discontinuity: 1, rate: 1 };
  await presenter.present(time, video);
  video.frames += 2;
  video.currentTime = 0.078;
  await presenter.present({ ...time, mediaTimeMs: 80 }, video);
  video.frames++;
  video.currentTime = 0.144;
  await presenter.present({ ...time, mediaTimeMs: 140 }, video);
  expect(renderer.render.mock.calls.map(call => call[0].mediaTimeMs)).toEqual([40, 80, 140]);
  presenter.reset();
});

it('corrects a late counter only after both clocks cross a variable sample boundary', async () => {
  const { renderer, presenter, video } = countedVideo(0.055);
  const target = { mediaTimeMs: 55, discontinuity: 0, rate: 1 };
  await presenter.present(target, video);
  video.currentTime = 0.145;
  video.frames++;
  await presenter.present({ ...target, mediaTimeMs: 140 }, video);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...target, mediaTimeMs: 140 });
  presenter.reset();
});

it('keeps the sample index when the first playing callback precedes the counter update', async () => {
  const { renderer, presenter, paint, closed } = untaggedVideo();
  let totalVideoFrames = 10;
  const video = Object.assign(source(), { readyState: 2, currentTime: 0.079,
    getVideoPlaybackQuality: () => ({ totalVideoFrames }) });
  const time = { mediaTimeMs: 79, discontinuity: 0, rate: 0 };
  await presenter.present(time, video);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 40 });
  const paused = paint.mock.calls[0]![1];
  video.currentTime = 0.081;
  await presenter.present({ ...time, mediaTimeMs: 80, rate: 1 }, video);
  expect(paint.mock.calls[1]![1]).toBe(paused);
  expect(renderer.render).toHaveBeenCalledOnce();
  totalVideoFrames++;
  await presenter.present({ ...time, mediaTimeMs: 140, rate: 1 }, video);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 80, rate: 1 });
  expect(paint.mock.calls[2]![1]).not.toBe(paused);
  expect(closed).toHaveBeenCalledTimes(2);
  presenter.reset();
  expect(closed).toHaveBeenCalledTimes(3);
});

it.each([
  { rate: 1, confirmed: 21, immediate: true },
  { rate: 1, confirmed: 20, immediate: false },
  { rate: 1, confirmed: undefined, immediate: false },
  { rate: 0, confirmed: 21, immediate: true },
  { rate: 0, confirmed: 20, immediate: false },
  { rate: 0, confirmed: undefined, immediate: false },
])('only captures the next RGB picture early for a confirmed recovery tick ($confirmed, previous rate $rate)', async ({
  rate, confirmed, immediate,
}) => {
  const { presenter, video, renderer } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present({ ...time, rate }, video);
  expect(presenter.indexedFrameCount(video)).toBe(20);
  expect(presenter.indexedFrameCount(source())).toBeUndefined();
  const acquired: number[] = [];
  vi.stubGlobal('VideoFrame', class {
    timestamp = 0;
    format = 'BGRA';
    constructor() { acquired.push(video.currentTime); }
    close = vi.fn();
  });
  video.frames++;
  video.currentTime = 0.06;
  const pending = presenter.present({ ...time, mediaTimeMs: 60, recoveredCount: confirmed }, video);
  expect(acquired).toEqual(immediate ? [0.06] : []);
  video.currentTime = 0.08;
  await pending;
  expect(acquired).toEqual([immediate ? 0.06 : 0.08]);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 80 });
  expect(presenter.indexedFrameCount(video)).toBe(21);
  presenter.seek();
  expect(presenter.indexedFrameCount(video)).toBeUndefined();
  presenter.reset();
});

it.each([
  { confirmed: 21, delta: 1, rendersNow: true },
  { confirmed: 20, delta: 1, rendersNow: false },
  { confirmed: 22, delta: 2, rendersNow: false },
  { confirmed: undefined, delta: 1, rendersNow: false },
])('only omits the extra task for one confirmed sample ($confirmed, delta $delta)', async ({
  confirmed, delta, rendersNow,
}) => {
  const { presenter, video, renderer } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  video.frames += delta;
  video.currentTime = delta === 1 ? 0.08 : 0.14;
  const mediaTimeMs = video.currentTime * 1000;
  const pending = presenter.present({ ...time, mediaTimeMs, recoveredCount: confirmed }, video);
  const started = renderer.render.mock.calls.length;
  await pending;
  expect(started).toBe(rendersNow ? 2 : 1);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, mediaTimeMs]);
  presenter.reset();
});

it('does not upload a paused pair again when a resume callback precedes its decoder tick', async () => {
  const { presenter, video, renderer, paint, closed } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 0, discontinuity: 0 };
  await presenter.present(time, video);
  video.currentTime = 0.079;
  const resumed = { ...time, rate: 1, mediaTimeMs: 80 };
  await presenter.present({ ...resumed, display: submission(false) }, video);
  expect(paint).toHaveBeenCalledOnce();
  expect(renderer.render).toHaveBeenCalledOnce();
  expect(presenter.indexedFrameCount(video)).toBe(20);
  video.frames++;
  video.currentTime = 0.08;
  await presenter.present({ ...resumed, recoveredCount: 21 }, video);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80]);
  presenter.reset();
  expect(closed).toHaveBeenCalledTimes(3);
});

it('does not upload the pinned RGB picture again on a callback between confirmed ticks', async () => {
  const { presenter, video, renderer, paint, closed } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  video.frames++;
  video.currentTime = 0.08;
  await presenter.present({ ...time, mediaTimeMs: 80, recoveredCount: 21 }, video);
  const same = { ...time, mediaTimeMs: 80, display: submission(true) };
  expect((await presenter.present(same, video)).kind).toBe('unchanged');
  await presenter.present({ ...same, mediaTimeMs: 140, display: submission(false) }, video);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(renderer.render).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledTimes(1);
  video.frames++;
  video.currentTime = 0.14;
  await presenter.present({ ...same, mediaTimeMs: 140 }, video);
  expect(paint).toHaveBeenCalledTimes(3);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 140 });
  presenter.reset();
  expect(closed).toHaveBeenCalledTimes(3);
});

it.each(['callback', 'recovery'])('coalesces a queued RGB %s after the other path commits its tick', async first => {
  const { presenter, video, renderer, paint, closed } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  video.frames++;
  video.currentTime = 0.08;
  const callback = { ...time, mediaTimeMs: 80, display: submission(true) };
  const recovery = { ...time, mediaTimeMs: 80, recoveredCount: 21 };
  const running = presenter.present(first === 'callback' ? callback : recovery, video);
  const queued = presenter.present(first === 'callback' ? recovery : callback, video);
  await running;
  expect((await queued).kind).toBe('unchanged');
  expect(presenter.queueStats()).toEqual({ queued: 1, replaced: 0 });
  expect(renderer.render).toHaveBeenCalledTimes(2);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledTimes(1);
  video.frames++;
  video.currentTime = 0.14;
  await presenter.present({ ...callback, mediaTimeMs: 140 }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80, 140]);
  presenter.reset();
  expect(closed).toHaveBeenCalledTimes(3);
});

function timedVideo() {
  const fixture = countedVideo(0.04);
  const { video, closed } = fixture;
  video.playbackRate = 1;
  vi.stubGlobal('VideoFrame', class {
    timestamp = Math.round(video.currentTime * 1e6);
    format = 'I420';
    colorSpace = { transfer: 'bt709' };
    close = closed;
  });
  return fixture;
}

it.each(['confirmed', 'stale', 'untimed', 'keys', 'new seek', 'moved', 'wrong source', 'expired', 'nearby'])(
  'identifies a timestamped picture as soon as the browser finishes seeking (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, renderer, closed } = timedVideo();
    await presenter.present({ mediaTimeMs: 40, rate: 1, discontinuity: 0 }, video);
    const remove = vi.spyOn(video, 'removeEventListener');
    Object.assign(video, { seeking: true, currentTime: 8 });
    presenter.seek({ video, discontinuity: 1 });
    Object.assign(video, { seeking: false });
    const close = vi.fn();
    vi.stubGlobal('VideoFrame', class {
      timestamp = mode === 'stale' ? 40000 : mode === 'untimed' ? 0 : 7966292;
      format = 'NV12';
      colorSpace = { transfer: 'bt709' };
      close = close;
    });
    if (mode === 'keys') Object.assign(video, { mediaKeys: {} });
    if (mode === 'wrong source') Object.assign(video, { currentSrc: 'other.mp4' });
    if (mode === 'moved') video.currentTime = 20;
    if (mode === 'nearby') video.currentTime = 8.035;
    if (mode === 'expired') {
      await vi.advanceTimersByTimeAsync(510);
      expect(remove).toHaveBeenCalledWith('seeked', expect.any(Function));
    }
    paint.mockClear();
    renderer.render.mockClear();
    video.dispatchEvent(new Event('seeked'));
    if (mode === 'new seek') presenter.seek();
    await vi.advanceTimersByTimeAsync(1);
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    if (mode === 'confirmed') {
      expect(renderer.render.mock.calls[0]![0]).toEqual({ mediaTimeMs: 7966.292, rate: 1, discontinuity: 1 });
      await presenter.present({ mediaTimeMs: 8000, rate: 1, discontinuity: 1, display: submission(true) }, video);
      expect(paint).toHaveBeenCalledOnce();
    }
    presenter.reset();
    expect(closed).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledTimes(mode === 'confirmed' ? 2 :
      ['stale', 'untimed', 'new seek'].includes(mode) ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('offers a retry clock only for a current timestamped video packet', async () => {
  const { presenter, video } = timedVideo();
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  expect(presenter.packetTimeMs(video)).toBe(40);
  expect(presenter.packetTimeMs(source())).toBeUndefined();
  video.playbackRate = 2;
  expect(presenter.packetTimeMs(video)).toBeUndefined();
  video.playbackRate = 1;
  presenter.seek();
  expect(presenter.packetTimeMs(video)).toBeUndefined();
  presenter.reset();
  const rgb = countedVideo(0.04);
  rgb.video.playbackRate = 1;
  await rgb.presenter.present(time, rgb.video);
  expect(rgb.presenter.packetTimeMs(rgb.video)).toBeUndefined();
  rgb.presenter.reset();
});

it.each(['callback', 'recovery'])('coalesces a repeated timestamped %s and closes both packets', async first => {
  const { presenter, video, renderer, paint, closed } = timedVideo();
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  const callback = { ...time, display: submission(true) };
  const recovery = { ...time, mediaTimeMs: 37, recoveredCount: 20 };
  await presenter.present(first === 'callback' ? callback : recovery, video);
  const duplicate = await presenter.present(first === 'callback' ? recovery : callback, video);
  expect(duplicate.kind).toBe('unchanged');
  expect(renderer.render).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledTimes(2);
  video.currentTime = 0.08;
  await presenter.present(callback, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80]);
  expect(closed).toHaveBeenCalledTimes(3);
  presenter.reset();
});

it.each(['font', 'track', 'redraw', 'pause', 'jump', 'seek', 'source', 'held'])(
  'keeps a timestamped redraw on %s', async reason => {
    const { presenter, video, renderer } = timedVideo();
    const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
    if (reason === 'held') renderer.render.mockResolvedValueOnce({
      token: 1, generation: 1, kind: 'held', reason: 'engine-restarting', nextChangeAtMs: null,
    });
    await presenter.present(time, video);
    if (reason === 'font') renderer.stats = () => ({ token: 1, generation: 2 });
    if (reason === 'track') renderer.stats = () => ({ token: 2, generation: 1 });
    if (reason === 'seek') presenter.seek();
    if (reason === 'source') Object.assign(video, { currentSrc: 'https://example.test/other.mp4' });
    await presenter.present({
      ...time, rate: reason === 'pause' ? 0 : 1, discontinuity: reason === 'jump' ? 1 : 0,
      display: reason === 'redraw' ? undefined : submission(true),
    }, video);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    presenter.reset();
  });

it.each(['font', 'track', 'redraw', 'pause', 'jump'])('keeps an indexed redraw on %s', async reason => {
  const { presenter, video, renderer } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  if (reason === 'font') renderer.stats = () => ({ token: 1, generation: 2 });
  if (reason === 'track') renderer.stats = () => ({ token: 2, generation: 1 });
  await presenter.present({
    mediaTimeMs: 40,
    rate: reason === 'pause' ? 0 : 1,
    discontinuity: reason === 'jump' ? 1 : 0,
    display: reason === 'redraw' ? undefined : submission(true),
  }, video);
  expect(renderer.render).toHaveBeenCalledTimes(2);
  presenter.reset();
});

it('waits for the indexed RGB picture if its counter advances before the media clock', async () => {
	const { presenter, video } = countedVideo(0.04);
	const time = { mediaTimeMs: 40, rate: 1, discontinuity: 1 };
	await presenter.present(time, video);
	const acquired: number[] = [];
	vi.stubGlobal('VideoFrame', class {
		timestamp = 0;
		format = 'BGRA';
		constructor() { acquired.push(video.currentTime); }
		close = vi.fn();
	});
	video.frames++;
	video.currentTime = 0.076;
	const pending = presenter.present({ ...time, mediaTimeMs: 80 }, video);
	expect(acquired).toHaveLength(0);
	video.currentTime = 0.08;
	await pending;
	expect(acquired).toEqual([0.08]);
	presenter.reset();
});

it('does not charge a queued callback to the clipped seek sample', async () => {
  const { presenter, video, renderer } = countedVideo(0.04);
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  presenter.seek();
  video.currentTime = 0.078;
  const target = { ...time, mediaTimeMs: 78, discontinuity: 1 };
  const clipped = presenter.present(target, video);
  video.frames++;
  video.currentTime = 0.08;
  const following = presenter.present({ ...target, mediaTimeMs: 80 }, video);
  await Promise.all([clipped, following]);
  expect(renderer.render.mock.calls.map(call => call[0].mediaTimeMs)).toEqual([40, 40, 80]);
  presenter.reset();
});

it('retains the last playing picture when pausing before the RGB count changes', async () => {
	const { presenter, paint, video } = countedVideo(0.04);
	const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
	await presenter.present(time, video);
	video.frames++;
	video.currentTime = 0.081;
	await presenter.present({ ...time, mediaTimeMs: 80 }, video);
	await presenter.present({ ...time, mediaTimeMs: 80, rate: 0 }, video);
	expect(paint.mock.calls[2]![1]).toBe(paint.mock.calls[1]![1]);
	presenter.reset();
});

it.each([
	{ change: 'counter', initial: 40, clock: 78, callback: 80 },
	{ change: 'clock', initial: 55, clock: 138, callback: 140 },
])('rechecks the $change when a sample changes during acquisition', async ({ change, initial, clock, callback }) => {
	const { presenter, renderer, video } = countedVideo(initial / 1000);
	const time = { mediaTimeMs: initial, rate: 1, discontinuity: 0 };
	await presenter.present(time, video);
	video.frames++;
	video.currentTime = clock / 1000;
	const pending = presenter.present({ ...time, mediaTimeMs: callback }, video);
	if (change === 'counter') video.frames++;
	else video.currentTime = 0.141;
	await pending;
	expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 140 });
	presenter.reset();
});

async function beginLiveSeek() {
	const state = countedVideo(0.14);
	await state.presenter.present({ mediaTimeMs: 140, rate: 1, discontinuity: 0 }, state.video);
	vi.useFakeTimers();
	state.presenter.seek();
	return state;
}

it.each(['early', 'on time', 'elapsed', 'seek', 'reset', 'pause', 'switch', 'keys', 'rate', 'buffering'])(
  'paces only an early indexed successor of a live RGB seek (%s)', async mode => {
    const { presenter, paint, renderer, video } = await beginLiveSeek();
    Object.assign(video, { paused: false, playbackRate: 1, currentTime: 0.077 });
    const time = { rate: 1, discontinuity: 1 };
    const preview = presenter.present({ ...time, mediaTimeMs: 77 }, video);
    await vi.advanceTimersByTimeAsync(1);
    await preview;
    expect(presenter.indexedFrameCount(video)).toBe(video.frames);
    if (mode === 'elapsed') await vi.advanceTimersByTimeAsync(30);
    paint.mockClear();
    video.frames++;
    video.currentTime = mode === 'on time' ? 0.081 : 0.077;
    const job = presenter.present({ ...time, mediaTimeMs: 80, display: submission(true) }, video);
    await vi.advanceTimersByTimeAsync(1);
    expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([140, 40, 80]);
    const immediate = mode === 'elapsed' || mode === 'on time';
    expect(paint).toHaveBeenCalledTimes(immediate ? 1 : 0);
    if (mode === 'seek') presenter.seek();
    if (mode === 'reset') presenter.reset();
    if (mode === 'pause') Object.assign(video, { paused: true });
    if (mode === 'switch') Object.assign(video, { currentSrc: 'other.mp4' });
    if (mode === 'keys') Object.assign(video, { mediaKeys: {} });
    if (mode === 'rate') video.playbackRate = 2;
    if (mode === 'buffering') video.readyState = 1;
    if (mode !== 'seek' && mode !== 'reset') await vi.advanceTimersByTimeAsync(9);
    await job;
    expect(paint.mock.calls.filter(call => call[1])).toHaveLength(immediate || mode === 'early' ? 1 : 0);
    presenter.reset();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
	{ steps: 2, queued: false },
	{ steps: 1, queued: true },
	{ steps: 1, queued: false },
])('discards an overtaken seek callback (advance $steps, queued $queued)', async ({ steps, queued }) => {
	const { presenter, paint, renderer, video } = await beginLiveSeek();
	video.currentTime = 0.04;
	const jump = { mediaTimeMs: 80, rate: 1, discontinuity: 1 };
	const stale = presenter.present(jump, video);
	const next = () => presenter.present({ ...jump, mediaTimeMs: 140 }, video);
	const waiting = queued ? next() : undefined;
	video.frames += steps;
	video.currentTime = queued ? 0.08 : 0.14;
	await vi.advanceTimersByTimeAsync(42);
	video.currentTime = 0.14;
	expect((await stale).kind).toBe('unchanged');
	const fresh = waiting ?? next();
	await vi.advanceTimersByTimeAsync(61);
	await fresh;
	expect(paint).toHaveBeenCalledTimes(2);
	expect(renderer.render).toHaveBeenCalledTimes(2);
	expect(renderer.render).toHaveBeenLastCalledWith({ ...jump, mediaTimeMs: 140 });
	presenter.reset();
});

it('lets the next sample through when a seek callback skips ahead of the decoder', async () => {
	const { presenter, renderer, video } = await beginLiveSeek();
	video.currentTime = 0.055;
	const jump = { mediaTimeMs: 140, rate: 1, discontinuity: 1 };
	const stale = presenter.present(jump, video);
	await vi.advanceTimersByTimeAsync(0);
	expect((await stale).kind).toBe('unchanged');
	video.currentTime = 0.08;
	const actual = presenter.present({ ...jump, mediaTimeMs: 80 }, video);
	await vi.advanceTimersByTimeAsync(1);
	await actual;
	expect(renderer.render.mock.calls.map(call => call[0].mediaTimeMs)).toEqual([140, 80]);
	presenter.reset();
});

it.each([
  { ticks: 1, clock: 0.075, expected: [40, 80] },
  { ticks: 0, clock: 0.075, expected: [40] },
  { ticks: 2, clock: 0.075, expected: [40] },
  { ticks: 1, clock: 0.045, expected: [40] },
])('checks an outlying RGB callback against the adjacent decoder tick ($ticks at $clock)',
  async ({ ticks, clock, expected }) => {
    const { presenter, renderer, video } = countedVideo(0.04);
    video.playbackRate = 1;
    const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
    await presenter.present(time, video);
    video.frames += ticks;
    video.currentTime = clock;
    // The reported PTS was 380 ms ahead. The indexed successor was
    // five milliseconds away, then the next callback named a later frame.
    await presenter.present({ ...time, mediaTimeMs: 455, display: submission(true) }, video);
    expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual(expected);
    if (expected.length === 2) {
      video.frames++;
      video.currentTime = 0.14;
      await presenter.present({ ...time, mediaTimeMs: 140, display: submission(true, 2) }, video);
      expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80, 140]);
    }
    presenter.reset();
  });

it.each([
  { due: true, report: 140, ticks: 1, expected: [0, 40] },
  { due: true, report: 139.999, ticks: 1, expected: [0, 40] },
  { due: true, report: 80, ticks: 1, expected: [0] },
  { due: false, report: 140, ticks: 1, expected: [0] },
  { due: true, report: 140, ticks: 0, expected: [0] },
  { due: true, report: 140, ticks: 2, expected: [0] },
])('checks a short RGB batch against actual VFR boundaries ($report, $due, $ticks)',
  async ({ due, report, ticks, expected }) => {
    const { presenter, renderer, video } = countedVideo(0);
    video.playbackRate = 1;
    const time = { mediaTimeMs: 0, rate: 1, discontinuity: 0 };
    await presenter.present(time, video);
    video.currentTime = 0.032;
    video.frames += ticks;
    await presenter.present({ ...time, mediaTimeMs: report, display: submission(due) }, video);
    expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual(expected);
    if (expected.length > 1) {
      video.currentTime = 0.04;
      await presenter.present({ ...time, mediaTimeMs: 40, display: submission(true, 2) }, video);
      expect(renderer.render).toHaveBeenCalledTimes(2);
    }
    presenter.reset();
  });

it('cancels the indexed recovery if a new seek arrives before the picture is due', async () => {
  const { presenter, renderer, video } = countedVideo(0.04);
  video.playbackRate = 1;
  const time = { mediaTimeMs: 40, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  vi.useFakeTimers();
  video.frames++;
  video.currentTime = 0.075;
  const pending = presenter.present({ ...time, mediaTimeMs: 455, display: submission(true) }, video);
  await vi.advanceTimersByTimeAsync(2);
  presenter.seek();
  await vi.advanceTimersByTimeAsync(20);
  expect((await pending).kind).toBe('unchanged');
  expect(renderer.render).toHaveBeenCalledTimes(1);
  presenter.reset();
});

it('bounds a decoder count that runs ahead during a delayed RGB capture', async () => {
	const { presenter, renderer, video } = countedVideo(0);
	const start = { mediaTimeMs: 0, rate: 1, discontinuity: 0 };
	await presenter.present(start, video);
	vi.useFakeTimers();
	video.currentTime = 0.039;
	video.frames++;
	const pending = presenter.present({ ...start, mediaTimeMs: 40 }, video);
	video.frames += 2;
	video.currentTime = 0.074;
	await vi.advanceTimersByTimeAsync(5);
	await pending;
	expect(renderer.render).toHaveBeenLastCalledWith({ ...start, mediaTimeMs: 80 });
	presenter.reset();
});

it.each([0.14, 0.6])('uses the pinned WebKit RGB packet when the clock reads %s seconds', async clock => {
  const { renderer, presenter, paint, video } = countedVideo(clock);
  const packet = { timestamp: 219999, format: 'BGRX', close: vi.fn(),
    colorSpace: { matrix: 'rgb', transfer: 'unspecified' } };
  vi.stubGlobal('VideoFrame', class { constructor() { return packet; } });
  await presenter.present({ mediaTimeMs: clock * 1000, rate: 0, discontinuity: 1 }, video);
  expect(renderer.render).toHaveBeenCalledWith({ mediaTimeMs: 140, rate: 0, discontinuity: 1 });
  expect(paint.mock.calls[0]?.[1]).toBe(packet);
  expect(packet.close).toHaveBeenCalledOnce();
  presenter.reset();
});

async function playingRgb(mediaTimeMs = 40) {
  const { presenter, renderer, video } = countedVideo(mediaTimeMs / 1000);
  const time = { mediaTimeMs, rate: 1, discontinuity: 0 };
  await presenter.present(time, video);
  return { presenter, renderer, video, time };
}

it('charges a submitted sample once when its count arrives on a later notification', async () => {
  const { presenter, renderer, video, time } = await playingRgb();
  video.currentTime = 0.079;
  await presenter.present({ ...time, mediaTimeMs: 80, display: submission(true) }, video);
  video.frames++;
  video.currentTime = 0.081;
  await presenter.present({ ...time, mediaTimeMs: 80, display: submission(true) }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80, 80]);
  presenter.reset();
});

it('does not use a queued notification to cap a newer RGB capture after a slow render', async () => {
  const { presenter, renderer, video, time } = await playingRgb();
  video.currentTime = 0.078;
  const running = presenter.present(time, video);
  const queued = presenter.present({ ...time, mediaTimeMs: 80, display: submission(true) }, video);
  video.frames += 2;
  video.currentTime = 0.139;
  await Promise.all([running, queued]);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 140 });
  presenter.reset();
});

it.each([
  [11469.792, 45.025, -31224, 45045],
  [20478.792, 45.001, 4761, 45003.292],
  [45045, 11.471, 3300, 11469.792],
])('rejects a stale untimed NV12 notification at %d ms after seeking to %d s', async (old, clock, submitted, next) => {
  const { renderer, presenter, video, closed, paint } = countedVideo(old / 1000);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  vi.stubGlobal('VideoFrame', class {
    format = 'NV12';
    timestamp = 0;
    colorSpace = { transfer: 'bt709' };
    close = closed;
  });
  await presenter.present({ mediaTimeMs: old, rate: 1, discontinuity: 0 }, video);
  expect(presenter.seek()).toBe(true);
  video.currentTime = clock;
  const display = { presentationTime: submitted, expectedDisplayTime: submitted, presentedFrames: 50 };
  const time = { mediaTimeMs: old, rate: 1, discontinuity: 1, display };
  const stale = await presenter.present(time, video);
  expect(stale.kind).toBe('unchanged');
  expect(paint).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledTimes(2);
  await presenter.present({ ...time, mediaTimeMs: next, display: { ...display, presentedFrames: 51 } }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([old, next]);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(closed).toHaveBeenCalledTimes(3);
  presenter.reset();
});

it('prepares only the indexed successor for untimed WebKit callbacks without advancing the visible frame', async () => {
  const { renderer, presenter, video } = countedVideo(0.04);
  vi.stubGlobal('VideoFrame', class {
    format = 'NV12';
    timestamp = 0;
    colorSpace = { transfer: 'bt709' };
    close() {}
  });
  const display = { presentationTime: 50, expectedDisplayTime: 50, presentedFrames: 1 };
  await presenter.present({ mediaTimeMs: 40, rate: 1, discontinuity: 0, display }, video);
  video.currentTime = 0.08;
  await presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 0,
    display: { ...display, presentedFrames: 2 } }, video);
  // The next PTS is 140 ms, not 120 ms as extrapolating the previous step would suggest.
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80]);
  expect(renderer.render.mock.calls.map(([t]) => nextSample.get(t))).toEqual([undefined, 140]);
  presenter.seek();
  await presenter.present({ mediaTimeMs: 40, rate: 1, discontinuity: 1, display }, video);
  expect(nextSample.get(renderer.render.mock.calls.at(-1)![0])).toBeUndefined();
  presenter.reset();
});

it('maps a clipped WebKit NV12 callback to the visible sample when the clock is already ahead', async () => {
  const { renderer, presenter, video } = countedVideo(0.04);
  vi.stubGlobal('VideoFrame', class {
    format = 'NV12';
    timestamp = 0;
    colorSpace = { transfer: 'bt709' };
    close() {}
  });
  await presenter.present({ mediaTimeMs: 40, rate: 1, discontinuity: 0 }, video);
  presenter.seek();
  video.currentTime = 0.145;
  const time = { mediaTimeMs: 139, rate: 1, discontinuity: 1 };
  await presenter.present(time, video);
  await presenter.present({ ...time, mediaTimeMs: 140 }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([40, 80, 140]);
  presenter.seek();
  video.currentTime = 0.055;
  await presenter.present({ mediaTimeMs: 55, rate: 0, discontinuity: 2 }, video);
  expect(renderer.render.mock.calls.at(-1)?.[0].mediaTimeMs).toBe(40);
  presenter.reset();
});

it('rechecks a queued RGB submission when the decoder ticks during capture', async () => {
  const { presenter, renderer, video, time } = await playingRgb();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  renderer.render.mockImplementationOnce(async () => {
    started.resolve();
    await gate.promise;
    return { ...renderer.stats(), kind: 'empty', nextChangeAtMs: null };
  });
  const active = presenter.present(time, video);
  await started.promise;
  video.currentTime = 0.079;
  video.frames++;
  const queued = presenter.present({ ...time, mediaTimeMs: 80, display: submission(true) }, video);
  const closed = vi.fn();
  vi.stubGlobal('VideoFrame', class {
    timestamp = 0;
    format = 'BGRA';
    close = closed;
    constructor() {
      if (video.currentTime < 0.14) {
        video.frames++;
        video.currentTime = 0.14;
      }
    }
  });
  gate.resolve();
  await Promise.all([active, queued]);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 140 });
  presenter.reset();
  expect(closed).toHaveBeenCalled();
});

it('charges a late tick even when a submitted callback spans multiple samples', async () => {
  const { presenter, renderer, video, time: start } = await playingRgb(0);
  video.currentTime = 0.076;
  video.frames++;
  await presenter.present({ ...start, mediaTimeMs: 80, display: submission(true, 3) }, video);
  video.currentTime = 0.081;
  video.frames++;
  await presenter.present({ ...start, mediaTimeMs: 80, display: submission(false, 4) }, video);
  expect(renderer.render.mock.calls.map(([t]) => t.mediaTimeMs)).toEqual([0, 80, 80]);
  presenter.reset();
});

function fragmentedVideo() {
  return Object.assign(source(), { currentSrc: 'blob:one', currentTime: 5, paused: true, readyState: 2 });
}

it('restores a clipped MediaSource picture in Firefox on pause and resume', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = fragmentedVideo();
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(), ...fragment(119 * 1001), ...box('mdat', [1, 2])]));
  const paused = { mediaTimeMs: 5000, rate: 0, discontinuity: 1 };
  await presenter.present(paused, video);
  expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBeCloseTo(4963.291667);
  video.paused = false;
  video.currentTime = 5.005;
  await presenter.present({ ...paused, mediaTimeMs: 5005, rate: 1 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(5005);
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
});

it('rejects a Firefox batch at a clipped seek to the final picture in an MSE fragment', async () => {
  const { presenter, renderer, paint } = untaggedVideo();
  const video = Object.assign(fragmentedVideo(), { currentTime: 12, paused: false });
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(), ...fragment(144 * 1001, words(0, 144)),
    ...fragment(288 * 1001, words(0, 144))]));
  const show = (mediaTimeMs: number, presentedFrames: number) => presenter.present({
    mediaTimeMs, rate: 1, discontinuity: 11,
    display: { presentationTime: 6104.36, expectedDisplayTime: 6104.36, presentedFrames },
  }, video);
  await show(12000, 732);
  expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBeCloseTo(287 * 1001 / 24);
  video.currentTime = 12.000015;
  // This batch points at 295. Recapturing under 287 would display the
  // next picture with an old mask. The buffered successor is 288.
  await show(12303.958, 951);
  expect(renderer.render).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenCalledOnce();
  video.currentTime = 12.040453;
  await show(12053.708, 952);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(289 * 1001 / 24);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
});

it('links only an exact buffered successor across MP4 fragments', () => {
  const video = fragmentedVideo();
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(1000), ...fragment(0, words(0x100, 2, 45, 50))]));
  const next = () => mediaSourceSample(video, 45, true);
  expect(next()).toBeUndefined();
  clock.append(Uint8Array.from(fragment(96, words(0x100, 1, 40))));
  expect(next()).toBeUndefined();
  clock.append(Uint8Array.from(fragment(95, words(0x100, 1, 40))));
  expect(next()).toBe(95);
  expect(mediaSourceSample(video, 55, true)).toBeUndefined();
  clock.remove(0.095, 0.135);
  expect(next()).toBeUndefined();
  clock.dispose();
});

it('does not stall the first real MSE callback behind a future decoder batch after a seek', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = Object.assign(fragmentedVideo(), { currentTime: 3 });
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(), ...fragment(71 * 1001, words(0, 12))]));
  const time = { mediaTimeMs: 3000, rate: 1, discontinuity: 8,
    display: { presentationTime: 4700, expectedDisplayTime: 4700, presentedFrames: 479 } };
  video.paused = false;
  await presenter.present(time, video);
  expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBeCloseTo(2961.291667);
  const ahead = { ...time, mediaTimeMs: 3211.541, display: { ...time.display, presentedFrames: 632 } };
  const skipped = await presenter.present(ahead, video);
  expect(skipped.kind).toBe('unchanged');
  expect(renderer.render).toHaveBeenCalledTimes(1);
  video.currentTime = 3.045;
  await presenter.present({ ...time, mediaTimeMs: 3044.708 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(3044.708);
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
});

it('maps a paused overlay to the displayed MP4 sample without VideoFrame support', async () => {
  const { presenter, renderer } = untaggedVideo();
  vi.stubGlobal('VideoFrame', undefined);
  const video = Object.assign(source(), { readyState: 2, paused: true, currentTime: 0.065 });
  await presenter.present({ mediaTimeMs: 65, rate: 0, discontinuity: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(40);
  presenter.seek();
  await presenter.present({ mediaTimeMs: 145, rate: 0, discontinuity: 1 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(140);
  expect(fetch).toHaveBeenCalledOnce();
  presenter.reset();
});

it('ignores a paused overlay lookup after another seek', async () => {
  const { presenter, renderer, paint } = untaggedVideo();
  vi.stubGlobal('VideoFrame', undefined);
  const video = Object.assign(source(), { readyState: 2, paused: true });
  const result = presenter.present({ mediaTimeMs: 65, rate: 0, discontinuity: 0 }, video);
  presenter.seek();
  await result;
  expect(renderer.render).not.toHaveBeenCalled();
  expect(paint).not.toHaveBeenCalled();
  presenter.reset();
});

it('indexes reordered timestamps and never reads a protected picture', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = Object.assign(fragmentedVideo(), { mediaKeys: {} as MediaKeys });
  const forbidden = vi.fn();
  vi.stubGlobal('VideoFrame', forbidden);
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from(initFragment(1000)));
  const bytes = Uint8Array.from([7, ...fragment(0, words(0x01000900, 3, 40, 0, 30, 30, 40, -30))]);
  clock.append(bytes.subarray(1), 5);
  const paused = { mediaTimeMs: 5069, rate: 0, discontinuity: 1 };
  await presenter.present(paused, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(5040);
  await presenter.present({ ...paused, mediaTimeMs: 5070 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(5070);
  expect(forbidden).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
});

function encryptedPlayback() {
  const { presenter, renderer, paint } = untaggedVideo();
  const forbidden = vi.fn();
  vi.stubGlobal('VideoFrame', forbidden);
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callbacks.set(++id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => callbacks.delete(key));
  const tick = () => {
    for (const [key, cb] of [...callbacks]) {
      callbacks.delete(key);
      cb(performance.now());
    }
  };
  const quality = { totalVideoFrames: 0, droppedVideoFrames: 0 };
  const video = Object.assign(fragmentedVideo(), {
    mediaKeys: {} as MediaKeys, paused: false, readyState: 4, playbackRate: 1,
    getVideoPlaybackQuality: () => quality,
  });
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(1000), ...fragment(0, words(0x100, 8, 40, 40, 40, 40, 40, 40, 40, 40))]));
  const show = async (ms: number, count: number, ahead = 0, discontinuity = 1) => {
    video.currentTime = ms / 1000;
    quality.totalVideoFrames = count;
    const display = { presentationTime: 100, expectedDisplayTime: 100 + ahead, presentedFrames: count };
    await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity, display }, video);
  };
  return { video, presenter, renderer, paint, show, quality, clock, callbacks, tick, forbidden };
}

function startProtectedSeek(initialCount = 0) {
  const playback = encryptedPlayback();
  playback.quality.totalVideoFrames = initialCount;
  const { video, presenter } = playback;
  Object.assign(video, { seeking: true, currentTime: 0.095 });
  expect(presenter.seek({ video, discontinuity: 2 })).toBe(false);
  const finish = () => {
    Object.assign(video, { seeking: false });
    video.dispatchEvent(new Event('seeked'));
  };
  return { ...playback, finish };
}

it('prepares the buffered protected mask and only paints on confirmation of that sample', async () => {
  const { renderer, presenter, paint, finish, forbidden } = startProtectedSeek();
  expect(renderer.render).toHaveBeenCalledWith({ mediaTimeMs: 80, rate: 1, discontinuity: 2 });
  await Promise.resolve();
  expect(paint).not.toHaveBeenCalled();
  finish();
  expect(paint).toHaveBeenCalledOnce();
  finish();
  expect(paint).toHaveBeenCalledOnce();
  expect(forbidden).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['seek', 'reset', 'url', 'key', 'error', 'pause', 'rate', 'remove', 'font', 'track', 'waiting', 'different'])(
  'does not reveal a prepared protected mask after %s', async reason => {
    const { presenter, paint, video, clock, renderer, finish } = startProtectedSeek();
    await Promise.resolve();
    switch (reason) {
      case 'seek': presenter.seek(); break;
      case 'reset': presenter.reset(); break;
      case 'url': Object.assign(video, { currentSrc: 'blob:two' }); break;
      case 'key': Object.assign(video, { mediaKeys: {} }); break;
      case 'error': Object.assign(video, { error: {} }); break;
      case 'pause': video.paused = true; break;
      case 'rate': video.playbackRate = 2; break;
      case 'remove': clock.remove(0.06, 0.18); break;
      case 'font': renderer.stats = () => ({ token: 1, generation: 2 }); break;
      case 'track': renderer.stats = () => ({ token: 2, generation: 1 }); break;
      case 'waiting': video.readyState = 1; break;
      case 'different': video.currentTime = 0.136; break;
    }
    finish();
    expect(paint).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['advanced', 'dropped', 'unknown'])(
  'keeps the normal first protected callback when seek counters are %s', async mode => {
    const { presenter, video, renderer, quality, finish, paint } = startProtectedSeek(mode === 'unknown' ? 0 : 7);
    video.currentTime = 0.116;
    if (mode === 'advanced') quality.totalVideoFrames += 10;
    if (mode === 'dropped') quality.droppedVideoFrames++;
    await Promise.resolve();
    finish();
    expect(paint).toHaveBeenCalledOnce();
    expect(renderer.render).toHaveBeenCalledOnce();
    presenter.reset();
  },
);

it.each(['confirmed', 'seek', 'keys', 'url', 'pause', 'eviction', 'font', 'rate', 'missing callback', 'discontinuity'])(
  'prepares the second full mask after a decoder batch and checks its callback (%s)', async mode => {
    const { presenter, paint, video, renderer, quality, clock, forbidden, tick, show, finish } = startProtectedSeek(7);
    video.currentTime = 0.116;
    quality.totalVideoFrames += 6;
    await Promise.resolve();
    finish();
    expect(paint).toHaveBeenCalledOnce();
    expect(renderer.render).toHaveBeenCalledOnce();
    const first = show(120, 14, 0, 2);
    expect(paint).toHaveBeenCalledOnce();
    await first;
    expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([80, 120, 160]);
    const staged = await renderer.render.mock.results[2]!.value;
    video.currentTime = 0.155;
    quality.totalVideoFrames++;
    tick();
    expect(paint).toHaveBeenCalledTimes(2);
    if (mode === 'keys') video.mediaKeys = {} as MediaKeys;
    if (mode === 'url') Object.assign(video, { currentSrc: 'blob:other' });
    if (mode === 'pause') video.paused = true;
    if (mode === 'seek') presenter.seek();
    if (mode === 'eviction') clock.remove(0.13, 0.18);
    if (mode === 'font') renderer.stats = () => ({ token: 1, generation: 2 });
    if (mode === 'rate') video.playbackRate = 2;
    const display = mode === 'missing callback' ? undefined
      : { presentationTime: 150, expectedDisplayTime: 150, presentedFrames: 15 };
    video.currentTime = 0.160;
    const second = presenter.present({ mediaTimeMs: 160, rate: 1,
      discontinuity: mode === 'discontinuity' ? 3 : 2, display }, video);
    const used = () => paint.mock.calls.some(args => args[0] === staged);
    expect(used()).toBe(mode === 'confirmed');
    await second;
    expect(used()).toBe(mode === 'confirmed');
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['confirmed', 'unchanged', 'moved', 'stalled', 'dropped', 'jump', 'before midpoint', 'skew',
  'new seek', 'eviction', 'keys', 'missed', 'paused', 'same count late', 'unknown drops'])(
  'checks the second full picture against the protected seek clock (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, clock, tick, forbidden, finish } = startProtectedSeek(7);
    video.currentTime = 0.116;
    if (mode === 'unknown drops') quality.droppedVideoFrames = -1;
    quality.totalVideoFrames += 6;
    await Promise.resolve();
    finish();
    vi.advanceTimersByTime(110);
    video.currentTime = mode === 'same count late' ? 0.146 : 0.126;
    if (mode !== 'unchanged' && mode !== 'same count late') quality.totalVideoFrames++;
    const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 5 };
    if (mode === 'moved') display.presentationTime = display.expectedDisplayTime = 106;
    await presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 2, display }, video);
    expect(paint).toHaveBeenCalledTimes(2);
    paint.mockClear();
    if (mode === 'new seek') presenter.seek();
    if (mode === 'eviction') clock.remove(0.13, 0.18);
    if (mode === 'keys') video.mediaKeys = {} as MediaKeys;
    if (mode === 'paused') video.paused = true;
    if (mode === 'dropped') quality.droppedVideoFrames++;
    if (mode !== 'missed') quality.totalVideoFrames += mode === 'jump' ? 2 : 1;
    const advance = mode === 'before midpoint' ? 12 : 18;
    vi.advanceTimersByTime(advance);
    if (mode !== 'stalled') video.currentTime += (mode === 'skew' ? 23 : advance) / 1000;
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    if (mode === 'confirmed') {
      video.currentTime = 0.16;
      await presenter.present({ mediaTimeMs: 160, rate: 1, discontinuity: 2,
        display: { presentationTime: 128, expectedDisplayTime: 144, presentedFrames: 6 } }, video);
      expect(paint).toHaveBeenCalledOnce();
    }
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['confirmed', 'unchanged seek', 'stalled', 'too far', 'skipped', 'late clock', 'different clock'])(
  'uses a scheduled second callback when the decoder already counted the seek batch (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, forbidden, finish } = startProtectedSeek(7);
    video.currentTime = 0.116;
    quality.totalVideoFrames += 6;
    await Promise.resolve();
    finish();
    vi.advanceTimersByTime(114);
    video.currentTime = 0.130;
    if (mode !== 'unchanged seek') quality.totalVideoFrames += 5;
    await presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 2,
      display: { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 5 } }, video);
    paint.mockClear();
    vi.advanceTimersByTime(17);
    video.currentTime = mode === 'stalled' ? 0.130 : mode === 'too far' ? 0.143 : mode === 'late clock' ? 0.153 : 0.147;
    const submitted = mode === 'different clock' ? 127 : 131;
    const next = presenter.present({ mediaTimeMs: 160, rate: 1, discontinuity: 2, display: {
      presentationTime: submitted, expectedDisplayTime: submitted + 16, presentedFrames: mode === 'skipped' ? 7 : 6,
    } }, video);
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    video.currentTime = 0.163;
    await vi.advanceTimersByTimeAsync(16);
    await next;
    expect(paint).toHaveBeenCalledOnce();
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

async function clippedSeek() {
  const playback = startProtectedSeek(7);
  playback.video.currentTime = 0.116;
  await Promise.resolve();
  playback.finish();
  await Promise.resolve();
  return playback;
}

it.each(['confirmed', 'decoded ahead', 'pause', 'seek', 'eviction', 'key', 'error', 'rate', 'track',
  'stalled', 'buffering', 'passed'])(
  'keeps the clipped protected mask until the first full sample starts (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, renderer, quality, clock, finish, forbidden } = startProtectedSeek(7);
    video.currentTime = 0.114;
    if (mode === 'decoded ahead') quality.totalVideoFrames += 10;
    await Promise.resolve();
    finish();
    await Promise.resolve();
    video.currentTime = 0.116;
    expect(paint).toHaveBeenCalledOnce();
    paint.mockClear();
    vi.advanceTimersByTime(100);
    const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 3 };
    const pending = presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 2, display }, video);
    await vi.advanceTimersByTimeAsync(3);
    expect(paint).not.toHaveBeenCalled();
    switch (mode) {
      case 'pause': video.paused = true; break;
      case 'seek': presenter.seek(); break;
      case 'eviction': clock.remove(0.11, 0.13); break;
      case 'key': video.mediaKeys = {} as MediaKeys; break;
      case 'error': Object.assign(video, { error: {} }); break;
      case 'rate': video.playbackRate = 2; break;
      case 'track': renderer.stats = () => ({ token: 2, generation: 1 }); break;
      case 'stalled': break;
      case 'buffering': video.readyState = 2; break;
      case 'passed': video.currentTime = 0.161; break;
      default: video.currentTime = 0.120;
    }
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' || mode === 'decoded ahead' ? 1 : 0);
    if (mode === 'pause') {
      await presenter.present({ mediaTimeMs: 120, rate: 0, discontinuity: 2 }, video);
      expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(80);
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each([
  { position: 4, callback: 4.0005, delay: true },
  { position: 4.0001, callback: 4.0006, delay: true },
  { position: 4, callback: 4.0009, delay: true, submittedLate: true },
  { position: 4.00049, callback: 4.000504, delay: false },
  { position: 4, callback: 4.000014, delay: false },
])('uses elapsed clock progress for a clipped seek from $position to $callback', async ({ position, callback, delay, submittedLate }) => {
  vi.useFakeTimers();
  const { video, clock, presenter, paint, forbidden } = encryptedPlayback();
  clock.append(Uint8Array.from(fragment(3964, words(0x100, 3, 40, 40, 40))));
  Object.assign(video, { seeking: true, currentTime: position });
  presenter.seek({ video, discontinuity: 2 });
  await Promise.resolve();
  Object.assign(video, { seeking: false });
  video.dispatchEvent(new Event('seeked'));
  expect(paint).toHaveBeenCalledOnce();
  video.currentTime = callback;
  const display = { presentationTime: submittedLate ? 100.1 : 100, expectedDisplayTime: 100, presentedFrames: 3 };
  const pending = presenter.present({ mediaTimeMs: 4004, rate: 1, discontinuity: 2, display }, video);
  await vi.advanceTimersByTimeAsync(3);
  expect(paint).toHaveBeenCalledTimes(delay ? 1 : 2);
  video.currentTime = 4.004;
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(paint).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('does not delay a protected callback on a clock that steps once per picture', async () => {
  vi.useFakeTimers();
  const { presenter, paint, video } = await clippedSeek();
  video.currentTime = 0.116014;
  const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 3 };
  const pending = presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 2, display }, video);
  expect(vi.getTimerCount()).toBe(0);
  expect(paint).toHaveBeenCalledTimes(2);
  await pending;
  presenter.reset();
});

it('commits the first full sample synchronously when the clipped protected picture got no callback', async () => {
  const { presenter, show, paint, renderer, forbidden } = await clippedSeek();
  expect(paint).toHaveBeenCalledOnce();
  expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([80, 120]);
  const second = await renderer.render.mock.results[1]!.value;
  const displaying = show(120, 8, 0, 2);
  expect(paint.mock.calls[1]![0]).toBe(second);
  await displaying;
  expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([80, 120, 160]);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['repeat', 'gap', 'source', 'key', 'pause', 'seek', 'rate', 'track', 'font', 'stale'])(
  'does not expose the prefetched protected seek successor on %s', async reason => {
    const { presenter, video, clock, renderer, paint } = await clippedSeek();
    const second = await renderer.render.mock.results[1]!.value;
    switch (reason) {
      case 'gap': clock.remove(0.10, 0.14); break;
      case 'source': Object.assign(video, { currentSrc: 'blob:other' }); break;
      case 'key': video.mediaKeys = {} as MediaKeys; break;
      case 'pause': video.paused = true; break;
      case 'seek': presenter.seek(); break;
      case 'rate': video.playbackRate = 2; break;
      case 'font': renderer.stats = () => ({ token: 1, generation: 2 }); break;
      case 'track': renderer.stats = () => ({ token: 2, generation: 1 }); break;
    }
    const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 8 };
    await presenter.present({ mediaTimeMs: reason === 'repeat' ? 80 : 120,
      discontinuity: reason === 'stale' ? 3 : 2, rate: video.paused ? 0 : video.playbackRate, display }, video);
    expect(paint.mock.calls.every(args => args[0] !== second)).toBe(true);
    presenter.reset();
  },
);

it('uses a repeated protected seek target to prepare its next sample without a second paint', async () => {
  const { renderer, presenter, paint, finish, show, forbidden } = startProtectedSeek();
  await Promise.resolve();
  const first = await renderer.render.mock.results[0]!.value;
  finish();
  expect(paint.mock.calls[0]![0]).toBe(first);
  await show(80, 2, 0, 2);
  expect(paint).toHaveBeenCalledOnce();
  expect(renderer.render).toHaveBeenLastCalledWith({ mediaTimeMs: 120, rate: 1, discontinuity: 2 });
  const second = await renderer.render.mock.results[1]!.value;
  const showing = show(120, 3, 0, 2);
  expect(paint.mock.calls[1]![0]).toBe(second);
  await showing;
  expect(renderer.render).toHaveBeenCalledTimes(3);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('does not advance from a seek target without a matching callback', async () => {
  const { renderer, presenter, paint, finish, show } = startProtectedSeek();
  await Promise.resolve();
  finish();
  expect(renderer.render).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenCalledOnce();
  const showing = show(120, 3, 0, 2);
  expect(paint).toHaveBeenCalledOnce();
  await showing;
  expect(renderer.render).toHaveBeenLastCalledWith({ mediaTimeMs: 120, rate: 1, discontinuity: 2 });
  expect(paint).toHaveBeenCalledTimes(2);
  presenter.reset();
});

it.each(['seek', 'reset', 'url', 'key', 'error', 'pause', 'rate', 'remove', 'font', 'track', 'waiting',
  'different', 'discontinuity', 'no display'])('rejects the staged successor after %s', async reason => {
  const { renderer, presenter, paint, finish, video, clock, show } = startProtectedSeek();
  await Promise.resolve();
  finish();
  await show(80, 2, 0, 2);
  const second = await renderer.render.mock.results[1]!.value;
  paint.mockClear();
  let at = 120, discontinuity = 2;
  switch (reason) {
    case 'seek': presenter.seek(); break;
    case 'reset': presenter.reset(); break;
    case 'url': Object.assign(video, { currentSrc: 'blob:two' }); break;
    case 'key': Object.assign(video, { mediaKeys: {} }); break;
    case 'error': Object.assign(video, { error: {} }); break;
    case 'pause': video.paused = true; break;
    case 'rate': video.playbackRate = 2; break;
    case 'remove': clock.remove(0.06, 0.18); break;
    case 'font': renderer.stats = () => ({ token: 1, generation: 2 }); break;
    case 'track': renderer.stats = () => ({ token: 2, generation: 1 }); break;
    case 'waiting': video.readyState = 1; break;
    case 'different': at = 160; break;
    case 'discontinuity': discontinuity++; break;
  }
  video.currentTime = at / 1000;
  const display = reason === 'no display' ? undefined
    : { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 3 };
  await presenter.present({ mediaTimeMs: at, rate: 1, discontinuity, display }, video);
  expect(paint.mock.calls.every(args => args[0] !== second)).toBe(true);
  expect(renderer.render.mock.calls[2]![0].mediaTimeMs).toBe(at);
  presenter.reset();
});

it('does not speculate beyond a gap or with presentation lead disabled', async () => {
  for (const disabled of [true, false]) {
    const { renderer, video, clock } = encryptedPlayback();
    const presenter = new FramePresenter(renderer as unknown as TrackRenderer, vi.fn(), disabled ? 0 : 1);
    if (!disabled) clock.remove(0.12, 0.24);
    Object.assign(video, { seeking: true, currentTime: 0.095 });
    presenter.seek({ video, discontinuity: 2 });
    await Promise.resolve();
    Object.assign(video, { seeking: false });
    video.dispatchEvent(new Event('seeked'));
    const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 2 };
    await presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 2, display }, video);
    expect(renderer.render).toHaveBeenLastCalledWith({ mediaTimeMs: 80, rate: 1, discontinuity: 2 });
    presenter.reset();
  }
});

it('requires a new video count before displaying the successor of a repeated seek picture', async () => {
  const { presenter, paint, show, quality, tick, finish, callbacks, forbidden, video } = startProtectedSeek();
  quality.totalVideoFrames = 7;
  await Promise.resolve();
  finish();
  video.currentTime = 0.110;
  const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 7 };
  await presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 2, display }, video);
  expect(callbacks.size).toBe(1);
  video.currentTime = 0.118;
  tick();
  expect(paint).toHaveBeenCalledOnce();
  quality.totalVideoFrames++;
  tick();
  expect(paint).toHaveBeenCalledTimes(2);
  await show(120, 8, 0, 2);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
  expect(callbacks.size).toBe(0);
});

it.each(['advanced', 'dropped', 'scheduled', 'outside', 'early', 'zero'])(
  'requires another callback after a seek when the signal is %s', async reason => {
    const { presenter, paint, quality, finish, callbacks, video } = startProtectedSeek();
    quality.totalVideoFrames = reason === 'zero' ? 0 : 7;
    await Promise.resolve();
    finish();
    video.currentTime = reason === 'early' ? 0.085 : 0.110;
    if (reason === 'advanced') quality.totalVideoFrames++;
    if (reason === 'dropped') quality.droppedVideoFrames++;
    if (reason === 'outside') video.currentTime = 0.121;
    const display = { presentationTime: 100, expectedDisplayTime: reason === 'scheduled' ? 107 : 100, presentedFrames: 7 };
    await presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 2, display }, video);
    expect(callbacks.size).toBe(0);
    expect(paint).toHaveBeenCalledOnce();
    presenter.reset();
  },
);

it('lets the first protected video callback supersede an unconfirmed preview', async () => {
  const { presenter, video, paint, show, finish, renderer } = startProtectedSeek();
  Object.assign(video, { seeking: false });
  await show(80, 2, 0, 2);
  expect(renderer.render).toHaveBeenLastCalledWith({ mediaTimeMs: 80, rate: 1, discontinuity: 2 }, true);
  finish();
  expect(paint).toHaveBeenCalledOnce();
  presenter.reset();
});

it('does not publish a late mask after the seek event has already passed', async () => {
  const { presenter, finish, paint } = startProtectedSeek();
  finish();
  await Promise.resolve();
  finish();
  expect(paint).not.toHaveBeenCalled();
  presenter.reset();
});

it('skips seek previews without an encrypted, indexed, playing video', () => {
  const { presenter, renderer, video, clock } = encryptedPlayback();
  const seek = () => presenter.seek({ video, discontinuity: 2 });
  video.currentTime = 0.07;
  seek();
  Object.assign(video, { seeking: true, paused: true });
  seek();
  Object.assign(video, { paused: false, mediaKeys: null });
  seek();
  Object.assign(video, { mediaKeys: {} });
  clock.dispose();
  seek();
  expect(renderer.render).not.toHaveBeenCalled();
  presenter.reset();
});

it('paints the indexed protected successor once when the counter leads the next callback', async () => {
  const { presenter, paint, show, quality, callbacks, tick, forbidden, video } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1);
  await show(80, 2);
  paint.mockClear();
  tick();
  expect(paint).not.toHaveBeenCalled();
  expect(callbacks.size).toBe(1);
  quality.totalVideoFrames++;
  video.currentTime = 0.11;
  tick();
  expect(paint).toHaveBeenCalledTimes(1);
  expect(callbacks.size).toBe(0);
  await show(120, 3);
  expect(paint).toHaveBeenCalledTimes(1);
  expect(forbidden).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
  expect(callbacks.size).toBe(0);
});

it.each(['seek', 'pause', 'reset', 'url', 'key', 'drop', 'count', 'clock', 'rate', 'buffer', 'remove', 'dispose', 'font'])(
  'discards the pending protected overlay on %s', async reason => {
    const { presenter, paint, show, quality, callbacks, tick, video, clock, renderer } = encryptedPlayback();
    await show(0, 0);
    await show(40, 1);
    await show(80, 2);
    expect(callbacks.size).toBe(1);
    quality.totalVideoFrames++;
    video.currentTime = 0.11;
    switch (reason) {
      case 'seek': presenter.seek(); break;
      case 'pause': video.paused = true; break;
      case 'reset': presenter.reset(); break;
      case 'url': Object.assign(video, { currentSrc: 'blob:two' }); break;
      case 'key': Object.assign(video, { mediaKeys: {} }); break;
      case 'drop': quality.droppedVideoFrames++; break;
      case 'count': quality.totalVideoFrames++; break;
      case 'clock': video.currentTime = 0.4; break;
      case 'rate': video.playbackRate = 2; break;
      case 'buffer': video.readyState = 2; break;
      case 'remove': clock.remove(0.1, 0.2); break;
      case 'dispose': clock.dispose(); break;
      case 'font': renderer.stats = () => ({ token: 1, generation: 2 }); break;
    }
    paint.mockClear();
    tick();
    expect(paint).not.toHaveBeenCalled();
    expect(callbacks.size).toBe(0);
    presenter.reset();
  },
);

it('retries one invalidated paused overlay without waiting for playback to resume', async () => {
  const { presenter, paint, renderer, video, forbidden } = encryptedPlayback();
  video.currentTime = 0.095;
  video.paused = true;
  const time = { mediaTimeMs: 95, rate: 0, discontinuity: 1 };
  const request = presenter.present(time, video);
  renderer.stats = () => ({ token: 1, generation: 2 });
  const corrected = { token: 1, generation: 2, kind: 'empty', nextChangeAtMs: null } as const;
  renderer.render.mockResolvedValueOnce(corrected);
  expect(await request).toBe(corrected);
  expect(renderer.render).toHaveBeenLastCalledWith({ ...time, mediaTimeMs: 80 }, true);
  expect(paint).toHaveBeenCalledOnce();
  expect(paint.mock.calls[0]![0]).toBe(corrected);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['track', 'seek', 'position', 'source', 'key', 'play', 'invalidate again'])(
  'bounds or cancels an invalidated paused overlay on %s', async reason => {
    const { presenter, paint, renderer, video } = encryptedPlayback();
    video.currentTime = 0.095;
    video.paused = true;
    const job = presenter.present({ mediaTimeMs: 95, rate: 0, discontinuity: 1 }, video);
    renderer.stats = () => ({ token: reason === 'track' ? 2 : 1, generation: 2 });
    switch (reason) {
      case 'seek': presenter.seek(); break;
      case 'position': video.currentTime = 0.12; break;
      case 'source': Object.assign(video, { currentSrc: 'blob:two' }); break;
      case 'key': Object.assign(video, { mediaKeys: {} }); break;
      case 'play': video.paused = false; break;
    }
    await job;
    expect(renderer.render).toHaveBeenCalledTimes(reason === 'invalidate again' ? 2 : 1);
    expect(paint).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it('follows consecutive due Firefox batches when the media clock still names the previous sample', async () => {
  const { clock, video, presenter, paint, renderer, quality, forbidden } = encryptedPlayback();
  clock.append(Uint8Array.from([...initFragment(), ...fragment(230 * 1001, words(0, 20))]));
  const show = async (ms: number, position: number, count: number, submitted: number, lead = 0) => {
    video.currentTime = position;
    quality.totalVideoFrames = count;
    const display = { presentationTime: 100, expectedDisplayTime: 100 + lead, presentedFrames: submitted };
    await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
  };
  // After sample 234, Firefox named the last picture in each decoded batch
  // (244 and 245). The display count advanced to 235 and then 236.
  await show(9718.041, 9.709159, 114, 144);
  await show(9759.75, 9.749780, 114, 145, 6.94);
  const first = await renderer.render.mock.results.at(-1)!.value;
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(235 * 1001 / 24);
  paint.mockClear();
  await show(10176.833, 9.790338, 116, 155);
  expect(paint.mock.calls[0]![0]).toBe(first);
  const second = await renderer.render.mock.results.at(-1)!.value;
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(236 * 1001 / 24);
  await show(10218.541, 9.830495, 117, 156);
  expect(paint.mock.calls[1]![0]).toBe(second);
  await show(9884.875, 9.871511, 118, 157);
  expect(paint).toHaveBeenCalledTimes(3);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(238 * 1001 / 24);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['seek', 'discontinuity', 'key', 'drop', 'count', 'clock', 'rate', 'buffer', 'scheduled', 'edited'])(
  'does not advance an outlying protected batch after %s', async reason => {
    const { presenter, show, video, quality, renderer, clock } = encryptedPlayback();
    await show(40, 1);
    await show(80, 2);
    video.currentTime = 0.111;
    quality.totalVideoFrames = 3;
    let discontinuity = 1;
    const display = { presentationTime: 100, expectedDisplayTime: 100, presentedFrames: 15 };
    switch (reason) {
      case 'seek': presenter.seek(); break;
      case 'discontinuity': discontinuity++; break;
      case 'key': Object.assign(video, { mediaKeys: {} }); break;
      case 'drop': quality.droppedVideoFrames++; break;
      case 'count': quality.totalVideoFrames++; break;
      case 'clock': video.currentTime = 0.085; break;
      case 'rate': video.playbackRate = 2; break;
      case 'buffer': video.readyState = 2; break;
      case 'scheduled': display.expectedDisplayTime += 7; break;
      case 'edited': clock.append(Uint8Array.from(fragment(0, words(0x100, 4, 40, 40, 60, 40)))); break;
    }
    await presenter.present({ mediaTimeMs: 480, rate: 1, discontinuity, display }, video);
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(80);
    presenter.reset();
  },
);

function scheduledPlayback() {
  vi.useFakeTimers();
  const playback = encryptedPlayback();
  const { presenter, video, quality } = playback;
  const report = async (ms: number, offset: number, count: number, presentationTime = ms + 60) => {
    video.currentTime = (ms + offset) / 1000;
    quality.totalVideoFrames = count;
    const display = { presentationTime, expectedDisplayTime: presentationTime + 7, presentedFrames: count };
    await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
  };
  vi.advanceTimersByTime(100);
  return { ...playback, report };
}

it.each([[-10, -3], [18, 25]])(
  'uses the indexed submission window across protected callback offsets %i and %i',
  async (first, second) => {
    const { presenter, paint, video, quality, tick, callbacks, forbidden, report } = scheduledPlayback();
    await report(40, first, 1);
    vi.advanceTimersByTime(47);
    await report(80, second, 2);
    paint.mockClear();
    expect(callbacks.size).toBe(1);
    quality.totalVideoFrames++;
    video.currentTime = (120 + first - 7) / 1000;
    vi.advanceTimersByTime(26);
    tick();
    expect(paint).not.toHaveBeenCalled();
    video.currentTime = (120 + first) / 1000;
    vi.advanceTimersByTime(7);
    tick();
    expect(paint).toHaveBeenCalledOnce();
    await report(120, second, 3);
    expect(paint).toHaveBeenCalledOnce();
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
    expect(callbacks.size).toBe(0);
  },
);

it.each(['confirmed', 'seek', 'pause', 'drop', 'stale', 'replacement', 'jump', 'source', 'key', 'late'])(
  'prepares the successor after a skipped callback has been confirmed (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, tick, forbidden, callbacks } = encryptedPlayback();
    const report = async (ms: number, when: number, count: number, clock: number) => {
      vi.advanceTimersByTime(when - performance.now());
      quality.totalVideoFrames = count;
      video.currentTime = clock / 1000;
      const display = { presentationTime: when, expectedDisplayTime: when + 16, presentedFrames: ms / 40 };
      await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    };
    await report(40, 100, 10, 20);
    await report(80, 140, 10, 59);
    paint.mockClear();
    await report(160, 220, 12, 138);
    expect(paint).toHaveBeenCalledOnce(); // 120 ms
    quality.totalVideoFrames++;
    vi.advanceTimersByTime(mode === 'late' ? 65 : 16);
    tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(paint).toHaveBeenCalledTimes(2); // 160 ms
    if (mode === 'seek') presenter.seek();
    if (mode === 'pause') video.paused = true;
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'replacement') presenter.reset();
    if (mode === 'source') Object.assign(video, { currentSrc: 'blob:other' });
    if (mode === 'key') video.mediaKeys = {} as MediaKeys;
    if (mode !== 'stale') video.currentTime = 0.177;
    quality.totalVideoFrames += mode === 'jump' ? 2 : 1;
    vi.advanceTimersByTime(44);
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 3 : 2);
    presenter.reset();
    expect(callbacks.size).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
  },
);

for (const skipped of [false, true]) {
  it.each(['confirmed', 'immediate', 'no first tick', 'early', 'clock', 'frozen', 'backwards', 'overshoot',
    'different source', 'key', 'seek', 'rate', 'paused', 'dropped', 'unknown', 'evicted', 'jump', 'too late',
    'buffering', 'different lead', 'unrelated', 'irregular'])(
    'waits for two independent ticks on a stepped video clock (skipped callback ' + skipped + ', %s)', async mode => {
      vi.useFakeTimers();
      const { presenter, paint, video, quality, clock, tick, forbidden, callbacks } = encryptedPlayback();
      const send = (ms: number, when: number, presentedFrames: number, lead = 16) =>
        presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1,
          display: { presentationTime: when, expectedDisplayTime: when + lead, presentedFrames } }, video);
      const step = skipped ? 2 : 1;
      const at = 40 + step * 40;
      const submission = 100 + step * 40;
      vi.advanceTimersByTime(100);
      quality.totalVideoFrames = 20;
      if (mode === 'unknown') quality.droppedVideoFrames = -1;
      video.currentTime = mode === 'irregular' ? 0.032 : 0.019;
      await send(40, 100, 4, mode === 'different lead' ? 9 : 16);
      vi.advanceTimersByTime(step * 40);
      video.currentTime = (at - 22) / 1000;
      quality.totalVideoFrames += step;
      const pending = send(at, submission, mode === 'unrelated' ? 9 : 4 + step);
      await vi.advanceTimersByTimeAsync(16);
      await pending;
      paint.mockClear();
      vi.advanceTimersByTime(16);
      if (mode !== 'no first tick') quality.totalVideoFrames++;
      if (mode === 'immediate') video.currentTime = (at + 17) / 1000;
      tick();
      expect(paint).not.toHaveBeenCalled();
      if (mode === 'different source') Object.assign(video, { currentSrc: 'blob:other' });
      if (mode === 'key') video.mediaKeys = {} as MediaKeys;
      if (mode === 'seek') presenter.seek();
      if (mode === 'rate') video.playbackRate = 2;
      if (mode === 'paused') video.paused = true;
      if (mode === 'buffering') video.readyState = 2;
      if (mode === 'dropped') quality.droppedVideoFrames++;
      if (mode === 'evicted') clock.remove((at + 30) / 1000, (at + 50) / 1000);
      vi.advanceTimersByTime(mode === 'early' ? 23 : mode === 'too late' ? 45 : 28);
      if (mode !== 'frozen') video.currentTime = (at + (mode === 'clock' ? 5 :
        mode === 'overshoot' ? 42 : mode === 'backwards' ? -23 : 17)) / 1000;
      quality.totalVideoFrames = 20 + step + (mode === 'jump' ? 3 : 2);
      tick();
      const confirmed = mode === 'confirmed' || mode === 'immediate';
      expect(paint, mode).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      if (confirmed) {
        vi.advanceTimersByTime(12);
        video.currentTime = (at + 55) / 1000;
        await send(at + 40, submission + 72, 5 + step, 0);
        expect(paint).toHaveBeenCalledOnce();
      }
      presenter.reset();
      expect(callbacks.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(forbidden).not.toHaveBeenCalled();
    },
  );
}

for (const kind of ['tick', 'batch']) {
  it.each(['confirmed', 'skip', 'late', 'scheduled', 'drift', 'same side', 'different lead', 'dropped', 'unknown',
    'extra', 'stalled', 'backwards', 'early', 'url', 'key', 'seek', 'eviction', 'paused', 'rate'])(
    'checks a protected ' + kind + ' after the playback clock catches up (%s)', async reason => {
      // The clock trails the sample at 40 ms, then overtakes it at 80 ms.
      // A decoder batch may already include the tick for 120 ms.
      vi.useFakeTimers();
      const { presenter, paint, video, quality, clock, tick, forbidden, callbacks } = encryptedPlayback();
      const report = async (ms: number, due: number, presentedFrames: number) => {
        const lead = ms === 40 && reason === 'different lead' ? 12 : 16;
        const display = { presentationTime: due - lead, expectedDisplayTime: due, presentedFrames };
        await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
      };
      vi.advanceTimersByTime(101);
      const batch = kind === 'batch';
      quality.totalVideoFrames = 20;
      if (reason === 'unknown') quality.droppedVideoFrames = -1;
      video.currentTime = reason === 'same side' ? 0.041 : batch ? 0.039 : 0.034;
      await report(40, 100, 1);
      vi.advanceTimersByTime(reason === 'drift' ? 53 : 50);
      video.currentTime = batch ? 0.089 : 0.084;
      quality.totalVideoFrames = batch ? 22 : 21;
      // A regular 40 ms display interval has its own confirmed deadline.
      const due = reason === 'scheduled' ? 140 : reason === 'late' ? 137 : 150;
      await report(80, due, reason === 'skip' ? 4 : 2);
      paint.mockClear();
      if (reason === 'url') Object.assign(video, { currentSrc: 'blob:other' });
      if (reason === 'key') video.mediaKeys = {} as MediaKeys;
      if (reason === 'eviction') clock.remove(0.11, 0.13);
      if (reason === 'seek') presenter.seek();
      if (reason === 'dropped') quality.droppedVideoFrames++;
      if (reason === 'paused') video.paused = true;
      if (reason === 'rate') video.playbackRate = 2;
      quality.totalVideoFrames = reason === 'extra' ? 23 : 22;
      const step = reason === 'early' ? 12 : 17;
      vi.advanceTimersByTime(step);
      if (reason !== 'stalled') video.currentTime += (reason === 'backwards' ? -1 : step) / 1000;
      tick();
      const confirmed = batch ? reason === 'confirmed' : reason === 'scheduled';
      expect(paint, reason).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      if (confirmed) {
        vi.advanceTimersByTime(18);
        video.currentTime += 0.018;
        await report(120, 185, 3);
        expect(paint).toHaveBeenCalledOnce();
      }
      presenter.reset();
      expect(callbacks.size).toBe(0);
      expect(forbidden).not.toHaveBeenCalled();
    },
  );
}

it('discards the submission window when the clock stops after running ahead', async () => {
  const { presenter, paint, video, quality, tick, callbacks, report } = scheduledPlayback();
  await report(40, 18, 1);
  vi.advanceTimersByTime(40);
  await report(80, 18, 2);
  paint.mockClear();
  expect(callbacks.size).toBe(1);
  vi.advanceTimersByTime(7);
  tick();
  expect(callbacks.size).toBe(0);
  quality.totalVideoFrames++;
  video.currentTime = 0.138;
  vi.advanceTimersByTime(33);
  tick();
  expect(paint).not.toHaveBeenCalled();
  presenter.reset();
});

it('keeps waiting when a protected clock freezes between animation frames', async () => {
  const { presenter, paint, video, quality, tick, report } = scheduledPlayback();
  await report(40, -10, 1);
  vi.advanceTimersByTime(40);
  await report(80, -10, 2);
  paint.mockClear();
  quality.totalVideoFrames++;
  vi.advanceTimersByTime(7);
  tick();
  video.currentTime = 0.110;
  vi.advanceTimersByTime(33);
  tick();
  expect(paint).not.toHaveBeenCalled();
  await report(120, -10, 3);
  expect(paint).toHaveBeenCalledOnce();
  presenter.reset();
});

it.each(['old', 'irregular', 'counter', 'drop', 'source', 'missing'])(
  'requires fresh adjacent encrypted submissions and a confirmed next frame (%s)',
  async change => {
    const { presenter, paint, video, quality, tick, forbidden, report } = scheduledPlayback();
    await report(40, 16, 1);
    vi.advanceTimersByTime(change === 'old' ? 65 : 40);
    await report(80, 16, change === 'counter' ? 3 : 2, change === 'irregular' ? 135 : 140);
    paint.mockClear();
    vi.advanceTimersByTime(41);
    if (change !== 'missing') quality.totalVideoFrames++;
    if (change === 'drop') quality.droppedVideoFrames++;
    if (change === 'source') Object.assign(video, { currentSrc: 'blob:replacement' });
    video.currentTime = 0.13;
    tick();
    expect(paint).not.toHaveBeenCalled();
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['confirmed', 'unchanged', 'jump', 'drop', 'source', 'key', 'seek', 'rate', 'stalled',
  'future', 'skipped', 'late', 'drift', 'failed paint', 'eviction'])(
  'checks the tick that arrived between the painted protected frame and its callback (%s)', async reason => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, clock, tick, forbidden, callbacks } = encryptedPlayback();
    const report = async (ms: number, count: number, offset = 0) => {
      const expectedDisplayTime = performance.now() + offset;
      const display = { presentationTime: expectedDisplayTime - 16, expectedDisplayTime, presentedFrames: count };
      await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    };
    vi.advanceTimersByTime(100);
    quality.totalVideoFrames = 20;
    video.currentTime = 0.04;
    await report(40, 1);
    vi.advanceTimersByTime(40);
    quality.totalVideoFrames++;
    video.currentTime = 0.08;
    await report(80, 2);
    vi.advanceTimersByTime(27);
    quality.totalVideoFrames++;
    video.currentTime = 0.107;
    paint.mockClear();
    if (reason === 'failed paint') paint.mockImplementationOnce(() => { throw Error('lost'); });
    tick();
    expect(paint).toHaveBeenCalledOnce();

    // The paint at tick 22 already belongs to PTS 120. Its delayed
    // callback may observe the next tick but must not repaint PTS 120.
    vi.advanceTimersByTime(16);
    video.currentTime = 0.123;
    if (reason !== 'unchanged') quality.totalVideoFrames++;
    if (reason === 'jump') quality.totalVideoFrames++;
    if (reason === 'drop') quality.droppedVideoFrames++;
    await report(120, reason === 'skipped' ? 4 : 3,
      reason === 'future' ? 3 : reason === 'late' ? -10 : reason === 'drift' ? -5 : 0);
    if (reason !== 'failed paint') expect(paint).toHaveBeenCalledOnce();
    paint.mockClear();
    vi.advanceTimersByTime(16);
    video.currentTime = 0.139;
    tick();
    expect(paint).not.toHaveBeenCalled();
    if (reason === 'source') Object.assign(video, { currentSrc: 'blob:other' });
    if (reason === 'key') video.mediaKeys = {} as MediaKeys;
    if (reason === 'seek') presenter.seek();
    if (reason === 'rate') video.playbackRate = 2;
    if (reason === 'eviction') clock.remove(0.15, 0.17);
    vi.advanceTimersByTime(16);
    if (reason !== 'stalled') video.currentTime = 0.155;
    tick();
    expect(paint).toHaveBeenCalledTimes(reason === 'confirmed' ? 1 : 0);
    if (reason === 'confirmed') {
      vi.advanceTimersByTime(8);
      video.currentTime = 0.163;
      await report(160, 4);
      expect(paint).toHaveBeenCalledOnce();
    }
    presenter.reset();
    expect(callbacks.size).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
  },
);

it.each(['confirmed', 'single', 'skip', 'drift', 'clock', 'drop', 'key', 'changed', 'stalled', 'late', 'buffer'])(
  'counts a tick included in the preceding protected callback only once (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, clock, tick, forbidden, callbacks } = encryptedPlayback();
    const report = async (ms: number, due: number, presentedFrames: number) => {
      const display = { presentationTime: due - 16, expectedDisplayTime: due, presentedFrames };
      await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    };
    vi.advanceTimersByTime(101);
    quality.totalVideoFrames = mode === 'single' ? 21 : 20;
    video.currentTime = 0.04;
    await report(40, 100, 1);
    // The browser has counted both PTS 80 and 120 by the time it
    // reports PTS 80. The second callback arrives with the same count.
    vi.advanceTimersByTime(50);
    video.currentTime = 0.09;
    quality.totalVideoFrames = 22;
    await report(80, 150, 2);
    vi.advanceTimersByTime(mode === 'late' ? 46 : 35);
    video.currentTime = mode === 'clock' ? 0.138 : mode === 'drift' ? 0.12 : 0.125;
    await report(120, 185, mode === 'skip' ? 4 : 3);
    paint.mockClear();
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'key') video.mediaKeys = {} as MediaKeys;
    if (mode === 'changed') clock.remove(0.15, 0.17);
    if (mode === 'buffer') video.readyState = 2;
    quality.totalVideoFrames++;
    vi.advanceTimersByTime(24);
    if (mode !== 'stalled') video.currentTime = 0.149;
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    if (mode === 'confirmed') {
      vi.advanceTimersByTime(16);
      video.currentTime = 0.165;
      await report(160, 225, 4);
      expect(paint).toHaveBeenCalledOnce();
    }
    presenter.reset();
    expect(callbacks.size).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
  },
);

it.each(['confirmed', 'unchanged', 'jump', 'drop', 'before midpoint', 'outside lead',
  'early tick', 'slow tick', 'stalled', 'old', 'skipped', 'drift', 'seek', 'eviction', 'key'])(
  'checks the display and playback clocks at the protected submission midpoint (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, clock, tick, forbidden, callbacks } = encryptedPlayback();
    const report = async (ms: number, due: number, index: number) => {
      const display = { presentationTime: due - 16, expectedDisplayTime: due, presentedFrames: index };
      await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    };
    vi.advanceTimersByTime(101);
    quality.totalVideoFrames = 20;
    video.currentTime = mode === 'drift' ? 0.043 : 0.049;
    await report(40, 100, 1);
    vi.advanceTimersByTime(mode === 'old' ? 45 : mode === 'outside lead' ? 35 : 37);
    video.currentTime = 0.084;
    quality.totalVideoFrames++;
    await report(80, 135, mode === 'skipped' ? 3 : 2);
    paint.mockClear();
    // In a capture the counter advanced about 19 ms before the next
    // sample, but the callback had arrived just 17 ms after submission.
    // The old picture was still on screen for one more refresh.
    if (mode === 'stalled') tick();
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'seek') presenter.seek();
    if (mode === 'eviction') clock.remove(0.11, 0.13);
    if (mode === 'key') video.mediaKeys = {} as MediaKeys;
    if (mode !== 'unchanged') quality.totalVideoFrames += mode === 'jump' ? 2 : 1;
    vi.advanceTimersByTime(mode === 'early tick' ? 10 : mode === 'slow tick' ? 26 : 17);
    video.currentTime = mode === 'before midpoint' ? 0.099 : 0.101;
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    if (mode === 'confirmed') {
      vi.advanceTimersByTime(18);
      video.currentTime = 0.119;
      await report(120, 170, 3);
      expect(paint).toHaveBeenCalledOnce();
    }
    presenter.reset();
    expect(callbacks.size).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
  },
);

it.each(['early', 'due', 'on time', 'new source', 'dropped', 'skipped', 'other lead', 'recovered'])(
  'limits counter prediction during recovery from a late protected submission (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, tick, forbidden } = encryptedPlayback();
    const submit = async (ms: number, when: number, count: number) => {
      vi.advanceTimersByTime(when - performance.now());
      quality.totalVideoFrames = count;
      video.currentTime = when === 140 ? 0.080 : (when - 57) / 1000;
      const lead = mode === 'other lead' && count === 1 ? 12 : 16;
      const offset = count === 1 && mode === 'on time' ? 5 : 0;
      const display = { presentationTime: when - offset, expectedDisplayTime: when - offset + lead,
        presentedFrames: count === 1 && mode === 'skipped' ? 0 : count };
      await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    };
    // A picture was submitted three ms after its PTS. The next two
    // submissions each gained six ms. The next counter tick alone would
    // put the mask 17 ms ahead of the first submission's timeline.
    await submit(40, 100, 1);
    if (mode === 'new source') video.mediaKeys = {} as MediaKeys;
    if (mode === 'dropped') quality.droppedVideoFrames++;
    await submit(80, mode === 'recovered' ? 140 : 134, 2);
    await submit(120, 168, 3);
    paint.mockClear();
    quality.totalVideoFrames++;
    vi.advanceTimersByTime(35);
    video.currentTime = 0.146;
    tick();
    const hold = mode === 'early' || mode === 'due';
    expect(paint).toHaveBeenCalledTimes(hold ? 0 : 1);
    if (mode === 'due') {
      vi.advanceTimersByTime(1);
      video.currentTime = 0.147;
      tick();
      expect(paint).toHaveBeenCalledOnce();
    }
    await submit(160, 220, 4);
    expect(paint).toHaveBeenCalledOnce();
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it('releases the protected deadline once submissions regain a full refresh', async () => {
  vi.useFakeTimers();
  const { presenter, paint, video, quality, tick } = encryptedPlayback();
  for (const [i, submitted] of [100, 134, 168, 202].entries()) {
    vi.advanceTimersByTime(submitted - performance.now());
    video.currentTime = (submitted - 57) / 1000;
    quality.totalVideoFrames++;
    await presenter.present({ mediaTimeMs: (i + 1) * 40, rate: 1, discontinuity: 1,
      display: { presentationTime: submitted, expectedDisplayTime: submitted + 16, presentedFrames: i + 1 } }, video);
  }
  paint.mockClear();
  quality.totalVideoFrames++;
  vi.advanceTimersByTime(40);
  video.currentTime = 0.185;
  tick();
  expect(paint).toHaveBeenCalledOnce();
  presenter.reset();
});

it.each([
  { first: 305, tickAt: 7001.1, rows: [
    [6893.1, 12.7252, 309, 6893, 6909.6], [6947.1, 12.7791, 311, 6929, 6945.6],
    [6983.3, 12.8153, 311, 6965.2, 6981.7], [7036.7, 12.8687, 313, 7018.6, 7035],
  ] },
  { first: 305, tickAt: 7046.3, rows: [
    [6957.7, 12.7411, 283, 6940, 6956.5], [6993, 12.7765, 284, 6975.3, 6991.8],
    [7028.6, 12.8121, 285, 7010.6, 7027], [7063.8, 12.8473, 286, 7063.7, 7080.2],
  ] },
  { first: 245, tickAt: 6581.3, rows: [
    [6490.5, 10.2345, 137, 6472.4, 6489], [6526.5, 10.2705, 139, 6508.6, 6525.1],
    [6563.7, 10.3077, 139, 6545, 6561.6], [6617.1, 10.3611, 141, 6598.7, 6615.2],
  ] },
  { first: 170, tickAt: 3370.4, rows: [
    [3263, 7.094, 62, 3263, 3279.5], [3299, 7.130, 63, 3299, 3315.5],
    [3353, 7.184, 64, 3334.9, 3351.5], [3387.7, 7.2186, 65, 3387.6, 3404.1],
  ] },
] as const)('keeps the previous protected mask on the captured early tick at $tickAt ms', async ({ first, tickAt, rows }) => {
  const { presenter, paint, video, quality, clock, tick } = encryptedPlayback();
  clock.append(Uint8Array.from([...initFragment(), ...fragment(first * 1001, words(0, 6))]));
  let now = 0;
  const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    for (const [i, [time, position, count, presentationTime, expectedDisplayTime]] of rows.entries()) {
      if (i === 3) {
        // Replay the independent tick at the recorded paint time. Advance
        // the media clock at 1x from the last native callback.
        paint.mockClear();
        video.currentTime += (tickAt - now) / 1000;
        now = tickAt;
        quality.totalVideoFrames++;
        tick();
        expect(paint).not.toHaveBeenCalled();
      }
      now = time;
      video.currentTime = position;
      quality.totalVideoFrames = count;
      await presenter.present({ mediaTimeMs: (first + i) * 1001 / 24, rate: 1, discontinuity: 2,
        display: { presentationTime, expectedDisplayTime, presentedFrames: i + 1 } }, video);
    }
    expect(paint).toHaveBeenCalledOnce();
  } finally {
    timer.mockRestore();
    presenter.reset();
  }
});

it('waits for the scheduled refresh window after the protected count advances early', async () => {
  const { video, presenter, paint, quality, tick, show, callbacks, forbidden } = encryptedPlayback();
  await show(40, 1, 7);
  await show(80, 2, 7);
  paint.mockClear();
  expect(callbacks.size).toBe(1);
  quality.totalVideoFrames++;
  video.currentTime = 0.106;
  tick();
  expect(paint).not.toHaveBeenCalled();
  video.currentTime = 0.115;
  tick();
  expect(paint).toHaveBeenCalledOnce();
  await show(120, 3, 7);
  expect(paint).toHaveBeenCalledOnce();
  presenter.reset();
  expect(callbacks.size).toBe(0);
  expect(forbidden).not.toHaveBeenCalled();
});

it.each([
  [5.092, 10.884], [10.884, 17.175], [22.067, 20.059], [20.059, 17.15], [6, -4.91],
])('waits for the actual callback after scheduled clock offsets of %s and %s ms', async (first, second) => {
  const { video, quality, presenter, callbacks, paint, tick } = encryptedPlayback();
  const report = async (ms: number, offset: number, count: number) => {
    video.currentTime = (ms + offset) / 1000;
    quality.totalVideoFrames = count;
    const display = { presentationTime: 100, expectedDisplayTime: 106.9, presentedFrames: count };
    await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
  };
  await report(40, first, 1);
  await report(80, second, 2);
  expect(callbacks.size).toBe(0);
  paint.mockClear();
  quality.totalVideoFrames++;
  video.currentTime = 0.121;
  tick();
  expect(paint).not.toHaveBeenCalled();
  await report(120, 0, 3);
  expect(paint).toHaveBeenCalledOnce();
  await report(160, 1, 4);
  expect(callbacks.size).toBe(1);
  presenter.reset();
});

it.each(['pending', 'confirmed', 'drop', 'source', 'key', 'clock', 'new seek', 'eviction'])(
  'checks a scheduled protected callback again at pause (%s)', async reason => {
    vi.useFakeTimers();
    const { presenter, show, video, quality, clock, renderer, forbidden } = encryptedPlayback();
    await show(0, 0);
    await show(40, 1);
    video.currentTime = 0.062;
    const time = { mediaTimeMs: 80, discontinuity: 1 };
    const display = { presentationTime: performance.now(), expectedDisplayTime: performance.now() + 16,
      presentedFrames: 3 };
    const scheduled = presenter.present({ ...time, rate: 1, display }, video);
    video.paused = true;
    switch (reason) {
      case 'confirmed': quality.totalVideoFrames++; break;
      case 'drop': quality.droppedVideoFrames++; break;
      case 'source': Object.assign(video, { currentSrc: 'blob:other' }); break;
      case 'key': video.mediaKeys = {} as MediaKeys; break;
      case 'clock': video.currentTime = 0.081; break;
      case 'new seek': time.discontinuity++; break;
      case 'eviction': clock.remove(0.03, 0.07); break;
    }
    const redraw = () => presenter.present({ ...time, rate: 0 }, video);
    const paused = redraw();
    await vi.advanceTimersByTimeAsync(16);
    await Promise.all([scheduled, paused]);
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(reason === 'pending' ? 40 : 80);
    await redraw();
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(reason === 'pending' ? 40 : 80);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it('retains the indexed predecessor on pause with microsecond callback timestamps', async () => {
  vi.useFakeTimers();
  const { clock, video, presenter, renderer, quality } = encryptedPlayback();
  clock.append(Uint8Array.from([...initFragment(), ...fragment(260 * 1001, words(0, 20))]));
  quality.totalVideoFrames = 142;
  const display = { presentationTime: 0, expectedDisplayTime: 0, presentedFrames: 155 };
  video.currentTime = 10.926;
  await presenter.present({ mediaTimeMs: 10927.583, rate: 1, discontinuity: 1, display }, video);
  quality.totalVideoFrames++;
  video.currentTime = 10.950;
  await presenter.present({ mediaTimeMs: 10969.291, rate: 1, discontinuity: 1, display }, video);
  video.currentTime = 10.995;
  const time = { mediaTimeMs: 11011, discontinuity: 1 };
  const pending = presenter.present({ ...time, rate: 1, display: { ...display, expectedDisplayTime: 16 } }, video);
  video.paused = true;
  await vi.advanceTimersByTimeAsync(16);
  await pending;
  await presenter.present({ ...time, rate: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(10969.291667);
  presenter.reset();
});

it.each(['pair', 'far', 'regular', 'more', 'drop', 'old', 'missing', 'gap', 'late'])(
  'uses two compositor submissions to confirm a protected pair just ahead of the media clock (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, show, video, quality, clock, renderer, tick } = encryptedPlayback();
    await show(0, 0);
    await show(40, 1);
    video.currentTime = mode === 'far' ? 0.061 : 0.073;
    quality.totalVideoFrames = mode === 'more' ? 3 : mode === 'missing' ? 1 : 2;
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'gap') clock.remove(0.08, 0.12);
    vi.advanceTimersByTime(mode === 'late' ? 200 : 148);
    const display = { presentationTime: 148, expectedDisplayTime: mode === 'old' ? 202 : 164,
      presentedFrames: mode === 'regular' ? 2 : 3 };
    const prepared = await renderer.render.mock.results.at(-1)!.value;
    renderer.render.mockClear();
    paint.mockClear();
    await presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 1, display }, video);
    if (mode === 'pair') {
      expect(paint.mock.calls[0]![0]).toBe(prepared);
      expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBe(120);
      expect(paint).toHaveBeenCalledOnce();
      video.currentTime = 0.113;
      quality.totalVideoFrames++;
      vi.advanceTimersByTime(16);
      tick();
      expect(paint).toHaveBeenCalledTimes(2);
    } else {
      expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBe(120);
      expect(paint.mock.calls[0]![0]).not.toBe(prepared);
    }
    presenter.reset();
  },
);

async function protectedPair() {
  vi.useFakeTimers();
  const playback = encryptedPlayback();
  const { show, presenter, video, quality, paint, renderer } = playback;
  await show(0, 0);
  await show(40, 1);
  paint.mockClear();
  const announce = async (ms: number) => {
    video.currentTime = (ms - 20) / 1000;
    quality.totalVideoFrames++;
    const display = { presentationTime: performance.now(), expectedDisplayTime: performance.now() + 16,
      presentedFrames: quality.totalVideoFrames + 1 };
    await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(ms);
  };
  await announce(120);
  return { ...playback, announce };
}

it('presents both pictures in consecutive protected callback pairs', async () => {
  const { announce, quality, tick, paint, presenter, forbidden, callbacks } = await protectedPair();
  for (const ms of [120, 200, 280]) {
    if (ms > 120) await announce(ms);
    expect(paint).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15);
    quality.totalVideoFrames++;
    tick();
    expect(paint).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    tick();
    expect(paint).toHaveBeenCalledTimes(2);
    expect(callbacks.size).toBe(0);
    paint.mockClear();
    await vi.advanceTimersByTimeAsync(64);
  }
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['seek', 'pause', 'drop', 'source', 'key', 'pending', 'skip', 'remove', 'reset', 'stalled', 'error'])(
  'rejects the second protected picture on %s', async reason => {
    const { presenter, paint, tick, quality, video, clock, callbacks } = await protectedPair();
    expect(callbacks.size).toBe(1);
    await vi.advanceTimersByTimeAsync(reason === 'stalled' ? 126 : 16);
    if (reason !== 'pending') quality.totalVideoFrames++;
    switch (reason) {
      case 'seek': Object.assign(video, { seeking: true }); break;
      case 'pause': video.paused = true; break;
      case 'drop': quality.droppedVideoFrames++; break;
      case 'source': Object.assign(video, { currentSrc: 'blob:other' }); break;
      case 'key': video.mediaKeys = {} as MediaKeys; break;
      case 'skip': quality.totalVideoFrames++; break;
      case 'error': Object.assign(video, { error: {} }); break;
      case 'remove': clock.remove(0.1, 0.16); break;
      case 'reset': presenter.reset(); break;
    }
    tick();
    expect(paint).toHaveBeenCalledTimes(1);
    presenter.reset();
    expect(callbacks.size).toBe(0);
  },
);

it('keeps the confirmed protected picture when a scheduled callback skips a sample just before pause', async () => {
  const { clock, video, presenter, paint, renderer, quality, forbidden } = encryptedPlayback();
  clock.append(Uint8Array.from([...initFragment(), ...fragment(260 * 1001, words(0, 20))]));
  video.currentTime = 10.986298;
  quality.totalVideoFrames = 144;
  const display = { presentationTime: 8668.9, expectedDisplayTime: 8668.9, presentedFrames: 192 };
  await presenter.present({ mediaTimeMs: 10969.291, rate: 1, discontinuity: 1, display }, video);
  video.currentTime = 11.026716;
  quality.totalVideoFrames++;
  const ahead = { presentationTime: 8715.2, expectedDisplayTime: 8722.12, presentedFrames: 194 };
  const time = { mediaTimeMs: 11052.708, discontinuity: 1 };
  renderer.render.mockClear();
  await presenter.present({ ...time, rate: 1, display: ahead }, video);
  expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBe(11011);
  expect(paint).toHaveBeenCalledTimes(2);
  video.paused = true;
  await presenter.present({ ...time, rate: 0 }, video);
  await presenter.present({ ...time, rate: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(11011);
  presenter.seek();
  await presenter.present({ ...time, discontinuity: 2, rate: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(11052.708);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['source', 'keys', 'count', 'drops', 'position'])(
  'discards the corrected pause sample after a change in %s', async change => {
    const { presenter, show, video, quality, renderer } = encryptedPlayback();
    await show(40, 1);
    video.currentTime = 0.095;
    quality.totalVideoFrames = 2;
    const time = { mediaTimeMs: 120, discontinuity: 1 };
    const display = { presentationTime: 100, expectedDisplayTime: 107, presentedFrames: 3 };
    await presenter.present({ ...time, rate: 1, display }, video);
    video.paused = true;
    await presenter.present({ ...time, rate: 0 }, video);
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(80);
    if (change === 'source') Object.assign(video, { currentSrc: 'blob:other' });
    if (change === 'keys') Object.assign(video, { mediaKeys: {} as MediaKeys });
    if (change === 'count') quality.totalVideoFrames++;
    if (change === 'drops') quality.droppedVideoFrames++;
    if (change === 'position') video.currentTime = 0.121;
    await presenter.present({ ...time, rate: 0 }, video);
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(120);
    presenter.reset();
  },
);

it('preserves a real scheduled jump when the protected counter advanced twice', async () => {
  const { presenter, show, video, quality, renderer } = encryptedPlayback();
  await show(40, 1);
  video.currentTime = 0.095;
  quality.totalVideoFrames = 3;
  const display = { presentationTime: 100, expectedDisplayTime: 107, presentedFrames: 3 };
  renderer.render.mockClear();
  await presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 1, display }, video);
  expect(renderer.render.mock.calls[0]![0].mediaTimeMs).toBe(120);
  presenter.reset();
});

it('does not follow an unstable or far-future protected presentation window', async () => {
  const { presenter, show, callbacks } = encryptedPlayback();
  await show(0, 0, 7);
  await show(40, 1, 15);
  expect(callbacks.size).toBe(0);
  await show(80, 2, 21);
  await show(120, 3, 21);
  expect(callbacks.size).toBe(0);
  presenter.reset();
});

it('does not follow a scheduled presentation, a late count or a jump', async () => {
  const { show, callbacks, presenter } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1, 7);
  await show(80, 2);
  expect(callbacks.size).toBe(0);
  await show(120, 2);
  expect(callbacks.size).toBe(0);
  await show(160, 4, 0, 2);
  expect(callbacks.size).toBe(0);
  presenter.reset();
});

it.each(['on time', 'old', 'missing', 'jump', 'drop', 'ahead', 'stalled', 'two ticks', 'counter only'])(
  'checks a second clock before following duplicate protected counts (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, tick, forbidden } = encryptedPlayback();
    const report = async (ms: number, clock: number, due: number, index: number) => {
      video.currentTime = clock / 1000;
      const display = { presentationTime: due - 16, expectedDisplayTime: due, presentedFrames: index };
      await presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1, display }, video);
    };
    vi.advanceTimersByTime(101);
    quality.totalVideoFrames = 7;
    await report(40, 43, 100, 5);
    vi.advanceTimersByTime(mode === 'old' ? 50 : 35);
    if (mode === 'drop') quality.droppedVideoFrames++;
    await report(80, mode === 'ahead' ? 84 : mode === 'stalled' ? 43 : 78, 135, mode === 'jump' ? 7 : 6);
    paint.mockClear();
    if (mode !== 'missing') quality.totalVideoFrames += mode === 'two ticks' ? 2 : 1;
    vi.advanceTimersByTime(17);
    video.currentTime = 0.095;
    tick();
    expect(paint).not.toHaveBeenCalled();
    vi.advanceTimersByTime(17);
    if (mode !== 'counter only') video.currentTime = 0.112;
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'on time' ? 1 : 0);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['single', 'early', 'expired', 'before', 'jump', 'drop', 'unchanged', 'backwards', 'advanced',
  'scheduled', 'gap', 'seek', 'paused', 'keys', 'evicted', 'late', 'batch', 'short', 'reset'])(
  'checks the next protected tick after a scheduled picture becomes due (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, video, quality, clock, paint, tick, forbidden } = encryptedPlayback();
    vi.advanceTimersByTime(100);
    quality.totalVideoFrames = 20;
    video.currentTime = 0.055;
    await presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 1,
      display: { presentationTime: 100, expectedDisplayTime: 116, presentedFrames: 30 } }, video);
    vi.advanceTimersByTime(72);
    video.currentTime = mode === 'short' ? 0.121 : 0.133;
    quality.totalVideoFrames += mode === 'batch' ? 3 : 2;
    const due = mode === 'late' ? 150 : 172;
    await presenter.present({ mediaTimeMs: 120, rate: 1, discontinuity: 1,
      display: { presentationTime: due, expectedDisplayTime: mode === 'scheduled' ? 188 : due,
        presentedFrames: mode === 'gap' ? 32 : 31 } }, video);
    paint.mockClear();
    if (mode === 'before') {
      quality.totalVideoFrames++;
      tick();
    }
    vi.advanceTimersByTime(mode === 'early' ? 12 : mode === 'expired' ? 45 : 32);
    if (!['unchanged', 'before'].includes(mode)) quality.totalVideoFrames += mode === 'jump' ? 2 : 1;
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'backwards') video.currentTime = 0.130;
    if (mode === 'advanced') video.currentTime = 0.140;
    if (mode === 'paused') video.paused = true;
    if (mode === 'seek') Object.assign(video, { seeking: true });
    if (mode === 'keys') video.mediaKeys = {} as MediaKeys;
    if (mode === 'evicted') clock.remove(0.15, 0.3);
    if (mode === 'reset') presenter.reset();
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'single' ? 1 : 0);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['confirmed', 'unchanged', 'jump', 'drop', 'clock', 'stalled', 'backwards', 'early', 'paused', 'rate',
  'seek', 'keys', 'url', 'evicted', 'buffering', 'reset', 'gap', 'different lead', 'unstable', 'batch', 'short', 'scheduled', 'due', 'late clock'])(
  'uses the measured protected submission lead only on a stable clock (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, video, quality, clock, callbacks, paint, tick, forbidden } = encryptedPlayback();
    // Five adjacent submissions, including a double tick followed by
    // the same count. The playback clock advances with elapsed time.
    for (const [i, received] of [101, 137, 173, 227, 263].entries()) {
      if (mode === 'short' && i === 0) continue;
      vi.advanceTimersByTime(received - performance.now());
      const mediaTimeMs = (i + 1) * 40;
      video.currentTime = (received - (mode === 'late clock' ? 58 : 59) + (i === 1 && mode === 'unstable' ? 3 : 0)) / 1000;
      quality.totalVideoFrames = i === 1 && mode === 'batch' ? 12 : [7, 8, 9, 11, 11][i]!;
      const scheduled = (mode === 'scheduled' && i === 4) || (mode === 'due' && i === 3);
      const display = {
        presentationTime: scheduled ? received : received - 18,
        expectedDisplayTime: scheduled
          ? received + 16 : received - (i === 1 && mode === 'different lead' ? 6 : 2),
        presentedFrames: i + (mode === 'gap' && i > 1 ? 2 : 1),
      };
      await presenter.present({ mediaTimeMs, rate: 1, discontinuity: 1, display }, video);
    }
    paint.mockClear();
    if (mode === 'stalled' || mode === 'backwards') {
      vi.advanceTimersByTime(3);
      if (mode === 'backwards') video.currentTime = 0.202;
      tick();
    }
    vi.advanceTimersByTime((mode === 'early' ? 278 : mode === 'clock' ? 284 : mode === 'late clock' ? 279 : 280) - performance.now());
    video.currentTime = mode === 'early' ? 0.219 : 0.221;
    if (mode !== 'unchanged') quality.totalVideoFrames += mode === 'jump' ? 2 : 1;
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'paused') video.paused = true;
    if (mode === 'rate') video.playbackRate = 2;
    if (mode === 'seek') Object.assign(video, { seeking: true });
    if (mode === 'keys') video.mediaKeys = {} as MediaKeys;
    if (mode === 'url') Object.assign(video, { currentSrc: 'blob:other' });
    if (mode === 'evicted') clock.remove(0.23, 0.3);
    if (mode === 'buffering') video.readyState = 2;
    if (mode === 'reset') presenter.reset();
    tick();
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
    expect(callbacks.size).toBe(0);
  },
);

it('keeps painting a long protected cue during sustained backpressure', async () => {
  const { presenter, show, renderer, paint, forbidden } = encryptedPlayback();
  await show(0, 0);
  paint.mockClear();
  const cue = { token: 1, generation: 1, kind: 'frame', images: [], waitingLines: 0, nextChangeAtMs: 120 } as const;
  renderer.render.mockResolvedValueOnce(cue);
  await Promise.all([show(40, 1), show(80, 2)]);
  expect(paint.mock.calls[0]![0]).toBe(cue);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('reuses a protected prediction that finishes with its callback already waiting', async () => {
  const { presenter, show, renderer, paint, forbidden } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1);
  paint.mockClear();
  renderer.render.mockClear();
  await Promise.all([show(80, 2), show(120, 3)]);
  expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([120, 160]);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(paint.mock.calls[1]![0]).toBe(await renderer.render.mock.results[0]!.value);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('skips the expired cue and the replaced callback before painting the latest one', async () => {
  const { presenter, show, renderer, paint, forbidden } = encryptedPlayback();
  await show(0, 0);
  paint.mockClear();
  renderer.render.mockClear();
  const cue = { token: 1, generation: 1, kind: 'frame', images: [], waitingLines: 0, nextChangeAtMs: 120 } as const;
  renderer.render.mockResolvedValueOnce(cue);
  await Promise.all([show(40, 1), show(80, 2), show(120, 3)]);
  expect(presenter.queueStats()).toEqual({ queued: 2, replaced: 1 });
  expect(paint).toHaveBeenCalledOnce();
  expect(paint.mock.calls[0]![0]).not.toBe(cue);
  expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([40, 120, 160]);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('clears a finished cue during a gap even when callbacks keep arriving', async () => {
  const { presenter, show, renderer, paint, forbidden } = encryptedPlayback();
  renderer.render.mockResolvedValueOnce({ token: 1, generation: 1, kind: 'frame',
    images: [], waitingLines: 0, nextChangeAtMs: 40 });
  await show(0, 0);
  paint.mockClear();
  const gap = { token: 1, generation: 1, kind: 'empty', nextChangeAtMs: null } as const;
  renderer.render.mockResolvedValueOnce(gap);
  await Promise.all([show(40, 1), show(80, 2)]);
  expect(paint.mock.calls[0]![0]).toBe(gap);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('keeps the encrypted VFR clock on a callback queued behind a slow worker', async () => {
  const { presenter, show, video, quality, clock, renderer, paint, forbidden } = encryptedPlayback();
  clock.append(Uint8Array.from(fragment(0, words(0x100, 6, 40, 40, 40, 60, 20, 40))));
  await show(0, 0);
  paint.mockClear();
  renderer.render.mockClear();
  const slow = show(40, 1);
  // The decoder has already displayed PTS 120 when the 40 ms mask arrives.
  const newer = show(120, 3);
  await Promise.all([slow, newer]);
  expect(presenter.queueStats().queued).toBe(1);
  expect(paint).toHaveBeenCalledOnce();
  expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([40, 120, 180]);
  expect(paint.mock.calls[0]![0]).toBe(await renderer.render.mock.results[1]!.value);
  expect(mediaSourceSample(video, 120, true)).toBe(180);
  expect(quality.totalVideoFrames).toBe(3);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('does not lose counter tracking behind a slow protected render', async () => {
  const { presenter, paint, video, quality, tick, show, callbacks, forbidden } = encryptedPlayback();
  await show(0, 0);
  paint.mockClear();
  await Promise.all([show(40, 1), show(80, 2)]);
  expect(paint).toHaveBeenCalledOnce();
  expect(callbacks.size).toBe(1);
  video.currentTime = 0.116;
  quality.totalVideoFrames++;
  tick();
  expect(paint).toHaveBeenCalledTimes(2);
  await show(120, 3);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
  expect(callbacks.size).toBe(0);
});

it.each(['swap', 'detach', 'source', 'error', 'seek', 'pause'])(
  'discards both pending protected masks after %s', async mode => {
    const { presenter, paint, video, show, forbidden, callbacks } = encryptedPlayback();
    await show(0, 0);
    paint.mockClear();
    const first = show(40, 1);
    const queued = show(80, 2);
    switch (mode) {
      case 'swap': video.mediaKeys = {} as MediaKeys; break;
      case 'detach': Object.assign(video, { mediaKeys: null }); break;
      case 'source': Object.assign(video, { currentSrc: 'blob:other' }); break;
      case 'error': Object.assign(video, { error: {} }); break;
      case 'seek': Object.assign(video, { seeking: true }); break;
      case 'pause': video.paused = true; break;
    }
    await Promise.all([first, queued]);
    expect(paint).not.toHaveBeenCalled();
    expect(callbacks.size).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it('retires a scheduled protected mask if a newer callback arrives during the wait', async () => {
  vi.useFakeTimers();
  const { show, presenter, video, paint, renderer, forbidden } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1);
  paint.mockClear();
  renderer.render.mockClear();
  video.currentTime = 0.075;
  const display = { presentationTime: 0, expectedDisplayTime: 7, presentedFrames: 3 };
  const pending = presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 1, display }, video);
  expect(vi.getTimerCount()).toBe(1);
  const latest = show(120, 3);
  expect(vi.getTimerCount()).toBe(0);
  await Promise.all([pending, latest]);
  expect(paint).toHaveBeenCalledOnce();
  expect(renderer.render.mock.calls.map(args => args[0].mediaTimeMs)).toEqual([120, 160]);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it.each(['confirmed', 'unchanged', 'jump', 'drop', 'unknown', 'early', 'paused', 'rate', 'seek', 'keys',
  'url', 'evicted', 'stalled', 'backwards', 'past', 'buffering', 'reset'])(
  'checks the imminent protected refresh before the display timer (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, show, video, paint, callbacks, quality, clock, forbidden, tick } = encryptedPlayback();
    await show(0, 0);
    await show(40, 1);
    paint.mockClear();
    vi.advanceTimersByTime(40);
    video.currentTime = mode === 'stalled' ? 0.04 : 0.064;
    const display = { presentationTime: 40, expectedDisplayTime: 56.7, presentedFrames: 2 };
    const pending = presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 1, display }, video);
    tick();
    await Promise.resolve();
    expect(paint).not.toHaveBeenCalled();
    if (mode === 'drop') quality.droppedVideoFrames++;
    if (mode === 'unknown') quality.droppedVideoFrames = -1;
    if (mode !== 'unchanged') quality.totalVideoFrames += mode === 'jump' ? 2 : 1;
    if (mode === 'paused') video.paused = true;
    if (mode === 'seek') Object.assign(video, { seeking: true });
    if (mode === 'rate') video.playbackRate = 2;
    if (mode === 'keys') video.mediaKeys = {} as MediaKeys;
    if (mode === 'url') Object.assign(video, { currentSrc: 'blob:other' });
    if (mode === 'evicted') clock.remove(0.08, 0.12);
    if (mode === 'backwards') video.currentTime = 0.06;
    if (mode === 'past') video.currentTime = 0.12;
    if (mode === 'buffering') video.readyState = 2;
    if (mode === 'reset') presenter.reset();
    vi.advanceTimersByTime(mode === 'early' ? 14 : 15);
    tick();
    await Promise.resolve();
    expect(paint).toHaveBeenCalledTimes(mode === 'confirmed' ? 1 : 0);
    await vi.advanceTimersByTimeAsync(4);
    await pending;
    if (mode === 'confirmed' || mode === 'unchanged' || mode === 'early') expect(paint).toHaveBeenCalledOnce();
    expect(callbacks.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it.each(['confirmed', 'tick later', 'clock paused', 'late', 'slow', 'past', 'skip', 'different lead', 'unknown',
  'too early', 'early clock', 'jump'])(
  'checks a scheduled protected callback against the preceding playback clock (%s)', async mode => {
    vi.useFakeTimers();
    const { presenter, paint, video, quality, tick, forbidden } = encryptedPlayback();
    if (mode === 'unknown') quality.droppedVideoFrames = -1;
    const submit = (ms: number, time: number, lead: number, count: number) =>
      presenter.present({ mediaTimeMs: ms, rate: 1, discontinuity: 1,
        display: { presentationTime: time, expectedDisplayTime: time + lead, presentedFrames: count } }, video);
    video.currentTime = 0;
    await submit(0, 0, 16, 1);
    vi.advanceTimersByTime(54);
    video.currentTime = 0.045;
    quality.totalVideoFrames++;
    await submit(40, mode === 'slow' ? 18 : 36, 16, 2);
    paint.mockClear();
    const advance = mode === 'too early' ? 8 : 18;
    vi.advanceTimersByTime(advance);
    const now = performance.now();
    video.currentTime += (mode === 'clock paused' ? 0 : mode === 'early clock' ? 12 :
      mode === 'jump' ? 24 : advance) / 1000;
    const submitted = mode === 'late' ? now - 4 : mode === 'past' ? now - 2 : now;
    const pending = submit(80, submitted, mode === 'different lead' ? 12 : 16, mode === 'skip' ? 4 : 3);
    const immediate = mode === 'confirmed' || mode === 'tick later';
    expect(paint).toHaveBeenCalledTimes(immediate ? 1 : 0);
    if (mode === 'tick later') {
      await pending;
      quality.totalVideoFrames++;
      video.currentTime = 0.105;
      tick();
      expect(paint).toHaveBeenCalledOnce();
    }
    await vi.advanceTimersByTimeAsync(20);
    await pending;
    expect(paint).toHaveBeenCalledOnce();
    expect(forbidden).not.toHaveBeenCalled();
    presenter.reset();
  },
);

it('waits for the imminent display when a scheduled protected callback precedes both clocks', async () => {
  vi.useFakeTimers();
  const { show, presenter, video, paint, callbacks } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1);
  paint.mockClear();
  video.currentTime = 0.075;
  const display = { presentationTime: performance.now(), expectedDisplayTime: performance.now() + 7, presentedFrames: 3 };
  const result = presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 1, display }, video);
  expect(paint).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(6);
  expect(paint).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(paint).toHaveBeenCalledTimes(1);
  expect(callbacks.size).toBe(0);
  presenter.reset();
});

it('cancels the protected display wait during a seek and retires the timer', async () => {
  vi.useFakeTimers();
  const { show, presenter, video, paint } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1);
  paint.mockClear();
  video.currentTime = 0.075;
  const display = { presentationTime: performance.now(), expectedDisplayTime: performance.now() + 7, presentedFrames: 3 };
  const result = presenter.present({ mediaTimeMs: 80, rate: 1, discontinuity: 1, display }, video);
  expect(vi.getTimerCount()).toBe(1);
  presenter.seek();
  expect(vi.getTimerCount()).toBe(0);
  await result;
  expect(paint).not.toHaveBeenCalled();
});

it('prepares the next indexed mask straight after a missed protected callback', async () => {
  const { show, presenter, paint, renderer, forbidden } = encryptedPlayback();
  await show(0, 0);
  await show(40, 1);
  paint.mockClear();
  renderer.render.mockClear();
  // No notification at 80 ms. The next mask belongs at 160, not 200 ms.
  await show(120, 3);
  expect(paint).toHaveBeenCalledOnce();
  expect(renderer.render).toHaveBeenNthCalledWith(1, { mediaTimeMs: 120, rate: 1, discontinuity: 1 }, true);
  expect(renderer.render).toHaveBeenNthCalledWith(2, { mediaTimeMs: 160, rate: 1, discontinuity: 1 });
  await show(160, 4);
  expect(paint).toHaveBeenCalledTimes(2);
  expect(forbidden).not.toHaveBeenCalled();
  presenter.reset();
});

it('does not predict across an irregular protected frame interval', async () => {
  const { clock, show, callbacks, presenter } = encryptedPlayback();
  clock.append(Uint8Array.from(fragment(0, words(0x100, 4, 40, 40, 55, 40))));
  await show(0, 0);
  await show(40, 1);
  await show(80, 2);
  expect(callbacks.size).toBe(0);
  presenter.reset();
});

it('does not reintroduce a rejected encrypted batch timestamp on a paused overlay redraw', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = Object.assign(fragmentedVideo(), { mediaKeys: {} as MediaKeys, paused: false, currentTime: 12.935585 });
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(), ...fragment(300 * 1001, words(0, 30))]));
  const display = { presentationTime: 7852, expectedDisplayTime: 7852, presentedFrames: 310 };
  const time = { mediaTimeMs: 319 * 1001 / 24, rate: 1, discontinuity: 11 };
  await presenter.present({ ...time, display }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(310 * 1001 / 24);
  video.paused = true;
  await presenter.present({ ...time, rate: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(310 * 1001 / 24);
  await presenter.present({ ...time, rate: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(310 * 1001 / 24);
  presenter.seek();
  await presenter.present({ ...time, rate: 0, discontinuity: 12 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(319 * 1001 / 24);
  presenter.reset();
});

it('uses the buffered sample when protected video reports a future batch during playback', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = Object.assign(fragmentedVideo(), { mediaKeys: {} as MediaKeys, paused: false, currentTime: 9.477 });
  const forbidden = vi.fn();
  vi.stubGlobal('VideoFrame', forbidden);
  const clock = FramePresenter.mediaSource(video);
  clock.append(Uint8Array.from([...initFragment(), ...fragment(226 * 1001, words(0, 20))]));
  const display = { presentationTime: 5616, expectedDisplayTime: 5616, presentedFrames: 120 };
  const time = { mediaTimeMs: 236 * 1001 / 24, rate: 1, discontinuity: 1, display };
  await presenter.present(time, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(227 * 1001 / 24);
  // A normal callback can legitimately precede the clock by a refresh.
  video.currentTime = 9.50;
  await presenter.present({ ...time, mediaTimeMs: 228 * 1001 / 24 }, video);
  expect(renderer.render.mock.calls.at(-2)![0].mediaTimeMs).toBeCloseTo(228 * 1001 / 24);
  // A pause or a range without timing metadata still uses the callback.
  await presenter.present({ ...time, rate: 0 }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(time.mediaTimeMs);
  await presenter.present({ ...time, display: { ...display, expectedDisplayTime: 6016 } }, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(time.mediaTimeMs);
  presenter.reset();
  clock.remove(9, 11);
  await presenter.present(time, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(time.mediaTimeMs);
  expect(forbidden).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  presenter.reset();
});

it('never carries an old fragment across a gap, eviction, replacement or detached source', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = fragmentedVideo();
  const clock = FramePresenter.mediaSource(video);
  const paused = async (ms: number) => {
    video.currentTime = ms / 1000;
    await presenter.present({ mediaTimeMs: ms, rate: 0, discontinuity: 1 }, video);
    return renderer.render.mock.calls.at(-1)![0].mediaTimeMs;
  };
  clock.append(Uint8Array.from(initFragment(1000)));
  clock.append(Uint8Array.from(fragment(100, words(0x100, 2, 20, 40))));
  clock.append(Uint8Array.from(fragment(800, words(0x100, 1, 30))));
  expect(await paused(157)).toBe(120);
  expect(await paused(160)).toBe(160);
  expect(await paused(808)).toBe(800);
  clock.remove(0.1, 0.16);
  expect(await paused(157)).toBe(157);
  expect(await paused(809)).toBe(800);
  clock.append(Uint8Array.from(fragment(800, words(0x100, 2, 10, 20))));
  expect(await paused(815)).toBe(810);
  const newer = FramePresenter.mediaSource(video);
  newer.append(Uint8Array.from([...initFragment(1000), ...fragment(800, words(0x100, 1, 30))]));
  clock.dispose();
  expect(await paused(815)).toBe(800);
  Object.assign(video, { currentSrc: 'blob:two' });
  expect(await paused(816)).toBe(816);
  presenter.reset();
});

it('ignores malformed fragment timing without retaining stale PTS or blocking playback', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = fragmentedVideo();
  const clock = FramePresenter.mediaSource(video);
  for (const bad of [fragment(0, words(0, 0xffffffff)), fragment(0, words(0x100, 5, 1)), [1, 2]]) {
    clock.append(Uint8Array.from([...initFragment(), ...fragment(119 * 1001)]));
    clock.append(Uint8Array.from(bad));
    await presenter.present({ mediaTimeMs: 5000, rate: 0, discontinuity: 1 }, video);
    expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(5000);
  }
  presenter.reset();
});

it('keeps buffered samples on rendition change and detaches the clock on emptied', async () => {
  const { presenter, renderer } = untaggedVideo();
  const video = fragmentedVideo();
  const clock = FramePresenter.mediaSource(video);
  const paused = { mediaTimeMs: 5000, rate: 0, discontinuity: 1 };
  clock.append(Uint8Array.from([...initFragment(), ...fragment(119 * 1001)]));
  clock.append(Uint8Array.from([...initFragment(1000), ...fragment(7000, words(0x100, 1, 40))]));
  await presenter.present(paused, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBeCloseTo(119 * 1001 / 24);
  video.dispatchEvent(new Event('emptied'));
  clock.append(Uint8Array.from([...initFragment(), ...fragment(119 * 1001)]));
  await presenter.present(paused, video);
  expect(renderer.render.mock.calls.at(-1)![0].mediaTimeMs).toBe(5000);
  presenter.reset();
});
