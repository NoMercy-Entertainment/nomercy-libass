import { child, children, videoTrack, readSpan, type Span, type Track } from './mp4-boxes.js';
import { sampleIndex } from './mp4-timeline.js';

// Per-video timing metadata from fragmented MP4. Never retain a segment,
// copy media samples or read the pixels of a protected picture.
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
