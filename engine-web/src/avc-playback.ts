import { advanceVideoTime, playbackTrack } from './mp4-timeline.js';
import { readAvcRange, type AvcTrack } from './mp4-avc.js';

// An untimed NV12 surface cannot identify a picture between two callbacks.
// Only an independently decoded packet with the exact next PTS may fill it.
export function canReadAvc(video: HTMLVideoElement): boolean {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined' ||
      typeof location === 'undefined' || typeof navigator === 'undefined' ||
      video.mediaKeys || video.srcObject || !video.videoWidth || !video.videoHeight ||
      video.videoWidth > 1920 || video.videoHeight > 1080 || !Number.isFinite(video.duration)) return false;
  const device = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  if (device.connection?.saveData || (device.deviceMemory ?? 8) < 8 || !(device.hardwareConcurrency >= 8) ||
      device.maxTouchPoints > 1) return false;
  try {
    const url = new URL(video.currentSrc);
    return url.origin === location.origin && /^https?:$/.test(url.protocol);
  } catch { return false; }
}

export function groupRange(track: AvcTrack, group: number) {
  const first = track.keys[group];
  if (first === undefined) return;
  const end = track.keys[group + 1] ?? track.times.length;
  if (end <= first || end - first > 90) return;
  const start = track.offsets[first]!;
  const length = track.offsets[end - 1]! + track.size(end - 1) - start;
  if (!(length > 0 && length <= 512 * 1024)) return;
  const anchor = track.times[first]!;
  const next = track.times[end] ?? Infinity;
  if (length > (next - anchor) * 512) return;
  for (let i = first; i < end; i++) {
    if (track.times[i]! < anchor || track.times[i]! >= next) return;
  }
  return { first, end, start, length };
}

export class AvcPlayback {
  private readonly controller = new AbortController();
  private readonly frames = new Map<number, VideoFrame>();
  private decoder: VideoDecoder | undefined;
  private timer?: ReturnType<typeof setTimeout>;
  private wake: (() => void) | undefined;
  private readonly url: string;
  private preparing: boolean;

  constructor(private video: HTMLVideoElement, private previous: () => number | undefined,
              private show: (packet: VideoFrame, at: number) => void) {
    this.url = video.currentSrc;
    this.preparing = video.seeking;
    for (const event of ['emptied', 'seeking', 'pause', 'ratechange', 'encrypted', 'error', 'ended'])
      video.addEventListener(event, this.close, { signal: this.controller.signal });
    void this.decode().catch(this.close);
  }

  close = (): void => {
    this.controller.abort();
    clearTimeout(this.timer);
    this.resume();
    if (this.decoder) {
      this.decoder.ondequeue = null;
      if (this.decoder.state !== 'closed') this.decoder.close();
      this.decoder = undefined;
    }
    for (const frame of this.frames.values()) frame.close();
    this.frames.clear();
  };

  private resume = (): void => {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  };

  private live(): boolean {
    const v = this.video;
    return !this.controller.signal.aborted && v.currentSrc === this.url && (this.preparing || !v.seeking) && !v.paused &&
      !v.mediaKeys && !v.srcObject && !v.error && v.playbackRate === 1;
  }

  private async decode(): Promise<void> {
    const track = await playbackTrack(this.video);
    if (!track || !this.live()) return this.close();
    const config = { ...track.config, hardwareAcceleration: 'prefer-hardware' as const, optimizeForLatency: true };
    if (!(await VideoDecoder.isConfigSupported(config)).supported || !this.live()) return this.close();
    const decoder = this.decoder = new VideoDecoder({ output: this.receive, error: this.close });
    // A seek near the end of a GOP may require decoding dozens of packets
    // before the next visible picture. Refill as soon as the codec drains.
    // The loop below still enforces the frame and media-time limits.
    decoder.ondequeue = this.resume;
    decoder.configure(config);
    const now = this.video.currentTime * 1000;
    let group = track.keys.length - 1;
    while (group >= 0 && track.times[track.keys[group]!]! > now) group--;
    if (group < 0) return this.close();
    // Load the target GOP during a seek. Presentation must still wait for
    // seeked and a confirmed pair from the new playback position.
    if (this.video.seeking) {
      this.video.addEventListener('seeked', this.tick, { once: true, signal: this.controller.signal });
    } else this.tick();
    for (; group < track.keys.length && this.live(); group++) {
      const range = groupRange(track, group);
      if (!range) return this.close();
      const { first, end, start, length } = range;
      const read = await readAvcRange(this.url, start, length, this.controller.signal, () => this.live());
      if (!read || !this.live()) return this.close();
      for (let i = first; i < end; i++) {
        // Bound both the compressed queue and the decoded lookahead. A
        // stalled media clock must not cause another range to be fetched.
        while (this.live() && (this.frames.size >= 4 || decoder.decodeQueueSize >= 4 ||
            track.times[i]! > this.video.currentTime * 1000 + 300)) {
          await new Promise<void>(resolve => { this.wake = resolve; });
        }
        if (!this.live()) return this.close();
        decoder.decode(new EncodedVideoChunk({
          type: i === first ? 'key' : 'delta', timestamp: Math.round(track.times[i]! * 1000),
          data: read.data.subarray(track.offsets[i]! - start, track.offsets[i]! - start + track.size(i)),
        }));
      }
      await decoder.flush();
    }
  }

  private receive = (frame: VideoFrame): void => {
    if (!this.live() || frame.timestamp < this.video.currentTime * 1000000 - 50000) return frame.close();
    if (this.frames.size >= 10 || frame.displayWidth !== this.video.videoWidth ||
        frame.displayHeight !== this.video.videoHeight ||
        !['bt709', 'iec61966-2-1', 'smpte170m'].includes(frame.colorSpace.transfer ?? '')) {
      frame.close();
      return this.close();
    }
    this.frames.get(frame.timestamp)?.close();
    this.frames.set(frame.timestamp, frame);
  };

  private tick = (): void => {
    this.preparing = false;
    if (!this.live()) return this.close();
    const clock = this.video.currentTime * 1000;
    const last = this.previous();
    for (const [pts, frame] of this.frames) {
      if (pts / 1000 < clock - 50 || (last !== undefined && pts <= Math.round(last * 1000))) {
        this.frames.delete(pts);
        frame.close();
      }
    }
    const at = last === undefined ? undefined : advanceVideoTime(this.video, last, 1);
    let wait = 5;
    if (at !== undefined && this.video.readyState >= 2) {
      const pts = Math.round(at * 1000);
      const packet = this.frames.get(pts);
      const delay = at - clock;
      const following = advanceVideoTime(this.video, at, 1);
      if (packet && delay <= 0 && delay > -28 && (following === undefined || clock < following)) {
        this.frames.delete(pts);
        this.show(packet, at);
      } else if (delay > 0) wait = Math.min(20, Math.ceil(delay));
    }
    this.resume();
    if (this.live()) this.timer = setTimeout(this.tick, wait);
  };
}
