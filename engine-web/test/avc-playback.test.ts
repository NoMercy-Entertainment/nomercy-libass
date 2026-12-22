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

it.each(['seeking', 'pause', 'encrypted', 'emptied', 'ratechange', 'error', 'ended'])(
  'presents only the due successor and releases every remaining packet on %s', async event => {
    vi.useFakeTimers();
    const video = Object.assign(new EventTarget(), {
      currentSrc: 'https://local.test/a.mp4', videoWidth: 1280, videoHeight: 720,
      playbackRate: 1, currentTime: 0, readyState: 4,
    }) as HTMLVideoElement;
    vi.mocked(playbackTrack).mockResolvedValue({ ...avc, keys: Uint32Array.of(0) });
    vi.mocked(advanceVideoTime).mockImplementation((_, at) => at + 40);
    const closed = vi.fn();
    const packets: { timestamp: number; close: () => void }[] = [];
    vi.stubGlobal('EncodedVideoChunk', class {
      constructor(data: object) { Object.assign(this, data); }
    });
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
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 206, headers: new Headers({ 'Content-Length': '356', 'Content-Range': 'bytes 12-367/368' }),
      arrayBuffer: async () => new ArrayBuffer(356),
    })));
    const show = vi.fn((frame: VideoFrame) => frame.close());
    const playback = new AvcPlayback(video, () => 0, show);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(packets).toHaveLength(4);
      expect(show).not.toHaveBeenCalled();
      video.currentTime = 0.033;
      await vi.advanceTimersByTimeAsync(20);
      expect(show).not.toHaveBeenCalled();
      video.currentTime = 0.034;
      await vi.advanceTimersByTimeAsync(1);
      expect(show).toHaveBeenCalledExactlyOnceWith(packets[2], 40);
      video.dispatchEvent(new Event(event));
      expect(closed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      for (const packet of packets) expect(packet.close).toHaveBeenCalledOnce();
    } finally {
      playback.close();
    }
  });
