import { mediaSourceSample } from './media-source.js';

type Display = Pick<VideoFrameCallbackMetadata, 'presentationTime' | 'expectedDisplayTime' | 'presentedFrames'>;

interface Sample {
  video: HTMLVideoElement;
  url: string;
  keys: MediaKeys;
  at: number;
  next: number;
  count: number;
  observed: number;
  stepped?: boolean;
  caughtUpAt?: number;
  resume?: boolean;
  dropped: number;
  leadMs: number;
  clockOffsetMs: number;
  wait: boolean;
  display: Display;
  received: number;
  submitted?: boolean;
  seekClockMs?: number;
  pendingFrom?: number;
  checkRefresh?: boolean;
  rebased?: boolean;
  extraTick?: boolean;
  shortened?: boolean;
  submissionWindowMs?: number;
  measured?: { count: number; lead: number };
  lateOrigin?: number;
  paintedCount?: number;
  schedule?: { submitAt: number; required: boolean };
}

// An encrypted picture cannot be paired on our canvas. Some browsers expose
// the new frame count before delivering its already-due video callback. Only
// follow it across adjacent buffered samples with consistent scheduling.
export class OverlayCounter {
  private previous: Sample | undefined;
  private request: number | undefined;
  private wake: (() => void) | undefined;
  private readonly submissions: { offset: number; lead: number }[] = [];

  cancel(): void {
    this.wake?.();
    if (this.request !== undefined) cancelAnimationFrame(this.request);
    this.request = undefined;
  }

  reset(): void {
    this.cancel();
    this.submissions.length = 0;
    this.previous = undefined;
  }

  // The native video plane can submit a picture more than one refresh
  // before its PTS. Measure the lead at submission from the playback
  // clock at callback receipt, only while both clocks advance together.
  private measure(sample: Sample, last: Sample | undefined): void {
    const { display, received, observed, clockOffsetMs, leadMs, at, next } = sample;
    const history = this.submissions;
    const interval = next - at;
    const elapsed = received - display.presentationTime;
    const lead = elapsed - clockOffsetMs;
    if (!last || Math.abs(leadMs - last.leadMs) > 1 ||
        display.presentedFrames !== last.display.presentedFrames + 1 ||
        Math.abs(at - last.at - interval) > 0.01 || display.presentationTime <= last.display.presentationTime ||
        Math.abs(received - last.received - (at + clockOffsetMs - last.at - last.clockOffsetMs)) > 1)
      history.length = 0;
    if (!(leadMs > 0 && leadMs <= 20 && leadMs * 2 < interval &&
          elapsed >= -1 && elapsed <= leadMs * 1.5 && lead > -leadMs && lead < interval &&
          Number.isSafeInteger(display.presentedFrames) && Number.isSafeInteger(sample.dropped) &&
          sample.dropped >= 0 && observed > 0)) {
      history.length = 0;
      return;
    }
    // A decoded frame may be counted one tick before its notification.
    // Keep the lower offset only when the last five submissions agree
    // to within that single tick.
    history.push({ offset: observed - display.presentedFrames, lead });
    if (history.length > 5) history.shift();
    if (history.length < 5) return;
    const low = Math.min(...history.map(s => s.offset));
    if (history.some(s => s.offset > low + 1)) return;
    // A switch between scheduled and already-due callbacks changes
    // the refresh in which the counter is observed. Wait for a second
    // callback in the same phase before applying the measured lead.
    // If playback has already passed this picture by more than a
    // quarter refresh, a decoder tick can precede the native switch.
    // Keep the normal display window in that case.
    if (!last || clockOffsetMs > leadMs / 4 ||
        (received < display.expectedDisplayTime) !== (last.received < last.display.expectedDisplayTime))
      return;
    // Only extend past the midpoint if this submission already led
    // playback by a full refresh and had its own tick. Otherwise stay
    // on the nearer sample with a millisecond for clock uncertainty.
    const ahead = observed > last.observed && lead >= leadMs;
    const peak = Math.min(leadMs * 1.5, Math.max(...history.map(s => s.lead)));
    const limit = ahead && peak > interval / 2 ? peak - 1 : Math.min(interval / 2 - 1, peak);
    if (limit > 0) sample.measured = { count: display.presentedFrames + low, lead: limit };
  }

  observe(video: HTMLVideoElement | undefined, at: number, display?: Display,
          seek?: { at: number; positionMs: number; count: number | undefined; dropped: number | undefined },
          correction?: { reported: number; count: number; dropped: number }): Sample | undefined {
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
    const leadMs = Math.max(0, display.expectedDisplayTime - display.presentationTime);
    // A scheduled callback can arrive before either the counter or the
    // playback clock advances. Its next tick still belongs to this frame.
    const clockOffsetMs = video.currentTime * 1000 - at;
    const wait = leadMs > 0 && observed === count - 1 && clockOffsetMs < 0;
    const displayTime = display.expectedDisplayTime;
    const received = performance.now();
    this.previous = { video, url, keys, at, next, count, observed, dropped, leadMs, clockOffsetMs, wait, display, received };
    if (correction || seek) this.submissions.length = 0;
    else this.measure(this.previous, adjacent ? last : undefined);
    // After a late submission the browser can shorten consecutive intervals
    // while catching up. Do not let a decoder tick move the mask more than
    // one display lead ahead of that submission's timeline. A real video
    // callback still confirms its picture immediately.
    const submittedAt = display.presentationTime;
    if (!correction && leadMs > 0 && leadMs <= 20 && leadMs * 2 < next - at) {
      const elapsed = received - submittedAt;
      if (elapsed >= 0 && elapsed <= leadMs * 1.5 && clockOffsetMs > elapsed + 1 && clockOffsetMs < next - at)
        this.previous.lateOrigin = submittedAt - at;
      else if (adjacent && last.lateOrigin !== undefined && Math.abs(last.leadMs - leadMs) <= 1 &&
          display.presentedFrames === last.display.presentedFrames + 1 && submittedAt > last.display.presentationTime &&
          submittedAt - last.display.presentationTime < at - last.at &&
          submittedAt > last.lateOrigin + at - leadMs)
        this.previous.lateOrigin = last.lateOrigin;
    }
    // Firefox sometimes advances currentTime in whole pictures. The
    // counter can then tick once for this submission and again for the
    // next picture before its callback. Require a stable indexed cadence
    // even if the browser skipped one callback.
    const interval = next - at;
    // A corrected submission first displays the intervening picture.
    // Once its own tick arrives, keep the original clock and counter
    // for the next step, even if currentTime has already advanced.
    if (adjacent && last.resume && last.display === display && observed === last.observed + 1 &&
        received >= displayTime && received < displayTime + interval &&
        Math.abs(last.next - last.at - interval) <= 0.01) {
      this.previous.observed = last.observed;
      this.previous.clockOffsetMs = last.clockOffsetMs - (at - last.at);
      this.previous.stepped = true;
      return this.previous;
    }
    const reported = correction?.reported ?? at;
    const offset = clockOffsetMs - (reported - at);
    if (last && last.video === video && last.url === url && last.keys === keys &&
        Number.isSafeInteger(dropped) && dropped >= 0 && dropped === last.dropped &&
        leadMs > 0 && leadMs <= 20 && leadMs * 2 < interval && Math.abs(leadMs - last.leadMs) <= 1 &&
        received >= submittedAt - 1 && received < displayTime &&
        offset < -leadMs && offset > -interval && last.clockOffsetMs < 0 &&
        Math.abs(offset - last.clockOffsetMs) <= 3) {
      const steps = display.presentedFrames - last.display.presentedFrames;
      if ((steps === 1 || steps === 2) && observed === last.observed + steps &&
          Math.abs(reported - last.at - interval * steps) <= 0.01 &&
          Math.abs(displayTime - last.display.expectedDisplayTime - (reported - last.at)) <= leadMs &&
          (steps === 1 ? adjacent : Math.abs((mediaSourceSample(video, last.next, true) ?? NaN) - reported) <= 0.001)) {
        if (correction) this.previous.resume = true;
        else this.previous.stepped = true;
      }
    }
    if (!adjacent) {
      if (this.previous.stepped) return this.previous;
      if (last || !seek || leadMs !== 0 || !Number.isSafeInteger(dropped) || dropped < 0 ||
          dropped !== seek.dropped || seek.count === undefined || !Number.isSafeInteger(seek.count) || seek.count <= 0 ||
          mediaSourceSample(video, video.currentTime * 1000) !== at) return;
      if (Math.abs(seek.at - at) <= 0.001) {
        // The confirmation and first callback name the same picture.
        // Do not mistake a decoder batch for a new frame.
        if (observed === seek.count && clockOffsetMs >= (next - at) / 2 && clockOffsetMs < next - at)
          return this.previous;
        return;
      }
      // A seek can finish on a short clipped sample. Its successor has
      // already been submitted when the first callback arrives. Anchor
      // the media clock to that submission before following a new tick.
      if (!correction && observed > seek.count && clockOffsetMs >= 0 && clockOffsetMs < (next - at) / 2 &&
          mediaSourceSample(video, seek.at, true) === at &&
          Math.abs(performance.now() - display.presentationTime - (at + clockOffsetMs - seek.positionMs)) <= 1) {
        this.previous.seekClockMs = seek.positionMs;
        return this.previous;
      }
      return;
    }
    // A corrected callback names the second of two indexed samples. The
    // display timestamp belongs to that second sample. Its predecessor
    // must stay visible until the scheduled time AND the next counter tick.
    if (correction && Math.abs(correction.reported - next) <= 0.001 && leadMs > 0 && leadMs <= 20 &&
        leadMs < next - at && observed === last.count + 1 && observed === correction.count &&
        dropped === correction.dropped && clockOffsetMs >= -leadMs && clockOffsetMs < next - at) {
      this.previous.submitted = true;
      return this.previous;
    }
    // If a tick painted this sample before its callback, a second tick
    // by the time the callback arrives belongs to the next sample. Keep
    // the count used for the paint. Only re-anchor a due submission when
    // the playback and display clocks advanced together.
    const elapsed = displayTime - last.display.expectedDisplayTime;
    const advanced = at + clockOffsetMs - (last.at + last.clockOffsetMs);
    // On a stepped clock Firefox can switch from a scheduled picture to
    // an immediate one after two decoder ticks. Both ticks are accounted
    // for by this callback. Only a separate third tick can name its successor.
    if (!correction && !seek && leadMs === 0 && last.leadMs > 0 && last.leadMs <= 20 &&
        last.leadMs * 2 < interval && Math.abs(at - last.at - interval) <= 0.01 &&
        last.clockOffsetMs < -last.leadMs && last.clockOffsetMs > -interval &&
        clockOffsetMs >= 0 && clockOffsetMs < interval / 2 &&
        display.presentedFrames === last.display.presentedFrames + 1 &&
        Number.isSafeInteger(dropped) && dropped >= 0 && observed === last.observed + 2 && count === observed &&
        received >= submittedAt - 1 && received < submittedAt + last.leadMs &&
        elapsed >= interval && elapsed < 2 * interval && Math.abs(advanced - 2 * interval) <= 3) {
      this.previous.caughtUpAt = submittedAt;
      return this.previous;
    }
    const age = received - displayTime;
    const painted = !correction && last.paintedCount !== undefined && observed === last.paintedCount + 1 &&
      clockOffsetMs <= leadMs;
    const due = display.presentedFrames === last.display.presentedFrames + 1 &&
      leadMs > 0 && leadMs <= 20 && leadMs * 2 < next - at && last.leadMs > 0 &&
      Math.abs(leadMs - last.leadMs) <= 1 && clockOffsetMs >= -leadMs &&
      Math.abs(last.clockOffsetMs) <= last.leadMs && age >= 0 && age <= leadMs / 2 &&
      advanced > leadMs && Math.abs(elapsed - advanced) <= 3;
    // A due callback can arrive slightly after its expected refresh.
    // Allow at most the observed delay from submission to callback,
    // and only once the next sample is closer than the current one.
    // After two short display intervals with the clock already ahead,
    // a late callback does not buy extra lead for a third submission.
    this.previous.shortened = due && !correction && elapsed < at - last.at - 1;
    if (due && !correction && !(this.previous.shortened && last.shortened && clockOffsetMs > 0) &&
        clockOffsetMs <= leadMs && Math.abs(elapsed - (at - last.at)) <= leadMs)
      this.previous.submissionWindowMs = Math.min(leadMs + age, (next - at) / 2);
    // A due callback can already include the tick for its successor.
    // If the next callback confirms exactly that picture and the counter
    // has not advanced again, do not charge the same tick a second time.
    if (!correction && observed === last.count + 2 && leadMs > 0 && leadMs <= 20 &&
        display.presentedFrames === last.display.presentedFrames + 1)
      this.previous.extraTick = true;
    // A due callback can include two ticks even when the previous
    // picture wasn't predicted. Only credit the second tick if the
    // playback clock crossed from behind to ahead of the submitted PTS
    // and advanced in step with the time between the two callbacks.
    const batch = this.previous.extraTick && !last.wait && last.paintedCount === undefined &&
      last.count > 0 && Number.isSafeInteger(dropped) && dropped >= 0 &&
      leadMs * 2 < next - at && last.leadMs > 0 && Math.abs(leadMs - last.leadMs) <= 1 &&
      age >= 0 && age <= leadMs / 2 && Math.abs(last.received - last.display.expectedDisplayTime) <= last.leadMs + 1 &&
      last.clockOffsetMs < 0 && clockOffsetMs > 0 && clockOffsetMs <= leadMs &&
      Math.abs(received - last.received - advanced) <= 1 && Math.abs(elapsed - (at - last.at)) <= leadMs;
    const caughtUp = last.extraTick && !correction && clockOffsetMs <= leadMs;
    if (batch || (due && (painted || ((wait || caughtUp) && observed === last.count)))) {
      this.previous.count = painted || batch ? observed - 1 : observed;
      this.previous.wait = false;
      this.previous.rebased = true;
      return this.previous;
    }
    if (wait) {
      // Two successive callbacks can share a decoder tick. The second
      // callback already names the picture submitted for this refresh.
      // Require the playback clock to have advanced with both callbacks.
      // As with a seek batch, never reuse that tick for a prediction.
      if (!correction && display.presentedFrames === last.display.presentedFrames + 1 &&
          Number.isSafeInteger(dropped) && dropped >= 0 && leadMs <= 20 && leadMs * 2 < next - at &&
          Math.abs(leadMs - last.leadMs) <= 1 && Math.abs(received - submittedAt) <= 1 &&
          Math.abs(last.received - last.display.expectedDisplayTime) <= last.leadMs + 1 &&
          Math.abs(elapsed - (at - last.at)) <= leadMs && advanced >= leadMs &&
          Math.abs(received - last.received - advanced) <= 1) {
        this.previous.wait = false;
        return;
      }
      // A seek batch may have counted the second picture already. Its
      // own consecutive callback can confirm submission within one
      // refresh of the indexed PTS. Never use that count to predict a third.
      if (!correction && last.seekClockMs !== undefined && observed === last.count &&
          display.presentedFrames === last.display.presentedFrames + 1 &&
          leadMs <= 20 && leadMs * 2 < next - at && clockOffsetMs >= -leadMs &&
          Math.abs(performance.now() - display.presentationTime) <= 1 &&
          Math.abs(display.presentationTime - last.display.presentationTime -
            (at + clockOffsetMs - last.seekClockMs)) <= 2) {
        this.previous.wait = false;
        return;
      }
      // A pause can cancel the scheduled display before it reaches the
      // counter. Keep only the immediately preceding, confirmed sample.
      const current = mediaSourceSample(video, video.currentTime * 1000);
      if (observed === last.count && current !== undefined && Math.abs(current - last.at) <= 0.001) {
        this.previous.pendingFrom = current;
        this.previous.checkRefresh = !correction && advanced > 0 && leadMs <= 20 && leadMs < next - at &&
          Number.isSafeInteger(dropped) && dropped >= 0 &&
          display.presentedFrames === last.display.presentedFrames + 1;
      }
      return this.previous;
    }
    // During decoder startup the playback clock can run ahead even when
    // both submissions have the same lead. Wait for a real callback until
    // the clock agrees with two submissions within one refresh window.
    const consistent = last.leadMs === 0 ? leadMs === 0
      : leadMs > 0 && leadMs <= 20 && leadMs < next - at && Math.abs(last.leadMs - leadMs) <= 1 &&
        last.clockOffsetMs <= last.leadMs && clockOffsetMs <= leadMs &&
        Math.abs(clockOffsetMs - last.clockOffsetMs) <= leadMs;
    if (this.previous.stepped || this.previous.measured) return this.previous;
    if (last.wait || observed !== last.count + 1) return;
    // A callback can arrive one refresh late even as playback stays
    // smooth. Use the submission clock only if adjacent display times
    // follow the indexed PTS delta to within one millisecond.
    if (leadMs > 0 && leadMs <= 20 && leadMs * 2 < next - at && last.leadMs > 0 &&
        Math.abs(last.leadMs - leadMs) <= 1 && Math.abs(displayTime - performance.now()) <= leadMs + 1 &&
        Math.abs((displayTime - last.display.expectedDisplayTime) - (at - last.at)) <= 1 &&
        Math.abs(clockOffsetMs) <= next - at && Math.abs(last.clockOffsetMs) <= at - last.at) {
      this.previous.schedule = { submitAt: display.presentationTime + (next - at), required: !consistent };
    }
    if (consistent || this.previous.schedule) return this.previous;
  }

  // Firefox can schedule a second picture before the first has been
  // reported. Both the counter and the media clock must identify the
  // intervening sample, and the callback must name its exact successor.
  intervening(video: HTMLVideoElement, clock: number, reported: number, display: Display): { at: number; count: number; dropped: number } | undefined {
    const last = this.previous;
    if (!last || video !== last.video || video.currentSrc !== last.url || video.mediaKeys !== last.keys ||
        video.seeking || video.paused || video.playbackRate !== 1 || video.readyState < 3 ||
        reported <= last.next) return;
    const quality = video.getVideoPlaybackQuality?.();
    if (quality?.totalVideoFrames !== last.count + 1 || quality.droppedVideoFrames !== last.dropped) return;
    const current = mediaSourceSample(video, clock);
    if (clock < last.next) {
      // The clock may trail the first of a pair by less than one refresh.
      // Require the browser to have submitted both, with exactly one tick.
      const lead = display.expectedDisplayTime - display.presentationTime;
      const until = display.expectedDisplayTime - performance.now();
      if (current === undefined || Math.abs(current - last.at) > 0.001 ||
          display.presentedFrames !== last.display.presentedFrames + 2 ||
          !(lead > 0 && lead <= 20 && lead < last.next - last.at && last.next - clock <= lead &&
            until > 0 && until <= lead + 1)) return;
    } else if (current !== last.next) return;
    const following = mediaSourceSample(video, last.next, true);
    if (following !== undefined && Math.abs(reported - following) <= 0.001)
      return { at: last.next, count: quality.totalVideoFrames, dropped: last.dropped };
  }

  // During an encrypted decoder batch the callback can name a distant
  // future picture while the media clock still falls in the last sample.
  // Only an already-due submission with one independent counter increment
  // can confirm the indexed successor. Recheck the range after MSE edits.
  successor(video: HTMLVideoElement, at: number, clock: number): number | undefined {
    const last = this.previous;
    if (!last || last.video !== video || last.url !== video.currentSrc || last.keys !== video.mediaKeys ||
        video.paused || video.seeking || video.playbackRate !== 1 || video.readyState < 3 ||
        Math.abs(last.at - at) > 0.001 || clock < (at + last.next) / 2 || clock >= last.next) return;
    const quality = video.getVideoPlaybackQuality?.();
    if (quality?.totalVideoFrames === last.count + 1 && quality.droppedVideoFrames === last.dropped &&
        mediaSourceSample(video, at, true) === last.next) return last.next;
  }

  wait(expected: number, sample?: Sample): Promise<void> | undefined {
    // Limit this to an imminent display. Never block playback on a missing tick.
    const ms = expected - performance.now();
    if (!(ms > 0 && ms <= 20)) return;
    return new Promise(resolve => {
      let refresh: number | undefined;
      const wake = () => {
        clearTimeout(timer);
        if (refresh !== undefined) cancelAnimationFrame(refresh);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.wake = wake;
      if (!sample?.checkRefresh || sample.pendingFrom === undefined) return;
      // The display timer may run just after the refresh that paints the
      // video. Accept its own counter tick inside that refresh, allowing
      // for a rounded clock. Keep the timer if the tick never arrives.
      const { video, at, next, pendingFrom } = sample;
      const check = () => {
        refresh = undefined;
        if (this.previous !== sample || video.paused || video.seeking || video.error || video.readyState < 3 ||
            video.playbackRate !== 1 || video.mediaKeys !== sample.keys || video.currentSrc !== sample.url) return;
        if (expected - performance.now() > 2) {
          refresh = requestAnimationFrame(check);
          return;
        }
        const quality = video.getVideoPlaybackQuality();
        const clock = video.currentTime * 1000;
        if (quality.totalVideoFrames === sample.count && quality.droppedVideoFrames === sample.dropped &&
            clock >= at + sample.clockOffsetMs && clock < next &&
            Math.abs((mediaSourceSample(video, pendingFrom, true) ?? NaN) - at) <= 0.001)
          wake();
      };
      refresh = requestAnimationFrame(check);
    });
  }

  follow(sample: Sample, paint: () => boolean): void {
    const { video, at, next, url, keys, count, dropped } = sample;
    // A media clock that advances in whole pictures can leave the
    // counter on the next number while the old picture is still visible.
    if (sample.caughtUpAt !== undefined && video.getVideoPlaybackQuality().totalVideoFrames !== count) return;
    let previousClock = video.currentTime;
    let firstTick = sample.stepped && video.getVideoPlaybackQuality().totalVideoFrames === sample.observed + 1;
    let schedule = sample.schedule;
    let windowMs = sample.submissionWindowMs;
    let measured = sample.measured;
    const deadline = performance.now() + Math.min(125, 3 * (next - at));
    const check = () => {
      this.request = undefined;
      if (this.previous !== sample || video.paused || video.seeking || video.error || video.readyState < 3 ||
          video.playbackRate !== 1 || video.currentSrc !== url || video.mediaKeys !== keys ||
          performance.now() > deadline) return;
      const quality = video.getVideoPlaybackQuality();
      if (quality.droppedVideoFrames !== dropped) return;
      const clock = video.currentTime;
      if (sample.caughtUpAt !== undefined) {
        const elapsed = performance.now() - sample.caughtUpAt;
        const interval = next - at;
        if (elapsed > interval || Math.abs(clock * 1000 - at - sample.clockOffsetMs) > 0.001) return;
        if (quality.totalVideoFrames === count) {
          this.request = requestAnimationFrame(check);
        } else if (quality.totalVideoFrames === count + 1 && elapsed >= interval / 2 &&
            mediaSourceSample(video, at, true) === next && paint()) {
          sample.paintedCount = count + 1;
        }
        return;
      }
      if (sample.stepped) {
        const elapsed = performance.now() - sample.display.expectedDisplayTime;
        const ticks = quality.totalVideoFrames - sample.observed;
        const interval = next - at;
        if (clock < previousClock || ticks < (firstTick ? 1 : 0) || ticks > 2 ||
            (ticks === 2 && !firstTick) || elapsed > interval + sample.leadMs) return;
        previousClock = clock;
        // A batch of two is ambiguous. Observe the first increment on
        // its own, then require a full picture of both clocks.
        if (ticks === 1) firstTick = true;
        if (ticks < 2 || elapsed < interval) {
          this.request = requestAnimationFrame(check);
        } else if (clock * 1000 >= at && clock * 1000 < next &&
            Math.abs(clock * 1000 - at - sample.clockOffsetMs - interval) <= 3 &&
            mediaSourceSample(video, at, true) === next && paint()) {
          sample.paintedCount = quality.totalVideoFrames;
        }
        return;
      }
      if (clock <= previousClock) {
        if (sample.rebased || schedule?.required || sample.seekClockMs !== undefined) return;
        schedule = undefined;
        windowMs = undefined;
        if (clock < previousClock || performance.now() - sample.received > 1) measured = undefined;
      }
      previousClock = clock;
      const remaining = next - clock * 1000;
      if (measured && clock * 1000 > at + sample.clockOffsetMs && quality.totalVideoFrames === measured.count + 1 &&
          remaining >= 0 && remaining <= measured.lead &&
          Math.abs(performance.now() - sample.received - (clock * 1000 - at - sample.clockOffsetMs)) <= 1 &&
          mediaSourceSample(video, at, true) === next) {
        if (paint()) sample.paintedCount = quality.totalVideoFrames;
        return;
      }
      // A scheduled submission may count a picture a whole refresh early.
      // Keep the confirmed mask until the browser's own display window.
      const now = performance.now();
      const elapsed = now - sample.display.expectedDisplayTime;
      if (sample.seekClockMs !== undefined &&
          Math.abs(now - sample.display.presentationTime - (clock * 1000 - sample.seekClockMs)) > 2) return;
      const lead = windowMs !== undefined && elapsed > sample.leadMs &&
        Math.abs(clock * 1000 - at - sample.clockOffsetMs - elapsed) <= 3 ? windowMs : sample.leadMs;
      const allowedLead = sample.seekClockMs === undefined ? lead : (next - at) / 2;
      const tooSoon = sample.submitted ? now < sample.display.expectedDisplayTime : schedule
        ? now + 1 < schedule.submitAt
        : (allowedLead > 0 && remaining > allowedLead) ||
          (sample.lateOrigin !== undefined && now < sample.lateOrigin + next - sample.leadMs);
      if (quality.totalVideoFrames === count || (quality.totalVideoFrames === count + 1 && tooSoon)) {
        this.request = requestAnimationFrame(check);
      } else if (quality.totalVideoFrames === count + 1 && Math.abs(remaining) <= next - at &&
          mediaSourceSample(video, at, true) === next) {
        // Anchor the next pair to the actual submission, not its corrected
        // predecessor. A repeated callback cannot reuse this same tick.
        const painted = paint();
        if (sample.submitted) {
          if (!painted || !sample.resume) this.observe(video, next, sample.display);
        } else if (painted) sample.paintedCount = count + 1;
      }
    };
    this.request = requestAnimationFrame(check);
  }
}
