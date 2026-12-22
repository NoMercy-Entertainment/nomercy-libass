import { afterEach, expect, it, vi } from 'vitest';
import { canReadAvc, groupRange } from '../src/avc-playback.js';

afterEach(() => vi.unstubAllGlobals());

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
