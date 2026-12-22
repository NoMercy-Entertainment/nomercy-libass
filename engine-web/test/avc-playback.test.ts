import { afterEach, expect, it, vi } from 'vitest';
import { AvcPlayback, canReadAvc, groupRange } from '../src/avc-playback.js';
import { advanceVideoTime, playbackTrack } from '../src/mp4-timeline.js';

vi.mock('../src/mp4-timeline.js', () => ({ advanceVideoTime: vi.fn(), playbackTrack: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const avc = {
  config: { codec: 'avc1.64001f' },
  keys: Uint32Array.of(0, 3),
  times: Float64Array.of(0, 80, 40, 120),
  offsets: Float64Array.of(12, 72, 200, 320),
  size: () => 48,
};

it('reads one bounded AVC group in decode order, including interleaved audio gaps', () => {
  expect(groupRange(avc, 0)).toEqual({ first: 0, end: 3, start: 12, length: 236 });
  expect(groupRange(avc, 1)).toEqual({ first: 3, end: 4, start: 320, length: 48 });
  expect(groupRange(avc, 2)).toBeUndefined();
  expect(groupRange({ ...avc, size: () => 524288 }, 0)).toBeUndefined();
  expect(groupRange({ ...avc, times: Float64Array.of(0, 120, 40, 100) }, 0)).toBeUndefined();
});

it('never enables supplemental decoding on protected, remote, live or constrained sources', () => {
  vi.stubGlobal('VideoDecoder', class {});
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal('location', { origin: 'https://local.test' });
  vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
  const source = { currentSrc: 'https://local.test/a.mp4', videoWidth: 1280, videoHeight: 720, duration: 30 };
  const allowed = (extra: object) => canReadAvc({ ...source, ...extra } as HTMLVideoElement);
  expect(allowed({})).toBe(true);
  for (const extra of [{ mediaKeys: {} }, { srcObject: {} }, { duration: Infinity }, { videoWidth: 3840 },
    { currentSrc: 'https://elsewhere.test/a.mp4' }, { currentSrc: 'blob:https://local.test/123' }])
    expect(allowed(extra)).toBe(false);
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, connection: { saveData: true } });
  expect(allowed({})).toBe(false);
});

function setup(track = avc, time = 0) {
  vi.useFakeTimers();
  vi.mocked(playbackTrack).mockResolvedValue({ ...track, keys: Uint32Array.of(0) });
  vi.mocked(advanceVideoTime).mockImplementation((_, at) => at + 40);
  vi.stubGlobal('EncodedVideoChunk', class {
    constructor(data: object) { Object.assign(this, data); }
  });
  const start = track.offsets[0]!;
  const end = track.offsets.at(-1)! + track.size();
  vi.stubGlobal('fetch', vi.fn(async () => ({
    status: 206, headers: new Headers({
      'Content-Length': String(end - start), 'Content-Range': `bytes ${start}-${end - 1}/${end}`,
    }),
    arrayBuffer: async () => new ArrayBuffer(end - start),
  })));
  return Object.assign(new EventTarget(), {
    currentSrc: 'https://local.test/a.mp4', videoWidth: 1280, videoHeight: 720,
    playbackRate: 1, currentTime: time, readyState: 4,
  }) as HTMLVideoElement;
}

it('drains a long seek prefix before a display tick without decoding past the lookahead', async () => {
  const samples = Float64Array.from({ length: 48 }, (_, index) => index * 40);
  const video = setup({ ...avc, times: samples, offsets: samples.map(ms => ms * 2) }, 1.48);
  const submitted: number[] = [];
  let decoder: Decoder;
  class Decoder {
    static async isConfigSupported() { return { supported: true }; }
    constructor() { decoder = this; }
    ondequeue: (() => void) | null = null;
    decodeQueueSize = 0;
    configure() {}
    close() {}
    decode({ timestamp }: EncodedVideoChunk) {
      submitted.push(timestamp);
      this.decodeQueueSize++;
    }
    drain() {
      this.decodeQueueSize = 0;
      this.ondequeue?.();
    }
  }
  vi.stubGlobal('VideoDecoder', Decoder);
  const show = vi.fn();
  const playback = new AvcPlayback(video, () => 1480, show);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(submitted).toHaveLength(4);
    for (let i = 0; i < 12; i++) {
      decoder!.drain();
      await Promise.resolve();
      expect(decoder!.decodeQueueSize).toBeLessThanOrEqual(4);
    }
    expect(submitted).toEqual(Array.from(samples.slice(0, 45), at => at * 1000));
    expect(show).not.toHaveBeenCalled();
    video.dispatchEvent(new Event('seeking'));
    expect(decoder!.ondequeue).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    playback.close();
  }
});

function decodedPackets() {
  const closed = vi.fn();
  const packets: { timestamp: number; close: () => void }[] = [];
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    constructor(private callbacks: VideoDecoderInit) {}
    configure() {}
    close = closed;
    decodeQueueSize = 0;
    decode({ timestamp }: EncodedVideoChunk) {
      const packet = { timestamp, displayWidth: 1280, displayHeight: 720,
        colorSpace: { transfer: 'bt709' }, close: vi.fn() };
      packets.push(packet);
      this.callbacks.output(packet as unknown as VideoFrame);
    }
    async flush() {}
  });
  return { packets, closed, show: vi.fn((frame: VideoFrame) => frame.close()) };
}

it.each(['seeked', 'seeking', 'encrypted', 'pause'])(
  'prefetches during a seek but requires seeked and a new predecessor before presenting (%s)', async event => {
    const video = Object.assign(setup(), { seeking: true, currentTime: 0.04 });
    const { packets, closed, show } = decodedPackets();
    let previous: number | undefined;
    const playback = new AvcPlayback(video, () => previous, show);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(packets).toHaveLength(4);
      expect(show).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      if (event !== 'seeked') video.dispatchEvent(new Event(event));
      video.seeking = false;
      video.dispatchEvent(new Event('seeked'));
      await vi.advanceTimersByTimeAsync(10);
      expect(show).not.toHaveBeenCalled();
      previous = 0;
      await vi.advanceTimersByTimeAsync(5);
      if (event === 'seeked') expect(show).toHaveBeenCalledExactlyOnceWith(packets[2], 40);
      else expect(show).not.toHaveBeenCalled();
    } finally {
      playback.close();
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(closed).toHaveBeenCalledOnce();
    for (const packet of packets) expect(packet.close).toHaveBeenCalledOnce();
  });

it.each(['seeking', 'pause', 'encrypted', 'emptied', 'ratechange', 'error', 'ended'])(
  'presents only the due successor and releases every remaining packet on %s', async event => {
    const video = setup();
    const { packets, closed, show } = decodedPackets();
    const playback = new AvcPlayback(video, () => 0, show);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(packets).toHaveLength(4);
      expect(show).not.toHaveBeenCalled();
      video.currentTime = 0.04;
      await vi.advanceTimersByTimeAsync(20);
      expect(show).toHaveBeenCalledExactlyOnceWith(packets[2], 40);
      video.dispatchEvent(new Event(event));
      expect(closed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      for (const packet of packets) expect(packet.close).toHaveBeenCalledOnce();
    } finally {
      playback.close();
    }
  });
