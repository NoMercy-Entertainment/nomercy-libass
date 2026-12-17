import { child, children, sampleIndex } from './mp4-timeline.js';

// Per-video timing metadata from fragmented MP4. Never retain a segment,
// copy media samples or read the pixels of a protected picture.
interface Track {
  id: number;
  scale: number;
  duration: number;
}

interface Span {
  pts: Float64Array;
  end: number;
}

export interface MediaSourceClock {
  /** Complete initialization or media segment, and SourceBuffer.timestampOffset in seconds. */
  append(data: Uint8Array, timestampOffset?: number): void;
  /** A removed SourceBuffer range in seconds. */
  remove(start: number, end: number): void;
  dispose(): void;
}

const maxSamples = 65536;
const maxSpans = 256;
const clocks = new WeakMap<HTMLVideoElement, (ms: number, next?: boolean) => number | undefined>();

function videoTrack(moov: DataView): Track | undefined {
  const defaults = child(moov, 'mvex');
  if (!defaults) return;
  let track: Track | undefined;
  for (const entry of children(moov, 'trak')) {
    const media = child(entry, 'mdia');
    if (!media || child(media, 'hdlr')?.getUint32(8) !== 0x76696465) continue;
    const tkhd = child(entry, 'tkhd');
    const mdhd = child(media, 'mdhd');
    // Do not guess which video track or edit a SourceBuffer selected.
    if (track || child(entry, 'edts') || !tkhd || !mdhd || tkhd.getUint8(0) > 1 || mdhd.getUint8(0) > 1) return;
    const id = tkhd.getUint32(tkhd.getUint8(0) ? 20 : 12);
    const scale = mdhd.getUint32(mdhd.getUint8(0) ? 20 : 12);
    if (!id || !scale) return;
    for (const trex of children(defaults, 'trex')) {
      if (trex.getUint32(4) === id) track = { id, scale, duration: trex.getUint32(12) };
    }
    if (!track) return;
  }
  return track;
}

function readSpan(traf: DataView, track: Track, offset: number, budget: number): Span | undefined {
  const header = child(traf, 'tfhd');
  if (!header || header.getUint32(4) !== track.id) return;
  const base = child(traf, 'tfdt');
  if (!base || base.getUint8(0) > 1) throw Error('Unknown decode origin');
  const flags = header.getUint32(0);
  const position = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
  const duration = flags & 8 ? header.getUint32(position) : track.duration;
  let dts = base.getUint8(0) ? Number(base.getBigUint64(4)) : base.getUint32(4);
  const times: number[] = [];
  let end = -Infinity;
  for (const run of children(traf, 'trun')) {
    const version = run.getUint8(0);
    const fields = run.getUint32(0);
    const count = run.getUint32(4);
    if (version > 1 || count > budget - times.length) throw Error('Invalid sample run');
    let pos = 8 + (fields & 1 ? 4 : 0) + (fields & 4 ? 4 : 0);
    for (let i = 0; i < count; i++) {
      const delta = fields & 0x100 ? run.getUint32(pos) : duration;
      if (fields & 0x100) pos += 4;
      if (fields & 0x200) pos += 4;
      if (fields & 0x400) pos += 4;
      let cts = 0;
      if (fields & 0x800) {
        cts = version ? run.getInt32(pos) : run.getUint32(pos);
        pos += 4;
      }
      const pts = dts + cts;
      if (pos > run.byteLength || !delta || !Number.isSafeInteger(pts + delta)) throw Error('Invalid sample timing');
      times.push(offset + pts * 1000 / track.scale);
      end = Math.max(end, offset + (pts + delta) * 1000 / track.scale);
      dts += delta;
    }
  }
  if (times.length) return { pts: Float64Array.from(times).sort(), end };
}

export function mediaSourceClock(video: HTMLVideoElement): MediaSourceClock {
  let track: Track | undefined;
  let spans: Span[] = [];
  let url: string | undefined;
  const sample = (ms: number, next = false) => {
    if (!url || video.currentSrc !== url) return;
    for (const { pts, end } of spans) {
      if (ms + 0.001 >= end) continue;
      const index = sampleIndex(pts, ms);
      const at = pts[index];
      if (at === undefined || at < 0) continue;
      if (!next) return at;
      if (Math.abs(at - ms) > 0.001) return;
      const following = pts[index + 1];
      if (following !== undefined) return following;
      // The final sample can have a buffered successor in another moof.
      // Require its actual PTS to coincide with the end of this span.
      // Never infer a frame across a gap, eviction or missing append.
      return spans.find(span => span.pts[0] === end)?.pts[0];
    }
  };
  const dispose = () => {
    if (clocks.get(video) === sample) clocks.delete(video);
    video.removeEventListener('emptied', dispose);
    spans = [];
    track = undefined;
  };
  clocks.set(video, sample);
  video.addEventListener('emptied', dispose, { once: true });
  const remove = (start: number, end: number) => {
    spans = spans.filter(span => span.end <= start * 1000 || span.pts[0]! >= end * 1000);
  };
  return {
    remove,
    dispose,
    append(data, timestampOffset = 0) {
      if (clocks.get(video) !== sample) return;
      try {
        const input = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const init = child(input, 'moov');
        if (url !== video.currentSrc) {
          url = video.currentSrc;
          spans = [];
          track = undefined;
        }
        // Switching renditions can append a new initialization segment
        // without evicting any buffered samples from the previous one.
        if (init) {
          track = videoTrack(init);
          if (!track) spans = [];
        }
        if (!track) return;
        if (!Number.isFinite(timestampOffset * 1000)) throw Error('Invalid timestamp offset');
        let budget = maxSamples;
        for (const moof of children(input, 'moof')) {
          for (const traf of children(moof, 'traf')) {
            const span = readSpan(traf, track, timestampOffset * 1000, budget);
            if (!span) continue;
            budget -= span.pts.length;
            remove(span.pts[0]! / 1000, span.end / 1000);
            spans.unshift(span);
            let count = 0;
            spans = spans.slice(0, maxSpans).filter(item => (count += item.pts.length) <= maxSamples);
          }
        }
      } catch {
        // Unsupported or incomplete data must not interrupt a SourceBuffer append.
        track = undefined;
        spans = [];
      }
    },
  };
}

export function mediaSourceSample(video: HTMLVideoElement, ms: number, next = false): number | undefined {
  return clocks.get(video)?.(ms, next);
}
