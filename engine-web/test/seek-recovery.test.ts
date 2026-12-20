import { afterEach, expect, it, vi } from 'vitest';
import { words, box } from './mp4-fixture.ts';
import { avcTrack, seekPlan } from '../src/mp4-avc.js';
import { SeekRecovery } from '../src/seek-recovery.js';
import { FramePresenter } from '../src/presenter.js';
import type { TrackRenderer } from '../src/contract.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function samples(mode = '') {
  const entry = Array<number>(78).fill(0);
  entry[7] = 1;
  entry.splice(24, 4, ...words(((mode === 'large' ? 3840 : 1920) << 16) | 1080));
  const avc = box(mode === 'encrypted' ? 'encv' : 'avc1', entry,
    box('avcC', [1, 100, 0, 40, 255, 225, 0]), mode === 'protected' ? box('sinf') : []);
  return [
    ...box('stsd', words(0, 1), avc),
    ...box('stts', words(0, 1, 4, 40)),
    ...box('ctts', words(0, 4, 1, 80, 1, 120, 1, 40, 1, 80)),
    ...box('stsz', words(0, 0, 4, 2, 3, 4, 5)),
    ...box('stsc', words(0, 1, 1, 2, mode === 'description' ? 2 : 1)),
    ...box('stss', words(0, 1, mode === 'sync' ? 5 : 1)),
    ...(mode === 'wide' ? box('co64', words(0, 2, 1, 1000, 1, 1010))
      : box('stco', words(0, 2, 1000, mode === 'overlap' ? 1004 : mode === 'sparse' ? 600000 : 1010))),
  ];
}

const times = Float64Array.of(80, 160, 120, 200);
const sorted = times.slice().sort();
const track = (mode = '') => avcTrack(new DataView(Uint8Array.from(samples(mode)).buffer), times);

it.each(['', 'wide'])('uses decode offsets and presentation order independently (%s)', mode => {
  const plan = seekPlan(track(mode)!, sorted, 0)!;
  expect(plan.config.codec).toBe('avc1.640028');
  expect(plan.start).toBe(1000 + (mode ? 2 ** 32 : 0));
  expect(plan.length).toBe(19);
  expect(plan.anchor).toBe(80000);
  expect(plan.targets).toEqual([120000, 160000, 200000]);
  expect(plan.packets.map(p => [p.at, p.offset, p.length, p.key])).toEqual([
    [80000, 0, 2, true], [160000, 2, 3, false], [120000, 10, 4, false], [200000, 14, 5, false],
  ]);
});

it.each(['large', 'encrypted', 'protected', 'description', 'overlap', 'sync'])(
  'declines unsupported or malformed %s samples', mode => expect(track(mode)).toBeUndefined());

it('bounds reads and rejects uncertain sample order', () => {
  const bytes = Uint8Array.from(samples());
  expect(avcTrack(new DataView(bytes.buffer, 0, bytes.length - 1), times)).toBeUndefined();
  expect(seekPlan(track('sparse')!, sorted, 0)).toBeUndefined();
  expect(seekPlan(track()!, Float64Array.of(80, 80, 160), 0)).toBeUndefined();
  expect(seekPlan(track()!, sorted, -1)).toBeUndefined();
  expect(seekPlan(track()!, sorted, 3)).toBeUndefined();
});

it('stops at the next variable-rate boundary, eight pictures, or 64 input packets', () => {
  const pts = Float64Array.from({ length: 80 }, (_, i) => i * 20);
  const input = { ...track()!, times: pts, offsets: pts, size: () => 4 };
  const plan = seekPlan(input, pts, 1)!;
  expect(plan.targets).toHaveLength(8);
  expect(plan.until).toBe(200000);
  expect(seekPlan(input, pts, 63)).toBeUndefined();
  input.keys = Uint32Array.of(0, 60);
  expect(seekPlan(input, pts, 63)!.start).toBe(1200);
});

function packet(timestamp: number, transfer = 'bt709') {
  return { timestamp, format: 'I420', displayWidth: 1920, displayHeight: 1080,
    colorSpace: { transfer }, close: vi.fn() } as unknown as VideoFrame;
}

function expectReleased(frames: Map<number, VideoFrame>) {
  for (const frame of frames.values()) expect(frame.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
}

function setup(mode = '') {
  vi.useFakeTimers();
  vi.stubGlobal('location', { origin: 'https://media.test' });
  vi.stubGlobal('navigator', { deviceMemory: 8, hardwareConcurrency: 8 });
  const mdia = box('mdia', box('mdhd', words(0, 0, 0, 1000, 240)),
    box('hdlr', words(0, 0, 0x76696465)), box('minf', box('stbl', samples())));
  const file = [...box('ftyp', words(0, 0)), ...box('moov', box('trak', mdia))];
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const data = (init.headers as Record<string, string>).Range === 'bytes=1000-1018';
    const bytes = data ? Array.from({ length: 19 }, (_, i) => i) : file;
    if (data && mode === 'pending') return new Promise<Response>((_, reject) =>
      init.signal!.addEventListener('abort', () => reject(Error('cancelled'))));
    const start = data ? (mode === 'wrong' ? 1100 : 1000) : 0;
    return new Response(Uint8Array.from(bytes), { status: data && mode === 'full' ? 200 : 206, headers: {
      'cache-control': mode === 'private' ? 'no-store' : 'private',
      'content-length': String(bytes.length),
      'content-range': 'bytes ' + start + '-' + (start + bytes.length - 1) + '/2000',
    } });
  });
  vi.stubGlobal('fetch', request);
  const frames = new Map<number, VideoFrame>();
  const closed = vi.fn();
  vi.stubGlobal('EncodedVideoChunk', class {
    constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
  });
  vi.stubGlobal('VideoDecoder', class {
    constructor(private init: VideoDecoderInit) {}
    configure() { if (mode === 'unsupported') throw Error('unsupported'); }
    decode(chunk: EncodedVideoChunk) {
      const frame = packet(chunk.timestamp, mode === 'hdr' ? 'pq' : 'bt709');
      frames.set(chunk.timestamp, frame);
      if (mode === 'late') setTimeout(() => this.init.output(frame), 4);
      else this.init.output(frame);
    }
    async flush() {
      if (mode === 'late') await new Promise(resolve => setTimeout(resolve, 5));
    }
    close = closed;
  });
  const video = Object.assign(new EventTarget(), {
    currentSrc: 'https://media.test/clip.mp4', currentTime: 0.09, videoWidth: 1920, videoHeight: 1080,
    playbackRate: 1, readyState: 4, paused: false, seeking: false, getVideoPlaybackQuality: () => ({ totalVideoFrames: 5 }),
  }) as unknown as HTMLVideoElement;
  return { video, request, frames, closed };
}

it('uses only the immediate due successor and releases every unclaimed picture', async () => {
  const { video, request, frames, closed } = setup();
  const recovery = SeekRecovery.start(video, () => 80, vi.fn())!;
  await vi.advanceTimersByTimeAsync(1);
  expect(request.mock.calls[1]?.[1]).toMatchObject({
    mode: 'same-origin', redirect: 'error', headers: { Range: 'bytes=1000-1018' },
  });
  const primary = packet(80000);
  expect(recovery.select(primary, 80)).toBe(primary);
  video.currentTime = 0.121;
  const native = packet(119999);
  expect(recovery.select(native, 80)).toBe(native);
  expect(recovery.select(primary, 85)).toBe(primary);
  expect(primary.close).not.toHaveBeenCalled();
  expect(recovery.select(primary, 79.999)).toBe(frames.get(120000));
  expect(primary.close).toHaveBeenCalledOnce();
  expect(recovery.stale(120, 80)).toBe(true);
  expect(recovery.stale(120, 120.001)).toBe(true);
  expect(recovery.stale(120, 160)).toBe(false);
  video.currentTime = 0.201;
  expect(recovery.select(native, 120)).toBe(native);
  await vi.advanceTimersByTimeAsync(350);
  expect(closed).toHaveBeenCalledOnce();
  for (const [at, frame] of frames) expect(frame.close).toHaveBeenCalledTimes(at === 120000 ? 0 : 1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['private', 'normal'])('reuses compressed bytes only on the same cacheable track (%s)', async mode => {
  const { video, request } = setup(mode);
  const seek = async () => {
    const recovery = SeekRecovery.start(video, () => 80, vi.fn())!;
    await vi.advanceTimersByTimeAsync(1);
    recovery.close();
  };
  await seek();
  await seek();
  const calls = mode === 'private' ? 3 : 2;
  expect(request).toHaveBeenCalledTimes(calls);
  video.dispatchEvent(new Event('emptied'));
  await seek();
  expect(request).toHaveBeenCalledTimes(calls + 2);
});

it('fills a jump to an early native successor only while both pictures are available', async () => {
  const { video, frames } = setup();
  const recovery = SeekRecovery.start(video, () => 80, vi.fn())!;
  await vi.advanceTimersByTimeAsync(1);
  const ahead = packet(160000);
  video.currentTime = 0.137;
  const unrelated = packet(200000);
  expect(recovery.select(unrelated, 80)).toBe(unrelated);
  expect(recovery.select(ahead, 80)).toBe(frames.get(120000));
  expect(ahead.close).toHaveBeenCalledOnce();
  video.currentTime = 0.16;
  expect(recovery.select(unrelated, 120)).toBe(frames.get(160000));
  video.currentTime = 0.2;
  const due = packet(200000);
  expect(recovery.select(due, 160)).toBe(due);
  recovery.close();
});

it.each(['wrong', 'full', 'unsupported', 'hdr'])('keeps native playback on %s response', async mode => {
  const { video, frames } = setup(mode);
  const poll = vi.fn();
  const recovery = SeekRecovery.start(video, () => 80, poll)!;
  await vi.advanceTimersByTimeAsync(1);
  video.currentTime = 0.12;
  const primary = packet(80000);
  expect(recovery.select(primary, 80)).toBe(primary);
  await vi.advanceTimersByTimeAsync(350);
  expect(poll).not.toHaveBeenCalled();
  for (const frame of frames.values()) expect(frame.close).toHaveBeenCalledOnce();
});

it.each(['pause', 'ratechange', 'encrypted', 'error'])('discards all queued pictures on %s', async event => {
  const { video, frames } = setup();
  const poll = vi.fn();
  const recovery = SeekRecovery.start(video, () => 80, poll)!;
  await vi.advanceTimersByTimeAsync(1);
  video.dispatchEvent(new Event(event));
  video.currentTime = 0.121;
  const primary = packet(80000);
  expect(recovery.select(primary, 80)).toBe(primary);
  expect(poll).not.toHaveBeenCalled();
  expect(frames.size).toBe(4);
  expectReleased(frames);
});

it('cancels the outstanding sample request when the source changes', async () => {
  const { video, request, frames } = setup('pending');
  SeekRecovery.start(video, () => 80, vi.fn());
  await vi.advanceTimersByTimeAsync(1);
  const signal = request.mock.calls[1]![1].signal!;
  expect(signal.aborted).toBe(false);
  video.dispatchEvent(new Event('emptied'));
  expect(signal.aborted).toBe(true);
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('avoids reading protected, foreign, paused, mobile and low-resource video', () => {
  const { video, request } = setup();
  for (const changes of [{ mediaKeys: {} }, { srcObject: {} }, { paused: true }, { playbackRate: 2 },
    { currentSrc: 'https://other.test/x' }, { currentSrc: 'blob:https://media.test/x' }, { videoWidth: 3840 }])
    expect(SeekRecovery.start(Object.assign(new EventTarget(), { ...video }, changes) as HTMLVideoElement,
      vi.fn(), vi.fn())).toBeUndefined();
  for (const changes of [{ deviceMemory: 4 }, { hardwareConcurrency: 2 }, { connection: { saveData: true } },
    { userAgentData: { mobile: true } }]) {
    vi.stubGlobal('navigator', { deviceMemory: 8, hardwareConcurrency: 8, ...changes });
    expect(SeekRecovery.start(video, vi.fn(), vi.fn())).toBeUndefined();
  }
  expect(request).not.toHaveBeenCalled();
});

async function preview(first = 80000, clock = 0.09, waitForIndex = false, mode = '') {
  const { video, frames } = setup(mode);
  let stamp = 200000;
  vi.stubGlobal('VideoFrame', class {
    constructor() { return packet(stamp); }
  });
  const stats = () => ({ token: 1, generation: 1 });
  const render = vi.fn<TrackRenderer['render']>(async () => ({ ...stats(), kind: 'empty', nextChangeAtMs: null }));
  const shown: number[] = [];
  const presenter = new FramePresenter({ stats, render } as unknown as TrackRenderer,
    (_, frame) => { if (frame) shown.push(frame.timestamp); });
  video.currentTime = 0.2;
  await presenter.present({ mediaTimeMs: 200, discontinuity: 0, rate: 1 }, video);
  Object.assign(video, { seeking: true, currentTime: 0.09 });
  expect(presenter.seek({ video, discontinuity: 1 })).toBe(true);
  stamp = first;
  if (waitForIndex) await vi.advanceTimersByTimeAsync(1);
  Object.assign(video, { seeking: false, currentTime: clock });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(1);
  return { video, frames, shown, presenter, render, timestamp: (us: number) => { stamp = us; } };
}

it.each([
  { first: 120000, clock: 0.0902, expected: 80000 },
  { first: 119999, clock: 0.0902, expected: 80000 },
  { first: 120000, clock: 0.092, expected: 80000 },
  { first: 80000, clock: 0.092, expected: 80000 },
  { first: 160000, clock: 0.0902, expected: 160000 },
  { first: 120000, clock: 0.089, expected: 120000 },
])('checks the exact decoded seek picture before the first timestamped upload ($first at $clock)',
  async ({ first, clock, expected }) => {
    const { presenter, shown, render, frames } = await preview(first, clock, true);
    expect(shown).toEqual([200000, expected]);
    expect(render.mock.calls.at(-1)?.[0].mediaTimeMs).toBe(expected / 1000);
    presenter.reset();
    expectReleased(frames);
  });

it.each(['play', 'pause', 'seek', 'reset', 'expired', 'changed'])(
  'rechecks a delayed first pair without reviving an obsolete seek (%s)', async action => {
    const { presenter, shown, video, frames } = await preview(120000, 0.0902, true, 'late');
    expect(shown).toEqual([200000]);
    if (action === 'pause') {
      Object.assign(video, { paused: true });
      video.dispatchEvent(new Event('pause'));
    }
    if (action === 'seek') presenter.seek();
    if (action === 'reset') presenter.reset();
    if (action === 'expired') video.currentTime = 0.121;
    if (action === 'changed') Object.assign(video, { currentSrc: 'https://media.test/other.mp4' });
    await vi.advanceTimersByTimeAsync(8);
    const first = action === 'play' ? 80000 : action === 'expired' ? 120000 : undefined;
    expect(shown).toEqual(first ? [200000, first] : [200000]);
    presenter.reset();
    expectReleased(frames);
  });

it('preserves the first packet while an early browser callback queues its successor', async () => {
  const { presenter, video, shown, timestamp, frames } = await preview(120000, 0.0902, true, 'late');
  const queued = presenter.present({ mediaTimeMs: 120, discontinuity: 1, rate: 1, recoveredCount: 6 }, video);
  timestamp(160000);
  await vi.advanceTimersByTimeAsync(4);
  expect(shown.slice(0, 2)).toEqual([200000, 80000]);
  await vi.advanceTimersByTimeAsync(20);
  await queued;
  expect(shown).toEqual([200000, 80000, 120000]);
  presenter.reset();
  expectReleased(frames);
});

it('bounds a retry by the upload margin and does not retry unrelated timestamps', async () => {
  const { video, frames } = setup('late');
  const recovery = SeekRecovery.start(video, () => undefined, vi.fn())!;
  await vi.advanceTimersByTimeAsync(1);
  video.currentTime = 0.115;
  expect(recovery.waitForPreview(160000)).toBeUndefined();
  const retry = recovery.waitForPreview(120000);
  expect(recovery.waitForPreview(120000)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await expect(retry).resolves.toBe(false);
  await vi.advanceTimersByTimeAsync(6);
  recovery.close();
  expectReleased(frames);
});

it('keeps the native preview when the recovery decoder has no picture ready', async () => {
  const { presenter, shown, frames } = await preview(120000);
  expect(shown).toEqual([200000, 120000]);
  presenter.reset();
  expectReleased(frames);
});

it.each([0.116, 0.12, 0.121])('never inserts a clipped seek picture at or past the upload deadline (%s)', async clock => {
  const { video, frames } = setup();
  const recovery = SeekRecovery.start(video, () => undefined, vi.fn())!;
  await vi.advanceTimersByTimeAsync(1);
  const packet = frames.get(120000)!;
  video.currentTime = clock;
  expect(recovery.select(packet, undefined)).toBe(packet);
  recovery.close();
  expectReleased(frames);
});

it.each(['play', 'seek', 'pause'])('holds an early timestamped successor for a short preview (%s)', async action => {
  const { video, shown, presenter, timestamp } = await preview();
  video.currentTime = 0.114;
  timestamp(119999);
  const next = presenter.present({ mediaTimeMs: 120, discontinuity: 1, rate: 1, recoveredCount: 6 }, video);
  await vi.advanceTimersByTimeAsync(2);
  expect(shown).toEqual([200000, 80000]);
  if (action === 'seek') presenter.seek();
  if (action === 'pause') Object.assign(video, { paused: true });
  await vi.advanceTimersByTimeAsync(8);
  await next;
  expect(shown).toEqual(action === 'play' ? [200000, 80000, 119999] : [200000, 80000]);
  presenter.reset();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { elapsed: 0, lead: 14, held: 13, released: 14 },
  { elapsed: 10, lead: 12, held: 5, released: 6 },
  { elapsed: 18, lead: 14, held: 0, released: 0 },
  { elapsed: 0, lead: 0, held: 0, released: 0 },
])('paces a clipped preview against its media boundary ($elapsed ms elapsed, $lead ms early)',
  async ({ elapsed, lead, held, released }) => {
    const { video, shown, presenter, timestamp } = await preview();
    await vi.advanceTimersByTimeAsync(elapsed);
    video.currentTime = (120 - lead) / 1000;
    timestamp(120000);
    const next = presenter.present({ mediaTimeMs: 120, discontinuity: 1, rate: 1, recoveredCount: 6 }, video);
    if (held) {
      await vi.advanceTimersByTimeAsync(held);
      expect(shown.at(-1)).toBe(80000);
    }
    await vi.advanceTimersByTimeAsync(released - held);
    expect(shown.at(-1)).toBe(120000);
    await next;
    presenter.reset();
    expect(vi.getTimerCount()).toBe(0);
  });

it('paints the recovered picture and its own ASS time once despite a late native callback', async () => {
  const { video, frames, shown, presenter, render, timestamp } = await preview();
  video.currentTime = 0.12;
  await vi.advanceTimersByTimeAsync(30);
  const callback = { mediaTimeMs: 80, discontinuity: 1, rate: 1, recoveredCount: 6 };
  await presenter.present(callback, video);
  expect(shown).toEqual([200000, 80000, 120000]);
  timestamp(160000);
  video.currentTime = 0.16;
  await presenter.present({ ...callback, mediaTimeMs: 160 }, video);
  expect(shown).toEqual([200000, 80000, 120000, 160000]);
  expect(render.mock.calls.map(([time]) => time.mediaTimeMs)).toEqual([200, 80, 120, 160]);
  presenter.reset();
  expectReleased(frames);
});
