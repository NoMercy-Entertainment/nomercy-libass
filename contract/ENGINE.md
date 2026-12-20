# Subtitle engine interface

The two entry points are [createLibassEngine](../engine-web/src/engine.ts) and
[LibassEngine](../engine-kmp/src/commonMain/kotlin/tv/nomercy/libass/TrackRenderer.kt).
The type declarations are in [TypeScript](../engine-web/src/contract.ts) and
[Kotlin](../engine-kmp/src/commonMain/kotlin/tv/nomercy/libass/Contract.kt).

## Playback

1. Give the engine a fetch function that applies the player's URL and authentication policy. The Kotlin engine also takes a platform renderer. Confine Kotlin calls to a single dispatcher.
2. Call `setSurface` with video geometry, density, physical screen bounds and source dimensions. Update it when any of these changes. Supply a positive font scale.
3. Call `loadTrack` with a stable identifier and either text or a URL. A track can carry a manifest URL and direct font URLs. A newer load supersedes the older token. Call `clearTrack` when selection is disabled or becomes a different format.
4. Call `render` with media time in milliseconds, playback rate and a discontinuity counter. Increase the counter on seeks. Ignore stale tokens and generations. Replace the overlay on a frame, keep it on unchanged and clear on empty. A held result means the engine could not draw on the current surface.
5. Call `close` on disposal. The closed engine cannot load another track.

A frame contains ordered masks with byte coverage, position and libass colour. The high three colour bytes
are RGB and the low byte is transparency. Multiply coverage by opacity, then premultiply RGB by the resulting alpha.
Composite source over destination in list order. Integer products divide by 255 with truncation.
The browser GPU implementation copies only the affected destination rectangle before applying each mask.
The next event boundary can wake an idle renderer. Animated cues still need intermediate samples.

## Lifecycle and failure handling

| Operation | Behaviour in this candidate |
| --- | --- |
| Creation | Returns an idle engine. The web worker starts on demand. Kotlin receives a platform renderer. |
| Load | A new selection invalidates the previous generation. Install the script as soon as it arrives. External fonts can arrive after the first frame. Report failures through the error listener. |
| Render | Idle, loading, failed without recovery, and closed engines return an empty layer. A loaded track needs a usable surface. Web render requests are serialized and superseded results are discarded. |
| Timing | Both engines search a sorted index of event boundaries. A seek or surface change forces an update even inside the FPS interval. |
| Storage | Web holds leases on selected URLs during playback. Its memory store indexes font collection faces by digest and face number. The Kotlin adapter optionally accepts a two-tier cache. |
| Worker recovery | A crash or expired watchdog terminates the worker. The browser retries the load with the selected fonts. The fourth crash within the default window disables rendering for that item. |
| Clear | Cancels pending work, releases track resources and leaves the engine idle. |
| Close | Stops work, removes listeners and disposes native or worker resources. Further loads fail. A repeated web close returns the original promise. |

The web watchdog and restart window are provisional values of 10 and 60 seconds. They still require measurements on low-memory hardware.
Use the previous overlay on held frames. Clear it on explicit track removal or an empty result.
The web player passes the video element to `FramePresenter.present` on each video callback.
For readable SDR video the presenter pins a `VideoFrame` before calling the worker. It uses
the frame timestamp in microseconds divided by 1000 for the ASS clock. Some browsers expose
an 8-bit RGB frame with no colour metadata and whole-second timestamps. The presenter then
uses the callback's media time and waits for the playback clock if the callback is early.

For timestamped SDR frames a playing seek at normal speed can use WebCodecs to
recover a picture skipped by the native video surface. This requires a same-origin,
clear progressive AVC MP4, a single video track, byte ranges, at most 1080p and a
browser reporting at least 8 GB of memory and four logical processors. Mobile and
data-saving clients opt out when the browser reports those flags. The presenter
reads at most 512 KiB of sample data per seek, decodes at most 64 packets and keeps
up to eight decoded pictures for at most 350 ms, including the sample that
contains the requested time if it still has time to display. Repeated seeks on the same loaded
track can reuse up to eight compressed ranges sharing a 512 KiB budget.
No-store, no-cache and zero max-age responses are excluded.
The presenter checks the last painted timestamp
against the movie index and prefers the native packet. If the surface is late,
or jumps one sample ahead while both pictures are buffered, the presenter can
supply the immediate successor, allowing 4 ms for upload. The
replacement supplies both the pixels and the ASS timestamp. Pause, new seeks,
rate changes and source teardown discard unused pictures. The native drop counter
remains independent of the pictures delivered to the canvas.
At seek completion the native surface may already expose the immediate
successor. To restore the requested picture, require both indexed packets
and more than 4 ms before the next sample. A running decoder can finish
the pair while the native packet remains pinned. Allow up to 6 ms for this
within the remaining upload budget. Check the source, seek and playback
state before consuming it. If the seek event itself is delayed by more than
1 ms, only extend the preview for a packet proven to belong to the same
indexed sample at both the target and the current position.

After a live seek, an early timestamped successor can arrive during the same
refresh as the preview. If the MP4 index confirms the successor within one
microsecond, reserve about half a 60 Hz refresh for the preview. When
the following picture is still early, wait for its media boundary within
one refresh of the preview. Both limits include time spent rendering the
successor. Cancel the swap on a new seek or pause.

On the untagged RGB path a seek can replace the sample timestamp with the requested position.
For a readable progressive MP4 served over HTTP(S), the presenter resolves that position to
the preceding or coincident sample using the decoding times, composition offsets and edit
list in the movie header. It reuses the table until the media element changes source.
On resume the decoder may expose the next picture while the callback and frame counter
still refer to the paused sample. The presenter retains that RGB picture until the sample
changes. It reuses the masks only if the track and generation still match.
From a paused frame or the first resolved sample after a live seek, the presenter advances
through the sample table by the change in `getVideoPlaybackQuality().totalVideoFrames`.
This includes dropped frames. A seek establishes a new counter origin. At normal speed
a decoder task can update the count just after the pixels change. The presenter rechecks
the counter and uses the media clock and callback time to correct a conflicting estimate
at a known sample boundary. On a live seek, an RGB callback beyond the next indexed
sample can arrive before an earlier one. The presenter ignores the reported
future time. At normal speed, one decoder tick can still confirm the immediate
successor within a refresh of the playback clock. This applies when the callback
is at least 250 ms ahead or when a due callback spans at least two more indexed
boundaries. The presenter checks the count again before painting. If the
counter advances while waiting and the media clock passes the callback time or a new
callback arrives, the next callback establishes the origin. For a late RGB capture
at normal speed the presenter caps an estimate ahead of the clock at the next indexed
sample unless the decoder has already overtaken a queued notification. At higher speeds
it uses the sample index directly. A readable submitted picture can precede its counter
tick. The presenter charges that tick only once at a confirmed adjacent sample.

WebKit can deliver SDR NV12 pictures with a zero timestamp. In this case the presenter
uses the video callback and resolves clipped seek positions through the MP4 sample table.
A decoder count can advance in batches and does not identify these pictures.
GStreamer can also expose BGRX with an explicit unspecified transfer and an unedited
track timestamp. The presenter applies the MP4 edit list and allows up to two microseconds
of truncation in this conversion. It uses the original presentation time of the sample.

A progressive MP4 may have an empty edit before a single continuous video segment.
The gap is measured on the movie clock and the composition offset on the video clock.
When an untagged RGB decoder reports only the segment duration, callbacks and counts
start at that segment. The presenter restores the gap for subtitle rendering. If the
browser retains the gap, the original movie timestamps are already correct.

The lookup uses the media element's resolved URL and credential mode. It starts with a
64 KiB range, can skip media boxes, and accepts at most 4 MiB of movie metadata and one
million samples. The request aborts after 200 ms. Protected content, media streams, missing
range support, unavailable headers, multiple video tracks, complex edits and fragmented
files fall back to the browser clock. Frame alignment at the seek boundary remains
unverified in those cases.

The compositor draws the video and masks on the same canvas. The presenter closes each
frame after drawing, except for one pinned RGB picture for the current indexed or paused sample. It releases
that picture on the next sample, seek, reset or fallback. An unchanged subtitle reuses the last masks.
When a video callback arrives during a render, the presenter accepts one pending picture and
its timestamp. A later callback replaces a still waiting picture to bound memory and latency.
`queueStats()` reports the number queued and replaced. A seek or reset closes both active
and waiting pictures. Queued work is discarded if the source, track or generation has changed.
A paused render keeps the packet while the worker is busy. If a font invalidates that render,
the presenter retries the same sample once, provided the track and source are still current.
Only paused frames stay on screen indefinitely. When the clock advances and another callback
is queued behind a slow worker, the presenter allows one extra 250 ms interval. If the
worker is still busy after 500 ms, it releases the picture and discards masks past their
next event boundary. After 250 ms without a callback, an advancing
clock on a readable timestamped source triggers a fresh capture. Otherwise a stall during
playback exposes native video. This path excludes protected sources and untimed pictures.
After a discontinuity the first untimed NV12 picture has a 500 ms deadline. This covers
a clipped Safari callback followed by a delayed first full picture without combining
the previous masks with native playback in between.
If the source is seeking when the player invalidates its clock, the presenter holds the previous
picture and masks together for 500 ms. If the decoder is still seeking with only metadata
available and no media error, it grants up to 1,500 ms more for that seek. The browser may
finish seeking before the first decoded picture arrives. Notifications during the seek cannot
replace that pair. At timeout the presenter clears both layers. A newer seek replaces the
previous target and starts its own timeout. If the target has changed while the element
is still seeking, the presenter allows up to 250 ms for its new seeking event. The
browser can cancel an unfinished seek.
Video decoding, audio and playback controls still belong to the media element. Compositing
can add a display refresh of video latency and costs a video texture on WebGL2.

Set `engine.synchronizedVideo` to false in the player plugin options to keep a transparent
subtitle overlay. The player also uses that path for protected video, inaccessible frames,
unrecognized transfer functions and browsers without the required APIs. In this mode the
presenter stages masks using the median of the five latest media-time steps. The next video
callback checks the time and generation before presenting the prepared result. Pauses,
rate changes and seeks reset the prediction. Set `presentationLeadFrames` to zero to disable
prediction. The coarse animation-frame clock uses zero. A browser can update an independent
video layer before the overlay, so this path has no frame alignment guarantee.

## Shared inputs and gaps

[errors.json](errors.json) and [governor.json](governor.json) generate both bindings with
`node --experimental-strip-types contract/generate.ts`. Shared manifest, override, TTF and TTC cases live in [cases](cases).
The players prefer an embedded list of font files. Otherwise they can request a manifest in
parallel with the subtitle script. Web `loadTrack` returns after installing the script. Observe
`fontsReady` for completion of background downloads. Kotlin exposes `Ready` to the render
loop before awaiting optional fonts, while the suspending load returns a final count.
Each installed font invalidates the previous generation, including on pause. A new track
discards outstanding results. The web download limit uses available CPU, memory and connection
hints. An explicit `fontTiming.maxConcurrentDownloads` overrides it. The JVM and Android
limit uses processor count and heap size. Apple uses active processors.

Libass resolves exact faces first. Its single fallback family follows the Default dialogue
style or the first style in the header. If a serif or monospace face of that class is
already available it can serve as the fallback. Otherwise the bundled sans-serif face
is available immediately. Mixed missing styles share this fallback until their files arrive.

The Kotlin API currently exposes fewer diagnostics and source colour fields than TypeScript.
Playback ranges invalidate cached frames. Range-based prefetch, full shared storage leases, waiting-line handling,
adaptive memory budgets, colour conversion and speculative rendering still need implementation and device tests.
