# Subtitle engine interface

The two entry points are [createLibassEngine](../engine-web/src/engine.ts) and
[LibassEngine](../engine-kmp/src/commonMain/kotlin/tv/nomercy/libass/LibassEngine.kt).
The type declarations are in [TypeScript](../engine-web/src/contract.ts) and
[Kotlin](../engine-kmp/src/commonMain/kotlin/tv/nomercy/libass/Contract.kt).

## Playback

1. Give the engine a fetch function that applies the player's URL and authentication policy. The Kotlin engine also takes a platform renderer. Confine Kotlin calls to a single dispatcher.
2. Call `setSurface` with video geometry, density, physical screen bounds and source dimensions. Update it when any of these changes. Supply a positive font scale.
3. Call `loadTrack` with a stable identifier and either text or a URL. A track can carry a manifest URL and direct font URLs. A newer load supersedes the older token and cancels outstanding subtitle and font requests for that selection. Call `clearTrack` when selection is disabled or becomes a different format.
4. Call `render` with media time in milliseconds, playback rate and a discontinuity counter. Increase the counter on seeks. Ignore stale tokens and generations. Replace the overlay on a frame, keep it on unchanged and clear on empty. For a held result, clear the overlay on `surface-too-small` and keep the last frame on `engine-restarting`.
5. Call `close` on disposal. Closing the engine also cancels outstanding `fontsFor` calls. The closed engine ignores setters and cannot load another track.

When a frame rate limit applies, the renderer divides the difference between supplied media times by the playback rate. It allows `scheduleToleranceMs` (1 ms by default) for rounding so a 33 ms step can meet a 30 fps target. A cue change or forced redraw always takes priority. The player supplies every timestamp.

A frame contains ordered masks with byte coverage, position and libass colour. The high three colour bytes
are RGB and the low byte is transparency. For coverage v and transparency t, keep the full
product w = v × (255 − t). In the byte compositor, source alpha is floor(w / 255).
Compute premultiplied RGB as floor(channel × w / 65025) before adding the destination
contribution floor(destination × (255 − source alpha) / 255). Draw in list order.
The browser GPU implementation copies only the affected destination rectangle before applying each mask.
The next event boundary can wake an idle renderer. Animated cues still need intermediate samples.

## Settings

Both engines take `governor` and `fontTiming`, with defaults from [governor.json](governor.json). A value in
`fontTiming` wins. Kotlin passes them as `LibassEngineOptions` and offers only the limits it reads. It has
no `maxConcurrentDownloads`: the platform decides that number.

## Mask size and memory limits

If the masks exceed the frame budget, the engine emits `memory/frame-over-cap` and retries
the same timestamp at 75% and then 50% of each dimension by default. Storage geometry and
the ASS font scale stay fixed. A reduced frame reports `rasterSize` in mask pixels.
Draw its masks at that size and scale the whole layer to the original display rectangle.
Use the full surface when the field is absent. The web `MaskCompositor` handles both cases.

After five seconds at a reduced size the engine can try one step up at a cue boundary or
forced redraw. If even the smallest frame exceeds the limit, the engine reports
`libass:engine/out-of-memory` (7109) and the caller must clear the layer.

libass itself gives one picture at most 384 MiB of bitmaps, per renderer. A piece that does
not fit is left out; a piece that it clips is hidden rather than drawn unclipped. The engine
then emits `memory/frame-over-cap`, once for each new picture. This limit alone does not
retry at a smaller size and does not fail the renderer.
On Android's direct surface, the diagnostic arrives on the drawing thread.

## A cropped picture

When the player zooms the video and cuts off its edges, `videoRect` is the part on screen.
Pass the full painted size as `picture`, in the same unit as `videoRect`. The visible part is
its middle. Signs then follow the zoomed picture, and dialogue keeps its own size and stays
inside the screen. Leave `picture` out when the whole video is visible. The native
`AssRenderer` has the same option as `pictureSize(width, height)`, where zero means not cropped.

## Subtitle colour

Supply the source matrix and range with the surface when known. On web use
`sourceVideo.matrix` and `sourceVideo.range`. Kotlin takes `Surface.sourceMatrix` and
`Surface.sourceRange`. These are metadata from the player. The renderer never reads video.
A source change requires another `setSurface`, including on pause.

For mpv's basic compatibility mode the engine adjusts straight RGB only when both conditions hold.

- The script declares `YCbCr Matrix: TV.601` in Script Info or omits the header.
- The player reports BT.709 with limited range (`bt709` and `tv`, or `VideoMatrix.Bt709` and `VideoRange.Tv`).

Any other combination retains the original RGB. A missing source matrix emits
`color/video-matrix-unknown` on entry to that state through the web diagnostic listener or
Kotlin's `LibassEngine.onDiagnostic`. See [the E10 test and reference formulas](../conformance/color.md).

## Lifecycle and failure handling

| Operation | Behaviour in this candidate |
| --- | --- |
| Creation | Returns an idle engine. The web worker starts on demand. Kotlin receives a platform renderer. |
| Load | A new selection invalidates the previous generation. Install the script as soon as it arrives. External fonts can arrive after the first frame. Report failures through the error listener. |
| Render | Idle, loading, failed without recovery, and closed engines return an empty layer. A loaded track needs a usable surface. Web render requests are serialized and superseded results are discarded. |
| Timing | Both engines search a sorted index of event boundaries. A seek or surface change forces an update even inside the FPS interval. |
| Storage | Web holds leases on selected URLs during playback. Its memory store indexes font collection faces by digest and face number. The Kotlin adapter optionally accepts a two-tier cache. |
| Surface | Rendering before the first surface is set holds silently. An explicitly undersized surface emits one informational `libass:surface/too-small` (7111) per hidden interval on the selected track. Rendering resumes at the minimum size. |
| KMP render retries | If the native renderer is busy, the last mask can stay only within the same cue interval. Clear at a cue boundary or seek, then allow another render at the same timestamp. A skipped native call does not count as a drawn frame. |
| Worker startup | If the browser blocks worker construction or a required native asset fails to load, the layer reports `libass:native/unavailable` (7110). The next explicit track load starts a fresh worker. A script rejected by libass reports `libass:track/invalid` (7104). |
| Worker recovery | A crash or expired watchdog terminates the worker. The browser retries the load with the selected fonts. The fourth crash within the default window disables rendering for that item. |
| Clear | Cancels pending work, releases track resources and leaves the engine idle. |
| Close | Stops work, removes listeners and disposes native or worker resources. Further loads fail. A repeated web close returns the original promise. |

The web watchdog and restart window are provisional values of 10 and 60 seconds. They still require measurements on low-memory hardware.
Keep the previous overlay during worker recovery. Clear it when the surface is too small, the track is removed or the result is empty.

## Web composition

The player supplies the media time and discontinuity. Preparing masks for a later timestamp is off by default. To request it, the caller must set
`aheadRendering: true` and supply `prepareAtMs`. The worker parses a separate track and uses
a second renderer in the same library. Only unambiguous positioning overrides qualify.
Ordinary dialogue, uncertain collision history and planned ranges render live. A font change
drops the prepared masks. Memory pressure disables preparation for the rest of the track.
`MaskCompositor.paint` only draws masks on a transparent surface above the browser's video.
The caller owns the source, the clock and its lifetime.

See [the player timing tests](https://github.com/NoMercy-Entertainment/nomercy-player-web/blob/master/packages/video-player/e2e/ASS-TIMING.md)
for browser measurements. The player supplies the presented frame time and clears the overlay
on a seek, stop or source change.

## Web worker assets

Vite resolves five URLs from the installed package and gives each production asset a content hash.
The app can use the engine without copying files or setting `workerUrl`.
For self-hosting, point `workerUrl` at `renderer.js` and place its four companion files in the same folder.
The engine sets `v` to the package version on all five URLs and keeps the host's other query parameters.
Run `npm run test:package` in `engine-web` after staging the worker and building the package.
The [compile-alone case](cases/lifecycle/compile-alone.json) first type-checks the test app and the installed
declarations in an empty project with only the packed engine and browser types.
The test then draws subtitles in Chromium in development and production, changes the installed worker
in a temporary app, rebuilds and checks which URL Chromium fetched.

## Shared inputs and gaps

[errors.json](errors.json) and [governor.json](governor.json) generate both bindings with
`node --experimental-strip-types contract/generate.ts`. Shared manifest, override, TTF and TTC cases live in [cases](cases).
A track can name its font files directly, through a manifest, or both. With both, the engine
downloads a direct file unless the manifest lists it under families the script never names.
It matches the two by decoded path without the query, in any letter case, and fetches the
direct URL. If the manifest cannot be read, or has not arrived `maxFontWaitMs` after the script
is ready, it downloads every direct file.
Every family the script names counts, Arial included. A leading `@`, which asks for vertical text,
is not part of the name.
Resolve relative files against the directory of the manifest path. Ignore the manifest query
and fragment when finding that directory. Check extensions on the file path alone and keep
the file's own query and fragment in the resolved URL.
Merge family aliases for repeated URLs. If any font lacks family metadata, retain all
files. The shared [manifest cases](cases/font-sources.json) exercise both engines.

The engine requests the manifest in parallel with the subtitle script. Web `loadTrack` returns after installing the script. Observe
`fontsReady` to refresh a paused cue after each face is installed. It can fire multiple times
for one token. If no faces were installed it fires once when the list is exhausted.
On both engines a pending font list or download triggers one `libass:font/late` warning
after `maxFontWaitMs` from script readiness. The timer never delays the fallback or cancels
the download. A single font larger than `maxFontBytes` raises `libass:font/unreadable`.
The engine keeps the available faces and the remaining font budget.
Kotlin exposes `Ready` to the render loop before awaiting optional fonts, while the
suspending load returns a final count.
The library ships one font per script that the built-in face lacks. It adds one only when
libass reports a letter that no loaded font draws, after the track's own fonts. The track's
`language` (BCP 47) picks the simplified or traditional forms of Han letters. A letter no
shipped font has raises the `libass:font/missing-character` warning once.

Each installed font invalidates the previous generation, including on pause. A new track
discards outstanding results. The web download limit uses available CPU, memory and connection
hints. An explicit `fontTiming.maxConcurrentDownloads` overrides it. The JVM and Android
limit uses processor count and heap size. Apple uses active processors.

Libass resolves exact faces first. Its single fallback family follows the Default dialogue
style or the first style in the header. If a serif or monospace face of that class is
already available it can serve as the fallback. Otherwise the bundled sans-serif face
is available immediately. Mixed missing styles share this fallback until their files arrive.
The ASS styles and inline overrides still determine the font size. The web engine charges
a repeated font URL once per track load.

During packaging, [verify-artifact.sh](../native/scripts/verify-artifact.sh) checks library
dependencies and imported symbols for Fontconfig, CoreText and DirectWrite. It checks each
Apple architecture and both Android libraries. The WebAssembly build also checks all four
input libraries before the linker shortens import names. These checks complement the
provider settings verified by [check-build.py](../native/scripts/check-build.py).

The Kotlin API currently exposes fewer diagnostics than TypeScript.
Playback ranges invalidate cached frames. Range-based prefetch, full shared storage leases,
adaptive memory budgets and speculative rendering still need implementation and device tests.
