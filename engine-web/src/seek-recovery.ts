import { avcSeekPlan } from './mp4-timeline.js';
import type { SeekPlan } from './mp4-avc.js';

const deadline = 350;
// Reserve one timer tick for subtitle rendering and canvas upload.
const uploadMs = 4;

// Repeated seeks into a recent GOP need not wait for another range
// request. Each parsed track owns a small FIFO of compressed bytes. A
// source reload creates a new track even if it reuses the same URL.
const recent = new WeakMap<VideoDecoderConfig, Map<number, Uint8Array>>();
const limit = 512 * 1024;

function remember(config: VideoDecoderConfig, start: number, data: Uint8Array): void {
  let ranges = recent.get(config);
  if (!ranges) recent.set(config, ranges = new Map());
  ranges.delete(start);
  ranges.set(start, data);
  let bytes = 0;
  for (const range of ranges.values()) bytes += range.length;
  for (const [at, range] of ranges) {
    if (ranges.size <= 8 && bytes <= limit) break;
    bytes -= range.length;
    ranges.delete(at);
  }
}

// The browser can decode a picture and then skip it when selecting a
// surface for display. Keep a short independent window of clear samples
// for the same clock, without changing audio or driving the media element.
export class SeekRecovery {
  private readonly controller = new AbortController();
  private readonly frames = new Map<number, VideoFrame>();
  private decoder: VideoDecoder | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private targets: number[] = [];
  private anchor = NaN;
  private until = 0;
  private recovered: number | undefined;
  private readonly url: string;
  private readonly position: number;
  private previewReady: ((ready: boolean) => void) | undefined;

  static start(video: HTMLVideoElement, previous: () => number | undefined, poll: () => void) {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined' ||
        typeof location === 'undefined' || typeof navigator === 'undefined' || video.mediaKeys ||
        video.srcObject || video.paused || video.playbackRate !== 1 || !video.videoWidth || !video.videoHeight ||
        video.videoWidth > 1920 || video.videoHeight > 1080) return;
    const device = navigator as Navigator & {
      deviceMemory?: number; connection?: { saveData?: boolean }; userAgentData?: { mobile?: boolean };
    };
    if ((device.deviceMemory ?? 0) < 8 || (device.hardwareConcurrency ?? 0) < 4 ||
        device.connection?.saveData || device.userAgentData?.mobile) return;
    let url: URL;
    try { url = new URL(video.currentSrc); } catch { return; }
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return;
    return new SeekRecovery(video, previous, poll);
  }

  private constructor(
    private video: HTMLVideoElement, private previous: () => number | undefined, private poll: () => void,
  ) {
    this.url = video.currentSrc;
    this.expiry = setTimeout(this.close, deadline);
    for (const event of ['emptied', 'pause', 'ratechange', 'encrypted', 'error'])
      video.addEventListener(event, this.close, { signal: this.controller.signal });
    this.position = video.currentTime * 1000;
    void this.prepare(this.position).catch(this.close);
  }

  close = (): void => {
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.expiry);
    this.previewReady?.(false);
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = undefined;
    for (const frame of this.frames.values()) frame.close();
    this.frames.clear();
  };

  private valid(): boolean {
    const v = this.video;
    return !this.controller.signal.aborted && !v.mediaKeys && !v.srcObject && !v.paused && !v.error &&
      v.playbackRate === 1 && v.currentSrc === this.url;
  }

  private async prepare(position: number): Promise<void> {
    const plan = await avcSeekPlan(this.video, position);
    if (!plan || !this.valid()) return this.close();
    const { start, length } = plan;
    const prior = recent.get(plan.config)?.get(start);
    if (prior && prior.length >= length) return this.decode(plan, prior);
    const bytes = 'bytes=' + start + '-' + (start + length - 1);
    const response = await fetch(this.url, {
      mode: 'same-origin', redirect: 'error', signal: this.controller.signal, headers: { Range: bytes },
    });
    const encoding = response.headers.get('content-encoding');
    if (response.status !== 206 || Number(response.headers.get('content-length')) !== length ||
        !response.headers.get('content-range')?.startsWith('bytes ' + bytes.slice(6) + '/') ||
        (encoding && encoding !== 'identity') || !this.valid()) {
      await response.body?.cancel();
      return this.close();
    }
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length !== length || !this.valid()) return this.close();
    if (!/no-store|no-cache|max-age\s*=\s*0/i.test(response.headers.get('cache-control') ?? ''))
      remember(plan.config, start, data);
    await this.decode(plan, data);
  }

  private async decode(plan: SeekPlan, data: Uint8Array): Promise<void> {
    this.targets = plan.targets;
    this.anchor = plan.anchor;
    this.until = plan.until;
    const decoder = this.decoder = new VideoDecoder({
      error: this.close,
      output: frame => {
        // The native surface can already show the successor at seeked.
        // Count the clipped sample against the same eight-frame limit.
        const preview = frame.timestamp === this.anchor && this.previewDue();
        if (!this.valid() || (!preview && !this.targets.includes(frame.timestamp)) ||
            this.frames.size >= 8 || this.frames.has(frame.timestamp) ||
            frame.displayWidth !== this.video.videoWidth || frame.displayHeight !== this.video.videoHeight ||
            !['bt709', 'iec61966-2-1', 'smpte170m'].includes(frame.colorSpace?.transfer ?? '') ||
            !['I420', 'NV12'].includes(frame.format ?? '')) {
          frame.close();
          return;
        }
        this.frames.set(frame.timestamp, frame);
        if (this.previewReady && this.frames.has(this.anchor) && this.frames.has(this.targets[0]!))
          this.previewReady(true);
        if (this.timer === undefined) this.timer = setTimeout(this.check, 0);
      },
    });
    decoder.configure(plan.config);
    for (const { at, key, offset, length } of plan.packets) {
      decoder.decode(new EncodedVideoChunk({
        timestamp: at, type: key ? 'key' : 'delta', data: data.subarray(offset, offset + length),
      }));
    }
    await decoder.flush();
    if (decoder.state !== 'closed') decoder.close();
    this.decoder = undefined;
  }

  // The decoder may be finishing the first pair when the browser
  // announces the successor. Leave enough time to upload that successor.
  waitForPreview(timestamp: number): Promise<boolean> | undefined {
    const next = this.targets[0];
    if (!this.decoder || this.previewReady || !this.valid() || this.video.seeking ||
        next === undefined || Math.abs(next - timestamp) > 1 || !this.previewDue() ||
        (this.frames.has(this.anchor) && this.frames.has(next))) return;
    const remaining = next / 1000 - this.video.currentTime * 1000 - uploadMs;
    return new Promise(resolve => {
      this.previewReady = ready => {
        clearTimeout(timeout);
        this.previewReady = undefined;
        resolve(ready && this.previewDue());
      };
      const timeout = setTimeout(this.previewReady, Math.min(6, remaining), false);
    });
  }

  private previewDue(): boolean {
    const next = this.targets[0];
    const now = this.video.currentTime * 1000;
    return next !== undefined && now >= this.position && this.position >= this.anchor / 1000 &&
      now + uploadMs < next / 1000;
  }

  // The clipped seek time can differ from the actual native packet.
  // Never infer a missing picture from a clock between two samples.
  private next(last: number): number | undefined {
    const us = Math.round(last * 1000);
    if (Math.abs(this.anchor - us) <= 1) return this.targets[0];
    const i = this.targets.findIndex(pts => Math.abs(pts - us) <= 1);
    return i < 0 ? undefined : this.targets[i + 1];
  }

  private check = (): void => {
    this.timer = undefined;
    if (!this.valid()) return this.close();
    const last = this.previous();
    let wait = 6;
    if (last !== undefined && !this.video.seeking) {
      const after = Math.round(last * 1000) + 1;
      for (const [pts, frame] of this.frames) {
        if (pts <= after) {
          frame.close();
          this.frames.delete(pts);
        }
      }
      const next = this.next(last);
      if (next === undefined) return;
      const delta = next / 1000 - this.video.currentTime * 1000;
      if (this.frames.has(next) && delta <= uploadMs && delta > -36) this.poll();
      wait = Math.max(4, Math.min(32, delta - uploadMs + 1));
    }
    if (this.frames.size && this.valid()) this.timer = setTimeout(this.check, wait);
  };

  // Prefer the native picture. Never replace it with an expired sample or
  // a prediction. A returned frame transfers ownership to the presenter.
  select(packet: VideoFrame, last: number | undefined): VideoFrame {
    if (!this.valid() || this.video.seeking) return packet;
    if (last === undefined) {
      // Only replace an early, immediate successor if both exact pictures
      // are decoded. The caller owns the packet until this handoff.
      const first = this.frames.get(this.anchor);
      const next = this.targets[0];
      if (!first || next === undefined || Math.abs(packet.timestamp - next) > 1 ||
          !this.frames.has(next) || !this.previewDue()) return packet;
      this.frames.delete(this.anchor);
      this.recovered = this.anchor / 1000;
      packet.close();
      return first;
    }
    const next = this.next(last);
    if (next === undefined || Math.abs(packet.timestamp - next) <= 1) return packet;
    const frame = this.frames.get(next);
    const now = this.video.currentTime * 1000;
    const following = this.targets[this.targets.indexOf(next) + 1];
    if (!frame || now < next / 1000 - uploadMs || now >= next / 1000 + 36 ||
        now >= (following ?? this.until) / 1000) return packet;
    // A native callback may jump over the due sample and expose its
    // successor early. Only defer it if we also hold that exact successor.
    if (packet.timestamp > next && (following === undefined || Math.abs(packet.timestamp - following) > 1 ||
        !this.frames.has(following) || now >= following / 1000 - uploadMs)) return packet;
    this.frames.delete(next);
    this.recovered = next / 1000;
    packet.close();
    return frame;
  }

  // A native notification for an earlier picture can arrive just after
  // the recovered packet. Never roll the visible pair back to it.
  stale(last: number, at: number): boolean {
    return last === this.recovered && Math.round(at * 1000) <= Math.round(last * 1000) + 1;
  }
}
