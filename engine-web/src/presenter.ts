import type { PresentationTime, RenderedFrame, TrackRenderer } from './contract.js';
import { advanceVideoTime, decodedTrackTime, nextVideoSample, subtitleOffsetMs, videoSampleTime } from './mp4-timeline.js';

import { mediaSourceClock, mediaSourceSample } from './media-source.js';
import { SeekRecovery } from './seek-recovery.js';
import { AvcPlayback, canReadAvc } from './avc-playback.js';
import { nextSample } from './frame.js';
import { OverlayCounter } from './overlay-counter.js';

// A seek can leave less than one 60 Hz refresh on the current
// picture. In that window the RGB decoder may expose either sample.
const shortTailMs = 1000 / 60;

// A browser may submit an RGB frame before its intended display time.
// Keep this hint out of the cross-platform rendering clock.
type Display = Pick<VideoFrameCallbackMetadata, 'presentationTime' | 'expectedDisplayTime' | 'presentedFrames'>;
type VideoTime = PresentationTime & {
  display?: Display | undefined;
  // Stable decoder count seen on two monitor polls without a callback.
  recoveredCount?: number | undefined;
};
type BufferedTime = VideoTime & {
  indexedPacket?: boolean;
  correction?: { source: HTMLVideoElement; url: string; keys: MediaKeys; at: number; reported: number; count: number; dropped: number };
};

// WebKit's GStreamer backend exposes an explicit "unspecified" transfer
// on its 8-bit RGB output. Unlike Firefox's untagged RGB frames, these
// packets carry the decoder timestamp in microseconds.
function trackRgb(frame: VideoFrame): boolean {
  return frame.format === 'BGRX' && frame.colorSpace?.matrix === 'rgb' &&
    String(frame.colorSpace.transfer) === 'unspecified';
}

// AVFoundation can expose a perfectly readable NV12 picture with no
// timestamp. Its callback names the frame, while totalVideoFrames can
// include a whole batch of pictures that have not yet been displayed.
function untimedNv12(frame: VideoFrame): boolean {
  return frame.format === 'NV12' && frame.timestamp === 0;
}

interface SeekPicture {
  positionMs: number;
  count: number | undefined;
  dropped: number | undefined;
  video: HTMLVideoElement;
  keys: MediaKeys;
  url: string;
  discontinuity: number;
  at: number;
  token: number;
  generation: number;
  nextChangeAtMs: number | null;
}

interface Snapshot {
  keys: MediaKeys | null | undefined;
  deferred: boolean;
  packet: VideoFrame | undefined;
  count: number | undefined;
  url: string | undefined;
}

// Render readable video and its masks in one canvas update. Overlay-only
// playback prepares masks using the median of the last five frame intervals.
export class FramePresenter {
  /** Feed fragmented MP4 timing at the same point the player appends to MSE. */
  static mediaSource = mediaSourceClock;

  private steps: number[] = [];
  private previous: BufferedTime | undefined;
  private readonly counter = new OverlayCounter();
  private confirmedSeek: SeekPicture | undefined;
  private prepared: { at: number; frame: RenderedFrame; painted?: boolean; seek?: SeekPicture } | undefined;
  // libass compares against its last render, which can still be queued.
  // Keep this set across pauses, seeks and resets until a mask reaches paint.
  private unpaintedOverlay = false;
  private cancelPreview: (() => void) | undefined;
  private finishPreview: (() => void) | undefined;
  private serial = 0;
  private boundary: number | null = null;
  private pending: VideoFrame | undefined;
  private paired: {
    source: HTMLVideoElement;
    url: string;
    timestamped: boolean;
    untimed: boolean;
    seeking?: boolean;
    frame: RenderedFrame;
    time: PresentationTime;
    count: number | undefined;
    clippedSubmission?: number | undefined;
    previewAt?: number | undefined;
    pinned: VideoFrame | undefined;
  } | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private overlayOnly = false;
  private callbackClock = false;
  private recovery: SeekRecovery | undefined;
  private playback: AvcPlayback | undefined;
  private running: Promise<RenderedFrame> | undefined;
  private waiting: { time: PresentationTime; resume: () => void; cancel: () => void } | undefined;
  private queued = 0;
  private replaced = 0;

  // RGB packets lack timestamps. Recover a missed callback only when
  // the decoder count still maps to an indexed sample near the clock.
  canSampleVideo(video: HTMLVideoElement): boolean {
    const last = this.paired;
    if (!last || last.source !== video || last.untimed || this.overlayOnly) return false;
    if (!this.callbackClock) return true;
    if (last.count === undefined || !Number.isSafeInteger(last.count) || last.count < 0 ||
        last.seeking || video.seeking || video.error || video.mediaKeys ||
        video.playbackRate !== 1 || !this.current(last.frame)) return false;
    const count = video.getVideoPlaybackQuality?.().totalVideoFrames;
    return count !== undefined && Number.isSafeInteger(count) && count >= last.count &&
      advanceVideoTime(video, last.time.mediaTimeMs, count - last.count) !== undefined;
  }

  // A callback can start before its counter advances. The count used by
  // the completed RGB pair is the baseline for the next recovery poll.
  indexedFrameCount(video: HTMLVideoElement): number | undefined {
    const last = this.paired;
    return this.callbackClock && last?.source === video && !last.seeking ? last.count : undefined;
  }

  // Some decoders count a submitted packet before it is readable.
  // The monitor can stop retrying as soon as its timestamp changes.
  packetTimeMs(video: HTMLVideoElement): number | undefined {
    const last = this.paired;
    if (last?.timestamped && last.source === video && last.url === video.currentSrc &&
        !last.seeking && !this.overlayOnly && !video.mediaKeys && video.playbackRate === 1)
      return last.time.mediaTimeMs;
  }

  queueStats(): { queued: number; replaced: number } {
    return { queued: this.queued, replaced: this.replaced };
  }

  private cancelQueue(): void {
    this.playback?.close();
    this.playback = undefined;
    this.recovery?.close();
    this.recovery = undefined;
    this.finishPreview?.();
    this.waiting?.cancel();
    this.waiting = undefined;
    this.running = undefined;
  }

  constructor(
    private engine: TrackRenderer,
    private paint: (frame: RenderedFrame, video?: VideoFrame) => void,
    private presentationLeadFrames: 0 | 1 = 1,
  ) {}

  reset(): void {
    this.cancelQueue();
    this.serial++;
    this.releaseVideo();
    this.overlayOnly = false;
    this.resetPrediction();
  }

  // Hold the entire previous pair during a short seek. Clearing just its
  // video layer would expose new pixels under an old set of masks.
  seek(target?: { video: HTMLVideoElement; discontinuity: number }): boolean {
    this.cancelQueue();
    this.serial++;
    this.pending?.close();
    this.pending = undefined;
    this.resetPrediction();
    if (!this.paired) {
      if (target) this.prepareSeek(target.video, target.discontinuity);
      return false;
    }
    this.paired.pinned?.close();
    this.paired.pinned = undefined;
    this.paired.seeking = true;
    // The browser can clear video.seeking before it delivers the first
    // decoded picture. Reserve the full seek grace period at the start.
    const source = this.paired.source;
    this.watchPlayback(source.seeking ? 500 : 250, source);
    if (this.paired.untimed && this.paired.url === source.currentSrc && source.seeking &&
        !source.paused && source.playbackRate === 1 && canReadAvc(source)) this.startAvc(source);
    if (target?.video === source && (this.callbackClock || this.paired.timestamped) &&
        this.paired.url === source.currentSrc && this.paired.time.discontinuity !== target.discontinuity &&
        source.seeking && !source.paused &&
        !source.mediaKeys && source.playbackRate === 1) this.prepareClearSeek(source, target.discontinuity);
    return true;
  }

  private startAvc(source: HTMLVideoElement): void {
    const url = source.currentSrc;
    const playback = new AvcPlayback(source, () => {
      const pair = this.paired;
      if (pair?.source === source && pair.url === url && !pair.seeking && pair.untimed &&
          this.playback === playback && !this.running && !this.pending &&
          this.current(pair.frame)) return pair.time.mediaTimeMs;
    }, (packet, mediaTimeMs) => {
      // The decoder may have started before the first callback of the
      // seek. Use the discontinuity of the confirmed predecessor.
      const discontinuity = this.paired!.time.discontinuity;
      void this.start({ mediaTimeMs, rate: 1, discontinuity, indexedPacket: true }, source, {
        packet, deferred: false, url, keys: null, count: undefined,
      }).catch(() => playback.close());
    });
    this.playback = playback;
  }

  // The clipped picture is usually readable at seeked. The first video
  // callback can be for its successor several refreshes later. Require
  // either the packet timestamp or an indexed RGB sample to identify it.
  private prepareClearSeek(video: HTMLVideoElement, discontinuity: number): void {
    const serial = this.serial;
    const position = video.currentTime * 1000;
    if (this.paired?.timestamped && !this.callbackClock) {
      this.recovery = SeekRecovery.start(video, () => this.paired?.time.discontinuity === discontinuity
        ? this.packetTimeMs(video) : undefined, () => {
        if (this.running || video.readyState < 2) return;
        const recoveredCount = video.getVideoPlaybackQuality?.().totalVideoFrames;
        void this.present({ mediaTimeMs: video.currentTime * 1000, rate: 1, discontinuity, recoveredCount }, video)
          .catch(() => { /* Keep the native video callback active. */ });
      });
    }
    const next = nextVideoSample(video, position);
    if (this.callbackClock && next === undefined) return;
    const before = this.callbackClock && next !== undefined && next - position <= shortTailMs
      ? video.getVideoPlaybackQuality?.() : undefined;
    const valid = () => serial === this.serial && this.paired?.seeking && !video.seeking && !video.paused &&
      !video.error && video.readyState >= 2 && video.playbackRate === 1 && !video.mediaKeys && !this.running &&
      video.currentSrc === this.paired.url && this.current(this.paired.frame);
    const time = { mediaTimeMs: position, rate: 1, discontinuity };
    const showRgb = (sample: VideoTime) => {
      void this.present(sample, video).catch(() => { /* Wait for the next callback. */ });
    };
    const defer = (action: () => void, delay: number) => {
      const timer = setTimeout(action, Math.ceil(delay));
      this.cancelPreview = () => clearTimeout(timer);
    };
    // Near the end of a clipped sample Firefox may expose its successor
    // before seeked. The RGB timestamp lacks subsecond precision. Require
    // both the indexed boundary and one decoder tick before advancing.
    const confirm = (clock: number, retry: boolean) => {
      this.cancelPreview = undefined;
      if (!valid() || !before || next === undefined) return;
      const now = video.currentTime * 1000;
      const quality = video.getVideoPlaybackQuality?.();
      if (now < clock || now > next || quality?.droppedVideoFrames !== before.droppedVideoFrames) return;
      // The first timer can beat the counter. Allow one more check.
      if (retry && quality.totalVideoFrames === before.totalVideoFrames)
        return defer(() => confirm(clock, false), shortTailMs / 2);
      if (quality.totalVideoFrames === before.totalVideoFrames + 1)
        showRgb({ ...time, mediaTimeMs: next, recoveredCount: quality.totalVideoFrames });
    };
    let settled = false;
    const show = () => {
      this.cancelPreview = undefined;
      const clock = video.currentTime * 1000;
      // A busy browser can dispatch seeked after the clock has moved.
      // Only extend the preview if the same indexed sample is still due.
      const delayed = Math.abs(clock - position) > 1;
      const boundary = delayed && !this.callbackClock ? nextVideoSample(video, position) : undefined;
      if (!valid() || (delayed && (boundary === undefined || clock < position || clock >= boundary)) ||
          (this.callbackClock && nextVideoSample(video, clock) !== next)) return;
      if (this.callbackClock) {
        if (next === undefined || clock < position || !before ||
            !Number.isSafeInteger(before.totalVideoFrames) || before.totalVideoFrames < 0 ||
            !Number.isSafeInteger(before.droppedVideoFrames) || before.droppedVideoFrames < 0 ||
            typeof video.requestVideoFrameCallback !== 'function') return showRgb(time);
        // A pending decoder notification can start the clock one task
        // after seeked. Check again before trusting a stationary sample.
        if (clock === position) {
          if (!settled) {
            settled = true;
            return defer(show, 0);
          }
          const quality = video.getVideoPlaybackQuality?.();
          if (quality?.totalVideoFrames === before.totalVideoFrames &&
              quality.droppedVideoFrames === before.droppedVideoFrames) return showRgb(time);
        }
        return defer(() => confirm(clock, true), next - clock);
      }
      const packet = this.capture(video, position);
      if (!packet) return;
      if (this.callbackClock || trackRgb(packet) || untimedNv12(packet) ||
          Math.abs(packet.timestamp / 1000 - video.currentTime * 1000) > 250) {
        packet.close();
        return;
      }
      if (delayed && advanceVideoTime(video, packet.timestamp / 1000, 1) !== boundary) {
        packet.close();
        return;
      }
      void this.start(time, video, { packet, deferred: false, url: video.currentSrc,
        keys: video.mediaKeys, count: undefined }).catch(() => { /* The next callback retries. */ });
    };
    this.cancelPreview = () => video.removeEventListener('seeked', show);
    video.addEventListener('seeked', show, { once: true });
  }

  // A protected picture stays on the native video plane. While the decoder
  // seeks, render only the indexed mask. A new picture, source change or
  // second seek invalidates the preview before it can touch the canvas.
  private prepareSeek(video: HTMLVideoElement, discontinuity: number): void {
    const { mediaKeys: keys, currentSrc: url } = video;
    if (!keys || !video.seeking || video.paused || video.playbackRate !== 1) return;
    const at = mediaSourceSample(video, video.currentTime * 1000);
    if (at === undefined) return;
    const time = { mediaTimeMs: at, rate: 1, discontinuity };
    const serial = this.serial;
    const before = video.getVideoPlaybackQuality?.();
    const count = before?.totalVideoFrames;
    const dropped = before?.droppedVideoFrames;
    let ready: RenderedFrame | undefined;
    const show = () => {
      this.cancelPreview = undefined;
      if (!ready || serial !== this.serial || video.seeking || video.paused || video.error ||
          video.readyState < 2 || video.playbackRate !== 1 || video.mediaKeys !== keys ||
          video.currentSrc !== url || mediaSourceSample(video, video.currentTime * 1000) !== at ||
          !this.current(ready)) return;
      this.commit(ready, at);
      if (this.presentationLeadFrames && serial === this.serial) {
        const quality = video.getVideoPlaybackQuality?.();
        const { token, generation, nextChangeAtMs } = ready;
        const seek = { video, keys, url, discontinuity, at, token, generation, nextChangeAtMs,
          positionMs: video.currentTime * 1000, count: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames };
        this.confirmedSeek = seek;
        // A seek near the end of a sample can skip its video callback.
        // Prepare the full successor now, but keep the clipped mask on
        // screen until the browser identifies the next picture.
        const next = mediaSourceSample(video, at, true);
        // Decoding an entire GOP during the seek can advance this
        // counter without advancing the visible picture.
        if (count !== undefined && count > 0 && count === seek.count && dropped === seek.dropped &&
            next !== undefined && next > at && next - at <= 250 &&
            video.currentTime * 1000 >= (at + next) / 2 && this.sameSeek(seek, video, discontinuity)) {
          void this.render({ ...time, mediaTimeMs: next }, true).then(frame => {
            if (serial === this.serial && this.confirmedSeek === seek && this.current(frame) &&
                (frame.kind === 'frame' || frame.kind === 'empty')) this.prepared = { at: next, frame, seek };
          }, () => { /* The callback retries. */ });
        }
      }
    };
    this.cancelPreview = () => video.removeEventListener('seeked', show);
    video.addEventListener('seeked', show, { once: true });
    void this.render(time, true).then(frame => {
      if (frame.kind === 'frame' || frame.kind === 'empty') ready = frame;
    }, () => { /* The regular presentation path retries and reports render errors. */ });
  }

  private watchPlayback(timeoutMs = 250, seeking?: HTMLVideoElement, playback?: HTMLVideoElement): void {
    clearTimeout(this.expiry);
    const target = seeking?.currentTime;
    const position = playback?.currentTime;
    const url = playback?.currentSrc;
    this.expiry = setTimeout(() => {
      // currentTime changes synchronously. The corresponding seeking event
      // can arrive one task after the previous target's timer expires.
      if (seeking?.seeking && !seeking.error && target !== seeking.currentTime) {
        this.watchPlayback(250);
        return;
      }
      // A long GOP can take longer than the next seek command to decode.
      // HAVE_METADATA exposes the old pixels. Keep their masks until the
      // decoder progresses, with a hard limit for a stuck or lost source.
      if (seeking?.seeking && seeking.readyState === 1 && !seeking.error) {
        this.watchPlayback(1500);
        return;
      }
      // A newer callback can be waiting on a slow render. Keep the two
      // layers together for one more interval, never indefinitely if the
      // worker has stopped responding while callbacks keep arriving.
      if (playback && this.pending && this.waiting && !playback.mediaKeys && !playback.seeking &&
          !playback.error && playback.currentSrc === url && position !== undefined && playback.currentTime > position) {
        this.watchPlayback(250);
        return;
      }
      // WebKit can stop notifying while decoded frames keep advancing.
      // Refresh from a timestamped packet instead of uncovering native
      // video behind the last subtitle. Stalled sources still time out.
      const last = this.paired;
      if (playback && last && !last.seeking && !this.running && this.canSampleVideo(playback) &&
          !playback.mediaKeys && !playback.paused && !playback.seeking && !playback.error &&
          playback.readyState >= 2 && playback.currentSrc === url && this.current(last.frame) &&
          position !== undefined && playback.currentTime > position) {
        const time = { ...last.time, mediaTimeMs: playback.currentTime * 1000 };
        // composite() already unpins its own packet on failure. A newer
        // seek may have supplied another packet by the time this settles.
        void this.present(time, playback).catch(() => {
          if (this.paired === last) this.releaseVideo();
        });
        return;
      }
      this.releaseVideo();
    }, timeoutMs);
  }

  private resetPrediction(): void {
    this.cancelPreview?.();
    this.cancelPreview = undefined;
    this.confirmedSeek = undefined;
    this.counter.reset();
    this.steps = [];
    this.previous = this.prepared = undefined;
    this.boundary = null;
  }

  private current(frame: Pick<RenderedFrame, 'token' | 'generation'>): boolean {
    const { token, generation } = this.engine.stats();
    return frame.token === token && frame.generation === generation;
  }

  private releaseVideo(): void {
    this.playback?.close();
    this.playback = undefined;
    this.recovery?.close();
    this.recovery = undefined;
    this.finishPreview?.();
    if (this.paired?.seeking) {
      this.cancelPreview?.();
      this.cancelPreview = undefined;
    }
    clearTimeout(this.expiry);
    this.pending?.close();
    this.pending = undefined;
    if (this.paired) {
      this.paired.pinned?.close();
      // A timed-out seek must discard the masks as well as the old video.
      this.paint({ ...this.paired.frame, kind: this.paired.seeking ? 'empty' : 'unchanged' });
      this.paired = undefined;
    }
  }

  private capture(video: HTMLVideoElement, at: number, pinned?: VideoFrame): VideoFrame | undefined {
    // A retry must reuse the originally validated native successor.
    // The browser may already expose a different picture.
    if (pinned) return this.recovery?.select(pinned, undefined) ?? pinned;
    if (this.overlayOnly || typeof VideoFrame === 'undefined' || video.mediaKeys ||
        video.seeking || video.readyState < 2) return;
    let frame: VideoFrame;
    try {
      frame = new VideoFrame(video);
    } catch {
      // Cross-origin and protected sources can still use the subtitle overlay.
      this.overlayOnly = true;
      return;
    }
    const transfer = frame.colorSpace?.transfer;
    // Some decoders expose 8-bit RGB with only whole-second timestamps.
    // Use the callback and, after seeks, the source sample table.
    this.callbackClock = !transfer && ['BGRA', 'BGRX', 'RGBA', 'RGBX'].includes(frame.format ?? '');
    const sdr = transfer && ['bt709', 'iec61966-2-1', 'smpte170m'].includes(transfer);
    if (this.recovery && this.paired?.timestamped && this.paired.source === video &&
        sdr && !untimedNv12(frame) && Math.abs(frame.timestamp / 1000 - at) <= 250) {
      // A queued callback must not consume the pending preview.
      if (this.paired.seeking && this.running) return frame;
      return this.recovery.select(frame, this.paired.seeking ? undefined : this.paired.time.mediaTimeMs);
    }
    if (this.callbackClock || (sdr && (untimedNv12(frame) || Math.abs(frame.timestamp / 1000 - at) <= 250)) ||
        (trackRgb(frame) && Number.isFinite(frame.timestamp))) return frame;
    frame.close();
  }

  private commit(frame: RenderedFrame, at: number, video?: VideoFrame): void {
    if (frame.kind === 'held') {
      if (this.boundary !== null && at >= this.boundary) {
        this.paint({ ...frame, kind: 'empty' }, video);
        this.boundary = null;
      } else if (video) this.paint(frame, video);
      return;
    }
    this.boundary = frame.nextChangeAtMs;
    this.paint(frame, video);
    this.unpaintedOverlay = false;
  }

  // The decoder monitor and the browser callback can report the same
  // picture in either order. Check the last completed paint, including
  // when the second notification was queued while the first was drawing.
  private alreadyPainted(time: VideoTime, video: HTMLVideoElement, at: number): boolean {
    const last = this.paired;
    return !!last && !last.seeking && !video.paused && video.playbackRate === 1 &&
      time.rate === 1 && last.time.rate === 1 && last.source === video && last.url === video.currentSrc &&
      time.discontinuity === last.time.discontinuity &&
      (last.time.mediaTimeMs === at || !!this.recovery?.stale(last.time.mediaTimeMs, at)) &&
      last.frame.kind !== 'held' && this.current(last.frame);
  }

  // Native video and a transparent canvas can be latched independently even
  // inside the same rVFC. Pin the decoded frame before awaiting the worker.
  private async composite(
    time: BufferedTime, video: VideoFrame, source: HTMLVideoElement,
    count: number | undefined, indexedTime: number | undefined, lateSubmission?: number,
  ): Promise<RenderedFrame> {
    // AVFoundation can deliver a pre-seek callback after seeked, even
    // with a positive presentationTime. An untimed packet cannot prove
    // which picture it carries. Keep the existing pair and seek timeout
    // until the first callback near the new playback position.
    if (this.paired?.seeking && this.paired.source === source && time.display && time.rate > 0 &&
        untimedNv12(video) && Math.abs(time.mediaTimeMs - source.currentTime * 1000) >= 250 * Math.max(1, time.rate)) {
      video.close();
      return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
    }
    const serial = ++this.serial;
    this.pending?.close();
    this.pending = video;
    this.previous = this.prepared = undefined;
    // A paused seek can spend the whole interval loading the first font.
    // The worker has its own deadline. Seek and reset still close the packet.
    if (!time.rate && source.paused) clearTimeout(this.expiry);
    else this.watchPlayback(250, undefined, source);
    try {
      const url = source.currentSrc;
      // Keep later callbacks in the normal presentation queue while the
      // decoder finishes the first pair. Never postpone a due successor.
      const retry = this.paired?.seeking && this.paired.timestamped && !this.callbackClock &&
        time.rate === 1 && !untimedNv12(video) && this.recovery?.waitForPreview(video.timestamp);
      if (retry) {
        const ready = await retry;
        if (serial !== this.serial || this.pending !== video || source.seeking || source.currentSrc !== url ||
            source.paused || source.error || source.mediaKeys || source.playbackRate !== 1 || source.readyState < 2)
          return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
        if (ready) {
          video = this.capture(source, time.mediaTimeMs, video) ?? video;
          this.pending = video;
        }
      }
      const untimed = !!time.indexedPacket || untimedNv12(video);
      let at = untimed ? time.mediaTimeMs : this.callbackClock ? indexedTime ?? time.mediaTimeMs : video.timestamp / 1000;
      const last = this.paired;
      const resumed = last?.time.rate === 0 && time.rate > 0;
      const jumped = last?.time.discontinuity !== time.discontinuity;
      if ((jumped && !last?.seeking) || resumed || time.rate !== 1 || !untimed ||
          source !== last?.source || last.url !== url) {
        this.playback?.close();
        this.playback = undefined;
      }
      if (this.playback && time.display && last && !last.seeking && this.current(last.frame) &&
          at <= last.time.mediaTimeMs + 0.001 && last.time.mediaTimeMs - at < 250) {
        return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: last.frame.nextChangeAtMs };
      }
      // A stale decoder callback can point far outside the playing interval.
      // Anchor it to the media clock and the previous sample in the source.
      const clock = source.currentTime * 1000;
      const outlier = Math.abs(at - clock) >= 250 * Math.max(1, time.rate);
      const trackTime = trackRgb(video);
      // After a live seek WebKit reports the requested time even when it
      // clips a sample. The NV12 picture still starts at the original PTS.
      const needsIndex = untimed ? jumped || resumed || !time.rate
        : this.callbackClock && indexedTime === undefined && (!time.rate || resumed || jumped || outlier);
      if (trackTime || needsIndex) {
        const staleCallback = this.callbackClock && outlier;
        const after = staleCallback && !jumped && time.rate > 0 ? last.time.mediaTimeMs : undefined;
        at = trackTime ? await decodedTrackTime(source, at)
          : await videoSampleTime(source, staleCallback ? clock : at, after, untimed && canReadAvc(source));
        if (serial !== this.serial || source.seeking || source.currentSrc !== url || !this.pending)
          return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
      }
      // A timestamped packet can only be identified after capture.
      const timestamped = !this.callbackClock && !trackTime && !untimed;
      if (timestamped && last?.timestamped && (time.display || time.recoveredCount !== undefined) &&
          this.alreadyPainted(time, source, at))
        return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: last.frame.nextChangeAtMs };
      const sample = { rate: time.rate, discontinuity: time.discontinuity, mediaTimeMs: at };
      const offset = this.callbackClock ? subtitleOffsetMs(source) : 0;
      // AVFoundation's untimed NV12 packets can still have an exact MP4
      // successor. Prepare its masks off the display path, but never use a
      // browser frame count or a guessed interval to select the next picture.
      const indexed = this.callbackClock || (untimed && (time.display || time.indexedPacket) && !outlier);
      const next = indexed && !jumped && time.rate === 1 && !source.paused && !source.mediaKeys
        ? advanceVideoTime(source, at, 1) : undefined;
      const renderTime = offset ? { ...sample, mediaTimeMs: at + offset } : sample;
      if (next !== undefined) nextSample.set(renderTime, next + offset);
      // A clipped sample may arrive on both seek and resume.
      const repeat = resumed && !jumped && last.time.mediaTimeMs === at &&
        last.frame.kind !== 'held' && this.current(last.frame);
      let frame: RenderedFrame = repeat
        ? { ...last.frame, kind: 'unchanged' }
        : await this.render(renderTime);
      const superseded = () => serial !== this.serial || source.seeking || source.currentSrc !== url;
      if (superseded()) return frame;
      // A clipped preview and its successor can reach the same
      // refresh. Capture and render first, then give the previous pair
      // its remaining display time, reserving one refresh for upload.
      // Stop once playback catches up. The RGB path waits at most half a refresh.
      let paced = false;
      const lead = last?.previewAt !== undefined ? at - source.currentTime * 1000 : 0;
      const successor = last?.previewAt !== undefined ? advanceVideoTime(source, last.time.mediaTimeMs, 1) : undefined;
      if (last?.previewAt !== undefined && !jumped && time.rate === 1 && source.playbackRate === 1 &&
          !source.paused && !source.mediaKeys && source === last.source && url === last.url &&
          lead > 0 && lead <= shortTailMs && successor !== undefined &&
          Math.abs(Math.round(successor * 1000) - Math.round(at * 1000)) <= 1) {
        const elapsed = performance.now() - last.previewAt;
        const remaining = at - last.time.mediaTimeMs - shortTailMs - elapsed;
        // Keep a timestamped preview until the media boundary when
        // possible. Bound total preview time to one refresh, including
        // time already spent rendering the successor.
        const budget = timestamped
          ? Math.min(shortTailMs - elapsed, Math.max(shortTailMs / 2 - elapsed, lead))
          : shortTailMs / 2;
        const wait = Math.min(budget, remaining);
        if (wait > 0) {
          paced = true;
          this.unpaintedOverlay = true;
          await new Promise<void>(resolve => {
            this.finishPreview = () => {
              clearTimeout(timer);
              this.finishPreview = undefined;
              resolve();
            };
            const timer = setTimeout(this.finishPreview, Math.ceil(wait));
          });
          if (superseded() || !this.pending || source.mediaKeys || source.error || source.paused ||
              source.playbackRate !== 1 || source.readyState < 2) return frame;
        }
      }
      // Installing a font can invalidate the first render after a seek.
      // There is no next callback while paused. Reuse the same pixels and
      // sample once, without crossing a track change or reviving a seek.
      if (!time.rate && source.paused && this.pending && !this.current(frame) &&
          this.engine.stats().token === frame.token) {
        frame = await this.render(renderTime);
        if (superseded()) return frame;
      }
      if (!this.current(frame)) {
        this.releaseVideo();
        return frame;
      }
      if (!this.pending) {
        // The watchdog exposed native video. Avoid overlaying a subtitle
        // whose next event boundary has already passed on that video.
        if (frame.nextChangeAtMs !== null && source.currentTime * 1000 + offset >= frame.nextChangeAtMs)
          this.commit({ ...frame, kind: 'empty' }, at);
        else this.commit(frame, at);
        return frame;
      }
      try {
        // Use the first resolved MP4 sample after a seek as the new
        // counter origin. Never advance an index from the previous seek.
        const anchor = jumped && this.callbackClock && count !== undefined &&
          advanceVideoTime(source, at, 0) !== undefined;
        const origin = !time.rate || indexedTime !== undefined || repeat || anchor ? count : undefined;
        // A callback can repeat the clipped seek sample after the decoder
        // exposes the next RGB picture. Keep the original pixels and masks
        // together until their sample changes, including during a live seek.
        const held = !jumped && last?.time.mediaTimeMs === at ? last.pinned : undefined;
        // On resume Firefox can announce the next sample before its
        // decoder tick. The paused pair is still on the canvas. Let the
        // monitor start promptly without re-uploading those same pixels.
        const visible = repeat && held && time.display && time.rate === 1 && source.playbackRate === 1 &&
          !source.paused && last.source === source && last.url === url && !last.seeking &&
          origin !== undefined && origin === last.count;
        if (!visible) this.commit(frame, at, held ?? video);
        // A pause or a font redraw can expose the next RGB picture while
        // both clocks still name this sample. Retain one indexed picture.
        const pinned = held ?? (this.callbackClock && (!time.rate || origin !== undefined) ? video : undefined);
        if (!held) last?.pinned?.close();
        const clippedSubmission = anchor && at < time.mediaTimeMs - 0.001 ? lateSubmission : undefined;
        const preview = timestamped ? (jumped && last?.seeking) : paced || (anchor && last?.seeking);
        const previewAt = preview && time.rate === 1 &&
          source.playbackRate === 1 && !source.paused ? performance.now() : undefined;
        this.paired = { source, url, timestamped, frame, untimed, time: sample, count: origin, pinned,
          clippedSubmission, previewAt };
        if (untimed && !this.playback && time.display && time.rate === 1 && !source.paused &&
            source.playbackRate === 1 && !source.seeking && canReadAvc(source)) this.startAvc(source);
        if (!time.rate) clearTimeout(this.expiry);
        // Safari can leave over 250 ms between the clipped seek picture
        // and the next callback. An untimed packet cannot be resampled.
        else if (untimed && jumped) this.watchPlayback(500, undefined, source);
      } catch {
        // VideoFrame texture upload is unavailable on some WebGL backends.
        this.overlayOnly = true;
        this.releaseVideo();
        this.commit(frame, at);
      }
      return frame;
    } catch (error) {
      if (serial === this.serial) this.releaseVideo();
      throw error;
    } finally {
      if (this.pending === video) {
        if (this.paired?.pinned !== video) video.close();
        this.pending = undefined;
      }
    }
  }

  // Pin the picture at notification time, even while the worker is busy.
  // One waiting frame absorbs a short overrun without building up latency.
  present(input: VideoTime, video?: HTMLVideoElement): Promise<RenderedFrame> {
    let time: BufferedTime = input;
    this.counter.cancel();
    if (video?.seeking || (this.paired && video && video.readyState < 2)) {
      return Promise.resolve({ ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null });
    }
    // A clipped seek can return the requested clock as the first callback.
    // Use the original PTS only at a discontinuity, pause or first resume.
    const previous = this.paired?.time ?? this.previous;
    // With encrypted video Firefox can report a decoded batch several
    // hundred ms ahead, then return to the playing sample on the next
    // callback. Allow a scheduled display lead and coarse media clocks.
    // Correct only when the buffered fragment covers the playing time.
    // The player can reuse the last raw callback for a pause or font
    // redraw, even if it named the end of a decoded batch. Keep the
    // buffered playback clock only on the same side of the seek.
    const redraw = video?.mediaKeys && video.paused && !time.rate && !time.display &&
      previous?.discontinuity === time.discontinuity &&
      Math.abs(previous.mediaTimeMs - video.currentTime * 1000) <= 125;
    const clock = video?.mediaKeys && (redraw || (!video.paused && time.rate > 0 && time.display))
      ? video.currentTime * 1000 : undefined;
    const lead = time.display ? Math.max(0, time.display.expectedDisplayTime - time.display.presentationTime) : 0;
    const future = clock !== undefined && time.mediaTimeMs - clock > (125 + lead) * Math.max(1, time.rate);
    if (video?.mediaKeys && time.display && clock !== undefined && !future && lead > 0 && time.rate === 1 &&
        time.mediaTimeMs - clock > lead && previous?.discontinuity === time.discontinuity) {
      const confirmed = this.counter.intervening(video, clock, time.mediaTimeMs, time.display);
      if (confirmed !== undefined) {
        const correction = { source: video, url: video.currentSrc, keys: video.mediaKeys,
          reported: time.mediaTimeMs, ...confirmed };
        time = { ...time, correction, mediaTimeMs: confirmed.at };
      }
    }
    // The player can replay the last callback on pause and on font changes.
    // Reuse a correction only while the same indexed sample remains visible.
    const correction = this.previous?.correction;
    if (video && redraw && clock !== undefined && correction?.source === video &&
        correction.url === video.currentSrc && correction.keys === video.mediaKeys &&
        correction.reported === time.mediaTimeMs && mediaSourceSample(video, clock) === correction.at &&
        Math.abs((mediaSourceSample(video, correction.at, true) ?? NaN) - correction.reported) <= 0.001) {
      const quality = video.getVideoPlaybackQuality?.();
      if (quality?.totalVideoFrames === correction.count && quality.droppedVideoFrames === correction.dropped)
        time = { ...time, correction, mediaTimeMs: correction.at };
    }
    if (video && (future || !time.rate || !previous?.rate || previous.discontinuity !== time.discontinuity)) {
      const pts = mediaSourceSample(video, future ? clock : time.mediaTimeMs);
      if (pts !== undefined) {
        const confirmed = future && lead === 0 && time.display && time.rate === 1 &&
          previous?.discontinuity === time.discontinuity ? this.counter.successor(video, pts, clock) : undefined;
        time = { ...time, mediaTimeMs: confirmed ?? pts };
      }
    }
    if (!this.running) return this.start(time, video);
    if (this.waiting) {
      this.replaced++;
      this.waiting.cancel();
    }
    this.queued++;
    const { token, generation } = this.engine.stats();
    // A queued RGB capture must go through the same clock and counter
    // checks as an idle presenter. Its timestamp alone cannot identify it.
    const deferCapture = video && !video.mediaKeys && this.callbackClock && time.rate > 0 &&
      (time.rate <= 1 || (time.mediaTimeMs > video.currentTime * 1000 &&
        (this.paired?.count === undefined || this.paired.time.discontinuity !== time.discontinuity)));
    const snapshot: Snapshot = {
      keys: video?.mediaKeys,
      deferred: !!deferCapture,
      url: video?.currentSrc,
      count: video && !video.mediaKeys ? video.getVideoPlaybackQuality?.().totalVideoFrames : undefined,
      packet: video && !deferCapture ? this.capture(video, time.mediaTimeMs) : undefined,
    };
    return new Promise((resolve, reject) => {
      const cancel = () => {
        snapshot.packet?.close();
        resolve({ token, generation, kind: 'unchanged', nextChangeAtMs: null });
      };
      this.waiting = {
        time, cancel,
        resume: () => {
          const stats = this.engine.stats();
          if (stats.token !== token || stats.generation !== generation || video?.seeking ||
              video?.currentSrc !== snapshot.url || video?.mediaKeys !== snapshot.keys ||
              (snapshot.keys && video && (video.error || (time.rate > 0 && video.paused)))) {
            cancel();
            return;
          }
          this.start(time, video, snapshot).then(resolve, reject);
        },
      };
    });
  }

  private start(time: BufferedTime, video?: HTMLVideoElement, snapshot?: Snapshot): Promise<RenderedFrame> {
    const job = this.draw(time, video, snapshot);
    this.running = job;
    const finish = () => {
      if (this.running !== job) return;
      this.running = undefined;
      const next = this.waiting;
      this.waiting = undefined;
      next?.resume();
    };
    void job.then(finish, finish);
    return job;
  }

  private async draw(time: BufferedTime, video?: HTMLVideoElement, snapshot?: Snapshot): Promise<RenderedFrame> {
    const last = this.paired;
    const display = time.display;
    const displayDue = display && display.expectedDisplayTime > 0 && display.presentationTime > 0
      ? display.expectedDisplayTime <= display.presentationTime : undefined;
    const canCount = video && !video.mediaKeys && !this.overlayOnly && (this.callbackClock || !last);
    const counter = () => canCount ? video.getVideoPlaybackQuality?.().totalVideoFrames : undefined;
    // A queued notification can be several pictures old by the time the
    // renderer is free. Its presentation timestamp cannot bound a later
    // capture when the decoder has already advanced past that notification.
    const overtaken = (value: number | undefined) => snapshot?.deferred && value !== undefined &&
      snapshot.count !== undefined && value > snapshot.count;
    const indexed = (value: number | undefined) => {
      if (!video || !this.callbackClock || value === undefined ||
          last?.count === undefined || last.time.discontinuity !== time.discontinuity) return;
      const estimate = advanceVideoTime(video, last.time.mediaTimeMs, value - last.count);
      // A seek can charge the clipped sample to the counter a task late.
      // If the callback is itself ahead of playback, a still later sample
      // cannot be visible at normal speed. Rebase on the confirmed MP4 PTS.
      if (estimate === undefined || time.rate <= 0 || time.rate > 1 || overtaken(value)) return estimate;
      const clock = video.currentTime * 1000;
      // Firefox may trim the first decoded picture on resume. The
      // count then advances once while the clock skips several samples.
      // Use the callback's exact indexed successor or, for a clipped
      // callback, wait for the next boundary after a confirmed tick.
      if (last.source === video && last.time.rate === 0 && time.rate === 1 && !last.seeking && !video.paused &&
          value >= last.count && value <= last.count + 1) {
        const elapsed = advanceVideoTime(video, estimate, 2);
        if (elapsed !== undefined && elapsed <= clock) {
          const next = nextVideoSample(video, clock);
          if (next !== undefined && display && Math.abs(next - time.mediaTimeMs) <= 0.001) return next;
          if (next !== undefined && value > last.count && time.mediaTimeMs >= elapsed && time.mediaTimeMs < next &&
              advanceVideoTime(video, elapsed, 1) === next && next - clock <= clock - elapsed) return next;
        }
      }
      // At a clipped seek the first real picture can already belong to
      // the previous count. Require the exact adjacent MP4 timestamp and
      // a callback submitted for immediate display before rebasing.
      // A late first tick can also absorb a submission. In that case
      // both the submission delta and the source index must agree.
      const missed = display && last.clippedSubmission !== undefined && value > last.count &&
        display.presentedFrames - last.clippedSubmission === value - last.count + 1;
      if ((displayDue || missed) && estimate <= clock && time.mediaTimeMs > clock) {
        const next = advanceVideoTime(video, estimate, 1);
        if (next !== undefined && Math.abs(next - time.mediaTimeMs) <= 0.001) return next;
      }
      if (time.mediaTimeMs > clock && estimate > time.mediaTimeMs + 0.001)
        return advanceVideoTime(video, time.mediaTimeMs, 0) ?? estimate;
      // The opposite race includes the following sample in the initial
      // count. Require both clocks to have crossed the next real boundary.
      if (value > last.count && estimate < Math.min(clock, time.mediaTimeMs)) {
        const next = advanceVideoTime(video, estimate, 1);
        if (next !== undefined && next <= clock && next <= time.mediaTimeMs + 0.001) return next;
      }
      return estimate;
    };
    let count = snapshot && !snapshot.deferred ? snapshot.count : counter();
    let at = indexed(count);
    // A clipped notification can precede the first decoder tick. Keep
    // the paused index so the tick can still recover the resume sample.
    if (video && display && last?.source === video && last.time.rate === 0 && time.rate === 1 &&
        count === last.count && at !== undefined && at === last.time.mediaTimeMs && !last.seeking) {
      const elapsed = advanceVideoTime(video, at, 2);
      const clock = video.currentTime * 1000;
      if (elapsed !== undefined && elapsed <= clock && time.mediaTimeMs >= elapsed)
        return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
    }
    // After a wait the callback still refers to the original sample.
    // Apply each observed increment once instead of clamping a new count
    // to that stale callback or charging the same correction twice.
    const updateCount = (value: number | undefined) => {
      if (value === count) {
        // The media clock can cross the boundary while the counter stays
        // put. Re-evaluate the independent clock evidence after the wait.
        const confirmed = indexed(value);
        if (confirmed !== undefined && at !== undefined && confirmed > at) at = confirmed;
        return;
      }
      const next = video && at !== undefined && count !== undefined && value !== undefined
        ? advanceVideoTime(video, at, value - count) : undefined;
      at = next ?? indexed(value);
      count = value;
    };
    if (snapshot && !snapshot.deferred) {
      if (video && snapshot.packet) return this.composite(time, snapshot.packet, video, count, at);
      this.releaseVideo();
      // An encrypted callback has no captured packet, but still needs
      // the same media element to look up VFR boundaries and track ticks.
      return this.presentOverlay(time, snapshot.keys ? video : undefined);
    }
    // Firefox can send a callback after recovery already painted this
    // picture, or before the next counter tick. A second capture would
    // upload the pinned picture again and delay the next monitor poll.
    if (video && last?.pinned && last.clippedSubmission === undefined && count !== undefined &&
        count === last.count && (display || time.recoveredCount === count) &&
        at !== undefined && this.alreadyPainted(time, video, at))
      return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: last.frame.nextChangeAtMs };
    if (video && this.callbackClock && !this.overlayOnly && time.rate > 0 &&
        (at === undefined || (time.rate <= 1 && at !== last?.time.mediaTimeMs))) {
      // Firefox may count the new picture a few milliseconds before it
      // becomes readable. Never pin those old pixels for a future sample.
      const clock = video.currentTime * 1000;
      const delay = ((at ?? time.mediaTimeMs) - clock) / time.rate;
      // A scheduled callback can already expose the indexed picture.
      // If the decoder and callback agree, another timer may skip it.
      const tick = display && delay > 0 && time.rate === 1 && last?.source === video &&
        !last.seeking && last.count !== undefined && count === last.count + 1 &&
        at !== undefined && nextVideoSample(video, clock) === at;
      const counted = tick && delay <= shortTailMs;
      const buffered = !video.mediaKeys && at === undefined && display && last?.source === video &&
        last.time.discontinuity === time.discontinuity &&
        time.mediaTimeMs - clock > 125 + Math.max(0, display.expectedDisplayTime - display.presentationTime)
        ? mediaSourceSample(video, clock) : undefined;
      const batch = buffered !== undefined && buffered === last?.time.mediaTimeMs;
      if (time.rate <= 1 && time.mediaTimeMs > clock &&
          (batch || last?.seeking || (at !== undefined && displayDue !== undefined))) {
        // After a decoder flush Firefox can announce a picture several
        // samples ahead and immediately follow it with an earlier one.
        // Waiting for that first timestamp would block the valid callback.
        // An MSE URL has no file index. After the clipped seek sample,
        // verify the next PTS in the buffered fragment before skipping.
        const next = batch ? mediaSourceSample(video, buffered, true) : nextVideoSample(video, clock);
        if (next !== undefined && time.mediaTimeMs > next + 0.001) {
          // A far-future Firefox callback can consume the only notification
          // for a valid decoder tick. Keep the indexed successor only when
          // the same source advanced exactly once. The normal clock wait
          // and counter recheck below still apply to this early picture.
          // A due post-seek callback can name the end of a much
          // shorter batch. Require two further indexed boundaries
          // beyond the counted picture, allowing for PTS truncation.
          const end = counted && displayDue ? advanceVideoTime(video, next, 2) : undefined;
          const outlier = time.mediaTimeMs - clock >= 250 || (end !== undefined && time.mediaTimeMs + 0.001 >= end);
          const adjacent = counted && at === next && outlier &&
            video.playbackRate === 1 && !video.paused && last.url === video.currentSrc &&
            last.time.rate === 1 && advanceVideoTime(video, last.time.mediaTimeMs, 1) === at;
          if (!adjacent) return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
        }
      }
      // A confirmed RGB tick can be readable while the media clock still
      // reports the preceding picture, including the paused sample on
      // resume. Only skip the wait for the next indexed picture.
      const sampled = !display && !video.paused && time.recoveredCount === count && time.rate === 1 &&
        video.playbackRate === 1 && last?.source === video &&
        (last.time.rate === 1 || last.time.rate === 0) && !last.seeking &&
        last.time.discontinuity === time.discontinuity && last.url === video.currentSrc &&
        count !== undefined && last.count !== undefined && count === last.count + 1 &&
        time.mediaTimeMs === clock && at !== undefined && nextVideoSample(video, clock) === at;
      // During a seek the callback may already be displaying the first
      // complete sample while currentTime is still on the clipped tail.
      // Another timer here risks capturing the following RGB picture.
      const firstDue = (displayDue || (!display && count !== undefined && time.recoveredCount === count)) &&
        at === undefined && last?.seeking && last.source === video &&
        last.url === video.currentSrc && time.rate === 1 && video.playbackRate === 1 &&
        delay > 0 && delay <= shortTailMs && Math.abs((nextVideoSample(video, clock) ?? NaN) - time.mediaTimeMs) <= 0.001;
      const due = firstDue || sampled ||
        ((displayDue || counted) && at !== undefined && Math.abs(at - time.mediaTimeMs) <= 0.001);
      if (!due && delay > 0 && delay < 250) {
        // Firefox's playback clock can stay on the preceding sample for
        // a whole frame. Once the counter and the MP4 index both confirm
        // the scheduled picture, wait only until its display deadline.
        const scheduled = tick && at !== undefined && displayDue === false && !snapshot && delay <= 2 * shortTailMs &&
          video.playbackRate === 1 && !video.paused && last.url === video.currentSrc &&
          Math.abs(time.mediaTimeMs - at) <= 0.001 &&
          advanceVideoTime(video, last.time.mediaTimeMs, 1) === at;
        const remaining = scheduled ? display.expectedDisplayTime - performance.now() : NaN;
        const wait = remaining > 0 && remaining < delay ? remaining : delay;
        const serial = ++this.serial;
        await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)));
        if (serial !== this.serial || video.seeking || video.paused)
          return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
        const after = counter();
        // A single tick can belong to the requested sample. Once the clock
        // has passed it or another callback is queued, a tick during the
        // wait could belong to the next picture. Wait for a fresh origin.
        if (at === undefined && last?.seeking && time.rate <= 1 &&
            count !== undefined && after !== undefined &&
            (after - count > 1 || (after > count && (this.waiting || video.currentTime * 1000 > time.mediaTimeMs))))
          return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
        updateCount(after);
      }
    }
    // When the compositor already submitted this exact picture, pin it
    // now. Reacquiring on a late counter tick can charge the same picture
    // twice or replace it with a different one under the old callback.
    const submitted = video && displayDue && time.rate > 0 && time.rate <= 1 &&
      at !== undefined && at > video.currentTime * 1000 && Math.abs(at - time.mediaTimeMs) <= 0.001;
    let packet = video && this.capture(video, time.mediaTimeMs);
    if (submitted && video && packet && !snapshot?.deferred) {
      // The submitted picture may be readable before its decoder tick.
      // Account for that tick once, so a slow render cannot double-count it.
      // A single notification can span more than one sample. Count the
      // observed steps first and only fill the confirmed one-tick gap.
      if (last?.count !== undefined && count !== undefined && count >= last.count &&
          last.time.discontinuity === time.discontinuity &&
          advanceVideoTime(video, last.time.mediaTimeMs, count - last.count + 1) === at) {
        // Firefox can copy the previous RGB pixels and advance the counter
        // inside new VideoFrame(video). Retry once on that exact tick, still
        // using the submitted PTS. A second tick needs a fresh notification.
        if (count === last.count && last.source === video && last.url === video.currentSrc &&
            !video.paused && time.rate === 1 && video.playbackRate === 1) {
          const after = counter();
          if (after !== count) {
            packet.close();
            packet = after === count + 1 ? this.capture(video, time.mediaTimeMs) : undefined;
            if (!packet || counter() !== after) {
              packet?.close();
              return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
            }
          }
        }
        count++;
      }
      return this.composite(time, packet, video, count, at);
    }
    // A deferred submission can already expose the following picture.
    // Its counter may change during capture or one task later, so verify
    // the count even when the queued callback was due immediately.
    let lateSubmission: number | undefined;
    const liveSeek = this.callbackClock && count !== undefined && time.rate > 0 &&
      last?.time.discontinuity !== time.discontinuity;
    // A monitor tick or a matching callback confirms the immediate
    // successor. Verify the count again below without yielding the
    // captured packet to another timer. Queued and seek frames still
    // need the stabilization turn.
    const confirmed = video && !video.paused && !snapshot && time.rate === 1 &&
      video.playbackRate === 1 && last?.source === video && !last.seeking && last.count !== undefined &&
      count === last.count + 1 && at !== undefined &&
      advanceVideoTime(video, last.time.mediaTimeMs, 1) === at &&
      (display ? Math.abs(time.mediaTimeMs - at) <= 0.001 : time.recoveredCount === count);
    if (!confirmed && video && packet && (at !== undefined || liveSeek) && time.rate <= 1) {
      const serial = ++this.serial;
      this.pending?.close();
      this.pending = packet;
      await new Promise(resolve => setTimeout(resolve, 0));
      if (serial !== this.serial || this.pending !== packet)
        return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
      this.pending = undefined;
      // A late first count belongs to the clipped seek sample only until
      // the next callback arrives. Its picture is already queued and must
      // receive the increment when it starts.
      if (liveSeek && !this.waiting) {
        const settled = counter();
        if (count !== undefined && settled === count + 1) lateSubmission = display?.presentedFrames;
        // A running seek preview captured the clipped picture. A tick
        // during acquisition belongs to its successor, even if the
        // first display notification has not arrived yet.
        const clock = video.currentTime * 1000;
        const preview = last?.seeking && !display && time.recoveredCount === undefined &&
          clock > time.mediaTimeMs && clock - time.mediaTimeMs <= 1;
        if (!preview || count === undefined || settled !== count + 1) count = settled;
      }
    }
    // If playback advanced during acquisition, retry with the new counter.
    for (let i = 0; video && packet && at !== undefined && i < 2; i++) {
      const after = counter();
      const before = at;
      const previousCount = count;
      updateCount(after);
      if (after === previousCount && at === before) break;
      packet.close();
      packet = this.capture(video, time.mediaTimeMs);
    }
    if (video && packet) {
      // A late capture can cross multiple ticks, including one for a
      // future picture. At normal speed, once the callback itself is late,
      // the readable picture can lead the media clock by at most one sample.
      if (at !== undefined && time.rate > 0 && time.rate <= 1 && !overtaken(count)) {
        const clock = video.currentTime * 1000;
        if (at > clock && (time.mediaTimeMs < clock || displayDue === false)) {
          const next = nextVideoSample(video, clock);
          // After a slow capture another real sample can already be due.
          // Bound only increments too early for that sample's actual PTS.
          if (next !== undefined && at > next && (time.mediaTimeMs < clock || !display ||
              (performance.now() - display.expectedDisplayTime) * time.rate < at - next)) at = next;
        }
      }
      return this.composite(time, packet, video, count, at, lateSubmission);
    }
    if (video?.seeking || (last && video && video.readyState < 2))
      return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
    this.releaseVideo();
    // Without VideoFrame a paused seek can report the requested position
    // mid-sample. Resolve the visible MP4 picture before switching cues.
    if (video && !video.mediaKeys && !time.rate && typeof VideoFrame === 'undefined') {
      const serial = this.serial;
      const url = video.currentSrc;
      const at = await videoSampleTime(video, time.mediaTimeMs);
      if (serial !== this.serial || video.seeking || video.currentSrc !== url || video.mediaKeys)
        return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
      time = { ...time, mediaTimeMs: at + subtitleOffsetMs(video) };
    }
    return this.presentOverlay(time, snapshot ? undefined : video);
  }

  private render(time: PresentationTime, overlay = false): Promise<RenderedFrame> {
    const repaint = this.unpaintedOverlay;
    if (overlay) this.unpaintedOverlay = true;
    return repaint ? this.engine.render(time, true) : this.engine.render(time);
  }

  private sameSeek(picture: SeekPicture, video: HTMLVideoElement | undefined, discontinuity: number): boolean {
    return video === picture.video && video.currentSrc === picture.url && video.mediaKeys === picture.keys &&
      video.playbackRate === 1 && !video.paused && !video.seeking && !video.error && video.readyState >= 2 &&
      discontinuity === picture.discontinuity && this.current(picture);
  }

  private async presentOverlay(
    { mediaTimeMs: at, rate, discontinuity, display, correction }: BufferedTime, video?: HTMLVideoElement,
  ): Promise<RenderedFrame> {
    const time = { mediaTimeMs: at, rate, discontinuity };
    // A protected player can report the same picture at seeked and in
    // the first video callback. The mask is already visible. Use that
    // worker turn to prepare the next timestamp from the buffered MP4.
    const seek = this.confirmedSeek;
    const repeated = seek && display && rate === 1 && Math.abs(at - seek.at) <= 0.001 &&
      this.sameSeek(seek, video, discontinuity) ? seek : undefined;
    const first = !this.previous && seek && display && rate === 1 && this.prepared?.seek === seek &&
      Math.abs(this.prepared.at - at) <= 0.001 && this.sameSeek(seek, video, discontinuity) &&
      mediaSourceSample(seek.video, seek.at, true) === this.prepared.at;
    // A seek can decode a whole GOP before seeked. Its count cannot
    // identify the visible sample. Once the first callback confirms the
    // indexed successor, queue the next mask without delaying that callback.
    const clipped = !first && !this.previous && seek && display && rate === 1 && at > seek.at && at - seek.at <= 250 &&
      seek.positionMs >= (seek.at + at) / 2 && this.sameSeek(seek, video, discontinuity) &&
      mediaSourceSample(seek.video, seek.at, true) === at;
    const previous = first ? { ...time, mediaTimeMs: seek.at } : this.previous;
    const step = at - (previous?.mediaTimeMs ?? at);
    if (!rate || previous?.discontinuity !== discontinuity || rate !== previous?.rate ||
        step <= 0 || step > 250) this.resetPrediction();
    else {
      this.steps.push(step);
      if (this.steps.length > 5) this.steps.shift();
    }
    const serial = ++this.serial;
    this.previous = correction ? { ...time, correction } : time;
    const keys = video?.mediaKeys;
    const url = video?.currentSrc;
    // The native plane can advance while a mask is being rendered. A
    // completed prediction can still serve the queued callback, but the
    // overtaken mask must never replace what is on screen.
    const expired = () => serial !== this.serial || !!(keys && video &&
      (video.mediaKeys !== keys || video.currentSrc !== url || video.seeking || video.error ||
        (rate > 0 && video.paused)));
    const paintCurrent = (frame: RenderedFrame) => {
      const newer = keys && this.waiting?.time;
      // Do not starve a long cue if every worker response takes more
      // than one picture. Never carry it across a start or end event.
      if (newer) {
        const clearsExpired = frame.kind === 'empty' && this.boundary !== null && at >= this.boundary;
        if (newer.discontinuity !== discontinuity || newer.mediaTimeMs < at ||
            !(clearsExpired || (frame.kind === 'frame' && frame.nextChangeAtMs !== null)) ||
            (frame.nextChangeAtMs !== null && newer.mediaTimeMs >= frame.nextChangeAtMs)) return;
      }
      this.commit(frame, at);
    };
    // When the seek ends just before a sample boundary the first callback
    // can already name the successor. Leave the confirmed mask in place
    // until the media clock reaches it. A decoder count can include the
    // whole GOP that was decoded during the seek.
    if (seek && !repeated && display && rate === 1 && display.expectedDisplayTime <= display.presentationTime &&
        this.sameSeek(seek, video, discontinuity) && mediaSourceSample(seek.video, seek.at, true) === at) {
      const clock = seek.video.currentTime * 1000;
      // Measure progress in microseconds before applying the half-ms threshold.
      // Rounding absolute positions can hide a 500 µs step or promote a
      // 14 µs fluctuation on a stepped media clock to a whole millisecond.
      const elapsedUs = Math.round((clock - seek.positionMs) * 1000);
      const wait = elapsedUs >= 500 && mediaSourceSample(seek.video, clock) === seek.at
        ? this.counter.wait(performance.now() + Math.ceil(at - clock)) : undefined;
      if (wait) {
        const quality = seek.video.getVideoPlaybackQuality?.();
        if (quality) this.previous.correction = { source: seek.video, url: seek.url, keys: seek.keys, at: seek.at,
          reported: at, count: quality.totalVideoFrames, dropped: quality.droppedVideoFrames };
        await wait;
        // Buffering can stop the clock. A delayed task can also wake
        // after another sample has already replaced the requested one.
        if (serial !== this.serial || this.waiting || !this.sameSeek(seek, video, discontinuity) ||
            seek.video.readyState < 3 || mediaSourceSample(seek.video, seek.at, true) !== at ||
            mediaSourceSample(seek.video, seek.video.currentTime * 1000) !== at)
          return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
      }
    }
    const signal = this.counter.observe(rate === 1 && this.presentationLeadFrames ? video : undefined,
      at, display, repeated ?? (clipped ? seek : undefined), correction);
    if (signal?.wait && display) {
      if (signal.pendingFrom !== undefined) {
        this.previous.correction = { source: signal.video, url: signal.url, keys: signal.keys,
          at: signal.pendingFrom, reported: at, count: signal.count - 1, dropped: signal.dropped };
      }
      const wait = this.counter.wait(display.expectedDisplayTime, signal);
      if (wait) {
        await wait;
        if (expired() || this.waiting || signal.video.playbackRate !== 1 || signal.video.readyState < 3)
          return { ...this.engine.stats(), kind: 'unchanged', nextChangeAtMs: null };
      }
    }
    const sorted = [...this.steps].sort((a, b) => a - b);
    const interval = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const queued = this.prepared;
    this.prepared = undefined;
    // A nearby VFR sample may still be on the other side of a cue boundary.
    // The worker passes integer milliseconds to ass_render_frame.
    const valid = queued && this.current(queued.frame) && Math.round(queued.at) === Math.round(at) &&
      (!queued.seek || (display && rate === 1 && Math.abs(queued.at - at) <= 0.001 &&
        this.sameSeek(queued.seek, video, discontinuity) &&
        mediaSourceSample(queued.seek.video, queued.seek.at, true) === queued.at));
    if (queued && valid && !queued.painted) this.commit(queued.frame, at);
    // A missed callback would otherwise cost two round trips: one for
    // the new sample and another at its successor. Use the buffered PTS
    // for recovery, never a guess based on the length of the gap.
    const next = video?.mediaKeys && rate === 1 && display && this.presentationLeadFrames && (interval || repeated || clipped)
      ? mediaSourceSample(video, at, true) : undefined;
    if (first && queued && valid && next === undefined) return queued.frame;
    const lead = next !== undefined && next > at && next - at <= 250
      ? next - at : queued && !valid ? 0 : this.presentationLeadFrames * interval;
    if (lead && repeated) this.boundary = repeated.nextChangeAtMs;
    else if (lead && !valid) {
      // The first interval or a missed callback can leave this mask unprepared.
      const current = await this.render(time, true);
      if (expired() || !this.current(current)) return current;
      paintCurrent(current);
      if (keys && this.waiting) return current;
    }
    const paused = !rate && video?.paused
      ? { url: video.currentSrc, keys: video.mediaKeys, position: video.currentTime } : undefined;
    const stale = () => expired() || (paused && video &&
      (!video.paused || video.seeking || video.currentSrc !== paused.url || video.mediaKeys !== paused.keys ||
        video.currentTime !== paused.position));
    let frame = await this.render({ ...time, mediaTimeMs: at + lead }, true);
    if (stale()) return frame;
    // A font can finish loading during the first paused overlay render.
    // There may be no subsequent video notification to replace that mask.
    if (paused && !this.current(frame) && this.engine.stats().token === frame.token) {
      frame = await this.render(time, true);
      if (stale()) return frame;
    }
    if (!this.current(frame)) return frame;
    if (!lead || frame.kind === 'held') paintCurrent(frame);
    else {
      const origin = clipped ? { ...seek, at } : repeated;
      this.prepared = origin && next !== undefined ? { at: next, frame, seek: origin } : { at: at + lead, frame };
      if (signal && (!signal.wait || signal.stepped) && !this.waiting &&
          (origin || signal.submitted || signal.stepped || Math.round(interval) === Math.round(lead)) &&
          Math.round(signal.next) === Math.round(this.prepared.at)) {
        this.counter.follow(signal, () => {
          if (serial !== this.serial || this.prepared?.frame !== frame || !this.current(frame) ||
              (origin && !this.sameSeek(origin, video, discontinuity))) return false;
          // If painting fails, leave the frame queued for its normal callback.
          const pending = this.prepared;
          try {
            this.commit(frame, signal.next);
            pending.painted = true;
            // A skipped callback used this worker turn for the intervening
            // picture. The submitted picture is now confirmed. Consume its
            // prepared mask once and prepare the following indexed sample.
            if (signal.submitted && signal.resume) {
              void this.start({ ...time, mediaTimeMs: signal.next, display: signal.display }, video)
                .catch(() => { /* The next real callback can retry. */ });
            }
            return true;
          } catch { return false; }
        });
      }
    }
    return frame;
  }
}
