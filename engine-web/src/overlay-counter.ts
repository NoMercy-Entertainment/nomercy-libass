import { mediaSourceSample } from './media-source.js';

type Display = Pick<VideoFrameCallbackMetadata, 'presentationTime' | 'expectedDisplayTime'>;

interface Sample {
  video: HTMLVideoElement;
  url: string;
  keys: MediaKeys;
  at: number;
  next: number;
  count: number;
  dropped: number;
  due: boolean;
}

// An encrypted picture cannot be paired on our canvas. Some browsers expose
// the new frame count before delivering its already-due video callback. Only
// use that signal for an indexed successor to two consecutive due samples.
export class OverlayCounter {
  private previous: Sample | undefined;
  private request: number | undefined;
  private wake: (() => void) | undefined;

  cancel(): void {
    if (this.request !== undefined) cancelAnimationFrame(this.request);
    this.request = undefined;
  }

  reset(): void {
    this.wake?.();
    this.cancel();
    this.previous = undefined;
  }

  observe(video: HTMLVideoElement | undefined, at: number, display?: Display): Sample | undefined {
    const last = this.previous;
    this.previous = undefined;
    if (!video?.mediaKeys || !display || video.paused || video.seeking || video.readyState < 3 ||
        video.playbackRate !== 1 || typeof requestAnimationFrame !== 'function') return;
    const next = mediaSourceSample(video, at, true);
    if (next === undefined || next <= at || next - at > 250) return;
    const quality = video.getVideoPlaybackQuality?.();
    if (!quality || !Number.isSafeInteger(quality.totalVideoFrames)) return;
    const { currentSrc: url, mediaKeys: keys } = video;
    const { totalVideoFrames: observed, droppedVideoFrames: dropped } = quality;
    const adjacent = last?.video === video && last.url === url && last.keys === keys &&
      last.dropped === dropped && Math.abs(last.next - at) <= 0.001;
    // A counter tick can arrive one task after its callback. Do not treat
    // that tick as evidence for the following picture.
    const count = adjacent ? Math.max(last.count + 1, observed) : observed;
    const due = display.expectedDisplayTime <= display.presentationTime;
    this.previous = { video, url, keys, at, next, count, dropped, due };
    if (adjacent && last.due && due && observed === last.count + 1) return this.previous;
    // The opposite race is possible as well. A scheduled callback can
    // arrive before either the counter or the playback clock advances.
    if (adjacent && !due && observed === count - 1 && at > video.currentTime * 1000) return this.previous;
  }

  wait(expected: number): Promise<void> | undefined {
    // Limit this to an imminent display. Never block playback on a missing tick.
    const ms = expected - performance.now();
    if (!(ms > 0 && ms <= 20)) return;
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.wake = wake;
    });
  }

  follow(sample: Sample, paint: () => void): void {
    const { video, at, next, url, keys, count, dropped } = sample;
    const deadline = performance.now() + Math.min(125, 3 * (next - at));
    const check = () => {
      this.request = undefined;
      if (this.previous !== sample || video.paused || video.seeking || video.readyState < 3 ||
          video.playbackRate !== 1 || video.currentSrc !== url || video.mediaKeys !== keys ||
          performance.now() > deadline) return;
      const quality = video.getVideoPlaybackQuality();
      if (quality.droppedVideoFrames !== dropped) return;
      if (quality.totalVideoFrames === count) this.request = requestAnimationFrame(check);
      else if (quality.totalVideoFrames === count + 1 && Math.abs(video.currentTime * 1000 - next) <= next - at &&
          mediaSourceSample(video, at, true) === next) paint();
    };
    this.request = requestAnimationFrame(check);
  }
}
