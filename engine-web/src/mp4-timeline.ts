// A seek can trim the first decoded sample to the seek position in the
// browser clock. For progressive MP4, recover its original presentation
// time from the sample table using only bounded byte ranges.
const maxMetadata = 4 * 1024 * 1024;
const maxSamples = 1_000_000;
const prefixSize = 64 * 1024;

function box(view: DataView, offset: number) {
  const size = view.getUint32(offset);
  const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset + 4, 4));
  const header = size === 1 ? 16 : 8;
  const length = size === 1 ? Number(view.getBigUint64(offset + 8)) : size;
  if (length < header || !Number.isSafeInteger(length + offset)) throw Error('Invalid box length');
  return { type, length, header };
}

function* children(parent: DataView, kind: string) {
  let offset = 0;
  while (offset < parent.byteLength) {
    const { type, length, header } = box(parent, offset);
    if (offset + length > parent.byteLength) throw Error('Truncated box');
    if (type === kind) yield new DataView(parent.buffer, parent.byteOffset + offset + header, length - header);
    offset += length;
  }
}

function child(parent: DataView, kind: string): DataView | undefined {
  for (const found of children(parent, kind)) return found;
}

function table(stbl: DataView, scale: number, start: number): Float64Array | undefined {
  const times = child(stbl, 'stts');
  const offsets = child(stbl, 'ctts');
  const sizes = child(stbl, 'stsz');
  if (!times || !sizes || times.getUint8(0) || (offsets && offsets.getUint8(0) > 1)) return;
  const count = sizes.getUint32(8);
  if (!count || count > maxSamples) return;
  const pts = new Float64Array(count);
  let sample = 0;
  let dts = -start;
  for (let i = 0; i < times.getUint32(4); i++) {
    const until = sample + times.getUint32(8 + i * 8);
    const delta = times.getUint32(12 + i * 8);
    if (until > count || !delta) return;
    while (sample < until) {
      pts[sample++] = dts;
      dts += delta;
    }
  }
  if (sample !== count) return;
  if (offsets) {
    const signed = offsets.getUint8(0) === 1;
    sample = 0;
    for (let i = 0; i < offsets.getUint32(4); i++) {
      const until = sample + offsets.getUint32(8 + i * 8);
      const at = 12 + i * 8;
      const shift = signed ? offsets.getInt32(at) : offsets.getUint32(at);
      if (until > count) return;
      while (sample < until) {
        pts[sample] = pts[sample]! + shift;
        sample++;
      }
    }
    if (sample !== count) return;
    pts.sort();
  }
  for (let i = 0; i < count; i++) pts[i] = pts[i]! * 1000 / scale;
  return pts;
}

interface Timeline {
  index: Float64Array;
  editMs: number;
}

export function presentationTimes(moov: DataView): Float64Array | undefined {
  return timeline(moov)?.index;
}

function timeline(moov: DataView): Timeline | undefined {
  if (child(moov, 'mvex')) return; // fragmented files need per-fragment timestamps
  let result: Timeline | undefined;
  for (const track of children(moov, 'trak')) {
    const media = child(track, 'mdia');
    if (!media || child(media, 'hdlr')?.getUint32(8) !== 0x76696465) continue; // vide
    if (result) return; // ambiguous video selection
    const header = child(media, 'mdhd');
    const info = child(media, 'minf');
    const samples = info && child(info, 'stbl');
    if (!header || !samples || header.getUint8(0) > 1) return;
    const scale = header.getUint32(header.getUint8(0) ? 20 : 12);
    if (!scale) return;
    const edits = child(track, 'edts');
    let start = 0;
    if (edits) {
      const list = child(edits, 'elst');
      if (!list || list.getUint32(4) !== 1 || list.getUint8(0) > 1) return;
      const wide = list.getUint8(0) === 1;
      start = wide ? Number(list.getBigInt64(16)) : list.getInt32(12);
      if (start < 0 || !Number.isSafeInteger(start) || list.getInt32(wide ? 24 : 16) !== 65536) return;
    }
    const index = table(samples, scale, start);
    if (!index) return;
    result = { index, editMs: start * 1000 / scale };
  }
  return result;
}

function sampleIndex(pts: Float64Array, ms: number, precisionMs = 0.001): number {
  let low = 0;
  let high = pts.length;
  // Browser callbacks are quantized to microseconds.
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (pts[middle]! <= ms + precisionMs) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export function sampleStart(pts: Float64Array, ms: number, after?: number): number {
  const index = sampleIndex(pts, ms);
  const start = pts[index];
  if (start === undefined || start < 0) return ms;
  // During uninterrupted playback the media clock can still be within
  // the previous sample when the next frame is delivered.
  if (after !== undefined && Math.abs(start - after) <= 0.001) return pts[index + 1] ?? start;
  return start;
}

async function metadata(url: string, credentials: RequestCredentials, signal: AbortSignal) {
  async function range(from: number, length: number) {
    const response = await fetch(url, {
      signal, credentials, headers: { Range: 'bytes=' + from + '-' + (from + length - 1) },
    });
    const size = Number(response.headers.get('content-length'));
    const range = response.headers.get('content-range');
    const encoding = response.headers.get('content-encoding');
    if (response.status !== 206 || !(size > 0 && size <= length) || (encoding && encoding !== 'identity') ||
        (range && !range.startsWith('bytes ' + from + '-' + (from + size - 1) + '/'))) {
      await response.body?.cancel();
      throw Error('No bounded range response');
    }
    return new DataView(await response.arrayBuffer());
  }

  let from = 0;
  let data = await range(from, prefixSize);
  if (box(data, 0).type !== 'ftyp') return;
  for (let reads = 1; reads <= 3; reads++) {
    let pos = 0;
    while (pos + 16 <= data.byteLength) {
      const { type, length, header } = box(data, pos);
      if (type === 'moov') {
        if (length > maxMetadata) return;
        const payload = length + pos <= data.byteLength
          ? new DataView(data.buffer, pos + header, length - header)
          : await range(from + pos + header, length - header);
        return timeline(payload);
      }
      pos += length;
    }
    if (reads === 3 || !pos || !Number.isSafeInteger(from + pos)) return;
    from += pos;
    data = await range(from, prefixSize);
  }
}

const cache = new WeakMap<HTMLVideoElement, {
  url: string;
  times: Promise<Timeline | undefined>;
  index?: Float64Array;
}>();

// Unlike a callback timestamp, the playback clock can be inside a sample.
export function nextVideoSample(video: HTMLVideoElement, clockMs: number): number | undefined {
  const entry = cache.get(video);
  if (!entry?.index || entry.url !== video.currentSrc) return;
  const index = sampleIndex(entry.index, clockMs);
  return index < 0 ? undefined : entry.index[index + 1];
}

// The next callback can be announced while the previous
// pixels are still being displayed. Count samples from a known timestamp,
// including dropped frames. This preserves variable sample durations.
export function advanceVideoTime(video: HTMLVideoElement, previous: number, steps: number): number | undefined {
  const entry = cache.get(video);
  if (!entry?.index || entry.url !== video.currentSrc || steps < 0) return;
  const i = sampleIndex(entry.index, previous);
  if (i < 0 || Math.abs(entry.index[i]! - previous) > 0.001) return;
  const next = entry.index[i + steps];
  if (next !== undefined && Math.abs(next - video.currentTime * 1000) < 250) return next;
}

async function readTimeline(video: HTMLVideoElement): Promise<Timeline | undefined> {
  const url = video.currentSrc;
  if (!url || video.srcObject || video.mediaKeys || !/^https?:/iu.test(url)) return;
  let entry = cache.get(video);
  if (entry?.url !== url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 200);
    const credentials = video.crossOrigin === 'use-credentials' ? 'include' : 'same-origin';
    const times = metadata(url, credentials, controller.signal).catch(() => undefined)
      .finally(() => clearTimeout(timeout));
    entry = { url, times };
    cache.set(video, entry);
    video.addEventListener('emptied', () => {
      controller.abort();
      if (cache.get(video) === entry) cache.delete(video);
    }, { once: true });
  }
  const times = await entry.times;
  if (!times || cache.get(video) !== entry) return;
  entry.index = times.index;
  return times;
}

export async function videoSampleTime(video: HTMLVideoElement, ms: number, after?: number): Promise<number> {
  const times = ms < 0 ? undefined : await readTimeline(video);
  return times ? sampleStart(times.index, ms, after) : ms;
}

// The GStreamer RGB decoder reports a buffer PTS on the unedited track.
// Apply its MP4 edit before looking up the original (possibly clipped) sample.
export async function decodedTrackTime(video: HTMLVideoElement, ms: number): Promise<number> {
  const times = ms < 0 ? undefined : await readTimeline(video);
  if (!times || ms + 0.001 < times.editMs) return ms;
  // GStreamer truncates to microseconds and WebKit converts back through
  // floating-point seconds. A second truncation can lose another microsecond.
  // Limit this tolerance to these packets. A seek may clip the first sample.
  const edited = Math.max(0, ms - times.editMs);
  const pts = times.index[sampleIndex(times.index, edited, 0.002)];
  return pts === undefined || pts < 0 ? edited : pts;
}
