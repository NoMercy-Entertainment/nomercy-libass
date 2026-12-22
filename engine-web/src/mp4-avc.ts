import { child } from './mp4-boxes.js';

// Only direct, unencrypted, single-description AVC tracks are eligible.
// Packet offsets follow decode order, including for reordered B pictures.
export async function readAvcRange(
  url: string, start: number, length: number, signal: AbortSignal, active: () => boolean,
) {
  const bytes = start + '-' + (start + length - 1);
  const response = await fetch(url, {
    mode: 'same-origin', redirect: 'error', signal, headers: { Range: 'bytes=' + bytes },
  });
  const encoding = response.headers.get('content-encoding');
  if (response.status !== 206 || Number(response.headers.get('content-length')) !== length ||
      !response.headers.get('content-range')?.startsWith('bytes ' + bytes + '/') ||
      (encoding && encoding !== 'identity') || !active()) {
    await response.body?.cancel();
    return;
  }
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.length !== length || !active()) return;
  const cacheable = !/no-store|no-cache|max-age\s*=\s*0/i.test(response.headers.get('cache-control') ?? '');
  return { data, cacheable };
}

export interface AvcTrack {
  config: VideoDecoderConfig;
  times: Float64Array;
  offsets: Float64Array;
  keys: Uint32Array;
  size: (i: number) => number;
}

export interface SeekPlan {
  config: VideoDecoderConfig;
  packets: { at: number; offset: number; length: number; key: boolean }[];
  anchor: number;
  targets: number[];
  until: number;
  start: number;
  length: number;
}

export function avcTrack(stbl: DataView, times: Float64Array): AvcTrack | undefined {
  try {
    const descriptions = child(stbl, 'stsd');
    const sync = child(stbl, 'stss');
    const sizes = child(stbl, 'stsz');
    const mapping = child(stbl, 'stsc');
    const wide = child(stbl, 'co64');
    const chunks = wide ?? child(stbl, 'stco');
    if (!descriptions || descriptions.getUint32(4) !== 1 || !sync || !sizes || !mapping || !chunks ||
        !times.length || times.length > 250_000 || sizes.getUint32(8) !== times.length ||
        sync.getUint32(0) || chunks.getUint32(0) || mapping.getUint32(0)) return;
    const skip = (v: DataView, n: number) => new DataView(v.buffer, v.byteOffset + n, v.byteLength - n);
    const entry = child(skip(descriptions, 8), 'avc1');
    if (!entry || entry.getUint16(6) !== 1) return;
    const width = entry.getUint16(24), height = entry.getUint16(26);
    if (!width || !height || width > 1920 || height > 1080) return;
    const fields = skip(entry, 78);
    const description = child(fields, 'avcC');
    if (!description || child(fields, 'sinf') || description.getUint8(0) !== 1 ||
        description.byteLength < 7 || description.byteLength > 4096) return;
    const codec = 'avc1.' + [1, 2, 3].map(i => description.getUint8(i).toString(16).padStart(2, '0')).join('');
    const config: VideoDecoderConfig = { codec, description, hardwareAcceleration: 'prefer-software' };

    const count = sync.getUint32(4);
    if (!count || count > times.length) return;
    const keys = new Uint32Array(count);
    for (let k = 0; k < count; k++) {
      const i = sync.getUint32(8 + k * 4) - 1;
      if (i < 0 || i >= times.length || (k && (keys[k - 1]! >= i || times[keys[k - 1]!]! >= times[i]!))) return;
      keys[k] = i;
    }
    const fixed = sizes.getUint32(4);
    const size = (i: number) => fixed || sizes.getUint32(12 + i * 4);
    const offsets = new Float64Array(times.length);
    let sample = 0, end = 0;
    const runs = mapping.getUint32(4);
    const total = chunks.getUint32(4);
    if (!runs || runs > total || total > times.length || mapping.getUint32(8) !== 1) return;
    for (let i = 0; i < runs; i++) {
      const pos = 8 + i * 12;
      const first = mapping.getUint32(pos);
      const next = i + 1 < runs ? mapping.getUint32(pos + 12) : total + 1;
      const perChunk = mapping.getUint32(pos + 4);
      if (mapping.getUint32(pos + 8) !== 1 || first >= next || next > total + 1 ||
          !perChunk || sample + perChunk * (next - first) > times.length) return;
      for (let c = first - 1; c < next - 1; c++) {
        const at = wide ? Number(wide.getBigUint64(8 + c * 8)) : chunks.getUint32(8 + c * 4);
        if (!at || at < end) return;
        end = at;
        for (let j = 0; j < perChunk; j++) {
          const length = size(sample);
          if (!length || !Number.isSafeInteger(end + length)) return;
          offsets[sample++] = end;
          end += length;
        }
      }
    }
    if (sample === times.length) return { config, times, offsets, keys, size };
  } catch { /* Malformed tables must not disable ordinary playback. */ }
}

// Fetch at most one short byte range. Do not retain decoded video beyond
// the first third of a second, even for sparse or variable-rate tracks.
export function seekPlan(track: AvcTrack, sorted: Float64Array, index: number): SeekPlan | undefined {
  const { config, times, offsets, keys, size } = track;
  const position = sorted[index];
  if (position === undefined) return;
  let k = keys.length - 1;
  while (k >= 0 && times[keys[k]!]! > position) k--;
  if (k < 0) return;
  const from = keys[k]!;
  const targets: number[] = [];
  for (let j = index + 1; j < sorted.length && targets.length < 8; j++) {
    const at = sorted[j]!;
    if (at - position > 335) break;
    if (at - sorted[j - 1]! < 15) return;
    targets.push(Math.round(at * 1000));
  }
  const anchor = Math.round(position * 1000);
  const until = Math.round((sorted[index + targets.length + 1] ?? Infinity) * 1000);
  if (!targets.length || until <= targets[targets.length - 1]!) return;
  const pending = new Set(targets);
  const packets: SeekPlan['packets'] = [];
  const start = offsets[from]!;
  for (let i = from; i < times.length && i - from < 64; i++) {
    const offset = offsets[i]! - start;
    const length = size(i);
    if (offset + length > 512 * 1024) return;
    const at = Math.round(times[i]! * 1000);
    const key = keys[k] === i;
    if (key) k++;
    packets.push({ at, offset, length, key });
    pending.delete(at);
    if (!pending.size) return { config, packets, anchor, targets, until, start, length: offset + length };
  }
}
